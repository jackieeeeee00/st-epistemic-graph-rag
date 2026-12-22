import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as providerApi from '../provider_api.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';

const projectRoot = new URL('../', import.meta.url);
let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

const prompts = new Map();
const handlers = new Map();
const settings = {
    'st-epistemic-graph-rag': {
        enabled: true,
        speakerMode: 'follow',
        recentWindowSize: 16,
        topK: 8,
        maskAbsentHistory: true,
        isolationMode: 'cache_friendly',
        steppedWindow: true,
        maxPromptChars: 3200
    }
};
const context = {
    chatId: 'lifecycle-chat',
    name2: '剧团总卡',
    characters: [{ name: '剧团总卡' }],
    chat: []
};
const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
let readyPromise;
const sessionStore = new Map();
const mockLocalStorage = {
    getItem(k) { return sessionStore.has('l_' + k) ? sessionStore.get('l_' + k) : null; },
    setItem(k, v) { sessionStore.set('l_' + k, String(v)); },
    removeItem(k) { sessionStore.delete('l_' + k); }
};
const mockSessionStorage = {
    getItem(k) { return sessionStore.has('s_' + k) ? sessionStore.get('s_' + k) : null; },
    setItem(k, v) { sessionStore.set('s_' + k, String(v)); },
    removeItem(k) { sessionStore.delete('s_' + k); }
};
globalThis.localStorage = mockLocalStorage;
globalThis.sessionStorage = mockSessionStorage;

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
        prop() { return this; },
        insertAdjacentHTML() {}
    };
}

let probeMode = 'mismatch';
let saveSettingsCalls = 0;
let capturedWandActions;
const sandbox = {
    ...backfill,
    ...providerApi,
    ...ghostHide,
    ...backendSync,
    mountMemoryWand: (actions) => { capturedWandActions = actions; return true; },
    refreshMemoryPanel: () => {},
    openMemoryCenter: () => true,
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
    sessionStorage: mockSessionStorage,
    localStorage: mockLocalStorage,
    toastr: undefined,
    jQuery: jquery,
    extension_settings: settings,
    eventSource: {
        on: (event, handler) => handlers.set(event, handler),
        removeListener: () => {},
        makeLast: () => {}
    },
    event_types: {
        CHAT_CHANGED: 'chat_changed',
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_EDITED: 'message_edited',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_DELETED: 'message_deleted',
        SETTINGS_UPDATED: 'settings_updated'
    },
    extension_prompt_types: { IN_CHAT: 1 },
    setExtensionPrompt: (key, value) => prompts.set(key, value),
    getRequestHeaders: () => ({}),
    saveSettings: async () => {
        saveSettingsCalls += 1;
        if (saveSettingsCalls === 1 && sandbox._simulateSaveDelay) {
            // First call doesn't trigger the event immediately
            setTimeout(async () => {
                const fn = handlers.get('settings_updated');
                if (fn) await fn();
            }, sandbox._simulateSaveDelay);
        } else {
            const fn = handlers.get('settings_updated');
            if (fn) await fn();
        }
    },
    saveSettingsDebounced: () => {},
    getContext: () => context,
    GraphStorage: class {
        async loadGraph() { return null; }
        async saveGraph() {}
    },
    EmbeddingService: class {
        get enabled() { return true; }
        get spaceId() { return '["openai-compatible","https://api.example.com","text-embedding-3-small"]'; }
        async embedText() { return new Float32Array([1, 0, 0]); }
        async embedTexts(texts) { return texts.map(() => new Float32Array([1, 0, 0])); }
        async probeLegacySpace() {
            if (probeMode === 'mismatch') return { status: 'mismatch', reason: '维度或空间不一致' };
            return { status: 'matched', spaceId: this.spaceId };
        }
    },
    LongTermEpistemicGraph: class { constructor() { return graphInstance; } },
    importGraphJsonImpl: async () => ({}),
    exportGraphJsonImpl: () => '{}',
    document: { getElementById: () => null, querySelector: () => null },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: () => 0,
    globalThis: null,
};
sandbox.globalThis = sandbox;
vm.runInNewContext(source, sandbox, { filename: 'index.js' });
await readyPromise;

const interceptor = sandbox.epistemicGraphInterceptor;
const parseAndApplyGraphMarkup = sandbox.parseAndApplyGraphMarkup;
const wandActions = capturedWandActions;

// 1. 单卡多角色 name2="剧团总卡" 自动切 scene，不污染 graph.npcs 且不打码全楼
await graphInstance.ingestEvent({
    event: { id: 'evt_0', messageId: 0, participants: ['沈星', '陆离'], summary: '排练厅对话' },
    facts: [
        { id: 'f_stage', content: '沈星把剧本锁进了后台铁箱。', entities: ['沈星', '剧本'], keywords: ['剧本', '铁箱'] }
    ],
    epistemicGrants: [
        { npcId: '沈星', factId: 'f_stage', sourceType: 'ACTOR', learnedAtMsg: 0 },
        { npcId: '陆离', factId: 'f_stage', sourceType: 'WITNESS', learnedAtMsg: 0 }
    ]
});
const multiRoleChat = [
    { mes_id: 0, name: '剧团总卡', mes: '沈星与陆离在排练厅对词。' },
    { mes_id: 1, name: '剧团总卡', mes: '林雾独自走进道具间。' },
    { mes_id: 2, is_user: true, name: 'User', mes: '剧本在哪里？' }
];
context.chat = multiRoleChat.map(m => ({ ...m }));
context.name2 = '剧团总卡';
const outboundMulti = multiRoleChat.map(m => ({ ...m }));
await interceptor(outboundMulti, 8192, () => {}, 'normal');

assert.equal(graphInstance.npcs.has('剧团总卡'), false, 'P0-1: card/world name2 must NOT be polluted into graph.npcs');
assert.equal(outboundMulti[0].mes, '沈星与陆离在排练厅对词。', 'P0-1: scene mode must not mask floor 0');
assert.equal(outboundMulti[1].mes, '林雾独自走进道具间。', 'P0-1: scene mode must not mask floor 1');
assert.match(prompts.get('epistemic_graph_rag') || '', /沈星把剧本锁进了后台铁箱/, 'P0-1: scene mode should inject scene epistemic prompt');

// 2. MESSAGE_DELETED 传入 arg = newLen（19楼删第15楼传入18）时，通过 floorStamp 精确定位第15楼并平移
graphInstance.deserialize({});
context.chat = Array.from({ length: 19 }, (_, i) => ({
    mes_id: i,
    name: '沈星',
    mes: `第${i}楼剧情内容`
}));
await handlers.get('chat_changed')();

await graphInstance.ingestEvent({
    event: { id: 'evt_15', messageId: 15, participants: ['沈星'], summary: '第15楼事件', floorStamp: backfill.floorStamp(context.chat[15]) },
    facts: [{ id: 'fact_15', content: '第15楼的临时密码是999。', entities: ['密码'], keywords: ['密码'] }],
    epistemicGrants: [{ npcId: '沈星', factId: 'fact_15', sourceType: 'ACTOR', learnedAtMsg: 15 }]
});
await graphInstance.ingestEvent({
    event: { id: 'evt_17', messageId: 17, participants: ['沈星'], summary: '第17楼事件', floorStamp: backfill.floorStamp(context.chat[17]) },
    facts: [{ id: 'fact_17', content: '第17楼拿到舞台钥匙。', entities: ['钥匙'], keywords: ['钥匙'] }],
    epistemicGrants: [{ npcId: '沈星', factId: 'fact_17', sourceType: 'ACTOR', learnedAtMsg: 17 }]
});

// Delete floor 15 from 19-floor chat, ST passes arg = 18 (newLen)
context.chat.splice(15, 1);
assert.equal(context.chat.length, 18);
await handlers.get('message_deleted')(18);

assert.equal(graphInstance.facts.has('fact_15'), false, 'P1-2: deleted floor 15 fact must be removed');
assert.equal(graphInstance.facts.has('fact_17'), true, 'P1-2: floor 17 fact must survive');
assert.equal(graphInstance.facts.get('fact_17').messageId, 16, 'P1-2: floor 17 fact must shift to floor 16');
assert.equal(graphInstance.events.get('evt_17').messageId, 16, 'P1-2: floor 17 event must shift to floor 16');

// 3. 同楼 <ta_graph_delta> + <graph_op> TELL 局部裸 factId 映射
graphInstance.deserialize({});
graphInstance.ensureNpc('甲');
graphInstance.ensureNpc('乙');
const sameFloorText = `甲把密信交给了乙。<ta_graph_delta>{"present":["甲","乙"],"location":"走廊","facts":[{"id":"fact_1","content":"密信里写着午夜行动。","entities":["甲","乙","密信"],"keywords":["密信","午夜"]}],"grants":[{"npcId":"甲","factId":"fact_1","sourceType":"ACTOR"}]}</ta_graph_delta><graph_op>{"type":"TELL","from":"甲","to":"乙","factId":"fact_1","text":"午夜按计划行动。"}</graph_op>`;
const applied = await parseAndApplyGraphMarkup(sameFloorText, 3, graphInstance);
assert.equal(applied, true, 'P2-4: markup should be applied');
const turnFact = [...graphInstance.facts.values()].find(f => f.content.includes('密信里写着午夜行动'));
assert.ok(turnFact, 'P2-4: normalized turn fact should exist');
assert.notEqual(turnFact.id, 'fact_1', 'P2-4: bare fact_1 should be normalized to turn_* id');
const yiEdge = graphInstance.knowledgeEdges.get('乙')?.get(turnFact.id);
assert.ok(yiEdge, 'P2-4: same-floor <graph_op> TELL must map bare fact_1 to normalized turn_* id');
assert.equal(yiEdge.distortedContent, '午夜按计划行动。', 'P2-4: distortedContent from TELL must be recorded');

// 4. cache_friendly + steppedWindow 窗口对齐
graphInstance.deserialize({});
graphInstance.ensureNpc('甲');
graphInstance.ensureNpc('乙');
await graphInstance.ingestEvent({
    event: { id: 'evt_secret_7', messageId: 7, participants: ['甲', '乙'], summary: '第7楼秘密' },
    facts: [
        { id: 'fact_secret_7', content: '乙把金怀表藏在袖口里。', entities: ['乙', '金怀表'], keywords: ['金怀表', '袖口'], isSecret: true, anchor: '金怀表' }
    ],
    epistemicGrants: [
        { npcId: '乙', factId: 'fact_secret_7', sourceType: 'ACTOR', learnedAtMsg: 7 }
    ]
});
const steppedChat = Array.from({ length: 25 }, (_, i) => ({
    mes_id: i,
    name: '乙',
    mes: i === 7 ? '乙在灯下整理袖口，悄悄收好金怀表。' : `第${i}楼日常对话`
}));
context.chat = steppedChat.map(m => ({ ...m }));
context.name2 = '甲';
settings['st-epistemic-graph-rag'].speakerMode = 'follow';
settings['st-epistemic-graph-rag'].isolationMode = 'cache_friendly';
settings['st-epistemic-graph-rag'].steppedWindow = true;
settings['st-epistemic-graph-rag'].recentWindowSize = 16; // rawCutoff = 9, stepped cutoff = 6
// Floor 7 is in [cutoff=6, rawCutoff=9) -> must NOT be modified by restrictSceneDetails!
const steppedOutbound = steppedChat.map(m => ({ ...m }));
await interceptor(steppedOutbound, 8192, () => {}, 'normal');
assert.equal(steppedOutbound[7].mes, '乙在灯下整理袖口，悄悄收好金怀表。',
    'P1-3: cache_friendly + steppedWindow must not rewrite floors in [cutoff, rawWindowStart)');

// 5. P2-1 API Key 持久化测试 (localStorage/sessionStorage) 与 bindLegacyVectors 状态
const testApiCfg = { mode: 'openai-compatible', baseUrl: 'https://api.example.com', model: 'text-embedding-3-small' };
await wandActions.saveApis({
    summary: { mode: 'tavern' },
    vector: { ...testApiCfg, rememberSession: true, apiKey: 'sk-test-123' }
});
const sessionKey = 'eg_session_key_vector:https://api.example.com';
const localKey = 'eg_local_key_vector:https://api.example.com';
assert.equal(mockSessionStorage.getItem(sessionKey), 'sk-test-123', 'P2-1: sessionStorage should store key when rememberSession=true');
assert.equal(mockLocalStorage.getItem(localKey), 'sk-test-123', 'P2-1: localStorage should store key when rememberSession=true');

// Verify getSavedApiKeyState returns correct persisted info
let keyState = wandActions.getState().apiKeyState?.vector;
assert.equal(keyState?.hasKey, true);
assert.equal(keyState?.persisted, true);
assert.equal(keyState?.storage, 'local');

// 模拟关浏览器重开：内存状态被清空，但 local storage 还在。不过我们在测试里不方便清内存，就直接覆盖一个不保存的值
await wandActions.saveApis({
    summary: { mode: 'tavern' },
    vector: { ...testApiCfg, rememberSession: false, apiKey: null }
});
assert.equal(mockSessionStorage.getItem(sessionKey), null, 'P2-1: setting key to null must clear sessionStorage');
assert.equal(mockLocalStorage.getItem(localKey), null, 'P2-1: setting key to null must clear localStorage');
keyState = wandActions.getState().apiKeyState?.vector;
assert.equal(keyState?.hasKey, false);
assert.equal(keyState?.persisted, false);

// 模拟 saveSettings 延迟，验证 saveApis 内部重试能拿到 SETTINGS_UPDATED
sandbox._simulateSaveDelay = 600; 
let previousSaveSettingsCalls = saveSettingsCalls;
await wandActions.saveApis({
    summary: { mode: 'tavern' },
    vector: { ...testApiCfg, rememberSession: true, apiKey: 'sk-delay-123' }
});
assert.ok(saveSettingsCalls > previousSaveSettingsCalls, 'saveApis should have called saveSettings repeatedly');
keyState = wandActions.getState().apiKeyState?.vector;
assert.equal(keyState?.hasKey, true);

// P2-3 bindLegacyVectors mismatch vs matched
graphInstance.facts.set('legacy_f1', {
    id: 'legacy_f1',
    shortId: 'f99',
    eventId: 'evt_legacy',
    messageId: 0,
    content: '这是一条旧版未绑定空间的向量事实',
    entities: [],
    keywords: [],
    embedding: new Float32Array([0.5, 0.5, 0]),
    embeddingSpace: ''
});
probeMode = 'mismatch';
const mismatchRes = await wandActions.bindLegacyVectors({ force: false });
assert.equal(mismatchRes.ok, false, 'P2-3: mismatch must return ok=false');
assert.equal(mismatchRes.noticeKind, 'warn', 'P2-3: mismatch must use warn noticeKind');
assert.match(mismatchRes.message, /不匹配/, 'P2-3: mismatch must include clear Chinese message');

probeMode = 'matched';
const matchedRes = await wandActions.bindLegacyVectors({ force: false });
assert.equal(matchedRes.ok, true, 'P2-3: matched must return ok=true');
assert.equal(matchedRes.noticeKind, 'ok', 'P2-3: matched must use ok noticeKind');
assert.match(matchedRes.message, /已认领/, 'P2-3: matched must include clear Chinese message');

const callsBeforeSaveConfig = saveSettingsCalls;
const savedCfg = await capturedWandActions.saveConfig({ topK: 9, recentWindowSize: 20 });
assert.equal(settings['st-epistemic-graph-rag'].topK, 9, 'saveConfig must persist topK immediately');
assert.equal(settings['st-epistemic-graph-rag'].recentWindowSize, 20, 'saveConfig must persist recentWindowSize immediately');
assert.equal(savedCfg.topK, 9, 'saveConfig return value must reflect updated topK');
assert.equal(savedCfg.recentWindowSize, 20, 'saveConfig return value must reflect updated recentWindowSize');
assert.equal(saveSettingsCalls, callsBeforeSaveConfig + 1, 'saveConfig must invoke saveSettings immediately');

// 6. parseAndApplyGraphMarkup 容错解析（未转义换行、尾逗号、//注释、未转义引号、代码块包裹）+ timeAnchor 必建 + coveredFloors
{
    graphInstance.deserialize({});
    assert.equal(graphInstance.timeAnchor, null);
    const chatForParse = [
        { is_user: false, name: '旁白', mes: '雾港傍晚起雾。' },
        { is_user: true, name: 'User', mes: '我把黄铜钥匙 K-19 放在桌角。' },
        { is_user: false, name: '沈星', mes: '沈星收下了钥匙。' }
    ];
    const noisyDelta = `正文结束。
<ta_graph_delta>
\`\`\`json
{
  // 注释行
  "present": ["沈星", "User"],
  "storyTime": "第1天·傍晚",
  "location": "客厅",
  "facts": [
    {
      "id": "fact_1",
      "content": "User 把编号 "K-19" 的黄铜钥匙放在桌角，
沈星收好了它。",
      "entities": ["沈星", "K-19", "黄铜钥匙"],
      "keywords": ["K-19", "钥匙",],
    },
  ],
  "grants": [
    { "npcId": "沈星", "factId": "fact_1", "sourceType": "ACTOR", },
  ],
}
\`\`\`
</ta_graph_delta>`;
    chatForParse[2].mes = noisyDelta;
    const ok = await parseAndApplyGraphMarkup(noisyDelta, 2, graphInstance, {
        stamp: backfill.floorStamp(chatForParse[2]),
        rawChat: chatForParse
    });
    assert.equal(ok, true, 'tolerant parseAndApplyGraphMarkup must succeed on fenced/commented/multiline/quoted/trailing-comma delta');
    assert.ok(graphInstance.timeAnchor, 'parseAndApplyGraphMarkup must initialize timeAnchor even when storyTime is provided');
    assert.equal(graphInstance.timeAnchor.currentLabel, '第1天·傍晚');
    assert.equal(graphInstance.facts.size, 1);
    assert.ok(graphInstance.coveredFloors.has(2), 'coveredFloors must include floor 2');
    assert.ok(graphInstance.coveredFloors.has(1), 'coveredFloors must include paired user floor 1');
}

// 7. activeGraphChatId 滞后时 epistemicGraphInterceptor 与 MESSAGE_RECEIVED 自动 syncCurrentChatGraph，不丢第1轮规则与入库落盘
{
    let saveMetaCalls = 0;
    context.chatId = 'brand-new-unsynced-chat';
    context.chatMetadata = {};
    context.saveMetadata = async () => { saveMetaCalls++; };
    context.name2 = '沈星';
    context.chat = [
        { mes_id: 0, is_user: false, name: '沈星', mes: '2026年5月3日 傍晚，客厅亮起暖灯。' },
        { mes_id: 1, is_user: true, name: 'User', mes: '我把钥匙 K-19 交给你。' }
    ];
    prompts.clear();
    // 故意不触发 chat_changed，模拟 activeGraphChatId 仍停留在旧 chatId
    const outbound = context.chat.map(m => ({ ...m }));
    await interceptor(outbound, 8192, () => {}, 'normal');
    assert.match(prompts.get('epistemic_graph_rag_build') || '', /<ta_graph_delta>/, 'lagging chatId must auto-sync and inject BUILD_PROMPT_TAG on Turn 1');
    assert.match(prompts.get('epistemic_graph_rag_build') || '', /\[当前剧情时间基准\][\s\S]*2026年5月3日 傍晚/, 'Turn 1 BUILD_PROMPT_TAG must include baseline time anchor');

    // 再切一个未同步的新 chatId，直接触发 MESSAGE_RECEIVED，确认不静默 return 且写入 chatMetadata.epistemic_graph_backup_v1
    context.chatId = 'another-unsynced-chat';
    context.chatMetadata = {};
    context.chat = [
        { mes_id: 0, is_user: false, name: '沈星', mes: '客厅里很安静。' },
        { mes_id: 1, is_user: true, name: 'User', mes: '记住 K-19。' },
        {
            mes_id: 2,
            is_user: false,
            name: '沈星',
            mes: '好。<ta_graph_delta>{"present":["沈星"],"storyTime":"第1天·傍晚","facts":[{"id":"f1","content":"沈星收下 K-19 钥匙","entities":["沈星","K-19"],"keywords":["K-19","钥匙"]}],"grants":[{"npcId":"沈星","factId":"f1","sourceType":"ACTOR"}]}</ta_graph_delta>'
        }
    ];
    await handlers.get('message_received')(2);
    assert.equal(graphInstance.facts.size, 1, 'MESSAGE_RECEIVED on lagging chatId must auto-sync and ingest delta');
    const backup = context.chatMetadata?.epistemic_graph_backup_v1;
    assert.equal(backup?.schema, 1, 'MESSAGE_RECEIVED must persist backend backup envelope to chatMetadata');
    assert.equal(backup?.graph?.timeAnchor?.currentLabel, '第1天·傍晚', 'backend backup must retain updated timeAnchor');
    assert.ok(saveMetaCalls >= 1, 'saveMetadata must be invoked when persisting backend backup');
}

console.log('[PASS] verify_entry_lifecycle: P0-1, P1-2, P1-3, P2-1, P2-3, P2-4 全部通过');
