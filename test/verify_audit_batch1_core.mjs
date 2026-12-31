import assert from 'node:assert/strict';
import { GraphStorage } from '../db_store.js';
import {
    buildBackendBackupEnvelope,
    resolveBestGraphSnapshot,
    stripEmbeddingsFromSerialized
} from '../backend_sync.js';
import { decodeBatch } from '../backfill.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

// P0-1a: 跨设备/清缓存后打开已有独立 uid_B (rev: 30) 的分支聊天，本地有父聊天 uid_A (rev: 100)
{
    const store = new GraphStorage();
    const parentGraph = {
        factSeq: 10,
        _syncMeta: { uid: 'uid_A', revision: 100, updatedAt: 2000 },
        facts: [['f_parent', { id: 'f_parent', content: 'parent fact' }]]
    };
    await store.saveGraphWithUid('chat_A', 'uid_A', parentGraph);

    // 仅存在父聊天 chat_A (uid_A)，分支 chat_B 已有独立 uid_B，本地尚未保存 uid_B
    const loaded = await store.loadGraphByMeta('chat_B', { uid: 'uid_B', mainChatId: 'chat_A' });
    assert.equal(loaded, null, '分支已拥有独立 uid_B 时，loadGraphByMeta 绝不能回退读取父聊天 chat_A');

    // 若本地是来自父聊天克隆的待克隆记录（needsBranchClone: true）或携带 uid_A，后端持有 uid_B (rev: 30)
    const branchGraphData = new LongTermEpistemicGraph();
    await branchGraphData.ingestEvent({
        event: { id: 'ev_b', messageId: 1, participants: ['Alice'], summary: '分支事件' },
        facts: [{ id: 'f_b', content: '分支独立事实', entities: ['Alice'], keywords: ['分支'] }]
    });
    const envRes = buildBackendBackupEnvelope(branchGraphData.serialize({ binaryEmbeddings: false }), {
        uid: 'uid_B',
        ownerChatId: 'chat_B',
        revision: 30,
        updatedAt: 1000
    });
    assert.equal(envRes.ok, true);

    const localParentRecord = {
        graph: parentGraph,
        uid: 'uid_A',
        needsBranchClone: true
    };
    const resolved = resolveBestGraphSnapshot(localParentRecord, envRes.envelope);
    assert.equal(resolved.source, 'backend', '跨 uid 或分支待克隆时必须无条件选用后端快照，禁止跨 uid 比较 revision');
    assert.equal(resolved.revision, 30);
    assert.equal(resolved.data.facts[0][0], 'f_b');
}

// P0-1b: 聊天从 X 改名 Y 后新建同名聊天 X（无 uid），旧 alias:X 应已清理且即使残留也被 ownerChatId 拦截
{
    const store = new GraphStorage();
    const graphY = { factSeq: 5, facts: [['f_y', { id: 'f_y', content: 'Y 的图谱' }]] };
    await store.saveGraphWithUid('chat_X', 'uid_Y', graphY);
    await store.saveGraphWithUid('chat_Y', 'uid_Y', graphY);

    // 验证旧 alias:chat_X 已被清理
    const oldAlias = await store.loadGraph('alias:chat_X');
    assert.equal(oldAlias, null, '改名后旧 alias:chat_X 应被同步清理');

    // 即使人为注入残留的死别名 alias:chat_X -> uid_Y，无 uid 的同名新聊天 X 也不能劫持 Y 的图谱
    store.memoryFallback.set('alias:chat_X', { chatId: 'alias:chat_X', targetUid: 'uid_Y', updatedAt: Date.now() });
    const loadedNewX = await store.loadGraphByMeta('chat_X');
    assert.equal(loadedNewX, null, '无 uid 的同名新聊天 X 绝不能劫持 ownerChatId=chat_Y 的图谱');
}

// P0-2: decodeBatch 解码带 acuAiKey 且 refs: [] 的批次 -> messageId === -1、无 backfill，且 truncateFromFloor(0) 不清空
{
    const batch = [{
        key: 'acu_ai:summary_1',
        acuAiKey: 'summary_1',
        refs: [],
        stamp: 's1',
        book: 'book_1',
        text: 'Alice 在旧城钟楼下发现了尘封的日记本。'
    }];
    const raw = JSON.stringify({
        items: [{
            sourceIndex: 0,
            time: '第一天',
            location: '旧城钟楼',
            participants: ['Alice'],
            facts: [{
                id: 'f1',
                content: '在钟楼下发现日记本',
                quote: 'Alice 在旧城钟楼下发现了尘封的日记本。',
                entities: ['Alice'],
                keywords: ['日记本'],
                isSecret: false
            }],
            grants: [{
                npcId: 'Alice',
                factId: 'f1',
                sourceType: 'DIRECT',
                quote: 'Alice 在旧城钟楼下发现了尘封的日记本。'
            }]
        }]
    });
    const decoded = decodeBatch(raw, batch);
    assert.equal(decoded.length, 1);
    assert.equal(decoded[0].event.messageId, -1);
    assert.equal(decoded[0].event.acuAiKey, 'summary_1');
    assert.equal('backfill' in decoded[0].event, false, 'acuAiKey 且无 refs 时绝不能挂载 event.backfill');

    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({ event: decoded[0].event, facts: decoded[0].facts });
    assert.equal(g.events.has('acu_ai:summary_1'), true);
    g.truncateFromFloor(0);
    assert.equal(g.events.has('acu_ai:summary_1'), true, 'truncateFromFloor(0) 不得删除 acuAiKey 保护事件');
}

// P0-3: 同场景同 NPC 下混合 protagonistKnown: true (3条) 与 false (2条) -> 严格分桶且 episodeFact.protagonistKnown 为布尔值
{
    const g = new LongTermEpistemicGraph();
    const trueIds = [];
    const falseIds = [];
    for (let i = 1; i <= 5; i++) {
        const pk = i <= 3;
        const fid = `f_mix_${i}`;
        if (pk) trueIds.push(fid);
        else falseIds.push(fid);
        await g.ingestEvent({
            event: {
                id: `ev_mix_${i}`,
                messageId: i,
                location: '书房',
                participants: ['Alice'],
                summary: `书房事件 ${i}`
            },
            facts: [{
                id: fid,
                content: `书房事实 ${i}`,
                entities: ['Alice'],
                keywords: ['书房'],
                protagonistKnown: pk
            }],
            epistemicGrants: [{ npcId: 'Alice', factId: fid, sourceType: 'ACTOR' }]
        });
    }

    const groups = g.findPendingConsolidationGroups({ currentMsgId: 100, minFacts: 2, maxFacts: 16 });
    assert.equal(groups.length, 2, 'protagonistKnown true 与 false 必须分成两个独立桶');
    const groupSizes = groups.map(grp => grp.facts.length).sort((a, b) => a - b);
    assert.deepEqual(groupSizes, [2, 3]);
    for (const grp of groups) {
        const pkSet = new Set(grp.facts.map(f => f.protagonistKnown));
        assert.equal(pkSet.size, 1, '同一个合并桶内不允许混入不同 protagonistKnown 态的事实');
    }

    const epTrue = g.applyEpisodeConsolidation({
        childIds: [...trueIds, ...falseIds],
        summary: '主角知情的书房三天调查记录汇总',
        allowNoNpcKnowers: false
    });
    assert.ok(epTrue);
    assert.equal(epTrue.protagonistKnown, true, 'episodeFact.protagonistKnown 必须为明确布尔值 true');
    assert.equal(epTrue.childFactIds.length, 3, '仅合并多数桶中的 3 条 pk=true 子事实，绝不混入 pk=false');

    const epFalse = g.applyEpisodeConsolidation({
        childIds: falseIds,
        summary: '主角不知情的书房暗中密谋汇总',
        allowNoNpcKnowers: false
    });
    assert.ok(epFalse);
    assert.equal(epFalse.protagonistKnown, false, 'episodeFact.protagonistKnown 必须为明确布尔值 false');
    assert.equal(epFalse.childFactIds.length, 2);
}

// P1-1: relationOverrides 四联生命周期（stripEmbeddingsFromSerialized / export-import / shiftFloorsAfterDelete / truncateFromFloor）
{
    const g = new LongTermEpistemicGraph();
    g.ensureNpc('Alice', 'Alice');
    g.ensureNpc('Bob', 'Bob');
    g.ensureNpc('Carol', 'Carol');
    g.upsertManualRelation('Alice', 'Bob', '盟友', 1);
    g.upsertManualRelation('Bob', 'Carol', '师徒', 3);
    g.deleteManualRelation('Alice', 'Carol', 5);

    // 1. stripEmbeddingsFromSerialized
    const stripped = stripEmbeddingsFromSerialized(g.serialize({ binaryEmbeddings: false }));
    assert.equal(Array.isArray(stripped.relationOverrides), true);
    assert.equal(stripped.relationOverrides.length, 3);

    // 2. exportGraphJson / importGraphJson
    const exportedJson = exportGraphJson(g);
    const parsedExport = JSON.parse(exportedJson);
    assert.equal(Array.isArray(parsedExport.relationOverrides), true);
    assert.equal(parsedExport.relationOverrides.length, 3);
    assert.deepEqual(
        parsedExport.relationOverrides.find(o => o.from === 'Alice' && o.to === 'Carol'),
        { from: 'Alice', to: 'Carol', label: '', deleted: true, floor: 5 }
    );

    const gImported = new LongTermEpistemicGraph();
    await importGraphJson(exportedJson, gImported);
    assert.equal(gImported.relationOverrides.size, 3);
    assert.equal(gImported.relationOverrides.get('Bob\u0000Carol')?.label, '师徒');
    assert.equal(gImported.relationOverrides.get('Alice\u0000Carol')?.deleted, true);

    // 3. shiftFloorsAfterDelete(1): floor 1 删除，floor 3 -> 2，floor 5 -> 4
    gImported.shiftFloorsAfterDelete(1);
    assert.equal(gImported.relationOverrides.has('Alice\u0000Bob'), false, '被删楼层的 relationOverride 应移除');
    assert.equal(gImported.relationOverrides.get('Bob\u0000Carol')?.floor, 2);
    assert.equal(gImported.relationOverrides.get('Alice\u0000Carol')?.floor, 4);

    // 4. truncateFromFloor(4): floor >= 4 的 relationOverride 应移除
    gImported.truncateFromFloor(4);
    assert.equal(gImported.relationOverrides.has('Alice\u0000Carol'), false, 'truncateFromFloor 应清理 floor >= minFloor 的 relationOverride');
    assert.equal(gImported.relationOverrides.get('Bob\u0000Carol')?.floor, 2);
}

// P1-4: 第 0 楼 swipe/rollback 时豁免 shujuku:status_baseline 等受保护基线事件
{
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: {
            id: 'shujuku:status_baseline',
            messageId: 0,
            shujukuBaseline: true,
            participants: ['Alice'],
            summary: '数据库底表基线'
        },
        facts: [{
            id: 'f_shujuku_base',
            content: 'Alice 初始身份为学院首席',
            entities: ['Alice'],
            keywords: ['学院首席']
        }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_shujuku_base', sourceType: 'ACTOR' }]
    });

    await g.ingestEvent({
        event: {
            id: 'ev_floor_0_story',
            messageId: 0,
            participants: ['Alice'],
            summary: '第 0 楼开场白剧情'
        },
        facts: [{
            id: 'f_floor_0_story',
            content: '第 0 楼开场白临时剧情',
            entities: ['Alice'],
            keywords: ['开场白']
        }]
    });

    g.rollbackFloor(0);
    assert.equal(g.events.has('shujuku:status_baseline'), true, 'rollbackFloor(0) 不得删除 shujuku:status_baseline');
    assert.equal(g.facts.has('f_shujuku_base'), true, 'rollbackFloor(0) 不得删除受保护基线事实');
    assert.equal(g.events.has('ev_floor_0_story'), false, '普通第 0 楼剧情事件仍应正常回滚');

    g.switchSwipeBranch(0, 0, 1);
    assert.equal(g.events.has('shujuku:status_baseline'), true, 'switchSwipeBranch(0, 0, 1) 不得丢失 shujuku:status_baseline');
    assert.equal(g.facts.has('f_shujuku_base'), true, 'switchSwipeBranch(0, 0, 1) 不得丢失受保护基线事实');
}

console.log('verify_audit_batch1_core.mjs: ALL PASSED');
