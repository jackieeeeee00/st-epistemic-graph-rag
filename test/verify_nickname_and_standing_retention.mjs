import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LongTermEpistemicGraph, isStandingAddressOrVowFact } from '../long_term_graph_rag.js';
import { extractionRules } from '../backfill.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dummyEmbedder = { enabled: false };

function extractPrivateBlock(prompt, npc) {
    const escaped = npc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = prompt.match(new RegExp(`<private_memory of="${escaped}">([\\s\\S]*?)<\\/private_memory>`));
    return m ? m[1].trim() : null;
}

async function runTests() {
    console.log('=== Running Nickname & Standing Convention Retention Tests ===');

    // 1. 早期第5楼私密称呼约定 + 第10~60楼10条更新的普通 isCore -> 第70楼仍稳居置顶区，且普通 isCore 保留6条
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        await g.ingestEvent({
            event: { id: 'ev_nick_5', messageId: 5, storyTime: '第1天·夜晚', location: '阳台', participants: ['苏晚'] },
            facts: [{
                id: 'fact_nick_5',
                content: '苏晚与主角约定独处时私下叫「阿狸」，外人面前仍喊苏小姐。',
                isCore: true,
                isSecret: true,
                keywords: ['阿狸', '称呼']
            }],
            epistemicGrants: [{ npcId: '苏晚', factId: 'fact_nick_5', sourceType: 'ACTOR' }]
        });

        for (let i = 1; i <= 10; i++) {
            const floor = 5 + i * 5; // 10, 15, ..., 55
            await g.ingestEvent({
                event: { id: `ev_core_${floor}`, messageId: floor, storyTime: `第${i + 1}天·上午`, location: '办公室', participants: ['苏晚'] },
                facts: [{
                    id: `fact_core_${floor}`,
                    content: `第${floor}楼重要转折：苏晚接手了第${i}号并购项目核心职责。`,
                    isCore: true,
                    keywords: [`并购${i}`]
                }],
                epistemicGrants: [{ npcId: '苏晚', factId: `fact_core_${floor}`, sourceType: 'ACTOR' }]
            });
        }

        const res = await g.retrieveContextForNpc({
            npcId: '苏晚',
            queryText: '今天早上喝什么咖啡',
            currentMsgId: 70,
            topK: 6
        });

        const standingCore = res.coreFacts.filter(f => f.isStandingConvention);
        const regularCore = res.coreFacts.filter(f => !f.isStandingConvention);
        assert.equal(standingCore.length, 1, 'standing convention must be retained in coreFacts');
        assert.equal(standingCore[0].factId, 'fact_nick_5');
        assert.equal(regularCore.length, 6, `regular coreFacts cap must be 6, got ${regularCore.length}`);
        assert.ok(regularCore.some(f => f.factId === 'fact_core_55'), 'latest regular core fact must be kept');

        const prompt = g.buildEpistemicPrompt({ npcId: '苏晚', ...res, currentMsgId: 70, maxPromptChars: 3200 });
        assert.ok(prompt.includes('【⭐ 核心记忆（常驻置顶）】'));
        assert.ok(prompt.includes('[私密称呼约定]'), `secret standing convention must carry [私密称呼约定] tag:\n${prompt}`);
        assert.ok(prompt.includes('阿狸'), `standing nickname must be present in prompt:\n${prompt}`);
        assert.ok(prompt.includes('请严格延续上述约定称呼'), `standing convention tip line must appear:\n${prompt}`);
        console.log('[PASS] 1. Standing secret nickname survives 10 newer core facts & regular core cap=6');
    }

    // 2. 老存档未标 isCore 的称呼约定事实滑出 16 楼窗口 -> 不被大事件合并吞掉，且自动保活在常驻区
    {
        assert.equal(isStandingAddressOrVowFact({ content: '她害羞地改口叫他小猪猪作为专属称呼。' }), true);
        assert.equal(isStandingAddressOrVowFact({ content: '他今天在走廊上喊了一声老板。' }), false);
        assert.equal(isStandingAddressOrVowFact({ content: '旧称呼', supersededBy: 'new_f' }), false);
        assert.equal(isStandingAddressOrVowFact({ content: '大事件摘要：大家互相称呼', isEpisode: true }), false);

        const g = new LongTermEpistemicGraph(dummyEmbedder);
        await g.ingestEvent({
            event: { id: 'ev_legacy_2', messageId: 2, storyTime: '第1天·上午', location: '书房', participants: ['林夏'] },
            facts: [
                {
                    id: 'fact_legacy_nick',
                    content: '林夏与主角约定好以后私下里叫「小夏夏」。',
                    isCore: false,
                    keywords: ['小夏夏']
                },
                {
                    id: 'fact_norm_3',
                    content: '林夏整理了书房的旧报纸。',
                    keywords: ['报纸']
                },
                {
                    id: 'fact_norm_4',
                    content: '林夏在书房泡了一壶红茶。',
                    keywords: ['红茶']
                },
                {
                    id: 'fact_norm_5',
                    content: '林夏翻阅了书房的账本。',
                    keywords: ['账本']
                },
                {
                    id: 'fact_norm_6',
                    content: '林夏拉上了书房的窗帘。',
                    keywords: ['窗帘']
                }
            ],
            epistemicGrants: [
                { npcId: '林夏', factId: 'fact_legacy_nick', sourceType: 'ACTOR' },
                { npcId: '林夏', factId: 'fact_norm_3', sourceType: 'ACTOR' },
                { npcId: '林夏', factId: 'fact_norm_4', sourceType: 'ACTOR' },
                { npcId: '林夏', factId: 'fact_norm_5', sourceType: 'ACTOR' },
                { npcId: '林夏', factId: 'fact_norm_6', sourceType: 'ACTOR' }
            ]
        });

        const visible = new Set([18, 19, 20, 21, 22]);
        const groups = g.findPendingConsolidationGroups({ visibleFullFloors: visible, currentMsgId: 23, minFacts: 4 });
        assert.equal(groups.length, 1, 'remaining 4 normal facts should form 1 consolidation group');
        assert.ok(
            !groups[0].facts.some(f => f.id === 'fact_legacy_nick'),
            'untagged legacy standing nickname fact MUST NOT be included in consolidation group'
        );

        const res = await g.retrieveContextForNpc({
            npcId: '林夏',
            queryText: '去超市买什么水果',
            currentMsgId: 23,
            topK: 4,
            visibleFullFloors: visible
        });
        assert.ok(
            res.coreFacts.some(f => f.factId === 'fact_legacy_nick' && f.isStandingConvention),
            'legacy untagged standing nickname must auto-pin into coreFacts'
        );
        const prompt = g.buildEpistemicPrompt({ npcId: '林夏', ...res, currentMsgId: 23, maxPromptChars: 3200 });
        assert.ok(prompt.includes('[称呼约定]'), `non-secret standing convention must show [称呼约定]:\n${prompt}`);
        assert.ok(prompt.includes('小夏夏'));
        console.log('[PASS] 2. Legacy untagged standing nickname protected from consolidation & auto-pinned');
    }

    // 3. 群像场景 buildSceneEpistemicPrompt：紧预算 + 多条新核心下，NPC A 私密称呼与亲密关系不外泄
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        await g.ingestEvent({
            event: {
                id: 'ev_priv_a',
                messageId: 3,
                storyTime: '第1天·夜晚',
                location: '卧室',
                participants: ['NPC_A'],
                relationDelta: [{ from: 'NPC_A', to: '__USER__', label: '秘密恋人（私下极其亲昵）' }]
            },
            facts: [{
                id: 'fact_priv_nick_a',
                content: 'NPC_A 与主角约定只有两人独处时叫「亲爱的笨蛋」。',
                isCore: true,
                isSecret: true,
                keywords: ['亲爱的笨蛋']
            }],
            epistemicGrants: [{ npcId: 'NPC_A', factId: 'fact_priv_nick_a', sourceType: 'ACTOR' }]
        });

        for (let i = 1; i <= 6; i++) {
            const floor = 10 + i * 2;
            await g.ingestEvent({
                event: { id: `ev_shared_${floor}`, messageId: floor, storyTime: '第2天·下午', location: '会议室', participants: ['NPC_A', 'NPC_B'] },
                facts: [{
                    id: `fact_shared_${floor}`,
                    content: `第${floor}楼共有核心事件：NPC_A 与 NPC_B 共同签署了第${i}阶段合作协议书并确认分工。`,
                    isCore: true,
                    keywords: ['合作协议']
                }],
                epistemicGrants: [
                    { npcId: 'NPC_A', factId: `fact_shared_${floor}`, sourceType: 'ACTOR' },
                    { npcId: 'NPC_B', factId: `fact_shared_${floor}`, sourceType: 'ACTOR' }
                ]
            });
        }

        const scenePrompt = await g.buildSceneEpistemicPrompt(['NPC_A', 'NPC_B'], 30, '合作协议 会议室', {
            maxPromptChars: 1350,
            userName: '林墨'
        });

        const sharedPart = scenePrompt.split('<private_memory')[0];
        const privA = extractPrivateBlock(scenePrompt, 'NPC_A');
        const privB = extractPrivateBlock(scenePrompt, 'NPC_B');

        assert.ok(!sharedPart.includes('亲爱的笨蛋'), `private nickname must NEVER leak into shared block:\n${scenePrompt}`);
        assert.ok(!sharedPart.includes('秘密恋人'), `private relation must NEVER leak into shared block:\n${scenePrompt}`);
        assert.ok(privA && privA.includes('亲爱的笨蛋'), `NPC_A private_memory must retain standing nickname under tight budget:\n${scenePrompt}`);
        assert.ok(privA.includes('【当前对主角关系】秘密恋人'), `NPC_A private_memory must include protagonist relation:\n${scenePrompt}`);
        assert.equal(privB, null, `bystander NPC_B must NOT receive private_memory:\n${scenePrompt}`);
        console.log('[PASS] 3. Scene prompt isolates private standing nickname & relation inside NPC_A under tight budget');
    }

    // 4. 单人模式 buildEpistemicPrompt 轻量注入关系且遵循 upToFloor（无关系时不输出多余空行）
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        await g.ingestEvent({
            event: {
                id: 'ev_rel_1',
                messageId: 2,
                storyTime: '第1天·上午',
                location: '咖啡馆',
                participants: ['顾言'],
                relationDelta: [{ from: '顾言', to: '__USER__', label: '初识的校友' }]
            },
            facts: [{ id: 'f_rel_1', content: '顾言在咖啡馆借给主角一把伞。', keywords: ['伞'] }],
            epistemicGrants: [{ npcId: '顾言', factId: 'f_rel_1', sourceType: 'ACTOR' }]
        });
        await g.ingestEvent({
            event: {
                id: 'ev_rel_2',
                messageId: 10,
                storyTime: '第3天·夜晚',
                location: '天台',
                participants: ['顾言'],
                relationDelta: [
                    { from: '顾言', to: '__USER__', label: '互生情愫的暧昧对象' },
                    { from: '__USER__', to: '顾言', label: '信赖的搭档' }
                ]
            },
            facts: [{ id: 'f_rel_2', content: '顾言在天台主动牵起主角的手。', keywords: ['天台'] }],
            epistemicGrants: [{ npcId: '顾言', factId: 'f_rel_2', sourceType: 'ACTOR' }]
        });

        const resFloor5 = await g.retrieveContextForNpc({ npcId: '顾言', queryText: '伞', currentMsgId: 5 });
        const promptFloor5 = g.buildEpistemicPrompt({ npcId: '顾言', ...resFloor5, currentMsgId: 5, maxPromptChars: 2400 });
        assert.ok(promptFloor5.includes('【当前对主角关系】初识的校友'), promptFloor5);
        assert.ok(!promptFloor5.includes('暧昧对象'), 'upToFloor=5 must not leak floor-10 relation');

        const resFloor12 = await g.retrieveContextForNpc({ npcId: '顾言', queryText: '天台', currentMsgId: 12 });
        const promptFloor12 = g.buildEpistemicPrompt({ npcId: '顾言', ...resFloor12, currentMsgId: 12, maxPromptChars: 2400 });
        assert.ok(promptFloor12.includes('【当前对主角关系】互生情愫的暧昧对象（对方视其为：信赖的搭档）'), promptFloor12);

        // No relation -> no extra blank lines or relation prefix
        const gNoRel = new LongTermEpistemicGraph(dummyEmbedder);
        await gNoRel.ingestEvent({
            event: { id: 'ev_nr', messageId: 1, participants: ['路人甲'] },
            facts: [{ id: 'f_nr', content: '路人甲在公园散步。', keywords: ['散步'] }],
            epistemicGrants: [{ npcId: '路人甲', factId: 'f_nr', sourceType: 'ACTOR' }]
        });
        const resNr = await gNoRel.retrieveContextForNpc({ npcId: '路人甲', queryText: '散步', currentMsgId: 2 });
        const promptNr = gNoRel.buildEpistemicPrompt({ npcId: '路人甲', ...resNr, currentMsgId: 2, maxPromptChars: 2400 });
        assert.ok(!promptNr.includes('【当前对主角关系】'));
        assert.ok(!promptNr.includes('\n\n'), 'no relation must not introduce double blank lines');
        console.log('[PASS] 4. Single-NPC protagonist relation respects upToFloor and emits zero blank lines when absent');
    }

    // 5. episode_consolidator.js 与 backfill.js 提示词包含称呼原词保留与提取约束
    {
        const consolidatorSrc = fs.readFileSync(path.join(__dirname, '..', 'episode_consolidator.js'), 'utf8');
        assert.ok(
            consolidatorSrc.includes('专属称呼') && consolidatorSrc.includes('原词保留'),
            'episode_consolidator.js CONSOLIDATION_SYSTEM_PROMPT must preserve standing nicknames verbatim'
        );
        assert.ok(
            extractionRules.includes('nicknames/address conventions') && extractionRules.includes('isSecret'),
            'backfill.js extractionRules must include exclusive nicknames/address conventions & isSecret rule'
        );
        console.log('[PASS] 5. episode_consolidator.js & backfill.js prompts include standing nickname preservation/extraction rules');
    }

    console.log('=== verify_nickname_and_standing_retention: ALL PASSED ===');
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
