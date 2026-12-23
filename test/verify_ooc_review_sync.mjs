import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph, STATUS_FIELDS } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import { DISPLAY_HIDE_FIND_REGEX } from '../display_regex.js';

const projectRoot = new URL('../', import.meta.url);
let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

const prompts = new Map();
const handlers = new Map();
const toasts = [];
let saveChatCalls = 0;
const saveCalls = [];
const settings = {
    'st-epistemic-graph-rag': {
        enabled: true,
        speakerMode: 'follow',
        recentWindowSize: 16,
        topK: 8,
        maskAbsentHistory: true,
        inlineConsolidateEnabled: true
    }
};
const context = {
    chatId: 'ooc-chat-1',
    name1: '凛冬',
    name2: '艾琳',
    characters: [{ name: '艾琳' }],
    chat: [],
    chatCompletionSettings: null,
    saveChat() { saveChatCalls++; }
};
let readyPromise;
function jquery(arg) {
    if (typeof arg === 'function') {
        readyPromise = Promise.resolve().then(arg);
        return;
    }
    return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, attr() { return this; }, prop() { return false; }, insertAdjacentHTML() {} };
}

const sandbox = {
    ...backfill,
    ...ghostHide,
    ...backendSync,
    STATUS_FIELDS,
    mountMemoryWand: () => true,
    refreshMemoryPanel: () => {},
    openMemoryCenter: () => true,
    console,
    setTimeout,
    clearTimeout,
    document: { getElementById: () => null, querySelector: () => null },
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
        info(msg) { toasts.push({ level: 'info', msg }); },
        warning(msg) { toasts.push({ level: 'warning', msg }); },
        error(msg) { toasts.push({ level: 'error', msg }); }
    },
    jQuery: jquery,
    extension_settings: settings,
    eventSource: { on: (event, handler) => handlers.set(event, handler) },
    event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received' },
    extension_prompt_types: { IN_CHAT: 1 },
    setExtensionPrompt: (key, value) => prompts.set(key, value),
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: () => {},
    getContext: () => context,
    GraphStorage: class {
        async loadGraph() { return null; }
        async saveGraph(chatId, serialized) { saveCalls.push({ chatId, serialized }); }
    },
    EmbeddingService,
    LongTermEpistemicGraph,
    fetch: async () => { throw new Error('unexpected fetch'); },
    listWorldbookSeedEntries: async () => [],
    previewWorldbookSeed: x => x,
    importWorldbookSeed: async () => ({ imported: false }),
    createHaroFab: () => null,
    createStatusBarController: () => null,
    ensureDisplayHideRegex: () => false,
    normalizeProviderConfig: x => x,
    getSavedApiKeyState: () => ({}),
    detectTransAmKernel: () => ({ active: false }),
    isTransAmPluginToolDisabled: () => false,
    supportsHaroMemoryTakeover: () => false,
    buildBackfillSystemPrompt: () => '',
    detectProviderModelInfo: () => ({}),
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
await readyPromise;

console.log('=== 1. 验证 isTransAmOocReviewActive 多层检测 ===');
assert.equal(sandbox.isTransAmOocReviewActive({ chatCompletionSettings: { prompts: [{ identifier: 'other', enabled: true }] } }, {}), false);
assert.equal(sandbox.isTransAmOocReviewActive({
    chatCompletionSettings: {
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'ta-ooc-review', enabled: true }] }],
        prompts: [{ identifier: 'ta-ooc-review', enabled: false }]
    }
}, {}), true, 'prompt_order enabled: true takes precedence');
assert.equal(sandbox.isTransAmOocReviewActive({
    chatCompletionSettings: {
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'ta-ooc-review', enabled: false }] }],
        prompts: [{ identifier: 'ta-ooc-review', enabled: true }]
    }
}, {}), false, 'prompt_order enabled: false explicitly returns false');
assert.equal(sandbox.isTransAmOocReviewActive({
    chatCompletionSettings: {
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'other', enabled: true }] }],
        prompts: [{ identifier: 'ta-ooc-review', enabled: true }]
    }
}, {}), true, 'falls back to prompts array when absent from prompt_order');
assert.equal(sandbox.isTransAmOocReviewActive({}, {
    document: {
        querySelector: (sel) => sel === '[data-ta-mini-ooc]' ? { getAttribute: (k) => k === 'aria-pressed' ? 'true' : null } : null
    }
}), true, 'falls back to DOM [data-ta-mini-ooc][aria-pressed=true]');

console.log('=== 2. 准备图谱事实并验证拷打模式拦截器 ===');
vm.runInContext(`activeGraphChatId = 'ooc-chat-1';`, sandbox);
const g = vm.runInContext('graph', sandbox);
await g.ingestEvent({
    event: {
        id: 'evt_1',
        messageId: 1,
        timestamp: '第1天·清晨',
        location: '图书馆',
        participants: ['艾琳'],
        summary: '艾琳在图书馆翻找古籍。'
    },
    facts: [
        { id: 'fact_1', shortId: 'f1', content: '艾琳在图书馆拿走了红色封面的禁书。', entities: ['艾琳', '禁书'], keywords: ['禁书'] },
        { id: 'fact_2', shortId: 'f2', content: '艾琳昨晚没有睡觉。', entities: ['艾琳'], keywords: ['熬夜'] }
    ],
    epistemicGrants: [
        { npcId: '艾琳', factId: 'fact_1', sourceType: 'ACTOR', learnedAtMsg: 1 },
        { npcId: '艾琳', factId: 'fact_2', sourceType: 'ACTOR', learnedAtMsg: 1 }
    ]
});

context.chat = [
    { is_user: true, name: '凛冬', mes: '早上好，艾琳。' },
    { is_user: false, name: '艾琳', mes: '我在图书馆找禁书。' },
    { is_user: true, name: '凛冬', mes: '【OOC】刚才 f1 记错了，其实是蓝色封面，而且 f2 删掉吧。' }
];
context.chatCompletionSettings = {
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'ta-ooc-review', enabled: true }] }]
};

const outboundChat = context.chat.map(m => ({ ...m }));
await sandbox.epistemicGraphInterceptor(outboundChat, 8192, () => {}, 'normal');

const oocMetaKey = vm.runInContext('OOC_FLOOR_META_KEY', sandbox);
assert.equal(context.chat[2].extra?.[oocMetaKey], true, '拦截器应自动给当前用户拷打楼打标');
assert.ok(saveChatCalls >= 1, '打标后应触发 saveChat');
const buildPrompt = prompts.get('epistemic_graph_rag_build') || '';
assert.ok(buildPrompt.includes('<ta_graph_retcon>'), '拷打模式下应注入 <ta_graph_retcon> 修订协议');
assert.ok(!buildPrompt.includes('<ta_graph_delta>'), '拷打模式下禁止注入 <ta_graph_delta> 建图规则');
assert.ok(!buildPrompt.includes('<ta_consolidate_task>'), '拷打模式下禁止注入 <ta_consolidate_task>');
const memPrompt = prompts.get('epistemic_graph_rag') || '';
assert.ok(memPrompt.includes('id=f1') || memPrompt.includes('id=f2'), '拷打模式下仍应注入带 [id=fXX] 的只读记忆参考');

console.log('=== 3. 验证 MESSAGE_RECEIVED 拷打响应处理（含中途关开关兜底） ===');
// 模拟用户在 AI 生成中途顺手关掉开关，依赖 activeOocGenerationChats 兜底
context.chatCompletionSettings = {
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'ta-ooc-review', enabled: false }] }]
};
context.chat.push({
    is_user: false,
    name: '艾琳',
    mes: '好的，已按你的确认修订记录。\n<ta_graph_retcon>{"delete":["f2"],"update":[{"id":"f1","content":"艾琳在图书馆拿走了蓝色封面的禁书。"}],"status":{"艾琳":{"location":"校门口"}},"relations":[{"from":"艾琳","to":"凛冬","label":"搭档"}]}</ta_graph_retcon>'
});
const msgReceivedHandler = handlers.get('message_received');
assert.equal(typeof msgReceivedHandler, 'function');
await msgReceivedHandler(3);

assert.equal(context.chat[3].extra?.[oocMetaKey], true, 'AI 拷打回复应打上 OOC 标记');
assert.equal(g.facts.has('fact_2'), false, 'f2 应已被 <ta_graph_retcon> 删除');
assert.equal(g.facts.get('fact_1')?.content, '艾琳在图书馆拿走了蓝色封面的禁书。', 'f1 内容应已被 <ta_graph_retcon> 修改');
assert.equal(g.statusOverrides.get('艾琳')?.location?.value, '校门口', 'status 应已同步更新');
const snap = g.getEffectiveStatusSnapshot();
assert.ok(snap.relations.some(r => r.from === '艾琳' && r.to === '凛冬' && r.label === '搭档'), 'relations 应已同步更新');
assert.equal(g.events.has('evt_msg_3'), false, '拷打回复绝不能走常规建图');
assert.equal(sandbox.getRealtimeDeltaMissState('ooc-chat-1').consecutiveMisses, 0, '拷打回复绝不能触发漏楼告警');
assert.ok(toasts.some(t => t.msg.includes('拷打修订已同步') && t.msg.includes('修改 1 条') && t.msg.includes('删除 1 条')), '应弹出修订同步提示');

console.log('=== 4. 验证 planSources 与 buildCleanQuery 跳过 OOC 楼层 ===');
const planned = backfill.planSources({
    chatId: 'ooc-chat-1',
    chat: context.chat,
    chatMetadata: {}
}, '', null, false);
assert.equal(planned.some(p => p.text.includes('【OOC】') || p.text.includes('已按你的确认修订记录')), false, 'planSources 必须跳过所有 epistemic_graph_ooc 楼层');
assert.equal(planned.some(p => p.text.includes('早上好，艾琳')), true, '正常楼层应保留');

const cleanQ = vm.runInContext(`buildCleanQuery(getContext().chat, [0,1,2,3], '艾琳', false)`, sandbox);
assert.ok(!cleanQ.includes('【OOC】') && !cleanQ.includes('已按你的确认修订记录'), 'buildCleanQuery 必须跳过 OOC 楼层');
assert.ok(cleanQ.includes('禁书'), 'buildCleanQuery 应保留正常剧情楼层');

console.log('=== 5. 验证 display_regex 隐藏 <ta_graph_retcon> ===');
const rxMatch = DISPLAY_HIDE_FIND_REGEX.match(/^\/([\w\W]+)\/([gimsuy]*)$/);
const hideRx = new RegExp(rxMatch[1], rxMatch[2]);
assert.equal('讨论完成。\n<ta_graph_retcon>{"delete":["f2"]}</ta_graph_retcon>'.replace(hideRx, ''), '讨论完成。');
assert.equal('流式输出中\n<ta_graph_retcon>{"delete":'.replace(hideRx, ''), '流式输出中');

console.log('[PASS] verify_ooc_review_sync: ALL PASSED');
