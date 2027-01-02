import { generateSummary, buildBackfillSystemPrompt, supportsHaroMemoryTakeover } from './provider_api.js';
import { extractLastJsonPayload } from './backfill.js';

const CONSOLIDATION_SYSTEM_PROMPT = [
    '你是一个严格忠实于原文事实的记忆整理助手。',
    '你的任务是将同一场景、同一知情组的多条细碎事实，合并蒸馏为 1 条 120~180 字的高密度大事件总览。',
    '必须保留时间、地点、在场人物、核心起因、关键转折与最终结果；严禁编造未出现的细节，严禁丢掉关键人物或地点。',
    '如果合并源事实中包含双方约定的专属称呼、爱称、改口称谓、私下/公开称呼规矩或暗号约定，合并摘要必须原词保留具体称呼及使用场合，严禁概括抹除。',
    '请仅输出一个合法的 JSON 对象，格式严格为：',
    '{ "summary": "120~180字大事件总览", "timeRange": "时间范围", "location": "核心地点", "keywords": ["关键词1", "关键词2"] }'
].join('\n');

function isRateLimitError(err) {
    const msg = String(err?.message || err || '');
    return err?.status === 429 || /\b429\b|rate\s*limit|too\s*many\s*requests|限流/i.test(msg);
}

function isEmptyOutputError(err) {
    if (err?.code === 'EMPTY_OUTPUT') return true;
    const text = `${err?.message || ''} ${err?.rawMessage || ''}`;
    return /no message generated|candidate\s+text\s+empty|empty\s+candidate|no\s+candidates?|未返回文本|未生成文本|返回为空/i.test(text);
}

function isTransientGatewayError(err) {
    if ([502, 503, 504].includes(Number(err?.status))) return true;
    const text = `${err?.message || ''} ${err?.rawMessage || ''}`;
    return /\b(502|503|504)\b|bad gateway|service unavailable|gateway time-?out/i.test(text);
}

function isToolCallDiscardError(err) {
    if (Number(err?.status) === 502) return true;
    const text = `${err?.message || ''} ${err?.rawMessage || ''}`;
    return /\b502\b|bad gateway|没有工具调用|无工具调用|no tool[_\s-]?call|tool_choice|tool_calls|function[\s_-]?call|thought[_\s-]?signature|upstream_error|流式传输状态异常/i.test(text);
}

function isNonRetryableError(err, signal) {
    if (signal?.aborted || err?.name === 'AbortError') return true;
    if ([400, 401, 403].includes(Number(err?.status))) return true;
    if (err?.code === 'MODEL_REFUSAL') return true;
    const text = `${err?.message || ''} ${err?.rawMessage || ''}`;
    return /\bHTTP\s*(400|401|403)\b|MODEL_REFUSAL/i.test(text);
}

function sleepWithSignal(ms, signal) {
    if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

export async function requestWithBackoff(fn, {
    signal = null,
    maxRetries = 3,
    supportsKernelFallback = false,
    initialBypassTransAmFetch = true,
    supportsTakeover502Fallback = false,
    baseDelayMs = 1500,
    emptyDelayMs = 300,
    gatewayDelayMs = 500,
    delayFn = null,
    onRateLimit = null
} = {}) {
    let rateLimitAttempt = 0;
    let extraRecoveryAttempt = 0;
    const maxExtraRecovery = 2;
    let bypassTransAmFetch = Boolean(initialBypassTransAmFetch);
    let triedKernelFallback = false;
    let justSwitchedToKernel = false;
    const wait = typeof delayFn === 'function'
        ? async (ms) => {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            await delayFn(ms);
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        }
        : (ms) => sleepWithSignal(ms, signal);

    while (true) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        try {
            return await fn({ bypassTransAmFetch });
        } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') throw err;

            if (!bypassTransAmFetch && supportsTakeover502Fallback && isToolCallDiscardError(err) && extraRecoveryAttempt < maxExtraRecovery) {
                extraRecoveryAttempt++;
                bypassTransAmFetch = true;
                justSwitchedToKernel = false;
                await wait(gatewayDelayMs);
                continue;
            }

            if (isNonRetryableError(err, signal)) throw err;

            if (isRateLimitError(err)) {
                try { onRateLimit?.(err); } catch { /* ignore */ }
                if (rateLimitAttempt < maxRetries) {
                    const rawDelay = Number.isFinite(err?.retryAfterMs) && err.retryAfterMs >= 0
                        ? err.retryAfterMs
                        : (baseDelayMs * Math.pow(2, rateLimitAttempt));
                    const delayMs = Math.min(60000, Math.max(0, rawDelay));
                    rateLimitAttempt++;
                    justSwitchedToKernel = false;
                    await wait(delayMs);
                    continue;
                }
            }

            if (isEmptyOutputError(err)) {
                if (supportsKernelFallback && !triedKernelFallback) {
                    triedKernelFallback = true;
                    bypassTransAmFetch = false;
                    justSwitchedToKernel = true;
                    extraRecoveryAttempt++;
                    await wait(emptyDelayMs);
                    continue;
                }
                if (extraRecoveryAttempt < maxExtraRecovery) {
                    extraRecoveryAttempt++;
                    justSwitchedToKernel = false;
                    await wait(emptyDelayMs);
                    continue;
                }
                throw err;
            }

            if (isTransientGatewayError(err) && extraRecoveryAttempt < maxExtraRecovery) {
                extraRecoveryAttempt++;
                if (justSwitchedToKernel) {
                    bypassTransAmFetch = true;
                    justSwitchedToKernel = false;
                    extraRecoveryAttempt = maxExtraRecovery;
                }
                await wait(gatewayDelayMs);
                continue;
            }

            throw err;
        }
    }
}

export async function runBatchEpisodeConsolidation({
    graph,
    visibleFullFloors = null,
    currentMsgId = Infinity,
    includeCooldown = false,
    providerSettings = { mode: 'tavern' },
    ctx = {},
    onProgress = null,
    onRpmWait = null,
    signal = null,
    timeoutMs = 600000,
    rateLimitPaceMs = 1200,
    delayFn = null,
    retryOptions = {}
} = {}) {
    if (!graph || typeof graph.findPendingConsolidationGroups !== 'function') {
        throw new Error('图谱实例不支持大事件合并');
    }

    const groups = graph.findPendingConsolidationGroups({ visibleFullFloors, currentMsgId, includeCooldown });
    if (!groups.length) {
        return { totalGroups: 0, consolidatedCount: 0, foldedFactsCount: 0, skippedCount: 0, errors: [] };
    }

    let consolidatedCount = 0;
    let foldedFactsCount = 0;
    let skippedCount = 0;
    const errors = [];
    const createdEpisodes = [];
    let rateLimitSeen = false;
    const paceWait = typeof delayFn === 'function'
        ? async (ms) => {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            await delayFn(ms);
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        }
        : (ms) => sleepWithSignal(ms, signal);

    for (let i = 0; i < groups.length; i++) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (i > 0 && rateLimitSeen && rateLimitPaceMs > 0) {
            await paceWait(rateLimitPaceMs);
        }
        const group = groups[i];
        onProgress?.({
            current: i + 1,
            total: groups.length,
            group,
            consolidatedCount,
            foldedFactsCount
        });

        const factLines = group.facts.map(f =>
            `- [id=${f.shortId || f.id} | 第${f.messageId}楼 | ${f.timestamp || ''}] ${f.content}`
        ).join('\n');

        const prompt = [
            `知情角色：${group.knowers.join('、')}`,
            `建议时间范围：${group.timeRangeLabel || ''}`,
            `核心地点：${group.location || '未标明'}`,
            `楼层区间：第${group.floorRange[0]}~${group.floorRange[1]}楼`,
            '待合并事实列表：',
            factLines,
            '',
            '请输出严格 JSON：'
        ].join('\n');

        try {
            const systemPrompt = typeof buildBackfillSystemPrompt === 'function'
                ? buildBackfillSystemPrompt(CONSOLIDATION_SYSTEM_PROMPT, {
                    mode: providerSettings?.mode,
                    customSystemPrefix: providerSettings?.customSystemPrefix
                })
                : CONSOLIDATION_SYSTEM_PROMPT;
            const mode = providerSettings?.mode || 'tavern';
            const takeoverSupported = typeof supportsHaroMemoryTakeover === 'function' && supportsHaroMemoryTakeover(ctx?.env || globalThis);
            const supportsKernelFallback = !takeoverSupported && (mode === 'tavern' || mode === 'profile');
            const effectiveOnRpmWait = typeof onRpmWait === 'function'
                ? onRpmWait
                : (typeof onProgress === 'function'
                    ? (waitInfo) => {
                        const waitSec = Math.max(1, Math.ceil((waitInfo?.waitMs || 0) / 1000));
                        onProgress({
                            current: i + 1,
                            total: groups.length,
                            group,
                            consolidatedCount,
                            foldedFactsCount,
                            rpmWait: waitInfo,
                            statusText: `⏳ RPM 防封号限速，等待 ${waitSec}s…`
                        });
                    }
                    : null);
            const rawText = await requestWithBackoff(
                ({ bypassTransAmFetch }) => generateSummary(providerSettings, {
                    systemPrompt,
                    prompt,
                    timeoutMs,
                    signal,
                    bypassTransAmFetch,
                    op: 'consolidation',
                    ...(effectiveOnRpmWait ? { onRpmWait: effectiveOnRpmWait } : {})
                }, ctx),
                {
                    signal,
                    supportsKernelFallback,
                    initialBypassTransAmFetch: !takeoverSupported,
                    supportsTakeover502Fallback: takeoverSupported,
                    ...(delayFn ? { delayFn } : {}),
                    onRateLimit: () => { rateLimitSeen = true; },
                    ...retryOptions
                }
            );
            const parsed = extractLastJsonPayload(rawText);
            if (!parsed || typeof parsed !== 'object' || typeof parsed.summary !== 'string') {
                skippedCount++;
                errors.push(`分组 ${group.floorRange[0]}~${group.floorRange[1]} 返回 JSON 缺少 summary`);
                continue;
            }
            const ep = graph.applyEpisodeConsolidation({
                childIds: group.facts.map(f => f.id),
                summary: parsed.summary,
                timeRange: typeof parsed.timeRange === 'string' && parsed.timeRange.trim() ? parsed.timeRange.trim() : group.timeRangeLabel,
                location: typeof parsed.location === 'string' && parsed.location.trim() ? parsed.location.trim() : group.location,
                keywords: Array.isArray(parsed.keywords) ? parsed.keywords : [],
                createdAtMsgId: Number.isFinite(currentMsgId) ? currentMsgId : null
            });
            if (ep) {
                consolidatedCount++;
                foldedFactsCount += ep.childFactIds?.length || 0;
                createdEpisodes.push(ep);
            } else {
                skippedCount++;
            }
        } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted) throw err;
            skippedCount++;
            errors.push(`分组 ${group.floorRange[0]}~${group.floorRange[1]} 整理失败：${err?.message || String(err)}`);
        }
    }

    if (createdEpisodes.length > 0 && graph.embedder?.enabled !== false && typeof graph.embedder?.embedText === 'function') {
        for (const ep of createdEpisodes) {
            if (signal?.aborted) break;
            if (ep.embedding) continue;
            try {
                const vec = await graph.embedder.embedText(ep.content);
                if (vec && graph.facts.has(ep.id)) {
                    ep.embedding = new Float32Array(vec);
                    ep.embeddingSpace = graph.embedder?.spaceId ?? null;
                }
            } catch {
                // 单条向量补齐失败静默降级，不中断批量合并
            }
        }
    }

    return {
        totalGroups: groups.length,
        consolidatedCount,
        foldedFactsCount,
        skippedCount,
        errors
    };
}
