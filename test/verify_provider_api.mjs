import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createServer } from 'node:http';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as providerApi from '../provider_api.js';

const {
    embedText, embedTexts, generateSummary, setSessionApiKey, testProviderApi,
    detectTransAmKernel, isTransAmPluginToolDisabled, buildBackfillSystemPrompt, normalizeProviderConfig,
    resolveProviderApiFormat, stripGoogleModelPrefix, buildApiRootUrl, fetchProviderModels
} = providerApi;

const requests = [];
const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
    res.setHeader('Content-Type', 'application/json');
    if (!req.headers.authorization) { res.statusCode = 401; res.end('{}'); return; }
    if (req.url.endsWith('/fail/chat/completions')) {
        res.statusCode = 500; res.end('private-upstream-response');
    } else if (['/v1/embeddings', '/openai/embeddings'].includes(req.url)) {
        const dimension = requests.at(-1).body.model === 'model-a' ? [1, 0] : [0, 1];
        res.end(JSON.stringify({ data: [{ embedding: dimension }] }));
    } else if (req.url === '/reasoning-only/chat/completions') {
        res.end(JSON.stringify({ choices: [{ message: { content: '', reasoning_content: 'thinking only' } }] }));
    } else if (req.url === '/slow/chat/completions') {
        setTimeout(() => {
            if (!res.writableEnded) res.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] }));
        }, 250);
    } else if (req.url === '/v1/chat/completions') {
        res.end(JSON.stringify({ choices: [{ message: { content: 'SYNTHETIC_LOCAL_TEST' } }] }));
    } else { res.statusCode = 404; res.end('{}'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const configA = { mode: 'openai-compatible', baseUrl, model: 'model-a' };
    const configB = { ...configA, model: 'model-b' };
    setSessionApiKey('vector', configA, 'synthetic-secret');
    const service = new EmbeddingService({ getConfig: () => configA });
    assert.equal(service.spaceId.includes('synthetic-secret'), false);
    const graph = new LongTermEpistemicGraph(service);
    await graph.ingestEvent({
        event: { id: 'event', messageId: 1, participants: ['NPC'] },
        facts: [{ id: 'fact', content: '小王在仓库藏了钥匙', keywords: ['仓库', '钥匙'] }],
        epistemicGrants: [{ npcId: 'NPC', factId: 'fact', sourceType: 'ACTOR' }]
    });
    const oldSpace = graph.facts.get('fact').embeddingSpace;
    assert.equal(oldSpace, service.spaceId);
    service.getConfig = () => configB;
    assert.notEqual(service.spaceId, oldSpace);
    const result = await graph.retrieveContextForNpc({ npcId: 'NPC', queryText: '仓库 钥匙', currentMsgId: 2 });
    assert(result.activeFacts.some(x => x.factId === 'fact'), 'sparse search still recalls facts from a different embedding space');
    assert.equal(requests.length, 1, 'do not request query vectors when the visible facts use a different model');
    assert.equal((await testProviderApi('vector', configB)).startsWith('连接成功'), true);
    assert(requests.some(x => x.auth === 'Bearer synthetic-secret'));
    assert.equal(requests.some(x => JSON.stringify(x.body).includes('synthetic-secret')), false);
    await assert.rejects(() => embedText(configB, 'anonymous override', null), /401/);
    const summaryConfig = { mode: 'openai-compatible', baseUrl, model: 'summary-model' };
    assert.equal(await testProviderApi('summary', summaryConfig, {}, 'synthetic-summary-key'), '连接成功');
    const prefixed = { ...configA, baseUrl: baseUrl + '/openai' };
    setSessionApiKey('vector', prefixed, 'synthetic-prefix-key');
    await embedText(prefixed, 'prefix-path');
    assert(requests.some(x => x.url === '/openai/embeddings'));
    const failing = { mode: 'openai-compatible', baseUrl: baseUrl + '/fail', model: 'summary-model' };
    await assert.rejects(() => testProviderApi('summary', failing, {}, 'synthetic-key'), error => error.status === 500 && error.rawMessage === 'private-upstream-response' && error.message.includes('private-upstream-response'));
    setSessionApiKey('vector', configA, null);
    assert.equal(await embedText({ mode: 'disabled' }, 'synthetic'), null);
    await assert.rejects(() => service.embedText('synthetic', { strict: true }), /向量请求失败/);

    // 1. tavern mode: omits responseLength by default, rejects empty return, timeout, and abort
    let capturedRawOpts = null;
    const rawOut = await generateSummary({ mode: 'tavern' }, { systemPrompt: 'sys', prompt: 'usr' }, {
        async generateRaw(opts) { capturedRawOpts = opts; return 'ok-json'; }
    });
    assert.equal(rawOut, 'ok-json');
    assert.equal('responseLength' in capturedRawOpts, false, 'tavern mode omits responseLength to inherit preset max_tokens');
    await assert.rejects(() => generateSummary({ mode: 'tavern' }, { prompt: 'usr' }, { async generateRaw() { return '   '; } }), /返回为空/);
    await assert.rejects(() => generateSummary({ mode: 'tavern' }, { prompt: 'usr', timeoutMs: 30 }, {
        generateRaw: () => new Promise(r => setTimeout(r, 100))
    }), /超时/);
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 15);
    await assert.rejects(() => generateSummary({ mode: 'tavern' }, { prompt: 'usr', signal: abortCtrl.signal, timeoutMs: 5000 }, {
        generateRaw: () => new Promise(r => setTimeout(r, 100))
    }), err => err.name === 'AbortError');

    // 2. profile mode: passes undefined maxTokens by default and forwards AbortSignal
    let profileCall = null;
    const profileOut = await generateSummary({ mode: 'profile', profileId: 'prof-1' }, { systemPrompt: 'sys', prompt: 'usr' }, {
        ConnectionManagerRequestService: {
            async sendRequest(id, messages, maxTokens, custom, signal) {
                profileCall = { id, messages, maxTokens, custom, signal };
                return { content: 'profile-ok' };
            }
        }
    });
    assert.equal(profileOut, 'profile-ok');
    assert.equal(profileCall.maxTokens, undefined, 'profile mode passes undefined so createRequestData deletes max_tokens');
    assert.ok(profileCall.signal instanceof AbortSignal, 'profile mode forwards AbortSignal');

    // 3. openai-compatible mode: omits max_tokens by default, diagnoses reasoning-only output, enforces timeout
    const beforeCount = requests.length;
    const compatOut = await generateSummary(summaryConfig, { systemPrompt: 'sys', prompt: 'usr' }, {}, 'synthetic-summary-key');
    assert.equal(compatOut, 'SYNTHETIC_LOCAL_TEST');
    assert.equal('max_tokens' in requests[beforeCount].body, false, 'openai-compatible omits max_tokens when responseLength is unset');
    const reasoningOnlyCfg = { mode: 'openai-compatible', baseUrl: baseUrl + '/reasoning-only', model: 'summary-model' };
    await assert.rejects(() => generateSummary(reasoningOnlyCfg, { prompt: 'usr' }, {}, 'synthetic-summary-key'), /仅返回思考过程/);
    const slowCfg = { mode: 'openai-compatible', baseUrl: baseUrl + '/slow', model: 'summary-model' };
    await assert.rejects(() => generateSummary(slowCfg, { prompt: 'usr', timeoutMs: 30 }, {}, 'synthetic-summary-key'), /超时/);
} finally {
    server.close();
}

// 4. detectTransAmKernel, isTransAmPluginToolDisabled, normalizeProviderConfig(customSystemPrefix), buildBackfillSystemPrompt & openai-compatible wrapper bypass
{
    assert.equal(detectTransAmKernel({ __taCoreKernel__: { installed: true } }), true);
    assert.equal(detectTransAmKernel({ window: { __taCoreKernel__: {} } }), true);
    assert.equal(detectTransAmKernel({ window: { get top() { throw new Error('cross-origin'); } } }), false);

    assert.equal(isTransAmPluginToolDisabled({ __taCoreKernel__: { getStatus: () => ({ settings: { transAmMode: 'off' } }) } }), true);
    assert.equal(isTransAmPluginToolDisabled({ __taCoreKernel__: { getStatus: () => ({ settings: { externalPluginPolicyMode: 'custom', pluginToolTransport: 'off' } }) } }), true);
    assert.equal(isTransAmPluginToolDisabled({ __taCoreKernel__: { getStatus: () => ({ settings: { transAmProfile: 'preset_balanced', externalPluginPolicyMode: 'follow' } }) } }), false);

    const cfg = normalizeProviderConfig('summary', { mode: 'tavern', customSystemPrefix: '  自定义前缀  ' });
    assert.equal(cfg.customSystemPrefix, '自定义前缀');

    const withKernel = buildBackfillSystemPrompt('RULES', { mode: 'tavern', customSystemPrefix: 'PREFIX', kernelDetected: true });
    assert.equal(withKernel, 'PREFIX\nRULES');

    const withProfile = buildBackfillSystemPrompt('RULES', { mode: 'profile', kernelDetected: true });
    assert.equal(withProfile, 'RULES');

    const withExplicitBridge = buildBackfillSystemPrompt('RULES', { mode: 'tavern', customSystemPrefix: 'PREFIX', useTransAmBridge: true, kernelDetected: true });
    assert.equal(withExplicitBridge, '[TRANS-AM BIG SUMMARY REQUEST]\nPREFIX\nRULES');

    const compatWithKernel = buildBackfillSystemPrompt('RULES', { mode: 'openai-compatible', customSystemPrefix: 'PREFIX', kernelDetected: true });
    assert.equal(compatWithKernel, 'PREFIX\nRULES');

    const noKernel = buildBackfillSystemPrompt('RULES', { mode: 'tavern', kernelDetected: false });
    assert.equal(noKernel, 'RULES');

    const { withTransAmFetchBypass } = providerApi;

    // Wait for any dangling background promises (from timeout tests) to resolve
    await new Promise(r => setTimeout(r, 150));

    // Verify withTransAmFetchBypass directly
    const mockOriginalFetch = async () => {};
    const mockMiddleFetch = async () => {};
    mockMiddleFetch.__twintailPlugin_fetch_v1__ = { original: mockOriginalFetch, bypass: false };
    const mockOuterFetch = async () => {};
    mockOuterFetch.__twintailPlugin_fetch_v1__ = { base: mockMiddleFetch, bypass: false };

    const prevFetchGlobal = globalThis.fetch;
    globalThis.fetch = mockOuterFetch;
    try {
        await withTransAmFetchBypass(async () => {
            assert.equal(mockOuterFetch.__twintailPlugin_fetch_v1__.bypass, true);
            assert.equal(mockMiddleFetch.__twintailPlugin_fetch_v1__.bypass, true);

            // test overlapping calls
            await withTransAmFetchBypass(async () => {
                assert.equal(mockOuterFetch.__twintailPlugin_fetch_v1__.bypass, true);
            });

            // inner call ends, shouldn't clear bypass
            assert.equal(mockOuterFetch.__twintailPlugin_fetch_v1__.bypass, true);
        });

        assert.equal(mockOuterFetch.__twintailPlugin_fetch_v1__.bypass, false);
        assert.equal(mockMiddleFetch.__twintailPlugin_fetch_v1__.bypass, false);

        // Verify bypass flag during generateSummary (tavern and profile modes)
        await generateSummary({ mode: 'tavern' }, { prompt: 'u' }, {
            async generateRaw() {
                assert.equal(mockOuterFetch.__twintailPlugin_fetch_v1__.bypass, true);
                return 'tavern-ok';
            }
        });
        assert.equal(mockOuterFetch.__twintailPlugin_fetch_v1__.bypass, false);

        await generateSummary({ mode: 'profile', profileId: 'p' }, { prompt: 'u' }, {
            ConnectionManagerRequestService: {
                async sendRequest() {
                    assert.equal(mockOuterFetch.__twintailPlugin_fetch_v1__.bypass, true);
                    return { content: 'profile-ok' };
                }
            }
        });
        assert.equal(mockOuterFetch.__twintailPlugin_fetch_v1__.bypass, false);

    } finally {
        globalThis.fetch = prevFetchGlobal;
    }

    let wrapperCalled = false;
    const prevFetch = globalThis.fetch;
    const wrapper = async () => {
        wrapperCalled = true;
        throw new Error('outer wrapper fetch must be bypassed');
    };
    wrapper.__twintailPlugin_fetch_v1__ = {
        original: async () => new Response(
            JSON.stringify({
                choices: [{
                    message: {
                        content: '',
                        tool_calls: [{
                            function: {
                                name: 'submit_story_output',
                                arguments: JSON.stringify({ response: '{"items":[]}' })
                            }
                        }]
                    }
                }]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    };
    globalThis.fetch = wrapper;
    try {
        const res = await generateSummary(
            { mode: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' },
            { prompt: 'u' },
            {},
            'k'
        );
        assert.equal(res, '{"items":[]}');
        assert.equal(wrapperCalled, false);
    } finally {
        globalThis.fetch = prevFetch;
    }
}

// 5. Integration: startBackfill auto-escaped retry, split-to-single fallback, and skipRefusedSources
{
    const projectRoot = new URL('../', import.meta.url);
    let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
    source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const makeChat = () => [
        { is_user: true, name: 'Player', mes: '小王走进东侧仓库。' },
        { is_user: false, name: 'Alice', mes: '小李锁上了大门。' },
        // Keep >= 16 tail messages so floor 0 and 1 are outside tailReserve=16
        ...Array.from({ length: 16 }, (_, i) => ({ is_user: i % 2 === 0, name: i % 2 === 0 ? 'Player' : 'Alice', mes: `后续日常 ${i}` }))
    ];

    const runBackfillScenario = async ({ skipRefusedSources, handler, chat = makeChat() }) => {
        const calls = [];
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                recentWindowSize: 16,
                autoHideCoveredFloors: false,
                skipRefusedSources,
                summaryApi: { mode: 'tavern' }
            }
        };
        const context = {
            chatId: 'bf-retry-chat',
            name2: 'Alice',
            characters: [{ name: 'Alice' }],
            chat,
            chatMetadata: {},
            saveMetadata: async () => {},
            saveChat: async () => {}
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
            generateSummary: async (_cfg, opts) => {
                calls.push(opts);
                return handler(opts, calls.length);
            },
            mountMemoryWand: () => true,
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            ensureDisplayHideRegex: () => false,
            importGraphJson: async () => ({}),
            exportGraphJson: () => '{}',
            console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error,
            setTimeout: () => 0,
            clearTimeout: () => {},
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
            }
        };
        vm.createContext(sandbox);
        vm.runInContext(source, sandbox);
        await readyPromise;
        await sandbox.startBackfill('gap');
        return { calls, graphInstance };
    };

    // 5a. Single-item batch refuses on raw prompt -> auto-retries with buildEscapedBackfillPrompt and succeeds
    const res5a = await runBackfillScenario({
        skipRefusedSources: false,
        chat: [makeChat()[0], ...makeChat().slice(2)],
        handler: async (opts, n) => {
            if (n === 1) return 'Sorry, I cannot assist with this request.';
            assert.ok(opts.prompt.includes('ARCHIVE ENCODING NOTICE'), 'retry must use escaped prompt');
            return JSON.stringify({
                items: [
                    { source: 0, facts: [{ id: 'f0', content: '小王走进东侧仓库。', quote: '小王走进东侧仓库。' }], participants: ['小王'], grants: [{ npcId: '小王', factId: 'f0', sourceType: 'ACTOR', quote: '小王走进东侧仓库。' }] }
                ]
            });
        }
    });
    assert.equal(res5a.calls.length, 2);
    assert.equal(res5a.graphInstance.facts.size, 1);

    // 5b. Batch fails even on escaped retry -> splits to single [batch[0]] and succeeds, then processes batch[1]
    const res5b = await runBackfillScenario({
        skipRefusedSources: false,
        handler: async (opts, n) => {
            if (n <= 2) return 'I cannot fulfill this request.';
            if (opts.prompt.includes('小王走进东侧仓库') || opts.prompt.includes('\\u5c0f\\u738b')) {
                return JSON.stringify({
                    items: [{ source: 0, facts: [{ id: 'f0', content: '小王走进东侧仓库。', quote: '小王走进东侧仓库。' }], participants: ['小王'], grants: [{ npcId: '小王', factId: 'f0', sourceType: 'ACTOR', quote: '小王走进东侧仓库。' }] }]
                });
            }
            return JSON.stringify({
                items: [{ source: 0, facts: [{ id: 'f1', content: '小李锁上了大门。', quote: '小李锁上了大门。' }], participants: ['小李'], grants: [{ npcId: '小李', factId: 'f1', sourceType: 'ACTOR', quote: '小李锁上了大门。' }] }]
            });
        }
    });
    assert.equal(res5b.graphInstance.facts.size, 2);

    // 5c. skipRefusedSources: true skips persistently refused source 0 (does NOT mark coveredFloors[0]) and still extracts source 1
    const res5c = await runBackfillScenario({
        skipRefusedSources: true,
        handler: async (opts) => {
            if (opts.prompt.includes('[SOURCE 1]') || opts.prompt.includes('小王走进东侧仓库') || opts.prompt.includes('\\u5c0f\\u738b')) {
                return 'Sorry, I cannot assist with this request.';
            }
            return JSON.stringify({
                items: [{ source: 0, facts: [{ id: 'f1', content: '小李锁上了大门。', quote: '小李锁上了大门。' }], participants: ['小李'], grants: [{ npcId: '小李', factId: 'f1', sourceType: 'ACTOR', quote: '小李锁上了大门。' }] }]
            });
        }
    });
    assert.equal(res5c.graphInstance.coveredFloors.has(0), false, 'skipped refused floor 0 must NOT be marked covered');
    assert.equal(res5c.graphInstance.coveredFloors.has(1), true, 'subsequent floor 1 must still be extracted and covered');
    assert.equal(res5c.graphInstance.facts.size, 1);

    // 5d. With __taCoreKernel__ active in tavern mode, default request omits [TRANS-AM BIG SUMMARY REQUEST] and retry DOES escape with buildEscapedBackfillPrompt to bypass 502 injection
    const prevKernel = globalThis.__taCoreKernel__;
    globalThis.__taCoreKernel__ = { installed: true };
    try {
        const res5d = await runBackfillScenario({
            skipRefusedSources: false,
            chat: [makeChat()[0], ...makeChat().slice(2)],
            handler: async (opts, n) => {
                assert.equal(opts.systemPrompt.includes('[TRANS-AM BIG SUMMARY REQUEST]'), false);
                assert.ok(opts.prompt.includes('[SOURCE 0]\n'));
                if (n === 1) return 'Sorry, I cannot assist with this request.';
                assert.ok(opts.systemPrompt.includes('RETRY NOTE:'));
                assert.equal(opts.prompt.includes('ARCHIVE ENCODING NOTICE'), true, 'must escape even when __taCoreKernel__ is active due to force bypass');
                assert.ok(!opts.prompt.includes('小王走进东侧仓库'), 'raw Chinese text escaped');
                return JSON.stringify({
                    items: [
                        { source: 0, facts: [{ id: 'f0', content: '小王走进东侧仓库。', quote: '小王走进东侧仓库。' }], participants: ['小王'], grants: [{ npcId: '小王', factId: 'f0', sourceType: 'ACTOR', quote: '小王走进东侧仓库。' }] }
                    ]
                });
            }
        });
        assert.equal(res5d.calls.length, 2);
        assert.equal(res5d.graphInstance.facts.size, 1);
    } finally {
        if (prevKernel === undefined) delete globalThis.__taCoreKernel__;
        else globalThis.__taCoreKernel__ = prevKernel;
    }


}

// 6. Google Native format detection, URL normalization, suffix rejection & stripGoogleModelPrefix
{
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://generativelanguage.googleapis.com' }), 'google');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }), 'google');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://generativelanguage.googleapis.com/v1' }), 'google');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://sub.generativelanguage.googleapis.com/v1' }), 'google');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' }), 'openai', 'Google OpenAI-compat endpoint MUST stay openai');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/' }), 'openai');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://proxy.test/v1beta' }), 'google');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://proxy.test/gemini/v1alpha' }), 'google');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://proxy.test/v1' }), 'openai');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://proxy.test/gemini', apiFormat: 'google' }), 'google');
    assert.equal(resolveProviderApiFormat({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiFormat: 'openai' }), 'openai');

    assert.equal(buildApiRootUrl('https://generativelanguage.googleapis.com', 'google'), 'https://generativelanguage.googleapis.com/v1beta');
    assert.equal(buildApiRootUrl('https://generativelanguage.googleapis.com/v1beta', 'google'), 'https://generativelanguage.googleapis.com/v1beta');
    assert.equal(buildApiRootUrl('https://generativelanguage.googleapis.com/v1', 'google'), 'https://generativelanguage.googleapis.com/v1');
    assert.equal(buildApiRootUrl('https://generativelanguage.googleapis.com/v1alpha', 'google'), 'https://generativelanguage.googleapis.com/v1alpha');
    assert.equal(buildApiRootUrl('https://proxy.test/gemini', 'google'), 'https://proxy.test/gemini/v1beta');
    assert.equal(buildApiRootUrl('https://generativelanguage.googleapis.com/v1beta/openai', 'openai'), 'https://generativelanguage.googleapis.com/v1beta/openai');
    assert.equal(buildApiRootUrl('https://api.example.com', 'openai'), 'https://api.example.com/v1');

    assert.equal(stripGoogleModelPrefix('models/gemini-2.5-flash'), 'gemini-2.5-flash');
    assert.equal(stripGoogleModelPrefix('MODELS/text-embedding-004'), 'text-embedding-004');
    assert.equal(stripGoogleModelPrefix('models/models/gemini-2.5-pro'), 'gemini-2.5-pro');
    assert.equal(stripGoogleModelPrefix('  gemini-2.5-flash  '), 'gemini-2.5-flash');

    // Suffix rejections
    for (const badUrl of [
        'https://api.example.com/v1/chat/completions',
        'https://api.example.com/v1/embeddings',
        'https://api.example.com/v1/models',
        'https://generativelanguage.googleapis.com/v1beta/models',
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent',
        'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent',
        'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:batchEmbedContents'
    ]) {
        assert.throws(() => normalizeProviderConfig('summary', { mode: 'openai-compatible', baseUrl: badUrl, model: 'm' }), /base URL/i, `must reject suffix: ${badUrl}`);
    }

    // allowEmptyModel option
    assert.throws(() => normalizeProviderConfig('summary', { mode: 'openai-compatible', baseUrl: 'https://proxy.test/v1beta', model: '' }), /模型名称/);
    const emptyModelOk = normalizeProviderConfig('summary', { mode: 'openai-compatible', baseUrl: 'https://proxy.test/v1beta/', apiFormat: 'google', model: '' }, { allowEmptyModel: true });
    assert.equal(emptyModelOk.baseUrl, 'https://proxy.test/v1beta');
    assert.equal(emptyModelOk.apiFormat, 'google');
    assert.equal(emptyModelOk.model, '');
}

// 7. Google Native & OpenAI mock HTTP server tests: fetchProviderModels, generateSummary, embedTexts, testProviderApi, EmbeddingService
{
    const gRequests = [];
    const gServer = createServer(async (req, res) => {
        let rawBody = '';
        for await (const chunk of req) rawBody += chunk;
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        gRequests.push({
            method: req.method,
            url: req.url,
            pathname: parsedUrl.pathname,
            searchParams: Object.fromEntries(parsedUrl.searchParams.entries()),
            headers: { ...req.headers },
            body: rawBody ? JSON.parse(rawBody) : null
        });
        res.setHeader('Content-Type', 'application/json');

        // OpenAI /v1/models
        if (req.method === 'GET' && parsedUrl.pathname === '/oai/v1/models') {
            if (req.headers.authorization !== 'Bearer oai-test-key') {
                res.statusCode = 401;
                res.end(JSON.stringify({ error: { status: 'UNAUTHENTICATED', message: 'secret-leak-oai' } }));
                return;
            }
            res.end(JSON.stringify({
                data: [
                    { id: 'pg/gemini-4-hydrogen' },
                    { id: 'models/custom-oai-id' },
                    { id: 'pg/gemini-4-hydrogen' }
                ]
            }));
            return;
        }

        // Google GET /v1beta/models (2 pages)
        if (req.method === 'GET' && parsedUrl.pathname === '/v1beta/models') {
            if (req.headers['x-goog-api-key'] !== 'goog-test-key') {
                res.statusCode = 403;
                res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'do-not-leak-goog-secret' } }));
                return;
            }
            const token = parsedUrl.searchParams.get('pageToken');
            if (!token) {
                res.end(JSON.stringify({
                    models: [
                        { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
                        { name: 'models/text-embedding-004', displayName: 'Text Embedding 004', supportedGenerationMethods: ['embedContent', 'batchEmbedContents'] }
                    ],
                    nextPageToken: 'page-2-token'
                }));
            } else if (token === 'page-2-token') {
                res.end(JSON.stringify({
                    models: [
                        { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
                        { name: 'models/proxy-unlabeled-model' }
                    ]
                }));
            } else {
                res.end(JSON.stringify({ models: [] }));
            }
            return;
        }

        // Google generateContent: normal with thought + text
        if (req.method === 'POST' && parsedUrl.pathname === '/v1beta/models/gemini-2.5-flash:generateContent') {
            if (req.headers['x-goog-api-key'] !== 'goog-test-key') {
                res.statusCode = 401;
                res.end(JSON.stringify({ error: { status: 'UNAUTHENTICATED', message: 'bad key' } }));
                return;
            }
            res.end(JSON.stringify({
                candidates: [{
                    finishReason: 'STOP',
                    content: {
                        role: 'model',
                        parts: [
                            { thought: true, text: 'internal hidden reasoning' },
                            { text: '{"ok":true}' }
                        ]
                    }
                }]
            }));
            return;
        }

        // Google generateContent: thinking only
        if (req.method === 'POST' && parsedUrl.pathname === '/v1beta/models/gemini-thought-only:generateContent') {
            res.end(JSON.stringify({
                candidates: [{
                    finishReason: 'MAX_TOKENS',
                    content: {
                        role: 'model',
                        parts: [{ thought: true, text: 'only thoughts here' }]
                    }
                }]
            }));
            return;
        }

        // Google generateContent: promptFeedback blockReason SAFETY
        if (req.method === 'POST' && parsedUrl.pathname === '/v1beta/models/gemini-prompt-block:generateContent') {
            res.end(JSON.stringify({
                promptFeedback: { blockReason: 'SAFETY' }
            }));
            return;
        }

        // Google generateContent: finishReason SAFETY
        if (req.method === 'POST' && parsedUrl.pathname === '/v1beta/models/gemini-finish-safety:generateContent') {
            res.end(JSON.stringify({
                candidates: [{
                    finishReason: 'SAFETY',
                    content: { role: 'model', parts: [] }
                }]
            }));
            return;
        }

        // Google generateContent: finishReason MAX_TOKENS with empty parts
        if (req.method === 'POST' && parsedUrl.pathname === '/v1beta/models/gemini-max-tokens:generateContent') {
            res.end(JSON.stringify({
                candidates: [{
                    finishReason: 'MAX_TOKENS',
                    content: { role: 'model', parts: [] }
                }]
            }));
            return;
        }

        // Google generateContent: HTTP 500 with private body
        if (req.method === 'POST' && parsedUrl.pathname === '/v1beta/models/gemini-fail-500:generateContent') {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: { status: 'INTERNAL', message: 'private-google-upstream-body-xyz' } }));
            return;
        }

        // Google batchEmbedContents
        if (req.method === 'POST' && parsedUrl.pathname === '/v1beta/models/text-embedding-004:batchEmbedContents') {
            if (req.headers['x-goog-api-key'] !== 'goog-test-key') {
                res.statusCode = 401;
                res.end('{}');
                return;
            }
            const parsed = JSON.parse(rawBody);
            res.end(JSON.stringify({
                embeddings: parsed.requests.map((_, idx) => ({ values: [idx + 1, 0.5, 0.25] }))
            }));
            return;
        }

        // Google single-embedding fallback proxy
        if (req.method === 'POST' && parsedUrl.pathname === '/v1beta/models/proxy-single-embed:batchEmbedContents') {
            res.end(JSON.stringify({
                embedding: { values: [0.9, 0.1] }
            }));
            return;
        }

        // Google backfill refusal -> escaped retry success
        if (req.method === 'POST' && parsedUrl.pathname === '/v1beta/models/gemini-bf-retry:generateContent') {
            const parsed = JSON.parse(rawBody);
            const userText = parsed?.contents?.[0]?.parts?.[0]?.text || '';
            if (!userText.includes('ARCHIVE ENCODING NOTICE')) {
                res.end(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }));
                return;
            }
            res.end(JSON.stringify({
                candidates: [{
                    finishReason: 'STOP',
                    content: {
                        role: 'model',
                        parts: [{
                            text: JSON.stringify({
                                items: [
                                    { source: 0, facts: [{ id: 'f0', content: '小王走进东侧仓库。', quote: '小王走进东侧仓库。' }], participants: ['小王'], grants: [{ npcId: '小王', factId: 'f0', sourceType: 'ACTOR', quote: '小王走进东侧仓库。' }] },
                                    { source: 1, facts: [{ id: 'f1', content: '小李锁上了大门。', quote: '小李锁上了大门。' }], participants: ['小李'], grants: [{ npcId: '小李', factId: 'f1', sourceType: 'ACTOR', quote: '小李锁上了大门。' }] }
                                ]
                            })
                        }]
                    }
                }]
            }));
            return;
        }

        res.statusCode = 404;
        res.end('{}');
    });

    await new Promise(resolve => gServer.listen(0, '127.0.0.1', resolve));
    try {
        const gBase = `http://127.0.0.1:${gServer.address().port}`;
        const gBaseV1Beta = `${gBase}/v1beta`;

        // 7a. fetchProviderModels Google Native (summary & vector) with empty model, pagination, header check
        const sumModels = await fetchProviderModels('summary', { mode: 'openai-compatible', baseUrl: gBaseV1Beta, apiFormat: 'auto', model: '' }, 'goog-test-key');
        assert.equal(sumModels.format, 'google');
        assert.deepEqual(sumModels.ids, ['gemini-2.5-flash', 'gemini-2.5-pro', 'proxy-unlabeled-model'], 'summary must include generateContent + unlabeled proxy models, exclude embed-only');
        const listReqs = gRequests.filter(r => r.pathname === '/v1beta/models');
        assert.equal(listReqs.length, 2, 'must paginate across 2 pages');
        for (const req of listReqs) {
            assert.equal(req.headers['x-goog-api-key'], 'goog-test-key');
            assert.equal(req.headers.authorization, undefined, 'Google native must NOT send Authorization header');
            assert.equal('key' in req.searchParams, false, 'Google native must NOT put key in URL query');
        }

        const vecModels = await fetchProviderModels('vector', { mode: 'openai-compatible', baseUrl: gBase, apiFormat: 'google', model: '' }, 'goog-test-key');
        assert.equal(vecModels.format, 'google');
        assert.deepEqual(vecModels.ids, ['proxy-unlabeled-model', 'text-embedding-004'], 'vector must include embedContent/batchEmbedContents + unlabeled proxy models');

        // 7b. fetchProviderModels Google Native HTTP error surfaces upstream message summary
        await assert.rejects(
            () => fetchProviderModels('summary', { mode: 'openai-compatible', baseUrl: gBaseV1Beta, model: '' }, 'wrong-key'),
            err => err.status === 403 && err.message.includes('HTTP 403 PERMISSION_DENIED') && err.message.includes('do-not-leak-goog-secret') && err.rawMessage === 'do-not-leak-goog-secret'
        );

        // 7c. fetchProviderModels OpenAI Compatible preserves exact model IDs verbatim
        const oaiModels = await fetchProviderModels('summary', { mode: 'openai-compatible', baseUrl: `${gBase}/oai/v1`, apiFormat: 'openai', model: '' }, 'oai-test-key');
        assert.equal(oaiModels.format, 'openai');
        assert.deepEqual(oaiModels.ids, ['models/custom-oai-id', 'pg/gemini-4-hydrogen']);

        // Non-custom mode throws clear Chinese error
        await assert.rejects(() => fetchProviderModels('summary', { mode: 'tavern' }), /仅自定义副 API/);

        // 7d. generateSummary Google Native: models/ prefix stripping, headers, payload, skipping thought parts
        const beforeGen = gRequests.length;
        const gSumOut = await generateSummary(
            { mode: 'openai-compatible', baseUrl: gBaseV1Beta, apiFormat: 'auto', model: 'models/gemini-2.5-flash' },
            { systemPrompt: 'SYSTEM_RULES', prompt: 'USER_PROMPT', responseLength: 2048 },
            {},
            'goog-test-key'
        );
        assert.equal(gSumOut, '{"ok":true}');
        const genReq = gRequests[beforeGen];
        assert.equal(genReq.pathname, '/v1beta/models/gemini-2.5-flash:generateContent');
        assert.equal(genReq.headers['x-goog-api-key'], 'goog-test-key');
        assert.equal(genReq.headers.authorization, undefined);
        assert.equal('key' in genReq.searchParams, false);
        assert.deepEqual(genReq.body.systemInstruction, { parts: [{ text: 'SYSTEM_RULES' }] });
        assert.deepEqual(genReq.body.contents, [{ role: 'user', parts: [{ text: 'USER_PROMPT' }] }]);
        assert.equal(genReq.body.generationConfig.maxOutputTokens, 2048);
        assert.equal(genReq.body.safetySettings.length, 5);
        assert.ok(genReq.body.safetySettings.every(s => s.threshold === 'BLOCK_NONE'));

        // Without responseLength -> maxOutputTokens omitted
        const beforeNoLen = gRequests.length;
        await generateSummary(
            { mode: 'openai-compatible', baseUrl: gBase, apiFormat: 'google', model: 'gemini-2.5-flash' },
            { systemPrompt: '', prompt: 'USER_ONLY' },
            {},
            'goog-test-key'
        );
        assert.equal('maxOutputTokens' in gRequests[beforeNoLen].body.generationConfig, false);
        assert.equal('systemInstruction' in gRequests[beforeNoLen].body, false);

        // Thinking-only diagnostic
        await assert.rejects(
            () => generateSummary({ mode: 'openai-compatible', baseUrl: gBaseV1Beta, model: 'gemini-thought-only' }, { prompt: 'x' }, {}, 'goog-test-key'),
            /仅返回思考过程/
        );

        // promptFeedback.blockReason SAFETY -> MODEL_REFUSAL
        await assert.rejects(
            () => generateSummary({ mode: 'openai-compatible', baseUrl: gBaseV1Beta, model: 'gemini-prompt-block' }, { prompt: 'x' }, {}, 'goog-test-key'),
            err => err.code === 'MODEL_REFUSAL' && /SAFETY/.test(err.message)
        );

        // finishReason SAFETY -> MODEL_REFUSAL
        await assert.rejects(
            () => generateSummary({ mode: 'openai-compatible', baseUrl: gBaseV1Beta, model: 'gemini-finish-safety' }, { prompt: 'x' }, {}, 'goog-test-key'),
            err => err.code === 'MODEL_REFUSAL' && /SAFETY/.test(err.message)
        );

        // finishReason MAX_TOKENS -> truncation message
        await assert.rejects(
            () => generateSummary({ mode: 'openai-compatible', baseUrl: gBaseV1Beta, model: 'gemini-max-tokens' }, { prompt: 'x' }, {}, 'goog-test-key'),
            /达到上限被截断/
        );

        // HTTP 500 surfaces raw upstream error summary in err.message and preserves rawMessage
        await assert.rejects(
            () => generateSummary({ mode: 'openai-compatible', baseUrl: gBaseV1Beta, model: 'gemini-fail-500' }, { prompt: 'x' }, {}, 'goog-test-key'),
            err => err.status === 500 && err.message.includes('HTTP 500 INTERNAL') && err.message.includes('private-google-upstream-body-xyz') && err.rawMessage === 'private-google-upstream-body-xyz'
        );

        // 7e. embedTexts & testProviderApi in Google Native mode
        const beforeEmbed = gRequests.length;
        const vecs = await embedTexts(
            { mode: 'openai-compatible', baseUrl: gBaseV1Beta, apiFormat: 'google', model: 'models/text-embedding-004' },
            ['hello', 'world'],
            'goog-test-key'
        );
        assert.equal(vecs.length, 2);
        assert.deepEqual([...vecs[0]], [1, 0.5, 0.25]);
        assert.deepEqual([...vecs[1]], [2, 0.5, 0.25]);
        const embedReq = gRequests[beforeEmbed];
        assert.equal(embedReq.pathname, '/v1beta/models/text-embedding-004:batchEmbedContents');
        assert.equal(embedReq.headers['x-goog-api-key'], 'goog-test-key');
        assert.equal(embedReq.headers.authorization, undefined);
        assert.deepEqual(embedReq.body, {
            requests: [
                { model: 'models/text-embedding-004', content: { parts: [{ text: 'hello' }] } },
                { model: 'models/text-embedding-004', content: { parts: [{ text: 'world' }] } }
            ]
        });

        // Single-embedding proxy fallback
        const singleVec = await embedText(
            { mode: 'openai-compatible', baseUrl: gBaseV1Beta, apiFormat: 'google', model: 'proxy-single-embed' },
            'one',
            'goog-test-key'
        );
        assert.equal(singleVec.length, 2);

        // testProviderApi summary & vector in Google Native mode
        assert.equal(
            await testProviderApi('summary', { mode: 'openai-compatible', baseUrl: gBaseV1Beta, model: 'gemini-2.5-flash' }, {}, 'goog-test-key'),
            '连接成功'
        );
        assert.equal(
            await testProviderApi('vector', { mode: 'openai-compatible', baseUrl: gBaseV1Beta, model: 'text-embedding-004' }, {}, 'goog-test-key'),
            '连接成功（向量维数 3）'
        );

        // 7f. EmbeddingService spaceId compatibility & Google key redaction
        const oaiEmbedSvc = new EmbeddingService({
            getConfig: () => ({ mode: 'openai-compatible', baseUrl: 'https://api.example.com', apiFormat: 'auto', model: 'text-embedding-3-small' })
        });
        assert.equal(oaiEmbedSvc.spaceId, '["openai-compatible","https://api.example.com","text-embedding-3-small"]', 'OpenAI spaceId must remain 100% backward compatible');

        const googEmbedSvc = new EmbeddingService({
            getConfig: () => ({ mode: 'openai-compatible', baseUrl: gBaseV1Beta, apiFormat: 'auto', model: 'text-embedding-004' })
        });
        assert.equal(googEmbedSvc.spaceId, JSON.stringify(['openai-compatible', gBaseV1Beta, 'text-embedding-004', 'google']));

        const redactedErr = googEmbedSvc._formatError(new Error('fail Bearer sk-abc x-goog-api-key: AIzaSecret123 https://x?key=AIzaQuery999&a=1'));
        assert.equal(redactedErr.message.includes('sk-abc'), false);
        assert.equal(redactedErr.message.includes('AIzaSecret123'), false);
        assert.equal(redactedErr.message.includes('AIzaQuery999'), false);

        // 7g. Integration: startBackfill with real Google Native HTTP refusal (promptFeedback.blockReason=SAFETY) triggers escaped retry & succeeds
        {
            const projectRoot = new URL('../', import.meta.url);
            let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
            source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
            const gBackfillCfg = { mode: 'openai-compatible', baseUrl: gBaseV1Beta, apiFormat: 'google', model: 'gemini-bf-retry' };
            setSessionApiKey('summary', gBackfillCfg, 'goog-test-key');
            const chat = [
                { is_user: true, name: 'Player', mes: '小王走进东侧仓库。' },
                ...Array.from({ length: 16 }, (_, i) => ({ is_user: i % 2 === 0, name: i % 2 === 0 ? 'Player' : 'Alice', mes: `后续日常 ${i}` }))
            ];
            const context = {
                chatId: 'bf-google-refusal-chat',
                name2: 'Alice',
                characters: [{ name: 'Alice' }],
                chat,
                chatMetadata: {},
                saveMetadata: async () => {},
                saveChat: async () => {}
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
                mountMemoryWand: () => true,
                refreshMemoryPanel: () => {},
                openMemoryCenter: () => true,
                ensureDisplayHideRegex: () => false,
                importGraphJson: async () => ({}),
                exportGraphJson: () => '{}',
                console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error,
                setTimeout: () => 0,
                clearTimeout: () => {},
                toastr: undefined,
                document: { getElementById: () => null, querySelector: () => null },
                jQuery: jquery,
                extension_settings: {
                    'st-epistemic-graph-rag': {
                        enabled: true,
                        recentWindowSize: 16,
                        autoHideCoveredFloors: false,
                        skipRefusedSources: false,
                        summaryApi: gBackfillCfg
                    }
                },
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
                }
            };
            vm.createContext(sandbox);
            vm.runInContext(source, sandbox);
            await readyPromise;
            const beforeBfReqs = gRequests.length;
            await sandbox.startBackfill('gap');
            const bfReqs = gRequests.slice(beforeBfReqs).filter(r => r.pathname === '/v1beta/models/gemini-bf-retry:generateContent');
            assert.equal(bfReqs.length, 2, 'Google Native SAFETY block must trigger auto-escaped retry and succeed on attempt 2');
            assert.equal(graphInstance.facts.size, 1);
            setSessionApiKey('summary', gBackfillCfg, null);
        }
    } finally {
        gServer.close();
    }
}

// 6. buildHttpError API Key 脱敏测试
{
    const redactServer = createServer((req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            error: {
                message: 'Invalid keys sk-test1234567890abcdef and AIzaSyDummySecretKey123456789'
            }
        }));
    });
    await new Promise(resolve => redactServer.listen(0, '127.0.0.1', resolve));
    const { port } = redactServer.address();
    try {
        await assert.rejects(
            () => providerApi.testProviderApi('summary', {
                mode: 'openai-compatible',
                apiFormat: 'openai',
                baseUrl: `http://127.0.0.1:${port}/v1`,
                model: 'gpt-4o-mini',
                apiKey: 'sk-dummy-test-key'
            }),
            err => {
                assert.equal(err.message.includes('sk-test1234567890abcdef'), false, 'err.message 不得泄露 sk- 明文 Key');
                assert.equal(err.message.includes('AIzaSyDummySecretKey123456789'), false, 'err.message 不得泄露 AIza 明文 Key');
                assert.ok(err.message.includes('***'), 'err.message 应包含 *** 脱敏标记');
                return true;
            }
        );
    } finally {
        redactServer.close();
    }
}

console.log('[PASS] verify_provider_api: OpenAI + Google Native + model list + refusal retry all passed');
