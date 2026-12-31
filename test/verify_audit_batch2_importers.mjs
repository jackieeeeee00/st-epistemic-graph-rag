import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { EmbeddingService } from '../embedding_service.js';
import { extractShujukuFromChat } from '../shujuku_import.js';
import { importBaiBaiToGraph } from '../baibai_importer.js';
import {
    floorStamp,
    planSources,
    nextBatch,
    countEmptyFactShellFloors,
    countSkippedCoveredSources,
} from '../backfill.js';
import { generateSummary } from '../provider_api.js';

function createGraph() {
    return new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
}

// ============================================================================
// 1. [P1-9] 龙血通道 C 空串 isolationKey: '' 自动回退命名隔离槽
// ============================================================================
{
    const namedOnlyChat = [
        {
            is_user: false,
            name: 'AI',
            mes: '第一楼',
            TavernDB_ACU_IsolatedData: {
                default: {
                    independentData: {
                        sheet_chars: {
                            name: '角色表',
                            content: [['row_id', '姓名'], ['1', '苏晚']]
                        }
                    }
                }
            }
        }
    ];
    const resFallback = extractShujukuFromChat(namedOnlyChat, { isolationKey: '' });
    assert.equal(resFallback.ok, true, '仅有命名槽 default 时传空串 isolationKey 应自动回退命中 default');
    assert.equal(resFallback.isolationKey, 'default', '回退后应返回实际命中的隔离槽名 default');
    assert.ok(resFallback.data?.sheet_chars, '应成功提取到表数据');

    const resMissing = extractShujukuFromChat(namedOnlyChat, { isolationKey: 'nonexistent_slot' });
    assert.equal(resMissing.ok, false, '传入不存在的非空 isolationKey 仍应报错');

    const bothChat = [
        {
            is_user: false,
            name: 'AI',
            mes: '第二楼',
            TavernDB_ACU_IsolatedData: {
                '': {
                    independentData: {
                        sheet_chars: {
                            name: '角色表',
                            content: [['row_id', '姓名'], ['1', '空槽角色']]
                        }
                    }
                },
                branch2: {
                    independentData: {
                        sheet_chars: {
                            name: '角色表',
                            content: [['row_id', '姓名'], ['1', '分支角色']]
                        }
                    }
                }
            }
        }
    ];
    const resExactEmpty = extractShujukuFromChat(bothChat, { isolationKey: '' });
    assert.equal(resExactEmpty.ok, true, '同时存在 "" 和 "branch2" 时传 "" 应精确命中 "" 槽');
    assert.equal(resExactEmpty.isolationKey, '', '应保持命中空字符串槽位');
    assert.equal(resExactEmpty.data.sheet_chars.content[1][1], '空槽角色', '应提取空槽数据而非 branch2');
    console.log('[PASS] P1-9: 龙血通道 C 空串 isolationKey 回退与精确命中通过');
}

// ============================================================================
// 2. [P1-10] 柏宝书普通楼层 protagonistPresent / protagonistKnown 公开知情与私密隔离
// ============================================================================
{
    const g = createGraph();
    const chat = [
        {
            is_user: false,
            name: 'AI',
            mes: '前史设定',
            extra: {
                bbs_leaf: {
                    id: 'leaf_seed_0',
                    isSeed: true,
                    swipe: 0,
                    timeEnd: '第0天',
                    v: 1,
                    text: '前史种子背景。',
                    delta: {
                        npcs: {
                            add: [
                                {
                                    name: '顾沉',
                                    title: '暗桩',
                                    personality: '冷漠'
                                }
                            ]
                        }
                    }
                }
            }
        },
        {
            is_user: false,
            name: 'AI',
            mes: '码头会面。',
            extra: {
                bbs_leaf: {
                    id: 'leaf_1',
                    swipe: 0,
                    timeEnd: '第1天 18:00',
                    v: 1,
                    text: '傍晚在旧码头确认了货物清单，气氛紧绷。',
                    delta: {
                        location: '旧码头',
                        sceneFocus: {
                            situation: '码头交接进入倒计时',
                            participants: ['苏晚']
                        },
                        npcs: {
                            add: [
                                {
                                    name: '苏晚',
                                    title: '情报贩子',
                                    personality: '敏锐',
                                    affinityInner: 1,
                                    affinityNote: '暗中观察对方是否可信'
                                }
                            ]
                        },
                        scenes: {
                            add: [
                                { path: ['港口区', '旧码头'], desc: '雾气弥漫的废弃栈桥' }
                            ]
                        },
                        plans: {
                            add: [
                                { kind: 'plan', content: '明晚子时前往仓库核对账本' }
                            ]
                        },
                        lifeDetails: {
                            add: [
                                { text: '习惯在左袖口藏一枚铜钥匙' }
                            ]
                        },
                        knowledge: [
                            { op: 'add', subject: '苏晚', text: '她私下留了一把备用钥匙在船舱' }
                        ]
                    }
                }
            }
        }
    ];

    await importBaiBaiToGraph({ chatId: 'p1-10-test', name1: '林东', chat }, g, { api: null });
    const checkOpts = { protagonistName: '林东', userNames: new Set(['林东', '__USER__']) };

    const seedNpcFact = g.facts.get('fact_bbs_leaf_seed_0_npc_顾沉');
    const summaryFact = g.facts.get('fact_bbs_leaf_1_summary');
    const focusFact = g.facts.get('fact_bbs_leaf_1_focus');
    const npcPublicFact = g.facts.get('fact_bbs_leaf_1_npc_苏晚');
    const sceneFact = g.facts.get('fact_bbs_leaf_1_scene_0');
    const planFact = g.facts.get('fact_bbs_leaf_1_plan_0');
    const detailFact = g.facts.get('fact_bbs_leaf_1_detail_0');
    const affinityFact = g.facts.get('fact_bbs_leaf_1_affinity_苏晚');
    const knowledgeFact = g.facts.get('fact_bbs_leaf_1_know_0');

    assert.ok(seedNpcFact && summaryFact && focusFact && npcPublicFact && sceneFact && planFact && detailFact && affinityFact && knowledgeFact);
    assert.equal(g.events.get('evt_bbs_leaf_leaf_1')?.protagonistPresent, true, '普通在场楼层事件应标 protagonistPresent: true');

    assert.equal(g.isFactKnownByProtagonist(summaryFact, checkOpts), true, 'summary 应为主角已知');
    assert.equal(g.isFactKnownByProtagonist(focusFact, checkOpts), true, 'sceneFocus 应为主角已知');
    assert.equal(g.isFactKnownByProtagonist(npcPublicFact, checkOpts), true, '非 seed 在场 NPC 公开档案应为主角已知');
    assert.equal(g.isFactKnownByProtagonist(sceneFact, checkOpts), true, 'scenes 应为主角已知');
    assert.equal(g.isFactKnownByProtagonist(planFact, checkOpts), true, 'plans 应为主角已知');
    assert.equal(g.isFactKnownByProtagonist(detailFact, checkOpts), true, '主角 lifeDetails 应为主角已知');

    assert.equal(g.isFactKnownByProtagonist(seedNpcFact, checkOpts), false, 'seed 前史 NPC 档案必须保持主角不知情');
    assert.equal(g.isFactKnownByProtagonist(affinityFact, checkOpts), false, 'affinityInner 必须保持主角不知情');
    assert.equal(g.isFactKnownByProtagonist(knowledgeFact, checkOpts), false, 'delta.knowledge 必须保持主角不知情');
    console.log('[PASS] P1-10: 柏宝书普通楼层公开知情与私密隔离通过');
}

// ============================================================================
// 3. [P1-11] 柏宝书增量 skip_covered 导入推进 compileState（保留旧物品与跨楼链路）
// ============================================================================
{
    const g = createGraph();
    const chat = [
        {
            is_user: false,
            name: 'AI',
            mes: '第0楼',
            extra: {
                bbs_leaf: {
                    id: 'leaf_0',
                    swipe: 0,
                    timeEnd: '第1天 09:00',
                    v: 1,
                    text: '拿到门禁卡。',
                    delta: {
                        items: { add: [{ name: '门禁卡', qty: 1, carried: true }] },
                        plans: { add: [{ kind: 'plan', content: '调查地下室' }] },
                        knowledge: [{ op: 'add', subject: '苏晚', text: '苏晚知道地下室密码' }]
                    }
                }
            }
        },
        {
            is_user: false,
            name: 'AI',
            mes: '第1楼',
            extra: {
                bbs_leaf: {
                    id: 'leaf_1',
                    swipe: 0,
                    timeEnd: '第1天 10:00',
                    v: 1,
                    text: '拿到手电筒。',
                    delta: {
                        items: { add: [{ name: '手电筒', qty: 1, carried: true }] }
                    }
                }
            }
        }
    ];

    await importBaiBaiToGraph({ chatId: 'p1-11-test', name1: '林东', chat }, g, { api: null });

    // 增量追加第2楼（索引2）
    chat.push({
        is_user: false,
        name: 'AI',
        mes: '第2楼',
        extra: {
            bbs_leaf: {
                id: 'leaf_2',
                swipe: 0,
                timeEnd: '第1天 11:00',
                v: 1,
                text: '捡到硬币，完成调查并撤销旧知识。',
                delta: {
                    items: { add: [{ name: '硬币', qty: 1, carried: true }] },
                    plans: { resolve: [{ id: 'plan:leaf_0#0', outcome: 'done', reason: '已查明地下室' }] },
                    knowledge: [{ op: 'remove', id: 'know:leaf_0#0' }]
                }
            }
        }
    });

    const res2 = await importBaiBaiToGraph(
        { chatId: 'p1-11-test', name1: '林东', chat },
        g,
        { api: null, conflictStrategy: 'skip_covered' }
    );
    assert.deepEqual(res2.skippedFloors, [0, 1], '第0、1楼应被 skip_covered 跳过');
    assert.equal(res2.importedEvents, 1, '仅应新导入第2楼');

    const snap = g.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: ['林东', '__USER__'] });
    const protoItems = snap.protagonist?.items || '';
    assert.ok(protoItems.includes('门禁卡'), `随身物品应保留门禁卡，实际: ${protoItems}`);
    assert.ok(protoItems.includes('手电筒'), `随身物品应保留手电筒，实际: ${protoItems}`);
    assert.ok(protoItems.includes('硬币'), `随身物品应包含新捡的硬币，实际: ${protoItems}`);

    const oldPlanFact = g.facts.get('fact_bbs_leaf_0_plan_0');
    const newPlanFact = g.facts.get('fact_bbs_leaf_2_plan_r0');
    assert.ok(oldPlanFact?.supersededBy === newPlanFact?.id, '跨楼计划 resolve 应通过 supersededBy 链接旧计划');

    const oldKnowFactId = 'fact_bbs_leaf_0_know_0';
    assert.equal(g.knowledgeEdges.get('苏晚')?.has(oldKnowFactId), false, '跨楼 knowledge.remove 应撤销旧知识知情边');
    console.log('[PASS] P1-11: 柏宝书增量 skip_covered 跨楼物品与状态链路延续通过');
}

// ============================================================================
// 4. [P1-12] backfill.js eventHasRecordedFacts 不再排除被 supersededBy 替代的事实
// ============================================================================
{
    const g = createGraph();
    const longStory = '这是一段足够长的有效楼层剧情正文，用于满足实质性楼层的最小字符数门槛要求，确保在智能补缺扫描中会被纳入覆盖率与空壳统计核验之中，避免因为字数过短而被提前过滤跳过。';
    const chat = [
        { is_user: true, name: '林东', mes: '第0楼用户发言' },
        { is_user: false, name: 'AI', mes: longStory },
        { is_user: true, name: '林东', mes: '第2楼用户发言' },
        { is_user: false, name: 'AI', mes: longStory },
    ];
    // 故意在索引2放一个实质性 AI 楼层（或直接用索引1与索引3，按提示让第2楼为 AI 楼）
    chat[2] = { is_user: false, name: 'AI', mes: longStory };

    await g.ingestEvent({
        event: {
            id: 'evt_floor_2',
            messageId: 2,
            floorStamp: floorStamp(chat[2]),
            timestamp: '第1天 12:00',
            location: '大厅',
            participants: ['苏晚'],
            summary: '第2楼实时建图事件'
        },
        facts: [
            { id: 'f1', content: '第2楼初始事实，将在第10楼被新事实替代', entities: ['苏晚'], timestamp: '第1天 12:00' }
        ],
        epistemicGrants: [{ npcId: '苏晚', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 2 }]
    }, { skipEmbedding: true });
    g.coveredFloors.set(2, floorStamp(chat[2]));

    await g.ingestEvent({
        event: {
            id: 'evt_floor_10',
            messageId: 10,
            timestamp: '第1天 18:00',
            location: '大厅',
            participants: ['苏晚'],
            summary: '第10楼更新事件'
        },
        facts: [
            { id: 'f2', content: '第10楼替代了 f1 的最新事实', entities: ['苏晚'], supersedesFactId: 'f1', timestamp: '第1天 18:00' }
        ],
        epistemicGrants: [{ npcId: '苏晚', factId: 'f2', sourceType: 'ACTOR', learnedAtMsg: 10 }]
    }, { skipEmbedding: true });

    assert.ok(g.facts.get('f1')?.supersededBy === 'f2', 'f1 应已被标记 supersededBy: f2');
    assert.equal(countEmptyFactShellFloors(chat, g), 0, '事实被后续楼层替代后，第2楼不应被误判为空壳楼层');

    const sources = planSources({ chat, chatId: 'p1-12-test' }, '', null, false, { tailReserve: 0 });
    const skipped = countSkippedCoveredSources(sources, g, chat);
    const batch = nextBatch(sources, g, { maxCount: 64, maxTokens: 100000, rawChat: chat });
    assert.ok(skipped >= 1, '已覆盖且有替代前事实的第2楼应计入跳过数');
    assert.equal(batch.some(s => s.refs?.some(r => r[0] === 2)), false, '智能补缺不应重复重提第2楼');
    console.log('[PASS] P1-12: backfill eventHasRecordedFacts 保留 supersededBy 事实通过');
}

// ============================================================================
// 5. [P1-13] provider_api.js 中止/超时瞬间立即释放 fetch 旁路与 TA 请求上下文
// ============================================================================
{
    const mockFetch = Object.assign(async () => ({}), {
        __twintailPlugin_fetch_v1__: { bypass: false }
    });
    const prevFetch = globalThis.fetch;
    const prevCtx = globalThis.__TA_PLUGIN_REQUEST_CTX__;
    globalThis.fetch = mockFetch;
    globalThis.__TA_PLUGIN_REQUEST_CTX__ = { active: null, stack: [] };

    const hangingCtx = {
        generateRaw: () => new Promise(() => {})
    };
    const cfg = { mode: 'tavern', timeoutSec: 1 };

    try {
        // 5a. 超时场景
        await assert.rejects(
            () => generateSummary(cfg, {
                systemPrompt: 'sys',
                prompt: 'user',
                timeoutMs: 50,
                bypassTransAmFetch: true,
            }, hangingCtx),
            err => err && (err.code === 'TIMEOUT' || /超时/.test(err.message))
        );
        assert.equal(globalThis.fetch.__twintailPlugin_fetch_v1__.bypass, false, '超时抛出瞬间 bypass 必须已恢复为 false');
        assert.equal(globalThis.__TA_PLUGIN_REQUEST_CTX__.active, null, '超时抛出瞬间 __TA_PLUGIN_REQUEST_CTX__.active 必须已释放为 null');

        // 5b. 外部 AbortController 中止场景
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 30);
        await assert.rejects(
            () => generateSummary(cfg, {
                systemPrompt: 'sys',
                prompt: 'user',
                signal: ac.signal,
                timeoutMs: 5000,
                bypassTransAmFetch: true,
            }, hangingCtx),
            err => err && err.name === 'AbortError'
        );
        assert.equal(globalThis.fetch.__twintailPlugin_fetch_v1__.bypass, false, 'Abort 抛出瞬间 bypass 必须已恢复为 false');
        assert.equal(globalThis.__TA_PLUGIN_REQUEST_CTX__.active, null, 'Abort 抛出瞬间 __TA_PLUGIN_REQUEST_CTX__.active 必须已释放为 null');
        console.log('[PASS] P1-13: provider_api 中止/超时瞬间释放全局 fetch 旁路与 TA 上下文通过');
    } finally {
        globalThis.fetch = prevFetch;
        if (prevCtx === undefined) delete globalThis.__TA_PLUGIN_REQUEST_CTX__;
        else globalThis.__TA_PLUGIN_REQUEST_CTX__ = prevCtx;
    }
}

console.log('ALL AUDIT BATCH 2 IMPORTER VERIFICATIONS PASSED');
