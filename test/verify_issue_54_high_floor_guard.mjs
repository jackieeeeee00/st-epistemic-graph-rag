import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph, STATUS_FIELDS, statusFieldMaxLen } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';

const projectRoot = new URL('../', import.meta.url);
let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

const prompts = new Map();
const handlers = new Map();
const settings = { 'st-epistemic-graph-rag': { enabled: true, speakerMode: 'follow', recentWindowSize: 16, topK: 8, maskAbsentHistory: true } };
const context = { chatId: 'issue-54-chat', name2: 'Alice', characters: [{ name: 'Alice' }], chat: [] };
const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));

function jquery(arg) {
    if (typeof arg === 'function') {
        Promise.resolve().then(arg);
        return;
    }
    return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, insertAdjacentHTML() {} };
}

const sandbox = {
    ...backfill,
    ...ghostHide,
    ...backendSync,
    console,
    URL,
    Map,
    Set,
    Date,
    Math,
    Promise,
    JSON,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Float32Array,
    setTimeout,
    clearTimeout,
    jQuery: jquery,
    $: jquery,
    window: { addEventListener() {} },
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    toastr: { info() {}, success() {}, warning() {}, error() {} },
    getContext: () => context,
    extension_settings: settings,
    eventSource: { on(evt, fn) { handlers.set(evt, fn); } },
    event_types: {
        CHAT_CHANGED: 'CHAT_CHANGED',
        MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
        MESSAGE_SENT: 'MESSAGE_SENT',
        MESSAGE_EDITED: 'MESSAGE_EDITED',
        MESSAGE_DELETED: 'MESSAGE_DELETED',
        MESSAGE_SWIPED: 'MESSAGE_SWIPED'
    },
    setExtensionPrompt(tag, text) { prompts.set(tag, text); },
    extension_prompt_types: { IN_CHAT: 1 },
    saveSettings: async () => {},
    saveSettingsDebounced: () => {},
    listWorldbookSeedEntries: async () => [],
    previewWorldbookSeed: () => ({}),
    importWorldbookSeed: async () => ({}),
    GraphStorage: class {
        async load() { return null; }
        async loadGraph() { return null; }
        async save() {}
        async saveGraph() {}
        async delete() {}
        async deleteGraph() {}
    },
    EmbeddingService,
    LongTermEpistemicGraph,
    STATUS_FIELDS,
    importGraphJson: () => ({}),
    exportGraphJson: () => ({}),
    buildExportFilename: () => 'export.json',
    mountMemoryWand: () => true,
    refreshMemoryPanel: () => {},
    openMemoryCenter: () => true,
    toggleMemoryCenter: () => true,
    isOpen: () => false,
    isMemoryCenterOpen: () => false,
    generateSummary: async () => '',
    normalizeProviderConfig: (x) => x,
    setSessionApiKey: () => {},
    getSavedApiKeyState: () => ({}),
    testProviderApi: async () => ({ ok: true }),
    fetchProviderModels: async () => [],
    detectTransAmKernel: () => false,
    isTransAmPluginToolDisabled: () => false,
    supportsHaroMemoryTakeover: () => false,
    buildBackfillSystemPrompt: () => '',
    detectProviderModelInfo: () => ({}),
    ensureDisplayHideRegex: async () => {},
    createHaroFab: () => null,
    createStatusBarController: () => null,
    runBatchEpisodeConsolidation: async () => ({}),
    globalThis: null
};
sandbox.globalThis = sandbox;
vm.runInNewContext(source, sandbox);

const {
    pruneUncoveredOverflowFloors,
    buildConsolidateTaskPrompt,
    buildGraphRulesText,
    defaultSettings,
    wandActions
} = vm.runInNewContext('({ pruneUncoveredOverflowFloors, buildConsolidateTaskPrompt, buildGraphRulesText, defaultSettings, wandActions })', sandbox);

console.log('=== 验证 Issue #54 / #61 / #63 后端能力 ===');

// ---------------------------------------------------------------------------
// 1. Issue #54: 850+ 高楼层防爆保护闸门 (pruneUncoveredOverflowFloors)
// ---------------------------------------------------------------------------
{
    assert.equal(defaultSettings.maxUncoveredOldFloors, 24, 'defaultSettings.maxUncoveredOldFloors 应为 24');

    const totalFloors = 872; // 0..799 covered (800), 800..855 uncovered before cutoff (56), 856..871 recent window (16)
    const cutoff = 856;
    const rawChat = Array.from({ length: totalFloors }, (_, idx) => ({
        is_user: idx % 2 === 0,
        is_system: false,
        mes: `第 ${idx} 楼剧情正文`,
        extra: {}
    }));
    const chatCopy = rawChat.map(m => ({ ...m, extra: { ...m.extra } }));
    const precomputedFloors = Array.from({ length: totalFloors }, (_, idx) => idx);

    const mockGraph = {
        isCoveredFloor(floorIdx) {
            return floorIdx < 800;
        }
    };

    // 先按常规裁剪 covered floors (0..799)
    const remainingFloors = [...precomputedFloors];
    let nextCutoff = cutoff;
    for (let i = nextCutoff - 1; i >= 0; i--) {
        if (mockGraph.isCoveredFloor(remainingFloors[i], chatCopy[i], rawChat)) {
            chatCopy.splice(i, 1);
            remainingFloors.splice(i, 1);
            nextCutoff--;
        }
    }
    assert.equal(nextCutoff, 56, '覆盖楼层裁剪后，cutoff 前应剩 56 条未覆盖旧楼');

    const res = pruneUncoveredOverflowFloors(chatCopy, remainingFloors, rawChat, nextCutoff, mockGraph, 24);
    assert.equal(res.uncoveredTotal, 56);
    assert.equal(res.prunedCount, 32, '应精准裁掉超远 32 条未覆盖旧楼');
    assert.equal(chatCopy.length, 24 + 16, '发包 chat 副本应仅剩 24 条未覆盖旧楼 + 16 条近期窗口');
    assert.ok(chatCopy[0].mes.includes('第 832 楼'), '保留的第一条未覆盖旧楼应为第 832 楼');
    assert.ok(chatCopy[23].mes.includes('第 855 楼'), '保留的最后一条未覆盖旧楼应为第 855 楼');

    // 验证 rawChat 100% 完好无损且未打 is_system
    assert.equal(rawChat.length, totalFloors, 'rawChat 长度绝不能改变');
    assert.equal(rawChat.some(m => m.is_system), false, 'rawChat 绝不能被打上 is_system');

    // maxUncoveredOldFloors = 0 时不裁剪
    const noPruneChat = rawChat.slice(800, 856).map(m => ({ ...m }));
    const noPruneRes = pruneUncoveredOverflowFloors(noPruneChat, noPruneChat.map((_, i) => 800 + i), rawChat, 56, mockGraph, 0);
    assert.equal(noPruneRes.prunedCount, 0);
    assert.equal(noPruneChat.length, 56, 'maxUncoveredOldFloors = 0 时不得裁剪');
    console.log('✓ 1. 850+ 高楼防爆保护闸门与 rawChat 零污染验证通过');
}

// ---------------------------------------------------------------------------
// 2. Issue #54: <ta_consolidate_task> 字符硬封顶 (buildConsolidateTaskPrompt)
// ---------------------------------------------------------------------------
{
    const longText = '这是一段非常长的剧情事实描述，用于测试记忆整理任务的字符硬封顶保护机制。'.repeat(15); // >500 字
    assert.ok(longText.length > 500);
    const group = {
        knowers: ['Alice', 'Bob'],
        timeRangeLabel: '第1天 09:00 ~ 11:30',
        facts: Array.from({ length: 16 }, (_, idx) => ({
            id: `fact_${idx}`,
            shortId: `f${idx + 1}`,
            messageId: 100 + idx,
            content: `[序号${idx + 1}] ${longText}`
        }))
    };

    const promptBlock = buildConsolidateTaskPrompt(group, { maxTotalChars: 2400, maxFactChars: 180 });
    assert.ok(promptBlock.length <= 2400, `总长度 ${promptBlock.length} 必须 <= 2400`);
    assert.ok(promptBlock.startsWith('<ta_consolidate_task>'), '必须以 <ta_consolidate_task> 开头');
    assert.ok(promptBlock.endsWith('</ta_consolidate_task>'), '必须以 </ta_consolidate_task> 严格闭合');
    assert.ok(promptBlock.includes('id=f1 ') && promptBlock.includes('id=f2 '), '至少应保留前 2 条核心样例');
    assert.ok(!promptBlock.includes('id=f16 '), '超出总字符上限的尾部条目应被截停');
    console.log(`✓ 2. <ta_consolidate_task> 字符硬封顶验证通过 (实际长度=${promptBlock.length})`);
}

// ---------------------------------------------------------------------------
// 3. Issue #61: STATUS_FIELDS 含 items / personality 及 120 字容量与序列化
// ---------------------------------------------------------------------------
{
    assert.deepEqual(STATUS_FIELDS, ['location', 'state', 'mood', 'outfit', 'goal', 'items', 'personality']);
    assert.equal(statusFieldMaxLen('items'), 120);
    assert.equal(statusFieldMaxLen('personality'), 120);
    assert.equal(statusFieldMaxLen('state'), 60);

    const g = new LongTermEpistemicGraph();
    g.registerNpc('Alice', '爱丽丝', []);
    const longItems = '银质怀表、星辰徽章、牛皮笔记本（夹着泛黄车票）、备用钥匙串、便携手电筒、一把折叠小刀与半瓶未喝完的柠檬汽水，共八十余字测试文本确认不被六十字符截断！';
    const longPersonality = '表面冷静克制、言辞犀利，实则极度护短且对旧日承诺执念极深，习惯在紧张时无意识转动左手指环并保持警惕，对陌生人的善意总是先怀疑三秒再礼貌回应。';
    assert.ok(longItems.length > 60 && longItems.length <= 120);
    assert.ok(longPersonality.length > 60 && longPersonality.length <= 120);

    await g.ingestEvent({
        event: {
            id: 'ev_status_61',
            messageId: 5,
            timestamp: '第1天 10:00',
            location: '钟楼书房',
            participants: ['Alice'],
            statusDelta: {
                Alice: {
                    state: '翻阅古籍'.repeat(20), // 80 chars -> capped at 60
                    items: longItems,
                    personality: longPersonality
                }
            }
        },
        facts: [{ id: 'f_st', content: '爱丽丝在书房整理随身物品。', entities: ['Alice'] }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_st', sourceType: 'ACTOR', learnedAtMsg: 5 }]
    });

    const snap1 = g.getEffectiveStatusSnapshot();
    const aliceStatus = snap1.npcs.find(c => c.id === 'Alice');
    assert.ok(aliceStatus);
    assert.equal(aliceStatus.state.length, 60, '普通字段 state 应保持 60 字上限');
    assert.equal(aliceStatus.items, longItems, 'items 应完整保留 >60 字（<=120 字）');
    assert.equal(aliceStatus.personality, longPersonality, 'personality 应完整保留 >60 字（<=120 字）');

    const ovItems = '手工覆写的超长持有物品清单：' + '道具'.repeat(70); // > 120
    const ovRes = g.setManualStatusOverride('Alice', 'items', ovItems, 6);
    assert.equal(ovRes.ok, true);
    assert.equal(ovRes.value.length, 120, 'items 手工覆写应截断至 120 字符');

    const serialized = g.serialize();
    const g2 = new LongTermEpistemicGraph();
    g2.deserialize(serialized);
    const snap2 = g2.getEffectiveStatusSnapshot();
    const aliceStatus2 = snap2.npcs.find(c => c.id === 'Alice');
    assert.equal(aliceStatus2.items.length, 120);
    assert.equal(aliceStatus2.personality, longPersonality);

    const rulesText = buildGraphRulesText({ statusBarEnabled: true });
    assert.ok(rulesText.includes('"items"') && rulesText.includes('"personality"'), 'GRAPH_STATUS_BAR_ADDON 应包含 items 与 personality');
    console.log('✓ 3. Issue #61 扩展状态字段 items/personality 与 120 字容量验证通过');
}

// ---------------------------------------------------------------------------
// 4. Issue #63: 单条记忆知情人 (updateFactKnowers & updateFact({ knowers }))
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('Alice', '爱丽丝', []);
    g.registerNpc('Bob', '鲍勃', []);
    g.registerNpc('Carol', '卡萝尔', []);

    await g.ingestEvent({
        event: {
            id: 'ev_k1',
            messageId: 10,
            timestamp: '第1天 12:00',
            location: '庭院',
            participants: ['Alice']
        },
        facts: [
            { id: 'f_secret_1', content: '庭院石碑下埋着一把旧钥匙。', entities: ['Alice'], isSecret: true },
            { id: 'f_narrator_1', content: '十年前庭院曾发生过一场大火。', entities: [] }
        ],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_secret_1', sourceType: 'ACTOR', learnedAtMsg: 10 }]
    });

    g.setNarratorBackground('f_narrator_1', true);
    assert.equal(g.facts.get('f_narrator_1').narratorBackground, true);
    const nrRes = g.updateFactKnowers('f_narrator_1', ['Alice']);
    assert.ok(nrRes);
    assert.equal(g.facts.get('f_narrator_1').narratorBackground, false, '有知情人后应自动取消 narratorBackground');

    // 直接通过 updateFactKnowers 修改知情人：移除 Alice，加入 Bob 和新角色 Dave
    const res1 = g.updateFactKnowers('f_secret_1', ['Bob', 'Dave']);
    assert.ok(res1);
    assert.deepEqual(res1.knowers.sort(), ['Bob', 'Dave']);
    assert.deepEqual(res1.removed, ['Alice']);
    assert.deepEqual(res1.added.sort(), ['Bob', 'Dave']);
    assert.equal(g.knowledgeEdges.get('Alice')?.has('f_secret_1'), false, 'Alice 应已失去该记忆边');
    assert.equal(g.knowledgeEdges.get('Bob')?.get('f_secret_1')?.sourceType, 'ACTOR', 'Bob 应获得 ACTOR 边');
    assert.equal(g.knowledgeEdges.get('Dave')?.get('f_secret_1')?.sourceType, 'ACTOR', 'Dave 应自动注册并获得 ACTOR 边');

    // 通过 updateFact(id, { knowers: [] }) 清空知情人，应保留事实本身
    const res2 = g.updateFact('f_secret_1', { knowers: [] });
    assert.equal(res2.ok, true);
    assert.deepEqual(res2.knowers, []);
    assert.ok(g.facts.has('f_secret_1'), '知情人清空后仍应保留该事实');
    assert.equal(g.knowledgeEdges.get('Bob')?.has('f_secret_1'), false);
    assert.equal(g.knowledgeEdges.get('Dave')?.has('f_secret_1'), false);

    // 验证 index.js 中的 wandActions.inspectNpc 返回条目包含完整 knowers 数组
    const ctxGraph = vm.runInNewContext('graph', sandbox);
    ctxGraph.deserialize(g.serialize());
    ctxGraph.updateFactKnowers('f_secret_1', ['Alice', 'Bob']);
    const npcView = wandActions.inspectNpc('Alice');
    const aliceFactItem = npcView.items.find(it => it.factId === 'f_secret_1');
    assert.ok(aliceFactItem, 'inspectNpc(Alice) 应能查到 f_secret_1');
    assert.deepEqual(Array.from(aliceFactItem.knowers, k => k.id).sort(), ['Alice', 'Bob'], '单角色视图条目也必须包含完整 knowers 数组');
    console.log('✓ 4. Issue #63 单条记忆知情人增删改与单角色视图 knowers 透传验证通过');
}

console.log('🎉 Issue #54 / #61 / #63 全部后端测试通过！');
