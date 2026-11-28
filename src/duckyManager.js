/**
 * Ducky - 캐릭터 시점 감정기억(Emotional Memory) 전용 매니저
 * - 최우선 설계 원칙: 토큰 사용량 최소화 & 기존 chat_metadata.duckMemory 하위 호환성 보장
 * - 7개 고정 감정 카테고리 & 1:1 이모지·컬러 매핑
 * - 추적 캐릭터(trackedChars) 및 초경량 말투·성격 앵커(personaAnchors, 12~15단어) 1회 추출 및 캐싱
 * - '1대화(1턴)' = 유저 메시지 1회 + 캐릭터 메시지 1회 (1왕복 턴) 엄격 계산
 * - 타이밍 충돌 방지: 감정이 요약·등록된 시점의 채팅 턴(registered_turn)부터 수명 차감 시작
 * - 중요도(1~10점)별 초기 수명(2, 4, 6, 7, 10, 12, 15, 19, 25, ∞ 대화) 및 만료 시 자동 비활성화
 * - 고착화 방지 4종 시스템:
 *   ① 감정 주입 카테고리 다양성 캡 (자동 선별 슬롯당 동일 카테고리 최대 1개)
 *   ② 동일 감정 포화 감쇠 (동일 캐릭터·동일 카테고리 활성 감정 3개 이상 시 가장 오래된 비고정 항목 -3대화 가속 차감)
 *   ③ 성격 필터 메타 지시문 (<core_emotional_imprints> 최상단 1줄 고정 삽입)
 *   ④ 초경량 말투·성격 앵커(<persona_anchors>, <core_emotional_imprints> 바로 위 상단 캐시 영역 배치)
 * - UI 전용 한글 번역(summary_ko) 저장·초기화 관리 (프롬프트 주입·임베딩에 절대 혼입 금지)
 */

import { DUCKY_PERSONA_FILTER_DIRECTIVE, GEMINI_EMBEDDING_MODEL } from './constants.js';
import { embedDocument } from './embedder.js';
import { getChatStore, saveChatStore } from './memoryManager.js';
import { getSettings } from './settings.js';
import { getCurrentChatKey, getParticipantNames, getSTContext } from './stBridge.js';
import {
    clampNumber,
    generateId,
    sanitizeKeywordArray,
    stripParentheticalKorean,
    tokenizeBilingual,
} from './utils.js';

/**
 * 7개 고정 감정 카테고리 & 1:1 이모지·한국어 명칭·7색 Hex 컬러 매핑 (임의 카테고리 생성 금지)
 */
export const DUCKY_CATEGORIES = Object.freeze({
    affection: Object.freeze({
        key: 'affection',
        emoji: '💕',
        labelKo: '애정·신뢰',
        descKo: '설렘, 사랑, 감사, 안도, 깊은 유대',
        color: '#F472B6',
    }),
    joy: Object.freeze({
        key: 'joy',
        emoji: '✨',
        labelKo: '기쁨·흥분',
        descKo: '행복, 성취감, 기대감, 짜릿함',
        color: '#FBBF24',
    }),
    anger: Object.freeze({
        key: 'anger',
        emoji: '💢',
        labelKo: '분노·원망',
        descKo: '화남, 배신감, 적개심, 억울함',
        color: '#EF4444',
    }),
    sadness: Object.freeze({
        key: 'sadness',
        emoji: '💧',
        labelKo: '슬픔·실망',
        descKo: '서운함, 상실감, 허탈함, 외로움',
        color: '#38BDF8',
    }),
    anxiety: Object.freeze({
        key: 'anxiety',
        emoji: '😰',
        labelKo: '불안·두려움',
        descKo: '거절 공포, 긴장, 위기감, 경계심',
        color: '#A855F7',
    }),
    regret: Object.freeze({
        key: 'regret',
        emoji: '🥀',
        labelKo: '후회·죄책감',
        descKo: '미안함, 자책, 수치심, 부끄러움',
        color: '#818CF8',
    }),
    conflict: Object.freeze({
        key: 'conflict',
        emoji: '🌪️',
        labelKo: '갈등·복합감정',
        descKo: '질투, 애증, 혼란, 소유욕, 망설임',
        color: '#2DD4BF',
    }),
});

/**
 * 중요도(1~10점)별 초기 수명(대화 턴 수) 테이블
 * - 10점은 Infinity (JSON 저장 시 null, 감쇠율 0, 영구 유지)
 */
export const IMPORTANCE_LIFESPAN_MAP = Object.freeze({
    1: 2,
    2: 4,
    3: 6,
    4: 7,
    5: 10,
    6: 12,
    7: 15,
    8: 19,
    9: 25,
    10: Infinity,
});

/** 1회 요약당 다중 감정 추출 최대 허용 개수 */
export const MAX_EMOTIONS_PER_SUMMARY = 4;

/**
 * 임의의 카테고리 입력을 7개 고정 카테고리 키 중 하나로 정규화
 * @param {string} rawCategory
 * @returns {'affection'|'joy'|'anger'|'sadness'|'anxiety'|'regret'|'conflict'}
 */
export function normalizeDuckyCategory(rawCategory) {
    const clean = String(rawCategory || '').trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(DUCKY_CATEGORIES, clean)) {
        return clean;
    }
    if (/love|trust|fond|warm|affection|gratitude|애정|신뢰|설렘|사랑|감사|안도|유대/.test(clean)) return 'affection';
    if (/joy|happy|excite|thrill|delight|기쁨|흥분|행복|성취|기대/.test(clean)) return 'joy';
    if (/anger|angry|rage|betray|hostil|resent|분노|원망|화남|배신|적개|억울/.test(clean)) return 'anger';
    if (/sad|sorrow|disappoint|grief|lonely|슬픔|실망|서운|상실|허탈|외로/.test(clean)) return 'sadness';
    if (/anxiet|anxious|fear|afraid|nervous|dread|불안|두려|공포|긴장|위기|경계/.test(clean)) return 'anxiety';
    if (/regret|guilt|shame|remorse|sorry|후회|죄책|미안|자책|수치|부끄/.test(clean)) return 'regret';
    return 'conflict';
}

/**
 * 중요도(1~10)에 따른 초기 최대 수명(대화 수) 반환 (10점은 null === ∞)
 * @param {number} importance
 * @returns {number | null}
 */
export function getInitialLifespanTurns(importance) {
    const imp = clampNumber(Math.round(Number(importance) || 5), 1, 10, 5);
    if (imp >= 10) return null; // ∞ (영구 유지)
    return IMPORTANCE_LIFESPAN_MAP[imp] ?? 10;
}

/**
 * '1대화(1턴)' 엄격 계산:
 * - 1대화 = 유저 메시지 1회 + 캐릭터 메시지 1회 (1왕복 턴)
 * @param {any[]} [chatOverride]
 * @returns {number} 완료된 왕복 대화 턴 수
 */
export function countCompletedDialogueTurns(chatOverride) {
    const ctx = getSTContext();
    const chat = Array.isArray(chatOverride) ? chatOverride : Array.isArray(ctx?.chat) ? ctx.chat : [];
    let completedTurns = 0;
    let hasPendingUserMsg = false;

    for (let i = 0; i < chat.length; i++) {
        const msg = chat[i];
        if (!msg || msg.is_system) continue;
        const text = String(msg.mes ?? '').trim();
        if (!text) continue;

        if (msg.is_user) {
            hasPendingUserMsg = true;
        } else if (hasPendingUserMsg) {
            completedTurns++;
            hasPendingUserMsg = false;
        }
    }
    return completedTurns;
}

/**
 * personaAnchor 문자열을 15단어 이하 순수 영문 1줄로 강제 압축 (토큰 폭증 방지)
 * @param {string} rawText
 * @param {number} [maxWords=15]
 * @returns {string}
 */
export function enforcePersonaAnchorWordLimit(rawText, maxWords = 15) {
    const clean = stripParentheticalKorean(String(rawText || ''))
        .replace(/[\r\n]+/g, ' ')
        .replace(/^["'`-]+|["'`]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return '';
    const words = clean.split(' ').filter(Boolean);
    if (words.length <= maxWords) return words.join(' ');
    return words.slice(0, maxWords).join(' ').replace(/[,;:\-]+$/, '').trim();
}

/**
 * API 호출 없이 캐릭터 카드의 personality/description에서 로컬 폴백 12~15단어 앵커 추출
 * @param {string} charName
 * @returns {string}
 */
export function buildFallbackPersonaAnchor(charName) {
    const ctx = getSTContext();
    const charObj = ctx?.characters?.[ctx?.characterId] || {};
    const rawPersonality = stripParentheticalKorean(
        String(charObj?.personality || charObj?.data?.personality || '').trim(),
    );
    const rawDesc = stripParentheticalKorean(
        String(charObj?.description || charObj?.data?.description || '').trim(),
    );
    const source = rawPersonality || rawDesc;

    if (source) {
        // 영문 특성 구절이 있으면 최대 14단어 이내로 압축
        const asciiWords = source
            .replace(/[^a-zA-Z0-9,\-'\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .split(' ')
            .filter((w) => w.length >= 2);
        if (asciiWords.length >= 4) {
            return enforcePersonaAnchorWordLimit(asciiWords.slice(0, 14).join(' '), 15);
        }
    }

    return enforcePersonaAnchorWordLimit(
        `${stripParentheticalKorean(charName) || 'Character'} maintains original core persona, pride, and distinct Korean speech habits`,
        15,
    );
}

/**
 * 캐릭터 카드(name + description)에서 이름 있는 주요 캐릭터 목록을 최초 1회만 추출하여
 * chat_metadata.duckMemory.trackedChars에 캐싱
 * - 매 요약마다 캐릭터 디스크립션 전체를 프롬프트에 넣지 않기 위한 핵심 토큰 절약 함수
 * @returns {string[]}
 */
export function ensureTrackedCharacters() {
    const store = getChatStore();
    if (!store) return [];

    if (!Array.isArray(store.trackedChars)) {
        store.trackedChars = [];
    }

    // 이미 1회 추출이 완료되었고 캐릭터가 1명 이상 존재하면 즉시 캐시 반환 (디스크립션 재파싱 없음)
    if (store.trackedCharsInitialized && store.trackedChars.length > 0) {
        return store.trackedChars;
    }

    const ctx = getSTContext();
    const { userName, charName } = getParticipantNames();
    const charObj = ctx?.characters?.[ctx?.characterId] || {};
    const rawDesc = String(charObj?.description || charObj?.data?.description || '');

    const namesSet = new Set();
    const addCandidate = (raw) => {
        const cleaned = String(raw || '')
            .replace(/\([^)]*\)/g, '')
            .replace(/[\[\]{}"'`*#:|]/g, '')
            .trim();
        if (!cleaned || cleaned.length < 2 || cleaned.length > 24) return;
        if (cleaned.toLowerCase() === String(userName || '').trim().toLowerCase()) return;
        if (
            /^(user|char|character|system|narrator|none|null|설정|이름|성격|외모|특징|배경|세계관|관계)$/i.test(
                cleaned,
            )
        ) {
            return;
        }
        namesSet.add(cleaned);
    };

    // 1. 캐릭터 카드 메인 이름 (다중 캐릭터 카드인 경우 &, /, ,, · 등으로 분리)
    const primaryParts = String(charName || '')
        .split(/\s*(?:&|\/|,|·|\+|and)\s*/i)
        .map((s) => s.trim())
        .filter(Boolean);
    for (const part of primaryParts) {
        addCandidate(part);
    }

    // 2. 캐릭터 디스크립션 내 명시적 이름 패턴 1회 스캔 (예: "이름: 서연", "[Name: Aria]", "### 민지 (Minji)")
    if (rawDesc) {
        const labelMatches = rawDesc.matchAll(
            /(?:^|\n)\s*(?:[-*•#]+\s*)?(?:이름|성명|캐릭터\s*\d*|등장인물\s*\d*|Name|Character\s*\d*)\s*[:：]\s*([^\n,/|(\[\]{}<>]{2,22})/gi,
        );
        for (const m of labelMatches) {
            addCandidate(m[1]);
        }
    }

    if (namesSet.size === 0 && charName) {
        namesSet.add(String(charName).trim());
    }

    const existing = store.trackedChars.filter(Boolean);
    const merged = Array.from(new Set([...existing, ...Array.from(namesSet)])).slice(0, 10);
    store.trackedChars = merged;
    store.trackedCharsInitialized = true;
    return store.trackedChars;
}

/**
 * 사용자가 UI에서 trackedChars 목록을 수동 추가·삭제·저장
 * @param {string[]} charList
 * @returns {Promise<string[]>}
 */
export async function updateTrackedCharactersManual(charList) {
    const store = getChatStore();
    if (!store) return [];

    const cleaned = Array.from(
        new Set(
            (Array.isArray(charList) ? charList : [])
                .map((s) => String(s || '').trim())
                .filter((s) => s.length >= 1 && s.length <= 30),
        ),
    );
    const { charName } = getParticipantNames();
    store.trackedChars = cleaned.length > 0 ? cleaned : [charName || 'Character'];
    store.trackedCharsInitialized = true;

    // 제거된 캐릭터의 오래된 앵커 정리
    if (store.personaAnchors && typeof store.personaAnchors === 'object') {
        const allowed = new Set(store.trackedChars);
        for (const key of Object.keys(store.personaAnchors)) {
            if (!allowed.has(key)) {
                delete store.personaAnchors[key];
            }
        }
    }

    await saveChatStore();
    return store.trackedChars;
}

/**
 * 캐싱된 personaAnchors 안전 조회 (하위 호환성 보장)
 * @returns {Record<string, string>}
 */
export function getPersonaAnchors() {
    const store = getChatStore();
    if (!store) return {};
    if (!store.personaAnchors || typeof store.personaAnchors !== 'object') {
        store.personaAnchors = {};
    }
    return store.personaAnchors;
}

/**
 * 특정 캐릭터 또는 전체 캐릭터의 personaAnchor 저장 (12~15단어 제한 자동 적용)
 * @param {Record<string, string>} anchorMap
 * @param {{ markInitialized?: boolean, expectedChatKey?: string }} [options]
 * @returns {Promise<Record<string, string>>}
 */
export async function savePersonaAnchors(anchorMap, options = {}) {
    if (options.expectedChatKey && getCurrentChatKey() !== options.expectedChatKey) return {};
    const store = getChatStore();
    if (!store) return {};

    if (!store.personaAnchors || typeof store.personaAnchors !== 'object') {
        store.personaAnchors = {};
    }

    for (const [charName, rawAnchor] of Object.entries(anchorMap || {})) {
        const key = String(charName || '').trim();
        if (!key) continue;
        const limited = enforcePersonaAnchorWordLimit(rawAnchor, 15);
        if (limited) {
            store.personaAnchors[key] = limited;
        } else {
            delete store.personaAnchors[key];
        }
    }

    if (options.markInitialized !== false) {
        store.personaAnchorsInitialized = true;
    }

    await saveChatStore(options.expectedChatKey);
    return store.personaAnchors;
}

/**
 * 상단 캐시 친화 영역(<core_emotional_imprints> 바로 위)에 주입할 초경량 <persona_anchors> 블록 생성
 * @returns {string}
 */
export function formatPersonaAnchorsBlock() {
    const store = getChatStore();
    if (!store) return '';

    const tracked = ensureTrackedCharacters();
    const anchors = getPersonaAnchors();
    const lines = [];

    for (const name of tracked) {
        const anchor = enforcePersonaAnchorWordLimit(anchors[name] || '', 15);
        if (anchor) {
            lines.push(`- ${name}: ${anchor}`);
        }
    }

    if (lines.length === 0) return '';
    return `<persona_anchors>\n${lines.join('\n')}\n</persona_anchors>`;
}

/**
 * 요약 프롬프트에 전달할 기존 활성 감정 초경량 1줄 리스트 생성 (토큰 최소화)
 * - 형식: `id | character | category | 핵심키워드(5단어 이내)`
 * @returns {string}
 */
export function buildCompactActiveEmotionsList() {
    const store = getChatStore();
    if (!store || !Array.isArray(store.ducky) || store.ducky.length === 0) return '';

    const activeUnresolved = store.ducky.filter((e) => e && e.is_active && !e.is_resolved);
    if (activeUnresolved.length === 0) return '';

    return activeUnresolved
        .map((e) => {
            const kwList =
                Array.isArray(e.keywords) && e.keywords.length > 0
                    ? e.keywords.slice(0, 5)
                    : tokenizeBilingual(e.summary || '').slice(0, 5);
            const kwCompact = kwList.join(', ') || 'general';
            return `${e.id} | ${e.character} | ${e.category} | ${kwCompact}`;
        })
        .join('\n');
}

/**
 * 감정기억 임베딩 입력 문자열 조합
 * - 토큰/RAG 보호 규칙: 오직 영문 summary + 원문 quote + keywords만 사용하며 summary_ko는 절대 포함하지 않음
 * @param {{ character: string, category: string, summary: string, quote?: string, keywords?: string[] }} item
 * @returns {string}
 */
export function buildEmotionEmbeddingText(item) {
    const catMeta = DUCKY_CATEGORIES[normalizeDuckyCategory(item.category)];
    const parts = [
        `[${item.character} | ${catMeta.key} (${catMeta.labelKo})]`,
        stripParentheticalKorean(item.summary || ''),
    ];
    if (item.quote) parts.push(`Quote: ${item.quote}`);
    if (Array.isArray(item.keywords) && item.keywords.length > 0) {
        parts.push(`Keywords: ${item.keywords.join(', ')}`);
    }
    return parts.join('\n');
}

/**
 * 고착화 방지 ② 동일 감정 포화 감쇠 (Saturation Decay):
 * - 동일 캐릭터에 대해 같은 감정 카테고리의 활성 기억이 3개 이상 누적되면,
 *   해당 카테고리에서 가장 오래된 비고정(!is_pinned) 활성 감정의 남은 대화(💭)를 추가로 -3대화 즉시 가속 차감
 * - 차감 후 0 이하가 되면 삭제하지 않고 자동 비활성화(is_active: false)
 * @param {any[]} duckyList
 * @returns {{ saturatedCount: number, expiredBySaturation: number }}
 */
export function applyDuckySaturationDecay(duckyList) {
    if (!Array.isArray(duckyList) || duckyList.length < 3) {
        return { saturatedCount: 0, expiredBySaturation: 0 };
    }

    const buckets = new Map();
    for (const emo of duckyList) {
        if (!emo || !emo.is_active || emo.is_resolved) continue;
        const cat = normalizeDuckyCategory(emo.category);
        const key = `${String(emo.character || '').toLowerCase()}::${cat}`;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(emo);
    }

    let saturatedCount = 0;
    let expiredBySaturation = 0;
    const now = Date.now();

    for (const items of buckets.values()) {
        if (items.length < 3) continue;

        // 비고정(!is_pinned)이며 유한 수명(importance < 10)인 항목을 오래된 순으로 정렬
        const eligibleOldest = items
            .filter((e) => !e.is_pinned && Number(e.importance) < 10 && e.max_turns !== null)
            .sort((a, b) => {
                const turnDiff = (Number(a.registered_turn) || 0) - (Number(b.registered_turn) || 0);
                if (turnDiff !== 0) return turnDiff;
                return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
            });

        if (eligibleOldest.length === 0) continue;

        // 초과된 포화 수(items.length - 2)만큼 가장 오래된 비고정 항목부터 -3대화 가속 차감
        const excessCount = Math.min(eligibleOldest.length, items.length - 2);
        for (let i = 0; i < excessCount; i++) {
            const target = eligibleOldest[i];
            const prevRem = Number.isFinite(Number(target.remaining_turns))
                ? Number(target.remaining_turns)
                : getInitialLifespanTurns(target.importance) || 10;
            const nextRem = Math.max(0, prevRem - 3);
            target.remaining_turns = nextRem;
            target.updatedAt = now;
            saturatedCount++;

            if (nextRem <= 0) {
                target.remaining_turns = 0;
                target.is_active = false;
                expiredBySaturation++;
            }
        }
    }

    return { saturatedCount, expiredBySaturation };
}

/**
 * 단일 호출(1-Call) 요약 결과에서 추출된 emotional_memories (0~4개) 저장 및 resolved_emotion_ids 해소 처리
 * - 동일 요약 구간(msgRange) 내 동일 캐릭터·동일 카테고리 중복 감정은 자동 병합 (최대 4개까지 유지)
 * - 타이밍 충돌 방지: 감정이 등록된 시점의 채팅 턴(registered_turn)을 기준으로 수명 시작
 * - 등록 직후 동일 감정 포화 감쇠(Saturation Decay, 3개 이상 누적 시 -3대화 가속 차감) 자동 실행
 * @param {{
 *   msgRange: [number, number],
 *   emotionalMemories: any[],
 *   resolvedEmotionIds: string[],
 *   fallbackQuote?: string,
 * }} payload
 * @param {string} [expectedChatKey]
 */
export async function processSummarizerDuckyOutput(payload, expectedChatKey) {
    if (expectedChatKey && getCurrentChatKey() !== expectedChatKey) {
        return { added: [], resolvedCount: 0, saturatedCount: 0 };
    }
    const store = getChatStore();
    if (!store) return { added: [], resolvedCount: 0, saturatedCount: 0 };

    if (!Array.isArray(store.ducky)) store.ducky = [];

    const tracked = ensureTrackedCharacters();
    const trackedLowerMap = new Map(tracked.map((name) => [name.toLowerCase(), name]));
    const { charName } = getParticipantNames();
    const defaultCharName = tracked[0] || charName || 'Character';

    const currentTurn = countCompletedDialogueTurns();
    const now = Date.now();
    let resolvedCount = 0;

    const [startIdx, endIdx] = Array.isArray(payload.msgRange)
        ? [Number(payload.msgRange[0]) || 0, Number(payload.msgRange[1]) || 0]
        : [0, 0];

    // 1. 기존 감정 해소(Resolution) 처리 -> is_resolved: true & 자동 비활성화(is_active: false) + 해소 유발 구간 기록(삭제 시 복원용)
    const resolvedSet = new Set(
        (Array.isArray(payload.resolvedEmotionIds) ? payload.resolvedEmotionIds : [])
            .map((id) => String(id || '').trim())
            .filter(Boolean),
    );
    if (resolvedSet.size > 0) {
        for (const emo of store.ducky) {
            if (emo && resolvedSet.has(emo.id) && !emo.is_resolved) {
                emo.is_resolved = true;
                emo.is_active = false;
                emo.resolved_at_turn = currentTurn;
                emo.resolved_by_range = [startIdx, endIdx];
                emo.updatedAt = now;
                resolvedCount++;
            }
        }
    }

    // 2. 신규 감정 추출 및 구간 내 중복 병합 (같은 캐릭터 + 같은 카테고리는 1개로 병합, 최대 4개)
    const rawList = Array.isArray(payload.emotionalMemories) ? payload.emotionalMemories : [];
    if (rawList.length === 0) {
        if (resolvedCount > 0) {
            await saveChatStore(expectedChatKey);
        }
        return { added: [], resolvedCount, saturatedCount: 0 };
    }

    // 동일 구간 재요약 시 기존 동일 구간 감정 교체
    store.ducky = store.ducky.filter(
        (e) => !(Array.isArray(e.msgRange) && e.msgRange[0] === startIdx && e.msgRange[1] === endIdx),
    );

    const mergedByCharAndCat = new Map();
    for (const raw of rawList) {
        if (!raw || typeof raw !== 'object') continue;
        const summaryEn = stripParentheticalKorean(String(raw.summary || '').trim());
        if (!summaryEn || summaryEn.length < 6) continue;

        const rawChar = String(raw.character || defaultCharName).trim();
        let resolvedChar = trackedLowerMap.get(rawChar.toLowerCase());
        if (!resolvedChar) {
            const partialMatch = tracked.find(
                (t) => rawChar.toLowerCase().includes(t.toLowerCase()) || t.toLowerCase().includes(rawChar.toLowerCase()),
            );
            if (partialMatch) {
                resolvedChar = partialMatch;
            } else if (tracked.length <= 1) {
                resolvedChar = defaultCharName;
            } else {
                // 다중 캐릭터 환경에서 trackedChars에 없는 일회성 엑스트라는 배제
                continue;
            }
        }

        const category = normalizeDuckyCategory(raw.category);
        const importance = clampNumber(Math.round(Number(raw.importance) || 5), 1, 10, 5);
        const quote = String(raw.quote || payload.fallbackQuote || '').trim();
        const keywords = sanitizeKeywordArray(
            Array.isArray(raw.keywords) ? raw.keywords : tokenizeBilingual(`${summaryEn} ${quote}`).slice(0, 5),
            5,
        );

        const mergeKey = `${resolvedChar.toLowerCase()}::${category}`;
        if (mergedByCharAndCat.has(mergeKey)) {
            const existing = mergedByCharAndCat.get(mergeKey);
            existing.importance = Math.max(existing.importance, importance);
            if (!existing.summary.includes(summaryEn)) {
                existing.summary = `${existing.summary} ${summaryEn}`.trim();
            }
            if (!existing.quote && quote) {
                existing.quote = quote;
            }
            existing.keywords = sanitizeKeywordArray([...existing.keywords, ...keywords], 5);
        } else {
            mergedByCharAndCat.set(mergeKey, {
                character: resolvedChar,
                category,
                importance,
                summary: summaryEn,
                quote,
                keywords,
            });
        }
    }

    // 1회 요약당 최대 4개까지 중요도 우선 보존
    const finalItems = Array.from(mergedByCharAndCat.values())
        .sort((a, b) => b.importance - a.importance)
        .slice(0, MAX_EMOTIONS_PER_SUMMARY);

    const settings = getSettings();
    const added = [];

    for (let idx = 0; idx < finalItems.length; idx++) {
        const item = finalItems[idx];
        const maxTurns = getInitialLifespanTurns(item.importance);
        let embedding = [];
        let embeddingDim = 0;

        if (settings.geminiApiKey) {
            try {
                const emb = await embedDocument(buildEmotionEmbeddingText(item));
                embedding = emb.values;
                embeddingDim = emb.dimension;
            } catch (err) {
                console.warn('[Ducky] 감정기억 임베딩 생성 실패(키워드 폴백 가능):', err?.message || err);
            }
        }

        const emoRecord = {
            id: generateId('emo'),
            character: item.character,
            category: item.category,
            emoji: DUCKY_CATEGORIES[item.category].emoji,
            importance: item.importance,
            summary: item.summary,
            summary_ko: '', // UI 표시 전용 한글 번역 (프롬프트 주입·임베딩 절대 미사용)
            quote: item.quote,
            keywords: item.keywords,
            msgRange: [startIdx, endIdx],
            registered_turn: currentTurn,
            last_processed_turn: currentTurn,
            last_boosted_turn: -1,
            max_turns: maxTurns,          // 10점이면 null (∞)
            remaining_turns: maxTurns,    // 10점이면 null (∞)
            recall_count: 0,
            is_active: true,
            is_resolved: false,
            is_pinned: false,
            embedding,
            embeddingDim,
            embeddingModel: GEMINI_EMBEDDING_MODEL,
            createdAt: now + idx,
            updatedAt: now + idx,
        };

        store.ducky.push(emoRecord);
        added.push(emoRecord);
    }

    // 3. 동일 감정 포화 감쇠 (Saturation Decay): 동일 캐릭터·동일 카테고리 활성 3개 이상 누적 시 가장 오래된 비고정 감정 -3대화 가속 차감
    const { saturatedCount } = applyDuckySaturationDecay(store.ducky);

    await saveChatStore(expectedChatKey);
    return { added, resolvedCount, saturatedCount };
}

/**
 * 배치 한글 번역 결과를 각 감정기억의 UI 전용 필드(summary_ko)에 저장
 * @param {Record<string, string>} translationMap
 * @param {string} [expectedChatKey]
 * @returns {Promise<number>} 저장된 건수
 */
export async function saveDuckyTranslationsBatch(translationMap, expectedChatKey) {
    if (expectedChatKey && getCurrentChatKey() !== expectedChatKey) return 0;
    const store = getChatStore();
    if (!store || !Array.isArray(store.ducky)) return 0;

    let savedCount = 0;
    const now = Date.now();
    for (const emo of store.ducky) {
        if (!emo || !emo.id) continue;
        const translated = translationMap?.[emo.id];
        if (typeof translated === 'string' && translated.trim()) {
            emo.summary_ko = translated.trim();
            emo.updatedAt = now;
            savedCount++;
        }
    }

    if (savedCount > 0) {
        await saveChatStore(expectedChatKey);
    }
    return savedCount;
}

/**
 * 1대화(유저1 + 캐릭터1 왕복 턴) 경과에 따른 활성 감정 수명(remaining_turns) 차감 및 만료 비활성화
 * - 반드시 감정이 등록된 시점의 채팅 턴(registered_turn) 이후 경과된 턴만 차감
 * - 남은 대화가 0 이하가 되면 삭제하지 않고 자동으로 is_active: false 처리
 * @param {any[]} [chatOverride]
 * @returns {Promise<{ decayedCount: number, expiredCount: number, currentTurn: number }>}
 */
export async function syncDuckyTurnDecay(chatOverride) {
    const store = getChatStore();
    if (!store || !Array.isArray(store.ducky) || store.ducky.length === 0) {
        return { decayedCount: 0, expiredCount: 0, currentTurn: 0 };
    }

    const currentTurn = countCompletedDialogueTurns(chatOverride);
    let decayedCount = 0;
    let expiredCount = 0;
    let touched = false;

    for (const emo of store.ducky) {
        if (!emo) continue;

        if (typeof emo.registered_turn === 'number' && currentTurn < emo.registered_turn) {
            emo.registered_turn = currentTurn;
            emo.last_processed_turn = currentTurn;
            touched = true;
        } else if (typeof emo.last_processed_turn === 'number' && currentTurn < emo.last_processed_turn) {
            emo.last_processed_turn = Math.max(emo.registered_turn ?? 0, currentTurn);
            touched = true;
        }

        if (!emo.is_active || emo.is_resolved) continue;

        if (emo.is_pinned || Number(emo.importance) >= 10 || emo.max_turns === null) {
            emo.last_processed_turn = Math.max(emo.registered_turn ?? currentTurn, currentTurn);
            continue;
        }

        const baseTurn = Math.max(
            Number(emo.registered_turn ?? currentTurn),
            Number(emo.last_processed_turn ?? emo.registered_turn ?? currentTurn),
        );

        if (currentTurn > baseTurn) {
            const elapsed = currentTurn - baseTurn;
            const prevRem = Number.isFinite(Number(emo.remaining_turns))
                ? Number(emo.remaining_turns)
                : getInitialLifespanTurns(emo.importance) || 10;
            const nextRem = Math.max(0, prevRem - elapsed);

            emo.remaining_turns = nextRem;
            emo.last_processed_turn = currentTurn;
            emo.updatedAt = Date.now();
            decayedCount++;
            touched = true;

            if (nextRem <= 0) {
                emo.is_active = false;
                expiredCount++;
            }
        }
    }

    if (touched) {
        await saveChatStore();
    }
    return { decayedCount, expiredCount, currentTurn };
}

/**
 * 회상 보너스(Recall Boost):
 * - 비고정(!is_pinned) 활성 감정이 RAG 검색을 통해 실제 프롬프트에 동적 주입되면 남은 대화를 +3대화 연장
 * - 단, 해당 중요도의 초기 최대 수명(max_turns)을 초과하지 않으며, 동일 턴 중복 가산 방지
 * @param {string[]} injectedEmotionIds
 * @param {any[]} [chatOverride]
 * @returns {Promise<number>} 보너스가 적용된 감정 개수
 */
export async function applyDuckyRecallBoost(injectedEmotionIds, chatOverride) {
    if (!Array.isArray(injectedEmotionIds) || injectedEmotionIds.length === 0) return 0;
    const store = getChatStore();
    if (!store || !Array.isArray(store.ducky)) return 0;

    const currentTurn = countCompletedDialogueTurns(chatOverride);
    const idSet = new Set(injectedEmotionIds);
    let boosted = 0;

    for (const emo of store.ducky) {
        if (!emo || !idSet.has(emo.id)) continue;
        if (!emo.is_active || emo.is_resolved || emo.is_pinned) continue;
        if (Number(emo.importance) >= 10 || emo.max_turns === null) continue;
        if (emo.last_boosted_turn === currentTurn) continue;

        const maxCap = getInitialLifespanTurns(emo.importance) || 10;
        const curRem = Number.isFinite(Number(emo.remaining_turns)) ? Number(emo.remaining_turns) : maxCap;
        emo.max_turns = maxCap;
        emo.remaining_turns = Math.min(maxCap, curRem + 3);
        emo.last_boosted_turn = currentTurn;
        emo.recall_count = (Number(emo.recall_count) || 0) + 1;
        emo.updatedAt = Date.now();
        boosted++;
    }

    if (boosted > 0) {
        await saveChatStore();
    }
    return boosted;
}

/**
 * 감정기억 항목 수정 (내용·대사·카테고리·중요도 편집)
 * - 영문 summary 수정 시 summary_ko를 자동 초기화하여 [🌐 번역] 버튼 재노출
 * - 내용(summary, quote, category, character) 수정 시 gemini-embedding-001 자동 재임베딩 수행
 * - 중요도(importance) 수정 시 새 중요도에 맞는 초기 수명으로 남은 대화(remaining_turns) 즉시 재계산 및 만료 비활성 항목 자동 재활성화
 * @param {string} id
 * @param {{
 *   character?: string,
 *   category?: string,
 *   importance?: number,
 *   summary?: string,
 *   quote?: string,
 *   keywords?: string[],
 * }} patch
 */
export async function editDuckyEmotionAndReembed(id, patch) {
    const store = getChatStore();
    if (!store || !Array.isArray(store.ducky)) {
        throw new Error('활성화된 1:1 채팅이 없습니다.');
    }

    const target = store.ducky.find((e) => e && e.id === id);
    if (!target) {
        throw new Error('수정할 감정기억 항목을 찾을 수 없습니다.');
    }

    const prevSummary = String(target.summary || '');
    const prevContentSig = `${target.character}|${target.category}|${target.summary}|${target.quote}`;
    const prevImportance = Number(target.importance);

    if (patch.character !== undefined && String(patch.character).trim()) {
        target.character = String(patch.character).trim();
    }
    if (patch.category !== undefined) {
        target.category = normalizeDuckyCategory(patch.category);
        target.emoji = DUCKY_CATEGORIES[target.category].emoji;
    }
    if (patch.summary !== undefined) {
        const nextSummary = stripParentheticalKorean(String(patch.summary).trim());
        target.summary = nextSummary;
        // 영문 본문이 변경되면 기존 한글 번역(summary_ko) 초기화 → 재번역 버튼 자동 재노출
        if (nextSummary !== prevSummary) {
            target.summary_ko = '';
        }
    }
    if (patch.quote !== undefined) {
        target.quote = String(patch.quote).trim();
    }
    if (patch.keywords !== undefined) {
        target.keywords = sanitizeKeywordArray(patch.keywords, 5);
    } else if (patch.summary !== undefined || patch.quote !== undefined) {
        target.keywords = sanitizeKeywordArray(tokenizeBilingual(`${target.summary} ${target.quote}`).slice(0, 5), 5);
    }

    let importanceChanged = false;
    if (patch.importance !== undefined) {
        const nextImp = clampNumber(
            Math.round(Number(patch.importance) || target.importance),
            1,
            10,
            target.importance,
        );
        if (nextImp !== prevImportance) {
            importanceChanged = true;
            target.importance = nextImp;
            const currentTurn = countCompletedDialogueTurns();
            const newMax = getInitialLifespanTurns(nextImp);
            target.max_turns = newMax;
            target.remaining_turns = newMax;
            target.last_processed_turn = currentTurn;
            if (!target.is_active && !target.is_resolved) {
                target.is_active = true;
            }
        }
    }

    target.updatedAt = Date.now();
    const nextContentSig = `${target.character}|${target.category}|${target.summary}|${target.quote}`;
    let reembedded = false;
    let embedError;

    if (prevContentSig !== nextContentSig || !Array.isArray(target.embedding) || target.embedding.length === 0) {
        try {
            const emb = await embedDocument(buildEmotionEmbeddingText(target));
            target.embedding = emb.values;
            target.embeddingDim = emb.dimension;
            target.embeddingModel = emb.model;
            reembedded = true;
        } catch (err) {
            embedError = err?.message || String(err);
        }
    }

    await saveChatStore();
    return { item: target, reembedded, importanceChanged, embedError };
}

/**
 * 감정기억 상태 토글 (📌 고정 / ✅ 해소 / 👁️ 활성)
 * @param {string} id
 * @param {'is_pinned'|'is_resolved'|'is_active'} field
 */
export async function toggleDuckyEmotionFlag(id, field) {
    const store = getChatStore();
    if (!store || !Array.isArray(store.ducky)) return null;

    const target = store.ducky.find((e) => e && e.id === id);
    if (!target) return null;

    const currentTurn = countCompletedDialogueTurns();

    if (field === 'is_pinned') {
        target.is_pinned = !target.is_pinned;
        if (target.is_pinned) {
            target.is_active = true;
            target.is_resolved = false;
        }
    } else if (field === 'is_resolved') {
        target.is_resolved = !target.is_resolved;
        if (target.is_resolved) {
            target.is_active = false;
            target.resolved_at_turn = currentTurn;
        } else {
            target.is_active = true;
            const maxCap = getInitialLifespanTurns(target.importance);
            if (maxCap !== null && (!target.remaining_turns || target.remaining_turns <= 0)) {
                target.remaining_turns = maxCap;
            }
            target.last_processed_turn = currentTurn;
        }
    } else if (field === 'is_active') {
        target.is_active = !target.is_active;
        if (target.is_active) {
            if (target.is_resolved) target.is_resolved = false;
            const maxCap = getInitialLifespanTurns(target.importance);
            if (maxCap !== null && (!target.remaining_turns || target.remaining_turns <= 0)) {
                target.remaining_turns = maxCap;
            }
            target.last_processed_turn = currentTurn;
        }
    }

    target.updatedAt = Date.now();
    await saveChatStore();
    return target;
}

/**
 * 감정기억 삭제
 * @param {string} id
 */
export async function deleteDuckyEmotion(id) {
    const store = getChatStore();
    if (!store || !Array.isArray(store.ducky)) return false;

    const before = store.ducky.length;
    store.ducky = store.ducky.filter((e) => e && e.id !== id);
    if (store.ducky.length !== before) {
        await saveChatStore();
        return true;
    }
    return false;
}

/**
 * 상단 고정 주입용 핵심 감정(Core Emotional Imprints) 선별
 * - 고착화 방지 ① 카테고리 다양성 캡 (Diversity Cap):
 *   * 사용자가 직접 📌 Pin 고정한 활성 감정은 우선 존중하여 모두 포함
 *   * 자동 선별 슬롯(상위 topLimit=3개)은 동일한 감정 카테고리당 최대 1개까지만 선택하여 입체적 내면 유지
 * - 고착화 방지 ③ 성격 필터 메타 지시문 (~20토큰):
 *   * <core_emotional_imprints> 블록 최상단에 DUCKY_PERSONA_FILTER_DIRECTIVE 고정 삽입
 * @param {number} [topLimit=3]
 * @returns {{ blockText: string, coreIds: Set<string>, items: any[] }}
 */
export function selectCoreEmotionalImprints(topLimit = 3, maxValidMsgIndex = Infinity) {
    const store = getChatStore();
    if (!store || !Array.isArray(store.ducky) || store.ducky.length === 0) {
        return { blockText: '', coreIds: new Set(), items: [] };
    }

    const activeList = store.ducky.filter((e) => {
        if (!e || !e.is_active || e.is_resolved || e.stale) return false;
        if (Array.isArray(e.msgRange) && Number(e.msgRange[1]) > maxValidMsgIndex) return false;
        return true;
    });
    if (activeList.length === 0) {
        return { blockText: '', coreIds: new Set(), items: [] };
    }

    // 1. 사용자 📌 Pin 고정 감정은 우선 존중
    const pinned = activeList.filter((e) => e.is_pinned);
    const usedCategories = new Set(pinned.map((e) => normalizeDuckyCategory(e.category)));

    // 2. 자동 선별 슬롯(최대 topLimit개): 중요도 내림차순, 동일 카테고리는 최대 1개까지만 허용 (Diversity Cap)
    const unpinnedSorted = activeList
        .filter((e) => !e.is_pinned)
        .sort((a, b) => {
            const impDiff = (Number(b.importance) || 0) - (Number(a.importance) || 0);
            if (impDiff !== 0) return impDiff;
            return (b.createdAt || 0) - (a.createdAt || 0);
        });

    const autoSelected = [];
    const maxAutoSlots = Math.max(0, Number(topLimit) || 3);
    for (const emo of unpinnedSorted) {
        if (autoSelected.length >= maxAutoSlots) break;
        const catKey = normalizeDuckyCategory(emo.category);
        if (usedCategories.has(catKey)) continue;
        usedCategories.add(catKey);
        autoSelected.push(emo);
    }

    const selected = [...pinned, ...autoSelected];
    const coreIds = new Set(selected.map((e) => e.id));

    const lines = selected.map((e) => formatDuckyPromptLine(e));
    const blockText =
        lines.length > 0
            ? `<core_emotional_imprints>\n${DUCKY_PERSONA_FILTER_DIRECTIVE}\n${lines.join('\n')}\n</core_emotional_imprints>`
            : '';

    return { blockText, coreIds, items: selected };
}

/**
 * 프롬프트 주입용 단일 감정기억 1줄 포맷팅 (영문 압축 요약 + 한국어 원문 대사 1줄)
 * - 토큰 보호 규칙: summary_ko(UI 전용)는 절대 프롬프트 주입에 사용하지 않음
 * @param {any} emo
 * @returns {string}
 */
export function formatDuckyPromptLine(emo) {
    const catMeta = DUCKY_CATEGORIES[normalizeDuckyCategory(emo.category)];
    const cleanSum = stripParentheticalKorean(String(emo.summary || '').trim());
    const quotePart = emo.quote ? ` | Quote: ${String(emo.quote).trim()}` : '';
    return `- [${catMeta.emoji} ${catMeta.key} | ${emo.character} | 📍${emo.importance}] ${cleanSum}${quotePart}`;
}
