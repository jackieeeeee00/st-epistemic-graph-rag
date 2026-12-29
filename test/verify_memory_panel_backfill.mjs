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

// 1. Verify index.js and memory_panel.js source code contracts
const indexSrc = readFileSync(join(__dirname, '../index.js'), 'utf-8');
const panelSrc = readFileSync(join(__dirname, '../memory_panel.js'), 'utf-8');

// Four persisted text fields in index.js defaultSettings and saveConfig
assert.match(indexSrc, /includeTags:\s*''/, 'index.js defaultSettings has includeTags');
assert.match(indexSrc, /includeRegex:\s*''/, 'index.js defaultSettings has includeRegex');
assert.match(indexSrc, /excludeTags:\s*''/, 'index.js defaultSettings has excludeTags');
assert.match(indexSrc, /excludeRegex:\s*''/, 'index.js defaultSettings has excludeRegex');
assert.match(indexSrc, /'includeTags',\s*'includeRegex',\s*'excludeTags',\s*'excludeRegex'/, 'index.js saveConfig allows all 4 fields');

// planSources options pass storyFilter and diagnostics in index.js
assert.match(indexSrc, /planSources\([^,]+,[^,]+,[^,]+,[^,]+,\s*\{\s*tailReserve,\s*storyFilter,\s*diagnostics\s*\}\)/, 'planSources called with storyFilter and diagnostics');
assert.match(indexSrc, /formatBackfillSkipSummary\(lastBackfillDiagnostics\)/, 'formatBackfillSkipSummary used in index.js');

// wandActions exports previewFloor, previewBackfillFloor, formatBackfillSkipSummary
assert.match(indexSrc, /previewFloor\(floorIndex,\s*storyFilter\s*=\s*null\)/, 'wandActions defines previewFloor');
assert.match(indexSrc, /previewBackfillFloor,\s*formatBackfillSkipSummary/, 'wandActions exports previewBackfillFloor and formatBackfillSkipSummary');

// Four persisted fields in memory_panel.js HTML and saving
assert.match(panelSrc, /data-config-field="includeTags"/, 'memory_panel has includeTags input');
assert.match(panelSrc, /data-config-field="includeRegex"/, 'memory_panel has includeRegex input');
assert.match(panelSrc, /data-config-field="excludeTags"/, 'memory_panel has excludeTags input');
assert.match(panelSrc, /data-config-field="excludeRegex"/, 'memory_panel has excludeRegex input');
assert.match(panelSrc, /patch\.includeTags\s*=\s*String\(includeTagsEl\.value/, 'saveSettingsFromPanel saves includeTags');
assert.match(panelSrc, /patch\.includeRegex\s*=\s*String\(includeRegexEl\.value/, 'saveSettingsFromPanel saves includeRegex');
assert.match(panelSrc, /patch\.excludeTags\s*=\s*String\(excludeTagsEl\.value/, 'saveSettingsFromPanel saves excludeTags');
assert.match(panelSrc, /patch\.excludeRegex\s*=\s*String\(excludeRegexEl\.value/, 'saveSettingsFromPanel saves excludeRegex');

// Preview DOM elements in memory_panel.js
assert.match(panelSrc, /data-preview-field="floor"/, 'memory_panel has floor number input');
assert.match(panelSrc, /data-action="previewFloor"/, 'memory_panel has previewFloor button');
assert.match(panelSrc, /data-preview="raw"/, 'memory_panel has raw preview textarea');
assert.match(panelSrc, /data-preview="text"/, 'memory_panel has text preview textarea');
assert.match(panelSrc, /data-preview="reasonBox"/, 'memory_panel has reason box');
assert.match(panelSrc, /data-preview="statusBadge"/, 'memory_panel has status badge');
assert.match(panelSrc, /data-state="skipSummary"/, 'memory_panel has skipSummary container');

// 2. Behavioral verification of previewBackfillFloor & formatBackfillSkipSummary from backfill.js
import { previewBackfillFloor, formatBackfillSkipSummary, planSources } from '../backfill.js';

// Test preview: raw, text, reason
const assistantMsg = {
    is_user: false,
    name: '旁白',
    mes: '<thinking>思考中...</thinking><story>夜色笼罩了整座小镇。</story><ta_plan>下一步计划</ta_plan>'
};

// With includeTags
const res1 = previewBackfillFloor(assistantMsg, { includeTags: 'story' });
assert.equal(res1.ok, true, 'res1 ok');
assert.equal(res1.status, 'matched', 'res1 matched');
assert.equal(res1.text, '夜色笼罩了整座小镇。', 'res1 text correctly extracted');
assert.equal(res1.raw, assistantMsg.mes, 'res1 raw matches input');
assert.match(res1.reason, /提取/, 'res1 reason explains extraction');

// With includeTags not matching
const res2 = previewBackfillFloor(assistantMsg, { includeTags: 'chapter' });
assert.equal(res2.ok, true);
assert.equal(res2.status, 'include_miss');
assert.equal(res2.text, '');
assert.match(res2.reason, /未命中正文包含规则，本楼将跳过/);

// With invalid regex
const res3 = previewBackfillFloor(assistantMsg, { includeRegex: '/(/' });
assert.equal(res3.ok, false);
assert.equal(res3.status, 'invalid_rule');
assert.match(res3.reason, /正则语法错误/);

// User message preservation
const userMsg = { is_user: true, name: '玩家', mes: '我推开大门。' };
const resUser = previewBackfillFloor(userMsg, { includeTags: 'story' });
assert.equal(resUser.ok, true);
assert.equal(resUser.status, 'user_preserved');
assert.equal(resUser.text, '我推开大门。');
assert.match(resUser.reason, /玩家输入始终保留/);

// Diagnostics formatting
const testDiag = {
    skippedFloors: [{ index: 1, reason: '未命中' }, { index: 3, reason: '排除后为空' }],
    includeMissCount: 1,
    excludedEmptyCount: 1,
    defaultEmptyCount: 0
};
const summary = formatBackfillSkipSummary(testDiag);
assert.equal(summary, '1 楼未命中正文包含规则、1 楼排除后为空', 'formatBackfillSkipSummary works as expected');

// 3. Integration: startBackfill 0-candidate accurate explanation vs normal path
{
    const vmSource = indexSrc
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    async function runSmartBackfill({
        chat,
        mode = 'gap',
        recentWindowSize = 16,
        backfillBatchTokens = 0,
        includeTags = '',
        worldInfo = '',
        worldBookData = null,
        handler = null,
        setupGraph = null,
        expectedError = null,
    }) {
        const calls = [];
        const progressLog = [];
        let lastProgressDom = '';
        let panelStateGetter = null;
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                recentWindowSize,
                backfillBatchTokens,
                includeTags,
                autoHideCoveredFloors: false,
                skipRefusedSources: false,
                summaryApi: { mode: 'tavern' },
            },
        };
        const context = {
            chatId: 'bf-empty-reason-chat',
            name2: '林岚',
            characters: [{ name: '林岚' }],
            chat,
            chatMetadata: worldInfo ? { world_info: worldInfo } : {},
            loadWorldInfo: async (name) => (name === worldInfo ? worldBookData : null),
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
                    if (arg === '#eg_backfill_progress' && typeof val === 'string') {
                        lastProgressDom = val;
                        progressLog.push(val);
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
                if (!handler) throw new Error('unexpected model call');
                return handler(opts, calls.length);
            },
            mountMemoryWand: (actions) => { panelStateGetter = actions.getState; return true; },
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            toggleMemoryCenter: () => true,
            isMemoryCenterOpen: () => false,
            createHaroFab: () => ({ mount: () => true, unmount: () => {}, setVisible: () => {}, sync: () => {} }),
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
            },
        };
        vm.createContext(sandbox);
        vm.runInContext(vmSource, sandbox);
        await readyPromise;
        await setupGraph?.(graphInstance);
        if (expectedError) await assert.rejects(sandbox.startBackfill(mode), expectedError);
        else await sandbox.startBackfill(mode);
        const panelState = panelStateGetter ? panelStateGetter() : null;
        return { calls, lastProgressDom, progressLog, panelProgress: panelState?.progress || '', graphInstance };
    }

    // 3a. 10 floors <= recentWindowSize(16): 0 candidates, 0 model calls, accurate message with recent 16 floors
    const chat10 = Array.from({ length: 10 }, (_, i) => ({
        is_user: i % 2 === 1,
        name: i % 2 === 1 ? '访客' : '林岚',
        mes: `第${i}楼剧情内容。`,
    }));
    const empty10 = await runSmartBackfill({ chat: chat10, recentWindowSize: 16 });
    assert.equal(empty10.calls.length, 0, '0-candidate smart backfill must not call summary model');
    assert.equal(empty10.lastProgressDom, empty10.panelProgress, 'drawer and panel progress stay synced');
    assert.match(empty10.panelProgress, /暂无可提取的旧记忆来源/, '0-candidate progress explains empty source list');
    assert.match(empty10.panelProgress, /设置为保留最近 16 楼原文/, '0-candidate progress states recent N-floor reserve setting');
    assert.doesNotMatch(empty10.panelProgress, /回填完成；处理 0 个来源/, 'must not show misleading 0-source completion');
    assert.doesNotMatch(empty10.panelProgress, /所有楼层都在最近|全部.*最近|没有绑定.*世界书|无世界书/, 'must not overclaim');

    // 3b. 20 floors > recentWindowSize(16), bound summary book with 0 valid entries, and outside-window floors skipped by includeTags
    const chat20Filtered = Array.from({ length: 20 }, (_, i) => ({
        is_user: false,
        name: '林岚',
        mes: `<ta_status>{"turn":${i}}</ta_status>没有正文标签的回复${i}`,
    }));
    const empty20Filtered = await runSmartBackfill({
        chat: chat20Filtered,
        recentWindowSize: 16,
        includeTags: 'story',
        worldInfo: 'BoundBook',
        worldBookData: { entries: {} },
    });
    assert.equal(empty20Filtered.calls.length, 0, 'filtered 0-candidate smart backfill must not call summary model');
    assert.match(empty20Filtered.panelProgress, /设置为保留最近 16 楼原文/, 'filtered 0-candidate progress includes recent N-floor reserve setting');
    assert.match(empty20Filtered.panelProgress, /4 楼未命中正文包含规则/, 'filtered 0-candidate progress includes skip diagnostics');
    assert.doesNotMatch(empty20Filtered.panelProgress, /没有绑定.*世界书|无世界书|所有楼层都在最近/, 'must not falsely claim no worldbook or all floors are recent');

    // Short old floors fit into a single token-budgeted batch instead of 4+2 fixed micro-batches.
    const chat22 = Array.from({ length: 22 }, (_, i) => ({
        is_user: i % 2 === 1,
        name: i % 2 === 1 ? '访客' : '林岚',
        mes: `第${i}楼：林岚检查了编号K${i}的钥匙。`,
    }));
    const firstBackfill = await runSmartBackfill({
        chat: chat22,
        recentWindowSize: 16,
        handler: async (opts) => {
            const matches = [...opts.prompt.matchAll(/\[?SOURCE (\d+)\]?\n([\s\S]*?)(?=\n\n\[?SOURCE \d+\]?\n|$)/g)];
            return JSON.stringify({
                items: matches.map((m) => {
                    const idx = Number(m[1]);
                    const line = m[2].trim();
                    const floor = line.match(/第(\d+)楼/)?.[1] || String(idx);
                    return {
                        source: idx,
                        storyTime: `第1天·第${floor}楼`,
                        facts: [{ id: `f${idx}`, content: `林岚在第${floor}楼检查了钥匙。`, quote: line.slice(0, 24) }],
                        participants: ['林岚'],
                        grants: [{ npcId: '林岚', factId: `f${idx}`, sourceType: 'ACTOR', quote: line.slice(0, 24) }],
                    };
                }),
            });
        },
    });
    assert.deepEqual(firstBackfill.calls.map(call => [...call.prompt.matchAll(/^\[?SOURCE \d+\]?$/gm)].length), [6]);
    assert.equal(firstBackfill.graphInstance.facts.size, 6);
    assert.equal(firstBackfill.panelProgress, '回填完成；处理 6 个来源');

    for (const worldInfo of ['', 'Original', 'Other']) {
        const oldId = 'eg-backfill:["book","Original","old",0]:0';
        const result = await runSmartBackfill({
            chat: chat22, worldInfo, worldBookData: { entries: {} }, expectedError: /原总结世界书/,
            setupGraph(graph) {
                graph.events.set(oldId, { id: oldId, backfill: { book: 'Original', refs: [[0, 'stamp']] } });
                graph.facts.set('remembered', { id: 'remembered', eventId: oldId });
            },
        });
        assert.equal(result.calls.length, 0);
        assert.match(result.panelProgress, /原总结世界书/);
        assert.ok(result.graphInstance.facts.has('remembered'));
        assert.ok(result.graphInstance.events.has(oldId));
    }

    const bookChat = [{ is_system: true, name: '甲', mes: '钥匙收在书房。',
        extra: { ta_big_summary_v1: { batch: 'kept', floor: 0 } } }];
    const refs = [[0, backfill.floorStamp(bookChat[0])]];
    const worldBookData = { entries: { 0: { content: '书房有钥匙。',
        extra: { ta_big_summary_v1: { batch: 'kept', index: 0, source: refs } } } } };
    const [currentSource] = backfill.planSources({ chat: bookChat, chatId: 'chat', chatMetadata: { world_info: 'Original' } },
        'Original', worldBookData, true);
    const saveCurrent = graph => graph.events.set(currentSource.key, {
        id: currentSource.key, backfill: { book: 'Original', refs, stamp: currentSource.stamp },
    });
    const current = await runSmartBackfill({ chat: bookChat, mode: 'book', worldInfo: 'Original', worldBookData, setupGraph: saveCurrent });
    assert.equal(current.calls.length, 0);
    assert.match(current.panelProgress, /回填完成/);
    const partial = await runSmartBackfill({
        chat: bookChat, mode: 'book', worldInfo: 'Original', worldBookData, expectedError: /原总结世界书/,
        setupGraph(graph) {
            saveCurrent(graph);
            graph.events.set('missing', { id: 'missing', backfill: { book: 'Original', refs: [[4, 'missing']] } });
        },
    });
    assert.equal(partial.calls.length, 0);
    assert.ok(partial.graphInstance.events.has('missing'));

    const pad = '记录细节。'.repeat(70);
    const changedChat = Array.from({ length: 3 }, (_, i) => ({ name: '甲', is_system: true, mes: '甲拿走第' + i + '把钥匙。' + pad,
        extra: { ta_big_summary_v1: { batch: 'batch' + i, floor: i } } }));
    const allRefs = changedChat.map((m, i) => [i, backfill.floorStamp(m)]);
    const changedBook = { entries: changedChat.map((m, i) => ({ content: m.mes,
        extra: { ta_big_summary_v1: { batch: 'batch' + i, index: 0, source: [allRefs[i]] } } })) };
    const reused = 'eg-backfill:["book","Original","batch0",0]:0';
    const retired = 'eg-backfill:["book","Original","retired",0]:0';
    const setupOld = async graph => {
        for (const [i, id] of [reused, retired].entries()) {
            await graph.ingestEvent({ event: { id, messageId: 2, participants: ['甲'],
                backfill: { book: 'Original', refs: allRefs, stamp: 'old', usable: true } },
                facts: [{ id: 'old' + i, content: '原来的钥匙记录', entities: ['甲'] }],
                epistemicGrants: [{ npcId: '甲', factId: 'old' + i, sourceType: 'ACTOR' }] });
        }
    };
    const reply = opts => JSON.stringify({ items: [...opts.prompt.matchAll(/\[?SOURCE (\d+)\]?\n([^\n]+)/g)].map(([, index, line]) => ({
        source: Number(index), storyTime: '第一天', participants: ['甲'],
        facts: [{ id: 'key', content: line.slice(0, 24), quote: line.slice(0, 24) }], grants: [{ npcId: '甲', factId: 'key', sourceType: 'ACTOR', quote: line.slice(0, 24) }],
    })) });
    const regroupOptions = { chat: changedChat, mode: 'book', backfillBatchTokens: 2000, worldInfo: 'Original', worldBookData: changedBook, setupGraph: setupOld };
    const interrupted = await runSmartBackfill({ ...regroupOptions, expectedError: /simulated disconnect/,
        handler(opts, n) { if (n >= 2) throw Error('simulated disconnect'); return reply(opts); } });
    assert.equal(interrupted.graphInstance.facts.size, 2);
    assert.ok(interrupted.graphInstance.facts.has('old0') && interrupted.graphInstance.facts.has('old1'));
    assert.equal(interrupted.graphInstance.events.get(reused).backfill.refs.length, 3);
    assert.ok(interrupted.graphInstance.events.has(retired));
    const emptyReplacement = await runSmartBackfill({ ...regroupOptions, expectedError: /未提取到可用记忆/,
        handler(opts, n) { return n === 1 ? reply(opts) : JSON.stringify({ items: [{ source: 0, facts: [], grants: [], participants: [] }] }); } });
    assert.ok(emptyReplacement.graphInstance.facts.has('old0') && emptyReplacement.graphInstance.facts.has('old1'));
    const replaced = await runSmartBackfill({ ...regroupOptions, handler: reply });
    assert.equal(replaced.calls.length, 2);
    assert.equal(replaced.graphInstance.facts.size, 3);
    assert.ok(!replaced.graphInstance.events.has(retired) && !replaced.graphInstance.facts.has('old0'));
    assert.equal(replaced.graphInstance.events.get(reused).backfill.refs.length, 1);
    const mismatched = await runSmartBackfill({ ...regroupOptions, expectedError: /原总结世界书/, setupGraph: async graph => {
        await setupOld(graph);
        graph.events.get(reused).backfill.refs = [[0, 'different-floor-stamp']];
    } });
    assert.equal(mismatched.calls.length, 0);
    assert.ok(mismatched.graphInstance.facts.has('old0'));

    // 3d. Book-only mode with 0 candidates keeps existing guidance
    const bookEmpty = await runSmartBackfill({ chat: chat10, mode: 'book' });
    assert.equal(bookEmpty.calls.length, 0);
    assert.equal(bookEmpty.panelProgress, '当前聊天没有绑定大总结世界书，可选择世界书优先补缺');

    // 3e. v0.9.0-dev.13 孤儿总结世界书一键无损解绑 & 恢复按楼层补缺端到端回归
    for (const testCase of [
        { name: 'unbound_empty_world_info', worldInfo: '', expectClearedBinding: false },
        { name: 'dangling_deleted_world_info', worldInfo: 'Original', expectClearedBinding: true },
    ]) {
        const chat20 = Array.from({ length: 20 }, (_, i) => ({
            is_user: i % 2 === 1,
            name: i % 2 === 1 ? '访客' : '林岚',
            mes: `第${i}楼：林岚检查了编号D${i}的档案。`,
        }));
        const calls = [];
        let wandActionsRef = null;
        let saveMetadataCalls = 0;
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                recentWindowSize: 16,
                backfillBatchTokens: 0,
                includeTags: '',
                autoHideCoveredFloors: false,
                skipRefusedSources: false,
                summaryApi: { mode: 'tavern' },
            },
        };
        const context = {
            chatId: `bf-orphan-${testCase.name}`,
            name2: '林岚',
            characters: [{ name: '林岚' }],
            chat: chat20,
            chatMetadata: testCase.worldInfo ? { world_info: testCase.worldInfo } : {},
            loadWorldInfo: async () => null,
            saveMetadata: async () => { saveMetadataCalls++; },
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
                text() { return this; },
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
                const matches = [...opts.prompt.matchAll(/\[?SOURCE (\d+)\]?\n([\s\S]*?)(?=\n\n\[?SOURCE \d+\]?\n|$)/g)];
                return JSON.stringify({
                    items: matches.map((m) => {
                        const idx = Number(m[1]);
                        const line = m[2].trim();
                        const floor = line.match(/第(\d+)楼/)?.[1] || String(idx);
                        return {
                            source: idx,
                            storyTime: `第1天·第${floor}楼`,
                            facts: [{ id: `new_f_${floor}`, content: `林岚在第${floor}楼检查了档案。`, quote: line.slice(0, 24) }],
                            participants: ['林岚'],
                            grants: [{ npcId: '林岚', factId: `new_f_${floor}`, sourceType: 'ACTOR', quote: line.slice(0, 24) }],
                        };
                    }),
                });
            },
            mountMemoryWand: (actions) => { wandActionsRef = actions; return true; },
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            toggleMemoryCenter: () => true,
            isMemoryCenterOpen: () => false,
            createHaroFab: () => ({ mount: () => true, unmount: () => {}, setVisible: () => {}, sync: () => {} }),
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
            },
        };
        vm.createContext(sandbox);
        vm.runInContext(vmSource, sandbox);
        await readyPromise;

        const oldId = 'eg-backfill:["book","Original","old",0]:0';
        const oldRefs = [[0, backfill.floorStamp(chat20[0])], [1, backfill.floorStamp(chat20[1])]];
        await graphInstance.ingestEvent({
            event: {
                id: oldId,
                messageId: 1,
                participants: ['林岚'],
                backfill: { book: 'Original', refs: oldRefs, stamp: 'old-book-stamp', usable: true },
            },
            facts: [{ id: 'remembered-old-fact', content: '旧总结记录：林岚在走廊找到了铜钥匙。', entities: ['林岚'] }],
            epistemicGrants: [{ npcId: '林岚', factId: 'remembered-old-fact', sourceType: 'ACTOR' }],
        });

        // 1. 未点解绑前，直接跑智能补缺应按保护规则报错并保留旧记忆
        await assert.rejects(sandbox.startBackfill('gap'), /原总结世界书/);
        assert.equal(calls.length, 0, `${testCase.name}: 解绑前不应调用模型`);
        assert.ok(graphInstance.facts.has('remembered-old-fact'), `${testCase.name}: 报错后旧记忆必须保留`);
        assert.equal(
            wandActionsRef.getState().inspector.hasOrphanedSummaryBook,
            true,
            `${testCase.name}: 应检测到孤儿总结世界书`
        );

        // 2. 点击一键解绑后，旧记忆与 coveredFloors 完整保留，失效绑定被清理，hasOrphanedSummaryBook 归零
        const detachRes = await wandActionsRef.detachOrphanedSummaryBook();
        assert.equal(detachRes.ok, true);
        assert.equal(detachRes.detachedEvents, 1);
        assert.equal(detachRes.preservedFloors, 2);
        assert.equal(detachRes.clearedBrokenBinding, testCase.expectClearedBinding);
        if (testCase.expectClearedBinding) {
            assert.equal(context.chatMetadata.world_info, '', '失效的 world_info 绑定应被清空');
            assert.ok(saveMetadataCalls >= 1, '应调用 saveMetadata 持久化清空后的绑定');
        }
        assert.ok(graphInstance.facts.has('remembered-old-fact'), `${testCase.name}: 解绑后旧记忆 100% 保留`);
        assert.ok(graphInstance.coveredFloors.has(0) && graphInstance.coveredFloors.has(1), `${testCase.name}: coveredFloors 应保留 F0..F1`);
        const detachedEv = graphInstance.events.get(oldId);
        assert.equal(detachedEv.backfill, undefined, '解绑后应移除 event.backfill');
        assert.equal(detachedEv.detachedFromBook, 'Original', '解绑后应记录 detachedFromBook');
        assert.deepEqual([...detachedEv.coveredPairFloors], [0, 1], '解绑后应写入升序 coveredPairFloors');
        assert.equal(wandActionsRef.getState().inspector.hasOrphanedSummaryBook, false, '解绑后 hasOrphanedSummaryBook 应为 false');

        // 3. 紧接着跑智能补缺顺利成功，且仅提取未覆盖的 F2..F3，不重复提取 F0..F1
        await sandbox.startBackfill('gap');
        assert.equal(calls.length, 1, `${testCase.name}: 应仅发起 1 批补缺请求`);
        const promptText = calls[0].prompt;
        assert.ok(!promptText.includes('编号D0') && !promptText.includes('编号D1'), `${testCase.name}: 不应重复提取已覆盖的 F0..F1`);
        assert.ok(promptText.includes('编号D2') && promptText.includes('编号D3'), `${testCase.name}: 应提取未覆盖的 F2..F3`);
        assert.ok(graphInstance.facts.has('remembered-old-fact'), `${testCase.name}: 补缺完成后旧记忆仍保留`);
        assert.ok(graphInstance.facts.size >= 3, `${testCase.name}: 应包含旧记忆与新补缺的 F2/F3 记忆`);
    }
}

console.log('[PASS] verify_memory_panel_backfill: 4 persisted fields, preview raw/text/reason, skip diagnostics, empty smart-backfill reason, and panel contracts');
