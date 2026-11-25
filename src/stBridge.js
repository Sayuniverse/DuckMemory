/**
 * SillyTavern 1.19.1 staging 내부 API 안전 브리지
 * - 전역 SillyTavern.getContext()를 일관되게 참조
 * - 1:1 캐릭터 채팅 여부 판별 (그룹 채팅 안전 배제)
 * - Connection Profiles 조회 및 ConnectionManagerRequestService 접근
 */

import { estimateTokens, truncateToTokenLimit } from './utils.js';

export const FALLBACK_PROMPT_TYPES = Object.freeze({
    NONE: -1,
    IN_PROMPT: 0,
    IN_CHAT: 1,
    BEFORE_PROMPT: 2,
});

export const FALLBACK_PROMPT_ROLES = Object.freeze({
    SYSTEM: 0,
    USER: 1,
    ASSISTANT: 2,
});

/**
 * SillyTavern 컨텍스트 반환
 * @returns {any}
 */
export function getSTContext() {
    if (typeof globalThis !== 'undefined' && globalThis.SillyTavern?.getContext) {
        return globalThis.SillyTavern.getContext();
    }
    return null;
}

/**
 * 확장 프롬프트 위치 enum 반환
 */
export function getPromptTypes() {
    const ctx = getSTContext();
    return ctx?.extension_prompt_types || ctx?.extensionPromptTypes || FALLBACK_PROMPT_TYPES;
}

/**
 * 확장 프롬프트 역할 enum 반환
 */
export function getPromptRoles() {
    const ctx = getSTContext();
    return ctx?.extension_prompt_roles || ctx?.extensionPromptRoles || FALLBACK_PROMPT_ROLES;
}

/**
 * event_types 반환
 */
export function getEventTypes() {
    const ctx = getSTContext();
    return ctx?.eventTypes || ctx?.event_types || {};
}

/**
 * eventSource 반환
 */
export function getEventSource() {
    const ctx = getSTContext();
    return ctx?.eventSource || null;
}

/**
 * 현재 활성 채팅이 1:1 캐릭터 채팅인지 판별
 * (그룹 채팅이거나 캐릭터가 선택되지 않은 경우 false)
 * @returns {boolean}
 */
export function isOneToOneChat() {
    const ctx = getSTContext();
    if (!ctx) return false;
    if (ctx.groupId) return false;
    if (ctx.characterId === undefined || ctx.characterId === null || ctx.characterId === '') {
        return false;
    }
    return Array.isArray(ctx.chat);
}

/**
 * 현재 채팅을 고유하게 식별하는 키 생성 (비동기 경합 시 채팅 전환 검증용)
 * @returns {string}
 */
export function getCurrentChatKey() {
    const ctx = getSTContext();
    if (!ctx || !isOneToOneChat()) return '';
    const char = ctx.characters?.[ctx.characterId];
    const charName = char?.avatar || char?.name || String(ctx.characterId);
    const chatId = ctx.chatId || char?.chat || 'default_chat';
    return `${charName}::${chatId}`;
}

/**
 * 현재 1:1 채팅의 사용자명 / 캐릭터명 조회
 * @returns {{ userName: string, charName: string }}
 */
export function getParticipantNames() {
    const ctx = getSTContext();
    if (!ctx) return { userName: 'User', charName: 'Character' };
    const char = ctx.characters?.[ctx.characterId];
    return {
        userName: ctx.name1 || 'User',
        charName: ctx.name2 || char?.name || 'Character',
    };
}

/**
 * SillyTavern의 저장된 연결 프로필 목록 조회
 * (`extension_settings.connectionManager.profiles`)
 * @returns {Array<{ id: string, name: string, api?: string, model?: string, preset?: string }>}
 */
export function getConnectionProfiles() {
    const ctx = getSTContext();
    const extSettings = ctx?.extensionSettings || ctx?.extension_settings;
    const profiles = extSettings?.connectionManager?.profiles;
    if (!Array.isArray(profiles)) return [];
    return profiles
        .filter((p) => p && p.id)
        .map((p) => ({
            id: String(p.id),
            name: String(p.name || p.id),
            api: p.api || '',
            model: p.model || '',
            preset: p.preset || '',
        }));
}

/**
 * ConnectionManagerRequestService 인스턴스 반환
 * @returns {any}
 */
export function getConnectionRequestService() {
    const ctx = getSTContext();
    return ctx?.ConnectionManagerRequestService || null;
}

/**
 * SillyTavern 공식 토큰 카운터 우선 사용, 실패 시 보수적 추정치 폴백
 * @param {string} text
 * @returns {Promise<number>}
 */
export async function countTokens(text) {
    if (!text) return 0;
    const ctx = getSTContext();
    try {
        if (typeof ctx?.getTokenCountAsync === 'function') {
            const count = await ctx.getTokenCountAsync(text);
            if (Number.isFinite(count) && count >= 0) return count;
        } else if (typeof ctx?.getTokenCount === 'function') {
            const count = ctx.getTokenCount(text);
            if (Number.isFinite(count) && count >= 0) return count;
        }
    } catch {
        // 토크나이저 오류 시 폴백
    }
    return estimateTokens(text);
}

/**
 * extension_settings 안전 조회
 * @returns {Record<string, any> | null}
 */
export function getExtensionSettingsRoot() {
    const ctx = getSTContext();
    return ctx?.extensionSettings || ctx?.extension_settings || null;
}

/**
 * 설정 저장 (Debounced)
 */
export function saveExtensionSettings() {
    const ctx = getSTContext();
    if (typeof ctx?.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    }
}

/**
 * 현재 채팅의 chat_metadata 안전 조회 (장기 참조 금지 원칙 준수)
 * @returns {Record<string, any> | null}
 */
export function getChatMetadata() {
    const ctx = getSTContext();
    return ctx?.chatMetadata || ctx?.chat_metadata || null;
}

/**
 * chat_metadata 영구 저장
 * @returns {Promise<void>}
 */
export async function persistChatMetadata() {
    const ctx = getSTContext();
    if (typeof ctx?.saveMetadata === 'function') {
        await ctx.saveMetadata();
    }
}

/**
 * setExtensionPrompt 안전 호출
 * @param {string} key
 * @param {string} value
 * @param {number} position
 * @param {number} depth
 * @param {boolean} scan
 * @param {number} role
 */
export function applyExtensionPrompt(key, value, position, depth, scan, role) {
    const ctx = getSTContext();
    if (typeof ctx?.setExtensionPrompt === 'function') {
        ctx.setExtensionPrompt(key, value, position, depth, scan, role);
    }
}

/**
 * 한국어 토스트 알림 (toastr 지원 시 사용, 미지원 시 콘솔 폴백)
 * @param {'info'|'success'|'warning'|'error'} level
 * @param {string} message
 * @param {string} [title='DuckMemory']
 */
export function notify(level, message, title = 'DuckMemory') {
    const toast = typeof globalThis !== 'undefined' ? globalThis.toastr : null;
    if (toast && typeof toast[level] === 'function') {
        toast[level](message, title);
    } else {
        const logFn = level === 'error' ? console.error : level === 'warning' ? console.warn : console.log;
        logFn(`[${title}] ${message}`);
    }
}

/**
 * 현재 활성 채팅/캐릭터의 World Info(로어북) 텍스트를 안전하게 수집 (dryRun = true)
 * - 1차: SillyTavern 공식 world-info.js의 getWorldInfoPrompt() 동적 호출
 * - 2차: 캐릭터 카드 내장 character_book 엔트리 및 context.worldInfo 폴백
 * @param {any[]} [chatOverride]
 * @param {number} [maxTokens=1500]
 * @returns {Promise<string>}
 */
export async function getActiveWorldInfoText(chatOverride, maxTokens = 1500) {
    const ctx = getSTContext();
    if (!ctx) return '';

    const chat = Array.isArray(chatOverride) ? chatOverride : Array.isArray(ctx.chat) ? ctx.chat : [];
    const recentChatStrings = chat
        .slice(-20)
        .map((m) => String(m?.mes || '').trim())
        .filter(Boolean);
    const haystackLower = recentChatStrings.join('\n').toLowerCase();

    const collectedParts = [];

    // 1. SillyTavern 공식 getWorldInfoPrompt 시도 (context 또는 /scripts/world-info.js 동적 임포트)
    let wiFn = typeof ctx.getWorldInfoPrompt === 'function' ? ctx.getWorldInfoPrompt : null;
    if (!wiFn && typeof window !== 'undefined') {
        const candidatePaths = ['/scripts/world-info.js', '../../../../scripts/world-info.js'];
        for (const p of candidatePaths) {
            try {
                const mod = await import(/* @vite-ignore */ p);
                if (typeof mod?.getWorldInfoPrompt === 'function') {
                    wiFn = mod.getWorldInfoPrompt;
                    break;
                }
            } catch {
                // 다음 경로 시도
            }
        }
    }

    if (wiFn) {
        try {
            const wiResult = await wiFn(recentChatStrings, ctx.maxContext || 16384, true);
            if (wiResult && typeof wiResult === 'object') {
                if (typeof wiResult.worldInfoBefore === 'string' && wiResult.worldInfoBefore.trim()) {
                    collectedParts.push(wiResult.worldInfoBefore.trim());
                }
                if (typeof wiResult.worldInfoAfter === 'string' && wiResult.worldInfoAfter.trim()) {
                    collectedParts.push(wiResult.worldInfoAfter.trim());
                }
                if (Array.isArray(wiResult.worldInfoDepth)) {
                    for (const entry of wiResult.worldInfoDepth) {
                        const text = String(entry?.entries?.join?.('\n') || entry?.content || '').trim();
                        if (text) collectedParts.push(text);
                    }
                }
            } else if (typeof wiResult === 'string' && wiResult.trim()) {
                collectedParts.push(wiResult.trim());
            }
        } catch (err) {
            console.warn('[DuckMemory] getWorldInfoPrompt 호출 실패(폴백 시도):', err?.message || err);
        }
    }

    // 2. 캐릭터 카드 내장 character_book 폴백 (constant 또는 최근 대화 키워드 매칭 엔트리)
    if (collectedParts.length === 0) {
        const char = ctx.characters?.[ctx.characterId];
        const bookEntries = char?.data?.character_book?.entries;
        const entryList = Array.isArray(bookEntries)
            ? bookEntries
            : bookEntries && typeof bookEntries === 'object'
              ? Object.values(bookEntries)
              : [];

        for (const entry of entryList) {
            if (!entry || entry.enabled === false || entry.disable === true) continue;
            const content = String(entry.content || '').trim();
            if (!content) continue;
            const isConstant = Boolean(entry.constant);
            const keys = Array.isArray(entry.keys)
                ? entry.keys
                : Array.isArray(entry.key)
                  ? entry.key
                  : [];
            const keyMatched = keys.some((k) => {
                const kw = String(k || '').trim().toLowerCase();
                return kw && haystackLower.includes(kw);
            });
            if (isConstant || keyMatched || keys.length === 0) {
                const title = entry.name || entry.comment || '';
                collectedParts.push(title ? `[${title}] ${content}` : content);
            }
        }
    }

    if (collectedParts.length === 0) return '';

    const uniqueCombined = Array.from(new Set(collectedParts)).join('\n\n').trim();
    return truncateToTokenLimit(uniqueCombined, maxTokens).text;
}
