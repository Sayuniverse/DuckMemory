/**
 * DuckMemory 자동 요약 트리거 감지 및 수동/실패 일괄 처리
 * - 최근 지연 버퍼(Delay Buffer, 기본 2~4개)는 스와이프/수정 가능성을 고려해 보류
 * - 확정된 미요약 대화 구간이 N개(기본 10, 최소 2 ~ 최대 30) 또는 X토큰 도달 시 백그라운드 요약 큐 등록
 * - 기존 채팅방용 수동 구간 일괄 요약 및 실패 큐 원클릭 재요약 제공
 */

import { clearFailedQueue, getChatStore } from './memoryManager.js';
import { getSettings } from './settings.js';
import { getCurrentChatKey, getSTContext, isOneToOneChat } from './stBridge.js';
import { enqueueSummaryRange, summarizeRangeNow } from './summarizer.js';
import { estimateTokens } from './utils.js';

/**
 * 현재 채팅의 미요약 확정 구간 통계 계산
 * @returns {{
 *   eligible: boolean,
 *   totalMessages: number,
 *   confirmedEndIndex: number,
 *   nextStartIndex: number,
 *   unsummarizedCount: number,
 *   unsummarizedTokens: number,
 *   interval: number,
 *   delayBuffer: number,
 *   tokenThreshold: number,
 * }}
 */
export function getUnsummarizedStats() {
    const settings = getSettings();
    const fallback = {
        eligible: false,
        totalMessages: 0,
        confirmedEndIndex: -1,
        nextStartIndex: 0,
        unsummarizedCount: 0,
        unsummarizedTokens: 0,
        interval: settings.summaryInterval,
        delayBuffer: settings.delayBuffer,
        tokenThreshold: settings.tokenTriggerThreshold,
    };

    if (!isOneToOneChat()) return fallback;
    const ctx = getSTContext();
    const store = getChatStore();
    if (!ctx || !store) return fallback;

    const chat = ctx.chat;
    const totalMessages = chat.length;
    const confirmedEndIndex = totalMessages - 1 - settings.delayBuffer;
    const nextStartIndex = Math.max(0, (store.lastSummarizedIndex ?? -1) + 1);

    if (confirmedEndIndex < nextStartIndex) {
        return {
            ...fallback,
            eligible: true,
            totalMessages,
            confirmedEndIndex,
            nextStartIndex,
        };
    }

    let unsummarizedCount = 0;
    let unsummarizedTokens = 0;
    for (let i = nextStartIndex; i <= confirmedEndIndex; i++) {
        const msg = chat[i];
        if (!msg || msg.is_system) continue;
        unsummarizedCount++;
        unsummarizedTokens += estimateTokens(msg.mes || '');
    }

    return {
        eligible: true,
        totalMessages,
        confirmedEndIndex,
        nextStartIndex,
        unsummarizedCount,
        unsummarizedTokens,
        interval: settings.summaryInterval,
        delayBuffer: settings.delayBuffer,
        tokenThreshold: settings.tokenTriggerThreshold,
    };
}

/**
 * 요약되지 않은 빈 구간(사용자가 삭제했거나 건너뛴 구간) 목록 계산
 * - 0번 메시지부터 마지막 요약 완료 지점(lastSummarizedIndex) 또는 확정 구간(confirmedEndIndex) 중
 *   현재 요약 카드(store.memories)로 커버되지 않는 연속 메시지 구간들을 [[start, end], ...] 형태로 반환
 * @returns {Array<[number, number]>}
 */
export function getUnsummarizedGaps() {
    if (!isOneToOneChat()) return [];
    const ctx = getSTContext();
    const store = getChatStore();
    if (!ctx || !store || !Array.isArray(ctx.chat) || ctx.chat.length === 0) return [];

    const chat = ctx.chat;
    const maxCheckIndex = Math.min(chat.length - 1, store.lastSummarizedIndex ?? -1);
    if (maxCheckIndex < 0) return [];

    const covered = new Uint8Array(maxCheckIndex + 1);
    for (const m of store.memories) {
        if (!Array.isArray(m.msgRange)) continue;
        const s = Math.max(0, Number(m.msgRange[0]) || 0);
        const e = Math.min(maxCheckIndex, Number(m.msgRange[1]) || 0);
        for (let i = s; i <= e; i++) {
            covered[i] = 1;
        }
    }

    const gaps = [];
    let gapStart = -1;
    for (let i = 0; i <= maxCheckIndex; i++) {
        const isSys = Boolean(chat[i]?.is_system);
        if (!covered[i] && !isSys) {
            if (gapStart === -1) gapStart = i;
        } else {
            if (gapStart !== -1) {
                gaps.push([gapStart, i - 1]);
                gapStart = -1;
            }
        }
    }
    if (gapStart !== -1) {
        gaps.push([gapStart, maxCheckIndex]);
    }
    return gaps;
}

/**
 * 메시지 수신/전송 이후 호출: 자동 요약 트리거 판단 및 비차단 백그라운드 큐 등록
 * - 사용자가 설정한 자동 요약 대화 개수(summaryInterval)를 정확히 카운팅하여 도달했을 때만 요약
 * - 사용자가 삭제한 과거 구간(lastSummarizedIndex 이하)은 절대 임의로 자동 재요약하지 않음
 * @returns {{ triggered: boolean, ranges: Array<[number, number]>, reason?: string }}
 */
export function evaluateAutoTrigger() {
    const settings = getSettings();
    if (!settings.enabled || !settings.summaryProfileId) {
        return { triggered: false, ranges: [], reason: 'disabled_or_no_profile' };
    }
    if (!isOneToOneChat()) {
        return { triggered: false, ranges: [], reason: 'not_one_to_one' };
    }

    const stats = getUnsummarizedStats();
    if (!stats.eligible || stats.confirmedEndIndex < stats.nextStartIndex) {
        return { triggered: false, ranges: [], reason: 'within_delay_buffer' };
    }

    const ctx = getSTContext();
    const chat = ctx.chat;
    const interval = settings.summaryInterval; // 2 ~ 30

    const ranges = [];
    let cursor = stats.nextStartIndex;

    // 사용자가 설정한 대화 개수(interval)에 정확히 도달한 구간만 청크 분할
    while (cursor <= stats.confirmedEndIndex) {
        let count = 0;
        let chunkEnd = cursor;

        for (let i = cursor; i <= stats.confirmedEndIndex; i++) {
            const msg = chat[i];
            if (msg && !msg.is_system) {
                count++;
            }
            chunkEnd = i;
            if (count >= interval) break;
        }

        if (count >= interval) {
            ranges.push([cursor, chunkEnd]);
            cursor = chunkEnd + 1;
        } else {
            break;
        }
    }

    if (ranges.length === 0) {
        return { triggered: false, ranges: [], reason: 'threshold_not_reached' };
    }

    const queued = [];
    for (const [start, end] of ranges) {
        if (enqueueSummaryRange(start, end)) {
            queued.push([start, end]);
        }
    }

    return {
        triggered: queued.length > 0,
        ranges: queued,
        reason: queued.length > 0 ? 'queued' : 'already_in_flight',
    };
}

/**
 * 기존 채팅방용 수동 구간 일괄 요약 (지정된 1-based 범위를 interval 단위로 나눠 순차 요약)
 * @param {number} fromOneBased
 * @param {number} toOneBased
 * @param {{
 *   onProgress?: (info: { done: number, total: number, currentRange: [number, number] }) => void,
 *   shouldCancel?: () => boolean,
 * }} [options]
 */
export async function runManualBatchSummary(fromOneBased, toOneBased, options = {}) {
    if (!isOneToOneChat()) {
        throw new Error('1:1 캐릭터 채팅방에서만 수동 요약을 실행할 수 있습니다.');
    }

    const ctx = getSTContext();
    const chat = ctx.chat;
    const settings = getSettings();
    const chatKey = getCurrentChatKey();

    if (chat.length === 0) {
        throw new Error('현재 채팅방에 대화 메시지가 없습니다.');
    }

    const startIdx = Math.max(0, Math.min(chat.length - 1, Math.floor(Number(fromOneBased)) - 1));
    const endIdx = Math.max(startIdx, Math.min(chat.length - 1, Math.floor(Number(toOneBased)) - 1));
    const step = settings.summaryInterval;

    const chunks = [];
    for (let s = startIdx; s <= endIdx; s += step) {
        const e = Math.min(endIdx, s + step - 1);
        chunks.push([s, e]);
    }

    let succeeded = 0;
    let failed = 0;

    for (let i = 0; i < chunks.length; i++) {
        if (options.shouldCancel?.()) break;
        if (getCurrentChatKey() !== chatKey) break;

        const [s, e] = chunks[i];
        options.onProgress?.({ done: i, total: chunks.length, currentRange: [s, e] });

        try {
            await summarizeRangeNow(s, e, { chatKey, silent: true });
            succeeded++;
        } catch (err) {
            console.error(`[DuckMemory] 수동 요약 실패 (#${s + 1}~#${e + 1}):`, err);
            failed++;
        }
    }

    options.onProgress?.({ done: chunks.length, total: chunks.length, currentRange: chunks[chunks.length - 1] });
    return { total: chunks.length, succeeded, failed };
}

/**
 * 실패 큐 항목 원클릭 재요약 (단건 또는 전체)
 * @param {string} [failId] - 생략 시 실패 큐 전체 재시도
 * @param {(info: { done: number, total: number }) => void} [onProgress]
 */
export async function retryFailedSummaries(failId, onProgress) {
    const store = getChatStore();
    if (!store) throw new Error('활성화된 1:1 채팅이 없습니다.');

    const chatKey = getCurrentChatKey();
    const targets = failId
        ? store.failedQueue.filter((f) => f.id === failId)
        : [...store.failedQueue];

    if (targets.length === 0) {
        return { total: 0, succeeded: 0, failed: 0 };
    }

    let succeeded = 0;
    let failed = 0;

    for (let i = 0; i < targets.length; i++) {
        if (getCurrentChatKey() !== chatKey) break;
        const item = targets[i];
        try {
            await summarizeRangeNow(item.msgRange[0], item.msgRange[1], { chatKey, silent: true });
            await clearFailedQueue(item.id);
            succeeded++;
        } catch (err) {
            console.error('[DuckMemory] 실패 항목 재요약 실패:', item.msgRange, err);
            failed++;
        }
        onProgress?.({ done: i + 1, total: targets.length });
    }

    return { total: targets.length, succeeded, failed };
}
