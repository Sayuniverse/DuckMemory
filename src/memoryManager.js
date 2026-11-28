/**
 * DuckMemory 채팅별 기억 저장소 관리 (`chat_metadata`)
 * - 채팅 분기(Checkpoint / Branch) 시 기억·세계관 수첩(DuckLore)·감정기억(Ducky)·커뮤니티(DuckBoard) 자동 분기 지원
 * - 기억 CRUD, Pin/Mute 토글, 수정 시 자동 재임베딩, 실패 큐 관리
 * - MESSAGE_DELETED / MESSAGE_SWIPED / MESSAGE_EDITED 동기화
 * - JSON 백업 내보내기/가져오기 (Gemini API Key 및 자격증명 원천 제외 보장, 구버전 state 데이터 하위 호환 유지)
 */

import { GEMINI_EMBEDDING_MODEL, METADATA_KEY, SCHEMA_VERSION } from './constants.js';
import {
    createEmptyDuckLore,
    normalizeDuckLoreStore,
    syncDuckLoreOnMessageDeleted,
} from './duckLoreManager.js';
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
        duckLore: createEmptyDuckLore(),
        failedQueue: [],
        lastInjectionDebug: null,
        duckBoard: createEmptyDuckBoard(),
    };
}

/**
 * 현재 채팅의 DuckMemory 스토어 안전 조회 및 스키마 보정
 * - 기존 채팅방에 duckLore가 없어도 빈 구조로 안전 초기화하며, 구버전 state/stateSheet 필드는 삭제하지 않고 무시하여 백업 하위 호환 유지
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

    // DuckLore(세계관 수첩) 안전 초기화 및 스키마 보정 (기존 state/stateSheet 필드는 건드리지 않고 무시)
    store.duckLore = normalizeDuckLoreStore(store.duckLore);

    // 비정상적으로 짧게 잘린 기존 챕터 자동 감지 → stale 표시 및 원본 단기 기억 압축 해제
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
        if (typeof rawBoard.galleryName !== 'string') rawBoard.galleryName = '';
        if (typeof rawBoard.charFixedNick !== 'string') rawBoard.charFixedNick = '';
        if (typeof rawBoard.userNick !== 'string' || !rawBoard.userNick) rawBoard.userNick = 'ㅇㅇ(118.235)';
        rawBoard.categories = categories;
        rawBoard.categoriesInitialized =
            typeof rawBoard.categoriesInitialized === 'boolean'
                ? rawBoard.categoriesInitialized
                : categories.length > 0;
        rawBoard.batchSeq = batchSeq;
        rawBoard.lastSceneVisibility = normalizeSceneVisibility(rawBoard.lastSceneVisibility);
        rawBoard.lastGeneratedMsgId = lastGeneratedMsgId;
        rawBoard.posts = posts;
        rawBoard.pendingRumors = Array.isArray(rawBoard.pendingRumors) ? rawBoard.pendingRumors : [];
        if (typeof rawBoard.updatedAt !== 'number') rawBoard.updatedAt = 0;
    }
    store.chatKey = getCurrentChatKey();

    return store;
}

/**
 * 변경된 chat_metadata 영구 저장
 * @param {string} [expectedChatKey]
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
 * 새 사건 기억 추가
 * @param {{
 *   msgRange: [number, number],
 *   anchorHashes?: { startIndex: number, endIndex: number, startHash?: string, endHash: string },
 *   summary: string,
 *   summaryKo?: string,
 *   sceneVisibility?: string,
 *   timeLocation?: string,
 *   keywordsEn?: string[],
 *   keywordsKo?: string[],
 *   ducky?: Record<string, any> | null,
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
    if (Array.isArray(target.msgRange)) {
        const [delStart, delEnd] = [Number(target.msgRange[0]), Number(target.msgRange[1])];
        if (Array.isArray(store.ducky)) {
            store.ducky = store.ducky.filter(
                (emo) => !(Array.isArray(emo?.msgRange) && emo.msgRange[0] === delStart && emo.msgRange[1] === delEnd),
            );
            for (const emo of store.ducky) {
                if (
                    emo &&
                    Array.isArray(emo.resolved_by_range) &&
                    emo.resolved_by_range[0] === delStart &&
                    emo.resolved_by_range[1] === delEnd
                ) {
                    emo.is_resolved = false;
                    emo.is_active = true;
                    delete emo.resolved_by_range;
                }
            }
        }
        if (store.duckLore) {
            const lore = normalizeDuckLoreStore(store.duckLore);
            lore.npcs = lore.npcs.filter(
                (n) => n.is_manual || !(Array.isArray(n.msgRange) && n.msgRange[0] === delStart && n.msgRange[1] === delEnd),
            );
            lore.plots = lore.plots.filter(
                (p) => p.is_manual || !(Array.isArray(p.msgRange) && p.msgRange[0] === delStart && p.msgRange[1] === delEnd),
            );
            for (const p of lore.plots) {
                if (
                    p &&
                    Array.isArray(p.resolved_by_range) &&
                    p.resolved_by_range[0] === delStart &&
                    p.resolved_by_range[1] === delEnd
                ) {
                    p.is_resolved = false;
                    p.resolved_msg_id = null;
                    delete p.resolved_by_range;
                }
            }
            lore.permanentChanges = lore.permanentChanges.filter(
                (c) => c.is_manual || !(Array.isArray(c.msgRange) && c.msgRange[0] === delStart && c.msgRange[1] === delEnd),
            );
        }
    }
    recalculateLastSummarizedIndex(store);
    await saveChatStore();
    return true;
}

/**
 * 현재 채팅의 모든 요약 기억 및 챕터 일괄 삭제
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
    if (store.duckLore) {
        const lore = normalizeDuckLoreStore(store.duckLore);
        lore.npcs = lore.npcs.filter((n) => n?.is_manual);
        lore.plots = lore.plots.filter((p) => p?.is_manual);
        lore.permanentChanges = lore.permanentChanges.filter((c) => c?.is_manual);
        lore.anchorUpdateSuggested = false;
        lore.anchorUpdateReason = '';
    }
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
 */
export async function toggleMemoryFlag(id, field, kind = 'episodic') {
    const store = getChatStore();
    if (!store) return null;

    const list = kind === 'chapter' ? store.chapters : store.memories;
    const target = list.find((m) => m.id === id);
    if (!target) return null;

    target[field] = !target[field];
    if (field === 'pinned' && target.pinned) target.muted = false;
    if (field === 'muted' && target.muted) target.pinned = false;
    target.updatedAt = Date.now();

    await saveChatStore();
    return target;
}

/**
 * 기억 항목의 Ducky 캐릭터 분석 데이터 저장/수정 (하위 호환용)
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
 */
export async function saveLastInjectionDebug(debugInfo) {
    const store = getChatStore();
    if (!store) return;
    store.lastInjectionDebug = debugInfo;
    try {
        await saveChatStore();
    } catch (err) {
        console.warn('[DuckMemory] 디버거 정보 저장 중 경고:', err);
    }
}

/**
 * 메시지 삭제 동기화 (`MESSAGE_DELETED`)
 * - 기억·챕터·감정기억(Ducky)·세계관 수첩(DuckLore)·커뮤니티(DuckBoard)를 현재 살아 있는 메시지 범위로 정밀 롤백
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
    let memoryRemovedOrStaled = false;
    const staleRangeKeys = new Set();
    const keptMemories = [];
    for (const m of store.memories) {
        const [start, end] = m.msgRange || [0, 0];
        if (start >= chatLen || end >= chatLen || start >= cutoff) {
            affected++;
            memoryRemovedOrStaled = true;
            continue;
        }
        const startHashNow = hashText(chat[start]?.mes || '');
        const endHashNow = hashText(chat[end]?.mes || '');
        const startMismatch = Boolean(m.anchorHashes?.startHash && m.anchorHashes.startHash !== startHashNow);
        const endMismatch = Boolean(m.anchorHashes?.endHash && m.anchorHashes.endHash !== endHashNow);

        if (end >= cutoff || startMismatch || endMismatch) {
            staleRangeKeys.add(`${start}:${end}`);
            memoryRemovedOrStaled = true;
            if (!m.stale) {
                m.stale = true;
                m.updatedAt = Date.now();
                affected++;
            }
        }
        keptMemories.push(m);
    }
    store.memories = keptMemories;

    const validMemIdSet = new Set(store.memories.filter((m) => !m.stale).map((m) => m.id));

    // 2. 챕터 동기화
    const removedOrStaleChapterIds = new Set();
    store.chapters = store.chapters.filter((c) => {
        const [start, end] = c.msgRange || [0, 0];
        if (start >= chatLen || end >= chatLen || start >= cutoff) {
            removedOrStaleChapterIds.add(c.id);
            affected++;
            return false;
        }
        const hasInvalidSource =
            Array.isArray(c.sourceMemoryIds) && c.sourceMemoryIds.some((sid) => !validMemIdSet.has(sid));
        if (end >= cutoff || hasInvalidSource) {
            removedOrStaleChapterIds.add(c.id);
            if (!c.stale) {
                c.stale = true;
                c.updatedAt = Date.now();
                affected++;
            }
        }
        return true;
    });
    if (removedOrStaleChapterIds.size > 0) {
        for (const m of store.memories) {
            if (m.compressedInto && removedOrStaleChapterIds.has(m.compressedInto)) {
                m.compressedInto = null;
            }
        }
    }

    // 2-B. Ducky 감정기억 동기화
    if (Array.isArray(store.ducky)) {
        store.ducky = store.ducky.filter((emo) => {
            if (!emo) return false;
            const [start, end] = Array.isArray(emo.msgRange) ? emo.msgRange : [0, 0];
            if (start >= chatLen || end >= chatLen || start >= cutoff) {
                affected++;
                return false;
            }
            if (end >= cutoff || staleRangeKeys.has(`${start}:${end}`)) {
                if (!emo.stale) {
                    emo.stale = true;
                    emo.updatedAt = Date.now();
                    affected++;
                }
            }
            if (Array.isArray(emo.resolved_by_range)) {
                const [rStart, rEnd] = emo.resolved_by_range;
                if (rStart >= chatLen || rEnd >= chatLen || rStart >= cutoff || staleRangeKeys.has(`${rStart}:${rEnd}`)) {
                    emo.is_resolved = false;
                    emo.is_active = true;
                    delete emo.resolved_by_range;
                    emo.updatedAt = Date.now();
                    affected++;
                }
            }
            return true;
        });
    }

    // 2-C. DuckLore(세계관 수첩) 동기화 (삭제 구간 NPC·복선·영구변화 롤백 및 회수 복선 원복)
    affected += syncDuckLoreOnMessageDeleted(store, { chatLen, cutoff, staleRangeKeys });

    // 3. 실패 큐 및 삭제 구간 범위 초과 정리
    store.failedQueue = store.failedQueue.filter((f) => {
        const [start, end] = f.msgRange || [0, 0];
        return start < chatLen && end < chatLen && start < cutoff;
    });
    if (Array.isArray(store.deletedRanges)) {
        store.deletedRanges = store.deletedRanges
            .filter((r) => Array.isArray(r) && r[0] < chatLen && r[0] < cutoff)
            .map((r) => [r[0], Math.min(r[1], chatLen - 1)]);
    }

    // 4. DuckBoard 동기화
    let boardAdjusted = false;
    if (store.duckBoard && typeof store.duckBoard === 'object') {
        const maxValidIdx = chatLen > 0 ? chatLen - 1 : -1;

        if (Array.isArray(store.duckBoard.posts)) {
            const beforePosts = store.duckBoard.posts.length;
            store.duckBoard.posts = store.duckBoard.posts.filter((p) => {
                if (!p || p.isUser) return Boolean(p);
                if (Number.isFinite(Number(p.sourceMaxMsgId)) && Number(p.sourceMaxMsgId) > maxValidIdx) {
                    return false;
                }
                return true;
            });
            if (store.duckBoard.posts.length !== beforePosts) {
                boardAdjusted = true;
            }
        }

        if (Array.isArray(store.duckBoard.pendingRumors) && store.duckBoard.pendingRumors.length > 0) {
            const validPostIds = new Set((store.duckBoard.posts || []).map((p) => p.id));
            const beforeRumors = store.duckBoard.pendingRumors.length;
            store.duckBoard.pendingRumors = store.duckBoard.pendingRumors.filter((r) => {
                if (!r) return false;
                if (r.postId && !validPostIds.has(r.postId)) return false;
                if (Number.isFinite(Number(r.sourceMaxMsgId)) && Number(r.sourceMaxMsgId) > maxValidIdx) return false;
                return true;
            });
            if (store.duckBoard.pendingRumors.length !== beforeRumors) {
                boardAdjusted = true;
            }
        }

        const latestValidMem = [...store.memories]
            .filter((m) => !m.stale && !m.muted)
            .sort((a, b) => (a.msgRange?.[1] ?? 0) - (b.msgRange?.[1] ?? 0))
            .at(-1);
        const expectedVis = latestValidMem?.sceneVisibility || 'PUBLIC';
        if (memoryRemovedOrStaled && store.duckBoard.lastSceneVisibility !== expectedVis) {
            store.duckBoard.lastSceneVisibility = expectedVis;
            boardAdjusted = true;
        }

        const rawPrev = Number(store.duckBoard.lastGeneratedMsgId);
        const prevLastGen = Number.isFinite(rawPrev) ? Math.trunc(rawPrev) : -1;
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
 * 현재 채팅 기억 JSON 백업 데이터 생성 (API Key 절대 미포함, DuckLore 포함)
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
        duckLore: store.duckLore,
        memories: store.memories,
        chapters: store.chapters,
        ducky: store.ducky,
    });

    return JSON.stringify(payload, null, 2);
}

/**
 * 백업 JSON 데이터를 현재 채팅 스토어로 가져오기 (구버전 백업 파일의 state/stateSheet는 무시하고 호환성 유지)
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

    if (sanitized.duckLore && typeof sanitized.duckLore === 'object') {
        store.duckLore = normalizeDuckLoreStore(sanitized.duckLore);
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

    store.failedQueue = [];
    recalculateLastSummarizedIndex(store);
    await saveChatStore();

    return {
        memoriesCount: store.memories.length,
        chaptersCount: store.chapters.length,
        duckyCount: store.ducky.length,
    };
}
