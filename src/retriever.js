/**
 * DuckMemory 한↔영 하이브리드 검색기
 * - `gemini-embedding-001` (`RETRIEVAL_QUERY` + L2 정규화) 코사인 유사도 + 한/영 키워드 매칭 가중 결합
 * - 선택 옵션: 한글 쿼리 경량 영문 재작성
 * - 현재 컨텍스트 창에 이미 노출된 최근 대화 구간(`msgRange`) 중복 요약 자동 제외
 * - 하드 토큰 상한선(Token Budget Cap) 엄격 적용
 */

import {
    applyDuckyRecallBoost,
    DUCKY_CATEGORIES,
    formatDuckyPromptLine,
    formatPersonaAnchorsBlock,
    normalizeDuckyCategory,
    selectCoreEmotionalImprints,
    syncDuckyTurnDecay,
} from './duckyManager.js';
import { embedQuery } from './embedder.js';
import { getChatStore } from './memoryManager.js';
import { getSettings } from './settings.js';
import { countTokens, getParticipantNames } from './stBridge.js';
import { rewriteQueryToEnglish } from './summarizer.js';
import {
    cosineSimilarity,
    estimateTokens,
    stripParentheticalKorean,
    tokenizeBilingual,
    truncateToTokenLimit,
} from './utils.js';

/**
 * 한/영 키워드 매칭 점수 계산 (0 ~ 1)
 * @param {string[]} queryTokens
 * @param {string} rawQueryLower
 * @param {{ summary?: string, timeLocation?: string, keywordsEn?: string[], keywordsKo?: string[] }} item
 * @returns {{ score: number, matchedKeywords: string[] }}
 */
export function computeKeywordScore(queryTokens, rawQueryLower, item) {
    if (queryTokens.length === 0) return { score: 0, matchedKeywords: [] };

    const kwPool = [
        ...(Array.isArray(item.keywordsKo) ? item.keywordsKo : []),
        ...(Array.isArray(item.keywordsEn) ? item.keywordsEn : []),
    ];
    const kwTokenSet = new Set();
    const matchedKeywords = new Set();

    // 1. 명시적 추출 키워드 (한/영) 매칭에 높은 가중치 부여
    let kwHits = 0;
    for (const kw of kwPool) {
        const kwLower = String(kw).toLowerCase().trim();
        if (!kwLower) continue;
        const subTokens = tokenizeBilingual(kwLower);
        for (const t of subTokens) kwTokenSet.add(t);

        if (rawQueryLower.includes(kwLower)) {
            kwHits += 1.5;
            matchedKeywords.add(kw);
        } else {
            for (const qt of queryTokens) {
                if (qt.length >= 2 && (kwLower.includes(qt) || qt.includes(kwLower))) {
                    kwHits += 1.0;
                    matchedKeywords.add(kw);
                    break;
                }
            }
        }
    }

    // 2. 요약 본문 + 시간/장소 텍스트 보조 매칭 (English Name (한국어 원어) 병기 포착)
    const bodyText = `${item.summary || ''} ${item.timeLocation || ''}`.toLowerCase();
    let bodyHits = 0;
    for (const qt of queryTokens) {
        if (kwTokenSet.has(qt)) continue;
        if (bodyText.includes(qt)) {
            bodyHits += 0.6;
            matchedKeywords.add(qt);
        }
    }

    // 쿼리 토큰 수 대비 커버리지 정규화 (0 ~ 1)
    const denom = Math.max(1, Math.min(queryTokens.length, 6));
    const score = Math.min(1, (kwHits + bodyHits) / denom);

    return {
        score: Number(score.toFixed(4)),
        matchedKeywords: Array.from(matchedKeywords).slice(0, 8),
    };
}

/**
 * 현재 LLM 컨텍스트 창에 이미 원문 그대로 포함되어 있을 최근 메시지의 시작 인덱스 추정
 * - `contextSize`와 `chat` 배열을 역방향으로 순회해 원문 노출 구간 산출
 * @param {any[]} chat
 * @param {number} [contextSize]
 * @returns {number} activeWindowStart (이 인덱스 이상은 현재 컨텍스트에 이미 노출됨)
 */
export function estimateActiveWindowStart(chat, contextSize) {
    if (!Array.isArray(chat) || chat.length === 0) return 0;

    // 시스템 프롬프트/캐릭터카드 여유분(~30%) 제외하고 실제 대화 이력이 차지할 수 있는 예산 추정
    const maxBudget = Number.isFinite(contextSize) && contextSize > 0
        ? Math.floor(contextSize * 0.65)
        : 3200;

    let accTokens = 0;
    let startIdx = chat.length;
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        const t = estimateTokens(msg?.mes || '') + 8;
        if (accTokens + t > maxBudget && i < chat.length - 2) {
            break;
        }
        accTokens += t;
        startIdx = i;
    }
    return startIdx;
}

/**
 * 최근 대화에서 검색용 쿼리 문자열 추출
 * @param {any[]} chat
 * @returns {string}
 */
export function buildSearchQueryFromChat(chat) {
    if (!Array.isArray(chat) || chat.length === 0) return '';

    const recent = [];
    for (let i = chat.length - 1; i >= 0 && recent.length < 3; i--) {
        const msg = chat[i];
        if (!msg || msg.is_system) continue;
        const text = String(msg.mes || '').trim();
        if (!text) continue;
        recent.unshift(text);
        // 최신 사용자 메시지가 충분히 길면 1~2개 턴만으로 정밀 검색
        if (msg.is_user && text.length >= 25 && recent.length >= 1) {
            break;
        }
    }
    return recent.join('\n').trim();
}

/**
 * 상태 시트 텍스트 포맷팅 (영문(한국어) 병기 없는 순수 영문 간결 포맷 + 캐릭터/사용자 의상·소지품 분리 + 최신 Ducky 감정/관계 통찰)
 * @param {Record<string, any>} stateSheet
 * @param {Record<string, any> | null} [latestDucky]
 * @returns {string}
 */
export function formatStateSheetBlock(stateSheet, latestDucky = null) {
    if (!stateSheet) return '';

    const rows = [];
    if (stateSheet.location) rows.push(`- Location: ${stripParentheticalKorean(stateSheet.location)}`);
    if (stateSheet.time) rows.push(`- Time: ${stripParentheticalKorean(stateSheet.time)}`);
    if (stateSheet.charOutfit) rows.push(`- Character Outfit: ${stripParentheticalKorean(stateSheet.charOutfit)}`);
    if (stateSheet.userOutfit) rows.push(`- User Outfit: ${stripParentheticalKorean(stateSheet.userOutfit)}`);
    if (stateSheet.charInventory) {
        rows.push(`- Character Inventory: ${stripParentheticalKorean(stateSheet.charInventory)}`);
    }
    if (stateSheet.userInventory) {
        rows.push(`- User Inventory: ${stripParentheticalKorean(stateSheet.userInventory)}`);
    }
    if (!stateSheet.charInventory && !stateSheet.userInventory && stateSheet.inventory) {
        rows.push(`- Inventory: ${stripParentheticalKorean(stateSheet.inventory)}`);
    }
    if (stateSheet.relationship) rows.push(`- Relationship: ${stripParentheticalKorean(stateSheet.relationship)}`);
    if (stateSheet.goalsPromises) rows.push(`- Goals/Promises: ${stripParentheticalKorean(stateSheet.goalsPromises)}`);
    if (latestDucky?.characterInsightEn) {
        const emoji = latestDucky.emotionEmoji ? `${latestDucky.emotionEmoji} ` : '';
        rows.push(`- Character Emotion/Dynamic: ${emoji}${stripParentheticalKorean(latestDucky.characterInsightEn)}`);
    }
    if (rows.length === 0) return '';
    return `[Current State — Strictly reflect current outfits/inventories below; omitted items are no longer carried]\n${rows.join('\n')}`;
}

/**
 * 단일 기억/챕터 주입 라인 포맷팅 (영문(한국어) 괄호 병기 자동 제거 + Ducky 캐릭터 심리 통찰 병합)
 * @param {any} item
 * @returns {string}
 */
export function formatMemoryEntry(item) {
    if (item.type === 'ducky') {
        return formatDuckyPromptLine(item);
    }
    const rangeTag = Array.isArray(item.msgRange)
        ? `#${item.msgRange[0] + 1}-${item.msgRange[1] + 1}`
        : '#?';
    const prefix = item.type === 'chapter' ? `[Chapter ${rangeTag}]` : `[Memory ${rangeTag}]`;
    const cleanLoc = stripParentheticalKorean(item.timeLocation || '');
    const loc = cleanLoc ? ` (${cleanLoc})` : '';
    const flatSummary = stripParentheticalKorean(String(item.summary || ''))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' ');
    return `${prefix}${loc} ${flatSummary}`;
}

/**
 * 한↔영 하이브리드 기억 검색 + 중복 제거 + 하드 토큰 상한 필터링 실행
 * @param {any[]} chat
 * @param {{ contextSize?: number, isPreview?: boolean }} [options]
 */
export async function retrieveMemoriesForTurn(chat, options = {}) {
    const settings = getSettings();
    const store = getChatStore();

    if (!store) {
        return {
            staticText: '',
            dynamicText: '',
            debug: null,
        };
    }

    // 0. 매 생성 턴마다 완료된 왕복 대화 턴(1대화 = 유저1 + 캐릭터1) 기준으로 Ducky 감정 수명 감쇠 동기화
    if (!options.isPreview) {
        await syncDuckyTurnDecay(chat);
    }

    const queryRaw = buildSearchQueryFromChat(chat);
    const activeWindowStart = estimateActiveWindowStart(chat, options.contextSize);

    // 1. 선택적 영문 쿼리 재작성
    let queryRewritten = null;
    if (settings.enableQueryRewrite && queryRaw) {
        queryRewritten = await rewriteQueryToEnglish(queryRaw);
    }
    const queryUsed = queryRewritten ? `${queryRaw}\n${queryRewritten}` : queryRaw;

    // 2. 쿼리 임베딩 생성 (RETRIEVAL_QUERY + 선택 차원 + L2 정규화)
    let queryVector = null;
    let queryEmbedError = null;
    if (settings.geminiApiKey && queryUsed) {
        try {
            const qEmb = await embedQuery(queryUsed);
            queryVector = qEmb.values;
        } catch (err) {
            queryEmbedError = err?.message || String(err);
            console.warn('[DuckMemory] 쿼리 임베딩 실패(키워드 검색으로 폴백):', queryEmbedError);
        }
    }

    const queryTokens = tokenizeBilingual(queryUsed);
    const rawQueryLower = queryUsed.toLowerCase();

    // 3. 정적 블록(프롬프트 캐시 보호): 현재 상태 시트 + <core_emotional_imprints>(핵심 감정 상위 2~3개 및 📌 고정 감정) + Pin 고정 기억
    const pinnedItems = [
        ...store.chapters.filter((c) => c.pinned && !c.muted),
        ...store.memories.filter((m) => m.pinned && !m.muted),
    ];

    const tokenBudget = settings.tokenBudgetCap;
    const staticTag = settings.staticWrapperTag || 'memory_state';
    const staticWrapperOverhead = await countTokens(`<${staticTag}>\n\n</${staticTag}>`);
    const pinHeaderOverhead = await countTokens('[Pinned Memories]\n');

    let stateBlock = formatStateSheetBlock(store.stateSheet, null);
    const staticParts = [];
    let usedTokens = staticWrapperOverhead;

    if (stateBlock) {
        const stateTokens = await countTokens(stateBlock);
        const maxStateTokens = Math.max(0, tokenBudget - staticWrapperOverhead);
        if (stateTokens > maxStateTokens && maxStateTokens > 0) {
            stateBlock = truncateToTokenLimit(stateBlock, maxStateTokens).text;
        }
        if (stateBlock) {
            staticParts.push(stateBlock);
            usedTokens += await countTokens(stateBlock);
        }
    }

    const selectedDebug = [];

    // 3-A-2. 고착화 방지 ④ 초경량 말투·성격 앵커(<persona_anchors>): 상단 캐시 친화 영역(<core_emotional_imprints> 바로 위) 배치
    const personaAnchorBlock = formatPersonaAnchorsBlock();
    if (personaAnchorBlock) {
        const anchorTokens = (await countTokens(personaAnchorBlock)) + 2;
        if (usedTokens + anchorTokens <= tokenBudget) {
            staticParts.push(personaAnchorBlock);
            usedTokens += anchorTokens;
        }
    }

    // 3-B. 상단 고정 주입(캐시 친화): <persona_anchors> 바로 아래에 <core_emotional_imprints> 배치 (다양성 캡 + 성격 필터 지시문 + 핵심 감정 상위 2~3개 및 📌 고정 감정)
    const coreDucky = selectCoreEmotionalImprints(3);
    if (coreDucky.blockText) {
        const coreTokens = (await countTokens(coreDucky.blockText)) + 2;
        if (usedTokens + coreTokens <= tokenBudget) {
            staticParts.push(coreDucky.blockText);
            usedTokens += coreTokens;
            for (const emo of coreDucky.items) {
                const catMeta = DUCKY_CATEGORIES[normalizeDuckyCategory(emo.category)];
                selectedDebug.push({
                    id: emo.id,
                    kind: 'ducky',
                    reason: emo.is_pinned ? 'pinned_emotion' : 'core_emotion',
                    msgRange: emo.msgRange,
                    pinned: Boolean(emo.is_pinned),
                    vectorScore: 1,
                    keywordScore: 1,
                    finalScore: 1,
                    tokens: await countTokens(formatDuckyPromptLine(emo)),
                    matchedKeywords: [`${catMeta.emoji} ${emo.character}`, `📍${emo.importance}`],
                    summaryPreview: formatDuckyPromptLine(emo),
                    summaryFull: formatDuckyPromptLine(emo),
                    keywordsEn: emo.keywords || [],
                    keywordsKo: [emo.character, catMeta.labelKo],
                });
            }
        }
    }

    if (pinnedItems.length > 0) {
        const pinLines = [];
        for (const item of pinnedItems) {
            const line = formatMemoryEntry(item);
            const extraHeader = pinLines.length === 0 ? pinHeaderOverhead + 2 : 1;
            const itemTokens = await countTokens(line);
            if (usedTokens + extraHeader + itemTokens > tokenBudget) break;
            usedTokens += extraHeader + itemTokens;
            pinLines.push(line);
            selectedDebug.push({
                id: item.id,
                kind: item.type || 'episodic',
                reason: 'pinned',
                msgRange: item.msgRange,
                pinned: true,
                vectorScore: 1,
                keywordScore: 1,
                finalScore: 1,
                tokens: itemTokens,
                matchedKeywords: ['PINNED'],
                summaryPreview: stripParentheticalKorean(String(item.summary || '')),
                summaryFull: stripParentheticalKorean(String(item.summary || '')),
                keywordsEn: item.keywordsEn || [],
                keywordsKo: item.keywordsKo || [],
            });
        }
        if (pinLines.length > 0) {
            staticParts.push(`[Pinned Memories]\n${pinLines.join('\n')}`);
        }
    }

    const staticBody = staticParts.join('\n\n').trim();
    const staticText = staticBody ? `<${staticTag}>\n${staticBody}\n</${staticTag}>` : '';
    const staticTokens = staticText ? await countTokens(staticText) : 0;

    // 4. 동적 기억 계층 분리:
    //    - 최근 기억(recentMemoryCount, 기본 2개): 직전 대화 연속성 유지를 위해 우선 포함
    //    - 오래된 기억 및 챕터 요약: 사용자 입력 임베딩(gemini-embedding-001) + 키워드 하이브리드 검색으로 관련 기억만 선별 주입
    const eligibleEpisodic = store.memories
        .filter((m) => {
            if (m.muted || m.pinned) return false;
            if (m.compressedInto && store.chapters.some((c) => c.id === m.compressedInto && !c.muted && !c.stale)) {
                return false;
            }
            return true;
        })
        .sort((a, b) => (a.msgRange?.[0] ?? 0) - (b.msgRange?.[0] ?? 0));

    const recentCount = Math.max(0, Number(settings.recentMemoryCount ?? 2));
    const recentSliceStart = Math.max(0, eligibleEpisodic.length - recentCount);
    const recentEpisodic = recentCount > 0 ? eligibleEpisodic.slice(recentSliceStart) : [];
    const olderEpisodic = eligibleEpisodic.slice(0, recentSliceStart);

    const excludedOverlapIds = [];
    // 상단 <core_emotional_imprints>에 이미 포함된 감정을 제외한 나머지 활성 감정 기억을 하단 동적 RAG 후보에 편입
    const remainingActiveDucky = Array.isArray(store.ducky)
        ? store.ducky
              .filter((e) => e && e.is_active && !e.is_resolved && !coreDucky.coreIds.has(e.id))
              .map((e) => {
                  const catMeta = DUCKY_CATEGORIES[normalizeDuckyCategory(e.category)];
                  return {
                      ...e,
                      type: 'ducky',
                      timeLocation: e.quote || '',
                      keywordsEn: Array.isArray(e.keywords) ? e.keywords : [],
                      keywordsKo: [
                          e.character,
                          catMeta.labelKo,
                          ...(Array.isArray(e.keywords) ? e.keywords : []),
                      ].filter(Boolean),
                  };
              })
        : [];

    const ragCandidates = [
        ...store.chapters
            .filter((c) => !c.muted && !c.pinned && !c.stale && (c.summary || '').length >= 30)
            .map((c) => ({ ...c, type: 'chapter' })),
        ...olderEpisodic.map((m) => ({ ...m, type: 'episodic' })),
        ...remainingActiveDucky,
    ];

    // 5. 오래된 기억 대상 한↔영 하이브리드 스코어링 (임베딩 코사인 유사도 + 한/영 키워드 매칭)
    const wVec = settings.vectorWeight;
    const wKw = settings.keywordWeight;
    const scoredOlder = [];

    for (const item of ragCandidates) {
        const kwRes = computeKeywordScore(queryTokens, rawQueryLower, item);
        let vectorScore = 0;
        let hasValidVector = false;

        if (
            queryVector &&
            Array.isArray(item.embedding) &&
            item.embedding.length === queryVector.length &&
            item.embedding.length > 0
        ) {
            const rawCos = cosineSimilarity(queryVector, item.embedding);
            vectorScore = Number(Math.max(0, Math.min(1, rawCos)).toFixed(4));
            hasValidVector = true;
        }

        // 벡터가 유효하면 가중 결합, API Key 미설정/임베딩 누락 시 키워드 점수로 폴백
        const finalScore = hasValidVector
            ? Number((wVec * vectorScore + wKw * kwRes.score).toFixed(4))
            : kwRes.score;

        if (finalScore >= settings.minScoreThreshold) {
            scoredOlder.push({
                item,
                reason: 'rag',
                vectorScore,
                keywordScore: kwRes.score,
                finalScore,
                matchedKeywords: kwRes.matchedKeywords,
            });
        }
    }

    // 점수 내림차순 정렬 → Top-K 추출
    scoredOlder.sort((a, b) => b.finalScore - a.finalScore);
    const topOlder = scoredOlder.slice(0, settings.topK);

    // 6. 하드 토큰 상한선(최대 10,000 토큰) 내에서 최신 기억 우선 + 관련 오래된 기억(임베딩 검색) 순으로 할당
    const dynamicTag = settings.dynamicWrapperTag || 'recalled_memories';
    const wrapperOverhead = await countTokens(`<${dynamicTag}>\n\n</${dynamicTag}>`);
    let remainingBudget = Math.max(0, tokenBudget - staticTokens - wrapperOverhead);

    const dynamicSelected = [];

    // 6-A. 최근 요약 기억 우선 할당 (가장 최근 것부터 예산 내 포함)
    for (let i = recentEpisodic.length - 1; i >= 0; i--) {
        const item = { ...recentEpisodic[i], type: 'episodic' };
        const line = formatMemoryEntry(item);
        const lineTokens = (await countTokens(line)) + 1;
        if (lineTokens > remainingBudget) continue;
        remainingBudget -= lineTokens;
        dynamicSelected.push({
            item,
            reason: 'recent',
            vectorScore: 1,
            keywordScore: 1,
            finalScore: 1,
            matchedKeywords: ['RECENT'],
            line,
            tokens: lineTokens,
        });
    }

    // 6-B. 오래된 기억 중 임베딩·키워드 관련도 높은 항목 할당
    for (const entry of topOlder) {
        const line = formatMemoryEntry(entry.item);
        const lineTokens = (await countTokens(line)) + 1;
        if (lineTokens > remainingBudget) {
            continue;
        }
        remainingBudget -= lineTokens;
        dynamicSelected.push({ ...entry, line, tokens: lineTokens });
    }

    // 최종 합산 토큰이 하드 캡을 1토큰이라도 넘지 않도록 최하위 우선순위(오래된 저점수) 항목부터 보정
    let dynamicText = '';
    let dynamicTokens = 0;
    while (dynamicSelected.length > 0) {
        const ordered = [...dynamicSelected].sort(
            (a, b) => (a.item.msgRange?.[0] ?? 0) - (b.item.msgRange?.[0] ?? 0),
        );
        const candidateText = `<${dynamicTag}>\n${ordered.map((e) => e.line).join('\n')}\n</${dynamicTag}>`;
        const measured = await countTokens(candidateText);
        if (staticTokens + measured <= tokenBudget) {
            dynamicText = candidateText;
            dynamicTokens = measured;
            break;
        }
        dynamicSelected.pop();
    }

    // LLM 서사 흐름을 위해 선택된 기억은 시간 순(오름차순)으로 디버거에 기록
    dynamicSelected.sort((a, b) => (a.item.msgRange?.[0] ?? 0) - (b.item.msgRange?.[0] ?? 0));

    // 회상 보너스(Recall Boost): RAG 검색으로 실제 하단 동적 프롬프트에 주입된 비고정 활성 감정의 남은 대화 수를 +3대화 연장 (최대 수명 캡 적용)
    const dynamicallyInjectedDuckyIds = dynamicSelected
        .filter((entry) => entry.item.type === 'ducky' && !entry.item.is_pinned)
        .map((entry) => entry.item.id);
    if (!options.isPreview && dynamicallyInjectedDuckyIds.length > 0) {
        await applyDuckyRecallBoost(dynamicallyInjectedDuckyIds, chat);
    }

    for (const entry of dynamicSelected) {
        const isDucky = entry.item.type === 'ducky';
        const previewStr = isDucky
            ? formatDuckyPromptLine(entry.item)
            : stripParentheticalKorean(String(entry.item.summary || ''));
        selectedDebug.push({
            id: entry.item.id,
            kind: entry.item.type || 'episodic',
            reason: isDucky ? 'rag_emotion' : entry.reason || 'rag',
            msgRange: entry.item.msgRange,
            pinned: false,
            vectorScore: entry.vectorScore,
            keywordScore: entry.keywordScore,
            finalScore: entry.finalScore,
            tokens: entry.tokens,
            matchedKeywords: entry.matchedKeywords,
            summaryPreview: previewStr,
            summaryFull: previewStr,
            keywordsEn: entry.item.keywordsEn || [],
            keywordsKo: entry.item.keywordsKo || [],
        });
    }

    const debug = {
        timestamp: Date.now(),
        queryRaw,
        queryRewritten,
        queryUsed,
        queryEmbedError,
        embeddingActive: Boolean(queryVector),
        activeWindowStart,
        tokenBudget,
        staticTokens,
        dynamicTokens,
        totalTokens: staticTokens + dynamicTokens,
        staticPosition: settings.staticPromptPosition,
        staticRole: settings.staticPromptRole,
        dynamicDepth: settings.dynamicPromptDepth,
        dynamicRole: settings.dynamicPromptRole,
        staticPrompt: staticText,
        dynamicPrompt: dynamicText,
        excludedOverlapIds,
        recentCount: recentEpisodic.length,
        candidateCount: ragCandidates.length,
        selected: selectedDebug,
    };

    return { staticText, dynamicText, debug };
}
