/**
 * DuckMemory 채팅별 기억 저장소 관리 (`chat_metadata`)
 * - 채팅 분기(Checkpoint / Branch) 시 기억 데이터 자동 분기 지원
 * - 기억 CRUD, Pin/Mute 토글, 수정 시 자동 재임베딩, 상태 시트 관리, 실패 큐 관리
 * - MESSAGE_DELETED / MESSAGE_SWIPED / MESSAGE_EDITED 동기화
 * - JSON 백업 내보내기/가져오기 (Gemini API Key 및 자격증명 원천 제외 보장)
 */

import { GEMINI_EMBEDDING_MODEL, METADATA_KEY, SCHEMA_VERSION } from './constants.js';
import { embedDocument } from './embedder.js';
import {
    getChatMetadata,
    getCurrentChatKey,
    getSTContext,
    isOneToOneChat,
    persistChatMetadata,
} from './stBridge.js';
import {
    generateId,
    hashText,
    normalizeSummaryLines,
    sanitizeKeywordArray,
    stripParentheticalKorean,
} from './utils.js';

const FORBIDDEN_KEY_PATTERN = /(apikey|api_key|secret|token|password|credential|authorization)/i;

/**
 * 장면 공개 범위(scene_visibility) 정규화 ("PUBLIC" | "SEMI_PUBLIC" | "PRIVATE")
 * @param {unknown} raw
 * @returns {'PUBLIC'|'SEMI_PUBLIC'|'PRIVATE'}
 */
export function normalizeSceneVisibility(raw) {
    const val = String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (val === 'PRIVATE') return 'PRIVATE';
    if (val === 'SEMI_PUBLIC' || val === 'SEMIPUBLIC') return 'SEMI_PUBLIC';
    return 'PUBLIC';
}

/**
 * 소지품 문자열/배열에서 앞의 +/- 기호를 제거하고, '-'로 시작하던(삭제/소모된) 항목은 아예 목록에서 제외
 * @param {string | string[]} rawInv
 * @param {string[]} [manuallyRemoved=[]]
 * @returns {string}
 */
export function cleanInventoryString(rawInv, manuallyRemoved = []) {
    const removedSet = new Set(
        (Array.isArray(manuallyRemoved) ? manuallyRemoved : [])
            .map((s) => String(s || '').trim().toLowerCase())
            .filter(Boolean),
    );
    const items = Array.isArray(rawInv)
        ? rawInv
        : String(rawInv || '')
              .split(/,\s*/)
              .filter(Boolean);

    const activeMap = new Map();
    for (const rawItem of items) {
        const trimmed = stripParentheticalKorean(String(rawItem || '').trim());
        if (!trimmed || /^(null|none|n\/a|unchanged)$/i.test(trimmed)) continue;
        // '-'로 시작하는 항목은 삭제된 소지품이므로 목록에서 아예 제거
        if (trimmed.startsWith('-')) {
            const targetKey = trimmed.replace(/^[-+\s]+/, '').trim().toLowerCase();
            if (targetKey) activeMap.delete(targetKey);
            continue;
        }
        const cleanItem = trimmed.replace(/^[+\s]+/, '').trim();
        if (!cleanItem) continue;
        const lowerKey = cleanItem.toLowerCase();
        if (removedSet.has(lowerKey)) continue;
        activeMap.set(lowerKey, cleanItem);
    }
    return Array.from(activeMap.values()).join(', ');
}

/**
 * 빈 상태 시트 생성 (캐릭터/사용자 의상 및 소지품 분리)
 */
export function createEmptyStateSheet() {
    return {
        location: '',
        time: '',
        charOutfit: '',
        userOutfit: '',
        charInventory: '',
        userInventory: '',
        inventory: '', // 구버전 호환 미러
        manuallyRemovedItems: [],
        relationship: '',
        goalsPromises: '',
        updatedAt: 0,
    };
}

/**
 * 빈 DuckBoard 커뮤니티 데이터 생성 (채팅별 chat_metadata.duckMemory.duckBoard 저장)
 */
export function createEmptyDuckBoard() {
    return {
        galleryName: '',
        charFixedNick: '',
        userNick: 'ㅇㅇ(118.235)',
        categories: [],
        categoriesInitialized: false,
        batchSeq: 0,
        lastSceneVisibility: 'PUBLIC',
        lastGeneratedMsgId: -1,
        posts: [],
        pendingRumors: [],
        updatedAt: 0,
    };
}

/**
 * 빈 채팅 기억 스토어 생성
 */
export function createEmptyStore() {
    return {
        version: SCHEMA_VERSION,
        chatKey: getCurrentChatKey(),
        lastSummarizedIndex: -1,
        deletedRanges: [],
        memories: [],
        chapters: [],
        ducky: [],
        trackedChars: [],
        trackedCharsInitialized: false,
        personaAnchors: {},
        personaAnchorsInitialized: false,
        stateSheet: createEmptyStateSheet(),
        failedQueue: [],
        lastInjectionDebug: null,
        duckBoard: createEmptyDuckBoard(),
    };
}

/**
 * 현재 채팅의 DuckMemory 스토어 안전 조회 및 스키마 보정
 * (chatMetadata 참조를 장기 보관하지 않고 매번 getChatMetadata()에서 최신 참조 조회)
 * @returns {ReturnType<typeof createEmptyStore> | null}
 */
export function getChatStore() {
    if (!isOneToOneChat()) return null;
    const meta = getChatMetadata();
    if (!meta) return null;

    if (!meta[METADATA_KEY] || typeof meta[METADATA_KEY] !== 'object') {
        meta[METADATA_KEY] = createEmptyStore();
    }

    const store = meta[METADATA_KEY];
    if (typeof store.version !== 'number') store.version = SCHEMA_VERSION;
    if (typeof store.lastSummarizedIndex !== 'number') store.lastSummarizedIndex = -1;
    if (!Array.isArray(store.deletedRanges)) store.deletedRanges = [];
    if (!Array.isArray(store.memories)) store.memories = [];
    if (!Array.isArray(store.chapters)) store.chapters = [];
    if (!Array.isArray(store.ducky)) {
        store.ducky = [];
    } else {
        // 기존 채팅 데이터 하위 호환성 보장: summary_ko 등 신규 필드 안전 초기화
        for (const emo of store.ducky) {
            if (!emo || typeof emo !== 'object') continue;
            if (typeof emo.summary_ko !== 'string') emo.summary_ko = '';
            if (!Array.isArray(emo.keywords)) emo.keywords = [];
            if (typeof emo.is_active !== 'boolean') emo.is_active = !emo.is_resolved;
            if (typeof emo.is_resolved !== 'boolean') emo.is_resolved = false;
            if (typeof emo.is_pinned !== 'boolean') emo.is_pinned = false;
        }
    }
    if (!Array.isArray(store.trackedChars)) store.trackedChars = [];
    if (typeof store.trackedCharsInitialized !== 'boolean') {
        store.trackedCharsInitialized = store.trackedChars.length > 0;
    }
    if (!store.personaAnchors || typeof store.personaAnchors !== 'object' || Array.isArray(store.personaAnchors)) {
        store.personaAnchors = {};
    }
    if (typeof store.personaAnchorsInitialized !== 'boolean') {
        store.personaAnchorsInitialized = Object.keys(store.personaAnchors).length > 0;
    }
    if (!store.stateSheet || typeof store.stateSheet !== 'object') {
        store.stateSheet = createEmptyStateSheet();
    } else {
        const rawSS = store.stateSheet;
        const manuallyRemoved = Array.isArray(rawSS.manuallyRemovedItems) ? rawSS.manuallyRemovedItems : [];
        // 구버전 단일 inventory 필드가 있고 charInventory가 비어 있으면 자동 마이그레이션
        const migratedCharInv = rawSS.charInventory || rawSS.inventory || '';
        const cleanCharInv = cleanInventoryString(migratedCharInv, manuallyRemoved);
        const cleanUserInv = cleanInventoryString(rawSS.userInventory || '', manuallyRemoved);
        store.stateSheet = {
            ...createEmptyStateSheet(),
            ...rawSS,
            location: stripParentheticalKorean(rawSS.location || ''),
            time: stripParentheticalKorean(rawSS.time || ''),
            charOutfit: stripParentheticalKorean(rawSS.charOutfit || ''),
            userOutfit: stripParentheticalKorean(rawSS.userOutfit || ''),
            charInventory: cleanCharInv,
            userInventory: cleanUserInv,
            inventory: cleanCharInv,
            manuallyRemovedItems: manuallyRemoved,
            relationship: stripParentheticalKorean(rawSS.relationship || ''),
            goalsPromises: stripParentheticalKorean(rawSS.goalsPromises || ''),
        };
    }

    // 비정상적으로 짧게 잘린 기존 챕터(예: 600토큰 제한 시절 30자 미만으로 절단된 챕터) 자동 감지 →
    // stale 표시 및 원본 단기 기억들의 compressedInto를 해제하여 장기기억 누락 방지
    for (const chap of store.chapters) {
        const cleanChapSum = stripParentheticalKorean(chap.summary || '');
        if (cleanChapSum.length < 30) {
            chap.stale = true;
            for (const m of store.memories) {
                if (m.compressedInto === chap.id) {
                    m.compressedInto = null;
                }
            }
        }
    }
    if (!Array.isArray(store.failedQueue)) store.failedQueue = [];
    if (!store.duckBoard || typeof store.duckBoard !== 'object') {
        store.duckBoard = createEmptyDuckBoard();
    } else {
        const rawBoard = store.duckBoard;
        const categories = Array.isArray(rawBoard.categories)
            ? rawBoard.categories.map((c) => String(c || '').trim()).filter(Boolean)
            : [];
        const batchSeq = Number.isFinite(Number(rawBoard.batchSeq)) ? Number(rawBoard.batchSeq) : 0;
        const posts = Array.isArray(rawBoard.posts) ? rawBoard.posts : [];
        for (let idx = 0; idx < posts.length; idx++) {
            const p = posts[idx];
            if (!p || typeof p !== 'object') continue;
            if (!Number.isFinite(Number(p.batchIndex))) p.batchIndex = batchSeq;
            if (!Number.isFinite(Number(p.staggerIndex))) p.staggerIndex = idx % 10;
            const pAuthor = String(p.author || '').trim();
            if (!Array.isArray(p.comments)) {
                p.comments = [];
            } else {
                for (const c of p.comments) {
                    if (!c || typeof c !== 'object') continue;
                    c.isOp = Boolean(c.isOp) || (Boolean(pAuthor) && String(c.author || '').trim() === pAuthor);
                }
            }
        }
        const ctx = getSTContext();
        const maxValidMsgId = Array.isArray(ctx?.chat) ? ctx.chat.length - 1 : null;
        const rawLastGen = Number(rawBoard.lastGeneratedMsgId);
        let lastGeneratedMsgId = Number.isFinite(rawLastGen) ? Math.trunc(rawLastGen) : -1;
        if (lastGeneratedMsgId < -1) lastGeneratedMsgId = -1;
        if (maxValidMsgId !== null && lastGeneratedMsgId > maxValidMsgId) {
            lastGeneratedMsgId = maxValidMsgId;
        }
        store.duckBoard = {
            ...createEmptyDuckBoard(),
            ...rawBoard,
            categories,
            categoriesInitialized:
                typeof rawBoard.categoriesInitialized === 'boolean'
                    ? rawBoard.categoriesInitialized
                    : categories.length > 0,
            batchSeq,
            lastSceneVisibility: normalizeSceneVisibility(rawBoard.lastSceneVisibility),
            lastGeneratedMsgId,
            posts,
            pendingRumors: Array.isArray(rawBoard.pendingRumors) ? rawBoard.pendingRumors : [],
        };
    }
    store.chatKey = getCurrentChatKey();

    return store;
}

/**
 * 변경된 chat_metadata 영구 저장
 * @param {string} [expectedChatKey] - 비동기 작업 시 채팅 전환 경합 방지용
 * @returns {Promise<boolean>}
 */
export async function saveChatStore(expectedChatKey) {
    if (expectedChatKey && getCurrentChatKey() !== expectedChatKey) {
        console.warn('[DuckMemory] 비동기 저장 중 채팅방이 변경되어 쓰기를 취소했습니다.');
        return false;
    }
    await persistChatMetadata();
    return true;
}

/**
 * 저장된 기억들의 최대 msgRange[1] 및 삭제된 구간을 고려해 lastSummarizedIndex 계산
 * - 사용자가 요약 항목을 삭제했더라도 lastSummarizedIndex가 과거로 되돌아가 임의 재요약되지 않도록 보호
 * @param {ReturnType<typeof createEmptyStore>} store
 * @param {{ allowShrink?: boolean, maxAllowedIndex?: number }} [options]
 */
export function recalculateLastSummarizedIndex(store, options = {}) {
    let maxIdx = options.allowShrink ? -1 : (typeof store.lastSummarizedIndex === 'number' ? store.lastSummarizedIndex : -1);
    for (const m of store.memories) {
        if (!m.stale && Array.isArray(m.msgRange) && Number.isFinite(m.msgRange[1])) {
            if (m.msgRange[1] > maxIdx) maxIdx = m.msgRange[1];
        }
    }
    if (Array.isArray(store.deletedRanges)) {
        for (const r of store.deletedRanges) {
            if (Array.isArray(r) && Number.isFinite(r[1]) && r[1] > maxIdx) {
                maxIdx = r[1];
            }
        }
    }
    if (typeof options.maxAllowedIndex === 'number' && maxIdx > options.maxAllowedIndex) {
        maxIdx = options.maxAllowedIndex;
    }
    store.lastSummarizedIndex = maxIdx;
}

/**
 * 새 사건 기억 추가 + 상태 시트 반영
 * @param {{
 *   msgRange: [number, number],
 *   anchorHashes?: { startIndex: number, endIndex: number, endHash: string },
 *   summary: string,
 *   timeLocation?: string,
 *   keywordsEn?: string[],
 *   keywordsKo?: string[],
 *   stateUpdates?: Record<string, string>,
 *   embedding?: number[],
 *   embeddingDim?: number,
 *   embeddingModel?: string,
 * }} record
 * @param {string} [expectedChatKey]
 */
export async function addEpisodicMemory(record, expectedChatKey) {
    if (expectedChatKey && getCurrentChatKey() !== expectedChatKey) {
        return null;
    }
    const store = getChatStore();
    if (!store) return null;

    const now = Date.now();
    const rawDucky = record.ducky && typeof record.ducky === 'object' ? record.ducky : null;
    const ducky = rawDucky
        ? {
              emotionEmoji: String(rawDucky.emotionEmoji || rawDucky.emotion_emoji || '💭').trim(),
              emotionLabelKo: String(rawDucky.emotionLabelKo || rawDucky.emotion_label_ko || '').trim(),
              charQuote: String(rawDucky.charQuote || rawDucky.char_quote || '').trim(),
              personalityAndRelationshipKo: String(
                  rawDucky.personalityAndRelationshipKo || rawDucky.personality_and_relationship_ko || '',
              ).trim(),
              characterInsightEn: stripParentheticalKorean(
                  String(rawDucky.characterInsightEn || rawDucky.character_insight_en || '').trim(),
              ),
          }
        : null;

    const sceneVisibility = normalizeSceneVisibility(record.sceneVisibility ?? record.scene_visibility);

    const memory = {
        id: generateId('mem'),
        type: 'episodic',
        msgRange: [Number(record.msgRange[0]), Number(record.msgRange[1])],
        anchorHashes: record.anchorHashes || null,
        summary: normalizeSummaryLines(stripParentheticalKorean(record.summary), 8),
        summaryKo: String(record.summaryKo || '').trim(),
        sceneVisibility,
        timeLocation: stripParentheticalKorean(String(record.timeLocation || '').trim()),
        keywordsEn: sanitizeKeywordArray(record.keywordsEn, 12),
        keywordsKo: sanitizeKeywordArray(record.keywordsKo, 12),
        ducky,
        embedding: Array.isArray(record.embedding) ? record.embedding : [],
        embeddingDim: Number(record.embeddingDim || record.embedding?.length || 0),
        embeddingModel: record.embeddingModel || GEMINI_EMBEDDING_MODEL,
        pinned: false,
        muted: false,
        stale: false,
        compressedInto: null,
        createdAt: now,
        updatedAt: now,
    };

    // 동일 구간이 이미 있으면 교체, 없으면 추가
    const existingIdx = store.memories.findIndex(
        (m) => m.msgRange?.[0] === memory.msgRange[0] && m.msgRange?.[1] === memory.msgRange[1],
    );
    if (existingIdx >= 0) {
        const prev = store.memories[existingIdx];
        memory.id = prev.id;
        memory.pinned = Boolean(prev.pinned);
        memory.muted = Boolean(prev.muted);
        memory.createdAt = prev.createdAt || now;
        store.memories[existingIdx] = memory;
    } else {
        store.memories.push(memory);
        store.memories.sort((a, b) => (a.msgRange?.[0] ?? 0) - (b.msgRange?.[0] ?? 0));
    }

    // 현재 상태 시트 변경 항목만 반영 (null/빈 문자열/'unchanged'이면 기존 유지, 신규/구버전 스키마 모두 지원)
    if (record.stateUpdates && typeof record.stateUpdates === 'object') {
        const u = record.stateUpdates;
        const isMeaningful = (v) =>
            typeof v === 'string' && v.trim() !== '' && !/^(null|none|n\/a|unchanged)$/i.test(v.trim());
        let touched = false;

        if (isMeaningful(u.location)) {
            store.stateSheet.location = stripParentheticalKorean(u.location.trim());
            touched = true;
        }
        if (isMeaningful(u.time)) {
            store.stateSheet.time = stripParentheticalKorean(u.time.trim());
            touched = true;
        }

        // 의상(char_outfit / user_outfit) 업데이트
        const cOutfit = u.char_outfit ?? u.charOutfit;
        if (isMeaningful(cOutfit)) {
            store.stateSheet.charOutfit = stripParentheticalKorean(cOutfit.trim());
            touched = true;
        }
        const uOutfit = u.user_outfit ?? u.userOutfit;
        if (isMeaningful(uOutfit)) {
            store.stateSheet.userOutfit = stripParentheticalKorean(uOutfit.trim());
            touched = true;
        }

        const manuallyRemoved = Array.isArray(store.stateSheet.manuallyRemovedItems)
            ? store.stateSheet.manuallyRemovedItems
            : [];

        // 소지품(char_inventory / user_inventory): +/- 표기 없이 현재 보유 목록 전체 갱신 (삭제된 항목은 아예 제거)
        const rawCharInv = u.char_inventory ?? u.charInventory;
        if (Array.isArray(rawCharInv)) {
            store.stateSheet.charInventory = cleanInventoryString(rawCharInv, manuallyRemoved);
            store.stateSheet.inventory = store.stateSheet.charInventory;
            touched = true;
        } else if (isMeaningful(rawCharInv)) {
            store.stateSheet.charInventory = cleanInventoryString(rawCharInv, manuallyRemoved);
            store.stateSheet.inventory = store.stateSheet.charInventory;
            touched = true;
        } else if (Array.isArray(u.inventory_changes) && u.inventory_changes.length > 0) {
            const existing = store.stateSheet.charInventory
                ? store.stateSheet.charInventory.split(/,\s*/).filter(Boolean)
                : [];
            store.stateSheet.charInventory = cleanInventoryString(
                [...existing, ...u.inventory_changes],
                manuallyRemoved,
            );
            store.stateSheet.inventory = store.stateSheet.charInventory;
            touched = true;
        } else if (isMeaningful(u.inventory)) {
            store.stateSheet.charInventory = cleanInventoryString(u.inventory, manuallyRemoved);
            store.stateSheet.inventory = store.stateSheet.charInventory;
            touched = true;
        }

        const rawUserInv = u.user_inventory ?? u.userInventory;
        if (Array.isArray(rawUserInv)) {
            store.stateSheet.userInventory = cleanInventoryString(rawUserInv, manuallyRemoved);
            touched = true;
        } else if (isMeaningful(rawUserInv)) {
            store.stateSheet.userInventory = cleanInventoryString(rawUserInv, manuallyRemoved);
            touched = true;
        }

        // relationship_status 또는 구버전 relationship 지원
        const rel = u.relationship_status ?? u.relationship;
        if (isMeaningful(rel)) {
            store.stateSheet.relationship = stripParentheticalKorean(rel.trim());
            touched = true;
        }

        // active_goals_or_promises(배열) 또는 구버전 goals_promises(문자열) 지원
        const goalsArr = Array.isArray(u.active_goals_or_promises)
            ? u.active_goals_or_promises.map((x) => stripParentheticalKorean(String(x ?? '').trim())).filter(isMeaningful)
            : [];
        const gpStr = u.goals_promises ?? u.goalsPromises;
        if (goalsArr.length > 0) {
            store.stateSheet.goalsPromises = goalsArr.join('; ');
            touched = true;
        } else if (isMeaningful(gpStr)) {
            store.stateSheet.goalsPromises = stripParentheticalKorean(gpStr.trim());
            touched = true;
        }

        if (touched) {
            store.stateSheet.updatedAt = now;
        }
    }

    // 해당 구간의 실패 큐 항목 및 삭제 이력(deletedRanges) 정리
    store.failedQueue = store.failedQueue.filter(
        (f) => !(f.msgRange?.[0] === memory.msgRange[0] && f.msgRange?.[1] === memory.msgRange[1]),
    );
    if (Array.isArray(store.deletedRanges)) {
        store.deletedRanges = store.deletedRanges.filter(
            (r) => !(r?.[0] >= memory.msgRange[0] && r?.[1] <= memory.msgRange[1]),
        );
    }

    if (store.duckBoard && typeof store.duckBoard === 'object') {
        store.duckBoard.lastSceneVisibility = sceneVisibility;
    }

    recalculateLastSummarizedIndex(store);
    await saveChatStore(expectedChatKey);
    return memory;
}

/**
 * 기억 항목 수정 + 즉시 자동 재임베딩 (Auto Re-embedding)
 * @param {string} id
 * @param {{ summary: string, timeLocation?: string, keywordsEn?: string[], keywordsKo?: string[] }} patch
 * @param {'episodic'|'chapter'} [kind='episodic']
 * @returns {Promise<{ item: any, reembedded: boolean, embedError?: string }>}
 */
export async function editMemoryAndReembed(id, patch, kind = 'episodic') {
    const store = getChatStore();
    if (!store) throw new Error('활성화된 1:1 채팅이 없습니다.');

    const list = kind === 'chapter' ? store.chapters : store.memories;
    const target = list.find((item) => item.id === id);
    if (!target) throw new Error('수정할 기억 항목을 찾을 수 없습니다.');

    target.summary = normalizeSummaryLines(stripParentheticalKorean(patch.summary), kind === 'chapter' ? 12 : 8);
    if (patch.summaryKo !== undefined) {
        target.summaryKo = String(patch.summaryKo || '').trim();
    }
    if (kind === 'episodic') {
        target.timeLocation = stripParentheticalKorean(String(patch.timeLocation ?? target.timeLocation ?? '').trim());
    }
    target.keywordsEn = sanitizeKeywordArray(patch.keywordsEn ?? target.keywordsEn, 12);
    target.keywordsKo = sanitizeKeywordArray(patch.keywordsKo ?? target.keywordsKo, 12);
    target.stale = false;
    target.updatedAt = Date.now();

    let reembedded = false;
    let embedError;

    try {
        const emb = await embedDocument({
            summary: target.summary,
            timeLocation: target.timeLocation || '',
            keywordsEn: target.keywordsEn,
            keywordsKo: target.keywordsKo,
        });
        target.embedding = emb.values;
        target.embeddingDim = emb.dimension;
        target.embeddingModel = emb.model;
        reembedded = true;
    } catch (err) {
        embedError = err?.message || String(err);
    }

    await saveChatStore();
    return { item: target, reembedded, embedError };
}

/**
 * 기억 삭제
 * - 사용자가 삭제한 단기 기억 구간은 deletedRanges에 기록하고 lastSummarizedIndex를 유지하여
 *   자동 요약기가 사용자 의사에 반해 해당 구간을 임의로 다시 요약하지 않도록 보장
 * @param {string} id
 * @param {'episodic'|'chapter'} [kind='episodic']
 */
export async function deleteMemory(id, kind = 'episodic') {
    const store = getChatStore();
    if (!store) return false;

    if (kind === 'chapter') {
        const before = store.chapters.length;
        const removed = store.chapters.find((c) => c.id === id);
        store.chapters = store.chapters.filter((c) => c.id !== id);
        if (removed?.sourceMemoryIds) {
            for (const m of store.memories) {
                if (m.compressedInto === id) m.compressedInto = null;
            }
        }
        if (store.chapters.length !== before) {
            await saveChatStore();
            return true;
        }
        return false;
    }

    const target = store.memories.find((m) => m.id === id);
    if (!target) return false;

    if (Array.isArray(target.msgRange) && Number.isFinite(target.msgRange[0]) && Number.isFinite(target.msgRange[1])) {
        const [s, e] = [Number(target.msgRange[0]), Number(target.msgRange[1])];
        if (!Array.isArray(store.deletedRanges)) store.deletedRanges = [];
        if (!store.deletedRanges.some((r) => r?.[0] === s && r?.[1] === e)) {
            store.deletedRanges.push([s, e]);
            store.deletedRanges.sort((a, b) => a[0] - b[0]);
        }
        if (e > store.lastSummarizedIndex) {
            store.lastSummarizedIndex = e;
        }
    }

    store.memories = store.memories.filter((m) => m.id !== id);
    recalculateLastSummarizedIndex(store);
    await saveChatStore();
    return true;
}

/**
 * 현재 채팅의 모든 요약 기억 및 챕터 일괄 삭제
 * - 삭제된 기존 대화 구간들이 임의로 자동 재요약되지 않도록 현재까지의 범위를 deletedRanges 및 lastSummarizedIndex에 보존
 */
export async function deleteAllMemories() {
    const store = getChatStore();
    const ctx = getSTContext();
    if (!store) return { deletedMemories: 0, deletedChapters: 0 };

    const deletedMemories = store.memories.length;
    const deletedChapters = store.chapters.length;

    let maxCovered = store.lastSummarizedIndex;
    for (const m of store.memories) {
        if (Array.isArray(m.msgRange) && Number.isFinite(m.msgRange[1])) {
            if (m.msgRange[1] > maxCovered) maxCovered = m.msgRange[1];
        }
    }
    if (maxCovered < 0 && Array.isArray(ctx?.chat) && ctx.chat.length > 0) {
        maxCovered = ctx.chat.length - 1;
    }

    store.memories = [];
    store.chapters = [];
    store.ducky = [];
    store.failedQueue = [];
    if (maxCovered >= 0) {
        store.deletedRanges = [[0, maxCovered]];
        store.lastSummarizedIndex = maxCovered;
    } else {
        store.deletedRanges = [];
    }

    await saveChatStore();
    return { deletedMemories, deletedChapters };
}

/**
 * 기억/챕터의 한글 번역 본문 저장
 * @param {string} id
 * @param {string} summaryKo
 * @param {'episodic'|'chapter'} [kind='episodic']
 * @param {string} [expectedChatKey]
 */
export async function saveMemoryTranslation(id, summaryKo, kind = 'episodic', expectedChatKey) {
    if (expectedChatKey && getCurrentChatKey() !== expectedChatKey) return null;
    const store = getChatStore();
    if (!store) return null;

    const list = kind === 'chapter' ? store.chapters : store.memories;
    const target = list.find((m) => m.id === id);
    if (!target) return null;

    target.summaryKo = String(summaryKo || '').trim();
    target.updatedAt = Date.now();
    await saveChatStore(expectedChatKey);
    return target;
}

/**
 * 기억 Pin / Mute 토글
 * @param {string} id
 * @param {'pinned'|'muted'} field
 * @param {'episodic'|'chapter'} [kind='episodic']
 */
export async function toggleMemoryFlag(id, field, kind = 'episodic') {
    const store = getChatStore();
    if (!store) return null;

    const list = kind === 'chapter' ? store.chapters : store.memories;
    const target = list.find((m) => m.id === id);
    if (!target) return null;

    target[field] = !target[field];
    // Pin을 켜면 자동으로 Mute 해제, Mute를 켜면 Pin 해제
    if (field === 'pinned' && target.pinned) target.muted = false;
    if (field === 'muted' && target.muted) target.pinned = false;
    target.updatedAt = Date.now();

    await saveChatStore();
    return target;
}

/**
 * 현재 상태 시트 수동 저장
 * - 사용자가 소지품에서 삭제한 항목은 manuallyRemovedItems에 기록하여 다음 요약에서 멋대로 다시 살아나지 않도록 방지
 * @param {Partial<ReturnType<typeof createEmptyStateSheet>>} updates
 */
export async function updateStateSheetManual(updates) {
    const store = getChatStore();
    if (!store) return null;

    const prevItems = [
        ...(store.stateSheet.charInventory || '').split(/,\s*/),
        ...(store.stateSheet.userInventory || '').split(/,\s*/),
    ]
        .map((s) => s.replace(/^[-+\s]+/, '').trim().toLowerCase())
        .filter(Boolean);

    const newCharInv = cleanInventoryString(
        updates.charInventory !== undefined ? updates.charInventory : (updates.inventory ?? store.stateSheet.charInventory ?? ''),
        [],
    );
    const newUserInv = cleanInventoryString(
        updates.userInventory !== undefined ? updates.userInventory : (store.stateSheet.userInventory ?? ''),
        [],
    );

    const currentItemsSet = new Set(
        [...newCharInv.split(/,\s*/), ...newUserInv.split(/,\s*/)]
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
    );

    const removedNow = new Set(
        (Array.isArray(store.stateSheet.manuallyRemovedItems) ? store.stateSheet.manuallyRemovedItems : [])
            .map((s) => String(s || '').trim().toLowerCase())
            .filter((s) => s && !currentItemsSet.has(s)),
    );
    for (const oldItem of prevItems) {
        if (!currentItemsSet.has(oldItem)) {
            removedNow.add(oldItem);
        }
    }

    store.stateSheet = {
        location: stripParentheticalKorean(String(updates.location ?? store.stateSheet.location ?? '').trim()),
        time: stripParentheticalKorean(String(updates.time ?? store.stateSheet.time ?? '').trim()),
        charOutfit: stripParentheticalKorean(String(updates.charOutfit ?? store.stateSheet.charOutfit ?? '').trim()),
        userOutfit: stripParentheticalKorean(String(updates.userOutfit ?? store.stateSheet.userOutfit ?? '').trim()),
        charInventory: newCharInv,
        userInventory: newUserInv,
        inventory: newCharInv,
        manuallyRemovedItems: Array.from(removedNow),
        relationship: stripParentheticalKorean(String(updates.relationship ?? store.stateSheet.relationship ?? '').trim()),
        goalsPromises: stripParentheticalKorean(String(updates.goalsPromises ?? store.stateSheet.goalsPromises ?? '').trim()),
        updatedAt: Date.now(),
    };

    await saveChatStore();
    return store.stateSheet;
}

/**
 * 기억 항목의 Ducky 캐릭터 분석 데이터 저장/수정
 * @param {string} memoryId
 * @param {{ emotionEmoji?: string, emotionLabelKo?: string, charQuote?: string, personalityAndRelationshipKo?: string, characterInsightEn?: string }} duckyPatch
 */
export async function saveMemoryDucky(memoryId, duckyPatch) {
    const store = getChatStore();
    if (!store) return null;
    const target = store.memories.find((m) => m.id === memoryId);
    if (!target) return null;

    const prev = target.ducky || {};
    target.ducky = {
        emotionEmoji: String(duckyPatch.emotionEmoji ?? prev.emotionEmoji ?? '💭').trim() || '💭',
        emotionLabelKo: String(duckyPatch.emotionLabelKo ?? prev.emotionLabelKo ?? '').trim(),
        charQuote: String(duckyPatch.charQuote ?? prev.charQuote ?? '').trim(),
        personalityAndRelationshipKo: String(
            duckyPatch.personalityAndRelationshipKo ?? prev.personalityAndRelationshipKo ?? '',
        ).trim(),
        characterInsightEn: stripParentheticalKorean(
            String(duckyPatch.characterInsightEn ?? prev.characterInsightEn ?? '').trim(),
        ),
    };
    target.updatedAt = Date.now();
    await saveChatStore();
    return target;
}

/**
 * 중기 챕터(Arc) 압축 저장
 * @param {{
 *   sourceMemoryIds: string[],
 *   msgRange: [number, number],
 *   summary: string,
 *   keywordsEn: string[],
 *   keywordsKo: string[],
 *   embedding: number[],
 *   embeddingDim: number,
 * }} chapterData
 * @param {string} [expectedChatKey]
 */
export async function addChapterSummary(chapterData, expectedChatKey) {
    if (expectedChatKey && getCurrentChatKey() !== expectedChatKey) return null;
    const store = getChatStore();
    if (!store) return null;

    const now = Date.now();
    const chapter = {
        id: chapterData.replaceChapterId || generateId('chap'),
        type: 'chapter',
        sourceMemoryIds: [...chapterData.sourceMemoryIds],
        msgRange: [Number(chapterData.msgRange[0]), Number(chapterData.msgRange[1])],
        summary: normalizeSummaryLines(stripParentheticalKorean(chapterData.summary), 12),
        summaryKo: String(chapterData.summaryKo || '').trim(),
        keywordsEn: sanitizeKeywordArray(chapterData.keywordsEn, 12),
        keywordsKo: sanitizeKeywordArray(chapterData.keywordsKo, 12),
        embedding: Array.isArray(chapterData.embedding) ? chapterData.embedding : [],
        embeddingDim: Number(chapterData.embeddingDim || chapterData.embedding?.length || 0),
        embeddingModel: GEMINI_EMBEDDING_MODEL,
        pinned: false,
        muted: false,
        stale: false,
        createdAt: now,
        updatedAt: now,
    };

    const existingIdx = store.chapters.findIndex(
        (c) =>
            c.id === chapter.id ||
            (c.msgRange?.[0] === chapter.msgRange[0] && c.msgRange?.[1] === chapter.msgRange[1]),
    );
    if (existingIdx >= 0) {
        const prev = store.chapters[existingIdx];
        chapter.id = prev.id;
        chapter.pinned = Boolean(prev.pinned);
        chapter.muted = Boolean(prev.muted);
        chapter.createdAt = prev.createdAt || now;
        store.chapters[existingIdx] = chapter;
    } else {
        store.chapters.push(chapter);
        store.chapters.sort((a, b) => (a.msgRange?.[0] ?? 0) - (b.msgRange?.[0] ?? 0));
    }

    const idSet = new Set(chapter.sourceMemoryIds);
    for (const m of store.memories) {
        if (idSet.has(m.id)) {
            m.compressedInto = chapter.id;
        }
    }

    await saveChatStore(expectedChatKey);
    return chapter;
}

/**
 * 실패 큐에 구간 등록 (중복 구간은 시도 횟수만 증가)
 * @param {[number, number]} msgRange
 * @param {string} reason
 * @param {string} [expectedChatKey]
 */
export async function recordFailedRange(msgRange, reason, expectedChatKey) {
    if (expectedChatKey && getCurrentChatKey() !== expectedChatKey) return null;
    const store = getChatStore();
    if (!store) return null;

    const start = Number(msgRange[0]);
    const end = Number(msgRange[1]);
    const existing = store.failedQueue.find((f) => f.msgRange?.[0] === start && f.msgRange?.[1] === end);

    if (existing) {
        existing.attempts = (existing.attempts || 1) + 1;
        existing.reason = String(reason || '알 수 없는 오류');
        existing.updatedAt = Date.now();
    } else {
        store.failedQueue.push({
            id: generateId('fail'),
            msgRange: [start, end],
            reason: String(reason || '알 수 없는 오류'),
            attempts: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
        });
    }

    await saveChatStore(expectedChatKey);
    return store.failedQueue;
}

/**
 * 실패 큐 항목 제거
 * @param {string} [failId] - 생략 시 전체 비우기
 */
export async function clearFailedQueue(failId) {
    const store = getChatStore();
    if (!store) return;
    if (failId) {
        store.failedQueue = store.failedQueue.filter((f) => f.id !== failId);
    } else {
        store.failedQueue = [];
    }
    await saveChatStore();
}

/**
 * RAG 주입 디버거 스냅샷 저장
 * @param {Record<string, any>} debugInfo
 */
export async function saveLastInjectionDebug(debugInfo) {
    const store = getChatStore();
    if (!store) return;
    store.lastInjectionDebug = debugInfo;
    // 디버거 정보는 빈번히 갱신되므로 메타데이터 저장은 실패해도 생성을 막지 않음
    try {
        await saveChatStore();
    } catch (err) {
        console.warn('[DuckMemory] 디버거 정보 저장 중 경고:', err);
    }
}

/**
 * 메시지 삭제 동기화 (`MESSAGE_DELETED`)
 * - SillyTavern은 삭제 시 chat.length 또는 deletedIndex를 전달하므로
 *   범위 초과 제거 + startHash/endHash 비교로 중간 메시지 삭제에 따른 인덱스 밀림까지 정밀 감지
 * @param {number} [deletedArg]
 */
export async function syncOnMessageDeleted(deletedArg) {
    const store = getChatStore();
    const ctx = getSTContext();
    if (!store || !Array.isArray(ctx?.chat)) return { affected: 0 };

    const chat = ctx.chat;
    const chatLen = chat.length;
    const cutoff = Number.isFinite(Number(deletedArg)) ? Math.min(Number(deletedArg), chatLen) : chatLen;
    let affected = 0;

    // 1. 존재하지 않는 메시지 구간 제거 + 해시 불일치(중간 삭제로 인한 인덱스 밀림) 시 stale 표시
    const keptMemories = [];
    for (const m of store.memories) {
        const [start, end] = m.msgRange || [0, 0];
        if (start >= chatLen || end >= chatLen || start >= cutoff) {
            affected++;
            continue;
        }
        const startHashNow = hashText(chat[start]?.mes || '');
        const endHashNow = hashText(chat[end]?.mes || '');
        const startMismatch = Boolean(m.anchorHashes?.startHash && m.anchorHashes.startHash !== startHashNow);
        const endMismatch = Boolean(m.anchorHashes?.endHash && m.anchorHashes.endHash !== endHashNow);

        if (end >= cutoff || startMismatch || endMismatch) {
            if (!m.stale) {
                m.stale = true;
                m.updatedAt = Date.now();
                affected++;
            }
        }
        keptMemories.push(m);
    }
    store.memories = keptMemories;

    // 2. 챕터 동기화 (범위 초과 시 제거)
    store.chapters = store.chapters.filter((c) => {
        const [start, end] = c.msgRange || [0, 0];
        if (start >= chatLen || end >= chatLen || start >= cutoff) {
            affected++;
            return false;
        }
        return true;
    });

    // 2-B. Ducky 감정기억 동기화 (삭제된 메시지 구간 이후에 생성된 감정 기억 제거/무효화)
    if (Array.isArray(store.ducky)) {
        store.ducky = store.ducky.filter((emo) => {
            if (!emo) return false;
            const [start, end] = Array.isArray(emo.msgRange) ? emo.msgRange : [0, 0];
            if (start >= chatLen || end >= chatLen || start >= cutoff) {
                affected++;
                return false;
            }
            return true;
        });
    }

    // 3. 실패 큐 및 삭제 구간 범위 초과 정리
    store.failedQueue = store.failedQueue.filter((f) => {
        const [, end] = f.msgRange || [0, 0];
        return end < chatLen;
    });
    if (Array.isArray(store.deletedRanges)) {
        store.deletedRanges = store.deletedRanges
            .filter((r) => Array.isArray(r) && r[0] < chatLen && r[0] < cutoff)
            .map((r) => [r[0], Math.min(r[1], chatLen - 1)]);
    }

    // 4. DuckBoard lastGeneratedMsgId 동기화 (메시지 삭제 시 현재 길이 또는 삭제 지점 직전으로 안전 보정)
    let boardAdjusted = false;
    if (store.duckBoard && typeof store.duckBoard === 'object') {
        const rawPrev = Number(store.duckBoard.lastGeneratedMsgId);
        const prevLastGen = Number.isFinite(rawPrev) ? Math.trunc(rawPrev) : -1;
        const maxValidIdx = chatLen > 0 ? chatLen - 1 : -1;
        let nextLastGen = prevLastGen;
        if (chatLen === 0) {
            nextLastGen = -1;
        } else if (cutoff <= prevLastGen) {
            nextLastGen = Math.max(-1, Math.min(cutoff - 1, maxValidIdx));
        } else if (prevLastGen > maxValidIdx) {
            nextLastGen = maxValidIdx;
        }
        if (nextLastGen !== prevLastGen) {
            store.duckBoard.lastGeneratedMsgId = nextLastGen;
            boardAdjusted = true;
        }
    }

    if (affected > 0 || boardAdjusted || store.lastSummarizedIndex >= chatLen) {
        recalculateLastSummarizedIndex(store, { allowShrink: true, maxAllowedIndex: chatLen - 1 });
        await saveChatStore();
    }
    return { affected };
}

/**
 * 메시지 스와이프 / 수정 동기화 (`MESSAGE_SWIPED`, `MESSAGE_EDITED`)
 * - 이미 요약된 구간에 속한 메시지가 변경되었을 때 해당 기억을 stale(재요약 필요) 상태로 표시
 * @param {number} messageIndex
 */
export async function syncOnMessageMutated(messageIndex) {
    const store = getChatStore();
    const ctx = getSTContext();
    if (!store || !Array.isArray(ctx?.chat)) return { affected: 0 };

    const idx = Number(messageIndex);
    if (!Number.isFinite(idx) || idx < 0) return { affected: 0 };

    let affected = 0;
    const msg = ctx.chat[idx];
    const currentHash = msg ? hashText(msg.mes || '') : '';

    for (const m of store.memories) {
        const [start, end] = m.msgRange || [-1, -1];
        if (idx >= start && idx <= end) {
            if (idx === start && m.anchorHashes?.startHash && m.anchorHashes.startHash === currentHash) {
                continue;
            }
            if (idx === end && m.anchorHashes?.endHash && m.anchorHashes.endHash === currentHash) {
                continue;
            }
            if (!m.stale) {
                m.stale = true;
                m.updatedAt = Date.now();
                affected++;
            }
        }
    }

    if (Array.isArray(store.ducky)) {
        for (const emo of store.ducky) {
            if (!emo) continue;
            const [start, end] = Array.isArray(emo.msgRange) ? emo.msgRange : [-1, -1];
            if (idx >= start && idx <= end && !emo.stale) {
                emo.stale = true;
                emo.updatedAt = Date.now();
                affected++;
            }
        }
    }

    // 미요약 최신 구간 또는 최신 메시지가 스와이프/수정된 경우 DuckBoard 수동 새로고침이 모드 A로 즉시 반영할 수 있도록 lastGeneratedMsgId 보정
    let boardMutated = false;
    if (store.duckBoard && typeof store.duckBoard === 'object') {
        const rawPrev = Number(store.duckBoard.lastGeneratedMsgId);
        const prevLastGen = Number.isFinite(rawPrev) ? Math.trunc(rawPrev) : -1;
        if (prevLastGen >= 0 && (idx === prevLastGen || (idx > store.lastSummarizedIndex && idx <= prevLastGen))) {
            store.duckBoard.lastGeneratedMsgId = Math.max(-1, idx - 1);
            boardMutated = true;
        }
    }

    if (affected > 0 || boardMutated) {
        await saveChatStore();
    }
    return { affected };
}

/**
 * 설정된 임베딩 차원과 일치하지 않거나 벡터가 비어 있는 모든 기억·챕터·감정기억(Ducky) 일괄 재임베딩
 * @param {number} targetDimension
 * @param {(progress: { done: number, total: number }) => void} [onProgress]
 */
export async function reembedAllMemories(targetDimension, onProgress) {
    const store = getChatStore();
    if (!store) throw new Error('활성화된 1:1 채팅이 없습니다.');

    const targets = [
        ...store.memories.map((item) => ({ kind: 'episodic', item })),
        ...store.chapters.map((item) => ({ kind: 'chapter', item })),
        ...(Array.isArray(store.ducky) ? store.ducky.map((item) => ({ kind: 'ducky', item })) : []),
    ];

    let done = 0;
    let failed = 0;

    for (const entry of targets) {
        try {
            const payload =
                entry.kind === 'ducky'
                    ? {
                          summary: `[${entry.item.character} | ${entry.item.category}] ${entry.item.summary}`,
                          timeLocation: entry.item.quote || '',
                          keywordsEn: entry.item.keywords || [],
                          keywordsKo: [entry.item.character],
                      }
                    : {
                          summary: entry.item.summary,
                          timeLocation: entry.item.timeLocation || '',
                          keywordsEn: entry.item.keywordsEn,
                          keywordsKo: entry.item.keywordsKo,
                      };
            const emb = await embedDocument(payload, { outputDimensionality: targetDimension });
            entry.item.embedding = emb.values;
            entry.item.embeddingDim = emb.dimension;
            entry.item.embeddingModel = emb.model;
            entry.item.updatedAt = Date.now();
        } catch (err) {
            console.error('[DuckMemory] 재임베딩 실패:', entry.item.id, err);
            failed++;
        }
        done++;
        if (typeof onProgress === 'function') {
            onProgress({ done, total: targets.length });
        }
    }

    await saveChatStore();
    return { total: targets.length, succeeded: targets.length - failed, failed };
}

/**
 * 민감 정보(API Key 등) 재귀 제거 가드
 * @param {any} obj
 * @returns {any}
 */
function stripSensitiveFields(obj) {
    if (Array.isArray(obj)) return obj.map(stripSensitiveFields);
    if (obj && typeof obj === 'object') {
        const clean = {};
        for (const [k, v] of Object.entries(obj)) {
            if (FORBIDDEN_KEY_PATTERN.test(k)) continue;
            clean[k] = stripSensitiveFields(v);
        }
        return clean;
    }
    return obj;
}

/**
 * 현재 채팅 기억 JSON 백업 데이터 생성 (API Key 절대 미포함)
 * @returns {string}
 */
export function exportChatBackupJson() {
    const store = getChatStore();
    if (!store) throw new Error('내보낼 1:1 채팅 기억 데이터가 없습니다.');

    const payload = stripSensitiveFields({
        format: 'DuckMemoryBackup',
        schemaVersion: SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        chatKey: store.chatKey,
        lastSummarizedIndex: store.lastSummarizedIndex,
        trackedChars: store.trackedChars,
        personaAnchors: store.personaAnchors,
        stateSheet: store.stateSheet,
        memories: store.memories,
        chapters: store.chapters,
        ducky: store.ducky,
    });

    return JSON.stringify(payload, null, 2);
}

/**
 * 백업 JSON 데이터를 현재 채팅 스토어로 가져오기 (검증 + 민감 필드 배제)
 * @param {string} jsonText
 * @returns {Promise<{ memoriesCount: number, chaptersCount: number, duckyCount: number }>}
 */
export async function importChatBackupJson(jsonText) {
    const store = getChatStore();
    if (!store) throw new Error('가져올 대상 1:1 채팅이 열려 있지 않습니다.');

    let parsed;
    try {
        parsed = JSON.parse(jsonText);
    } catch (err) {
        throw new Error(`유효한 JSON 파일이 아닙니다: ${err.message}`);
    }

    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.memories)) {
        throw new Error('DuckMemory 백업 형식이 올바르지 않습니다 (memories 배열 누락).');
    }

    const sanitized = stripSensitiveFields(parsed);

    if (Array.isArray(sanitized.trackedChars)) {
        store.trackedChars = sanitized.trackedChars.map((s) => String(s || '').trim()).filter(Boolean);
        store.trackedCharsInitialized = store.trackedChars.length > 0;
    }

    if (sanitized.personaAnchors && typeof sanitized.personaAnchors === 'object' && !Array.isArray(sanitized.personaAnchors)) {
        store.personaAnchors = { ...sanitized.personaAnchors };
        store.personaAnchorsInitialized = Object.keys(store.personaAnchors).length > 0;
    }

    if (Array.isArray(sanitized.ducky)) {
        store.ducky = sanitized.ducky.filter((e) => e && typeof e === 'object').map((e) => ({
            summary_ko: '',
            ...e,
        }));
    }

    store.memories = sanitized.memories.map((m) => ({
        id: String(m.id || generateId('mem')),
        type: 'episodic',
        msgRange: Array.isArray(m.msgRange) ? [Number(m.msgRange[0]) || 0, Number(m.msgRange[1]) || 0] : [0, 0],
        anchorHashes: m.anchorHashes || null,
        summary: normalizeSummaryLines(m.summary || '', 8),
        summaryKo: String(m.summaryKo || '').trim(),
        timeLocation: String(m.timeLocation || '').trim(),
        keywordsEn: sanitizeKeywordArray(m.keywordsEn, 12),
        keywordsKo: sanitizeKeywordArray(m.keywordsKo, 12),
        embedding: Array.isArray(m.embedding) ? m.embedding.map(Number) : [],
        embeddingDim: Number(m.embeddingDim || m.embedding?.length || 0),
        embeddingModel: String(m.embeddingModel || GEMINI_EMBEDDING_MODEL),
        pinned: Boolean(m.pinned),
        muted: Boolean(m.muted),
        stale: Boolean(m.stale),
        compressedInto: m.compressedInto || null,
        createdAt: Number(m.createdAt) || Date.now(),
        updatedAt: Number(m.updatedAt) || Date.now(),
    }));

    store.chapters = Array.isArray(sanitized.chapters)
        ? sanitized.chapters.map((c) => ({
              id: String(c.id || generateId('chap')),
              type: 'chapter',
              sourceMemoryIds: Array.isArray(c.sourceMemoryIds) ? c.sourceMemoryIds.map(String) : [],
              msgRange: Array.isArray(c.msgRange) ? [Number(c.msgRange[0]) || 0, Number(c.msgRange[1]) || 0] : [0, 0],
              summary: normalizeSummaryLines(c.summary || '', 8),
              summaryKo: String(c.summaryKo || '').trim(),
              keywordsEn: sanitizeKeywordArray(c.keywordsEn, 12),
              keywordsKo: sanitizeKeywordArray(c.keywordsKo, 12),
              embedding: Array.isArray(c.embedding) ? c.embedding.map(Number) : [],
              embeddingDim: Number(c.embeddingDim || c.embedding?.length || 0),
              embeddingModel: String(c.embeddingModel || GEMINI_EMBEDDING_MODEL),
              pinned: Boolean(c.pinned),
              muted: Boolean(c.muted),
              createdAt: Number(c.createdAt) || Date.now(),
              updatedAt: Number(c.updatedAt) || Date.now(),
          }))
        : [];

    if (sanitized.stateSheet && typeof sanitized.stateSheet === 'object') {
        store.stateSheet = {
            ...createEmptyStateSheet(),
            location: String(sanitized.stateSheet.location || '').trim(),
            time: String(sanitized.stateSheet.time || '').trim(),
            inventory: String(sanitized.stateSheet.inventory || '').trim(),
            relationship: String(sanitized.stateSheet.relationship || '').trim(),
            goalsPromises: String(sanitized.stateSheet.goalsPromises || '').trim(),
            updatedAt: Number(sanitized.stateSheet.updatedAt) || Date.now(),
        };
    }

    store.failedQueue = [];
    recalculateLastSummarizedIndex(store);
    await saveChatStore();

    return {
        memoriesCount: store.memories.length,
        chaptersCount: store.chapters.length,
    };
}
