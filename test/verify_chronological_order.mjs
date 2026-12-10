import assert from 'node:assert/strict';
import {
    LongTermEpistemicGraph,
    compareFactsChronologically,
    formatChronologicalLabel,
    isGenericFloorLabel,
    normalizeStoryTime,
    extractTimeAnchorFromOpeningText,
    parseStoryDayKey,
    formatRelativeTimeOffset
} from '../long_term_graph_rag.js';
import { planSources, decodeBatch } from '../backfill.js';
import { stripEmbeddingsFromSerialized } from '../backend_sync.js';

// 1. 单角色 buildEpistemicPrompt：第 10 楼高分 + 第 50 楼低分 + 第 25 楼 1-Hop 扩散 -> 严格 10 -> 25 -> 50
{
    const g = new LongTermEpistemicGraph(null);
    await g.ingestEvent({
        event: { id: 'e10', messageId: 10, timestamp: '第10楼', participants: ['甲'] },
        facts: [{
            id: 'f10',
            content: '甲在钟楼发现了黄铜钥匙',
            entities: ['甲', '钟楼', '黄铜钥匙'],
            keywords: ['钟楼', '黄铜钥匙']
        }],
        epistemicGrants: [{ npcId: '甲', factId: 'f10', sourceType: 'ACTOR' }]
    });
    await g.ingestEvent({
        event: { id: 'e25', messageId: 25, timestamp: '第25楼', participants: ['甲'] },
        facts: [{
            id: 'f25',
            content: '黄铜钥匙其实对应地下室铁门',
            entities: ['黄铜钥匙', '地下室'],
            keywords: ['地下室']
        }],
        epistemicGrants: [{ npcId: '甲', factId: 'f25', sourceType: 'ACTOR' }]
    });
    await g.ingestEvent({
        event: { id: 'e50', messageId: 50, timestamp: '第50楼', participants: ['甲'] },
        facts: [{
            id: 'f50',
            content: '甲在钟楼把行李搬进值班室',
            entities: ['甲', '钟楼'],
            keywords: ['行李', '值班室']
        }],
        epistemicGrants: [{ npcId: '甲', factId: 'f50', sourceType: 'ACTOR' }]
    });

    // 手动传入乱序 activeFacts（模拟高分 50 在前、低分 10 在中、1-Hop 25 在后）
    const activeFacts = [
        { factId: 'f50', shortId: 'f3', effectiveText: '甲在钟楼把行李搬进值班室', sourceType: 'ACTOR', score: 0.95, timestamp: '第50楼', learnedAtMsg: 50 },
        { factId: 'f10', shortId: 'f1', effectiveText: '甲在钟楼发现了黄铜钥匙', sourceType: 'ACTOR', score: 0.80, timestamp: '第10楼', learnedAtMsg: 10 },
        { factId: 'f25', shortId: 'f2', effectiveText: '黄铜钥匙其实对应地下室铁门', sourceType: 'ACTOR', score: 0.40, isHopExpanded: true, timestamp: '第25楼', learnedAtMsg: 25 }
    ];
    const prompt = g.buildEpistemicPrompt({ npcId: '甲', activeFacts, maxPromptChars: 3200 });
    const i10 = prompt.indexOf('甲在钟楼发现了黄铜钥匙');
    const i25 = prompt.indexOf('黄铜钥匙其实对应地下室铁门');
    const i50 = prompt.indexOf('甲在钟楼把行李搬进值班室');
    assert.ok(i10 > 0 && i25 > i10 && i50 > i25, `单角色提示词未按 10->25->50 升序排列:\n${prompt}`);
}

// 2. 多角色 buildSceneEpistemicPrompt：sharedLines 与 privateByNpc 均按楼层+orderIndex 升序且带时间锚点
{
    const g = new LongTermEpistemicGraph(null);
    await g.ingestEvent({
        event: { id: 's30', messageId: 30, timestamp: '第30楼', participants: ['甲', '乙'] },
        facts: [{ id: 'sf30', content: '三十楼两人核对港务账本', entities: ['甲', '乙', '账本'], keywords: ['账本'] }],
        epistemicGrants: [
            { npcId: '甲', factId: 'sf30', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'sf30', sourceType: 'ACTOR' }
        ]
    });
    await g.ingestEvent({
        event: { id: 's5', messageId: 5, timestamp: '第5楼', participants: ['甲', '乙'] },
        facts: [
            { id: 'sf5_a', orderIndex: 0, content: '五楼先签下港务借条', entities: ['甲', '乙', '借条'], keywords: ['账本', '借条'] },
            { id: 'sf5_b', orderIndex: 1, content: '五楼随后把借条锁入铁盒', entities: ['甲', '乙', '铁盒'], keywords: ['账本', '铁盒'] }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'sf5_a', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'sf5_a', sourceType: 'ACTOR' },
            { npcId: '甲', factId: 'sf5_b', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'sf5_b', sourceType: 'ACTOR' }
        ]
    });
    await g.ingestEvent({
        event: { id: 'p20', messageId: 20, timestamp: '第20楼', participants: ['甲'] },
        facts: [{ id: 'pf20', content: '甲二十楼独自检查港务印章', entities: ['甲', '印章'], keywords: ['账本', '印章'] }],
        epistemicGrants: [{ npcId: '甲', factId: 'pf20', sourceType: 'ACTOR' }]
    });
    await g.ingestEvent({
        event: { id: 'p8', messageId: 8, timestamp: '第8楼', participants: ['甲'] },
        facts: [{ id: 'pf8', content: '甲八楼偷偷抄录港务备份码', entities: ['甲', '备份码'], keywords: ['账本', '备份码'] }],
        epistemicGrants: [{ npcId: '甲', factId: 'pf8', sourceType: 'ACTOR' }]
    });

    const scenePrompt = await g.buildSceneEpistemicPrompt(['甲', '乙'], 40, '港务 账本');
    const iSf5a = scenePrompt.indexOf('五楼先签下港务借条');
    const iSf5b = scenePrompt.indexOf('五楼随后把借条锁入铁盒');
    const iSf30 = scenePrompt.indexOf('三十楼两人核对港务账本');
    assert.ok(iSf5a > 0 && iSf5b > iSf5a && iSf30 > iSf5b, `sharedLines 未按 5(0)->5(1)->30 升序:\n${scenePrompt}`);
    assert.ok(scenePrompt.includes('[第5楼 | 甲、乙 共知'), 'sharedLines 缺少第5楼时间锚点');
    assert.ok(scenePrompt.includes('[第30楼 | 甲、乙 共知'), 'sharedLines 缺少第30楼时间锚点');

    const iPf8 = scenePrompt.indexOf('甲八楼偷偷抄录港务备份码');
    const iPf20 = scenePrompt.indexOf('甲二十楼独自检查港务印章');
    assert.ok(iPf8 > 0 && iPf20 > iPf8, `privateByNpc 未按 8->20 升序:\n${scenePrompt}`);
    assert.ok(scenePrompt.includes('[第8楼 | id='), 'privateByNpc 缺少第8楼时间锚点');
    assert.ok(scenePrompt.includes('[第20楼 | id='), 'privateByNpc 缺少第20楼时间锚点');
}

// 3. 同源多切片回填（decodeBatch + partIndex）：0,1,2,1000,1001 经 serialize -> stripEmbeddings -> deserialize -> prompt 保持严格升序
{
    const longStory = '甲在广场点亮第一盏灯。'.repeat(550) + '甲在广场开启第二道门。'.repeat(200);
    const sources = planSources({ chat: [{ is_user: false, name: '旁白', mes: longStory, send_date: 't0' }] }, '', null);
    assert.equal(sources.length, 2, '超6000字单楼层应拆分为2个切片');
    assert.equal(sources[0].partIndex, 0);
    assert.equal(sources[1].partIndex, 1);

    const raw0 = JSON.stringify({
        items: [{
            source: 0,
            participants: ['甲'],
            facts: [
                { id: 'a', content: '切片零第一件事：点亮提灯', quote: '甲在广场点亮第一盏灯', entities: ['甲', '广场'], keywords: ['广场'] },
                { id: 'b', content: '切片零第二件事：检查石阶', quote: '甲在广场点亮第一盏灯', entities: ['甲', '广场'], keywords: ['广场'] },
                { id: 'c', content: '切片零第三件事：吹灭余烬', quote: '甲在广场点亮第一盏灯', entities: ['甲', '广场'], keywords: ['广场'] }
            ],
            grants: [
                { npcId: '甲', factId: 'a', sourceType: 'ACTOR', quote: '甲在广场点亮第一盏灯' },
                { npcId: '甲', factId: 'b', sourceType: 'ACTOR', quote: '甲在广场点亮第一盏灯' },
                { npcId: '甲', factId: 'c', sourceType: 'ACTOR', quote: '甲在广场点亮第一盏灯' }
            ]
        }]
    });
    const raw1 = JSON.stringify({
        items: [{
            source: 0,
            participants: ['甲'],
            facts: [
                { id: 'd', content: '切片一第一件事：转动铜环', quote: '甲在广场开启第二道门', entities: ['甲', '广场'], keywords: ['广场'] },
                { id: 'e', content: '切片一第二件事：推开第二道门', quote: '甲在广场开启第二道门', entities: ['甲', '广场'], keywords: ['广场'] }
            ],
            grants: [
                { npcId: '甲', factId: 'd', sourceType: 'ACTOR', quote: '甲在广场开启第二道门' },
                { npcId: '甲', factId: 'e', sourceType: 'ACTOR', quote: '甲在广场开启第二道门' }
            ]
        }]
    });

    const d0 = decodeBatch(raw0, [sources[0]]);
    const d1 = decodeBatch(raw1, [sources[1]]);
    assert.deepEqual(d0[0].facts.map(f => f.orderIndex), [0, 1, 2]);
    assert.deepEqual(d1[0].facts.map(f => f.orderIndex), [1000, 1001]);

    const g1 = new LongTermEpistemicGraph(null);
    // 故意先入库切片1，再入库切片0
    await g1.ingestEvent(d1[0]);
    await g1.ingestEvent(d0[0]);

    const stripped = stripEmbeddingsFromSerialized(g1.serialize({ includeEmbeddings: true }));
    const g2 = new LongTermEpistemicGraph(null);
    g2.deserialize(stripped);

    const ret = await g2.retrieveContextForNpc({ npcId: '甲', queryText: '广场', currentMsgId: 5 });
    const prompt = g2.buildEpistemicPrompt({ npcId: '甲', activeFacts: ret.activeFacts });
    const idxList = [
        '切片零第一件事：点亮提灯',
        '切片零第二件事：检查石阶',
        '切片零第三件事：吹灭余烬',
        '切片一第一件事：转动铜环',
        '切片一第二件事：推开第二道门'
    ].map(s => prompt.indexOf(s));
    for (let i = 1; i < idxList.length; i++) {
        assert.ok(idxList[i - 1] > 0 && idxList[i] > idxList[i - 1], `切片顺序错乱: ${JSON.stringify(idxList)}\n${prompt}`);
    }
}

// 4. 倒序入库（先实时入库 20~30 楼，再回填 0~19 楼）：注入提示词仍严格 0~19 在 20~30 之前
{
    const g = new LongTermEpistemicGraph(null);
    await g.ingestEvent({
        event: { id: 'rt25', messageId: 25, timestamp: '第25楼', participants: ['甲'] },
        facts: [{ id: 'f25', content: '二十五楼甲在码头登船', entities: ['甲', '码头'], keywords: ['码头'] }],
        epistemicGrants: [{ npcId: '甲', factId: 'f25', sourceType: 'ACTOR' }]
    });
    await g.ingestEvent({
        event: { id: 'bf10', messageId: 10, timestamp: '第10楼', participants: ['甲'] },
        facts: [{ id: 'f10', content: '十楼甲在码头购票', entities: ['甲', '码头'], keywords: ['码头'] }],
        epistemicGrants: [{ npcId: '甲', factId: 'f10', sourceType: 'ACTOR' }]
    });
    const ret = await g.retrieveContextForNpc({ npcId: '甲', queryText: '码头', currentMsgId: 30 });
    const prompt = g.buildEpistemicPrompt({ npcId: '甲', activeFacts: ret.activeFacts });
    assert.ok(prompt.indexOf('十楼甲在码头购票') < prompt.indexOf('二十五楼甲在码头登船'), '倒序入库后提示词仍应 10 楼在前 25 楼在后');
}

// 5. 延迟获知传闻（第 12 楼事件在第 40 楼听说 vs 第 30 楼亲历事件）：按事件发生先后（12 在 30 前）排列，并明确标注 第12楼事件·第40楼获知
{
    const g = new LongTermEpistemicGraph(null);
    await g.ingestEvent({
        event: { id: 'e12', messageId: 12, timestamp: '第12楼', participants: ['乙'] },
        facts: [{ id: 'f12', content: '仓库北门暗锁已经生锈', entities: ['仓库', '暗锁'], keywords: ['仓库'] }],
        epistemicGrants: [{ npcId: '乙', factId: 'f12', sourceType: 'ACTOR' }]
    });
    g.applyGrants([{
        npcId: '甲',
        factId: 'f12',
        sourceType: 'HEARSAY',
        sourceNpc: '乙',
        learnedAtMsg: 40,
        distortedContent: '乙转告甲仓库北门暗锁早在十二楼前就生锈了'
    }]);
    await g.ingestEvent({
        event: { id: 'e30', messageId: 30, timestamp: '第30楼', participants: ['甲'] },
        facts: [{ id: 'f30', content: '甲在仓库南门换了新锁', entities: ['甲', '仓库'], keywords: ['仓库'] }],
        epistemicGrants: [{ npcId: '甲', factId: 'f30', sourceType: 'ACTOR' }]
    });

    const label = formatChronologicalLabel(g.facts.get('f12'), g.knowledgeEdges.get('甲').get('f12'));
    assert.equal(label, '第12楼事件·第40楼获知');

    const ret = await g.retrieveContextForNpc({ npcId: '甲', queryText: '仓库', currentMsgId: 45 });
    const prompt = g.buildEpistemicPrompt({ npcId: '甲', activeFacts: ret.activeFacts });
    assert.ok(prompt.includes('第12楼事件·第40楼获知'), `缺少延迟获知标注:\n${prompt}`);
    assert.ok(
        prompt.indexOf('乙转告甲仓库北门暗锁') < prompt.indexOf('甲在仓库南门换了新锁'),
        `第12楼事件(第40楼获知)应在第30楼亲历事件之前:\n${prompt}`
    );
    assert.ok(compareFactsChronologically(g.facts.get('f12'), g.facts.get('f30')) < 0);

    // 6. 群像场景共知行：同一事实未失真转述时，后获知的 甲(第40楼听说) 排在先目击的 乙(第12楼) 之前仍按事件本身第12楼标注；不同说法(distortedContent)则各自隔离
    await g.ingestEvent({
        event: { id: 'e12_shared', messageId: 12, timestamp: '第12楼', participants: ['乙'] },
        facts: [{ id: 'f12_shared', content: '仓库西门铁链已经生锈', entities: ['仓库', '铁链'], keywords: ['仓库'] }],
        epistemicGrants: [{ npcId: '乙', factId: 'f12_shared', sourceType: 'ACTOR' }]
    });
    g.applyGrants([{
        npcId: '甲',
        factId: 'f12_shared',
        sourceType: 'HEARSAY',
        sourceNpc: '乙',
        learnedAtMsg: 40
    }]);
    const sceneDelayed = await g.buildSceneEpistemicPrompt(['甲', '乙'], 45, '仓库');
    assert.match(sceneDelayed, /\[第12楼 \| 甲、乙 共知 \| id=[^\]]+\] 仓库西门铁链已经生锈/, `未失真共知行应标注第12楼:\n${sceneDelayed}`);
    assert.ok(!sceneDelayed.includes('第12楼事件·第40楼获知 | 甲、乙 共知'), `共知行不应误标单人第40楼获知:\n${sceneDelayed}`);
    assert.ok(!sceneDelayed.includes('甲、乙 共知 | id=f12]'), `含不同说法的 f12 不应合并为共知:\n${sceneDelayed}`);
}

// 7. 时间锚点工具函数与开场自动建锚（无时间 -> 第1天·初始；有时间 -> 提取基准）
{
    assert.equal(isGenericFloorLabel('第12楼'), true);
    assert.equal(isGenericFloorLabel('Floor 3'), true);
    assert.equal(isGenericFloorLabel('第1天·雨夜'), false);
    assert.equal(normalizeStoryTime('【第12楼】'), '');
    assert.equal(normalizeStoryTime('（ 2026年5月3日  21:30 ）'), '2026年5月3日 21:30');
    assert.equal(extractTimeAnchorFromOpeningText('雾港钟表行的黄铜台灯亮着。'), '');
    assert.equal(extractTimeAnchorFromOpeningText('2026年5月3日 雨夜，雾港码头起雾。'), '2026年5月3日 雨夜');

    const gNoTime = new LongTermEpistemicGraph(null);
    const a1 = gNoTime.ensureBaselineTimeAnchor([{ mes: '雾港钟表行的黄铜台灯亮着。' }]);
    assert.deepEqual(a1, {
        baseLabel: '第1天·初始',
        baseFloor: 0,
        currentLabel: '第1天·初始',
        currentFloor: 0,
        autoCreated: true
    });

    const gWithTime = new LongTermEpistemicGraph(null);
    const a2 = gWithTime.ensureBaselineTimeAnchor([{ mes: '九月十四日 傍晚，钟表行打烊。' }]);
    assert.equal(a2.autoCreated, false);
    assert.equal(a2.baseLabel, '九月十四日 傍晚');

    // 带长 <style> CSS 注释日期与 <!-- 第9天 --> 注释的开场白：只剥块体后提取正文真实时间，不被样式/注释污染
    const longCss = '/* 2024-08-15 build */\n' + '.card { color: #333; }\n'.repeat(80);
    const htmlOpening = `<style>${longCss}</style><!-- 第9天模板 --><div>2026年5月3日 雨夜，雾港码头。</div>`;
    assert.equal(extractTimeAnchorFromOpeningText(htmlOpening), '2026年5月3日 雨夜');

    const htmlNoRealTime = `<style>${longCss}</style><!-- 第9天模板 --><div>雾港钟表行的黄铜台灯亮着。</div>`;
    assert.equal(extractTimeAnchorFromOpeningText(htmlNoRealTime), '');
    const gHtmlNoTime = new LongTermEpistemicGraph(null);
    assert.equal(gHtmlNoTime.ensureBaselineTimeAnchor([{ mes: htmlNoRealTime }]).baseLabel, '第1天·初始');
}

// 8. 自动占位锚点升级 + 漏填回退 + 回填 storyTime 持久化 + 单/群像时间轴头 + rollback/truncate 回退
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureBaselineTimeAnchor([{ mes: '没有写明任何时间的开场。' }]);
    assert.equal(g.timeAnchor.autoCreated, true);

    // 第1楼传入模型提取出的真实开场时间 -> 自动升级 baseLabel 且 autoCreated=false
    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, timestamp: '第1天·雨夜', participants: ['甲', '乙'] },
        facts: [{ id: 'f1', content: '雨夜两人碰头', entities: ['甲', '乙'], keywords: ['雨夜'] }],
        epistemicGrants: [
            { npcId: '甲', factId: 'f1', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'f1', sourceType: 'ACTOR' }
        ]
    });
    assert.equal(g.timeAnchor.autoCreated, false);
    assert.equal(g.timeAnchor.baseLabel, '第1天·雨夜');
    assert.equal(g.timeAnchor.currentLabel, '第1天·雨夜');

    // 回填 decodeBatch 提取 item 级与 fact 级 storyTime，以及 fallbackStoryTime 兜底
    const batch = [
        { key: 'bf12', stamp: 's12', refs: [[12, 'bf']], book: false, text: '甲在钟楼交出钥匙。甲顺便提到昨天上午的旧事。' },
        { key: 'bf15', stamp: 's15', refs: [[15, 'bf']], book: false, text: '乙在码头清点木箱。' }
    ];
    const decoded = decodeBatch(JSON.stringify({
        items: [
            {
                source: 0,
                storyTime: '第2天·上午',
                participants: ['甲'],
                facts: [
                    { id: 'a', content: '甲在钟楼交出钥匙', quote: '甲在钟楼交出钥匙', entities: ['甲', '钟楼'], keywords: ['钟楼'] },
                    { id: 'b', storyTime: '第1天·上午', content: '甲回顾昨天上午旧事', quote: '甲顺便提到昨天上午的旧事', entities: ['甲', '旧事'], keywords: ['旧事'] }
                ],
                grants: [
                    { npcId: '甲', factId: 'a', sourceType: 'ACTOR', quote: '甲在钟楼交出钥匙' },
                    { npcId: '甲', factId: 'b', sourceType: 'ACTOR', quote: '甲顺便提到昨天上午的旧事' }
                ]
            },
            {
                source: 1,
                // 故意省略 storyTime 测试 fallbackStoryTime
                participants: ['乙'],
                facts: [
                    { id: 'c', content: '乙在码头清点木箱', quote: '乙在码头清点木箱', entities: ['乙', '码头'], keywords: ['码头'] }
                ],
                grants: [
                    { npcId: '乙', factId: 'c', sourceType: 'ACTOR', quote: '乙在码头清点木箱' }
                ]
            }
        ]
    }), batch, { fallbackStoryTime: g.timeAnchor.currentLabel });

    assert.equal(decoded[0].event.timestamp, '第2天·上午');
    assert.equal(decoded[0].facts[0].timestamp, '第2天·上午');
    assert.equal(decoded[0].facts[1].timestamp, '第1天·上午');
    assert.equal(decoded[1].event.timestamp, '第1天·雨夜');

    await g.ingestEvent(decoded[0]);
    await g.ingestEvent(decoded[1]);
    assert.equal(g.timeAnchor.currentLabel, '第1天·雨夜');
    assert.equal(g.timeAnchor.currentFloor, 15);

    // 实时第20楼推进到 第3天·清晨
    await g.ingestEvent({
        event: { id: 'e20', messageId: 20, timestamp: '第3天·清晨', participants: ['甲', '乙'] },
        facts: [{ id: 'f20', content: '第三天清晨甲乙启程', entities: ['甲', '乙', '钟楼'], keywords: ['钟楼'] }],
        epistemicGrants: [
            { npcId: '甲', factId: 'f20', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'f20', sourceType: 'ACTOR' }
        ]
    });
    assert.equal(g.timeAnchor.currentLabel, '第3天·清晨');

    // serialize -> stripEmbeddingsFromSerialized -> deserialize 保留 timeAnchor
    const stripped = stripEmbeddingsFromSerialized(g.serialize({ includeEmbeddings: true }));
    const gRestored = new LongTermEpistemicGraph(null);
    gRestored.deserialize(stripped);
    assert.deepEqual(gRestored.timeAnchor, g.timeAnchor);

    const ret = await gRestored.retrieveContextForNpc({ npcId: '甲', queryText: '钟楼 雨夜', currentMsgId: 25 });
    const singlePrompt = gRestored.buildEpistemicPrompt({ npcId: '甲', activeFacts: ret.activeFacts });
    assert.ok(singlePrompt.includes('[剧情时间轴] 当前时间（今天）：第3天·清晨 | 起始锚点：第1天·雨夜'), `单角色缺少时间轴头:\n${singlePrompt}`);
    assert.ok(singlePrompt.includes('[第12楼 · 昨天（第2天·上午） |'), `单角色缺少相对+具体剧情时间:\n${singlePrompt}`);

    const scenePrompt = await gRestored.buildSceneEpistemicPrompt(['甲', '乙'], 25, '钟楼 雨夜');
    assert.ok(scenePrompt.includes('[剧情时间轴] 当前时间（今天）：第3天·清晨 | 起始锚点：第1天·雨夜'), `群像缺少时间轴头:\n${scenePrompt}`);
    assert.ok(scenePrompt.includes('[第20楼 · 今天（第3天·清晨） | 甲、乙 共知'), `群像共知行缺少相对+具体剧情时间:\n${scenePrompt}`);

    // rollbackFloor / truncateFromFloor 回退 currentLabel，不残留未来时间
    gRestored.rollbackFloor(20);
    assert.equal(gRestored.timeAnchor.currentLabel, '第1天·雨夜');
    gRestored.truncateFromFloor(2);
    assert.equal(gRestored.timeAnchor.currentLabel, '第1天·雨夜');
    assert.equal(gRestored.timeAnchor.currentFloor, 1);
}

// 9. 确定性相对时间换算（今天/今天稍早/昨天/前天/几天前/明天/几天后、中文数字、跨月、非法日期与不可比时间）
{
    assert.equal(formatRelativeTimeOffset('第4天·傍晚', '第4天·傍晚'), '今天');
    assert.equal(formatRelativeTimeOffset('第4天·清晨', '第4天·傍晚'), '今天稍早');
    assert.equal(formatRelativeTimeOffset('第4天·深夜', '第4天·傍晚'), '今天稍后');
    assert.equal(formatRelativeTimeOffset('第4天', '第4天', { factFloor: 5, currentFloor: 8 }), '今天稍早');
    assert.equal(formatRelativeTimeOffset('第3天·上午', '第4天·傍晚'), '昨天');
    assert.equal(formatRelativeTimeOffset('第2天·夜里', '第4天·傍晚'), '前天');
    assert.equal(formatRelativeTimeOffset('第一天·雨夜', '第四天·傍晚'), '3天前');
    assert.equal(formatRelativeTimeOffset('第5天·清晨', '第4天·傍晚'), '明天');
    assert.equal(formatRelativeTimeOffset('第7天·正午', '第4天·傍晚'), '3天后');

    assert.equal(formatRelativeTimeOffset('2026年4月30日·夜', '2026年5月1日·清晨'), '昨天');
    assert.equal(formatRelativeTimeOffset('5月3日·雨夜', '2026年5月6日·傍晚'), '3天前');
    assert.equal(formatRelativeTimeOffset('12月31日', '2026年1月2日'), '前天');
    assert.equal(formatRelativeTimeOffset('2025年12月31日·夜', '1月2日·清晨'), '前天');
    assert.equal(formatRelativeTimeOffset('2026年5月3日·夜', '5月6日·傍晚'), '3天前');
    assert.equal(parseStoryDayKey('2026年2月30日'), null);
    assert.equal(formatRelativeTimeOffset('雨夜', '第4天·傍晚'), '');

    const gRel = new LongTermEpistemicGraph(null);
    gRel.ensureBaselineTimeAnchor([{ mes: '2026年5月3日 雨夜，码头起雾。' }]);
    await gRel.ingestEvent({
        event: { id: 'r1', messageId: 12, timestamp: '2026年5月3日·雨夜', participants: ['乙'] },
        facts: [{ id: 'rf1', content: '乙发现旧账本', entities: ['乙', '账本'], keywords: ['账本'] }],
        epistemicGrants: [{ npcId: '乙', factId: 'rf1', sourceType: 'ACTOR' }]
    });
    await gRel.ingestEvent({
        event: { id: 'r2', messageId: 30, timestamp: '2026年5月5日·清晨', participants: ['甲', '乙'] },
        facts: [{ id: 'rf2', content: '两人清点账本', entities: ['甲', '乙', '账本'], keywords: ['账本'] }],
        epistemicGrants: [
            { npcId: '甲', factId: 'rf2', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'rf2', sourceType: 'ACTOR' }
        ]
    });
    await gRel.ingestEvent({
        event: { id: 'r3', messageId: 40, timestamp: '2026年5月6日·傍晚', participants: ['甲', '乙'] },
        facts: [{ id: 'rf3', content: '两人封存账本', entities: ['甲', '乙', '账本'], keywords: ['账本'] }],
        epistemicGrants: [
            { npcId: '甲', factId: 'rf3', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'rf3', sourceType: 'ACTOR' }
        ]
    });
    gRel.applyGrants([{
        npcId: '甲',
        factId: 'rf1',
        sourceType: 'HEARSAY',
        sourceNpc: '乙',
        learnedAtMsg: 40
    }]);

    const retJia = await gRel.retrieveContextForNpc({ npcId: '甲', queryText: '账本', currentMsgId: 45 });
    const pSingle = gRel.buildEpistemicPrompt({ npcId: '甲', activeFacts: retJia.activeFacts });
    assert.ok(pSingle.includes('[剧情时间轴] 当前时间（今天）：2026年5月6日·傍晚 | 起始锚点：2026年5月3日 雨夜'), pSingle);
    assert.ok(pSingle.includes('第12楼事件·第40楼获知（3天前，2026年5月3日·雨夜）'), pSingle);
    assert.ok(pSingle.includes('[第30楼 · 昨天（2026年5月5日·清晨） |'), pSingle);
    assert.ok(pSingle.includes('[第40楼 · 今天（2026年5月6日·傍晚） |'), pSingle);

    const pScene = await gRel.buildSceneEpistemicPrompt(['甲', '乙'], 45, '账本');
    assert.ok(pScene.includes('[剧情时间轴] 当前时间（今天）：2026年5月6日·傍晚'), pScene);
    assert.ok(pScene.includes('[第12楼 · 3天前（2026年5月3日·雨夜） | 甲、乙 共知'), pScene);
    assert.ok(pScene.includes('[第30楼 · 昨天（2026年5月5日·清晨） | 甲、乙 共知'), pScene);
    assert.ok(pScene.includes('[第40楼 · 今天（2026年5月6日·傍晚） | 甲、乙 共知'), pScene);
}

console.log('verify_chronological_order: ALL PASSED');
