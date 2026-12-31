import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';

// ============================================================================
// 场景 1 (P1-3): 主角归一化、复读剪枝保护手改锁、多键 relationOverrides 合并、clear 联动清理
// ============================================================================
{
    const graph = new LongTermEpistemicGraph();
    graph.registerNpc('Alice', 'Alice');

    // 第 1~4 楼建立基础状态
    await graph.ingestEvent({
        event: { id: 'ev1', messageId: 1, location: '大厅', participants: ['Alice'], summary: '初遇' },
        statusDelta: {
            '__USER__': { location: '大厅', state: '站立', mood: '平静' },
            'Alice': { location: '大厅', state: '喝茶', mood: '温和' }
        },
        relationDelta: [
            { from: '__USER__', to: 'Alice', label: '初识' }
        ]
    }, { protagonistName: '林栖' });

    // 第 5 楼：玩家在 UI 对主角 '__USER__' 手改状态 mood='警觉' 与关系 '__USER__' -> 'Alice': '暗中试探'
    const stRes = graph.setManualStatusOverride('__USER__', 'mood', '警觉', 5);
    assert.equal(stRes.ok, true);
    const relRes = graph.upsertManualRelation('__USER__', 'Alice', '暗中试探', 5);
    assert.equal(relRes.ok, true);

    const snap5 = graph.getEffectiveStatusSnapshot({ upToFloor: 5, protagonistName: '林栖' });
    assert.equal(snap5.protagonist?.mood, '警觉');
    assert.ok(snap5.protagonist?.overriddenFields?.includes('mood'));
    assert.equal(snap5.relations.find(r => r.from === '__USER__' && r.to === 'Alice')?.label, '暗中试探');

    // 第 6 楼：模型以主角真名 '林栖' 回显未变的状态和关系，且 participants 含 '众人'
    await graph.ingestEvent({
        event: { id: 'ev6', messageId: 6, location: '大厅', participants: ['众人'], summary: '继续交谈' },
        status: {
            '林栖': { location: '大厅', state: '站立', mood: '警觉' },
            'Alice': { location: '大厅', state: '喝茶', mood: '温和' }
        },
        relations: [
            { from: '林栖', to: 'Alice', label: '暗中试探' }
        ]
    }, { protagonistName: '林栖' });

    assert.equal(graph.npcs.has('林栖'), false, '主角真名绝不能被写入 graph.npcs');
    const ev6 = graph.events.get('ev6');
    assert.equal(ev6.statusDelta?.['__USER__'], undefined, '未变更的主角状态回显应被剪枝，不产生第6楼 statusDelta');
    assert.equal(ev6.statusDelta?.['林栖'], undefined, '主角真名不应出现在 statusDelta');
    assert.equal(
        (ev6.relationDelta || []).some(r => r.from === '__USER__' && r.to === 'Alice'),
        false,
        '未变更的主角关系回显应被剪枝'
    );

    const snap6 = graph.getEffectiveStatusSnapshot({ upToFloor: 6, protagonistName: '林栖' });
    assert.equal(snap6.protagonist?.mood, '警觉');
    assert.ok(snap6.protagonist?.overriddenFields?.includes('mood'), '第6楼回显不能冲掉第5楼的手改锁');

    // 多键 relationOverrides：旧真名键（floor 2）不应复活第 10 楼手删的 '__USER__' -> 'Alice' 关系
    graph.relationOverrides.set('林栖\u0000Alice', {
        from: '林栖',
        to: 'Alice',
        label: '旧日盟友',
        deleted: false,
        floor: 2
    });
    const delRes = graph.deleteManualRelation('__USER__', 'Alice', 10);
    assert.equal(delRes.ok, true);

    const snap10 = graph.getEffectiveStatusSnapshot({ upToFloor: 10, protagonistName: '林栖' });
    assert.equal(
        snap10.relations.some(r => (r.from === '__USER__' || r.from === '林栖') && r.to === 'Alice'),
        false,
        '第 2 楼旧真名 relationOverrides 绝不能复活第 10 楼手删的关系'
    );

    // clearManualStatusOverride / clearManualRelationOverride 联动清理旧真名键
    graph.statusOverrides.set('林栖', { mood: { value: '旧手改', floor: 2 } });
    const clearedStatus = graph.clearManualStatusOverride('__USER__', 'mood', ['林栖']);
    assert.equal(clearedStatus, true);
    assert.equal(graph.statusOverrides.has('林栖'), false, 'clearManualStatusOverride 应同步清理旧真名键');
    assert.equal(graph.statusOverrides.get('__USER__')?.mood, undefined);

    const clearedRel = graph.clearManualRelationOverride('__USER__', 'Alice', ['林栖']);
    assert.equal(clearedRel, true);
    assert.equal(graph.relationOverrides.has('林栖\u0000Alice'), false, 'clearManualRelationOverride 应同步清理旧真名键');
    assert.equal(graph.relationOverrides.has('__USER__\u0000Alice'), false);
}

// ============================================================================
// 场景 2 (P1-5): exportGraphJson -> importGraphJson 全字段无损往返
// ============================================================================
{
    const src = new LongTermEpistemicGraph();
    src.registerNpc('Alice', 'Alice');
    src.registerNpc('Bob', 'Bob');

    // 1) shujukuBaseline
    await src.ingestEvent({
        event: {
            id: 'shujuku:status_baseline',
            messageId: -1,
            shujukuBaseline: true,
            shujukuImport: { source: 'shujuku', version: 1 },
            participants: ['Alice'],
            summary: '数据库状态基线',
            orderIndex: 0
        },
        statusDelta: {
            '__USER__': { location: '王都', state: '旅途疲惫' },
            'Alice': { location: '王都', mood: '谨慎' }
        }
    });

    // 2) acuAiKey (messageId: -1)
    await src.ingestEvent({
        event: {
            id: 'acu_seed_1',
            messageId: -1,
            acuAiKey: 'acu_char_alice',
            protagonistPresent: false,
            participants: ['Alice'],
            summary: 'ACU AI 导入基线',
            orderIndex: 1
        },
        facts: [{
            id: 'f_acu_1',
            content: 'Alice 曾隶属于王室暗部',
            entities: ['Alice'],
            keywords: ['暗部'],
            isSecret: true
        }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_acu_1', sourceType: 'ACTOR' }]
    });

    // 3) baibaiImport: { seed: true } (messageId: -1)
    await src.ingestEvent({
        event: {
            id: 'baibai_seed_1',
            messageId: -1,
            baibaiImport: { seed: true, tag: 'v2' },
            participants: ['Bob'],
            summary: '柏柏导入基线',
            orderIndex: 2
        },
        statusDelta: {
            'Bob': { outfit: '黑风衣' }
        }
    });

    // 4) worldbookSeed + protagonistKnown: true 技能事实
    await src.ingestEvent({
        event: {
            id: 'wb_seed_1',
            messageId: -1,
            worldbookSeed: { knowers: ['Alice'] },
            participants: ['Alice'],
            summary: '世界书技能种子'
        },
        facts: [{
            id: 'f_wb_skill',
            content: '主角掌握了古剑术起手式',
            entities: ['Alice'],
            keywords: ['古剑术'],
            isSecret: false,
            protagonistKnown: true,
            protagonistKnownSource: 'manual'
        }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_wb_skill', sourceType: 'WORLD_BOOK' }]
    });

    // 5) narratorBackground: true 旁白事实
    await src.ingestEvent({
        event: {
            id: 'ev_narr_1',
            messageId: 1,
            narratorBackground: true,
            protagonistPresent: false,
            coveredPairFloors: [1],
            participants: ['Alice'],
            summary: '旁白背景事件'
        },
        facts: [{
            id: 'f_narr_1',
            content: '三年前王都曾发生一场大火',
            entities: ['Alice'],
            keywords: ['大火'],
            isSecret: false,
            narratorBackground: true,
            protagonistKnown: false
        }]
    });

    // 6) protagonistPresent: false 离场秘密 + 普通子事实（用于后续合并 Episode）
    await src.ingestEvent({
        event: {
            id: 'ev_secret_2',
            messageId: 2,
            protagonistPresent: false,
            coveredPairFloors: [2],
            participants: ['Alice', 'Bob'],
            summary: '私下密谈'
        },
        facts: [
            {
                id: 'f_secret_2',
                content: 'Alice 把密信交给 Bob',
                entities: ['Alice', 'Bob'],
                keywords: ['密信'],
                isSecret: true
            },
            {
                id: 'f_child_a',
                content: 'Bob 核对了密信火漆',
                entities: ['Bob'],
                keywords: ['火漆'],
                isSecret: false
            },
            {
                id: 'f_child_b',
                content: 'Alice 嘱咐 Bob 午夜焚毁密信',
                entities: ['Alice', 'Bob'],
                keywords: ['焚毁'],
                isSecret: false
            }
        ],
        epistemicGrants: [
            { npcId: 'Alice', factId: 'f_secret_2', sourceType: 'ACTOR' },
            { npcId: 'Bob', factId: 'f_secret_2', sourceType: 'WITNESS' },
            { npcId: 'Bob', factId: 'f_child_a', sourceType: 'ACTOR' },
            { npcId: 'Alice', factId: 'f_child_b', sourceType: 'ACTOR' },
            { npcId: 'Bob', factId: 'f_child_b', sourceType: 'WITNESS' }
        ]
    });

    // 7) 合并 isEpisode 事实（注意：事件 participants 仅写 Alice，故意不含 Bob，验证导入时 Bob 的 Episode 认知边不被拒收）
    await src.ingestEvent({
        event: {
            id: 'ev_ep_3',
            messageId: 3,
            participants: ['Alice'],
            summary: '归档大事件'
        },
        facts: [{
            id: 'f_ep_1',
            content: '密信交接与销毁约定',
            entities: ['Alice', 'Bob'],
            keywords: ['密信', '约定'],
            isSecret: true,
            isEpisode: true,
            childFactIds: ['f_child_a', 'f_child_b'],
            floorRange: [2, 2],
            timeRangeLabel: '第1天·夜',
            createdAtMsgId: 3
        }],
        epistemicGrants: [
            { npcId: 'Alice', factId: 'f_ep_1', sourceType: 'ACTOR' }
        ]
    }, { allowConsolidationFields: true });
    // 手动补一条 Bob 对 Episode 的认知边（模拟合并后继承自子事实的认知边）
    src.knowledgeEdges.get('Bob').set('f_ep_1', {
        factId: 'f_ep_1',
        sourceType: 'WITNESS',
        sourceNpc: null,
        learnedAtMsg: 3,
        confidence: 1.0,
        distortedContent: null
    });

    // 8) 设置 timeAnchor、自定义/空 messagePresence 与归档 Bob
    src.timeAnchor = {
        baseLabel: '第1天·清晨',
        baseFloor: 0,
        currentLabel: '第2天·黄昏',
        currentFloor: 3,
        autoCreated: false
    };
    src.messagePresence.set(3, new Set(['Alice']));
    src.messagePresence.set(4, new Set()); // 手动设定的空在场记录
    src.archiveNpc('Bob');

    const jsonText = exportGraphJson(src);
    const dst = new LongTermEpistemicGraph();
    const res = await importGraphJson(jsonText, dst);

    assert.equal(res.warnings.length, 0, `导入不应产生警告: ${JSON.stringify(res.warnings)}`);

    // 断言 5 级基线字段无损
    const dstShujuku = dst.events.get('shujuku:status_baseline');
    assert.equal(dstShujuku?.shujukuBaseline, true);
    assert.deepEqual(dstShujuku?.shujukuImport, { source: 'shujuku', version: 1 });
    assert.equal(dstShujuku?.orderIndex, 0);

    const dstAcu = dst.events.get('acu_seed_1');
    assert.equal(dstAcu?.acuAiKey, 'acu_char_alice');
    assert.equal(dstAcu?.protagonistPresent, false);
    assert.equal(dstAcu?.orderIndex, 1);

    const dstBaibai = dst.events.get('baibai_seed_1');
    assert.deepEqual(dstBaibai?.baibaiImport, { seed: true, tag: 'v2' });
    assert.equal(dstBaibai?.orderIndex, 2);

    // 断言旁白记忆与主角知情边界
    const dstNarrEv = dst.events.get('ev_narr_1');
    assert.equal(dstNarrEv?.narratorBackground, true);
    assert.equal(dstNarrEv?.protagonistPresent, false);
    assert.deepEqual(dstNarrEv?.coveredPairFloors, [1]);

    const dstNarrFact = dst.facts.get('f_narr_1');
    assert.equal(dstNarrFact?.narratorBackground, true);
    assert.equal(dstNarrFact?.protagonistKnown, false);

    const dstWbSkill = dst.facts.get('f_wb_skill');
    assert.equal(dstWbSkill?.protagonistKnown, true, 'worldbookSeed 下显式 protagonistKnown: true 必须保留');
    assert.equal(dstWbSkill?.protagonistKnownSource, 'manual');

    // 断言 timeAnchor 与 messagePresence（含空记录）
    assert.deepEqual(dst.timeAnchor, {
        baseLabel: '第1天·清晨',
        baseFloor: 0,
        currentLabel: '第2天·黄昏',
        currentFloor: 3,
        autoCreated: false
    });
    assert.deepEqual([...(dst.messagePresence.get(3) || [])], ['Alice']);
    assert.equal(dst.messagePresence.has(4), true, '手动设定的空 messagePresence 楼层 4 必须保留');
    assert.equal(dst.messagePresence.get(4).size, 0);

    // 断言 isEpisode 事实及其认知边（含归档角色 Bob）
    const dstEp = dst.facts.get('f_ep_1');
    assert.equal(dstEp?.isEpisode, true);
    assert.deepEqual(dstEp?.childFactIds, ['f_child_a', 'f_child_b']);
    assert.deepEqual(dstEp?.floorRange, [2, 2]);
    assert.equal(dstEp?.timeRangeLabel, '第1天·夜');
    assert.equal(dstEp?.createdAtMsgId, 3);
    assert.equal(dst.facts.get('f_child_a')?.consolidatedInto, 'f_ep_1');
    assert.equal(dst.knowledgeEdges.get('Alice')?.has('f_ep_1'), true);
    assert.equal(dst.knowledgeEdges.get('Bob')?.has('f_ep_1'), true, 'isEpisode 归档角色 Bob 的认知边必须无损恢复');
    assert.equal(dst.isNpcArchived('Bob'), true, 'Bob 归档状态必须保持');
}

console.log('✅ verify_audit_batch2_core.mjs all passed');
