/**
 * DuckBoard - 세계관 적응형 인월드 커뮤니티 엔진 (DCInside + Reddit + X 3색 한국어 말투)
 * - DuckMemory(요약·상태 시트) + Ducky(활성 감정·personaAnchor 말투 앵커) 유기적 통합
 * - 비동기 2단계 체이닝(auto): 1단계 요약(Temp 0.1) 직후 백그라운드에서 2단계 커뮤니티 10개 글 배치 생성(Temp 0.8) 자동 실행 (장애 완전 격리)
 * - 수동 [새로고침](manual) 2가지 지능형 분기 (lastGeneratedMsgId 기반):
 *   * [모드 A] 새 채팅 진행 상태 (currentLatestMsgId > lastGeneratedMsgId):
 *     상태 시트 + 최신 요약 1~2개 + 최신 미요약 원문 대화(1턴=유저1+캐릭터1 페어, 2~3턴) + Ducky 상위 3개 + personaAnchors + 회피 제목 10개
 *     + 중간 장소 이동(PUBLIC ↔ PRIVATE 전환) 사생활 보호 최상단 자체 판별 가드
 *   * [모드 B] 새 채팅 없는 연속 수동 새로고침 (currentLatestMsgId <= lastGeneratedMsgId):
 *     원문 대화 제외(토큰 절감 & 도배 차단) + 상태 시트 + 최신 요약 1개 + Ducky 상위 3개 + personaAnchors
 *     + 회피 제목 20개 확장 + 과거 요약 3개 이상 시 70% 확률로 랜덤 과거 요약 1~2개 끌올 + 70% 이상 세계관 일상/끌올/후기·반박 연속극 전환
 * - 세계관 맞춤 카테고리(5~6개) 1회 자동 생성·캐싱 및 사용자 수동 편집 지원 (개념글 컨셉 완전 제거)
 * - 스태거드 타임스탬프 + 원글 작성자(글쓴이, isOp) 배지
 */

import {
    DUCKBOARD_BATCH_SYSTEM_PROMPT,
    DUCKBOARD_MORE_COMMENTS_SYSTEM_PROMPT,
    DUCKBOARD_REPLY_SYSTEM_PROMPT,
} from './constants.js';
import { buildDuckLoreContextForBoard, cacheNpcBoardNick } from './duckLoreManager.js';
import { DUCKY_CATEGORIES, ensureTrackedCharacters, getPersonaAnchors, normalizeDuckyCategory } from './duckyManager.js';
import { getChatStore, normalizeSceneVisibility, saveChatStore } from './memoryManager.js';
import { getSettings } from './settings.js';
import {
    getActiveWorldInfoText,
    getConnectionProfiles,
    getConnectionRequestService,
    getCurrentChatKey,
    getParticipantNames,
    getSTContext,
    isOneToOneChat,
} from './stBridge.js';
import { extractResponseText, setAutoDuckBoardChainingListener } from './summarizer.js';
import {
    clampNumber,
    generateId,
    parseJsonWithRecovery,
    repairUnescapedQuotesAndNewlinesInJson,
} from './utils.js';

export const DUCKBOARD_FORCED_TEMPERATURE = 0.95;

export const POSTS_PER_PAGE = 10;
/** 하위 호환용 상수 (UI에서 개념글 필터는 완전 제거됨) */
export const HOT_POST_LIKE_THRESHOLD = 15;

/** 배치 내 10개 게시글의 자연스러운 시차(분 단위 오프셋) */
export const STAGGER_MINUTES_OFFSETS = Object.freeze([0, 4, 11, 23, 38, 52, 68, 85, 110, 140]);

export const MANUAL_MODE_A_LOADING_TEXT = '최신 대화와 세계관 소식을 불러오는 중...';
export const MANUAL_MODE_B_LOADING_TEXT = '세계관의 새로운 일상과 후일담을 불러오는 중...';
export const AUTO_CHAIN_LOADING_TEXT = '자동 요약 연동 새 글 생성 중...';

let activeBoardRefreshChatKey = null;
let activeBoardRefreshMode = null; // 'auto' | 'mode_a' | 'mode_b' | null
let onBoardUpdatedUIHook = null;

/**
 * DuckBoard 전용 연결 프로필 ID 해석 및 DuckMemory 프로필 자동 안전 폴백
 * - duckBoardProfileId가 없거나, 비어 있거나("DuckMemory 프로필과 동일"), 삭제된 프로필 ID를 가리키는 경우
 *   오류를 발생시키지 않고 자동으로 summaryProfileId(DuckMemory 연결 프로필)로 안전 폴백함
 * @param {string} [overrideProfileId]
 * @returns {{ profileId: string, usedFallback: boolean, profileName: string }}
 */
export function resolveDuckBoardProfileId(overrideProfileId) {
    const settings = getSettings();
    const profiles = getConnectionProfiles();
    const byId = new Map(profiles.map((p) => [p.id, p]));

    const rawBoardId =
        overrideProfileId !== undefined
            ? String(overrideProfileId ?? '').trim()
            : String(settings.duckBoardProfileId ?? '').trim();

    if (rawBoardId && byId.has(rawBoardId)) {
        return {
            profileId: rawBoardId,
            usedFallback: false,
            profileName: byId.get(rawBoardId).name || rawBoardId,
        };
    }

    const fallbackSummaryId = String(settings.summaryProfileId ?? '').trim();
    if (fallbackSummaryId && byId.has(fallbackSummaryId)) {
        return {
            profileId: fallbackSummaryId,
            usedFallback: Boolean(rawBoardId && rawBoardId !== fallbackSummaryId),
            profileName: byId.get(fallbackSummaryId).name || fallbackSummaryId,
        };
    }

    return {
        profileId: '',
        usedFallback: Boolean(rawBoardId),
        profileName: '',
    };
}

/**
 * DuckBoard 전용 비차단 LLM 요청 헬퍼 (summarizer.js의 Temp 0.1 파이프라인과 100% 격리)
 * - 프로필: DuckBoard 전용 프로필 우선, 미설정·삭제 시 DuckMemory 프로필로 안전 폴백
 * - Temperature: duckBoardForceTemperature ON(기본값) 시 어떤 프로필이든 temperature: 0.95 강제 덮어쓰기,
 *   OFF 시 temperature 오버라이드 없이 선택한 DuckBoard 연결 프로필 프리셋 설정을 그대로 사용
 * @param {Array<{ role: 'system'|'user'|'assistant', content: string }>} messages
 * @param {{ profileId?: string, maxTokens?: number, forceTemperature?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function callDuckBoardProfile(messages, options = {}) {
    const settings = getSettings();
    const { profileId } = resolveDuckBoardProfileId(options.profileId);

    if (!profileId) {
        throw new Error(
            'DuckBoard용 연결 프로필(또는 기본 DuckMemory 연결 프로필)이 선택되지 않았습니다. [설정] 탭에서 연결 프로필을 선택해 주세요.',
        );
    }

    const requestService = getConnectionRequestService();
    if (!requestService || typeof requestService.sendRequest !== 'function') {
        throw new Error(
            'ConnectionManagerRequestService를 사용할 수 없습니다. SillyTavern 1.19.1 이상 및 Connection Manager 활성화 여부를 확인해 주세요.',
        );
    }

    const maxTokens = options.maxTokens ?? Math.max(3500, Math.min(10000, Number(settings.summaryMaxTokens) || 5000));
    const forceTemp =
        options.forceTemperature !== undefined
            ? Boolean(options.forceTemperature)
            : Boolean(settings.duckBoardForceTemperature);

    const customOptions = {
        stream: false,
        extractData: true,
        includePreset: !forceTemp,
        includeInstruct: false,
    };

    const overridePayload = forceTemp ? { temperature: DUCKBOARD_FORCED_TEMPERATURE } : {};

    const response = await requestService.sendRequest(
        profileId,
        messages,
        maxTokens,
        customOptions,
        overridePayload,
    );

    const text = extractResponseText(response);
    if (!text.trim()) {
        throw new Error('DuckBoard 연결 프로필에서 빈 응답이 반환되었습니다 (검열/네트워크 오류 가능).');
    }
    return text;
}

/**
 * 설정 화면의 [DuckBoard 연결 테스트] 전용 호출
 * @param {string} [profileIdOverride]
 * @param {boolean} [forceTempOverride]
 */
export async function testDuckBoardProfileConnection(profileIdOverride, forceTempOverride) {
    const start = Date.now();
    const resolved = resolveDuckBoardProfileId(profileIdOverride);
    const useForceTemp =
        forceTempOverride !== undefined
            ? Boolean(forceTempOverride)
            : Boolean(getSettings().duckBoardForceTemperature);

    const raw = await callDuckBoardProfile(
        [
            { role: 'system', content: 'Return ONLY valid JSON: {"ok": true, "mode": "duckboard"}' },
            { role: 'user', content: 'Ping test.' },
        ],
        {
            profileId: profileIdOverride,
            maxTokens: 60,
            forceTemperature: useForceTemp,
        },
    );

    return {
        ok: true,
        profileId: resolved.profileId,
        profileName: resolved.profileName,
        usedFallback: resolved.usedFallback,
        forcedTemp: useForceTemp ? DUCKBOARD_FORCED_TEMPERATURE : null,
        rawPreview: raw.trim().slice(0, 120),
        elapsedMs: Date.now() - start,
    };
}

/**
 * 백그라운드 2단계 체이닝 완료 시 UI 자동 갱신 콜백 등록
 * @param {() => void} cb
 */
export function setDuckBoardUIUpdateHook(cb) {
    onBoardUpdatedUIHook = cb;
}

/**
 * 현재 채팅의 DuckBoard 스토어 안전 조회
 */
export function getDuckBoardStore() {
    const store = getChatStore();
    return store ? store.duckBoard : null;
}

/**
 * 현재 채팅 배열의 최신 메시지 인덱스 반환 (빈 채팅이면 -1)
 * @param {any[]} [chatOverride]
 * @returns {number}
 */
export function getLatestChatMsgId(chatOverride) {
    const ctx = getSTContext();
    const chat = Array.isArray(chatOverride) ? chatOverride : ctx?.chat;
    if (!Array.isArray(chat) || chat.length === 0) return -1;
    return chat.length - 1;
}

/**
 * duckBoard.lastGeneratedMsgId 하위 호환 초기화 및 현재 채팅 길이 초과 시 안전 보정
 * - 채팅 삭제 등으로 chat.length - 1 < lastGeneratedMsgId가 된 경우 현재 최신 인덱스(빈 채팅이면 -1)로 즉시 보정
 * @returns {{ currentLatestMsgId: number, lastGeneratedMsgId: number, adjusted: boolean }}
 */
export function syncDuckBoardLastGeneratedMsgId() {
    const board = getDuckBoardStore();
    const currentLatestMsgId = getLatestChatMsgId();
    if (!board) {
        return { currentLatestMsgId, lastGeneratedMsgId: -1, adjusted: false };
    }

    const raw = Number(board.lastGeneratedMsgId);
    let normalized = Number.isFinite(raw) ? Math.trunc(raw) : -1;
    let adjusted = !Number.isFinite(raw);

    if (normalized < -1) {
        normalized = -1;
        adjusted = true;
    }
    if (normalized > currentLatestMsgId) {
        normalized = currentLatestMsgId;
        adjusted = true;
    }

    board.lastGeneratedMsgId = normalized;
    return {
        currentLatestMsgId,
        lastGeneratedMsgId: normalized,
        adjusted,
    };
}

/**
 * 수동 [새로고침] 클릭 시 적용될 모드(모드 A vs 모드 B) 사전 판별
 * - 모드 A ('mode_a'): currentLatestMsgId > lastGeneratedMsgId (새 채팅이 진행된 상태)
 * - 모드 B ('mode_b'): currentLatestMsgId <= lastGeneratedMsgId (새 채팅 없이 연속 수동 새로고침)
 */
export function resolveManualRefreshMode() {
    const { currentLatestMsgId, lastGeneratedMsgId } = syncDuckBoardLastGeneratedMsgId();
    const isModeA = currentLatestMsgId > lastGeneratedMsgId;
    const mode = isModeA ? 'mode_a' : 'mode_b';
    return {
        mode,
        currentLatestMsgId,
        lastGeneratedMsgId,
        loadingMessage: isModeA ? MANUAL_MODE_A_LOADING_TEXT : MANUAL_MODE_B_LOADING_TEXT,
    };
}

/**
 * 채팅 전환 시 진행 중 락 및 로딩 모드 상태 해제
 */
export function resetDuckBoardStateOnChatSwitch() {
    activeBoardRefreshChatKey = null;
    activeBoardRefreshMode = null;
}

/**
 * 현재 새로고침 진행 중 여부
 */
export function isDuckBoardRefreshing() {
    return activeBoardRefreshChatKey !== null;
}

/**
 * 현재 새로고침 진행 상태 및 모드별 로딩 안내 문구 조회
 */
export function getDuckBoardRefreshStatus() {
    const refreshing = activeBoardRefreshChatKey !== null;
    if (!refreshing) {
        return { refreshing: false, mode: null, loadingMessage: '' };
    }
    const loadingMessage =
        activeBoardRefreshMode === 'mode_a'
            ? MANUAL_MODE_A_LOADING_TEXT
            : activeBoardRefreshMode === 'mode_b'
              ? MANUAL_MODE_B_LOADING_TEXT
              : AUTO_CHAIN_LOADING_TEXT;
    return {
        refreshing: true,
        mode: activeBoardRefreshMode,
        loadingMessage,
    };
}

/**
 * 세계관 텍스트(캐릭터 카드/상태 시트/로어북) 기반 초기 기본 카테고리(5~6개) 추론
 * @param {string} [hintText]
 * @returns {{ galleryName: string, categories: string[] }}
 */
export function inferWorldCategoriesFromSetting(hintText = '') {
    const ctx = getSTContext();
    const store = getChatStore();
    const names = getParticipantNames();
    const charObj = ctx?.characters?.[ctx?.characterId] || {};
    const latestLoc = String(store?.memories?.at(-1)?.timeLocation || '').trim();
    const permHints = (store?.duckLore?.permanentChanges || []).map((c) => c?.fact || '').join(' ');
    const combined = [
        hintText,
        latestLoc,
        permHints,
        charObj?.description || charObj?.data?.description || '',
        charObj?.scenario || charObj?.data?.scenario || '',
    ]
        .join(' ')
        .toLowerCase();

    if (/호그와트|hogwarts|마법학교|기숙사|머글|슬리데린|그리핀도르|마법사|wizard|magic academy/.test(combined)) {
        return {
            galleryName: '마법학교 마이너 갤러리',
            categories: ['잡담', '기숙사키배', '사건/사고', '저격/찌라시', '망상/주접', '속보'],
        };
    }
    if (/첩보|요원|특무|기관|작전|암살|스파이|보안국|agent|espionage|intelligence|classified/.test(combined)) {
        return {
            galleryName: '현장요원 익명 뒷담판',
            categories: ['잡담', '현장사고', '저격/찌라시', '장비/내부고발', '광기/주접', '속보'],
        };
    }
    if (/길드|던전|헌터|마탑|모험가|성기사|마왕|용사|guild|dungeon|hunter|mana/.test(combined)) {
        return {
            galleryName: '모험가 길드 마이너 갤러리',
            categories: ['잡담', '길드저격', '던전사고', '찌라시/이슈', '주접/망상', '속보'],
        };
    }
    if (/고등학교|대학교|학식|동아리|캠퍼스|중학교|학생회|학원|school|campus|university/.test(combined)) {
        return {
            galleryName: '에브리캠퍼스 익명판',
            categories: ['잡담', '저격/폭로', '사건/사고', '연애/치정', '주접/망상', '유머'],
        };
    }
    const loc = String(store?.memories?.at(-1)?.timeLocation || '').trim();
    return {
        galleryName: loc ? `${loc} 마이너 갤러리` : `${names.charName} 세계관 마이너 갤러리`,
        categories: ['잡담', '저격/이슈', '사건/사고', '썰/목격', '유머', '찌라시'],
    };
}

/**
 * 현재 채팅의 세계관 카테고리(5~6개) 조회 및 최초 1회 자동 캐싱 보장
 * @param {string} [hintText]
 * @returns {string[]}
 */
export function ensureDuckBoardCategories(hintText = '') {
    const board = getDuckBoardStore();
    if (!board) return ['잡담', '썰/목격', '연애/고민', '질문', '유머', '이슈'];

    if (Array.isArray(board.categories) && board.categories.length >= 3) {
        return board.categories;
    }

    const inferred = inferWorldCategoriesFromSetting(hintText);
    board.categories = inferred.categories;
    if (!board.galleryName) {
        board.galleryName = inferred.galleryName;
    }
    return board.categories;
}

/**
 * 사용자가 UI([⚙️ 카테고리 편집])에서 게시판 이름 및 카테고리 목록(5~6개)을 수동 수정·저장
 * @param {{ galleryName?: string, categories?: string[] | string } | string | string[]} patch
 */
export async function updateDuckBoardCategoriesManual(patch = {}) {
    const board = getDuckBoardStore();
    if (!board) throw new Error('활성화된 1:1 채팅이 없습니다.');

    if (typeof patch === 'string' || Array.isArray(patch)) {
        patch = { categories: patch };
    }

    if (typeof patch.galleryName === 'string' && patch.galleryName.trim()) {
        board.galleryName = patch.galleryName.trim();
    }

    const rawCats = Array.isArray(patch.categories)
        ? patch.categories
        : typeof patch.categories === 'string'
          ? patch.categories.split(/[,/|\n]+/)
          : [];
    const cleaned = Array.from(
        new Set(
            rawCats
                .map((c) => String(c || '').replace(/[\[\]]/g, '').trim().slice(0, 12))
                .filter(Boolean),
        ),
    ).slice(0, 8);

    if (cleaned.length >= 2) {
        board.categories = cleaned;
        board.categoriesInitialized = true;
    }

    board.updatedAt = Date.now();
    await saveChatStore();
    return {
        galleryName: board.galleryName,
        categories: board.categories,
    };
}

/**
 * 최근 원문 채팅을 '1턴 = 유저 1메시지 + 캐릭터 1메시지 페어' 기준으로 정확히 N턴(1~5턴, 최대 2~10메시지) 슬라이싱
 * @param {any[]} chat
 * @param {number} turnCount
 * @param {{ userName: string, charName: string }} names
 * @param {{ afterIndex?: number }} [options] - 지정 시 afterIndex 이후 메시지들(i > afterIndex)만 대상
 * @returns {string[]}
 */
export function sliceRecentDialogueTurns(chat, turnCount, names, options = {}) {
    if (!Array.isArray(chat) || chat.length === 0) return [];
    const safeTurns = clampNumber(Math.round(Number(turnCount) || 3), 1, 5, 3);
    const maxMessages = safeTurns * 2;
    const afterIndex = Number.isFinite(Number(options.afterIndex)) ? Math.trunc(Number(options.afterIndex)) : -1;
    const lowerBound = Math.max(0, afterIndex + 1);

    const collected = [];
    let completedPairs = 0;
    let pendingRole = null;

    for (let i = chat.length - 1; i >= lowerBound && collected.length < maxMessages; i--) {
        const msg = chat[i];
        if (!msg || msg.is_system) continue;
        const body = String(msg.mes || '').trim();
        if (!body) continue;

        const role = msg.is_user ? 'user' : 'char';
        const speaker = msg.is_user ? names.userName : names.charName;
        collected.unshift(`[#${i + 1}] ${speaker}: ${body.slice(0, 380)}`);

        if (pendingRole && pendingRole !== role) {
            completedPairs++;
            pendingRole = null;
            if (completedPairs >= safeTurns) {
                break;
            }
        } else {
            pendingRole = role;
        }
    }
    return collected;
}

/**
 * [모드 A 전용] 최신 미요약 원문 대화 슬라이싱 (1턴 = 유저 1 + 캐릭터 1 페어 기준, 설정된 턴 수만큼 추출)
 * - 우선 lastSummarizedIndex 이후의 순수 미요약 대화에서 추출하되,
 *   만약 직전에 수동 요약이 실행되어 모든 메시지가 요약된 상태라면 lastGeneratedMsgId 이후(또는 채팅 끝)에서 안전 추출
 */
export function sliceLatestUnsummarizedTurns(chat, turnCount, names, lastSummarizedIndex = -1, lastGeneratedMsgId = -1) {
    if (!Array.isArray(chat) || chat.length === 0) return [];
    const unsummarized = sliceRecentDialogueTurns(chat, turnCount, names, { afterIndex: lastSummarizedIndex });
    if (unsummarized.length > 0) {
        return unsummarized;
    }
    const sinceLastBoard = sliceRecentDialogueTurns(chat, turnCount, names, { afterIndex: lastGeneratedMsgId });
    if (sinceLastBoard.length > 0) {
        return sinceLastBoard;
    }
    return sliceRecentDialogueTurns(chat, turnCount, names);
}

/**
 * 후보 풀에서 중복 없이 최대 count개의 랜덤 항목 추출
 * @template T
 * @param {T[]} pool
 * @param {number} count
 * @returns {T[]}
 */
function pickRandomUniqueItems(pool, count) {
    if (!Array.isArray(pool) || pool.length === 0 || count <= 0) return [];
    const copy = [...pool];
    const picked = [];
    const targetCount = Math.min(count, copy.length);
    for (let i = 0; i < targetCount; i++) {
        const idx = Math.floor(Math.random() * copy.length);
        picked.push(copy[idx]);
        copy.splice(idx, 1);
    }
    return picked;
}

/**
 * DuckBoard 생성 컨텍스트 조립 (자동 2단계 체이닝 `auto` vs 수동 새로고침 `mode_a` / `mode_b` 완벽 분리)
 * @param {{
 *   triggerSource?: 'auto' | 'manual',
 *   manualModeOverride?: 'mode_a' | 'mode_b',
 *   sceneVisibilityOverride?: string,
 *   sceneVisibility?: string,
 *   forceThrowback?: boolean
 * }} [options]
 */
export function buildDuckBoardContext(options = {}) {
    const ctx = getSTContext();
    const store = getChatStore();
    const settings = getSettings();
    const names = getParticipantNames();
    const board = store?.duckBoard;

    const { currentLatestMsgId, lastGeneratedMsgId } = syncDuckBoardLastGeneratedMsgId();
    const triggerSource = options.triggerSource === 'manual' ? 'manual' : 'auto';
    const manualMode =
        triggerSource === 'manual'
            ? options.manualModeOverride || (currentLatestMsgId > lastGeneratedMsgId ? 'mode_a' : 'mode_b')
            : null;
    const refreshMode = triggerSource === 'manual' ? manualMode : 'auto';

    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const maxValidIdx = chat.length - 1;
    const validMemories = (store?.memories || [])
        .filter((m) => !m.muted && !m.stale && m.summary && (!Array.isArray(m.msgRange) || m.msgRange[1] <= maxValidIdx))
        .sort((a, b) => (a.msgRange?.[0] ?? 0) - (b.msgRange?.[0] ?? 0));

    // 요약 선택 개수: 모드 B는 최신 요약 1개만 전달(토큰 절감 & 중복 방지), auto 및 모드 A는 최신 1~2개 전달
    const maxRecentCount = refreshMode === 'mode_b' ? 1 : 2;
    const recentSummaryCount = Math.min(maxRecentCount, validMemories.length);
    const recentSummaries = validMemories.slice(validMemories.length - recentSummaryCount);
    const latestMemory = recentSummaries[recentSummaries.length - 1] || null;

    // scene_visibility 결정
    const sceneVisibility = normalizeSceneVisibility(
        options.sceneVisibilityOverride ||
            options.sceneVisibility ||
            latestMemory?.sceneVisibility ||
            board?.lastSceneVisibility ||
            'PUBLIC',
    );
    const isPrivateScene = sceneVisibility === 'PRIVATE';

    const publicTurnCount = clampNumber(Number(settings.duckBoardPublicTurnCount ?? 3), 1, 5, 3);
    let recentMessages = [];
    let latestUnsummarizedTurns = [];

    if (refreshMode === 'mode_a') {
        // [모드 A] 새 대화가 진행된 수동 새로고침: 최신 미요약 원문 턴(1턴=유저1+캐릭터1 페어)을 반드시 포함
        latestUnsummarizedTurns = sliceLatestUnsummarizedTurns(
            chat,
            publicTurnCount,
            names,
            store?.lastSummarizedIndex ?? -1,
            lastGeneratedMsgId,
        );
        recentMessages = latestUnsummarizedTurns;
    } else if (refreshMode === 'mode_b') {
        // [모드 B] 새 대화 없는 연속 수동 새로고침: 방금 다룬 원문 대화 완전 제외 (입력 토큰 절감 & 중복 차단)
        latestUnsummarizedTurns = [];
        recentMessages = [];
    } else {
        // [auto] 기존 자동 요약 직후 2단계 체이닝: PUBLIC/SEMI_PUBLIC만 원문 턴 포함, PRIVATE은 원문 완전 배제
        recentMessages = isPrivateScene ? [] : sliceRecentDialogueTurns(chat, publicTurnCount, names);
    }

    // 과거 기억 랜덤 '끌올' 분기:
    // - 모드 B: 전체 요약이 3개 이상이면 70% 확률로 랜덤 과거 요약 1~2개 전달
    // - auto / 모드 A: 전체 요약이 4개 이상이면 30% 확률로 랜덤 과거 요약 1개 전달
    let throwbackSummaries = [];
    const olderPool = validMemories.slice(0, Math.max(0, validMemories.length - recentSummaryCount));
    if (refreshMode === 'mode_b') {
        const eligibleModeB = validMemories.length >= 3 && olderPool.length > 0;
        const rollHitModeB =
            options.forceThrowback !== undefined ? Boolean(options.forceThrowback) : Math.random() < 0.7;
        if (eligibleModeB && rollHitModeB) {
            const pickCount = olderPool.length >= 2 ? 1 + Math.floor(Math.random() * 2) : 1;
            throwbackSummaries = pickRandomUniqueItems(olderPool, pickCount);
        }
    } else {
        const eligibleDefault = validMemories.length >= 4 && olderPool.length > 0;
        const rollHitDefault =
            options.forceThrowback !== undefined ? Boolean(options.forceThrowback) : Math.random() < 0.3;
        if (eligibleDefault && rollHitDefault) {
            throwbackSummaries = pickRandomUniqueItems(olderPool, 1);
        }
    }

    // DuckLore 초경량 컨텍스트 결합 (영구 설정 변화 + 비공개 제외 공개 복선만 + 활성 NPC 로스터)
    const loreContext = buildDuckLoreContextForBoard(maxValidIdx);

    // Ducky 현재 활성 감정 상위 3개 (삭제/stale 구간 배제, 중요도 내림차순 -> 최신순)
    const activeDuckyTop3 = Array.isArray(store?.ducky)
        ? [...store.ducky]
              .filter(
                  (e) =>
                      e &&
                      e.is_active &&
                      !e.is_resolved &&
                      !e.stale &&
                      (!Array.isArray(e.msgRange) || e.msgRange[1] <= maxValidIdx),
              )
              .sort((a, b) => {
                  const impDiff = (Number(b.importance) || 0) - (Number(a.importance) || 0);
                  if (impDiff !== 0) return impDiff;
                  return (b.createdAt || 0) - (a.createdAt || 0);
              })
              .slice(0, 3)
        : [];

    const duckyInsights = activeDuckyTop3.map((e) => {
        const catKey = normalizeDuckyCategory(e.category);
        const catMeta = DUCKY_CATEGORIES[catKey];
        return `[${catMeta.emoji} ${catKey} (${catMeta.labelKo}) | ${e.character} | 📍${e.importance}] ${e.summary}`;
    });

    // 캐릭터 말투·성격 앵커 (personaAnchors)
    const trackedChars = ensureTrackedCharacters();
    const anchorsMap = getPersonaAnchors();
    const personaAnchorLines = trackedChars
        .map((cName) => (anchorsMap[cName] ? `- ${cName}: ${anchorsMap[cName]}` : ''))
        .filter(Boolean);

    // 중복 회피 제목 리스트: 모드 B는 최근 20개 확장, auto 및 모드 A는 직전 10개
    const avoidTitleLimit = refreshMode === 'mode_b' ? 20 : 10;
    const recentTitlesToAvoid = Array.isArray(board?.posts)
        ? board.posts
              .slice(0, avoidTitleLimit)
              .map((p) => String(p?.title || '').trim())
              .filter(Boolean)
        : [];

    const categories = ensureDuckBoardCategories();

    const formatSummaryLine = (m) => {
        const line = `- (#${m.msgRange[0] + 1}~#${m.msgRange[1] + 1}${m.timeLocation ? ` | ${m.timeLocation}` : ''}) ${m.summary}`;
        return m.sceneVisibility === 'PRIVATE'
            ? `[PRIVATE_SCENE_DO_NOT_LEAK]\n${line}\n[/PRIVATE_SCENE_DO_NOT_LEAK]`
            : line;
    };

    const rawPlainSummaryLines =
        recentSummaries.length > 0
            ? recentSummaries
                  .map(
                      (m) =>
                          `- (#${m.msgRange[0] + 1}~#${m.msgRange[1] + 1}${m.timeLocation ? ` | ${m.timeLocation}` : ''}) ${m.summary}`,
                  )
                  .join('\n')
            : '(No summaries yet)';

    const recentSummaryText =
        refreshMode === 'auto'
            ? isPrivateScene
                ? `[PRIVATE_SCENE_DO_NOT_LEAK]\n${rawPlainSummaryLines}\n[/PRIVATE_SCENE_DO_NOT_LEAK]`
                : rawPlainSummaryLines
            : recentSummaries.length > 0
              ? recentSummaries.map(formatSummaryLine).join('\n')
              : '(No summaries yet)';

    const activeDuckyText = duckyInsights.length > 0 ? duckyInsights.join('\n') : '(No active Ducky emotions yet)';
    const personaAnchorText = personaAnchorLines.join('\n');

    return {
        triggerSource,
        refreshMode,
        currentLatestMsgId,
        lastGeneratedMsgId,
        names,
        board,
        categories,
        sceneVisibility,
        isPrivateScene,
        publicTurnCount,
        loreContext,
        permanentChangesLines: loreContext.permanentLines,
        publicPlotLines: loreContext.publicPlotLines,
        activeNpcs: loreContext.activeNpcs,
        npcRosterLines: loreContext.npcRosterLines,
        recentSummaries,
        recentSummaryText,
        throwbackSummaries,
        activeDuckyTop3,
        duckyInsights,
        activeDuckyText,
        personaAnchorLines,
        personaAnchorText,
        recentMessages,
        latestUnsummarizedTurns,
        recentTitlesToAvoid,
        avoidTitleLimit,
        charAppearRate: settings.duckBoardCharAppearRate ?? 15,
        npcCameoRate: settings.duckBoardNpcCameoRate ?? 20,
    };
}

/**
 * 모드별 최상단 핵심 지시문 생성 (auto vs manual 모드 A vs manual 모드 B — 무필터 고자극·헛소문 트위스트 반영)
 */
function buildModeTopDirective(ctxData) {
    const { refreshMode, sceneVisibility, isPrivateScene, names } = ctxData;

    if (refreshMode === 'mode_a') {
        return [
            `[MANUAL REFRESH MODE A — TOP-PRIORITY LOCATION TRANSITION, PRIVACY CHECK & HIGH-DOPAMINE CHAOS]`,
            `1. 먼저 아래 [latest_unsummarized_turns]의 현재 물리적 공간과 제3자 목격 가능성을 스스로 판별하라. (직전 요약이 PUBLIC이었더라도 방금 대화에서 집·개인 방·밀실로 이동했을 수 있고, 반대로 사적인 공간에서 공개 장소로 나왔을 수도 있다.)`,
            `2. 공개된 공간(PUBLIC / SEMI_PUBLIC)이라면 [latest_unsummarized_turns]의 사소한 디테일을 악의적/자극적으로 부풀린 억까·찌라시·광기 주접·목격담과 적나라한 댓글 키배를 터뜨려라.`,
            `3. 만약 사적인 공간(PRIVATE: 집 안, 방 안, 단둘의 비밀 대화/고백/밀회/다툼 등)으로 이동했다면, 일반 제3자는 실제 사실을 절대 알 수 없으므로 직접 언급을 엄격히 금지하되, **진실을 전혀 모르기 때문에 겉분위기만 보고 완전히 헛다리 짚는 자극적 날조 찌라시·억측 루머·세계관 병맛 사고·막장 썰**로 게시판을 불태워라! ("${names.charName}" 고정닉 등판이 ENABLED인 경우에만 정체를 숨긴 채 억까 글에 급발진 반박 허용)`,
        ].join('\n');
    }

    if (refreshMode === 'mode_b') {
        return [
            `[MANUAL REFRESH MODE B — CONSECUTIVE REFRESH / ZERO BLAND FILLER & 70%+ CHAOS EXPANSION]`,
            `1. 직전 배치에서 이미 최신 사건을 다뤘으므로 같은 소재 도배를 금지한다 ([recent_titles_to_avoid] 최근 20개 제목 반복 엄금). 시시하고 평범한 일상글도 절대 금지한다!`,
            `2. 이번 10개 글의 **70% 이상(최소 7~8개 이상)**을 ① 세계관 설정을 비튼 기상천외한 병맛 대형 사고·막장 치정/비리 폭로·자폭(TIFU) 썰, ② 무지성 광기 팬 vs 악성 안티의 피 튀기는 저격·키배, ③ 직전 페이지 글([recent_titles_to_avoid]) 중 1~2개를 대놓고 비꼬며 싸움 거는 저격글 및 과거 사건([Throwback Memories])의 자극적인 재점화(끌올) 루머로 채워라!`,
        ].join('\n');
    }

    return isPrivateScene
        ? `[FOG OF WAR — PRIVATE SCENE ("PRIVATE") + WILD FALSE-RUMOR TWIST: Third-party posters have ZERO knowledge of actual secrets inside [PRIVATE_SCENE_DO_NOT_LEAK] (recent raw dialogue is omitted; NEVER leak private facts). Instead, because netizens know NOTHING of the truth, make them wildly misinterpret outward vibes and spin sensationalized FAKE rumors, absurd misunderstandings (e.g., mistaking secret romance for a bloody feud), rabid fan/hater delusions, and bizarre in-world makjang accidents!]`
        : `[SCENE VISIBILITY — "${sceneVisibility}" (UNFILTERED CHAOS MODE): Third-party netizens witnessed or overheard fragments of [Recent Raw Dialogue Turns]. Blow trivial details wildly out of proportion into malicious tabloids, rabid stan screaming, absurd conspiracy theories, and ruthless comment-section keyboard battles!]`;
}

/**
 * 긴 10개 게시글 JSON 응답 전용 고내구성 복구 파서
 * @param {string} rawText
 * @returns {{ galleryName: string, charFixedNick: string, categories: string[], posts: any[] }}
 */
export function parseBoardBatchJsonWithRecovery(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        throw new Error('DuckBoard LLM 응답이 비어 있습니다.');
    }

    const sanitizeCats = (arr) =>
        Array.isArray(arr)
            ? Array.from(
                  new Set(
                      arr
                          .map((c) => String(c || '').replace(/[\[\]]/g, '').trim().slice(0, 12))
                          .filter(Boolean),
                  ),
              ).slice(0, 8)
            : [];

    try {
        const parsed = parseJsonWithRecovery(rawText);
        if (parsed && Array.isArray(parsed.posts) && parsed.posts.length > 0) {
            return {
                galleryName: String(parsed.galleryName || parsed.gallery_name || '').trim(),
                charFixedNick: String(
                    parsed.charFixedNick || parsed.charNickname || parsed.char_fixed_nick || '',
                ).trim(),
                categories: sanitizeCats(parsed.categories),
                posts: parsed.posts,
            };
        }
    } catch {
        // 2차 개별 게시글 복구로 폴백
    }

    const cleaned = repairUnescapedQuotesAndNewlinesInJson(
        rawText
            .replace(/<(?:think|thought|reasoning)>[\s\S]*?<\/(?:think|thought|reasoning)>/gi, '')
            .replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1')
            .replace(/```(?:json)?/gi, '')
            .replace(/[\u201C\u201D]/g, '"')
            .trim(),
    );

    const extractTopStr = (key) => {
        const m = cleaned.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*?)"`));
        return m ? m[1].replace(/\\"/g, '"').trim() : '';
    };

    const galleryName = extractTopStr('galleryName') || extractTopStr('gallery_name');
    const charFixedNick =
        extractTopStr('charFixedNick') || extractTopStr('charNickname') || extractTopStr('char_fixed_nick');

    let categories = [];
    const catMatch = cleaned.match(/"categories"\s*:\s*\[([\s\S]*?)\]/);
    if (catMatch) {
        categories = sanitizeCats([...catMatch[1].matchAll(/"((?:[^"\\]|\\.)*?)"/g)].map((m) => m[1]));
    }

    const postsIdx = cleaned.search(/"posts"\s*:\s*\[/);
    const recoveredPosts = [];

    if (postsIdx !== -1) {
        const arrStart = cleaned.indexOf('[', postsIdx);
        let depth = 0;
        let inStr = false;
        let esc = false;
        let objStart = -1;

        for (let i = arrStart + 1; i < cleaned.length; i++) {
            const ch = cleaned[i];
            if (inStr) {
                if (esc) {
                    esc = false;
                } else if (ch === '\\') {
                    esc = true;
                } else if (ch === '"') {
                    inStr = false;
                }
                continue;
            }
            if (ch === '"') {
                inStr = true;
            } else if (ch === '{') {
                if (depth === 0) objStart = i;
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0 && objStart !== -1) {
                    const objSlice = cleaned.slice(objStart, i + 1);
                    try {
                        const obj = parseJsonWithRecovery(objSlice);
                        if (obj && (obj.title || obj.content)) {
                            recoveredPosts.push(obj);
                        }
                    } catch {
                        // 단일 깨진 객체는 건너뛰고 나머지 정상 게시글 모두 복구
                    }
                    objStart = -1;
                }
            } else if (ch === ']' && depth === 0) {
                break;
            }
        }
    }

    if (recoveredPosts.length === 0) {
        const preview = cleaned.replace(/\s+/g, ' ').slice(0, 140);
        throw new Error(`게시글 JSON 파싱 및 복구에 실패했습니다. (미리보기: "${preview}")`);
    }

    return { galleryName, charFixedNick, categories, posts: recoveredPosts };
}

/**
 * 댓글 배열 JSON 응답 전용 고내구성 복구 파서
 * @param {string} rawText
 * @returns {Array<{ author: string, isChar: boolean, isOp?: boolean, text: string }>}
 */
export function parseBoardCommentsJsonWithRecovery(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        return [];
    }

    try {
        const parsed = parseJsonWithRecovery(rawText);
        if (parsed && Array.isArray(parsed.comments) && parsed.comments.length > 0) {
            return parsed.comments.filter((c) => c && String(c.text || c.content || '').trim());
        }
        if (Array.isArray(parsed) && parsed.length > 0) {
            return parsed.filter((c) => c && String(c.text || c.content || '').trim());
        }
    } catch {
        // 2차 개별 댓글 복구로 폴백
    }

    const cleaned = repairUnescapedQuotesAndNewlinesInJson(
        rawText
            .replace(/<(?:think|thought|reasoning)>[\s\S]*?<\/(?:think|thought|reasoning)>/gi, '')
            .replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1')
            .replace(/```(?:json)?/gi, '')
            .replace(/[\u201C\u201D]/g, '"')
            .trim(),
    );

    const recovered = [];
    let depth = 0;
    let inStr = false;
    let esc = false;
    let objStart = -1;
    const arrIdx = cleaned.indexOf('[');
    const scanStart = arrIdx !== -1 ? arrIdx + 1 : 0;

    for (let i = scanStart; i < cleaned.length; i++) {
        const ch = cleaned[i];
        if (inStr) {
            if (esc) {
                esc = false;
            } else if (ch === '\\') {
                esc = true;
            } else if (ch === '"') {
                inStr = false;
            }
            continue;
        }
        if (ch === '"') {
            inStr = true;
        } else if (ch === '{') {
            if (depth === 0) objStart = i;
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0 && objStart !== -1) {
                const slice = cleaned.slice(objStart, i + 1);
                try {
                    const obj = parseJsonWithRecovery(slice);
                    if (obj && String(obj.text || obj.content || '').trim()) {
                        recovered.push({
                            author: String(obj.author || '').trim(),
                            isChar: Boolean(obj.isChar),
                            isNpcCameo: Boolean(obj.isNpcCameo),
                            npcId: String(obj.npcId || '').trim(),
                            isOp: Boolean(obj.isOp),
                            text: String(obj.text || obj.content || '').trim(),
                        });
                    }
                } catch {
                    // 깨진 단일 객체 무시
                }
                objStart = -1;
            }
        }
    }

    if (recovered.length > 0) {
        return recovered;
    }

    const pairRegex =
        /"author"\s*:\s*"([^"]*)"[\s\S]*?"isChar"\s*:\s*(true|false)[\s\S]*?"(?:text|content)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    let m;
    while ((m = pairRegex.exec(cleaned)) !== null) {
        const text = m[3].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
        if (text) {
            recovered.push({
                author: m[1].trim(),
                isChar: m[2] === 'true',
                isOp: false,
                text,
            });
        }
    }

    return recovered;
}

/**
 * 랜덤 유동닉 폴백 생성
 */
function makeFallbackAnonNick() {
    const prefixes = ['ㅇㅇ', 'ㅇㅇ', 'ㅇㅇ', 'ㄱㅁㅊ', 'ㄴㄴ', 'ㅁㄴㅇㄹ'];
    const p = prefixes[Math.floor(Math.random() * prefixes.length)];
    const a = Math.floor(Math.random() * 200) + 14;
    const b = Math.floor(Math.random() * 240) + 10;
    return `${p}(${a}.${b})`;
}

/**
 * 게시글 객체 정규화 (스태거드 타임스탬프 오프셋 + 글쓴이 대댓글 isOp 감지 + 카테고리 매핑)
 */
function normalizePostObject(
    raw,
    charFixedNick,
    batchSeq,
    idxInBatch,
    validCategories,
    sourceMaxMsgId = -1,
    npcMapById = new Map(),
) {
    const isChar = Boolean(raw?.isChar);
    const isNpcCameo = !isChar && Boolean(raw?.isNpcCameo);
    const npcId = isNpcCameo ? String(raw?.npcId || '').trim() : '';
    const matchedNpc = npcId ? npcMapById.get(npcId) : null;

    let author = isChar && charFixedNick ? charFixedNick : String(raw?.author || '').trim() || makeFallbackAnonNick();
    if (isNpcCameo && matchedNpc?.boardNick) {
        author = matchedNpc.boardNick;
    }
    if (!isChar && charFixedNick && author === charFixedNick) {
        author = `${author}_동료`;
    }

    const offsetMinutes = STAGGER_MINUTES_OFFSETS[idxInBatch % STAGGER_MINUTES_OFFSETS.length] || 0;
    const postCreatedAt = Date.now() - offsetMinutes * 60 * 1000;

    const rawComments = Array.isArray(raw?.comments) ? raw.comments : [];
    const comments = rawComments
        .filter((c) => c && String(c.text || c.content || '').trim())
        .map((c, cIdx) => {
            const cIsChar = Boolean(c.isChar);
            const cIsNpcCameo = !cIsChar && Boolean(c.isNpcCameo);
            const cNpcId = cIsNpcCameo ? String(c.npcId || '').trim() : '';
            const cMatchedNpc = cNpcId ? npcMapById.get(cNpcId) : null;
            const cIsOp = Boolean(c.isOp) && !cIsChar;

            let cAuthor =
                cIsChar && charFixedNick
                    ? charFixedNick
                    : cIsOp
                      ? author
                      : String(c.author || '').trim() || makeFallbackAnonNick();
            if (cIsNpcCameo && cMatchedNpc?.boardNick) {
                cAuthor = cMatchedNpc.boardNick;
            }
            if (!cIsChar && charFixedNick && cAuthor === charFixedNick) {
                cAuthor = `${cAuthor}_동료`;
            }
            return {
                id: generateId('cmt'),
                author: cAuthor,
                isChar: cIsChar,
                isNpcCameo: cIsNpcCameo,
                npcId: cNpcId,
                isUser: false,
                isOp: cIsOp || cAuthor === author,
                text: String(c.text || c.content || '').trim(),
                createdAt: postCreatedAt + (cIdx + 1) * 30 * 1000,
            };
        });

    const likes = Math.max(0, Math.min(999, Math.round(Number(raw?.likes) || Math.floor(Math.random() * 14))));
    const views = Math.max(
        likes * 3 + 15,
        Math.min(9999, Math.round(Number(raw?.views) || Math.floor(Math.random() * 650) + 45)),
    );

    const rawCat = String(raw?.category || '').replace(/[\[\]]/g, '').trim().slice(0, 12);
    const fallbackCat = Array.isArray(validCategories) && validCategories.length > 0 ? validCategories[0] : '잡담';
    const category = rawCat || fallbackCat;

    return {
        id: generateId('post'),
        category,
        title: String(raw?.title || '(제목 없음)').trim(),
        author,
        isChar,
        isNpcCameo,
        npcId,
        isUser: false,
        content: String(raw?.content || '').trim(),
        views,
        likes,
        userLiked: false,
        rumorQueued: false,
        batchIndex: batchSeq,
        staggerIndex: idxInBatch,
        sourceMaxMsgId,
        createdAt: postCreatedAt,
        comments,
    };
}

/**
 * 스태거드 타임스탬프 표시 계산
 * @param {any} post
 * @param {number} [currentBatchSeq]
 * @returns {string}
 */
export function formatStaggeredPostTime(post, currentBatchSeq = 0) {
    if (!post) return '방금 전';

    if (post.isUser) {
        const diffSec = Math.max(0, Math.floor((Date.now() - Number(post.createdAt || Date.now())) / 1000));
        if (diffSec < 60) return '방금 전';
        if (diffSec < 3600) return `${Math.floor(diffSec / 60)}분 전`;
        if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}시간 전`;
        return `${Math.floor(diffSec / 86400)}일 전`;
    }

    const postBatch = Number.isFinite(Number(post.batchIndex)) ? Number(post.batchIndex) : currentBatchSeq;
    const ageBatches = Math.max(0, (Number(currentBatchSeq) || 0) - postBatch);
    const staggerIdx = clampNumber(Number(post.staggerIndex) || 0, 0, STAGGER_MINUTES_OFFSETS.length - 1, 0);
    const offsetMin = STAGGER_MINUTES_OFFSETS[staggerIdx] || 0;

    if (ageBatches === 0) {
        if (offsetMin <= 1) return '방금 전';
        if (offsetMin < 60) return `${offsetMin}분 전`;
        return `${Math.floor(offsetMin / 60)}시간 전`;
    }
    if (ageBatches === 1) {
        const hours = 3 + Math.floor(staggerIdx / 3);
        return `${hours}시간 전`;
    }
    if (ageBatches === 2) {
        return '어제';
    }
    return `${ageBatches}일 전`;
}

/**
 * [수동 새로고침(모드 A/B) & 2단계 자동 체이닝(auto)] 단 1회 배치 호출(Temp 0.8, max_tokens >= 3500)로 새 게시글 10개 생성
 * - 생성이 성공적으로 완료될 때마다 현재 채팅의 최신 메시지 인덱스(chat.length - 1)를 lastGeneratedMsgId에 기록
 * @param {{
 *   triggerSource?: 'auto' | 'manual',
 *   manualModeOverride?: 'mode_a' | 'mode_b',
 *   sceneVisibilityOverride?: string,
 *   forceThrowback?: boolean,
 *   forceCharAppear?: boolean,
 *   forceNpcCameo?: boolean,
 *   cameoNpcId?: string,
 * }} [options]
 */
export async function refreshDuckBoardPosts(options = {}) {
    const settings = getSettings();
    if (!settings.duckBoardEnabled) {
        throw new Error('DuckBoard 기능이 비활성화되어 있습니다. [DuckMemory 설정]에서 활성화해 주세요.');
    }
    if (!isOneToOneChat()) {
        throw new Error('DuckBoard는 1:1 캐릭터 채팅방에서만 사용할 수 있습니다.');
    }

    const chatKey = getCurrentChatKey();
    if (activeBoardRefreshChatKey === chatKey) {
        throw new Error('이미 새 게시글을 불러오는 중입니다. 잠시만 기다려 주세요.');
    }

    const effectiveTriggerSource = options.triggerSource === 'auto' ? 'auto' : 'manual';
    const previewManual = effectiveTriggerSource === 'manual' ? resolveManualRefreshMode() : null;
    activeBoardRefreshChatKey = chatKey;
    activeBoardRefreshMode =
        effectiveTriggerSource === 'manual' ? options.manualModeOverride || previewManual.mode : 'auto';

    try {
        const worldInfoText = settings.useWorldInfo ? await getActiveWorldInfoText(undefined, 1600) : '';
        ensureDuckBoardCategories(worldInfoText);

        const ctxData = buildDuckBoardContext({
            ...options,
            triggerSource: effectiveTriggerSource,
        });
        activeBoardRefreshMode = ctxData.refreshMode;

        const {
            refreshMode,
            names,
            board,
            categories,
            sceneVisibility,
            isPrivateScene,
            publicTurnCount,
            permanentChangesLines,
            publicPlotLines,
            activeNpcs,
            npcRosterLines,
            recentSummaries,
            recentSummaryText,
            throwbackSummaries,
            activeDuckyTop3,
            duckyInsights,
            personaAnchorLines,
            recentMessages,
            latestUnsummarizedTurns,
            recentTitlesToAvoid,
            avoidTitleLimit,
            charAppearRate,
            npcCameoRate,
        } = ctxData;

        const charShouldAppear =
            options.forceCharAppear !== undefined
                ? Boolean(options.forceCharAppear)
                : Math.random() * 100 < charAppearRate;

        const npcShouldCameo =
            activeNpcs.length > 0 &&
            (options.forceNpcCameo !== undefined
                ? Boolean(options.forceNpcCameo)
                : Math.random() * 100 < npcCameoRate);
        const cameoNpc = npcShouldCameo
            ? activeNpcs.find((n) => n.id === options.cameoNpcId) ||
              activeNpcs[Math.floor(Math.random() * activeNpcs.length)]
            : null;

        const systemPrompt = DUCKBOARD_BATCH_SYSTEM_PROMPT.replace(/\{\{user\}\}/g, names.userName).replace(
            /\{\{char\}\}/g,
            names.charName,
        );

        const topCharEmotion = activeDuckyTop3[0];
        const charAppearDirective = charShouldAppear
            ? `ENABLED (${charAppearRate}% roll hit) — Have "${names.charName}" appear under charFixedNick ("isChar": true) in 1 post OR 1-2 comments: either losing their temper and snapping back sharply at a malicious hater/rumor thread about themselves (almost blowing their cover!) OR reacting in sheer horror/disgust at an unhinged delusional fan post. Reflect their top Ducky emotion (${topCharEmotion ? `${topCharEmotion.emoji} ${topCharEmotion.category}: ${topCharEmotion.summary}` : 'inner conflict'}) and personaAnchor speech habit while hiding their real name.`
            : `DISABLED — All posts and comments in this batch must have isChar: false.`;

        const npcCameoDirective = cameoNpc
            ? `ENABLED (${npcCameoRate}% roll hit) — Have world NPC "${cameoNpc.name_ko || cameoNpc.name_en}" (npcId: "${cameoNpc.id}", role: "${cameoNpc.role || 'resident'}", traits: "${cameoNpc.traits || ''}", boardNick: ${cameoNpc.boardNick ? `"${cameoNpc.boardNick}" (MUST reuse this exact handle)` : 'create a fitting Korean fixed handle matching their occupation/personality, distinct from charFixedNick'}) make a chaotic cameo ("isNpcCameo": true, "npcId": "${cameoNpc.id}", "isChar": false) in 1 post OR 1-2 comments — e.g., furiously refuting a rumor about their department/themselves or grumbling bitterly from their insider position without overtly spoiling their real name.`
            : `DISABLED — Set "isNpcCameo": false and "npcId": "" on all posts and comments (still drag real NPCs from [Active World NPC Roster] into 3rd-person gossip/tabloids!).`;

        const duckLoreSection = [
            `[Permanent World & Relationship Changes (Strict Continuity)]`,
            permanentChangesLines.length > 0 ? permanentChangesLines.join('\n') : '(None recorded yet)',
            '',
            `[Public World Plots & Rumor Seeds (Pre-incident buildup — Private secrets strictly excluded)]`,
            publicPlotLines.length > 0 ? publicPlotLines.join('\n') : '(No active public plots)',
            '',
            `[Active World NPC Roster (id | name | role | 1-line traits | boardNick — Reference naturally in gossip)]`,
            npcRosterLines.length > 0 ? npcRosterLines.join('\n') : '(No named NPCs registered yet)',
        ];

        const throwbackBlock =
            throwbackSummaries.length > 0
                ? throwbackSummaries.map((m) => `- (#${m.msgRange[0] + 1}~#${m.msgRange[1] + 1}) ${m.summary}`).join('\n')
                : '';

        const duckyBlock = duckyInsights.length > 0 ? duckyInsights.join('\n') : '(No active Ducky emotions)';
        const anchorBlock = personaAnchorLines.length > 0 ? personaAnchorLines.join('\n') : '';
        const categoriesCached = Array.isArray(board?.categories) && board.categories.length >= 3;
        const modeTopDirective = buildModeTopDirective(ctxData);

        const rawTurnsSection =
            refreshMode === 'mode_a'
                ? [
                      '',
                      `[latest_unsummarized_turns (${publicTurnCount} turns max, 1 turn = User 1 + Char 1 pair — Self-check PUBLIC vs PRIVATE first!)]`,
                      latestUnsummarizedTurns.length > 0
                          ? latestUnsummarizedTurns.join('\n')
                          : '(No new unsummarized dialogue)',
                  ]
                : refreshMode === 'auto' && !isPrivateScene
                  ? [
                        '',
                        `[Recent Raw Dialogue Turns (${publicTurnCount} turns = User+Char pairs)]`,
                        recentMessages.length > 0 ? recentMessages.join('\n') : '(No recent dialogue)',
                    ]
                  : [];

        const avoidHeader =
            refreshMode === 'mode_b'
                ? `[recent_titles_to_avoid (Latest ${avoidTitleLimit} titles — Strictly block duplicate topics; allow 1-2 playful sequel/rebuttal continuation posts)]`
                : `[recent_titles_to_avoid (Latest ${avoidTitleLimit} titles — Do NOT repeat these topics; at most 1 post may be a sequel/rebuttal)]`;

        const throwbackHeader =
            refreshMode === 'mode_b'
                ? `[Throwback Memories (70% Mode-B Roll Hit, ${throwbackSummaries.length} items — Use for nostalgia/aftermath "끌올" threads)]`
                : `[Throwback Memory (30% Roll Hit — Use for 1 "저번에 그 일 결국 어떻게 됨?" callback post)]`;

        const closingInstruction =
            refreshMode === 'mode_b'
                ? `Generate 10 UNFILTERED, high-dopamine Korean community posts (70%+ bizarre world accidents/TIFU disasters, makjang exposés, rabid stan vs hater wars, sniper callouts to recent_titles_to_avoid, and spicy throwback rumors — ZERO bland slice-of-life!) with 2-4 chaotic keyboard-battle comments each (including triggered OP clapbacks with isOp: true). Escape all inner quotes safely and output ONLY a single raw JSON object.`
                : `Generate 10 UNFILTERED, high-dopamine Korean community posts (2-3 malicious hater/tabloid rumor threads, 2 rabid stan/delusional shipping threads, 3-4 bizarre world accidents/makjang/TIFU threads, and 1-2 sniper/aggro/cameo threads — ZERO polite moralizing or bland daily life!) with 2-4 chaotic keyboard-battle comments each (including triggered OP clapbacks with isOp: true). Escape all inner quotes safely and output ONLY a single raw JSON object.`;

        // Stage 1: 전체 컨텍스트 (모드별 최상단 지시문 최우선 배치)
        const stage1Prompt = [
            modeTopDirective,
            '',
            `[Generation Mode] ${refreshMode.toUpperCase()}`,
            `[Fictional World & Cast] User: "${names.userName}", Character: "${names.charName}"`,
            `[Reference Scene Visibility] ${refreshMode === 'mode_a' ? `DYNAMIC_SELF_CHECK (Prior summary was ${sceneVisibility})` : sceneVisibility}`,
            `[Existing Gallery Name] ${board?.galleryName || '(Create a fitting Korean community board name)'}`,
            `[Existing Categories] ${categoriesCached ? JSON.stringify(categories) : '(Generate 5-6 world-specific Korean categories)'}`,
            `[Character Fixed Nickname (charFixedNick)] ${board?.charFixedNick || '(Create a fitting Korean fixed handle for the character)'}`,
            `[Character Direct Appearance] ${charAppearDirective}`,
            `[NPC Cameo Appearance] ${npcCameoDirective}`,
            ...(recentTitlesToAvoid.length > 0 ? [avoidHeader, JSON.stringify(recentTitlesToAvoid)] : []),
            ...(worldInfoText
                ? [
                      '',
                      `[World Info / Lorebook Reference — Posters are residents/members of this world]`,
                      worldInfoText,
                  ]
                : []),
            '',
            ...duckLoreSection,
            '',
            `[Recent Story Summaries (${recentSummaries.length} items)]`,
            recentSummaryText,
            '',
            `[Ducky Active Emotional Memories (Top ${duckyInsights.length})]`,
            duckyBlock,
            ...(anchorBlock ? ['', `[Character Persona & Speech Anchors (personaAnchors)]`, anchorBlock] : []),
            ...(throwbackBlock ? ['', throwbackHeader, throwbackBlock] : []),
            ...rawTurnsSection,
            '',
            closingInstruction,
        ].join('\n');

        // Stage 2 폴백: 원문 대화 제외 + 요약/Ducky/DuckLore/로어북 사용
        const stage2Prompt = [
            modeTopDirective,
            '',
            `[Fictional World Community Simulator — Metadata Context (${refreshMode.toUpperCase()})]`,
            `[Participants] User: "${names.userName}", Character: "${names.charName}"`,
            `[Scene Visibility] ${sceneVisibility}`,
            `[Existing Gallery Name] ${board?.galleryName || ''}`,
            `[Existing Categories] ${JSON.stringify(categories)}`,
            `[Character Fixed Nickname (charFixedNick)] ${board?.charFixedNick || ''}`,
            `[Character Direct Appearance] ${charAppearDirective}`,
            `[NPC Cameo Appearance] ${npcCameoDirective}`,
            ...(recentTitlesToAvoid.length > 0 ? [avoidHeader, JSON.stringify(recentTitlesToAvoid)] : []),
            ...(worldInfoText ? ['', `[World Setting Reference]`, worldInfoText] : []),
            '',
            ...duckLoreSection,
            '',
            `[Recent Story Summaries]`,
            recentSummaryText,
            '',
            `[Ducky Active Emotional Memories]`,
            duckyBlock,
            ...(anchorBlock ? ['', `[Character Persona Anchors]`, anchorBlock] : []),
            ...(throwbackBlock ? ['', throwbackHeader, throwbackBlock] : []),
            '',
            closingInstruction,
        ].join('\n');

        // Stage 3 최종 안전 폴백: 승인된 순수 영문 요약 + DuckLore + 영문 Ducky 요약 전용
        const stage3Prompt = [
            modeTopDirective,
            '',
            `[Fictional Narrative Archive -> In-World Korean Community Reaction Generator (${refreshMode.toUpperCase()})]`,
            `[Protagonists] "${names.userName}" and "${names.charName}"`,
            `[Scene Visibility] ${sceneVisibility}`,
            `[Gallery Name] ${board?.galleryName || ''}`,
            `[Categories] ${JSON.stringify(categories)}`,
            `[Character Fixed Nickname] ${board?.charFixedNick || ''}`,
            `[Character Direct Appearance] ${charAppearDirective}`,
            `[NPC Cameo Appearance] ${npcCameoDirective}`,
            ...(recentTitlesToAvoid.length > 0 ? [avoidHeader, JSON.stringify(recentTitlesToAvoid)] : []),
            ...duckLoreSection,
            `[Approved English Story Summaries]`,
            recentSummaryText,
            `[Ducky Active Emotions (Pure English)]`,
            duckyBlock,
            ...(anchorBlock ? [`[Character Persona Anchors]`, anchorBlock] : []),
            ...(throwbackBlock ? [throwbackHeader, throwbackBlock] : []),
            '',
            `Using ONLY the approved English story context above, ${closingInstruction}`,
        ].join('\n');

        const maxTokens = Math.max(3500, Math.min(10000, Number(settings.summaryMaxTokens) || 5000));
        const stages = [
            { label: 'Stage 1 (Full Context)', prompt: stage1Prompt },
            { label: 'Stage 2 (Summary + WorldInfo, No Raw Chat)', prompt: stage2Prompt },
            { label: 'Stage 3 (Pure-English Approved Summary & DuckLore Only)', prompt: stage3Prompt },
        ];

        let rawOutput = '';
        let parsed = null;
        let lastErr = null;

        for (let i = 0; i < stages.length; i++) {
            const st = stages[i];
            try {
                rawOutput = await callDuckBoardProfile(
                    [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: st.prompt },
                    ],
                    { maxTokens },
                );
                parsed = parseBoardBatchJsonWithRecovery(rawOutput);
                if (parsed && Array.isArray(parsed.posts) && parsed.posts.length > 0) {
                    break;
                }
            } catch (err) {
                lastErr = err;
                console.warn(
                    `[DuckBoard] 게시글 생성 ${st.label} 실패 (${i + 1}/${stages.length}):`,
                    err?.message || err,
                );
            }
        }

        if (!parsed || !Array.isArray(parsed.posts) || parsed.posts.length === 0) {
            throw lastErr || new Error('게시글 생성에 실패했습니다.');
        }

        if (getCurrentChatKey() !== chatKey) {
            console.warn('[DuckBoard] 게시글 생성 완료 시 채팅방이 변경되어 저장을 취소했습니다.');
            return null;
        }

        const liveBoard = getDuckBoardStore();
        if (!liveBoard) return null;

        liveBoard.lastSceneVisibility = sceneVisibility;

        // 자동이든 수동이든 10개 글 배치 생성이 성공 완료될 때마다 현재 채팅창 최신 메시지 인덱스(chat.length - 1) 기록
        const latestMsgIdAtSave = getLatestChatMsgId();
        liveBoard.lastGeneratedMsgId = latestMsgIdAtSave;

        // 최초 생성된 charFixedNick은 채팅방 끝까지 불변 유지
        if (!liveBoard.charFixedNick && parsed.charFixedNick) {
            liveBoard.charFixedNick = parsed.charFixedNick;
        }
        const effectiveCharNick = liveBoard.charFixedNick || parsed.charFixedNick || `${names.charName}_고닉`;
        if (!liveBoard.charFixedNick) {
            liveBoard.charFixedNick = effectiveCharNick;
        }

        if (parsed.galleryName) {
            liveBoard.galleryName = parsed.galleryName;
        } else if (!liveBoard.galleryName) {
            liveBoard.galleryName = `${names.charName} 세계관 커뮤니티`;
        }

        // 세계관 카테고리 1회 캐싱
        if (
            Array.isArray(parsed.categories) &&
            parsed.categories.length >= 3 &&
            (!liveBoard.categoriesInitialized ||
                !Array.isArray(liveBoard.categories) ||
                liveBoard.categories.length === 0)
        ) {
            liveBoard.categories = parsed.categories;
            liveBoard.categoriesInitialized = true;
        } else if (!Array.isArray(liveBoard.categories) || liveBoard.categories.length === 0) {
            liveBoard.categories = categories;
        }

        const nextBatchSeq = (Number(liveBoard.batchSeq) || 0) + 1;
        liveBoard.batchSeq = nextBatchSeq;

        const npcMapById = new Map(activeNpcs.map((n) => [n.id, n]));
        const rawBatchSlice = parsed.posts.slice(0, POSTS_PER_PAGE);

        // NPC 카메오 등판 닉네임 영구 캐싱 (최초 등판 시 npc.boardNick 저장, 이후 동일 닉네임 유지)
        for (const p of rawBatchSlice) {
            if (p && !p.isChar && p.isNpcCameo) {
                const resolvedNpcId =
                    p.npcId && npcMapById.has(String(p.npcId).trim())
                        ? String(p.npcId).trim()
                        : cameoNpc?.id || '';
                if (resolvedNpcId && npcMapById.has(resolvedNpcId)) {
                    p.npcId = resolvedNpcId;
                    const cached = await cacheNpcBoardNick(resolvedNpcId, p.author, effectiveCharNick);
                    if (cached) {
                        npcMapById.get(resolvedNpcId).boardNick = cached;
                        p.author = cached;
                    }
                } else {
                    p.isNpcCameo = false;
                    p.npcId = '';
                }
            }
            if (Array.isArray(p?.comments)) {
                for (const c of p.comments) {
                    if (c && !c.isChar && c.isNpcCameo) {
                        const resolvedCmtNpcId =
                            c.npcId && npcMapById.has(String(c.npcId).trim())
                                ? String(c.npcId).trim()
                                : cameoNpc?.id || '';
                        if (resolvedCmtNpcId && npcMapById.has(resolvedCmtNpcId)) {
                            c.npcId = resolvedCmtNpcId;
                            const cached = await cacheNpcBoardNick(resolvedCmtNpcId, c.author, effectiveCharNick);
                            if (cached) {
                                npcMapById.get(resolvedCmtNpcId).boardNick = cached;
                                c.author = cached;
                            }
                        } else {
                            c.isNpcCameo = false;
                            c.npcId = '';
                        }
                    }
                }
            }
        }

        const finalBoard = getDuckBoardStore();
        if (!finalBoard) return null;
        const activeCategories = [...finalBoard.categories];

        const newPosts = rawBatchSlice.map((p, idx) => {
            const norm = normalizePostObject(
                p,
                effectiveCharNick,
                nextBatchSeq,
                idx,
                activeCategories,
                latestMsgIdAtSave,
                npcMapById,
            );
            if (norm.category && !activeCategories.includes(norm.category) && activeCategories.length < 8) {
                activeCategories.push(norm.category);
            }
            return norm;
        });
        finalBoard.categories = activeCategories;

        // 맨 앞(1페이지)에 추가 → 기존 글들은 자연스럽게 2페이지, 3페이지...로 밀려남
        finalBoard.posts = [...newPosts, ...finalBoard.posts];
        finalBoard.updatedAt = Date.now();

        await saveChatStore(chatKey);
        if (typeof onBoardUpdatedUIHook === 'function') {
            try {
                onBoardUpdatedUIHook();
            } catch {
                // UI 훅 오류 격리
            }
        }
        return {
            refreshMode,
            lastGeneratedMsgId: finalBoard.lastGeneratedMsgId,
            galleryName: finalBoard.galleryName,
            charFixedNick: finalBoard.charFixedNick,
            categories: finalBoard.categories,
            sceneVisibility,
            addedCount: newPosts.length,
            totalPosts: finalBoard.posts.length,
        };
    } finally {
        if (activeBoardRefreshChatKey === chatKey) {
            activeBoardRefreshChatKey = null;
            activeBoardRefreshMode = null;
        }
    }
}

/**
 * 1단계 자동 요약 완료 직후 백그라운드에서 비차단으로 호출되는 2단계 DuckBoard 자동 생성 트리거
 * - triggerSource: 'auto'를 명시하여 수동 새로고침(모드 A/B)과 명확히 구분하며 기존 scene_visibility 분기 100% 보존
 * - 완료 시에도 동일하게 lastGeneratedMsgId = chat.length - 1 기록 연동
 * @param {{ sceneVisibility?: string, chatKey?: string }} [info]
 */
export function triggerAutoDuckBoardAfterSummary(info = {}) {
    const settings = getSettings();
    if (!settings.duckBoardEnabled || !settings.duckBoardAutoGenerateOnSummary) {
        return Promise.resolve(null);
    }
    const targetChatKey = info.chatKey || getCurrentChatKey();
    return Promise.resolve()
        .then(async () => {
            if (getCurrentChatKey() !== targetChatKey) return null;
            return await refreshDuckBoardPosts({
                triggerSource: 'auto',
                sceneVisibilityOverride: info.sceneVisibility,
            });
        })
        .catch((err) => {
            console.warn(
                '[DuckBoard] 2단계 자동 요약 연동 게시글 생성 실패 (1단계 DuckMemory/Ducky 데이터는 안전 보존됨):',
                err?.message || err,
            );
            return null;
        });
}

// summarizer.js의 1단계 자동 요약 완료 이벤트에 2단계 체이닝 리스너 연결
setAutoDuckBoardChainingListener((info) => {
    triggerAutoDuckBoardAfterSummary(info);
});

/**
 * 게시글 조회수 +1 증가
 */
export async function incrementPostView(postId) {
    const board = getDuckBoardStore();
    if (!board) return null;
    const post = board.posts.find((p) => p.id === postId);
    if (!post) return null;
    post.views = (Number(post.views) || 0) + 1;
    await saveChatStore();
    return post;
}

/**
 * 게시글 공감(좋아요) 토글
 */
export async function togglePostLike(postId) {
    const board = getDuckBoardStore();
    if (!board) return null;
    const post = board.posts.find((p) => p.id === postId);
    if (!post) return null;

    if (post.userLiked) {
        post.userLiked = false;
        post.likes = Math.max(0, (Number(post.likes) || 0) - 1);
    } else {
        post.userLiked = true;
        post.likes = (Number(post.likes) || 0) + 1;
    }
    await saveChatStore();
    return post;
}

/**
 * [댓글 더보기 / 새로고침] 선택된 게시글에 추가 반응 댓글 4~5개 즉시 생성
 */
export async function generateMoreCommentsForPost(postId, options = {}) {
    const settings = getSettings();
    if (!settings.duckBoardEnabled) throw new Error('DuckBoard 기능이 비활성화되어 있습니다.');

    const chatKey = getCurrentChatKey();
    const board = getDuckBoardStore();
    const post = board?.posts.find((p) => p.id === postId);
    if (!post) throw new Error('게시글을 찾을 수 없습니다.');

    const ctxData = buildDuckBoardContext({ triggerSource: 'auto' });
    const {
        names,
        sceneVisibility,
        isPrivateScene,
        recentSummaries,
        permanentChangesLines,
        publicPlotLines,
        activeNpcs,
        npcRosterLines,
        duckyInsights,
        personaAnchorLines,
        npcCameoRate,
    } = ctxData;
    const charShouldAppear = Math.random() * 100 < (settings.duckBoardCharAppearRate ?? 15);
    const npcShouldCameo =
        activeNpcs.length > 0 &&
        (options.forceNpcCameo !== undefined
            ? Boolean(options.forceNpcCameo)
            : Math.random() * 100 < npcCameoRate);
    const cameoNpc = npcShouldCameo
        ? activeNpcs.find((n) => n.id === options.cameoNpcId) ||
          activeNpcs[Math.floor(Math.random() * activeNpcs.length)]
        : null;
    const worldInfoText = settings.useWorldInfo ? await getActiveWorldInfoText(undefined, 900) : '';

    const existingCommentsText = (post.comments || []).map((c) => `- ${c.author}: ${c.text}`).join('\n');

    const rawStorySummary =
        recentSummaries.length > 0
            ? recentSummaries.map((m) => `(#${m.msgRange[0] + 1}~#${m.msgRange[1] + 1}) ${m.summary}`).join('\n')
            : '(No summaries)';
    const recentStorySummaryText = isPrivateScene
        ? `[PRIVATE_SCENE_DO_NOT_LEAK]\n${rawStorySummary}\n[/PRIVATE_SCENE_DO_NOT_LEAK]`
        : rawStorySummary;

    const charDirective =
        charShouldAppear && board.charFixedNick
            ? `ENABLED — Include 1 sharp/triggered or disgusted comment written directly by "${board.charFixedNick}" (isChar: true) reflecting "${names.charName}"'s Ducky emotion and personaAnchor speech habit while hiding their real identity.`
            : `DISABLED — All comments must have isChar: false.`;

    const npcDirective = cameoNpc
        ? `ENABLED — Include 1 cameo comment by world NPC "${cameoNpc.name_ko || cameoNpc.name_en}" ("isNpcCameo": true, "npcId": "${cameoNpc.id}", "isChar": false, author: ${cameoNpc.boardNick ? `"${cameoNpc.boardNick}"` : 'create a fitting Korean fixed handle distinct from charFixedNick'}) snapping back at rumors or grumbling from their insider role (${cameoNpc.role}) without spoiling their real name.`
        : `DISABLED — Set "isNpcCameo": false and "npcId": "" on all comments.`;

    const loreCompactLines = [
        ...(permanentChangesLines.length > 0 ? [`[Permanent World Changes]`, ...permanentChangesLines] : []),
        ...(publicPlotLines.length > 0 ? [`[Public World Plots]`, ...publicPlotLines] : []),
        ...(npcRosterLines.length > 0 ? [`[Active World NPC Roster]`, ...npcRosterLines] : []),
    ];

    const systemPrompt = DUCKBOARD_MORE_COMMENTS_SYSTEM_PROMPT.replace(/\{\{user\}\}/g, names.userName).replace(
        /\{\{char\}\}/g,
        names.charName,
    );

    const stage1Prompt = [
        `[Gallery] ${board.galleryName || 'Community Board'}`,
        `[Scene Visibility] ${sceneVisibility}`,
        `[Participants] User: "${names.userName}", Character: "${names.charName}" (Fixed Nick: "${board.charFixedNick || ''}")`,
        `[Character Direct Appearance] ${charDirective}`,
        `[NPC Cameo Appearance] ${npcDirective}`,
        ...(worldInfoText ? ['', `[World Info / Lorebook Reference]`, worldInfoText] : []),
        ...(loreCompactLines.length > 0 ? ['', ...loreCompactLines] : []),
        '',
        `[Background Story Context]`,
        recentStorySummaryText,
        ...(duckyInsights.length > 0 ? ['', `[Ducky Active Emotions]`, duckyInsights.join('\n')] : []),
        ...(personaAnchorLines.length > 0 ? ['', `[Persona Anchors]`, personaAnchorLines.join('\n')] : []),
        '',
        `[Target Post] [${post.category}] ${post.title} (OP Author: ${post.author})`,
        post.content,
        '',
        `[Existing Comments]`,
        existingCommentsText || '(None)',
        '',
        `Generate 4 to 5 UNFILTERED, chaotic Korean comments continuing the keyboard battle (clashing savage fact-bombers, hater vs rabid shielder fights, popcorn/slang drips, and a triggered OP clapback with "isOp": true and author "${post.author}"). Use single quotes inside text instead of unescaped double quotes. Output ONLY the raw JSON object.`,
    ].join('\n');

    const stage2Prompt = [
        `[Fictional Unfiltered Community Thread Keyboard-Battle Generator]`,
        `[Gallery] ${board.galleryName || 'Community Board'}`,
        `[Scene Visibility] ${sceneVisibility}`,
        `[Protagonists] "${names.userName}" & "${names.charName}" (Fixed Nick: "${board.charFixedNick || ''}")`,
        `[Character Direct Appearance] ${charDirective}`,
        `[NPC Cameo Appearance] ${npcDirective}`,
        ...(loreCompactLines.length > 0 ? loreCompactLines : []),
        `[Approved English Story Context]`,
        recentStorySummaryText,
        `[Post Title] [${post.category}] ${post.title} (OP Author: ${post.author})`,
        `[Post Excerpt] ${String(post.content || '').slice(0, 240)}`,
        '',
        `Generate 4 to 5 raw, chaotic Korean keyboard-battle & drip comments (NO polite moralizing!) as a single raw JSON object.`,
    ].join('\n');

    const stage3Prompt = [
        `[Fictional Narrative Archive -> Unfiltered Korean Community Comment Generator]`,
        `[Gallery] ${board.galleryName || 'Community Board'}`,
        `[Scene Visibility] ${sceneVisibility}`,
        `[Protagonists] "${names.userName}" & "${names.charName}"`,
        `[Character Direct Appearance] ${charDirective}`,
        `[NPC Cameo Appearance] ${npcDirective}`,
        ...(loreCompactLines.length > 0 ? loreCompactLines : []),
        `[Approved English Story Context]`,
        recentStorySummaryText,
        `[Thread Topic] [${post.category}] ${post.title} (OP Author: ${post.author})`,
        '',
        `Based on the approved English story context above, generate 4 to 5 raw, chaotic Korean netizen comments (banmal, slang, keyboard battles, triggered OP reply) reacting to this thread topic. Output ONLY the raw JSON object.`,
    ].join('\n');

    const commentMaxTokens = Math.max(4000, Math.min(10000, settings.summaryMaxTokens || 4500));
    const stages = [
        { label: 'Stage 1', prompt: stage1Prompt },
        { label: 'Stage 2', prompt: stage2Prompt },
        { label: 'Stage 3', prompt: stage3Prompt },
    ];

    let list = [];
    let lastRaw = '';
    let lastErr = null;

    for (let attempt = 0; attempt < stages.length; attempt++) {
        const st = stages[attempt];
        try {
            const raw = await callDuckBoardProfile(
                [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: st.prompt },
                ],
                { maxTokens: commentMaxTokens },
            );
            lastRaw = raw;
            list = parseBoardCommentsJsonWithRecovery(raw);
            if (list.length > 0) break;
            console.warn(`[DuckBoard] 댓글 JSON 파싱 실패 (${st.label}), 다음 단계로 재시도. 원문:`, raw);
        } catch (apiErr) {
            lastErr = apiErr;
            console.warn(
                `[DuckBoard] 댓글 API 호출 오류 (${st.label}, ${attempt + 1}/${stages.length}):`,
                apiErr?.message || apiErr,
            );
        }
    }

    if (list.length === 0) {
        if (lastErr) throw lastErr;
        const preview = String(lastRaw || '').replace(/\s+/g, ' ').slice(0, 120);
        throw new Error(`댓글 JSON 파싱에 실패했습니다. (미리보기: "${preview}")`);
    }

    if (getCurrentChatKey() !== chatKey) return [];

    const liveBoard = getDuckBoardStore();
    const livePost = liveBoard?.posts.find((p) => p.id === postId);
    if (!livePost) return [];

    const npcMapById = new Map(activeNpcs.map((n) => [n.id, n]));
    const added = [];

    for (const c of list) {
        if (!c || !String(c.text || c.content || '').trim()) continue;
        const isChar = Boolean(c.isChar) && Boolean(liveBoard.charFixedNick);
        let isNpcCameo = !isChar && Boolean(c.isNpcCameo);
        let npcId = '';
        let cameoNick = '';

        if (isNpcCameo) {
            const resolvedId =
                c.npcId && npcMapById.has(String(c.npcId).trim())
                    ? String(c.npcId).trim()
                    : cameoNpc?.id || '';
            if (resolvedId && npcMapById.has(resolvedId)) {
                npcId = resolvedId;
                cameoNick = await cacheNpcBoardNick(resolvedId, c.author, liveBoard.charFixedNick || '');
                if (cameoNick) {
                    npcMapById.get(resolvedId).boardNick = cameoNick;
                }
            } else {
                isNpcCameo = false;
            }
        }

        const isOp = !isChar && !isNpcCameo && (Boolean(c.isOp) || String(c.author || '').trim() === livePost.author);
        let author = isChar
            ? liveBoard.charFixedNick
            : isNpcCameo && cameoNick
              ? cameoNick
              : isOp
                ? livePost.author
                : String(c.author || '').trim() || makeFallbackAnonNick();
        if (!isChar && liveBoard.charFixedNick && author === liveBoard.charFixedNick) {
            author = `${author}_동료`;
        }

        added.push({
            id: generateId('cmt'),
            author,
            isChar,
            isNpcCameo,
            npcId,
            isUser: false,
            isOp: isOp || author === livePost.author,
            text: String(c.text || c.content || '').trim(),
            createdAt: Date.now(),
        });
    }

    livePost.comments.push(...added);
    await saveChatStore(chatKey);
    return added;
}

/**
 * 사용자({{user}}) 직접 게시글 작성
 */
export async function createUserPost({ category, title, content, author }) {
    const board = getDuckBoardStore();
    if (!board) throw new Error('활성화된 1:1 채팅이 없습니다.');

    const cleanTitle = String(title || '').trim();
    const cleanContent = String(content || '').trim();
    if (!cleanTitle || !cleanContent) {
        throw new Error('제목과 본문을 모두 입력해 주세요.');
    }

    const cleanAuthor = String(author || board.userNick || 'ㅇㅇ(118.235)').trim();
    board.userNick = cleanAuthor;
    const cats = ensureDuckBoardCategories();

    const post = {
        id: generateId('post'),
        category: String(category || cats[0] || '잡담').trim() || '잡담',
        title: cleanTitle,
        author: cleanAuthor,
        isChar: false,
        isUser: true,
        content: cleanContent,
        views: 1,
        likes: 0,
        userLiked: false,
        rumorQueued: false,
        batchIndex: Number(board.batchSeq) || 0,
        staggerIndex: 0,
        createdAt: Date.now(),
        comments: [],
    };

    board.posts.unshift(post);
    board.updatedAt = Date.now();
    await saveChatStore();
    return post;
}

/**
 * 사용자({{user}}) 직접 댓글 작성 + 원글 작성자(isOp) 자동 판별
 */
export async function addUserComment(postId, text, author) {
    const board = getDuckBoardStore();
    if (!board) throw new Error('활성화된 1:1 채팅이 없습니다.');

    const post = board.posts.find((p) => p.id === postId);
    if (!post) throw new Error('게시글을 찾을 수 없습니다.');

    const cleanText = String(text || '').trim();
    if (!cleanText) throw new Error('댓글 내용을 입력해 주세요.');

    const cleanAuthor = String(author || board.userNick || 'ㅇㅇ(118.235)').trim();
    board.userNick = cleanAuthor;

    const comment = {
        id: generateId('cmt'),
        author: cleanAuthor,
        isChar: false,
        isUser: true,
        isOp: Boolean(post.isUser) || cleanAuthor === post.author,
        text: cleanText,
        createdAt: Date.now(),
    };

    post.comments.push(comment);
    await saveChatStore();
    return comment;
}

/**
 * 사용자 글/댓글에 대한 커뮤니티 후속 반응 댓글 1~2개 생성 (비동기 호출용 — DuckBoard 전용 프로필 & Temp 0.95 & 무필터 키배 톤 적용)
 * @param {string} postId
 * @param {string} triggerText
 * @param {boolean} [isNewPost=false]
 * @param {{ forceRun?: boolean }} [options]
 */
export async function generateCommunityReactionToUser(postId, triggerText, isNewPost = false, options = {}) {
    const settings = getSettings();
    const { profileId } = resolveDuckBoardProfileId();
    if (!settings.duckBoardEnabled || !profileId) return [];

    if (!isNewPost && !options.forceRun && Math.random() > 0.65) {
        return [];
    }

    const chatKey = getCurrentChatKey();
    const board = getDuckBoardStore();
    const post = board?.posts.find((p) => p.id === postId);
    if (!post) return [];

    const names = getParticipantNames();
    const charShouldAppear = Math.random() * 100 < (settings.duckBoardCharAppearRate ?? 15);
    const systemPrompt = DUCKBOARD_REPLY_SYSTEM_PROMPT.replace(/\{\{user\}\}/g, names.userName).replace(
        /\{\{char\}\}/g,
        names.charName,
    );

    const userPrompt = [
        `[Gallery] ${board.galleryName || 'Community Board'}`,
        `[Participants] User: "${names.userName}", Character: "${names.charName}" (Fixed Nick: "${board.charFixedNick || ''}")`,
        `[Character Direct Appearance] ${charShouldAppear && board.charFixedNick ? `ENABLED — 1 sharp/sly comment by "${board.charFixedNick}" (isChar: true)` : 'DISABLED — all 3rd-party (isChar: false)'}`,
        `[Original Post] [${post.category}] ${post.title} (OP Author: ${post.author})`,
        post.content,
        isNewPost
            ? '[Generate 1-2 unfiltered, chaotic first comments (blunt fact-bombs, accusing of bait/주작, spicy drips, or hype) reacting to this newly posted thread]'
            : `[New Comment] ${triggerText}\nGenerate 1-2 unfiltered, chaotic reply comments (keyboard battle, savage roast, drip, or triggered OP clapback) reacting to the new comment above.`,
    ].join('\n');

    try {
        const replyMaxTokens = Math.max(3000, Math.min(10000, settings.summaryMaxTokens || 4000));
        const raw = await callDuckBoardProfile(
            [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
            ],
            { maxTokens: replyMaxTokens },
        );
        const list = parseBoardCommentsJsonWithRecovery(raw);
        if (list.length === 0 || getCurrentChatKey() !== chatKey) return [];

        const liveBoard = getDuckBoardStore();
        const livePost = liveBoard?.posts.find((p) => p.id === postId);
        if (!livePost) return [];

        const added = list
            .slice(0, 2)
            .filter((c) => c && String(c.text || c.content || '').trim())
            .map((c) => {
                const isChar = Boolean(c.isChar) && Boolean(liveBoard.charFixedNick);
                const isOp = !isChar && (Boolean(c.isOp) || String(c.author || '').trim() === livePost.author);
                const author = isChar
                    ? liveBoard.charFixedNick
                    : isOp
                      ? livePost.author
                      : String(c.author || '').trim() || makeFallbackAnonNick();
                return {
                    id: generateId('cmt'),
                    author,
                    isChar,
                    isUser: false,
                    isOp: isOp || author === livePost.author,
                    text: String(c.text || c.content || '').trim(),
                    createdAt: Date.now(),
                };
            });

        livePost.comments.push(...added);
        await saveChatStore(chatKey);
        return added;
    } catch (err) {
        console.warn('[DuckBoard] 사용자 반응 댓글 생성 실패(무시):', err?.message || err);
        return [];
    }
}

/**
 * [이 소문을 채팅에 반영] 특정 게시글을 다음 턴 1회성 소문 컨텍스트 큐에 등록
 */
export async function queuePostRumorForChat(postId) {
    const board = getDuckBoardStore();
    if (!board) throw new Error('활성화된 1:1 채팅이 없습니다.');

    const post = board.posts.find((p) => p.id === postId);
    if (!post) throw new Error('게시글을 찾을 수 없습니다.');

    const snippet = String(post.content || '').replace(/\s+/g, ' ').slice(0, 110);
    const summaryLine = `[${board.galleryName || '커뮤니티'} 게시글] "${post.title}" (작성자: ${post.author}) — ${snippet}`;

    if (!board.pendingRumors.some((r) => r.postId === postId)) {
        board.pendingRumors.push({
            postId,
            title: post.title,
            summaryLine,
            sourceMaxMsgId: Number.isFinite(Number(post.sourceMaxMsgId))
                ? Number(post.sourceMaxMsgId)
                : getLatestChatMsgId(),
            addedAt: Date.now(),
        });
    }
    post.rumorQueued = true;
    await saveChatStore();
    return summaryLine;
}

/**
 * 생성 직전(injector.js)에서 호출: 대기 중인 소문 1줄 요약을 꺼내 프롬프트 문자열 반환 후 1회성 소비
 */
export async function consumeDuckBoardRumorPrompt() {
    const settings = getSettings();
    if (!settings.duckBoardEnabled) return '';

    const board = getDuckBoardStore();
    if (!board) return '';

    const lines = [];

    const maxValidMsgId = getLatestChatMsgId();

    if (Array.isArray(board.pendingRumors) && board.pendingRumors.length > 0) {
        for (const r of board.pendingRumors) {
            if (Number.isFinite(Number(r?.sourceMaxMsgId)) && Number(r.sourceMaxMsgId) > maxValidMsgId) continue;
            if (r?.summaryLine) lines.push(`- ${r.summaryLine}`);
        }
        board.pendingRumors = [];
        await saveChatStore();
    } else if (settings.duckBoardRumorInjectEnabled && board.posts.length > 0) {
        const candidate = board.posts.find(
            (p) =>
                !p.rumorQueued &&
                (!Number.isFinite(Number(p.sourceMaxMsgId)) || Number(p.sourceMaxMsgId) <= maxValidMsgId) &&
                ((Number(p.likes) || 0) >= 10 || /목격|썰|이슈|속보|저격|사고|찌라시/.test(String(p.category || ''))),
        );
        if (candidate) {
            const snippet = String(candidate.content || '').replace(/\s+/g, ' ').slice(0, 100);
            lines.push(`- [${board.galleryName || '커뮤니티'} 소문] "${candidate.title}" — ${snippet}`);
            candidate.rumorQueued = true;
            await saveChatStore();
        }
    }

    if (lines.length === 0) return '';
    return `<community_rumor>\nRecent online community buzz in-world (subtle background awareness only):\n${lines.join('\n')}\n</community_rumor>`;
}
