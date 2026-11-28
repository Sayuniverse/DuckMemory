/**
 * DuckMemory 한↔영 하이브리드 검색기 & DuckLore 분리 주입 빌더
 * - 상단 고정 영역(프롬프트 캐시 친화): `<world_lore_and_plots>` (영구 설정 변화 + 진행중 핵심 복선 상위 5개) + `<persona_anchors>` + `<core_emotional_imprints>` + `[Pinned Memories]`
 * - 하단 동적 영역(IN_CHAT): `<mentioned_npcs>` (최근 2~3개 원문 또는 이번 턴 검색 기억에 이름이 언급된 NPC만 조건부 동적 주입, 미언급 시 0토큰) + `<recalled_memories>`
 * - 하드 토큰 상한선(Token Budget Cap) 및 삭제 구간 자가 치유(Self-Healing) 엄격 적용
 */

import {
    buildMentionedNpcsBlock,
    buildWorldLoreAndPlotsBlock,
} from './duckLoreManager.js';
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
import { getChatStore, syncOnMessageDeleted } from './memoryManager.js';
import { getSettings } from './settings.js';
import { countTokens } from './stBridge.js';
import { rewriteQueryToEnglish } from './summarizer.js';
import {
    cosineSimilarity,
    estimateTokens,
    stripParentheticalKorean,
    tokenizeBilingual,
} from './utils.js';

/**
 * 한/영 키워드 매칭 점수 계산 (0 ~ 1)
 */
export function computeKeywordScore(queryTokens, rawQueryLower, item) {
    if (queryTokens.length === 0) return { score: 0, matchedKeywords: [] };

    const kwPool = [
        ...(Array.isArray(item.keywordsKo) ? item.keywordsKo : []),
        ...(Array.isArray(item.keywordsEn) ? item.keywordsEn : []),
    ];
    const kwTokenSet = new Set();
    const matchedKeywords = new Set();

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

    const bodyText = `${item.summary || ''} ${item.timeLocation || ''}`.toLowerCase();
    let bodyHits = 0;
    for (const qt of queryTokens) {
        if (kwTokenSet.has(qt)) continue;
        if (bodyText.includes(qt)) {
            bodyHits += 0.6;
            matchedKeywords.add(qt);
        }
    }

    const denom = Math.max(1, Math.min(queryTokens.length, 6));
    const score = Math.min(1, (kwHits + bodyHits) / denom);

    return {
        score: Number(score.toFixed(4)),
        matchedKeywords: Array.from(matchedKeywords).slice(0, 8),
    };
}

/**
 * 현재 LLM 컨텍스트 창에 이미 원문 그대로 포함되어 있을 최근 메시지의 시작 인덱스 추정
 */
export function estimateActiveWindowStart(chat, contextSize) {
    if (!Array.isArray(chat) || chat.length === 0) return 0;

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
        if (msg.is_user && text.length >= 25 && recent.length >= 1) {
            break;
        }
    }
    return recent.join('\n').trim();
}

/**
 * 단일 기억/챕터/감정 주입 라인 포맷팅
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
 * 한↔영 하이브리드 기억 검색 + DuckLore 분리 주입 + 조건부 동적 NPC 주입 실행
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

    const maxValidMsgIndex = Array.isArray(chat) ? chat.length - 1 : -1;

    // 0-A. 자가 치유(Self-Healing) 삭제 동기화 가드
    const hasOutOfBoundsLore =
        store.duckLore &&
        ((Array.isArray(store.duckLore.npcs) &&
            store.duckLore.npcs.some((n) => n && !n.is_manual && Number(n.first_seen_msg_id) > maxValidMsgIndex)) ||
            (Array.isArray(store.duckLore.plots) &&
                store.duckLore.plots.some((p) => p && !p.is_manual && Number(p.created_msg_id) > maxValidMsgIndex)) ||
            (Array.isArray(store.duckLore.permanentChanges) &&
                store.duckLore.permanentChanges.some(
                    (c) => c && !c.is_manual && Number(c.created_msg_id) > maxValidMsgIndex,
                )));

    const hasOutOfBoundsData =
        store.lastSummarizedIndex > maxValidMsgIndex ||
        hasOutOfBoundsLore ||
        store.memories.some((m) => Array.isArray(m?.msgRange) && Number(m.msgRange[1]) > maxValidMsgIndex) ||
        store.chapters.some((c) => Array.isArray(c?.msgRange) && Number(c.msgRange[1]) > maxValidMsgIndex) ||
        (Array.isArray(store.ducky) &&
            store.ducky.some((e) => Array.isArray(e?.msgRange) && Number(e.msgRange[1]) > maxValidMsgIndex));

    if (hasOutOfBoundsData && Array.isArray(chat)) {
        await syncOnMessageDeleted(chat.length);
    }

    // 0-B. 완료된 왕복 대화 턴 기준 Ducky 수명 감쇠 동기화
    if (!options.isPreview) {
        await syncDuckyTurnDecay(chat);
    }

    const isItemValidForCurrentChat = (item) => {
        if (!item || item.muted || item.stale) return false;
        if (Array.isArray(item.msgRange)) {
            const [s, e] = [Number(item.msgRange[0]), Number(item.msgRange[1])];
            if (s > maxValidMsgIndex || e > maxValidMsgIndex) return false;
        }
        return true;
    };

    const queryRaw = buildSearchQueryFromChat(chat);
    const activeWindowStart = estimateActiveWindowStart(chat, options.contextSize);

    // 1. 선택적 영문 쿼리 재작성
    let queryRewritten = null;
    if (settings.enableQueryRewrite && queryRaw) {
        queryRewritten = await rewriteQueryToEnglish(queryRaw);
    }
    const queryUsed = queryRewritten ? `${queryRaw}\n${queryRewritten}` : queryRaw;

    // 2. 쿼리 임베딩 생성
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

    // 3. 상단 정적 블록(프롬프트 캐시 보호):
    //    ① `<world_lore_and_plots>` (영구 설정 변화 전체 + 미해결 핵심 복선 상위 5개)
    //    ② `<persona_anchors>` (초경량 말투·성격 앵커)
    //    ③ `<core_emotional_imprints>` (핵심 감정 상위 2~3개 및 📌 고정 감정)
    //    ④ `[Pinned Memories]` (📌 고정 기억)
    const pinnedItems = [
        ...store.chapters.filter((c) => c.pinned && isItemValidForCurrentChat(c)),
        ...store.memories.filter((m) => m.pinned && isItemValidForCurrentChat(m)),
    ];

    const tokenBudget = settings.tokenBudgetCap;
    const staticTag = settings.staticWrapperTag || 'memory_state';
    const staticWrapperOverhead = await countTokens(`<${staticTag}>\n\n</${staticTag}>`);
    const pinHeaderOverhead = await countTokens('[Pinned Memories]\n');

    const staticParts = [];
    let usedTokens = staticWrapperOverhead;
    const selectedDebug = [];

    // 3-A. DuckLore `<world_lore_and_plots>` 상단 고정 배치
    const worldLoreData = buildWorldLoreAndPlotsBlock(maxValidMsgIndex);
    let worldLorePrompt = '';
    let worldLoreTokens = 0;
    if (worldLoreData.blockText) {
        const loreTokens = (await countTokens(worldLoreData.blockText)) + 2;
        if (usedTokens + loreTokens <= tokenBudget) {
            staticParts.push(worldLoreData.blockText);
            usedTokens += loreTokens;
            worldLorePrompt = worldLoreData.blockText;
            worldLoreTokens = loreTokens;
        }
    }

    // 3-B. 고착화 방지 ④ 초경량 말투·성격 앵커(`<persona_anchors>`)
    const personaAnchorBlock = formatPersonaAnchorsBlock();
    if (personaAnchorBlock) {
        const anchorTokens = (await countTokens(personaAnchorBlock)) + 2;
        if (usedTokens + anchorTokens <= tokenBudget) {
            staticParts.push(personaAnchorBlock);
            usedTokens += anchorTokens;
        }
    }

    // 3-C. 상단 고정 핵심 감정(`<core_emotional_imprints>`)
    const coreDucky = selectCoreEmotionalImprints(3, maxValidMsgIndex);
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

    // 3-D. Pin 고정 기억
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

    // 4. 동적 기억 계층 분리
    const eligibleEpisodic = store.memories
        .filter((m) => {
            if (!isItemValidForCurrentChat(m) || m.pinned) return false;
            if (
                m.compressedInto &&
                store.chapters.some(
                    (c) => c.id === m.compressedInto && isItemValidForCurrentChat(c) && (c.summary || '').length >= 30,
                )
            ) {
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
    const remainingActiveDucky = Array.isArray(store.ducky)
        ? store.ducky
              .filter(
                  (e) =>
                      e &&
                      e.is_active &&
                      !e.is_resolved &&
                      !e.stale &&
                      (!Array.isArray(e.msgRange) || Number(e.msgRange[1]) <= maxValidMsgIndex) &&
                      !coreDucky.coreIds.has(e.id),
              )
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
            .filter((c) => !c.pinned && isItemValidForCurrentChat(c) && (c.summary || '').length >= 30)
            .map((c) => ({ ...c, type: 'chapter' })),
        ...olderEpisodic.map((m) => ({ ...m, type: 'episodic' })),
        ...remainingActiveDucky,
    ];

    // 5. 오래된 기억 한↔영 하이브리드 스코어링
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

    scoredOlder.sort((a, b) => b.finalScore - a.finalScore);
    const topOlder = scoredOlder.slice(0, settings.topK);

    // 6. 하드 토큰 상한선 내 하단 동적 영역 할당
    const dynamicTag = settings.dynamicWrapperTag || 'recalled_memories';
    const wrapperOverhead = await countTokens(`<${dynamicTag}>\n\n</${dynamicTag}>`);
    let remainingBudget = Math.max(0, tokenBudget - staticTokens - wrapperOverhead);

    const dynamicSelected = [];

    // 6-A. 최근 요약 기억 우선 할당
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

    // 6-C. 조건부 동적 로어북 방식 (`<mentioned_npcs>`):
    // 최근 2~3개 원문 메시지 또는 이번 턴 선택된 recalled_memories(한/영 본문 및 키워드)에 실제 언급된 활성 NPC만 추출!
    // (미언급 시 NPC 주입 토큰 0)
    const recalledScanTexts = [
        ...dynamicSelected.map((e) => {
            const kwKo = Array.isArray(e.item.keywordsKo) ? e.item.keywordsKo.join(' ') : '';
            const kwEn = Array.isArray(e.item.keywordsEn) ? e.item.keywordsEn.join(' ') : '';
            return `${e.item.summary || ''} ${kwKo} ${kwEn}`;
        }),
        ...pinnedItems.map((p) => `${p.summary || ''} ${(p.keywordsKo || []).join(' ')} ${(p.keywordsEn || []).join(' ')}`),
    ];
    const mentionedNpcsData = buildMentionedNpcsBlock({
        recentChatMessages: chat,
        recalledTexts: recalledScanTexts,
        maxValidMsgIndex,
    });

    let mentionedNpcsPrompt = '';
    let mentionedNpcsTokens = 0;
    let activeMentionedNpcs = [];
    if (mentionedNpcsData.blockText) {
        const npcTokens = await countTokens(mentionedNpcsData.blockText);
        if (staticTokens + npcTokens <= tokenBudget) {
            mentionedNpcsPrompt = mentionedNpcsData.blockText;
            mentionedNpcsTokens = npcTokens;
            activeMentionedNpcs = mentionedNpcsData.matchedNpcs;
        }
    }

    // 최종 합산 토큰이 하드 캡을 1토큰이라도 넘지 않도록 최하위 우선순위 항목부터 보정
    let dynamicText = '';
    let dynamicTokens = 0;

    const composeDynamicCandidate = (selectedItems, npcPromptStr) => {
        const blocks = [];
        if (npcPromptStr) {
            blocks.push(npcPromptStr);
        }
        if (selectedItems.length > 0) {
            const ordered = [...selectedItems].sort(
                (a, b) => (a.item.msgRange?.[0] ?? 0) - (b.item.msgRange?.[0] ?? 0),
            );
            blocks.push(`<${dynamicTag}>\n${ordered.map((e) => e.line).join('\n')}\n</${dynamicTag}>`);
        }
        return blocks.join('\n\n');
    };

    while (dynamicSelected.length > 0 || mentionedNpcsPrompt) {
        const candidateText = composeDynamicCandidate(dynamicSelected, mentionedNpcsPrompt);
        if (!candidateText) break;
        const measured = await countTokens(candidateText);
        if (staticTokens + measured <= tokenBudget) {
            dynamicText = candidateText;
            dynamicTokens = measured;
            break;
        }
        if (dynamicSelected.length > 0) {
            dynamicSelected.pop();
        } else {
            mentionedNpcsPrompt = '';
            mentionedNpcsTokens = 0;
            activeMentionedNpcs = [];
        }
    }

    dynamicSelected.sort((a, b) => (a.item.msgRange?.[0] ?? 0) - (b.item.msgRange?.[0] ?? 0));

    // 회상 보너스(Recall Boost)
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
        worldLorePrompt,
        worldLoreTokens,
        worldLoreCounts: {
            permanent: worldLoreData.permanentCount,
            plots: worldLoreData.plotCount,
        },
        mentionedNpcsPrompt,
        mentionedNpcsTokens,
        mentionedNpcs: activeMentionedNpcs,
        excludedOverlapIds,
        recentCount: recentEpisodic.length,
        candidateCount: ragCandidates.length,
        selected: selectedDebug,
    };

    return { staticText, dynamicText, debug };
}
