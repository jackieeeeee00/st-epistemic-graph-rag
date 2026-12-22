import assert from 'node:assert/strict';
import { EmbeddingService, isRateLimitError } from '../embedding_service.js';
import { requestWithBackoff, runBatchEpisodeConsolidation } from '../episode_consolidator.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

const VEC_CFG = {
    mode: 'openai-compatible',
    baseUrl: 'https://mock-vector.local/v1',
    model: 'text-embedding-3-small',
};

function makeFakeVec(seed) {
    return new Float32Array([seed, seed + 0.1, seed + 0.2]);
}

function make429Error(message = 'API 请求失败 (HTTP 429)', extra = {}) {
    const err = new Error(message);
    err.status = extra.status ?? 429;
    if (extra.code !== undefined) err.code = extra.code;
    if (extra.retryAfterMs !== undefined) err.retryAfterMs = extra.retryAfterMs;
    return err;
}

function makeTexts(count, prefix = 'fact') {
    return Array.from({ length: count }, (_, i) => `${prefix}_${i}`);
}

async function runTests() {
    console.log('=== Running Issue #13 Rate Limit & Anti-Avalanche Verification Tests ===');

    // 0. isRateLimitError 识别覆盖
    {
        assert.equal(isRateLimitError({ status: 429 }), true);
        assert.equal(isRateLimitError({ code: 'RATE_LIMITED' }), true);
        assert.equal(isRateLimitError(new Error('HTTP 429 Too Many Requests')), true);
        assert.equal(isRateLimitError(new Error('rate-limit exceeded')), true);
        assert.equal(isRateLimitError(new Error('rate limit reached')), true);
        assert.equal(isRateLimitError(new Error('触发限流')), true);
        assert.equal(isRateLimitError({ status: 400, message: 'Bad Request' }), false);
        assert.equal(isRateLimitError({ status: 401, message: 'Unauthorized' }), false);
        assert.equal(isRateLimitError(null), false);
        console.log('[PASS] 0. isRateLimitError detection variants');
    }

    // 1. 防雪崩核心 + 重试恢复：12 条一批第 1/2 次 429（retryAfterMs: 2500），第 3 次成功
    {
        const calls = [];
        const delays = [];
        const svc = new EmbeddingService({
            config: VEC_CFG,
            delayFn: async (ms) => { delays.push(ms); },
            requestEmbeddings: async (_cfg, inputs) => {
                calls.push(inputs.length);
                if (calls.length <= 2) {
                    throw make429Error('HTTP 429 Too Many Requests', { retryAfterMs: 2500 });
                }
                return inputs.map((_, i) => makeFakeVec(i + 1));
            },
        });

        const texts = makeTexts(12, 'recover');
        const vecs = await svc.embedTexts(texts, { batchSize: 12 });

        assert.deepEqual(calls, [12, 12, 12], '必须整批重试 3 次，严禁拆成 12 次单条请求');
        assert.ok(calls.length <= 4, `总请求数必须 <= 4，实际为 ${calls.length}`);
        assert.deepEqual(delays, [2500, 2500], '必须准确遵循 err.retryAfterMs = 2500ms');
        assert.equal(vecs.length, 12);
        assert.ok(vecs.every(v => v instanceof Float32Array && v.length === 3), '应正常返回全部 12 条向量');
        console.log('[PASS] 1. Batch 429 retry recovery respects retryAfterMs=2500 and never degrades to per-item storm');
    }

    // 2. 重试耗尽安全跳过 + 多 chunk 触发过 429 后插入节流间隔 + 绝不拆单条轰炸
    {
        const calls = [];
        const delays = [];
        const svc = new EmbeddingService({
            config: VEC_CFG,
            retryBaseDelayMs: 1500,
            maxRateLimitRetries: 3,
            rateLimitPaceMs: 1200,
            delayFn: async (ms) => { delays.push(ms); },
            requestEmbeddings: async (_cfg, inputs) => {
                calls.push({ size: inputs.length, first: inputs[0] });
                // 第 1 批持续 429 耗尽重试；第 2 批成功
                if (inputs[0].startsWith('chunkA_')) {
                    throw make429Error('HTTP 429 Too Many Requests');
                }
                return inputs.map((_, i) => makeFakeVec(i + 10));
            },
        });

        const texts = [...makeTexts(12, 'chunkA'), ...makeTexts(4, 'chunkB')];
        const vecs = await svc.embedTexts(texts, { batchSize: 12 });

        assert.deepEqual(
            calls.map(c => c.size),
            [12, 12, 12, 12, 4],
            '第 1 批最多重试 3 次（共 4 次请求）后放弃，绝不拆成逐条请求，第 2 批正常整批发送'
        );
        // 第 1 批指数退避: 1500, 3000, 6000；进入第 2 批前节流: 1200
        assert.deepEqual(delays, [1500, 3000, 6000, 1200], '应记录指数退避与 chunk 间节流间隔');
        assert.ok(vecs.slice(0, 12).every(v => v === null), '重试耗尽批次应安全返回 null，不崩主流程');
        assert.ok(vecs.slice(12).every(v => v instanceof Float32Array), '后续批次应正常返回向量');
        console.log('[PASS] 2. Exhausted 429 batch safely skips (null), no single-item storm, paces subsequent chunks');
    }

    // 3. 单批非 429 严格模式 & 全耗尽不抛异常（strict: false） & retryAfterMs 上限 60000ms
    {
        const calls = [];
        const delays = [];
        const svc = new EmbeddingService({
            config: VEC_CFG,
            maxRateLimitRetries: 3,
            delayFn: async (ms) => { delays.push(ms); },
            requestEmbeddings: async (_cfg, inputs) => {
                calls.push(inputs.length);
                throw make429Error('HTTP 429', { retryAfterMs: 999999 });
            },
        });
        const vecs = await svc.embedTexts(makeTexts(12, 'cap'), { batchSize: 12 });
        assert.deepEqual(calls, [12, 12, 12, 12]);
        assert.deepEqual(delays, [60000, 60000, 60000], 'retryAfterMs 应被安全限制在 60000ms 以内');
        assert.ok(vecs.every(v => v === null));

        // strict: true 时耗尽重试应抛出格式化错误（且仍不拆单条）
        calls.length = 0;
        delays.length = 0;
        await assert.rejects(
            () => svc.embedTexts(makeTexts(12, 'strict'), { batchSize: 12, strict: true }),
            /向量请求失败/
        );
        assert.deepEqual(calls, [12, 12, 12, 12]);
        console.log('[PASS] 3. retryAfterMs capped at 60000ms and strict mode throws without per-item storm');
    }

    // 4. 非 429 单批错误（400）保留逐条降级；但逐条降级中一旦遇 429 立即中止轰炸
    {
        const calls = [];
        const delays = [];
        const svc = new EmbeddingService({
            config: VEC_CFG,
            retryBaseDelayMs: 100,
            maxRateLimitRetries: 2,
            delayFn: async (ms) => { delays.push(ms); },
            requestEmbeddings: async (_cfg, inputs) => {
                calls.push(inputs.length);
                if (inputs.length > 1) {
                    const err = new Error('API 请求失败 (HTTP 400): batch not supported');
                    err.status = 400;
                    throw err;
                }
                return [makeFakeVec(Number(inputs[0].split('_')[1]) + 1)];
            },
        });

        const vecs = await svc.embedTexts(makeTexts(4, 'b400'), { batchSize: 4 });
        assert.deepEqual(calls, [4, 1, 1, 1, 1], '普通 400 错误应保留逐条降级能力');
        assert.equal(delays.length, 0, '非 429 错误不应触发限流退避等待');
        assert.ok(vecs.every(v => v instanceof Float32Array));

        // 逐条降级中第 2 条遇到持续 429 -> 立即停止后续第 3、4 条轰炸
        const callsMid = [];
        const delaysMid = [];
        const svcMid = new EmbeddingService({
            config: VEC_CFG,
            retryBaseDelayMs: 100,
            maxRateLimitRetries: 1,
            delayFn: async (ms) => { delaysMid.push(ms); },
            requestEmbeddings: async (_cfg, inputs) => {
                callsMid.push({ size: inputs.length, first: inputs[0] });
                if (inputs.length > 1) {
                    const err = new Error('API 请求失败 (HTTP 400): bad batch');
                    err.status = 400;
                    throw err;
                }
                if (inputs[0] === 'mid_1') {
                    throw make429Error('HTTP 429 Too Many Requests', { retryAfterMs: 300 });
                }
                return [makeFakeVec(1)];
            },
        });
        const vecsMid = await svcMid.embedTexts(makeTexts(4, 'mid'), { batchSize: 4 });
        assert.deepEqual(
            callsMid.map(c => c.first),
            ['mid_0', 'mid_0', 'mid_1', 'mid_1'],
            '逐条降级遇持续 429 必须在重试耗尽后立即 break，绝不继续轰炸 mid_2/mid_3'
        );
        assert.deepEqual(delaysMid, [300]);
        assert.ok(vecsMid[0] instanceof Float32Array);
        assert.equal(vecsMid[1], null);
        assert.equal(vecsMid[2], null);
        assert.equal(vecsMid[3], null);
        console.log('[PASS] 4. Non-429 HTTP 400 keeps single-item fallback; mid-loop 429 aborts remaining items');
    }

    // 5. embedText 单条接口遇 429 同样走退避重试并尊重 retryAfterMs
    {
        let attempts = 0;
        const delays = [];
        const svc = new EmbeddingService({
            config: VEC_CFG,
            delayFn: async (ms) => { delays.push(ms); },
            requestEmbeddings: async (_cfg, inputs) => {
                attempts++;
                if (attempts === 1) throw make429Error('HTTP 429', { retryAfterMs: 1800 });
                return [makeFakeVec(7)];
            },
        });
        const vec = await svc.embedText('single query');
        assert.equal(attempts, 2);
        assert.deepEqual(delays, [1800]);
        assert.ok(vec instanceof Float32Array);
        console.log('[PASS] 5. embedText retries on 429 with retryAfterMs=1800');
    }

    // 6. 端到端 provider_api.js parseRetryAfterMs -> EmbeddingService（Mock fetch 返回 HTTP 429 + Retry-After: 3）
    {
        const origFetch = globalThis.fetch;
        const delays = [];
        let fetchCount = 0;
        globalThis.fetch = async () => {
            fetchCount++;
            if (fetchCount === 1) {
                return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
                    status: 429,
                    headers: { 'Content-Type': 'application/json', 'Retry-After': '3' },
                });
            }
            return new Response(JSON.stringify({
                data: Array.from({ length: 12 }, (_, index) => ({ index, embedding: [index + 1, 0.5] })),
            }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        };
        try {
            const svc = new EmbeddingService({
                config: VEC_CFG,
                delayFn: async (ms) => { delays.push(ms); },
            });
            const vecs = await svc.embedTexts(makeTexts(12, 'e2e'), { batchSize: 12 });
            assert.equal(fetchCount, 2, '端到端仅应发送 2 次批量请求');
            assert.deepEqual(delays, [3000], '应从 Retry-After: 3 解析并等待 3000ms');
            assert.equal(vecs.length, 12);
            assert.ok(vecs.every(v => v instanceof Float32Array));
        } finally {
            globalThis.fetch = origFetch;
        }
        console.log('[PASS] 6. End-to-end provider_api Retry-After header -> EmbeddingService 3000ms wait');
    }

    // 7. episode_consolidator.js: requestWithBackoff 尊重 retryAfterMs=4200 & 上限 60000 & 指数退避回退
    {
        const delays = [];
        let calls = 0;
        const res = await requestWithBackoff(async () => {
            calls++;
            if (calls === 1) throw make429Error('HTTP 429 Too Many Requests', { retryAfterMs: 4200 });
            return 'ok';
        }, {
            baseDelayMs: 1500,
            delayFn: async (ms) => { delays.push(ms); },
        });
        assert.equal(res, 'ok');
        assert.equal(calls, 2);
        assert.deepEqual(delays, [4200], 'requestWithBackoff 必须尊重 retryAfterMs=4200 而非忽略它');

        // 无 retryAfterMs 回退指数退避；超限 120000 截断为 60000
        const delays2 = [];
        let calls2 = 0;
        await requestWithBackoff(async () => {
            calls2++;
            if (calls2 === 1) throw make429Error('HTTP 429');
            if (calls2 === 2) throw make429Error('HTTP 429', { retryAfterMs: 120000 });
            return 'done';
        }, {
            baseDelayMs: 1000,
            delayFn: async (ms) => { delays2.push(ms); },
        });
        assert.deepEqual(delays2, [1000, 60000]);
        console.log('[PASS] 7. episode_consolidator requestWithBackoff honors retryAfterMs=4200, backoff fallback, and 60000ms cap');
    }

    // 8. episode_consolidator.js: runBatchEpisodeConsolidation 组间节流间隔
    {
        const buildTwoGroupGraph = async () => {
            const g = new LongTermEpistemicGraph({ enabled: false });
            await g.ingestEvent({
                event: { id: 'ev_g1', messageId: 1, timestamp: '第1天', location: '港口', participants: ['甲'] },
                facts: [
                    { id: 'g1_1', content: '甲在港口检查货箱。', entities: ['甲'] },
                    { id: 'g1_2', content: '甲核对清单。', entities: ['甲'] },
                    { id: 'g1_3', content: '甲登记时间。', entities: ['甲'] },
                    { id: 'g1_4', content: '甲锁上仓库门。', entities: ['甲'] },
                ],
                epistemicGrants: ['g1_1', 'g1_2', 'g1_3', 'g1_4'].map(fid => ({ npcId: '甲', factId: fid, sourceType: 'ACTOR' })),
            });
            await g.ingestEvent({
                event: { id: 'ev_g2', messageId: 5, timestamp: '第2天', location: '酒馆', participants: ['乙'] },
                facts: [
                    { id: 'g2_1', content: '乙在酒馆点酒。', entities: ['乙'] },
                    { id: 'g2_2', content: '乙询问航线。', entities: ['乙'] },
                    { id: 'g2_3', content: '乙收到航图。', entities: ['乙'] },
                    { id: 'g2_4', content: '乙离开酒馆。', entities: ['乙'] },
                ],
                epistemicGrants: ['g2_1', 'g2_2', 'g2_3', 'g2_4'].map(fid => ({ npcId: '乙', factId: fid, sourceType: 'ACTOR' })),
            });
            return g;
        };

        // 8a. 未触发 429 时，组间不应额外等待
        {
            const g = await buildTwoGroupGraph();
            const delays = [];
            const res = await runBatchEpisodeConsolidation({
                graph: g,
                currentMsgId: 20,
                providerSettings: { mode: 'tavern' },
                rateLimitPaceMs: 1200,
                delayFn: async (ms) => { delays.push(ms); },
                ctx: {
                    generateRaw: async () => JSON.stringify({
                        summary: '角色完成了一系列连续行动。',
                        timeRange: '第1天',
                        location: '港口',
                        keywords: ['行动'],
                    }),
                },
            });
            assert.equal(res.consolidatedCount, 2);
            assert.deepEqual(delays, [], '未触发 429 时不应插入额外等待');
        }

        // 8b. 第 1 组触发 429（retryAfterMs: 4200）后，进入第 2 组前应插入 1200ms 温和节流
        {
            const g = await buildTwoGroupGraph();
            const delays = [];
            let calls = 0;
            const res = await runBatchEpisodeConsolidation({
                graph: g,
                currentMsgId: 20,
                providerSettings: { mode: 'tavern' },
                rateLimitPaceMs: 1200,
                delayFn: async (ms) => { delays.push(ms); },
                ctx: {
                    generateRaw: async () => {
                        calls++;
                        if (calls === 1) {
                            throw make429Error('HTTP 429 Too Many Requests', { retryAfterMs: 4200 });
                        }
                        return JSON.stringify({
                            summary: '角色完成了一系列连续行动。',
                            timeRange: '第1天',
                            location: '港口',
                            keywords: ['行动'],
                        });
                    },
                },
            });
            assert.equal(res.consolidatedCount, 2);
            assert.equal(calls, 3);
            assert.deepEqual(delays, [4200, 1200], '应先等待 retryAfterMs=4200，再在进入第 2 组前等待 rateLimitPaceMs=1200');
        }
        console.log('[PASS] 8. runBatchEpisodeConsolidation paces between groups only after encountering 429');
    }

    console.log('=== verify_issue_13_rate_limit: ALL PASSED ===');
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
