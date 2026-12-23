const sessionKeys = new Map();

const VALID_API_FORMATS = new Set(['auto', 'openai', 'google']);
const GOOGLE_SAFETY_SETTINGS = [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'BLOCK_NONE' },
];
const GOOGLE_REFUSAL_REASONS = new Set([
    'SAFETY',
    'PROHIBITED_CONTENT',
    'BLOCKLIST',
    'SPII',
    'RECITATION',
    'IMAGE_SAFETY',
]);

export function stripGoogleModelPrefix(model) {
    return String(model || '').trim().replace(/^(?:models\/)+/i, '').trim();
}

export function resolveProviderApiFormat(config = {}) {
    const rawFormat = typeof config?.apiFormat === 'string' ? config.apiFormat.trim().toLowerCase() : 'auto';
    if (rawFormat === 'google') return 'google';
    if (rawFormat === 'openai') return 'openai';
    const rawUrl = String(config?.baseUrl || '').trim();
    if (!rawUrl) return 'openai';
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        return 'openai';
    }
    const pathname = url.pathname.replace(/\/+$/, '');
    if (/(?:^|\/)openai(?:\/|$)/i.test(pathname)) return 'openai';
    const host = url.hostname.toLowerCase();
    if (host === 'generativelanguage.googleapis.com' || host.endsWith('.generativelanguage.googleapis.com')) {
        return 'google';
    }
    if (/(?:^|\/)v1(?:beta|alpha)(?:\/|$)/i.test(pathname)) return 'google';
    return 'openai';
}

export function buildApiRootUrl(baseUrl, format = 'openai') {
    const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
    const url = new URL(clean);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (format === 'google') {
        if (/\/v1(?:beta|alpha)?$/i.test(pathname)) return clean;
        return clean + '/v1beta';
    }
    return pathname === '/' ? clean + '/v1' : clean;
}

export function normalizeProviderConfig(kind, config = {}, options = {}) {
    const modes = kind === 'summary' ? ['tavern', 'profile', 'openai-compatible'] : ['disabled', 'openai-compatible'];
    const mode = config.mode ?? modes[0];
    if (!modes.includes(mode)) throw new Error('请选择有效的 API 连接方式');
    const out = { mode };
    if (mode === 'profile') {
        out.profileId = String(config.profileId || '').trim();
        if (!out.profileId) throw new Error('请选择一个连接档');
    }
    if (mode === 'openai-compatible') {
        let url;
        try { url = new URL(String(config.baseUrl || '').trim()); } catch { throw new Error('API 地址无效'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('API 地址必须为无凭证、无查询参数的 HTTP(S) 地址');
        url.pathname = url.pathname.replace(/\/+$/, '');
        if (/\/(embeddings|chat\/completions)$/i.test(url.pathname)) {
            throw new Error('API 地址填写 base URL，请移除 /embeddings 或 /chat/completions');
        }
        if (/\/models$/i.test(url.pathname)) {
            throw new Error('API 地址填写 base URL，请移除末尾的 /models');
        }
        if (/:(?:generateContent|streamGenerateContent|embedContent|batchEmbedContents)$/i.test(url.pathname)) {
            throw new Error('API 地址填写 base URL，请移除 /models/...:generateContent 等接口动作后缀');
        }
        out.baseUrl = url.toString().replace(/\/$/, '');
        const rawFormat = config.apiFormat === undefined || config.apiFormat === ''
            ? 'auto'
            : String(config.apiFormat).trim().toLowerCase();
        if (!VALID_API_FORMATS.has(rawFormat)) throw new Error('请选择有效的接口协议格式');
        out.apiFormat = rawFormat;
        out.model = String(config.model || '').trim();
        if (!out.model && !options?.allowEmptyModel) throw new Error('请填写模型名称');
    }
    if (config.rememberSession !== false) out.rememberSession = true;
    else out.rememberSession = false;
    if (kind === 'summary' && typeof config.customSystemPrefix === 'string' && config.customSystemPrefix.trim()) {
        out.customSystemPrefix = config.customSystemPrefix.trim();
    }
    return out;
}

function getTransAmKernel(env = globalThis) {
    try {
        if (env?.__taCoreKernel__) return env.__taCoreKernel__;
        if (env?.__twintailPlugin__) return env.__twintailPlugin__;
    } catch { /* ignore */ }
    try {
        if (env?.window?.__taCoreKernel__) return env.window.__taCoreKernel__;
        if (env?.window?.__twintailPlugin__) return env.window.__twintailPlugin__;
    } catch { /* ignore */ }
    try {
        if (env?.window?.top?.__taCoreKernel__) return env.window.top.__taCoreKernel__;
        if (env?.window?.top?.__twintailPlugin__) return env.window.top.__twintailPlugin__;
    } catch { /* ignore cross-origin */ }
    return null;
}

let activeFetchBypassCount = 0;
const savedBypassStates = new Map();

function collectTwinTailFetchEntries(env) {
    const entries = new Set();
    const scopes = [];
    try { if (env) scopes.push(env); } catch { /* ignore */ }
    try { if (env?.window) scopes.push(env.window); } catch { /* ignore */ }
    try { if (env?.window?.parent) scopes.push(env.window.parent); } catch { /* ignore */ }
    try { if (env?.window?.top) scopes.push(env.window.top); } catch { /* ignore */ }

    for (const scope of scopes) {
        try {
            let f = scope.fetch;
            let hops = 0;
            while (f && typeof f === 'function' && f.__twintailPlugin_fetch_v1__ && hops < 8) {
                const marker = f.__twintailPlugin_fetch_v1__;
                entries.add(marker);
                hops++;
                f = marker.original || marker.base;
            }
        } catch { /* ignore cross-origin */ }
    }
    return Array.from(entries);
}

export async function withTransAmFetchBypass(fn, env = globalThis) {
    const entries = collectTwinTailFetchEntries(env);
    activeFetchBypassCount++;
    try {
        for (const entry of entries) {
            if (!savedBypassStates.has(entry)) {
                savedBypassStates.set(entry, Boolean(entry.bypass));
            }
            entry.bypass = true;
        }
        return await fn();
    } finally {
        activeFetchBypassCount--;
        if (activeFetchBypassCount <= 0) {
            activeFetchBypassCount = 0;
            for (const [entry, orig] of savedBypassStates.entries()) {
                entry.bypass = orig;
            }
            savedBypassStates.clear();
        }
    }
}

export function detectTransAmKernel(env = globalThis) {
    return Boolean(getTransAmKernel(env));
}

export function isTransAmPluginToolDisabled(env = globalThis) {
    try {
        const s = getTransAmKernel(env)?.getStatus?.()?.settings;
        if (!s || typeof s !== 'object') return false;
        return Boolean(
            s.pluginEnabled === false ||
            s.transAmMode === 'off' ||
            s.externalPluginEnabled === false ||
            (s.externalPluginPolicyMode === 'custom' && s.pluginToolTransport === 'off')
        );
    } catch {
        return false;
    }
}

export function buildBackfillSystemPrompt(
    baseRules,
    { mode = 'tavern', customSystemPrefix = '', useTransAmBridge = false, kernelDetected = detectTransAmKernel() } = {}
) {
    const parts = [];
    if (useTransAmBridge === true && kernelDetected && (mode === 'tavern' || mode === 'profile')) {
        parts.push('[TRANS-AM BIG SUMMARY REQUEST]');
    }
    const prefix = typeof customSystemPrefix === 'string' ? customSystemPrefix.trim() : '';
    if (prefix) parts.push(prefix);
    parts.push(String(baseRules || ''));
    return parts.join('\n');
}

function keyId(kind, config) {
    const normalized = normalizeProviderConfig(kind, config, { allowEmptyModel: true });
    return kind + ':' + (normalized.baseUrl || '');
}
function sessionStorageKey(id) { return 'eg_session_key_' + id; }
function localStorageKey(id) { return 'eg_local_key_' + id; }

function readSessionKey(id, config) {
    const mem = sessionKeys.get(id);
    if (mem) return mem;
    if (config?.rememberSession !== false) {
        if (typeof localStorage !== 'undefined') {
            try {
                let stored = localStorage.getItem(localStorageKey(id));
                if (typeof stored === 'string' && stored.trim()) {
                    const trimmed = stored.trim();
                    sessionKeys.set(id, trimmed);
                    return trimmed;
                }
            } catch { /* ignore */ }
        }
        if (typeof sessionStorage !== 'undefined') {
            try {
                const stored = sessionStorage.getItem(sessionStorageKey(id));
                if (typeof stored === 'string' && stored.trim()) {
                    const trimmed = stored.trim();
                    if (typeof localStorage !== 'undefined') {
                        try { localStorage.setItem(localStorageKey(id), trimmed); } catch {}
                    }
                    sessionKeys.set(id, trimmed);
                    return trimmed;
                }
            } catch { /* ignore storage access errors */ }
        }
    }
    return undefined;
}

export function getSavedApiKeyState(kind, config) {
    if (config?.mode !== 'openai-compatible' || !config?.baseUrl) {
        return { hasKey: false, persisted: false, storage: 'none' };
    }
    const id = keyId(kind, config);
    if (config?.rememberSession !== false && typeof localStorage !== 'undefined') {
        try {
            const stored = localStorage.getItem(localStorageKey(id));
            if (typeof stored === 'string' && stored.trim()) {
                return { hasKey: true, persisted: true, storage: 'local' };
            }
        } catch {}
    }
    if (config?.rememberSession === true && typeof sessionStorage !== 'undefined') {
        try {
            const stored = sessionStorage.getItem(sessionStorageKey(id));
            if (typeof stored === 'string' && stored.trim()) {
                return { hasKey: true, persisted: false, storage: 'session' };
            }
        } catch {}
    }
    if (sessionKeys.has(id)) {
        return { hasKey: true, persisted: false, storage: 'memory' };
    }
    return { hasKey: false, persisted: false, storage: 'none' };
}

function resolveApiKey(kind, config, keyOverride) {
    if (keyOverride === null) return null;
    if (typeof keyOverride === 'string' && keyOverride.trim()) return keyOverride.trim();
    return readSessionKey(keyId(kind, config), config) || null;
}

export function setSessionApiKey(kind, config, key) {
    const id = keyId(kind, config);
    if (key === undefined) {
        if (config?.rememberSession === true) {
            const mem = sessionKeys.get(id);
            if (mem) {
                if (typeof localStorage !== 'undefined') {
                    try { localStorage.setItem(localStorageKey(id), mem); } catch {}
                }
                if (typeof sessionStorage !== 'undefined') {
                    try { sessionStorage.setItem(sessionStorageKey(id), mem); } catch {}
                }
            }
        } else if (config?.rememberSession === false) {
            if (typeof localStorage !== 'undefined') {
                try { localStorage.removeItem(localStorageKey(id)); } catch {}
            }
            if (typeof sessionStorage !== 'undefined') {
                try { sessionStorage.removeItem(sessionStorageKey(id)); } catch {}
            }
        }
        return sessionKeys.has(id);
    }
    const trimmed = typeof key === 'string' ? key.trim() : '';
    if (!trimmed) {
        if (typeof localStorage !== 'undefined') {
            try { localStorage.removeItem(localStorageKey(id)); } catch {}
        }
        if (typeof sessionStorage !== 'undefined') {
            try { sessionStorage.removeItem(sessionStorageKey(id)); } catch { /* ignore */ }
        }
        return sessionKeys.delete(id);
    }
    sessionKeys.set(id, trimmed);
    if (config?.rememberSession === true) {
        if (typeof localStorage !== 'undefined') {
            try { localStorage.setItem(localStorageKey(id), trimmed); } catch {}
        }
        if (typeof sessionStorage !== 'undefined') {
            try { sessionStorage.setItem(sessionStorageKey(id), trimmed); } catch {}
        }
    } else if (config?.rememberSession === false) {
        if (typeof localStorage !== 'undefined') {
            try { localStorage.removeItem(localStorageKey(id)); } catch {}
        }
        if (typeof sessionStorage !== 'undefined') {
            try { sessionStorage.removeItem(sessionStorageKey(id)); } catch {}
        }
    }
    return true;
}

function createAbortError(message = '操作已中止') {
    if (typeof DOMException === 'function') {
        return new DOMException(message, 'AbortError');
    }
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

function hasExplicitResponseLength(responseLength) {
    return typeof responseLength === 'number' && Number.isFinite(responseLength) && responseLength > 0;
}

function setupAbortAndTimeout(signal, timeoutMs) {
    if (signal?.aborted) {
        throw createAbortError('已停止生成');
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    let timer = null;
    const listeners = [];

    const onExternalAbort = () => {
        controller?.abort(signal.reason || createAbortError('已停止生成'));
    };
    if (signal && controller) {
        signal.addEventListener('abort', onExternalAbort, { once: true });
        listeners.push(() => signal.removeEventListener('abort', onExternalAbort));
    }

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
            timedOut = true;
            controller?.abort(new Error('TIMEOUT'));
        }, timeoutMs);
    }

    return {
        signal: controller?.signal || signal,
        isTimedOut: () => timedOut,
        isAborted: () => Boolean(signal?.aborted),
        cleanup() {
            if (timer !== null) clearTimeout(timer);
            for (const off of listeners) off();
        },
    };
}

async function runWithAbortAndTimeout(fn, { signal, timeoutMs, timeoutMessage }) {
    const guard = setupAbortAndTimeout(signal, timeoutMs);
    const activeSignal = guard.signal;
    const rawPromise = Promise.resolve().then(() => fn(activeSignal));
    rawPromise.catch(() => {});

    if (!activeSignal) {
        try {
            return await rawPromise;
        } finally {
            guard.cleanup();
        }
    }

    let onAbort;
    const abortPromise = new Promise((_, reject) => {
        onAbort = () => {
            if (guard.isTimedOut()) reject(Object.assign(new Error(timeoutMessage), { code: 'TIMEOUT' }));
            else reject(createAbortError('已停止生成'));
        };
        if (activeSignal.aborted) onAbort();
        else activeSignal.addEventListener('abort', onAbort, { once: true });
    });

    try {
        return await Promise.race([rawPromise, abortPromise]);
    } catch (error) {
        if (guard.isTimedOut()) throw Object.assign(new Error(timeoutMessage), { code: 'TIMEOUT' });
        if (guard.isAborted()) throw createAbortError('已停止生成');
        throw error;
    } finally {
        if (onAbort) activeSignal.removeEventListener('abort', onAbort);
        guard.cleanup();
    }
}

function parseRetryAfterMs(response) {
    try {
        const raw = response?.headers?.get?.('Retry-After');
        if (raw === null || raw === undefined) return undefined;
        const trimmed = String(raw).trim();
        if (!trimmed) return undefined;
        const seconds = Number(trimmed);
        if (Number.isFinite(seconds) && seconds >= 0) {
            return Math.min(60000, Math.max(500, Math.round(seconds * 1000)));
        }
        const targetMs = Date.parse(trimmed);
        if (Number.isFinite(targetMs)) {
            const delta = targetMs - Date.now();
            if (delta > 0) return Math.min(60000, Math.max(500, Math.round(delta)));
        }
    } catch { /* ignore header parse errors */ }
    return undefined;
}

async function readErrorMeta(response) {
    let tag = '';
    let rawMessage = '';
    try {
        const text = await response.text();
        if (text) {
            const trimmed = text.trim();
            if (trimmed.length <= 16384) {
                try {
                    const parsed = JSON.parse(trimmed);
                    const status = parsed?.error?.status ?? parsed?.error?.code;
                    if (typeof status === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(status)) {
                        tag = status;
                    }
                    const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
                    if (typeof msg === 'string' && msg.trim()) {
                        rawMessage = msg.trim().slice(0, 500);
                    }
                } catch { /* non-JSON body */ }
            }
            if (!rawMessage) rawMessage = trimmed.slice(0, 500);
        }
    } catch { /* ignore read errors */ }
    return { tag, rawMessage };
}

function redactApiKeys(text) {
    if (!text) return '';
    return String(text)
        .replace(/sk-[A-Za-z0-9_-]{8,}/g, '***')
        .replace(/AIza[A-Za-z0-9_-]{10,}/g, '***');
}

async function buildHttpError(prefix, response) {
    const { tag, rawMessage } = await readErrorMeta(response);
    const safeRaw = redactApiKeys(rawMessage);
    const summary = safeRaw ? safeRaw.replace(/\s+/g, ' ').trim().slice(0, 180) : '';
    const err = new Error(`${prefix} (HTTP ${response.status}${tag ? ' ' + tag : ''})${summary ? `: ${summary}` : ''}`);
    err.status = response.status;
    const retryAfterMs = parseRetryAfterMs(response);
    if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
    if (safeRaw) err.rawMessage = safeRaw;
    return err;
}

async function parseJsonResponse(response) {
    if (typeof response?.text !== 'function') {
        try {
            return await response.json();
        } catch {
            throw new Error('API 返回了无效 JSON，请核对基础地址');
        }
    }
    const rawText = await response.text();
    try {
        return JSON.parse(rawText);
    } catch {
        const preview = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        throw new Error(`API 返回了无效 JSON，请核对基础地址${preview ? `: ${preview}` : ''}`);
    }
}

function extractTextFromParts(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map(part => {
            if (typeof part === 'string') return part;
            if (part && typeof part === 'object') {
                if (typeof part.text === 'string') return part.text;
                if (typeof part.content === 'string') return part.content;
            }
            return '';
        })
        .join('');
}

function isTruncatedFinishReason(reason) {
    const norm = String(reason || '').trim().toLowerCase();
    return norm === 'length' || norm === 'max_tokens' || norm === 'max_output_tokens';
}

function extractChoiceText(data, { onMeta = undefined } = {}) {
    const choice = data?.choices?.[0];
    const finishReason = choice?.finish_reason ?? choice?.finishReason ?? '';
    const truncated = isTruncatedFinishReason(finishReason);
    const msg = choice?.message;
    const text = (
        extractTextFromParts(msg?.content) ||
        (typeof choice?.text === 'string' ? choice.text : '') ||
        (typeof data?.content === 'string' ? data.content : '')
    ).trim();
    if (text) {
        onMeta?.({ finishReason, truncated });
        return text;
    }

    const rawToolArgs = msg?.tool_calls?.[0]?.function?.arguments ?? msg?.function_call?.arguments;
    if (typeof rawToolArgs === 'string' && rawToolArgs.trim()) {
        const trimmedArgs = rawToolArgs.trim();
        onMeta?.({ finishReason, truncated });
        try {
            const parsed = JSON.parse(trimmedArgs);
            if (typeof parsed?.content === 'string' && parsed.content.trim()) return parsed.content.trim();
            if (typeof parsed?.response === 'string' && parsed.response.trim()) return parsed.response.trim();
            if (parsed?.response && typeof parsed.response === 'object') return JSON.stringify(parsed.response);
            if (Array.isArray(parsed?.items)) return JSON.stringify(parsed);
        } catch {
            return trimmedArgs;
        }
    }

    const reasoning = (
        extractTextFromParts(msg?.reasoning_content) ||
        extractTextFromParts(msg?.reasoning) ||
        (typeof choice?.reasoning_content === 'string' ? choice.reasoning_content : '') ||
        (typeof choice?.reasoning === 'string' ? choice.reasoning : '')
    ).trim();
    if (truncated) {
        throw Object.assign(
            new Error(reasoning
                ? '模型输出达到上限被截断（仅返回思考过程，思考过程可能占满了输出额度），未生成正文'
                : '模型输出达到上限被截断（思考过程可能占满了输出额度），未生成有效正文'),
            { code: 'TRUNCATED_MAX_TOKENS', finishReason }
        );
    }
    if (reasoning) {
        throw new Error('模型仅返回思考过程，未输出正文 JSON（请检查模型输出上限或改用非思考模型）');
    }
    return '';
}

function extractGoogleText(data, { onMeta = undefined } = {}) {
    const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : null;
    const finishReason = candidate?.finishReason || '';
    const truncated = isTruncatedFinishReason(finishReason);
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    let thoughtCount = 0;
    const textParts = [];
    for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.thought === true) {
            thoughtCount++;
            continue;
        }
        if (typeof part.text === 'string' && part.text) {
            textParts.push(part.text);
        }
    }
    const text = textParts.join('').trim();
    if (text) {
        onMeta?.({ finishReason, truncated });
        return text;
    }

    const blockReason = data?.promptFeedback?.blockReason;
    if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
        const err = new Error(`Google 原生接口拦截了输入 (${blockReason})`);
        err.code = 'MODEL_REFUSAL';
        throw err;
    }

    if (typeof finishReason === 'string' && GOOGLE_REFUSAL_REASONS.has(finishReason)) {
        const err = new Error(`Google 原生接口安全拦截 (${finishReason})`);
        err.code = 'MODEL_REFUSAL';
        throw err;
    }

    if (truncated) {
        const err = new Error(thoughtCount > 0
            ? '模型输出达到上限被截断（仅返回思考过程，思考过程可能占满了输出额度），未生成正文'
            : '模型输出达到上限被截断（思考过程可能占满了输出额度），未生成有效正文');
        err.code = 'TRUNCATED_MAX_TOKENS';
        err.finishReason = finishReason;
        throw err;
    }

    if (thoughtCount > 0) {
        throw new Error('模型仅返回思考过程，未输出正文 JSON，请提高单次最大输出长度或切换为非思考模型后重试');
    }

    throw Object.assign(new Error('API 未返回文本'), { code: 'EMPTY_OUTPUT' });
}

function resolveDirectFetch(fetchFn = globalThis.fetch) {
    let fn = fetchFn;
    let hops = 0;
    while (typeof fn?.__twintailPlugin_fetch_v1__?.original === 'function' && hops < 8) {
        fn = fn.__twintailPlugin_fetch_v1__.original;
        hops++;
    }
    return typeof fn === 'function' ? fn : fetchFn;
}

async function compatibleRequest(kind, config, payload, keyOverride, signal) {
    const key = resolveApiKey(kind, config, keyOverride);
    const apiRoot = buildApiRootUrl(config.baseUrl, 'openai');
    const url = apiRoot + (kind === 'summary' ? '/chat/completions' : '/embeddings');
    const directFetch = resolveDirectFetch();
    const response = await directFetch(url, {
        method: 'POST', credentials: 'omit', redirect: 'error',
        ...(signal ? { signal } : {}),
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
        body: JSON.stringify(payload)
    });
    if (!response.ok) throw await buildHttpError('API 请求失败', response);
    return await parseJsonResponse(response);
}

async function googleRequest(kind, config, endpointPath, payload, keyOverride, signal) {
    const key = resolveApiKey(kind, config, keyOverride);
    const apiRoot = buildApiRootUrl(config.baseUrl, 'google');
    const url = apiRoot + endpointPath;
    const directFetch = resolveDirectFetch();
    const response = await directFetch(url, {
        method: 'POST', credentials: 'omit', redirect: 'error',
        ...(signal ? { signal } : {}),
        headers: { 'Content-Type': 'application/json', ...(key ? { 'x-goog-api-key': key } : {}) },
        body: JSON.stringify(payload)
    });
    if (!response.ok) throw await buildHttpError('API 请求失败', response);
    return await parseJsonResponse(response);
}

export async function fetchProviderModels(kind, config, keyOverride, signal) {
    const normalized = normalizeProviderConfig(kind, config, { allowEmptyModel: true });
    if (normalized.mode !== 'openai-compatible') {
        throw new Error('仅自定义副 API 支持拉取模型列表');
    }
    const format = resolveProviderApiFormat(normalized);
    const apiRoot = buildApiRootUrl(normalized.baseUrl, format);
    const key = resolveApiKey(kind, normalized, keyOverride);
    const isOpts = signal && typeof signal === 'object' && !('aborted' in signal);
    const effSignal = isOpts ? signal.signal : signal;
    const timeoutMs = isOpts && typeof signal.timeoutMs === 'number' ? signal.timeoutMs : 30000;
    const timeoutSec = Math.max(1, Math.round((Number(timeoutMs) || 30000) / 1000));

    return await runWithAbortAndTimeout(async activeSignal => {
        const directFetch = resolveDirectFetch();
        const seen = new Map();
        if (format === 'google') {
            const seenTokens = new Set();
            let pageToken = '';
            for (let page = 0; page < 5; page++) {
                const query = pageToken
                    ? `?pageSize=200&pageToken=${encodeURIComponent(pageToken)}`
                    : '?pageSize=200';
                const response = await directFetch(`${apiRoot}/models${query}`, {
                    method: 'GET',
                    credentials: 'omit',
                    redirect: 'error',
                    ...(activeSignal ? { signal: activeSignal } : {}),
                    headers: key ? { 'x-goog-api-key': key } : {}
                });
                if (!response.ok) throw await buildHttpError('模型列表拉取失败', response);
                let data;
                try { data = await response.json(); }
                catch { throw new Error('API 返回了无效 JSON，请核对基础地址'); }
                const rows = Array.isArray(data?.models) ? data.models : [];
                for (const item of rows) {
                    const rawName = typeof item?.name === 'string' && item.name.trim()
                        ? item.name.trim()
                        : (typeof item?.id === 'string' ? item.id.trim() : '');
                    const id = stripGoogleModelPrefix(rawName);
                    if (!id) continue;
                    const methods = item?.supportedGenerationMethods;
                    if (Array.isArray(methods) && methods.length > 0) {
                        if (kind === 'summary' && !methods.includes('generateContent')) continue;
                        if (kind === 'vector' && !methods.includes('embedContent') && !methods.includes('batchEmbedContents')) continue;
                    }
                    if (!seen.has(id)) {
                        const displayName = typeof item?.displayName === 'string' ? item.displayName.trim() : '';
                        const label = displayName && displayName !== id ? `${id} (${displayName})` : id;
                        seen.set(id, { id, label });
                    }
                }
                const nextToken = typeof data?.nextPageToken === 'string' ? data.nextPageToken.trim() : '';
                if (!nextToken || seenTokens.has(nextToken)) break;
                seenTokens.add(nextToken);
                pageToken = nextToken;
            }
        } else {
            const response = await directFetch(`${apiRoot}/models`, {
                method: 'GET',
                credentials: 'omit',
                redirect: 'error',
                ...(activeSignal ? { signal: activeSignal } : {}),
                headers: key ? { Authorization: 'Bearer ' + key } : {}
            });
            if (!response.ok) throw await buildHttpError('模型列表拉取失败', response);
            let data;
            try { data = await response.json(); }
            catch { throw new Error('API 返回了无效 JSON，请核对基础地址'); }
            const rows = Array.isArray(data?.data)
                ? data.data
                : (Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []));
            for (const item of rows) {
                let id = '';
                let displayName = '';
                if (typeof item === 'string') {
                    id = item.trim();
                } else if (item && typeof item === 'object') {
                    id = typeof item.id === 'string'
                        ? item.id.trim()
                        : (typeof item.name === 'string' ? item.name.trim() : '');
                    displayName = typeof item.displayName === 'string' ? item.displayName.trim() : '';
                }
                if (!id || seen.has(id)) continue;
                const label = displayName && displayName !== id ? `${id} (${displayName})` : id;
                seen.set(id, { id, label });
            }
        }
        const models = [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
        return { format, models, ids: models.map(m => m.id) };
    }, {
        signal: effSignal,
        timeoutMs,
        timeoutMessage: `拉取模型列表超时（已超过 ${timeoutSec} 秒），请检查接口地址或网络连通性`
    });
}

const EMPTY_GENERATION_ERR_RE = /no message generated|candidate\s+text\s+empty|empty\s+candidate|no\s+candidates?|empty response|empty message|empty completion|no content generated/i;

function normalizeEmptyGenerationError(err, label = '酒馆主接口') {
    if (!err || err.name === 'AbortError' || err.code === 'TIMEOUT') return err;
    const origMsg = String(err?.message || err || '').trim();
    if (!origMsg || !EMPTY_GENERATION_ERR_RE.test(origMsg)) return err;
    const detail = /^no message generated$/i.test(origMsg) ? 'No message generated' : origMsg;
    const upgradedMsg = `${label}未生成文本（${detail}：可能触发安全拦截、思考链占满输出或上游空返回）`;
    const wrapped = new Error(upgradedMsg);
    wrapped.code = 'EMPTY_OUTPUT';
    wrapped.rawMessage = err.rawMessage || origMsg;
    if (err.status !== undefined) wrapped.status = err.status;
    wrapped.cause = err;
    return wrapped;
}

export async function generateSummary(config, { systemPrompt = '', prompt = '', responseLength = undefined, signal = undefined, timeoutMs = 600000, bypassTransAmFetch = true, onMeta = undefined } = {}, ctx = {}, keyOverride) {
    const normalized = normalizeProviderConfig('summary', config);
    const hasExplicitLength = hasExplicitResponseLength(responseLength);
    const effectiveTimeoutMs = timeoutMs === 0 ? 0 : (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 600000);
    const timeoutSec = effectiveTimeoutMs > 0 ? Math.max(1, Math.round(effectiveTimeoutMs / 1000)) : 0;
    const runMaybeBypass = fn => (bypassTransAmFetch === false ? fn() : withTransAmFetchBypass(fn));

    if (normalized.mode === 'tavern') {
        if (typeof ctx.generateRaw !== 'function') throw new Error('当前上下文不支持酒馆原生生成');
        const rawOpts = { systemPrompt, prompt, trimNames: false };
        if (hasExplicitLength) rawOpts.responseLength = responseLength;
        let content;
        try {
            content = await runWithAbortAndTimeout(
                () => runMaybeBypass(() => ctx.generateRaw(rawOpts)),
                { signal, timeoutMs: effectiveTimeoutMs, timeoutMessage: `酒馆主接口等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度或反代超时设置` }
            );
        } catch (err) {
            throw normalizeEmptyGenerationError(err, '酒馆主接口');
        }
        if (typeof content !== 'string' || !content.trim()) {
            throw Object.assign(new Error('酒馆主接口返回为空（可能上游超时或思考链占满输出）'), { code: 'EMPTY_OUTPUT' });
        }
        onMeta?.({ finishReason: '', truncated: false });
        return content;
    }

    if (normalized.mode === 'profile') {
        const service = ctx.ConnectionManagerRequestService;
        if (!service?.sendRequest || !normalized.profileId) throw new Error('当前酒馆未提供所选连接档请求服务');
        const maxTokens = hasExplicitLength ? responseLength : undefined;
        let result;
        try {
            result = await runWithAbortAndTimeout(
                effectiveSignal => runMaybeBypass(() => service.sendRequest(
                    normalized.profileId,
                    [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }],
                    maxTokens,
                    { includePreset: false, includeInstruct: false, stream: false },
                    effectiveSignal
                )),
                { signal, timeoutMs: effectiveTimeoutMs, timeoutMessage: `连接档请求等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度` }
            );
        } catch (err) {
            throw normalizeEmptyGenerationError(err, '连接档');
        }
        const content = typeof result === 'string' ? result : result?.content;
        if (typeof content !== 'string' || !content.trim()) throw Object.assign(new Error('连接档未返回文本'), { code: 'EMPTY_OUTPUT' });
        onMeta?.({ finishReason: '', truncated: false });
        return content;
    }

    const format = resolveProviderApiFormat(normalized);
    if (format === 'google') {
        const cleanModel = stripGoogleModelPrefix(normalized.model);
        if (!cleanModel) throw new Error('请填写模型名称');
        const payload = {
            ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
                ...(hasExplicitLength ? { maxOutputTokens: responseLength } : {}),
            },
            safetySettings: GOOGLE_SAFETY_SETTINGS,
        };
        const endpointPath = `/models/${encodeURIComponent(cleanModel)}:generateContent`;
        const data = await runWithAbortAndTimeout(
            effectiveSignal => googleRequest('summary', normalized, endpointPath, payload, keyOverride, effectiveSignal),
            { signal, timeoutMs: effectiveTimeoutMs, timeoutMessage: `自定义接口等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度或接口地址` }
        );
        return extractGoogleText(data, { onMeta });
    }

    const payload = {
        model: normalized.model,
        messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }],
        stream: false
    };
    if (hasExplicitLength) payload.max_tokens = responseLength;
    const data = await runWithAbortAndTimeout(
        effectiveSignal => compatibleRequest('summary', normalized, payload, keyOverride, effectiveSignal),
        { signal, timeoutMs: effectiveTimeoutMs, timeoutMessage: `自定义接口等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度或接口地址` }
    );
    const text = extractChoiceText(data, { onMeta });
    if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('API 未返回文本'), { code: 'EMPTY_OUTPUT' });
    return text;
}

export async function embedTexts(config, inputs, keyOverride, signal) {
    const normalized = normalizeProviderConfig('vector', config);
    if (normalized.mode !== 'openai-compatible') return null;
    if (!Array.isArray(inputs) || !inputs.length) return [];

    const format = resolveProviderApiFormat(normalized);
    if (format === 'google') {
        const cleanModel = stripGoogleModelPrefix(normalized.model);
        if (!cleanModel) throw new Error('请填写模型名称');
        const payload = {
            requests: inputs.map(text => ({
                model: `models/${cleanModel}`,
                content: { parts: [{ text: String(text) }] },
            })),
        };
        const endpointPath = `/models/${encodeURIComponent(cleanModel)}:batchEmbedContents`;
        const data = await googleRequest('vector', normalized, endpointPath, payload, keyOverride, signal);
        let vectors = null;
        if (Array.isArray(data?.embeddings)) {
            vectors = data.embeddings.map(item => item?.values);
        } else if (inputs.length === 1 && Array.isArray(data?.embedding?.values)) {
            vectors = [data.embedding.values];
        }
        if (!Array.isArray(vectors) || vectors.length !== inputs.length) {
            throw new Error('API 未返回有效向量');
        }
        return vectors.map(vector => {
            if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) {
                throw new Error('API 未返回有效向量');
            }
            return new Float32Array(vector);
        });
    }

    const data = await compatibleRequest('vector', normalized, { model: normalized.model, input: inputs }, keyOverride, signal);
    const rows = Array.isArray(data?.data) ? [...data.data].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)) : [];
    if (rows.length !== inputs.length) throw new Error('API 未返回有效向量');
    return rows.map(row => {
        const vector = row?.embedding;
        if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw new Error('API 未返回有效向量');
        return new Float32Array(vector);
    });
}

export async function embedText(config, text, keyOverride, signal) {
    const vectors = await embedTexts(config, [text], keyOverride, signal);
    return vectors ? vectors[0] : null;
}

export function detectProviderModelInfo(config = {}, ctx = {}) {
    try {
        const mode = config?.mode || 'tavern';
        if (mode === 'openai-compatible') {
            return {
                model: String(config?.model || '').trim(),
                maxContext: 0,
            };
        }
        if (mode === 'profile') {
            const profileId = String(config?.profileId || '').trim();
            const profiles = ctx?.extensionSettings?.connectionManager?.profiles;
            let found = null;
            if (Array.isArray(profiles)) {
                found = profiles.find(p => p && (p.id === profileId || p.name === profileId)) || null;
            } else if (profiles && typeof profiles === 'object') {
                found = profiles[profileId] || Object.values(profiles).find(p => p && (p.id === profileId || p.name === profileId)) || null;
            }
            const model = String(found?.model || found?.model_id || found?.api_model || '').trim();
            const rawCtx = Number(found?.max_context ?? found?.maxContext ?? found?.context_length ?? 0);
            return {
                model,
                maxContext: Number.isFinite(rawCtx) && rawCtx > 0 ? Math.floor(rawCtx) : 0,
            };
        }
        const ccs = ctx?.chatCompletionSettings || {};
        const source = String(ccs?.chat_completion_source || '').toLowerCase();
        const sourceModelMap = {
            openai: ccs?.openai_model,
            claude: ccs?.claude_model,
            makersuite: ccs?.google_model,
            vertexai: ccs?.vertexai_model,
            deepseek: ccs?.deepseek_model,
            openrouter: ccs?.openrouter_model,
            custom: ccs?.custom_model,
        };
        const model = String(
            sourceModelMap[source] ||
            ccs?.model ||
            ccs?.openai_model ||
            ccs?.claude_model ||
            ccs?.google_model ||
            ccs?.custom_model ||
            ctx?.model ||
            ''
        ).trim();
        let rawCtx = Number(ctx?.maxContext || 0);
        if (!(rawCtx > 0) && typeof ctx?.getMaxContextSize === 'function') {
            rawCtx = Number(ctx.getMaxContextSize() || 0);
        }
        if (!(rawCtx > 0)) {
            rawCtx = Number(ccs?.openai_max_context || 0);
        }
        return {
            model,
            maxContext: Number.isFinite(rawCtx) && rawCtx > 0 ? Math.floor(rawCtx) : 0,
        };
    } catch {
        return { model: '', maxContext: 0 };
    }
}

export async function testProviderApi(kind, config, ctx = {}, keyOverride) {
    const normalized = normalizeProviderConfig(kind, config);
    if (kind === 'summary') await generateSummary(normalized, { systemPrompt: 'Return only the supplied token.', prompt: 'SYNTHETIC_LOCAL_TEST', timeoutMs: 120000 }, ctx, keyOverride);
    else {
        const vector = await embedText(normalized, 'SYNTHETIC_LOCAL_TEST', keyOverride);
        if (!vector) throw new Error('向量 API 未启用');
        return '连接成功（向量维数 ' + vector.length + '）';
    }
    return '连接成功';
}
