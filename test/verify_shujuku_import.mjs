import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
    detectShujukuOnlineApi,
    isShujukuTableData,
    extractShujukuFromOnlineApi,
    parseShujukuJson,
    extractShujukuFromChat,
    classifyShujukuSheet,
    buildShujukuImportPreview,
    applyShujukuDirectImport,
    buildShujukuAiBatches,
    inferLatestFloorPresenceFromChat
} from '../shujuku_import.js';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph, formatChronologicalLabel } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as providerApi from '../provider_api.js';
import * as worldbookSeed from '../worldbook_seed.js';
import * as shujukuImport from '../shujuku_import.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function makeSampleTableData() {
    return {
        mate: { type: 'ACU', version: 2 },
        sheet_0: {
            uid: 'uid_global',
            name: '全局数据表',
            orderNo: 0,
            content: [
                ['row_id', '主角当前所在地点', '当前时间', '上轮场景时间', '经过的时间'],
                ['1', '青石镇酒馆', '第3天·黄昏', '第3天·午后', '2小时']
            ]
        },
        sheet_1: {
            uid: 'uid_protag',
            name: '主角信息表',
            orderNo: 1,
            content: [
                ['row_id', '人物名称', '性别/年龄', '外貌特征', '职业/身份', '过往经历', '性格特点'],
                ['1', '陈默', '男/24', '黑衣短发，左眉有浅疤', '流浪剑客', '曾于北境边军效力三年', '冷静寡言']
            ]
        },
        sheet_2: {
            uid: 'uid_skills',
            name: '主角技能表',
            orderNo: 2,
            content: [
                ['row_id', '技能名称', '技能类型', '等级/阶段', '效果描述'],
                ['1', '听风辨位', '感知', '精通', '夜间可辨别十丈内脚步声']
            ]
        },
        sheet_3: {
            uid: 'uid_inv',
            name: '背包物品表',
            orderNo: 3,
            content: [
                ['row_id', '物品名称', '数量', '描述/效果', '类别'],
                ['1', '铁剑', '1', '百炼精铁所铸', '武器'],
                ['2', '止血散', '3', '外伤急救药粉', '药品']
            ]
        },
        sheet_4: {
            uid: 'uid_npcs',
            name: '重要角色表',
            orderNo: 4,
            content: [
                ['row_id', '姓名', '性别/年龄', '一句话介绍', '外貌特征', '持有的重要物品', '是否离场', '过往经历', '与主角关系', '当前状态', '情绪'],
                ['1', '苏晚', '女/22', '酒馆老板娘', '绯色长裙', '柜台铜钥匙', '否', '独自经营青石镇酒馆五年', '暗中信任', '擦拭酒杯', '警惕'],
                ['2', '赵铁柱', '男/35', '镇上铁匠', '粗布围裙', '锻造锤', '是', '年轻时打过猎', '点头之交', '打铁', '平静']
            ]
        },
        sheet_5: {
            uid: 'uid_chronicle',
            name: '纪要表',
            orderNo: 5,
            content: [
                ['row_id', '时间跨度', '地点', '纪要', '概览', '编码索引'],
                ['10', '第2天·夜', '青石镇西巷', '陈默与苏晚在西巷接头，苏晚交出一枚密信并嘱咐勿让赵铁柱察觉。', '西巷密信接头', 'C010'],
                ['11', '第3天·午后', '镇口集市', '镇口传来北境商队遇袭的消息，众人议论纷纷。', '商队遇袭传闻', 'C011']
            ]
        },
        sheet_6: {
            uid: 'uid_quests',
            name: '任务与事件表',
            orderNo: 6,
            content: [
                ['row_id', '任务名称', '任务类型', '发布者', '详细描述', '当前进度', '任务时限', '奖励', '惩罚'],
                ['20', '查探黑风寨', '主线', '苏晚', '潜入黑风寨查明失踪货物的下落', '进行中', '三日内', '银两五十', '线索中断']
            ]
        },
        sheet_7: {
            uid: 'uid_custom',
            name: '势力声望自定义表',
            orderNo: 7,
            content: [
                ['row_id', '势力名称', '声望值', '备注'],
                ['30', '青石商会', '友善', '曾协助护送药材']
            ]
        }
    };
}

async function testChannels() {
    console.log('--- 1. 测试通道 A / B / C ---');
    const sample = makeSampleTableData();

    // 通道 A：在线 API
    const mockWin = {
        AutoCardUpdaterAPI: {
            exportTableAsJson: () => sample,
            getTableHistoryContext: () => ({ isolationKey: 'slot_main' })
        }
    };
    const detA = detectShujukuOnlineApi(mockWin);
    assert.equal(detA.available, true);
    assert.equal(detA.hasHistoryContext, true);
    const resA = extractShujukuFromOnlineApi(mockWin);
    assert.equal(resA.ok, true);
    assert.equal(resA.source, 'online');
    assert.equal(resA.isolationKey, 'slot_main');
    assert.equal(resA.data.sheet_0.name, '全局数据表');

    // 通道 B：JSON 解析与哈罗图谱区分
    assert.equal(isShujukuTableData(sample), true);
    assert.equal(isShujukuTableData(JSON.stringify(sample)), true);
    assert.equal(isShujukuTableData({ npcs: [{ id: '苏晚' }], events: [], facts: [] }), false);
    const resB = parseShujukuJson(JSON.stringify(sample));
    assert.equal(resB.ok, true);
    assert.equal(resB.source, 'json');

    // 通道 C-1：V2 storageFrame 回放 + 多隔离槽 + sql_batch 告警
    const v2Base = {
        mate: { type: 'ACU', version: 2 },
        sheet_0: {
            uid: 'u0',
            name: '全局数据表',
            content: [['row_id', '主角当前所在地点', '当前时间'], ['1', '初始村', '第1天']]
        },
        sheet_4: {
            uid: 'u4',
            name: '重要角色表',
            content: [['row_id', '姓名', '是否离场'], ['1', '苏晚', '否'], ['2', '路人甲', '否']]
        },
        sheet_9: {
            uid: 'u9',
            name: '临时表',
            content: [['row_id', '内容'], ['1', '将被隐藏']]
        }
    };
    const slotBBase = {
        mate: { type: 'ACU', version: 2 },
        sheet_0: { uid: 'ub0', name: '全局数据表', content: [['row_id', '主角当前所在地点', '当前时间'], ['1', '平行世界', '第99天']] }
    };
    const chatV2 = [
        {
            mes: 'floor 0',
            TavernDB_ACU_IsolatedData: {
                default: {
                    storageFrame: {
                        checkpoint: { kind: 'full', data: v2Base }
                    }
                },
                alt_slot: {
                    storageFrame: {
                        checkpoint: { kind: 'full', data: slotBBase }
                    }
                }
            }
        },
        {
            mes: 'floor 1',
            TavernDB_ACU_IsolatedData: {
                default: {
                    storageFrame: {
                        sheetCheckpoints: {
                            sheet_9: { timeline: { kind: 'sheet_hide' } }
                        },
                        logs: [
                            { kind: 'row_upsert', sheetKey: 'sheet_0', row: ['1', '王都客栈', '第2天·晨'] },
                            { kind: 'row_delete', sheetKey: 'sheet_4', rowId: '2' },
                            { kind: 'sql_batch', sql: 'UPDATE ...' }
                        ]
                    }
                }
            }
        }
    ];
    const resCV2 = extractShujukuFromChat(chatV2, { isolationKey: 'default' });
    assert.equal(resCV2.ok, true);
    assert.equal(resCV2.isolationKey, 'default');
    assert.deepEqual(resCV2.availableIsolationKeys, ['default', 'alt_slot']);
    assert.equal(resCV2.snapshotFloor, 1);
    assert.equal(resCV2.data.sheet_0.content[1][1], '王都客栈');
    assert.equal(resCV2.data.sheet_4.content.length, 2); // header + 苏晚（路人甲被删除）
    assert.equal(resCV2.data.sheet_9, undefined); // sheet_hide 生效
    assert.ok(resCV2.warnings.some(w => w.includes('SQL 增量日志')));

    // 切换隔离槽 alt_slot
    const resCV2Alt = extractShujukuFromChat(chatV2, { isolationKey: 'alt_slot' });
    assert.equal(resCV2Alt.ok, true);
    assert.equal(resCV2Alt.data.sheet_0.content[1][1], '平行世界');

    // 通道 C-2：V1 independentData + incrementalData.rowDeltas 回放
    const chatV1 = [
        {
            mes: 'floor 0',
            TavernDB_ACU_IsolatedData: JSON.stringify({
                '': {
                    independentData: {
                        sheet_0: { uid: 'u0', name: '全局数据表', content: [['row_id', '地点', '时间'], ['1', '旧港', '第1天']] },
                        sheet_4: { uid: 'u4', name: '重要角色表', content: [['row_id', '姓名'], ['1', '阿七'], ['2', '阿八']] }
                    }
                }
            })
        },
        {
            mes: 'floor 1',
            TavernDB_ACU_IsolatedData: {
                '': {
                    incrementalData: {
                        sheet_4: {
                            rowDeltas: [
                                { op: 'upsert', row: ['1', '阿七（改）'] },
                                { op: 'delete', rowId: '2' }
                            ]
                        }
                    }
                }
            }
        }
    ];
    const resCV1 = extractShujukuFromChat(chatV1);
    assert.equal(resCV1.ok, true);
    assert.equal(resCV1.snapshotFloor, 1);
    assert.equal(resCV1.data.sheet_4.content[1][1], '阿七（改）');
    assert.equal(resCV1.data.sheet_4.content.length, 2);

    // 通道 C-3：旧版兼容字段 TavernDB_ACU_Data / SummaryData
    const chatLegacy = [
        {
            mes: 'floor 0',
            TavernDB_ACU_Data: {
                sheet_0: { uid: 'u0', name: '全局数据表', content: [['row_id', '地点', '时间'], ['1', '边城', '第5天']] }
            },
            TavernDB_ACU_SummaryData: {
                sheet_5: { uid: 'u5', name: '纪要表', content: [['row_id', '纪要'], ['1', '抵达边城']] }
            }
        }
    ];
    const resLegacy = extractShujukuFromChat(chatLegacy);
    assert.equal(resLegacy.ok, true);
    assert.equal(resLegacy.snapshotFloor, 0);
    assert.equal(resLegacy.data.sheet_0.content[1][1], '边城');
    assert.equal(resLegacy.data.sheet_5.content[1][1], '抵达边城');

    console.log('[PASS] 通道 A / B / C 与多隔离槽回放全部通过');
}

async function testPreviewAndDirectImport() {
    console.log('--- 2. 测试 Preview 与模式 1（0 Token 极速直导） ---');
    const sample = makeSampleTableData();
    const preview = buildShujukuImportPreview(sample);
    assert.equal(preview.ok, true);
    assert.equal(preview.sheets.length, 8);
    assert.equal(preview.globalPreview.storyTime, '第3天·黄昏');
    assert.equal(preview.globalPreview.location, '青石镇酒馆');
    assert.equal(preview.protagonistPreview.name, '陈默');
    assert.equal(preview.protagonistPreview.abilitiesCount, 1);
    assert.equal(preview.protagonistPreview.itemsCount, 2);
    assert.equal(preview.npcsPreview.length, 2);
    assert.equal(preview.npcsPreview[0].present, true);
    assert.equal(preview.npcsPreview[0].hasRelation, true);
    assert.equal(preview.npcsPreview[1].present, false);
    assert.equal(preview.chronicleCount, 2);
    assert.equal(preview.questCount, 1);
    assert.equal(preview.otherRowCount, 1);
    assert.equal(classifyShujukuSheet('sheet_7', sample.sheet_7), 'other');

    // 模式 1：mentioned
    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const receipt1 = await applyShujukuDirectImport(g, sample, {
        knowerMode: 'mentioned',
        currentFloor: 12
    });
    assert.equal(receipt1.ok, true);
    assert.equal(receipt1.storyTime, '第3天·黄昏');
    assert.equal(receipt1.location, '青石镇酒馆');
    assert.ok(receipt1.protagonistUpdatedFields >= 4);
    assert.equal(receipt1.npcsRegistered, 2);
    assert.equal(receipt1.npcsUpdated, 2);
    assert.equal(receipt1.relationsUpserted, 2);
    assert.equal(receipt1.factsSkippedDuplicate, 0);

    // 验证主角状态与 120 字以内物品拼接（通过底表基线进入 snapshot，而非污染 statusOverrides）
    const snap = g.getEffectiveStatusSnapshot();
    assert.equal(g.statusOverrides.size, 0);
    assert.equal(snap.protagonist.location, '青石镇酒馆');
    assert.ok(snap.protagonist.items.includes('铁剑×1'));
    assert.ok(snap.protagonist.items.length <= 120);

    // 验证 NPC 状态与基线关系
    const suWanSnap = snap.npcs.find(n => n.id === '苏晚');
    assert.ok(suWanSnap);
    assert.equal(suWanSnap.mood, '警惕');
    assert.ok(snap.relations.some(r => r.from === '苏晚' && r.to === '__USER__' && r.label === '暗中信任'));

    // 验证 mentioned 知情边界：row 10 提到苏晚和赵铁柱，row 11 未提具体 NPC 名
    assert.equal(g.knowledgeEdges.get('苏晚').has('acu:row:uid_chronicle:10:fact'), true);
    assert.equal(g.knowledgeEdges.get('赵铁柱').has('acu:row:uid_chronicle:10:fact'), true);
    assert.equal(g.knowledgeEdges.get('苏晚').has('acu:row:uid_chronicle:11:fact'), false);

    // 二次重复直导：100% 幂等去重
    const receipt2 = await applyShujukuDirectImport(g, sample, {
        knowerMode: 'mentioned',
        currentFloor: 12
    });
    assert.equal(receipt2.factsImported, 0);
    assert.ok(receipt2.factsSkippedDuplicate >= 8);

    // 测试 all_npcs 与 narrator 模式
    const gAll = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    await applyShujukuDirectImport(gAll, sample, { knowerMode: 'all_npcs' });
    assert.equal(gAll.knowledgeEdges.get('苏晚').has('acu:row:uid_chronicle:11:fact'), true);
    assert.equal(gAll.knowledgeEdges.get('赵铁柱').has('acu:row:uid_chronicle:11:fact'), true);

    const gNarr = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    await applyShujukuDirectImport(gNarr, sample, { knowerMode: 'narrator' });
    assert.equal(gNarr.knowledgeEdges.get('苏晚').has('acu:row:uid_chronicle:10:fact'), false);

    console.log('[PASS] Preview 与模式 1 极速直导（含 100% 幂等去重与 3 种知情模式）全部通过');
}

async function testAiBatchesAndIndexIntegration() {
    console.log('--- 3. 测试模式 2（AI 分批打包 + index.js 接线与状态栏同步） ---');
    const sample = makeSampleTableData();

    // 验证 buildShujukuAiBatches 分批与已导入跳过
    const gBatchTest = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const batches1 = buildShujukuAiBatches(sample, { graph: gBatchTest, maxCharsPerBatch: 150 });
    assert.ok(batches1.length >= 2, '小字符上限应拆成多批');
    assert.ok(batches1[0][0].text.includes('[龙血数据库·'));

    // 模拟已有 acu_ai 事件后应自动跳过
    await gBatchTest.ingestEvent({
        event: { id: 'acu_ai:uid_chronicle:10', messageId: -1, participants: [], summary: '已导' },
        facts: [{ id: 'acu_ai:uid_chronicle:10:f', content: '已导' }],
        epistemicGrants: []
    }, { skipEmbedding: true });
    const batches2 = buildShujukuAiBatches(sample, { graph: gBatchTest });
    const allKeys2 = batches2.flat().map(b => b.key);
    assert.ok(!allKeys2.includes('acu_ai:uid_chronicle:10'), '已导入行应自动跳过');

    // 在 vm 沙箱中加载真实 index.js 并测试 wandActions
    let indexSrc = readFileSync(join(__dirname, '../index.js'), 'utf-8');
    indexSrc = indexSrc.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
    indexSrc = indexSrc.replace(/export\s+(async\s+)?function\s+/g, '$1function ');
    indexSrc = indexSrc.replace(/export\s+const\s+/g, 'const ');
    indexSrc = indexSrc.replace(/export\s+\{[^}]*\};?/g, '');

    let capturedActions = null;
    let statusBarRenders = 0;
    let persistedCount = 0;
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const context = {
        chatId: 'shujuku-test-chat',
        name2: '苏晚',
        characters: [{ name: '苏晚' }],
        chat: [
            { is_user: false, name: '苏晚', mes: '第0楼：青石镇酒馆。' },
            {
                is_user: false,
                name: '苏晚',
                mes: '第1楼',
                TavernDB_ACU_IsolatedData: {
                    default: { storageFrame: { checkpoint: { kind: 'full', data: sample } } }
                }
            }
        ],
        chatMetadata: {},
        loadWorldInfo: async () => null,
        saveMetadata: async () => {},
        saveChat: async () => {}
    };
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            statusBarEnabled: true,
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.local/v1', model: 'mock-gpt' }
        }
    };
    providerApi.setSessionApiKey('summary', settings['st-epistemic-graph-rag'].summaryApi, 'mock-key');

    let readyPromise;
    function jquery(arg) {
        if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
        return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
    }

    const mockGenerateSummary = async (_cfg, { prompt }) => {
        const decodedPrompt = prompt.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        // 根据 prompt 中的 SOURCE 数量返回带知情边界与秘密标记的 JSON
        const sourceCount = (decodedPrompt.match(/SOURCE \d+/g) || []).length || 1;
        const items = [];
        for (let i = 0; i < sourceCount; i++) {
            if (i === 0 && decodedPrompt.includes('西巷接头')) {
                items.push({
                    sourceIndex: i,
                    storyTime: '第2天·夜',
                    location: '青石镇西巷',
                    participants: ['苏晚'],
                    facts: [{
                        id: 'f0',
                        content: '苏晚在西巷秘密交出一枚密信并叮嘱勿让赵铁柱察觉。',
                        quote: '苏晚交出一枚密信',
                        isSecret: true,
                        isCore: true,
                        entities: ['苏晚']
                    }],
                    grants: [
                        { npcId: '苏晚', factId: 'f0', sourceType: 'ACTOR', quote: '苏晚交出一枚密信' }
                    ]
                });
            } else {
                items.push({
                    sourceIndex: i,
                    storyTime: '第3天·午后',
                    location: '青石镇',
                    participants: [],
                    facts: [],
                    grants: []
                });
            }
        }
        return JSON.stringify({ items });
    };

    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...providerApi,
        ...worldbookSeed,
        ...shujukuImport,
        generateSummary: mockGenerateSummary,
        AutoCardUpdaterAPI: {
            exportTableAsJson: () => sample,
            getTableHistoryContext: () => ({ isolationKey: 'default' })
        },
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
            destroy: () => {}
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
        setTimeout, clearTimeout, setInterval, clearInterval,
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
        STATUS_FIELDS: ['location', 'state', 'mood', 'outfit', 'goal', 'items', 'personality']
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(indexSrc, sandbox, { filename: 'index.js' });
    await readyPromise;
    await new Promise(r => setTimeout(r, 30));

    assert.ok(capturedActions, 'wandActions 应成功挂载');

    // 1. detectShujukuSources
    const sourcesInfo = capturedActions.detectShujukuSources();
    assert.equal(sourcesInfo.onlineAvailable, true);
    assert.equal(sourcesInfo.chatAvailable, true);
    assert.deepEqual(sourcesInfo.chatIsolationKeys, ['default']);

    // 2. importGraphFile 识别龙血 JSON 并友好提示
    const wrongBtnRes = await capturedActions.importGraphFile(JSON.stringify(sample));
    assert.equal(wrongBtnRes.ok, false);
    assert.equal(wrongBtnRes.isShujukuFormat, true);

    // 3. previewShujukuImport
    const previewRes = capturedActions.previewShujukuImport({ source: 'chat', isolationKey: 'default' });
    assert.equal(previewRes.ok, true);
    assert.equal(previewRes.sheets.length, 8);

    // 4. runShujukuImport({ mode: 'ai' })
    const progressEvents = [];
    const aiReceipt = await capturedActions.runShujukuImport(
        { source: 'online', mode: 'ai' },
        (p) => progressEvents.push(p)
    );
    assert.equal(aiReceipt.ok, true);
    assert.equal(aiReceipt.mode, 'ai');
    assert.equal(aiReceipt.aiBatchesTotal, 1);
    assert.equal(aiReceipt.aiBatchesSucceeded, 1);
    assert.equal(aiReceipt.aiBatchesFailed, 0);
    assert.ok(progressEvents.length >= 2);
    assert.ok(statusBarRenders >= 2, '应触发状态栏同步渲染');
    assert.ok(persistedCount >= 2, '应持久化图谱');

    // 验证秘密事实知情边界：苏晚知情、赵铁柱不知情
    const secretFactId = 'acu_ai:uid_chronicle:10/0';
    assert.equal(graphInstance.facts.get(secretFactId)?.isSecret, true);
    assert.equal(graphInstance.knowledgeEdges.get('苏晚')?.has(secretFactId), true);
    assert.equal(graphInstance.knowledgeEdges.get('赵铁柱')?.has(secretFactId), false);

    // 5. wandActions.inferPresenceFromLatestFloor
    context.chat.push({
        is_user: false,
        is_system: false,
        mes: '<thinking>赵铁柱还在睡</thinking>\n苏晚推开酒馆大门，对林东点了点头。'
    });
    const inferActionRes = await capturedActions.inferPresenceFromLatestFloor();
    assert.equal(inferActionRes.ok, true);
    assert.deepEqual(Array.from(inferActionRes.presentNpcIds || []), ['苏晚'], 'inferPresenceFromLatestFloor 应忽略 thinking 并只识别苏晚');
    assert.deepEqual(Array.from(graphInstance.getEffectiveStatusSnapshot().presentNpcIds || []), ['苏晚']);

    console.log('[PASS] 模式 2 AI 补全知情边界、状态栏同步与 importGraphFile 识别全部通过');
}

async function testMemoryPanelShujukuUi() {
    console.log('--- 4. 测试 memory_panel.js 龙血导入 UI 接线与跨端样式 ---');
    const styleCss = readFileSync(join(__dirname, '../style.css'), 'utf8');
    for (const cls of [
        '.eg-shujuku-card',
        '.eg-shujuku-actions',
        '.eg-shujuku-preview',
        '.eg-shujuku-sheet-list',
        '.eg-shujuku-sheet-item',
        '.eg-shujuku-warn',
        '.eg-shujuku-result'
    ]) {
        assert.ok(styleCss.includes(cls), `style.css 应包含 ${cls}`);
    }
    assert.ok(styleCss.includes('font-size: 16px !important'), 'style.css 应包含移动端防缩放规则');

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
                }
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
                contains: c => this.classList._list().includes(c)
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
        click() {
            const panel = findRoot(this);
            if (panel) return panel.dispatchEvent({ type: 'click', target: this });
        }
        scrollIntoView() {}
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

    function findRoot(el) {
        let cur = el;
        while (cur?.parentElement) cur = cur.parentElement;
        return cur;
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
                if (txt.trim()) {
                    if (!parent.children.length) parent._text += txt;
                }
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
        createElement: tag => new MiniElement(tag)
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

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        Promise,
        Popup: PopupStub,
        POPUP_TYPE: { TEXT: 1, DISPLAY: 2 },
        HARO_CLOSED_DATA_URL: 'data:image/png;base64,closed',
        HARO_OPEN_DATA_URL: 'data:image/png;base64,open',
        document: docStub,
        window: { addEventListener() {}, removeEventListener() {} },
        localStorage: { getItem: () => null, setItem() {} },
        requestAnimationFrame: fn => fn()
    };
    vm.createContext(sandbox);
    vm.runInContext(panelSrc, sandbox);

    const sample = makeSampleTableData();
    const previewData = buildShujukuImportPreview(sample);
    const runCalls = [];
    const mockActions = {
        getState: () => ({
            hasChat: true,
            chatName: 'UI测试聊天',
            factCount: 2,
            settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200 },
            summaryApi: { mode: 'tavern' },
            vectorApi: { mode: 'disabled' },
            apiKeyState: {},
            inspector: { chatId: 'UI测试聊天', factCount: 2, npcs: [{ id: '苏晚', name: '苏晚' }], coveredFloorCount: 0, pluginHiddenCount: 0 }
        }),
        getStatusSnapshot: () => ({ relations: [] }),
        detectShujukuSources: () => ({
            onlineAvailable: true,
            chatAvailable: true,
            chatIsolationKeys: ['slot_a', 'slot_b'],
            chatSnapshotFloor: 3
        }),
        previewShujukuImport: ({ source, isolationKey }) => ({
            ...previewData,
            source,
            isolationKey: isolationKey || 'slot_a',
            availableIsolationKeys: ['slot_a', 'slot_b'],
            snapshotFloor: source === 'chat' ? 3 : -1,
            warnings: ['离线提示测试']
        }),
        runShujukuImport: async (opts, onProgress) => {
            runCalls.push(opts);
            onProgress?.({ stage: 'direct', current: 1, total: 1, message: '正在执行直导…' });
            return {
                ok: true,
                npcsRegistered: 2,
                npcsUpdated: 2,
                factsImported: 3,
                factsSkippedDuplicate: 0,
                relationsUpserted: 2,
                presenceMode: opts?.presenceMode || 'auto_latest',
                inferredPresentNpcIds: opts?.presenceMode === 'auto_latest' ? ['艾琳', '酒馆老板'] : []
            };
        },
        importGraphFile: async text => {
            if (text.includes('sheet_0')) {
                return { ok: false, isShujukuFormat: true, message: 'shujuku' };
            }
            return { npcs: 1, facts: 1 };
        }
    };

    sandbox.mountMemoryWand(mockActions);
    await sandbox.openMemoryCenter('settings');

    const panel = docStub.getElementById('eg-memory-panel');
    assert.ok(panel, '记忆中心面板应已渲染');
    assert.ok(panel.innerHTML.includes('v0.9.0-dev.12'), '顶栏版本号应为 v0.9.0-dev.12');
    const backfillTab = panel.querySelector('[data-tabpanel="backfill"]');
    const settingsTab = panel.querySelector('[data-tabpanel="settings"]');
    assert.ok(backfillTab?.querySelector('.eg-shujuku-card'), '提取与整理页签应直接包含龙血数据库导入卡片');
    assert.ok(backfillTab?.querySelector('.eg-baibai-card'), '提取与整理页签应直接包含柏宝书导入卡片');
    assert.equal(settingsTab?.querySelector('.eg-shujuku-card'), null, '接口与备份页签不应再包含龙血/柏宝书导入卡片');
    assert.equal(panel.querySelector('[data-action="gotoShujukuImport"]'), null, '提取与整理页签不应再渲染旧的跳转快捷条');
    assert.ok(panel.querySelector('[data-action="shujukuLoadOnline"]'), '应渲染在线读取按钮');
    assert.ok(panel.querySelector('[data-action="shujukuLoadChat"]'), '应渲染聊天捞取按钮');
    assert.ok(panel.querySelector('[data-action="shujukuLoadJsonFile"]'), '应渲染 JSON 上传按钮');
    assert.equal(panel.querySelector('[data-wb="shujukuSourceBadge"]').textContent, '🟢 检测到在线 API');

    // 点击实时读取按钮载入预览
    await panel.dispatchEvent({ type: 'click', target: panel.querySelector('[data-action="shujukuLoadOnline"]') })[0];
    const previewBox = panel.querySelector('[data-wb="shujukuPreviewBox"]');
    assert.equal(previewBox.hidden, false, '加载后应展示预览区');
    const checks = panel.querySelectorAll('[data-wb="shujukuSheetCheck"]');
    assert.equal(checks.length, 8, '应渲染 8 张表的勾选框');

    // 切换模式 ai -> 隐藏知情策略；切回 direct -> 显示知情策略并选择 all_npcs
    const modeSelect = panel.querySelector('[data-wb="shujukuModeSelect"]');
    const knowerWrap = panel.querySelector('[data-wb="shujukuKnowerWrap"]');
    modeSelect.value = 'ai';
    await panel.dispatchEvent({ type: 'change', target: modeSelect })[0];
    assert.equal(knowerWrap.hidden, true, 'AI 模式下应隐藏知情者策略');
    assert.ok(panel.innerHTML.includes('AI 阅读纪要转写为哈罗摘要与知情记忆'), '龙血预览区应包含 AI 阅读纪要转写为哈罗摘要与知情记忆 文案');
    const createEpisodesCb = panel.querySelector('[data-wb="shujukuCreateEpisodes"]');
    assert.ok(createEpisodesCb, '应渲染 [data-wb="shujukuCreateEpisodes"] 复选框');
    assert.equal(createEpisodesCb.checked, true, 'shujukuCreateEpisodes 默认应勾选');
    const aiOptsWrap = panel.querySelector('[data-wb="shujukuAiOptsWrap"]');
    assert.ok(aiOptsWrap, '应渲染 [data-wb="shujukuAiOptsWrap"] 容器');
    assert.equal(aiOptsWrap.hidden, false, 'AI 模式下 shujukuAiOptsWrap 应可见');

    modeSelect.value = 'direct';
    await panel.dispatchEvent({ type: 'change', target: modeSelect })[0];
    assert.equal(knowerWrap.hidden, false, '直导模式下应显示知情者策略');
    assert.equal(aiOptsWrap.hidden, true, '直导模式下 shujukuAiOptsWrap 应隐藏');

    const knowerSelect = panel.querySelector('[data-wb="shujukuKnowerMode"]');
    knowerSelect.value = 'all_npcs';
    await panel.dispatchEvent({ type: 'change', target: knowerSelect })[0];

    const presenceSelect = panel.querySelector('[data-wb="shujukuPresenceMode"]');
    assert.ok(presenceSelect, '预览区应渲染在场角色识别 3 选 1 下拉框');
    assert.equal(presenceSelect.value, 'auto_latest', '在场角色识别默认必须为 auto_latest');

    // 取消勾选最后一张表，点击确认导入
    checks[7].checked = false;
    await panel.dispatchEvent({ type: 'change', target: checks[7] })[0];
    await Promise.all(panel.dispatchEvent({ type: 'click', target: panel.querySelector('[data-action="shujukuRunImport"]') }));

    assert.equal(runCalls.length, 1, '应触发一次 runShujukuImport');
    assert.equal(runCalls[0].mode, 'direct');
    assert.equal(runCalls[0].knowerMode, 'all_npcs');
    assert.equal(runCalls[0].presenceMode, 'auto_latest', '默认应传 presenceMode: auto_latest');
    assert.equal(runCalls[0].selectedSheetKeys.length, 7, '取消勾选 1 张表后应只传 7 张');
    const resultText = panel.querySelector('[data-wb="shujukuResultBox"]').textContent;
    assert.ok(resultText.includes('新增角色 2'), '完成后应展示结果回执');
    assert.ok(resultText.includes('已自动从最新楼层识别 2 位在场角色：艾琳、酒馆老板'), '完成后应展示识别出的在场角色名');

    // 关闭预览后测试原有 importFileInput 智能分流
    await panel.dispatchEvent({ type: 'click', target: panel.querySelector('[data-action="shujukuClosePreview"]') })[0];
    assert.equal(previewBox.hidden, true, '取消预览后应隐藏');

    const importFileInput = panel.querySelector('[data-wb="importFileInput"]');
    importFileInput.files = [{ text: async () => JSON.stringify(sample) }];
    await Promise.all(panel.dispatchEvent({ type: 'change', target: importFileInput }));
    assert.equal(previewBox.hidden, false, '误传龙血 JSON 时应自动分流载入龙血预览');
    assert.equal(panel.querySelector('[data-tabpanel="backfill"]').classList.contains('is-active'), true, '误传龙血 JSON 时应自动切换至提取与整理页签');
    assert.ok(panel.querySelector('[data-state="notice"]').textContent.includes('龙血数据库导出的 JSON'), '应弹出友好分流提示');

    console.log('[PASS] memory_panel.js 龙血导入 UI 接线与跨端样式全部通过');
}

async function testLiveBugRegressions() {
    console.log('--- 5. 测试 v0.9.0-dev.2 真机 Bug 回归（__USER__ 污染、时间锚点回滚、在场状态） ---');
    const g = new LongTermEpistemicGraph({ chatId: 'live-reg-1' });
    g.ensureBaselineTimeAnchor([]);
    assert.equal(g.timeAnchor.currentLabel, '第1天·初始');

    // Bug 1: setManualStatusOverride('__USER__', ...) 与 registerNpc('__USER__') 严禁污染 this.npcs
    g.setManualStatusOverride('__USER__', 'mood', '镇定');
    g.registerNpc('__USER__', '主角');
    g.ensureNpc('__USER__');
    assert.equal(g.npcs.has('__USER__'), false, 'setManualStatusOverride/registerNpc 不得把 __USER__ 写入 graph.npcs');
    const snapBefore = g.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: ['林东', '__USER__'] });
    assert.equal(snapBefore.npcs.some(n => n.id === '__USER__'), false, 'snapshot.npcs 不得包含 __USER__');
    assert.equal(snapBefore.protagonist?.mood, '镇定', '主角状态应正常保留在 protagonist 字段');

    // deserialize 自动清理历史脏 __USER__
    const pollutedData = g.serialize();
    pollutedData.npcs.push(['__USER__', { id: '__USER__', name: '__USER__', aliases: [] }]);
    pollutedData.npcs.push(['苏晚', { id: '苏晚', name: '苏晚', aliases: [] }]);
    const gRestored = new LongTermEpistemicGraph({ chatId: 'live-reg-1' });
    gRestored.deserialize(pollutedData);
    assert.equal(gRestored.npcs.has('__USER__'), false, 'deserialize 必须自动清理历史脏 __USER__');
    assert.equal(gRestored.npcs.has('苏晚'), true, 'deserialize 应保留正常 NPC');

    // Bug 2: 龙血直导后 storyTime 不被冲回 '第1天·初始'，且默认 syncPresence=false 不把全员塞入 messagePresence
    const regTable = {
        sheet_0: {
            uid: 'sheet_0',
            name: '全局数据表',
            content: [
                ['row_id', '当前时间', '主角当前所在地点'],
                ['1', '第3天 22:40 雨夜', '旧港码头']
            ]
        },
        sheet_1: {
            uid: 'sheet_1',
            name: '主角信息表',
            content: [
                ['row_id', '人物名称', '当前状态'],
                ['1', '林东', '警觉']
            ]
        },
        sheet_2: {
            uid: 'sheet_2',
            name: '重要角色表',
            content: [
                ['row_id', '姓名', '位置', '当前状态', '是否离场'],
                ['1', '苏晚', '旧港码头', '待命', '否'],
                ['2', '顾沉', '安全屋', '休整', '是'],
                ['3', '白芷', '酒馆', '休息', '']
            ]
        },
        sheet_3: {
            uid: 'sheet_3',
            name: '纪要表',
            content: [
                ['row_id', '事件摘要'],
                ['1', '林东与苏晚在码头碰头'],
                ['2', '顾沉留在安全屋接应']
            ]
        }
    };

    const importRes = await applyShujukuDirectImport(g, regTable, {
        knowerMode: 'mentioned',
        protagonistName: '林东',
        currentFloor: 0
    });
    assert.equal(importRes.ok, true);
    assert.equal(g.npcs.has('__USER__'), false, '龙血直导后 graph.npcs 仍不得包含 __USER__');

    // 即使再次调用 recomputeCurrentStoryTime() 也不得被冲回 '第1天·初始'
    g.recomputeCurrentStoryTime();
    const snapAfter = g.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: ['林东', '__USER__'] });
    assert.equal(snapAfter.storyTime, '第3天 22:40 雨夜', '导入后的 storyTime 必须保持为 第3天 22:40 雨夜');
    assert.equal(snapAfter.npcs.some(n => n.id === '__USER__'), false, '导入后 snapshot.npcs 不得包含 __USER__');
    assert.deepEqual(snapAfter.presentNpcIds, [], '默认 syncPresence=false 时 presentNpcIds 必须保持为空');

    // 显式传 syncPresence: true 时，仅明确 是否离场=否 的角色标为在场，空单元格与 是 均不标为在场
    const gSync = new LongTermEpistemicGraph({ chatId: 'live-reg-sync' });
    await applyShujukuDirectImport(gSync, regTable, {
        knowerMode: 'mentioned',
        protagonistName: '林东',
        currentFloor: 2,
        syncPresence: true
    });
    const snapSync = gSync.getEffectiveStatusSnapshot({ protagonistName: '林东', userNames: ['林东', '__USER__'] });
    assert.deepEqual(snapSync.presentNpcIds, ['苏晚'], 'syncPresence=true 时仅明确 是否离场=否 的角色应标为在场，空单元格和 是 不得在场');

    // 无 是否离场 / 是否在场 列的 5 角色表，即使 syncPresence=true 也不得全员标为在场
    const noPresenceColTable = {
        sheet_2: {
            uid: 'sheet_no_col',
            name: '重要角色表',
            content: [
                ['row_id', '姓名', '当前状态'],
                ['1', '角色A', '待命'],
                ['2', '角色B', '待命'],
                ['3', '角色C', '待命'],
                ['4', '角色D', '待命'],
                ['5', '角色E', '待命']
            ]
        }
    };
    const gNoCol = new LongTermEpistemicGraph({ chatId: 'live-reg-nocol' });
    await applyShujukuDirectImport(gNoCol, noPresenceColTable, { currentFloor: 0, syncPresence: true });
    assert.deepEqual(gNoCol.getEffectiveStatusSnapshot().presentNpcIds, [], '无在场/离场列时即使 syncPresence=true 也不得标为在场');

    // 测试 setManualNpcPresence 与 clearCurrentPresence（含更早楼层旧在场防回捞）
    gSync.messagePresence.set(0, new Set(['顾沉']));
    const manualAdd = gSync.setManualNpcPresence('白芷', true, 2);
    assert.equal(manualAdd.ok, true);
    assert.deepEqual(gSync.getEffectiveStatusSnapshot().presentNpcIds.sort(), ['白芷', '苏晚'].sort());
    const manualDel = gSync.setManualNpcPresence('苏晚', false, 2);
    assert.equal(manualDel.ok, true);
    assert.deepEqual(gSync.getEffectiveStatusSnapshot().presentNpcIds, ['白芷']);
    const cleared = gSync.clearCurrentPresence(2);
    assert.equal(cleared.ok, true);
    assert.deepEqual(gSync.getEffectiveStatusSnapshot().presentNpcIds, [], 'clearCurrentPresence 后不得回退捞出 0 楼旧在场角色');

    // 6 位角色导入 + 最新楼层正文自动识别在场人物（含 presenceMode 3 选 1 回归）
    const sixNpcTable = {
        sheet_2: {
            uid: 'sheet_six_npcs',
            name: '重要角色表',
            content: [
                ['row_id', '姓名', '位置', '当前状态', '是否离场'],
                ['1', '艾琳', '酒馆', '擦拭短剑', '否'],
                ['2', '酒馆老板', '酒馆', '擦杯子', ''],
                ['3', '老船长', '码头', '出海', '是'],
                ['4', '苏晚', '安全屋', '待命', '否'],
                ['5', '顾沉', '档案馆', '查资料', ''],
                ['6', '白芷', '药铺', '配药', '']
            ]
        }
    };
    const mockChat = [
        { is_user: true, is_system: false, mes: '我走进了老港酒馆。' },
        {
            is_user: false,
            is_system: false,
            mes: '<thinking>苏晚和顾沉此时都在各自据点，不在酒馆。</thinking>\n艾琳靠在吧台边，低声说道：“老船长昨天已经提前离港了。”酒馆老板擦了擦玻璃杯，朝你点点头。\n<StatusPlaceHolderImpl/>'
        },
        {
            is_user: false,
            is_system: false,
            extra: { epistemic_graph_ooc: true },
            mes: 'OOC 调试楼层：白芷和苏晚都在场。'
        }
    ];

    const gAuto = new LongTermEpistemicGraph({ chatId: 'auto-latest-6' });
    const autoRes = await applyShujukuDirectImport(gAuto, sixNpcTable, {
        currentFloor: 2,
        rawChat: mockChat,
        presenceMode: 'auto_latest'
    });
    assert.equal(autoRes.presenceMode, 'auto_latest');
    assert.deepEqual(autoRes.inferredPresentNpcIds, ['艾琳', '酒馆老板'], 'auto_latest 应精准只将 艾琳 与 酒馆老板 标为在场（老船长已离场排除，苏晚/顾沉在 thinking 中排除，OOC 楼排除）');
    assert.deepEqual(gAuto.getEffectiveStatusSnapshot().presentNpcIds, ['艾琳', '酒馆老板']);

    const gAllAbsent = new LongTermEpistemicGraph({ chatId: 'all-absent-6' });
    const absentRes = await applyShujukuDirectImport(gAllAbsent, sixNpcTable, {
        currentFloor: 2,
        rawChat: mockChat,
        presenceMode: 'all_absent'
    });
    assert.equal(absentRes.presenceMode, 'all_absent');
    assert.deepEqual(absentRes.inferredPresentNpcIds, []);
    assert.deepEqual(gAllAbsent.getEffectiveStatusSnapshot().presentNpcIds, [], 'all_absent 模式下全部角色必须保持离场');

    const gTableFlag = new LongTermEpistemicGraph({ chatId: 'table-flag-6' });
    const tableRes = await applyShujukuDirectImport(gTableFlag, sixNpcTable, {
        currentFloor: 2,
        rawChat: mockChat,
        presenceMode: 'table_flag'
    });
    assert.equal(tableRes.presenceMode, 'table_flag');
    assert.deepEqual(gTableFlag.getEffectiveStatusSnapshot().presentNpcIds.sort(), ['艾琳', '苏晚'].sort(), 'table_flag 模式应仅按表格 是否离场=否 同步');

    console.log('[PASS] v0.9.0-dev.5 龙血导入与最新楼层在场识别回归断言全部通过');
}

async function testDedupAndNpcToNpcRelations() {
    console.log('--- 6. 测试 v0.9.0-dev.6 同名/括号变体角色去重与 NPC↔NPC 人际关系网直导 ---');
    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));

    // 预置已有角色「齐悦涵」（离场状态，且已有历史记忆）
    g.registerNpc('齐悦涵', '齐悦涵');
    await g.ingestEvent({
        event: {
            id: 'ev_pre_qiyuehan',
            messageId: 1,
            timestamp: '第1天·上午',
            location: '教学楼',
            participants: ['齐悦涵'],
            summary: '齐悦涵在教室外捡到一张旧纸条',
            worldbookSeed: { knowers: ['齐悦涵'] }
        },
        facts: [{
            id: 'fact_pre_qiyuehan',
            content: '齐悦涵在教室外捡到一张旧纸条',
            entities: ['齐悦涵'],
            timestamp: '第1天·上午'
        }],
        epistemicGrants: [{
            npcId: '齐悦涵',
            factId: 'fact_pre_qiyuehan',
            sourceType: 'ACTOR'
        }]
    }, { skipEmbedding: true });

    const tableWithVariantsAndRels = {
        mate: { type: 'ACU', version: 2 },
        sheet_0: {
            uid: 'u_global',
            name: '全局数据表',
            orderNo: 0,
            content: [
                ['row_id', '主角当前所在地点', '当前时间'],
                ['1', '宿舍楼', '第2天·夜']
            ]
        },
        sheet_1: {
            uid: 'u_npcs',
            name: '重要角色表',
            orderNo: 1,
            content: [
                ['row_id', '姓名', '别名', '当前状态', '是否离场', '人际关系'],
                ['1', '齐悦涵（同班同学）', '小齐', '看书', '是', '对苏雪：生死之交的闺蜜；对主角：暗自信赖'],
                ['2', '苏雪', '', '整理笔记', '否', '与齐悦涵是室友']
            ]
        },
        sheet_2: {
            uid: 'u_rels',
            name: '人际关系表',
            orderNo: 2,
            content: [
                ['row_id', '角色A', '角色B', '关系描述'],
                ['1', '苏雪', '齐悦涵', '互相照应的室友'],
                ['2', '主角', '苏雪', '信任的搭档']
            ]
        }
    };

    assert.equal(classifyShujukuSheet('sheet_2', tableWithVariantsAndRels.sheet_2), 'relations');
    const preview = buildShujukuImportPreview(tableWithVariantsAndRels);
    assert.equal(preview.ok, true);
    assert.equal(preview.relationCount, 2);
    const relSheetPreview = preview.sheets.find(s => s.key === 'sheet_2');
    assert.equal(relSheetPreview?.category, 'relations');
    assert.equal(relSheetPreview?.categoryLabel, '人际关系');

    const receipt = await applyShujukuDirectImport(g, tableWithVariantsAndRels, {
        knowerMode: 'mentioned',
        protagonistName: '陈默',
        currentFloor: 5,
        presenceMode: 'table_flag'
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.npcsRegistered, 1, '仅苏雪为新增角色，齐悦涵（同班同学）不得重复新建');
    assert.equal(g.npcs.size, 2, '图谱中只能有 齐悦涵 和 苏雪 两位 NPC');
    assert.equal(g.npcs.has('齐悦涵（同班同学）'), false, '不得以带括号变体名新建第二个齐悦涵');
    const qyh = g.npcs.get('齐悦涵');
    assert.ok(qyh.aliases.includes('齐悦涵（同班同学）'), '变体名应写入齐悦涵 aliases');
    assert.ok(qyh.aliases.includes('小齐'), '别名列应写入齐悦涵 aliases');
    assert.equal(g.facts.has('fact_pre_qiyuehan'), true, '原有记忆必须完整保留');
    assert.equal(g.knowledgeEdges.get('齐悦涵')?.has('fact_pre_qiyuehan'), true, '原有认知边必须完整保留');

    // 验证同时写入 NPC↔NPC 与 NPC↔主角 关系
    const snap = g.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    const rels = snap.relations || [];
    assert.ok(rels.some(r => r.from === '齐悦涵' && r.to === '苏雪' && r.label.includes('闺蜜')), '应写入 齐悦涵->苏雪 NPC↔NPC 关系');
    assert.ok(rels.some(r => r.from === '齐悦涵' && r.to === '__USER__' && r.label.includes('暗自信赖')), '应写入 齐悦涵->__USER__ 关系');
    assert.ok(rels.some(r => r.from === '苏雪' && r.to === '齐悦涵' && r.label.includes('互相照应的室友')), '应写入独立人际关系表的 苏雪->齐悦涵 NPC↔NPC 关系');
    assert.ok(rels.some(r => r.from === '__USER__' && r.to === '苏雪' && r.label.includes('信任的搭档')), '应写入独立人际关系表的 __USER__->苏雪 关系');

    // 幂等重导一次不应重复新建角色或报错
    const receipt2 = await applyShujukuDirectImport(g, tableWithVariantsAndRels, {
        knowerMode: 'mentioned',
        protagonistName: '陈默',
        currentFloor: 5,
        presenceMode: 'table_flag'
    });
    assert.equal(receipt2.ok, true);
    assert.equal(receipt2.npcsRegistered, 0);
    assert.equal(g.npcs.size, 2);

    console.log('[PASS] v0.9.0-dev.6 同名/括号变体角色去重与 NPC↔NPC 人际关系网直导全部通过');
}

async function testShujukuBaselinePriorityAndOverrideCleanup() {
    console.log('--- 7. 测试 v0.9.0-dev.8 龙血底表基线优先级、旧记忆覆盖与假手改自动清理 ---');
    const sample = makeSampleTableData();
    const g = new LongTermEpistemicGraph({ chatId: 'shujuku-baseline-1' });

    // 7.1 龙血直导后：状态与关系正常显示，但无假「手改」标签，且 coveredFloors 不包含 0
    const res1 = await applyShujukuDirectImport(g, sample, {
        knowerMode: 'mentioned',
        protagonistName: '陈默',
        currentFloor: 5,
        presenceMode: 'table_flag'
    });
    assert.equal(res1.ok, true);
    assert.equal(g.coveredFloors.has(0), false, '龙血底表导入不得把第 0 楼误标为 coveredFloors');
    assert.equal(g.events.get('shujuku:status_baseline')?.shujukuBaseline, true, '应生成 shujukuBaseline 事件');

    // 验证序列化往返保留 shujukuBaseline
    const gRoundTrip = LongTermEpistemicGraph.fromJSON(g.toJSON());
    assert.equal(gRoundTrip.events.get('shujuku:status_baseline')?.shujukuBaseline, true, 'toJSON/fromJSON 必须保留 shujukuBaseline 标记');

    const snap1 = gRoundTrip.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    assert.equal(snap1.protagonist?.state, '流浪剑客', '主角底表状态应正常显示');
    assert.equal(snap1.protagonist?.location, '青石镇酒馆', '主角底表地点应正常显示');
    assert.deepEqual(snap1.protagonist?.overriddenFields, [], '主角底表不得带假手改标签');
    const suwan1 = snap1.npcs.find(n => n.id === '苏晚');
    assert.ok(suwan1, '应包含苏晚');
    assert.equal(suwan1.state, '擦拭酒杯', 'NPC 底表状态应正常显示');
    assert.equal(suwan1.mood, '警惕', 'NPC 底表情绪应正常显示');
    assert.deepEqual(suwan1.overriddenFields, [], 'NPC 底表不得带假手改标签');
    const relSuwan1 = snap1.relations.find(r => r.from === '苏晚' && r.to === '__USER__');
    assert.equal(relSuwan1?.label, '暗中信任', '底表关系应正常显示');
    assert.notEqual(relSuwan1?.overridden, true, '底表关系不得带 overridden: true');

    // 7.2 随后导入旧记忆（第 0 楼 / 第 5 楼）：真实楼层立即覆盖底表对应字段与关系，未提及字段继续保留底表兜底
    await gRoundTrip.ingestEvent({
        event: {
            id: 'old_mem_floor_0',
            messageId: 0,
            timestamp: '第3天·夜',
            location: '酒馆后院',
            participants: ['苏晚']
        },
        facts: [],
        epistemicGrants: [],
        statusDelta: {
            '__USER__': { state: '潜行侦查' },
            '苏晚': { state: '收起密信' }
        },
        relationDelta: [
            { from: '苏晚', to: '__USER__', label: '生死托付' }
        ]
    }, { skipEmbedding: true });

    const snap2 = gRoundTrip.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    assert.equal(snap2.protagonist?.state, '潜行侦查', '第 0 楼真实事件应立即覆盖主角龙血底表状态');
    assert.equal(snap2.protagonist?.outfit, '黑衣短发，左眉有浅疤', '未提及的主角底表字段应保留兜底');
    const suwan2 = snap2.npcs.find(n => n.id === '苏晚');
    assert.equal(suwan2?.state, '收起密信', '第 0 楼真实事件应立即覆盖 NPC 龙血底表状态');
    assert.equal(suwan2?.mood, '警惕', '未提及的 NPC 底表字段应保留兜底');
    const relSuwan2 = snap2.relations.find(r => r.from === '苏晚' && r.to === '__USER__');
    assert.equal(relSuwan2?.label, '生死托付', '第 0 楼真实事件应立即覆盖龙血底表关系');

    // 7.3 真正的手改仍享最高优先级，且 clearAllManualOverrides() 可一键清空
    gRoundTrip.setManualStatusOverride('__USER__', 'state', '玩家手改状态', 5);
    gRoundTrip.setManualStatusOverride('苏晚', 'mood', '玩家手改情绪', 5);
    gRoundTrip.upsertManualRelation('苏晚', '__USER__', '玩家手改关系', 5);

    const snap3 = gRoundTrip.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    assert.equal(snap3.protagonist?.state, '玩家手改状态');
    assert.deepEqual(snap3.protagonist?.overriddenFields, ['state']);
    const suwan3 = snap3.npcs.find(n => n.id === '苏晚');
    assert.equal(suwan3?.mood, '玩家手改情绪');
    assert.deepEqual(suwan3?.overriddenFields, ['mood']);
    const relSuwan3 = snap3.relations.find(r => r.from === '苏晚' && r.to === '__USER__');
    assert.equal(relSuwan3?.label, '玩家手改关系');
    assert.equal(relSuwan3?.overridden, true);

    const cleared = gRoundTrip.clearAllManualOverrides();
    assert.equal(cleared.ok, true);
    assert.equal(cleared.clearedStatusFields, 2);
    assert.equal(cleared.clearedRelations, 1);
    const snap4 = gRoundTrip.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    assert.equal(snap4.protagonist?.state, '潜行侦查', '清空手改后应回落到真实楼层状态');
    assert.deepEqual(snap4.protagonist?.overriddenFields, []);
    assert.equal(snap4.npcs.find(n => n.id === '苏晚')?.mood, '警惕', '清空手改后应回落到底表情绪');
    assert.equal(snap4.relations.find(r => r.from === '苏晚' && r.to === '__USER__')?.label, '生死托付');

    // 7.4 模拟旧版存档假手改 + 1 条真手改，重导龙血后自动清理同值假手改并保留不同值真手改
    const gLegacy = new LongTermEpistemicGraph({ chatId: 'shujuku-legacy-cleanup' });
    gLegacy.registerNpc('苏晚', '苏晚');
    gLegacy.setManualStatusOverride('__USER__', 'state', '流浪剑客', 5); // 与龙血同值（假手改）
    gLegacy.setManualStatusOverride('__USER__', 'mood', '玩家真实手改心情', 5); // 与龙血不同值（真手改）
    gLegacy.setManualStatusOverride('苏晚', 'state', '擦拭酒杯', 5); // 与龙血同值（假手改）
    gLegacy.setManualStatusOverride('苏晚', 'mood', '玩家真实微调情绪', 5); // 与龙血不同值（真手改）
    gLegacy.upsertManualRelation('苏晚', '__USER__', '暗中信任', 5); // 与龙血同值（假手改）
    gLegacy.upsertManualRelation('赵铁柱', '__USER__', '玩家自定义关系', 5); // 与龙血不同值（真手改）

    await applyShujukuDirectImport(gLegacy, sample, {
        knowerMode: 'mentioned',
        protagonistName: '陈默',
        currentFloor: 5,
        presenceMode: 'table_flag'
    });

    assert.equal(gLegacy.statusOverrides.get('__USER__')?.state, undefined, '与龙血同值的假主角手改应自动解除');
    assert.equal(gLegacy.statusOverrides.get('__USER__')?.mood?.value, '玩家真实手改心情', '不同值的真主角手改必须完整保留');
    assert.equal(gLegacy.statusOverrides.get('苏晚')?.state, undefined, '与龙血同值的假 NPC 手改应自动解除');
    assert.equal(gLegacy.statusOverrides.get('苏晚')?.mood?.value, '玩家真实微调情绪', '不同值的真 NPC 手改必须完整保留');
    assert.equal(gLegacy.relationOverrides.has('苏晚\u0000__USER__'), false, '与龙血同值的假关系手改应自动解除');
    assert.equal(gLegacy.relationOverrides.get('赵铁柱\u0000__USER__')?.label, '玩家自定义关系', '不同值的真关系手改必须完整保留');

    // 7.5 柏宝书 4 档优先级验证：shujukuBaseline (-0.5) < baibaiImport.seed (-0.25) < baibaiImport(floor N) < 常规剧情/补缺(floor N) < 手改
    const g4Tier = new LongTermEpistemicGraph({ chatId: 'shujuku-baibai-4tier' });
    await applyShujukuDirectImport(g4Tier, sample, {
        knowerMode: 'mentioned',
        protagonistName: '陈默',
        currentFloor: 5,
        presenceMode: 'table_flag'
    });
    await g4Tier.ingestEvent({
        event: {
            id: 'baibai:seed:1',
            messageId: -1,
            timestamp: '第2天',
            participants: [],
            protagonistPresent: false,
            baibaiImport: { leafId: 'seed_1', floor: -1, seed: true }
        },
        facts: [],
        epistemicGrants: [],
        statusDelta: {
            '__USER__': { state: '柏宝书前史状态' },
            '苏晚': { state: '柏宝书前史苏晚', mood: '柏宝书前史警惕' }
        },
        relationDelta: [
            { from: '苏晚', to: '__USER__', label: '柏宝书前史关系' }
        ]
    }, { skipEmbedding: true });

    const snapBaiSeed = g4Tier.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    assert.equal(snapBaiSeed.protagonist?.isPresent, true, 'baibaiImport.seed 不得覆盖 protagonistIsPresent');
    assert.equal(snapBaiSeed.protagonist?.state, '柏宝书前史状态', 'baibaiImport.seed (-0.25) 应覆盖 shujukuBaseline (-0.5)');
    assert.equal(snapBaiSeed.protagonist?.outfit, '黑衣短发，左眉有浅疤', '柏宝书未提及的主角底表字段应保留兜底');
    assert.equal(snapBaiSeed.npcs.find(n => n.id === '苏晚')?.state, '柏宝书前史苏晚');
    assert.equal(snapBaiSeed.relations.find(r => r.from === '苏晚' && r.to === '__USER__')?.label, '柏宝书前史关系');

    // 同楼层 floor 3：先入常规剧情，再入同楼层 baibaiImport 叶子，常规剧情仍应胜出
    await g4Tier.ingestEvent({
        event: {
            id: 'haro_floor_3',
            messageId: 3,
            timestamp: '第3天·下午',
            participants: ['苏晚']
        },
        facts: [],
        epistemicGrants: [],
        statusDelta: {
            '__USER__': { state: '哈罗3楼真实状态' },
            '苏晚': { state: '哈罗3楼真实苏晚' }
        },
        relationDelta: [
            { from: '苏晚', to: '__USER__', label: '哈罗3楼真实关系' }
        ]
    }, { skipEmbedding: true });
    await g4Tier.ingestEvent({
        event: {
            id: 'baibai:leaf:3',
            messageId: 3,
            timestamp: '第3天·下午',
            participants: ['苏晚'],
            baibaiImport: { leafId: 'leaf_3', floor: 3, stamp: 's3' }
        },
        facts: [],
        epistemicGrants: [],
        statusDelta: {
            '__USER__': { state: '柏宝书3楼状态' },
            '苏晚': { state: '柏宝书3楼苏晚', goal: '柏宝书3楼目标' }
        },
        relationDelta: [
            { from: '苏晚', to: '__USER__', label: '柏宝书3楼关系' }
        ]
    }, { skipEmbedding: true });

    const snapSameFloor = g4Tier.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    assert.equal(snapSameFloor.protagonist?.state, '哈罗3楼真实状态', '同楼层常规事件应排在 baibaiImport 之后并胜出');
    assert.equal(snapSameFloor.npcs.find(n => n.id === '苏晚')?.state, '哈罗3楼真实苏晚', '同楼层常规事件应覆盖柏宝书叶子');
    assert.equal(snapSameFloor.npcs.find(n => n.id === '苏晚')?.goal, '柏宝书3楼目标', '同楼层柏宝书独有字段仍应保留');
    assert.equal(snapSameFloor.relations.find(r => r.from === '苏晚' && r.to === '__USER__')?.label, '哈罗3楼真实关系');

    console.log('[PASS] v0.9.0-dev.8 龙血底表基线优先级、旧记忆覆盖与假手改自动清理全部通过');
}

async function testProtagonistOwnedSeedFactsKnown() {
    console.log('--- 8. 测试 v0.9.0-dev.9 主角自身背景/技能(F-1)/任务/总结知情回归与旧档自愈 ---');
    const graph = new LongTermEpistemicGraph();
    const tables = {
        sheet_protag: {
            uid: 'sheet_protag',
            name: '主角信息',
            content: [
                ['row_id', '人物名称', '当前地点', '过往经历'],
                ['p1', '林野', '天台', '曾在北境服役三年，熟悉夜间侦察。']
            ]
        },
        sheet_skills: {
            uid: 'sheet_skills',
            name: '技能与能力',
            content: [
                ['row_id', '技能名称', '等级', '说明'],
                ['F-1', '鹰眼视觉', 'Lv.3', '在暗处看清百米外目标']
            ]
        },
        sheet_npcs: {
            uid: 'sheet_npcs',
            name: '重要角色',
            content: [
                ['row_id', '角色名称', '当前地点', '人物背景', '是否出场'],
                ['n1', '苏晚', '档案室', '暗中替地下组织传递情报。', '是']
            ]
        },
        sheet_quests: {
            uid: 'sheet_quests',
            name: '当前任务',
            content: [
                ['row_id', '任务名称', '状态'],
                ['q1', '潜入旧档案室取回密钥', '进行中']
            ]
        },
        sheet_chronicle: {
            uid: 'sheet_chronicle',
            name: '总结表',
            content: [
                ['row_id', '摘要'],
                ['c1', '第一天夜里林野抵达天台并检查装备。']
            ]
        }
    };

    const res = await applyShujukuDirectImport(graph, { mate: { type: 'ACU', version: 2 }, ...tables }, {
        knowerMode: 'none',
        presenceMode: 'table_flag',
        protagonistName: '林野',
        userNames: ['__USER__', '林野']
    });
    assert.ok(res.factsImported >= 5, '应导入主角背景、技能、NPC背景、任务与总结');

    const checkOpts = { protagonistName: '林野', userNames: new Set(['__USER__', '林野']) };
    const protagBioFact = graph.facts.get('acu:protag_bio:sheet_protag:p1:fact');
    const skillFact = graph.facts.get('acu:protag:sheet_skills:F-1:fact');
    const questFact = graph.facts.get('acu:row:sheet_quests:q1:fact');
    const chronicleFact = graph.facts.get('acu:row:sheet_chronicle:c1:fact');
    const npcBgFact = [...graph.facts.values()].find(f => f.content.includes('暗中替地下组织传递情报'));

    assert.ok(protagBioFact, '应存在主角过往经历事实');
    assert.ok(skillFact, '应存在主角技能 F-1 事实');
    assert.ok(questFact, '应存在任务事实');
    assert.ok(chronicleFact, '应存在剧情总结事实');
    assert.ok(npcBgFact, '应存在纯 NPC 背景事实');

    assert.equal(graph.isFactKnownByProtagonist(protagBioFact, checkOpts), true, '主角背景应为主角知情');
    assert.equal(graph.isFactKnownByProtagonist(skillFact, checkOpts), true, '主角技能 F-1 应为主角知情');
    assert.equal(graph.isFactKnownByProtagonist(questFact, checkOpts), true, '当前任务应为主角知情');
    assert.equal(graph.isFactKnownByProtagonist(chronicleFact, checkOpts), false, '剧情总结/纪事表默认应保持主角不知情隔离（防暗线剧透）');
    assert.equal(graph.isFactKnownByProtagonist(npcBgFact, checkOpts), false, '纯 NPC 背景事实仍应保持主角不知情隔离');

    // 模拟旧存档在 dev.7 被误标 protagonistKnown: false（非 manual）的 shujuku:skill:... 自动自愈
    await graph.ingestEvent({
        event: {
            id: 'shujuku:skill:legacy_1',
            messageId: -1,
            timestamp: '',
            participants: [],
            worldbookSeed: { knowers: [] }
        },
        facts: [{
            id: 'shujuku:skill:legacy_1:fact',
            content: '林野技能/能力：旧版技能描述',
            entities: [],
            protagonistKnown: false
        }],
        epistemicGrants: []
    }, { skipEmbedding: true });

    const legacySkillFact = graph.facts.get('shujuku:skill:legacy_1:fact');
    assert.equal(
        graph.isFactKnownByProtagonist(legacySkillFact, checkOpts),
        true,
        '旧存档非 manual 的 shujuku:skill:... 误标应自动自愈为 true'
    );

    // 用户手动设为不知情后，应绝对尊重手动设置（含序列化往返）
    const manualHide = graph.setFactProtagonistKnown('shujuku:skill:legacy_1:fact', false);
    assert.equal(manualHide.ok, true);
    assert.equal(legacySkillFact.protagonistKnownSource, 'manual');
    assert.equal(
        graph.isFactKnownByProtagonist(legacySkillFact, checkOpts),
        false,
        '用户手动 setFactProtagonistKnown(id, false) 后应尊重手动设置返回 false'
    );

    const restored = LongTermEpistemicGraph.fromJSON(graph.toJSON());
    const restoredLegacySkill = restored.facts.get('shujuku:skill:legacy_1:fact');
    assert.equal(restoredLegacySkill.protagonistKnownSource, 'manual', 'toJSON/fromJSON 应持久化 protagonistKnownSource');
    assert.equal(restored.isFactKnownByProtagonist(restoredLegacySkill, checkOpts), false, '往返后仍应尊重手动设置');

    console.log('[PASS] v0.9.0-dev.9 主角自身背景/技能/任务/总结知情回归与旧档自愈全部通过');
}

async function testAiSummaryEpisodesAndFiveTierPriority() {
    console.log('--- 9. 测试 v0.9.0-dev.10 龙血 AI 阅读纪要转写为哈罗摘要、大事件折叠与 5 档优先级 ---');

    // 9.1 单元测试：LongTermEpistemicGraph 序列化 acuAiKey、5 档优先级、applyEpisodeConsolidation(allowNoNpcKnowers) 与 floorLabel
    const gUnit = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    gUnit.registerNpc('苏晚');
    gUnit.registerNpc('赵铁柱');

    await gUnit.ingestEvent({
        event: { id: 'shujuku:baseline:0', messageId: -1, shujukuBaseline: true, participants: [] },
        facts: [],
        epistemicGrants: [],
        statusDelta: { '苏晚': { state: '静态底表状态', mood: '平静', outfit: '青衫' } },
        relationDelta: [{ from: '苏晚', to: '__USER__', label: '底表初识' }]
    }, { skipEmbedding: true });

    await gUnit.ingestEvent({
        event: {
            id: 'acu_ai:uid_chronicle:10',
            acuAiKey: 'acu_ai:uid_chronicle:10',
            messageId: -1,
            timestamp: '第2天·夜',
            location: '青石镇西巷',
            participants: ['苏晚'],
            protagonistPresent: true
        },
        facts: [
            { id: 'acu_ai:uid_chronicle:10/0', messageId: -1, content: '陈默独自前往青石镇西巷查看暗记。', isCore: false, entities: [] },
            { id: 'acu_ai:uid_chronicle:10/1', messageId: -1, content: '陈默在西巷墙角找到半枚铜钱信物。', isCore: false, entities: [] },
            { id: 'acu_ai:uid_chronicle:10/2', messageId: -1, content: '赵铁柱在暗处偷听并记下了暗号。', isCore: false, isSecret: true, protagonistKnown: false, entities: ['赵铁柱'] }
        ],
        epistemicGrants: [
            { npcId: '赵铁柱', factId: 'acu_ai:uid_chronicle:10/2', sourceType: 'ACTOR' }
        ],
        statusDelta: { '苏晚': { state: '西巷接头中', mood: '警惕' } },
        relationDelta: [{ from: '苏晚', to: '__USER__', label: '密信盟友' }]
    }, { skipEmbedding: true });

    assert.equal(gUnit.facts.get('acu_ai:uid_chronicle:10/0')?.protagonistKnown, true, 'acuAiKey 事件未显式指定 protagonistKnown 时应跟随 protagonistPresent: true');
    assert.equal(gUnit.facts.get('acu_ai:uid_chronicle:10/2')?.protagonistKnown, false, '显式 protagonistKnown: false 不应被覆盖');

    const snapAfterAcuAi = gUnit.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    assert.equal(snapAfterAcuAi.npcs.find(n => n.id === '苏晚')?.state, '西巷接头中', '第1档 acuAiKey (-0.35) 应覆盖第0档 shujukuBaseline (-0.5)');
    assert.equal(snapAfterAcuAi.npcs.find(n => n.id === '苏晚')?.outfit, '青衫', '底表独有字段应保留');
    assert.equal(snapAfterAcuAi.relations.find(r => r.from === '苏晚' && r.to === '__USER__')?.label, '密信盟友');

    // 验证序列化往返保留 acuAiKey
    const gRoundTrip = LongTermEpistemicGraph.fromJSON(gUnit.toJSON());
    assert.equal(gRoundTrip.events.get('acu_ai:uid_chronicle:10')?.acuAiKey, 'acu_ai:uid_chronicle:10', 'toJSON/fromJSON 应无损保留 acuAiKey');

    // 验证 allowNoNpcKnowers 折叠仅主角知情事实且绝不混入 protagonistKnown: false 事实
    const epSolo = gUnit.applyEpisodeConsolidation({
        childIds: ['acu_ai:uid_chronicle:10/0', 'acu_ai:uid_chronicle:10/1', 'acu_ai:uid_chronicle:10/2'],
        summary: '陈默独自前往青石镇西巷查看暗记，并在墙角找到半枚铜钱信物。',
        allowNoNpcKnowers: true
    });
    assert.ok(epSolo, 'allowNoNpcKnowers: true 时应允许折叠无 NPC 知情者的仅主角事实');
    assert.equal(epSolo.isEpisode, true);
    assert.deepEqual(epSolo.floorRange, [-1, -1]);
    assert.equal(epSolo.protagonistKnown, true);
    assert.equal(epSolo.childFactIds.length, 2);
    assert.ok(!epSolo.childFactIds.includes('acu_ai:uid_chronicle:10/2'), 'protagonistKnown: false 暗线事实绝不能混入大事件');
    assert.ok(formatChronologicalLabel(epSolo).includes('前情纪要'), 'floorRange [-1, -1] 的大事件应显示前情纪要而非第-1~-1楼');

    // 9.2 端到端：模式 2（mode: 'ai', createEpisodes: true）含重要角色表、独立人际关系表与纪要表
    const tableV10 = {
        mate: { type: 'ACU', version: 2 },
        sheet_npcs: {
            uid: 'uid_npcs',
            name: '重要角色表',
            orderNo: 0,
            content: [
                ['row_id', '姓名', '性别/年龄', '与主角关系', '当前状态', '情绪', '是否离场'],
                ['1', '苏晚', '女/22', '初识', '擦拭酒杯', '平静', '否'],
                ['2', '赵铁柱', '男/35', '点头之交', '打铁', '平静', '是']
            ]
        },
        sheet_relations: {
            uid: 'uid_relations',
            name: '独立人际关系表',
            orderNo: 1,
            content: [
                ['row_id', '角色A', '角色B', '关系描述'],
                ['1', '苏晚', '陈默', '暗中试探']
            ]
        },
        sheet_chronicle: {
            uid: 'uid_chronicle',
            name: '纪要表',
            orderNo: 2,
            content: [
                ['row_id', '时间跨度', '地点', '纪要', '概览', '编码索引'],
                ['10', '第2天·夜', '青石镇西巷', '陈默与苏晚在西巷接头并交出密信，随后陈默与苏晚约定前往城南旧仓；赵铁柱在暗处偷听了暗号。', '西巷密信接头', 'C010']
            ]
        }
    };

    let indexSrc = readFileSync(join(__dirname, '../index.js'), 'utf-8');
    indexSrc = indexSrc.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
    indexSrc = indexSrc.replace(/export\s+(async\s+)?function\s+/g, '$1function ');
    indexSrc = indexSrc.replace(/export\s+const\s+/g, 'const ');
    indexSrc = indexSrc.replace(/export\s+\{[^}]*\};?/g, '');

    let capturedActions = null;
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const context = {
        chatId: 'shujuku-v10-test',
        name2: '苏晚',
        characters: [{ name: '苏晚' }],
        chat: [
            { is_user: false, name: '苏晚', mes: '第0楼：青石镇酒馆。' },
            { is_user: false, name: '陈默', mes: '第1楼：陈默推门而入。' },
            { is_user: false, name: '苏晚', mes: '第2楼：苏晚迎上前来。' }
        ],
        chatMetadata: {},
        loadWorldInfo: async () => null,
        saveMetadata: async () => {},
        saveChat: async () => {}
    };
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            statusBarEnabled: true,
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.local/v1', model: 'mock-gpt' }
        }
    };
    providerApi.setSessionApiKey('summary', settings['st-epistemic-graph-rag'].summaryApi, 'mock-key');

    let readyPromise;
    function jquery(arg) {
        if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
        return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
    }

    const mockGenerateSummary = async (_cfg, { prompt }) => {
        const decodedPrompt = prompt.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        const sourceCount = (decodedPrompt.match(/SOURCE \d+/g) || []).length || 1;
        const items = [];
        for (let i = 0; i < sourceCount; i++) {
            items.push({
                sourceIndex: i,
                storyTime: '第2天·夜',
                location: '青石镇西巷',
                participants: ['苏晚'],
                protagonistPresent: true,
                status: {
                    '苏晚': { state: '西巷密谈中', mood: '紧张' }
                },
                relations: [
                    { from: '苏晚', to: '__USER__', label: '密信盟友' }
                ],
                facts: [
                    {
                        id: 'f0',
                        content: '陈默与苏晚在青石镇西巷接头并交出密信。',
                        quote: '陈默与苏晚在西巷接头并交出密信',
                        isCore: false,
                        protagonistKnown: true,
                        entities: ['苏晚']
                    },
                    {
                        id: 'f1',
                        content: '陈默与苏晚约定随后前往城南旧仓汇合。',
                        quote: '随后陈默与苏晚约定前往城南旧仓',
                        isCore: false,
                        protagonistKnown: true,
                        entities: ['苏晚']
                    },
                    {
                        id: 'f2',
                        content: '赵铁柱一直在暗处偷听两人的暗号。',
                        quote: '赵铁柱在暗处偷听了暗号',
                        isSecret: true,
                        isCore: false,
                        protagonistKnown: false,
                        entities: ['赵铁柱']
                    }
                ],
                grants: [
                    { npcId: '苏晚', factId: 'f0', sourceType: 'ACTOR', quote: '陈默与苏晚在西巷接头并交出密信' },
                    { npcId: '苏晚', factId: 'f1', sourceType: 'ACTOR', quote: '随后陈默与苏晚约定前往城南旧仓' },
                    { npcId: '赵铁柱', factId: 'f2', sourceType: 'ACTOR', quote: '赵铁柱在暗处偷听了暗号' }
                ]
            });
        }
        return JSON.stringify({ items });
    };

    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...providerApi,
        ...worldbookSeed,
        ...shujukuImport,
        generateSummary: mockGenerateSummary,
        AutoCardUpdaterAPI: {
            exportTableAsJson: () => tableV10,
            getTableHistoryContext: () => ({ isolationKey: 'default' })
        },
        mountMemoryWand: (actions) => { capturedActions = actions; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        toggleMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        createHaroFab: () => ({ mount: () => true, unmount: () => {}, setVisible: () => {}, sync: () => {} }),
        createStatusBarController: () => ({ mount: () => true, update: () => {}, collapse: () => {}, destroy: () => {} }),
        ensureDisplayHideRegex: () => false,
        importGraphJsonImpl: async () => ({}),
        exportGraphJsonImpl: () => '{}',
        buildExportFilename: () => 'test.json',
        runBatchEpisodeConsolidation: async () => ({}),
        listWorldbookSeedEntries: () => [],
        previewWorldbookSeed: () => ({}),
        importWorldbookSeed: async () => ({}),
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, AbortController,
        setTimeout, clearTimeout, setInterval, clearInterval,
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
            async saveGraph() {}
            async saveGraphWithUid() {}
            async loadGraphByMeta() { return null; }
            async deleteGraph() {}
        },
        EmbeddingService,
        LongTermEpistemicGraph: class extends LongTermEpistemicGraph {
            constructor() { return graphInstance; }
        },
        STATUS_FIELDS: ['location', 'state', 'mood', 'outfit', 'goal', 'items', 'personality']
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(indexSrc, sandbox, { filename: 'index.js' });
    await readyPromise;
    await new Promise(r => setTimeout(r, 30));

    const res = await capturedActions.runShujukuImport({
        source: 'online',
        mode: 'ai',
        createEpisodes: true,
        protagonistName: '陈默',
        userNames: ['陈默', '__USER__']
    });
    assert.equal(res.ok, true);
    assert.ok(res.relationsUpserted >= 1, '第1步应已直导独立人际关系表（不漏表）');
    assert.ok((res.aiEpisodesCreated || 0) >= 1, `应自动将 2 条同知情非核心事实折叠成至少 1 个哈罗原生大事件摘要: ${JSON.stringify({ res: { aiBatchesTotal: res.aiBatchesTotal, aiBatchesSucceeded: res.aiBatchesSucceeded, aiBatchesFailed: res.aiBatchesFailed, aiEpisodesCreated: res.aiEpisodesCreated, aiErrors: res.aiErrors }, facts: [...graphInstance.facts.values()].map(f => ({ id: f.id, isCore: f.isCore, pk: f.protagonistKnown, sig: graphInstance.computeFactKnowersSignature(f.id) })) })}`);

    // 验证 acuAiKey 提取的 status 与 relations 立即生效（覆盖静态龙血底表）
    const snapAi = graphInstance.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    assert.equal(snapAi.npcs.find(n => n.id === '苏晚')?.state, '西巷密谈中', 'acuAiKey 提取的 status 应覆盖静态龙血底表');
    assert.equal(snapAi.npcs.find(n => n.id === '苏晚')?.mood, '紧张');
    assert.equal(snapAi.relations.find(r => r.from === '苏晚' && r.to === '__USER__')?.label, '密信盟友', 'acuAiKey 提取的 relations 应覆盖底表');

    // 真实楼层 2 应能覆盖 acuAiKey (-0.35)
    await graphInstance.ingestEvent({
        event: { id: 'floor_2_real', messageId: 2, timestamp: '第3天·清晨', participants: ['苏晚'] },
        facts: [],
        epistemicGrants: [],
        statusDelta: { '苏晚': { state: '楼层2真实状态' } },
        relationDelta: [{ from: '苏晚', to: '__USER__', label: '楼层2真实关系' }]
    }, { skipEmbedding: true });
    const snapFloor2 = graphInstance.getEffectiveStatusSnapshot({ protagonistName: '陈默', userNames: ['陈默', '__USER__'] });
    assert.equal(snapFloor2.npcs.find(n => n.id === '苏晚')?.state, '楼层2真实状态', '真实楼层 2 应覆盖 acuAiKey (-0.35)');
    assert.equal(snapFloor2.relations.find(r => r.from === '苏晚' && r.to === '__USER__')?.label, '楼层2真实关系');

    // 验证大事件折叠边界：2 条知情非核心事实被折叠，暗线秘密事实 f2 绝未被混入
    const epFacts = [...graphInstance.facts.values()].filter(f => f.isEpisode);
    assert.ok(epFacts.length >= 1, '图谱中应存在 isEpisode: true 大事件摘要');
    const ep = epFacts[0];
    const secretFact = graphInstance.facts.get('acu_ai:uid_chronicle:10/2');
    assert.ok(secretFact, '暗线秘密事实应已入库');
    assert.ok(!ep.childFactIds.includes(secretFact.id), 'protagonistKnown: false 的暗线秘密事实绝不能混入该大事件');
    assert.equal(secretFact.consolidatedInto || null, null, '暗线秘密事实应保持独立未折叠');
    assert.equal(
        graphInstance.isFactKnownByProtagonist(secretFact, { protagonistName: '陈默', userNames: new Set(['陈默', '__USER__']) }),
        false,
        '暗线秘密事实应保持主角不知情'
    );

    console.log('[PASS] v0.9.0-dev.10 龙血 AI 阅读纪要转写为哈罗摘要、大事件折叠与 5 档优先级全部通过');
}

async function main() {
    await testChannels();
    await testPreviewAndDirectImport();
    await testAiBatchesAndIndexIntegration();
    await testMemoryPanelShujukuUi();
    await testLiveBugRegressions();
    await testDedupAndNpcToNpcRelations();
    await testShujukuBaselinePriorityAndOverrideCleanup();
    await testProtagonistOwnedSeedFactsKnown();
    await testAiSummaryEpisodesAndFiveTierPriority();
    console.log('\n=== verify_shujuku_import: ALL PASSED ===');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
