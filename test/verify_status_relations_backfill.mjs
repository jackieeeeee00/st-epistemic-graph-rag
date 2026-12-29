import assert from 'node:assert/strict';
import {
    LongTermEpistemicGraph,
    normalizeNpcMatchKey,
} from '../long_term_graph_rag.js';
import {
    buildBackfillExtractionRules,
    decodeBatch,
} from '../backfill.js';

// 1. 主角 __USER__ 手改不生效 & 同楼层压制 & 默认楼层过低
{
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: { id: 'ev1', messageId: 1, participants: [] },
        facts: [{ id: 'f1', content: '林东在教室里', keywords: ['教室'], entities: ['林东'] }],
        epistemicGrants: [],
        statusDelta: {
            '林东': {
                location: '教室',
                mood: '平静',
                outfit: '校服',
            },
        },
    });

    // 同楼层(1)手改 __USER__ 单字段，必须压过同楼层 AI 写入 '林东' 的 statusDelta
    const resSingle = g.setManualStatusOverride('__USER__', 'mood', '警惕');
    assert.equal(resSingle.ok, true);
    assert.equal(resSingle.npcId, '__USER__');
    assert.equal(resSingle.floor, 1);

    let snap = g.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: new Set(['林东']) });
    assert.ok(snap.protagonist, 'protagonist snapshot should exist');
    assert.equal(snap.protagonist.mood, '警惕', 'same-floor __USER__ override must beat AI statusDelta on 林东');
    assert.ok(snap.protagonist.overriddenFields.includes('mood'), 'overriddenFields must include mood');
    assert.equal(snap.protagonist.location, '教室', 'non-overridden field falls back to AI statusDelta');

    // 存在更高楼层 messagePresence (floor 5) 与更高楼层该角色事件 (floor 6) 时，批量手改不传 floor 也能覆盖
    g.messagePresence.set(5, new Set(['齐悦涵']));
    await g.ingestEvent({
        event: { id: 'ev6', messageId: 6, participants: [] },
        facts: [{ id: 'f6', content: '林东到达天台', keywords: ['天台'], entities: ['林东'] }],
        epistemicGrants: [],
        statusDelta: {
            '林东': { location: '天台', goal: '巡逻' },
        },
    });

    const resBatch = g.setManualStatusOverridesBatch('__USER__', {
        location: '天台边缘',
        goal: '调查结界',
    });
    assert.equal(resBatch.ok, true);
    assert.equal(resBatch.floor, 6);

    snap = g.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: new Set(['林东']) });
    assert.equal(snap.protagonist.location, '天台边缘');
    assert.equal(snap.protagonist.goal, '调查结界');
    assert.ok(snap.protagonist.overriddenFields.includes('location'));
    assert.ok(snap.protagonist.overriddenFields.includes('goal'));
}

// 2. resolveNpcId 规范化唯一匹配与防误并
{
    assert.equal(normalizeNpcMatchKey('\u200B 齐悦涵（同班同学） '), '齐悦涵');
    assert.equal(normalizeNpcMatchKey('Alice [Mage]'), 'alice');

    const g = new LongTermEpistemicGraph();
    g.ensureNpc('齐悦涵');
    assert.equal(g.resolveNpcId('齐悦涵（同班同学）'), '齐悦涵');
    assert.equal(g.resolveNpcId('齐悦涵 [魔法少女]'), '齐悦涵');
    assert.equal(g.findExistingNpcByNormalizedName('齐悦涵（班长）'), '齐悦涵');

    // 多个不同角色规范化后撞名时（如历史遗留重名条目），绝不误并
    g.npcs.set('苏晚（A）', { id: '苏晚（A）', name: '苏晚（A）', aliases: [] });
    g.npcs.set('苏晚（B）', { id: '苏晚（B）', name: '苏晚（B）', aliases: [] });
    assert.equal(g.findExistingNpcByNormalizedName('苏晚'), null);
    assert.equal(g.resolveNpcId('苏晚（C）'), '苏晚（C）');

    // 单字非中文跳过
    g.ensureNpc('X');
    assert.equal(g.findExistingNpcByNormalizedName('X (clone)'), null);
}

// 3. ingestEvent 数组类型状态 & 别名字段映射
{
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: { id: 'ev_arr', messageId: 1, participants: ['齐悦涵'] },
        facts: [{ id: 'f_arr', content: '齐悦涵带着魔法杖和徽章', keywords: ['魔法杖'], entities: ['齐悦涵'] }],
        epistemicGrants: [],
        status: {
            '齐悦涵': {
                items: ['魔法杖', '徽章', '魔法杖', '  '],
                personality: ['冷静', '傲娇'],
                goals: ['守护城市'],
                clothing: '星月制服',
                emotion: '专注',
            },
            '林东': {
                inventory: ['护身符', '学生证'],
                traits: ['果断', '细心'],
            },
        },
    });

    const snap = g.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: new Set(['林东']) });
    const qi = snap.npcs.find(n => n.id === '齐悦涵');
    assert.ok(qi, '齐悦涵 should be in snapshot npcs');
    assert.equal(qi.items, '魔法杖、徽章');
    assert.equal(qi.personality, '冷静、傲娇');
    assert.equal(qi.goal, '守护城市');
    assert.equal(qi.outfit, '星月制服');
    assert.equal(qi.mood, '专注');
    assert.equal(snap.protagonist.items, '护身符、学生证');
    assert.equal(snap.protagonist.personality, '果断、细心');
}

// 4. backfill.js buildBackfillExtractionRules & decodeBatch status/relations
{
    const rules = buildBackfillExtractionRules({ protagonistName: '林东' });
    assert.ok(rules.includes('"status"'), 'rules should include status schema');
    assert.ok(rules.includes('"relations"'), 'rules should include relations schema');
    assert.ok(rules.includes('战友/并肩作战的伙伴'), 'rules should include implicit relation guidance');

    const batch = [{
        key: 'b1',
        stamp: 's1',
        refs: [[3, 0]],
        book: false,
        text: '第1天夜晚，林东和齐悦涵作为魔法少女在天台并肩作战，齐悦涵紧握星月魔杖，目光坚定。',
    }];

    const raw = JSON.stringify({
        items: [{
            source: 0,
            storyTime: '第1天·夜晚',
            location: '天台',
            facts: [{
                id: 'a',
                content: '林东和齐悦涵在天台并肩作战。',
                quote: '林东和齐悦涵作为魔法少女在天台并肩作战',
                entities: ['林东', '齐悦涵'],
                keywords: ['并肩作战'],
                subtle: false,
                isSecret: false,
                anchor: '',
                requiresAbilities: [],
            }],
            participants: ['齐悦涵'],
            grants: [{
                npcId: '齐悦涵',
                factId: 'a',
                sourceType: 'ACTOR',
                quote: '林东和齐悦涵作为魔法少女在天台并肩作战',
            }],
            status: {
                '齐悦涵': {
                    location: '天台',
                    items: ['星月魔杖', '星月魔杖'],
                    traits: ['坚定', '重情义'],
                    goals: ['击退魔物'],
                },
            },
            relations: [
                { from: '林东', to: '齐悦涵', label: '战友/并肩作战的伙伴' },
                { from: '林东', to: '林东', label: '无效自环' },
                { from: ' ', to: '齐悦涵', label: '无效空源' },
            ],
        }],
    });

    const decoded = decodeBatch(raw, batch);
    assert.equal(decoded.length, 1);
    assert.deepEqual(decoded[0].status, {
        '齐悦涵': {
            location: '天台',
            goal: '击退魔物',
            items: '星月魔杖',
            personality: '坚定、重情义',
        },
    });
    assert.deepEqual(decoded[0].relations, [
        { from: '林东', to: '齐悦涵', label: '战友/并肩作战的伙伴' },
    ]);

    const g = new LongTermEpistemicGraph();
    await g.ingestEvent(decoded[0]);
    const snap = g.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: new Set(['林东']) });
    const qi = snap.npcs.find(n => n.id === '齐悦涵');
    assert.ok(qi);
    assert.equal(qi.items, '星月魔杖');
    assert.equal(qi.personality, '坚定、重情义');
    assert.equal(qi.goal, '击退魔物');
    assert.ok(snap.relations.some(r => r.from === '__USER__' && r.to === '齐悦涵' && r.label === '战友/并肩作战的伙伴'));
}

console.log('ALL STATUS RELATIONS BACKFILL VERIFICATIONS PASSED');
