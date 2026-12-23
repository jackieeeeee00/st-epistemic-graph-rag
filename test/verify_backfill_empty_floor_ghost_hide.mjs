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

const {
    floorStamp,
    planSources,
    nextBatch,
    decodeBatch,
    isBackfillItemUsable,
    updateCoverage
} = backfill;
const {
    GHOST_HIDE_META_KEY,
    computeSteppedHideTargets
} = ghostHide;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 1. 500-floor simulation (250 user + 250 char): legitimate empty-fact floors are usable & continuously ghost-hidden
{
    const chat = Array.from({ length: 500 }, (_, i) => {
        const isUser = i % 2 === 1;
        return {
            is_user: isUser,
            is_system: false,
            name: isUser ? '玩家' : '林岚',
            mes: isUser
                ? `第${i}楼玩家简短回应：嗯，我知道了。`
                : (i % 10 === 0
                    ? `第${i}楼剧情推进：林岚在走廊尽头拾起了一枚编号为${i}的黄铜钥匙。`
                    : `第${i}楼日常过渡：林岚整理了一下衣领，继续往前走。`),
            extra: {}
        };
    });
    const ctx = { chat, chatId: 'sim-500', getCurrentChatId: () => 'sim-500', chatMetadata: {} };
    const sources = planSources(ctx, '', null, false, { tailReserve: 16 });
    assert.equal(sources.length, 484, '500 floors with tailReserve=16 yields 484 sources');

    const graph = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    while (true) {
        const batch = nextBatch(sources, graph, { maxTokens: 16000, maxCount: 64 });
        if (!batch.length) break;
        const items = batch.map((s, idx) => {
            const floorIdx = s.refs[0][0];
            if (floorIdx % 2 === 0 && floorIdx % 10 === 0) {
                const quote = `林岚在走廊尽头拾起了一枚编号为${floorIdx}的黄铜钥匙`;
                return {
                    source: idx,
                    storyTime: '第1天·夜晚',
                    location: '走廊',
                    facts: [{
                        id: 'f1',
                        content: `林岚拾起了编号为${floorIdx}的黄铜钥匙。`,
                        quote,
                        entities: ['林岚', '黄铜钥匙'],
                        keywords: ['黄铜钥匙'],
                        subtle: false,
                        isSecret: false,
                        anchor: '',
                        requiresAbilities: []
                    }],
                    participants: ['林岚'],
                    grants: [{ npcId: '林岚', factId: 'f1', sourceType: 'ACTOR', quote }]
                };
            }
            return {
                source: idx,
                storyTime: '第1天·夜晚',
                location: '走廊',
                facts: [],
                participants: [],
                grants: []
            };
        });
        const decoded = decodeBatch(JSON.stringify({ items }), batch);
        for (const item of decoded) {
            assert.equal(item.attemptedFacts, item.facts.length > 0 ? 1 : 0);
            assert.equal(item.skippedFacts, 0);
            item.event.backfill.usable = isBackfillItemUsable(item);
            assert.equal(item.event.backfill.usable, true, `source ${item.event.id} should be usable`);
            await graph.ingestEvent(item);
        }
    }
    updateCoverage(graph, sources);
    assert.equal(graph.coveredFloors.size, 484, 'all 484 sources (user + transitional char + factful char) are covered');

    const targets = computeSteppedHideTargets(chat, graph, {
        recentWindow: 16,
        steppedWindow: true,
        stepSize: 6
    });
    assert.equal(targets.length, 480, 'all 480 floors outside the 16-floor stepped window are targeted for ghost hide');
    assert.deepEqual(targets, Array.from({ length: 480 }, (_, i) => i), 'ghost hide targets are strictly contiguous without skipping user or empty char floors');
}

// 2. Protection for floors where all extracted facts fail quote verification
{
    const chat = [
        { is_user: false, is_system: false, name: '林岚', mes: '林岚把银色怀表放进了抽屉。', extra: {} },
        { is_user: false, is_system: false, name: '林岚', mes: '林岚推开窗户看着外面的雨。', extra: {} },
        { is_user: true, is_system: false, name: '玩家', mes: '尾楼2', extra: {} },
        { is_user: false, is_system: false, name: '林岚', mes: '尾楼3', extra: {} },
        { is_user: true, is_system: false, name: '玩家', mes: '尾楼4', extra: {} },
        { is_user: false, is_system: false, name: '林岚', mes: '尾楼5', extra: {} }
    ];
    const batch = [
        { key: '["chat",0]', stamp: floorStamp(chat[0]), refs: [[0, floorStamp(chat[0])]], text: `林岚: ${chat[0].mes}`, book: '' },
        { key: '["chat",1]', stamp: floorStamp(chat[1]), refs: [[1, floorStamp(chat[1])]], text: `林岚: ${chat[1].mes}`, book: '' }
    ];
    const raw = JSON.stringify({
        items: [
            {
                source: 0,
                storyTime: '第1天·夜',
                facts: [{ id: 'f0', content: '林岚收起怀表。', quote: '林岚把银色怀表放进了抽屉' }],
                participants: ['林岚'],
                grants: []
            },
            {
                source: 1,
                storyTime: '第1天·夜',
                facts: [{ id: 'f1', content: '林岚在地下室发现密道。', quote: '完全不存在于原文的引文' }],
                participants: ['林岚'],
                grants: []
            }
        ]
    });
    const decoded = decodeBatch(raw, batch);
    assert.equal(decoded[0].attemptedFacts, 1);
    assert.equal(decoded[0].skippedFacts, 0);
    assert.equal(isBackfillItemUsable(decoded[0]), true, 'valid source in mixed batch is usable');

    assert.equal(decoded[1].attemptedFacts, 1);
    assert.equal(decoded[1].skippedFacts, 1);
    assert.equal(decoded[1].facts.length, 0);
    assert.equal(isBackfillItemUsable(decoded[1]), false, 'all-quote-failed source must NOT be marked usable');

    const graph = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    for (const item of decoded) {
        item.event.backfill.usable = isBackfillItemUsable(item);
        await graph.ingestEvent(item);
    }
    updateCoverage(graph, batch);
    assert.equal(graph.coveredFloors.has(0), true, 'valid floor 0 is covered');
    assert.equal(graph.coveredFloors.has(1), false, 'quote-failed floor 1 must NOT be covered');
    const targets = computeSteppedHideTargets(chat, graph, { recentWindow: 4, steppedWindow: false });
    assert.deepEqual(targets, [0], 'quote-failed floor 1 must NOT be ghost-hidden');
}

// 3. Protection for worldbook summary entries with 0 facts
{
    const bookItem = {
        event: {
            id: 'book:0',
            messageId: 10,
            participants: [],
            backfill: { stamp: 'b1', refs: [[0, 's0'], [1, 's1']], book: 'TRANS-AM L1' }
        },
        facts: [],
        epistemicGrants: [],
        attemptedFacts: 0,
        skippedFacts: 0
    };
    assert.equal(isBackfillItemUsable(bookItem), false, 'worldbook entry with 0 facts must NEVER be usable');
    const graph = { events: new Map([['book:0', { backfill: { stamp: 'b1', refs: [[0, 's0'], [1, 's1']], book: 'TRANS-AM L1', usable: isBackfillItemUsable(bookItem) } }]]), coveredFloors: new Map() };
    updateCoverage(graph, [{ key: 'book:0', stamp: 'b1', refs: [[0, 's0'], [1, 's1']], book: 'TRANS-AM L1' }]);
    assert.equal(graph.coveredFloors.size, 0, 'unusable worldbook entry must not cover raw floors');
}

// 4. nextBatch unlocks usable === false while keeping backwards compatibility
{
    const s0 = { key: 'k0', stamp: 'st0', refs: [[0, 'f0']], text: 'floor 0' };
    const s1 = { key: 'k1', stamp: 'st1', refs: [[1, 'f1']], text: 'floor 1' };
    const graph = { events: new Map(), coveredFloors: new Map() };

    graph.events.set('k0', { backfill: { stamp: 'st0', usable: false } });
    assert.deepEqual(nextBatch([s0, s1], graph, { maxTokens: 8000 }), [s0, s1], 'token mode retries usable:false');
    assert.deepEqual(nextBatch([s0, s1], graph, 2, 3600), [s0, s1], 'legacy count/char mode retries usable:false');

    graph.events.set('k0', { backfill: { stamp: 'st0', usable: true } });
    assert.deepEqual(nextBatch([s0, s1], graph, { maxTokens: 8000 }), [s1], 'token mode skips usable:true');
    assert.deepEqual(nextBatch([s0, s1], graph, 2, 3600), [s1], 'legacy mode skips usable:true');

    graph.events.set('k0', { backfill: { stamp: 'st0' } });
    assert.deepEqual(nextBatch([s0, s1], graph, { maxTokens: 8000 }), [s1], 'token mode skips legacy receipt without usable field');
    assert.deepEqual(nextBatch([s0, s1], graph, 2, 3600), [s1], 'legacy mode skips legacy receipt without usable field');
}

// 5. Integration test via index.js VM: mixed valid + legitimate empty user + quote-failed floor, no infinite loop & tail sync
{
    const indexSrc = readFileSync(join(__dirname, '../index.js'), 'utf-8');
    const vmSource = indexSrc
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const chat = Array.from({ length: 24 }, (_, i) => {
        const isUser = i % 2 === 1;
        if (i === 0) {
            return { is_user: false, is_system: false, name: '林岚', mes: '林岚在桌角留下了一张红色车票。', extra: {} };
        }
        if (i === 2) {
            return { is_user: false, is_system: false, name: '林岚', mes: '林岚只是安静地喝了一口茶。', extra: {} };
        }
        return {
            is_user: isUser,
            is_system: false,
            name: isUser ? '玩家' : '林岚',
            mes: isUser ? `第${i}楼玩家：好的。` : `第${i}楼过渡：林岚点了点头。`,
            extra: {}
        };
    });

    const calls = [];
    const progressLog = [];
    let lastProgressDom = '';
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            recentWindowSize: 16,
            steppedWindow: false,
            backfillBatchTokens: 0,
            autoHideCoveredFloors: true,
            skipRefusedSources: false,
            summaryApi: { mode: 'tavern' },
        },
    };
    const context = {
        chatId: 'vm-empty-ghost-chat',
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
            assert.ok(calls.length <= 2, 'must not enter an infinite retry loop for unusable sources');
            // 8 sources (floors 0..7) fit in 1 batch
            const items = Array.from({ length: 8 }, (_, idx) => {
                if (idx === 0) {
                    return {
                        source: 0,
                        storyTime: '第1天·上午',
                        facts: [{ id: 't1', content: '林岚留下红色车票。', quote: '林岚在桌角留下了一张红色车票' }],
                        participants: ['林岚'],
                        grants: []
                    };
                }
                if (idx === 2) {
                    return {
                        source: 2,
                        storyTime: '第1天·上午',
                        facts: [{ id: 'bad', content: '幻觉事实。', quote: '完全不存在的幻觉引文' }],
                        participants: ['林岚'],
                        grants: []
                    };
                }
                return {
                    source: idx,
                    storyTime: '第1天·上午',
                    facts: [],
                    participants: [],
                    grants: []
                };
            });
            return JSON.stringify({ items });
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

    await sandbox.startBackfill('gap');
    assert.equal(calls.length, 1, 'should process all 8 eligible sources in 1 batch and stop cleanly');
    assert.match(lastProgressDom, /已跳过 1 条未通过校验的来源/, 'completion message reports skipped unusable source count');

    // Floor 0 (valid fact) & Floor 1 (empty user) & Floors 3..7 (empty user/char) covered and ghost-hidden
    assert.equal(graphInstance.coveredFloors.has(0), true);
    assert.equal(graphInstance.coveredFloors.has(1), true);
    const floor1Event = [...graphInstance.events.values()].find(ev => ev.messageId === 1);
    assert.equal(floor1Event?.backfill?.emptyConfirmed, true, 'emptyConfirmed recorded on legitimate empty floor');
    assert.equal(graphInstance.coveredFloors.has(2), false, 'quote-failed floor 2 not covered');
    for (const idx of [0, 1, 3, 4, 5, 6, 7]) {
        assert.equal(chat[idx].is_system, true, `floor ${idx} should be ghost-hidden`);
        assert.equal(chat[idx].extra[GHOST_HIDE_META_KEY], true, `floor ${idx} should have ghost-hide meta key`);
    }
    assert.equal(chat[2].is_system, false, 'quote-failed floor 2 must remain visible');
    assert.equal(chat[2].extra[GHOST_HIDE_META_KEY], undefined, 'quote-failed floor 2 must not have ghost-hide meta key');

    // Verify tail sync when startBackfill is invoked with nothing left to backfill
    chat[0].is_system = false;
    delete chat[0].extra[GHOST_HIDE_META_KEY];
    // Mark floor 2 as skipped via usable:true so no batch is pending, testing 0-batch end-of-run syncGhostHiddenFloors
    const floor2Event = [...graphInstance.events.values()].find(ev => ev.messageId === 2);
    floor2Event.backfill.usable = true;
    graphInstance.coveredFloors.set(2, floorStamp(chat[2]));
    await sandbox.startBackfill('gap');
    assert.equal(calls.length, 1, 'no extra model call when all sources are already covered');
    assert.equal(chat[0].is_system, true, '0-batch startBackfill still syncs ghost-hidden floors on completion');
}

console.log('[PASS] verify_backfill_empty_floor_ghost_hide: 500-floor contiguous ghost hide, quote-failure guard, worldbook guard, nextBatch unlock & index integration passed');
