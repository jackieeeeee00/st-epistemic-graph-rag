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

// 1. isThinkingCapableModel & resolveBackfillBudget
{
    for (const model of ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-2.5-pro', 'gemini-helium', 'deepseek-r1', 'o3']) {
        assert.equal(backfill.isThinkingCapableModel(model), true, `${model} should be detected as thinking-capable`);
        const budget = backfill.resolveBackfillBudget({ model });
        assert.equal(budget.isThinkingModel, true, `${model} budget.isThinkingModel should be true`);
        assert.ok(budget.maxOutputTokens >= 32768, `${model} maxOutputTokens should be >= 32768, got ${budget.maxOutputTokens}`);
    }

    for (const gModel of ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-2.5-pro', 'gemini-helium']) {
        const budget = backfill.resolveBackfillBudget({ model: gModel });
        assert.equal(budget.maxOutputTokens, 65536, `${gModel} should have maxOutputTokens 65536`);
    }

    const deepseekChat = backfill.resolveBackfillBudget({ model: 'deepseek-chat' });
    assert.equal(deepseekChat.isThinkingModel, false);
    assert.equal(deepseekChat.maxOutputTokens, 8192);

    const gpt4oMini = backfill.resolveBackfillBudget({ model: 'gpt-4o-mini' });
    assert.equal(gpt4oMini.isThinkingModel, false);
    assert.equal(gpt4oMini.maxOutputTokens, 16384);
}

// 2. computeBackfillResponseLength
{
    const g4Budget = backfill.resolveBackfillBudget({ model: 'gemini-4-hydrogen' });
    assert.equal(
        backfill.computeBackfillResponseLength({ budget: g4Budget, batchLength: 1, omitResponseLength: false }),
        65536,
        'thinking model with batchLength=1 must still get 65536, never 8192'
    );
    assert.equal(
        backfill.computeBackfillResponseLength({ budget: g4Budget, batchLength: 1, omitResponseLength: true }),
        undefined,
        'omitResponseLength=true must return undefined'
    );

    const normalBudget = backfill.resolveBackfillBudget({ model: 'gpt-4o-mini' });
    assert.equal(
        backfill.computeBackfillResponseLength({ budget: normalBudget, batchLength: 1, omitResponseLength: false }),
        8192
    );
    assert.equal(
        backfill.computeBackfillResponseLength({ budget: normalBudget, batchLength: 10, omitResponseLength: false }),
        12096
    );
}

// 3. provider_api.js: testConnection omits max_tokens: 32, and TRUNCATED_MAX_TOKENS / onMeta detection
{
    const seenRequests = [];
    let mode = 'test-conn';
    const server = createServer(async (req, res) => {
        let rawBody = '';
        for await (const chunk of req) rawBody += chunk;
        const body = JSON.parse(rawBody || '{}');
        seenRequests.push({ url: req.url, body });
        res.setHeader('Content-Type', 'application/json');

        if (req.url === '/v1/chat/completions') {
            if (mode === 'test-conn') {
                res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'SYNTHETIC_LOCAL_TEST' } }] }));
                return;
            }
            if (mode === 'oai-trunc-empty') {
                res.end(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'thinking...' } }] }));
                return;
            }
            if (mode === 'oai-trunc-partial') {
                res.end(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{"items":[{"source":0' } }] }));
                return;
            }
        }

        if (req.url.startsWith('/v1beta/models/')) {
            if (mode === 'goog-trunc-empty') {
                res.end(JSON.stringify({
                    candidates: [{
                        finishReason: 'MAX_TOKENS',
                        content: { role: 'model', parts: [{ thought: true, text: 'thinking...' }] },
                    }],
                }));
                return;
            }
            if (mode === 'goog-trunc-partial') {
                res.end(JSON.stringify({
                    candidates: [{
                        finishReason: 'MAX_TOKENS',
                        content: { role: 'model', parts: [{ text: '{"items":[{"source":0' }] },
                    }],
                }));
                return;
            }
        }

        res.statusCode = 404;
        res.end('{}');
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
        const oaiCfg = { mode: 'openai-compatible', baseUrl, model: 'gemini-4-hydrogen' };
        const googCfg = { mode: 'openai-compatible', baseUrl: `${baseUrl}/v1beta`, apiFormat: 'google', model: 'gemini-4-hydrogen' };

        mode = 'test-conn';
        const connMsg = await providerApi.testProviderApi('summary', oaiCfg, {}, 'test-key');
        assert.equal(connMsg, '连接成功');
        assert.equal('max_tokens' in seenRequests[0].body, false, 'testConnection must not send max_tokens: 32');

        mode = 'oai-trunc-empty';
        await assert.rejects(
            () => providerApi.generateSummary(oaiCfg, { prompt: 'hi', responseLength: 65536 }, {}, 'test-key'),
            err => err.code === 'TRUNCATED_MAX_TOKENS' && err.finishReason === 'length'
        );

        mode = 'oai-trunc-partial';
        let oaiMeta = null;
        const partialOai = await providerApi.generateSummary(
            oaiCfg,
            { prompt: 'hi', responseLength: 65536, onMeta: m => { oaiMeta = m; } },
            {},
            'test-key'
        );
        assert.equal(partialOai, '{"items":[{"source":0');
        assert.deepEqual(oaiMeta, { finishReason: 'length', truncated: true });

        mode = 'goog-trunc-empty';
        await assert.rejects(
            () => providerApi.generateSummary(googCfg, { prompt: 'hi', responseLength: 65536 }, {}, 'test-key'),
            err => err.code === 'TRUNCATED_MAX_TOKENS' && err.finishReason === 'MAX_TOKENS'
        );

        mode = 'goog-trunc-partial';
        let googMeta = null;
        const partialGoog = await providerApi.generateSummary(
            googCfg,
            { prompt: 'hi', responseLength: 65536, onMeta: m => { googMeta = m; } },
            {},
            'test-key'
        );
        assert.equal(partialGoog, '{"items":[{"source":0');
        assert.deepEqual(googMeta, { finishReason: 'MAX_TOKENS', truncated: true });
    } finally {
        server.close();
    }
}

// 4. index.js backfill recovery:
//    - 4a: First attempt hits finish_reason: 'length' (TRUNCATED_MAX_TOKENS) -> second retry omits max_tokens and succeeds on SAME batch (no split)
//    - 4b: Even after omitting max_tokens, if still truncated -> binary-splits while keeping max_tokens omitted (never falls back to 8192)
{
    const vmSource = indexSrc
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const makeReply = prompt => {
        const matches = [...prompt.matchAll(/\[?SOURCE (\d+)\]?\n([\s\S]*?)(?=\n\n\[?SOURCE \d+\]?\n|$)/g)];
        return JSON.stringify({
            items: matches.map(m => ({
                source: Number(m[1]),
                storyTime: '第1天·夜',
                facts: [{ id: `f${m[1]}`, content: m[2].trim().slice(0, 20), quote: m[2].trim().slice(0, 20) }],
                participants: ['林岚'],
                grants: [{ npcId: '林岚', factId: `f${m[1]}`, sourceType: 'ACTOR', quote: m[2].trim().slice(0, 20) }],
            })),
        });
    };

    async function runIndexBackfillWithServer({ chat, handler }) {
        const requests = [];
        const progressLog = [];
        const server = createServer(async (req, res) => {
            let rawBody = '';
            for await (const chunk of req) rawBody += chunk;
            const body = JSON.parse(rawBody || '{}');
            requests.push(body);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(handler(body, requests.length)));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        providerApi.setSessionApiKey('summary', { mode: 'openai-compatible', baseUrl, model: 'gemini-4-hydrogen' }, 'test-key');

        try {
            const settings = {
                'st-epistemic-graph-rag': {
                    enabled: true,
                    recentWindowSize: 0,
                    backfillBatchTokens: 100000,
                    autoHideCoveredFloors: false,
                    skipRefusedSources: false,
                    summaryApi: { mode: 'openai-compatible', baseUrl, model: 'gemini-4-hydrogen' },
                },
            };
            const context = {
                chatId: 'thinking-max-tokens-chat',
                name2: '林岚',
                characters: [{ name: '林岚' }],
                chat,
                chatMetadata: {},
                loadWorldInfo: async () => null,
                saveMetadata: async () => {},
                saveChat: async () => {},
            };
            const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
            let readyPromise;
            function jquery(arg) {
                if (typeof arg === 'function') {
                    readyPromise = Promise.resolve().then(arg);
                    return;
                }
                return {
                    length: 0,
                    on() { return this; },
                    val() { return this; },
                    text(val) {
                        if (arg === '#eg_backfill_progress' && typeof val === 'string') progressLog.push(val);
                        return this;
                    },
                    prop() { return false; },
                    attr() { return this; },
                    insertAdjacentHTML() {},
                };
            }
            const sandbox = {
                ...backfill,
                ...ghostHide,
                ...backendSync,
                ...providerApi,
                ...worldbookSeed,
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
                fetch: globalThis.fetch,
                Headers: globalThis.Headers,
                Request: globalThis.Request,
                Response: globalThis.Response,
                setTimeout: (fn, _ms) => setTimeout(fn, 1),
                clearTimeout,
                toastr: undefined,
                document: { getElementById: () => null, querySelector: () => null },
                jQuery: jquery,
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
            await sandbox.startBackfill('gap');
            return { requests, progressLog, graphInstance };
        } finally {
            server.close();
        }
    }

    const chat4 = Array.from({ length: 4 }, (_, i) => ({ is_user: false, name: '林岚', mes: `第${i}楼：林岚检查了档案${i}。` }));

    // 4a. First attempt truncated -> retries same 4-item batch with max_tokens === undefined and succeeds
    const res4a = await runIndexBackfillWithServer({
        chat: chat4,
        handler: (body, n) => {
            const prompt = body.messages[1].content;
            const count = [...prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length;
            assert.equal(count, 4, `attempt ${n} must keep all 4 items without blind split`);
            if (n === 1) {
                assert.equal(body.max_tokens, 65536, 'initial thinking-model attempt must use 65536');
                return { choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'thinking...' } }] };
            }
            assert.equal(body.max_tokens, undefined, 'retry after TRUNCATED_MAX_TOKENS must omit max_tokens');
            return { choices: [{ finish_reason: 'stop', message: { content: makeReply(prompt) } }] };
        },
    });
    assert.equal(res4a.requests.length, 2);
    assert.equal(res4a.graphInstance.facts.size, 4);
    assert.ok(res4a.progressLog.some(p => p.includes('解除 max_tokens 限制')));

    // 4b. Truncated even after omitting max_tokens -> binary-splits 4 -> 2, never sends max_tokens again
    const seenBatchCounts4b = [];
    const res4b = await runIndexBackfillWithServer({
        chat: chat4,
        handler: (body, n) => {
            const prompt = body.messages[1].content;
            const count = [...prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length;
            seenBatchCounts4b.push(count);
            if (n === 1) {
                assert.equal(body.max_tokens, 65536);
            } else {
                assert.equal(body.max_tokens, undefined, `attempt ${n} must keep max_tokens omitted after unlock`);
            }
            if (count > 2) {
                return { choices: [{ finish_reason: 'length', message: { content: '{"items":[{"source":0' } }] };
            }
            return { choices: [{ finish_reason: 'stop', message: { content: makeReply(prompt) } }] };
        },
    });
    assert.deepEqual(seenBatchCounts4b, [4, 4, 2, 2], '4 retries once unlocked, then binary splits to [2, 2]');
    assert.equal(res4b.graphInstance.facts.size, 4);
}

console.log('[PASS] verify_thinking_max_tokens: thinking model budget, testConnection, TRUNCATED_MAX_TOKENS detection, and unlock-before-split recovery passed');
