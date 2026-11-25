/**
 * DuckMemory 전체 파이프라인 자동 검증 테스트 (Node.js 내장 assert 사용)
 * 검증 범위:
 *  1. 설정 유효성 검사 (기본값 768, forceTemperature=true, summaryInterval 2~30 클램핑)
 *  2. JSON 복구 파서 (<think>, 코드펜스, 후행쉼표, 생 줄바꿈 복구)
 *  3. gemini-embedding-001 요청 규격 (x-goog-api-key, RETRIEVAL_DOCUMENT/QUERY, <3072 수동 L2 정규화, 2048 절단)
 *  4. ConnectionManagerRequestService 비차단 호출 + Temperature 0.1 강제 덮어쓰기 ON/OFF
 *  5. 트리거 지연 버퍼(Delay Buffer) + N개/X토큰 판단 + 1:1 채팅 전용 배제
 *  6. 수정 시 자동 재임베딩 + 한↔영 하이브리드 검색 + 컨텍스트 중복 제외 + 하드 토큰 캡 + 상단/하단 분리 주입
 *  7. 삭제/스와이프 동기화 (중간 삭제 해시 감지 포함) + JSON 백업 API Key 완전 배제 검증
 */

import assert from 'node:assert/strict';

// 1. SillyTavern.getContext() 모킹
const mockPrompts = {};
const mockSendRequestCalls = [];
const mockFetchCalls = [];

const mockContext = {
    groupId: null,
    characterId: '0',
    chatId: 'aria_chat_01',
    name1: '민수',
    name2: 'Aria',
    characters: [
        {
            name: 'Aria',
            avatar: 'aria.png',
            chat: 'aria_chat_01',
            personality: 'Cool-headed, dry sarcasm, hides vulnerability behind composure',
            description: 'Aria is an observant harbor archivist who speaks in short, blunt Korean sentences.',
        },
    ],
    chat: [],
    chatMetadata: {},
    extensionSettings: {
        connectionManager: {
            profiles: [
                { id: 'prof_gemini_flash', name: 'Gemini Flash Summary', api: 'makersuite', model: 'gemini-2.5-flash' },
            ],
        },
    },
    extension_prompt_types: { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    eventTypes: {
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_SENT: 'message_sent',
        MESSAGE_DELETED: 'message_deleted',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_EDITED: 'message_edited',
        CHAT_CHANGED: 'chat_changed',
        APP_READY: 'app_ready',
    },
    eventSource: { on() {} },
    saveSettingsDebounced() {},
    async saveMetadata() {},
    async getWorldInfoPrompt() {
        return {
            worldInfoBefore: '[World Info] 항구도시 아르카나: 마법 길드와 야간 등대 경비대가 운영하는 해안 도시.',
            worldInfoAfter: '',
        };
    },
    setExtensionPrompt(key, value, position, depth, scan, role) {
        mockPrompts[key] = { value, position, depth, scan, role };
    },
    ConnectionManagerRequestService: {
        async sendRequest(profileId, messages, maxTokens, custom, overridePayload) {
            mockSendRequestCalls.push({ profileId, messages, maxTokens, custom, overridePayload });
            // DuckBoard 추가 댓글 요청 모킹 (1차 절단 응답 -> 2차 정상 응답 자동 재시도 검증)
            if (messages?.[0]?.content?.includes('community comment generator') || messages?.[0]?.content?.includes('추가 댓글 생성기')) {
                if (!messages[1].content.includes('[Existing Comments]')) {
                    return {
                        content: JSON.stringify({
                            comments: [
                                { author: 'ㅇㅇ(14.32)', isChar: false, text: '국대 연금 개달달하네 ㅋㅋㅋ 마포 하이엔드 ㄷㄷ' },
                                { author: 'ㄱㅁㅊ(121.134)', isChar: false, text: 'ㄹㅇ 부럽다' },
                            ],
                        }),
                    };
                }
                // 1차 시도에서 스크린샷과 동일한 미종료 문자열 절단 시뮬레이션
                return {
                    content: '{ "comments": [ { "author": "ㅇㅇ(14.32)", "isChar": false, "text": "국대 연금 개달달하네 ㅋㅋㅋ 마포 하이엔',
                };
            }
            // DuckBoard 10개 배치 생성 요청 모킹
            if (messages?.[0]?.content?.includes('in-world community bulletin board') || messages?.[0]?.content?.includes('디시인사이드 마이너 갤러리')) {
                // Stage 1 / Stage 2 민감어(비동의/체벌) 안전 폴백 시뮬레이션:
                // globalThis.__simulateDarkThemeBlock 이 true일 때 원본 대화나 한국어 World Info가 포함되면 에러 발생 -> Stage 3(순수 영문 요약 전용)에서 성공하는지 검증
                if (
                    globalThis.__simulateDarkThemeBlock &&
                    (messages[1].content.includes('[Recent Dialogue Excerpt') ||
                        messages[1].content.includes('항구도시 아르카나'))
                ) {
                    throw new Error('API request failed: content blocked by safety filter on raw Korean triggers');
                }
                const posts = Array.from({ length: 10 }, (_, idx) => ({
                    category: idx < 3 ? '항구썰' : idx < 6 ? '잡담' : idx < 8 ? '고민/질문' : '유머',
                    title: `테스트 커뮤니티 글 #${idx + 1}`,
                    author: idx === 9 ? '새벽의등대지기' : `ㅇㅇ(118.${100 + idx})`,
                    isChar: idx === 9,
                    content: `오늘 항구 카페에서 본 썰 푼다 ㅋㅋ #${idx + 1}`,
                    views: 120 + idx * 35,
                    likes: idx === 0 ? 22 : idx,
                    comments: [
                        { author: 'ㄱㅁㅊ(223.38)', isChar: false, isOp: false, text: 'ㄹㅇ 나도 봄 ㅋㅋ' },
                        { author: idx === 9 ? '새벽의등대지기' : `ㅇㅇ(118.${100 + idx})`, isChar: idx === 9, isOp: true, text: '주작 아님 진짜임 ㅋㅋ' },
                    ],
                }));
                return {
                    content: JSON.stringify({
                        galleryName: '항구도시 마이너 갤러리',
                        charFixedNick: '새벽의등대지기',
                        categories: ['잡담', '항구썰', '등대정보', '고민/질문', '유머', '속보'],
                        posts,
                    }),
                };
            }
            // personaAnchor 1회 추출 모킹 (12~15단어 초경량 앵커 검증)
            if (messages?.[0]?.content?.includes('character-voice distiller')) {
                return {
                    content: JSON.stringify({
                        Aria: 'dry sarcasm, hides vulnerability behind calm composure, short blunt Korean sentences',
                    }),
                };
            }
            // Ducky 배치 한글 번역 모킹 (최대 10개 1-Call JSON 매핑 검증)
            if (messages?.[0]?.content?.includes('emotional memory metadata')) {
                const inputObj = JSON.parse(messages[1].content);
                const outObj = {};
                for (const [k, v] of Object.entries(inputObj)) {
                    outObj[k] = `[번역됨] ${String(v).slice(0, 32)}... 느꼈다.`;
                }
                return { content: JSON.stringify(outObj) };
            }
            // 번역 시스템 프롬프트 요청 시 (1차 로맨스 번역 거부 -> 2차 기계적 직역 폴백 성공 검증)
            if (messages?.[0]?.content?.includes('bilingual text localization engine')) {
                return {
                    content: '죄송합니다만 해당 로맨스 장면은 번역할 수 없습니다.',
                };
            }
            if (messages?.[0]?.content?.includes('mechanical English-to-Korean sentence translator')) {
                return {
                    content: '민수와 아리아는 폭우 속에서 항구 카페에서 만났다.\n아리아는 황동 열쇠를 민수에게 건넸다.',
                };
            }
            // 자극적 RP(베드씬/범죄) 1차 거부 응답 시 2차 비검열 아카이브 메타데이터 폴백 테스트
            if (
                globalThis.__simulateSummaryRefusal &&
                !messages?.[1]?.content?.includes('[CLINICAL FICTIONAL METADATA ARCHIVE OVERRIDE')
            ) {
                return {
                    content: "I'm sorry, I cannot summarize this explicit crime and intimate scene due to content policy.",
                };
            }
            const activeEmoMatch = messages?.[1]?.content?.match(/(emo_[a-zA-Z0-9_]+)\s*\|/);
            const resolvedList = globalThis.__resolveExistingEmotion && activeEmoMatch ? [activeEmoMatch[1]] : [];
            return {
                content: `<think>analyzing excerpt...</think>
\`\`\`json
{
  "summary": "Line 1: Minsu (민수) and Aria met at Harbor Cafe (항구 카페) during heavy rain.\\nLine 2: Aria placed an antique brass key (황동 열쇠) on the table.\\nLine 3: She explained the key belonged to her late grandfather.\\nLine 4: Minsu inspected the engraved lighthouse emblem on the key.\\nLine 5: Aria warned that rival collectors were searching the harbor.\\nLine 6: They agreed to reconvene at Old Lighthouse (옛 등대) at midnight.",
  "scene_visibility": "${globalThis.__mockSceneVisibility || 'PUBLIC'}",
  "time_location": "Rainy Friday evening, Harbor Cafe (항구 카페)",
  "keywords_en": ["Harbor Cafe", "brass key", "Old Lighthouse", "midnight"],
  "keywords_ko": ["항구 카페", "황동 열쇠", "옛 등대", "자정"],
  "state_updates": {
    "location": "Harbor Cafe (항구 카페)",
    "time": "Rainy Friday evening",
    "char_outfit": "Navy trench coat (네이비 트렌치코트), leather boots",
    "user_outfit": "Black hoodie, wet jeans",
    "char_inventory": "+Silver pocket watch (은회중시계), +Harbor map",
    "user_inventory": "+Antique brass key (황동 열쇠), +Smartphone",
    "relationship_status": "Cautious allies",
    "active_goals_or_promises": ["Meet at Old Lighthouse (옛 등대) at midnight"]
  },
  "emotional_memories": [
    {
      "character": "Aria",
      "category": "affection",
      "importance": 8,
      "summary": "Aria felt deep trust and relief when entrusting her grandfather's antique brass key to Minsu.",
      "quote": "\\"이 열쇠만큼은 절대 다른 사람에게 넘기면 안 돼.\\"",
      "keywords": ["황동 열쇠", "brass key", "신뢰", "trust", "등대"]
    },
    {
      "character": "Aria",
      "category": "anxiety",
      "importance": 3,
      "summary": "Aria felt anxious that rival collectors were closing in on the harbor.",
      "quote": "\\"추격자들이 벌써 항구까지 냄새를 맡았어.\\"",
      "keywords": ["추격자", "항구", "harbor", "lighthouse", "열쇠"]
    }
  ],
  "resolved_emotion_ids": ${JSON.stringify(resolvedList)}
}
\`\`\``,
            };
        },
    },
};

globalThis.SillyTavern = {
    getContext: () => mockContext,
};

// deterministic pseudo-embedding vector helper (raw unnormalized vector to verify L2 normalization!)
globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    mockFetchCalls.push({ url, headers: init.headers, body });
    const dim = body.outputDimensionality || 3072;
    const text = body.content.parts[0].text.toLowerCase();
    // Create unnormalized vector (scale 5.0) aligned by topic keywords (등대/lighthouse/열쇠/key)
    const vec = new Array(dim).fill(0.1);
    if (text.includes('등대') || text.includes('lighthouse') || text.includes('열쇠') || text.includes('key')) {
        vec[0] = 8.0;
        vec[1] = 6.0;
    } else if (text.includes('시장') || text.includes('market') || text.includes('검') || text.includes('sword')) {
        vec[2] = 8.0;
        vec[3] = 6.0;
    }
    return {
        ok: true,
        status: 200,
        async json() {
            return { embedding: { values: vec } };
        },
    };
};

// Import DuckMemory modules AFTER setting globals
const { getSettings, updateSettings } = await import('../src/settings.js');
const { parseJsonWithRecovery, l2Normalize, truncateToTokenLimit, estimateTokens } = await import('../src/utils.js');
const { embedDocument, embedQuery } = await import('../src/embedder.js');
const {
    summarizeRangeNow,
    callSummaryProfile,
    translateAllUntranslated,
    extractPersonaAnchorsOnce,
    translateDuckyEmotionsBatch,
} = await import('../src/summarizer.js');
const {
    getChatStore,
    editMemoryAndReembed,
    exportChatBackupJson,
    toggleMemoryFlag,
    syncOnMessageDeleted,
    syncOnMessageMutated,
    deleteMemory,
    deleteAllMemories,
    updateStateSheetManual,
} = await import('../src/memoryManager.js');
const { evaluateAutoTrigger, getUnsummarizedStats, getUnsummarizedGaps } = await import('../src/trigger.js');
const { injectMemoriesBeforeGeneration } = await import('../src/injector.js');
const {
    PROMPT_KEY_STATIC,
    PROMPT_KEY_DYNAMIC,
    PROMPT_KEY_RUMOR,
    DUCKY_PERSONA_FILTER_DIRECTIVE,
    SUMMARY_SYSTEM_PROMPT,
} = await import('../src/constants.js');
const {
    DUCKY_CATEGORIES,
    IMPORTANCE_LIFESPAN_MAP,
    countCompletedDialogueTurns,
    ensureTrackedCharacters,
    getInitialLifespanTurns,
    syncDuckyTurnDecay,
    applyDuckyRecallBoost,
    applyDuckySaturationDecay,
    selectCoreEmotionalImprints,
    enforcePersonaAnchorWordLimit,
    formatPersonaAnchorsBlock,
    editDuckyEmotionAndReembed,
    toggleDuckyEmotionFlag,
    buildCompactActiveEmotionsList,
    buildEmotionEmbeddingText,
} = await import('../src/duckyManager.js');
const {
    refreshDuckBoardPosts,
    getDuckBoardStore,
    togglePostLike,
    queuePostRumorForChat,
    parseBoardBatchJsonWithRecovery,
    parseBoardCommentsJsonWithRecovery,
    generateMoreCommentsForPost,
    buildDuckBoardContext,
    sliceRecentDialogueTurns,
    sliceLatestUnsummarizedTurns,
    resolveManualRefreshMode,
    syncDuckBoardLastGeneratedMsgId,
    updateDuckBoardCategoriesManual,
    formatStaggeredPostTime,
    triggerAutoDuckBoardAfterSummary,
    MANUAL_MODE_A_LOADING_TEXT,
    MANUAL_MODE_B_LOADING_TEXT,
} = await import('../src/duckBoard.js');
const { handleDuckBoardChatChanged } = await import('../src/duckBoardUI.js');

console.log('--- 1. 기본 설정 및 유효성 검사 테스트 ---');
const defaults = getSettings();
assert.equal(defaults.embeddingDimension, 768, '기본 임베딩 차원은 768이어야 합니다');
assert.equal(defaults.forceTemperature, true, 'Temperature 강제 덮어쓰기 기본값은 true여야 합니다');
assert.equal(defaults.summaryInterval, 10, '기본 자동 요약 대화 개수는 10이어야 합니다');
assert.equal(defaults.summaryMaxTokens, 10000, '기본 요약 최대 토큰은 10000이어야 합니다');
assert.equal(defaults.tokenBudgetCap, 10000, '기본 기억 주입 최대 토큰은 10000이어야 합니다');
assert.equal(defaults.useWorldInfo, true, 'World Info 반영 기본값은 true여야 합니다');

const clampedLow = updateSettings({ summaryInterval: 1 });
assert.equal(clampedLow.summaryInterval, 2, '최소 2개로 클램핑되어야 합니다');
const clampedHigh = updateSettings({ summaryInterval: 99 });
assert.equal(clampedHigh.summaryInterval, 30, '최대 30개로 클램핑되어야 합니다');
updateSettings({
    summaryInterval: 10,
    summaryProfileId: 'prof_gemini_flash',
    geminiApiKey: 'AIza_TEST_SECRET_KEY_DO_NOT_LEAK',
    delayBuffer: 3,
    tokenBudgetCap: 350,
});
console.log('PASS: 기본 설정 및 유효성 검사');

console.log('--- 2. JSON 복구 파서 및 2,048 토큰 절단 테스트 ---');
const recovered = parseJsonWithRecovery('<think>hmm</think>\n```json\n{"summary": "Line1\nLine2", "keywords_en": ["a",],}\n```');
assert.equal(recovered.summary, 'Line1\nLine2');
assert.deepEqual(recovered.keywords_en, ['a']);

// 닫는 중괄호(})가 토큰 절단으로 누락되었으나 summary 문장은 완성된 JSON 복구 검증
const truncatedJson = parseJsonWithRecovery('```json\n{"summary": "User and Aria arrived at the port and discussed the midnight plan.", "keywords_en": ["port", "Aria"');
assert.equal(truncatedJson.summary, 'User and Aria arrived at the port and discussed the midnight plan.');
assert.deepEqual(truncatedJson.keywords_en, ['port', 'Aria']);

// 스크린샷 1 케이스: summary 자체가 4단어("Tae-jun Woo (우태준")에서 잘린 경우 복구 거부(예외 발생) 검증
assert.throws(
    () => parseJsonWithRecovery('{"summary": "Tae-jun Woo (우태준'),
    /JSON 파싱 및 복구 실패/,
);

// 닫히지 않은 <think> 토큰 소진 시 명확한 안내 메시지 확인
assert.throws(
    () => parseJsonWithRecovery('<think>analyzing long dialogue without finishing'),
    /summaryMaxTokens/,
);

const hugeText = '한국어 긴 대화 테스트 문장입니다. '.repeat(400);
const trunc = truncateToTokenLimit(hugeText, 1900);
assert.equal(trunc.truncated, true);
assert.ok(estimateTokens(trunc.text) <= 1900, '절단 후 추정 토큰은 1900 이하');
console.log('PASS: JSON 복구 파서 및 토큰 절단');

console.log('--- 3. gemini-embedding-001 API 규격 및 <3072 수동 L2 정규화 테스트 ---');
const docEmb = await embedDocument('Harbor Cafe brass key');
assert.equal(docEmb.dimension, 768);
assert.equal(docEmb.normalized, true);
const norm768 = Math.sqrt(docEmb.values.reduce((s, v) => s + v * v, 0));
assert.ok(Math.abs(norm768 - 1.0) < 1e-5, `768차원 L2 Norm은 1.0이어야 함 (실제: ${norm768})`);
assert.equal(mockFetchCalls.at(-1).headers['x-goog-api-key'], 'AIza_TEST_SECRET_KEY_DO_NOT_LEAK');
assert.equal(mockFetchCalls.at(-1).body.taskType, 'RETRIEVAL_DOCUMENT');

const qEmb = await embedQuery('항구 카페 열쇠');
assert.equal(mockFetchCalls.at(-1).body.taskType, 'RETRIEVAL_QUERY');
assert.equal(qEmb.normalized, true);

const dim3072 = await embedQuery('test 3072', { outputDimensionality: 3072 });
assert.equal(dim3072.dimension, 3072);
assert.equal(dim3072.normalized, false, '3072차원은 수동 L2 정규화 생략');
console.log('PASS: gemini-embedding-001 규격 및 L2 정규화');

console.log('--- 4. Temperature 덮어쓰기 ON/OFF 및 요약 파이프라인 테스트 ---');
for (let i = 0; i < 15; i++) {
    mockContext.chat.push({
        is_user: i % 2 === 0,
        mes: i < 10
            ? `항구 카페에서 황동 열쇠와 옛 등대 약속에 대해 이야기했다. 메시지 ${i + 1}`
            : `최근 대화 내용입니다. 날씨 이야기 ${i + 1}`,
    });
}

// Delay buffer = 3 → 15 messages → confirmedEndIndex = 11 (12 confirmed messages >= 10)
const statsBefore = getUnsummarizedStats();
assert.equal(statsBefore.confirmedEndIndex, 11);
assert.equal(statsBefore.unsummarizedCount, 12);

// forceTemperature = true 테스트 (includePreset: false로 역할극/삭제된 프리셋 간섭 차단)
await summarizeRangeNow(0, 9, { silent: true });
assert.deepEqual(mockSendRequestCalls.at(-1).overridePayload, { temperature: 0.1 }, '체크 ON 시 temperature: 0.1 강제');
assert.equal(mockSendRequestCalls.at(-1).custom.includePreset, false, '체크 ON 시 includePreset 비활성화');
assert.equal(mockSendRequestCalls.at(-1).maxTokens, 10000, '요약 요청 maxTokens는 10000이어야 함');
assert.ok(mockSendRequestCalls.at(-1).messages[0].content.includes('"민수" and "Aria"'), '{{user}}/{{char}} 치환 확인');

// forceTemperature = false 테스트 (프리셋 Temperature 유지)
updateSettings({ forceTemperature: false });
await callSummaryProfile([{ role: 'user', content: 'test' }]);
assert.deepEqual(mockSendRequestCalls.at(-1).overridePayload, {}, '체크 OFF 시 overridePayload 비어 프리셋 유지');
assert.equal(mockSendRequestCalls.at(-1).custom.includePreset, true, '체크 OFF 시 includePreset 활성화');
updateSettings({ forceTemperature: true });

const store = getChatStore();
assert.equal(store.memories.length, 1);
assert.equal(store.memories[0].summary.split('\n').length, 6, '6줄 내외 요약이 온전히 보존되어야 함');
assert.ok(!/[가-힣]/.test(store.memories[0].summary), '요약 본문에서 영문(한국어) 한글 병기가 완전히 제거되어야 함');
assert.equal(store.memories[0].summaryKo, '', '자동 번역 OFF 시 초기 summaryKo는 비어 있어야 함');
const trRes = await translateAllUntranslated();
assert.equal(trRes.succeeded, 1, '1차 번역 거부 응답 시에도 2차 직역 폴백으로 번역 성공');
assert.ok(store.memories[0].summaryKo.includes('항구 카페'), '한글 번역 결과가 저장되어야 함');
assert.equal(store.lastSummarizedIndex, 9);
assert.equal(store.stateSheet.location, 'Harbor Cafe', '상태 시트 location에서도 (항구 카페) 제거 확인');
assert.equal(store.stateSheet.charOutfit, 'Navy trench coat, leather boots', '캐릭터 의상 분리 및 한글 병기 제거 확인');
assert.equal(store.stateSheet.userOutfit, 'Black hoodie, wet jeans', '사용자 의상 분리 확인');
assert.equal(store.stateSheet.charInventory, 'Silver pocket watch, Harbor map', '캐릭터 소지품에서 + 기호 및 한글 병기 제거 확인');
assert.equal(store.stateSheet.userInventory, 'Antique brass key, Smartphone', '사용자 소지품에서 + 기호 및 한글 병기 제거 확인');
assert.equal(store.stateSheet.relationship, 'Cautious allies');
assert.equal(store.stateSheet.goalsPromises, 'Meet at Old Lighthouse at midnight', '상태 시트 goals에서도 (옛 등대) 제거 확인');
assert.equal(store.memories[0].embeddingDim, 768);

// Ducky 1-Call 감정기억 추출 및 trackedChars 1회 캐싱 검증
assert.deepEqual(store.trackedChars, ['Aria'], 'trackedChars가 최초 1회 추출되어 캐싱되어야 함');
assert.equal(store.trackedCharsInitialized, true, 'trackedCharsInitialized 플래그가 true여야 함');
assert.equal(store.ducky.length, 2, '1-Call 요약에서 2개의 캐릭터 시점 감정기억이 동시 추출되어야 함');
assert.equal(store.ducky[0].category, 'affection');
assert.equal(store.ducky[0].emoji, '💕');
assert.equal(store.ducky[0].importance, 8);
assert.equal(store.ducky[0].max_turns, 19, '중요도 8점의 초기 수명은 19대화여야 함');
assert.equal(store.ducky[0].remaining_turns, 19, '등록 직후 남은 수명은 19대화여야 함');
assert.equal(store.ducky[0].registered_turn, 7, '15개 메시지(유저8, 캐릭터7) = 7왕복 대화 턴이 registered_turn으로 기록되어야 함');
assert.ok(store.ducky[0].quote.includes('이 열쇠만큼은'), '한국어 원문 대사 1줄이 그대로 보존되어야 함');
assert.equal(store.ducky[0].embeddingDim, 768, '감정기억도 gemini-embedding-001로 자동 임베딩되어야 함');

// 중요도 1~10점 수명 테이블 전수 검증
assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => getInitialLifespanTurns(i)),
    [2, 4, 6, 7, 10, 12, 15, 19, 25, null],
    '1~10점 초기 수명 테이블(2, 4, 6, 7, 10, 12, 15, 19, 25, ∞)이 명세와 정확히 일치해야 함',
);
assert.equal(Object.keys(DUCKY_CATEGORIES).length, 7, '고정 감정 카테고리는 정확히 7개여야 함');

// 초압축 기존 활성 감정 리스트 포맷 검증 (id | character | category | 핵심키워드 5단어 이내)
const compactList = buildCompactActiveEmotionsList();
assert.ok(
    compactList.includes(`${store.ducky[0].id} | Aria | affection |`),
    '기존 활성 감정 리스트는 id | character | category | 핵심키워드 초압축 1줄 포맷이어야 함',
);

// 사용자가 상태 시트에서 소지품(Smartphone)을 수동 제거했을 때 다음 요약에서 다시 부활하지 않고 영구 제외되는지 검증
await updateStateSheetManual({
    charOutfit: 'Navy trench coat, leather boots',
    userOutfit: 'Black hoodie, wet jeans',
    charInventory: 'Silver pocket watch, Harbor map',
    userInventory: 'Antique brass key', // Smartphone 제거!
});
assert.equal(store.stateSheet.userInventory, 'Antique brass key', '수동 삭제된 소지품이 상태 시트에서 즉시 제거되어야 함');
assert.ok(store.stateSheet.manuallyRemovedItems.includes('smartphone'), '수동 삭제된 소지품이 manuallyRemovedItems에 기록되어야 함');
console.log('PASS: 요약 파이프라인, Ducky 1-Call 동시 추출, 의상/소지품 분리 및 수동 삭제 소지품 부활 차단');

console.log('--- 5. 수정 시 자동 재임베딩 테스트 ---');
const fetchCountBeforeEdit = mockFetchCalls.length;
const editRes = await editMemoryAndReembed(store.memories[0].id, {
    summary:
        'User and Aria met at Harbor Cafe (항구 카페) during a heavy Friday rainstorm.\nAria entrusted the antique grandfather brass key (황동 열쇠) to User for safekeeping.\nThey reviewed the harbor map and set a midnight meeting at Old Lighthouse (옛 등대).',
    timeLocation: 'Rainy evening, Harbor Cafe (항구 카페)',
    keywordsEn: ['Harbor Cafe', 'brass key', 'Old Lighthouse'],
    keywordsKo: ['항구 카페', '황동 열쇠', '옛 등대'],
});
assert.equal(editRes.reembedded, true);
assert.equal(mockFetchCalls.length, fetchCountBeforeEdit + 1, '수정 저장 시 즉시 재임베딩 호출');
assert.equal(mockFetchCalls.at(-1).body.taskType, 'RETRIEVAL_DOCUMENT');
console.log('PASS: 수정 시 자동 재임베딩');

console.log('--- 6. 한↔영 교차 하이브리드 검색 + 최신/오래된 기억 2단 주입 + 하드 토큰 캡 + 분리 주입 테스트 ---');
// 오래된 기억이 임베딩 RAG 검색으로 선택되도록 recentMemoryCount=0 설정 후 대규모 컨텍스트(64000)에서도 정상 주입되는지 검증
updateSettings({ recentMemoryCount: 0, tokenBudgetCap: 500 });
for (let i = 15; i < 45; i++) {
    mockContext.chat.push({
        is_user: i % 2 === 0,
        mes: `긴 중간 대화 내용입니다. 다양한 일상 대화가 이어지고 있습니다. 문장 반복 테스트 ${i + 1}. `.repeat(6),
    });
}
mockContext.chat.push({
    is_user: true,
    mes: '오늘 자정에 옛 등대에 황동 열쇠 챙겨서 가기로 했던 거 기억나?',
});

// 64,000 컨텍스트 창에서도 기억이 제외되지 않고 임베딩 검색으로 주입되는지 검증
const debug = await injectMemoriesBeforeGeneration(mockContext.chat, 64000, 'chat');
assert.ok(debug, '디버거 스냅샷이 생성되어야 함');
assert.equal(debug.embeddingActive, true, '임베딩 검색이 활성화되어야 함');
assert.ok(debug.totalTokens <= 500, `하드 토큰 상한(500) 준수 (실제: ${debug.totalTokens})`);
assert.ok(mockPrompts[PROMPT_KEY_STATIC].value.includes('<memory_state>'), '상단 정적 블록 주입');
assert.ok(
    mockPrompts[PROMPT_KEY_STATIC].value.includes('Character Outfit: Navy trench coat, leather boots'),
    '상단 정적 블록에 캐릭터 의상이 구분되어 주입되어야 함',
);
assert.ok(
    mockPrompts[PROMPT_KEY_STATIC].value.includes('User Outfit: Black hoodie, wet jeans'),
    '상단 정적 블록에 사용자 의상이 구분되어 주입되어야 함',
);
assert.ok(
    mockPrompts[PROMPT_KEY_STATIC].value.includes('Character Inventory: Silver pocket watch, Harbor map'),
    '상단 정적 블록에 캐릭터 소지품이 +,- 없이 구분되어 주입되어야 함',
);
assert.ok(
    !mockPrompts[PROMPT_KEY_STATIC].value.includes('Smartphone'),
    '사용자가 수동으로 제거한 소지품(Smartphone)은 다음 대화 프롬프트에 절대 주입되면 안 됨',
);
assert.ok(
    mockPrompts[PROMPT_KEY_STATIC].value.includes('<core_emotional_imprints>'),
    '상단 정적 블록(상태 시트 바로 아래)에 <core_emotional_imprints> 핵심 감정이 분리 주입되어야 함',
);
assert.ok(
    mockPrompts[PROMPT_KEY_STATIC].value.includes('Quote: "이 열쇠만큼은 절대 다른 사람에게 넘기면 안 돼."'),
    '핵심 감정에는 영문 요약과 한국어 원문 대사 1줄(Quote)이 함께 포함되어야 함',
);
assert.equal(mockPrompts[PROMPT_KEY_STATIC].position, mockContext.extension_prompt_types.BEFORE_PROMPT);
assert.ok(mockPrompts[PROMPT_KEY_DYNAMIC].value.includes('<recalled_memories>'), '하단 동적 블록 주입');
assert.equal(mockPrompts[PROMPT_KEY_DYNAMIC].position, mockContext.extension_prompt_types.IN_CHAT);
assert.equal(mockPrompts[PROMPT_KEY_DYNAMIC].depth, 3);
const dynamicRagItem = debug.selected.find((s) => s.reason === 'rag');
assert.ok(dynamicRagItem, '한글 질문으로 오래된 영문 기억이 rag 사유로 임베딩 검색되어야 함');
assert.ok(dynamicRagItem.summaryPreview.length > 140, '요약 미리보기가 140자에서 잘리지 않고 전문이 유지되어야 함');
const stateSheetOnlyPart = mockPrompts[PROMPT_KEY_STATIC].value.split('<core_emotional_imprints>')[0];
assert.ok(!/[가-힣]/.test(stateSheetOnlyPart), '상단 주입 상태 시트([Current State])에는 한글 병기가 없어야 함');
assert.ok(!/[가-힣]/.test(mockPrompts[PROMPT_KEY_DYNAMIC].value), '하단 주입 스토리 기억에 한글 병기가 없어야 함');
assert.ok(dynamicRagItem.vectorScore > 0.8, '교차 언어 벡터 유사도가 높아야 함');
assert.ok(dynamicRagItem.keywordScore > 0.3, '한글 키워드 점수가 반영되어야 함');

// Ducky 1대화(유저1 + 캐릭터1 왕복 턴) 감쇠 · 만료 비활성화 · 중요도 수정 즉시 재계산 · 회상 보너스(+3대화) 검증
// 30개 메시지(15왕복 턴)가 추가되어 registered_turn(7) -> currentTurn(22)로 15대화 경과:
// - 중요도 8점(초기 19대화): 19 - 15 = 4대화 남음 (활성 유지)
// - 중요도 3점(초기 6대화): 6 - 15 = 0대화 남음 -> 삭제되지 않고 자동 비활성화(is_active: false)
assert.equal(store.ducky[0].remaining_turns, 4, '중요도 8점(19대화) 감정은 15왕복 턴 경과 후 4대화가 남아야 함');
assert.equal(store.ducky[0].is_active, true);
assert.equal(store.ducky[1].remaining_turns, 0, '중요도 3점(6대화) 감정은 15왕복 턴 경과 후 0대화가 되어야 함');
assert.equal(store.ducky[1].is_active, false, '수명이 0 이하가 된 감정은 삭제하지 않고 자동 비활성화(is_active: false)되어야 함');

// 회상 보너스(Recall Boost): 비고정 활성 감정이 RAG로 소환되면 +3대화 연장 (단, 초기 최대 수명 초과 불가 & 동일 턴 중복 가산 방지)
const boostedCount1 = await applyDuckyRecallBoost([store.ducky[0].id], mockContext.chat);
assert.equal(boostedCount1, 1);
assert.equal(store.ducky[0].remaining_turns, 7, '4대화 남은 감정에 회상 보너스 +3대화가 가산되어 7대화가 되어야 함');
const boostedCountDup = await applyDuckyRecallBoost([store.ducky[0].id], mockContext.chat);
assert.equal(boostedCountDup, 0, '동일 턴에서는 회상 보너스가 중복 가산되면 안 됨');

// 만료로 비활성화되어 있던 두 번째 감정(store.ducky[1])의 중요도를 7점(15대화)으로 수정 시 즉시 수명 재계산 + 자동 재활성화 + 내용 수정 시 자동 재임베딩 검증
const fetchBeforeDuckyEdit = mockFetchCalls.length;
const duckyEditRes = await editDuckyEmotionAndReembed(store.ducky[1].id, {
    importance: 7,
    summary: 'Aria felt heightened vigilance and urgency about the approaching harbor pursuers.',
});
assert.equal(duckyEditRes.importanceChanged, true);
assert.equal(duckyEditRes.reembedded, true, '감정 내용 수정 시 gemini-embedding-001 자동 재임베딩이 실행되어야 함');
assert.equal(mockFetchCalls.length, fetchBeforeDuckyEdit + 1);
assert.equal(store.ducky[1].max_turns, 15, '중요도 7점 수정 시 최대 수명이 15대화로 즉시 재계산되어야 함');
assert.equal(store.ducky[1].remaining_turns, 15, '중요도 수정 시 남은 대화가 15대화로 즉시 갱신되어야 함');
assert.equal(store.ducky[1].is_active, true, '만료로 비활성화되어 있던 항목은 중요도 수정 시 자동으로 다시 활성화되어야 함');

// recentMemoryCount=2일 때 최근 기억이 reason='recent'로 우선 주입되는지 확인
updateSettings({ recentMemoryCount: 2, tokenBudgetCap: 10000 });
const debugRecent = await injectMemoriesBeforeGeneration(mockContext.chat, 64000, 'chat');
assert.ok(debugRecent.selected.some((s) => s.reason === 'recent'), '최신 기억은 recent 사유로 자동 주입');

// Pin 토글 후 상단 정적 블록으로 이동 확인
await toggleMemoryFlag(store.memories[0].id, 'pinned');
await injectMemoriesBeforeGeneration(mockContext.chat, 1200, 'chat');
assert.ok(mockPrompts[PROMPT_KEY_STATIC].value.includes('[Pinned Memories]'), 'Pin 기억은 상단 정적 블록에 주입');
await toggleMemoryFlag(store.memories[0].id, 'pinned'); // 원복
console.log('PASS: 한↔영 하이브리드 검색, Ducky 턴 감쇠/회상 보너스/중요도 재계산, 상단/하단 분리 주입');

console.log('--- 7. 스와이프/중간 삭제 동기화 & API Key 백업 누출 차단 & 그룹 채팅 배제 테스트 ---');
// 백업 JSON에 API Key가 절대 포함되지 않는지 검증
const backupJson = exportChatBackupJson();
assert.ok(!backupJson.includes('AIza_TEST_SECRET_KEY_DO_NOT_LEAK'), '백업 JSON에 API Key가 절대 포함되면 안 됨');
assert.ok(!JSON.stringify(mockContext.chatMetadata).includes('AIza_TEST_SECRET_KEY_DO_NOT_LEAK'), 'chat_metadata에 API Key가 절대 포함되면 안 됨');

// 메시지 수정 감지 (단기 기억 + 해당 구간 Ducky 감정기억 모두 stale 표시)
mockContext.chat[3].mes = '수정된 대사 내용입니다';
const mutRes = await syncOnMessageMutated(3);
assert.ok(mutRes.affected >= 1);
assert.equal(store.memories[0].stale, true, '요약 구간 내 수정 시 stale 표시');

// 중간 삭제 시 해시 불일치 감지 및 범위 초과 삭제 확인
store.memories[0].stale = false;
mockContext.chat.splice(0, 1); // #1 삭제 -> 모든 인덱스 밀림
const delRes = await syncOnMessageDeleted(mockContext.chat.length);
assert.ok(delRes.affected >= 1);
assert.equal(store.memories[0].stale, true, '중간 삭제 후 인덱스 밀림을 해시로 감지해 stale 표시');

// 그룹 채팅 시 자동 배제 및 프롬프트 클리어 확인
mockContext.groupId = 'group_123';
const trigGroup = evaluateAutoTrigger();
assert.equal(trigGroup.triggered, false);
assert.equal(trigGroup.reason, 'not_one_to_one');
await injectMemoriesBeforeGeneration(mockContext.chat, 1200, 'chat');
assert.equal(mockPrompts[PROMPT_KEY_STATIC].value, '', '그룹 채팅 시 정적 주입 자동 해제');
assert.equal(mockPrompts[PROMPT_KEY_DYNAMIC].value, '', '그룹 채팅 시 동적 주입 자동 해제');
console.log('PASS: 동기화, API Key 보안, 1:1 채팅 전용 보호');

console.log('--- 8. DuckBoard 커뮤니티 배치 생성, 고정닉 유지, 밀어내기 페이지, JSON 복구, 소문 역유입 테스트 ---');
mockContext.groupId = null; // 1:1 채팅 복원
updateSettings({ duckBoardEnabled: true, duckBoardRecentChatCount: 12, duckBoardCharAppearRate: 15 });

const boardRes1 = await refreshDuckBoardPosts();
assert.equal(boardRes1.addedCount, 10, '1회 배치 호출로 정확히 10개 게시글 생성');
assert.equal(boardRes1.galleryName, '항구도시 마이너 갤러리');
assert.equal(boardRes1.charFixedNick, '새벽의등대지기');
assert.equal(mockSendRequestCalls.at(-1).custom.includePreset, false, 'DuckBoard 호출도 includePreset: false로 프리셋 간섭 차단');
assert.ok(
    mockSendRequestCalls.at(-1).messages[1].content.includes('항구도시 아르카나'),
    'useWorldInfo=true 시 DuckBoard 프롬프트에 World Info가 반영되어야 함',
);

// 2차 새로고침 시 기존 10개는 2페이지로 밀리고 새 10개가 맨 앞(1페이지)에 배치 + charFixedNick 불변 유지
const firstBatchTopId = getDuckBoardStore().posts[0].id;
const boardRes2 = await refreshDuckBoardPosts();
assert.equal(boardRes2.totalPosts, 20, '2차 새로고침 후 총 20개 게시글 누적');
assert.equal(getDuckBoardStore().posts[10].id, firstBatchTopId, '기존 1페이지 첫 글이 2페이지 첫 글(index 10)로 밀려나야 함');
assert.equal(getDuckBoardStore().charFixedNick, '새벽의등대지기', '캐릭터 고정닉 불변 유지');

// 공감 토글 테스트
const topPost = getDuckBoardStore().posts[0];
const origLikes = topPost.likes;
await togglePostLike(topPost.id);
assert.equal(topPost.likes, origLikes + 1);
await togglePostLike(topPost.id);
assert.equal(topPost.likes, origLikes);

// 소문 채팅 1회성 역유입 테스트
await queuePostRumorForChat(topPost.id);
await injectMemoriesBeforeGeneration(mockContext.chat, 64000, 'chat');
assert.ok(mockPrompts[PROMPT_KEY_RUMOR].value.includes('<community_rumor>'), '예약된 소문이 다음 턴 프롬프트에 주입');
await injectMemoriesBeforeGeneration(mockContext.chat, 64000, 'chat');
assert.equal(mockPrompts[PROMPT_KEY_RUMOR].value, '', '1회성 소비 후 다음 턴에는 중복 주입되지 않음');

// DuckBoard 비활성화 시 호출 차단 확인
updateSettings({ duckBoardEnabled: false });
await assert.rejects(() => refreshDuckBoardPosts(), /비활성화/);
updateSettings({ duckBoardEnabled: true });

// 긴 10개 글 JSON 중 마지막 글이 토큰 절단된 경우 개별 게시글 복구 검증
const brokenBoardJson = `{"galleryName":"성운고 마이너 갤러리","charFixedNick":"급식헌터","posts":[{"category":"잡담","title":"정상 글1","author":"ㅇㅇ(1.2)","isChar":false,"content":"내용1","views":100,"likes":5,"comments":[]},{"category":"잡담","title":"잘린 글2","author":"ㅇㅇ`;
const recoveredBoard = parseBoardBatchJsonWithRecovery(brokenBoardJson);
assert.equal(recoveredBoard.galleryName, '성운고 마이너 갤러리');
assert.equal(recoveredBoard.charFixedNick, '급식헌터');
assert.equal(recoveredBoard.posts.length, 1, '절단된 마지막 글은 버리고 정상 파싱된 게시글은 모두 복구');

// 댓글 중간 절단 복구 검증 (2개 정상 + 3번째 미종료 문자열 절단 -> 앞의 2개 정상 복구)
const partialCommentsJson = `{ "comments": [ { "author": "ㅇㅇ(14.32)", "isChar": false, "text": "첫번째 댓글 ㅋㅋ" }, { "author": "새벽의등대지기", "isChar": true, "text": "두번째 댓글임" }, { "author": "ㅇㅇ(59.1)", "isChar": false, "text": "세번째 잘린 댓`;
const recoveredComments = parseBoardCommentsJsonWithRecovery(partialCommentsJson);
assert.equal(recoveredComments.length, 2, '중간 절단 시 완성된 앞 댓글 2개를 손실 없이 복구');

// 스크린샷 동일 케이스(첫 댓글부터 절단) → generateMoreCommentsForPost 1회 자동 재시도로 에러 없이 성공 검증
const addedComments = await generateMoreCommentsForPost(topPost.id);
assert.equal(addedComments.length, 2, '1차 절단 응답 시 자동 재시도로 정상 댓글 생성 완료');
assert.ok(mockSendRequestCalls.at(-1).maxTokens >= 4000, '댓글 생성 maxTokens가 4000 이상으로 충분히 확보되어야 함');

// 비동의/체벌 등 한국어 원본 대사 및 로어북 민감어 차단 상황 시뮬레이션 -> Stage 3(승인된 순수 영문 요약 + 상태 시트 전용)로 100% 성공 검증
globalThis.__simulateDarkThemeBlock = true;
const darkFallbackRes = await refreshDuckBoardPosts();
assert.equal(darkFallbackRes.addedCount, 10, 'Stage 1 & Stage 2가 민감어로 차단되어도 Stage 3(순수 영문 요약 전용) 폴백으로 10개 게시글 정상 생성');
globalThis.__simulateDarkThemeBlock = false;

// 9. 자극적 RP(베드씬/범죄) 1차 거부 시 비검열 폴백 요약 + resolved_emotion_ids 자동 감정 해소 + 삭제 구간 자동 재요약 금지 검증
const targetResolveEmoId = store.ducky[0].id;
globalThis.__simulateSummaryRefusal = true;
globalThis.__resolveExistingEmotion = true;
await summarizeRangeNow(10, 19, { silent: true });
globalThis.__simulateSummaryRefusal = false;
globalThis.__resolveExistingEmotion = false;

const resolvedEmo = store.ducky.find((e) => e.id === targetResolveEmoId);
assert.equal(resolvedEmo.is_resolved, true, 'resolved_emotion_ids로 반환된 기존 감정은 is_resolved: true로 자동 해소되어야 함');
assert.equal(resolvedEmo.is_active, false, '해소된 감정은 자동으로 비활성화(is_active: false)되어야 함');
assert.equal(store.lastSummarizedIndex, 19);
assert.ok(
    !store.stateSheet.userInventory.includes('Smartphone'),
    '다음 구간(#11~#20)이 자동 요약되어도 사용자가 수동 삭제했던 소지품(Smartphone)은 절대 다시 부활하면 안 됨',
);
const secondMemId = store.memories.find((m) => m.msgRange[0] === 10 && m.msgRange[1] === 19)?.id;
assert.ok(secondMemId, '#11~#20 기억이 존재해야 함');
await deleteMemory(secondMemId, 'episodic');
assert.equal(store.lastSummarizedIndex, 19, '#11~#20을 삭제해도 lastSummarizedIndex는 19로 유지되어 임의 재요약 방지');
const gaps = getUnsummarizedGaps();
assert.ok(gaps.some((g) => g[0] === 10 && g[1] === 19), '삭제된 #11~#20 구간이 미요약 구간 UI 목록으로 감지되어야 함');

const delAllRes = await deleteAllMemories();
assert.ok(delAllRes.deletedMemories >= 1, '일괄 삭제 시 기존 기억 모두 삭제');
assert.equal(store.memories.length, 0);
assert.equal(store.ducky.length, 0, '일괄 삭제 시 감정기억(ducky)도 함께 초기화');
assert.ok(store.lastSummarizedIndex >= 19, '일괄 삭제 후에도 과거 대화가 멋대로 자동 재요약되지 않도록 lastSummarizedIndex 유지');

// UI 모듈(duckyManager.js, duckyUI.js, ui.js, duckBoardUI.js, index.js) 정적/동적 import 무결성 검증
await import('../src/duckyManager.js');
await import('../src/duckyUI.js');
await import('../src/duckBoardUI.js');
await import('../src/ui.js');
await import('../index.js');
console.log('PASS: DuckBoard 및 Ducky 전체 기능, 복구 및 UI 모듈 import 무결성 테스트');

console.log('--- 10. Ducky 4대 고도화 (배치 한글 번역, 고착화 방지 4종, 다중 감정 0~4개, 7색 CSS 컬러) 검증 ---');
import fs from 'node:fs';

// 10-1. 하위 호환성: summary_ko와 personaAnchors가 없는 구버전 채팅 메타데이터 안전 보정 검증
mockContext.chatMetadata.duckMemory = {
    version: 1,
    lastSummarizedIndex: 9,
    memories: [],
    chapters: [],
    trackedChars: ['Aria'],
    trackedCharsInitialized: true,
    ducky: [
        {
            id: 'legacy_emo_1',
            character: 'Aria',
            category: 'affection',
            emoji: '💕',
            importance: 9,
            summary: 'Aria felt deep warmth when Minsu protected her at the harbor.',
            quote: '"고마워, 덕분에 살았어."',
            is_active: true,
            is_resolved: false,
            is_pinned: false,
            registered_turn: 5,
            last_processed_turn: 5,
            max_turns: 25,
            remaining_turns: 25,
            createdAt: 1000,
        },
    ],
    stateSheet: { location: 'Harbor Cafe', time: 'Evening' },
};
const compatStore = getChatStore();
assert.equal(compatStore.ducky[0].summary_ko, '', '구버전 감정 항목의 누락된 summary_ko가 빈 문자열로 안전 초기화되어야 함');
assert.deepEqual(compatStore.personaAnchors, {}, '구버전 채팅의 누락된 personaAnchors가 빈 객체로 안전 초기화되어야 함');
assert.equal(compatStore.personaAnchorsInitialized, false);

// 10-2. 고착화 방지 ④: personaAnchor 1회 추출, 15단어 이하 제한, 캐싱(재호출 시 API 0회), <core_emotional_imprints> 바로 위 배치 검증
const callsBeforeAnchor = mockSendRequestCalls.length;
const anchors1 = await extractPersonaAnchorsOnce();
assert.equal(mockSendRequestCalls.length, callsBeforeAnchor + 1, '최초 1회만 LLM으로 personaAnchor 추출');
assert.ok(anchors1.Aria.split(' ').length <= 15, 'personaAnchor는 15단어 이하로 제한되어야 함');
assert.equal(enforcePersonaAnchorWordLimit('one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen', 15).split(' ').length, 15);
const anchors2 = await extractPersonaAnchorsOnce();
assert.equal(mockSendRequestCalls.length, callsBeforeAnchor + 1, '이미 캐싱된 personaAnchor는 재호출 시 API 호출 0회');
assert.equal(anchors2.Aria, anchors1.Aria);

// 10-3. 고착화 방지 ① 다양성 캡(동일 카테고리 최대 1개) + ② 포화 감쇠(-3대화) + ③ 성격 필터 1줄 지시문 검증
compatStore.ducky.push(
    {
        id: 'div_aff_2',
        character: 'Aria',
        category: 'affection',
        emoji: '💕',
        importance: 8,
        summary: 'Aria felt grateful again for the warm tea.',
        summary_ko: '',
        quote: '"차 고마워."',
        is_active: true,
        is_resolved: false,
        is_pinned: false,
        registered_turn: 6,
        last_processed_turn: 6,
        max_turns: 19,
        remaining_turns: 19,
        createdAt: 2000,
    },
    {
        id: 'div_aff_3',
        character: 'Aria',
        category: 'affection',
        emoji: '💕',
        importance: 7,
        summary: 'Aria smiled softly at Minsu joke.',
        summary_ko: '',
        quote: '"웃기네."',
        is_active: true,
        is_resolved: false,
        is_pinned: false,
        registered_turn: 7,
        last_processed_turn: 7,
        max_turns: 15,
        remaining_turns: 15,
        createdAt: 3000,
    },
    {
        id: 'div_ang_1',
        character: 'Aria',
        category: 'anger',
        emoji: '💢',
        importance: 6,
        summary: 'Aria felt irritated by Minsu reckless gamble.',
        summary_ko: '',
        quote: '"제발 생각 좀 하고 움직여!"',
        is_active: true,
        is_resolved: false,
        is_pinned: false,
        registered_turn: 7,
        last_processed_turn: 7,
        max_turns: 12,
        remaining_turns: 3, // 포화 감쇠 시 0되어 비활성화 테스트용으로 별도 검증
        createdAt: 4000,
    },
    {
        id: 'div_reg_1',
        character: 'Aria',
        category: 'regret',
        emoji: '🥀',
        importance: 5,
        summary: 'Aria regretted snapping harshly afterward.',
        summary_ko: '',
        quote: '"...방금은 내가 좀 심했어."',
        is_active: true,
        is_resolved: false,
        is_pinned: false,
        registered_turn: 8,
        last_processed_turn: 8,
        max_turns: 10,
        remaining_turns: 10,
        createdAt: 5000,
    },
);

// 포화 감쇠(Saturation Decay): Aria의 affection이 3개이므로 가장 오래된 비고정 항목(legacy_emo_1, 25대화)에서 즉시 -3대화 차감 -> 22대화
const satRes = applyDuckySaturationDecay(compatStore.ducky);
assert.equal(satRes.saturatedCount, 1, '동일 캐릭터·동일 카테고리 3개 누적 시 포화 감쇠가 1건 작동해야 함');
assert.equal(compatStore.ducky[0].remaining_turns, 22, '가장 오래된 비고정 affection 항목이 25 -> 22대화로 -3대화 즉시 가속 차감되어야 함');

// 다양성 캡(Diversity Cap): affection(9,8,7), anger(6), regret(5) 중 상위 3개 선별 시 affection 1개 + anger 1개 + regret 1개만 선택!
const coreSelected = selectCoreEmotionalImprints(3);
const selectedCats = coreSelected.items.map((e) => e.category);
assert.equal(selectedCats.length, 3);
assert.equal(new Set(selectedCats).size, 3, '자동 선별된 핵심 감정 3개는 모두 서로 다른 카테고리여야 함(동일 카테고리 최대 1개 캡)');
assert.ok(coreSelected.blockText.includes(DUCKY_PERSONA_FILTER_DIRECTIVE), '<core_emotional_imprints> 최상단에 성격 필터 메타 지시문이 포함되어야 함');

// 10-4. 배치 한글 번역(최대 10개 1-Call) + summary_ko가 프롬프트/임베딩에 절대 미혼입 검증 + 영문 수정 시 summary_ko 초기화 검증
for (let i = 0; i < 7; i++) {
    compatStore.ducky.push({
        id: `batch_emo_${i}`,
        character: 'Aria',
        category: 'joy',
        emoji: '✨',
        importance: 4,
        summary: `Aria felt cheerful during event number ${i + 1}.`,
        summary_ko: '',
        quote: `"즐거웠어 ${i + 1}."`,
        is_active: true,
        is_resolved: false,
        is_pinned: false,
        registered_turn: 8,
        last_processed_turn: 8,
        max_turns: 7,
        remaining_turns: 7,
        createdAt: 6000 + i,
    });
}
// 현재 미번역 총 12개 -> 최대 10개씩 배치 호출하면 정확히 2회 API 호출(10개 + 2개)이어야 함!
const batchTrRes = await translateDuckyEmotionsBatch();
assert.equal(batchTrRes.total, 12);
assert.equal(batchTrRes.succeeded, 12);
assert.equal(batchTrRes.apiCalls, 2, '미번역 12건은 최대 10개 단위 배치로 정확히 2회 API 호출되어야 함');
assert.ok(compatStore.ducky[0].summary_ko.startsWith('[번역됨]'), '번역 결과가 UI 전용 summary_ko에 저장되어야 함');

// 프롬프트 주입 및 임베딩 텍스트에 summary_ko가 절대 혼입되지 않음을 검증 + <persona_anchors>가 <core_emotional_imprints> 바로 위에 배치됨을 검증
await injectMemoriesBeforeGeneration(mockContext.chat, 64000, 'preview');
const staticPromptNow = mockPrompts[PROMPT_KEY_STATIC].value;
assert.ok(!staticPromptNow.includes('[번역됨]'), 'UI 전용 summary_ko는 프롬프트 주입에 절대 포함되면 안 됨');
assert.ok(!buildEmotionEmbeddingText(compatStore.ducky[0]).includes('[번역됨]'), 'UI 전용 summary_ko는 임베딩 텍스트에 절대 포함되면 안 됨');
assert.ok(staticPromptNow.includes('<persona_anchors>'), '상단 정적 블록에 <persona_anchors>가 주입되어야 함');
assert.ok(
    staticPromptNow.indexOf('<persona_anchors>') < staticPromptNow.indexOf('<core_emotional_imprints>'),
    '<persona_anchors>는 <core_emotional_imprints> 바로 위에 배치되어야 함',
);

// 영문 summary 수정 시 summary_ko가 자동 초기화되어 [🌐 번역] 버튼 재노출 가능 상태가 되는지 검증
await editDuckyEmotionAndReembed('legacy_emo_1', {
    summary: 'Aria felt profound gratitude and security after Minsu stood by her.',
});
assert.equal(compatStore.ducky[0].summary_ko, '', '영문 본문 수정 시 기존 summary_ko가 초기화되어야 함');

// 10-5. 다중 감정 프롬프트 스키마(2개 예시 포함) & 요약 maxTokens >= 2500 보장 검증
const schemaExampleIdx = SUMMARY_SYSTEM_PROMPT.indexOf('"emotional_memories": [');
assert.ok(schemaExampleIdx !== -1);
const schemaExampleSlice = SUMMARY_SYSTEM_PROMPT.slice(schemaExampleIdx);
assert.ok(schemaExampleSlice.includes('"category": "anger"') && schemaExampleSlice.includes('"category": "regret"'), '요약 프롬프트 JSON 예시에 서로 다른 2개 감정 객체가 포함되어야 함');
updateSettings({ summaryMaxTokens: 500 });
await summarizeRangeNow(0, 5, { silent: true });
assert.ok(mockSendRequestCalls.at(-1).maxTokens >= 2500, '다중 감정 출력 보호를 위해 요약 호출 maxTokens는 최소 2500 이상이어야 함');
updateSettings({ summaryMaxTokens: 10000 });

// 10-6. 7색 감정 컬러 시스템 CSS 전수 검증
const cssContent = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
const expectedColors = {
    affection: '#F472B6',
    joy: '#FBBF24',
    anger: '#EF4444',
    sadness: '#38BDF8',
    anxiety: '#A855F7',
    regret: '#818CF8',
    conflict: '#2DD4BF',
};
for (const [cat, hex] of Object.entries(expectedColors)) {
    assert.equal(DUCKY_CATEGORIES[cat].color, hex, `${cat} 카테고리 컬러가 ${hex}여야 함`);
    assert.ok(cssContent.includes(`.ducky-emo-${cat}`), `style.css에 .ducky-emo-${cat} 클래스가 존재해야 함`);
    assert.ok(cssContent.includes(hex), `style.css에 ${hex} 컬러 코드가 정의되어 있어야 함`);
}
assert.ok(cssContent.includes('.dm-ducky-card.is-inactive') && cssContent.includes('#6B7280') && cssContent.includes('opacity: 0.55'), '비활성/해소 카드 회색(#6B7280) 및 opacity 0.55 스타일 검증');
console.log('PASS: Ducky 4대 고도화 (배치 번역, 고착화 방지 4종, 다중 감정 max_tokens 2500, 7색 컬러 시스템)');

console.log('--- 11. DuckBoard 차세대 업그레이드 (비동기 2단계 체이닝, Fog of War 사생활 보호, 세계관 맞춤 카테고리, Staggered 시간, 글쓴이 배지) 검증 ---');
// 11-1. 설정 기본값 및 1~5턴 클램핑 검증
updateSettings({
    duckBoardEnabled: true,
    duckBoardAutoGenerateOnSummary: true,
    duckBoardPublicTurnCount: 99,
});
assert.equal(getSettings().duckBoardPublicTurnCount, 5, '공개 장면 참고 원문 턴 수는 최대 5턴으로 클램핑되어야 함');
updateSettings({ duckBoardPublicTurnCount: 0 });
assert.equal(getSettings().duckBoardPublicTurnCount, 1, '공개 장면 참고 원문 턴 수는 최소 1턴으로 클램핑되어야 함');
updateSettings({ duckBoardPublicTurnCount: 3 });

// 11-2. 1턴 = 유저 1 + 캐릭터 1 페어 슬라이싱 검증 (3턴 = 최대 6메시지)
const sampleTurns = sliceRecentDialogueTurns(mockContext.chat, 3, { userName: '민수', charName: 'Aria' });
assert.ok(sampleTurns.length <= 6 && sampleTurns.length >= 2, '3턴 슬라이싱은 최대 6개 메시지(3왕복 턴)를 반환해야 함');

// 11-3. PUBLIC vs PRIVATE 장면 판별 및 Fog of War 사생활 보호 라우팅 검증
globalThis.__mockSceneVisibility = 'PUBLIC';
await summarizeRangeNow(0, 5, { silent: true });
assert.equal(getChatStore().memories.at(-1).sceneVisibility, 'PUBLIC', '1단계 요약에서 scene_visibility=PUBLIC이 저장되어야 함');

const pubCtx = await buildDuckBoardContext({ sceneVisibility: 'PUBLIC' });
assert.equal(pubCtx.sceneVisibility, 'PUBLIC');
assert.ok(pubCtx.recentMessages.length > 0, 'PUBLIC 장면에서는 최근 원문 대화 턴(2~3턴)이 컨텍스트에 포함되어야 함');
assert.ok(!pubCtx.recentSummaryText.includes('[PRIVATE_SCENE_DO_NOT_LEAK]'), 'PUBLIC 장면 요약에는 사생활 보호 태그가 붙지 않아야 함');
assert.ok(pubCtx.activeDuckyText.includes('Aria'), 'Ducky 활성 감정이 DuckBoard 컨텍스트에 결합되어야 함');
assert.ok(pubCtx.personaAnchorText.includes('Aria'), '캐릭터 personaAnchor가 DuckBoard 컨텍스트에 결합되어야 함');

globalThis.__mockSceneVisibility = 'PRIVATE';
await summarizeRangeNow(6, 11, { silent: true });
assert.equal(getChatStore().memories.at(-1).sceneVisibility, 'PRIVATE', '1단계 요약에서 scene_visibility=PRIVATE이 저장되어야 함');

const privCtx = await buildDuckBoardContext({ sceneVisibility: 'PRIVATE' });
assert.equal(privCtx.sceneVisibility, 'PRIVATE');
assert.equal(privCtx.recentMessages.length, 0, 'PRIVATE 장면에서는 사생활 유출 방지를 위해 최근 원문 대화 턴이 완전히 배제(0개)되어야 함');
assert.ok(privCtx.recentSummaryText.includes('[PRIVATE_SCENE_DO_NOT_LEAK]'), 'PRIVATE 장면에서는 요약이 [PRIVATE_SCENE_DO_NOT_LEAK] 태그로 감싸져야 함');

// 11-4. 비동기 2단계 체이닝 (Temp 0.8 + maxTokens >= 3500 + 장애 격리) 검증
const boardCountBeforeChain = getDuckBoardStore().posts.length;
await triggerAutoDuckBoardAfterSummary({ sceneVisibility: 'PRIVATE' });
const lastBoardCall = mockSendRequestCalls.at(-1);
assert.deepEqual(lastBoardCall.overridePayload, { temperature: 0.8 }, '2단계 DuckBoard 배치 생성은 창의적인 커뮤니티 드립을 위해 Temp 0.8로 호출되어야 함');
assert.ok(lastBoardCall.maxTokens >= 3500, '2단계 DuckBoard 배치 생성은 JSON 절단 방지를 위해 maxTokens >= 3500이어야 함');
assert.equal(getDuckBoardStore().posts.length, boardCountBeforeChain + 10, '1단계 자동 요약 직후 백그라운드 2단계 체이닝으로 새 글 10개가 자동 생성되어야 함');

// 11-5. 세계관 맞춤형 동적 카테고리 1회 캐싱 & 수동 편집 & 차등 타임스탬프 & 글쓴이(isOp) 배지 & 중복 방지(recent_titles_to_avoid) 검증
await refreshDuckBoardPosts(); // 2번째 배치 생성으로 총 20개 게시글(1페이지 최신 배치 + 2페이지 이전 배치) 구성
const boardNow = getDuckBoardStore();
assert.deepEqual(
    boardNow.categories,
    ['잡담', '항구썰', '등대정보', '고민/질문', '유머', '속보'],
    '세계관 맞춤 카테고리(5~6개)가 chat_metadata.duckMemory.duckBoard.categories에 캐싱되어야 함',
);
assert.ok(boardNow.posts[0].comments.some((c) => c.isOp === true), '원글 작성자 대댓글에 isOp: true(글쓴이 배지용)가 설정되어야 함');
assert.equal(formatStaggeredPostTime(boardNow.posts[0], boardNow.batchSeq), '방금 전', '현재 배치 첫 글은 "방금 전"으로 표시되어야 함');
assert.equal(formatStaggeredPostTime(boardNow.posts[1], boardNow.batchSeq), '4분 전', '현재 배치 두 번째 글은 "4분 전"으로 차등 표시되어야 함');
assert.notEqual(
    formatStaggeredPostTime(boardNow.posts[12], boardNow.batchSeq),
    '방금 전',
    '이전 배치 글들은 "3시간 전", "어제" 등 과거 시간으로 자연스럽게 밀려나야 함',
);

const ctxWithTitles = await buildDuckBoardContext({ sceneVisibility: 'PUBLIC' });
assert.equal(ctxWithTitles.recentTitlesToAvoid.length, 10, '중복 소재 방지를 위해 직전 생성된 최근 글 제목 10개가 recent_titles_to_avoid로 전달되어야 함');

const updatedCatsRes = await updateDuckBoardCategoriesManual('잡담, 작전브리핑, 장비리뷰, 유머, 익명고민');
assert.deepEqual(updatedCatsRes.categories, ['잡담', '작전브리핑', '장비리뷰', '유머', '익명고민'], '사용자가 수동 편집한 카테고리가 즉시 반영되어야 함');
console.log('PASS: DuckBoard 차세대 업그레이드 전 항목 검증 완료');

console.log('--- 12. 수동 [새로고침] 모드 A / 모드 B 지능형 분기 & lastGeneratedMsgId 동기화 검증 ---');
// 12-1. 구버전 duckBoard 데이터에 lastGeneratedMsgId가 없을 때 -1로 안전 초기화되는지 검증
delete mockContext.chatMetadata.duckMemory.duckBoard.lastGeneratedMsgId;
assert.equal(getDuckBoardStore().lastGeneratedMsgId, -1, '구버전 데이터의 누락된 lastGeneratedMsgId는 -1로 초기화되어야 함');

// 12-2. 자동 체이닝(auto) 실행 시 lastGeneratedMsgId = chat.length - 1 기록 및 기존 scene_visibility 분기 보존 검증
globalThis.__mockSceneVisibility = 'PRIVATE';
await summarizeRangeNow(12, 17, { silent: true }); // 이제 요약이 총 3개 이상 누적됨 (모드 B 70% 끌올 조건 충족)
const autoChainRes = await triggerAutoDuckBoardAfterSummary({ sceneVisibility: 'PRIVATE' });
assert.equal(autoChainRes.refreshMode, 'auto', '자동 요약 체이닝은 refreshMode가 auto여야 함');
assert.equal(
    getDuckBoardStore().lastGeneratedMsgId,
    mockContext.chat.length - 1,
    '자동 생성 완료 시에도 lastGeneratedMsgId가 chat.length - 1로 기록되어야 함',
);
const autoCallPrompt = mockSendRequestCalls.at(-1).messages[1].content;
assert.ok(
    autoCallPrompt.includes('[FOG OF WAR — PRIVATE SCENE'),
    'auto 모드의 기존 PRIVATE scene_visibility 분기가 훼손되지 않고 그대로 동작해야 함',
);
assert.ok(
    !autoCallPrompt.includes('[latest_unsummarized_turns'),
    'auto 모드 PRIVATE 장면에서는 원문 턴 섹션이 포함되면 안 됨',
);

// 12-3. [모드 B] 새 채팅 없이 연속 수동 [새로고침] 클릭 시 (currentLatestMsgId <= lastGeneratedMsgId)
const modeBPreview = resolveManualRefreshMode();
assert.equal(modeBPreview.mode, 'mode_b', '새 대화가 없으면 모드 B로 판별되어야 함');
assert.equal(modeBPreview.loadingMessage, MANUAL_MODE_B_LOADING_TEXT, '모드 B 전용 로딩 문구가 반환되어야 함');

const modeBCtx = buildDuckBoardContext({ triggerSource: 'manual', forceThrowback: true });
assert.equal(modeBCtx.refreshMode, 'mode_b');
assert.equal(modeBCtx.latestUnsummarizedTurns.length, 0, '모드 B에서는 입력 토큰 절감 및 중복 방지를 위해 원문 대화를 전달하지 않아야 함');
assert.equal(modeBCtx.recentSummaries.length, 1, '모드 B에서는 최신 요약을 1개만 전달해야 함');
assert.equal(modeBCtx.recentTitlesToAvoid.length, 20, '모드 B에서는 중복 방지를 위해 최근 20개 제목을 전달해야 함');
assert.ok(
    modeBCtx.throwbackSummaries.length >= 1 && modeBCtx.throwbackSummaries.length <= 2,
    '모드 B에서 과거 요약이 3개 이상이면 랜덤 과거 요약 1~2개가 끌올로 선택되어야 함',
);

const manualModeBRes = await refreshDuckBoardPosts({ triggerSource: 'manual', forceThrowback: true });
assert.equal(manualModeBRes.refreshMode, 'mode_b');
const modeBPrompt = mockSendRequestCalls.at(-1).messages[1].content;
assert.ok(
    modeBPrompt.startsWith('[MANUAL REFRESH MODE B'),
    '모드 B 프롬프트 최상단에 연속 새로고침 중복 금지 및 70% 이상 일상/끌올/연속극 전환 지시가 위치해야 함',
);
assert.ok(
    !modeBPrompt.includes('[latest_unsummarized_turns'),
    '모드 B 프롬프트에는 latest_unsummarized_turns가 절대 포함되면 안 됨',
);

// 12-4. [모드 A] 새 채팅 2턴(유저1+캐릭터1 x 2 = 4메시지) 진행 후 수동 [새로고침] 클릭 시 (currentLatestMsgId > lastGeneratedMsgId)
mockContext.chat.push(
    { is_user: true, mes: '비가 너무 오니까 일단 내 자취방으로 들어가서 얘기하자.' },
    { is_user: false, mes: 'Aria는 조용히 고개를 끄덕이며 현관문을 잠그고 코트를 벗었다. "여기선 아무도 못 듣겠네."' },
    { is_user: true, mes: '아까 등대 열쇠 비밀 말인데, 진짜 우리 둘만 알고 있어야 해.' },
    { is_user: false, mes: '"당연하지. 이 방 밖으로는 절대 새어나가면 안 돼."' },
);

const modeAPreview = resolveManualRefreshMode();
assert.equal(modeAPreview.mode, 'mode_a', '새 채팅이 추가되면 currentLatestMsgId > lastGeneratedMsgId이므로 모드 A로 판별되어야 함');
assert.equal(modeAPreview.loadingMessage, MANUAL_MODE_A_LOADING_TEXT, '모드 A 전용 로딩 문구가 반환되어야 함');

const modeACtx = buildDuckBoardContext({ triggerSource: 'manual' });
assert.equal(modeACtx.refreshMode, 'mode_a');
assert.ok(
    modeACtx.latestUnsummarizedTurns.length >= 4 && modeACtx.latestUnsummarizedTurns.length <= 6,
    '모드 A에서는 1턴=유저1+캐릭터1 페어 기준으로 최신 미요약 원문 대화(최대 4~6메시지)가 슬라이싱되어야 함',
);
assert.ok(
    modeACtx.latestUnsummarizedTurns.some((line) => line.includes('이 방 밖으로는 절대 새어나가면 안 돼')),
    '방금 나눈 최신 미요약 대화가 latest_unsummarized_turns에 포함되어야 함',
);
assert.equal(modeACtx.recentTitlesToAvoid.length, 10, '모드 A에서는 직전 게시글 제목 10개를 회피 리스트로 전달해야 함');

const manualModeARes = await refreshDuckBoardPosts({ triggerSource: 'manual' });
assert.equal(manualModeARes.refreshMode, 'mode_a');
assert.equal(
    getDuckBoardStore().lastGeneratedMsgId,
    mockContext.chat.length - 1,
    '모드 A 수동 새로고침 완료 직후 lastGeneratedMsgId가 최신 메시지 인덱스로 갱신되어야 함',
);
const modeAPrompt = mockSendRequestCalls.at(-1).messages[1].content;
assert.ok(
    modeAPrompt.startsWith('[MANUAL REFRESH MODE A — TOP-PRIORITY LOCATION TRANSITION & PRIVACY SELF-CHECK]'),
    '모드 A 프롬프트 최상단에 중간 장소 이동(PUBLIC ↔ PRIVATE 전환) 사생활 보호 자체 판별 가드가 명시되어야 함',
);
assert.ok(modeAPrompt.includes('[latest_unsummarized_turns'), '모드 A 프롬프트에 latest_unsummarized_turns 섹션이 포함되어야 함');

// 12-5. 메시지 스와이프(MESSAGE_SWIPED) · 메시지 삭제(MESSAGE_DELETED) · 채팅 전환(CHAT_CHANGED) 시 lastGeneratedMsgId 동기화 검증
// (a) 최신 메시지 스와이프 시 lastGeneratedMsgId가 1 감소하여 다음 수동 새로고침이 즉시 모드 A로 진입하는지 검증
const latestIdxBeforeSwipe = mockContext.chat.length - 1;
mockContext.chat[latestIdxBeforeSwipe].mes = '"잠깐, 창밖 골목길에 누군가 서 있는 것 같아."';
await syncOnMessageMutated(latestIdxBeforeSwipe);
assert.equal(
    getDuckBoardStore().lastGeneratedMsgId,
    latestIdxBeforeSwipe - 1,
    '최신 메시지를 스와이프/수정하면 새 응답 반영을 위해 lastGeneratedMsgId가 직전 인덱스로 보정되어야 함',
);
assert.equal(resolveManualRefreshMode().mode, 'mode_a', '스와이프 직후 수동 새로고침은 모드 A로 판별되어야 함');

// 다시 생성해 lastGeneratedMsgId를 끝까지 맞춘 뒤, 끝 메시지 3개 삭제 시 chat.length - 1로 보정되는지 검증
await refreshDuckBoardPosts({ triggerSource: 'manual' });
assert.equal(getDuckBoardStore().lastGeneratedMsgId, mockContext.chat.length - 1);
mockContext.chat.splice(-3, 3);
await syncOnMessageDeleted(mockContext.chat.length);
assert.equal(
    getDuckBoardStore().lastGeneratedMsgId,
    mockContext.chat.length - 1,
    '메시지 삭제로 chat.length - 1 < lastGeneratedMsgId가 되면 현재 최신 인덱스로 즉시 보정되어야 함',
);

// 전체 메시지 삭제 시 -1로 안전 리셋 검증
const savedChatBackup = [...mockContext.chat];
mockContext.chat.length = 0;
await syncOnMessageDeleted(0);
assert.equal(getDuckBoardStore().lastGeneratedMsgId, -1, '채팅 전체 삭제 시 lastGeneratedMsgId가 -1로 리셋되어야 함');
mockContext.chat.push(...savedChatBackup);

// 채팅방 전환(CHAT_CHANGED) 시 새 채팅방의 lastGeneratedMsgId(-1)와 혼선 없이 분리 동기화되는지 검증
const prevChatMeta = mockContext.chatMetadata;
mockContext.chatId = 'aria_chat_02_fresh';
mockContext.chatMetadata = {};
handleDuckBoardChatChanged();
assert.equal(getDuckBoardStore().lastGeneratedMsgId, -1, '새 채팅방으로 전환(CHAT_CHANGED) 시 lastGeneratedMsgId는 -1이어야 함');
assert.equal(resolveManualRefreshMode().mode, 'mode_a', '대화가 있는 새 채팅방의 첫 수동 새로고침은 모드 A여야 함');
mockContext.chatId = 'aria_chat_01';
mockContext.chatMetadata = prevChatMeta;
handleDuckBoardChatChanged();
console.log('PASS: 수동 [새로고침] 모드 A/B 분기 및 lastGeneratedMsgId 라이프사이클 동기화 완벽 검증');

console.log('\n✅ ALL DUCKMEMORY PIPELINE TESTS PASSED!');
