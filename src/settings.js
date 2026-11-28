/**
 * DuckMemory 전역 설정 관리 (extension_settings 기반)
 * - 유효성 검사 (자동 요약 대화 개수 2~30, 임베딩 차원 768/1536/3072 등)
 * - Gemini API Key는 오직 로컬 설정(extension_settings)에만 보관하며 chat_metadata 및 백업과 완전 분리
 */

import {
    DEFAULT_SETTINGS,
    EXTENSION_NAME,
    SUMMARY_INTERVAL_MAX,
    SUMMARY_INTERVAL_MIN,
    VALID_DIMENSIONS,
} from './constants.js';
import { getExtensionSettingsRoot, saveExtensionSettings } from './stBridge.js';
import { clampNumber } from './utils.js';

const LOCAL_FALLBACK_STORAGE_KEY = 'DuckMemory_LocalSettings_v1';

/**
 * 설정 객체 유효성 검사 및 정규화
 * @param {Record<string, any>} raw
 * @returns {Record<string, any>}
 */
export function sanitizeSettings(raw = {}) {
    const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };

    merged.enabled = Boolean(merged.enabled);
    merged.summaryProfileId = String(merged.summaryProfileId ?? '').trim();
    merged.forceTemperature = Boolean(merged.forceTemperature);
    merged.geminiApiKey = String(merged.geminiApiKey ?? '').trim();

    const dim = Number(merged.embeddingDimension);
    merged.embeddingDimension = VALID_DIMENSIONS.includes(dim) ? dim : DEFAULT_SETTINGS.embeddingDimension;

    merged.summaryInterval = Math.round(
        clampNumber(merged.summaryInterval, SUMMARY_INTERVAL_MIN, SUMMARY_INTERVAL_MAX, DEFAULT_SETTINGS.summaryInterval),
    );

    merged.delayBuffer = Math.round(clampNumber(merged.delayBuffer, 0, 15, DEFAULT_SETTINGS.delayBuffer));
    // 구버전 기본값(2500)으로 인해 설정한 대화 개수(예: 10개)보다 일찍 2~4개마다 요약되던 현상 방지를 위해 0(비활성화)으로 1회 자동 마이그레이션
    if (!raw?._migratedDisableTokenTrigger && merged.tokenTriggerThreshold === 2500) {
        merged.tokenTriggerThreshold = 0;
    }
    merged._migratedDisableTokenTrigger = true;
    merged.tokenTriggerThreshold = Math.round(
        clampNumber(merged.tokenTriggerThreshold, 0, 32000, DEFAULT_SETTINGS.tokenTriggerThreshold),
    );
    merged.chapterCompressionInterval = Math.round(
        clampNumber(merged.chapterCompressionInterval, 0, 50, DEFAULT_SETTINGS.chapterCompressionInterval),
    );

    // 구버전 주입 상한 기본값(800)에서 최대 10,000토큰으로 1회 자동 마이그레이션
    if (!raw?._migratedBudgetCap10k && merged.tokenBudgetCap === 800) {
        merged.tokenBudgetCap = DEFAULT_SETTINGS.tokenBudgetCap;
    }
    merged._migratedBudgetCap10k = true;
    merged.tokenBudgetCap = Math.round(clampNumber(merged.tokenBudgetCap, 100, 10000, DEFAULT_SETTINGS.tokenBudgetCap));
    merged.recentMemoryCount = Math.round(clampNumber(merged.recentMemoryCount, 0, 10, DEFAULT_SETTINGS.recentMemoryCount));

    const vWeight = clampNumber(merged.vectorWeight, 0, 1, DEFAULT_SETTINGS.vectorWeight);
    merged.vectorWeight = Number(vWeight.toFixed(2));
    merged.keywordWeight = Number((1 - merged.vectorWeight).toFixed(2));

    merged.minScoreThreshold = Number(
        clampNumber(merged.minScoreThreshold, 0, 0.95, DEFAULT_SETTINGS.minScoreThreshold).toFixed(2),
    );
    merged.topK = Math.round(clampNumber(merged.topK, 1, 50, DEFAULT_SETTINGS.topK));
    merged.enableQueryRewrite = Boolean(merged.enableQueryRewrite);
    merged.autoTranslateKo = Boolean(merged.autoTranslateKo);
    // 구버전 기본값(550 / 1500)에서 10,000 토큰으로 1회 자동 마이그레이션
    if (!raw?._migratedMaxTokens10k && (merged.summaryMaxTokens === 550 || merged.summaryMaxTokens === 1500)) {
        merged.summaryMaxTokens = DEFAULT_SETTINGS.summaryMaxTokens;
    }
    merged._migratedMaxTokens10k = true;
    merged.summaryMaxTokens = Math.round(
        clampNumber(merged.summaryMaxTokens, 250, 10000, DEFAULT_SETTINGS.summaryMaxTokens),
    );

    merged.staticPromptPosition = ['BEFORE_PROMPT', 'IN_PROMPT'].includes(merged.staticPromptPosition)
        ? merged.staticPromptPosition
        : DEFAULT_SETTINGS.staticPromptPosition;
    merged.staticPromptRole = ['SYSTEM', 'USER', 'ASSISTANT'].includes(merged.staticPromptRole)
        ? merged.staticPromptRole
        : DEFAULT_SETTINGS.staticPromptRole;
    merged.staticWrapperTag = String(merged.staticWrapperTag || DEFAULT_SETTINGS.staticWrapperTag)
        .replace(/[^a-zA-Z0-9_-]/g, '') || DEFAULT_SETTINGS.staticWrapperTag;

    merged.dynamicPromptDepth = Math.round(
        clampNumber(merged.dynamicPromptDepth, 0, 20, DEFAULT_SETTINGS.dynamicPromptDepth),
    );
    merged.dynamicPromptRole = ['SYSTEM', 'USER', 'ASSISTANT'].includes(merged.dynamicPromptRole)
        ? merged.dynamicPromptRole
        : DEFAULT_SETTINGS.dynamicPromptRole;
    merged.dynamicWrapperTag = String(merged.dynamicWrapperTag || DEFAULT_SETTINGS.dynamicWrapperTag)
        .replace(/[^a-zA-Z0-9_-]/g, '') || DEFAULT_SETTINGS.dynamicWrapperTag;

    merged.scanForWorldInfo = Boolean(merged.scanForWorldInfo);

    // World Info & DuckBoard 커뮤니티 설정 유효성 검사 (연결 프로필 2원화 및 Temp 0.95 기본 강제 분리)
    merged.useWorldInfo = Boolean(merged.useWorldInfo);
    merged.duckBoardEnabled = Boolean(merged.duckBoardEnabled);
    merged.duckBoardProfileId = String(merged.duckBoardProfileId ?? '').trim();
    merged.duckBoardForceTemperature =
        raw?.duckBoardForceTemperature !== undefined
            ? Boolean(raw.duckBoardForceTemperature)
            : DEFAULT_SETTINGS.duckBoardForceTemperature;
    merged.duckBoardAutoGenerateOnSummary =
        raw?.duckBoardAutoGenerateOnSummary !== undefined
            ? Boolean(raw.duckBoardAutoGenerateOnSummary)
            : DEFAULT_SETTINGS.duckBoardAutoGenerateOnSummary;
    merged.duckBoardPublicTurnCount = Math.round(
        clampNumber(merged.duckBoardPublicTurnCount, 1, 5, DEFAULT_SETTINGS.duckBoardPublicTurnCount),
    );
    merged.duckBoardRecentChatCount = Math.round(
        clampNumber(
            merged.duckBoardRecentChatCount ?? merged.duckBoardPublicTurnCount * 2,
            2,
            30,
            merged.duckBoardPublicTurnCount * 2,
        ),
    );
    merged.duckBoardCharAppearRate = Math.round(
        clampNumber(merged.duckBoardCharAppearRate, 0, 100, DEFAULT_SETTINGS.duckBoardCharAppearRate),
    );
    merged.duckBoardNpcCameoRate = Math.round(
        clampNumber(merged.duckBoardNpcCameoRate, 0, 100, DEFAULT_SETTINGS.duckBoardNpcCameoRate),
    );
    merged.duckBoardRumorInjectEnabled = Boolean(merged.duckBoardRumorInjectEnabled);

    return merged;
}

/**
 * 현재 전역 설정 로드 (초기화 포함)
 * @returns {Record<string, any>}
 */
export function getSettings() {
    const root = getExtensionSettingsRoot();
    if (root) {
        if (!root[EXTENSION_NAME] || typeof root[EXTENSION_NAME] !== 'object') {
            root[EXTENSION_NAME] = { ...DEFAULT_SETTINGS };
        }
        const clean = sanitizeSettings(root[EXTENSION_NAME]);
        Object.assign(root[EXTENSION_NAME], clean);
        return root[EXTENSION_NAME];
    }

    // 브라우저 테스트/폴백 환경용 localStorage 지원
    try {
        if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
            const saved = globalThis.localStorage.getItem(LOCAL_FALLBACK_STORAGE_KEY);
            if (saved) return sanitizeSettings(JSON.parse(saved));
        }
    } catch {
        // 무시
    }
    return { ...DEFAULT_SETTINGS };
}

/**
 * 설정 일부 또는 전체 업데이트 후 저장
 * @param {Partial<typeof DEFAULT_SETTINGS>} patch
 * @returns {Record<string, any>}
 */
export function updateSettings(patch) {
    const current = getSettings();
    const updated = sanitizeSettings({ ...current, ...(patch || {}) });

    const root = getExtensionSettingsRoot();
    if (root) {
        root[EXTENSION_NAME] = updated;
        saveExtensionSettings();
    } else if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
        try {
            globalThis.localStorage.setItem(LOCAL_FALLBACK_STORAGE_KEY, JSON.stringify(updated));
        } catch {
            // 무시
        }
    }

    return updated;
}
