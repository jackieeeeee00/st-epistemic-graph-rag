import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { buildBackfillExtractionRules, decodeBatch } from '../backfill.js';

console.log('=== 验证主角在场 (protagonistPresent) 与主角知情 (protagonistKnown) 隔离 ===');

async function testScene1_AbsentProtagonistAndRoundTrip() {
    const graph = new LongTermEpistemicGraph();
    await graph.ingestEvent({
        event: {
            id: 'ev_0',
            messageId: 0,
            timestamp: '第1天·夜晚',
            location: '卧室',
            protagonistPresent: true,
            participants: ['小琳']
        },
        facts: [{
            id: 'f_0',
            content: '林野和小琳在卧室道别后准备休息。',
            entities: ['林野', '小琳'],
            isCore: true
        }],
        epistemicGrants: [
            { npcId: '小琳', factId: 'f_0', sourceType: 'ACTOR' }
        ],
        statusDelta: {
            __USER__: { state: '准备入睡' },
            小琳: { location: '卧室', state: '离开卧室' }
        }
    }, { skipEmbedding: true });

    await graph.ingestEvent({
        event: {
            id: 'ev_1',
            messageId: 1,
            timestamp: '第1天·深夜',
            location: '书房',
            protagonistPresent: false,
            participants: ['小琳', '陈默']
        },
        facts: [{
            id: 'f_1',
            content: '小琳和陈默在书房密谋如何隐瞒林野的身世真相。',
            entities: ['小琳', '陈默', '林野'],
            isCore: true
        }],
        epistemicGrants: [
            { npcId: '小琳', factId: 'f_1', sourceType: 'ACTOR' },
            { npcId: '陈默', factId: 'f_1', sourceType: 'ACTOR' }
        ],
        statusDelta: {
            小琳: { location: '书房', state: '密谈' },
            陈默: { location: '书房', state: '密谈' }
        }
    }, { skipEmbedding: true });

    const secretFact = graph.facts.get('f_1');
    assert.equal(secretFact.protagonistKnown, false, '不在场事件事实应自动标记 protagonistKnown=false');

    const userNames = new Set(['__USER__', '林野']);
    assert.equal(
        graph.isFactKnownByProtagonist(secretFact, { userNames, protagonistName: '林野' }),
        false,
        '即使正文和 entities 含主角名，protagonistPresent=false 时 isFactKnownByProtagonist 必须为 false'
    );

    const snap = graph.getEffectiveStatusSnapshot({ protagonistName: '林野' });
    assert.equal(snap.location, '书房', '全局场景地点应更新为书房');
    assert.equal(snap.protagonist.location, '卧室', '主角地点必须保持卧室，不能被书房覆盖');
    assert.equal(snap.protagonist.isPresent, false, '主角当前不在场，protagonist.isPresent 必须为 false');
    assert.equal(
        snap.protagonist.coreFacts.some(cf => cf.factId === 'f_1'),
        false,
        'protagonist.coreFacts 不得包含不在场核心记忆 f_1'
    );
    assert.equal(
        snap.protagonist.coreFacts.some(cf => cf.factId === 'f_0'),
        true,
        'protagonist.coreFacts 应保留在场核心记忆 f_0'
    );

    // toJSON / fromJSON 往返验证
    const serialized = JSON.parse(JSON.stringify(graph.toJSON({ includeEmbeddings: false })));
    const restored = LongTermEpistemicGraph.fromJSON(serialized);
    const restoredEv1 = restored.events.get('ev_1');
    const restoredFact1 = restored.facts.get('f_1');
    assert.equal(restoredEv1.protagonistPresent, false, 'fromJSON 应无损保留 event.protagonistPresent');
    assert.equal(restoredFact1.protagonistKnown, false, 'fromJSON 应无损保留 fact.protagonistKnown');
    assert.equal(
        restored.isFactKnownByProtagonist(restoredFact1, { userNames, protagonistName: '林野' }),
        false,
        'fromJSON 恢复后 isFactKnownByProtagonist 仍必须返回 false'
    );
    const restoredSnap = restored.getEffectiveStatusSnapshot({ protagonistName: '林野' });
    assert.equal(restoredSnap.protagonist.location, '卧室');
    assert.equal(restoredSnap.protagonist.isPresent, false);
    assert.equal(restoredSnap.protagonist.coreFacts.some(cf => cf.factId === 'f_1'), false);

    console.log('[PASS] 1. 不在场切视角核心记忆隔离、地点保护、isPresent=false 与 JSON 往返');
}

async function testScene2_SameRoomHiddenFact() {
    const graph = new LongTermEpistemicGraph();
    await graph.ingestEvent({
        event: {
            id: 'ev_same_room',
            messageId: 0,
            timestamp: '第1天·白天',
            location: '客厅',
            protagonistPresent: true,
            participants: ['小琳', '陈默']
        },
        facts: [
            {
                id: 'f_hidden',
                content: '陈默内心决定随时背叛林野。',
                entities: ['陈默', '林野'],
                isCore: true,
                protagonistKnown: false
            },
            {
                id: 'f_public',
                content: '小琳把客厅钥匙交给林野。',
                entities: ['小琳', '林野'],
                isCore: true
            }
        ],
        epistemicGrants: [
            { npcId: '陈默', factId: 'f_hidden', sourceType: 'ACTOR' },
            { npcId: '小琳', factId: 'f_public', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });

    const userNames = new Set(['__USER__', '林野']);
    assert.equal(
        graph.isFactKnownByProtagonist(graph.facts.get('f_hidden'), { userNames, protagonistName: '林野' }),
        false,
        '同屋隐秘事实 protagonistKnown=false 必须对主角不可见'
    );
    assert.equal(
        graph.isFactKnownByProtagonist(graph.facts.get('f_public'), { userNames, protagonistName: '林野' }),
        true,
        '同屋公开事实应自动置 protagonistKnown=true 且对主角可见'
    );

    const snap = graph.getEffectiveStatusSnapshot({ protagonistName: '林野' });
    assert.equal(snap.protagonist.isPresent, true);
    assert.equal(snap.protagonist.coreFacts.some(cf => cf.factId === 'f_hidden'), false);
    assert.equal(snap.protagonist.coreFacts.some(cf => cf.factId === 'f_public'), true);

    console.log('[PASS] 2. 同屋隐秘心理/悄悄话隔离与公开事实正常可见');
}

async function testScene3_SleepStateSafeguardAndNarratorBackground() {
    const graph = new LongTermEpistemicGraph();
    await graph.ingestEvent({
        event: {
            id: 'ev_sleep_safeguard',
            messageId: 0,
            timestamp: '第1天·半夜',
            location: '走廊',
            participants: ['小琳']
        },
        facts: [{
            id: 'f_sleep',
            content: '小琳在走廊低声联系了神秘人，提及林野的行程。',
            entities: ['小琳', '林野'],
            isCore: true
        }],
        statusDelta: {
            __USER__: { state: '熟睡中' },
            小琳: { location: '走廊', state: '通话中' }
        }
    }, { skipEmbedding: true });

    const ev = graph.events.get('ev_sleep_safeguard');
    const fact = graph.facts.get('f_sleep');
    assert.equal(ev.protagonistPresent, false, '省略 protagonistPresent 但 __USER__.state=熟睡中 时应自动判 false');
    assert.equal(fact.protagonistKnown, false);

    // 验证 narratorBackground 修复不再硬编码 false
    await graph.ingestEvent({
        event: {
            id: 'ev_narrator',
            messageId: 1,
            timestamp: '第1天·半夜',
            __narratorBackground: true,
            participants: []
        },
        facts: [{
            id: 'f_narrator',
            content: '世界暗线：林野并不知道地下室正被监控。',
            entities: ['林野'],
            isCore: true
        }]
    }, { skipEmbedding: true });

    const evNarr = graph.events.get('ev_narrator');
    const factNarr = graph.facts.get('f_narrator');
    assert.equal(evNarr.narratorBackground, true, '应保留 __narratorBackground 标记');
    assert.equal(factNarr.protagonistKnown, false, '旁白背景事件下的事实应自动标记 protagonistKnown=false');

    const snap = graph.getEffectiveStatusSnapshot({ protagonistName: '林野' });
    assert.equal(snap.protagonist.coreFacts.length, 0);

    console.log('[PASS] 3. 熟睡状态防呆兜底与旁白背景事件隔离');
}

async function testScene4_SetFactProtagonistKnown() {
    const graph = new LongTermEpistemicGraph();
    await graph.ingestEvent({
        event: {
            id: 'ev_legacy',
            messageId: 0,
            timestamp: '第1天·上午',
            location: '咖啡馆',
            participants: ['小琳']
        },
        facts: [{
            id: 'fact_legacy_001',
            shortId: 'f10',
            content: '小琳在咖啡馆谈到林野的秘密。',
            entities: ['小琳', '林野'],
            isCore: true
        }],
        epistemicGrants: [
            { npcId: '小琳', factId: 'fact_legacy_001', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });

    const userNames = new Set(['__USER__', '林野']);
    const fact = graph.facts.get('fact_legacy_001');
    assert.equal(fact.protagonistKnown, null, '未传 protagonistPresent 时老数据兼容应保留 null');
    assert.equal(graph.isFactKnownByProtagonist(fact, { userNames, protagonistName: '林野' }), true);

    const hideRes = graph.setFactProtagonistKnown('f10', false);
    assert.deepEqual(hideRes, { ok: true, factId: 'fact_legacy_001', protagonistKnown: false });
    assert.equal(graph.isFactKnownByProtagonist(fact, { userNames, protagonistName: '林野' }), false);
    assert.equal(
        graph.getEffectiveStatusSnapshot({ protagonistName: '林野' }).protagonist.coreFacts.length,
        0
    );

    const showRes = graph.setFactProtagonistKnown('fact_legacy_001', true);
    assert.deepEqual(showRes, { ok: true, factId: 'fact_legacy_001', protagonistKnown: true });
    assert.equal(graph.isFactKnownByProtagonist(fact, { userNames, protagonistName: '林野' }), true);
    assert.equal(
        graph.getEffectiveStatusSnapshot({ protagonistName: '林野' }).protagonist.coreFacts.length,
        1
    );

    const missingRes = graph.setFactProtagonistKnown('not_exist', false);
    assert.deepEqual(missingRes, { ok: false, reason: 'fact_not_found' });

    console.log('[PASS] 4. setFactProtagonistKnown 按 id/shortId 清洗与恢复老数据知情标记');
}

async function testScene5_BackfillRulesAndDecode() {
    const rules = buildBackfillExtractionRules({ protagonistName: '林野' });
    assert.match(rules, /protagonistPresent/, '提取规则应包含 protagonistPresent');
    assert.match(rules, /protagonistKnown/, '提取规则应包含 protagonistKnown');

    const sourceText = '深夜，小琳在书房对陈默说：“千万别让林野知道钥匙在我们手里。”';
    const batch = [{
        key: 'bk_0',
        refs: [[3, 's3']],
        stamp: 's3',
        book: 'TestBook',
        text: sourceText,
        partIndex: 0
    }];

    const rawLlmJson = JSON.stringify({
        items: [{
            source: 0,
            storyTime: '第2天·深夜',
            location: '书房',
            protagonistPresent: false,
            facts: [{
                id: 'a',
                content: '小琳嘱咐陈默不要让林野知道钥匙在他们手里。',
                quote: '小琳在书房对陈默说：“千万别让林野知道钥匙在我们手里。”',
                entities: ['小琳', '陈默', '林野'],
                keywords: ['钥匙'],
                isCore: true,
                protagonistKnown: false
            }],
            participants: ['小琳', '陈默'],
            grants: [
                { npcId: '小琳', factId: 'a', sourceType: 'ACTOR', quote: '小琳在书房对陈默说' },
                { npcId: '陈默', factId: 'a', sourceType: 'ACTOR', quote: '小琳在书房对陈默说' }
            ]
        }]
    });

    const decoded = decodeBatch(rawLlmJson, batch, {});
    assert.equal(decoded.length, 1);
    assert.equal(decoded[0].event.protagonistPresent, false, 'decodeBatch 应保留 event.protagonistPresent=false');
    assert.equal(decoded[0].facts[0].protagonistKnown, false, 'decodeBatch 应保留 fact.protagonistKnown=false');

    const graph = new LongTermEpistemicGraph();
    await graph.ingestEvent(decoded[0], { skipEmbedding: true });
    const snap = graph.getEffectiveStatusSnapshot({ protagonistName: '林野' });
    assert.equal(snap.protagonist.isPresent, false);
    assert.equal(snap.protagonist.coreFacts.length, 0);

    console.log('[PASS] 5. backfill.js 规则提示词、decodeBatch 解码与入库隔离');
}

async function testScene6_RenameNpcFullGraph() {
    const graph = new LongTermEpistemicGraph();
    await graph.ingestEvent({
        event: {
            id: 'ev_rename_1',
            messageId: 0,
            timestamp: '第1天·上午',
            location: '礼堂',
            participants: ['齐悦涵', '苏晚'],
            earlierParticipants: ['齐悦涵'],
            userMsgPresent: ['齐悦涵'],
            worldbookSeed: { subject: '齐悦涵', knowers: ['齐悦涵', '苏晚'] }
        },
        facts: [{
            id: 'f_rename_1',
            content: '齐悦涵在礼堂与苏晚交谈。',
            entities: ['齐悦涵', '苏晚'],
            isCore: true
        }],
        epistemicGrants: [
            { npcId: '齐悦涵', factId: 'f_rename_1', sourceType: 'ACTOR' },
            { npcId: '苏晚', factId: 'f_rename_1', sourceType: 'HEARSAY', sourceNpc: '齐悦涵' }
        ],
        statusDelta: {
            '齐悦涵': { location: '礼堂', state: '交谈中' },
            '苏晚': { location: '礼堂', state: '倾听' }
        },
        relationDelta: [
            { from: '齐悦涵', to: '苏晚', label: '同学' },
            { from: '苏晚', to: '__USER__', label: '熟人' }
        ]
    }, { skipEmbedding: true });

    // 给苏晚的边额外写入一条 conflictRumor.sourceNpc === '齐悦涵'
    const suEdge = graph.knowledgeEdges.get('苏晚').get('f_rename_1');
    suEdge.conflictRumor = { sourceNpc: '齐悦涵', distortedContent: '传闻版' };

    // 写入 statusOverrides, relationOverrides, archivedNpcs, swipeBranches (在第 1 楼制造一个历史 swipe 分支)
    await graph.ingestEvent({
        event: { id: 'ev_rename_swipe', messageId: 1, timestamp: '第1天·中午', participants: ['齐悦涵'] },
        facts: [{ id: 'f_rename_swipe', content: '齐悦涵在历史分支中出现。', entities: ['齐悦涵'] }],
        epistemicGrants: [{ npcId: '齐悦涵', factId: 'f_rename_swipe', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    graph.switchSwipeBranch(1, 'swipe_0', 'swipe_1');

    graph.setManualStatusOverride('齐悦涵', 'mood', '平静', 0);
    graph.relationOverrides.set('齐悦涵\u0000苏晚', { from: '齐悦涵', to: '苏晚', label: '挚友', deleted: false, floor: 0 });
    graph.archiveNpc('齐悦涵');

    // 1. 撞名冲突测试：重命名为已存在的「苏晚」应返回 name_conflict 且不破坏原数据
    const conflictRes = graph.renameNpc('齐悦涵', '苏晚');
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.reason, 'name_conflict');
    assert.equal(conflictRes.conflictNpcId, '苏晚');
    assert.equal(graph.npcs.has('齐悦涵'), true, '撞名失败后原 NPC 应完好保留');

    // 2. 正常全图谱更名：「齐悦涵」 -> 「齐悦涵·觉醒」
    const renameRes = graph.renameNpc('齐悦涵', '齐悦涵·觉醒');
    assert.deepEqual(renameRes, {
        ok: true,
        oldId: '齐悦涵',
        newId: '齐悦涵·觉醒',
        preservedAlias: '齐悦涵'
    });

    assert.equal(graph.npcs.has('齐悦涵'), false);
    assert.equal(graph.npcs.has('齐悦涵·觉醒'), true);
    const renamedNpc = graph.npcs.get('齐悦涵·觉醒');
    assert.equal(renamedNpc.id, '齐悦涵·觉醒');
    assert.equal(renamedNpc.name, '齐悦涵·觉醒');
    assert.ok(renamedNpc.aliases.includes('齐悦涵'), '旧名应保留进 aliases');
    assert.equal(graph.resolveNpcId('齐悦涵'), '齐悦涵·觉醒', 'resolveNpcId(旧名) 应指向新名');

    // knowledgeEdges
    assert.equal(graph.knowledgeEdges.has('齐悦涵'), false);
    assert.equal(graph.knowledgeEdges.get('齐悦涵·觉醒')?.has('f_rename_1'), true);
    const remappedSuEdge = graph.knowledgeEdges.get('苏晚').get('f_rename_1');
    assert.equal(remappedSuEdge.sourceNpc, '齐悦涵·觉醒');
    assert.equal(remappedSuEdge.conflictRumor?.sourceNpc, '齐悦涵·觉醒');

    // events
    const ev = graph.events.get('ev_rename_1');
    assert.deepEqual(ev.participants, ['齐悦涵·觉醒', '苏晚']);
    assert.deepEqual(ev.earlierParticipants, ['齐悦涵·觉醒']);
    assert.deepEqual(ev.userMsgPresent, ['齐悦涵·觉醒']);
    assert.equal(ev.worldbookSeed.subject, '齐悦涵·觉醒');
    assert.deepEqual(ev.worldbookSeed.knowers, ['齐悦涵·觉醒', '苏晚']);
    assert.equal(ev.statusDelta['齐悦涵'], undefined);
    assert.equal(ev.statusDelta['齐悦涵·觉醒']?.state, '交谈中');
    assert.equal(ev.relationDelta.some(r => r.from === '齐悦涵·觉醒' && r.to === '苏晚' && r.label === '同学'), true);

    // facts.entities
    const fact = graph.facts.get('f_rename_1');
    assert.deepEqual(fact.entities, ['齐悦涵·觉醒', '苏晚']);

    // messagePresence
    assert.equal(graph.messagePresence.get(0)?.has('齐悦涵·觉醒'), true);
    assert.equal(graph.messagePresence.get(0)?.has('齐悦涵'), false);

    // statusOverrides & relationOverrides & archivedNpcs
    assert.equal(graph.statusOverrides.has('齐悦涵'), false);
    assert.equal(graph.statusOverrides.get('齐悦涵·觉醒')?.mood?.value, '平静');
    assert.equal(graph.relationOverrides.has('齐悦涵\u0000苏晚'), false);
    assert.equal(graph.relationOverrides.get('齐悦涵·觉醒\u0000苏晚')?.label, '挚友');
    assert.equal(graph.archivedNpcs.has('齐悦涵'), false);
    assert.equal(graph.archivedNpcs.has('齐悦涵·觉醒'), true);

    // swipeBranches
    const swipeSnap = graph.swipeBranches.get(1)?.get('swipe_0');
    assert.ok(swipeSnap, 'swipeBranch 快照应存在');
    assert.equal(swipeSnap.presence?.has('齐悦涵·觉醒'), true);
    assert.equal(swipeSnap.presence?.has('齐悦涵'), false);

    // toJSON / fromJSON 往返无损
    const roundTripped = LongTermEpistemicGraph.fromJSON(graph.toJSON());
    assert.equal(roundTripped.resolveNpcId('齐悦涵'), '齐悦涵·觉醒');
    assert.equal(roundTripped.npcs.has('齐悦涵·觉醒'), true);
    assert.equal(roundTripped.statusOverrides.get('齐悦涵·觉醒')?.mood?.value, '平静');
    assert.equal(roundTripped.relationOverrides.get('齐悦涵·觉醒\u0000苏晚')?.label, '挚友');
    assert.equal(roundTripped.archivedNpcs.has('齐悦涵·觉醒'), true);

    console.log('[PASS] 6. renameNpc 全图谱安全更名、撞名保护与序列化往返无损');
}

await testScene1_AbsentProtagonistAndRoundTrip();
await testScene2_SameRoomHiddenFact();
await testScene3_SleepStateSafeguardAndNarratorBackground();
await testScene4_SetFactProtagonistKnown();
await testScene5_BackfillRulesAndDecode();
await testScene6_RenameNpcFullGraph();
console.log('=== 主角在场与知情隔离全部断言通过 ===');
