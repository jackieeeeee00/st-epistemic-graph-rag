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

const context = { chatId: 'first', chat: [] };
let readEntries;
const saves = [];
const api = vm.runInNewContext(source('index.js') + `
    activeGraphChatId = 'first';
    persistCurrentGraph = async id => recordSave(id);
    updateStatus = () => {};
    ({ actions: wandActions, graph, getSceneParticipation });
`, {
    ...backfill, console, jQuery() {}, getContext: () => context, extension_settings: {},
    LongTermEpistemicGraph, GraphStorage: class {}, EmbeddingService: class {},
    recordSave: id => saves.push(id), refreshMemoryPanel() {},
    listWorldbookSeedEntries: () => readEntries(),
    previewWorldbookSeed: (entry, draft) => ({ ...entry, ...draft }),
    importWorldbookSeed: async () => ({ imported: true }),
});
const a = api.actions;
const spoken = { is_user: false, name: '神崎莲', mes: '凛冬和黑崎通话。' };
const nextDraft = { is_user: true, name: '凛冬', mes: '我接着写作业。' };
api.graph.events.set('phone-scene', {
    messageId: 0, participants: ['凛冬'], userMsgPresent: ['黑崎琉生'], floorStamp: backfill.floorStamp(spoken),
});
const participation = chat => JSON.parse(JSON.stringify(api.getSceneParticipation(chat)));
assert.deepEqual(participation([spoken, nextDraft]), {
    floor: 0, present: ['凛冬'], heardPlayer: ['黑崎琉生'],
}, 'Read only the committed scene, not the card name or next input');
assert.deepEqual(participation([{ ...spoken, mes: '另一个分支' }]), { floor: 0, present: [], heardPlayer: [] },
    'Never show participants from another swipe branch');
assert.deepEqual(participation([spoken, { ...spoken, mes: '一轮还未入图的新回复。' }]), {
    floor: 1, present: [], heardPlayer: [],
}, 'An unrecorded latest floor must not borrow an old scene');
api.graph.events.delete('phone-scene');
const created = await a.createNpc({ name: '柳青' });
assert.equal(created.npcId, '柳青');
await assert.rejects(a.createNpc({ name: '柳青' }), /已存在/);
await a.archiveNpc('柳青');
assert.equal(api.graph.isNpcArchived('柳青'), true);
await a.restoreNpc('柳青');
assert.equal(api.graph.isNpcArchived('柳青'), false);
let resolveFirst;
readEntries = () => new Promise(resolve => { resolveFirst = resolve; });
const pending = a.previewCharacterSeed('柳青');
context.chatId = 'second';
resolveFirst([]);
await assert.rejects(pending, /预览已失效/);
context.chatId = 'first';
readEntries = async () => [{ book: '人物', uid: 0, title: '柳青', content: '柳青住在镇上。' }];
const view = await a.previewCharacterSeed('柳青');
const draft = { token: view.token, index: 0, excerpt: '柳青住在镇上。', storyTime: '第1天·清晨', knowers: [], kind: 'fact' };
await a.importCharacterSeed(draft);
await a.archiveNpc('柳青');
await assert.rejects(a.importCharacterSeed(draft), /活跃角色/);
assert.ok(saves.length >= 4);
assert.ok(saves.every(id => id === 'first'));

// Exercise the panel's actual click dispatcher for the importer; the form fields
// mirror those shown after choosing a source entry.
const fields = {
    seedConfirmed: { checked: false }, seedEntry: { value: '0' },
    seedTime: { value: '第1天·清晨' }, seedExcerpt: { value: '柳青住在镇上。' }
};
const panel = {
    querySelector(sel) { return fields[sel.match(/data-wb="([^"]+)"/)?.[1]] || null; },
    querySelectorAll() { return []; }
};
const imports = [];
const state = { hasChat: true, inspector: { chatId: 'first', npcs: [{ id: '柳青' }] } };
const ui = vm.runInNewContext(source('memory_panel.js') + `
    popup = {dlg: {querySelector: () => panelNode}}; actions = mockActions; selectedNpcId = '柳青'; seedPreview = { token: 3, npcId: '柳青', chatId: 'first' };
    setNotice = captureNotice;
    ({ handleClick, memoriesTabHtml, sourceTypeLabel })
`, {
    panelNode: panel,
    mockActions: { getState: () => state, importCharacterSeed: value => { imports.push(value); return { imported: true }; } },
    captureNotice() {}, console
});
const button = { dataset: { action: 'importCharacterSeed' }, matches: () => false, isConnected: true };
const event = { target: { closest: selector => selector.includes('data-action') ? button : null } };
await ui.handleClick(event);
assert.equal(imports.length, 0);
fields.seedConfirmed.checked = true;
await ui.handleClick(event);
assert.equal(imports.length, 1);
assert.equal(imports[0].kind, 'fact');
assert.equal(imports[0].excerpt, draft.excerpt);
assert.equal(imports[0].knowers.length, 0);
assert.match(ui.memoriesTabHtml(), /当前聊天的角色管理/);
assert.equal(ui.sourceTypeLabel('WORLD_BOOK'), '世界书开局设定');
console.log('[PASS] dev character panel: create, archive, restore, preview isolation and confirmed import');
