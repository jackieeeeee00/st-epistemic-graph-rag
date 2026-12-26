import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
    stripPostInjectedPlaceholders,
    rawFloorStamp,
    floorStamp,
    floorStampMatches,
} from '../backfill.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

const { computeSteppedHideTargets } = ghostHide;

// Unit checks for stripPostInjectedPlaceholders
assert.equal(stripPostInjectedPlaceholders('正文内容\n\n<StatusPlaceHolderImpl/>'), '正文内容');
assert.equal(stripPostInjectedPlaceholders('正文内容\n<StatusPlaceHolderImpl/>'), '正文内容');
assert.equal(stripPostInjectedPlaceholders('正文内容\n\n<StatusPlaceHolderImpl></StatusPlaceHolderImpl>  \n'), '正文内容');
assert.equal(stripPostInjectedPlaceholders('正文内容\n\n<StatusPlaceHolderImpl/>\n<StatusPlaceHolderImpl/>'), '正文内容');
assert.equal(stripPostInjectedPlaceholders('第一段\n\n<StatusPlaceHolderImpl/>\n\n第二段'), '第一段\n\n第二段');
assert.equal(stripPostInjectedPlaceholders('<StatusPlaceHolderImpl/>'), '');
assert.equal(stripPostInjectedPlaceholders('普通正文\n\n没有占位符'), '普通正文\n\n没有占位符');

// Helper to build a synthetic chat floor
function makeAiMsg(idx, body, extra = {}) {
    return {
        mes_id: idx,
        is_user: false,
        is_system: false,
        name: 'Alice',
        mes: body,
        extra: { ...extra },
    };
}

function makeUserMsg(idx, body) {
    return {
        mes_id: idx,
        is_user: true,
        is_system: false,
        name: 'User',
        mes: body,
        extra: {},
    };
}

// ============================================================================
// 场景 A：新存档竞态免疫（MESSAGE_RECEIVED 先于 MVU 追加占位标签）
// ============================================================================
{
    const projectRoot = new URL('../', import.meta.url);
    let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
    source = source
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const prompts = new Map();
    const handlers = new Map();
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 5,
            topK: 8,
            maskAbsentHistory: true,
            autoHideCoveredFloors: true,
        },
    };
    const context = {
        chatId: 'mvu-race-chat',
        name2: 'Alice',
        characters: [{ name: 'Alice' }],
        chat: [],
    };
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    let readyPromise;

    function jquery(arg) {
        if (typeof arg === 'function') {
            readyPromise = Promise.resolve().then(arg);
            return;
        }
        return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, insertAdjacentHTML() {} };
    }

    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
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
        toastr: undefined,
        jQuery: jquery,
        extension_settings: settings,
        eventSource: { on: (event, handler) => handlers.set(event, handler) },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_EDITED: 'message_edited',
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (key, value) => prompts.set(key, value),
        getRequestHeaders: () => ({}),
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
        globalThis: null,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(source, sandbox, { filename: 'index.js' });
    await readyPromise;

    const onReceived = handlers.get('message_received');
    const onEdited = handlers.get('message_edited');
    const interceptor = sandbox.epistemicGraphInterceptor;
    assert.equal(typeof onReceived, 'function');
    assert.equal(typeof onEdited, 'function');
    assert.equal(typeof interceptor, 'function');

    const placeholders = [
        '\n\n<StatusPlaceHolderImpl/>',
        '\n<StatusPlaceHolderImpl/>',
        '\n\n<StatusPlaceHolderImpl></StatusPlaceHolderImpl>',
    ];

    // 10 floors (5 user + 5 AI) + 2 more (total 12 floors > recentWindow 5)
    for (let turn = 0; turn < 6; turn++) {
        const uIdx = turn * 2;
        const aIdx = turn * 2 + 1;
        context.chat.push(makeUserMsg(uIdx, `第 ${turn} 轮玩家发言`));
        const rawBody = `第 ${turn} 轮故事正文。<ta_graph_delta>{"eventId":"evt_${aIdx}","present":["Alice"],"location":"hall","facts":[{"id":"fact_${aIdx}","content":"第${turn}轮线索","entities":["Alice"],"keywords":["线索"]}],"grants":[{"npcId":"Alice","factId":"fact_${aIdx}","sourceType":"ACTOR"}]}</ta_graph_delta>`;
        context.chat.push(makeAiMsg(aIdx, rawBody));

        // 哈罗先于 MVU 执行 MESSAGE_RECEIVED
        await onReceived(aIdx);

        // 几毫秒后 MVU 往 AI 消息末尾追加占位标签并触发 MESSAGE_EDITED
        const ph = placeholders[turn % placeholders.length];
        context.chat[aIdx].mes += ph;
        await onEdited(aIdx);

        // 验证事件未被回滚，且 isCoveredFloor 依然为 true
        assert.ok(graphInstance.events.has(`evt_${aIdx}`), `floor ${aIdx} event must not be rolled back by MVU placeholder edit`);
        assert.equal(graphInstance.isCoveredFloor(aIdx, context.chat[aIdx], context.chat), true, `floor ${aIdx} must remain covered after MVU placeholder injection`);
    }

    // 0..5 (含 AI 楼层 1, 3, 5) 已被 autoHideCoveredFloors（默认 steppedWindow=true, stepSize=6）自动小幽灵隐藏
    const hiddenAfterLoop = context.chat
        .map((m, idx) => (m.is_system && m.extra?.[ghostHide.GHOST_HIDE_META_KEY] ? idx : -1))
        .filter(idx => idx >= 0);
    assert.deepEqual(hiddenAfterLoop, [0, 1, 2, 3, 4, 5], 'autoHideCoveredFloors must hide old user & AI floors 0..5 even after MVU placeholder injection');

    // 验证 computeSteppedHideTargets 在未隐藏的历史上（recentWindow=5, steppedWindow=false / true）都能正确算出旧 AI 楼层
    const unhiddenChat = context.chat.map(m => ({ ...m, is_system: false, extra: { ...m.extra } }));
    const hideTargetsImmediate = computeSteppedHideTargets(unhiddenChat, graphInstance, { recentWindow: 5, steppedWindow: false });
    assert.deepEqual(hideTargetsImmediate, [0, 1, 2, 3, 4, 5, 6], 'recentWindow=5 steppedWindow=false must hide floors 0..6 including AI floors');

    const hideTargetsStepped = computeSteppedHideTargets(unhiddenChat, graphInstance, { recentWindow: 5, steppedWindow: true, stepSize: 6 });
    assert.deepEqual(hideTargetsStepped, [0, 1, 2, 3, 4, 5], 'recentWindow=5 steppedWindow=true stepSize=6 must hide floors 0..5 including AI floors');

    // 验证 generate_interceptor（steppedWindow=false, recentWindowSize=5）裁剪旧 AI 正文仅保留最近 5 层
    settings['st-epistemic-graph-rag'].steppedWindow = false;
    const outbound = unhiddenChat.map(m => ({ ...m, extra: { ...m.extra } }));
    await interceptor(outbound, 8192, () => {}, 'normal');
    assert.equal(outbound.length, 5, 'interceptor with recentWindowSize=5 must trim outbound history to recent 5 floors');
    assert.ok(outbound[0].mes.includes('第 3 轮') || outbound[0].mes_id === 7, 'oldest retained floor must start at index 7');
}

// ============================================================================
// 场景 B：老存档双向自愈兼容
// ============================================================================
{
    const cleanMsg = makeAiMsg(10, '老存档正文内容');
    const msgWithDoubleNlPh = makeAiMsg(10, '老存档正文内容\n\n<StatusPlaceHolderImpl/>');
    const msgWithSingleNlPh = makeAiMsg(11, '另一条老存档正文\n<StatusPlaceHolderImpl/>');

    // Case 1: 旧 coveredFloors 存的是未加占位符的 rawFloorStamp，当前消息已被 MVU 追加 \n\n<StatusPlaceHolderImpl/>
    const g1 = new LongTermEpistemicGraph();
    g1.coveredFloors.set(10, rawFloorStamp(cleanMsg));
    assert.equal(
        g1.isCoveredFloor(10, msgWithDoubleNlPh, { 10: msgWithDoubleNlPh }),
        true,
        'Case 1: old clean rawFloorStamp must self-heal when message now has MVU placeholder'
    );

    // Case 2: 旧 coveredFloors 存的是已加 \n<StatusPlaceHolderImpl/> 的 rawFloorStamp，当前消息仍带该占位符
    const g2 = new LongTermEpistemicGraph();
    g2.coveredFloors.set(11, rawFloorStamp(msgWithSingleNlPh));
    assert.equal(
        g2.isCoveredFloor(11, msgWithSingleNlPh, { 11: msgWithSingleNlPh }),
        true,
        'Case 2: old placeholder-included rawFloorStamp must stay compatible'
    );
}

// ============================================================================
// 场景 C：真正修改正文 / 划卡（swipe）防误放行
// ============================================================================
{
    const orig = makeAiMsg(12, '门锁是黄铜做的\n\n<StatusPlaceHolderImpl/>');
    const editedBody = makeAiMsg(12, '门锁是生铁做的\n\n<StatusPlaceHolderImpl/>');
    const swiped = {
        ...orig,
        swipe_id: 1,
        mes: '完全不同的另一张卡\n\n<StatusPlaceHolderImpl/>',
        swipes: ['门锁是黄铜做的\n\n<StatusPlaceHolderImpl/>', '完全不同的另一张卡\n\n<StatusPlaceHolderImpl/>'],
    };

    const g3 = new LongTermEpistemicGraph();
    g3.coveredFloors.set(12, floorStamp(orig));

    assert.equal(g3.isCoveredFloor(12, orig, { 12: orig }), true, 'unchanged message must match');
    assert.equal(g3.isCoveredFloor(12, editedBody, { 12: editedBody }), false, 'editing 1+ chars in body must invalidate coveredFloor');
    assert.equal(floorStampMatches(editedBody, floorStamp(orig)), false, 'floorStampMatches must return false on body edit');
    assert.equal(g3.isCoveredFloor(12, swiped, { 12: swiped }), false, 'switching swipe must invalidate coveredFloor');
}

console.log('verify_mvu_placeholder_floor_stamp: all assertions passed');
