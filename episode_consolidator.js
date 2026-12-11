import { generateSummary, buildBackfillSystemPrompt } from './provider_api.js';
import { extractLastJsonPayload } from './backfill.js';

const CONSOLIDATION_SYSTEM_PROMPT = [
    '你是一个严格忠实于原文事实的记忆整理助手。',
    '你的任务是将同一场景、同一知情组的多条细碎事实，合并蒸馏为 1 条 120~180 字的高密度大事件总览。',
    '必须保留时间、地点、在场人物、核心起因、关键转折与最终结果；严禁编造未出现的细节，严禁丢掉关键人物或地点。',
    '请仅输出一个合法的 JSON 对象，格式严格为：',
    '{ "summary": "120~180字大事件总览", "timeRange": "时间范围", "location": "核心地点", "keywords": ["关键词1", "关键词2"] }'
].join('\n');

function isRateLimitError(err) {
    const msg = String(err?.message || err || '');
    return err?.status === 429 || /\b429\b|rate\s*limit|too\s*many\s*requests|限流/i.test(msg);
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

async function requestWithBackoff(fn, signal, maxRetries = 3) {
    let attempt = 0;
    while (true) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        try {
            return await fn();
        } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') throw err;
            if (isRateLimitError(err) && attempt < maxRetries) {
                const delayMs = 1500 * Math.pow(2, attempt);
                attempt++;
                await sleepWithSignal(delayMs, signal);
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
    providerSettings = { mode: 'tavern' },
    ctx = {},
    onProgress = null,
    signal = null
} = {}) {
    if (!graph || typeof graph.findPendingConsolidationGroups !== 'function') {
        throw new Error('图谱实例不支持大事件合并');
    }

    const groups = graph.findPendingConsolidationGroups({ visibleFullFloors, currentMsgId });
    if (!groups.length) {
        return { totalGroups: 0, consolidatedCount: 0, foldedFactsCount: 0, skippedCount: 0, errors: [] };
    }

    let consolidatedCount = 0;
    let foldedFactsCount = 0;
    let skippedCount = 0;
    const errors = [];
    const createdEpisodes = [];

    for (let i = 0; i < groups.length; i++) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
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
            const rawText = await requestWithBackoff(
                () => generateSummary(providerSettings, {
                    systemPrompt,
                    prompt,
                    responseLength: 600,
                    timeoutMs: 60000,
                    signal
                }, ctx),
                signal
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
