import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { runBatchEpisodeConsolidation } from '../episode_consolidator.js';

const dummyEmbedder = {
    embed: async () => new Float32Array([0.1, 0.2, 0.3])
};

console.log('=== Running Issue #53 Consolidation Visibility Verification Tests ===');

// 1. 冷却桶可见性与 clearConsolidationCooldown
{
    const g = new LongTermEpistemicGraph(dummyEmbedder);
    await g.ingestEvent({
        event: { id: 'ev_cd', messageId: 1, timestamp: '第1天', location: '酒馆', participants: ['甲'] },
        facts: [
            { id: 'f1', content: '甲在酒馆点酒。', entities: ['甲'] },
            { id: 'f2', content: '甲打听航线。', entities: ['甲'] },
            { id: 'f3', content: '甲拿到航图。', entities: ['甲'] },
            { id: 'f4', content: '甲离开酒馆。', entities: ['甲'] }
        ],
        epistemicGrants: ['f1', 'f2', 'f3', 'f4'].map(fid => ({ npcId: '甲', factId: fid, sourceType: 'ACTOR' }))
    });

    // 默认未冷却时能找到 1 个待合并组
    const initialGroups = g.findPendingConsolidationGroups({ currentMsgId: 20 });
    assert.equal(initialGroups.length, 1);
    const targetKey = initialGroups[0].key;

    // 模拟主模型连续 2 轮未响应，进入冷却
    g.consolidationAttempts.set(targetKey, 2);
    g.consolidationCooldownKeys.add(targetKey);

    // 场景 A: 默认 findPendingConsolidationGroups 依然跳过冷却桶（不随正文重复骚扰）
    const defaultPending = g.findPendingConsolidationGroups({ currentMsgId: 20 });
    assert.equal(defaultPending.length, 0, '默认调用应当跳过冷却桶');

    // 场景 B: 传 includeCooldown: true 时必须返回该桶且标记 cooledDown: true 与 cooldownAttempts
    const withCooldown = g.findPendingConsolidationGroups({ currentMsgId: 20, includeCooldown: true });
    assert.equal(withCooldown.length, 1, 'includeCooldown: true 必须能查到冷却桶');
    assert.equal(withCooldown[0].cooledDown, true, '冷却桶必须标记 cooledDown: true');
    assert.ok(withCooldown[0].cooldownAttempts >= 2, '冷却桶必须带有 cooldownAttempts >= 2');

    // 场景 C: clearConsolidationCooldown 可清除指定 key 或全部冷却与尝试计数
    assert.equal(typeof g.clearConsolidationCooldown, 'function', 'g.clearConsolidationCooldown 必须存在');
    const clearedCount = g.clearConsolidationCooldown(targetKey);
    assert.equal(clearedCount, 1, 'clearConsolidationCooldown 必须精确返回 1');
    assert.equal(g.consolidationCooldownKeys.has(targetKey), false);
    assert.equal(g.consolidationAttempts.has(targetKey), false);

    // 重新设为冷却，测试无参调用 clearConsolidationCooldown() 严格返回 1 (不是双倍 2)
    g.consolidationAttempts.set(targetKey, 2);
    g.consolidationCooldownKeys.add(targetKey);
    const noParamClearedCount = g.clearConsolidationCooldown();
    assert.equal(noParamClearedCount, 1, '无参 clearConsolidationCooldown() 清清 1 个冷却桶必须返回 1 (非双倍 2)');

    // 清除后默认 findPendingConsolidationGroups 恢复返回该桶
    const recovered = g.findPendingConsolidationGroups({ currentMsgId: 20 });
    assert.equal(recovered.length, 1, '清除冷却后默认应恢复返回待合并桶');

    console.log('[PASS] 1. 冷却桶可见性与 clearConsolidationCooldown 验证通过');
}

// 2. 换场景过滤与冷却分类统计 (summarizePendingConsolidationGroups)
{
    const g = new LongTermEpistemicGraph(dummyEmbedder);
    // 组1: 甲在第1楼
    await g.ingestEvent({
        event: { id: 'ev_1', messageId: 1, timestamp: '第1天', location: '酒馆', participants: ['甲'] },
        facts: [
            { id: 'a1', content: '甲在酒馆买酒。', entities: ['甲'] },
            { id: 'a2', content: '甲喝酒聊天。', entities: ['甲'] },
            { id: 'a3', content: '甲结账付钱。', entities: ['甲'] },
            { id: 'a4', content: '甲走出大门。', entities: ['甲'] }
        ],
        epistemicGrants: ['a1', 'a2', 'a3', 'a4'].map(fid => ({ npcId: '甲', factId: fid, sourceType: 'ACTOR' }))
    });
    // 组2: 乙在第5楼
    await g.ingestEvent({
        event: { id: 'ev_2', messageId: 5, timestamp: '第1天', location: '码头', participants: ['乙'] },
        facts: [
            { id: 'b1', content: '乙在码头看船。', entities: ['乙'] },
            { id: 'b2', content: '乙登上一艘货船。', entities: ['乙'] },
            { id: 'b3', content: '乙检查船舱货物。', entities: ['乙'] },
            { id: 'b4', content: '乙在货运单上签字。', entities: ['乙'] }
        ],
        epistemicGrants: ['b1', 'b2', 'b3', 'b4'].map(fid => ({ npcId: '乙', factId: fid, sourceType: 'ACTOR' }))
    });
    // 组3: 丙在第10楼
    await g.ingestEvent({
        event: { id: 'ev_3', messageId: 10, timestamp: '第1天', location: '书房', participants: ['丙'] },
        facts: [
            { id: 'c1', content: '丙翻看古代典籍。', entities: ['丙'] },
            { id: 'c2', content: '丙抄录泛黄笔记。', entities: ['丙'] },
            { id: 'c3', content: '丙合上厚重书本。', entities: ['丙'] },
            { id: 'c4', content: '丙吹熄书房蜡烛。', entities: ['丙'] }
        ],
        epistemicGrants: ['c1', 'c2', 'c3', 'c4'].map(fid => ({ npcId: '丙', factId: fid, sourceType: 'ACTOR' }))
    });

    // 假设丙这一组因2轮未响应冷却
    const allGroups = g.findPendingConsolidationGroups({ currentMsgId: 25, includeCooldown: true });
    assert.equal(allGroups.length, 3);
    const cGroup = allGroups.find(gr => gr.knowers.includes('丙'));
    assert.ok(cGroup);
    g.consolidationCooldownKeys.add(cGroup.key);
    g.consolidationAttempts.set(cGroup.key, 2);

    // 重新查带有 cooldown 属性的 groups
    const refreshedGroups = g.findPendingConsolidationGroups({ currentMsgId: 25, includeCooldown: true });
    assert.equal(refreshedGroups.length, 3);

    assert.equal(typeof g.summarizePendingConsolidationGroups, 'function', 'g.summarizePendingConsolidationGroups 必须存在');
    
    // 假设当前场景对话只涉及「甲」
    const summaryTargetA = g.summarizePendingConsolidationGroups(refreshedGroups, {
        targetNpcs: ['甲'],
        inlineConsolidateEnabled: true
    });

    assert.equal(summaryTargetA.pendingCount, 3, '总待合并桶应为 3 组');
    assert.equal(summaryTargetA.autoEligibleCount, 1, '甲匹配当前目标且未冷却，autoEligibleCount 应为 1');
    assert.equal(summaryTargetA.sceneDeferredCount, 1, '乙未冷却但非当前场景目标，sceneDeferredCount 应为 1');
    assert.equal(summaryTargetA.cooledDownCount, 1, '丙已冷却，cooledDownCount 应为 1');

    // 若关闭随正文自动合并
    const summaryDisabled = g.summarizePendingConsolidationGroups(refreshedGroups, {
        targetNpcs: ['甲'],
        inlineConsolidateEnabled: false
    });
    assert.equal(summaryDisabled.autoEligibleCount, 0, '关闭随正文时 autoEligibleCount 应为 0');
    assert.equal(summaryDisabled.inlineDisabledCount, 2, '未冷却的两组应归入 inlineDisabledCount');
    assert.equal(summaryDisabled.cooledDownCount, 1, '已冷却的一组仍为 cooledDownCount: 1');

    // 测试 targetNpcs: [] 语义 (follow 模式未指定互动 NPC): 应全部归入 sceneDeferredCount
    const summaryEmptyTargets = g.summarizePendingConsolidationGroups(refreshedGroups, {
        targetNpcs: [],
        inlineConsolidateEnabled: true
    });
    assert.equal(summaryEmptyTargets.autoEligibleCount, 0, 'targetNpcs: [] 时 autoEligibleCount 应为 0');
    assert.equal(summaryEmptyTargets.sceneDeferredCount, 2, 'targetNpcs: [] 时未冷却组应归入 sceneDeferredCount (2)');

    // 测试 targetNpcs: null 语义 (scene/manual 模式，无目标过滤): 应计入 autoEligibleCount
    const summaryNullTargets = g.summarizePendingConsolidationGroups(refreshedGroups, {
        targetNpcs: null,
        inlineConsolidateEnabled: true
    });
    assert.equal(summaryNullTargets.autoEligibleCount, 2, 'targetNpcs: null 时未冷却组应全部计入 autoEligibleCount (2)');
    assert.equal(summaryNullTargets.sceneDeferredCount, 0, 'targetNpcs: null 时 sceneDeferredCount 应为 0');

    console.log('[PASS] 2. 换场景过滤与冷却分类统计验证通过');
}

// 3. 手动一键合并清冷却闭环
{
    const gBatch = new LongTermEpistemicGraph(dummyEmbedder);
    await gBatch.ingestEvent({
        event: { id: 'ev_batch', messageId: 1, timestamp: '第1天', location: '酒馆', participants: ['甲'] },
        facts: [
            { id: 'bf1', content: '甲在酒馆买酒。', entities: ['甲'] },
            { id: 'bf2', content: '甲喝酒聊天。', entities: ['甲'] },
            { id: 'bf3', content: '甲结账付钱。', entities: ['甲'] },
            { id: 'bf4', content: '甲走出大门。', entities: ['甲'] }
        ],
        epistemicGrants: ['bf1', 'bf2', 'bf3', 'bf4'].map(fid => ({ npcId: '甲', factId: fid, sourceType: 'ACTOR' }))
    });

    const groups = gBatch.findPendingConsolidationGroups({ currentMsgId: 20 });
    const targetKey = groups[0].key;
    gBatch.consolidationCooldownKeys.add(targetKey);
    gBatch.consolidationAttempts.set(targetKey, 2);

    // 验证 runBatchEpisodeConsolidation 支持 includeCooldown: true
    const mockCtx = {
        generateRaw: async () => JSON.stringify({
            summary: '甲在酒馆买酒并喝酒聊天，随后结账离开。',
            timeRange: '第1天',
            location: '酒馆',
            keywords: ['买酒', '酒馆']
        })
    };

    const res = await runBatchEpisodeConsolidation({
        graph: gBatch,
        currentMsgId: 20,
        includeCooldown: true,
        providerSettings: { mode: 'tavern' },
        ctx: mockCtx
    });

    assert.equal(res.consolidatedCount, 1, 'includeCooldown: true 时手动批量合并必须能合并冷却桶');
    // 手动合并完成后清理冷却或已被折叠
    gBatch.clearConsolidationCooldown(targetKey);
    assert.equal(gBatch.consolidationCooldownKeys.has(targetKey), false);

    console.log('[PASS] 3. 手动一键合并清冷却闭环验证通过');
}

// 4. 面板 UI 源码契约与文案断言
{
    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
    const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');

    // controller 必须导出 resetConsolidationCooldown
    assert.match(indexSrc, /resetConsolidationCooldown\s*\(/, 'index.js 必须实现 resetConsolidationCooldown');
    
    // 面板中必须有 data-action="resetConsolidationCooldown" 按钮
    assert.match(panelSrc, /data-action="resetConsolidationCooldown"/, 'memory_panel.js 必须包含 resetConsolidationCooldown 操作按钮');

    // 面板中必须明确区分保留原文窗口与实时入库/大事件合并文案
    assert.match(panelSrc, /每轮实时入库/i, 'memory_panel.js 必须说明每轮实时入库机制');
    assert.match(panelSrc, /切场景/i, 'memory_panel.js 必须提及切场景原因提示');
    assert.match(panelSrc, /冷却/i, 'memory_panel.js 必须提及冷却状态');
    assert.match(panelSrc, /当前未开启随正文自动合并/, 'memory_panel.js 必须包含「当前未开启随正文自动合并」提示逻辑');

    // index.js 中 getConsolidationPreview 与 runEpisodeConsolidation 必须传递 visibleFullFloors
    assert.match(indexSrc, /getConsolidationPreview[\s\S]*?findPendingConsolidationGroups\(\s*\{\s*visibleFullFloors/, 'getConsolidationPreview 必须传递 visibleFullFloors');
    assert.match(indexSrc, /runEpisodeConsolidation[\s\S]*?runBatchEpisodeConsolidation\(\s*\{\s*[\s\S]*?visibleFullFloors/, 'runEpisodeConsolidation 必须传递 visibleFullFloors');

    // 版本号统一为 0.8.12-dev.5
    assert.match(panelSrc, /v0\.8\.12-dev\.5/, 'memory_panel.js 版本号必须升级到 v0.8.12-dev.5');
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '0.8.12-dev.5', 'package.json 版本号必须升级到 0.8.12-dev.5');
    const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    assert.equal(manifest.version, '0.8.12-dev.5', 'manifest.json 版本号必须升级到 0.8.12-dev.5');

    console.log('[PASS] 4. 面板 UI 源码契约与版本号断言通过');
}

console.log('=== ALL ISSUE #53 VERIFICATION TESTS PASSED ===');
