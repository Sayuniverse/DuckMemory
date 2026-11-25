/**
 * Google AI Studio `gemini-embedding-001` REST API 클라이언트
 * - `x-goog-api-key` 헤더 인증
 * - `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY` taskType 엄격 분리
 * - `outputDimensionality` < 3072 시 Google 공식 스펙에 따라 반드시 수동 L2 정규화 수행
 * - 2,048 토큰 초과 방지 안전 절단 + 지수 백오프 재시도
 */

import {
    GEMINI_EMBEDDING_ENDPOINT,
    GEMINI_EMBEDDING_MODEL,
    GEMINI_NATIVE_DIMENSION,
    GEMINI_SAFE_INPUT_TOKENS,
    VALID_DIMENSIONS,
} from './constants.js';
import { getSettings } from './settings.js';
import { l2Normalize, retryWithBackoff, truncateToTokenLimit } from './utils.js';

/**
 * 기억 객체를 임베딩용 단일 문서 텍스트로 조합 (한↔영 교차 검색 극대화)
 * @param {{ summary?: string, timeLocation?: string, keywordsEn?: string[], keywordsKo?: string[] }} memory
 * @returns {string}
 */
export function buildMemoryEmbeddingText(memory) {
    const parts = [];
    if (memory.summary) parts.push(memory.summary.trim());
    if (memory.timeLocation) parts.push(`Time/Location: ${memory.timeLocation.trim()}`);
    if (Array.isArray(memory.keywordsEn) && memory.keywordsEn.length > 0) {
        parts.push(`Keywords (EN): ${memory.keywordsEn.join(', ')}`);
    }
    if (Array.isArray(memory.keywordsKo) && memory.keywordsKo.length > 0) {
        parts.push(`Keywords (KO): ${memory.keywordsKo.join(', ')}`);
    }
    return parts.join('\n');
}

/**
 * gemini-embedding-001 단건 임베딩 생성
 * @param {string} text
 * @param {{
 *   taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY',
 *   apiKey?: string,
 *   outputDimensionality?: number,
 *   signal?: AbortSignal,
 * }} options
 * @returns {Promise<{ values: number[], dimension: number, normalized: boolean, truncated: boolean, model: string }>}
 */
export async function embedText(text, options) {
    const settings = getSettings();
    const apiKey = String(options?.apiKey ?? settings.geminiApiKey ?? '').trim();
    if (!apiKey) {
        const err = new Error('Gemini 임베딩 API Key가 설정되지 않았습니다. [설정] 탭에서 입력해 주세요.');
        err.code = 'MISSING_API_KEY';
        throw err;
    }

    const taskType = options?.taskType;
    if (taskType !== 'RETRIEVAL_DOCUMENT' && taskType !== 'RETRIEVAL_QUERY') {
        throw new Error(`유효하지 않은 taskType입니다: ${taskType}`);
    }

    const requestedDim = Number(options?.outputDimensionality ?? settings.embeddingDimension ?? 768);
    const dimension = VALID_DIMENSIONS.includes(requestedDim) ? requestedDim : 768;

    const { text: safeText, truncated } = truncateToTokenLimit(text, GEMINI_SAFE_INPUT_TOKENS);
    if (!safeText) {
        throw new Error('임베딩할 텍스트가 비어 있습니다.');
    }

    const payload = {
        model: `models/${GEMINI_EMBEDDING_MODEL}`,
        content: {
            parts: [{ text: safeText }],
        },
        taskType,
        outputDimensionality: dimension,
    };

    const data = await retryWithBackoff(
        async () => {
            const response = await fetch(GEMINI_EMBEDDING_ENDPOINT, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey,
                },
                body: JSON.stringify(payload),
                signal: options?.signal,
            });

            if (!response.ok) {
                let detail = '';
                try {
                    const errJson = await response.json();
                    detail = errJson?.error?.message || JSON.stringify(errJson);
                } catch {
                    detail = await response.text().catch(() => '');
                }
                const err = new Error(`Gemini 임베딩 API 오류 (HTTP ${response.status}): ${detail || response.statusText}`);
                err.status = response.status;
                throw err;
            }

            return response.json();
        },
        { maxRetries: 3, baseDelayMs: 1000 },
    );

    const rawValues = data?.embedding?.values;
    if (!Array.isArray(rawValues) || rawValues.length === 0) {
        throw new Error('Gemini 임베딩 응답에 유효한 벡터(embedding.values)가 없습니다.');
    }

    // Google 공식 스펙: outputDimensionality가 3072 미만인 경우 반드시 수동 L2 정규화 적용
    const needsNormalization = dimension < GEMINI_NATIVE_DIMENSION;
    const values = needsNormalization ? l2Normalize(rawValues) : rawValues.map((v) => Number(v) || 0);

    return {
        values,
        dimension: values.length,
        normalized: needsNormalization,
        truncated,
        model: GEMINI_EMBEDDING_MODEL,
    };
}

/**
 * 기억 문서 인덱싱용 임베딩 (RETRIEVAL_DOCUMENT 강제)
 * @param {string | { summary?: string, timeLocation?: string, keywordsEn?: string[], keywordsKo?: string[] }} input
 * @param {{ apiKey?: string, outputDimensionality?: number }} [options]
 */
export async function embedDocument(input, options = {}) {
    const docText = typeof input === 'string' ? input : buildMemoryEmbeddingText(input);
    return embedText(docText, {
        ...options,
        taskType: 'RETRIEVAL_DOCUMENT',
    });
}

/**
 * 검색 쿼리용 임베딩 (RETRIEVAL_QUERY 강제)
 * @param {string} queryText
 * @param {{ apiKey?: string, outputDimensionality?: number }} [options]
 */
export async function embedQuery(queryText, options = {}) {
    return embedText(queryText, {
        ...options,
        taskType: 'RETRIEVAL_QUERY',
    });
}

/**
 * Gemini 임베딩 API 연결 테스트
 * @param {string} [apiKeyOverride]
 * @param {number} [dimOverride]
 * @returns {Promise<{ ok: boolean, dimension: number, normalized: boolean, norm: number, elapsedMs: number }>}
 */
export async function testEmbeddingConnection(apiKeyOverride, dimOverride) {
    const start = Date.now();
    const res = await embedQuery('DuckMemory embedding connection test 한영 교차 검색 테스트', {
        apiKey: apiKeyOverride,
        outputDimensionality: dimOverride,
    });
    const norm = Math.sqrt(res.values.reduce((acc, v) => acc + v * v, 0));
    return {
        ok: true,
        dimension: res.dimension,
        normalized: res.normalized,
        norm: Number(norm.toFixed(4)),
        elapsedMs: Date.now() - start,
    };
}
