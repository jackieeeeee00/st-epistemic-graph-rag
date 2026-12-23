import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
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
const panelSrc = readFileSync(join(__dirname, '../memory_panel.js'), 'utf-8');

// 1. estimateTokens mixed CJK / English / punctuation
assert.equal(backfill.estimateTokens(''), 0);
assert.equal(backfill.estimateTokens(null), 0);
assert.equal(backfill.estimateTokens(undefined), 0);
{
    const cn = backfill.estimateTokens('林岚在图书馆发现了密信。');
    assert.ok(cn >= 12 && cn <= 16, `expected CJK token estimate ~13, got ${cn}`);
    const en = backfill.estimateTokens('hello world 12345');
    // 13 alnum * 0.28 + 2 spaces * 0.5 = 4.64 -> ceil 5
    assert.ok(en >= 4 && en <= 8, `expected ASCII token estimate ~5, got ${en}`);
    const mixed = backfill.estimateTokens('林岚 checked the archive 2026.');
    assert.ok(mixed > 8 && mixed < 20, `expected mixed estimate ~12, got ${mixed}`);
}

// 2. resolveBackfillBudget auto & manual modes + clamping
{
    const gemini = backfill.resolveBackfillBudget({ model: 'gemini-2.5-pro' });
    assert.equal(gemini.mode, 'auto');
    assert.equal(gemini.inputTokens, 100000);
    assert.equal(gemini.maxOutputTokens, 65536);
    assert.equal(gemini.isThinkingModel, true);
    assert.equal(gemini.maxCount, 24);

    const claude = backfill.resolveBackfillBudget({ model: 'claude-sonnet-4-20250514' });
    assert.equal(claude.inputTokens, 100000);
    assert.equal(claude.maxOutputTokens, 32768);
    assert.equal(claude.isThinkingModel, true);

    const gpt5 = backfill.resolveBackfillBudget({ model: 'gpt-5' });
    assert.equal(gpt5.inputTokens, 100000);
    assert.equal(gpt5.maxOutputTokens, 32768);
    assert.equal(gpt5.isThinkingModel, true);

    const deepseek = backfill.resolveBackfillBudget({ model: 'deepseek-chat' });
    assert.equal(deepseek.inputTokens, 48000);
    assert.equal(deepseek.maxOutputTokens, 8192);
    assert.equal(deepseek.maxCount, 24);

    const unknownWithCtx = backfill.resolveBackfillBudget({ model: 'custom-model', maxContext: 16000 });
    assert.equal(unknownWithCtx.inputTokens, Math.floor(16000 * 0.65));
    assert.equal(unknownWithCtx.maxOutputTokens, 16384);

    const clampedByCtx = backfill.resolveBackfillBudget({ model: 'gemini-2.5-flash', maxContext: 20000 });
    assert.equal(clampedByCtx.inputTokens, Math.floor(20000 * 0.7));

    const unknownDefault = backfill.resolveBackfillBudget({});
    assert.equal(unknownDefault.inputTokens, 32000);

    const manual100k = backfill.resolveBackfillBudget({ batchTokens: 100000, model: 'deepseek-chat', maxContext: 8000 });
    assert.equal(manual100k.mode, 'manual');
    assert.equal(manual100k.inputTokens, 100000);

    const manualLow = backfill.resolveBackfillBudget({ batchTokens: 100 });
    assert.equal(manualLow.inputTokens, 1500);

    const manualHigh = backfill.resolveBackfillBudget({ batchTokens: 999999 });
    assert.equal(manualHigh.inputTokens, 200000);
}

// 3. nextBatch token mode + legacy backward compatibility
{
    const mockGraph = { events: new Map() };
    const longText = '林岚在古老的图书馆里翻阅着尘封的档案记录。'.repeat(60); // ~1320 chars/tokens
    const sources = Array.from({ length: 10 }, (_, i) => ({
        key: `k${i}`,
        stamp: `s${i}`,
        text: `第${i}楼：${longText}`,
    }));

    // Legacy numeric signature still stops at (2, 3600)
    const legacy = backfill.nextBatch(sources, mockGraph, 2, 3600);
    assert.equal(legacy.length, 2);

    // Token mode with 100k budget fits all 10 long sources in one batch
    const bigBatch = backfill.nextBatch(sources, mockGraph, {
        maxTokens: 100000,
        overheadTokens: 900,
        perSourceOverheadTokens: 32,
        maxCount: 80,
    });
    assert.equal(bigBatch.length, 10);

    // Token mode with smaller budget (e.g., 5000 tokens) packs ~3 sources
    const smallTokenBatch = backfill.nextBatch(sources, mockGraph, {
        maxTokens: 5000,
        overheadTokens: 900,
        perSourceOverheadTokens: 32,
        maxCount: 80,
    });
    assert.ok(smallTokenBatch.length >= 2 && smallTokenBatch.length <= 4, `expected 2..4 sources, got ${smallTokenBatch.length}`);

    // Short sources bounded by maxCount
    const shortSources = Array.from({ length: 100 }, (_, i) => ({ key: `s${i}`, stamp: '1', text: '短楼' }));
    const countCapped = backfill.nextBatch(shortSources, mockGraph, {
        maxTokens: 100000,
        overheadTokens: 900,
        perSourceOverheadTokens: 32,
        maxCount: 80,
    });
    assert.equal(countCapped.length, 80);

    // Oversized single source still admitted as 1-item batch
    const huge = [{ key: 'huge', stamp: '1', text: '字'.repeat(10000) }];
    const hugeBatch = backfill.nextBatch(huge, mockGraph, { maxTokens: 2000, overheadTokens: 900 });
    assert.equal(hugeBatch.length, 1);
}

// 4. splitSource preserves 6000-char slicing, and multiple parts of same floor pack into one token batch
{
    const longMsg = '甲'.repeat(13000);
    const planned = backfill.planSources({
        chat: [{ is_user: false, name: '林岚', mes: longMsg }],
        chatId: 'split-chat',
        chatMetadata: {},
    });
    assert.equal(planned.length, 3, '13000-char floor still splits into 3 chunks of <= 6000');
    assert.equal(planned[0].partIndex, 0);
    assert.equal(planned[1].partIndex, 1);
    assert.equal(planned[2].partIndex, 2);

    const mockGraph = { events: new Map() };
    const packedParts = backfill.nextBatch(planned, mockGraph, {
        maxTokens: 100000,
        overheadTokens: 900,
        perSourceOverheadTokens: 32,
        maxCount: 80,
    });
    assert.equal(packedParts.length, 3, 'all 3 parts of long floor pack into one token batch');
}

// 5. End-to-end startBackfill tests (100k batching, binary split + adaptive shrink, MODEL_REFUSAL binary -> single escape, 429 backoff + abort, max_tokens 400 fallback)
const vmSource = indexSrc
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

async function runBackfillScenario({
    chat,
    backfillBatchTokens = 0,
    summaryApi = { mode: 'openai-compatible', baseUrl: 'https://example.com/v1', model: 'gemini-2.5-pro' },
    skipRefusedSources = false,
    handler,
    onProgress = null,
    expectedError = null,
}) {
    const calls = [];
    const progressLog = [];
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            recentWindowSize: 0,
            backfillBatchTokens,
            autoHideCoveredFloors: false,
            skipRefusedSources,
            summaryApi,
        },
    };
    const context = {
        chatId: 'budget-test-chat',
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
    let wandActions = null;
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
                if (arg === '#eg_backfill_progress' && typeof val === 'string') {
                    progressLog.push(val);
                    onProgress?.(val, sandbox, wandActions);
                }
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
        generateSummary: async (_cfg, opts) => {
            calls.push(opts);
            return handler(opts, calls.length, sandbox);
        },
        mountMemoryWand: (actions) => { wandActions = actions; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        toggleMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        createHaroFab: () => ({ mount: () => true, unmount: () => {}, setVisible: () => {}, sync: () => {} }),
        ensureDisplayHideRegex: () => false,
        importGraphJson: async () => ({}),
        exportGraphJson: () => '{}',
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, AbortController,
        setTimeout,
        clearTimeout,
        toastr: undefined,
        document: { getElementById: (id) => (id === 'eg_panel_root' ? {} : null), querySelector: () => null },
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
    if (expectedError) await assert.rejects(sandbox.startBackfill('gap'), expectedError);
    else await sandbox.startBackfill('gap');
    return { calls, progressLog, graphInstance };
}

function makeReply(prompt) {
    const matches = [...prompt.matchAll(/\[?SOURCE (\d+)\]?\n([\s\S]*?)(?=\n\n\[?SOURCE \d+\]?\n|$)/g)];
    return JSON.stringify({
        items: matches.map((m) => {
            const idx = Number(m[1]);
            const line = m[2].trim();
            const floor = line.match(/第(\d+)楼/)?.[1] || String(idx);
            return {
                source: idx,
                storyTime: `第1天·第${floor}楼`,
                facts: [{ id: `f${idx}`, content: `林岚在第${floor}楼记录了线索。`, quote: line.slice(0, 24) }],
                participants: ['林岚'],
                grants: [{ npcId: '林岚', factId: `f${idx}`, sourceType: 'ACTOR', quote: line.slice(0, 24) }],
            };
        }),
    });
}

// 5a. 100k token budget packs 12 long floors (~1600 chars each) into 1 single request
{
    const pad = '在旧档案室里仔细核对当年的借阅记录。'.repeat(80);
    const chat12 = Array.from({ length: 12 }, (_, i) => ({
        is_user: false,
        name: '林岚',
        mes: `第${i}楼：林岚检查了档案。${pad}`,
    }));
    const res = await runBackfillScenario({
        chat: chat12,
        backfillBatchTokens: 100000,
        handler: async (opts) => makeReply(opts.prompt),
    });
    assert.equal(res.calls.length, 1, '12 floors fit in 1 batch under 100k budget');
    assert.equal([...res.calls[0].prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length, 12);
    assert.ok(res.calls[0].responseLength >= 4096, 'dynamic responseLength passed');
    assert.equal(res.graphInstance.facts.size, 12);
    assert.ok(res.progressLog.some(p => /本批 12 条，约 .* tokens/.test(p)), 'progress shows batch count & token estimate');
}

// 5b. Truncation / MAX_TOKENS binary-splits batch (8 -> 4) and adapts subsequent batch size
{
    const chat8 = Array.from({ length: 8 }, (_, i) => ({
        is_user: false,
        name: '林岚',
        mes: `第${i}楼：林岚在档案馆查到了编号${i}的密信。`,
    }));
    const batchSizes = [];
    const res = await runBackfillScenario({
        chat: chat8,
        backfillBatchTokens: 100000,
        handler: async (opts) => {
            const count = [...opts.prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length;
            batchSizes.push(count);
            if (count > 4) {
                const err = new Error('输出达到上限被截断');
                err.code = 'MAX_TOKENS';
                throw err;
            }
            return makeReply(opts.prompt);
        },
    });
    assert.deepEqual(batchSizes, [8, 4, 4], '8 splits to 4, then adaptive maxCount keeps next batch at 4');
    assert.equal(res.graphInstance.facts.size, 8);
}

// 5c. MODEL_REFUSAL on multi-item batch binary-splits first, only escapes the single offending floor, does not skip clean floors, and does NOT shrink subsequent clean batch capacity
{
    const chat10 = Array.from({ length: 10 }, (_, i) => ({
        is_user: false,
        name: '林岚',
        mes: i === 1 ? `第${i}楼：敏感冲突场景需要脱敏。` : `第${i}楼：林岚在书房整理笔记。`,
    }));
    const seenAttempts = [];
    const res = await runBackfillScenario({
        chat: chat10,
        backfillBatchTokens: 100000,
        skipRefusedSources: true,
        handler: async (opts) => {
            const isEscaped = opts.prompt.includes('ARCHIVE ENCODING NOTICE');
            const count = [...opts.prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length;
            seenAttempts.push({ count, isEscaped });
            if (!isEscaped && (opts.prompt.includes('敏感冲突') || (count > 1 && opts.prompt.includes('第1楼')))) {
                const err = new Error('Safety blocked');
                err.code = 'MODEL_REFUSAL';
                throw err;
            }
            if (isEscaped) {
                const err = new Error('Safety blocked even escaped');
                err.code = 'MODEL_REFUSAL';
                throw err;
            }
            return makeReply(opts.prompt);
        },
    });
    assert.ok(seenAttempts.some(a => a.count === 10 && !a.isEscaped), 'initial 10-item attempt');
    assert.ok(seenAttempts.every(a => !(a.count > 1 && a.isEscaped)), 'never \\uXXXX-escapes a multi-item batch');
    assert.ok(seenAttempts.some(a => a.count === 1 && a.isEscaped), 'only escapes single offending source');
    assert.ok(seenAttempts.some(a => a.count === 8 && !a.isEscaped), 'remaining 8 clean floors stay in 1 large batch without capacity throttling');
    assert.equal(res.graphInstance.facts.size, 9, 'clean floors 0 and 2..9 all saved without skipping');
}

// 5d. HTTP 429 Retry-After backoff succeeds on retry, and AbortSignal cancels wait immediately
{
    const chat2 = Array.from({ length: 2 }, (_, i) => ({
        is_user: false,
        name: '林岚',
        mes: `第${i}楼：林岚记录了天气变化。`,
    }));
    let attempts = 0;
    const res = await runBackfillScenario({
        chat: chat2,
        handler: async (opts) => {
            attempts++;
            if (attempts === 1) {
                const err = new Error('API 请求失败 (HTTP 429)');
                err.status = 429;
                err.retryAfterMs = 20;
                throw err;
            }
            return makeReply(opts.prompt);
        },
    });
    assert.equal(attempts, 2);
    assert.equal(res.graphInstance.facts.size, 2);
    assert.ok(res.progressLog.some(p => p.includes('429')), 'progress reports 429 wait');

    // Abort mid-wait during 429 backoff timer
    let abortedRes = null;
    let stopScheduled = false;
    try {
        await runBackfillScenario({
            chat: chat2,
            onProgress: (p, _sb, actions) => {
                if (p.includes('429') && !stopScheduled) {
                    stopScheduled = true;
                    setTimeout(() => actions?.stop?.(), 10);
                }
            },
            handler: async () => {
                const err = new Error('API 请求失败 (HTTP 429)');
                err.status = 429;
                err.retryAfterMs = 10000;
                throw err;
            },
        });
        abortedRes = 'stopped-cleanly';
    } catch (e) {
        abortedRes = e;
    }
    assert.equal(abortedRes, 'stopped-cleanly', 'stopBackfill aborts 429 backoff wait mid-timer');
}

// 5e. HTTP 400 max_tokens error triggers immediate retry without responseLength
{
    const chat2 = Array.from({ length: 2 }, (_, i) => ({
        is_user: false,
        name: '林岚',
        mes: `第${i}楼：林岚检查了门锁。`,
    }));
    const seenResponseLengths = [];
    const res = await runBackfillScenario({
        chat: chat2,
        handler: async (opts) => {
            seenResponseLengths.push(opts.responseLength);
            if (opts.responseLength !== undefined) {
                const err = new Error('API 请求失败 (HTTP 400)');
                err.status = 400;
                err.rawMessage = 'max_tokens exceeds model limit';
                throw err;
            }
            return makeReply(opts.prompt);
        },
    });
    assert.equal(seenResponseLengths.length, 2);
    assert.ok(seenResponseLengths[0] > 0);
    assert.equal(seenResponseLengths[1], undefined);
    assert.equal(res.graphInstance.facts.size, 2);
}

// 5f. decodeBatch validation error without err.code triggers binary split and succeeds
{
    const chat4 = Array.from({ length: 4 }, (_, i) => ({
        is_user: false,
        name: '林岚',
        mes: `第${i}楼：林岚核对了档案编号D${i}。`,
    }));
    const batchSizes = [];
    const res = await runBackfillScenario({
        chat: chat4,
        backfillBatchTokens: 100000,
        handler: async (opts) => {
            const count = [...opts.prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length;
            batchSizes.push(count);
            if (count > 2) {
                // Triggers decodeBatch error (length mismatch without explicit source index, no err.code)
                return JSON.stringify({
                    items: [{ facts: [], participants: [], grants: [] }],
                });
            }
            return makeReply(opts.prompt);
        },
    });
    assert.deepEqual(batchSizes, [4, 2, 2], 'decodeBatch validation error binary-splits 4 -> 2 and finishes remaining 2');
    assert.equal(res.graphInstance.facts.size, 4);
}

// 6. memory_panel.js backfillBatchTokens UI rendering & clamping save contract
{
    assert.match(panelSrc, /data-config-field="backfillBatchTokens"/, 'memory_panel renders backfillBatchTokens field');
    assert.match(panelSrc, /patch\.backfillBatchTokens\s*=\s*backfillBatchTokens/, 'saveSettingsFromPanel saves backfillBatchTokens');
    assert.match(indexSrc, /'backfillBatchTokens'/, 'index.js saveConfig allows backfillBatchTokens');

    const vmPanelSrc = panelSrc
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    const savedPatches = [];
    const elements = new Map();
    const fakeInput = {
        value: '250000',
        checked: false,
    };
    elements.set('[data-config-field="backfillBatchTokens"]', fakeInput);
    const fakePanel = {
        querySelector: (sel) => elements.get(sel) || null,
        querySelectorAll: () => [],
    };
    const panelSandbox = {
        console, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error,
        document: {
            getElementById: () => fakePanel,
            querySelector: () => null,
            activeElement: null,
        },
        setTimeout: () => 0,
        clearTimeout: () => {},
    };
    vm.createContext(panelSandbox);
    vm.runInContext(vmPanelSrc, panelSandbox);
    const html = panelSandbox.backfillTabHtml({ settings: { backfillBatchTokens: 100000 } });
    assert.match(html, /data-config-field="backfillBatchTokens"[^>]*value="100000"/, 'backfillTabHtml renders 100000');

    panelSandbox.__fakePanel = fakePanel;
    panelSandbox.__saveConfig = async (patch) => { savedPatches.push(patch); };
    vm.runInContext('popup = { dlg: { querySelector: () => __fakePanel } }; actions = { saveConfig: __saveConfig };', panelSandbox);
    await panelSandbox.saveSettingsFromPanel();
    assert.equal(savedPatches.length, 1);
    assert.equal(savedPatches[0].backfillBatchTokens, 200000, 'saveSettingsFromPanel clamps > 200000 to 200000');
    assert.equal(fakeInput.value, '200000');

    fakeInput.value = '500';
    await panelSandbox.saveSettingsFromPanel();
    assert.equal(savedPatches[1].backfillBatchTokens, 1500, 'saveSettingsFromPanel clamps 500 to 1500');

    fakeInput.value = '0';
    await panelSandbox.saveSettingsFromPanel();
    assert.equal(savedPatches[2].backfillBatchTokens, 0, 'saveSettingsFromPanel preserves 0 (auto)');
}

console.log('[PASS] verify_backfill_token_budget: token estimation, budget resolution, 100k batching, binary split, 429 backoff, and panel clamping passed');
