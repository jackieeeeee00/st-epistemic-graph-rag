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
const settings = { 'st-epistemic-graph-rag': { enabled: true, speakerMode: 'follow', recentWindowSize: 16, topK: 8, maskAbsentHistory: true } };
const context = { chatId: 'legacy-chat', name2: 'Known NPC', characters: [{ name: 'Known NPC' }], chat: [] };
const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
let readyPromise;
const loadCalls = [];
const saveCalls = [];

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
    event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received' },
    extension_prompt_types: { IN_CHAT: 1 },
    setExtensionPrompt: (key, value) => prompts.set(key, value),
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: () => {},
    getContext: () => context,
    GraphStorage: class {
        async loadGraph(chatId) { loadCalls.push(chatId); return null; }
        async saveGraph(chatId, serialized) { saveCalls.push({ chatId, serialized }); }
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

const interceptor = sandbox.epistemicGraphInterceptor;
assert.equal(typeof interceptor, 'function');
assert.equal(typeof handlers.get('message_received'), 'function');

const legacyChat = Array.from({ length: 100 }, (_, i) => ({ mes_id: i, name: i % 2 ? 'Known NPC' : '旁白', mes: `legacy floor ${i}` }));
legacyChat.push({ mes_id: 100, is_user: true, name: 'User', mes: 'Where is the key?' });
const legacyCopy = legacyChat.map(m => ({ ...m }));
const sealedReply = {
    name: '另一角色',
    mes: '第一句。<ta_graph_delta>{"facts":[{"content":"只有甲知道的口令"}]}</ta_graph_delta>第二句。<graph_op>{"type":"TELL"}</graph_op>',
};
const quotedUser = { is_user: true, mes: '这个标签是什么意思？<graph_op>示例</graph_op>' };
const newSpeakerChat = [sealedReply, { name: '另一角色', mes: '第三句。<ta_graph_delta>{"content":"未生成完的私密记录' }, quotedUser];
await interceptor(newSpeakerChat, 8192, () => {}, 'normal');
assert.deepEqual(newSpeakerChat.map(m => m.mes), ['第一句。第二句。', '第三句。', quotedUser.mes],
    'even with no recalled facts, prior assistant graph data must stay out of outbound history');
assert.ok(sealedReply.mes.includes('只有甲知道的口令'), 'stored assistant message must remain available for ingestion');
await interceptor(legacyChat, 8192, () => {}, 'normal');
assert.equal(legacyChat.length, legacyCopy.length, 'empty graph must not trim legacy history');
assert.deepEqual(legacyChat.map(m => m.mes), legacyCopy.map(m => m.mes), 'empty graph must not mask legacy history');
assert.match(prompts.get('epistemic_graph_rag_build'), /<ta_graph_delta>/, 'build instructions should be injected with no graph edges');
assert.equal(prompts.get('epistemic_graph_rag'), '', 'no-retrieval case must leave memory prompt empty');
graphInstance.setAbilities('Known NPC', ['辨音']);
await interceptor(legacyChat, 8192, () => {}, 'continue');
assert.match(prompts.get('epistemic_graph_perspective'), /辨音/, 'an empty graph still supplies the active speaker profile on continue');

context.chat = legacyChat;
context.chat.push({
    mes_id: 101,
    name: 'Known NPC',
    mes: '<ta_graph_delta>{"eventId":"evt_101","present":["Known NPC"],"location":"archive","facts":[{"id":"fact_turn_101_Known_NPC_1","content":"The brass key is in the archive drawer.","entities":["Known NPC","brass key","archive"],"keywords":["brass key","archive","drawer"]}],"grants":[{"npcId":"Known NPC","factId":"fact_turn_101_Known_NPC_1","sourceType":"ACTOR"}]}</ta_graph_delta>'
});
await handlers.get('message_received')(101);
assert.ok(graphInstance.facts.has('fact_turn_101_Known_NPC_1'), 'MESSAGE_RECEIVED should ingest model delta');

const retrievalChat = Array.from({ length: 100 }, (_, i) => ({ mes_id: i, name: 'Known NPC', mes: i === 99 ? 'Where is the brass key?' : `old floor ${i}` }));
await interceptor(retrievalChat, 8192, () => {}, 'normal');
assert.equal(retrievalChat.length, 100, 'retrieved graph memory alone must not trim unprocessed raw history');
assert.match(prompts.get('epistemic_graph_rag'), /brass key is in the archive drawer/, 'known speaker should receive matching memory');
assert.match(prompts.get('epistemic_graph_rag_build'), /<ta_graph_delta>/, 'build and retrieval prompts remain separate');

await interceptor(retrievalChat, 8192, () => {}, 'continue');
assert.equal(prompts.get('epistemic_graph_rag_build'), '', 'continuation must not request a duplicate build block');
assert.match(prompts.get('epistemic_graph_rag'), /brass key is in the archive drawer/, 'continuation may retain relevant retrieved memory');

context.name2 = 'Unknown NPC';
const unknownChat = [{ mes_id: 1, is_user: true, mes: 'hello' }];
await interceptor(unknownChat, 8192, () => {}, 'normal');
assert.equal(graphInstance.npcs.has('Unknown NPC'), false, 'unknown card name must not be registered into graph.npcs');
assert.match(prompts.get('epistemic_graph_rag'), /scene_npcs="Known NPC"/, 'unknown card name with populated graph should auto-switch to scene mode');
assert.doesNotMatch(prompts.get('epistemic_graph_perspective'), /辨音/);
assert.match(prompts.get('epistemic_graph_rag_build'), /<ta_graph_delta>/, 'unknown card name still gets turn build instructions');
assert.equal(unknownChat.length, 1, 'unknown speaker must preserve outbound history');

context.name2 = 'Known NPC';
await interceptor(retrievalChat, 8192, () => {}, 'normal');
assert.ok(prompts.get('epistemic_graph_rag'), 'known speaker setup must restore memory prompt');
settings['st-epistemic-graph-rag'].enabled = false;
await interceptor(retrievalChat, 8192, () => {}, 'normal');
assert.equal(prompts.get('epistemic_graph_rag'), '', 'disabled extension must clear stale memory prompt');
assert.equal(prompts.get('epistemic_graph_rag_build'), '', 'disabled extension must clear stale build prompt');
assert.equal(prompts.get('epistemic_graph_perspective'), '');

settings['st-epistemic-graph-rag'].enabled = true;
await interceptor(retrievalChat, 8192, () => {}, 'normal');
assert.ok(prompts.get('epistemic_graph_rag_build'));
await interceptor(retrievalChat, 8192, () => {}, 'quiet');
assert.equal(prompts.get('epistemic_graph_rag_build'), '', 'auxiliary quiet generation must not get build instructions');
assert.equal(prompts.get('epistemic_graph_rag'), '', 'auxiliary generation must clear stale memory prompt');

const originalIngestEvent = graphInstance.ingestEvent.bind(graphInstance);
let releaseIngest;
let ingestStarted = false;
const ingestGate = new Promise(resolve => { releaseIngest = resolve; });
graphInstance.ingestEvent = async eventData => {
    ingestStarted = true;
    await ingestGate;
    return originalIngestEvent(eventData);
};
context.chatId = 'legacy-chat';
context.chat = [{
    mes_id: 102,
    name: 'Known NPC',
    mes: '<ta_graph_delta>{"eventId":"evt_race","present":["Known NPC"],"facts":[{"id":"fact_turn_102_Known_NPC_1","content":"A receipt is in the desk.","entities":["Known NPC","receipt","desk"],"keywords":["receipt","desk"]}],"grants":[{"npcId":"Known NPC","factId":"fact_turn_102_Known_NPC_1","sourceType":"ACTOR"}]}</ta_graph_delta>'
}];
const receiveInFlight = handlers.get('message_received')(0);
while (!ingestStarted) await Promise.resolve();
context.chatId = 'switched-chat';
context.chat = [];
const chatSwitch = handlers.get('chat_changed')();
releaseIngest();
await Promise.all([receiveInFlight, chatSwitch]);
const receiveSave = saveCalls.find(call => call.serialized.facts.some(([factId]) => factId === 'fact_turn_102_Known_NPC_1'));
assert.equal(receiveSave?.chatId, 'legacy-chat', 'in-flight receive must persist to the source chat after a switch');
assert.ok(loadCalls.includes('switched-chat'), 'next chat graph must load after pending receive persistence');
assert.equal(graphInstance.facts.has('fact_turn_102_Known_NPC_1'), false, 'empty destination chat must not retain the source chat graph');

// Both memories are legitimate. Only the character's side of the split can cue this turn.
settings['st-epistemic-graph-rag'].topK = 1;
for (const fact of [
    { id: 'dock', content: 'The ferryman left a rope at the dock.', keywords: ['ferryman', 'dock'], entities: ['ferryman'] },
    { id: 'tower', content: 'The tower has a violet whistle.', keywords: ['tower', 'violet'], entities: ['tower'] },
]) {
    await graphInstance.ingestEvent({
        event: { id: 'visit-' + fact.id, messageId: 0, participants: ['Known NPC'] },
        facts: [fact],
        epistemicGrants: [{ npcId: 'Known NPC', factId: fact.id, sourceType: 'WITNESS' }],
    });
}
graphInstance.messagePresence.set(2, new Set(['Scout']));
context.chat = [
    { mes_id: 1, mes: 'We are waiting at the dock for the ferryman.' },
    { mes_id: 2, mes: 'At the tower the scout hears the violet whistle.' },
    { mes_id: 3, is_user: true, mes: 'What next?' },
];
const splitChat = context.chat.map(row => ({ ...row }));
await interceptor(splitChat, 8192, () => {}, 'normal');
assert.match(prompts.get('epistemic_graph_rag'), /\n1\. [^\n]*rope at the dock/);
assert.doesNotMatch(prompts.get('epistemic_graph_rag'), /violet whistle/);
assert.equal(splitChat.at(-1).mes, 'What next?');
graphInstance.messagePresence.get(2).add('Known NPC');
await interceptor(context.chat.map(row => ({ ...row })), 8192, () => {}, 'normal');
assert.match(prompts.get('epistemic_graph_rag'), /\n1\. [^\n]*violet whistle/, 'hearing the tower scene makes it a valid cue');

graphInstance.ensureNpc('New arrival');
context.name2 = 'New arrival';
const lastAssistant = context.chat[1];
const noMemories = [lastAssistant];
await interceptor(noMemories, 8192, () => {}, 'continue');
assert.equal(prompts.get('epistemic_graph_rag'), '');
assert.match(noMemories[0].mes, /violet whistle/, 'default cache_friendly preserves recent assistant floor without masking');

settings['st-epistemic-graph-rag'].isolationMode = 'strict';
const noMemoriesStrict = [lastAssistant];
await interceptor(noMemoriesStrict, 8192, () => {}, 'continue');
assert.doesNotMatch(noMemoriesStrict[0].mes, /violet whistle/, 'known absence must mask the latest assistant floor in strict mode');
settings['st-epistemic-graph-rag'].isolationMode = 'cache_friendly';
assert.match(lastAssistant.mes, /violet whistle/, 'stored text remains intact');
const lastPlayer = [{ ...lastAssistant, is_user: true }];
await interceptor(lastPlayer, 8192, () => {}, 'normal');
assert.equal(lastPlayer[0].mes, lastAssistant.mes, 'the latest player input is retained, including on a known absent floor');
graphInstance.messagePresence.set(2, new Set());
const unknownAudience = [lastAssistant];
await interceptor(unknownAudience, 8192, () => {}, 'normal');
assert.equal(unknownAudience[0].mes, lastAssistant.mes, 'unspecified attendance keeps legacy text intact');

// Regression (Issue A): fresh empty chat with a pack/title card name2 must NOT register a phantom NPC on Turn 1,
// and must auto-switch to scene mode on Turn 2/3 while preserving epistemic isolation.
{
    const freshGraph = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const r = await freshGraph.retrieveContextForNpc({ npcId: 'CardPack · 单人版', queryText: 'K-19', currentMsgId: 1 });
    assert.deepEqual(r, { activeFacts: [], historicalFacts: [] });
    assert.equal(freshGraph.npcs.has('CardPack · 单人版'), false, 'read-only retrieveContextForNpc must never register phantom NPCs');
    assert.equal(freshGraph.knowledgeEdges.has('CardPack · 单人版'), false, 'read-only retrieveContextForNpc must never create empty edge maps');

    graphInstance.deserialize({});
    settings['st-epistemic-graph-rag'].speakerMode = 'follow';
    settings['st-epistemic-graph-rag'].topK = 8;
    context.chatId = 'fresh-pack-title-chat';
    context.groupId = null;
    context.name2 = 'CardPack · 单人版';
    context.chat = [
        { mes_id: 0, is_user: false, name: 'CardPack · 单人版', mes: '开场白。' },
        { mes_id: 1, is_user: true, name: 'User', mes: '【第1天·傍晚】我把 K-19 钥匙放在桌角。' },
    ];
    await handlers.get('chat_changed')();

    // Turn 1 interceptor on empty graph
    prompts.clear();
    await interceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    assert.equal(graphInstance.npcs.size, 0, 'Turn 1 interceptor on empty graph must NOT pollute graph.npcs with card pack name2');
    assert.equal(prompts.get('epistemic_graph_perspective'), '', 'Turn 1 on unregistered follow-mode card title must not inject misleading perspective prompt');
    assert.match(prompts.get('epistemic_graph_rag_build'), /<ta_graph_delta>/, 'Turn 1 must still inject build prompt');
    assert.match(prompts.get('epistemic_graph_rag_build'), /turn_2_scene/, 'Turn 1 with card pack title must use scene turnTag instead of encoding card title');
    assert.match(prompts.get('epistemic_graph_rag_build'), /NEVER output "CardPack · 单人版"/, 'Turn 1 build prompt must explicitly warn against outputting card pack title as npcId/present');

    // Turn 1 reply arrives with real in-story characters (沈星 + User) AND LLM mistakenly also emits card title in present/grants
    context.chat.push({
        mes_id: 2,
        is_user: false,
        name: 'CardPack · 单人版',
        mes: '沈星收下钥匙。<ta_graph_delta>{"present":["沈星","User","CardPack · 单人版"],"storyTime":"第1天·傍晚","facts":[{"id":"f1","content":"User 把 K-19 钥匙交给沈星","entities":["沈星","User","K-19"],"keywords":["K-19","钥匙"]},{"id":"f2","content":"沈星暗中记下了暗格密码 9912","entities":["沈星","暗格密码"],"keywords":["暗格密码","9912"],"isSecret":true}],"grants":[{"npcId":"沈星","factId":"f1","sourceType":"ACTOR"},{"npcId":"User","factId":"f1","sourceType":"ACTOR"},{"npcId":"CardPack · 单人版","factId":"f1","sourceType":"WITNESS"},{"npcId":"沈星","factId":"f2","sourceType":"ACTOR"}]}</ta_graph_delta>'
    });
    await handlers.get('message_received')(2);
    assert.equal(graphInstance.npcs.has('CardPack · 单人版'), false, 'phantom card pack name2 must be filtered out when real in-story characters exist');
    assert.equal(graphInstance.npcs.has('User'), false, 'player/User identity must be stripped from NPCs even if LLM emits it');
    assert.equal(graphInstance.npcs.has('沈星'), true, 'real in-story NPC 沈星 must be retained');
    assert.equal(graphInstance.npcs.size, 1, 'only real in-story NPC characters should exist in graph.npcs');

    // Verify normal personal name with middle dot is NOT mistaken for a card pack title
    assert.equal(sandbox.looksLikeCardTitleLabel('卡尔·马克思'), false, 'foreign personal name with middle dot must not match card title filter');
    assert.equal(sandbox.looksLikeCardTitleLabel('Arctic Frost · 单人版'), true, 'edition card pack title must match card title filter');

    // Turn 2 user + assistant reply (Day 2 morning)
    context.chat.push({ mes_id: 3, is_user: true, name: 'User', mes: '【第2天·上午】我把 4850 纸条锁进抽屉。' });
    context.chat.push({
        mes_id: 4,
        is_user: false,
        name: 'CardPack · 单人版',
        mes: '沈星看见抽屉被锁上。<ta_graph_delta>{"present":["沈星","User"],"storyTime":"第2天·上午","facts":[{"id":"f3","content":"User 把 4850 纸条锁进书桌抽屉","entities":["沈星","User","4850","抽屉"],"keywords":["4850","纸条","抽屉"]}],"grants":[{"npcId":"沈星","factId":"f3","sourceType":"WITNESS"},{"npcId":"User","factId":"f3","sourceType":"ACTOR"}]}</ta_graph_delta>'
    });
    await handlers.get('message_received')(4);

    // Turn 3 interceptor must auto-switch to scene mode and inject chronological memories with relative labels
    context.chat.push({ mes_id: 5, is_user: true, name: 'User', mes: '【第5天·傍晚】回忆 K-19 钥匙和 4850 纸条。' });
    prompts.clear();
    await interceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    const turn3Mem = prompts.get('epistemic_graph_rag') || '';
    assert.ok(turn3Mem.length > 0, 'Turn 3 must inject non-empty memory prompt via scene mode fallback');
    assert.match(turn3Mem, /\[剧情时间轴\]/, 'Turn 3 memory prompt must include timeline header');
    assert.match(turn3Mem, /昨天（第1天·傍晚）/, 'Turn 3 memory prompt must compute relative day label for Day 1 relative to latest Day 2');
    assert.match(turn3Mem, /今天（第2天·上午）/, 'Turn 3 memory prompt must compute relative day label for Day 2');
    const idxK19 = turn3Mem.indexOf('K-19');
    const idx4850 = turn3Mem.indexOf('4850');
    assert.ok(idxK19 >= 0 && idx4850 > idxK19, 'Day 1 K-19 fact must appear chronologically before Day 2 4850 fact');
    assert.match(turn3Mem, /<private_memory of="沈星">[\s\S]*9912[\s\S]*<\/private_memory>/, 'secret fact known only to 沈星 must remain isolated inside private_memory');
}

console.log('[PASS] generation interceptor: legacy history, automatic build prompt, receive ingestion, retrieval trim, stale clearing, and auxiliary exclusion');
