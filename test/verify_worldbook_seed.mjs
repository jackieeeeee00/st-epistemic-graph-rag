import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { buildBackendBackupEnvelope } from '../backend_sync.js';
import { listWorldbookSeedEntries, previewWorldbookSeed, importWorldbookSeed } from '../worldbook_seed.js';

const books = {
    初始: {entries: {0: {uid: 0, comment: '旧伤', content: '阿岚开场前左腿受伤。只有医生看过病历。'},
        2: {uid: 2, content: '若夜间进入档案室，则遇见院长。'}, 3: {disable: true, content: '废案'}}},
    秘密: {entries: {0: {content: '院长拥有钥匙。'}}},
};
const reads = [];
const ctx = {characterId: 0, characters: [{avatar: '医生.旧版.png', data: {extensions: {world: '初始'}}}],
    chatMetadata: {world_info: '聊天总结'}, loadWorldInfo: async name => {reads.push(name); return books[name];}};
const entries = await listWorldbookSeedEntries(ctx, [{name: '医生.旧版', extraBooks: ['秘密', '初始']},
    {name: '他人', extraBooks: ['无关书']}]);
assert.deepEqual(reads, ['初始', '秘密']);
assert.deepEqual(entries.map(e => [e.book,e.uid]), [['初始','0'],['初始','2'],['秘密','0']]);

const graph = new LongTermEpistemicGraph();
graph.registerNpc('阿岚');
graph.registerNpc('医生');
graph.registerNpc('旁观者');
graph.ensureBaselineTimeAnchor([]);
await graph.ingestEvent({event: {id: 'new', messageId: 80, timestamp: '第5天', participants: ['阿岚']},
    facts: [{id: 'recovered', content: '阿岚恢复跑步', entities: ['阿岚']}],
    epistemicGrants: [{npcId: '阿岚', factId: 'recovered', sourceType: 'ACTOR'}]});
const oldTime = structuredClone(graph.timeAnchor);
const options = {kind: 'fact', excerpt: '阿岚开场前左腿受伤。', subject: '阿岚', knowers: ['医生'], storyTime: '第1天'};
assert.throws(() => previewWorldbookSeed(entries[1], {...options, kind: 'condition'}), /触发条件/);
assert.throws(() => previewWorldbookSeed(entries[0], {...options, excerpt: '已经痊愈'}), /连续原文/);
const preview = previewWorldbookSeed(entries[0], options);
assert.equal(graph.events.size, 1);
const first = await importWorldbookSeed(graph, preview);
assert.ok(first.imported);
assert.equal((await importWorldbookSeed(graph, preview)).imported, false);
assert.deepEqual(graph.timeAnchor, oldTime);
assert.equal(graph.facts.get('recovered').supersededBy, null);
assert.equal(graph.facts.get(first.factId).messageId, -1);
assert.equal(graph.knowledgeEdges.get('医生').get(first.factId).sourceType, 'WORLD_BOOK');
assert.ok(!graph.knowledgeEdges.get('阿岚').has(first.factId));
assert.equal(graph.grantKnowledge({npcId:'旁观者', factId:first.factId, sourceType:'WORLD_BOOK', learnedAtMsg:-1}), false);
const known = await graph.retrieveContextForNpc({npcId:'医生', queryText:'伤', currentMsgId:81});
const prompt = graph.buildEpistemicPrompt({npcId:'医生', ...known});
assert.match(prompt, /当前状态须有后续证据/);
assert.doesNotMatch(prompt, /第-1楼|亲眼目击/);
const scene = await graph.buildSceneEpistemicPrompt(['医生', '旁观者'], 81, '左腿受伤');
const privateMemory = scene.match(/<private_memory of="医生">([\s\S]*?)<\/private_memory>/);
assert.ok(privateMemory);
assert.match(privateMemory[1], /当前状态须有后续证据/);
assert.doesNotMatch(scene.replace(privateMemory[0], ''), /阿岚开场前左腿受伤/);
const authorOnly = await importWorldbookSeed(graph, previewWorldbookSeed(entries[2], {...options,
    subject: '', knowers: [], excerpt: entries[2].content}));
assert.ok([...graph.knowledgeEdges.values()].every(edges => !edges.has(authorOnly.factId)));
assert.ok(!graph.messagePresence.has(-1));
assert.ok(!graph.coveredFloors.has(-1));
const saved = buildBackendBackupEnvelope(graph.serialize()).envelope.graph;
const loaded = new LongTermEpistemicGraph();
loaded.deserialize(JSON.parse(JSON.stringify(saved)));
assert.deepEqual(loaded.timeAnchor, oldTime);
loaded.rollbackFloor(0);
loaded.shiftFloorsAfterDelete(0);
loaded.truncateFromFloor(0);
assert.deepEqual(loaded.events.get(first.eventId).worldbookSeed, {
    book: '初始', uid: '0', title: '旧伤', knowers: ['医生'], subject: '阿岚',
});
assert.equal((await importWorldbookSeed(loaded, preview)).imported, false);
assert.ok(loaded.knowledgeEdges.get('医生').has(first.factId));
loaded.archiveNpc('医生');
const copy = new LongTermEpistemicGraph();
await importGraphJson(exportGraphJson(loaded), copy);
assert.ok(copy.isNpcArchived('医生'));
assert.ok(copy.knowledgeEdges.get('医生').has(first.factId));
assert.deepEqual(copy.events.get(first.eventId).worldbookSeed, loaded.events.get(first.eventId).worldbookSeed);
console.log('[PASS] 角色世界书绑定、逐条确认、开局时间、知情边界、旧档与持久化');
import { exportGraphJson, importGraphJson } from '../graph_io.js';
