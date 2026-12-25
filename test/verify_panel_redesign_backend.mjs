import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LongTermEpistemicGraph, STATUS_FIELDS } from '../long_term_graph_rag.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

console.log('=== 验证 Stage A 后端：批量状态覆写 + 人物关系持久化增删改 + index.js 接线 ===');

// ---------------------------------------------------------------------------
// 1. setManualStatusOverridesBatch + clearManualStatusOverride (含 items / personality)
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('Alice', '爱丽丝', ['小爱']);
    await g.ingestEvent({
        event: {
            id: 'ev_1',
            messageId: 3,
            timestamp: '第1天 10:00',
            location: '图书馆',
            participants: ['Alice'],
            statusDelta: {
                Alice: {
                    location: '图书馆',
                    state: '阅读',
                    mood: '平静',
                    outfit: '风衣',
                    goal: '查资料',
                    items: '笔记本',
                    personality: '冷静'
                }
            }
        },
        facts: []
    });

    assert.equal(g.setManualStatusOverridesBatch('', { mood: '开心' }).ok, false);
    assert.equal(g.setManualStatusOverridesBatch('Alice', { unknownField: 'x' }).ok, false);

    const batchRes = g.setManualStatusOverridesBatch('小爱', {
        location: '咖啡厅',
        state: '休息',
        mood: '',
        items: '热拿铁、旧怀表',
        personality: '温柔但警惕',
        ignoredKey: 'should_not_appear'
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.npcId, 'Alice');
    assert.deepEqual(batchRes.updatedFields, ['location', 'state', 'mood', 'items', 'personality']);
    assert.equal(batchRes.floor, 3);

    const snap1 = g.getEffectiveStatusSnapshot();
    const alice1 = snap1.npcs.find(n => n.id === 'Alice');
    assert.equal(alice1.location, '咖啡厅');
    assert.equal(alice1.state, '休息');
    assert.equal(alice1.mood, '');
    assert.equal(alice1.outfit, '风衣');
    assert.equal(alice1.items, '热拿铁、旧怀表');
    assert.equal(alice1.personality, '温柔但警惕');
    assert.deepEqual(alice1.overriddenFields, ['location', 'state', 'mood', 'items', 'personality']);

    // 持久化往返
    const g2 = LongTermEpistemicGraph.fromJSON(JSON.parse(JSON.stringify(g.toJSON())));
    const snap2 = g2.getEffectiveStatusSnapshot();
    const alice2 = snap2.npcs.find(n => n.id === 'Alice');
    assert.equal(alice2.items, '热拿铁、旧怀表');
    assert.equal(alice2.personality, '温柔但警惕');
    assert.equal(alice2.mood, '');

    // clearManualStatusOverride 支持 items / personality
    assert.equal(g2.clearManualStatusOverride('Alice', 'items'), true);
    assert.equal(g2.clearManualStatusOverride('Alice', 'personality'), true);
    const snap3 = g2.getEffectiveStatusSnapshot();
    const alice3 = snap3.npcs.find(n => n.id === 'Alice');
    assert.equal(alice3.items, '笔记本');
    assert.equal(alice3.personality, '冷静');
    assert.deepEqual(alice3.overriddenFields, ['location', 'state', 'mood']);
}

// ---------------------------------------------------------------------------
// 2. relationOverrides: upsert / delete / clear + getEffectiveStatusSnapshot + 持久化 & 旧档兼容
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('Alice', '爱丽丝', ['小爱']);
    g.registerNpc('Bob', '鲍勃', ['阿鲍']);

    await g.ingestEvent({
        event: {
            id: 'ev_rel_1',
            messageId: 4,
            timestamp: '第1天 12:00',
            location: '广场',
            participants: ['Alice', 'Bob'],
            relationDelta: [
                { from: 'Alice', to: 'Bob', label: '同学' },
                { from: 'Bob', to: '__USER__', label: '警惕' }
            ]
        },
        facts: []
    });

    // 非法输入校验
    assert.equal(g.upsertManualRelation('Alice', 'Alice', '自环').ok, false);
    assert.equal(g.upsertManualRelation('小爱', 'Alice', '别名同体').ok, false);
    assert.equal(g.upsertManualRelation('Alice', 'Bob', '   ').ok, false);

    // 覆写已有自动关系 & 新增关系（含 __USER__ 与别名规范化）
    const up1 = g.upsertManualRelation('小爱', '阿鲍', '挚友（手工修正）');
    assert.equal(up1.ok, true);
    assert.equal(up1.from, 'Alice');
    assert.equal(up1.to, 'Bob');
    assert.equal(up1.floor, 4);

    const longLabel = '超长关系'.repeat(40);
    const up2 = g.upsertManualRelation('__USER__', '小爱', `  ${longLabel}  `);
    assert.equal(up2.ok, true);
    assert.equal(up2.from, '__USER__');
    assert.equal(up2.to, 'Alice');
    assert.equal(up2.label.length, 120);

    // 删除自动提取的关系
    const del1 = g.deleteManualRelation('Bob', '__USER__');
    assert.equal(del1.ok, true);

    const snap1 = g.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: ['林东', '__USER__'] });
    assert.equal(snap1.relations.length, 2);
    const rAliceBob = snap1.relations.find(r => r.from === 'Alice' && r.to === 'Bob');
    assert.equal(rAliceBob.label, '挚友（手工修正）');
    assert.equal(rAliceBob.overridden, true);
    const rUserAlice = snap1.relations.find(r => r.from === '__USER__' && r.to === 'Alice');
    assert.equal(rUserAlice.overridden, true);
    assert.equal(snap1.relations.some(r => r.from === 'Bob' && r.to === '__USER__'), false);

    // 持久化往返
    const json = JSON.parse(JSON.stringify(g.toJSON()));
    assert.ok(Array.isArray(json.relationOverrides));
    const gRestored = LongTermEpistemicGraph.fromJSON(json);
    const snapRestored = gRestored.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: ['林东', '__USER__'] });
    assert.equal(snapRestored.relations.length, 2);
    assert.equal(snapRestored.relations.find(r => r.from === 'Alice' && r.to === 'Bob')?.label, '挚友（手工修正）');

    // 清除手工覆写，恢复自动提取结果
    assert.equal(gRestored.clearManualRelationOverride('Alice', 'Bob'), true);
    assert.equal(gRestored.clearManualRelationOverride('Bob', '__USER__'), true);
    const snapCleared = gRestored.getEffectiveStatusSnapshot();
    const restoredAuto = snapCleared.relations.find(r => r.from === 'Alice' && r.to === 'Bob');
    assert.equal(restoredAuto.label, '同学');
    assert.equal(restoredAuto.overridden, undefined);
    assert.equal(snapCleared.relations.find(r => r.from === 'Bob' && r.to === '__USER__')?.label, '警惕');

    // 旧存档兼容（无 relationOverrides 字段）
    const legacyJson = { ...json };
    delete legacyJson.relationOverrides;
    const gLegacy = LongTermEpistemicGraph.fromJSON(legacyJson);
    assert.equal(gLegacy.relationOverrides.size, 0);
}

// ---------------------------------------------------------------------------
// 3. deleteNpc 与 mergeNpc 正确清理/迁移 relationOverrides
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('A', '甲', ['阿甲']);
    g.registerNpc('B', '乙', ['阿乙']);
    g.registerNpc('C', '丙', []);

    g.upsertManualRelation('A', 'B', '旧怨', 2);
    g.upsertManualRelation('A', 'C', '同事', 3);
    g.upsertManualRelation('B', 'C', '上级', 1);
    g.upsertManualRelation('C', 'A', '下属', 4);

    // 合并 A -> B：A->B 应因自环被清除；A->C 迁移为 B->C（floor 3 > 1 覆盖旧 B->C）；C->A 迁移为 C->B
    g.mergeNpc('A', 'B');
    const snapMerged = g.getEffectiveStatusSnapshot();
    assert.equal(snapMerged.relations.some(r => r.from === 'A' || r.to === 'A'), false);
    assert.equal(snapMerged.relations.some(r => r.from === 'B' && r.to === 'B'), false);
    assert.equal(snapMerged.relations.find(r => r.from === 'B' && r.to === 'C')?.label, '同事');
    assert.equal(snapMerged.relations.find(r => r.from === 'C' && r.to === 'B')?.label, '下属');

    // 删除 C：涉及 C 的 relationOverrides 全部清理
    g.deleteNpc('C');
    assert.equal(g.relationOverrides.size, 0);
}

// ---------------------------------------------------------------------------
// 4. index.js 接口与接线检查
// ---------------------------------------------------------------------------
{
    const indexSrc = fs.readFileSync(path.join(rootDir, 'index.js'), 'utf8');
    assert.ok(indexSrc.includes('STATUS_FIELDS.includes(arg2)'), 'clearStatusOverride 应使用 STATUS_FIELDS 支持 items/personality');
    assert.ok(indexSrc.includes('async setStatusOverridesBatch('), 'wandActions 应导出 setStatusOverridesBatch');
    assert.ok(indexSrc.includes('getStatusSnapshot()'), 'wandActions 应导出 getStatusSnapshot');
    assert.ok(indexSrc.includes('async upsertRelation('), 'wandActions 应导出 upsertRelation');
    assert.ok(indexSrc.includes('async deleteRelation('), 'wandActions 应导出 deleteRelation');
    assert.ok(indexSrc.includes('async clearRelationOverride('), 'wandActions 应导出 clearRelationOverride');
    assert.ok(indexSrc.includes('onSaveOverridesBatch:'), 'statusBarController 应透传 onSaveOverridesBatch');
    assert.ok(indexSrc.includes('onUpsertRelation:'), 'statusBarController 应透传 onUpsertRelation');
    assert.ok(indexSrc.includes('onDeleteRelation:'), 'statusBarController 应透传 onDeleteRelation');
    assert.ok(indexSrc.includes('onOpenMemoryPanel: (npcId, tab ='), 'onOpenMemoryPanel 应支持 (npcId, tab)');
    assert.equal(STATUS_FIELDS.length, 7);
}

console.log('verify_panel_redesign_backend: ALL PASSED');
