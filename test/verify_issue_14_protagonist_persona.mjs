import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as providerApi from '../provider_api.js';

const projectRoot = new URL('../', import.meta.url);
const rawIndexSrc = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
const vmIndexSrc = rawIndexSrc
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

function createIndexHarness({
    contextOverrides = {},
    powerUser = null,
    generateSummaryImpl = async () => JSON.stringify({ items: [] }),
    setTimeoutImpl = () => 0,
    clearTimeoutImpl = () => {},
} = {}) {
    const prompts = new Map();
    const handlers = new Map();
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            statusBarEnabled: true,
            speakerMode: 'follow',
            recentWindowSize: 0,
            topK: 8,
            backfillBatchTokens: 32000,
            maskAbsentHistory: true,
            autoHideCoveredFloors: false,
            skipRefusedSources: false,
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.local/v1', model: 'gpt-4o-mini' },
            includeTags: '',
            includeRegex: '',
            excludeTags: '',
            excludeRegex: '',
        },
    };
    const context = {
        chatId: 'issue14-chat',
        name1: '林夜',
        name2: '苏晴',
        characters: [{ name: '苏晴' }],
        chatMetadata: {},
        chat: [],
        ...contextOverrides,
    };

    let readyPromise;
    function jquery(arg) {
        if (typeof arg === 'function') {
            readyPromise = Promise.resolve().then(arg);
            return;
        }
        return {
            length: 0,
            on() { return this; },
            val() { return this; },
            text() { return this; },
            attr() { return this; },
            prop() { return false; },
            insertAdjacentHTML() {},
        };
    }

    const progressLog = [];
    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...providerApi,
        mountMemoryWand: () => true,
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        toggleMemoryCenter: () => {},
        createHaroFab: () => ({ mount() { return true; }, setVisible() {}, sync() {} }),
        createStatusBarController: () => ({ mount() { return true; }, unmount() {}, update() {}, collapse() {}, expand() {} }),
        ensureDisplayHideRegex: () => {},
        runBatchEpisodeConsolidation: async () => ({}),
        listWorldbookSeedEntries: async () => [],
        previewWorldbookSeed: async () => ({}),
        importWorldbookSeed: async () => ({}),
        generateSummary: generateSummaryImpl,
        buildExportFilename: () => 'graph.json',
        console,
        URL,
        Map,
        Set,
        JSON,
        Math,
        Number,
        Array,
        String,
        Boolean,
        Promise,
        RegExp,
        Object,
        Error,
        AbortController,
        toastr: undefined,
        jQuery: jquery,
        extension_settings: settings,
        eventSource: { on: (event, handler) => handlers.set(event, handler) },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_SWIPED: 'message_swiped',
            MESSAGE_EDITED: 'message_edited',
            MESSAGE_DELETED: 'message_deleted',
            CHAT_DELETED: 'chat_deleted',
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (key, value) => prompts.set(key, value),
        getRequestHeaders: () => ({}),
        saveSettings: () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class {
            async loadGraph() { return null; }
            async saveGraph() {}
            async deleteGraph() {}
        },
        EmbeddingService: class { async embedText() { return null; } },
        LongTermEpistemicGraph: class { constructor() { return graphInstance; } },
        importGraphJsonImpl: async () => ({}),
        exportGraphJsonImpl: () => '{}',
        document: {
            getElementById: (id) => (id === 'eg_progress' ? { set textContent(v) { progressLog.push(v); } } : null),
            querySelector: () => null,
        },
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: setTimeoutImpl,
        clearTimeout: clearTimeoutImpl,
        power_user: powerUser,
        globalThis: null,
    };
    sandbox.globalThis = sandbox;
    const vmCtx = vm.createContext(sandbox);
    vm.runInContext(vmIndexSrc, vmCtx, { filename: 'index.js' });

    return readyPromise.then(() => ({
        vmCtx,
        sandbox,
        context,
        settings,
        prompts,
        handlers,
        graphInstance,
        progressLog,
    }));
}

console.log('=== Running Issue #14 Protagonist/Persona & Issue #13 Backfill Pacing Tests ===');

// ---------------------------------------------------------------------------
// 1. resolveProtagonistProfile: name, persona sources, cleaning, truncation, aliases
// ---------------------------------------------------------------------------
{
    const { vmCtx } = await createIndexHarness();

    // 1a. context.name1 + powerUserSettings.persona_description + alias extraction + truncation
    const longDesc = '姓名：夜枭\n身份：私家侦探   来自北境。\n\n性格冷静谨慎，' + '习惯随身携带铜怀表与加密笔记本，'.repeat(20);
    const profA = vmCtx.resolveProtagonistProfile({
        name1: '林夜',
        powerUserSettings: { persona_description: longDesc },
    }, []);
    assert.equal(profA.name, '林夜');
    assert.ok(profA.persona.length <= 260, `persona 必须截断至 <=260 字符，当前 ${profA.persona.length}`);
    assert.ok(profA.persona.endsWith('…'));
    assert.equal(/\r|\n|\s{2,}/.test(profA.persona), false, 'persona 必须清洗多余换行与连续空白');
    assert.ok(profA.aliases.includes('林夜'));
    assert.ok(profA.aliases.includes('夜枭'), '应从开头 姓名：夜枭 安全提取别名');

    // 1b. globalThis.power_user.persona_description fallback + long sentence must NOT become alias
    const { vmCtx: vmWithPu } = await createIndexHarness({
        contextOverrides: { name1: 'User', chat: [{ is_user: true, name: '陈默', mes: '你好' }] },
        powerUser: {
            persona_description: '名字：这是一个非常长的自我介绍句子超过十六个字符绝对不能当做别名使用\n左臂有旧伤。',
        },
    });
    const profB = vmWithPu.resolveProtagonistProfile();
    assert.equal(profB.name, '陈默', 'name1 为 generic User 时回退到聊天用户名称');
    assert.match(profB.persona, /左臂有旧伤/);
    assert.equal(profB.aliases.some(a => a.includes('这是一个非常长的')), false, '长句子不得误提取为别名');

    // 1c. context.persona & default_persona -> personas[default_persona] fallback
    const profC = vmCtx.resolveProtagonistProfile({
        name1: '沈舟',
        persona: '  海事调查员\n常驻东港。 ',
    }, []);
    assert.equal(profC.persona, '海事调查员 常驻东港。');

    const { vmCtx: vmWithDefaultPersona } = await createIndexHarness({
        contextOverrides: { name1: '陆川' },
        powerUser: {
            default_persona: 'detective.png',
            personas: {
                'detective.png': '名字：陆医生\n旧城区法医，观察力敏锐。',
            },
        },
    });
    const profD = vmWithDefaultPersona.resolveProtagonistProfile();
    assert.equal(profD.name, '陆川');
    assert.match(profD.persona, /旧城区法医，观察力敏锐/);
    assert.ok(profD.aliases.includes('陆医生'));

    console.log('[PASS] 1. resolveProtagonistProfile extracts name, persona, aliases, and enforces <=260 char limit');
}

// ---------------------------------------------------------------------------
// 2. Real-time & backfill prompt injection + backward compatibility
// ---------------------------------------------------------------------------
{
    // 2a. Real-time buildGraphRulesText & interceptor with name + persona
    const { vmCtx, context, prompts } = await createIndexHarness({
        contextOverrides: {
            name1: '林夜',
            powerUserSettings: { persona_description: '24岁私家侦探，右肩有旧伤。' },
            chat: [
                { mes_id: 0, name: '苏晴', mes: '苏晴递过档案袋。' },
                { mes_id: 1, is_user: true, name: '林夜', mes: '里面有什么？' },
            ],
        },
    });
    await vmCtx.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    const liveBuildPrompt = prompts.get('epistemic_graph_rag_build') || '';
    assert.match(liveBuildPrompt, /<ta_graph_delta>/);
    assert.match(liveBuildPrompt, /Current player\/protagonist: "林夜"/);
    assert.match(liveBuildPrompt, /Protagonist persona background: 24岁私家侦探，右肩有旧伤。/);
    assert.match(liveBuildPrompt, /Do NOT invent a separate NPC named "主角" \/ "protagonist" or put "林夜" into "present"/);
    assert.match(liveBuildPrompt, /Treat the player character as "林夜" consistent with their persona background/);

    // 2b. Empty name1 / no persona remains 100% compatible without [PROTAGONIST IDENTITY]
    const { vmCtx: emptyVm } = await createIndexHarness({
        contextOverrides: { name1: '', chat: [] },
    });
    const emptyRules = emptyVm.buildGraphRulesText({ statusBarEnabled: true });
    assert.doesNotMatch(emptyRules, /\[PROTAGONIST IDENTITY\]/);
    assert.match(emptyRules, /<ta_graph_delta>/);

    // 2c. Backfill extractionRules JSON example includes location, and buildBackfillExtractionRules / buildEscapedBackfillPrompt support protagonist
    assert.match(backfill.extractionRules, /"location"\s*:\s*"[^"]+"/);
    assert.equal(backfill.buildBackfillExtractionRules(), backfill.extractionRules, '无主角参数时保持 100% 向后兼容');
    const customRules = backfill.buildBackfillExtractionRules({
        protagonistName: '林夜',
        protagonistPersona: '24岁私家侦探',
    });
    assert.match(customRules, /Current player\/protagonist: "林夜"/);
    assert.match(customRules, /Protagonist persona background: 24岁私家侦探/);
    assert.match(customRules, /Do NOT invent a separate NPC named "主角" \/ "protagonist"/);
    assert.match(customRules, /"location"\s*:\s*"[^"]+"/);

    const escapedDefault = backfill.buildEscapedBackfillPrompt([{ text: '测试片段' }]);
    assert.doesNotMatch(escapedDefault, /PROTAGONIST IDENTITY/);
    const escapedWithProtag = backfill.buildEscapedBackfillPrompt([{ text: '测试片段' }], {
        protagonistName: '林夜',
        protagonistPersona: '24岁私家侦探',
    });
    assert.match(escapedWithProtag, /ARCHIVE ENCODING NOTICE/);
    assert.match(escapedWithProtag, /Current player\/protagonist: "林夜"/);
    assert.match(escapedWithProtag, /Protagonist persona background: 24岁私家侦探/);

    console.log('[PASS] 2. Real-time & backfill prompts inject protagonist identity/persona cleanly with empty fallback compat');
}

// ---------------------------------------------------------------------------
// 3. Ingestion interception: strip protagonist/User/alias/'主角' from present/earlierPresent/grants
//    while preserving entities, status, relations, and solo protagonist facts!
// ---------------------------------------------------------------------------
{
    const { vmCtx, graphInstance } = await createIndexHarness({
        contextOverrides: {
            name1: '林夜',
            powerUserSettings: { persona_description: '姓名：夜枭\n前调查员。' },
        },
    });
    graphInstance.registerNpc('苏晴', '苏晴', []);
    graphInstance.registerNpc('林小姐', '林小姐', []);
    graphInstance.registerNpc('索林', '索林', []);

    // 3a. Multi-character turn where model erroneously adds protagonist ('林夜'), alias ('夜枭'), 'User', and '主角' to present/earlierPresent/grants
    const pollutedMsg = `林夜和苏晴在码头交谈，此前索林在仓库留下纸条。\n<ta_graph_delta>${JSON.stringify({
        present: ['林夜', '夜枭', 'User', '主角', '苏晴', '林小姐'],
        earlierPresent: ['林夜', '主角', '索林'],
        userPresent: ['林夜', '苏晴'],
        storyTime: '第1天·夜',
        location: '东港码头',
        facts: [
            {
                id: 'f_dock',
                content: '林夜与苏晴在东港码头核对了货单，林小姐在旁记录。',
                entities: ['林夜', '苏晴', '林小姐'],
                keywords: ['货单', '东港码头'],
                isSecret: false,
            },
        ],
        grants: [
            { npcId: '林夜', factId: 'f_dock', sourceType: 'ACTOR', confidence: 1 },
            { npcId: '夜枭', factId: 'f_dock', sourceType: 'ACTOR', confidence: 1 },
            { npcId: '主角', factId: 'f_dock', sourceType: 'ACTOR', confidence: 1 },
            { npcId: 'User', factId: 'f_dock', sourceType: 'ACTOR', confidence: 1 },
            { npcId: '苏晴', factId: 'f_dock', sourceType: 'ACTOR', confidence: 1 },
            { npcId: '林小姐', factId: 'f_dock', sourceType: 'WITNESS', confidence: 0.9 },
        ],
        status: {
            '林夜': { state: '左臂轻伤', mood: '冷静' },
            '苏晴': { state: '握紧手电', mood: '警惕' },
        },
        relations: [
            { from: '苏晴', to: '林夜', label: '初步信任' },
        ],
    })}</ta_graph_delta>`;

    const applied = await vmCtx.parseAndApplyGraphMarkup(pollutedMsg, 1, graphInstance, { stamp: 's1' });
    assert.equal(applied, true);

    const ev = graphInstance.events.get('evt_msg_1');
    assert.deepEqual(ev.participants, ['苏晴', '林小姐'], 'present 必须剥离林夜/夜枭/User/主角，保留苏晴与林小姐');
    assert.deepEqual(ev.earlierParticipants, ['索林'], 'earlierPresent 必须剥离林夜/主角，保留索林');
    assert.deepEqual(ev.userMsgPresent, ['苏晴'], 'userPresent 必须剥离林夜，保留苏晴');
    assert.equal(graphInstance.knowledgeEdges.get('林夜')?.size || 0, 0, '绝不可为林夜建 NPC 认知边');
    assert.equal(graphInstance.knowledgeEdges.has('夜枭'), false, '绝不可为别名夜枭建 NPC 认知边');
    assert.equal(graphInstance.knowledgeEdges.has('主角'), false, '绝不可为虚拟"主角"建 NPC 认知边');
    assert.equal(graphInstance.knowledgeEdges.has('User'), false, '绝不可为 User 建 NPC 认知边');
    assert.equal(graphInstance.npcs.has('主角'), false, 'npcs 不得出现"主角"');
    assert.equal(graphInstance.npcs.has('夜枭'), false, 'npcs 不得出现别名夜枭');
    assert.equal(graphInstance.knowledgeEdges.get('苏晴')?.size, 1, '苏晴应正常获授权');
    assert.equal(graphInstance.knowledgeEdges.get('林小姐')?.size, 1, '真名相似的 NPC 林小姐不得被误伤');

    // Verify entities, status, and relations for protagonist are intact
    const dockFact = [...graphInstance.facts.values()].find(f => f.content.includes('核对了货单'));
    assert.ok(dockFact && dockFact.entities.includes('林夜'), 'facts.entities 中的主角名林夜必须完整保留');
    const snap = graphInstance.getEffectiveStatusSnapshot({
        protagonistName: '林夜',
        userNames: new Set(['林夜', '夜枭', 'User', 'user', '玩家', '你']),
    });
    assert.equal(snap.protagonist?.state, '左臂轻伤', '主角 status 必须完整保留');
    assert.equal(snap.relations.some(r => r.from === '苏晴' && r.to === '林夜' && r.label === '初步信任'), true, '主角 relation 必须完整保留');

    // 3b. Solo protagonist fact where grants ONLY had [protagonistName] -> grants becomes [] -> still ingests!
    const soloMsg = `林夜独自撬开了暗格里的旧保险箱。\n<ta_graph_delta>${JSON.stringify({
        present: ['林夜', '主角'],
        storyTime: '第1天·深夜',
        location: '旧仓库阁楼',
        facts: [
            {
                id: 'f_solo',
                content: '林夜独自在旧仓库阁楼撬开了暗格保险箱，取出一枚铜钥匙。',
                entities: ['林夜', '铜钥匙', '旧仓库阁楼'],
                keywords: ['保险箱', '铜钥匙'],
                isSecret: true,
            },
        ],
        grants: [
            { npcId: '林夜', factId: 'f_solo', sourceType: 'ACTOR', confidence: 1 },
        ],
        status: {
            '林夜': { goal: '调查铜钥匙的来历' },
        },
    })}</ta_graph_delta>`;

    const soloApplied = await vmCtx.parseAndApplyGraphMarkup(soloMsg, 2, graphInstance, { stamp: 's2' });
    assert.equal(soloApplied, true, '剥离唯一主角 grant 后变为 grants:[] 仍必须正常入图');
    const soloFact = [...graphInstance.facts.values()].find(f => f.content.includes('撬开了暗格保险箱'));
    assert.ok(soloFact, '独行主角事实必须入库');
    assert.ok(soloFact.entities.includes('林夜'), '独行主角事实 entities 保留林夜');
    assert.equal(graphInstance.knowledgeEdges.get('林夜')?.size || 0, 0, '独行主角事实仍不得为林夜建 NPC 认知边');
    const soloEv = graphInstance.events.get('evt_msg_2');
    assert.deepEqual(soloEv.participants, [], '独行主角回合 present 剥离后应为空数组');
    const snap2 = graphInstance.getEffectiveStatusSnapshot({
        protagonistName: '林夜',
        userNames: new Set(['林夜', '夜枭', 'User', 'user', '玩家', '你']),
    });
    assert.equal(snap2.protagonist?.goal, '调查铜钥匙的来历');

    // 3c. Existing legitimate NPC literally named '主角' in targetGraph.npcs is NOT stripped by generic fallback
    const customGraph = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    customGraph.registerNpc('主角', '主角', []);
    await vmCtx.parseAndApplyGraphMarkup(
        `<ta_graph_delta>${JSON.stringify({
            present: ['主角'],
            storyTime: '第1天·昼',
            location: '舞台',
            facts: [{ id: 'f_stage', content: '名为主角的剧团演员登上舞台。', entities: ['主角'] }],
            grants: [{ npcId: '主角', factId: 'f_stage', sourceType: 'ACTOR' }],
        })}</ta_graph_delta>`,
        1,
        customGraph,
        { stamp: 's3' }
    );
    assert.equal(customGraph.knowledgeEdges.get('主角')?.size, 1, '已存在于图谱中的合法同名 NPC 不应被误剥离');

    console.log('[PASS] 3. Ingestion interception strips protagonist/alias/User/"主角" from present/earlierPresent/grants while preserving solo facts, entities, status, and relations');
}

// ---------------------------------------------------------------------------
// 4. Issue #13 backfill 429 pacing + Issue #14 backfill protagonist injection & filtering
// ---------------------------------------------------------------------------
{
    assert.match(rawIndexSrc, /let\s+rateLimitSeen\s*=\s*false/, 'startBackfill 应定义任务级 rateLimitSeen 标记');
    assert.match(rawIndexSrc, /RATE_LIMIT_BATCH_PACE_MS\s*=\s*1500/, '429 后温和节流间隔应默认为 1500ms');
    assert.match(rawIndexSrc, /if\s*\(isRateLimitError\(err\)\)\s*\{\s*rateLimitSeen\s*=\s*true;/, '命中 429 时应置位 rateLimitSeen = true');

    // 4a. Multi-batch backfill with simulated 429 on batch 1 records 1500ms pacing wait before batch 2
    const timerDelays = [];
    const seenRequests = [];
    const fakeSetTimeout = (fn, ms) => {
        timerDelays.push(ms);
        return setTimeout(fn, Math.min(Number(ms) || 0, 5));
    };
    let batch1Attempts = 0;
    const chat = [
        { mes_id: 0, is_user: false, name: '旁白', mes: '第0楼：林夜和苏晴站在东港码头。' },
        { mes_id: 1, is_user: false, name: '旁白', mes: '第1楼：林夜独自检视铜钥匙。' },
    ];
    const { vmCtx, graphInstance } = await createIndexHarness({
        contextOverrides: {
            name1: '林夜',
            powerUserSettings: { persona_description: '私家侦探林夜' },
            chat,
        },
        setTimeoutImpl: fakeSetTimeout,
        generateSummaryImpl: async (_cfg, opts) => {
            seenRequests.push(opts);
            if (opts.prompt.includes('第0楼')) {
                batch1Attempts++;
                if (batch1Attempts === 1) {
                    const err = new Error('API 请求失败 (HTTP 429)');
                    err.status = 429;
                    err.retryAfterMs = 25;
                    throw err;
                }
                return JSON.stringify({
                    items: [{
                        source: 0,
                        storyTime: '第1天·夜',
                        location: '东港码头',
                        participants: ['林夜', '苏晴', '主角'],
                        facts: [{
                            id: 'b0',
                            content: '林夜和苏晴站在东港码头。',
                            quote: '林夜和苏晴站在东港码头。',
                            entities: ['林夜', '苏晴', '东港码头'],
                        }],
                        grants: [
                            { npcId: '林夜', factId: 'b0', sourceType: 'ACTOR', quote: '林夜和苏晴站在东港码头。' },
                            { npcId: '苏晴', factId: 'b0', sourceType: 'ACTOR', quote: '林夜和苏晴站在东港码头。' },
                        ],
                    }],
                });
            }
            return JSON.stringify({
                items: [{
                    source: 0,
                    storyTime: '第1天·深夜',
                    location: '东港码头',
                    participants: ['林夜'],
                    facts: [{
                        id: 'b1',
                        content: '林夜独自检视铜钥匙。',
                        quote: '林夜独自检视铜钥匙。',
                        entities: ['林夜', '铜钥匙'],
                    }],
                    grants: [
                        { npcId: '林夜', factId: 'b1', sourceType: 'ACTOR', quote: '林夜独自检视铜钥匙。' },
                    ],
                }],
            });
        },
    });
    // Force 1 source per batch by setting backfillBatchTokens small? Wait: nextBatch clamps manual min=1500 tokens,
    // so let's make floor 0 text ~1700 CJK chars so floor 0 + floor 1 exceed 1500 tokens -> 2 batches!
    chat[0].mes = '第0楼：林夜和苏晴站在东港码头。' + '海风吹过栈桥。'.repeat(230);
    vmCtx.getSettings().backfillBatchTokens = 1500;
    await vmCtx.startBackfill('gap');

    assert.ok(seenRequests.length >= 3, 'Batch 1 (retry) + Batch 2 应发出至少 3 次请求');
    assert.match(seenRequests[0].systemPrompt, /Current player\/protagonist: "林夜"/, '回填系统提示词应注入主角名');
    assert.match(seenRequests[0].systemPrompt, /Protagonist persona background: 私家侦探林夜/, '回填系统提示词应注入 Persona 摘要');
    assert.ok(timerDelays.includes(25), '应执行 429 retryAfterMs 退避等待');
    assert.ok(timerDelays.includes(1500), '触发过 429 后，下一批前必须插入 1500ms 温和节流等待');
    assert.equal(graphInstance.facts.size, 2, '两批事实（含独行主角事实）均应入库');
    assert.equal(graphInstance.knowledgeEdges.has('林夜'), false, '回填阶段也不得为主角林夜建 NPC 认知边');
    assert.equal(graphInstance.npcs.has('主角'), false, '回填阶段不得建"主角" NPC');
    assert.equal(graphInstance.knowledgeEdges.get('苏晴')?.size, 1);

    // 4b. Without 429, no 1500ms pacing delay is inserted
    const cleanDelays = [];
    const cleanChat = [
        { mes_id: 0, is_user: false, name: '旁白', mes: '第0楼：苏晴推开门。' + '雨声滴答。'.repeat(300) },
        { mes_id: 1, is_user: false, name: '旁白', mes: '第1楼：苏晴打开灯。' },
    ];
    const { vmCtx: cleanVm } = await createIndexHarness({
        contextOverrides: { name1: '林夜', chat: cleanChat },
        setTimeoutImpl: (fn, ms) => {
            cleanDelays.push(ms);
            return setTimeout(fn, Math.min(Number(ms) || 0, 2));
        },
        generateSummaryImpl: async (_cfg, opts) => {
            if (opts.prompt.includes('第0楼')) {
                return JSON.stringify({
                    items: [{
                        source: 0,
                        storyTime: '第1天·夜',
                        participants: ['苏晴'],
                        facts: [{ id: 'c0', content: '苏晴推开门。', quote: '苏晴推开门。', entities: ['苏晴'] }],
                        grants: [{ npcId: '苏晴', factId: 'c0', sourceType: 'ACTOR', quote: '苏晴推开门。' }],
                    }],
                });
            }
            return JSON.stringify({
                items: [{
                    source: 0,
                    storyTime: '第1天·夜',
                    participants: ['苏晴'],
                    facts: [{ id: 'c1', content: '苏晴打开灯。', quote: '苏晴打开灯。', entities: ['苏晴'] }],
                    grants: [{ npcId: '苏晴', factId: 'c1', sourceType: 'ACTOR', quote: '苏晴打开灯。' }],
                }],
            });
        },
    });
    cleanVm.getSettings().backfillBatchTokens = 1500;
    await cleanVm.startBackfill('gap');
    assert.equal(cleanDelays.includes(1500), false, '未触发 429 时不得插入 1500ms 节流等待');

    console.log('[PASS] 4. Backfill 429 pacing (1500ms post-429, 0ms normal) & backfill protagonist filtering passed');
}

// ---------------------------------------------------------------------------
// 5. Version consistency check (three-tier strict consistency)
// ---------------------------------------------------------------------------
{
    const pkg = JSON.parse(fs.readFileSync(new URL('package.json', projectRoot), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', projectRoot), 'utf8'));
    const panelSrc = fs.readFileSync(new URL('memory_panel.js', projectRoot), 'utf8');
    assert.equal(pkg.version, manifest.version, 'package.json and manifest.json versions must match');
    assert.ok(panelSrc.includes(`const version = "v${pkg.version}";`), `memory_panel.js must contain version v${pkg.version}`);
    console.log(`[PASS] 5. Version bumped consistently to ${pkg.version}`);
}

console.log('=== ALL ISSUE #14 & #13 VERIFICATION TESTS PASSED ===');
