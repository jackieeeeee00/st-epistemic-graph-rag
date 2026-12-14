import assert from 'node:assert/strict';
import { LongTermEpistemicGraph, STATUS_FIELDS } from '../long_term_graph_rag.js';
import { stripEmbeddingsFromSerialized } from '../backend_sync.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';

console.log('=== 验证 Stage 2: 状态栏事件溯源派生、楼层覆写水位线与原子记忆/转跳词编辑 ===');

// ---------------------------------------------------------------------------
// 1. 旧档零新字段派生 + 纯回填 backfill 事件（messagePresence 为空）的地点/在场角色兜底
// ---------------------------------------------------------------------------
{
    const legacyGraph = new LongTermEpistemicGraph();
    legacyGraph.registerNpc('Alice', '爱丽丝', ['小爱']);
    legacyGraph.registerNpc('Bob', '鲍勃', []);
    legacyGraph.registerNpc('GhostBg', '路人甲', []);
    legacyGraph.archiveNpc('GhostBg');

    // worldbookSeed (messageId = -1) 不应污染当前地点与在场角色
    await legacyGraph.ingestEvent({
        event: {
            id: 'ev_wb',
            messageId: -1,
            timestamp: '第0天 00:00',
            location: '世界书序章圣殿',
            participants: ['Alice', 'Bob'],
            worldbookSeed: { subject: 'Alice', knowers: ['Alice', 'Bob'] },
            summary: '开局设定'
        },
        facts: [
            {
                id: 'f_wb_core',
                content: '爱丽丝持有星辰徽章。',
                entities: ['Alice', '星辰徽章'],
                keywords: ['徽章'],
                isCore: true
            }
        ],
        epistemicGrants: [
            { npcId: 'Alice', factId: 'f_wb_core', sourceType: 'WORLD_BOOK', learnedAtMsg: -1 }
        ]
    });

    // 纯回填事件（backfill: true -> messagePresence 为空）
    await legacyGraph.ingestEvent({
        event: {
            id: 'ev_bf_1',
            messageId: 2,
            timestamp: '第1天 09:00',
            location: '钟楼广场',
            participants: ['Alice'],
            backfill: { refs: [[2, 's2']] }
        },
        facts: [
            {
                id: 'f_bf_1',
                content: '爱丽丝在钟楼广场等待信使。',
                entities: ['Alice'],
                keywords: ['钟楼'],
                isCore: true
            }
        ],
        epistemicGrants: [
            { npcId: 'Alice', factId: 'f_bf_1', sourceType: 'ACTOR', learnedAtMsg: 2 }
        ]
    });

    await legacyGraph.ingestEvent({
        event: {
            id: 'ev_bf_2',
            messageId: 5,
            timestamp: '第1天 14:30',
            location: '', // 第5楼无新地点，应回退继承第2楼"钟楼广场"
            participants: ['小爱', 'Bob', 'GhostBg'],
            backfill: { refs: [[5, 's5']] }
        },
        facts: []
    });

    legacyGraph.messagePresence.clear();
    assert.equal(legacyGraph.messagePresence.size, 0, '纯回填档 messagePresence 应为空');

    const snap = legacyGraph.getEffectiveStatusSnapshot();
    assert.equal(snap.maxFloor, 5);
    assert.equal(snap.location, '钟楼广场', '应按非 worldbookSeed 事件降序回退最近非空地点');
    assert.equal(snap.storyTime, '第1天 14:30');
    assert.deepEqual(snap.presentNpcIds, ['Alice', 'Bob'], '应从最新非空回填事件 participants 回退在场角色并排除归档角色');
    assert.equal(snap.npcs.length, 2);
    assert.equal(snap.npcs[0].id, 'Alice');
    assert.equal(snap.npcs[0].isPresent, true);
    assert.equal(snap.npcs[0].lastSeenFloor, 5);
    assert.equal(snap.npcs[0].coreFacts.length, 2);
    assert.deepEqual(snap.relations, []);
    console.log('[PASS] 1. 旧档零新字段派生 + 纯回填 backfill 事件兜底');
}

// ---------------------------------------------------------------------------
// 2. 多楼 statusDelta/relationDelta 折叠、相同值防复读剪枝、60 字截断、""/null 清空、卡名过滤与自环剔除
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('Alice', '爱丽丝', ['小爱']);
    g.registerNpc('Bob', '鲍勃', ['老鲍']);
    const longText = '超长状态描述'.repeat(15); // 90 chars > 60
    const isFilteredCardTitle = (name) => name === '多重次元剧场' || name === '旁白系统卡';

    await g.ingestEvent({
        event: {
            id: 'ev_1',
            messageId: 1,
            timestamp: '第1天 10:00',
            location: '图书馆',
            participants: ['Alice', 'Bob']
        },
        statusDelta: {
            '小爱': {
                location: '图书馆二楼',
                state: '翻阅古籍',
                mood: '专注',
                outfit: '深蓝学者长袍',
                goal: longText
            },
            '多重次元剧场': {
                location: '虚空',
                state: '不应入库'
            }
        },
        relationDelta: [
            { from: '小爱', to: '老鲍', label: '搭档调查' },
            { from: '小爱', to: 'Alice', label: '自环应当被剔除' },
            { from: '多重次元剧场', to: 'Alice', label: '卡名关系应当被剔除' }
        ]
    }, { isFilteredCardTitle });

    const ev1 = g.events.get('ev_1');
    assert.ok(ev1.statusDelta?.Alice, '别名小爱应归一化到 Alice');
    assert.equal(ev1.statusDelta['多重次元剧场'], undefined, '卡名应被过滤');
    assert.equal(ev1.statusDelta.Alice.goal.length, 60, '超过 60 字的状态字段应截断到 60 字');
    assert.deepEqual(ev1.relationDelta, [{ from: 'Alice', to: 'Bob', label: '搭档调查' }], '自环与卡名关系应被剔除');

    // 第 2 楼：模型复读了完全相同的 mood='专注' 与 relation label='搭档调查'，同时修改了 state 并清空了 outfit
    await g.ingestEvent({
        event: {
            id: 'ev_2',
            messageId: 2,
            timestamp: '第1天 11:00',
            location: '图书馆地下室',
            participants: ['Alice', 'Bob']
        },
        status: [
            {
                npc: 'Alice',
                mood: '专注',       // 与第1楼一致，应被防复读剪枝
                state: '发现暗门',   // 新值，保留
                outfit: null        // 显式清空为 ""
            },
            {
                npc: 'Bob',
                mood: '警惕',
                location: '地下室入口'
            }
        ],
        relations: [
            { from: 'Alice', to: 'Bob', label: '搭档调查' }, // 与第1楼一致，应被剪枝
            { from: 'Bob', to: 'Alice', label: '暗中保护' }
        ]
    }, { isFilteredCardTitle });

    const ev2 = g.events.get('ev_2');
    assert.equal(ev2.statusDelta.Alice.mood, undefined, '与前序状态相同的字段应被防复读剪枝');
    assert.equal(ev2.statusDelta.Alice.state, '发现暗门');
    assert.equal(ev2.statusDelta.Alice.outfit, '', 'null 应转换并记录为空串显式清空增量');
    assert.deepEqual(ev2.relationDelta, [{ from: 'Bob', to: 'Alice', label: '暗中保护' }], '未变化的关系应被防复读剪枝');

    const snap2 = g.getEffectiveStatusSnapshot();
    const alice2 = snap2.npcs.find(n => n.id === 'Alice');
    assert.equal(alice2.location, '图书馆二楼', '未变更字段沿用第1楼');
    assert.equal(alice2.mood, '专注', '被剪枝的相同字段在折叠后仍保持原值');
    assert.equal(alice2.state, '发现暗门');
    assert.equal(alice2.outfit, '', '显式清空后状态应为空串');
    assert.equal(snap2.relations.length, 2);

    // 第 3 楼：显式清空 Alice -> Bob 的关系
    await g.ingestEvent({
        event: { id: 'ev_3', messageId: 3, location: '图书馆地下室', participants: ['Alice', 'Bob'] },
        relationDelta: [{ from: 'Alice', to: 'Bob', label: '' }]
    });
    const snap3 = g.getEffectiveStatusSnapshot();
    assert.deepEqual(
        snap3.relations.map(r => `${r.from}->${r.to}:${r.label}`),
        ['Bob->Alice:暗中保护'],
        '空串 relationDelta 应从有效关系快照中移除该边'
    );
    console.log('[PASS] 2. 多楼 statusDelta/relationDelta 折叠、防复读剪枝、60 字截断、显式清空与自环/卡名过滤');
}

// ---------------------------------------------------------------------------
// 3. rollbackFloor、switchSwipeBranch、shiftFloorsAfterDelete、truncateFromFloor 状态与手工覆写回滚
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('Alice', '爱丽丝', []);
    g.registerNpc('Bob', '鲍勃', []);

    await g.ingestEvent({
        event: { id: 'ev_1', messageId: 1, location: '营地', participants: ['Alice', 'Bob'] },
        statusDelta: { Alice: { mood: '平静', state: '休息' } },
        relationDelta: [{ from: 'Alice', to: 'Bob', label: '同伴' }]
    });
    await g.ingestEvent({
        event: { id: 'ev_2_s0', messageId: 2, location: '森林', participants: ['Alice', 'Bob'] },
        statusDelta: { Alice: { mood: '紧张', state: '潜行' } },
        relationDelta: [{ from: 'Alice', to: 'Bob', label: '互相掩护' }]
    });

    // switchSwipeBranch: 从 swipe 0 切换到 swipe 1
    g.switchSwipeBranch(2, 0, 1);
    let snap = g.getEffectiveStatusSnapshot();
    assert.equal(snap.npcs.find(n => n.id === 'Alice').mood, '平静', '切到空白 swipe 1 后第2楼状态回滚到第1楼');

    // 在 swipe 1 录入另一条分支状态
    await g.ingestEvent({
        event: { id: 'ev_2_s1', messageId: 2, location: '河畔', participants: ['Alice'] },
        statusDelta: { Alice: { mood: '愉悦', state: '钓鱼' } },
        relationDelta: [{ from: 'Alice', to: 'Bob', label: '暂时分头行动' }]
    });
    snap = g.getEffectiveStatusSnapshot();
    assert.equal(snap.npcs.find(n => n.id === 'Alice').mood, '愉悦');
    assert.equal(snap.relations[0].label, '暂时分头行动');

    // 切回 swipe 0，验证快照中的 statusDelta 与 relationDelta 完整恢复
    const restored = g.switchSwipeBranch(2, 1, 0);
    assert.equal(restored, true);
    snap = g.getEffectiveStatusSnapshot();
    assert.equal(snap.npcs.find(n => n.id === 'Alice').mood, '紧张');
    assert.equal(snap.npcs.find(n => n.id === 'Alice').state, '潜行');
    assert.equal(snap.relations[0].label, '互相掩护');

    // rollbackFloor(2)
    g.rollbackFloor(2);
    snap = g.getEffectiveStatusSnapshot();
    assert.equal(snap.npcs.find(n => n.id === 'Alice').mood, '平静');
    assert.equal(snap.relations[0].label, '同伴');

    // 重新录入第 2、3 楼并测试 shiftFloorsAfterDelete
    await g.ingestEvent({
        event: { id: 'ev_2', messageId: 2, location: '山道', participants: ['Alice'] },
        statusDelta: { Alice: { mood: '警惕' } }
    });
    await g.ingestEvent({
        event: { id: 'ev_3', messageId: 3, location: '山顶', participants: ['Alice'] },
        statusDelta: { Alice: { state: '瞭望' } }
    });
    g.setManualStatusOverride('Alice', 'outfit', '风衣', 2);
    g.setManualStatusOverride('Alice', 'goal', '寻找信号塔', 3);

    // 删除第 2 楼：第 2 楼事件与覆写应被移除，第 3 楼事件与覆写应下移到第 2 楼
    g.shiftFloorsAfterDelete(2);
    assert.equal(g.statusOverrides.get('Alice')?.outfit, undefined, '被删楼层上的手工覆写应清除');
    assert.equal(g.statusOverrides.get('Alice')?.goal?.floor, 2, '后续楼层的手工覆写水位线应随删楼减 1');
    snap = g.getEffectiveStatusSnapshot();
    const aliceAfterShift = snap.npcs.find(n => n.id === 'Alice');
    assert.equal(aliceAfterShift.mood, '平静', '第2楼被删后 mood 回退到第1楼');
    assert.equal(aliceAfterShift.state, '瞭望', '原第3楼事件下移到第2楼后依然生效');
    assert.equal(aliceAfterShift.goal, '寻找信号塔');
    console.log('[PASS] 3. rollbackFloor、switchSwipeBranch、shiftFloorsAfterDelete 状态与手工覆写回滚');
}

// ---------------------------------------------------------------------------
// 4. 楼层水位线手工覆写（第 3 楼手改生效，第 4 楼新剧情自动演进覆盖，truncateFromFloor(3) 清理覆写）
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('Alice', '爱丽丝', []);

    await g.ingestEvent({
        event: { id: 'ev_1', messageId: 1, location: '教室', participants: ['Alice'] },
        statusDelta: { Alice: { mood: '困倦', outfit: '校服', goal: '复习考试' } }
    });
    await g.ingestEvent({
        event: { id: 'ev_3', messageId: 3, location: '天台', participants: ['Alice'] },
        statusDelta: { Alice: { location: '天台', mood: '忧郁' } }
    });

    // 在第 3 楼手工覆写 mood 与 outfit（不传 floor 时默认取当前最大事件楼层 3）
    const ovRes = g.setManualStatusOverride('Alice', 'mood', '释然');
    assert.equal(ovRes.ok, true);
    assert.equal(ovRes.floor, 3);
    g.setManualStatusOverride('Alice', 'outfit', '便服外套', 3);

    let snap3 = g.getEffectiveStatusSnapshot();
    let alice3 = snap3.npcs.find(n => n.id === 'Alice');
    assert.equal(alice3.mood, '释然', '第3楼手工覆写应覆盖第3楼事件同字段');
    assert.equal(alice3.outfit, '便服外套');
    assert.deepEqual(alice3.overriddenFields, ['mood', 'outfit']);

    // 第 4 楼新剧情推进：Alice 的 mood 自动演进为"振奋"，但 outfit 未变
    await g.ingestEvent({
        event: { id: 'ev_4', messageId: 4, location: '操场', participants: ['Alice'] },
        statusDelta: { Alice: { mood: '振奋' } }
    });

    const snap4 = g.getEffectiveStatusSnapshot();
    const alice4 = snap4.npcs.find(n => n.id === 'Alice');
    assert.equal(alice4.mood, '振奋', '第4楼新事件应自动覆盖第3楼的手工 mood 覆写');
    assert.equal(alice4.outfit, '便服外套', '第4楼未触碰的字段仍保留第3楼手工覆写');
    assert.deepEqual(alice4.overriddenFields, ['outfit']);

    // upToFloor: 3 时，历史快照在第 3 楼仍应看到手工覆写"释然"
    const snapAt3 = g.getEffectiveStatusSnapshot({ upToFloor: 3 });
    assert.equal(snapAt3.npcs.find(n => n.id === 'Alice').mood, '释然');

    // truncateFromFloor(3)：清理 >= 3 楼的所有事件与手工覆写
    g.truncateFromFloor(3);
    assert.equal(g.statusOverrides.has('Alice'), false, 'truncateFromFloor(3) 应清理 floor>=3 的手工覆写');
    const snapAfterTruncate = g.getEffectiveStatusSnapshot();
    const alice1 = snapAfterTruncate.npcs.find(n => n.id === 'Alice');
    assert.equal(alice1.mood, '困倦');
    assert.equal(alice1.outfit, '校服');
    assert.deepEqual(alice1.overriddenFields, []);
    console.log('[PASS] 4. 楼层水位线手工覆写与新剧情自动演进覆盖、truncateFromFloor 清理');
}

// ---------------------------------------------------------------------------
// 5. mergeNpc 同步重映射 statusDelta、relationDelta（剔除自环）与 statusOverrides
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('Shadow', '黑影人', ['神秘客']);
    g.registerNpc('Zero', '零', ['零号']);
    g.registerNpc('Conan', '柯南', []);

    await g.ingestEvent({
        event: { id: 'ev_m1', messageId: 1, location: '巷口', participants: ['Shadow', 'Zero', 'Conan'] },
        statusDelta: {
            Shadow: { mood: '冷酷', outfit: '黑斗篷', goal: '潜入档案室' },
            Zero: { mood: '冷静', state: '待命' }
        },
        relationDelta: [
            { from: 'Shadow', to: 'Zero', label: '伪装身份（合并后变自环应剔除）' },
            { from: 'Shadow', to: 'Conan', label: '试探' },
            { from: 'Conan', to: '神秘客', label: '追踪怀疑' }
        ]
    });

    // 在 swipe 快照中也放入含 Shadow 的状态与关系
    await g.ingestEvent({
        event: { id: 'ev_m2_s0', messageId: 2, location: '档案室', participants: ['Shadow'] },
        statusDelta: { '神秘客': { state: '开锁' } },
        relationDelta: [{ from: '神秘客', to: 'Conan', label: '甩开追踪' }]
    });
    g.switchSwipeBranch(2, 0, 1);

    // 手工覆写：Shadow 在第 2 楼有 state 覆写，Zero 在第 1 楼有 state 覆写（合并冲突时保留 floor 更高者）
    g.setManualStatusOverride('Shadow', 'state', '已伪装撤离', 2);
    g.setManualStatusOverride('Zero', 'state', '旧待命覆写', 1);

    const mergeRes = g.mergeNpc('Shadow', 'Zero');
    assert.equal(mergeRes.ok, true);

    const evM1 = g.events.get('ev_m1');
    assert.equal(evM1.statusDelta.Shadow, undefined);
    assert.equal(evM1.statusDelta.Zero.mood, '冷静', '目标角色自身同楼层原生字段优先保留');
    assert.equal(evM1.statusDelta.Zero.outfit, '黑斗篷', '源角色独有字段并入目标角色');
    assert.equal(evM1.statusDelta.Zero.goal, '潜入档案室');
    assert.deepEqual(
        evM1.relationDelta,
        [
            { from: 'Zero', to: 'Conan', label: '试探' },
            { from: 'Conan', to: 'Zero', label: '追踪怀疑' }
        ],
        '合并产生的 Zero->Zero 自环应被自动剔除，其余关系端点重映射到 Zero'
    );

    assert.equal(g.statusOverrides.has('Shadow'), false);
    assert.equal(g.statusOverrides.get('Zero')?.state?.value, '已伪装撤离', 'statusOverrides 合并冲突时应保留 floor 更高者');
    assert.equal(g.statusOverrides.get('Zero')?.state?.floor, 2);

    // 切回 swipe 0 验证分支快照内的 statusDelta 与 relationDelta 也已重映射为 Zero
    g.switchSwipeBranch(2, 1, 0);
    const evM2 = g.events.get('ev_m2_s0');
    assert.ok(evM2.statusDelta.Zero);
    assert.equal(evM2.statusDelta.Zero.state, '开锁');
    assert.deepEqual(evM2.relationDelta, [{ from: 'Zero', to: 'Conan', label: '甩开追踪' }]);
    console.log('[PASS] 5. mergeNpc 同步重映射 statusDelta、relationDelta（剔除自环）与 statusOverrides');
}

// ---------------------------------------------------------------------------
// 6. toJSON/fromJSON、backend_sync.stripEmbeddingsFromSerialized、graph_io.exportGraphJson/importGraphJson 往返零丢字段
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('Alice', '爱丽丝', ['小爱']);
    g.registerNpc('Bob', '鲍勃', []);

    await g.ingestEvent({
        event: { id: 'ev_io_1', messageId: 1, timestamp: '第1天 08:00', location: '港口', participants: ['Alice', 'Bob'] },
        facts: [
            {
                id: 'f_io_1',
                content: '爱丽丝与鲍勃在港口登上远洋轮船。',
                entities: ['Alice', 'Bob', '远洋轮船'],
                keywords: ['登船'],
                isCore: true,
                embedding: new Float32Array([0.2, 0.4, 0.6]),
                embeddingSpace: 'test-space'
            }
        ],
        epistemicGrants: [
            { npcId: 'Alice', factId: 'f_io_1', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ],
        statusDelta: {
            Alice: { location: '甲板', mood: '期待', outfit: '航海夹克' },
            Bob: { location: '船舱', state: '整理行李' }
        },
        relationDelta: [
            { from: 'Alice', to: 'Bob', label: '同船旅伴' }
        ]
    });
    g.setManualStatusOverride('Alice', 'goal', '前往新大陆', 1);

    // 6a. toJSON / fromJSON 往返
    const jsonData = g.toJSON();
    assert.ok(Array.isArray(jsonData.statusOverrides) && jsonData.statusOverrides.length === 1);
    const gFromJson = LongTermEpistemicGraph.fromJSON(jsonData);
    const snapJson = gFromJson.getEffectiveStatusSnapshot();
    const aliceJson = snapJson.npcs.find(n => n.id === 'Alice');
    assert.equal(aliceJson.location, '甲板');
    assert.equal(aliceJson.mood, '期待');
    assert.equal(aliceJson.outfit, '航海夹克');
    assert.equal(aliceJson.goal, '前往新大陆');
    assert.deepEqual(aliceJson.overriddenFields, ['goal']);
    assert.deepEqual(snapJson.relations, [{ from: 'Alice', to: 'Bob', label: '同船旅伴', floor: 1 }]);

    // 6b. backend_sync.stripEmbeddingsFromSerialized 往返
    const stripped = stripEmbeddingsFromSerialized(jsonData);
    assert.ok(Array.isArray(stripped.statusOverrides) && stripped.statusOverrides.length === 1, 'stripEmbeddingsFromSerialized 必须保留顶层 statusOverrides');
    assert.deepEqual(stripped.events[0][1].statusDelta, jsonData.events[0][1].statusDelta, 'stripEmbeddingsFromSerialized 必须保留事件 statusDelta');
    assert.deepEqual(stripped.events[0][1].relationDelta, jsonData.events[0][1].relationDelta, 'stripEmbeddingsFromSerialized 必须保留事件 relationDelta');
    const gFromBackend = new LongTermEpistemicGraph();
    gFromBackend.fromJSON(stripped);
    const snapBackend = gFromBackend.getEffectiveStatusSnapshot();
    assert.equal(snapBackend.npcs.find(n => n.id === 'Alice').goal, '前往新大陆');
    assert.equal(snapBackend.npcs.find(n => n.id === 'Bob').state, '整理行李');
    assert.equal(snapBackend.relations[0].label, '同船旅伴');

    // 6c. graph_io.exportGraphJson / importGraphJson 往返
    const exportedText = exportGraphJson(g);
    const exportedObj = JSON.parse(exportedText);
    assert.ok(exportedObj.events[0].statusDelta, 'exportGraphJson 应输出 statusDelta');
    assert.ok(exportedObj.events[0].relationDelta, 'exportGraphJson 应输出 relationDelta');
    assert.ok(exportedObj.statusOverrides, 'exportGraphJson 应输出 statusOverrides');

    const gImported = new LongTermEpistemicGraph();
    await importGraphJson(exportedText, gImported);
    const snapImported = gImported.getEffectiveStatusSnapshot();
    const aliceImp = snapImported.npcs.find(n => n.id === 'Alice');
    assert.equal(aliceImp.location, '甲板');
    assert.equal(aliceImp.mood, '期待');
    assert.equal(aliceImp.goal, '前往新大陆');
    assert.deepEqual(aliceImp.overriddenFields, ['goal']);
    assert.deepEqual(snapImported.relations, [{ from: 'Alice', to: 'Bob', label: '同船旅伴', floor: 1 }]);
    console.log('[PASS] 6. toJSON/fromJSON、stripEmbeddingsFromSerialized、exportGraphJson/importGraphJson 往返零丢字段');
}

// ---------------------------------------------------------------------------
// 7. updateFact：改 content 清向量与缓存；仅改 entities/keywords 保留原向量并触发真实 1-Hop/2-Hop 桥接转跳召回；折叠子记忆同步父大事件；编辑 distortedContent 清边向量与缓存
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('Alice', '爱丽丝', ['小爱']);

    const vec1 = new Float32Array([0.11, 0.22, 0.33, 0.44]);
    const vec2 = new Float32Array([0.55, 0.66, 0.77, 0.88]);
    const edgeVec = new Float32Array([0.91, 0.82, 0.73, 0.64]);

    await g.ingestEvent({
        event: { id: 'ev_hop_1', messageId: 1, timestamp: '第1天 10:00', location: '实验室', participants: ['Alice'] },
        facts: [
            {
                id: 'f_seed',
                content: '爱丽丝在抽屉里找到了一枚锈蚀铜钥。',
                entities: ['Alice', '锈蚀铜钥'],
                keywords: ['抽屉'],
                embedding: vec1,
                embeddingSpace: 'mock-space-1'
            },
            {
                id: 'f_target',
                content: '地下金库大门必须在满月之夜才能开启。',
                entities: ['地下金库大门'],
                keywords: ['满月之夜'],
                embedding: vec2,
                embeddingSpace: 'mock-space-1'
            }
        ],
        epistemicGrants: [
            { npcId: 'Alice', factId: 'f_seed', sourceType: 'ACTOR', learnedAtMsg: 1 },
            {
                npcId: 'Alice',
                factId: 'f_target',
                sourceType: 'HEARSAY',
                sourceNpc: '老馆长',
                learnedAtMsg: 1,
                distortedContent: '地下金库大门据说要在新月之夜开启。',
                distortedEmbedding: edgeVec,
                distortedEmbeddingSpace: 'mock-space-1'
            }
        ]
    });

    // 先触发一次检索以生成 _termsCache，并确认在 topK=1 且未加桥接词前查询“抽屉”不会通过 1-Hop 召回 f_target
    const beforeHop = await g.retrieveContextForNpc({
        npcId: 'Alice',
        queryText: '抽屉',
        currentMsgId: 5,
        topK: 1
    });
    assert.ok(beforeHop.activeFacts.some(f => f.factId === 'f_seed'), '种子事实 f_seed 应被直接命中');
    assert.ok(!beforeHop.activeFacts.some(f => f.factId === 'f_target'), '未添加桥接词前，f_target 不应被 1-Hop 召回');
    assert.ok(g.facts.get('f_seed')._termsCache, '首次检索后应生成 _termsCache');

    // 7a. 仅修改 f_target 的 entities / keywords（加入桥接词“锈蚀铜钥”），不改 content
    const editBridgeRes = g.updateFact('f_target', {
        entities: ['地下金库大门, 锈蚀铜钥, 小爱'],
        keywords: '满月之夜，机关锁孔',
        isCore: false,
        isSecret: true
    });
    assert.equal(editBridgeRes.ok, true);
    assert.equal(editBridgeRes.contentChanged, false);
    const fTargetAfterBridge = g.facts.get('f_target');
    assert.ok(fTargetAfterBridge.embedding instanceof Float32Array, '仅修改 entities/keywords 时必须保留原向量');
    assert.equal(fTargetAfterBridge.embeddingSpace, 'mock-space-1');
    assert.deepEqual(fTargetAfterBridge.entities, ['地下金库大门', '锈蚀铜钥', 'Alice'], '实体应去重并自动将别名小爱归一化为 Alice');
    assert.deepEqual(fTargetAfterBridge.keywords, ['满月之夜', '机关锁孔']);
    assert.equal(fTargetAfterBridge.isSecret, true);
    assert.ok(g.entities.get('锈蚀铜钥')?.has('f_target'), 'this.entities 倒排索引必须立即包含新桥接实体');

    // 7b. 编辑 Alice 在 f_target 上的 distortedContent（先挂载模拟边向量，验证编辑后清空边向量与边 _termsCache）
    const edgeBefore = g.knowledgeEdges.get('Alice').get('f_target');
    edgeBefore.distortedEmbedding = edgeVec;
    edgeBefore.distortedEmbeddingSpace = 'mock-space-1';
    assert.ok(edgeBefore._termsCache, '失真边在首次检索后应已生成边级 _termsCache');
    const editEdgeRes = g.updateFact('f_target', {
        npcId: '小爱',
        distortedContent: '地下金库大门需要用锈蚀铜钥在新月之夜开启。'
    });
    assert.equal(editEdgeRes.ok, true);
    assert.equal(editEdgeRes.distortedChanged, true);
    const edgeAfter = g.knowledgeEdges.get('Alice').get('f_target');
    assert.equal(edgeAfter.distortedContent, '地下金库大门需要用锈蚀铜钥在新月之夜开启。');
    assert.equal(edgeAfter.distortedEmbedding, null, '编辑 distortedContent 后必须清空 distortedEmbedding');
    assert.equal(edgeAfter.distortedEmbeddingSpace, null);
    assert.equal(edgeAfter._termsCache, undefined, '编辑 distortedContent 后必须删除边上的 _termsCache');

    // 再将 distortedContent 置空，并增加第 3 条远跳事实 f_hop2 以同时实测 1-Hop 与 2-Hop 桥接转跳召回
    g.updateFact('f_target', {
        npcId: 'Alice',
        distortedContent: ''
    });
    assert.equal(g.knowledgeEdges.get('Alice').get('f_target').distortedContent, null);

    await g.ingestEvent({
        event: { id: 'ev_hop_2', messageId: 2, timestamp: '第1天 11:00', location: '钟楼', participants: ['Alice'] },
        facts: [
            {
                id: 'f_hop2',
                content: '大主教留下的羊皮卷记载了星辰密码。',
                entities: ['大主教'],
                keywords: ['羊皮卷']
            },
            {
                id: 'f_bg_1',
                content: '花园里的喷泉每周三进行清理维护。',
                entities: ['喷泉'],
                keywords: ['花园']
            },
            {
                id: 'f_bg_2',
                content: '食堂今日供应烤鱼与蔬菜浓汤。',
                entities: ['食堂'],
                keywords: ['烤鱼']
            },
            {
                id: 'f_bg_3',
                content: '马车夫在北门驿站更换了马蹄铁。',
                entities: ['北门驿站'],
                keywords: ['马蹄铁']
            }
        ],
        epistemicGrants: [
            { npcId: 'Alice', factId: 'f_hop2', sourceType: 'ACTOR', learnedAtMsg: 2 },
            { npcId: 'Alice', factId: 'f_bg_1', sourceType: 'ACTOR', learnedAtMsg: 2 },
            { npcId: 'Alice', factId: 'f_bg_2', sourceType: 'ACTOR', learnedAtMsg: 2 },
            { npcId: 'Alice', factId: 'f_bg_3', sourceType: 'ACTOR', learnedAtMsg: 2 }
        ]
    });
    // 通过 updateFact 为 f_hop2 增加与 f_target 共享的实体“地下金库大门”，形成 f_seed --(锈蚀铜钥)--> f_target --(地下金库大门)--> f_hop2 的 2-Hop 链条
    g.updateFact('f_hop2', {
        entities: ['大主教', '地下金库大门']
    });

    const afterHop = await g.retrieveContextForNpc({
        npcId: 'Alice',
        queryText: '抽屉',
        currentMsgId: 5,
        topK: 1
    });
    // 查询“抽屉”命中 f_seed（含实体“锈蚀铜钥”），沿 1-Hop 召回 f_target，再沿“地下金库大门” 2-Hop 召回 f_hop2！
    const hoppedTarget = afterHop.activeFacts.find(f => f.factId === 'f_target');
    assert.ok(hoppedTarget, 'f_target 应通过 updateFact 新增的桥接实体“锈蚀铜钥”被 1-Hop 转跳召回');
    assert.equal(hoppedTarget.isHopExpanded, true);
    const hopped2 = afterHop.activeFacts.find(f => f.factId === 'f_hop2');
    assert.ok(hopped2, 'f_hop2 应通过 updateFact 新增的二级桥接实体“地下金库大门”被 2-Hop 转跳召回');
    assert.equal(hopped2.isHopExpanded, true);

    // 7c. 修改 f_seed 的 content：必须清空 embedding / embeddingSpace 并删除 _termsCache
    const editContentRes = g.updateFact('f_seed', {
        content: '爱丽丝在暗格中发现了两枚锈蚀铜钥。'
    });
    assert.equal(editContentRes.ok, true);
    assert.equal(editContentRes.contentChanged, true);
    const fSeedAfter = g.facts.get('f_seed');
    assert.equal(fSeedAfter.content, '爱丽丝在暗格中发现了两枚锈蚀铜钥。');
    assert.equal(fSeedAfter.embedding, null, 'content 变更后必须清空 embedding');
    assert.equal(fSeedAfter.embeddingSpace, null, 'content 变更后必须清空 embeddingSpace');
    assert.equal(fSeedAfter._termsCache, undefined, 'updateFact 后必须清除 _termsCache');

    // 空 content 应被拒绝且不破坏原事实
    const emptyRes = g.updateFact('f_seed', { content: '   ' });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.reason, 'empty_content');

    // 7d. 折叠子记忆（consolidatedInto）新增 entities / keywords 时自动并入父大事件
    const ep = g.applyEpisodeConsolidation({
        childIds: ['f_seed', 'f_hop2'],
        summary: '爱丽丝发现了铜钥并找到了记载星辰密码的羊皮卷。',
        entities: ['Alice', '锈蚀铜钥'],
        keywords: ['羊皮卷'],
        createdAtMsgId: 2
    });
    assert.ok(ep && ep.isEpisode);

    const subUpdate = g.updateFact('f_seed', {
        entities: ['Alice', '锈蚀铜钥', '神秘祭坛'],
        keywords: ['抽屉', '星象密码']
    });
    assert.equal(subUpdate.ok, true);
    assert.equal(subUpdate.parentUpdated, true);
    const parentEp = g.facts.get(ep.id);
    assert.ok(parentEp.entities.includes('神秘祭坛'), '子记忆新增实体应同步并入父大事件 entities');
    assert.ok(parentEp.keywords.includes('星象密码'), '子记忆新增关键词应同步并入父大事件 keywords');
    assert.ok(g.entities.get('神秘祭坛')?.has(ep.id), '父大事件的新增实体应同步写入 this.entities 索引');

    // 7e. 折叠子记忆删除某转跳词/关键词且兄弟子记忆也不再包含该词时，父大事件同步移除该词并清缓存（保留其他兄弟仍持有的词）
    parentEp._termsCache = new Set(['stale']);
    const subRemove = g.updateFact('f_seed', {
        entities: ['Alice', '锈蚀铜钥'],
        keywords: ['抽屉']
    });
    assert.equal(subRemove.ok, true);
    assert.equal(subRemove.parentUpdated, true);
    assert.equal(parentEp.entities.includes('神秘祭坛'), false, '子记忆删除独有转跳词后，父大事件 entities 应同步移除');
    assert.equal(parentEp.keywords.includes('星象密码'), false, '子记忆删除独有关键词后，父大事件 keywords 应同步移除');
    assert.equal(parentEp.keywords.includes('羊皮卷'), true, '父大事件及兄弟子记忆仍持有的关键词必须保留');
    assert.equal(parentEp._termsCache, undefined, '父大事件更新词项后必须清除 _termsCache');
    assert.equal(Boolean(g.entities.get('神秘祭坛')?.has(ep.id)), false, 'this.entities 倒排索引应同步移除已删转跳词与父大事件的关联');
    console.log('[PASS] 7. updateFact 原子编辑、向量/缓存精准失效、1-Hop 桥接转跳召回与父大事件词项增删同步');
}

console.log('=== Stage 2 全部 7 组核心断言通过 ===');
