import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

console.log('=== Running Narrator Background Verification Tests ===');

// Test 1: listNarratorCandidates & setNarratorBackground basic functionality
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    g.ensureNpc('乙', '乙');

    await g.ingestEvent({
        event: { id: 'evt_1', messageId: 0, timestamp: '第1楼', participants: ['甲'] },
        facts: [
            { id: 'f1', content: '黑森林古堡在三年前被大火焚毁', entities: ['古堡'], keywords: ['古堡', '大火'] },
            { id: 'f2', content: '甲在暗道里捡到了地下室钥匙', entities: ['甲', '钥匙'], keywords: ['钥匙'] },
            { id: 'f3', content: '古堡地下室藏有一封封印的书信', entities: ['书信'], keywords: ['书信'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'f2', sourceType: 'ACTOR' }
        ]
    });

    // 1.1 Verify listNarratorCandidates initial state
    const candidates = g.listNarratorCandidates();
    assert.equal(candidates.length, 2, 'Should return 2 candidate facts (f1, f3)');
    const ids = candidates.map(c => c.id).sort();
    assert.deepEqual(ids, ['f1', 'f3'], 'f2 has knowledge edge so it must be excluded');

    const f1Item = candidates.find(c => c.id === 'f1');
    assert.equal(f1Item.content, '黑森林古堡在三年前被大火焚毁');
    assert.equal(f1Item.isSecret, false);
    assert.equal(f1Item.enabled, false);

    const f3Item = candidates.find(c => c.id === 'f3');
    assert.equal(f3Item.isSecret, true);
    assert.equal(f3Item.enabled, false);

    // 1.2 setNarratorBackground on 0-edge fact (f1) -> success
    const res1 = g.setNarratorBackground('f1', true);
    assert.equal(res1, true);

    const candidates2 = g.listNarratorCandidates();
    const f1Updated = candidates2.find(c => c.id === 'f1');
    assert.equal(f1Updated.enabled, true);

    // 1.3 setNarratorBackground on fact with knowledge edge (f2) -> throw Error
    assert.throws(() => {
        g.setNarratorBackground('f2', true);
    }, /已存在角色知情边/, 'Enabling narrator background on fact with edges should throw');

    // 1.4 setNarratorBackground on non-existent fact -> throw Error
    assert.throws(() => {
        g.setNarratorBackground('non_existent', true);
    }, /未找到事实/, 'Setting background on invalid fact should throw');

    // 1.5 Disable narrator background on f1
    const resDisable = g.setNarratorBackground('f1', false);
    assert.equal(resDisable, false);
    assert.equal(g.listNarratorCandidates().find(c => c.id === 'f1').enabled, false);
}

// Test 2: Archived NPC knowledge edges still exclude facts from candidates unless marked
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    await g.ingestEvent({
        event: { id: 'evt_arch', messageId: 1, timestamp: '第2楼', participants: ['甲'] },
        facts: [
            { id: 'f_arch', content: '甲的真实身份是北境守卫队长', entities: ['甲'], keywords: ['北境'] }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'f_arch', sourceType: 'ACTOR' }
        ]
    });

    // Archive 甲
    g.archiveNpc('甲');

    // Should still be excluded because 甲 holds a knowledge edge for f_arch
    const candidates = g.listNarratorCandidates();
    assert.ok(!candidates.some(c => c.id === 'f_arch'), 'Archived NPC knowledge edges should count, excluding fact');
}

// Test 3: Serialization & Deserialization
{
    const g = new LongTermEpistemicGraph(null);
    await g.ingestEvent({
        event: { id: 'evt_ser', messageId: 0, timestamp: '第1楼', participants: [] },
        facts: [
            { id: 'f_ser', content: '帝国历 742 年两界签署停战协议', keywords: ['协议'] }
        ]
    });
    g.setNarratorBackground('f_ser', true);

    const serialized = g.serialize();
    const g2 = new LongTermEpistemicGraph(null);
    g2.deserialize(serialized);

    const candidates = g2.listNarratorCandidates();
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].id, 'f_ser');
    assert.equal(candidates[0].enabled, true);
}

// Test 4: buildSceneEpistemicPrompt Narrator Background inclusion & filtering
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    g.ensureNpc('乙', '乙');

    await g.ingestEvent({
        event: { id: 'evt_scene', messageId: 1, timestamp: '第2楼', participants: ['甲', '乙'] },
        facts: [
            { id: 'fact_shared', content: '甲和乙在月牙湖畔商讨结盟计划', entities: ['甲', '乙', '月牙湖'], keywords: ['月牙湖', '结盟'] },
            { id: 'fact_bg_1', content: '月牙湖湖水蕴含古老的冰系魔法元素', entities: ['月牙湖'], keywords: ['月牙湖', '魔法'] },
            { id: 'fact_bg_2', content: '赤炎神殿在南山顶端高耸入云', entities: ['赤炎神殿'], keywords: ['赤炎神殿'] },
            { id: 'fact_bg_late', content: '月牙湖在第10楼发生大地震导致坍塌', entities: ['月牙湖'], keywords: ['月牙湖', '地震'], messageId: 10 }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'fact_shared', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'fact_shared', sourceType: 'WITNESS' }
        ]
    });

    // Mark background facts
    g.setNarratorBackground('fact_bg_1', true);
    g.setNarratorBackground('fact_bg_2', true);
    g.setNarratorBackground('fact_bg_late', true);

    // 4.1 Query for "月牙湖" at messageId 5
    const prompt1 = await g.buildSceneEpistemicPrompt(['甲', '乙'], 5, '月牙湖 魔法');
    assert.ok(prompt1.includes('<narrator_memory>'), 'Should include narrator_memory block');
    assert.ok(prompt1.includes('月牙湖湖水蕴含古老的冰系魔法元素'), 'Should include matching background fact 1');
    assert.ok(!prompt1.includes('赤炎神殿'), 'Should NOT include unrelated background fact 2');
    assert.ok(!prompt1.includes('大地震导致坍塌'), 'Should NOT include future background fact from messageId 10');

    // 4.2 Verify single-character prompt & retrieval are completely unaffected
    const charPrompt = g.buildEpistemicPrompt({ npcId: '甲', activeFacts: [] });
    assert.ok(!charPrompt.includes('narrator_memory'), 'Single-character prompt must not include narrator memory');

    const ret = await g.retrieveContextForNpc({ npcId: '甲', queryText: '月牙湖', currentMsgId: 5 });
    assert.ok(!ret.activeFacts.some(f => f.factId === 'fact_bg_1'), 'Single-character retrieval must not include narrator background fact');

    // 4.3 Verify no knowledge edges were created by buildSceneEpistemicPrompt
    assert.equal(g.knowledgeEdges.get('甲').has('fact_bg_1'), false, 'No knowledge edge should be created for 甲');
    assert.equal(g.knowledgeEdges.get('乙').has('fact_bg_1'), false, 'No knowledge edge should be created for 乙');
}

// A scene with only a narrator match still needs a prompt, even before any character is registered.
{
    const graph = new LongTermEpistemicGraph(null);
    const text = '雾港的封锁令于周一签发';
    await graph.ingestEvent({
        event: { id: 'evt_port', messageId: 1, participants: [] },
        facts: [{ id: 'f_port', content: text, keywords: ['雾港'], isSecret: true }]
    });
    assert.equal(await graph.buildSceneEpistemicPrompt([], 2, '雾港'), '');
    graph.setNarratorBackground('f_port', true);
    assert.ok((await graph.buildSceneEpistemicPrompt([], 2, '雾港')).includes(text));
    assert.equal(await graph.buildSceneEpistemicPrompt([], 2, '栀子花'), '');
    assert.equal(await graph.buildSceneEpistemicPrompt([], 2, '雾港', { maxPromptChars: 100 }), '');
    graph.ensureNpc('甲', '甲');
    graph.ensureNpc('乙', '乙');
    assert.ok((await graph.buildSceneEpistemicPrompt(['甲', '乙'], 2, '雾港')).includes(text));
    await graph.ingestEvent({ event: { id: 'evt_notice', messageId: 3, participants: ['甲'] }, facts: [] });
    assert.ok(graph.grantKnowledge({ npcId: '甲', factId: 'f_port', sourceType: 'WITNESS', learnedAtMsg: 3, noticedCue: '读到通告日期' }));
    const afterGrant = await graph.buildSceneEpistemicPrompt(['甲', '乙'], 3, '雾港');
    assert.ok(!afterGrant.includes('<narrator_memory>'));
    assert.ok(afterGrant.includes('<private_memory of="甲">'));
    assert.ok(!afterGrant.includes('<private_memory of="乙">'));
    assert.equal(await graph.buildSceneEpistemicPrompt([], 3, '雾港'), '');
    assert.ok((await graph.buildSceneEpistemicPrompt([], 2, '雾港')).includes(text));
    graph.archiveNpc('甲');
    assert.equal(await graph.buildSceneEpistemicPrompt([], 3, '雾港'), '');
    assert.equal(graph.setNarratorBackground('f_port', false), false);
    assert.equal(await graph.buildSceneEpistemicPrompt([], 2, '雾港'), '');
}

console.log('[PASS] verify_narrator_background: All tests passed successfully!');
