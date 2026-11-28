/**
 * DuckMemory 공통 유틸리티
 * - L2 정규화 & 코사인 유사도
 * - 토큰 수 추정 & 안전한 입력 절단 (2,048 토큰 초과 방지)
 * - JSON 자동 복구 파서
 * - 한국어/영어 하이브리드 키워드 토크나이저
 * - 지수 백오프 재시도 & FNV-1a 해시
 */

import { GEMINI_SAFE_INPUT_TOKENS } from './constants.js';

/**
 * 고유 ID 생성
 * @param {string} prefix
 * @returns {string}
 */
export function generateId(prefix = 'dm') {
    const rand = Math.random().toString(36).slice(2, 8);
    return `${prefix}_${Date.now()}_${rand}`;
}

/**
 * 숫자 범위 클램프
 * @param {number} val
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function clampNumber(val, min, max, fallback) {
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
}

/**
 * HTML 특수문자 이스케이프 (XSS 방지)
 * @param {unknown} text
 * @returns {string}
 */
export function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 빠른 문자열 해시 (FNV-1a 32-bit) - 메시지 변경/스와이프 감지용
 * @param {string} str
 * @returns {string}
 */
export function hashText(str) {
    const input = String(str ?? '');
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `h${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * 한/영 혼합 텍스트의 보수적 토큰 수 추정
 * - 한글/CJK 음절: 평균 ~1.4토큰 (SentencePiece/BPE 기준 보수적 상한)
 * - 영문/숫자/기호: 평균 ~0.3토큰 (약 3.3자당 1토큰)
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
    if (!text) return 0;
    const str = String(text);
    let cjkCount = 0;
    let otherCount = 0;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (
            (code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
            (code >= 0x1100 && code <= 0x11ff) || // Hangul Jamo
            (code >= 0x3130 && code <= 0x318f) || // Hangul Compatibility Jamo
            (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
            (code >= 0x3040 && code <= 0x30ff)    // Hiragana / Katakana
        ) {
            cjkCount++;
        } else {
            otherCount++;
        }
    }
    return Math.ceil(cjkCount * 1.4 + otherCount * 0.3);
}

/**
 * 지정된 토큰 상한 이내로 안전하게 텍스트 절단 (gemini-embedding-001 2,048토큰 초과 방지)
 * @param {string} text
 * @param {number} maxTokens
 * @returns {{ text: string, truncated: boolean }}
 */
export function truncateToTokenLimit(text, maxTokens = GEMINI_SAFE_INPUT_TOKENS) {
    const str = String(text ?? '').trim();
    if (!str) return { text: '', truncated: false };
    if (estimateTokens(str) <= maxTokens) {
        return { text: str, truncated: false };
    }

    // 이진 탐색으로 안전 최대 길이 산출
    let low = 0;
    let high = str.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimateTokens(str.slice(0, mid)) <= maxTokens) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }

    let cut = str.slice(0, low);
    // 문장 또는 공백 경계에서 깔끔하게 정리
    const lastBreak = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('. '), cut.lastIndexOf(' '));
    if (lastBreak > low * 0.8) {
        cut = cut.slice(0, lastBreak);
    }
    return { text: cut.trim(), truncated: true };
}

/**
 * 벡터 수동 L2 정규화 (Google gemini-embedding-001 3072 미만 차원 공식 필수 스펙)
 * @param {number[]} vector
 * @returns {number[]}
 */
export function l2Normalize(vector) {
    if (!Array.isArray(vector) || vector.length === 0) return [];
    let sumSq = 0;
    for (let i = 0; i < vector.length; i++) {
        const v = Number(vector[i]) || 0;
        sumSq += v * v;
    }
    const norm = Math.sqrt(sumSq);
    if (norm === 0 || !Number.isFinite(norm)) {
        return vector.map(() => 0);
    }
    const normalized = new Array(vector.length);
    for (let i = 0; i < vector.length; i++) {
        normalized[i] = (Number(vector[i]) || 0) / norm;
    }
    return normalized;
}

/**
 * 두 벡터의 코사인 유사도 계산 (차원 불일치 시 안전하게 0 반환)
 * @param {number[]} vecA
 * @param {number[]} vecB
 * @returns {number}
 */
export function cosineSimilarity(vecA, vecB) {
    if (!Array.isArray(vecA) || !Array.isArray(vecB)) return 0;
    if (vecA.length === 0 || vecA.length !== vecB.length) return 0;

    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
        const a = Number(vecA[i]) || 0;
        const b = Number(vecB[i]) || 0;
        dot += a * b;
        normA += a * a;
        normB += b * b;
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    if (denom === 0 || !Number.isFinite(denom)) return 0;
    return dot / denom;
}

/**
 * 지수 백오프 재시도 래퍼 (429 / 5xx / 일시적 네트워크 오류 대응)
 * @template T
 * @param {(attempt: number) => Promise<T>} fn
 * @param {{ maxRetries?: number, baseDelayMs?: number, shouldRetry?: (err: any) => boolean }} [options]
 * @returns {Promise<T>}
 */
export async function retryWithBackoff(fn, options = {}) {
    const maxRetries = options.maxRetries ?? 3;
    const baseDelayMs = options.baseDelayMs ?? 1000;
    const shouldRetry =
        options.shouldRetry ??
        ((err) => {
            const status = err?.status ?? err?.statusCode;
            if (status === 429 || (status >= 500 && status <= 599)) return true;
            if (err?.name === 'TypeError' || /network|fetch|timeout|rate limit/i.test(String(err?.message || ''))) {
                return true;
            }
            return false;
        });

    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await fn(attempt);
        } catch (err) {
            lastError = err;
            if (attempt >= maxRetries || !shouldRetry(err)) {
                throw err;
            }
            const jitter = Math.floor(Math.random() * 250);
            const delay = baseDelayMs * Math.pow(2, attempt) + jitter;
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
    throw lastError;
}

/**
 * 고온(Temp 0.95) 거친 커뮤니티 대사 등에서 자주 발생하는
 * JSON 문자열 내부의 이스케이프 안 된 큰따옴표("), 생 줄바꿈(\n), 탭(\t)을 문맥 기반으로 안전 복구
 * @param {string} jsonStr
 * @returns {string}
 */
export function repairUnescapedQuotesAndNewlinesInJson(jsonStr) {
    if (typeof jsonStr !== 'string' || !jsonStr) return '';

    // 컨테이너 스택: 'obj' | 'arr'
    // 객체 내부에서 현재 문자열이 key 위치인지 value 위치인지 추적하여 내부 인용부호("...")를 정확히 판별
    const stack = [];
    let expectingKey = false;
    let inString = false;
    let stringIsKey = false;
    let escaped = false;
    let out = '';

    const nextNonWs = (fromIdx) => {
        for (let k = fromIdx; k < jsonStr.length; k++) {
            const c = jsonStr[k];
            if (c !== ' ' && c !== '\t' && c !== '\r' && c !== '\n') {
                return { ch: c, idx: k };
            }
        }
        return { ch: '', idx: jsonStr.length };
    };

    const looksLikeValidAfterValueComma = (commaIdx, containerType) => {
        const afterComma = nextNonWs(commaIdx + 1);
        if (!afterComma.ch) return true; // 잘린 JSON 끝
        if (containerType === 'obj') {
            // 객체에서 쉼표 뒤에는 반드시 다음 key("...") 또는 닫는 중괄호(}, 후행 쉼표)만 올 수 있음
            if (afterComma.ch === '}') return true;
            if (afterComma.ch !== '"') return false;
            // 다음 따옴표 닫힌 뒤 콜론(:)이 나오는지 확인 (예: "comments": ... vs "병신", 이지랄)
            let p = afterComma.idx + 1;
            while (p < jsonStr.length) {
                const c = jsonStr[p];
                if (c === '\\') {
                    p += 2;
                    continue;
                }
                if (c === '"') {
                    const afterKey = nextNonWs(p + 1);
                    return afterKey.ch === ':' || afterKey.ch === '';
                }
                if (c === '\n' || c === '\r') return false;
                p++;
            }
            return true; // 토큰 절단으로 키 도중에 끝난 경우
        }
        // 배열에서는 다음 값 시작 토큰 허용
        return /^["{\[\]tfn0-9-]$/.test(afterComma.ch);
    };

    for (let i = 0; i < jsonStr.length; i++) {
        const ch = jsonStr[i];

        if (inString) {
            if (escaped) {
                out += ch;
                escaped = false;
                continue;
            }
            if (ch === '\\') {
                out += ch;
                escaped = true;
                continue;
            }
            if (ch === '\n') {
                out += '\\n';
                continue;
            }
            if (ch === '\r') {
                continue;
            }
            if (ch === '\t') {
                out += '\\t';
                continue;
            }
            if (ch === '"') {
                const next = nextNonWs(i + 1);
                const container = stack[stack.length - 1] || 'obj';
                let isClosingQuote = false;

                if (!next.ch) {
                    isClosingQuote = true;
                } else if (stringIsKey) {
                    isClosingQuote = next.ch === ':';
                } else if (
                    (container === 'obj' && next.ch === '}') ||
                    (container === 'arr' && next.ch === ']')
                ) {
                    isClosingQuote = true;
                } else if (next.ch === ',') {
                    isClosingQuote = looksLikeValidAfterValueComma(next.idx, container);
                }

                if (isClosingQuote) {
                    out += '"';
                    inString = false;
                    if (stringIsKey) {
                        expectingKey = false;
                    }
                } else {
                    out += '\\"';
                }
                continue;
            }
            out += ch;
            continue;
        }

        // 문자열 외부
        if (ch === '{') {
            stack.push('obj');
            expectingKey = true;
            out += ch;
        } else if (ch === '[') {
            stack.push('arr');
            expectingKey = false;
            out += ch;
        } else if (ch === '}' || ch === ']') {
            stack.pop();
            expectingKey = false;
            out += ch;
        } else if (ch === ',') {
            if (stack[stack.length - 1] === 'obj') {
                expectingKey = true;
            }
            out += ch;
        } else if (ch === ':') {
            expectingKey = false;
            out += ch;
        } else if (ch === '"') {
            inString = true;
            stringIsKey = stack[stack.length - 1] === 'obj' && expectingKey;
            out += ch;
        } else {
            out += ch;
        }
    }

    return out;
}

/**
 * 잘린 JSON / 불완전한 JSON 문자열에서 핵심 필드 정규식 복구
 * - 주의: summary 문자열 자체가 도중에 잘려 닫는 따옴표(")가 없거나 너무 짧은 조각(30자 미만)이면
 *   불완전 요약이 저장되지 않도록 null을 반환하여 상위 재시도를 유도함
 * @param {string} text
 * @returns {Record<string, any> | null}
 */
function recoverFieldsFromPartialJson(text) {
    // 반드시 닫는 큰따옴표(")까지 완성된 summary 필드만 복구 허용
    const summaryMatch = text.match(/"summary"\s*:\s*"((?:[^"\\]|\\.|[\r\n])*?)"/);
    if (!summaryMatch || !summaryMatch[1]?.trim()) return null;

    const cleanSummary = summaryMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
    if (cleanSummary.length < 30) return null;

    const extractString = (key) => {
        const m = text.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*?)"`));
        return m ? m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim() : '';
    };
    const extractArray = (key) => {
        const m = text.match(new RegExp(`"${key}"\\s*:\\s*\\[([\\s\\S]*?)(?:\\]|$)`));
        if (!m) return [];
        return [...m[1].matchAll(/"((?:[^"\\]|\\.)*?)"/g)].map((x) => x[1].trim()).filter(Boolean);
    };

    // emotional_memories 배열 부분 복구 (토큰 절단 시 완성된 개별 객체 추출)
    const recoveredEmotions = [];
    const emoIdx = text.search(/"emotional_memories"\s*:\s*\[/);
    if (emoIdx !== -1) {
        const arrStart = text.indexOf('[', emoIdx);
        let depth = 0;
        let inStr = false;
        let esc = false;
        let objStart = -1;
        for (let i = arrStart + 1; i < text.length; i++) {
            const ch = text[i];
            if (inStr) {
                if (esc) esc = false;
                else if (ch === '\\') esc = true;
                else if (ch === '"') inStr = false;
                continue;
            }
            if (ch === '"') inStr = true;
            else if (ch === '{') {
                if (depth === 0) objStart = i;
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0 && objStart !== -1) {
                    try {
                        const repairedSlice = repairUnescapedQuotesAndNewlinesInJson(text.slice(objStart, i + 1)).replace(
                            /,\s*([}\]])/g,
                            '$1',
                        );
                        const obj = JSON.parse(repairedSlice);
                        if (obj && obj.summary) recoveredEmotions.push(obj);
                    } catch {
                        // 깨진 감정 조각 무시
                    }
                    objStart = -1;
                }
            } else if (ch === ']' && depth === 0) {
                break;
            }
        }
    }

    return {
        summary: cleanSummary,
        scene_visibility: extractString('scene_visibility') || 'PUBLIC',
        time_location: extractString('time_location'),
        keywords_en: extractArray('keywords_en'),
        keywords_ko: extractArray('keywords_ko'),
        lore_updates: {
            npcs_upsert: [],
            new_plots: [],
            new_permanent_changes: [],
        },
        resolved_plot_ids: extractArray('resolved_plot_ids'),
        emotional_memories: recoveredEmotions,
        resolved_emotion_ids: extractArray('resolved_emotion_ids'),
    };
}

/**
 * LLM 출력 텍스트에서 JSON 객체 추출 및 자동 복구 파싱
 * - <think>...</think> 및 <thought>...</thought> 제거
 * - 마크다운 코드 펜스 제거
 * - 닫는 중괄호(})가 잘린(max_tokens 절단) 불완전 JSON까지 복구
 * - 후행 쉼표, 스마트 따옴표, 문자열 내 생 줄바꿈 자동 복구
 * @param {string} rawText
 * @returns {Record<string, any>}
 */
export function parseJsonWithRecovery(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        throw new Error('LLM 응답이 비어 있습니다.');
    }

    // 1. 추론 태그(<think>/<thought>) 및 코드펜스 제거 (주의: 유니코드 곡선 따옴표 “ ”는 문자열 내부 대사에서 안전하므로 무차별 치환 대신 구조 복구 단계에서 처리)
    let cleaned = rawText
        .replace(/<(?:think|thought|reasoning)>[\s\S]*?<\/(?:think|thought|reasoning)>/gi, '')
        .replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1')
        .replace(/```(?:json)?/gi, '')
        .replace(/[\u2018\u2019]/g, "'")
        .trim();

    // 닫히지 않은 추론 태그만 남고 본문이 잘린 경우 명확한 원인 안내
    if (/^<(?:think|thought|reasoning)>/i.test(cleaned) && !cleaned.includes('{')) {
        throw new Error(
            '추론(<think>) 도중 출력 토큰(summaryMaxTokens)이 소진되어 JSON이 생성되지 않았습니다. [고급 설정]에서 summaryMaxTokens를 1500 이상으로 늘려 주세요.',
        );
    }

    // 2. JSON 시작 경계 추출 (닫는 중괄호가 잘린 경우에도 복구 시도)
    const firstBrace = cleaned.indexOf('{');
    if (firstBrace === -1) {
        const preview = cleaned.replace(/\s+/g, ' ').slice(0, 140);
        throw new Error(`응답에서 JSON 객체를 찾을 수 없습니다. (응답 미리보기: "${preview}")`);
    }

    const lastBrace = cleaned.lastIndexOf('}');
    const candidate =
        lastBrace > firstBrace ? cleaned.slice(firstBrace, lastBrace + 1) : cleaned.slice(firstBrace);

    // 3. 1차 직접 파싱
    if (lastBrace > firstBrace) {
        try {
            return JSON.parse(candidate);
        } catch {
            // 2차 복구로 진행
        }
    }

    // 4. 2차 자동 복구 (문자열 내부 미이스케이프 따옴표·개행 복구 + 후행 쉼표 제거 + 따옴표 없는 키 보정)
    const normalizedSmartQuotes = candidate.replace(/[\u201C\u201D]/g, '"');
    const repaired = repairUnescapedQuotesAndNewlinesInJson(normalizedSmartQuotes)
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":');
    try {
        return JSON.parse(repaired);
    } catch (err2) {
        // 5. 3차 핵심 필드 정규식 복구 (토큰 절단으로 닫는 '}'가 없어도 summary 추출)
        const recovered = recoverFieldsFromPartialJson(candidate);
        if (recovered) {
            return recovered;
        }
        const preview = cleaned.replace(/\s+/g, ' ').slice(0, 140);
        throw new Error(`JSON 파싱 및 복구 실패: ${err2.message} (응답 미리보기: "${preview}")`);
    }
}

/**
 * 영문 텍스트 내부의 "English (한국어)" 형태 한글 괄호 병기를 제거하여 순수 영문으로 정제
 * - 예: "Tae-jun Woo (우태준) arrived at Mapo-gu Office (마포구청)." -> "Tae-jun Woo arrived at Mapo-gu Office."
 * - 예: "Tae-jun Woo (우태준" (닫는 괄호 없이 잘린 한글 병기) -> "Tae-jun Woo"
 * @param {string} text
 * @returns {string}
 */
export function stripParentheticalKorean(text) {
    if (!text) return '';
    return String(text)
        // 영문/숫자 뒤에 붙은 (한글 포함 괄호) 제거
        .replace(/\s*\([^()]*[가-힣ㄱ-ㅎㅏ-ㅣ][^()]*\)/g, '')
        // 닫는 괄호 없이 잘린 (한글... 제거
        .replace(/\s*\([^()]*[가-힣ㄱ-ㅎㅏ-ㅣ][^\n)]*$/gm, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

/**
 * 8~12줄 영문 3인칭 요약 정규화
 * @param {string} rawSummary
 * @param {number} [maxLines=12]
 * @returns {string}
 */
export function normalizeSummaryLines(rawSummary, maxLines = 12) {
    const lines = String(rawSummary ?? '')
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
        .filter(Boolean);

    if (lines.length === 0) return '';
    if (lines.length <= maxLines) return lines.join('\n');

    const head = lines.slice(0, maxLines - 1);
    const tail = lines.slice(maxLines - 1).join(' ');
    return [...head, tail].join('\n');
}

/**
 * 한국어 조사 제거 (경량 규칙 기반)
 */
const KO_PARTICLES = [
    '에서는', '에서도', '에서의', '으로는', '으로도', '에게는', '에게도', '한테는', '한테도',
    '부터는', '까지는', '처럼은', '보다는', '이라도', '에서는',
    '에서', '으로', '에게', '한테', '부터', '까지', '처럼', '보다', '하고', '이랑', '이나', '마저', '조차', '밖에',
    '은', '는', '이', '가', '을', '를', '의', '에', '로', '와', '과', '도', '만', '랑', '야', '요',
];

const EN_STOPWORDS = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
    'by', 'from', 'as', 'is', 'was', 'are', 'were', 'be', 'been', 'being', 'have', 'has',
    'had', 'do', 'does', 'did', 'will', 'would', 'shall', 'should', 'can', 'could', 'may',
    'might', 'must', 'it', 'its', 'this', 'that', 'these', 'those', 'they', 'them', 'their',
    'he', 'him', 'his', 'she', 'her', 'we', 'us', 'our', 'you', 'your', 'i', 'me', 'my',
    'not', 'no', 'yes', 'so', 'if', 'then', 'than', 'about', 'into', 'over', 'after', 'before',
]);

/**
 * 한국어 단어에서 말미 조사 제거
 * @param {string} word
 * @returns {string}
 */
export function stripKoreanParticle(word) {
    if (!word || word.length < 2 || !/[가-힣]/.test(word)) return word;
    for (const p of KO_PARTICLES) {
        if (word.length > p.length + 1 && word.endsWith(p)) {
            return word.slice(0, -p.length);
        }
    }
    return word;
}

/**
 * 한/영 하이브리드 키워드 토크나이저
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeBilingual(text) {
    if (!text) return [];
    const normalized = String(text)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!normalized) return [];

    const tokens = new Set();
    const rawParts = normalized.split(' ');
    for (const raw of rawParts) {
        if (!raw) continue;
        if (/[가-힣]/.test(raw)) {
            if (raw.length >= 2) {
                tokens.add(raw);
                const stripped = stripKoreanParticle(raw);
                if (stripped.length >= 2) {
                    tokens.add(stripped);
                }
            }
        } else {
            if (raw.length >= 2 && !EN_STOPWORDS.has(raw)) {
                tokens.add(raw);
            }
        }
    }
    return Array.from(tokens);
}

/**
 * 문자열 배열 중복 제거 및 정제
 * @param {unknown} arr
 * @param {number} [limit=12]
 * @returns {string[]}
 */
export function sanitizeKeywordArray(arr, limit = 12) {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const result = [];
    for (const item of arr) {
        const clean = String(item ?? '').trim();
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        result.push(clean);
        if (result.length >= limit) break;
    }
    return result;
}
