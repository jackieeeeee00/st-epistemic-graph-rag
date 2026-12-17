import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as providerApi from '../provider_api.js';
import * as worldbookSeed from '../worldbook_seed.js';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const indexSrc = readFileSync(join(__dirname, '../index.js'), 'utf-8');

// ============================================================================
// 1. provider_api.js: EMPTY_OUTPUT, TIMEOUT, rawMessage summary, non-JSON preview
// ============================================================================
{
    // 1a. EMPTY_OUTPUT for tavern & profile (blank return + "No message generated" thrown)
    await assert.rejects(
        () => providerApi.generateSummary({ mode: 'tavern' }, { prompt: 'u' }, { generateRaw: async () => '   ' }),
        err => err.code === 'EMPTY_OUTPUT'
    );
    await assert.rejects(
        () => providerApi.generateSummary({ mode: 'tavern' }, { prompt: 'u' }, {
            generateRaw: async () => { throw new Error('No message generated'); }
        }),
        err => err.code === 'EMPTY_OUTPUT' &&
            err.message.includes('酒馆主接口未生成文本') &&
            err.message.includes('No message generated') &&
            err.rawMessage === 'No message generated'
    );
    await assert.rejects(
        () => providerApi.generateSummary({ mode: 'profile', profileId: 'p1' }, { prompt: 'u' }, {
            ConnectionManagerRequestService: { sendRequest: async () => ({ content: '' }) }
        }),
        err => err.code === 'EMPTY_OUTPUT'
    );
    await assert.rejects(
        () => providerApi.generateSummary({ mode: 'profile', profileId: 'p1' }, { prompt: 'u' }, {
            ConnectionManagerRequestService: {
                sendRequest: async () => { throw new Error('No message generated'); }
            }
        }),
        err => err.code === 'EMPTY_OUTPUT' &&
            err.message.includes('连接档未生成文本') &&
            err.message.includes('No message generated')
    );
    await assert.rejects(
        () => providerApi.generateSummary({ mode: 'tavern' }, { prompt: 'u' }, {
            generateRaw: async () => { throw new Error('Google AI Studio Candidate text empty'); }
        }),
        err => err.code === 'EMPTY_OUTPUT' &&
            err.message.includes('酒馆主接口未生成文本') &&
            err.rawMessage === 'Google AI Studio Candidate text empty'
    );
    await assert.rejects(
        () => providerApi.generateSummary({ mode: 'profile', profileId: 'p1' }, { prompt: 'u' }, {
            ConnectionManagerRequestService: {
                sendRequest: async () => { throw new Error('Google AI Studio Candidate text empty'); }
            }
        }),
        err => err.code === 'EMPTY_OUTPUT' &&
            err.message.includes('连接档未生成文本') &&
            err.rawMessage === 'Google AI Studio Candidate text empty'
    );

    // 1b. TIMEOUT code for tavern
    await assert.rejects(
        () => providerApi.generateSummary({ mode: 'tavern' }, { prompt: 'u', timeoutMs: 20 }, {
            generateRaw: () => new Promise(r => setTimeout(r, 120))
        }),
        err => err.code === 'TIMEOUT'
    );

    // 1c. Local HTTP server for OpenAI & Google error summary, EMPTY_OUTPUT, TIMEOUT, non-JSON preview
    const longErrMsg = 'upstream_detail_' + 'x'.repeat(240) + '\nline2';
    const htmlPage = '<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head><body>Cloudflare blocked request</body></html>' + 'z'.repeat(100);
    const server = createServer((req, res) => {
        if (req.url === '/v1/chat/completions') {
            if (req.headers['x-case'] === 'empty') {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ choices: [{ message: { content: '   ' } }] }));
                return;
            }
            if (req.headers['x-case'] === 'slow') {
                setTimeout(() => { if (!res.writableEnded) res.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] })); }, 120);
                return;
            }
            if (req.headers['x-case'] === 'http400') {
                res.statusCode = 400;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ error: { code: 'BAD_PARAM', message: longErrMsg } }));
                return;
            }
            if (req.headers['x-case'] === 'html200') {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/html');
                res.end(htmlPage);
                return;
            }
        }
        if (req.url.startsWith('/v1beta/models/')) {
            if (req.headers['x-case'] === 'gempty') {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [] } }] }));
                return;
            }
            if (req.headers['x-case'] === 'ghtml200') {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/html');
                res.end(htmlPage);
                return;
            }
        }
        res.statusCode = 404;
        res.end('{}');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const origFetch = globalThis.fetch;
    try {
        const callWithHeader = (headerVal, opts = {}, apiFormat = 'openai') => {
            globalThis.fetch = (url, init = {}) => origFetch(url, {
                ...init,
                headers: { ...(init.headers || {}), 'x-case': headerVal }
            });
            const cfg = apiFormat === 'google'
                ? { mode: 'openai-compatible', baseUrl: `${baseUrl}/v1beta`, apiFormat: 'google', model: 'gemini-2.5-flash' }
                : { mode: 'openai-compatible', baseUrl, model: 'test-model' };
            return providerApi.generateSummary(cfg, { prompt: 'test', ...opts }, {}, 'k');
        };

        await assert.rejects(() => callWithHeader('empty'), err => err.code === 'EMPTY_OUTPUT');
        await assert.rejects(() => callWithHeader('gempty', {}, 'google'), err => err.code === 'EMPTY_OUTPUT');
        await assert.rejects(() => callWithHeader('slow', { timeoutMs: 20 }), err => err.code === 'TIMEOUT');
        await assert.rejects(
            () => callWithHeader('http400'),
            err => err.status === 400 &&
                typeof err.rawMessage === 'string' &&
                err.message.includes('HTTP 400 BAD_PARAM') &&
                err.message.includes('upstream_detail_') &&
                !err.message.includes('\n') &&
                err.message.length < 230
        );
        await assert.rejects(
            () => callWithHeader('html200'),
            err => err.message.includes('无效 JSON') &&
                err.message.includes('<!DOCTYPE html>') &&
                err.message.includes('502 Bad Gateway') &&
                !err.message.includes('\n')
        );
        await assert.rejects(
            () => callWithHeader('ghtml200', {}, 'google'),
            err => err.message.includes('无效 JSON') && err.message.includes('<!DOCTYPE html>')
        );
    } finally {
        globalThis.fetch = origFetch;
        await new Promise(r => setTimeout(r, 150));
        server.close();
    }
}

// ============================================================================
// 2. backfill.js: JSON tolerance, Markdown quote, budget cap, Issue #11 rules
// ============================================================================
{
    const batch2 = [
        { key: 'k0', stamp: 's0', refs: [[0, 's0']], text: '林岚在*档案室*打开了**铁盒**，拿走了`铜钥匙`。' },
        { key: 'k1', stamp: 's1', refs: [[1, 's1']], text: '沈墨在走廊里低声说道：「今晚九点在钟楼见面。」' },
    ];

    // 2a. Missing grants/participants, "SOURCE 0"/"楼层1", results wrapper, numeric f.id & g.factId, Markdown quote
    const tolerantPayload = JSON.stringify({
        results: [
            {
                source: 'SOURCE 0',
                storyTime: '第1天·夜',
                facts: [{ id: 1, content: '林岚在档案室拿走了铜钥匙。', quote: '林岚在档案室打开了铁盒，拿走了铜钥匙。' }],
                // participants & grants omitted on purpose
            },
            {
                source: '楼层1',
                storyTime: '第1天·夜',
                participants: ['沈墨'],
                facts: [{ id: 2, content: '沈墨约定今晚九点在钟楼见面。', quote: '沈墨在走廊里低声说道：「今晚九点在钟楼见面。」' }],
                grants: [{ npcId: '沈墨', factId: 2, sourceType: 'ACTOR', quote: '沈墨在走廊里低声说道：「今晚九点在钟楼见面。」' }],
            }
        ]
    });
    const decodedTol = backfill.decodeBatch(tolerantPayload, batch2);
    assert.equal(decodedTol.length, 2);
    assert.equal(decodedTol[0].facts.length, 1);
    assert.equal(decodedTol[0].epistemicGrants.length, 0);
    assert.equal(decodedTol[1].facts.length, 1);
    assert.equal(decodedTol[1].epistemicGrants.length, 1);

    // 2b. events wrapper key + prefix example small JSON skipped in favor of items/events block
    const prefixedPayload = `Thinking example: {"example": true, "id": 0}\n\n\`\`\`json\n{"events":[{"source":"#0","storyTime":"第1天·夜","facts":[{"id":"f0","content":"林岚拿走铜钥匙。","quote":"拿走了铜钥匙"}],"participants":["林岚"],"grants":[{"npcId":"林岚","factId":"f0","sourceType":"ACTOR","quote":"林岚在档案室打开了铁盒，拿走了铜钥匙"}]}]}\n\`\`\``;
    const decodedPref = backfill.decodeBatch(prefixedPayload, [batch2[0]]);
    assert.equal(decodedPref.length, 1);
    assert.equal(decodedPref[0].facts.length, 1);

    // 2c. Unclosed ```json fence & truncated JSON salvage rescues completed items
    const truncatedUnclosed = '```json\n{"items":[{"source":0,"storyTime":"第1天·夜","facts":[{"id":"a","content":"林岚打开了铁盒。","quote":"林岚在档案室打开了铁盒"}],"participants":["林岚"],"grants":[]},{"source":1,"storyTime":"第1天·夜","facts":[{"id":"b","content":"截断未完';
    const decodedTrunc = backfill.decodeBatch(truncatedUnclosed, batch2);
    assert.equal(decodedTrunc.length, 1);
    assert.equal(decodedTrunc[0].event.id, 'k0');
    assert.equal(decodedTrunc[0].facts.length, 1);

    // 2d. resolveBackfillBudget auto mode maxCount capped at 24
    const autoBudget = backfill.resolveBackfillBudget({ model: 'gemini-3-pro' });
    assert.equal(autoBudget.maxCount, 24);

    // 2e. Issue #11 rules present in both extractionRules & GRAPH_RULES_TEXT
    assert.match(backfill.extractionRules, /isSecret/i);
    assert.match(backfill.extractionRules, /Location/i);
    assert.match(indexSrc, /isSecret.*deliberate secrets/i);
    assert.match(indexSrc, /"location" must strictly match/i);
}

// ============================================================================
// 3. index.js: TIMEOUT & 502/503/504 retry + split, >=8192 responseLength, lock toast
// ============================================================================
{
    const vmSource = indexSrc
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    async function runScenario({ chat, handler, onReady = null, summaryApi = null, contextExtra = {}, useRealGenerateSummary = false }) {
        const calls = [];
        const toasts = [];
        const settings = {
            'st-epistemic-status-bar': {},
            'st-epistemic-graph-rag': {
                enabled: true,
                recentWindowSize: 0,
                backfillBatchTokens: 100000,
                autoHideCoveredFloors: false,
                skipRefusedSources: false,
                summaryApi: summaryApi || { mode: 'openai-compatible', baseUrl: 'https://example.com/v1', model: 'gemini-2.5-pro' },
            },
        };
        const context = {
            chatId: 'resilience-chat',
            name2: '林岚',
            characters: [{ name: '林岚' }],
            chat,
            chatMetadata: {},
            loadWorldInfo: async () => null,
            saveMetadata: async () => {},
            saveChat: async () => {},
            ...contextExtra,
        };
        const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        let readyPromise;
        const fastSetTimeout = (fn, _ms) => setTimeout(fn, 1);
        const sandbox = {
            ...backfill,
            ...ghostHide,
            ...backendSync,
            ...providerApi,
            ...worldbookSeed,
            generateSummary: useRealGenerateSummary
                ? async (cfg, opts, ctxArg, keyOverride) => {
                    calls.push(opts);
                    return providerApi.generateSummary(cfg, opts, ctxArg, keyOverride);
                }
                : async (_cfg, opts) => {
                    calls.push(opts);
                    return handler(opts, calls.length);
                },
            mountMemoryWand: () => true,
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            toggleMemoryCenter: () => true,
            isMemoryCenterOpen: () => false,
            createHaroFab: () => ({ mount: () => true, unmount: () => {}, setVisible: () => {}, sync: () => {} }),
            ensureDisplayHideRegex: () => false,
            importGraphJson: async () => ({}),
            exportGraphJson: () => '{}',
            console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, AbortController,
            setTimeout: fastSetTimeout,
            clearTimeout,
            toastr: {
                info: msg => toasts.push({ type: 'info', msg }),
                warning: msg => toasts.push({ type: 'warning', msg }),
                error: msg => toasts.push({ type: 'error', msg }),
                success: msg => toasts.push({ type: 'success', msg }),
            },
            document: { getElementById: () => null, querySelector: () => null },
            jQuery: arg => {
                if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
                return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
            },
            extension_settings: settings,
            eventSource: { on: () => {} },
            event_types: { CHAT_CHANGED: 'chat_changed' },
            extension_prompt_types: { IN_CHAT: 1 },
            setExtensionPrompt: () => {},
            saveSettings: async () => {},
            saveSettingsDebounced: () => {},
            getContext: () => context,
            GraphStorage: class {
                async loadGraph() { return null; }
                async saveGraph() {}
                async saveGraphWithUid() {}
                async loadGraphByMeta() { return null; }
                async deleteGraph() {}
            },
            EmbeddingService,
            LongTermEpistemicGraph: class extends LongTermEpistemicGraph {
                constructor() { return graphInstance; }
            },
        };
        vm.createContext(sandbox);
        vm.runInContext(vmSource, sandbox);
        await readyPromise;
        if (onReady) return await onReady(sandbox, { calls, toasts, graphInstance });
        await sandbox.startBackfill('gap');
        return { calls, toasts, graphInstance };
    }

    const makeReply = prompt => {
        const matches = [...prompt.matchAll(/\[?SOURCE (\d+)\]?\n([\s\S]*?)(?=\n\n\[?SOURCE \d+\]?\n|$)/g)];
        return JSON.stringify({
            items: matches.map(m => ({
                source: Number(m[1]),
                storyTime: '第1天·夜',
                facts: [{ id: 'f0', content: m[2].trim().slice(0, 20), quote: m[2].trim().slice(0, 20) }],
                participants: ['林岚'],
                grants: [{ npcId: '林岚', factId: 'f0', sourceType: 'ACTOR', quote: m[2].trim().slice(0, 20) }],
            })),
        });
    };

    const chat4 = Array.from({ length: 4 }, (_, i) => ({ is_user: false, name: '林岚', mes: `第${i}楼：林岚检查了档案${i}。` }));

    // 3a. TIMEOUT retries 2 times on 4-item batch, then binary-splits to 2 and succeeds; responseLength >= 8192
    const seenCounts = [];
    const res3a = await runScenario({
        chat: chat4,
        handler: async (opts) => {
            assert.ok(opts.responseLength >= 8192, `expected responseLength >= 8192, got ${opts.responseLength}`);
            const count = [...opts.prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length;
            seenCounts.push(count);
            if (count > 2) {
                throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
            }
            return makeReply(opts.prompt);
        },
    });
    // 1 initial + 2 retries on 4 items = [4, 4, 4], then binary split -> [2, 2]
    assert.deepEqual(seenCounts, [4, 4, 4, 2, 2]);
    assert.equal(res3a.graphInstance.facts.size, 4);

    // 3b. 503 retries 2 times then binary-splits 4 -> 2 and succeeds
    const seen503 = [];
    const res3b = await runScenario({
        chat: chat4,
        handler: async (opts) => {
            const count = [...opts.prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length;
            seen503.push(count);
            if (count > 2) {
                throw Object.assign(new Error('API 请求失败 (HTTP 503)'), { status: 503 });
            }
            return makeReply(opts.prompt);
        },
    });
    assert.deepEqual(seen503, [4, 4, 4, 2, 2]);
    assert.equal(res3b.graphInstance.facts.size, 4);

    // 3c. Concurrent startBackfill call shows info toast instead of silent return
    await runScenario({
        chat: chat4,
        handler: async (opts) => {
            await new Promise(r => setTimeout(r, 15));
            return makeReply(opts.prompt);
        },
        onReady: async (sandbox, { toasts }) => {
            const p1 = sandbox.startBackfill('gap');
            const p2 = sandbox.startBackfill('gap');
            await Promise.all([p1, p2]);
            assert.ok(toasts.some(t => t.type === 'info' && t.msg.includes('请稍候')), 'concurrent startBackfill shows info toast');
        },
    });

    // 3d. End-to-end "No message generated" with real providerApi.generateSummary + TRANS-AM kernel:
    //     1) First attempt with bypass=true throws Error('No message generated') -> tagged EMPTY_OUTPUT -> switches to non-bypass (bypassTransAmFetch=false, SOURCE 0) and succeeds immediately!
    const prevKernel = globalThis.__taCoreKernel__;
    globalThis.__taCoreKernel__ = { installed: true };
    try {
        const rawCalls = [];
        const res3d = await runScenario({
            chat: [chat4[0]],
            summaryApi: { mode: 'tavern' },
            useRealGenerateSummary: true,
            contextExtra: {
                generateRaw: async (rawOpts) => {
                    rawCalls.push(rawOpts.prompt);
                    if (rawCalls.length === 1) {
                        assert.ok(rawOpts.prompt.includes('[SOURCE 0]\n'), '首次请求应走旁路 [SOURCE 0]');
                        throw new Error('No message generated');
                    }
                    assert.ok(rawOpts.prompt.includes('\nSOURCE 0\n'), '非旁路重试应切换为 SOURCE 0');
                    return makeReply(rawOpts.prompt);
                }
            }
        });
        assert.equal(rawCalls.length, 2, 'TRANS-AM 非旁路回退应在 2 次调用内成功');
        assert.equal(res3d.calls[0].bypassTransAmFetch, true);
        assert.equal(res3d.calls[1].bypassTransAmFetch, false);
        assert.equal(res3d.graphInstance.facts.size, 1);

        // 3e. TRANS-AM non-bypass fallback hits 502 tool-discard error -> immediately restores forceToolFreeBypass = true without infinite loop, then succeeds
        const calls3e = [];
        const res3e = await runScenario({
            chat: [chat4[0]],
            summaryApi: { mode: 'tavern' },
            useRealGenerateSummary: true,
            contextExtra: {
                generateRaw: async (rawOpts) => {
                    calls3e.push(rawOpts.prompt);
                    if (calls3e.length === 1) throw new Error('No message generated');
                    if (calls3e.length === 2) throw Object.assign(new Error('HTTP 502 Bad Gateway: no tool call'), { status: 502 });
                    assert.ok(rawOpts.prompt.includes('[SOURCE 0]\n'), '502 后必须立即恢复旁路 [SOURCE 0]');
                    return makeReply(rawOpts.prompt);
                }
            }
        });
        assert.equal(calls3e.length, 3);
        assert.equal(res3e.calls[0].bypassTransAmFetch, true);
        assert.equal(res3e.calls[1].bypassTransAmFetch, false);
        assert.equal(res3e.calls[2].bypassTransAmFetch, true);
        assert.equal(res3e.graphInstance.facts.size, 1);
    } finally {
        if (prevKernel === undefined) delete globalThis.__taCoreKernel__;
        else globalThis.__taCoreKernel__ = prevKernel;
    }

    // 3f. End-to-end "No message generated" on 4-floor batch (without kernel, floor 0 triggers safety block unless escaped:true):
    //     triggers short-backoff retry -> binary split (4 -> 2 -> 1) -> single-floor escaped:true (\uXXXX) recovery -> all 4 floors succeed!
    const seenSplitCounts = [];
    let sawEscapedFloor0 = false;
    const res3f = await runScenario({
        chat: chat4,
        summaryApi: { mode: 'tavern' },
        useRealGenerateSummary: true,
        contextExtra: {
            generateRaw: async (rawOpts) => {
                const isEscaped = rawOpts.prompt.includes('ARCHIVE ENCODING NOTICE');
                const count = [...rawOpts.prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length;
                seenSplitCounts.push({ count, isEscaped });
                // Floor 0 contains "档案0" — simulate upstream returning "No message generated" whenever floor 0 is sent unescaped
                if (!isEscaped && rawOpts.prompt.includes('档案0')) {
                    throw new Error('No message generated');
                }
                if (isEscaped) {
                    sawEscapedFloor0 = true;
                    assert.equal(count, 1, 'escaped:true 兜底应在单楼 (activeBatch.length === 1) 触发');
                    assert.ok(rawOpts.prompt.includes('\\u6863\\u68480') || !rawOpts.prompt.includes('档案0'), 'escaped:true 必须使用 \\uXXXX Unicode 编码');
                    return JSON.stringify({
                        items: [{
                            source: 0,
                            storyTime: '第1天·夜',
                            facts: [{ id: 'f0', content: '第0楼：林岚检查了档案0。', quote: '第0楼：林岚检查了档案0。' }],
                            participants: ['林岚'],
                            grants: [{ npcId: '林岚', factId: 'f0', sourceType: 'ACTOR', quote: '第0楼：林岚检查了档案0。' }]
                        }]
                    });
                }
                return makeReply(rawOpts.prompt);
            }
        }
    });
    assert.ok(seenSplitCounts.some(x => x.count === 4 && !x.isEscaped), '应先尝试 4 条整批');
    assert.ok(seenSplitCounts.some(x => x.count === 2 && !x.isEscaped), 'EMPTY_OUTPUT 必须触发 4 -> 2 二分拆批');
    assert.ok(seenSplitCounts.some(x => x.count === 1 && !x.isEscaped), 'EMPTY_OUTPUT 必须继续拆批至单楼 1');
    assert.equal(sawEscapedFloor0, true, '单楼仍遇 No message generated 时必须激活 escaped:true (\\uXXXX) 兜底成功');
    assert.equal(res3f.graphInstance.facts.size, 4, '拆批与单楼转义兜底后全部 4 楼应完整入库');
}

// ============================================================================
// 4. summaryTimeoutSec (default 600s, 0 = unlimited) across provider_api, index, memory_panel
// ============================================================================
{
    // 4a. provider_api.generateSummary defaults to 600000ms, and timeoutMs: 0 schedules no timeout timer and does not trigger TIMEOUT
    const origSetTimeout = globalThis.setTimeout;
    const scheduledDelays = [];
    globalThis.setTimeout = (fn, ms, ...rest) => {
        scheduledDelays.push(ms);
        return origSetTimeout(fn, ms, ...rest);
    };
    try {
        const outDefault = await providerApi.generateSummary(
            { mode: 'tavern' },
            { prompt: 'u' },
            { generateRaw: async () => 'OK_DEFAULT_TIMEOUT' }
        );
        assert.equal(outDefault, 'OK_DEFAULT_TIMEOUT');
        assert.ok(scheduledDelays.includes(600000), `default generateSummary should arm 600000ms timer, got ${JSON.stringify(scheduledDelays)}`);

        scheduledDelays.length = 0;
        const outZero = await providerApi.generateSummary(
            { mode: 'tavern' },
            { prompt: 'u', timeoutMs: 0 },
            {
                generateRaw: () => new Promise(resolve => origSetTimeout(() => resolve('OK_NO_TIMEOUT'), 35))
            }
        );
        assert.equal(outZero, 'OK_NO_TIMEOUT', 'timeoutMs: 0 must resolve without TIMEOUT');
        assert.equal(scheduledDelays.filter(ms => Number(ms) >= 100).length, 0, `timeoutMs: 0 must not fall back to default timeout timer, got ${JSON.stringify(scheduledDelays)}`);
    } finally {
        globalThis.setTimeout = origSetTimeout;
    }

    // 4b. index.js defaultSettings.summaryTimeoutSec === 600 & saveConfig({ summaryTimeoutSec: 0 }) preserves 0
    const vmSource4 = indexSrc
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    const extSettings = {};
    let capturedWandActions = null;
    let ready4;
    const sb4 = {
        ...backfill, ...ghostHide, ...backendSync, ...providerApi, ...worldbookSeed,
        mountMemoryWand: (acts) => { capturedWandActions = acts; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        toggleMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        createHaroFab: () => ({ mount: () => true, unmount: () => {}, setVisible: () => {}, sync: () => {} }),
        ensureDisplayHideRegex: () => false,
        importGraphJson: async () => ({}),
        exportGraphJson: () => '{}',
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, AbortController,
        setTimeout: (fn) => setTimeout(fn, 1),
        clearTimeout,
        toastr: { info() {}, warning() {}, error() {}, success() {} },
        document: { getElementById: () => null, querySelector: () => null },
        jQuery: arg => {
            if (typeof arg === 'function') { ready4 = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
        },
        extension_settings: extSettings,
        eventSource: { on: () => {} },
        event_types: { CHAT_CHANGED: 'chat_changed' },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: () => {},
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => ({ chatId: 'chat-timeout', chat: [], chatMetadata: {}, loadWorldInfo: async () => null, saveMetadata: async () => {}, saveChat: async () => {} }),
        GraphStorage: class {
            async loadGraph() { return null; }
            async saveGraph() {}
            async saveGraphWithUid() {}
            async loadGraphByMeta() { return null; }
            async deleteGraph() {}
        },
        EmbeddingService,
        LongTermEpistemicGraph,
    };
    vm.createContext(sb4);
    vm.runInContext(vmSource4, sb4);
    await ready4;
    const defaultTimeoutSec = vm.runInContext('defaultSettings.summaryTimeoutSec', sb4);
    assert.equal(defaultTimeoutSec, 600, 'index.js defaultSettings.summaryTimeoutSec must be 600');
    assert.equal(vm.runInContext('resolveSummaryTimeoutMs(getSettings())', sb4), 600000);
    assert.ok(capturedWandActions && typeof capturedWandActions.saveConfig === 'function');
    await capturedWandActions.saveConfig({ summaryTimeoutSec: 0 });
    assert.equal(vm.runInContext('getSettings().summaryTimeoutSec', sb4), 0, 'saveConfig({ summaryTimeoutSec: 0 }) must preserve 0');
    assert.equal(vm.runInContext('resolveSummaryTimeoutMs(getSettings())', sb4), 0, 'resolveSummaryTimeoutMs must return 0 when summaryTimeoutSec is 0');

    // 4c. memory_panel.js has data-config-field="summaryTimeoutSec" and renders/syncs 0 and 600 accurately
    const panelSrc = readFileSync(join(__dirname, '../memory_panel.js'), 'utf-8');
    assert.match(panelSrc, /data-config-field="summaryTimeoutSec"/, 'memory_panel.js must include data-config-field="summaryTimeoutSec"');
    const vmPanelSrc = panelSrc
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    const timeoutInput = { value: '0', checked: false };
    const panelMap = new Map([['[data-config-field="summaryTimeoutSec"]', timeoutInput]]);
    const fakePanel = {
        querySelector: sel => panelMap.get(sel) || null,
        querySelectorAll: () => [],
    };
    const panelSb = {
        console, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error,
        document: { getElementById: () => fakePanel, querySelector: () => null, activeElement: null },
        setTimeout: () => 0,
        clearTimeout: () => {},
    };
    vm.createContext(panelSb);
    vm.runInContext(vmPanelSrc, panelSb);
    const htmlDefault = panelSb.backfillTabHtml({ settings: {} });
    assert.match(htmlDefault, /data-config-field="summaryTimeoutSec"[^>]*value="600"/, 'backfillTabHtml must default summaryTimeoutSec to 600');
    const htmlZero = panelSb.backfillTabHtml({ settings: { summaryTimeoutSec: 0 } });
    assert.match(htmlZero, /data-config-field="summaryTimeoutSec"[^>]*value="0"/, 'backfillTabHtml must preserve summaryTimeoutSec 0');

    const savedTimeoutPatches = [];
    panelSb.__fakePanel = fakePanel;
    panelSb.__saveConfig = async patch => { savedTimeoutPatches.push(patch); };
    vm.runInContext('popup = { dlg: { querySelector: () => __fakePanel } }; actions = { saveConfig: __saveConfig };', panelSb);
    timeoutInput.value = '0';
    await panelSb.saveSettingsFromPanel();
    assert.equal(savedTimeoutPatches[0].summaryTimeoutSec, 0, 'saveSettingsFromPanel must preserve 0');
    assert.equal(timeoutInput.value, '0');

    timeoutInput.value = '';
    await panelSb.saveSettingsFromPanel();
    assert.equal(savedTimeoutPatches[1].summaryTimeoutSec, 600, 'saveSettingsFromPanel must fall back empty input to 600');
    assert.equal(timeoutInput.value, '600');

    // Sync echo for 0 and 600
    panelSb.syncPanelFromSettings(fakePanel, { summaryTimeoutSec: 0 });
    assert.equal(timeoutInput.value, '0', 'syncField must echo 0 as "0"');
    panelSb.syncPanelFromSettings(fakePanel, { summaryTimeoutSec: 600 });
    assert.equal(timeoutInput.value, '600', 'syncField must echo 600 as "600"');
}

console.log('[PASS] verify_backfill_resilience: provider_api error codes/summaries, backfill JSON tolerance/budget/rules, and index retry/split/lock all passed');
