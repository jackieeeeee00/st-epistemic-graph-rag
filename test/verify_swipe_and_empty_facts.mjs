import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as providerApi from '../provider_api.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as episodeConsolidator from '../episode_consolidator.js';

const projectRoot = new URL('../', import.meta.url);
const rawIndexSource = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');

function buildDeltaBlock({ eventId, time = '08:00', location = '大厅', present = ['林晓'], summary = '事件摘要', facts = [], grants = [], status = undefined }) {
    const payload = {
        ...(eventId ? { eventId } : {}),
        storyTime: time,
        location,
        present,
        summary,
        facts,
        grants,
        ...(status ? { status } : {})
    };
    return `\n<ta_graph_delta>\n${JSON.stringify(payload)}\n</ta_graph_delta>`;
}

function createHarness(initialChatId = 'chat-swipe-fix') {
    const source = rawIndexSource
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const handlers = new Map();
    const prompts = new Map();
    const toasts = [];
    const sessionStore = new Map();
    const mockStorage = {
        getItem(k) { return sessionStore.has(k) ? sessionStore.get(k) : null; },
        setItem(k, v) { sessionStore.set(k, String(v)); },
        removeItem(k) { sessionStore.delete(k); }
    };
    globalThis.localStorage = mockStorage;
    globalThis.sessionStorage = mockStorage;

    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 8,
            maskAbsentHistory: true,
            isolationMode: 'cache_friendly',
            steppedWindow: false,
            maxPromptChars: 3200,
            statusBarEnabled: true
        }
    };

    const chat = [];
    const context = {
        chatId: initialChatId,
        name2: '林晓',
        name1: '玩家',
        characters: [{ name: '林晓' }],
        chat,
        chatMetadata: {},
        saveMetadata: async () => {},
        saveChat: async () => {}
    };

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
            prop() { return this; },
            insertAdjacentHTML() {}
        };
    }

    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));

    const sandbox = {
        ...backfill,
        ...providerApi,
        ...ghostHide,
        ...backendSync,
        ...episodeConsolidator,
        mountMemoryWand: () => true,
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
        Date,
        setTimeout,
        clearTimeout,
        localStorage: mockStorage,
        sessionStorage: mockStorage,
        toastr: {
            info: (m) => toasts.push({ level: 'info', msg: m }),
            warning: (m) => toasts.push({ level: 'warning', msg: m }),
            error: (m) => toasts.push({ level: 'error', msg: m })
        },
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
            SETTINGS_UPDATED: 'settings_updated',
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (key, value) => prompts.set(key, value),
        getRequestHeaders: () => ({}),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class {
            async loadGraph() { return null; }
            async saveGraph() {}
        },
        EmbeddingService,
        LongTermEpistemicGraph: class { constructor() { return graphInstance; } },
        importGraphJsonImpl: async () => ({}),
        exportGraphJsonImpl: () => '{}',
        navigator: { clipboard: { writeText: async () => {} } },
        window: {
            location: { pathname: '/' },
            registerEpistemicGraphInterceptor: () => {}
        },
        document: {
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => []
        }
    };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;

    vm.runInNewContext(source, sandbox);

    return {
        sandbox,
        context,
        chat,
        graphInstance,
        handlers,
        prompts,
        toasts,
        async init() {
            await readyPromise;
            const onChatChanged = handlers.get('chat_changed');
            if (onChatChanged) await onChatChanged(context.chatId);
        }
    };
}

// ---------------------------------------------------------------------------
// 场景 1: 点击 > 生成新 swipe (mes === '' 且 extra.transam_history_window.original 残留旧文)
//         -> 不写入旧 swipe 0；随后 MESSAGE_RECEIVED 携 swipe 1 活体正文到达 -> 正确解析 swipe 1
// ---------------------------------------------------------------------------
{
    const h = createHarness('chat-scene-1');
    await h.init();
    const onMessageReceived = h.handlers.get('message_received');
    const onMessageSwiped = h.handlers.get('message_swiped');

    const swipe0Text = '旧正文：林晓在阳台看星星。' + buildDeltaBlock({
        eventId: 'evt_s0',
        time: '第1天 20:00',
        summary: '阳台看星星',
        facts: [{ id: 'f0', content: '林晓在阳台看星星', who: ['林晓'] }],
        grants: [{ npcId: '林晓', factId: 'f0', sourceType: 'ACTOR' }]
    });

    h.chat.push({ is_user: true, is_system: false, name: '玩家', mes: '去看看阳台吧' });
    h.chat.push({
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 0,
        swipes: [swipe0Text],
        mes: swipe0Text,
        extra: { transam_history_window: { original: swipe0Text } }
    });

    await onMessageReceived(1);
    assert.equal(Array.from(h.graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 1).length, 1);

    // 用户点击 > 建空白新 swipe 1，但 extra.transam_history_window.original 仍残留 swipe 0 的旧原文
    h.chat[1].swipe_id = 1;
    h.chat[1].swipes = [swipe0Text, ''];
    h.chat[1].mes = '';
    await onMessageSwiped(1);

    const factsAfterEmptySwipe = Array.from(h.graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 1);
    assert.equal(factsAfterEmptySwipe.length, 0, '空白新 swipe 不应被残留的 extra.transam_history_window.original 写入旧 swipe 0 记忆');

    // 随后生成完成，MESSAGE_RECEIVED 携 swipe 1 活体正文到达，extra.transam_history_window.original 仍残留旧文
    const swipe1Text = '新正文：林晓走进厨房泡了一壶红茶。' + buildDeltaBlock({
        eventId: 'evt_s1',
        time: '第1天 20:10',
        summary: '厨房泡红茶',
        facts: [{ id: 'f1', content: '林晓在厨房泡了一壶红茶', who: ['林晓'] }],
        grants: [{ npcId: '林晓', factId: 'f1', sourceType: 'ACTOR' }]
    });
    h.chat[1].mes = swipe1Text;
    h.chat[1].swipes[1] = swipe1Text;
    await onMessageReceived(1);

    const factsAfterSwipe1 = Array.from(h.graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 1);
    assert.equal(factsAfterSwipe1.length, 1, 'swipe 1 应解析出 1 条新记忆');
    assert.equal(factsAfterSwipe1[0].content, '林晓在厨房泡了一壶红茶', 'swipe 1 必须使用活体正文，绝不能被旧 original 劫持');
    console.log('[PASS] 1. 新建空白 swipe 不串台旧 original，生成完成后正确解析活体新 swipe');
}

// ---------------------------------------------------------------------------
// 场景 2: 切回已有 swipe 时，若 swipeBranches 缓存为空壳 (emptyFactsShell: true) 或 stamp 不匹配 -> 自动回滚重解析恢复完整 facts
// ---------------------------------------------------------------------------
{
    const h = createHarness('chat-scene-2');
    await h.init();
    const onMessageReceived = h.handlers.get('message_received');
    const onMessageSwiped = h.handlers.get('message_swiped');

    const longProse = '林晓推开图书馆沉重的木门，空气里弥漫着旧纸张与松木香气的混合味道，她沿着书架一路寻找那本失落的手抄本，终于在三层角落找到了它。'.repeat(2);
    const shellSwipe0Text = longProse + buildDeltaBlock({
        eventId: 'evt_shell_s0',
        time: '第2天 10:00',
        summary: '图书馆找书',
        facts: []
    });
    const fullSwipe0Text = longProse + buildDeltaBlock({
        eventId: 'evt_full_s0',
        time: '第2天 10:00',
        summary: '图书馆找到手抄本',
        facts: [{ id: 'f_lib', content: '林晓在图书馆三层角落找到了失落的手抄本', who: ['林晓'] }],
        grants: [{ npcId: '林晓', factId: 'f_lib', sourceType: 'ACTOR' }]
    });
    const swipe1Text = '林晓直接离开了图书馆。' + buildDeltaBlock({
        eventId: 'evt_lib_s1',
        time: '第2天 10:05',
        summary: '离开图书馆',
        facts: [{ id: 'f_leave', content: '林晓直接离开了图书馆', who: ['林晓'] }],
        grants: [{ npcId: '林晓', factId: 'f_leave', sourceType: 'ACTOR' }]
    });

    h.chat.push({ is_user: true, is_system: false, name: '玩家', mes: '去图书馆' });
    h.chat.push({
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 0,
        swipes: [shellSwipe0Text, swipe1Text],
        mes: shellSwipe0Text
    });

    await onMessageReceived(1);
    const ev0 = Array.from(h.graphInstance.events.values()).find(ev => !ev.backfill && ev.messageId === 1);
    assert.equal(ev0?.emptyFactsShell, true, '初始 swipe 0 应被标记为空壳');

    // 切到 swipe 1，将空壳快照进 swipeBranches[1][0]
    h.chat[1].swipe_id = 1;
    h.chat[1].mes = swipe1Text;
    await onMessageSwiped(1);
    assert.equal(Array.from(h.graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 1).length, 1);

    // 切回 swipe 0，且此时 swipe 0 正文已被补全/包含完整 facts -> 应自动识别空壳快照并回滚重解析恢复完整 facts
    h.chat[1].swipe_id = 0;
    h.chat[1].swipes[0] = fullSwipe0Text;
    h.chat[1].mes = fullSwipe0Text;
    await onMessageSwiped(1);

    const restoredFacts = Array.from(h.graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 1);
    assert.equal(restoredFacts.length, 1, '切回空壳分支时应自动回滚并重解析恢复完整 facts');
    assert.equal(restoredFacts[0].content, '林晓在图书馆三层角落找到了失落的手抄本');
    console.log('[PASS] 2. 切回空壳或 stamp 不匹配旧快照时自动回滚并重解析恢复完整 facts');
}

// ---------------------------------------------------------------------------
// 场景 3: 未同步状态 (activeGraphChatId !== chatId) 下触发 MESSAGE_SWIPED
//         -> 不把 prevSwipeId 误覆写为 nextSwipeId，能正确切换到目标 swipe 的完整 facts
// ---------------------------------------------------------------------------
{
    const h = createHarness('chat-scene-3');
    await h.init();
    const onMessageReceived = h.handlers.get('message_received');
    const onMessageSwiped = h.handlers.get('message_swiped');

    const swipe0Text = '旧分支：林晓在教室睡觉。' + buildDeltaBlock({
        eventId: 'evt_unsync_0',
        time: '第3天 14:00',
        summary: '教室睡觉',
        facts: [{ id: 'f_u0', content: '林晓在教室睡觉', who: ['林晓'] }],
        grants: [{ npcId: '林晓', factId: 'f_u0', sourceType: 'ACTOR' }]
    });
    const swipe1Text = '新分支：林晓在操场跑步。' + buildDeltaBlock({
        eventId: 'evt_unsync_1',
        time: '第3天 14:10',
        summary: '操场跑步',
        facts: [{ id: 'f_u1', content: '林晓在操场跑步', who: ['林晓'] }],
        grants: [{ npcId: '林晓', factId: 'f_u1', sourceType: 'ACTOR' }]
    });

    h.chat.push({ is_user: true, is_system: false, name: '玩家', mes: '下午干嘛' });
    h.chat.push({
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 0,
        swipes: [swipe0Text, swipe1Text],
        mes: swipe0Text
    });

    await onMessageReceived(1);
    // 模拟切换成未同步状态（如 activeGraphChatId 被清空或未匹配当前 chatId）
    vm.runInContext(`activeGraphChatId = 'other-chat'; floorSwipeMap.clear();`, h.sandbox);

    h.chat[1].swipe_id = 1;
    h.chat[1].mes = swipe1Text;
    await onMessageSwiped(1);

    const facts = Array.from(h.graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 1);
    assert.equal(facts.length, 1, '未同步状态下触发 MESSAGE_SWIPED 仍应正确切换到目标 swipe 1');
    assert.equal(facts[0].content, '林晓在操场跑步');
    console.log('[PASS] 3. 未同步状态下触发 MESSAGE_SWIPED 不误覆写 prevSwipeId，正确切换目标 swipe');
}

// ---------------------------------------------------------------------------
// 场景 4: epistemicGraphInterceptor 在 type === 'swipe' 时
//         -> timelineConstraint 与 statusHintBlock 不泄漏 targetFloor 旧 swipe 的时间与状态
// ---------------------------------------------------------------------------
{
    const h = createHarness('chat-scene-4');
    await h.init();
    const onMessageReceived = h.handlers.get('message_received');

    h.chat.push({ is_user: true, is_system: false, name: '玩家', mes: '早上好' });
    h.chat.push({
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 0,
        mes: '清晨的教室很安静。' + buildDeltaBlock({
            eventId: 'evt_f1',
            time: '第1天 08:00',
            location: '教室',
            present: ['林晓'],
            summary: '清晨在教室',
            facts: [{ id: 'f_m1', content: '林晓清晨来到教室', who: ['林晓'] }],
            grants: [{ npcId: '林晓', factId: 'f_m1', sourceType: 'ACTOR' }],
            status: { '林晓': { mood: '平静', state: '早读中' } }
        })
    });
    await onMessageReceived(1);

    h.chat.push({ is_user: true, is_system: false, name: '玩家', mes: '然后呢？' });
    h.chat.push({
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 0,
        mes: '半夜在天台发生意外。' + buildDeltaBlock({
            eventId: 'evt_f3_old',
            time: '第9天 23:59',
            location: '天台',
            present: ['林晓'],
            summary: '半夜天台意外',
            facts: [{ id: 'f_m3', content: '林晓半夜在天台淋雨', who: ['林晓'] }],
            grants: [{ npcId: '林晓', factId: 'f_m3', sourceType: 'ACTOR' }],
            status: { '林晓': { mood: '崩溃', state: '淋雨发抖' } }
        })
    });
    await onMessageReceived(3);

    // 触发 swipe 重抽第 3 楼
    h.prompts.clear();
    await h.sandbox.epistemicGraphInterceptor(h.chat, 4096, () => {}, 'swipe');
    const buildPrompt = h.prompts.get('epistemic_graph_rag_build') || '';
    assert.ok(buildPrompt.includes('第1天 08:00（第1楼）'), 'swipe 时 timelineConstraint 应回退到 targetFloor - 1 之前的最新事件时间');
    assert.ok(!buildPrompt.includes('第9天 23:59'), 'swipe 时 timelineConstraint 绝不能泄漏正在重抽的旧 swipe 时间');
    assert.ok(!buildPrompt.includes('淋雨发抖') && !buildPrompt.includes('崩溃'), 'swipe 时 statusHintBlock 绝不能泄漏正在重抽的旧 swipe 状态');
    assert.ok(buildPrompt.includes('早读中') || buildPrompt.includes('平静'), 'swipe 时 statusHintBlock 应保留第 1 楼基准状态');
    console.log('[PASS] 4. epistemicGraphInterceptor(swipe) 不泄漏 targetFloor 旧 swipe 的时间与状态');
}

// ---------------------------------------------------------------------------
// 场景 5: parseAndApplyGraphMarkup 容错归一化 (string facts / text / fact 别名 / memories / items)
// ---------------------------------------------------------------------------
{
    const h = createHarness('chat-scene-5');
    await h.init();

    const msgWithStringFacts = '她记下了笔记。<ta_graph_delta>' + JSON.stringify({
        eventId: 'evt_norm_str',
        storyTime: '第4天 09:00',
        present: ['林晓'],
        facts: ['林晓在笔记本上画了地图', '   ', { text: '林晓把钥匙藏进花盆' }, { fact: '林晓锁上了抽屉' }, { content: '' }]
    }) + '</ta_graph_delta>';
    const ok1 = await h.sandbox.parseAndApplyGraphMarkup(msgWithStringFacts, 1, h.graphInstance, { stamp: 'st1' });
    assert.equal(ok1, true);
    const facts1 = Array.from(h.graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 1).map(f => f.content);
    assert.deepEqual(facts1, ['林晓在笔记本上画了地图', '林晓把钥匙藏进花盆', '林晓锁上了抽屉']);

    const msgWithMemoriesAlias = '她翻开旧信。<ta_graph_delta>' + JSON.stringify({
        eventId: 'evt_norm_mem',
        storyTime: '第4天 09:30',
        present: ['林晓'],
        memories: [{ description: '信封里夹着一张老照片' }]
    }) + '</ta_graph_delta>';
    const ok2 = await h.sandbox.parseAndApplyGraphMarkup(msgWithMemoriesAlias, 2, h.graphInstance, { stamp: 'st2' });
    assert.equal(ok2, true);
    const facts2 = Array.from(h.graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 2).map(f => f.content);
    assert.deepEqual(facts2, ['信封里夹着一张老照片']);
    console.log('[PASS] 5. parseAndApplyGraphMarkup 容错归一化字符串与别名字段 facts/memories');
}

// ---------------------------------------------------------------------------
// 场景 6: 真正 0 条事实的实质 AI 楼层 -> 准确标记 emptyFactsShell: true、不写 coveredFloors、触发 empty_facts_shell 漏检而不被吞掉
// ---------------------------------------------------------------------------
{
    const h = createHarness('chat-scene-6');
    await h.init();
    const onMessageReceived = h.handlers.get('message_received');

    const longBody = '夜色降临在老街区的石板路上，路灯一盏接一盏亮起，林晓站在十字路口犹豫了很久，最终还是沿着左手边的小巷慢慢走了进去，脚步声在空荡的巷子里回响。'.repeat(2);
    const truncatedDeltaMsg = longBody + '\n<ta_graph_delta>{"eventId":"evt_empty_shell","storyTime":"第5天 21:00","present":["林晓"],"facts":[]}';

    h.chat.push({ is_user: true, is_system: false, name: '玩家', mes: '跟着她进巷子' });
    h.chat.push({
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 0,
        mes: truncatedDeltaMsg
    });

    await onMessageReceived(1);

    const ev = Array.from(h.graphInstance.events.values()).find(e => !e.backfill && e.messageId === 1);
    assert.ok(ev, '空壳楼层事件应存在');
    assert.equal(ev.emptyFactsShell, true, '0 条事实的实质 AI 楼层必须标记 emptyFactsShell: true');
    assert.equal(h.graphInstance.coveredFloors.has(1), false, '空壳楼层绝不能标记进 coveredFloors');

    const missState = vm.runInContext(`getRealtimeDeltaMissState('chat-scene-6')`, h.sandbox);
    assert.equal(missState.consecutiveMisses, 1, '空壳楼层必须触发 recordRealtimeDeltaMiss');
    assert.equal(missState.lastReason, 'empty_facts_shell', 'missReason 必须为 empty_facts_shell 且不能被 resetRealtimeDeltaMiss 吞掉');
    console.log('[PASS] 6. 0 条事实实质 AI 楼层准确标记 emptyFactsShell、不写 coveredFloors 并触发 empty_facts_shell 漏检');
}
