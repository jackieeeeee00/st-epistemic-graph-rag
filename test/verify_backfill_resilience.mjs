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
    // 1a. EMPTY_OUTPUT for tavern & profile
    await assert.rejects(
        () => providerApi.generateSummary({ mode: 'tavern' }, { prompt: 'u' }, { generateRaw: async () => '   ' }),
        err => err.code === 'EMPTY_OUTPUT'
    );
    await assert.rejects(
        () => providerApi.generateSummary({ mode: 'profile', profileId: 'p1' }, { prompt: 'u' }, {
            ConnectionManagerRequestService: { sendRequest: async () => ({ content: '' }) }
        }),
        err => err.code === 'EMPTY_OUTPUT'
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

    async function runScenario({ chat, handler, onReady = null }) {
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
                summaryApi: { mode: 'openai-compatible', baseUrl: 'https://example.com/v1', model: 'gemini-2.5-pro' },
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
            generateSummary: async (_cfg, opts) => {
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
}

console.log('[PASS] verify_backfill_resilience: provider_api error codes/summaries, backfill JSON tolerance/budget/rules, and index retry/split/lock all passed');
