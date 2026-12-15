import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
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
        isolationMode: 'strict',
        steppedWindow: true,
    }
};
const context = {
    chatId: 'kanzaki-ren-chat',
    groupId: null,
    name1: '凛冬',
    name2: '神崎莲',
    characters: [{ name: '神崎莲' }],
    chatMetadata: {},
    chat: []
};
const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
let readyPromise;

function jquery(arg) {
    if (typeof arg === 'function') {
        readyPromise = Promise.resolve().then(arg);
        return;
    }
    return {
        length: 1,
        on() { return this; },
        val() { return this; },
        text() { return this; },
        attr() { return this; },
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
    isMemoryCenterOpen: () => false,
    toggleMemoryCenter: () => {},
    createHaroFab: () => ({ mount() { return true; }, setVisible() {}, sync() {} }),
    ensureDisplayHideRegex: () => {},
    runBatchEpisodeConsolidation: async () => ({}),
    listWorldbookSeedEntries: async () => [],
    previewWorldbookSeed: async () => ({}),
    importWorldbookSeed: async () => ({}),
    generateSummary: async () => '',
    normalizeProviderConfig: x => x,
    setSessionApiKey: () => {},
    testProviderApi: async () => ({}),
    fetchProviderModels: async () => [],
    detectTransAmKernel: () => false,
    isTransAmPluginToolDisabled: () => false,
    buildBackfillSystemPrompt: () => '',
    detectProviderModelInfo: () => ({}),
    buildExportFilename: () => 'graph.json',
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
    toastr: undefined,
    jQuery: jquery,
    extension_settings: settings,
    eventSource: { on: (event, handler) => handlers.set(event, handler) },
    event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received' },
    extension_prompt_types: { IN_CHAT: 1 },
    setExtensionPrompt: (key, value) => prompts.set(key, value),
    getRequestHeaders: () => ({}),
    saveSettings: () => {},
    saveSettingsDebounced: () => {},
    getContext: () => context,
    GraphStorage: class {
        async loadGraph() { return null; }
        async saveGraph() {}
    },
    EmbeddingService: class { async embedText() { return null; } },
    LongTermEpistemicGraph: class { constructor() { return graphInstance; } },
    importGraphJsonImpl: async () => ({}),
    exportGraphJsonImpl: () => '{}',
    document: { getElementById: () => null, querySelector: () => null },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: () => 0,
    clearTimeout: () => {},
    globalThis: null,
};
sandbox.globalThis = sandbox;
vm.runInNewContext(source, sandbox, { filename: 'index.js' });
await readyPromise;

const interceptor = sandbox.epistemicGraphInterceptor;
assert.equal(typeof interceptor, 'function');
assert.equal(typeof sandbox.resolveFollowState, 'function');
assert.equal(typeof sandbox.resolveActiveNpc, 'function');

// 构建与用户真实存档一致的 0~8 楼聊天与图谱结构
const rawChat = [
    {
        name: '神崎莲',
        is_user: false,
        is_system: false,
        send_date: '2026-12-11T17:48:38.878Z',
        mes: '此卡限bg，开场白选项1：坏妹妹路线。'
    },
    {
        name: '凛冬',
        is_user: true,
        is_system: false,
        send_date: '2026-12-11T17:49:48.489Z',
        mes: '1 莲的妹妹暗恋黑崎。凛冬经常放学后趁神崎莲工作时偷偷去黑崎家写作业，算是两人的小秘密。'
    },
    {
        name: '神崎莲',
        is_user: false,
        is_system: false,
        send_date: '2026-12-12T03:54:27.844Z',
        mes: '凛冬在黑崎琉生公寓把纯麦烧酒当水喝写讲义。神崎莲来电说送了宇治抹茶千层，凛冬谎称在学校图书室。神崎莲顺路登门取银质袖扣，凛冬躲入主卧门后，将塑料按动笔落在茶几上。黑崎琉生谎称有女伴休息，神崎莲敲打黑崎后取走银质袖扣离开。'
    },
    {
        name: '凛冬',
        is_user: true,
        is_system: false,
        send_date: '2026-12-12T04:06:05.984Z',
        mes: '凛冬面不改色地晃了晃玻璃杯里的残酒，学着神崎莲刚才的腔调对黑崎琉生说：“听见没，哥哥让你少祸害正经念书的女大学生。”'
    },
    {
        name: '神崎莲',
        is_user: false,
        is_system: false,
        send_date: '2026-12-12T04:06:06.236Z',
        mes: '神崎莲离开后，藏身主卧的凛冬走出客厅调侃黑崎琉生。黑崎琉生抽走酒杯并威胁拍张这支笔的照片发给神崎莲。凛冬收走学生按动笔，承诺下周赔兼八烧酒与七星香烟封口，并借银色扁铁盒薄荷糖消除酒气。'
    },
    {
        name: '凛冬',
        is_user: true,
        is_system: false,
        send_date: '2026-12-12T04:14:57.332Z',
        mes: '凛冬将银色薄荷糖铁盒搁回茶几台面，对黑崎琉生说放心不会牵扯到他，随后在黑崎家洗澡刷牙换衣。'
    },
    {
        name: '神崎莲',
        is_user: false,
        is_system: false,
        send_date: '2026-12-12T04:34:10.849Z',
        mes: '凛冬在黑崎琉生公寓冲去酒气换上备用衣物，将学生按动笔与薄荷糖铁盒塞进角落推严锁在电视柜抽屉，并与黑崎琉生约定晚上八点后发个句号对暗号再过来。'
    },
    {
        name: '凛冬',
        is_user: true,
        is_system: false,
        send_date: '2026-12-12T04:48:18.517Z',
        mes: '凛冬关掉吹风机走出洗漱间，隔着吧台认真向黑崎道谢：“谢谢琉生哥今天替我打掩护啦。”走之前抱了一下黑崎并亲了一口他的左脸颊。'
    },
    {
        name: '神崎莲',
        is_user: false,
        is_system: false,
        send_date: '2026-12-12T05:56:33.591Z',
        mes: '凛冬吹干头发走出洗漱间向黑崎琉生道谢替我打掩护啦，临走前拥抱黑崎琉生并在他左脸颊亲了一口，约定下次带谢礼，随后开门步入走廊并在走廊收到神崎莲的来电。'
    }
];

context.chat = rawChat.map(m => ({ ...m }));
await handlers.get('chat_changed')();

graphInstance.ensureNpc('凛冬');
graphInstance.ensureNpc('神崎莲');
graphInstance.ensureNpc('黑崎琉生');
graphInstance.timeAnchor = {
    baseFloor: 2,
    baseLabel: '第1天·傍晚 18:15',
    currentFloor: 8,
    currentLabel: '第1天·傍晚 19:20—19:30'
};

// Floor 2: 凛冬、黑崎琉生、神崎莲 三人在场（含对神崎莲保密的 isSecret 事实 f6, f7, f8 与共知事实 f9）
await graphInstance.ingestEvent({
    event: {
        id: 'evt_msg_2',
        messageId: 2,
        timestamp: '第1天·傍晚 18:15—18:35',
        location: '西新宿·黑崎琉生暂住的高层公寓',
        participants: ['凛冬', '黑崎琉生', '神崎莲'],
        floorStamp: backfill.floorStamp(rawChat[2]),
        coveredPairFloors: [1, 2]
    },
    facts: [
        {
            id: 'turn_2_u795e_u5d0e_u83b2_1',
            shortId: 'f6',
            content: '凛冬放学后在黑崎琉生暂住的西新宿公寓客厅将纯麦烧酒当水喝着写大学经济学讲义。',
            entities: ['凛冬', '黑崎琉生', '西新宿公寓'],
            keywords: ['麦烧酒', '写作业', '小秘密'],
            isSecret: true,
            anchor: '纯麦烧酒'
        },
        {
            id: 'turn_2_u795e_u5d0e_u83b2_2',
            shortId: 'f7',
            content: '神崎莲致电凛冬告知已让人往家里冰箱送了宇治抹茶千层并询问其去向，凛冬谎称自己仍在学校图书室整理讲义。',
            entities: ['神崎莲', '凛冬', '宇治抹茶千层'],
            keywords: ['电话', '抹茶千层', '学校图书室'],
            isSecret: true,
            anchor: '宇治抹茶千层'
        },
        {
            id: 'turn_2_u795e_u5d0e_u83b2_3',
            shortId: 'f8',
            content: '神崎莲赴俱乐部营业前顺路登门黑崎琉生公寓取袖扣，凛冬抓起讲义与帆布包躲入主卧门后，将半杯麦烧酒与透明塑料按动笔遗落在客厅茶几上。',
            entities: ['凛冬', '神崎莲', '黑崎琉生', '塑料按动笔'],
            keywords: ['躲入主卧', '按动笔', '袖扣'],
            isSecret: true,
            anchor: '塑料按动笔'
        },
        {
            id: 'turn_2_u795e_u5d0e_u83b2_4',
            shortId: 'f9',
            content: '黑崎琉生向神崎莲谎称主卧内有女伴休息，神崎莲凭茶几上的学生按动笔与纯麦烧酒敲打黑崎勿招惹普通念书女孩并强调绝不让凛冬沾染灰暗圈子，随后取走银质袖扣离开。',
            entities: ['神崎莲', '黑崎琉生', '银质袖扣'],
            keywords: ['女伴', '护短', '底线'],
            isSecret: false,
            anchor: '银质袖扣'
        }
    ],
    epistemicGrants: [
        {
            npcId: '神崎莲',
            factId: 'turn_2_u795e_u5d0e_u83b2_2',
            sourceType: 'ACTOR',
            learnedAtMsg: 2,
            confidence: 1,
            distortedContent: '神崎莲致电凛冬告知已让人往家里冰箱送了宇治抹茶千层，凛冬表示自己仍在学校图书室整理讲义。'
        },
        { npcId: '神崎莲', factId: 'turn_2_u795e_u5d0e_u83b2_4', sourceType: 'ACTOR', learnedAtMsg: 2, confidence: 1 },
        { npcId: '黑崎琉生', factId: 'turn_2_u795e_u5d0e_u83b2_1', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 1 },
        { npcId: '黑崎琉生', factId: 'turn_2_u795e_u5d0e_u83b2_2', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 1 },
        { npcId: '黑崎琉生', factId: 'turn_2_u795e_u5d0e_u83b2_3', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 1 },
        { npcId: '黑崎琉生', factId: 'turn_2_u795e_u5d0e_u83b2_4', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 1 }
    ]
});

// Floor 4: 仅 凛冬 + 黑崎琉生 在场
await graphInstance.ingestEvent({
    event: {
        id: 'evt_msg_4',
        messageId: 4,
        timestamp: '第1天·傍晚 18:36—18:48',
        location: '黑崎琉生住处客厅',
        participants: ['凛冬', '黑崎琉生'],
        userMsgPresent: ['黑崎琉生'],
        floorStamp: backfill.floorStamp(rawChat[4]),
        coveredPairFloors: [3, 4]
    },
    facts: [
        {
            id: 'turn_4_u795e_u5d0e_u83b2_1',
            shortId: 'f10',
            content: '神崎莲离开后，藏身主卧的凛冬走出客厅调侃黑崎琉生，黑崎琉生抽走她的纯麦烧酒杯并以向神崎莲发送学生按动笔照片施压逼问她来此的目的。',
            entities: ['凛冬', '黑崎琉生', '学生按动笔', '纯麦烧酒'],
            keywords: ['主卧', '纯麦烧酒', '按动笔', '施压'],
            isSecret: true,
            anchor: '拍张这支笔的照片'
        },
        {
            id: 'turn_4_u795e_u5d0e_u83b2_2',
            shortId: 'f11',
            content: '凛冬收走茶几上的学生按动笔，承诺下周匿名赔黑崎琉生一瓶兼八烧酒与两条七星香烟封口，并含下薄荷糖消除酒气。',
            entities: ['凛冬', '黑崎琉生', '学生按动笔', '薄荷糖'],
            keywords: ['封口', '兼八', '薄荷糖', '查岗'],
            isSecret: true,
            anchor: '银色扁铁盒薄荷糖'
        }
    ],
    epistemicGrants: [
        { npcId: '黑崎琉生', factId: 'turn_4_u795e_u5d0e_u83b2_1', sourceType: 'ACTOR', learnedAtMsg: 4, confidence: 1 },
        { npcId: '黑崎琉生', factId: 'turn_4_u795e_u5d0e_u83b2_2', sourceType: 'WITNESS', learnedAtMsg: 4, confidence: 1 }
    ]
});

// Floor 6: 仅 凛冬 + 黑崎琉生 在场
await graphInstance.ingestEvent({
    event: {
        id: 'evt_msg_6',
        messageId: 6,
        timestamp: '第1天·傍晚 18:48—19:20',
        location: '黑崎琉生的公寓',
        participants: ['凛冬', '黑崎琉生'],
        userMsgPresent: ['黑崎琉生'],
        floorStamp: backfill.floorStamp(rawChat[6]),
        coveredPairFloors: [5, 6]
    },
    facts: [
        {
            id: 'turn_6_u795e_u5d0e_u83b2_1',
            shortId: 'f12',
            content: '凛冬在黑崎琉生公寓内用自备无香洗护用品洗澡刷牙，换上存放在壁柜里的备用衣物。',
            entities: ['凛冬', '黑崎琉生', '黑崎琉生的公寓'],
            keywords: ['洗澡', '换衣', '洗衣机', '酒气'],
            isSecret: true,
            anchor: '冲去酒气'
        },
        {
            id: 'turn_6_u795e_u5d0e_u83b2_3',
            shortId: 'f14',
            content: '凛冬与黑崎琉生约定今后仅在晚上八点神崎莲进俱乐部营业后过来，且登门前须先发句号消息确认。',
            entities: ['凛冬', '黑崎琉生', '神崎莲'],
            keywords: ['晚上八点', '暗号', '句号', '错峰'],
            isSecret: true,
            anchor: '发个句号对暗号'
        }
    ],
    epistemicGrants: [
        { npcId: '黑崎琉生', factId: 'turn_6_u795e_u5d0e_u83b2_1', sourceType: 'WITNESS', learnedAtMsg: 6, confidence: 1 },
        { npcId: '黑崎琉生', factId: 'turn_6_u795e_u5d0e_u83b2_3', sourceType: 'ACTOR', learnedAtMsg: 6, confidence: 1 }
    ]
});

// Floor 8: 仅 凛冬 + 黑崎琉生 在场
await graphInstance.ingestEvent({
    event: {
        id: 'evt_msg_8',
        messageId: 8,
        timestamp: '第1天·傍晚 19:20—19:30',
        location: '黑崎琉生公寓吧台与玄关外走廊',
        participants: ['凛冬', '黑崎琉生'],
        userMsgPresent: ['黑崎琉生'],
        floorStamp: backfill.floorStamp(rawChat[8]),
        coveredPairFloors: [7, 8]
    },
    facts: [
        {
            id: 'turn_8_u795e_u5d0e_u83b2_1',
            shortId: 'f20',
            content: '凛冬从黑崎琉生公寓洗漱间吹干头发走出，隔着吧台向黑崎琉生道谢其替自己向神崎莲打掩护。',
            entities: ['凛冬', '黑崎琉生', '学生按动笔'],
            keywords: ['打掩护', '道谢', '学生按动笔', '吧台'],
            isSecret: true,
            anchor: '替我打掩护啦'
        },
        {
            id: 'turn_8_u795e_u5d0e_u83b2_2',
            shortId: 'f21',
            content: '凛冬在离开黑崎琉生公寓前拥抱了黑崎琉生并亲吻其左脸颊，承诺下次带他喜欢的东西作为谢礼，随后离开公寓并在走廊收到神崎莲的来电。',
            entities: ['凛冬', '黑崎琉生', '神崎莲'],
            keywords: ['拥抱', '亲吻脸颊', '谢礼', '离开', '来电'],
            isSecret: true,
            anchor: '亲了一口'
        }
    ],
    epistemicGrants: [
        { npcId: '黑崎琉生', factId: 'turn_8_u795e_u5d0e_u83b2_1', sourceType: 'WITNESS', learnedAtMsg: 8, confidence: 1 },
        { npcId: '黑崎琉生', factId: 'turn_8_u795e_u5d0e_u83b2_2', sourceType: 'WITNESS', learnedAtMsg: 8, confidence: 1 }
    ]
});

// 写入 coveredFloors: 1..8（包含配对的 User 楼层 1, 3, 5, 7）
for (let f = 1; f <= 8; f++) {
    graphInstance.coveredFloors.set(f, backfill.floorStamp(rawChat[f]));
}

// 断言 1：Floor 8 之后继续与黑崎琉生互动时，resolveActiveNpc() 自动跟随返回 "黑崎琉生"（不再死锁 "神崎莲"）
context.chat = [
    ...rawChat.map(m => ({ ...m })),
    {
        name: '凛冬',
        is_user: true,
        is_system: false,
        send_date: '2026-12-12T06:09:20.364Z',
        mes: '凛冬没有立刻按接听，反而转身敲了敲黑崎琉生的房门。'
    }
];

const followAfter8 = sandbox.resolveFollowState();
assert.equal(followAfter8.isSceneMode, false, 'Floor 8 唯一非玩家在场角色为黑崎琉生时应为单人跟随模式');
assert.equal(followAfter8.activeNpc, '黑崎琉生', 'Floor 8 后 followState.activeNpc 必须自动跟随为黑崎琉生');
assert.equal(sandbox.resolveActiveNpc(), '黑崎琉生', 'Floor 8 后 resolveActiveNpc() 必须返回黑崎琉生');

// 断言 2：拦截器处理后，第 3~8 楼完整保留给 "黑崎琉生"（零条 "神崎莲 不在场" 误遮蔽），且第 1、3、5、7 楼 User 消息绝不被替换成 "【本角色未注意到该段细节】"
prompts.clear();
const outboundKurosaki = context.chat.map(m => ({ ...m }));
await interceptor(outboundKurosaki, 8192, () => {}, 'normal');

for (let f = 1; f <= 8; f++) {
    assert.ok(
        !outboundKurosaki[f].mes.includes('神崎莲 不在场'),
        `第 ${f} 楼绝不应被误遮蔽为 "神崎莲 不在场"（实际: ${outboundKurosaki[f].mes}）`
    );
    assert.ok(
        !outboundKurosaki[f].mes.includes('黑崎琉生 不在场'),
        `第 ${f} 楼黑崎琉生全程在场，不应出现不在场隔离`
    );
    assert.notEqual(
        outboundKurosaki[f].mes,
        '【本角色未注意到该段细节】',
        `第 ${f} 楼绝不应被 restrictSceneDetails 误替换成 "【本角色未注意到该段细节】"`
    );
    assert.equal(
        outboundKurosaki[f].mes,
        rawChat[f].mes,
        `第 ${f} 楼原文应对在场的黑崎琉生完整保留`
    );
}
assert.match(
    prompts.get('epistemic_graph_perspective') || '',
    /当前发言角色：黑崎琉生/,
    '视角提示必须切换为 [当前发言角色：黑崎琉生]'
);

// 同时验证若视角切到神崎莲（如手动模式指定神崎莲），第 1 楼在场 User 消息依然不会被 restrictSceneDetails 误替换成 "【本角色未注意到该段细节】"，而第 2 楼对神崎莲保密的私密事实会被严格遮蔽
settings['st-epistemic-graph-rag'].speakerMode = 'manual';
settings['st-epistemic-graph-rag'].activeSpeaker = '神崎莲';
const outboundManualRen = context.chat.map(m => ({ ...m }));
await interceptor(outboundManualRen, 8192, () => {}, 'normal');
assert.equal(
    outboundManualRen[1].mes,
    rawChat[1].mes,
    '即便视角为神崎莲，在场的第 1 楼 User 输入也绝不能被 restrictSceneDetails 误抹成【本角色未注意到该段细节】'
);
assert.ok(
    !outboundManualRen[2].mes.includes('躲入主卧门后'),
    '视角为神崎莲时，第 2 楼对神崎莲保密的凛冬躲入主卧私密细节必须被遮蔽'
);
assert.match(
    outboundManualRen[4].mes,
    /第4楼历史隔离：该事件发生时 神崎莲 不在场/,
    '手动锁定神崎莲视角时，第 4 楼神崎莲不在场应正常隔离'
);
for (const absentUserFloor of [3, 5, 7]) {
    assert.match(
        outboundManualRen[absentUserFloor].mes,
        new RegExp(`第${absentUserFloor}楼历史隔离：该事件发生时 神崎莲 不在场`),
        `手动锁定神崎莲视角时，第 ${absentUserFloor} 楼不在场已覆盖 User 楼层应正常隔离`
    );
}
const sanitizedManualRenStrict = graphInstance.sanitizeChatHistoryForNpc(
    context.chat.map(m => ({ ...m })),
    '神崎莲',
    16,
    { originalChat: context.chat, isolationMode: 'strict' }
);
assert.equal(
    sanitizedManualRenStrict[1].mes,
    rawChat[1].mes,
    'sanitizeChatHistoryForNpc 严格模式下，在场的第 1 楼已覆盖 User 楼层必须保留原文'
);
for (const absentUserFloor of [3, 5, 7]) {
    assert.match(
        sanitizedManualRenStrict[absentUserFloor].mes,
        new RegExp(`第${absentUserFloor}楼历史隔离：该事件发生时 神崎莲 不在场`),
        `sanitizeChatHistoryForNpc 严格模式下，第 ${absentUserFloor} 楼不在场已覆盖 User 楼层必须被隔离`
    );
}
const sanitizedManualRenDefault = graphInstance.sanitizeChatHistoryForNpc(
    context.chat.map(m => ({ ...m })),
    '神崎莲',
    16,
    { originalChat: context.chat }
);
assert.equal(
    sanitizedManualRenDefault[1].mes,
    rawChat[1].mes,
    'sanitizeChatHistoryForNpc 默认模式下，在场的第 1 楼已覆盖 User 楼层保留原文'
);
for (const absentUserFloor of [3, 5, 7]) {
    assert.equal(
        sanitizedManualRenDefault[absentUserFloor].mes,
        rawChat[absentUserFloor].mes,
        `sanitizeChatHistoryForNpc 默认 cache_friendly 模式下，第 ${absentUserFloor} 楼不在场已覆盖 User 楼层在近期窗口内保留原文`
    );
}
settings['st-epistemic-graph-rag'].speakerMode = 'follow';
settings['st-epistemic-graph-rag'].activeSpeaker = '';

// 断言 3a：新输入明确接起神崎莲电话，只召回神崎莲知道的内容。
context.chat = [
    ...rawChat.map(m => ({ ...m })),
    {
        name: '凛冬',
        is_user: true,
        is_system: false,
        send_date: '2026-12-12T06:10:00.000Z',
        mes: '凛冬接起走廊里神崎莲打来的电话，用平稳的语气问哥哥怎么这时候打电话过来。'
    }
];
const followPhoneCall = sandbox.resolveFollowState();
assert.equal(followPhoneCall.activeNpc, '神崎莲');
prompts.clear();
// 将 2/4/6/8 楼设为紧凑摘要态以触发全部楼层事实进入 单角色 检索验证认知隔离
const compactPhoneChat = context.chat.map((m, idx) => {
    if (!m.is_user && idx >= 2 && idx <= 8) {
        const compact = `<ta_record>第${idx}楼摘要</ta_record>`;
        return { ...m, mes: compact, extra: { transam_history_window: { compact, original: m.mes } } };
    }
    return { ...m };
});
await interceptor(compactPhoneChat, 8192, () => {}, 'normal');

assert.match(compactPhoneChat[8].mes, /不在场/);
assert.doesNotMatch(prompts.get('epistemic_graph_rag') || '', /scene_npcs=|躲入主卧门后|兼八烧酒|亲吻其左脸颊/);

// 断言 3b：当最新有在场记录的楼层本身就是多名非玩家角色同台（如仅推进到第 2 楼，在场非玩家为 ["黑崎琉生", "神崎莲"]）时，也自动切入 isSceneMode = true
context.chat = [
    ...rawChat.slice(0, 3).map(m => ({ ...m })),
    {
        name: '凛冬',
        is_user: true,
        is_system: false,
        send_date: '2026-12-12T04:06:05.984Z',
        mes: '凛冬从门缝后走出来。'
    }
];
const followAfterFloor2 = sandbox.resolveFollowState();
assert.equal(followAfterFloor2.isSceneMode, true, '第 2 楼多名非玩家角色（黑崎琉生 + 神崎莲）同台时，应自动切入 isSceneMode = true');

// 断言 4（P2-1）：同姓玩家名/单字别名不误触 mentionedNpcs，且点名未进近期 messagePresence 的角色一定优先纳入 sceneNpcs（且玩家名不占名额）
graphInstance.npcs.get('神崎莲').aliases = ['神崎', '莲'];
context.name1 = '神崎凛冬';
context.chat = [
    ...rawChat.map(m => ({ ...m })),
    {
        name: '神崎凛冬',
        is_user: true,
        is_system: false,
        send_date: '2026-12-12T06:11:00.000Z',
        mes: '神崎凛冬端着莲子羹对黑崎琉生笑了笑。'
    }
];
const followSurnameGuard = sandbox.resolveFollowState();
assert.equal(followSurnameGuard.isSceneMode, false, '玩家全名"神崎凛冬"包含"神崎"且正文含单字"莲"时，绝不应误触神崎莲点名');
assert.equal(followSurnameGuard.activeNpc, '黑崎琉生', '防误触后仍应稳定跟随唯一在场角色黑崎琉生');
context.name1 = '凛冬';

graphInstance.ensureNpc('白石千夏');
await graphInstance.ingestEvent({
    event: { id: 'evt_seed_chinatsu', messageId: 0, participants: ['白石千夏'] },
    facts: [{ id: 'f_chinatsu', shortId: 'f99', content: '白石千夏知道俱乐部后门的备用门禁卡放在花坛下。', entities: ['白石千夏', '门禁卡'], keywords: ['门禁卡', '花坛'] }],
    epistemicGrants: [{ npcId: '白石千夏', factId: 'f_chinatsu', sourceType: 'ACTOR', learnedAtMsg: 0, confidence: 1 }]
});
context.chat = [
    ...rawChat.map(m => ({ ...m })),
    {
        name: '凛冬',
        is_user: true,
        is_system: false,
        send_date: '2026-12-12T06:12:00.000Z',
        mes: '凛冬给白石千夏发消息询问俱乐部后门门禁卡的位置。'
    }
];
const followChinatsu = sandbox.resolveFollowState();
assert.equal(followChinatsu.activeNpc, '白石千夏');
assert.ok(followChinatsu.mentionedNpcs.includes('白石千夏'), 'mentionedNpcs 必须包含被点名的白石千夏');
prompts.clear();
await interceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
const chinatsuScenePrompt = prompts.get('epistemic_graph_rag') || '';

assert.doesNotMatch(chinatsuScenePrompt, /scene_npcs=|亲吻其左脸颊/);

// A user-only physical scene with a remote interlocutor. The status panel,
// outside narration and the prior listener are not next-turn speaker votes.
const phone = [
    ...rawChat,
    { is_user: true, name: '凛冬', mes: '给黑崎打电话，问赴约时间。' },
    { is_user: false, name: '神崎莲', mes: '<ta_zh>电话那头答应了。挂断电话，凛冬在讲义边画了一个小圈。</ta_zh><flip_status>神崎莲在上班，听筒里传来声音。</flip_status>' },
];
await graphInstance.ingestEvent({
    event: { id: 'evt_phone', messageId: 10, participants: ['凛冬'], userMsgPresent: ['黑崎琉生'] },
    facts: [{ id: 'phone_promise', content: '黑崎琉生电话约好后天八点半带两盒烤串。', entities: ['黑崎琉生'], keywords: ['烤串'], isSecret: true }],
    epistemicGrants: [{ npcId: '黑崎琉生', factId: 'phone_promise', sourceType: 'ACTOR', learnedAtMsg: 10, confidence: 1 }]
});
async function next(mes, expected) {
    context.chat = [...phone, { is_user: true, name: '凛冬', mes }];
    const outbound = context.chat.map(m => ({ ...m }));
    assert.equal(sandbox.resolveFollowState().activeNpc, expected, mes);
    prompts.clear();
    await interceptor(outbound, 8192, () => {}, 'normal');
    const memory = prompts.get('epistemic_graph_rag') || '';
    if (!expected) {
        assert.equal(memory, '');
        assert.equal(prompts.get('epistemic_graph_perspective') || '', '');
    } else {
        assert.doesNotMatch(outbound[10].mes, /画了一个小圈|神崎莲在上班/);
        assert.equal(outbound.at(-1).mes, mes);
    }
    if (expected !== '黑崎琉生') assert.doesNotMatch([...prompts.values()].join('\n'), /两盒烤串/);
    return memory;
}
assert.match(await next('给黑崎补发短信，确认烤串。', '黑崎琉生'), /两盒烤串/);
await next('等神崎莲回来，跟莲聊聊黑崎的事。', '神崎莲');
await next('向莲提起黑崎琉生的事情。', '神崎莲');
await next('凛冬对神崎莲说：“给黑崎打电话吧。”', '神崎莲');
await next('我想起黑崎琉生。', '');
await next('没有给黑崎发消息。', '');
await next('凛冬独自在书桌前整理讲义。', '');
await next('继续。', '');
// Before the model writes any new graph delta, a named sender plus an immediate
// callback is enough to switch from the previous on-screen NPC and retain the recipient's history.
const previousWithRen = [...phone, {
    is_user: false, name: '神崎莲', mes: '凛冬在门口送神崎莲出门。',
}];
graphInstance.messagePresence.set(11, new Set(['凛冬', '神崎莲']));
const originalCallback = '凛冬收到黑崎琉生的消息后立刻回拨电话逗他，故意问他要是真舍得换锁怎么现在还不改密码，并顺便敲定下次过去写作业的时间。';
for (const input of [
    originalCallback,
    '收到黑崎的消息，就回拨过去。',
    '凛冬跟黑崎琉生对话，问下次写作业的时间。',
]) {
    context.chat = [...previousWithRen, { is_user: true, name: '凛冬', mes: input }];
    const outbound = context.chat.map(msg => ({ ...msg }));
    assert.equal(sandbox.resolveFollowState().activeNpc, '黑崎琉生', input);
    prompts.clear();
    await interceptor(outbound, 8192, () => {}, 'normal');
    assert.match(outbound[8].mes, /替我打掩护/, 'Conversation Black actually took part in must survive history masking');
    assert.doesNotMatch(outbound[10].mes, /画了一个小圈/, 'Private on-location narration must stay masked');
    assert.match(prompts.get('epistemic_graph_perspective') || '', /黑崎琉生/);
}
for (const input of [
    '凛冬收到黑崎的消息，但暂时没回复。',
    '凛冬收到黑崎的消息，没回拨。',
    '凛冬收到黑崎的消息，先回卧室写讲义，随后拨通另一个号码。',
]) {
    context.chat = [...previousWithRen, { is_user: true, name: '凛冬', mes: input }];
    assert.notEqual(sandbox.resolveFollowState().activeNpc, '黑崎琉生', 'Receiving a message alone is not an explicit new conversation');
}
graphInstance.messagePresence.delete(11);

phone[10] = { ...phone[10], mes: '<ta_zh>电话那头还在等她回答。</ta_zh>' };
await next('对着听筒继续说下去。', '黑崎琉生');
await next('挂断电话。', '');
assert.equal(graphInstance.knowledgeEdges.get('神崎莲')?.has('phone_promise'), false);
assert.deepEqual([...graphInstance.messagePresence.get(10)], ['凛冬']);
console.log('[PASS] follow: direct address, remote calls, scene change, solo and strict isolation');
