import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';

function source(file) {
    return fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
}

console.log('=== 1. 图谱层 deleteNpc 测试 ===');
const graph = new LongTermEpistemicGraph();
graph.registerNpc('lin', '林晚', ['晚晚']);
graph.registerNpc('chen', '陈默', ['老陈']);

await graph.ingestEvent({
    event: {
        id: 'evt_shared',
        messageId: 1,
        timestamp: '第1天·上午',
        location: '咖啡馆',
        participants: ['林晚', '陈默'],
        userMsgPresent: ['林晚'],
        summary: '林晚和陈默在咖啡馆碰面。'
    },
    facts: [
        { id: 'f_shared', content: '林晚和陈默约定明天在车站见面。', entities: ['林晚', '陈默'], keywords: ['车站'] },
        { id: 'f_exclusive', content: '林晚在抽屉里藏了一张旧车票。', entities: ['林晚', '车票'], keywords: ['车票'] }
    ],
    epistemicGrants: [
        { npcId: '林晚', factId: 'f_shared', sourceType: 'ACTOR', learnedAtMsg: 1 },
        { npcId: '陈默', factId: 'f_shared', sourceType: 'ACTOR', learnedAtMsg: 1 },
        { npcId: '林晚', factId: 'f_exclusive', sourceType: 'ACTOR', learnedAtMsg: 1, sourceNpc: '林晚' }
    ],
    status: { 林晚: { location: '咖啡馆' }, 陈默: { location: '咖啡馆' } },
    relations: [{ from: '林晚', to: '陈默', label: '旧识' }]
});

graph.setManualStatusOverride('lin', 'mood', '紧张', 1);
graph.archiveNpc('lin');

const delRes = graph.deleteNpc('晚晚');
assert.deepEqual(delRes, {
    deletedNpcId: 'lin',
    preservedSharedFacts: 1,
    convertedBackgroundFacts: 1,
    removedEdges: 2
}, '应准确统计共同记忆保留数与转旁白背景数');

assert.equal(graph.npcs.has('lin'), false, '林晚应从 npcs 移除');
assert.equal(graph.archivedNpcs.has('lin'), false, '林晚应从 archivedNpcs 移除');
assert.equal(graph.knowledgeEdges.has('lin'), false, '林晚知识边应被清理');
assert.equal(graph.statusOverrides.has('lin'), false, '林晚状态覆写应被清理');
assert.equal(graph.resolveNpcId('晚晚'), '晚晚', '别名映射应随角色删除失效');
assert.equal(graph.messagePresence.get(1)?.has('lin'), false, 'messagePresence 不应再含 lin');
const ev = graph.events.get('evt_shared');
assert.ok(ev, '事件本身应保留');
assert.equal(ev.participants.includes('lin'), false, '事件参与者不应再含 lin');
assert.equal(ev.userMsgPresent.includes('lin'), false, 'userMsgPresent 不应再含 lin');
assert.equal(ev.statusDelta?.林晚, undefined, 'statusDelta 不应再含 lin');
assert.equal((ev.relationDelta || []).some(r => r.from === 'lin' || r.to === 'lin'), false, 'relationDelta 不应再含 lin');

// 共同记忆保留给陈默
assert.equal(graph.knowledgeEdges.get('chen')?.has('f_shared'), true, '共同记忆应保留给陈默');
// 独有记忆转为旁白背景板
const exclusiveFact = graph.facts.get('f_exclusive');
assert.ok(exclusiveFact, '独有事实默认保留在 facts 中');
assert.equal(exclusiveFact.narratorBackground, true, '独有事实应标记为 narratorBackground: true');
assert.ok(graph.listNarratorCandidates().some(c => c.id === 'f_exclusive'), 'listNarratorCandidates 应包含转背景的事实');
const narratorBlock = graph.buildNarratorBlock('旧车票在哪里', 2, 1000);
assert.ok(narratorBlock.includes('旧车票'), 'buildNarratorBlock 应能召回转背景的事实');

// 序列化往返无幽灵角色复活
const roundTrip = new LongTermEpistemicGraph();
roundTrip.deserialize(graph.serialize());
assert.equal(roundTrip.npcs.has('lin'), false, '反序列化后不应复活已删除角色');
assert.equal(roundTrip.facts.get('f_exclusive')?.narratorBackground, true, '反序列化后旁白背景标记应保留');

// preserveFactsAsBackground: false 模式
graph.registerNpc('temp', '临时角色', []);
await graph.ingestEvent({
    event: { id: 'evt_temp', messageId: 2, participants: ['temp'], summary: '临时事件' },
    facts: [{ id: 'f_temp_only', content: '临时角色独有事实', entities: ['temp'], keywords: ['临时'] }],
    epistemicGrants: [{ npcId: 'temp', factId: 'f_temp_only', sourceType: 'ACTOR', learnedAtMsg: 2 }]
});
const delHard = graph.deleteNpc('temp', { preserveFactsAsBackground: false });
assert.equal(delHard.deletedNpcId, 'temp');
assert.equal(graph.facts.has('f_temp_only'), false, 'preserveFactsAsBackground: false 应删除独有事实');

console.log('=== 2. 控制层 wandActions.deleteNpc 测试 ===');
const context = { chatId: 'del-chat', chat: [] };
const extSettings = { 'st-epistemic-graph-rag': { activeSpeaker: '林晚' } };
const saves = [];
const api = vm.runInNewContext(source('index.js') + `
    activeGraphChatId = 'del-chat';
    persistCurrentGraph = async id => recordSave(id);
    updateStatus = () => {};
    ({ actions: wandActions, graph });
`, {
    ...backfill, console, jQuery() {}, getContext: () => context, extension_settings: extSettings,
    LongTermEpistemicGraph, GraphStorage: class {}, EmbeddingService: class {},
    recordSave: id => saves.push(id), refreshMemoryPanel() {},
    saveSettingsDebounced() {},
    listWorldbookSeedEntries: async () => [],
    previewWorldbookSeed: x => x,
    importWorldbookSeed: async () => ({ imported: false }),
});
api.graph.registerNpc('lin', '林晚', ['晚晚']);
const actionRes = await api.actions.deleteNpc('lin');
assert.equal(actionRes.ok, true);
assert.equal(actionRes.deletedNpcId, 'lin');
assert.equal(extSettings['st-epistemic-graph-rag'].activeSpeaker, '', '删除当前 activeSpeaker 时应自动清空');
assert.ok(saves.includes('del-chat'), '应触发图谱持久化');

console.log('=== 3. 前端面板 memory_panel.js 删除按钮与确认流程测试 ===');
function makeElement(tagName = 'div') {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const el = {
        tagName: tagName.toUpperCase(),
        style: {},
        dataset: {},
        children: [],
        _innerHTML: '',
        _textContent: '',
        value: '',
        checked: false,
        disabled: false,
        hidden: false,
        get className() { return [...classes].join(' '); },
        set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
        classList: {
            add: (...xs) => xs.forEach(x => classes.add(x)),
            remove: (...xs) => xs.forEach(x => classes.delete(x)),
            toggle: (x, f) => (f === undefined ? (classes.has(x) ? (classes.delete(x), false) : (classes.add(x), true)) : (f ? (classes.add(x), true) : (classes.delete(x), false))),
            contains: x => classes.has(x),
        },
        setAttribute(k, v) {
            attrs.set(k, String(v));
            if (k.startsWith('data-')) {
                const dk = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
                el.dataset[dk] = String(v);
            }
        },
        getAttribute(k) { return attrs.get(k) ?? null; },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        dispatchEvent(evt) {
            for (const fn of (listeners.get(evt.type) || [])) fn(evt);
        },
        closest() { return null; },
        querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
        querySelectorAll(sel) {
            const out = [];
            if (sel === '[data-wb="wbActions"]') return el._wbActions ? [el._wbActions] : [];
            if (sel === '[data-action="deleteNpc"]') {
                const html = el._wbActions?._innerHTML || el._innerHTML || '';
                if (html.includes('data-action="deleteNpc"')) out.push({ dataset: { action: 'deleteNpc' } });
            }
            return out;
        }
    };
    Object.defineProperty(el, 'innerHTML', {
        get() { return el._innerHTML; },
        set(v) { el._innerHTML = String(v || ''); }
    });
    Object.defineProperty(el, 'textContent', {
        get() { return el._textContent; },
        set(v) { el._textContent = String(v || ''); }
    });
    return el;
}

const panelSource = source('memory_panel.js');
// 验证源码中包含活跃与背景角色视图的 deleteNpc 按钮，且 __ALL__ / __USER__ 不包含
assert.ok(panelSource.includes('data-action="deleteNpc"'), 'memory_panel.js 应包含 deleteNpc 按钮');
const wbActionsActiveMatch = panelSource.match(/wbActions\.innerHTML\s*=\s*isArchivedNpc([\s\S]*?);/);
assert.ok(wbActionsActiveMatch, '应找到 wbActions 渲染分支');
assert.equal((wbActionsActiveMatch[1].match(/data-action="deleteNpc"/g) || []).length, 2, '活跃与背景角色分支均应渲染删除按钮');
const allViewMatch = panelSource.match(/if\s*\(isAllView\)\s*\{([\s\S]*?)\}\s*else if\s*\(isProtagonistView\)/);
assert.ok(allViewMatch && !allViewMatch[1].includes('deleteNpc'), '__ALL__ 视图严禁渲染删除按钮');
const userViewMatch = panelSource.match(/else if\s*\(isProtagonistView\)\s*\{([\s\S]*?)\}\s*else\s*\{/);
assert.ok(userViewMatch && !userViewMatch[1].includes('deleteNpc'), '__USER__ 视图严禁渲染删除按钮');

// 测试 handleClick 中的 confirm 取消与确认流程
let confirmReturn = false;
const confirmPrompts = [];
const deletedCalls = [];
const fakeDoc = {
    body: { appendChild() {} },
    getElementById() { return null; },
    createElement: makeElement
};
const uiTestCtx = {
    console, Map, Set, Array, Object, String, Boolean, Number, Error, Promise,
    document: fakeDoc,
    confirm: (msg) => { confirmPrompts.push(msg); return confirmReturn; },
    setTimeout: () => 0, clearTimeout: () => {},
    recordDelete: (id) => deletedCalls.push(id),
};
uiTestCtx.globalThis = uiTestCtx;
vm.createContext(uiTestCtx);
const fakePanel = makeElement('div');
fakePanel._wbActions = makeElement('div');
const noticeEl = makeElement('div');
const listEl = makeElement('div');
fakePanel.querySelector = (sel) => {
    if (sel === '[data-wb="wbActions"]') return fakePanel._wbActions;
    if (sel === '[data-wb="notice"]') return noticeEl;
    if (sel === '[data-wb="memList"]') return listEl;
    return null;
};
uiTestCtx.__fakePanel = fakePanel;
vm.runInContext(panelSource + `
    root = () => __fakePanel;
    render = () => {};
    selectedNpcId = 'lin';
    let npcsList = [
        { id: 'lin', name: '林晚', aliases: [], abilities: [], isArchived: false },
        { id: 'chen', name: '陈默', aliases: [], abilities: [], isArchived: true }
    ];
    actions = {
        getState: () => ({
            hasChat: true,
            running: false,
            inspector: { chatId: 'del-chat', npcs: npcsList }
        }),
        deleteNpc: async (id) => {
            recordDelete(id);
            npcsList = npcsList.filter(n => n.id !== id);
            return { ok: true, deletedNpcId: id, preservedSharedFacts: 1, convertedBackgroundFacts: 1 };
        }
    };
    globalThis.__runDeleteClick = async () => {
        const btn = {
            dataset: { action: 'deleteNpc', npcId: 'lin' },
            disabled: false,
            matches: () => false,
            closest: (s) => (String(s).includes('[data-action]') ? btn : null)
        };
        await handleClick({ target: btn });
        return { selectedNpcId, notice: __fakePanel.querySelector('[data-wb="notice"]')?.textContent || '' };
    };
`, uiTestCtx);

// 用户取消
confirmReturn = false;
const cancelRes = await uiTestCtx.__runDeleteClick();
assert.equal(confirmPrompts.length, 1);
assert.equal(deletedCalls.length, 0, '用户取消二次确认后不应调用 actions.deleteNpc');
assert.equal(cancelRes.selectedNpcId, 'lin');

// 用户确认
confirmReturn = true;
const okRes = await uiTestCtx.__runDeleteClick();
assert.equal(confirmPrompts.length, 2);
assert.deepEqual(deletedCalls, ['lin'], '用户确认后应调用 actions.deleteNpc');
assert.equal(okRes.selectedNpcId, '__ALL__', '删除成功后应切回 __ALL__');

console.log('[PASS] verify_delete_npc: ALL PASSED');
