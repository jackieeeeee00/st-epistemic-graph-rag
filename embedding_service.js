import { embedTexts as requestEmbeddings, normalizeProviderConfig, resolveProviderApiFormat } from './provider_api.js';

function redactAuth(raw) {
    return String(raw || '未知错误')
        .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/(x-goog-api-key\s*[:=]\s*)\S+/gi, '$1[redacted]')
        .replace(/([?&]key=)[^&\s]+/gi, '$1[redacted]');
}

export function isRateLimitError(err) {
    if (!err || typeof err !== 'object') return false;
    if (err.status === 429 || err.code === 'RATE_LIMITED') return true;
    const text = `${err.message || ''} ${err.rawMessage || ''} ${err.code || ''}`;
    return /\b429\b|rate[\s_-]*limit(?:ed)?|too\s*many\s*requests|触发限流|限流/i.test(text);
}

export class EmbeddingService {
    constructor(options = {}) {
        this.getConfig = options.getConfig || (() => options.config || { mode: 'disabled' });
        this.cache = new Map();
        this.maxCacheSize = options.maxCacheSize || 600;
        this._lastWarnAt = 0;
        const baseDelay = Number(options.retryBaseDelayMs);
        this.retryBaseDelayMs = Number.isFinite(baseDelay) && baseDelay >= 0 ? baseDelay : 1500;
        const maxRetries = Number(options.maxRateLimitRetries);
        this.maxRateLimitRetries = Number.isFinite(maxRetries) && maxRetries >= 0 ? Math.floor(maxRetries) : 3;
        const paceMs = Number(options.rateLimitPaceMs);
        this.rateLimitPaceMs = Number.isFinite(paceMs) && paceMs >= 0 ? paceMs : 1200;
        this.delayFn = typeof options.delayFn === 'function'
            ? options.delayFn
            : (ms => new Promise(resolve => setTimeout(resolve, ms)));
        this.requestEmbeddings = typeof options.requestEmbeddings === 'function'
            ? options.requestEmbeddings
            : requestEmbeddings;
    }

    get spaceId() {
        try {
            const config = normalizeProviderConfig('vector', this.getConfig());
            if (config.mode !== 'openai-compatible') return '';
            const format = resolveProviderApiFormat(config);
            return format === 'google'
                ? JSON.stringify([config.mode, config.baseUrl, config.model, 'google'])
                : JSON.stringify([config.mode, config.baseUrl, config.model]);
        } catch {
            return '';
        }
    }

    get enabled() {
        return Boolean(this.spaceId);
    }

    _cacheGet(key) {
        if (!this.cache.has(key)) return undefined;
        const val = this.cache.get(key);
        this.cache.delete(key);
        this.cache.set(key, val);
        return val;
    }

    _cacheSet(key, val) {
        if (this.cache.has(key)) {
            this.cache.delete(key);
        } else if (this.cache.size >= this.maxCacheSize) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) this.cache.delete(oldestKey);
        }
        this.cache.set(key, val);
    }

    _warnThrottled(err) {
        const now = Date.now();
        if (now - this._lastWarnAt < 60000) return;
        this._lastWarnAt = now;
        const msg = redactAuth(err?.message);
        console.warn('[EpistemicGraphRAG] 向量请求失败，已降级词频检索:', msg);
    }

    _formatError(error) {
        return new Error('向量请求失败：' + redactAuth(error?.message));
    }

    async embedTexts(texts, { strict = false, batchSize = 16 } = {}) {
        if (!Array.isArray(texts) || !texts.length) return [];
        const results = new Array(texts.length).fill(null);
        let config;
        try { config = normalizeProviderConfig('vector', this.getConfig()); }
        catch (error) { if (strict) throw error; return results; }
        if (config.mode !== 'openai-compatible') {
            if (strict) throw new Error('向量 API 未启用');
            return results;
        }
        const space = this.spaceId;
        const pending = new Map();
        for (let i = 0; i < texts.length; i++) {
            const raw = texts[i];
            if (typeof raw !== 'string' || !raw.trim()) continue;
            const normalized = raw.trim();
            const cacheKey = space + '\0' + normalized;
            const cached = this._cacheGet(cacheKey);
            if (cached) {
                results[i] = cached;
                continue;
            }
            if (!pending.has(normalized)) pending.set(normalized, []);
            pending.get(normalized).push(i);
        }
        const uniqueTexts = [...pending.keys()];
        const safeBatch = Math.max(1, batchSize | 0);
        let rateLimitSeen = false;
        const resolveRateLimitDelay = (err, attempt) => {
            const raw = Number.isFinite(err?.retryAfterMs) && err.retryAfterMs >= 0
                ? err.retryAfterMs
                : (this.retryBaseDelayMs * (2 ** attempt));
            return Math.min(60000, Math.max(0, raw));
        };
        for (let start = 0; start < uniqueTexts.length; start += safeBatch) {
            if (start > 0 && rateLimitSeen && this.rateLimitPaceMs > 0) {
                await this.delayFn(this.rateLimitPaceMs);
            }
            const chunk = uniqueTexts.slice(start, start + safeBatch);
            let chunkVectors = null;
            let nonRateLimitErr = null;
            let rateLimitErr = null;
            for (let attempt = 0; ; attempt++) {
                try {
                    chunkVectors = await this.requestEmbeddings(config, chunk);
                    rateLimitErr = null;
                    break;
                } catch (err) {
                    if (isRateLimitError(err)) {
                        rateLimitSeen = true;
                        rateLimitErr = err;
                        if (attempt < this.maxRateLimitRetries) {
                            await this.delayFn(resolveRateLimitDelay(err, attempt));
                            continue;
                        }
                        break;
                    }
                    nonRateLimitErr = err;
                    break;
                }
            }
            if (chunkVectors) {
                for (let j = 0; j < chunk.length; j++) {
                    const vec = chunkVectors[j];
                    this._cacheSet(space + '\0' + chunk[j], vec);
                    for (const idx of pending.get(chunk[j])) results[idx] = vec;
                }
                continue;
            }
            if (rateLimitErr) {
                if (strict) throw this._formatError(rateLimitErr);
                this._warnThrottled(rateLimitErr);
                continue;
            }
            const err = nonRateLimitErr;
            const isAuthErr = /HTTP\s+(401|403)\b/i.test(String(err?.message || ''));
            if (isAuthErr) {
                if (strict) throw this._formatError(err);
                this._warnThrottled(err);
                continue;
            }
            for (const item of chunk) {
                let itemDone = false;
                for (let itemAttempt = 0; ; itemAttempt++) {
                    try {
                        const input = item.length > 4000 ? item.slice(0, 4000) : item;
                        const single = await this.requestEmbeddings(config, [input]);
                        const vec = single?.[0] || null;
                        if (vec) {
                            this._cacheSet(space + '\0' + item, vec);
                            for (const idx of pending.get(item)) results[idx] = vec;
                        }
                        itemDone = true;
                        break;
                    } catch (itemErr) {
                        if (isRateLimitError(itemErr)) {
                            rateLimitSeen = true;
                            if (itemAttempt < this.maxRateLimitRetries) {
                                await this.delayFn(resolveRateLimitDelay(itemErr, itemAttempt));
                                continue;
                            }
                            if (strict) throw this._formatError(itemErr);
                            this._warnThrottled(itemErr);
                            break;
                        }
                        if (item.length > 4000) {
                            try {
                                const truncated = await this.requestEmbeddings(config, [item.slice(0, 4000)]);
                                const vec = truncated?.[0] || null;
                                if (vec) {
                                    this._cacheSet(space + '\0' + item, vec);
                                    for (const idx of pending.get(item)) results[idx] = vec;
                                    itemDone = true;
                                    break;
                                }
                            } catch { /* fall through */ }
                        }
                        if (strict) throw this._formatError(itemErr);
                        this._warnThrottled(itemErr);
                        itemDone = true;
                        break;
                    }
                }
                if (!itemDone) break;
            }
        }
        return results;
    }

    async embedText(text, { strict = false } = {}) {
        if (typeof text !== 'string' || !text.trim()) {
            if (strict) throw new Error('无法为无文本内容创建向量');
            return null;
        }
        const vectors = await this.embedTexts([text], { strict });
        return vectors[0];
    }

    async probeLegacySpace(samples, { medianThreshold = 0.985, minThreshold = 0.97 } = {}) {
        const probeSamples = Array.isArray(samples)
            ? samples.filter(s => typeof s?.text === 'string' && s.text.trim() && s.embedding?.length).slice(0, 3)
            : [];
        if (!this.enabled || !probeSamples.length) return { status: 'skipped' };
        let newVecs;
        try {
            newVecs = await this.embedTexts(probeSamples.map(s => s.text), { strict: true });
        } catch (err) {
            return { status: 'error', error: err.message };
        }
        for (let i = 0; i < probeSamples.length; i++) {
            if (!newVecs[i] || newVecs[i].length !== probeSamples[i].embedding.length) {
                return { status: 'mismatch', reason: 'dim_mismatch' };
            }
        }
        const cosines = probeSamples.map((s, i) => this.cosineSimilarity(s.embedding, newVecs[i]));
        const sorted = [...cosines].sort((a, b) => a - b);
        const min = sorted[0];
        const mid = sorted.length % 2 === 1
            ? sorted[(sorted.length - 1) >> 1]
            : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
        if (mid >= medianThreshold && min >= minThreshold) {
            return { status: 'matched', spaceId: this.spaceId, cosines };
        }
        return { status: 'mismatch', reason: 'cosine_low', cosines };
    }

    cosineSimilarity(vecA, vecB) {
        if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
        let dot = 0, normA = 0, normB = 0;
        for (let i = 0; i < vecA.length; i++) {
            dot += vecA[i] * vecB[i]; normA += vecA[i] * vecA[i]; normB += vecB[i] * vecB[i];
        }
        const denom = Math.sqrt(normA) * Math.sqrt(normB);
        return denom === 0 ? 0 : dot / denom;
    }
}
