/**
 * DuckMemory 프롬프트 분리 주입기 (Prompt Caching 보호 아키텍처)
 * - 상단 정적 블록 (`DuckMemory_Static`): `<world_lore_and_plots>` (영구 설정 변화 + 핵심 복선) + `<persona_anchors>` + 핵심 감정 + Pin 고정 기억 → BEFORE_PROMPT / IN_PROMPT
 * - 하단 동적 블록 (`DuckMemory_Dynamic`): `<mentioned_npcs>` (조건부 동적 NPC, 미언급 시 0토큰) + 매 턴 검색된 사건 기억 + 챕터 요약 → IN_CHAT (사용자 지정 Depth, 기본 3)
 * - RAG 주입 디버거 스냅샷 기록
 */

import { PROMPT_KEY_DYNAMIC, PROMPT_KEY_RUMOR, PROMPT_KEY_STATIC } from './constants.js';
import { consumeDuckBoardRumorPrompt } from './duckBoard.js';
import { getChatStore, saveLastInjectionDebug } from './memoryManager.js';
import { retrieveMemoriesForTurn } from './retriever.js';
import { getSettings } from './settings.js';
import {
    applyExtensionPrompt,
    getPromptRoles,
    getPromptTypes,
    getSTContext,
    isOneToOneChat,
} from './stBridge.js';
import { extractPersonaAnchorsOnce } from './summarizer.js';

/**
 * 주입된 DuckMemory 확장 프롬프트 전체 초기화 (채팅 전환, 그룹 채팅, 비활성화 시 호출)
 */
export function clearInjectedPrompts() {
    const types = getPromptTypes();
    const roles = getPromptRoles();
    applyExtensionPrompt(PROMPT_KEY_STATIC, '', types.NONE, 0, false, roles.SYSTEM);
    applyExtensionPrompt(PROMPT_KEY_DYNAMIC, '', types.NONE, 0, false, roles.SYSTEM);
    applyExtensionPrompt(PROMPT_KEY_RUMOR, '', types.NONE, 0, false, roles.SYSTEM);
}

/**
 * DuckBoard 소문 역유입 프롬프트만 단독 초기화 (DuckBoard OFF 시 DuckMemory 본체 프롬프트 보존)
 */
export function clearRumorPrompt() {
    const types = getPromptTypes();
    const roles = getPromptRoles();
    applyExtensionPrompt(PROMPT_KEY_RUMOR, '', types.NONE, 0, false, roles.SYSTEM);
}

/**
 * 설정 문자열을 SillyTavern prompt position enum으로 매핑
 */
function resolveStaticPosition(posName) {
    const types = getPromptTypes();
    if (posName === 'IN_PROMPT') return types.IN_PROMPT;
    return types.BEFORE_PROMPT;
}

/**
 * 설정 문자열을 SillyTavern prompt role enum으로 매핑
 */
function resolveRole(roleName) {
    const roles = getPromptRoles();
    if (roleName === 'USER') return roles.USER;
    if (roleName === 'ASSISTANT') return roles.ASSISTANT;
    return roles.SYSTEM;
}

/**
 * 생성 직전(generate_interceptor) 실행: 기억 검색 → 상단/하단 분리 주입 → 디버거 스냅샷 저장
 * @param {any[]} chat
 * @param {number} contextSize
 * @param {string} [generationType]
 * @returns {Promise<Record<string, any> | null>}
 */
export async function injectMemoriesBeforeGeneration(chat, contextSize, generationType) {
    const settings = getSettings();

    // 백그라운드 quiet 생성은 무시하여 재귀 RAG 및 디버거 오염 방지
    if (generationType === 'quiet') {
        return null;
    }

    if (!settings.enabled || !isOneToOneChat()) {
        clearInjectedPrompts();
        return null;
    }

    // 고착화 방지 ④: 기존 채팅에 personaAnchors가 아직 없는 경우 최초 1회만 지연 추출 후 chat_metadata.duckMemory.personaAnchors에 캐싱
    const store = getChatStore();
    if (store && !store.personaAnchorsInitialized && generationType !== 'preview') {
        try {
            await extractPersonaAnchorsOnce({ silent: true });
        } catch (err) {
            console.warn('[Ducky] personaAnchor 1회 지연 추출 경고(폴백 계속):', err?.message || err);
        }
    }

    const types = getPromptTypes();
    const { staticText, dynamicText, debug } = await retrieveMemoriesForTurn(chat, {
        contextSize,
        isPreview: generationType === 'preview',
    });

    // 1. 저빈도 정적 블록(세계관 수첩 영구변화·복선 + 말투 앵커 + 핵심 감정 + Pin 기억) → 프롬프트 상단 주입 (Prompt Cache Hit 극대화)
    const staticPos = resolveStaticPosition(settings.staticPromptPosition);
    const staticRole = resolveRole(settings.staticPromptRole);
    applyExtensionPrompt(
        PROMPT_KEY_STATIC,
        staticText,
        staticText ? staticPos : types.NONE,
        0,
        Boolean(settings.scanForWorldInfo),
        staticRole,
    );

    // 2. 매 턴 동적 블록(검색된 사건 기억 + 챕터) → 채팅 하단 Depth 주입
    const dynamicRole = resolveRole(settings.dynamicPromptRole);
    applyExtensionPrompt(
        PROMPT_KEY_DYNAMIC,
        dynamicText,
        dynamicText ? types.IN_CHAT : types.NONE,
        settings.dynamicPromptDepth,
        Boolean(settings.scanForWorldInfo),
        dynamicRole,
    );

    // 3. DuckBoard 소문 채팅 역유입 (DuckBoard 활성화 상태에서만 1회성 소문 큐 소비·주입)
    let rumorText = '';
    if (settings.duckBoardEnabled && generationType !== 'preview') {
        rumorText = await consumeDuckBoardRumorPrompt();
    }
    applyExtensionPrompt(
        PROMPT_KEY_RUMOR,
        rumorText,
        rumorText ? types.IN_CHAT : types.NONE,
        Math.max(0, Number(settings.dynamicPromptDepth ?? 3)),
        false,
        dynamicRole,
    );

    if (debug) {
        await saveLastInjectionDebug(debug);
        console.log(
            `[DuckMemory] 프롬프트 주입 완료: 정적 ${debug.staticTokens}t + 동적 ${debug.dynamicTokens}t = 총 ${debug.totalTokens}/${debug.tokenBudget}t (주입 기억 ${debug.selected.length}건, 임베딩검색=${debug.embeddingActive})`,
        );
    }

    return debug;
}

/**
 * UI에서 즉시 주입 시뮬레이션 및 Raw Data 갱신 (현재 채팅 마지막 입력 기준)
 * @returns {Promise<Record<string, any> | null>}
 */
export async function previewAndSyncInjection() {
    const ctx = getSTContext();
    if (!ctx || !Array.isArray(ctx.chat)) return null;
    return injectMemoriesBeforeGeneration(ctx.chat, ctx.maxContext || 16384, 'preview');
}
