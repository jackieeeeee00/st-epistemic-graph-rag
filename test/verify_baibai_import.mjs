import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
    NARRATIVE_STRIP_RE,
    QUERY_NOISE_TAG_RE,
    DEFAULT_ASSISTANT_NOISE_TAGS,
    extractAssistantStoryText,
    floorStamp,
    planSources,
    nextBatch,
    updateCoverage,
} from '../backfill.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as providerApi from '../provider_api.js';
import * as worldbookSeed from '../worldbook_seed.js';
import * as shujukuImport from '../shujuku_import.js';
import * as baibaiImporter from '../baibai_importer.js';
import {
    detectBaiBaiBookSource,
    previewBaiBaiImport,
    importBaiBaiToGraph,
    formatAffinityInner,
    formatAffinityOuter,
} from '../baibai_importer.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { EmbeddingService } from '../embedding_service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function createGraph() {
    return new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
}

function assertGraphInvariants(graph, label = '') {
    for (const [fid, fact] of graph.facts.entries()) {
        const hasHolder = graph.hasFactHolderAtFloor(fid, Infinity);
        if (fact.narratorBackground === true) {
            assert.equal(hasHolder, false, `[${label}] 旁白背景事实 ${fid} 不得拥有任何知情边`);
        }
        if (hasHolder) {
            assert.notEqual(fact.narratorBackground, true, `[${label}] 有知情边的事实 ${fid} 不得标为 narratorBackground`);
        }
    }
}

function createSampleChat() {
    return [
        // #0 种子叶子（Carryover）
        {
            is_user: false,
            is_system: false,
            name: '系统',
            mes: '开局前史。',
            swipe_id: 0,
            extra: {
                bbs_leaf: {
                    id: 'leaf_seed0',
                    text: '三年前主角林东曾在旧港区救过苏晚。',
                    seed: true,
                    createdAt: 1000,
                    v: 1,
                    timeStart: '三年前',
                    delta: {
                        sceneFocus: {
                            situation: '前史背景',
                            participants: ['苏晚'],
                        },
                        protagonist: {
                            gender: '男',
                            age: '26',
                            identity: '私家侦探',
                            appearance: '风衣短发',
                        },
                    },
                },
            },
        },
        // #1 普通 AI 楼层：含 NPC add + affinityInner: 0 + locationPath + items + plans + lifeDetails + knowledge add + varOps
        {
            is_user: false,
            is_system: false,
            name: '旁白',
            mes: '雨夜，林东推开滨江区302室的门，苏晚与沈默正在桌旁等候。<bbs_start>{"t":1}</bbs_start><bbs_end>{"ok":1}</bbs_end>',
            swipe_id: 0,
            extra: {
                bbs_leaf: {
                    id: 'leaf_1',
                    text: '雨夜，林东在302室与苏晚、沈默会面，苏晚递来旧钥匙。',
                    createdAt: 2000,
                    swipe: 0,
                    timeStart: '2026-05-01 20:00',
                    timeEnd: '2026-05-01 20:30',
                    v: 1,
                    delta: {
                        locationPath: ['杭州市', '滨江区', '302室'],
                        sceneFocus: {
                            situation: '三人雨夜接头',
                            participants: ['林东', '苏晚', '沈默'],
                            tension: '低',
                            pendingBeat: '核对旧钥匙编号',
                        },
                        protagonist: {
                            outfit: '深灰色风衣',
                            condition: '淋湿但清醒',
                        },
                        npcs: {
                            add: [
                                {
                                    name: '苏晚',
                                    gender: '女',
                                    age: '25',
                                    title: '档案员',
                                    relation: '合作者',
                                    outfit: '米色针织衫',
                                    condition: '镇定',
                                    important: true,
                                    affinityInner: 0,
                                    affinityOuter: 0,
                                    affinityNote: '暂时观望态度',
                                },
                                {
                                    name: '沈默',
                                    title: '线人',
                                    relation: '旧相识',
                                    affinityInner: -1,
                                    affinityOuter: 1,
                                },
                                {
                                    name: '主角',
                                    desc: '应被过滤绝不建为NPC',
                                },
                            ],
                        },
                        items: {
                            add: [
                                { name: '黄铜钥匙', desc: '刻有07号', qty: 1, carried: true },
                                { name: '密封档案袋', desc: '需钥匙开启', qty: 1, carried: false, location: '书柜顶层' },
                            ],
                        },
                        scenes: {
                            add: [
                                { path: ['杭州市', '滨江区', '302室'], desc: '窗外正下暴雨的旧公寓客厅。' },
                            ],
                        },
                        plans: {
                            add: [
                                { kind: 'plan', content: '明天前往旧港区档案室核实07号柜', targetTime: '2026-05-02' },
                            ],
                        },
                        lifeDetails: {
                            add: [
                                { subject: 'user', text: '林东喝黑咖啡不加糖', tier: 'pinned' },
                                { subject: '苏晚', text: '左手戴着银色细戒', tier: 'active' },
                            ],
                        },
                        knowledge: [
                            { op: 'add', subject: '苏晚', text: '林东其实是当年调查员的弟子' },
                            { op: 'add', subject: '沈默', text: '林东昨晚去过码头' },
                        ],
                        varOps: [
                            { op: 'set', path: 'clue.count', value: 1 },
                            { op: 'assign', path: 'flags', key: 'metSu', value: true },
                        ],
                    },
                },
            },
        },
        // #2 番外楼（bbs_omit: true）— 必须跳过
        {
            is_user: false,
            is_system: false,
            name: '番外',
            mes: '平行世界番外。',
            swipe_id: 0,
            extra: {
                bbs_omit: true,
                bbs_leaf: {
                    id: 'leaf_omit',
                    text: '这是番外楼不应被导入',
                    createdAt: 2500,
                    v: 1,
                    delta: {},
                },
            },
        },
        // #3 串页旧叶子（leaf.swipe: 0 !== msg.swipe_id: 1）— 必须跳过
        {
            is_user: false,
            is_system: false,
            name: '旁白',
            mes: '重新生成后的当前页正文。',
            swipe_id: 1,
            extra: {
                bbs_leaf: {
                    id: 'leaf_stale',
                    text: '旧页叶子不应导入',
                    createdAt: 3000,
                    swipe: 0,
                    v: 1,
                    delta: {},
                },
            },
        },
        // #4 普通 AI 楼层：plan update/resolve + knowledge update/remove + items update/remove + varOps add
        {
            is_user: false,
            is_system: false,
            name: '旁白',
            mes: '林东与苏晚核对了编号，沈默中途离场。',
            swipe_id: 0,
            extra: {
                bbs_leaf: {
                    id: 'leaf_4',
                    text: '核对确认07号柜属于旧港区；沈默已离开。',
                    createdAt: 4000,
                    swipe: 0,
                    timeEnd: '2026-05-01 21:00',
                    v: 1,
                    delta: {
                        location: '302室阳台',
                        sceneFocus: {
                            situation: '复盘线索',
                            participants: ['苏晚'],
                        },
                        items: {
                            update: [
                                { name: '黄铜钥匙', qty: 2, desc: '配了备用钥匙' },
                            ],
                            remove: ['密封档案袋'],
                        },
                        plans: {
                            update: [
                                { id: 'plan:leaf_1#0', content: '改在明天清晨出发去旧港区', targetTime: '2026-05-02 07:00' },
                            ],
                            resolve: [
                                { id: 'plan:leaf_1#0', outcome: 'done', reason: '已完成核实' },
                            ],
                        },
                        knowledge: [
                            { op: 'update', id: 'know:leaf_1#0', text: '林东不仅是弟子，还持有原始档案复印件' },
                            { op: 'remove', id: 'know:leaf_1#1' },
                        ],
                        varOps: [
                            { op: 'add', path: 'clue.count', delta: 2 },
                        ],
                    },
                },
            },
        },
        // #5 未被柏宝书覆盖的后续楼层
        {
            is_user: false,
            is_system: false,
            name: '旁白',
            mes: '第5楼未整理正文：林东独自回到旅馆。',
            swipe_id: 0,
            extra: {},
        },
    ];
}

function makeMockApi(chat, chatId, { snapshotVars = { clue: { count: 99 }, fromApi: true }, overrideVersion = '1.3.7' } = {}) {
    return {
        apiVersion: 1,
        pluginVersion: overrideVersion,
        getSnapshot() {
            const missingAiFloors = [];
            for (let i = 0; i < chat.length; i++) {
                const m = chat[i];
                if (m.extra?.bbs_omit) continue;
                const leaf = m.extra?.bbs_leaf;
                const valid = leaf && (leaf.swipe ?? 0) === (m.swipe_id ?? 0);
                if (!m.is_user && !m.is_system && !valid) missingAiFloors.push(i);
            }
            return {
                apiVersion: 1,
                pluginVersion: overrideVersion,
                chat: { id: chatId, characterName: '苏晚', groupId: null, length: chat.length },
                coverage: { complete: missingAiFloors.length === 0, missingAiFloors },
                vars: snapshotVars,
            };
        },
        getFloor(floor) {
            const m = chat[floor];
            if (!m) return null;
            const leaf = m.extra?.bbs_leaf;
            const stored = Boolean(leaf);
            const valid = stored && (leaf.swipe ?? 0) === (m.swipe_id ?? 0);
            return {
                apiVersion: 1,
                pluginVersion: overrideVersion,
                chat: { id: chatId, characterName: '苏晚', groupId: null, length: chat.length },
                floor,
                role: m.is_user ? 'user' : 'assistant',
                name: m.name,
                omitted: Boolean(m.extra?.bbs_omit),
                body: m.mes,
                memory: stored ? {
                    stored: true,
                    valid,
                    id: leaf.id,
                    summary: leaf.text,
                    delta: leaf.delta,
                    timeStart: leaf.timeStart ?? null,
                    timeEnd: leaf.timeEnd ?? null,
                    timeLabel: leaf.timeLabel ?? null,
                    createdAt: leaf.createdAt ?? null,
                } : {
                    stored: false, valid: false, id: null, summary: null, delta: null,
                    timeStart: null, timeEnd: null, timeLabel: null, createdAt: null,
                },
            };
        },
    };
}

// =========================================================================
// 1. backfill.js 噪声标签清洗
// =========================================================================
{
    console.log('--- 1. backfill.js 清洗 <bbs_*> 标签 ---');
    for (const tag of ['bbs_start', 'bbs_end', 'bbs_items', 'bbs_vars']) {
        assert.ok(DEFAULT_ASSISTANT_NOISE_TAGS.includes(tag), `DEFAULT_ASSISTANT_NOISE_TAGS 应包含 ${tag}`);
    }
    const sample = '正文甲<bbs_start>{"a":1}</bbs_start>正文乙<bbs_items>x</bbs_items><bbs_vars>y</bbs_vars><bbs_end>z</bbs_end>正文丙';
    assert.equal(sample.replace(NARRATIVE_STRIP_RE, ''), '正文甲正文乙正文丙');
    assert.equal(sample.replace(QUERY_NOISE_TAG_RE, ''), '正文甲正文乙正文丙');
    assert.equal(extractAssistantStoryText(sample).text, '正文甲正文乙正文丙');
}

// =========================================================================
// 2. 在线 API 读取、无插件直读回退、跨聊天 chat.id 降级
// =========================================================================
{
    console.log('--- 2. STBaiBaiBook API / chat_extra 回退 / 跨聊天隔离 ---');
    const chat = createSampleChat();
    const ctx = {
        chat,
        chatId: 'chat_001',
        name1: '林东',
        getCurrentChatId: () => 'chat_001',
        chatMetadata: {
            baibai_book: {
                summaries: [{ id: 'sum_l1', text: '不应被导入的 L1 总结' }],
            },
        },
    };

    const api = makeMockApi(chat, 'chat_001');
    const detApi = detectBaiBaiBookSource(ctx, { api });
    assert.equal(detApi.sourceMode, 'api');
    assert.equal(detApi.pluginVersion, '1.3.7');
    assert.deepEqual(detApi.omittedFloors, [2]);
    assert.deepEqual(detApi.staleSwipeFloors, [3]);
    assert.deepEqual(detApi.missingAiFloors, [3, 5]);
    assert.equal(detApi.leaves.length, 3); // leaf_seed0, leaf_1, leaf_4
    assert.equal(detApi.hasVars, true);

    // 无插件直读回退
    const detExtra = detectBaiBaiBookSource(ctx, { api: null });
    assert.equal(detExtra.sourceMode, 'chat_extra');
    assert.equal(detExtra.pluginVersion, null);
    assert.equal(detExtra.leaves.length, 3);
    assert.deepEqual(detExtra.omittedFloors, [2]);
    assert.deepEqual(detExtra.staleSwipeFloors, [3]);
    assert.ok(detExtra.missingAiFloors.includes(3) && detExtra.missingAiFloors.includes(5));

    // 跨聊天 API 拒绝并降级
    const wrongApi = makeMockApi(chat, 'chat_OTHER');
    const detCross = detectBaiBaiBookSource(ctx, { api: wrongApi });
    assert.equal(detCross.sourceMode, 'chat_extra');
    assert.ok(detCross.warnings.some(w => w.includes('不一致')));
    assert.equal(detCross.leaves.length, 3);
}

// =========================================================================
// 3. 字段映射、affinityInner: 0、防读心、plans 链、knowledge add/update/remove、seed、vars
// =========================================================================
{
    console.log('--- 3. 完整字段映射与防读心/认知隔离 ---');
    assert.equal(formatAffinityInner(0), '中性');
    assert.equal(formatAffinityOuter(0), '中性');
    assert.equal(formatAffinityInner(-1), '不喜欢');
    assert.equal(formatAffinityOuter(1), '友善亲近');

    const chat = createSampleChat();
    const ctx = {
        chat,
        chatId: 'chat_001',
        name1: '林东',
        getCurrentChatId: () => 'chat_001',
        chatMetadata: {
            baibai_book: {
                summaries: [{ id: 'sum_l1', text: '绝不能出现在图谱中的L1总结' }],
            },
        },
    };
    const graph = createGraph();

    // 预检（不改 graph）
    const preview = previewBaiBaiImport(ctx, graph, { api: null, includeVars: false });
    assert.equal(preview.totalLeaves, 3);
    assert.equal(preview.seedLeaves, 1);
    assert.equal(preview.importableLeaves, 3);
    assert.equal(preview.skippedCoveredFloors, 0);
    assert.equal(preview.hasVars, true);
    assert.equal(graph.events.size, 0, 'previewBaiBaiImport 不得修改 graph');

    // 默认 includeVars: false
    const res = await importBaiBaiToGraph(ctx, graph, { api: null, includeVars: false });
    assert.equal(res.importedEvents, 3);
    assert.equal(res.needsVectorReindex, true);
    assert.ok(!graph.facts.has('fact_bbs_vars_snapshot'), '默认不导入变量快照');

    // L1 总结绝未导入；番外与串页旧叶子绝未导入
    for (const f of graph.facts.values()) {
        assert.ok(!f.content.includes('绝不能出现在图谱中的L1总结'));
        assert.ok(!f.content.includes('这是番外楼不应被导入'));
        assert.ok(!f.content.includes('旧页叶子不应导入'));
    }

    // 主角绝未建为普通 NPC（“主角”/“user”被过滤；快照中林东归入 protagonist 而非 npcs；且林东不持有任何知识边）
    assert.equal(graph.npcs.has('主角'), false, '“主角”不应被建为 NPC');
    assert.equal(graph.npcs.has('user'), false, 'user 不应被建为 NPC');
    assert.equal(graph.npcs.has('苏晚'), true);
    assert.equal(graph.npcs.has('沈默'), true);
    assert.equal(graph.knowledgeEdges.get('林东')?.size || 0, 0, '主角不应被授予 NPC 知识边');
    const snap = graph.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: ['林东', '__USER__'] });
    assert.equal(snap.npcs.some(n => n.id === '林东'), false, '状态快照 npcs 中不应出现主角林东');
    assert.equal(snap.protagonist?.outfit, '深灰色风衣');
    assert.equal(snap.protagonist?.state, '淋湿但清醒');
    assert.equal(snap.protagonist?.location, '302室阳台');
    assert.ok(snap.protagonist?.items?.includes('黄铜钥匙×2'));

    // 种子叶子归为 messageId: -1 且不写入 coveredFloors
    const seedEv = graph.events.get('evt_bbs_seed_leaf_seed0');
    assert.ok(seedEv);
    assert.equal(seedEv.messageId, -1);
    assert.equal(seedEv.baibaiImport.seed, true);
    assert.equal(graph.coveredFloors.has(0), false, '种子叶子不写 coveredFloors');
    assert.equal(graph.coveredFloors.has(1), true);
    assert.equal(graph.coveredFloors.has(4), true);

    // locationPath 拼装
    assert.equal(graph.events.get('evt_bbs_leaf_leaf_1').location, '杭州市 > 滨江区 > 302室');
    assert.equal(graph.events.get('evt_bbs_leaf_leaf_4').location, '302室阳台');

    // affinityInner: 0 不被 falsy 吞掉，且防读心仅本人可知
    const suAffinity = graph.facts.get('fact_bbs_leaf_1_affinity_苏晚');
    assert.ok(suAffinity, 'affinityInner: 0 必须生成私密心意事实');
    assert.match(suAffinity.content, /中性（0）/);
    assert.equal(suAffinity.isSecret, true);
    assert.equal(graph.knowledgeEdges.get('苏晚').get(suAffinity.id)?.sourceType, 'ACTOR');
    assert.equal(graph.knowledgeEdges.get('沈默').has(suAffinity.id), false, '沈默绝不能读心知道苏晚内心好感');

    // affinityOuter: 0 写入关系
    const ev1Rels = graph.events.get('evt_bbs_leaf_leaf_1').relationDelta || [];
    const suRel = ev1Rels.find(r => r.from === '苏晚' && r.to === '林东');
    assert.ok(suRel);
    assert.match(suRel.label, /中性/);

    // 随身物品跨楼维护（#4 qty 更新为 2）
    const ev4ProtagStatus = graph.events.get('evt_bbs_leaf_leaf_4').statusDelta?.['林东'];
    assert.ok(ev4ProtagStatus?.items?.includes('黄铜钥匙×2'));

    // plans 跨楼 supersedesFactId 链
    const planAdd = graph.facts.get('fact_bbs_leaf_1_plan_0');
    const planUpd = graph.facts.get('fact_bbs_leaf_4_plan_u0');
    const planRes = graph.facts.get('fact_bbs_leaf_4_plan_r0');
    assert.ok(planAdd && planUpd && planRes);
    assert.equal(planUpd.supersedesFactId, planAdd.id);
    assert.equal(planAdd.supersededBy, planUpd.id);
    assert.equal(planRes.supersedesFactId, planUpd.id);
    assert.equal(planUpd.supersededBy, planRes.id);

    // knowledge add / update / remove 认知隔离
    const knowSuOld = graph.facts.get('fact_bbs_leaf_1_know_0');
    const knowSuNew = graph.facts.get('fact_bbs_leaf_4_know_0');
    const knowShen = graph.facts.get('fact_bbs_leaf_1_know_1');
    assert.ok(knowSuOld && knowSuNew && knowShen);
    assert.equal(knowSuNew.supersedesFactId, knowSuOld.id);
    assert.equal(graph.knowledgeEdges.get('苏晚').has(knowSuNew.id), true);
    assert.equal(graph.knowledgeEdges.get('沈默').has(knowSuNew.id), false, '沈默不得知晓苏晚私有认知');
    assert.equal(graph.knowledgeEdges.get('沈默').has(knowShen.id), false, 'knowledge remove 后沈默的知情边应被撤销');

    // 时间锚点更新
    assert.equal(graph.timeAnchor?.currentLabel, '2026-05-01 21:00');
    assert.equal(graph.timeAnchor?.currentFloor, 4);

    // 不变量
    assertGraphInvariants(graph, 'import-no-vars');

    // 勾选 includeVars: true（无 API 时重放 varOps）
    const graphVarsReplay = createGraph();
    await importBaiBaiToGraph(ctx, graphVarsReplay, { api: null, includeVars: true });
    const varsFactReplay = graphVarsReplay.facts.get('fact_bbs_vars_snapshot');
    assert.ok(varsFactReplay);
    assert.equal(varsFactReplay.narratorBackground, true);
    assert.deepEqual(JSON.parse(varsFactReplay.content.replace('柏宝书变量快照：', '')), {
        clue: { count: 3 },
        flags: { metSu: true },
    });
    assertGraphInvariants(graphVarsReplay, 'import-vars-replay');

    // 勾选 includeVars: true（有 API 时优先取 snapshot.vars）
    const graphVarsApi = createGraph();
    const api = makeMockApi(chat, 'chat_001', { snapshotVars: { clue: { count: 99 }, fromApi: true } });
    await importBaiBaiToGraph(ctx, graphVarsApi, { api, includeVars: true });
    const varsFactApi = graphVarsApi.facts.get('fact_bbs_vars_snapshot');
    assert.ok(varsFactApi);
    assert.deepEqual(JSON.parse(varsFactApi.content.replace('柏宝书变量快照：', '')), {
        clue: { count: 99 },
        fromApi: true,
    });
}

// =========================================================================
// 4. 幂等性与 skip_covered / overwrite_baibai / replace_all
// =========================================================================
{
    console.log('--- 4. 冲突策略 skip_covered / overwrite_baibai / replace_all ---');
    const chat = createSampleChat();
    const ctx = { chat, chatId: 'chat_001', name1: '林东', getCurrentChatId: () => 'chat_001' };
    const graph = createGraph();

    // 写入一条非柏宝书事件与手动覆写
    await graph.ingestEvent({
        event: {
            id: 'evt_manual_5',
            messageId: 5,
            timestamp: '2026-05-01 22:00',
            participants: ['苏晚'],
            summary: '手工记录',
        },
        facts: [{ id: 'fact_manual_5', content: '手工记录内容', entities: ['苏晚'] }],
        epistemicGrants: [{ npcId: '苏晚', factId: 'fact_manual_5', sourceType: 'ACTOR' }],
    }, { skipEmbedding: true });
    graph.setManualStatusOverride('苏晚', 'mood', '愉悦', 5);
    graph.upsertManualRelation('苏晚', '__USER__', '信赖', 5);

    const r1 = await importBaiBaiToGraph(ctx, graph, { api: null, conflictStrategy: 'skip_covered' });
    assert.equal(r1.importedEvents, 3);

    // 再次 skip_covered 应幂等跳过全部
    const r2 = await importBaiBaiToGraph(ctx, graph, { api: null, conflictStrategy: 'skip_covered' });
    assert.equal(r2.importedEvents, 0);
    assert.deepEqual(r2.skippedFloors, [1, 4]);

    // overwrite_baibai 不伤非柏宝书事件与手动覆写
    const previewOv = previewBaiBaiImport(ctx, graph, { api: null, conflictStrategy: 'overwrite_baibai' });
    assert.equal(previewOv.overwriteBaiBaiCount, 3);
    const r3 = await importBaiBaiToGraph(ctx, graph, { api: null, conflictStrategy: 'overwrite_baibai' });
    assert.equal(r3.importedEvents, 3);
    assert.ok(graph.events.has('evt_manual_5'), 'overwrite_baibai 必须保留非柏宝书事件');
    assert.ok(graph.facts.has('fact_manual_5'), 'overwrite_baibai 必须保留非柏宝书事实');
    assert.equal(graph.statusOverrides.get('苏晚')?.mood?.value, '愉悦', 'overwrite_baibai 必须保留手动 statusOverrides');
    assert.equal(graph.relationOverrides.get('苏晚\u0000__USER__')?.label, '信赖', 'overwrite_baibai 必须保留手动 relationOverrides');

    // replace_all 清空全部
    const r4 = await importBaiBaiToGraph(ctx, graph, { api: null, conflictStrategy: 'replace_all' });
    assert.equal(r4.importedEvents, 3);
    assert.equal(graph.events.has('evt_manual_5'), false, 'replace_all 应清空旧事件');
    assert.equal(graph.statusOverrides.size, 0, 'replace_all 应清空手动 statusOverrides');
    assert.equal(graph.relationOverrides.size, 0, 'replace_all 应清空手动 relationOverrides');
}

// =========================================================================
// 5. 与 planSources / nextBatch / updateCoverage 衔接
// =========================================================================
{
    console.log('--- 5. 与 backfill planSources / nextBatch / updateCoverage 衔接 ---');
    const chat = [
        { is_user: true, name: '林东', mes: '第0楼开场。', extra: {} },
        {
            is_user: false, name: '旁白', mes: '第1楼剧情。', extra: {
                bbs_leaf: { id: 'l1', text: '第1楼摘要', createdAt: 1, v: 1, delta: {} },
            },
        },
        {
            is_user: false, name: '旁白', mes: '第2楼剧情。', extra: {
                bbs_leaf: { id: 'l2', text: '第2楼摘要', createdAt: 2, v: 1, delta: {} },
            },
        },
        {
            is_user: false, name: '旁白', mes: '第3楼剧情。', extra: {
                bbs_leaf: { id: 'l3', text: '第3楼摘要', createdAt: 3, v: 1, delta: {} },
            },
        },
        { is_user: false, name: '旁白', mes: '第4楼未导入剧情。', extra: {} },
        { is_user: false, name: '旁白', mes: '第5楼未导入剧情。', extra: {} },
    ];
    const ctx = { chat, chatId: 'chat_bf', name1: '林东', getCurrentChatId: () => 'chat_bf', chatMetadata: {} };
    const graph = createGraph();

    await importBaiBaiToGraph(ctx, graph, { api: null });
    assert.ok(graph.events.has('evt_bbs_leaf_l1'));
    assert.ok(graph.events.has('evt_bbs_leaf_l2'));
    assert.ok(graph.events.has('evt_bbs_leaf_l3'));

    const sources = planSources(ctx, '', null, false);
    const batch = nextBatch(sources, graph, 10, 20000);
    const batchFloors = batch.map(s => s.refs[0][0]);
    assert.deepEqual(batchFloors, [0, 4, 5], '已由柏宝书导入的 1..3 楼应被 nextBatch 跳过，只补 0/4/5 楼');

    // updateCoverage 不应清除柏宝书导入事件覆盖的 1..3 楼
    updateCoverage(graph, sources);
    assert.equal(graph.coveredFloors.get(1), floorStamp(chat[1]));
    assert.equal(graph.coveredFloors.get(2), floorStamp(chat[2]));
    assert.equal(graph.coveredFloors.get(3), floorStamp(chat[3]));
}

// =========================================================================
// 6. index.js wandActions 端到端集成（含单卡 ctx.name2 不被误杀 & 回填阻断）
// =========================================================================
{
    console.log('--- 6. index.js wandActions.detectBaiBaiImport / previewBaiBaiImport / runBaiBaiImport 集成 ---');
    let indexSrc = readFileSync(join(__dirname, '../index.js'), 'utf-8');
    indexSrc = indexSrc.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
    indexSrc = indexSrc.replace(/export\s+(async\s+)?function\s+/g, '$1function ');
    indexSrc = indexSrc.replace(/export\s+const\s+/g, 'const ');
    indexSrc = indexSrc.replace(/export\s+\{[^}]*\};?/g, '');

    const chat = createSampleChat();
    // 额外在 #1 加入一个明显是总卡标题的 NPC，验证会过滤标题标签但绝不误杀单卡女主 ctx.name2 = '苏晚'
    chat[1].extra.bbs_leaf.delta.npcs.add.push({
        name: '都市奇缘·群像版',
        title: '卡标题干扰项',
    });

    let capturedActions = null;
    let statusBarRenders = 0;
    let persistedCount = 0;
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const context = {
        chatId: 'baibai-index-chat',
        name1: '林东',
        name2: '苏晚', // 单角色卡女主本名，绝对不能被 isFilteredCardTitle 误杀！
        characters: [{ name: '苏晚' }],
        chat,
        chatMetadata: {
            baibai_book: {
                summaries: [{ id: 'sum_l1', text: '不应导入的L1总结' }],
            },
        },
        getCurrentChatId: () => 'baibai-index-chat',
        loadWorldInfo: async () => null,
        saveMetadata: async () => {},
        saveChat: async () => {},
    };
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            statusBarEnabled: true,
            summaryApi: { mode: 'tavern' },
            vectorApi: { mode: 'disabled' },
        },
    };

    let readyPromise;
    function jquery(arg) {
        if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
        return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
    }

    const mockApi = makeMockApi(chat, 'baibai-index-chat');
    const prevGlobalBaiBai = globalThis.STBaiBaiBook;
    globalThis.STBaiBaiBook = mockApi;
    const activeTimeouts = new Set();
    const activeIntervals = new Set();
    const trackedSetTimeout = (fn, ms, ...args) => {
        const id = setTimeout(() => {
            activeTimeouts.delete(id);
            if (typeof fn === 'function') fn(...args);
        }, ms);
        activeTimeouts.add(id);
        return id;
    };
    const trackedClearTimeout = (id) => {
        activeTimeouts.delete(id);
        clearTimeout(id);
    };
    const trackedSetInterval = (fn, ms, ...args) => {
        const id = setInterval(fn, ms, ...args);
        activeIntervals.add(id);
        return id;
    };
    const trackedClearInterval = (id) => {
        activeIntervals.delete(id);
        clearInterval(id);
    };
    try {
    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...providerApi,
        ...worldbookSeed,
        ...shujukuImport,
        ...baibaiImporter,
        STBaiBaiBook: mockApi,
        mountMemoryWand: (actions) => { capturedActions = actions; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        toggleMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        createHaroFab: () => ({ mount: () => true, unmount: () => {}, setVisible: () => {}, sync: () => {} }),
        createStatusBarController: () => ({
            mount: () => true,
            update: () => { statusBarRenders++; },
            collapse: () => {},
            destroy: () => {},
        }),
        ensureDisplayHideRegex: () => false,
        importGraphJsonImpl: async () => ({}),
        exportGraphJsonImpl: () => '{}',
        buildExportFilename: () => 'test.json',
        runBatchEpisodeConsolidation: async () => ({}),
        listWorldbookSeedEntries: () => [],
        previewWorldbookSeed: () => ({}),
        importWorldbookSeed: async () => ({}),
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, AbortController,
        setTimeout: trackedSetTimeout,
        clearTimeout: trackedClearTimeout,
        setInterval: trackedSetInterval,
        clearInterval: trackedClearInterval,
        requestAnimationFrame: (fn) => { fn(); return 1; },
        toastr: undefined,
        document: { getElementById: () => null, querySelector: () => null },
        jQuery: jquery,
        extension_settings: settings,
        eventSource: { on: () => {}, removeListener: () => {} },
        event_types: { CHAT_CHANGED: 'chat_changed', SETTINGS_UPDATED: 'settings_updated' },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: () => {},
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class {
            async loadGraph() { return null; }
            async saveGraph() { persistedCount++; }
            async saveGraphWithUid() { persistedCount++; }
            async loadGraphByMeta() { return null; }
            async deleteGraph() {}
        },
        EmbeddingService,
        LongTermEpistemicGraph: class extends LongTermEpistemicGraph {
            constructor() { return graphInstance; }
        },
        STATUS_FIELDS: ['location', 'state', 'mood', 'outfit', 'goal', 'items', 'personality'],
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(indexSrc, sandbox, { filename: 'index.js' });
    await readyPromise;
    await new Promise(r => setTimeout(r, 30));

    assert.ok(capturedActions, 'wandActions 应成功挂载');

    // detectBaiBaiImport
    const det = capturedActions.detectBaiBaiImport();
    assert.equal(det.available, true);
    assert.equal(det.sourceMode, 'api');
    assert.equal(det.pluginVersion, '1.3.7');
    assert.equal(det.totalLeaves, 3);
    assert.equal(det.seedLeaves, 1);
    assert.deepEqual([...det.omittedFloors], [2]);
    assert.deepEqual([...det.staleSwipeFloors], [3]);
    assert.deepEqual([...det.missingAiFloors], [3, 5]);

    // previewBaiBaiImport
    const prev = capturedActions.previewBaiBaiImport({ conflictMode: 'skip_covered', includeVars: false });
    assert.equal(prev.importableLeaves, 3);
    assert.equal(graphInstance.events.size, 0, 'previewBaiBaiImport 不得写入 graphInstance');

    // runBaiBaiImport (async + await + persist + 不误杀单卡 ctx.name2 苏晚)
    const rendersBefore = statusBarRenders;
    const persistedBefore = persistedCount;
    const runRes = await capturedActions.runBaiBaiImport({ conflictMode: 'skip_covered', includeVars: true });
    assert.equal(runRes.importedEvents, 3);
    assert.equal(runRes.vectorApiEnabled, false);
    assert.equal(runRes.needsVectorReindex, true);
    assert.ok(persistedCount > persistedBefore, 'runBaiBaiImport 必须持久化图谱');
    assert.ok(statusBarRenders > rendersBefore, 'runBaiBaiImport 必须触发状态栏刷新');
    assert.equal(graphInstance.npcs.has('苏晚'), true, '单角色卡 ctx.name2「苏晚」必须正常导入为 NPC，严禁被过滤误杀');
    assert.equal(graphInstance.npcs.has('都市奇缘·群像版'), false, '卡片标题标签必须被过滤');
    assert.ok(graphInstance.facts.has('fact_bbs_vars_snapshot'), 'includeVars: true 应写入变量快照');

    // 开启向量 API 后 vectorApiEnabled 应返回 true
    settings['st-epistemic-graph-rag'].vectorApi = {
        mode: 'openai-compatible',
        baseUrl: 'https://mock.local/v1',
        model: 'text-embedding-3-small',
    };
    const runResVec = await capturedActions.runBaiBaiImport({ conflictMode: 'overwrite_baibai', includeVars: false });
    assert.equal(runResVec.vectorApiEnabled, true);

    // 回填进行中阻断
    vm.runInNewContext('backfillJob = { stop: false, chatId: "baibai-index-chat" };', sandbox);
    await assert.rejects(
        () => capturedActions.runBaiBaiImport({ conflictMode: 'skip_covered' }),
        /请等待当前记忆提取完成/
    );
    vm.runInNewContext('backfillJob = null;', sandbox);
    } finally {
        for (const id of activeTimeouts) clearTimeout(id);
        activeTimeouts.clear();
        for (const id of activeIntervals) clearInterval(id);
        activeIntervals.clear();
        if (prevGlobalBaiBai === undefined) delete globalThis.STBaiBaiBook;
        else globalThis.STBaiBaiBook = prevGlobalBaiBai;
    }
}

// =========================================================================
// 7. memory_panel.js 柏宝书导入面板渲染、徽章、预览与交互冒烟
// =========================================================================
{
    console.log('--- 7. memory_panel.js 柏宝书导入 UI 渲染与交互冒烟 ---');
    const styleCss = readFileSync(join(__dirname, '../style.css'), 'utf8');
    assert.ok(styleCss.includes('.eg-baibai-card') || styleCss.includes('.eg-baibai-options'), 'style.css 应包含柏宝书导入样式');

    const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
    const decodeEntities = s => String(s || '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');

    class MiniElement {
        constructor(tagName, attrs = {}) {
            this.tagName = tagName.toUpperCase();
            this.attrs = {};
            this.children = [];
            this.parentElement = null;
            this.listeners = new Map();
            this._text = '';
            this.isConnected = true;
            this.disabled = false;
            this.checked = false;
            this.hidden = false;
            this._value = undefined;
            this.style = {};
            this.dataset = new Proxy({}, {
                get: (_, prop) => this.attrs['data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())],
                set: (_, prop, val) => {
                    this.attrs['data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())] = String(val);
                    return true;
                },
            });
            this.classList = {
                _list: () => (this.attrs.class || '').split(/\s+/).filter(Boolean),
                add: (...cls) => {
                    const set = new Set(this.classList._list());
                    cls.forEach(c => set.add(c));
                    this.attrs.class = [...set].join(' ');
                },
                remove: (...cls) => {
                    const set = new Set(this.classList._list());
                    cls.forEach(c => set.delete(c));
                    this.attrs.class = [...set].join(' ');
                },
                toggle: (c, force) => {
                    const has = this.classList._list().includes(c);
                    const want = force === undefined ? !has : Boolean(force);
                    if (want) this.classList.add(c);
                    else this.classList.remove(c);
                    return want;
                },
                contains: c => this.classList._list().includes(c),
            };
            for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
        }
        get id() { return this.attrs.id || ''; }
        set id(v) { this.attrs.id = String(v); }
        get className() { return this.attrs.class || ''; }
        set className(v) { this.attrs.class = String(v); }
        get value() {
            if (this.tagName === 'SELECT') {
                if (this._value !== undefined) return this._value;
                const opts = this.querySelectorAll('option');
                const sel = opts.find(o => o.attrs.selected !== undefined) || opts[0];
                return sel ? sel.value : '';
            }
            return this._value !== undefined ? this._value : (this.attrs.value ?? '');
        }
        set value(v) {
            this._value = String(v ?? '');
            this.attrs.value = this._value;
        }
        get textContent() {
            return !this.children.length ? this._text : this._text + this.children.map(c => c.textContent).join('');
        }
        set textContent(v) {
            this.children = [];
            this._text = String(v ?? '');
        }
        get innerHTML() { return this._rawHtml || this.textContent; }
        set innerHTML(html) {
            this._rawHtml = String(html ?? '');
            this.children = [];
            this._text = '';
            parseHtmlInto(this._rawHtml, this);
        }
        setAttribute(k, v) {
            const name = k.toLowerCase();
            this.attrs[name] = String(v);
            if (name === 'hidden') this.hidden = true;
            if (name === 'disabled') this.disabled = true;
            if (name === 'checked') this.checked = true;
            if (name === 'value') this._value = String(v);
        }
        getAttribute(k) { return this.attrs[k.toLowerCase()]; }
        appendChild(child) {
            child.parentElement = this;
            this.children.push(child);
            return child;
        }
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, []);
            this.listeners.get(type).push(fn);
        }
        dispatchEvent(evt) {
            evt.target = evt.target || this;
            evt.preventDefault = evt.preventDefault || (() => {});
            const fns = this.listeners.get(evt.type) || [];
            return fns.map(fn => fn.call(this, evt));
        }
        matches(selector) {
            return selector.split(',').map(s => s.trim()).some(part => matchSingle(this, part));
        }
        closest(selector) {
            let cur = this;
            while (cur) {
                if (cur.matches?.(selector)) return cur;
                cur = cur.parentElement;
            }
            return null;
        }
        querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
        querySelectorAll(selector) {
            const out = [];
            const walk = node => {
                for (const c of node.children) {
                    if (c.matches(selector)) out.push(c);
                    walk(c);
                }
            };
            walk(this);
            return out;
        }
    }

    function matchSingle(el, sel) {
        const parts = sel.trim().split(/\s+/);
        if (parts.length > 1) {
            if (!matchCompound(el, parts[parts.length - 1])) return false;
            let p = el.parentElement;
            let idx = parts.length - 2;
            while (p && idx >= 0) {
                if (matchCompound(p, parts[idx])) idx--;
                p = p.parentElement;
            }
            return idx < 0;
        }
        return matchCompound(el, sel);
    }

    function matchCompound(el, sel) {
        if (!el || !el.tagName) return false;
        let rest = sel.trim();
        const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
        if (tagMatch) {
            if (el.tagName !== tagMatch[0].toUpperCase()) return false;
            rest = rest.slice(tagMatch[0].length);
        }
        const idMatch = rest.match(/#[a-zA-Z0-9_-]+/g);
        if (idMatch) {
            for (const m of idMatch) {
                if (el.id !== m.slice(1)) return false;
                rest = rest.replace(m, '');
            }
        }
        const attrMatches = [...rest.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
        for (const m of attrMatches) {
            const attrName = m[1].toLowerCase();
            if (!(attrName in el.attrs)) return false;
            if (m[2] !== undefined && el.attrs[attrName] !== m[2]) return false;
            rest = rest.replace(m[0], '');
        }
        const clsMatches = [...rest.matchAll(/\.[a-zA-Z0-9_-]+/g)];
        for (const m of clsMatches) {
            if (!el.classList.contains(m[0].slice(1))) return false;
        }
        return true;
    }

    function parseHtmlInto(html, rootEl) {
        const stack = [rootEl];
        const tagRegex = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
        let m;
        while ((m = tagRegex.exec(html)) !== null) {
            const parent = stack[stack.length - 1];
            if (m[0].startsWith('<!--')) continue;
            if (m[1]) {
                if (stack.length > 1) stack.pop();
            } else if (m[2]) {
                const tag = m[2].toLowerCase();
                const attrStr = m[3] || '';
                const attrs = {};
                const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)"|='([^']*)')?/g;
                let am;
                while ((am = attrRe.exec(attrStr)) !== null) {
                    attrs[am[1]] = am[2] ?? am[3] ?? '';
                }
                const el = new MiniElement(tag, attrs);
                parent.appendChild(el);
                if (!VOID_TAGS.has(tag) && !attrStr.trim().endsWith('/')) {
                    stack.push(el);
                }
            } else if (m[4]) {
                const txt = decodeEntities(m[4]);
                if (txt.trim() && !parent.children.length) parent._text += txt;
            }
        }
    }

    let panelSrc = readFileSync(join(__dirname, '../memory_panel.js'), 'utf8');
    panelSrc = panelSrc.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
    panelSrc = panelSrc.replace(/export\s+function\s+/g, 'function ');
    panelSrc = panelSrc.replace(/export\s+async\s+function\s+/g, 'async function ');
    panelSrc = panelSrc.replace(/export\s+const\s+/g, 'const ');

    const bodyEl = new MiniElement('body');
    const docStub = {
        body: bodyEl,
        activeElement: null,
        getElementById: id => bodyEl.querySelector(`#${id}`),
        querySelector: sel => bodyEl.querySelector(sel),
        querySelectorAll: sel => bodyEl.querySelectorAll(sel),
        createElement: tag => new MiniElement(tag),
    };
    class PopupStub {
        constructor(content, _type, _input, options = {}) {
            this.content = content;
            this.options = options;
            const wrapper = new MiniElement('div');
            wrapper.close = () => {};
            this.dlg = wrapper;
            if (typeof content === 'string') {
                wrapper.innerHTML = content;
                bodyEl.appendChild(wrapper);
            }
        }
        show() {
            this.options?.onOpen?.();
            return Promise.resolve();
        }
    }

    let confirmReturn = false;
    let confirmCalls = 0;
    let detectState = { available: true, sourceMode: 'api', totalLeaves: 3 };
    const previewCalls = [];
    const runCalls = [];

    const sandbox = {
        console,
        setTimeout: () => 0,
        clearTimeout: () => {},
        Promise,
        Popup: PopupStub,
        POPUP_TYPE: { TEXT: 1, DISPLAY: 2 },
        HARO_CLOSED_DATA_URL: 'data:image/png;base64,closed',
        HARO_OPEN_DATA_URL: 'data:image/png;base64,open',
        document: docStub,
        window: { addEventListener() {}, removeEventListener() {} },
        localStorage: { getItem: () => null, setItem() {} },
        requestAnimationFrame: fn => fn(),
        confirm: () => { confirmCalls++; return confirmReturn; },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(panelSrc, sandbox);

    const mockActions = {
        getState: () => ({
            hasChat: true,
            chatName: '柏宝书UI测试',
            factCount: 0,
            settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200 },
            summaryApi: { mode: 'tavern' },
            vectorApi: { mode: 'openai-compatible' },
            apiKeyState: {},
            inspector: { chatId: '柏宝书UI测试', factCount: 0, npcs: [], coveredFloorCount: 0, pluginHiddenCount: 0 },
        }),
        getStatusSnapshot: () => ({ relations: [] }),
        detectShujukuSources: () => ({ onlineAvailable: false, chatAvailable: false }),
        detectBaiBaiImport: () => detectState,
        previewBaiBaiImport: (opts) => {
            previewCalls.push(opts);
            return {
                sourceMode: detectState.sourceMode,
                pluginVersion: '1.3.7',
                totalLeaves: 3,
                seedLeaves: 1,
                importableLeaves: 3,
                skippedCoveredFloors: 0,
                omittedFloors: [2],
                staleSwipeFloors: [3],
                missingAiFloors: [5],
                estimatedNpcs: 2,
                estimatedFacts: 9,
                estimatedGrants: 11,
                estimatedStatusUpdates: 3,
                estimatedRelations: 2,
                warnings: ['第 5 楼待哈罗 AI 补缺'],
            };
        },
        runBaiBaiImport: async (opts) => {
            runCalls.push(opts);
            return {
                importedEvents: 3,
                importedFacts: 9,
                importedNpcs: 2,
                importedGrants: 11,
                skippedFloors: [],
                needsVectorReindex: true,
                vectorApiEnabled: true,
            };
        },
    };

    sandbox.mountMemoryWand(mockActions);
    await sandbox.openMemoryCenter('backfill');

    const panel = docStub.getElementById('eg-memory-panel');
    assert.ok(panel, '面板应已渲染');
    assert.ok(panel.querySelector('[data-tabpanel="backfill"] .eg-baibai-card'), '柏宝书导入卡片应位于提取与整理页签');
    const badge = panel.querySelector('[data-wb="baibaiSourceBadge"]');
    assert.equal(badge.textContent, '🟢 STBaiBaiBook API · 3 叶子');

    // 切换为消息缓存态 / 无叶子态刷新徽章
    detectState = { available: true, sourceMode: 'chat_extra', totalLeaves: 2 };
    sandbox.refreshMemoryPanel();
    assert.equal(badge.textContent, '📦 消息缓存 · 2 叶子');

    detectState = { available: false, sourceMode: 'none', totalLeaves: 0 };
    sandbox.refreshMemoryPanel();
    assert.equal(badge.textContent, '当前聊天未检测到柏宝书叶子');

    detectState = { available: true, sourceMode: 'api', totalLeaves: 3 };
    sandbox.refreshMemoryPanel();

    // 勾选 includeVars 并点击扫描预览
    const varsCheckbox = panel.querySelector('#eg_baibai_include_vars');
    assert.equal(varsCheckbox.checked, false, 'includeVars 默认应未勾选');
    varsCheckbox.checked = true;
    await panel.dispatchEvent({ type: 'change', target: varsCheckbox })[0];

    await Promise.all(panel.dispatchEvent({ type: 'click', target: panel.querySelector('[data-action="previewBaiBaiImport"]') }));
    const previewBox = panel.querySelector('[data-wb="baibaiPreviewBox"]');
    assert.equal(previewBox.hidden, false, '预览区应展开');
    assert.ok(previewBox.textContent.includes('3/3'), '应展示可导入/总叶子数');
    assert.ok(previewBox.textContent.includes('第 5 楼待哈罗 AI 补缺'), '应展示告警');
    assert.equal(previewCalls[0].includeVars, true);

    // 选中 replace_all 且 cancel confirm -> 不得触发导入
    const radios = panel.querySelectorAll('[name="eg-baibai-conflict"]');
    for (const r of radios) r.checked = r.value === 'replace_all';
    await panel.dispatchEvent({ type: 'change', target: radios.find(r => r.value === 'replace_all') })[0];
    confirmReturn = false;
    await Promise.all(panel.dispatchEvent({ type: 'click', target: panel.querySelector('[data-action="runBaiBaiImport"]') }));
    assert.equal(confirmCalls, 1, 'replace_all 应弹出二次确认');
    assert.equal(runCalls.length, 0, '取消确认后不得执行 runBaiBaiImport');

    // confirm 返回 true -> 执行导入并提示补齐向量
    confirmReturn = true;
    await Promise.all(panel.dispatchEvent({ type: 'click', target: panel.querySelector('[data-action="runBaiBaiImport"]') }));
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].conflictMode, 'replace_all');
    assert.equal(runCalls[0].includeVars, true);
    const resultBox = panel.querySelector('[data-wb="baibaiResultBox"]');
    assert.equal(resultBox.hidden, false);
    assert.ok(resultBox.textContent.includes('为旧记忆补齐向量'), '启用向量 API 时应提示补齐向量');
}

// 8. 同名/括号变体 NPC 去重合并测试
{
    console.log('--- 8. 柏宝书导入同名/括号变体 NPC 去重合并 ---');
    const g = createGraph();
    g.registerNpc('齐悦涵', '齐悦涵');
    await g.ingestEvent({
        event: {
            id: 'ev_pre_bb_qyh',
            messageId: -1,
            timestamp: '第1天',
            location: '教室',
            participants: ['齐悦涵'],
            summary: '齐悦涵原本在教室',
            worldbookSeed: { knowers: ['齐悦涵'] }
        },
        facts: [{
            id: 'fact_pre_bb_qyh',
            content: '齐悦涵原本在教室',
            entities: ['齐悦涵'],
            timestamp: '第1天'
        }],
        epistemicGrants: [{
            npcId: '齐悦涵',
            factId: 'fact_pre_bb_qyh',
            sourceType: 'ACTOR'
        }]
    }, { skipEmbedding: true });

    const variantChat = [
        {
            is_user: true,
            is_system: false,
            name: '林东',
            mes: '我去图书馆找资料。',
            swipe_id: 0,
        },
        {
            is_user: false,
            is_system: false,
            name: '旁白',
            mes: '齐悦涵（同班同学）走进了图书馆。',
            swipe_id: 0,
            extra: {
                bbs_leaf: {
                    id: 'leaf_variant_1',
                    text: '齐悦涵（同班同学）在图书馆与主角交谈。',
                    createdAt: 5000,
                    swipe: 0,
                    timeEnd: '第2天 10:00',
                    v: 1,
                    delta: {
                        sceneFocus: {
                            situation: '图书馆交谈',
                            participants: ['齐悦涵（同班同学）'],
                        },
                        npcs: {
                            add: [
                                {
                                    name: '齐悦涵（同班同学）',
                                    title: '班长',
                                    relation: '同班好友',
                                    affinityInner: 1,
                                    affinityOuter: 1,
                                },
                            ],
                        },
                    },
                },
            },
        },
    ];

    const ctx = {
        chatId: 'baibai-dedup-test',
        name1: '林东',
        chat: variantChat,
    };
    const res = await importBaiBaiToGraph(ctx, g, { conflictStrategy: 'skip_covered', api: null });
    assert.equal(res.importedEvents, 1, '应成功导入第 1 楼柏宝书叶子');
    assert.equal(res.importedNpcs, 0, '已有齐悦涵时导入齐悦涵（同班同学）不得计为新增 NPC');
    assert.equal([...g.npcs.keys()].filter(k => k.includes('齐悦涵')).length, 1, '图谱中只能有 1 位齐悦涵');
    assert.equal(g.npcs.has('齐悦涵（同班同学）'), false, '不得新建带括号变体角色');
    assert.ok(g.npcs.get('齐悦涵').aliases.includes('齐悦涵（同班同学）'), '变体名应写入齐悦涵 aliases');
    assert.equal(g.facts.has('fact_pre_bb_qyh'), true, '原有事实必须保留');
    assertGraphInvariants(g, 'baibai-dedup');
    console.log('[PASS] 柏宝书导入同名/括号变体 NPC 去重合并全部通过');
}

// 9. 柏宝书不写假手改锁 + 兼容龙血第0楼底表 + 可被哈罗旧记忆/回填覆盖
{
    console.log('--- 9. 柏宝书不冒充手改锁 & 龙血/柏宝书/哈罗回填三方协同 ---');
    const g = createGraph();
    g.registerNpc('苏晚', '苏晚');

    // 9a. 先写入龙血 shujuku:status_baseline（落在 messageId: 0）
    await g.ingestEvent({
        event: {
            id: 'shujuku:status_baseline',
            shujukuBaseline: true,
            messageId: 0,
            timestamp: '第1天 08:00',
            location: '龙血大厅',
            participants: ['苏晚'],
            summary: '龙血数据库状态底表',
            statusDelta: {
                '苏晚': { state: '龙血初始状态', location: '龙血大厅' }
            },
            relationDelta: [
                { from: '苏晚', to: '林东', label: '龙血初识' }
            ]
        },
        facts: [],
        epistemicGrants: []
    }, { skipEmbedding: true });

    // 9b. 再导入柏宝书第 0 楼叶子：不得被 shujuku:status_baseline 误判为 non_baibai_floor_event 跳过
    const floor0Chat = [
        {
            is_user: false,
            is_system: false,
            name: '旁白',
            mes: '第0楼开场，苏晚在教室里看书。',
            swipe_id: 0,
            extra: {
                bbs_leaf: {
                    id: 'leaf_floor0_coop',
                    text: '苏晚在教室里看书，对林东态度友善。',
                    createdAt: 6000,
                    swipe: 0,
                    timeEnd: '第1天 09:00',
                    v: 1,
                    delta: {
                        sceneFocus: {
                            situation: '教室早读',
                            location: '柏宝书教室',
                            participants: ['苏晚'],
                        },
                        npcs: {
                            add: [
                                {
                                    name: '苏晚',
                                    title: '学习委员',
                                    condition: '柏宝书状态',
                                    location: '柏宝书教室',
                                    relation: '柏宝书同桌',
                                    affinityInner: 1,
                                    affinityOuter: 1,
                                },
                            ],
                        },
                    },
                },
            },
        },
    ];
    const res = await importBaiBaiToGraph(
        { chatId: 'baibai-coop-test', name1: '林东', chat: floor0Chat },
        g,
        { conflictStrategy: 'skip_covered', api: null }
    );
    assert.equal(res.importedEvents, 1, '先有龙血 shujuku:status_baseline(messageId:0) 时，柏宝书第 0 楼不得被误跳过');
    assert.equal(g.statusOverrides.size, 0, '柏宝书导入不得产生任何假 statusOverrides');
    assert.equal(g.relationOverrides.size, 0, '柏宝书导入不得产生任何假 relationOverrides');

    const snapAfterBaiBai = g.getEffectiveStatusSnapshot({
        protagonistName: '林东',
        userNames: ['林东', 'user']
    });
    const suwanAfterBaiBai = snapAfterBaiBai.npcs.find(n => n.id === '苏晚');
    assert.ok(suwanAfterBaiBai, '快照中应包含苏晚');
    assert.deepEqual(suwanAfterBaiBai.overriddenFields, [], '柏宝书导入后苏晚 overriddenFields 必须为空');
    assert.equal(suwanAfterBaiBai.state, '柏宝书状态', '柏宝书第 0 楼状态应覆盖龙血底表');
    assert.equal(suwanAfterBaiBai.location, '柏宝书教室', '柏宝书第 0 楼地点应覆盖龙血底表');
    const relAfterBaiBai = snapAfterBaiBai.relations.find(r =>
        r.from === '苏晚' && (r.to === '林东' || r.to === '__USER__')
    );
    assert.ok(relAfterBaiBai && relAfterBaiBai.label.includes('柏宝书同桌'), '柏宝书第 0 楼关系应覆盖龙血底表');
    assert.equal(Boolean(relAfterBaiBai.overridden), false, '柏宝书关系不得标为 overridden');

    // 9c. 随后导入哈罗旧记忆/回填（更高楼层非柏宝书事件）可干净覆盖柏宝书状态和关系
    await g.ingestEvent({
        event: {
            id: 'ev_haro_backfill_coop_1',
            messageId: 1,
            timestamp: '第1天 12:00',
            location: '哈罗天台',
            participants: ['苏晚'],
            summary: '午休时苏晚和林东在天台约定一起复习',
            statusDelta: {
                '苏晚': { state: '哈罗回填状态', location: '哈罗天台' }
            },
            relationDelta: [
                { from: '苏晚', to: '林东', label: '哈罗挚友' }
            ]
        },
        facts: [{
            id: 'fact_haro_coop_1',
            content: '午休时苏晚和林东在天台约定一起复习',
            entities: ['苏晚', '林东'],
            timestamp: '第1天 12:00'
        }],
        epistemicGrants: [{
            npcId: '苏晚',
            factId: 'fact_haro_coop_1',
            sourceType: 'ACTOR'
        }]
    }, { skipEmbedding: true });

    const snapAfterHaro = g.getEffectiveStatusSnapshot({
        protagonistName: '林东',
        userNames: ['林东', 'user']
    });
    const suwanAfterHaro = snapAfterHaro.npcs.find(n => n.id === '苏晚');
    assert.equal(suwanAfterHaro.state, '哈罗回填状态', '哈罗旧记忆/回填应能干净覆盖柏宝书状态');
    assert.equal(suwanAfterHaro.location, '哈罗天台', '哈罗旧记忆/回填应能干净覆盖柏宝书地点');
    const relAfterHaro = snapAfterHaro.relations.find(r =>
        r.from === '苏晚' && (r.to === '林东' || r.to === '__USER__')
    );
    assert.equal(relAfterHaro?.label, '哈罗挚友', '哈罗旧记忆/回填应能干净覆盖柏宝书关系');
    assertGraphInvariants(g, 'baibai-shujuku-haro-coop');
    console.log('[PASS] 柏宝书不冒充手改锁 & 龙血/柏宝书/哈罗回填三方协同全部通过');
}

// 10. 验证柏宝书主角档案、seed NPC 档案、内心好感(affinityInner)与私下认知(npcKnowledge)的知情边界
{
    const gIso = new LongTermEpistemicGraph();
    const isoChat = [
        {
            is_user: false,
            name: 'AI',
            mes: '开场与回忆。',
            extra: {
                bbs_leaf: {
                    id: 'leaf_seed',
                    isSeed: true,
                    swipe: 0,
                    timeEnd: '第0天',
                    v: 1,
                    text: '前史背景。',
                    delta: {
                        time: '第0天',
                        location: '旧宅',
                        protagonist: {
                            identity: '调查员',
                            appearance: '黑发',
                            outfit: '风衣',
                            condition: '冷静'
                        },
                        npcs: {
                            add: [
                                {
                                    name: '苏晚',
                                    important: true,
                                    identity: '地下线人',
                                    personality: '谨慎',
                                    affinityInner: -2,
                                    affinityNote: '对林东心存戒备'
                                }
                            ]
                        },
                        knowledge: [
                            {
                                op: 'add',
                                subject: '苏晚',
                                text: '她私下知道林东手里有旧钥匙'
                            }
                        ]
                    }
                }
            }
        }
    ];
    await importBaiBaiToGraph(
        { chatId: 'baibai-epistemic-iso', name1: '林东', chat: isoChat },
        gIso,
        { api: null }
    );
    const checkOpts = { protagonistName: '林东', userNames: new Set(['林东', '__USER__']) };
    const protoFact = gIso.facts.get('fact_bbs_leaf_seed_protagonist');
    const seedNpcFact = [...gIso.facts.values()].find(f => f.id.includes('_npc_'));
    const affinityFact = [...gIso.facts.values()].find(f => f.id.includes('_affinity_'));
    const knowledgeFact = [...gIso.facts.values()].find(f => f.id.includes('_know_'));

    assert.ok(protoFact, '应生成 protagonist 档案事实');
    assert.ok(seedNpcFact, '应生成 seed NPC 档案事实');
    assert.ok(affinityFact, '应生成 affinityInner 事实');
    assert.ok(knowledgeFact, '应生成 npcKnowledge 事实');

    assert.equal(gIso.isFactKnownByProtagonist(protoFact, checkOpts), true, 'protagonist 档案应为主角知情');
    assert.equal(gIso.isFactKnownByProtagonist(seedNpcFact, checkOpts), false, 'seed NPC 档案默认应隔离为主角不知情');
    assert.equal(gIso.isFactKnownByProtagonist(affinityFact, checkOpts), false, 'affinityInner 必须隔离为主角不知情');
    assert.equal(gIso.isFactKnownByProtagonist(knowledgeFact, checkOpts), false, 'npcKnowledge 必须隔离为主角不知情');
    console.log('[PASS] 柏宝书 protagonist / seed NPC / affinityInner / npcKnowledge 知情边界断言全部通过');
}

console.log('ALL BAIBAI IMPORT VERIFICATIONS PASSED');
