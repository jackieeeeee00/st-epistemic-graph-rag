import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as providerApi from '../provider_api.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as worldbookSeed from '../worldbook_seed.js';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { runBatchEpisodeConsolidation } from '../episode_consolidator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const indexSrc = readFileSync(join(__dirname, '../index.js'), 'utf-8');

const {
    TA_PLUGIN_TAG_SYMBOL,
    TA_PLUGIN_BYPASS_SYMBOL,
    TA_PLUGIN_META_SYMBOL,
    TA_PLUGIN_REQUEST_CTX_KEY,
    TA_PLUGIN_REQUEST_CTX_SYMBOL,
    HARO_MEMORY_PLUGIN_TAG,
    TA_PLUGIN_BYPASS_TAG,
    HARO_MEMORY_TEXT_MARKER,
    supportsHaroMemoryTakeover,
    getActiveTransAmPluginContext,
    generateSummary,
    embedTexts,
    fetchProviderModels,
    testProviderApi,
} = providerApi;

function makeTakeoverKernel() {
    return {
        installed: true,
        isTaCoreKernel: true,
        version: '5.0.23.8-ta-core.2.1.0.3',
        capabilities: {
            haroMemoryTakeover: true,
            stripHaroMemoryMarker: true,
            pluginRequestCtx: true,
            pluginTagSymbol: true,
        },
        supportsPluginTag: tag => tag === 'haro_memory',
    };
}

function makeWrappedFetch(onWrapperCall, onOriginalCall) {
    const marker = { bypass: false, original: onOriginalCall };
    const wrapped = async (url, init) => {
        if (marker.bypass) return onOriginalCall(url, init);
        return onWrapperCall(url, init);
    };
    wrapped.__twintailPlugin_fetch_v1__ = marker;
    return { wrapped, marker };
}

function assertNoCorsHeaders(init, allowedHeaders) {
    const keys = Object.keys(init?.headers || {});
    for (const k of keys) {
        assert.ok(allowedHeaders.includes(k), `unexpected header "${k}" would risk CORS preflight failure`);
        assert.equal(/^x-ta-/i.test(k), false, `must never emit X-TA-* HTTP header: ${k}`);
    }
    const serialized = JSON.stringify(init);
    assert.equal(serialized.includes('haro_memory'), false, 'Symbol handshake must not serialize into JSON');
}

// ============================================================================
// 1. Handshake symbols & capability detection across scopes (including iframe)
// ============================================================================
{
    assert.equal(TA_PLUGIN_TAG_SYMBOL, Symbol.for('ta.core.pluginTag'));
    assert.equal(TA_PLUGIN_BYPASS_SYMBOL, Symbol.for('ta.core.pluginBypass'));
    assert.equal(TA_PLUGIN_META_SYMBOL, Symbol.for('ta.core.pluginMeta'));
    assert.equal(TA_PLUGIN_REQUEST_CTX_SYMBOL, Symbol.for('ta.core.pluginRequestCtx'));
    assert.equal(HARO_MEMORY_PLUGIN_TAG, 'haro_memory');
    assert.equal(TA_PLUGIN_BYPASS_TAG, 'ta_plugin_bypass');
    assert.equal(HARO_MEMORY_TEXT_MARKER, '[TRANS-AM HARO MEMORY REQUEST]');

    assert.equal(supportsHaroMemoryTakeover({}), false);
    assert.equal(supportsHaroMemoryTakeover({ __taCoreKernel__: { installed: true } }), false);
    assert.equal(supportsHaroMemoryTakeover({ __taCoreKernel__: makeTakeoverKernel() }), true);
    assert.equal(supportsHaroMemoryTakeover({ window: { parent: { __taCoreKernel__: makeTakeoverKernel() } } }), true);
    assert.equal(supportsHaroMemoryTakeover({ window: { get top() { throw new Error('cross-origin'); } } }), false);
    console.log('[PASS] 1. Handshake constants & multi-scope capability detection');
}

// ============================================================================
// 2. Takeover-capable kernel: ALL 4 transport modes carry haro_memory without CORS
// ============================================================================
{
    const prevKernel = globalThis.__taCoreKernel__;
    const prevFetch = globalThis.fetch;
    globalThis.__taCoreKernel__ = makeTakeoverKernel();

    try {
        const wrapperRecords = [];
        const originalRecords = [];
        const { wrapped, marker } = makeWrappedFetch(
            async (url, init) => {
                wrapperRecords.push({
                    url,
                    init,
                    pluginTag: init?.[TA_PLUGIN_TAG_SYMBOL],
                    pluginBypass: init?.[TA_PLUGIN_BYPASS_SYMBOL],
                    pluginMeta: init?.[TA_PLUGIN_META_SYMBOL],
                    activeCtx: getActiveTransAmPluginContext(),
                });
                if (url.includes(':generateContent')) {
                    return new Response(JSON.stringify({
                        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"items":[]}' }] } }],
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                if (url.includes('/embeddings')) {
                    return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), { status: 200 });
                }
                if (url.includes(':batchEmbedContents')) {
                    return new Response(JSON.stringify({ embeddings: [{ values: [0.1, 0.2] }] }), { status: 200 });
                }
                if (url.includes('/models')) {
                    return new Response(JSON.stringify({ data: [{ id: 'm1' }], models: [{ name: 'models/m1', supportedGenerationMethods: ['generateContent'] }] }), { status: 200 });
                }
                return new Response(JSON.stringify({
                    choices: [{ message: { content: '{"items":[]}' } }],
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            },
            async (url, init) => {
                originalRecords.push({
                    url,
                    init,
                    pluginTag: init?.[TA_PLUGIN_TAG_SYMBOL],
                    pluginBypass: init?.[TA_PLUGIN_BYPASS_SYMBOL],
                    activeCtx: getActiveTransAmPluginContext(),
                    markerBypass: marker.bypass,
                });
                if (url.includes(':generateContent')) {
                    return new Response(JSON.stringify({
                        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'SYNTHETIC_LOCAL_TEST' }] } }],
                    }), { status: 200 });
                }
                if (url.includes('/embeddings')) {
                    return new Response(JSON.stringify({ data: [{ embedding: [0.5, 0.6] }] }), { status: 200 });
                }
                if (url.includes(':batchEmbedContents')) {
                    return new Response(JSON.stringify({ embeddings: [{ values: [0.5, 0.6] }] }), { status: 200 });
                }
                if (url.includes('/models')) {
                    return new Response(JSON.stringify({ data: [{ id: 'm1' }], models: [{ name: 'models/m1', supportedGenerationMethods: ['generateContent'] }] }), { status: 200 });
                }
                return new Response(JSON.stringify({
                    choices: [{ message: { content: 'SYNTHETIC_LOCAL_TEST' } }],
                }), { status: 200 });
            }
        );
        globalThis.fetch = wrapped;

        // 2a. openai-compatible (OpenAI format)
        const oaiOut = await generateSummary(
            { mode: 'openai-compatible', baseUrl: 'https://proxy.example/v1', model: 'gpt-test' },
            { systemPrompt: 'Extract rules', prompt: 'SOURCE 0\nhi', op: 'backfill' },
            {},
            'oai-key'
        );
        assert.equal(oaiOut, '{"items":[]}');
        assert.equal(wrapperRecords.length, 1);
        assert.equal(wrapperRecords[0].pluginTag, 'haro_memory');
        assert.equal(wrapperRecords[0].pluginBypass, false);
        assert.equal(wrapperRecords[0].pluginMeta?.op, 'backfill');
        assert.equal(wrapperRecords[0].pluginMeta?.transport, 'openai');
        assert.equal(wrapperRecords[0].activeCtx?.pluginTag, 'haro_memory');
        assert.equal(wrapperRecords[0].activeCtx?.bypass, false);
        assertNoCorsHeaders(wrapperRecords[0].init, ['Content-Type', 'Authorization']);
        assert.equal(getActiveTransAmPluginContext(), null, 'context must clear after OpenAI call');

        // 2b. openai-compatible (Google native format)
        const googOut = await generateSummary(
            { mode: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiFormat: 'google', model: 'gemini-2.5-flash' },
            { systemPrompt: 'Extract rules', prompt: 'SOURCE 0\nhi', op: 'summary' },
            {},
            'goog-key'
        );
        assert.equal(googOut, '{"items":[]}');
        assert.equal(wrapperRecords.length, 2);
        assert.equal(wrapperRecords[1].pluginTag, 'haro_memory');
        assert.equal(wrapperRecords[1].pluginBypass, false);
        assert.equal(wrapperRecords[1].pluginMeta?.op, 'summary');
        assert.equal(wrapperRecords[1].pluginMeta?.transport, 'google');
        assert.equal(wrapperRecords[1].activeCtx?.pluginTag, 'haro_memory');
        assertNoCorsHeaders(wrapperRecords[1].init, ['Content-Type', 'x-goog-api-key']);
        assert.equal(getActiveTransAmPluginContext(), null);

        // 2c. tavern mode (ctx.generateRaw)
        let capturedTavern = null;
        const tavOut = await generateSummary(
            { mode: 'tavern' },
            { systemPrompt: '[TRANS-AM BIG SUMMARY REQUEST]\nExtract rules', prompt: 'SOURCE 0\nhi', op: 'recall' },
            {
                async generateRaw(opts) {
                    capturedTavern = {
                        opts,
                        markerBypass: marker.bypass,
                        activeCtx: getActiveTransAmPluginContext(),
                        globalSlot: globalThis[TA_PLUGIN_REQUEST_CTX_KEY]?.active,
                        symSlot: globalThis[TA_PLUGIN_REQUEST_CTX_SYMBOL]?.active,
                    };
                    return '{"items":[]}';
                }
            }
        );
        assert.equal(tavOut, '{"items":[]}');
        assert.equal(capturedTavern.markerBypass, false, 'tavern takeover must NOT set entry.bypass = true');
        assert.equal(capturedTavern.activeCtx?.pluginTag, 'haro_memory');
        assert.equal(capturedTavern.globalSlot?.pluginTag, 'haro_memory');
        assert.equal(capturedTavern.symSlot?.pluginTag, 'haro_memory');
        assert.equal(capturedTavern.activeCtx?.op, 'recall');
        assert.ok(capturedTavern.opts.systemPrompt.startsWith('[TRANS-AM HARO MEMORY REQUEST]\nExtract rules'));
        assert.equal(capturedTavern.opts.systemPrompt.includes('[TRANS-AM BIG SUMMARY REQUEST]'), false);
        assert.equal(getActiveTransAmPluginContext(), null);

        // 2d. profile mode (ConnectionManagerRequestService)
        let capturedProfile = null;
        const profOut = await generateSummary(
            { mode: 'profile', profileId: 'prof-haro' },
            { systemPrompt: 'Consolidation rules', prompt: 'facts...', op: 'consolidation' },
            {
                ConnectionManagerRequestService: {
                    async sendRequest(id, messages) {
                        capturedProfile = {
                            id,
                            messages,
                            markerBypass: marker.bypass,
                            activeCtx: getActiveTransAmPluginContext(),
                        };
                        return { content: '{"summary":"ok"}' };
                    }
                }
            }
        );
        assert.equal(profOut, '{"summary":"ok"}');
        assert.equal(capturedProfile.markerBypass, false, 'profile takeover must NOT set entry.bypass = true');
        assert.equal(capturedProfile.activeCtx?.pluginTag, 'haro_memory');
        assert.equal(capturedProfile.activeCtx?.mode, 'profile');
        assert.ok(capturedProfile.messages[0].content.startsWith('[TRANS-AM HARO MEMORY REQUEST]\nConsolidation rules'));
        assert.equal(getActiveTransAmPluginContext(), null);

        // 2e. Excluded: SYNTHETIC_LOCAL_TEST (tavern, profile, openai, google), embeddings, GET /models
        const wrapperCountBeforeExcluded = wrapperRecords.length;
        await testProviderApi('summary', { mode: 'openai-compatible', baseUrl: 'https://proxy.example/v1', model: 'gpt-test' }, {}, 'oai-key');
        await testProviderApi('summary', { mode: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiFormat: 'google', model: 'gemini-2.5-flash' }, {}, 'goog-key');
        await testProviderApi('summary', { mode: 'tavern' }, {
            async generateRaw(opts) {
                assert.equal(marker.bypass, true, 'SYNTHETIC_LOCAL_TEST must set marker.bypass = true');
                assert.equal(opts.systemPrompt.includes('[TRANS-AM HARO MEMORY REQUEST]'), false);
                assert.equal(getActiveTransAmPluginContext()?.pluginTag, 'ta_plugin_bypass');
                assert.equal(getActiveTransAmPluginContext()?.bypass, true);
                return 'SYNTHETIC_LOCAL_TEST';
            }
        });
        await testProviderApi('summary', { mode: 'profile', profileId: 'p1' }, {
            ConnectionManagerRequestService: {
                async sendRequest(_id, messages) {
                    assert.equal(marker.bypass, true);
                    assert.equal(messages[0].content.includes('[TRANS-AM HARO MEMORY REQUEST]'), false);
                    assert.equal(getActiveTransAmPluginContext()?.pluginTag, 'ta_plugin_bypass');
                    assert.equal(getActiveTransAmPluginContext()?.bypass, true);
                    return { content: 'SYNTHETIC_LOCAL_TEST' };
                }
            }
        });
        await embedTexts({ mode: 'openai-compatible', baseUrl: 'https://proxy.example/v1', model: 'embed-m' }, ['hello'], 'oai-key');
        await embedTexts({ mode: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiFormat: 'google', model: 'text-embedding-004' }, ['hello'], 'goog-key');
        await fetchProviderModels('summary', { mode: 'openai-compatible', baseUrl: 'https://proxy.example/v1' }, 'oai-key');
        await fetchProviderModels('summary', { mode: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiFormat: 'google' }, 'goog-key');

        assert.equal(wrapperRecords.length, wrapperCountBeforeExcluded, 'excluded calls must NOT invoke takeover wrapper');
        assert.equal(originalRecords.length, 6, '2 synthetic summary + 2 embeddings + 2 /models must hit unwrapped original fetch');
        for (const rec of originalRecords) {
            assert.equal(rec.pluginTag, 'ta_plugin_bypass');
            assert.equal(rec.pluginBypass, true);
            assert.equal(rec.activeCtx?.bypass, true);
            assert.notEqual(rec.pluginTag, 'haro_memory');
        }
        assert.equal(marker.bypass, false, 'marker.bypass must restore cleanly');
        assert.equal(getActiveTransAmPluginContext(), null);
        console.log('[PASS] 2. All 4 takeover transports carry haro_memory (0 CORS headers) & excluded calls bypass');
    } finally {
        globalThis.fetch = prevFetch;
        if (prevKernel === undefined) delete globalThis.__taCoreKernel__;
        else globalThis.__taCoreKernel__ = prevKernel;
    }
}

// ============================================================================
// 3. Iframe / parent window fetch resolution
// ============================================================================
{
    let parentWrapperCalls = 0;
    const parentOriginal = async () => { throw new Error('must hit parent wrapper, not bypass'); };
    const { wrapped: parentWrapped } = makeWrappedFetch(
        async (_url, init) => {
            parentWrapperCalls++;
            assert.equal(init?.[TA_PLUGIN_TAG_SYMBOL], 'haro_memory');
            assert.equal(init?.[TA_PLUGIN_BYPASS_SYMBOL], false);
            return new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }), { status: 200 });
        },
        parentOriginal
    );

    const iframeEnv = {
        fetch: async () => { throw new Error('unpatched iframe fetch should yield to parent wrapped fetch'); },
        window: {
            parent: {
                __taCoreKernel__: makeTakeoverKernel(),
                fetch: parentWrapped,
            },
        },
    };
    iframeEnv.window.fetch = iframeEnv.fetch;
    iframeEnv.parent = iframeEnv.window.parent;

    const out = await generateSummary(
        { mode: 'openai-compatible', baseUrl: 'https://proxy.example/v1', model: 'gpt-test' },
        { systemPrompt: 'rules', prompt: 'SOURCE 0\nhi' },
        { env: iframeEnv },
        'k'
    );
    assert.equal(out, '{"items":[]}');
    assert.equal(parentWrapperCalls, 1, 'iframe env must route through parent TRANS-AM fetch hook');
    assert.equal(iframeEnv.parent[TA_PLUGIN_REQUEST_CTX_KEY].active, null);
    console.log('[PASS] 3. Iframe / parent.fetch resolution routes through TRANS-AM fetch hook');
}

// ============================================================================
// 4. Legacy TRANS-AM compatibility (kernel without haroMemoryTakeover)
// ============================================================================
{
    const prevKernel = globalThis.__taCoreKernel__;
    globalThis.__taCoreKernel__ = { installed: true };
    try {
        let seenSys = '';
        await generateSummary(
            { mode: 'tavern' },
            { systemPrompt: 'Legacy rules', prompt: 'SOURCE 0\nhi' },
            {
                async generateRaw(opts) {
                    seenSys = opts.systemPrompt;
                    return '{"items":[]}';
                }
            }
        );
        assert.equal(seenSys, 'Legacy rules', 'must NOT inject [TRANS-AM HARO MEMORY REQUEST] on older TRANS-AM presets');
        assert.equal(seenSys.includes('[TRANS-AM BIG SUMMARY REQUEST]'), false);
        console.log('[PASS] 4. Older TRANS-AM preset compatibility (zero prompt pollution)');
    } finally {
        if (prevKernel === undefined) delete globalThis.__taCoreKernel__;
        else globalThis.__taCoreKernel__ = prevKernel;
    }
}

// ============================================================================
// 5. End-to-end startBackfill + runBatchEpisodeConsolidation under takeover kernel
// ============================================================================
{
    const prevKernel = globalThis.__taCoreKernel__;
    const prevFetch = globalThis.fetch;
    globalThis.__taCoreKernel__ = makeTakeoverKernel();

    try {
        const vmSource = indexSrc
            .replace(/^import[\s\S]*?;\r?\n/gm, '')
            .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

        const backfillRequests = [];
        const { wrapped, marker } = makeWrappedFetch(
            async (url, init) => {
                const body = JSON.parse(init.body);
                backfillRequests.push({
                    url,
                    pluginTag: init?.[TA_PLUGIN_TAG_SYMBOL],
                    pluginBypass: init?.[TA_PLUGIN_BYPASS_SYMBOL],
                    userPrompt: body?.messages?.[1]?.content || '',
                    activeCtx: getActiveTransAmPluginContext(),
                });
                return new Response(JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                items: [{
                                    source: 0,
                                    storyTime: '第1天·夜',
                                    facts: [{ id: 'f0', content: '林岚检查了档案0。', quote: '林岚检查了档案0。' }],
                                    participants: ['林岚'],
                                    grants: [{ npcId: '林岚', factId: 'f0', sourceType: 'ACTOR', quote: '林岚检查了档案0。' }],
                                }]
                            })
                        }
                    }]
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            },
            async () => { throw new Error('must not bypass under takeover-capable kernel'); }
        );
        globalThis.fetch = wrapped;

        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                recentWindowSize: 0,
                autoHideCoveredFloors: false,
                summaryApi: { mode: 'openai-compatible', baseUrl: 'https://proxy.example/v1', model: 'gemini-4-hydrogen' },
            },
        };
        providerApi.setSessionApiKey('summary', settings['st-epistemic-graph-rag'].summaryApi, 'test-key');
        const context = {
            chatId: 'takeover-e2e-chat',
            name2: '林岚',
            characters: [{ name: '林岚' }],
            chat: [{ is_user: false, name: '林岚', mes: '第0楼：林岚检查了档案0。' }],
            chatMetadata: {},
            loadWorldInfo: async () => null,
            saveMetadata: async () => {},
            saveChat: async () => {},
        };
        const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        let readyPromise;
        function jquery(arg) {
            if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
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
            setTimeout, clearTimeout,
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

        assert.equal(backfillRequests.length, 1);
        assert.equal(backfillRequests[0].pluginTag, 'haro_memory');
        assert.equal(backfillRequests[0].pluginBypass, false);
        assert.ok(backfillRequests[0].userPrompt.includes('\nSOURCE 0\n'), 'takeover backfill must use SOURCE 0 instead of [SOURCE 0]');
        assert.equal(graphInstance.facts.size, 1);

        // Consolidation under takeover-capable kernel (including tool_calls JSON object extraction!)
        const consolGraph = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        await consolGraph.ingestEvent({
            event: { id: 'ev_c', messageId: 1, timestamp: '第1天', location: '档案馆', participants: ['甲'] },
            facts: [
                { id: 'c1', content: '甲在档案馆查阅旧卷宗。', entities: ['甲'] },
                { id: 'c2', content: '甲记下卷宗里的日期。', entities: ['甲'] },
                { id: 'c3', content: '甲将卷宗放回铁柜。', entities: ['甲'] },
                { id: 'c4', content: '甲锁上档案馆大门。', entities: ['甲'] },
            ],
            epistemicGrants: ['1', '2', '3', '4'].map(n => ({ npcId: '甲', factId: `c${n}`, sourceType: 'ACTOR' })),
        });

        let consolWrapperHits = 0;
        const { wrapped: consolWrapped, marker: consolMarker } = makeWrappedFetch(
            async (_url, init) => {
                consolWrapperHits++;
                assert.equal(init?.[TA_PLUGIN_TAG_SYMBOL], 'haro_memory');
                assert.equal(init?.[TA_PLUGIN_BYPASS_SYMBOL], false);
                assert.equal(init?.[TA_PLUGIN_META_SYMBOL]?.op, 'consolidation');
                return new Response(JSON.stringify({
                    choices: [{
                        message: {
                            content: '',
                            tool_calls: [{
                                function: {
                                    name: 'submit_story_output',
                                    arguments: JSON.stringify({
                                        summary: '第1天甲在档案馆查阅旧卷宗、记录日期并锁门离开。',
                                        timeRange: '第1天',
                                        location: '档案馆',
                                        keywords: ['档案馆', '卷宗'],
                                    }),
                                },
                            }],
                        },
                    }],
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            },
            async () => { throw new Error('consolidation must take over on attempt 1'); }
        );
        globalThis.fetch = consolWrapped;

        const consolRes = await runBatchEpisodeConsolidation({
            graph: consolGraph,
            currentMsgId: 20,
            providerSettings: { mode: 'openai-compatible', baseUrl: 'https://proxy.example/v1', model: 'gpt-test' },
            ctx: {},
        });
        assert.equal(consolWrapperHits, 1);
        assert.equal(consolRes.consolidatedCount, 1);
        assert.equal(consolRes.errors.length, 0);

        // Also test tavern consolidation attaches [TRANS-AM HARO MEMORY REQUEST] and falls back cleanly on 502
        const consolGraph2 = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        await consolGraph2.ingestEvent({
            event: { id: 'ev_c2', messageId: 1, timestamp: '第1天', location: '档案馆', participants: ['甲'] },
            facts: [
                { id: 'd1', content: '甲在档案馆打开手电筒。', entities: ['甲'] },
                { id: 'd2', content: '甲找到蓝色封皮笔记本。', entities: ['甲'] },
                { id: 'd3', content: '甲抄录笔记本里的坐标。', entities: ['甲'] },
                { id: 'd4', content: '甲离开档案馆。', entities: ['甲'] },
            ],
            epistemicGrants: ['1', '2', '3', '4'].map(n => ({ npcId: '甲', factId: `d${n}`, sourceType: 'ACTOR' })),
        });
        const tavConsolTrace = [];
        const consolRes2 = await runBatchEpisodeConsolidation({
            graph: consolGraph2,
            currentMsgId: 20,
            providerSettings: { mode: 'tavern' },
            retryOptions: { baseDelayMs: 5, emptyDelayMs: 5, gatewayDelayMs: 5 },
            ctx: {
                generateRaw: async (rawOpts) => {
                    tavConsolTrace.push({
                        hasMarker: rawOpts.systemPrompt.startsWith('[TRANS-AM HARO MEMORY REQUEST]\n'),
                        markerBypass: consolMarker.bypass,
                        pluginTag: getActiveTransAmPluginContext()?.pluginTag,
                    });
                    if (tavConsolTrace.length === 1) {
                        throw Object.assign(new Error('HTTP 502 Bad Gateway: no tool call'), { status: 502 });
                    }
                    return JSON.stringify({
                        summary: '第1天甲在档案馆抄录笔记本坐标后离开。',
                        timeRange: '第1天',
                        location: '档案馆',
                        keywords: ['坐标'],
                    });
                },
            },
        });
        assert.equal(consolRes2.consolidatedCount, 1);
        assert.equal(tavConsolTrace.length, 2);
        assert.deepEqual(tavConsolTrace[0], { hasMarker: true, markerBypass: false, pluginTag: 'haro_memory' });
        assert.deepEqual(tavConsolTrace[1], { hasMarker: false, markerBypass: true, pluginTag: 'ta_plugin_bypass' });
        assert.equal(consolMarker.bypass, false);

        console.log('[PASS] 5. End-to-end backfill & consolidation under takeover kernel + 502 fallback');
    } finally {
        globalThis.fetch = prevFetch;
        if (prevKernel === undefined) delete globalThis.__taCoreKernel__;
        else globalThis.__taCoreKernel__ = prevKernel;
    }
}

console.log('=== verify_haro_armor_takeover: ALL PASSED ===');
