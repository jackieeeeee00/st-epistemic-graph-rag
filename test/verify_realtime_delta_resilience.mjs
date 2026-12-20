import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';

const { describeAssistantStoryBody, salvageTruncatedDeltaJson } = backfill;

/* ------------------------------------------------------------------ */
/* 1. Pure unit tests: salvageTruncatedDeltaJson & story scope prompt */
/* ------------------------------------------------------------------ */

{
    const truncatedMidSecondFact =
        '{"eventId":"evt_t1","location":"档案馆","present":["林岚"],"summary":"找到加密笔记","facts":[' +
        '{"id":"f1","content":"林岚在档案馆暗格里找到了加密笔记","entities":["林岚","加密笔记"],"keywords":["档案馆","加密笔记"]},' +
        '{"id":"f2","content":"还没写完就被截断';
    const rescued = salvageTruncatedDeltaJson(truncatedMidSecondFact);
    assert.ok(rescued && typeof rescued === 'object', 'truncated JSON with 1 complete fact should be salvaged');
    assert.equal(rescued.location, '档案馆');
    assert.deepEqual(rescued.present, ['林岚']);
    assert.equal(rescued.facts.length, 1, 'incomplete trailing fact should be discarded safely');
    assert.equal(rescued.facts[0].id, 'f1');

    const fencedMissingOuterBrace =
        '```json\n{"eventId":"evt_t2","location":"码头","present":["老周"],"facts":[{"id":"f_dock","content":"老周沉掉了货箱"}],"grants":[{"npcId":"老周","factId":"f_dock","sourceType":"ACTOR"}]';
    const rescuedFenced = salvageTruncatedDeltaJson(fencedMissingOuterBrace);
    assert.ok(rescuedFenced, 'unclosed markdown json fence missing outer brace should be salvaged');
    assert.equal(rescuedFenced.facts.length, 1);
    assert.equal(rescuedFenced.grants.length, 1);

    assert.equal(salvageTruncatedDeltaJson('{broken json without valid prefix'), null, 'corrupted JSON must return null');
    assert.equal(salvageTruncatedDeltaJson('plain text without braces'), null, 'plain text must return null');
    assert.equal(salvageTruncatedDeltaJson('["array_not_object"]'), null, 'array payload must return null');
    assert.equal(salvageTruncatedDeltaJson(''), null, 'empty input must return null');
}

{
    const onlyTagsDesc = describeAssistantStoryBody({ includeTags: 'story', excludeTags: 'ta_status' });
    assert.match(onlyTagsDesc, /STORY BODY RANGE \(configured\):/);
    assert.match(onlyTagsDesc, /- include tags: story/);
    assert.match(onlyTagsDesc, /- exclude tags: ta_status/);
    assert.doesNotMatch(onlyTagsDesc, /rules signature:/i, 'must not leak internal rules signature');
    assert.doesNotMatch(onlyTagsDesc, /\(none\)/i, 'must not emit (none) placeholders');
    assert.doesNotMatch(onlyTagsDesc, /- include regex:/i, 'must omit empty include regex line');
    assert.doesNotMatch(onlyTagsDesc, /- exclude regex:/i, 'must omit empty exclude regex line');
}

/* ------------------------------------------------------------------ */
/* 2. VM harness for index.js parseAndApplyGraphMarkup & MESSAGE_RECEIVED */
/* ------------------------------------------------------------------ */

const projectRoot = new URL('../', import.meta.url);
let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
source = source
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

const handlers = new Map();
const warningToasts = [];
const settings = {
    'st-epistemic-graph-rag': {
        enabled: true,
        speakerMode: 'follow',
        recentWindowSize: 16,
        topK: 8,
        maskAbsentHistory: true,
        autoHideCoveredFloors: false,
        debugLog: false
    }
};

const context = {
    chatId: 'chat-resilience-a',
    name2: '林岚',
    characters: [{ name: '林岚' }],
    chatMetadata: {},
    chat: []
};

const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
let readyPromise;
const savedGraphs = [];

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
        insertAdjacentHTML() {}
    };
}

const sandbox = {
    ...backfill,
    ...ghostHide,
    ...backendSync,
    mountMemoryWand: () => true,
    refreshMemoryPanel: () => {},
    openMemoryCenter: () => true,
    toggleMemoryCenter: () => {},
    isMemoryCenterOpen: () => false,
    createHaroFab: () => ({ mount() { return true; }, setVisible() {}, sync() {} }),
    createStatusBarController: () => ({ mount() { return true; }, unmount() {}, update() {}, collapse() {}, expand() {} }),
    ensureDisplayHideRegex: () => {},
    runBatchEpisodeConsolidation: async () => ({}),
    listWorldbookSeedEntries: async () => [],
    previewWorldbookSeed: async () => ({}),
    importWorldbookSeed: async () => ({}),
    generateSummary: async () => '',
    normalizeProviderConfig: (x) => x || { mode: 'tavern' },
    setSessionApiKey: () => {},
    getSavedApiKeyState: () => ({ hasKey: false }),
    testProviderApi: async () => ({ ok: true }),
    fetchProviderModels: async () => [],
    detectTransAmKernel: () => ({ detected: false }),
    isTransAmPluginToolDisabled: () => false,
    buildBackfillSystemPrompt: () => '',
    detectProviderModelInfo: () => ({}),
    buildExportFilename: () => 'export.json',
    console,
    URL,
    Map,
    Set,
    JSON,
    Math,
    Number,
    Array,
    String,
    Boolean,
    Promise,
    RegExp,
    Object,
    Error,
    toastr: {
        warning: (msg, title, opts) => warningToasts.push({ msg, title, opts }),
        info: () => {},
        success: () => {},
        error: () => {}
    },
    jQuery: jquery,
    extension_settings: settings,
    eventSource: { on: (event, handler) => handlers.set(event, handler) },
    event_types: {
        CHAT_CHANGED: 'chat_changed',
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_EDITED: 'message_edited',
        CHAT_DELETED: 'chat_deleted'
    },
    extension_prompt_types: { IN_CHAT: 1 },
    setExtensionPrompt: () => {},
    getRequestHeaders: () => ({}),
    saveSettings: () => {},
    saveSettingsDebounced: () => {},
    getContext: () => context,
    GraphStorage: class {
        async loadGraph() { return null; }
        async saveGraph(chatId, serialized) { savedGraphs.push({ chatId, serialized }); }
        async deleteGraph() {}
    },
    EmbeddingService: class { async embedText() { return null; } },
    LongTermEpistemicGraph: class { constructor() { return graphInstance; } },
    importGraphJsonImpl: async () => ({}),
    exportGraphJsonImpl: () => '{}',
    document: { getElementById: () => null, querySelector: () => null },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: () => 0,
    clearTimeout: () => {},
    globalThis: null
};
sandbox.globalThis = sandbox;
const vmCtx = vm.createContext(sandbox);
vm.runInContext(source, vmCtx, { filename: 'index.js' });
await readyPromise;

const onMessageReceived = handlers.get('message_received');
assert.equal(typeof onMessageReceived, 'function', 'MESSAGE_RECEIVED handler must be registered');

/* ------------------------------------------------------------------ */
/* 3. Closed tag priority, unclosed salvage, corrupted JSON rejection */
/* ------------------------------------------------------------------ */

{
    const testGraph = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));

    // 3a. Complete closed tag works and wins even if stray unclosed opening tag appears later
    const closedMsg =
        '林岚锁上了抽屉。<ta_graph_delta>{"eventId":"evt_closed","location":"书房","present":["林岚"],"facts":[{"id":"f_closed","content":"林岚将铜钥匙锁进抽屉","entities":["林岚","铜钥匙"],"keywords":["抽屉","铜钥匙"]}],"grants":[{"npcId":"林岚","factId":"f_closed","sourceType":"ACTOR"}]}</ta_graph_delta>\n附注：<ta_graph_delta>{"location":"噪音"';
    const okClosed = await vmCtx.parseAndApplyGraphMarkup(closedMsg, 1, testGraph, { stamp: 's1' });
    assert.equal(okClosed, true, 'complete closed <ta_graph_delta> must succeed');
    assert.equal(testGraph.events.get('evt_closed')?.location, '书房', 'complete closed tag must take priority over stray unclosed tag');
    assert.equal(testGraph.facts.size, 1);

    // 3b. Unclosed truncated <ta_graph_delta> rescues valid prefix cleanly
    const truncatedMsg =
        '林岚翻开旧日记。<ta_graph_delta>{"eventId":"evt_salvaged","location":"阁楼","present":["林岚"],"facts":[' +
        '{"id":"f_ok","content":"旧日记记录了密室入口在壁炉后方","entities":["林岚","密室入口"],"keywords":["壁炉","密室"]},' +
        '{"id":"f_cut","content":"未完成的句子被模型输出上限截断';
    const okSalvaged = await vmCtx.parseAndApplyGraphMarkup(truncatedMsg, 2, testGraph, { stamp: 's2' });
    assert.equal(okSalvaged, true, 'truncated unclosed <ta_graph_delta> should be salvaged');
    assert.equal(testGraph.events.get('evt_salvaged')?.location, '阁楼');
    assert.equal(testGraph.facts.size, 2, 'only the complete fact from truncated tag should be ingested');
    const salvagedFactTexts = [...testGraph.facts.values()].map(f => f.content);
    assert.ok(salvagedFactTexts.some(t => t.includes('壁炉后方')));
    assert.ok(!salvagedFactTexts.some(t => t.includes('未完成的句子')));

    // 3c. Corrupted unclosed / closed JSON must be rejected with zero dirty writes
    const factsBeforeBad = testGraph.facts.size;
    const eventsBeforeBad = testGraph.events.size;

    const badUnclosed = '旁白。<ta_graph_delta>{corrupted: [not json';
    assert.equal(await vmCtx.parseAndApplyGraphMarkup(badUnclosed, 3, testGraph, { stamp: 's3' }), false);

    const nonDeltaUnclosed = '旁白。<ta_graph_delta>{"unrelatedKey":[1,2]';
    assert.equal(await vmCtx.parseAndApplyGraphMarkup(nonDeltaUnclosed, 4, testGraph, { stamp: 's4' }), false);

    const badClosed = '旁白。<ta_graph_delta>{bad json</ta_graph_delta>';
    assert.equal(await vmCtx.parseAndApplyGraphMarkup(badClosed, 5, testGraph, { stamp: 's5' }), false);

    assert.equal(testGraph.facts.size, factsBeforeBad, 'corrupted deltas must not add any facts');
    assert.equal(testGraph.events.size, eventsBeforeBad, 'corrupted deltas must not add any events');
}

/* ------------------------------------------------------------------ */
/* 4. Blank transam_history_window.original fallback in MESSAGE_RECEIVED */
/* ------------------------------------------------------------------ */

{
    context.chat = [
        { is_user: true, name: '玩家', mes: '去看看壁炉后面。' },
        {
            is_user: false,
            name: '林岚',
            mes: '壁炉后面果然有暗门。<ta_graph_delta>{"eventId":"evt_blank_orig","location":"壁炉","present":["林岚"],"facts":[{"id":"f_orig_fb","content":"林岚发现壁炉后的暗门","entities":["林岚","暗门"],"keywords":["壁炉","暗门"]}],"grants":[{"npcId":"林岚","factId":"f_orig_fb","sourceType":"ACTOR"}]}</ta_graph_delta>',
            extra: { transam_history_window: { original: '   \n\t  ' } }
        },
        {
            is_user: false,
            name: '林岚',
            mes: '压缩后的正文（无标签）',
            extra: {
                transam_history_window: {
                    original: '完整原文。<ta_graph_delta>{"eventId":"evt_valid_orig","location":"暗道","present":["林岚"],"facts":[{"id":"f_orig_ok","content":"林岚点亮火把进入暗道","entities":["林岚","暗道"],"keywords":["火把","暗道"]}],"grants":[{"npcId":"林岚","factId":"f_orig_ok","sourceType":"ACTOR"}]}</ta_graph_delta>'
                }
            }
        }
    ];

    await onMessageReceived(1);
    assert.ok(graphInstance.events.has('evt_blank_orig'), 'blank original must fall back to msg.mes');

    await onMessageReceived(2);
    assert.ok(graphInstance.events.has('evt_valid_orig'), 'non-blank original must still be preferred over compacted msg.mes');
    assert.equal(warningToasts.length, 0, 'successful floors must not trigger miss warnings');
}

/* ------------------------------------------------------------------ */
/* 5. Consecutive missed-floor counter, anti-spam warning & reset     */
/* ------------------------------------------------------------------ */

{
    const getMiss = (cid) => vm.runInContext(`getRealtimeDeltaMissState(${JSON.stringify(cid)})`, vmCtx);
    warningToasts.length = 0;

    // Helper to push an eligible assistant floor without valid delta and fire MESSAGE_RECEIVED
    const emitMissedAssistant = async (mes) => {
        const idx = context.chat.length;
        context.chat.push({ is_user: false, name: '林岚', mes });
        await onMessageReceived(idx);
    };

    // Miss #1 -> no warning yet
    await emitMissedAssistant('普通回复 1（没有标签）');
    assert.equal(getMiss(context.chatId).consecutiveMisses, 1);
    assert.equal(getMiss(context.chatId).lastReason, 'missing_delta');
    assert.equal(warningToasts.length, 0, 'single miss must not spam toast');

    // User & system floors must NOT increment miss counter
    context.chat.push({ is_user: true, name: '玩家', mes: '继续。' });
    await onMessageReceived(context.chat.length - 1);
    context.chat.push({ is_user: false, is_system: true, name: '系统', mes: '系统提示' });
    await onMessageReceived(context.chat.length - 1);
    assert.equal(getMiss(context.chatId).consecutiveMisses, 1, 'user/system floors must not count as missed AI floors');

    // Miss #2 (corrupted tag) -> triggers 1st warning toast mentioning 智能补缺
    await emitMissedAssistant('回复 2 <ta_graph_delta>{bad json');
    assert.equal(getMiss(context.chatId).consecutiveMisses, 2);
    assert.equal(getMiss(context.chatId).lastReason, 'invalid_or_truncated_delta');
    assert.equal(warningToasts.length, 1, '2nd consecutive miss must trigger warning toast');
    assert.match(warningToasts[0].msg, /智能补缺/, 'warning toast should guide user to Smart Backfill');

    // Miss #3 & #4 -> no extra toast (anti-spam)
    await emitMissedAssistant('回复 3');
    await emitMissedAssistant('回复 4');
    assert.equal(getMiss(context.chatId).consecutiveMisses, 4);
    assert.equal(warningToasts.length, 1, 'misses 3 and 4 must be throttled');

    // Miss #5 -> triggers 2nd warning toast
    await emitMissedAssistant('回复 5');
    assert.equal(getMiss(context.chatId).consecutiveMisses, 5);
    assert.equal(warningToasts.length, 2, '5th consecutive miss should remind user again');

    // Miss #6..#9 -> throttled, #10 -> triggers 3rd warning toast
    for (let k = 6; k <= 9; k++) await emitMissedAssistant(`回复 ${k}`);
    assert.equal(warningToasts.length, 2, 'misses 6..9 must be throttled');
    await emitMissedAssistant('回复 10');
    assert.equal(getMiss(context.chatId).consecutiveMisses, 10);
    assert.equal(warningToasts.length, 3, '10th consecutive miss should trigger reminder');

    // Any successful floor (even via truncated salvage) immediately resets counter
    const okIdx = context.chat.length;
    context.chat.push({
        is_user: false,
        name: '林岚',
        mes: '恢复建图。<ta_graph_delta>{"eventId":"evt_recover","location":"出口","present":["林岚"],"facts":[{"id":"f_rec","content":"林岚找到了出口"}],"grants":[{"npcId":"林岚","factId":"f_rec","sourceType":"ACTOR"}]'
    });
    await onMessageReceived(okIdx);
    assert.ok(graphInstance.events.has('evt_recover'), 'salvaged floor in MESSAGE_RECEIVED must ingest event');
    assert.equal(getMiss(context.chatId).consecutiveMisses, 0, 'successful floor must immediately reset consecutive miss counter');

    // Sync failure path (activeGraphChatId !== chatId and ensureChatGraphSynced fails)
    const prevSync = vm.runInContext('ensureChatGraphSynced', vmCtx);
    vm.runInContext('activeGraphChatId = "other-chat"; ensureChatGraphSynced = async () => false;', vmCtx);
    const syncFailChatId = 'chat-sync-fail';
    context.chatId = syncFailChatId;
    context.chat = [
        { is_user: false, name: '林岚', mes: '第一楼同步失败' },
        { is_user: false, name: '林岚', mes: '第二楼同步失败' }
    ];
    const toastsBeforeSyncFail = warningToasts.length;
    await onMessageReceived(0);
    assert.equal(getMiss(syncFailChatId).consecutiveMisses, 1);
    assert.equal(getMiss(syncFailChatId).lastReason, 'sync_failed');
    assert.equal(warningToasts.length, toastsBeforeSyncFail);

    await onMessageReceived(1);
    assert.equal(getMiss(syncFailChatId).consecutiveMisses, 2);
    assert.equal(getMiss(syncFailChatId).lastReason, 'sync_failed');
    assert.equal(warningToasts.length, toastsBeforeSyncFail + 1, '2 consecutive sync failures must warn user');
    assert.match(warningToasts[warningToasts.length - 1].msg, /智能补缺/);
    vmCtx.ensureChatGraphSynced = prevSync;
}

console.log('[PASS] verify_realtime_delta_resilience: closed priority, truncated salvage, malformed rejection, blank original fallback, consecutive miss warning/reset, and clean story-scope prompt');
