import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    describeAssistantStoryBody,
    extractQueryFloorText,
    previewBackfillFloor,
} from '../backfill.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';

/* ------------------------------------------------------------------ */
/* Pure helper regression: hospital / dock / station story-only corpus */
/* ------------------------------------------------------------------ */

const storyFilter = {
    includeTags: 'story',
    includeRegex: '车站广播[^\\n]*',
    excludeTags: 'ta_status, ta_npc_inner',
};

const hospitalFloor = {
    name: '旁白',
    mes: '<story>医院三楼走廊的灯管一闪一闪，林护士推开了 307 病房的门。</story><ta_status>{"hp":80}</ta_status>',
};
const dockFloor = {
    name: '旁白',
    mes: '<story>码头的雨越下越大，老周把货箱踢进水里。</story><ta_npc_inner>他其实很害怕。</ta_npc_inner>',
};
const stationFloor = {
    name: '旁白',
    mes: '<ta_choices>1. 前往医院 2. 返回码头</ta_choices><story>车站广播响起：开往北城的列车即将进站。</story>',
};
const playerHospital = { is_user: true, name: '玩家', mes: '我在医院门口等林护士。' };
const playerBackup = {
    is_user: true,
    name: '玩家',
    mes: '压缩占位',
    extra: { transam_history_window: { compact: '压缩占位', original: '那我先去码头找老周。' } },
};

const hospitalQuery = extractQueryFloorText(hospitalFloor, storyFilter);
assert.equal(hospitalQuery.role, 'assistant');
assert.equal(hospitalQuery.text, '医院三楼走廊的灯管一闪一闪，林护士推开了 307 病房的门。');
assert.equal(hospitalQuery.status, 'matched');
assert.doesNotMatch(hospitalQuery.text, /ta_status|hp/);

const dockQuery = extractQueryFloorText(dockFloor, storyFilter);
assert.equal(dockQuery.text, '码头的雨越下越大，老周把货箱踢进水里。');
assert.doesNotMatch(dockQuery.text, /ta_npc_inner|他其实很害怕/);

const stationQuery = extractQueryFloorText(stationFloor, storyFilter);
assert.equal(stationQuery.text, '车站广播响起：开往北城的列车即将进站。', 'include regex keeps the station broadcast');
assert.doesNotMatch(stationQuery.text, /ta_choices|前往医院|返回码头/, 'option menus never become next-turn query evidence');

const playerQuery = extractQueryFloorText(playerHospital, storyFilter);
assert.equal(playerQuery.status, 'user_preserved');
assert.equal(playerQuery.text, playerHospital.mes, 'player floors stay verbatim even with assistant rules configured');

const backupQuery = extractQueryFloorText(playerBackup, storyFilter);
assert.equal(backupQuery.text, '那我先去码头找老周。', 'history-window backup is reused for the player line');

const userWithTagLikeText = { is_user: true, name: '玩家', mes: '<graph_op>玩家示例</graph_op>我留在车站。' };
assert.equal(
    extractQueryFloorText(userWithTagLikeText, storyFilter).text,
    userWithTagLikeText.mes,
    'player-authored tag-like text is not treated as assistant metadata',
);

const legacyQuery = extractQueryFloorText(
    { name: '旁白', mes: '<thinking>草稿</thinking>车站的钟敲了七下。<ta_graph_delta>{}</ta_graph_delta>' },
);
assert.equal(legacyQuery.status, 'legacy');
assert.equal(legacyQuery.text, '车站的钟敲了七下。', 'unconfigured query path keeps legacy assistant stripping');

const invalidQuery = extractQueryFloorText(hospitalFloor, { includeRegex: '/(/' });
assert.equal(invalidQuery.status, 'invalid_rule_fallback');
assert.doesNotThrow(() => extractQueryFloorText(hospitalFloor, { includeRegex: '/(/' }), 'bad rules never break normal generation');

const configuredDescription = describeAssistantStoryBody(storyFilter);
assert.match(configuredDescription, /STORY BODY RANGE \(configured\):/);
assert.doesNotMatch(configuredDescription, /rules signature:/);
assert.match(configuredDescription, /- include tags: story/);
assert.match(configuredDescription, /- include regex: \/车站广播/);
assert.match(configuredDescription, /- exclude tags: ta_status, ta_npc_inner/);
assert.doesNotMatch(configuredDescription, /- exclude regex:/);
assert.doesNotMatch(configuredDescription, /\(none\)/);
assert.match(configuredDescription, /Only events explicitly narrated as actually happening inside that story body are evidence/);
assert.match(configuredDescription, /mere mentions of a person\/place\/object are context only/);
assert.match(configuredDescription, /emit exactly one <ta_graph_delta> block in the same reply/);

const defaultDescription = describeAssistantStoryBody();
assert.match(defaultDescription, /STORY BODY RANGE: default \(no custom filter configured\)/);
assert.match(defaultDescription, /single-pass contract/);

const invalidDescription = describeAssistantStoryBody({ includeRegex: '/(/' });
assert.match(invalidDescription, /STORY BODY RANGE: the custom assistant story-body filter is INVALID/);
assert.match(invalidDescription, /fall back to the default assistant narrative/);

/* ------------------------------------------------------------------ */
/* Live interceptor regression: build scope + configured next-turn query */
/* ------------------------------------------------------------------ */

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
        includeTags: '',
        includeRegex: '',
        excludeTags: '',
        excludeRegex: '',
    },
};
const context = { chatId: 'story-scope-chat', name2: 'Known NPC', characters: [{ name: 'Known NPC' }], chat: [] };
const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
let readyPromise;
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
        async loadGraph() { return null; }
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

/* Normal generation and both panel-preview branches must share the same filtered query builder. */
assert.match(
    source,
    /const queryText = buildCleanQuery\(chat, precomputedFloors, resolvedNpc, isSceneMode, currentStoryFilter\(s\)\)/,
    'live interceptor builds the query with the configured story filter',
);
assert.match(
    source,
    /const query = buildCleanQuery\(history, floors, '', true, currentStoryFilter\(s\)\)/,
    'scene-mode panel preview shares the configured query builder',
);
assert.match(
    source,
    /const query = buildCleanQuery\(history, floors, resolvedNpc, false, currentStoryFilter\(s\)\);\s*graph\.restrictSceneDetails/,
    'personal panel preview computes the query before masking, matching the live interceptor',
);
assert.match(
    source,
    /const rulesText = buildGraphRulesText\(s\)/,
    'rules-copy uses the live scope description',
);

/* Default path must remain compatible and explain the implicit range. */
context.chat = [
    { mes_id: 0, name: '旁白', mes: '<story>医院走廊很安静。</story><ta_status>{"hp":80}</ta_status>' },
    { mes_id: 1, is_user: true, name: 'User', mes: '去车站看看。' },
];
await interceptor(context.chat.map(row => ({ ...row })), 8192, () => {}, 'normal');
const defaultBuild = prompts.get('epistemic_graph_rag_build') || '';
assert.match(defaultBuild, /<ta_graph_delta>/);
assert.match(defaultBuild, /STORY BODY RANGE: default \(no custom filter configured\)/);
assert.match(defaultBuild, /single-pass contract/);

/* Configured range: the model is told the exact body rules and occurrence semantics. */
Object.assign(settings['st-epistemic-graph-rag'], storyFilter);

context.chat = [
    { mes_id: 0, name: '旁白', mes: '<story>码头的雨越下越大，老周把货箱踢进水里。</story><ta_npc_inner>他其实很害怕。</ta_npc_inner>' },
    { mes_id: 1, name: '旁白', mes: '<ta_choices>1. 前往医院 2. 返回码头</ta_choices><story>列车停靠在车站，林护士没有上车。</story>' },
    { mes_id: 2, is_user: true, name: 'User', mes: '下一站去哪？' },
];
const liveChat = context.chat.map(row => ({ ...row }));
await interceptor(liveChat, 8192, () => {}, 'normal');
const scopedBuild = prompts.get('epistemic_graph_rag_build') || '';
assert.match(scopedBuild, /<ta_graph_delta>/);
assert.match(scopedBuild, /STORY BODY RANGE \(configured\):/);
assert.doesNotMatch(scopedBuild, /rules signature:/);
assert.match(scopedBuild, /- include tags: story/);
assert.match(scopedBuild, /- include regex: \/车站广播/);
assert.match(scopedBuild, /- exclude tags: ta_status, ta_npc_inner/);
assert.doesNotMatch(scopedBuild, /- exclude regex:/);
assert.doesNotMatch(scopedBuild, /\(none\)/);
assert.match(scopedBuild, /Only events explicitly narrated as actually happening inside that story body are evidence/);
assert.match(scopedBuild, /Choice or option menus/);
assert.match(scopedBuild, /emit exactly one <ta_graph_delta> block in the same reply/);
assert.equal(
    sandbox.extractQueryFloorText(liveChat[1], sandbox.compileBackfillStoryFilter(storyFilter)).text,
    '列车停靠在车站，林护士没有上车。',
    'the same configured filter removes option menus from the live query',
);
assert.ok(liveChat[2].mes.includes('下一站去哪？'), 'player input remains in the outbound chat verbatim');

/* Direct buildCleanQuery checks mirror both the interceptor and the panel preview path. */
const floors = context.chat.map((_, i) => i);
const stationLineQuery = sandbox.buildCleanQuery(
    [context.chat[1], context.chat[2]], [1, 2], '', true, storyFilter,
);
assert.equal(stationLineQuery, '列车停靠在车站，林护士没有上车。\n下一站去哪？');
assert.doesNotMatch(stationLineQuery, /前往医院|返回码头|ta_choices/);

const hospitalLineQuery = sandbox.buildCleanQuery(
    [{ name: '旁白', mes: '<story>医院三楼走廊的灯管一闪一闪。</story><ta_status>{"hp":80}</ta_status>' }, playerHospital],
    [0, 1], '', true, storyFilter,
);
assert.equal(hospitalLineQuery, '医院三楼走廊的灯管一闪一闪。\n我在医院门口等林护士。');
assert.doesNotMatch(hospitalLineQuery, /ta_status|hp/);

const dockLineQuery = sandbox.buildCleanQuery(
    [{ name: '旁白', mes: '<story>码头的雨越下越大。</story><ta_npc_inner>他很害怕。</ta_npc_inner>' }, playerBackup],
    [0, 1], '', true, storyFilter,
);
assert.equal(dockLineQuery, '码头的雨越下越大。\n那我先去码头找老周。');
assert.doesNotMatch(dockLineQuery, /ta_npc_inner|他很害怕/);

/* Live retrieval must use the filtered query, not the hospital option menu. */
graphInstance.deserialize({});
context.chatId = 'story-scope-retrieval';
context.chat = [];
await handlers.get('chat_changed')();
for (const fact of [
    {
        id: 'station-event',
        content: '列车停靠在车站，林护士没有上车。',
        keywords: ['车站', '列车', '林护士'],
        entities: ['车站', '列车'],
    },
    {
        id: 'hospital-event',
        content: '医院走廊尽头的应急灯坏了。',
        keywords: ['医院', '应急灯'],
        entities: ['医院'],
    },
    {
        id: 'dock-event',
        content: '老周在码头把货箱踢进水里。',
        keywords: ['码头', '老周', '货箱'],
        entities: ['码头', '老周'],
    },
]) {
    await graphInstance.ingestEvent({
        event: { id: 'visit-' + fact.id, messageId: 0, participants: ['Known NPC'] },
        facts: [fact],
        epistemicGrants: [{ npcId: 'Known NPC', factId: fact.id, sourceType: 'WITNESS' }],
    });
}
settings['st-epistemic-graph-rag'].topK = 1;
context.chat = [
    { mes_id: 0, name: '旁白', mes: '<story>码头的雨越下越大，老周把货箱踢进水里。</story>' },
    { mes_id: 1, name: '旁白', mes: '<ta_choices>1. 前往医院 2. 返回码头</ta_choices><story>列车停靠在车站，林护士没有上车。</story>' },
    { mes_id: 2, is_user: true, name: 'User', mes: '下一站去哪？' },
];
prompts.clear();
await interceptor(context.chat.map(row => ({ ...row })), 8192, () => {}, 'normal');
const memoryPrompt = prompts.get('epistemic_graph_rag') || '';
assert.match(memoryPrompt, /列车停靠在车站/, 'the station occurrence is retrieved from the filtered story body');
assert.doesNotMatch(memoryPrompt, /医院走廊尽头的应急灯坏了/, 'the hospital option menu must not retrieve hospital memory');
assert.match(prompts.get('epistemic_graph_rag_build') || '', /Choice or option menus/);

/* Panel copy delegates to the same live scope description. */
const copiedRules = sandbox.buildGraphRulesText(settings['st-epistemic-graph-rag']);
assert.match(copiedRules, /<ta_graph_delta>/);
assert.match(copiedRules, /STORY BODY RANGE \(configured\):/);
assert.doesNotMatch(copiedRules, /rules signature:/);

/* A broken custom rule still yields a build prompt and a legacy query fallback. */
settings['st-epistemic-graph-rag'].includeRegex = '/(/';
context.chat = [
    { mes_id: 0, name: '旁白', mes: '车站在雨里亮着灯。' },
    { mes_id: 1, is_user: true, name: 'User', mes: '等等。' },
];
await interceptor(context.chat.map(row => ({ ...row })), 8192, () => {}, 'normal');
assert.match(prompts.get('epistemic_graph_rag_build') || '', /story-body filter is INVALID/);
assert.equal(sandbox.extractQueryFloorText(context.chat[0], settings['st-epistemic-graph-rag']).status, 'invalid_rule_fallback');

console.log('[PASS] verify_realtime_story_scope: hospital/dock/station body range, live build scope, filtered next-turn query, panel parity, and invalid-rule fallback');
