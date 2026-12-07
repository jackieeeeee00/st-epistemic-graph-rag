import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';

function source(file) {
    return fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
}

console.log('=== 验证 NPC 角色合并 (Graph API, UI 面板与防护门禁) ===');

// 1. 图谱底层单元断言
const graph = new LongTermEpistemicGraph();

// 注册三位角色
graph.registerNpc('Amo', '阿莫', ['小莫', '莫医师']);
graph.registerNpc('Researcher Mo', '莫研究员', ['莫组长']);
graph.registerNpc('Conan', '柯南', ['小柯']);

graph.setAbilities('Amo', ['急救', '暗号解密']);
graph.setAbilities('Researcher Mo', ['基因测序', '暗号解密']);

// 事例1：Amo 独享私密事实
const f1 = {
    id: 'fact-amo-1',
    content: '阿莫将核心钥匙藏在休眠仓B4侧盖。',
    entities: ['Amo', '休眠仓B4'],
    keywords: ['钥匙']
};
graph.facts.set(f1.id, f1);
graph.knowledgeEdges.set('Amo', new Map([
    [f1.id, { factId: f1.id, sourceType: 'secret', confidence: 1.0, learnedAtMsg: 5 }]
]));

// 事例2：Mo 独享公开事实
const f2 = {
    id: 'fact-mo-1',
    content: '莫研究员掌握了实验基地的最高安防口令。',
    entities: ['Researcher Mo', '安防口令'],
    keywords: ['口令']
};
graph.facts.set(f2.id, f2);
graph.knowledgeEdges.set('Researcher Mo', new Map([
    [f2.id, { factId: f2.id, sourceType: 'WITNESS', confidence: 1.0, learnedAtMsg: 10 }]
]));

// 事例3：Amo 与 Mo 共享事实
const f3 = {
    id: 'fact-shared-1',
    content: '三号通道的液压门只能在午夜十二点开启。',
    entities: ['Amo', 'Researcher Mo'],
    keywords: ['三号通道']
};
graph.facts.set(f3.id, f3);
graph.knowledgeEdges.get('Amo').set(f3.id, { factId: f3.id, sourceType: 'HEARSAY', confidence: 0.8, learnedAtMsg: 2 });
graph.knowledgeEdges.get('Researcher Mo').set(f3.id, { factId: f3.id, sourceType: 'WITNESS', confidence: 1.0, learnedAtMsg: 3 });

// 事例4：Conan 的独立事实
const f4 = {
    id: 'fact-conan-1',
    content: '柯南一直在监控室值班，从未离开。',
    entities: ['Conan'],
    keywords: ['监控室']
};
graph.facts.set(f4.id, f4);
graph.knowledgeEdges.set('Conan', new Map([
    [f4.id, { factId: f4.id, sourceType: 'WITNESS', confidence: 1.0, learnedAtMsg: 1 }]
]));

// 事件与在场记录
graph.events.set('ev-1', {
    id: 'ev-1',
    messageId: 5,
    participants: ['Amo', 'Conan'],
    userMsgPresent: ['Amo']
});

graph.messagePresence.set(5, new Set(['Amo', 'Conan']));

// 验证异常处理：合并自身 / 不存在的角色 / 处于背景角色的角色
assert.throws(() => graph.previewMergeNpc('Amo', 'Amo'), /不能将角色合并到自身/);
assert.throws(() => graph.previewMergeNpc('NonExistent', 'Researcher Mo'), /不存在/);

graph.archiveNpc('Conan');
assert.throws(() => graph.previewMergeNpc('Amo', 'Conan'), /在背景角色中/);
graph.restoreNpc('Conan');

// 预览合并 Amo -> Researcher Mo
const preview = graph.previewMergeNpc('Amo', 'Researcher Mo');
assert.equal(preview.sourceId, 'Amo');
assert.equal(preview.targetId, 'Researcher Mo');
assert.equal(preview.sourceMemoryCount, 2);
assert.equal(preview.targetMemoryCount, 2);
assert.equal(preview.overlapMemoryCount, 1);
assert.equal(preview.mergedMemoryCount, 3);
assert.deepEqual(preview.mergedAbilities, ['基因测序', '暗号解密', '急救']);
assert.ok(preview.addedAliases.includes('阿莫'));
assert.ok(preview.addedAliases.includes('Amo'));
assert.ok(preview.addedAliases.includes('小莫'));

// 执行合并
const mergeRes = graph.mergeNpc('Amo', 'Researcher Mo');
assert.equal(mergeRes.ok, true);

// 断言：Amo 不再存在
assert.equal(graph.npcs.has('Amo'), false);
assert.equal(graph.knowledgeEdges.has('Amo'), false);

// 断言：Researcher Mo 继承别名与专长
const moNpc = graph.npcs.get('Researcher Mo');
assert.ok(moNpc.aliases.includes('阿莫'));
assert.ok(moNpc.aliases.includes('Amo'));
assert.ok(moNpc.aliases.includes('小莫'));
assert.deepEqual(moNpc.abilities, ['基因测序', '暗号解密', '急救']);

// 断言：旧别名与旧 ID resolve 重定向
assert.equal(graph.resolveNpcId('Amo'), 'Researcher Mo');
assert.equal(graph.resolveNpcId('阿莫'), 'Researcher Mo');
assert.equal(graph.resolveNpcId('小莫'), 'Researcher Mo');

// 断言：知识边正确转移与优先级保留 (f3 重合时 observation 胜出 HEARSAY)
const moEdges = graph.knowledgeEdges.get('Researcher Mo');
assert.equal(moEdges.size, 3);
assert.ok(moEdges.has('fact-amo-1'));
assert.ok(moEdges.has('fact-mo-1'));
assert.ok(moEdges.has('fact-shared-1'));
assert.equal(moEdges.get('fact-shared-1').sourceType, 'WITNESS');

// 断言：事件参与者与在场记录映射
const ev1 = graph.events.get('ev-1');
assert.deepEqual(ev1.participants, ['Researcher Mo', 'Conan']);
assert.deepEqual(ev1.userMsgPresent, ['Researcher Mo']);
const presence5 = graph.messagePresence.get(5);
assert.ok(presence5.has('Researcher Mo'));
assert.ok(!presence5.has('Amo'));

// 断言：事实实体及 entities 派生索引重建
assert.deepEqual(graph.facts.get('fact-amo-1').entities, ['Researcher Mo', '休眠仓B4']);
assert.ok(graph.entities.get('Researcher Mo').has('fact-amo-1'));

// 断言：第三人 Conan 隔离性（不泄漏 Amo 秘密，事实数依然为 1）
const conanEdges = graph.knowledgeEdges.get('Conan');
assert.equal(conanEdges.size, 1);
assert.ok(conanEdges.has('fact-conan-1'));
assert.ok(!conanEdges.has('fact-amo-1'));

console.log('[PASS] LongTermEpistemicGraph mergeNpc core logic');

// 2. 模拟 index.js 面板动作 (wandActions) 门禁与状态保护
const context = { chatId: 'chat-100' };
const saves = [];
const api = vm.runInNewContext(source('index.js') + `
    activeGraphChatId = 'chat-100';
    persistCurrentGraph = async (id, opts) => recordSave(id, opts);
    updateStatus = () => {};
    ({ actions: wandActions, graph });
`, {
    ...backfill, console, jQuery() {}, getContext: () => context, extension_settings: {},
    LongTermEpistemicGraph, GraphStorage: class {}, EmbeddingService: class {},
    recordSave: (id, opts) => saves.push({ id, opts }), refreshMemoryPanel() {},
});

const a = api.actions;

// 在沙箱中初始化测试 NPC
api.graph.registerNpc('CharA', '角色A', ['小A']);
api.graph.registerNpc('CharB', '角色B', ['小B']);

// 正常预览与确认合并
const prevRes = await a.previewMergeNpc('CharA', 'CharB');
assert.equal(prevRes.chatId, 'chat-100');
assert.equal(prevRes.sourceId, 'CharA');
assert.equal(prevRes.targetId, 'CharB');

const confirmRes = await a.confirmMergeNpc({
    token: prevRes.token,
    sourceId: 'CharA',
    targetId: 'CharB'
});
assert.equal(confirmRes.targetId, 'CharB');
assert.equal(api.graph.npcs.has('CharA'), false);
assert.equal(api.graph.resolveNpcId('角色A'), 'CharB');

// 验证重复使用旧 token 或不同 token 会抛错
await assert.rejects(
    a.confirmMergeNpc({ token: prevRes.token, sourceId: 'CharA', targetId: 'CharB' }),
    /请先选择目标角色并预览/
);

// 验证聊天切换门禁
api.graph.registerNpc('CharC', '角色C', []);
api.graph.registerNpc('CharD', '角色D', []);
const prevSwitch = await a.previewMergeNpc('CharC', 'CharD');
context.chatId = 'chat-200'; // 模拟切聊天
await assert.rejects(
    a.confirmMergeNpc({ token: prevSwitch.token, sourceId: 'CharC', targetId: 'CharD' }),
    /合并预览已失效/
);

console.log('[PASS] wandActions mergeNpc guards and chat isolation');
console.log('=== NPC 合并全部单元断言验证通过 ===');
