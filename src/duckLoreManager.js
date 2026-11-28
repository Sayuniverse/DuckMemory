/**
 * DuckLore - 장기 서사 관리용 '세계관 수첩' 매니저
 * - 단기 변동 상태(위치·시간·의상·소지품) 대신 50~100턴 이상 장기 RP의 뼈대 3가지만 최소 토큰으로 수집·관리:
 *   ① 인물 도감 (NPCs) — 조건부 동적 로어북 주입 (언급 없을 시 주입 토큰 0) + Ducky 감정 추적 승격 + DuckBoard 카메오 고정닉 캐싱
 *   ② 복선 · 약속 (Plots) — 상단 캐시 영역 주입 + resolved_plot_ids 자동 회수 + 비공개(is_private) 복선 DuckBoard 유출 원천 차단
 *   ③ 영구 설정 변화 (Permanent Changes) — 상단 캐시 영역 주입 + 관계 격변(is_major_relationship_shift) 시 personaAnchor 갱신 추천 배너
 * - 채팅 분기(Branch/Checkpoint) 및 메시지 삭제(MESSAGE_DELETED) 완벽 동기화: chat_metadata.duckMemory.duckLore 저장
 */

import {
    enforcePersonaAnchorWordLimit,
    ensureTrackedCharacters,
    getPersonaAnchors,
    savePersonaAnchors,
    updateTrackedCharactersManual,
} from './duckyManager.js';
import { getChatStore, saveChatStore } from './memoryManager.js';
import { getCurrentChatKey, getParticipantNames } from './stBridge.js';
import { generateId, stripKoreanParticle, stripParentheticalKorean, tokenizeBilingual } from './utils.js';

/** 복선·약속 3종 고정 카테고리 메타데이터 */
export const DUCKLORE_PLOT_CATEGORIES = Object.freeze({
    promise: Object.freeze({
        key: 'promise',
        emoji: '🤝',
        labelKo: '약속',
    }),
    foreshadow: Object.freeze({
        key: 'foreshadow',
        emoji: '🔍',
        labelKo: '복선·비밀',
    }),
    crisis: Object.freeze({
        key: 'crisis',
        emoji: '⚠️',
        labelKo: '위기·목표',
    }),
});

/**
 * 빈 DuckLore 스토어 생성
 */
export function createEmptyDuckLore() {
    return {
        npcs: [],
        plots: [],
        permanentChanges: [],
        anchorUpdateSuggested: false,
        anchorUpdateReason: '',
        updatedAt: 0,
    };
}

/**
 * 복선 카테고리 정규화
 * @param {string} raw
 * @returns {'promise'|'foreshadow'|'crisis'}
 */
export function normalizePlotCategory(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean === 'promise' || /promise|vow|date|deal|agreement|약속|맹세/.test(clean)) return 'promise';
    if (clean === 'crisis' || /crisis|danger|threat|goal|deadline|mission|위기|목표|위협/.test(clean)) return 'crisis';
    return 'foreshadow';
}

/**
 * "English Name (한국어)" 형태의 문자열에서 영문/한글 이름을 분리 보조
 * @param {string} rawNameEn
 * @param {string} rawNameKo
 * @returns {{ name_en: string, name_ko: string }}
 */
export function normalizeNpcNames(rawNameEn = '', rawNameKo = '') {
    let en = String(rawNameEn || '').trim();
    let ko = String(rawNameKo || '').trim();

    const parenMatch = en.match(/^([^(]+)\(([^)]*[가-힣][^)]*)\)/);
    if (parenMatch) {
        if (!ko) ko = parenMatch[2].trim();
        en = parenMatch[1].trim();
    }
    if (!en && /[a-zA-Z]/.test(ko) && !/[가-힣]/.test(ko)) {
        en = ko;
        ko = '';
    }
    if (!ko && /[가-힣]/.test(en) && !/[a-zA-Z]/.test(en)) {
        ko = en;
    }
    en = stripParentheticalKorean(en).trim();
    return {
        name_en: en || ko,
        name_ko: ko,
    };
}

/**
 * 기존/신규 채팅의 duckLore 객체 하위 호환 보정 (인플레이스 정규화)
 * @param {any} rawLore
 */
export function normalizeDuckLoreStore(rawLore) {
    if (!rawLore || typeof rawLore !== 'object' || Array.isArray(rawLore)) {
        return createEmptyDuckLore();
    }

    if (!Array.isArray(rawLore.npcs)) rawLore.npcs = [];
    if (!Array.isArray(rawLore.plots)) rawLore.plots = [];
    if (!Array.isArray(rawLore.permanentChanges)) rawLore.permanentChanges = [];
    if (typeof rawLore.anchorUpdateSuggested !== 'boolean') rawLore.anchorUpdateSuggested = false;
    if (typeof rawLore.anchorUpdateReason !== 'string') rawLore.anchorUpdateReason = '';
    if (typeof rawLore.updatedAt !== 'number') rawLore.updatedAt = 0;

    for (const n of rawLore.npcs) {
        if (!n || typeof n !== 'object') continue;
        if (!n.id) n.id = generateId('npc');
        const names = normalizeNpcNames(n.name_en || n.name || '', n.name_ko || '');
        n.name_en = names.name_en;
        n.name_ko = names.name_ko;
        if (typeof n.role !== 'string') n.role = '';
        if (typeof n.role_ko !== 'string') n.role_ko = '';
        if (typeof n.traits !== 'string') n.traits = '';
        if (typeof n.traits_ko !== 'string') n.traits_ko = '';
        if (typeof n.relationship !== 'string') n.relationship = '';
        if (typeof n.relationship_ko !== 'string') n.relationship_ko = '';
        if (typeof n.boardNick !== 'string') n.boardNick = '';
        if (!Number.isFinite(Number(n.first_seen_msg_id))) n.first_seen_msg_id = 0;
        if (typeof n.is_active !== 'boolean') n.is_active = true;
    }

    for (const p of rawLore.plots) {
        if (!p || typeof p !== 'object') continue;
        if (!p.id) p.id = generateId('plot');
        p.category = normalizePlotCategory(p.category);
        if (typeof p.summary !== 'string') p.summary = '';
        if (typeof p.summary_ko !== 'string') p.summary_ko = '';
        if (typeof p.is_private !== 'boolean') p.is_private = false;
        if (typeof p.is_resolved !== 'boolean') p.is_resolved = false;
        if (!Number.isFinite(Number(p.created_msg_id))) p.created_msg_id = 0;
        if (p.resolved_msg_id !== null && !Number.isFinite(Number(p.resolved_msg_id))) p.resolved_msg_id = null;
        if (typeof p.is_active !== 'boolean') p.is_active = true;
    }

    for (const c of rawLore.permanentChanges) {
        if (!c || typeof c !== 'object') continue;
        if (!c.id) c.id = generateId('perm');
        if (typeof c.fact !== 'string') c.fact = '';
        if (typeof c.fact_ko !== 'string') c.fact_ko = '';
        if (!Number.isFinite(Number(c.created_msg_id))) c.created_msg_id = 0;
        if (typeof c.is_active !== 'boolean') c.is_active = true;
    }

    return rawLore;
}

/**
 * 현재 채팅의 DuckLore 스토어 안전 조회
 */
export function getDuckLoreStore() {
    const store = getChatStore();
    if (!store) return null;
    store.duckLore = normalizeDuckLoreStore(store.duckLore);
    return store.duckLore;
}

/**
 * NPC의 표시 대표 이름 반환 (한글 우선, 없으면 영문)
 * @param {any} npc
 * @returns {string}
 */
export function getNpcPrimaryName(npc) {
    if (!npc) return '';
    return String(npc.name_ko || npc.name_en || '').trim();
}

/**
 * 요약 프롬프트 전달용 초압축 미해결 복선 1줄 리스트 생성 (`id | 핵심 5단어 이내`)
 * @returns {string}
 */
export function buildCompactActivePlotsList() {
    const lore = getDuckLoreStore();
    if (!lore || lore.plots.length === 0) return '';

    const activeUnresolved = lore.plots.filter((p) => p && p.is_active && !p.is_resolved && !p.stale && p.summary);
    if (activeUnresolved.length === 0) return '';

    return activeUnresolved
        .map((p) => {
            const cleanWords = stripParentheticalKorean(p.summary)
                .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
                .split(/\s+/)
                .filter((w) => w.length >= 2)
                .slice(0, 5);
            const compact = cleanWords.join(' ') || p.summary.slice(0, 30);
            return `${p.id} | ${compact}`;
        })
        .join('\n');
}

/**
 * 요약 프롬프트 전달용 기존 등록 NPC 초경량 목록 (중복 생성 방지용 1줄)
 * @returns {string}
 */
export function buildCompactKnownNpcsList() {
    const lore = getDuckLoreStore();
    if (!lore || lore.npcs.length === 0) return '';
    const active = lore.npcs.filter((n) => n && !n.stale && (n.name_en || n.name_ko));
    if (active.length === 0) return '';
    return active
        .slice(0, 15)
        .map((n) => (n.name_ko && n.name_en && n.name_ko !== n.name_en ? `${n.name_en} (${n.name_ko})` : n.name_en || n.name_ko))
        .join(', ');
}

/**
 * 단일 호출(1-Call) 요약 응답의 `lore_updates` 및 `resolved_plot_ids` 차분 반영
 * @param {{
 *   msgRange: [number, number],
 *   loreUpdates?: { npcs_upsert?: any[], new_plots?: any[], new_permanent_changes?: any[] },
 *   resolvedPlotIds?: string[],
 * }} payload
 * @param {string} [expectedChatKey]
 */
export async function processSummarizerDuckLoreOutput(payload, expectedChatKey) {
    if (expectedChatKey && getCurrentChatKey() !== expectedChatKey) {
        return { upsertedNpcIds: [], addedPlotIds: [], addedPermIds: [], resolvedCount: 0, majorShift: false };
    }
    const store = getChatStore();
    if (!store) {
        return { upsertedNpcIds: [], addedPlotIds: [], addedPermIds: [], resolvedCount: 0, majorShift: false };
    }
    const lore = normalizeDuckLoreStore(store.duckLore);
    store.duckLore = lore;

    const [startIdx, endIdx] = Array.isArray(payload.msgRange)
        ? [Number(payload.msgRange[0]) || 0, Number(payload.msgRange[1]) || 0]
        : [0, 0];
    const now = Date.now();

    const { userName, charName } = getParticipantNames();
    const mainProtagonistLower = new Set(
        [userName, charName]
            .flatMap((n) => String(n || '').split(/\s*(?:&|\/|,|·|\+|and)\s*/i))
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
    );
    const trackedSetLower = new Set(ensureTrackedCharacters().map((c) => String(c || '').trim().toLowerCase()));

    // 동일 구간 재요약 시 해당 구간에서 신규 생성됐던 항목 교체(수동 생성 제외)
    lore.npcs = lore.npcs.filter(
        (n) => n.is_manual || !(Array.isArray(n.msgRange) && n.msgRange[0] === startIdx && n.msgRange[1] === endIdx),
    );
    lore.plots = lore.plots.filter(
        (p) => p.is_manual || !(Array.isArray(p.msgRange) && p.msgRange[0] === startIdx && p.msgRange[1] === endIdx),
    );
    lore.permanentChanges = lore.permanentChanges.filter(
        (c) => c.is_manual || !(Array.isArray(c.msgRange) && c.msgRange[0] === startIdx && c.msgRange[1] === endIdx),
    );

    let resolvedCount = 0;
    const resolvedIdSet = new Set(
        (Array.isArray(payload.resolvedPlotIds) ? payload.resolvedPlotIds : [])
            .map((id) => String(id || '').trim())
            .filter(Boolean),
    );
    if (resolvedIdSet.size > 0) {
        for (const plot of lore.plots) {
            if (plot && resolvedIdSet.has(plot.id) && !plot.is_resolved) {
                plot.is_resolved = true;
                plot.resolved_msg_id = endIdx;
                plot.resolved_by_range = [startIdx, endIdx];
                plot.updatedAt = now;
                resolvedCount++;
            }
        }
    }

    const updates = payload.loreUpdates && typeof payload.loreUpdates === 'object' ? payload.loreUpdates : {};
    const rawNpcs = Array.isArray(updates.npcs_upsert ?? updates.npcsUpsert)
        ? updates.npcs_upsert ?? updates.npcsUpsert
        : [];
    const rawPlots = Array.isArray(updates.new_plots ?? updates.newPlots) ? updates.new_plots ?? updates.newPlots : [];
    const rawPerms = Array.isArray(updates.new_permanent_changes ?? updates.newPermanentChanges)
        ? updates.new_permanent_changes ?? updates.newPermanentChanges
        : [];

    const upsertedNpcIds = [];
    const addedPlotIds = [];
    const addedPermIds = [];
    let majorShift = false;

    // 1. NPC 도감 차분 Upsert (일회성 무명 엑스트라 및 메인 주인공 배제)
    for (const raw of rawNpcs) {
        if (!raw || typeof raw !== 'object') continue;
        const { name_en, name_ko } = normalizeNpcNames(raw.name_en || raw.name || '', raw.name_ko || '');
        if (!name_en && !name_ko) continue;

        const enLower = name_en.toLowerCase();
        const koLower = name_ko.toLowerCase();

        // 무명 일회성 엑스트라 방어
        if (
            /^(extra|passerby|staff|clerk|waiter|guard|student|resident|unknown|행인|점원|직원|학생|경비|손님|엑스트라)$/i.test(
                name_en || name_ko,
            )
        ) {
            continue;
        }

        // 기존 NPC 매칭 확인
        const existing = lore.npcs.find((n) => {
            if (!n) return false;
            if (enLower && n.name_en && n.name_en.toLowerCase() === enLower) return true;
            if (koLower && n.name_ko && n.name_ko.toLowerCase() === koLower) return true;
            return false;
        });

        // 메인 주인공({{user}} / {{char}})이거나 이미 기본 추적 캐릭터인데 기존 NPC가 아니면 제외
        if (!existing) {
            if ((enLower && mainProtagonistLower.has(enLower)) || (koLower && mainProtagonistLower.has(koLower))) {
                continue;
            }
            if (
                ((enLower && trackedSetLower.has(enLower)) || (koLower && trackedSetLower.has(koLower))) &&
                !lore.npcs.some(
                    (n) =>
                        (enLower && n.name_en?.toLowerCase() === enLower) ||
                        (koLower && n.name_ko?.toLowerCase() === koLower),
                )
            ) {
                continue;
            }
        }

        const nextRole = String(raw.role || '').trim();
        const nextTraits = String(raw.traits || '').trim();
        const nextRel = String(raw.relationship || '').trim();

        if (existing) {
            existing.prevSnapshot = {
                role: existing.role,
                role_ko: existing.role_ko,
                traits: existing.traits,
                traits_ko: existing.traits_ko,
                relationship: existing.relationship,
                relationship_ko: existing.relationship_ko,
            };
            existing.last_updated_range = [startIdx, endIdx];
            if (name_en && !existing.name_en) existing.name_en = name_en;
            if (name_ko && !existing.name_ko) existing.name_ko = name_ko;
            if (nextRole && nextRole !== existing.role) {
                existing.role = nextRole;
                existing.role_ko = '';
            }
            if (nextTraits && nextTraits !== existing.traits) {
                existing.traits = nextTraits;
                existing.traits_ko = '';
            }
            if (nextRel && nextRel !== existing.relationship) {
                existing.relationship = nextRel;
                existing.relationship_ko = '';
            }
            existing.stale = false;
            existing.updatedAt = now;
            upsertedNpcIds.push(existing.id);
        } else {
            const created = {
                id: generateId('npc'),
                name_en,
                name_ko,
                role: nextRole,
                role_ko: '',
                traits: nextTraits,
                traits_ko: '',
                relationship: nextRel,
                relationship_ko: '',
                boardNick: '',
                first_seen_msg_id: startIdx,
                msgRange: [startIdx, endIdx],
                is_active: true,
                is_manual: false,
                stale: false,
                createdAt: now,
                updatedAt: now,
            };
            lore.npcs.push(created);
            upsertedNpcIds.push(created.id);
        }
    }

    // 2. 신규 복선·약속 추가 (동일 문장 중복 방지)
    for (const raw of rawPlots) {
        if (!raw || typeof raw !== 'object') continue;
        const summary = String(raw.summary || '').trim();
        if (!summary || summary.length < 5) continue;

        const normSig = stripParentheticalKorean(summary).toLowerCase();
        const duplicate = lore.plots.some(
            (p) => p && !p.is_resolved && stripParentheticalKorean(p.summary).toLowerCase() === normSig,
        );
        if (duplicate) continue;

        const plot = {
            id: generateId('plot'),
            category: normalizePlotCategory(raw.category),
            summary,
            summary_ko: '',
            is_private: Boolean(raw.is_private ?? raw.isPrivate),
            is_resolved: false,
            created_msg_id: startIdx,
            msgRange: [startIdx, endIdx],
            resolved_msg_id: null,
            is_active: true,
            is_manual: false,
            stale: false,
            createdAt: now,
            updatedAt: now,
        };
        lore.plots.push(plot);
        addedPlotIds.push(plot.id);
    }

    // 3. 신규 영구 설정 변화 추가 + 중대 관계 격변 시 personaAnchor 업데이트 추천 활성화
    for (const raw of rawPerms) {
        if (!raw || (typeof raw !== 'object' && typeof raw !== 'string')) continue;
        const fact = typeof raw === 'string' ? raw.trim() : String(raw.fact || raw.summary || '').trim();
        if (!fact || fact.length < 5) continue;

        const normFact = stripParentheticalKorean(fact).toLowerCase();
        if (lore.permanentChanges.some((c) => c && stripParentheticalKorean(c.fact).toLowerCase() === normFact)) {
            continue;
        }

        const isMajorShift =
            typeof raw === 'object' && Boolean(raw.is_major_relationship_shift ?? raw.isMajorRelationshipShift);
        const perm = {
            id: generateId('perm'),
            fact,
            fact_ko: '',
            is_major_relationship_shift: isMajorShift,
            created_msg_id: startIdx,
            msgRange: [startIdx, endIdx],
            is_active: true,
            is_manual: false,
            stale: false,
            createdAt: now,
            updatedAt: now,
        };
        lore.permanentChanges.push(perm);
        addedPermIds.push(perm.id);

        if (isMajorShift) {
            majorShift = true;
            lore.anchorUpdateSuggested = true;
            lore.anchorUpdateReason = fact;
        }
    }

    if (upsertedNpcIds.length > 0 || addedPlotIds.length > 0 || addedPermIds.length > 0 || resolvedCount > 0) {
        lore.updatedAt = now;
        await saveChatStore(expectedChatKey);
    }

    return {
        upsertedNpcIds,
        addedPlotIds,
        addedPermIds,
        resolvedCount,
        majorShift,
    };
}

/**
 * 상단 고정 영역(프롬프트 캐시 친화) 주입용 `<world_lore_and_plots>` 블록 생성
 * - 활성 영구 설정 변화 전체 + 활성 미해결 핵심 복선·약속 상위 5개
 * - 영문 원문 전용 주입 (_ko 번역문 절대 미사용)
 * @param {number} [maxValidMsgIndex=Infinity]
 * @returns {{ blockText: string, permanentCount: number, plotCount: number, permanentItems: any[], plotItems: any[] }}
 */
export function buildWorldLoreAndPlotsBlock(maxValidMsgIndex = Infinity) {
    const lore = getDuckLoreStore();
    if (!lore) {
        return { blockText: '', permanentCount: 0, plotCount: 0, permanentItems: [], plotItems: [] };
    }

    const activePerms = lore.permanentChanges.filter((c) => {
        if (!c || !c.is_active || c.stale || !c.fact) return false;
        if (!c.is_manual && Number(c.created_msg_id) > maxValidMsgIndex) return false;
        if (!c.is_manual && Array.isArray(c.msgRange) && Number(c.msgRange[1]) > maxValidMsgIndex) return false;
        return true;
    });

    const activePlots = lore.plots
        .filter((p) => {
            if (!p || !p.is_active || p.is_resolved || p.stale || !p.summary) return false;
            if (!p.is_manual && Number(p.created_msg_id) > maxValidMsgIndex) return false;
            if (!p.is_manual && Array.isArray(p.msgRange) && Number(p.msgRange[1]) > maxValidMsgIndex) return false;
            return true;
        })
        .slice(-5);

    if (activePerms.length === 0 && activePlots.length === 0) {
        return { blockText: '', permanentCount: 0, plotCount: 0, permanentItems: [], plotItems: [] };
    }

    const sections = [];
    if (activePerms.length > 0) {
        const permLines = activePerms.map((c) => `- ${stripParentheticalKorean(c.fact)}`);
        sections.push(`[Permanent World & Relationship Changes]\n${permLines.join('\n')}`);
    }
    if (activePlots.length > 0) {
        const plotLines = activePlots.map((p) => {
            const privTag = p.is_private ? ' [secret]' : '';
            return `- [${p.category}${privTag}] ${stripParentheticalKorean(p.summary)}`;
        });
        sections.push(`[Active Core Plots & Promises]\n${plotLines.join('\n')}`);
    }

    return {
        blockText: `<world_lore_and_plots>\n${sections.join('\n\n')}\n</world_lore_and_plots>`,
        permanentCount: activePerms.length,
        plotCount: activePlots.length,
        permanentItems: activePerms,
        plotItems: activePlots,
    };
}

/**
 * 조건부 동적 로어북 방식: 최근 2~3개 메시지 원문 + 이번 턴 검색 기억(recalled_memories)에서
 * 실제로 이름(name_ko 또는 name_en)이 언급된 활성 NPC만 감지하여 `<mentioned_npcs>` 1줄 프로필 생성
 * - 미언급 시 빈 문자열 반환 (NPC 주입 토큰 0원 방어)
 * @param {{
 *   recentChatMessages?: any[],
 *   recalledTexts?: string[],
 *   maxValidMsgIndex?: number,
 * }} params
 * @returns {{ blockText: string, matchedNpcs: Array<{ id: string, name_ko: string, name_en: string, role: string, matchedKeyword: string, line: string }> }}
 */
export function buildMentionedNpcsBlock(params = {}) {
    const lore = getDuckLoreStore();
    if (!lore || lore.npcs.length === 0) {
        return { blockText: '', matchedNpcs: [] };
    }

    const maxValidIdx = params.maxValidMsgIndex ?? Infinity;
    const activeNpcs = lore.npcs.filter((n) => {
        if (!n || !n.is_active || n.stale || (!n.name_en && !n.name_ko)) return false;
        if (!n.is_manual && Number(n.first_seen_msg_id) > maxValidIdx) return false;
        if (!n.is_manual && Array.isArray(n.msgRange) && Number(n.msgRange[1]) > maxValidIdx) return false;
        return true;
    });

    if (activeNpcs.length === 0) {
        return { blockText: '', matchedNpcs: [] };
    }

    const recentMsgs = Array.isArray(params.recentChatMessages) ? params.recentChatMessages : [];
    const recentSlice = recentMsgs
        .filter((m) => m && !m.is_system && String(m.mes || '').trim())
        .slice(-3)
        .map((m) => String(m.mes || ''));
    const recalledTexts = Array.isArray(params.recalledTexts) ? params.recalledTexts : [];

    const scanCorpusRaw = [...recentSlice, ...recalledTexts].join('\n');
    if (!scanCorpusRaw.trim()) {
        return { blockText: '', matchedNpcs: [] };
    }

    const corpusLower = scanCorpusRaw.toLowerCase();
    const corpusTokenSet = new Set(tokenizeBilingual(scanCorpusRaw));

    const matchedNpcs = [];
    for (const npc of activeNpcs) {
        let matchedKeyword = '';

        // 1. 한글 이름 매칭 (전체 이름 및 성을 제외한 2글자 이상 이름/조사 제거 토큰 매칭)
        const koClean = String(npc.name_ko || '').trim();
        if (koClean) {
            const koParts = koClean.split(/\s+/).filter((p) => p.length >= 2);
            const candidatesKo = [koClean, ...koParts];
            // 3글자 한국어 성명(예: 김태호)인 경우 이름 2글자(태호) 부름도 함께 감지
            if (/^[가-힣]{3}$/.test(koClean)) {
                candidatesKo.push(koClean.slice(1));
            }
            for (const cand of candidatesKo) {
                const candLower = cand.toLowerCase();
                const stripped = stripKoreanParticle(candLower);
                if (corpusLower.includes(candLower) || corpusTokenSet.has(stripped)) {
                    matchedKeyword = cand;
                    break;
                }
            }
        }

        // 2. 영문 이름 매칭 (전체 영문명 또는 3글자 이상 고유 이름 단어 경계 매칭)
        if (!matchedKeyword && npc.name_en) {
            const enClean = stripParentheticalKorean(npc.name_en).trim();
            if (enClean) {
                const enLower = enClean.toLowerCase();
                if (enLower.length >= 2 && corpusLower.includes(enLower)) {
                    matchedKeyword = enClean;
                } else {
                    const enTokens = enLower
                        .split(/[\s-]+/)
                        .filter((t) => t.length >= 3 && !/^(mr|ms|mrs|dr|prof|sir|lady|team|leader|boss|captain)$/.test(t));
                    const hitToken = enTokens.find((t) => corpusTokenSet.has(t));
                    if (hitToken) {
                        matchedKeyword = hitToken;
                    }
                }
            }
        }

        if (!matchedKeyword) continue;

        const nameDisplay =
            npc.name_en && npc.name_ko && npc.name_en !== npc.name_ko
                ? `${stripParentheticalKorean(npc.name_en)} (${npc.name_ko})`
                : npc.name_en || npc.name_ko;
        const rolePart = npc.role ? ` [${stripParentheticalKorean(npc.role)}]` : '';
        const traitsPart = npc.traits ? ` ${stripParentheticalKorean(npc.traits)}` : '';
        const relPart = npc.relationship ? ` | Rel: ${stripParentheticalKorean(npc.relationship)}` : '';
        const line = `- ${nameDisplay}${rolePart}:${traitsPart}${relPart}`.trim();

        matchedNpcs.push({
            id: npc.id,
            name_ko: npc.name_ko,
            name_en: npc.name_en,
            role: npc.role,
            matchedKeyword,
            line,
        });
    }

    if (matchedNpcs.length === 0) {
        return { blockText: '', matchedNpcs: [] };
    }

    return {
        blockText: `<mentioned_npcs>\n${matchedNpcs.map((m) => m.line).join('\n')}\n</mentioned_npcs>`,
        matchedNpcs,
    };
}

/**
 * DuckBoard 전달용 초경량 DuckLore 컨텍스트 추출
 * - 영구 설정 변화: 활성 항목 전체
 * - 공개 복선·약속: is_private === false && !is_resolved && is_active 항목만 엄격 필터링 (비공개 복선 100% 차단!)
 * - 활성 NPC 도감: 이름 | 역할 | 1줄 특징 | 기존 boardNick 초압축 포맷
 */
export function buildDuckLoreContextForBoard(maxValidMsgIndex = Infinity) {
    const lore = getDuckLoreStore();
    if (!lore) {
        return {
            permanentLines: [],
            publicPlotLines: [],
            activeNpcs: [],
            npcRosterLines: [],
        };
    }

    const permanentLines = lore.permanentChanges
        .filter((c) => c && c.is_active && !c.stale && c.fact && (c.is_manual || Number(c.created_msg_id) <= maxValidMsgIndex))
        .map((c) => `- ${stripParentheticalKorean(c.fact)}`);

    // 사생활 보호(Fog of War) 핵심: is_private === true 인 비밀 복선/약속은 DuckBoard 입력에서 100% 제외!
    const publicPlotLines = lore.plots
        .filter(
            (p) =>
                p &&
                p.is_active &&
                !p.is_resolved &&
                !p.stale &&
                p.is_private === false &&
                p.summary &&
                (p.is_manual || Number(p.created_msg_id) <= maxValidMsgIndex),
        )
        .slice(-5)
        .map((p) => `- [${p.category}] ${stripParentheticalKorean(p.summary)}`);

    const activeNpcs = lore.npcs
        .filter(
            (n) =>
                n &&
                n.is_active &&
                !n.stale &&
                (n.name_ko || n.name_en) &&
                (n.is_manual || Number(n.first_seen_msg_id) <= maxValidMsgIndex),
        )
        .slice(-10);

    const npcRosterLines = activeNpcs.map((n) => {
        const displayName = n.name_ko || n.name_en;
        const role = stripParentheticalKorean(n.role || 'resident');
        const traits = stripParentheticalKorean(n.traits || '').slice(0, 65);
        const nickInfo = n.boardNick ? `boardNick="${n.boardNick}"` : 'boardNick=(unassigned)';
        return `${n.id} | ${displayName} | ${role} | ${traits} | ${nickInfo}`;
    });

    return {
        permanentLines,
        publicPlotLines,
        activeNpcs,
        npcRosterLines,
    };
}

/**
 * DuckBoard에서 NPC 카메오 등판 시 생성된 고정 닉네임을 해당 NPC에 영구 캐싱
 * @param {string} npcId
 * @param {string} boardNick
 * @param {string} [charFixedNick]
 */
export async function cacheNpcBoardNick(npcId, boardNick, charFixedNick = '') {
    const lore = getDuckLoreStore();
    if (!lore || !npcId) return '';

    const npc = lore.npcs.find((n) => n && n.id === npcId);
    if (!npc) return '';

    if (npc.boardNick) {
        return npc.boardNick;
    }

    let cleanNick = String(boardNick || '').trim();
    if (!cleanNick) {
        const base = (npc.name_ko || npc.role || npc.name_en || '주민').replace(/\s+/g, '').slice(0, 6);
        cleanNick = `${base}_현장`;
    }
    if (charFixedNick && cleanNick === charFixedNick) {
        cleanNick = `${cleanNick}_동료`;
    }

    npc.boardNick = cleanNick;
    npc.updatedAt = Date.now();
    lore.updatedAt = Date.now();
    await saveChatStore();
    return npc.boardNick;
}

/**
 * 해당 NPC가 현재 Ducky 감정 추적 대상(trackedChars)에 포함되어 있는지 확인
 * @param {any} npc
 * @param {string[]} [trackedList]
 */
export function isNpcTrackedInDucky(npc, trackedList) {
    if (!npc) return false;
    const tracked = Array.isArray(trackedList) ? trackedList : ensureTrackedCharacters();
    const lowerSet = new Set(tracked.map((t) => String(t || '').trim().toLowerCase()));
    if (npc.name_ko && lowerSet.has(npc.name_ko.trim().toLowerCase())) return true;
    if (npc.name_en && lowerSet.has(npc.name_en.trim().toLowerCase())) return true;
    return false;
}

/**
 * [🐤 감정 추적] 원클릭 승격/해제 토글
 * - 승격 시 trackedChars에 즉시 추가하고, NPC의 role/traits 기반 초경량 personaAnchor 초기값(12~15단어) 자동 세팅
 * @param {string} npcId
 * @returns {Promise<{ tracked: boolean, trackedName: string, trackedChars: string[] } | null>}
 */
export async function toggleNpcDuckyTracking(npcId) {
    const lore = getDuckLoreStore();
    if (!lore) return null;
    const npc = lore.npcs.find((n) => n && n.id === npcId);
    if (!npc) return null;

    const currentTracked = ensureTrackedCharacters();
    const targetName = getNpcPrimaryName(npc);
    if (!targetName) return null;

    const currentlyTracked = isNpcTrackedInDucky(npc, currentTracked);

    if (currentlyTracked) {
        if (currentTracked.length <= 1) {
            throw new Error('최소 1명의 추적 캐릭터는 유지되어야 합니다.');
        }
        const nextList = currentTracked.filter((t) => {
            const tl = t.trim().toLowerCase();
            return tl !== String(npc.name_ko || '').trim().toLowerCase() && tl !== String(npc.name_en || '').trim().toLowerCase();
        });
        const savedList = await updateTrackedCharactersManual(nextList);
        return { tracked: false, trackedName: targetName, trackedChars: savedList };
    }

    const nextList = [...currentTracked, targetName];
    const savedList = await updateTrackedCharactersManual(nextList);

    // 해당 NPC의 personaAnchor가 비어 있으면 NPC 도감의 role + traits로 12~15단어 초기 앵커 자동 세팅
    const anchors = getPersonaAnchors();
    if (!anchors[targetName]) {
        const seedSource = [
            stripParentheticalKorean(npc.role || ''),
            stripParentheticalKorean(npc.traits || ''),
            'natural Korean tone',
        ]
            .filter(Boolean)
            .join(', ');
        const initialAnchor = enforcePersonaAnchorWordLimit(
            seedSource || `${stripParentheticalKorean(npc.name_en || targetName)} supporting character voice and distinct Korean tone`,
            15,
        );
        await savePersonaAnchors({ [targetName]: initialAnchor }, { markInitialized: true });
    }

    return { tracked: true, trackedName: targetName, trackedChars: savedList };
}

/**
 * 관계 격변 시 노출되는 personaAnchor 갱신 추천 배너 닫기/해제
 */
export async function dismissAnchorUpdateSuggestion() {
    const lore = getDuckLoreStore();
    if (!lore) return;
    lore.anchorUpdateSuggested = false;
    lore.anchorUpdateReason = '';
    lore.updatedAt = Date.now();
    await saveChatStore();
}

/**
 * 미번역 DuckLore 항목 개수 및 키 목록 집계 (배치 1-Call 한글 번역용)
 * @param {{ section?: 'npc'|'plot'|'perm', itemId?: string }} [filter]
 * @returns {Array<{ key: string, section: 'npc'|'plot'|'perm', id: string, fieldKo: string, textEn: string }>}
 */
export function collectUntranslatedDuckLoreFields(filter = {}) {
    const lore = getDuckLoreStore();
    if (!lore) return [];

    const tasks = [];
    const matchTarget = (sec, id) =>
        (!filter.section || filter.section === sec) && (!filter.itemId || filter.itemId === id);

    for (const n of lore.npcs) {
        if (!n || !matchTarget('npc', n.id)) continue;
        if (n.role && (!n.role_ko || Boolean(filter.itemId))) {
            tasks.push({ key: `${n.id}__role`, section: 'npc', id: n.id, fieldKo: 'role_ko', textEn: n.role });
        }
        if (n.traits && (!n.traits_ko || Boolean(filter.itemId))) {
            tasks.push({ key: `${n.id}__traits`, section: 'npc', id: n.id, fieldKo: 'traits_ko', textEn: n.traits });
        }
        if (n.relationship && (!n.relationship_ko || Boolean(filter.itemId))) {
            tasks.push({
                key: `${n.id}__rel`,
                section: 'npc',
                id: n.id,
                fieldKo: 'relationship_ko',
                textEn: n.relationship,
            });
        }
    }

    for (const p of lore.plots) {
        if (!p || !matchTarget('plot', p.id)) continue;
        if (p.summary && (!p.summary_ko || Boolean(filter.itemId))) {
            tasks.push({ key: `${p.id}__summary`, section: 'plot', id: p.id, fieldKo: 'summary_ko', textEn: p.summary });
        }
    }

    for (const c of lore.permanentChanges) {
        if (!c || !matchTarget('perm', c.id)) continue;
        if (c.fact && (!c.fact_ko || Boolean(filter.itemId))) {
            tasks.push({ key: `${c.id}__fact`, section: 'perm', id: c.id, fieldKo: 'fact_ko', textEn: c.fact });
        }
    }

    return tasks;
}

/**
 * 미번역 DuckLore 카드(아이템 단위) 총 건수 반환
 */
export function countUntranslatedDuckLoreItems() {
    const lore = getDuckLoreStore();
    if (!lore) return 0;
    let count = 0;
    for (const n of lore.npcs) {
        if (!n) continue;
        const needs =
            (n.role && !n.role_ko) || (n.traits && !n.traits_ko) || (n.relationship && !n.relationship_ko);
        if (needs) count++;
    }
    for (const p of lore.plots) {
        if (p && p.summary && !p.summary_ko) count++;
    }
    for (const c of lore.permanentChanges) {
        if (c && c.fact && !c.fact_ko) count++;
    }
    return count;
}

/**
 * 배치 번역된 한글 문자열 맵을 DuckLore의 _ko UI 전용 필드에 반영
 * @param {Record<string, string>} translatedMap
 * @param {Array<{ key: string, section: 'npc'|'plot'|'perm', id: string, fieldKo: string }>} tasks
 * @param {string} [expectedChatKey]
 */
export async function saveDuckLoreTranslationsBatch(translatedMap, tasks, expectedChatKey) {
    if (expectedChatKey && getCurrentChatKey() !== expectedChatKey) return 0;
    const lore = getDuckLoreStore();
    if (!lore || !translatedMap) return 0;

    let applied = 0;
    const now = Date.now();
    for (const t of tasks) {
        const val = translatedMap[t.key];
        if (typeof val !== 'string' || !val.trim()) continue;
        const list =
            t.section === 'npc' ? lore.npcs : t.section === 'plot' ? lore.plots : lore.permanentChanges;
        const target = list.find((x) => x && x.id === t.id);
        if (target) {
            target[t.fieldKo] = val.trim();
            target.updatedAt = now;
            applied++;
        }
    }

    if (applied > 0) {
        lore.updatedAt = now;
        await saveChatStore(expectedChatKey);
    }
    return applied;
}

/**
 * 수동 항목 추가 (`[+ 수동 추가]`)
 * @param {'npc'|'plot'|'perm'} section
 * @param {Record<string, any>} data
 */
export async function addDuckLoreItemManual(section, data = {}) {
    const lore = getDuckLoreStore();
    if (!lore) throw new Error('활성화된 1:1 채팅이 없습니다.');
    const now = Date.now();

    if (section === 'npc') {
        const { name_en, name_ko } = normalizeNpcNames(data.name_en || '', data.name_ko || '');
        if (!name_en && !name_ko) throw new Error('인물 이름(한글 또는 영문)을 입력해 주세요.');
        const item = {
            id: generateId('npc'),
            name_en,
            name_ko,
            role: String(data.role || '').trim(),
            role_ko: String(data.role_ko || '').trim(),
            traits: String(data.traits || '').trim(),
            traits_ko: String(data.traits_ko || '').trim(),
            relationship: String(data.relationship || '').trim(),
            relationship_ko: String(data.relationship_ko || '').trim(),
            boardNick: String(data.boardNick || '').trim(),
            first_seen_msg_id: 0,
            msgRange: null,
            is_active: true,
            is_manual: true,
            stale: false,
            createdAt: now,
            updatedAt: now,
        };
        lore.npcs.unshift(item);
        lore.updatedAt = now;
        await saveChatStore();
        return item;
    }

    if (section === 'plot') {
        const summary = String(data.summary || '').trim();
        if (!summary) throw new Error('복선·약속 내용을 입력해 주세요.');
        const item = {
            id: generateId('plot'),
            category: normalizePlotCategory(data.category),
            summary,
            summary_ko: String(data.summary_ko || '').trim(),
            is_private: Boolean(data.is_private),
            is_resolved: false,
            created_msg_id: 0,
            msgRange: null,
            resolved_msg_id: null,
            is_active: true,
            is_manual: true,
            stale: false,
            createdAt: now,
            updatedAt: now,
        };
        lore.plots.unshift(item);
        lore.updatedAt = now;
        await saveChatStore();
        return item;
    }

    const fact = String(data.fact || '').trim();
    if (!fact) throw new Error('영구 설정 변화 내용을 입력해 주세요.');
    const item = {
        id: generateId('perm'),
        fact,
        fact_ko: String(data.fact_ko || '').trim(),
        is_major_relationship_shift: Boolean(data.is_major_relationship_shift),
        created_msg_id: 0,
        msgRange: null,
        is_active: true,
        is_manual: true,
        stale: false,
        createdAt: now,
        updatedAt: now,
    };
    lore.permanentChanges.unshift(item);
    lore.updatedAt = now;
    await saveChatStore();
    return item;
}

/**
 * DuckLore 항목 수정 (`[✏️]`)
 * - 영문 원문이 변경되면 해당 _ko 번역을 자동 초기화하여 재번역 유도 (수동으로 한글을 함께 입력한 경우는 반영)
 */
export async function editDuckLoreItem(section, id, patch = {}) {
    const lore = getDuckLoreStore();
    if (!lore) throw new Error('활성화된 1:1 채팅이 없습니다.');
    const now = Date.now();

    if (section === 'npc') {
        const target = lore.npcs.find((n) => n && n.id === id);
        if (!target) throw new Error('인물을 찾을 수 없습니다.');
        const names = normalizeNpcNames(patch.name_en ?? target.name_en, patch.name_ko ?? target.name_ko);
        if (!names.name_en && !names.name_ko) throw new Error('이름을 비울 수 없습니다.');
        target.name_en = names.name_en;
        target.name_ko = names.name_ko;
        if (patch.role !== undefined) {
            const next = String(patch.role).trim();
            if (next !== target.role) target.role_ko = '';
            target.role = next;
        }
        if (patch.traits !== undefined) {
            const next = String(patch.traits).trim();
            if (next !== target.traits) target.traits_ko = '';
            target.traits = next;
        }
        if (patch.relationship !== undefined) {
            const next = String(patch.relationship).trim();
            if (next !== target.relationship) target.relationship_ko = '';
            target.relationship = next;
        }
        if (patch.boardNick !== undefined) {
            target.boardNick = String(patch.boardNick).trim();
        }
        target.updatedAt = now;
        lore.updatedAt = now;
        await saveChatStore();
        return target;
    }

    if (section === 'plot') {
        const target = lore.plots.find((p) => p && p.id === id);
        if (!target) throw new Error('복선·약속을 찾을 수 없습니다.');
        if (patch.category !== undefined) target.category = normalizePlotCategory(patch.category);
        if (patch.summary !== undefined) {
            const next = String(patch.summary).trim();
            if (!next) throw new Error('내용을 입력해 주세요.');
            if (next !== target.summary) target.summary_ko = '';
            target.summary = next;
        }
        if (patch.is_private !== undefined) target.is_private = Boolean(patch.is_private);
        target.updatedAt = now;
        lore.updatedAt = now;
        await saveChatStore();
        return target;
    }

    const target = lore.permanentChanges.find((c) => c && c.id === id);
    if (!target) throw new Error('영구 설정 항목을 찾을 수 없습니다.');
    if (patch.fact !== undefined) {
        const next = String(patch.fact).trim();
        if (!next) throw new Error('내용을 입력해 주세요.');
        if (next !== target.fact) target.fact_ko = '';
        target.fact = next;
    }
    target.updatedAt = now;
    lore.updatedAt = now;
    await saveChatStore();
    return target;
}

/**
 * DuckLore 항목 상태 토글 (`is_active` / `is_private` / `is_resolved`)
 */
export async function toggleDuckLoreFlag(section, id, field) {
    const lore = getDuckLoreStore();
    if (!lore) return null;
    const list = section === 'npc' ? lore.npcs : section === 'plot' ? lore.plots : lore.permanentChanges;
    const target = list.find((x) => x && x.id === id);
    if (!target) return null;

    target[field] = !target[field];
    if (section === 'plot' && field === 'is_resolved' && !target.is_resolved) {
        target.resolved_msg_id = null;
        delete target.resolved_by_range;
    }
    target.updatedAt = Date.now();
    lore.updatedAt = Date.now();
    await saveChatStore();
    return target;
}

/**
 * DuckLore 항목 삭제 (`[🗑️]`)
 */
export async function deleteDuckLoreItem(section, id) {
    const lore = getDuckLoreStore();
    if (!lore) return false;
    const key = section === 'npc' ? 'npcs' : section === 'plot' ? 'plots' : 'permanentChanges';
    const before = lore[key].length;
    lore[key] = lore[key].filter((x) => x && x.id !== id);
    if (lore[key].length !== before) {
        lore.updatedAt = Date.now();
        await saveChatStore();
        return true;
    }
    return false;
}

/**
 * 메시지 삭제(`MESSAGE_DELETED`) 또는 기억 삭제 시 DuckLore 데이터 롤백·동기화
 * @param {any} store
 * @param {{ chatLen: number, cutoff: number, staleRangeKeys?: Set<string> }} opts
 * @returns {number} 변경 건수
 */
export function syncDuckLoreOnMessageDeleted(store, opts) {
    if (!store || !store.duckLore) return 0;
    const lore = normalizeDuckLoreStore(store.duckLore);
    const { chatLen, cutoff, staleRangeKeys = new Set() } = opts;
    let changed = 0;

    const isOutOfBounds = (createdMsgId, msgRange) => {
        if (Number(createdMsgId) >= chatLen || Number(createdMsgId) >= cutoff) return true;
        if (Array.isArray(msgRange)) {
            if (msgRange[0] >= chatLen || msgRange[1] >= chatLen || msgRange[0] >= cutoff) return true;
        }
        return false;
    };

    // 1. NPC 동기화 (삭제 구간에서 새로 등장한 자동 추출 NPC 제거, 기존 NPC가 삭제 구간에서 갱신됐으면 이전 스냅샷 복원)
    const removedNpcNamesLower = new Set();
    lore.npcs = lore.npcs.filter((n) => {
        if (!n) return false;
        if (!n.is_manual && isOutOfBounds(n.first_seen_msg_id, n.msgRange)) {
            if (n.name_ko) removedNpcNamesLower.add(n.name_ko.toLowerCase());
            if (n.name_en) removedNpcNamesLower.add(n.name_en.toLowerCase());
            changed++;
            return false;
        }
        if (Array.isArray(n.last_updated_range) && n.prevSnapshot) {
            const [uStart, uEnd] = n.last_updated_range;
            if (uStart >= chatLen || uEnd >= chatLen || uStart >= cutoff || staleRangeKeys.has(`${uStart}:${uEnd}`)) {
                Object.assign(n, n.prevSnapshot);
                delete n.prevSnapshot;
                delete n.last_updated_range;
                changed++;
            }
        }
        return true;
    });

    if (removedNpcNamesLower.size > 0 && Array.isArray(store.trackedChars) && store.trackedChars.length > 1) {
        const filteredTracked = store.trackedChars.filter((c) => !removedNpcNamesLower.has(String(c || '').toLowerCase()));
        if (filteredTracked.length >= 1 && filteredTracked.length !== store.trackedChars.length) {
            store.trackedChars = filteredTracked;
            changed++;
        }
    }

    // 2. 복선·약속 동기화 (삭제 구간 신규 복선 제거 + 삭제 구간에서 회수됐던 이전 복선 미해결 상태로 복원)
    lore.plots = lore.plots.filter((p) => {
        if (!p) return false;
        if (!p.is_manual && isOutOfBounds(p.created_msg_id, p.msgRange)) {
            changed++;
            return false;
        }
        if (Array.isArray(p.resolved_by_range)) {
            const [rStart, rEnd] = p.resolved_by_range;
            if (rStart >= chatLen || rEnd >= chatLen || rStart >= cutoff || staleRangeKeys.has(`${rStart}:${rEnd}`)) {
                p.is_resolved = false;
                p.resolved_msg_id = null;
                delete p.resolved_by_range;
                changed++;
            }
        } else if (p.is_resolved && p.resolved_msg_id !== null && Number(p.resolved_msg_id) >= Math.min(chatLen, cutoff)) {
            p.is_resolved = false;
            p.resolved_msg_id = null;
            changed++;
        }
        return true;
    });

    // 3. 영구 설정 변화 동기화
    lore.permanentChanges = lore.permanentChanges.filter((c) => {
        if (!c) return false;
        if (!c.is_manual && isOutOfBounds(c.created_msg_id, c.msgRange)) {
            changed++;
            return false;
        }
        return true;
    });

    if (
        lore.anchorUpdateSuggested &&
        !lore.permanentChanges.some((c) => c && c.is_active && c.is_major_relationship_shift)
    ) {
        lore.anchorUpdateSuggested = false;
        lore.anchorUpdateReason = '';
        changed++;
    }

    if (changed > 0) {
        lore.updatedAt = Date.now();
    }
    return changed;
}
