import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph, STATUS_FIELDS } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as providerApi from '../provider_api.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as episodeConsolidator from '../episode_consolidator.js';
import * as shujukuImport from '../shujuku_import.js';
import * as graphIo from '../graph_io.js';

const projectRoot = new URL('../', import.meta.url);
const rawIndexSource = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');

function createRuntimeHarness({ initialContext, storageOverrides = {} } = {}) {
    let source = rawIndexSource
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const handlers = new Map();
    const prompts = new Map();
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 8,
            maskAbsentHistory: true,
            isolationMode: 'strict',
            steppedWindow: false,
            autoSeed: false,
        }
    };

    const storageCalls = {
        saveGraph: [],
        saveGraphWithUid: [],
        loadGraphByMeta: [],
        deleteGraph: []
    };

    class MockGraphStorage {
        async loadGraph(chatId) {
            if (typeof storageOverrides.loadGraph === 'function') return storageOverrides.loadGraph(chatId);
            return null;
        }
        async loadGraphByMeta(chatId, meta) {
            storageCalls.loadGraphByMeta.push({ chatId, meta });
            if (typeof storageOverrides.loadGraphByMeta === 'function') return storageOverrides.loadGraphByMeta(chatId, meta);
            return null;
        }
        async saveGraph(chatId, data) {
            storageCalls.saveGraph.push({ chatId, data });
            if (typeof storageOverrides.saveGraph === 'function') return storageOverrides.saveGraph(chatId, data);
        }
        async saveGraphWithUid(chatId, uid, data) {
            storageCalls.saveGraphWithUid.push({ chatId, uid, data });
            if (typeof storageOverrides.saveGraphWithUid === 'function') return storageOverrides.saveGraphWithUid(chatId, uid, data);
        }
        async deleteGraph(chatId) {
            storageCalls.deleteGraph.push(chatId);
        }
    }

    const context = initialContext || {
        chatId: 'chat-default',
        groupId: null,
        name1: '主角',
        name2: '艾琳',
        characters: [{ name: '艾琳' }],
        chatMetadata: {},
        chat: []
    };

    let mountedActions = null;
    let readyPromise = null;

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

    const sessionStore = new Map();
    const mockStorage = {
        getItem(k) { return sessionStore.has(k) ? sessionStore.get(k) : null; },
        setItem(k, v) { sessionStore.set(k, String(v)); },
        removeItem(k) { sessionStore.delete(k); }
    };

    const sandbox = {
        ...backfill,
        ...providerApi,
        ...ghostHide,
        ...backendSync,
        ...episodeConsolidator,
        ...shujukuImport,
        ...graphIo,
        STATUS_FIELDS,
        EmbeddingService,
        LongTermEpistemicGraph,
        GraphStorage: MockGraphStorage,
        listWorldbookSeedEntries: async () => [],
        previewWorldbookSeed: async () => ({}),
        importWorldbookSeed: async () => ({}),
        detectBaiBaiBookSource: async () => ({ ok: false }),
        previewBaiBaiImport: async () => ({ ok: false }),
        importBaiBaiToGraph: async () => ({ ok: false }),
        ensureDisplayHideRegex: () => {},
        createHaroFab: () => ({ mount() {}, setVisible() {}, setState() {}, sync() {}, destroy() {} }),
        createStatusBarController: () => ({ collapse() {}, update() {}, mount() {}, updateOptions() {} }),
        mountMemoryWand: (actions) => { mountedActions = actions; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => {},
        toggleMemoryCenter: () => {},
        isMemoryCenterOpen: () => false,
        getContext: () => context,
        extension_settings: settings,
        eventSource: {
            on(type, fn) { handlers.set(type, fn); }
        },
        event_types: {
            CHAT_CHANGED: 'CHAT_CHANGED',
            GENERATION_STARTED: 'GENERATION_STARTED',
            MESSAGE_SENT: 'MESSAGE_SENT',
            MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
            MESSAGE_SWIPED: 'MESSAGE_SWIPED',
            MESSAGE_EDITED: 'MESSAGE_EDITED',
            MESSAGE_DELETED: 'MESSAGE_DELETED',
            CHAT_DELETED: 'CHAT_DELETED',
            CHAT_COMPLETION_SETTINGS_READY: 'CHAT_COMPLETION_SETTINGS_READY',
        },
        setExtensionPrompt: (tag, value, pos, depth) => prompts.set(tag, { value, pos, depth }),
        extension_prompt_types: { IN_CHAT: 1 },
        saveSettings: () => {},
        saveSettingsDebounced: () => {},
        toastr: { info() {}, success() {}, warning() {}, error() {} },
        jQuery: jquery,
        $: jquery,
        document: {
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => [],
            createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {} }),
            body: { appendChild() {} },
            addEventListener: () => {}
        },
        window: { addEventListener: () => {} },
        localStorage: mockStorage,
        sessionStorage: mockStorage,
        console,
        setTimeout,
        clearTimeout,
        Promise,
        Map,
        Set,
        Date,
        Math,
        JSON,
        Array,
        Object,
        RegExp,
        Error,
        Number,
        String,
        Boolean,
        URL,
    };
    sandbox.window.localStorage = mockStorage;
    sandbox.window.sessionStorage = mockStorage;

    source += '\n;globalThis.__exports = { graph, followAction, enqueueGraphWrite, persistCurrentGraph, persistSerializedData };\n';
    vm.runInNewContext(source, sandbox, { filename: 'index.js' });

    return {
        sandbox: { ...sandbox, ...(sandbox.__exports || {}) },
        context,
        handlers,
        prompts,
        storageCalls,
        getActions: () => mountedActions,
        waitReady: () => readyPromise,
    };
}

// ============================================================================
// 1. Issue #93: followAction 花括号转义与匹配精度
// ============================================================================
{
    const h = createRuntimeHarness();
    await h.waitReady();

    h.sandbox.graph.registerNpc('{{char}}', '{{char}}');
    h.sandbox.graph.registerNpc('A{2}', 'A{2}');
    h.sandbox.graph.registerNpc('{', '{');

    assert.doesNotThrow(() => {
        const res1 = h.sandbox.followAction('我走过去对 {{char}} 说话，{{user}} 在一旁听着。', new Set(['{{user}}']));
        assert.ok(Array.isArray(res1), 'followAction 含 {{user}}/{{char}} 时应正常返回数组');
        assert.ok(res1.includes('{{char}}'), '应能正确匹配 {{char}}');
    }, 'followAction 遇到 {{user}}/{{char}} 不应抛 SyntaxError');

    const resA2Exact = h.sandbox.followAction('我抬头看向 A{2}，对 A{2} 说话。', new Set(['主角']));
    assert.ok(Array.isArray(resA2Exact) && resA2Exact.includes('A{2}'), 'A{2} 字面量应被精确匹配');

    const resAA = h.sandbox.followAction('我抬头看向 AA，对 AA 说话。', new Set(['主角']));
    assert.equal(Boolean(resAA && resAA.includes('A{2}')), false, 'A{2} 绝不能被当成正则量词误匹配 AA');

    assert.doesNotThrow(() => {
        const resBrace = h.sandbox.followAction('我打开门，走向 { 说话。', new Set(['主角']));
        assert.ok(Array.isArray(resBrace) && resBrace.includes('{'), '单个孤立 { 也应安全转义并匹配');
    }, 'followAction 遇到孤立 { 不应抛 SyntaxError');

    console.log('[PASS] 1. Issue #93 followAction 花括号转义与精确匹配');
}

// ============================================================================
// 2. P1-2: 切聊天竞态下在途写入保留 UID 与递增 revision，不退化裸键 saveGraph
// ============================================================================
{
    let releaseChatASave = null;
    let armHold = false;
    let resolveSaveStarted = null;
    const chatASaveStarted = new Promise(resolve => {
        resolveSaveStarted = resolve;
    });

    const ctx = {
        chatId: 'chat-A',
        groupId: null,
        name1: '主角',
        name2: '艾琳',
        characters: [{ name: '艾琳' }],
        chatMetadata: { epistemic_graph_uid: 'uid-A' },
        chat: [{ is_user: false, mes: '开场白' }]
    };

    const h = createRuntimeHarness({
        initialContext: ctx,
        storageOverrides: {
            async loadGraphByMeta(chatId) {
                if (chatId === 'chat-A') {
                    return {
                        uid: 'uid-A',
                        graph: {
                            version: 1,
                            _syncMeta: { uid: 'uid-A', revision: 3, updatedAt: 1000 },
                            npcs: [['艾琳', { id: '艾琳', name: '艾琳' }]],
                            events: [],
                            facts: [],
                            knowledgeEdges: []
                        }
                    };
                }
                if (chatId === 'chat-B') {
                    return {
                        uid: 'uid-B',
                        graph: {
                            version: 1,
                            _syncMeta: { uid: 'uid-B', revision: 1, updatedAt: 2000 },
                            npcs: [['贝蒂', { id: '贝蒂', name: '贝蒂' }]],
                            events: [],
                            facts: [],
                            knowledgeEdges: []
                        }
                    };
                }
                return null;
            },
            async saveGraphWithUid(chatId, uid, data) {
                if (armHold && chatId === 'chat-A') {
                    armHold = false;
                    resolveSaveStarted?.();
                    await new Promise(r => { releaseChatASave = r; });
                }
            }
        }
    });
    await h.waitReady();

    // 触发 chat-A 写入（此时在途挂起在 saveGraphWithUid）
    armHold = true;
    const pendingPersist = h.sandbox.enqueueGraphWrite('chat-A', async () => {
        await h.sandbox.persistCurrentGraph('chat-A');
    });
    await chatASaveStarted;

    // 切到 chat-B 并触发 CHAT_CHANGED
    ctx.chatId = 'chat-B';
    ctx.chatMetadata = { epistemic_graph_uid: 'uid-B' };
    ctx.chat = [{ is_user: false, mes: 'B 开场白' }];
    const chatChangedPromise = h.handlers.get('CHAT_CHANGED')();

    // 在已经切换到 chat-B 之后，再入队一次仍带 chatId='chat-A' 的 persistSerializedData（模拟竞态在途尾声写盘）
    const staleInFlightPromise = h.sandbox.persistSerializedData('chat-A', h.sandbox.graph.serialize());

    releaseChatASave?.();
    await Promise.all([pendingPersist, chatChangedPromise, staleInFlightPromise]);

    assert.equal(h.storageCalls.saveGraph.length, 0, '切聊天竞态下绝不应退化成裸键 storage.saveGraph');
    const chatASaves = h.storageCalls.saveGraphWithUid.filter(c => c.chatId === 'chat-A');
    assert.ok(chatASaves.length >= 2, 'chat-A 的两次落盘都应走 saveGraphWithUid');
    const revBeforeLast = chatASaves[chatASaves.length - 2].data._syncMeta.revision;
    const revLast = chatASaves[chatASaves.length - 1].data._syncMeta.revision;
    assert.equal(chatASaves[chatASaves.length - 2].uid, 'uid-A');
    assert.equal(chatASaves[chatASaves.length - 1].uid, 'uid-A', '切走后的在途写入仍应保留 uid-A');
    assert.equal(revLast, revBeforeLast + 1, '切走后的在途写入 revision 应基于缓存继续递增');

    console.log('[PASS] 2. P1-2 切聊天竞态下保留 UID 与递增 revision');
}

// ============================================================================
// 3. P1-6: 已有实时 <ta_graph_delta> 事件时手动切换/全员离场/按最新楼层识别立即生效
// ============================================================================
{
    const deltaText = `她们在酒馆里交谈。
<ta_graph_delta>
{
  "time": "第1天·傍晚",
  "location": "酒馆大厅",
  "present": ["艾琳", "莉莉"],
  "summary": "艾琳和莉莉在酒馆大厅会面",
  "facts": [
    { "id": "f1", "content": "艾琳与莉莉在酒馆大厅核对情报", "who": ["艾琳", "莉莉"], "type": "event" }
  ],
  "grants": [
    { "npc": "艾琳", "factId": "f1", "certainty": "observed", "source": "亲眼所见" },
    { "npc": "莉莉", "factId": "f1", "certainty": "observed", "source": "亲眼所见" }
  ]
}
</ta_graph_delta>`;

    const ctx = {
        chatId: 'chat-p16',
        groupId: null,
        name1: '主角',
        name2: '艾琳',
        characters: [{ name: '艾琳' }],
        chatMetadata: { epistemic_graph_uid: 'uid-p16' },
        chat: [
            { is_user: true, mes: '去酒馆看看艾琳和莉莉。' },
            { is_user: false, mes: deltaText }
        ]
    };

    const h = createRuntimeHarness({ initialContext: ctx });
    await h.waitReady();

    await h.handlers.get('MESSAGE_RECEIVED')(1);
    const actions = h.getActions();
    assert.deepEqual(actions.getStatusSnapshot().presentNpcIds.sort(), ['艾琳', '莉莉'], '初始实时建图后应为艾琳、莉莉在场');

    // 3a. 手动设为离场
    await actions.setNpcPresence('艾琳', false);
    assert.deepEqual(actions.getStatusSnapshot().presentNpcIds, ['莉莉'], 'setNpcPresence(艾琳, false) 后应立即移除艾琳');

    // 3b. 全员设为离场
    await actions.clearAllPresence();
    assert.deepEqual(actions.getStatusSnapshot().presentNpcIds, [], 'clearAllPresence() 后 presentNpcIds 应为空数组');

    // 3c. 按最新楼层识别在场（最新楼层提到艾琳，未提莉莉）
    ctx.chat.push({ is_user: false, mes: '艾琳独自推开木门走了进来。' });
    const inferRes = await actions.inferPresenceFromLatestFloor();
    assert.equal(inferRes.ok, true);
    assert.deepEqual(actions.getStatusSnapshot().presentNpcIds, ['艾琳'], 'inferPresenceFromLatestFloor() 后应立即反映新识别的艾琳');

    console.log('[PASS] 3. P1-6 手动切换在场/全员离场/按最新楼层识别不被旧事件覆盖');
}

// ============================================================================
// 4. P1-7: detachOrphanedSummaryBook 清理 ta_big_summary_v1.book 且保留有效新总结书
// ============================================================================
{
    const ctx = {
        chatId: 'chat-p17',
        groupId: null,
        name1: '主角',
        name2: '艾琳',
        characters: [{ name: '艾琳' }],
        chatMetadata: {
            epistemic_graph_uid: 'uid-p17',
            world_info: '',
            ta_big_summary_v1: {
                book: 'DeletedBook',
                ownerChatId: 'chat-p17'
            }
        },
        chat: [{ is_user: true, mes: '测试' }, { is_user: false, mes: '回复' }],
        async loadWorldInfo(bookName) {
            if (bookName === 'ValidNewBook') return { entries: {} };
            return null;
        },
        async saveMetadata() {}
    };

    const h = createRuntimeHarness({ initialContext: ctx });
    await h.waitReady();

    h.sandbox.graph.events.set('evt_orphan', {
        id: 'evt_orphan',
        messageId: 1,
        summary: '旧书事件',
        backfill: { book: 'DeletedBook', refs: [[0, 's0'], [1, 's1']] }
    });

    const detachDeletedRes = await h.getActions().detachOrphanedSummaryBook();
    assert.equal(detachDeletedRes.ok, true);
    assert.equal(detachDeletedRes.detachedEvents, 1);
    assert.equal(detachDeletedRes.clearedBrokenBinding, true);
    assert.equal(h.sandbox.summaryBook(ctx), '', '清理 ta_big_summary_v1.book 后 summaryBook(ctx) 必须返回空');
    assert.equal(h.sandbox.graph.events.get('evt_orphan').backfill, undefined, '已删书事件应剥离 backfill');
    assert.equal(h.sandbox.graph.events.get('evt_orphan').detachedFromBook, 'DeletedBook');

    // 场景 B：当前绑定有效新书 ValidNewBook，同时图谱中有旧孤儿书 OldOrphanBook 事件和有效新书 ValidNewBook 事件
    ctx.chatMetadata.ta_big_summary_v1.book = 'ValidNewBook';
    h.sandbox.graph.events.set('evt_old_orphan', {
        id: 'evt_old_orphan',
        messageId: 1,
        summary: '旧孤儿事件',
        backfill: { book: 'OldOrphanBook', refs: [[0, 's0']] }
    });
    h.sandbox.graph.events.set('evt_valid_new', {
        id: 'evt_valid_new',
        messageId: 1,
        summary: '有效新书事件',
        backfill: { book: 'ValidNewBook', refs: [[1, 's1']] }
    });

    const mixedRes = await h.getActions().detachOrphanedSummaryBook();
    assert.equal(mixedRes.ok, true);
    assert.equal(mixedRes.detachedEvents, 1, '应仅解绑 1 条旧孤儿事件');
    assert.equal(mixedRes.clearedBrokenBinding, false, '有效新书绑定不应被清除');
    assert.equal(h.sandbox.summaryBook(ctx), 'ValidNewBook');
    assert.equal(h.sandbox.graph.events.get('evt_old_orphan').backfill, undefined, '旧孤儿书事件应被剥离');
    assert.equal(h.sandbox.graph.events.get('evt_valid_new').backfill?.book, 'ValidNewBook', '有效新书事件的 ev.backfill 必须完整保留');

    console.log('[PASS] 4. P1-7 detachOrphanedSummaryBook 清理坏绑定且不误伤有效新总结书');
}

// ============================================================================
// 5. P1-8: 穿插 MESSAGE_SENT / OOC 发言后删除中间第 5 楼，精确前移不误清空后续记忆
// ============================================================================
{
    const initialChat = [];
    for (let i = 0; i <= 9; i++) {
        initialChat.push({
            is_user: i % 2 === 0,
            mes: `第${i}楼内容-${i}-足够区分指纹的文本`,
            send_date: 1000 + i
        });
    }

    const ctx = {
        chatId: 'chat-p18',
        groupId: null,
        name1: '主角',
        name2: '艾琳',
        characters: [{ name: '艾琳' }],
        chatMetadata: { epistemic_graph_uid: 'uid-p18' },
        chat: initialChat
    };

    const h = createRuntimeHarness({ initialContext: ctx });
    await h.waitReady();

    // 在第 5..9 楼写入记忆事件与事实
    for (let f = 5; f <= 9; f++) {
        h.sandbox.graph.events.set(`evt_msg_${f}`, {
            id: `evt_msg_${f}`,
            messageId: f,
            summary: `第${f}楼事件`,
            participants: ['艾琳']
        });
        h.sandbox.graph.facts.set(`fact_${f}`, {
            id: `fact_${f}`,
            messageId: f,
            content: `第${f}楼记忆事实`
        });
    }

    // 模拟用户发消息（MESSAGE_SENT）与一次 OOC 回复（MESSAGE_RECEIVED early return）
    ctx.chat.push({ is_user: true, mes: 'OOC提问', send_date: 2010 });
    await h.handlers.get('MESSAGE_SENT')();
    ctx.chat.push({
        is_user: false,
        mes: '',
        send_date: 2011,
        extra: { ta_ooc_review: true }
    });
    await h.handlers.get('MESSAGE_RECEIVED')(ctx.chat.length - 1);

    // 删除中间第 5 楼
    ctx.chat.splice(5, 1);
    await h.handlers.get('MESSAGE_DELETED')(ctx.chat.length);

    assert.equal(h.sandbox.graph.facts.has('fact_5'), false, '被删的第 5 楼事实应移除');
    for (let oldFloor = 6; oldFloor <= 9; oldFloor++) {
        const fact = h.sandbox.graph.facts.get(`fact_${oldFloor}`);
        assert.ok(fact, `原第 ${oldFloor} 楼记忆事实必须完整保留`);
        assert.equal(fact.messageId, oldFloor - 1, `原第 ${oldFloor} 楼记忆应前移至第 ${oldFloor - 1} 楼`);
    }

    console.log('[PASS] 5. P1-8 MESSAGE_DELETED 精确前移第 6~9 楼记忆而不误清空');
}

console.log('ALL BATCH1 RUNTIME CHECKS PASSED');
