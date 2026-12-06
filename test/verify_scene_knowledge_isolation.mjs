import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

function extractPrivateBlock(prompt, npc) {
    const escaped = npc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = prompt.match(new RegExp(`<private_memory of="${escaped}">([\\s\\S]*?)<\\/private_memory>`));
    return m ? m[1].trim() : null;
}

// 1. Issue #15 核心场景：甲亲历(ACTOR) + 乙假传闻(RUMOR_FALSE) + 丙不知情第三人（双向顺序均不合并为共知且保留传闻性质）
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    g.ensureNpc('乙', '乙');
    g.ensureNpc('丙', '丙');

    await g.ingestEvent({
        event: { id: 'evt_key', messageId: 0, timestamp: '第1楼', participants: ['甲'] },
        facts: [{
            id: 'fact_key',
            content: '甲亲眼目睹青铜钥匙藏在东厢房第三个木箱底下',
            entities: ['甲', '钥匙', '木箱', '东厢房'],
            keywords: ['钥匙', '木箱', '东厢房']
        }],
        epistemicGrants: [{ npcId: '甲', factId: 'fact_key', sourceType: 'ACTOR' }]
    });

    g.propagateFact({
        fromNpcId: '甲',
        toNpcId: '乙',
        factId: 'fact_key',
        learnedAtMsg: 0,
        partialOrDistortedText: '乙听信传言青铜钥匙藏在钟楼顶层蓝瓷花盆里',
        isFalseRumor: true
    });

    for (const order of [['甲', '乙', '丙'], ['乙', '甲', '丙']]) {
        const prompt = await g.buildSceneEpistemicPrompt(order, 1, '青铜钥匙藏在哪里');
        assert.ok(!prompt.includes('【同场角色共有事实'), `顺序 ${order.join(',')} 不应生成共有事实块:\n${prompt}`);
        assert.ok(!/\[.*共知.*\]/.test(prompt), `顺序 ${order.join(',')} 不应出现共知行:\n${prompt}`);

        const jiaPriv = extractPrivateBlock(prompt, '甲');
        const yiPriv = extractPrivateBlock(prompt, '乙');
        const bingPriv = extractPrivateBlock(prompt, '丙');

        assert.ok(jiaPriv && jiaPriv.includes('甲亲眼目睹青铜钥匙藏在东厢房第三个木箱底下'), `甲私有记忆缺失真相:\n${prompt}`);
        assert.ok(!jiaPriv.includes('蓝瓷花盆'), `甲私有记忆不得混入乙的假传闻:\n${prompt}`);

        assert.ok(yiPriv && yiPriv.includes('乙听信传言青铜钥匙藏在钟楼顶层蓝瓷花盆里'), `乙私有记忆缺失假传闻内容:\n${prompt}`);
        assert.ok(yiPriv.includes('轻信传言(来自甲)'), `乙私有记忆必须保留传闻性质标注:\n${prompt}`);
        assert.ok(!yiPriv.includes('东厢房第三个木箱底下'), `乙私有记忆不得泄密甲的真相:\n${prompt}`);

        assert.equal(bingPriv, null, `不知情第三人丙不应拥有私有记忆:\n${prompt}`);
    }
}

// 2. 局部失真转述(HEARSAY + distortedContent) 与亲历真相隔开，且两位均持失真转述的角色也不应升格为共有事实
{
    const g = new LongTermEpistemicGraph(null);
    await g.ingestEvent({
        event: { id: 'evt_code', messageId: 3, timestamp: '第4楼', participants: ['甲'] },
        facts: [{
            id: 'fact_code',
            content: '保险柜密码是 7391 且备用钥匙藏在暗格夹层',
            entities: ['保险柜', '密码', '暗格'],
            keywords: ['保险柜', '密码']
        }],
        epistemicGrants: [{ npcId: '甲', factId: 'fact_code', sourceType: 'ACTOR' }]
    });
    g.propagateFact({
        fromNpcId: '甲',
        toNpcId: '乙',
        factId: 'fact_code',
        learnedAtMsg: 4,
        confidence: 0.75,
        partialOrDistortedText: '听说保险柜密码大概是四位数字',
        isFalseRumor: false
    });
    g.propagateFact({
        fromNpcId: '乙',
        toNpcId: '丁',
        factId: 'fact_code',
        learnedAtMsg: 5,
        confidence: 0.6,
        partialOrDistortedText: '听说保险柜密码大概是四位数字',
        isFalseRumor: false
    });

    const prompt = await g.buildSceneEpistemicPrompt(['甲', '乙', '丁', '丙'], 6, '保险柜 密码');
    assert.ok(!/\[.*共知.*\]/.test(prompt), `失真转述不应与亲历真相或彼此合并为共有事实:\n${prompt}`);

    const jiaPriv = extractPrivateBlock(prompt, '甲');
    const yiPriv = extractPrivateBlock(prompt, '乙');
    const dingPriv = extractPrivateBlock(prompt, '丁');
    const bingPriv = extractPrivateBlock(prompt, '丙');

    assert.ok(jiaPriv?.includes('7391'), `甲应保留完整真相:\n${prompt}`);
    assert.ok(yiPriv?.includes('听【甲】转述(可信度75%)') && yiPriv.includes('大概是四位数字'), `乙应保留失真转述与来源:\n${prompt}`);
    assert.ok(dingPriv?.includes('听【乙】转述(可信度60%)') && dingPriv.includes('大概是四位数字'), `丁应保留失真转述与来源:\n${prompt}`);
    assert.equal(bingPriv, null, `不知情第三人丙不应获知密码或转述:\n${prompt}`);
}

// 3. 两人同持相同假传闻(RUMOR_FALSE)，或假传闻文本恰好与事实文本相同，均不得归入共有事实
{
    const g = new LongTermEpistemicGraph(null);
    await g.ingestEvent({
        event: { id: 'evt_rumor', messageId: 1, timestamp: '第2楼', participants: ['甲'] },
        facts: [{
            id: 'fact_seal',
            content: '玉玺封存在地库西侧铁柜',
            entities: ['玉玺', '地库'],
            keywords: ['玉玺', '地库']
        }],
        epistemicGrants: [{ npcId: '甲', factId: 'fact_seal', sourceType: 'ACTOR' }]
    });
    g.propagateFact({
        fromNpcId: '甲',
        toNpcId: '乙',
        factId: 'fact_seal',
        learnedAtMsg: 2,
        partialOrDistortedText: '玉玺早就沉进南湖湖底了',
        isFalseRumor: true
    });
    g.propagateFact({
        fromNpcId: '乙',
        toNpcId: '丁',
        factId: 'fact_seal',
        learnedAtMsg: 3,
        partialOrDistortedText: '玉玺早就沉进南湖湖底了',
        isFalseRumor: true
    });
    // 同文本但标记为 RUMOR_FALSE 的极端场景
    g.grantKnowledge({
        npcId: '戊',
        factId: 'fact_seal',
        sourceType: 'RUMOR_FALSE',
        sourceNpc: '甲',
        learnedAtMsg: 3
    });

    const prompt = await g.buildSceneEpistemicPrompt(['甲', '乙', '丁', '戊'], 4, '玉玺');
    assert.ok(!/\[.*共知.*\]/.test(prompt), `RUMOR_FALSE 无论是否同文均不得进入共知:\n${prompt}`);
    assert.ok(extractPrivateBlock(prompt, '乙')?.includes('轻信传言(来自甲)'), prompt);
    assert.ok(extractPrivateBlock(prompt, '丁')?.includes('轻信传言(来自乙)'), prompt);
    assert.ok(extractPrivateBlock(prompt, '戊')?.includes('轻信传言(来自甲)'), prompt);
}

// 4. 推测(INFERRED) 与亲历(ACTOR) 不合并为共知，保留“尚待证实”性质
{
    const g = new LongTermEpistemicGraph(null);
    await g.ingestEvent({
        event: { id: 'evt_clue', messageId: 1, timestamp: '第2楼', participants: ['甲', '乙'] },
        facts: [
            { id: 'fact_basis', content: '窗台留有湿泥脚印', entities: ['窗台', '脚印'], keywords: ['窗台', '脚印'] },
            { id: 'fact_culprit', content: '盗贼从西窗翻入书房', entities: ['盗贼', '书房'], keywords: ['盗贼', '书房'], inferenceTarget: true }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'fact_basis', sourceType: 'WITNESS' },
            { npcId: '乙', factId: 'fact_basis', sourceType: 'WITNESS' },
            { npcId: '甲', factId: 'fact_culprit', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'fact_culprit', sourceType: 'INFERRED', basisFactIds: ['fact_basis'] }
        ]
    });

    const prompt = await g.buildSceneEpistemicPrompt(['甲', '乙'], 3, '盗贼 书房 窗台');
    assert.ok(prompt.includes('甲、乙 共知 | id=f1] 窗台留有湿泥脚印'), `一致目击的线索应正常共知:\n${prompt}`);
    assert.ok(!prompt.includes('甲、乙 共知 | id=f2]'), `推测不得与亲历合并为共知:\n${prompt}`);
    assert.ok(extractPrivateBlock(prompt, '乙')?.includes('据本人线索推测，尚待证实'), `乙的推测应保留尚待证实标注:\n${prompt}`);
}

// 5. 一致共知回归 + 不知情第三人隔离 + 纯转述共知保留转述性质 + conflictRumor 隔离不丢不漏
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    g.ensureNpc('乙', '乙');
    g.ensureNpc('丙', '丙');
    g.ensureNpc('丁', '丁');

    // 一致共知事实：甲(ACTOR) + 乙(WITNESS) + 丁(未失真 HEARSAY)，丙完全不知情
    await g.ingestEvent({
        event: { id: 'evt_shared', messageId: 1, timestamp: '第2楼', participants: ['甲', '乙'] },
        facts: [{
            id: 'fact_shared',
            content: '码头灯塔在午夜十二点准时熄灯',
            entities: ['码头', '灯塔'],
            keywords: ['灯塔', '熄灯']
        }],
        epistemicGrants: [
            { npcId: '甲', factId: 'fact_shared', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'fact_shared', sourceType: 'WITNESS' }
        ]
    });
    g.propagateFact({
        fromNpcId: '乙',
        toNpcId: '丁',
        factId: 'fact_shared',
        learnedAtMsg: 2,
        isFalseRumor: false
    });

    // 丙的独立私有记忆
    await g.ingestEvent({
        event: { id: 'evt_bing', messageId: 2, timestamp: '第3楼', participants: ['丙'] },
        facts: [{
            id: 'fact_bing_only',
            content: '丙在灯塔码头南岸捡到半枚铜徽章',
            entities: ['丙', '灯塔', '铜徽章'],
            keywords: ['灯塔', '铜徽章']
        }],
        epistemicGrants: [{ npcId: '丙', factId: 'fact_bing_only', sourceType: 'ACTOR' }]
    });

    const promptAll = await g.buildSceneEpistemicPrompt(['甲', '乙', '丙', '丁'], 4, '灯塔 熄灯 铜徽章');
    assert.ok(promptAll.includes('【同场角色共有事实'), `一致共知事实应生成共有事实块:\n${promptAll}`);
    assert.ok(promptAll.includes('[第2楼 | 甲、乙、丁 共知 | id=f1] 码头灯塔在午夜十二点准时熄灯'), `甲、乙、丁一致共知应合并且不包含不知情第三人丙:\n${promptAll}`);

    const bingPriv = extractPrivateBlock(promptAll, '丙');
    assert.ok(bingPriv?.includes('半枚铜徽章'), `丙应保留自身私有记忆:\n${promptAll}`);
    assert.ok(!bingPriv.includes('午夜十二点准时熄灯'), `不知情第三人丙不得获知共知事实:\n${promptAll}`);
    assert.equal(extractPrivateBlock(promptAll, '甲'), null, `甲无额外私有记忆:\n${promptAll}`);
    assert.equal(extractPrivateBlock(promptAll, '乙'), null, `乙无额外私有记忆:\n${promptAll}`);

    // 纯转述共知（无亲历者在场，两人均通过未失真 HEARSAY 获知同一事实）保留“听闻转述”性质
    g.ensureNpc('戊', '戊');
    g.propagateFact({
        fromNpcId: '丁',
        toNpcId: '戊',
        factId: 'fact_shared',
        learnedAtMsg: 3,
        isFalseRumor: false
    });
    const promptHearsayShared = await g.buildSceneEpistemicPrompt(['丁', '戊', '丙'], 4, '灯塔 熄灯');
    assert.ok(
        promptHearsayShared.includes('[第2楼 | 听闻转述 | 丁、戊 共知 | id=f1] 码头灯塔在午夜十二点准时熄灯'),
        `纯转述共知应保留听闻转述性质且不包含丙:\n${promptHearsayShared}`
    );

    // 亲历者之一收到冲突传言(conflictRumor) 时，保留冲突传言注记且不泄露给未听闻该传言的同场亲历者
    g.grantKnowledge({
        npcId: '甲',
        factId: 'fact_shared',
        sourceType: 'RUMOR_FALSE',
        sourceNpc: '路人',
        learnedAtMsg: 4,
        distortedContent: '灯塔其实彻夜长明从未熄灯'
    });
    const promptConflict = await g.buildSceneEpistemicPrompt(['甲', '乙'], 5, '灯塔 熄灯');
    const jiaConflictPriv = extractPrivateBlock(promptConflict, '甲');
    const yiConflictPriv = extractPrivateBlock(promptConflict, '乙');
    assert.ok(jiaConflictPriv?.includes('冲突传言') && jiaConflictPriv.includes('彻夜长明'), `甲应保留冲突传言注记:\n${promptConflict}`);
    assert.ok(yiConflictPriv?.includes('午夜十二点准时熄灯') && !yiConflictPriv.includes('彻夜长明'), `乙不应被动获知甲听到的冲突传言:\n${promptConflict}`);
}

console.log('[PASS] verify_scene_knowledge_isolation: Issue #15 隔开不同说法、保留传闻性质、不知情第三人与一致共知回归全部通过');
