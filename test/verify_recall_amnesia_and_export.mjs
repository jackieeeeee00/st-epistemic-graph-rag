import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { sanitizeFilenameSegment, buildExportFilename } from '../graph_io.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';

function loadIndexSandbox() {
    const rawCode = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const stripped = rawCode
        .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '')
        .replace(/^\s*export\s+/gm, '');
    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        Map,
        Set,
        Array,
        Object,
        String,
        Number,
        Boolean,
        Date,
        Math,
        JSON,
        Promise,
        RegExp,
        Error,
        Intl,
        globalThis: {},
        jQuery: () => ({ ready: () => {}, on: () => {}, text: () => {}, val: () => {}, prop: () => {}, toggle: () => {}, hide: () => {}, show: () => {}, append: () => {}, empty: () => {}, find: () => ({ length: 0 }) }),
        $: () => ({ on: () => {}, text: () => {}, val: () => {}, prop: () => {}, toggle: () => {}, hide: () => {}, show: () => {}, append: () => {}, empty: () => {}, find: () => ({ length: 0 }) }),
        document: { getElementById: () => null, querySelectorAll: () => [], createElement: () => ({}) },
        window: {},
        getContext: () => ({ chatId: 'synth-chat', chat: [], name2: '测试卡', name1: '林栖' }),
        extension_settings: {},
        eventSource: { on: () => {}, makeLast: () => {} },
        event_types: {},
        setExtensionPrompt: () => {},
        extension_prompt_types: { IN_CHAT: 1 },
        saveSettings: () => {},
        saveSettingsDebounced: () => {},
        LongTermEpistemicGraph,
        GraphStorage: class { async getGraph() { return null; } async saveGraph() {} },
        EmbeddingService: class { constructor() { this.spaceId = null; } },
        importGraphJsonImpl: async () => ({}),
        exportGraphJsonImpl: () => '{}',
        buildExportFilename,
        listWorldbookSeedEntries: () => [],
        previewWorldbookSeed: () => ({}),
        importWorldbookSeed: () => ({}),
        mountMemoryWand: () => {},
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => {},
        toggleMemoryCenter: () => {},
        isMemoryCenterOpen: () => false,
        generateSummary: async () => '',
        normalizeProviderConfig: (c) => c,
        setSessionApiKey: () => {},
        testProviderApi: async () => ({}),
        fetchProviderModels: async () => [],
        detectTransAmKernel: () => false,
        buildBackfillSystemPrompt: () => '',
        detectProviderModelInfo: () => ({}),
        ensureDisplayHideRegex: () => {},
        createHaroFab: () => ({ setVisible: () => {}, update: () => {} }),
        ...backfill,
        ...ghostHide,
        ...backendSync,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(stripped, sandbox);
    return sandbox;
}

const sb = loadIndexSandbox();

// 1. 可见完整楼层排除 + 摘要压缩楼层不排除 + 短对话平滑回退
{
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星', '沈星');
    // 楼层 1: 被小幽灵覆盖且在 cutoff 之前 -> 不可见
    // 楼层 2: transam_history_window.compact 摘要压缩楼层 -> 不应排除
    // 楼层 3: <ta_record> 无正文摘要楼层 -> 不应排除
    // 楼层 4: 完整可见楼层 -> 应排除
    const rawChat = [
        { is_user: true, mes: '开场白' },
        { is_user: false, mes: '旧剧情', send_date: 't1', extra: { transam_ghost_hidden: true } },
        { is_user: false, mes: '【压缩摘要】旧约定', extra: { transam_history_window: { compact: '【压缩摘要】旧约定', original: '原长文' } } },
        { is_user: false, mes: '<ta_record>事件记录</ta_record>' },
        { is_user: false, mes: '刚才在走廊碰面了。' },
        { is_user: true, mes: '你还记得之前吗？' },
    ];
    g.coveredFloors.set(1, backfill.floorStamp(rawChat[1]));
    const chat = rawChat.map(m => ({ ...m }));
    const floors = [0, 1, 2, 3, 4, 5];
    const visible = sb.computeVisibleFullFloors(chat, floors, rawChat, 2, '沈星', false, { maskAbsentHistory: false }, g);
    assert.equal(visible.has(1), false, 'covered floor before cutoff must not be in visibleFullFloors');
    assert.equal(visible.has(2), false, 'transam compact summary floor must not be excluded from retrieval');
    assert.equal(visible.has(3), false, 'ta_record-only summary floor must not be excluded from retrieval');
    assert.equal(visible.has(4), true, 'full visible floor must be in visibleFullFloors');
    assert.equal(visible.has(5), true, 'current user floor is in visibleFullFloors');

    // 验证 retrieveContextForNpc 在有隐藏记忆时排除可见楼层，全库只有可见楼层时平滑回退
    await g.ingestEvent({
        event: { id: 'e_old', messageId: 1, timestamp: '第1天·晚', location: '仓库', participants: ['沈星'] },
        facts: [
            { id: 'f_old1', content: '沈星把银钥匙藏在仓库铁盒里。', entities: ['沈星', '银钥匙', '仓库'], keywords: ['银钥匙', '铁盒'] },
            { id: 'f_old2', content: '沈星在仓库外看见一辆黑色轿车。', entities: ['沈星', '黑色轿车'], keywords: ['轿车'] }
        ]
    });
    await g.ingestEvent({
        event: { id: 'e_vis', messageId: 4, timestamp: '第2天·早', location: '走廊', participants: ['沈星'] },
        facts: [
            { id: 'f_vis1', content: '沈星在走廊递给主角一张门卡。', entities: ['沈星', '门卡'], keywords: ['门卡'] }
        ]
    });
    g.applyGrants([
        { npcId: '沈星', factId: 'f_old1', sourceType: 'ACTOR', learnedAtMsg: 1 },
        { npcId: '沈星', factId: 'f_old2', sourceType: 'ACTOR', learnedAtMsg: 1 },
        { npcId: '沈星', factId: 'f_vis1', sourceType: 'ACTOR', learnedAtMsg: 4 }
    ]);

    const resHidden = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '门卡 银钥匙',
        currentMsgId: 5,
        topK: 4,
        visibleFullFloors: new Set([4, 5])
    });
    assert.ok(resHidden.activeFacts.some(f => f.factId === 'f_old1'), 'hidden floor fact should be recalled');
    assert.equal(resHidden.activeFacts.some(f => f.factId === 'f_vis1'), false, 'visible full floor fact should be excluded when hidden facts suffice');

    // 短对话平滑回退：全库只有可见楼层
    const gShort = new LongTermEpistemicGraph(null);
    gShort.registerNpc('沈星', '沈星');
    await gShort.ingestEvent({
        event: { id: 'e_s1', messageId: 1, timestamp: '第1天·早', participants: ['沈星'] },
        facts: [
            { id: 'f_s1', content: '沈星拿到编号 101 的档案袋。', entities: ['沈星', '档案袋'] },
            { id: 'f_s2', content: '沈星记下了暗门密码 7788。', entities: ['沈星', '暗门密码'], isSecret: true },
            { id: 'f_s3', content: '沈星约好下午三点在天台碰面。', entities: ['沈星', '天台'] }
        ]
    });
    gShort.applyGrants([
        { npcId: '沈星', factId: 'f_s1', sourceType: 'ACTOR', learnedAtMsg: 1 },
        { npcId: '沈星', factId: 'f_s2', sourceType: 'ACTOR', learnedAtMsg: 1 },
        { npcId: '沈星', factId: 'f_s3', sourceType: 'ACTOR', learnedAtMsg: 1 }
    ]);
    const resShort = await gShort.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '档案袋',
        currentMsgId: 2,
        topK: 4,
        visibleFullFloors: new Set([0, 1, 2])
    });
    assert.equal(resShort.activeFacts.length, 3, 'short chat with only visible floors must smoothly fall back to returning visible facts');
}

// 2. 结构化主次查询 + 动态半饱和词法分 + 相对时间词 + 非失真 keywords / 失真零泄密
{
    const longFiller = '走廊灯光微弱，空调低声嗡鸣，窗外雨丝斜斜掠过玻璃幕墙。'.repeat(40);
    const chat = [
        { is_user: false, mes: `${longFiller}<magazine_status>HP:100 地点:大厅 噪音:07 44 45</magazine_status>` },
        { is_user: true, mes: '你昨晚为什么没接我电话？' }
    ];
    const querySpec = sb.buildStructuredQuery(chat, [0, 1], '', true, null);
    assert.equal(querySpec.userQuery, '你昨晚为什么没接我电话？');
    assert.doesNotMatch(querySpec.contextQuery, /magazine_status|HP:100/);
    assert.ok(querySpec.contextQuery.length <= 400, 'contextQuery must be capped at 400 chars');

    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('晏无师', '晏无师');
    g.registerNpc('沈星', '沈星');
    g.timeAnchor = { baseLabel: '12月5日·晚', currentLabel: '12月6日·上午', currentFloor: 10 };

    await g.ingestEvent({
        event: { id: 'e_yest', messageId: 2, timestamp: '12月5日·晚', location: '3208 室', participants: ['晏无师'] },
        facts: [{
            id: 'f_call',
            content: '晏无师在浴室里没听到手机铃声，挂断了来电。',
            entities: ['晏无师'],
            keywords: ['电话', '拒接', '未接来电']
        }]
    });
    await g.ingestEvent({
        event: { id: 'e_today', messageId: 8, timestamp: '12月6日·上午', location: '大厅', participants: ['晏无师'] },
        facts: [{
            id: 'f_morning',
            content: '晏无师上午在大厅窗边喝黑咖啡，看着玻璃幕墙外的雨丝和灯光。',
            entities: ['晏无师'],
            keywords: ['黑咖啡', '大厅']
        }]
    });
    // 失真事实：不得因 keywords 泄露原话
    await g.ingestEvent({
        event: { id: 'e_secret', messageId: 3, timestamp: '12月5日·晚', location: '密室', participants: ['沈星'] },
        facts: [{
            id: 'f_sec',
            content: '沈星把金库保险柜密码 8842 写在红皮笔记本里。',
            entities: ['沈星', '保险柜'],
            keywords: ['8842', '金库'],
            isSecret: true
        }]
    });
    g.applyGrants([
        { npcId: '晏无师', factId: 'f_call', sourceType: 'ACTOR', learnedAtMsg: 2 },
        { npcId: '晏无师', factId: 'f_morning', sourceType: 'ACTOR', learnedAtMsg: 8 },
        { npcId: '沈星', factId: 'f_sec', sourceType: 'ACTOR', learnedAtMsg: 3 },
        {
            npcId: '晏无师',
            factId: 'f_sec',
            sourceType: 'HEARSAY',
            sourceNpc: '沈星',
            learnedAtMsg: 4,
            distortedContent: '听说沈星丢了一本旧书。'
        }
    ]);

    const res = await g.retrieveContextForNpc({
        npcId: '晏无师',
        queryText: querySpec.combinedText,
        querySpec,
        currentMsgId: 10,
        topK: 2
    });
    assert.equal(res.activeFacts[0].factId, 'f_call', 'relative time + structured userQuery + non-distorted keyword must rank yesterday call #1');

    // 失真记忆绝不因原事实 keywords("8842","金库") 被召回/提权，也不泄露原文
    const resLeak = await g.retrieveContextForNpc({
        npcId: '晏无师',
        queryText: '8842 金库',
        currentMsgId: 10,
        topK: 1
    });
    assert.equal(resLeak.activeFacts.some(f => f.factId === 'f_sec'), false, 'distorted edge must not match canonical fact keywords');
    assert.equal(resLeak.activeFacts.some(f => f.effectiveText.includes('8842')), false, 'distorted edge must never leak canonical content');
}

// 3. 群像超预算 Round-Robin 公平分配 + 同事件归拢排版 + 时间升序
{
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('配角甲', '配角甲');
    g.registerNpc('晏无师', '晏无师');
    g.timeAnchor = { baseLabel: '第1天·晚', currentLabel: '第2天·早', currentFloor: 30 };

    // 给配角甲造很多高分私有记忆，占满如果按顺序分配会饿死晏无师
    const jiaFacts = [];
    const jiaGrants = [];
    for (let i = 1; i <= 12; i++) {
        const fid = `f_jia_${i}`;
        jiaFacts.push({
            id: fid,
            content: `配角甲在档案室仔细核对第 ${i} 份长篇财务报表与昨日会议纪要细节。`,
            entities: ['配角甲', '档案室'],
            keywords: ['财务报表', '昨日']
        });
        jiaGrants.push({ npcId: '配角甲', factId: fid, sourceType: 'ACTOR', learnedAtMsg: 5 });
    }
    await g.ingestEvent({
        event: { id: 'e_jia', messageId: 5, timestamp: '第1天·晚', location: '档案室', participants: ['配角甲'] },
        facts: jiaFacts
    });
    g.applyGrants(jiaGrants);

    // 给晏无师两条同天同地点的昨晚私有记忆
    await g.ingestEvent({
        event: { id: 'e_yan_1', messageId: 10, timestamp: '第1天·晚', location: '地下车库', participants: ['晏无师'] },
        facts: [
            { id: 'f_yan_1', content: '晏无师昨晚在地下车库把风衣借给了发抖的林栖。', entities: ['晏无师', '风衣'], keywords: ['昨晚', '风衣'] },
            { id: 'f_yan_2', content: '晏无师昨晚在地下车库检查了车辆后备箱的锁扣。', entities: ['晏无师', '后备箱'], keywords: ['昨晚', '车库'] }
        ]
    });
    g.applyGrants([
        { npcId: '晏无师', factId: 'f_yan_1', sourceType: 'ACTOR', learnedAtMsg: 10 },
        { npcId: '晏无师', factId: 'f_yan_2', sourceType: 'ACTOR', learnedAtMsg: 10 }
    ]);
    g.timeAnchor = { baseLabel: '第1天·晚', currentLabel: '第2天·早', currentFloor: 30 };

    const scenePrompt = await g.buildSceneEpistemicPrompt(['配角甲', '晏无师'], 30, '昨晚 地下车库 风衣', {
        topK: 8,
        maxPromptChars: 750
    });
    assert.match(scenePrompt, /<private_memory of="晏无师">/, 'Round-Robin must allocate budget to 晏无师 even when 前排角色 has many items');
    assert.match(scenePrompt, /风衣借给了发抖的林栖/, '晏无师 yesterday memory must be included');
    assert.match(scenePrompt, /地下车库[\s\S]*风衣借给了发抖的林栖[\s\S]*；[\s\S]*后备箱的锁扣/, 'adjacent same-day same-location facts must be grouped compactly with semicolon');
}

// 4. 多跳修复（可见桥接种子 + 复合名词尾词根 + 2-Hop 排序）
{
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('晏无师', '晏无师');

    // f_bridge 在可见楼层 20，提到"深色呢料风衣"
    await g.ingestEvent({
        event: { id: 'e_b', messageId: 20, timestamp: '第2天·早', participants: ['晏无师'] },
        facts: [{
            id: 'f_bridge',
            content: '晏无师肩上搭着昨晚那件深色呢料风衣。',
            entities: ['晏无师', '深色呢料风衣'],
            keywords: ['风衣']
        }]
    });
    // f_mid 在隐藏楼层 6，提到"深色长风衣"和"3208 房卡"
    await g.ingestEvent({
        event: { id: 'e_m', messageId: 6, timestamp: '第1天·晚', participants: ['晏无师'] },
        facts: [{
            id: 'f_mid',
            content: '晏无师脱下深色长风衣，顺手把 3208 房卡放进内袋。',
            entities: ['晏无师', '深色长风衣', '3208房卡'],
            keywords: ['风衣', '房卡']
        }]
    });
    // f_hop2 在隐藏楼层 4，通过 3208房卡 与 f_mid 相连
    await g.ingestEvent({
        event: { id: 'e_h2', messageId: 4, timestamp: '第1天·晚', participants: ['晏无师'] },
        facts: [{
            id: 'f_hop2',
            content: '前台把 3208房卡 交给了晏无师并叮嘱夜间锁门。',
            entities: ['晏无师', '3208房卡'],
            keywords: ['房卡']
        }]
    });
    // 干扰事实（提高 visible.size >= 6 让稀有度生效）
    for (let k = 1; k <= 4; k++) {
        await g.ingestEvent({
            event: { id: `e_noise_${k}`, messageId: k, timestamp: '第1天·早', participants: ['晏无师'] },
            facts: [{ id: `f_noise_${k}`, content: `晏无师处理日常文件 ${k}。`, entities: ['晏无师', `文件${k}`] }]
        });
    }
    const allIds = ['f_bridge', 'f_mid', 'f_hop2', 'f_noise_1', 'f_noise_2', 'f_noise_3', 'f_noise_4'];
    g.applyGrants(allIds.map((fid, idx) => ({
        npcId: '晏无师',
        factId: fid,
        sourceType: 'ACTOR',
        learnedAtMsg: fid === 'f_bridge' ? 20 : fid === 'f_mid' ? 6 : fid === 'f_hop2' ? 4 : idx
    })));

    const res = await g.retrieveContextForNpc({
        npcId: '晏无师',
        queryText: '深色呢料风衣',
        currentMsgId: 21,
        topK: 1,
        visibleFullFloors: new Set([20, 21])
    });
    const ids = res.activeFacts.map(f => f.factId);
    assert.ok(ids.includes('f_mid'), 'visible bridge seed + compound tail root "风衣" must pull hidden f_mid');
    assert.ok(ids.includes('f_hop2'), '2-Hop from f_mid via 3208房卡 must pull hidden f_hop2');
}

// 5. 远程通话 ACTOR 豁免与缺席拦截
{
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('晏无师', '晏无师');
    g.registerNpc('苏青', '苏青');
    await g.ingestEvent({
        event: { id: 'e_remote', messageId: 5, timestamp: '第1天·晚', location: '公寓', participants: ['主角'] },
        facts: [
            { id: 'f_phone', content: '主角拨通电话，晏无师在听筒那头说自己正在加班。', entities: ['主角', '晏无师'] },
            { id: 'f_sneak', content: '主角在公寓里独自拆开了一封信。', entities: ['主角'] }
        ]
    });
    const okRemote = g.grantKnowledge({ npcId: '晏无师', factId: 'f_phone', sourceType: 'ACTOR', learnedAtMsg: 5 });
    const blockedAbsent = g.grantKnowledge({ npcId: '苏青', factId: 'f_sneak', sourceType: 'ACTOR', learnedAtMsg: 5 });
    assert.equal(okRemote, true, 'remote call ACTOR should be granted when entity/content + remote comm cue match');
    assert.equal(blockedAbsent, false, 'absent non-remote ACTOR without evidence must still be rejected');
}

// 6. 导出文件名全场景测试
{
    const fixedNow = new Date(2026, 11, 7, 15, 30);
    assert.equal(
        buildExportFilename({ chatId: '浮光跃金 - 2026-12-07@15h13m19s', characterName: '浮光跃金', now: fixedNow }),
        '哈罗记忆库_浮光跃金_2026-12-07_15h13m19s.json'
    );
    assert.equal(
        buildExportFilename({ chatId: '自定义分支名', characterName: '沈星', now: fixedNow }),
        '哈罗记忆库_沈星_自定义分支名.json'
    );
    assert.equal(
        buildExportFilename({ chatId: 'chat_1', groupName: '星际小队', isGroup: true, now: fixedNow }),
        '哈罗记忆库_星际小队_chat_1.json'
    );
    assert.equal(
        buildExportFilename({ chatId: 'CON', characterName: 'a/b:c*d?"<>|', now: fixedNow }),
        '哈罗记忆库_a_b_c_d__CON.json'
    );
    assert.equal(sanitizeFilenameSegment('CON'), '_CON');
    assert.equal(sanitizeFilenameSegment('com1'), '_com1');
    assert.equal(
        buildExportFilename({ chatId: '', characterName: '', now: fixedNow }),
        '哈罗记忆库_备份_2026-12-07_1530.json'
    );
}

console.log('[PASS] verify_recall_amnesia_and_export: all assertions passed');
