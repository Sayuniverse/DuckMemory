/**
 * DuckMemory - SillyTavern 1.19.1 staging 확장 프로그램 진입점
 * - 한↔영 교차 검색 기반 1:1 캐릭터 채팅 자동 장기기억 시스템
 * - manifest.json의 generate_interceptor("duckMemoryGenerateInterceptor") 전역 등록
 * - SillyTavern 이벤트 라이프사이클 동기화 (MESSAGE_RECEIVED, MESSAGE_SENT, MESSAGE_DELETED, MESSAGE_SWIPED, MESSAGE_EDITED, CHAT_CHANGED, APP_READY)
 */

import {
    handleDuckBoardChatChanged,
    mountDuckBoardUI,
    refreshDuckBoardUI,
    syncDuckBoardWandButton,
} from './src/duckBoardUI.js';
import { syncDuckyTurnDecay } from './src/duckyManager.js';
import { resetDuckLoreUIOnChatSwitch } from './src/duckLoreUI.js';
import { resetDuckyUIOnChatSwitch } from './src/duckyUI.js';
import { clearInjectedPrompts, injectMemoriesBeforeGeneration } from './src/injector.js';
import {
    getChatStore,
    syncOnMessageDeleted,
    syncOnMessageMutated,
} from './src/memoryManager.js';
import { getSettings } from './src/settings.js';
import { getEventSource, getEventTypes, getSTContext, isOneToOneChat } from './src/stBridge.js';
import { pruneQueueOnMessageDeleted, resetQueueForChatSwitch } from './src/summarizer.js';
import { evaluateAutoTrigger } from './src/trigger.js';
import { mountUI, mountWandMenuButton, refreshAllUI } from './src/ui.js';

let triggerDebounceTimer = null;

/**
 * SillyTavern generate_interceptor 전역 진입점
 * - 모든 LLM 생성 직전에 호출되어 관련 기억 검색 + 상단/하단 분리 주입 수행
 * @param {any[]} chat
 * @param {number} contextSize
 * @param {(stopAll?: boolean) => void} _abort
 * @param {string} type
 */
globalThis.duckMemoryGenerateInterceptor = async function duckMemoryGenerateInterceptor(
    chat,
    contextSize,
    _abort,
    type,
) {
    try {
        await injectMemoriesBeforeGeneration(chat, contextSize, type);
        refreshAllUI();
    } catch (err) {
        console.error('[DuckMemory] 프롬프트 주입 인터셉터 오류:', err);
    }
};

/**
 * 디바운스된 자동 요약 트리거 평가 (연속 이벤트 폭주 방지)
 */
function scheduleAutoTriggerCheck() {
    if (triggerDebounceTimer) clearTimeout(triggerDebounceTimer);
    triggerDebounceTimer = setTimeout(() => {
        triggerDebounceTimer = null;
        try {
            evaluateAutoTrigger();
            refreshAllUI();
        } catch (err) {
            console.error('[DuckMemory] 자동 요약 트리거 평가 오류:', err);
        }
    }, 350);
}

/**
 * SillyTavern 코어 이벤트 바인딩
 */
function registerSillyTavernEvents() {
    const eventSource = getEventSource();
    const eventTypes = getEventTypes();
    if (!eventSource) {
        console.warn('[DuckMemory] eventSource를 찾을 수 없어 이벤트 등록을 건너뜁니다.');
        return;
    }

    // 1. 메시지 수신/전송 시 자동 요약 트리거 평가 및 Ducky 1대화(왕복 턴) 수명 감쇠 동기화
    if (eventTypes.MESSAGE_RECEIVED) {
        eventSource.on(eventTypes.MESSAGE_RECEIVED, () => {
            if (!isOneToOneChat()) return;
            syncDuckyTurnDecay().catch((err) => console.warn('[Ducky] 턴 감쇠 동기화 경고:', err));
            scheduleAutoTriggerCheck();
            refreshDuckBoardUI();
        });
    }

    if (eventTypes.MESSAGE_SENT) {
        eventSource.on(eventTypes.MESSAGE_SENT, () => {
            if (!isOneToOneChat()) return;
            scheduleAutoTriggerCheck();
            refreshDuckBoardUI();
        });
    }

    // 2. 메시지 삭제 동기화 (진행 중 큐 취소 + 기억/상태시트/Ducky/DuckBoard 롤백 + 기존 등록 프롬프트 즉시 초기화)
    if (eventTypes.MESSAGE_DELETED) {
        eventSource.on(eventTypes.MESSAGE_DELETED, async (deletedArg) => {
            if (!isOneToOneChat()) return;
            try {
                pruneQueueOnMessageDeleted(getSTContext()?.chat?.length);
                await syncOnMessageDeleted(deletedArg);
                clearInjectedPrompts();
                refreshDuckBoardUI();
                refreshAllUI();
            } catch (err) {
                console.error('[DuckMemory] MESSAGE_DELETED 동기화 오류:', err);
            }
        });
    }

    // 3. 메시지 스와이프 동기화 (요약 구간 stale 표시 + 최신 메시지 스와이프 시 DuckBoard lastGeneratedMsgId 보정)
    if (eventTypes.MESSAGE_SWIPED) {
        eventSource.on(eventTypes.MESSAGE_SWIPED, async (messageIndex) => {
            if (!isOneToOneChat()) return;
            try {
                await syncOnMessageMutated(messageIndex);
                refreshDuckBoardUI();
                refreshAllUI();
            } catch (err) {
                console.error('[DuckMemory] MESSAGE_SWIPED 동기화 오류:', err);
            }
        });
    }

    // 4. 메시지 수정 동기화
    if (eventTypes.MESSAGE_EDITED) {
        eventSource.on(eventTypes.MESSAGE_EDITED, async (messageIndex) => {
            if (!isOneToOneChat()) return;
            try {
                await syncOnMessageMutated(messageIndex);
                refreshDuckBoardUI();
                refreshAllUI();
            } catch (err) {
                console.error('[DuckMemory] MESSAGE_EDITED 동기화 오류:', err);
            }
        });
    }

    // 5. 채팅 전환 및 분기(Checkpoint/Branch) 동기화
    if (eventTypes.CHAT_CHANGED) {
        eventSource.on(eventTypes.CHAT_CHANGED, () => {
            resetQueueForChatSwitch();
            resetDuckyUIOnChatSwitch();
            resetDuckLoreUIOnChatSwitch();
            clearInjectedPrompts();
            if (isOneToOneChat()) {
                getChatStore();
            }
            handleDuckBoardChatChanged();
            refreshAllUI();
        });
    }

    // 6. 앱 준비 완료 시 요술봉 버튼 지연 마운트 보정 및 프로필 동기화
    if (eventTypes.APP_READY) {
        eventSource.on(eventTypes.APP_READY, () => {
            mountWandMenuButton();
            syncDuckBoardWandButton();
            refreshAllUI();
        });
    }
}

/**
 * DuckMemory 확장 초기화
 */
async function initDuckMemory() {
    try {
        getSettings();
        const templateUrl = new URL('./settings.html', import.meta.url).href;
        await mountUI(templateUrl);
        mountDuckBoardUI();
        registerSillyTavernEvents();
        if (isOneToOneChat()) {
            getChatStore();
        } else {
            clearInjectedPrompts();
        }
        refreshAllUI();
        console.log('[DuckMemory] 초기화 완료 (SillyTavern 1.19.1 staging 호환)');
    } catch (err) {
        console.error('[DuckMemory] 초기화 실패:', err);
    }
}

// jQuery ready 또는 DOMContentLoaded에서 안전하게 초기화
if (typeof globalThis !== 'undefined' && typeof globalThis.jQuery === 'function') {
    globalThis.jQuery(() => {
        initDuckMemory();
    });
} else if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => initDuckMemory());
    } else {
        initDuckMemory();
    }
}
