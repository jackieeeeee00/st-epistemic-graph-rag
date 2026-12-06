import assert from 'node:assert/strict';
import test from 'node:test';
import { stripEmbeddingsFromSerialized } from '../backend_sync.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

async function seedChatGraph() {
    const graph = new LongTermEpistemicGraph();
    graph.ensureNpc('alice', '爱丽丝', ['小爱']);
    graph.ensureNpc('bob', '鲍勃');
    graph.ensureNpc('carol', '卡罗尔');

    await graph.ingestEvent({
        event: {
            id: 'evt-floor-10',
            messageId: 10,
            timestamp: '第10楼',
            location: '仓库',
            participants: ['alice', 'bob', 'carol']
        },
        facts: [
            {
                id: 'fact-key',
                content: '爱丽丝把青铜钥匙藏在仓库第三排木箱下。',
                entities: ['爱丽丝', '仓库', '青铜钥匙', '木箱'],
                keywords: ['青铜钥匙', '木箱', '钥匙']
            },
            {
                id: 'fact-walk',
                content: '鲍勃和卡罗尔下午一起巡查过仓库。',
                entities: ['鲍勃', '卡罗尔', '仓库'],
                keywords: ['巡查', '仓库']
            }
        ],
        epistemicGrants: [
            { npcId: 'alice', factId: 'fact-key', sourceType: 'ACTOR' },
            { npcId: 'bob', factId: 'fact-key', sourceType: 'WITNESS' },
            { npcId: 'bob', factId: 'fact-walk', sourceType: 'ACTOR' },
            { npcId: 'carol', factId: 'fact-walk', sourceType: 'ACTOR' }
        ]
    });

    return graph;
}

test('归档只写入稳定 ID，恢复沿用同一 ID', async () => {
    const graph = await seedChatGraph();

    assert.equal(graph.isNpcArchived('alice'), false);
    assert.equal(graph.archiveNpc('小爱'), 'alice');
    assert.equal(graph.isNpcArchived('alice'), true);
    assert.equal(graph.isNpcArchived('爱丽丝'), true);
    assert.deepEqual([...graph.archivedNpcs], ['alice']);
    assert.equal(graph.npcs.get('alice').archived, true);

    assert.equal(graph.restoreNpc('爱丽丝'), 'alice');
    assert.equal(graph.isNpcArchived('alice'), false);
    assert.deepEqual([...graph.archivedNpcs], []);
    assert.equal(graph.npcs.get('alice').archived, undefined);
});

test('归档后禁止活跃检索与新增授权，其他角色授权仍可用', async () => {
    const graph = await seedChatGraph();

    const aliceBefore = await graph.retrieveContextForNpc({
        npcId: 'alice',
        queryText: '青铜钥匙藏在哪个木箱下',
        currentMsgId: 20
    });
    assert.ok(aliceBefore.activeFacts.some(f => f.factId === 'fact-key'));

    graph.archiveNpc('alice');

    const aliceAfter = await graph.retrieveContextForNpc({
        npcId: 'alice',
        queryText: '青铜钥匙藏在哪个木箱下',
        currentMsgId: 20
    });
    assert.deepEqual(aliceAfter, { activeFacts: [], historicalFacts: [] });
    assert.equal(graph.buildEpistemicPrompt({ npcId: 'alice', ...aliceAfter }), '');

    const bobAfter = await graph.retrieveContextForNpc({
        npcId: 'bob',
        queryText: '青铜钥匙藏在哪个木箱下',
        currentMsgId: 20
    });
    assert.ok(bobAfter.activeFacts.some(f => f.factId === 'fact-key'), '其他角色授权与共同历史必须保留');

    assert.equal(graph.grantKnowledge({
        npcId: 'alice',
        factId: 'fact-walk',
        sourceType: 'WITNESS',
        learnedAtMsg: 20
    }), false);
    assert.equal(graph.propagateFact({
        fromNpcId: 'bob',
        toNpcId: 'alice',
        factId: 'fact-key',
        learnedAtMsg: 20
    }), false);
    assert.equal(graph.knowledgeEdges.get('alice').has('fact-walk'), false);
    assert.equal(graph.knowledgeEdges.get('alice').has('fact-key'), true, '归档不删除既有知识边');

    const scenePrompt = await graph.buildSceneEpistemicPrompt(
        ['alice', 'bob'],
        20,
        '青铜钥匙藏在哪个木箱下'
    );
    assert.match(scenePrompt, /scene_npcs="bob"/);
    assert.doesNotMatch(scenePrompt, /scene_npcs="[^"]*alice/);
});

test('重播与再次登记不会解除归档，也不会给归档角色补授权', async () => {
    const graph = await seedChatGraph();
    graph.archiveNpc('alice');

    graph.ensureNpc('alice', '爱丽丝');
    graph.registerNpc('alice', '爱丽丝', ['小爱']);
    assert.equal(graph.isNpcArchived('alice'), true);

    await graph.ingestEvent({
        event: {
            id: 'evt-replay',
            messageId: 11,
            timestamp: '第11楼',
            participants: ['alice', 'bob']
        },
        facts: [
            {
                id: 'fact-replay',
                content: '爱丽丝在第11楼重新打开了仓库门。',
                entities: ['爱丽丝', '仓库'],
                keywords: ['仓库', '门']
            }
        ],
        epistemicGrants: [
            { npcId: 'alice', factId: 'fact-replay', sourceType: 'ACTOR' },
            { npcId: 'bob', factId: 'fact-replay', sourceType: 'WITNESS' }
        ]
    });

    assert.equal(graph.isNpcArchived('alice'), true);
    assert.equal(graph.knowledgeEdges.get('alice').has('fact-replay'), false);
    assert.equal(graph.knowledgeEdges.get('bob').has('fact-replay'), true);

    const res = await graph.retrieveContextForNpc({
        npcId: 'alice',
        queryText: '仓库门',
        currentMsgId: 12
    });
    assert.deepEqual(res, { activeFacts: [], historicalFacts: [] });
});

test('分支回滚与快照恢复不会复活归档角色', async () => {
    const graph = await seedChatGraph();
    graph.archiveNpc('alice');

    assert.equal(graph.switchSwipeBranch(10, '0', '1'), false);
    assert.equal(graph.isNpcArchived('alice'), true);

    assert.equal(graph.switchSwipeBranch(10, '1', '0'), true);
    assert.equal(graph.isNpcArchived('alice'), true);
    assert.equal(graph.knowledgeEdges.get('alice').has('fact-key'), true, '分支快照恢复历史边但不解除归档');

    const res = await graph.retrieveContextForNpc({
        npcId: 'alice',
        queryText: '青铜钥匙',
        currentMsgId: 20
    });
    assert.deepEqual(res, { activeFacts: [], historicalFacts: [] });
});

test('序列化/反序列化保留归档状态，旧备份缺少字段仍可加载', async () => {
    const graph = await seedChatGraph();
    graph.archiveNpc('alice');

    const data = graph.serialize();
    assert.deepEqual(data.archivedNpcs, ['alice']);

    const restored = new LongTermEpistemicGraph();
    restored.deserialize(data);
    assert.equal(restored.isNpcArchived('alice'), true);
    assert.equal(restored.restoreNpc('爱丽丝'), 'alice');
    assert.equal(restored.isNpcArchived('alice'), false);

    const res = await restored.retrieveContextForNpc({
        npcId: 'alice',
        queryText: '青铜钥匙',
        currentMsgId: 20
    });
    assert.ok(res.activeFacts.some(f => f.factId === 'fact-key'));

    const legacy = graph.serialize();
    delete legacy.archivedNpcs;
    for (const [, npc] of legacy.npcs) delete npc.archived;
    const legacyGraph = new LongTermEpistemicGraph();
    assert.doesNotThrow(() => legacyGraph.deserialize(legacy));
    assert.equal(legacyGraph.archivedNpcs.size, 0);
    assert.equal(legacyGraph.isNpcArchived('alice'), false);
});

test('归档按聊天隔离，不会污染其他聊天图', async () => {
    const chatA = await seedChatGraph();
    const chatB = await seedChatGraph();

    chatA.archiveNpc('alice');
    assert.equal(chatA.isNpcArchived('alice'), true);
    assert.equal(chatB.isNpcArchived('alice'), false);

    const res = await chatB.retrieveContextForNpc({
        npcId: 'alice',
        queryText: '青铜钥匙',
        currentMsgId: 20
    });
    assert.ok(res.activeFacts.some(f => f.factId === 'fact-key'));
});

test('从聊天的轻量备份恢复后沿用相同的背景角色标记', async () => {
    const graph = await seedChatGraph();
    graph.archiveNpc('小爱');
    const backup = stripEmbeddingsFromSerialized(graph.serialize());
    assert.deepEqual(backup.archivedNpcs, ['alice']);
    const restored = new LongTermEpistemicGraph();
    restored.deserialize(JSON.parse(JSON.stringify(backup)));
    assert.equal(restored.restoreNpc('小爱'), 'alice');
});
