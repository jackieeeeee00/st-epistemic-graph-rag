import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

console.log('=== Running Narrator Selection & Regression Tests ===');

function extractNarratorBlock(prompt) {
    const m = /<narrator_memory>([\s\S]*?)<\/narrator_memory>/.exec(prompt);
    return m ? m[1] : '';
}

function extractNarratorLines(prompt) {
    const block = extractNarratorBlock(prompt);
    if (!block) return [];
    return block
        .split('\n')
        .map(l => l.trim())
        .filter(l => l.startsWith('- ['));
}

function stripNarratorBlock(prompt) {
    return prompt.replace(/\n?<narrator_memory>[\s\S]*?<\/narrator_memory>/, '');
}

// Test 1: Empty / whitespace / stopword-only / punctuation-only queries MUST emit zero narrator memory
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    g.ensureNpc('乙', '乙');

    await g.ingestEvent({
        event: { id: 'evt_q_1', messageId: 1, timestamp: '第1楼', participants: ['甲', '乙'] },
        facts: [
            { id: 'f_shared', content: '甲和乙在月牙湖畔商议行动计划', entities: ['甲', '乙', '月牙湖'], keywords: ['月牙湖'] },
            {
                id: 'f_bg_stop',
                content: '的在和与月牙湖的传说 in the ancient hall。！？',
                entities: ['月牙湖', '的', 'the', '？！'],
                keywords: ['传说', '的', 'and', '...']
            }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'f_shared', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'f_shared', sourceType: 'WITNESS' }
        ]
    });
    g.setNarratorBackground('f_bg_stop', true);

    const invalidQueries = [
        '',
        '   \t\n  ',
        null,
        undefined,
        '的 了 在 和 与 吗 啊',
        'the and of in is to',
        '？！。，……---'
    ];

    for (const q of invalidQueries) {
        const prompt = await g.buildSceneEpistemicPrompt(['甲', '乙'], 5, q);
        assert.ok(prompt.includes('月牙湖畔商议行动计划'), `Character memory should still render for query=${JSON.stringify(q)}`);
        assert.ok(!prompt.includes('<narrator_memory>'), `Empty/invalid query ${JSON.stringify(q)} must yield zero narrator memory`);
    }

    // Sanity check: valid keyword DOES match
    const validPrompt = await g.buildSceneEpistemicPrompt(['甲', '乙'], 5, '月牙湖');
    assert.ok(validPrompt.includes('<narrator_memory>'), 'Valid keyword should match marked narrator fact');
    assert.ok(validPrompt.includes('月牙湖的传说'), 'Matching narrator fact content should appear');
    console.log('[PASS] Test 1: Empty / no effective keywords yield zero narrator memory');
}

// Test 2: Unmarked legacy save & empty query do NOT construct full-graph dictionary or repeatedly scan all knowledge
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    g.ensureNpc('乙', '乙');
    for (let i = 0; i < 40; i++) {
        g.ensureNpc(`路人${i}`, `路人${i}`, [`别名${i}`]);
    }

    const bulkFacts = [
        { id: 'f_char_shared', content: '甲和乙约定在古钟楼会合', entities: ['甲', '乙', '古钟楼'], keywords: ['古钟楼'] }
    ];
    for (let i = 0; i < 500; i++) {
        bulkFacts.push({
            id: `f_legacy_${i}`,
            content: `旧档背景事件编号${i}发生在雾港码头`,
            entities: [`雾港实体${i}`],
            keywords: [`雾港词条${i}`, '暗黑星辉']
        });
    }

    await g.ingestEvent({
        event: { id: 'evt_legacy', messageId: 1, timestamp: '第1楼', participants: ['甲', '乙'] },
        facts: bulkFacts,
        epistemicGrants: [
            { npcId: '甲', factId: 'f_char_shared', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'f_char_shared', sourceType: 'WITNESS' }
        ]
    });

    const spyIterations = async (fn) => {
        let factsValuesCalls = 0;
        let npcsValuesCalls = 0;
        let edgesValuesCalls = 0;
        const origFactsValues = g.facts.values.bind(g.facts);
        const origNpcsValues = g.npcs.values.bind(g.npcs);
        const origEdgesValues = g.knowledgeEdges.values.bind(g.knowledgeEdges);

        g.facts.values = () => {
            factsValuesCalls++;
            return origFactsValues();
        };
        g.npcs.values = () => {
            npcsValuesCalls++;
            return origNpcsValues();
        };
        g.knowledgeEdges.values = () => {
            edgesValuesCalls++;
            return origEdgesValues();
        };
        try {
            const result = await fn();
            return { result, factsValuesCalls, npcsValuesCalls, edgesValuesCalls };
        } finally {
            g.facts.values = origFactsValues;
            g.npcs.values = origNpcsValues;
            g.knowledgeEdges.values = origEdgesValues;
        }
    };

    // 2a: Legacy save (0 marked facts) with non-empty query -> no full-graph dict, no npcs/edges scan in narrator block, at most 1 facts scan
    const legacyRes = await spyIterations(() => g.buildSceneEpistemicPrompt(['甲', '乙'], 10, '古钟楼 雾港码头'));
    assert.ok(!legacyRes.result.includes('<narrator_memory>'), 'Legacy save with 0 marked facts must emit no narrator memory');
    assert.ok(legacyRes.factsValuesCalls <= 1, `Unmarked legacy save must not repeatedly traverse facts (got ${legacyRes.factsValuesCalls})`);
    assert.equal(legacyRes.edgesValuesCalls, 0, 'Narrator selection must not scan knowledgeEdges');
    // retrieveContextForNpc scans npcs.values once per scene NPC (2 NPCs = 2); narrator block must add 0
    assert.equal(legacyRes.npcsValuesCalls, 2, `Narrator block must not scan this.npcs for full-graph dict (got ${legacyRes.npcsValuesCalls})`);

    // 2b: Empty query EVEN WITH marked facts -> 0 facts scans in narrator section
    g.setNarratorBackground('f_legacy_0', true);
    const emptyQueryRes = await spyIterations(() => g.buildSceneEpistemicPrompt(['甲', '乙'], 10, '   '));
    assert.ok(!emptyQueryRes.result.includes('<narrator_memory>'), 'Empty query must emit zero narrator memory');
    assert.equal(emptyQueryRes.factsValuesCalls, 0, `Empty query must skip scanning facts completely (got ${emptyQueryRes.factsValuesCalls})`);
    assert.equal(emptyQueryRes.npcsValuesCalls, 2, 'Empty query must not scan npcs in narrator block');
    assert.equal(emptyQueryRes.edgesValuesCalls, 0, 'Empty query must not scan knowledgeEdges');

    // 2c: Non-empty query WITH marked facts -> still single facts pass, no npcs scan, no edges scan
    const markedRes = await spyIterations(() => g.buildSceneEpistemicPrompt(['甲', '乙'], 10, '雾港码头'));
    assert.ok(markedRes.result.includes('<narrator_memory>'), 'Marked fact should match valid query');
    assert.equal(markedRes.factsValuesCalls, 1, `Marked query must traverse facts only once (got ${markedRes.factsValuesCalls})`);
    assert.equal(markedRes.npcsValuesCalls, 2, 'Marked query must not build full-graph NPC dictionary');
    assert.equal(markedRes.edgesValuesCalls, 0, 'Marked query must not scan knowledgeEdges');

    console.log('[PASS] Test 2: Unmarked/empty query avoids full-graph dict and repeated scans');
}

// Test 3: Sort by hit strength descending, cap at max 3, skip oversized line & continue, never squeeze character budget
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    g.ensureNpc('乙', '乙');

    await g.ingestEvent({
        event: { id: 'evt_rank_1', messageId: 1, timestamp: '第1楼', participants: ['甲', '乙'] },
        facts: [
            { id: 'f_shared_rank', content: '甲和乙准备进入黑森林古堡调查', entities: ['甲', '乙', '黑森林古堡'], keywords: ['黑森林古堡'] },
            // Deliberately put weaker hits at EARLIER floors to verify hit-strength sorting overrides chronological order
            { id: 'bg_weak_1', content: '黑森林古堡外围常年大雾弥漫', entities: ['黑森林古堡'], keywords: [] },
            { id: 'bg_weak_2', content: '黑森林古堡外墙爬满枯藤', entities: ['黑森林古堡'], keywords: [] }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'f_shared_rank', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'f_shared_rank', sourceType: 'WITNESS' }
        ]
    });

    await g.ingestEvent({
        event: { id: 'evt_rank_2', messageId: 2, timestamp: '第2楼', participants: [] },
        facts: [
            { id: 'bg_mid_3', content: '黑森林古堡三年前发生大火', entities: ['黑森林古堡'], keywords: ['大火'] }
        ]
    });

    await g.ingestEvent({
        event: { id: 'evt_rank_3', messageId: 3, timestamp: '第3楼', participants: [] },
        facts: [
            { id: 'bg_strong_4', content: '黑森林古堡大火烧塌了地下室入口', entities: ['黑森林古堡'], keywords: ['大火', '地下室'] }
        ]
    });

    await g.ingestEvent({
        event: { id: 'evt_rank_4', messageId: 4, timestamp: '第4楼', participants: [] },
        facts: [
            { id: 'bg_top_5', content: '黑森林古堡大火后地下室深处遗落了铜钥匙', entities: ['黑森林古堡'], keywords: ['大火', '地下室', '钥匙'] }
        ]
    });

    for (const id of ['bg_weak_1', 'bg_weak_2', 'bg_mid_3', 'bg_strong_4', 'bg_top_5']) {
        g.setNarratorBackground(id, true);
    }

    // 3a: Top 3 by hit strength
    const rankedPrompt = await g.buildSceneEpistemicPrompt(['甲', '乙'], 10, '黑森林古堡 大火 地下室 钥匙');
    const lines = extractNarratorLines(rankedPrompt);
    assert.equal(lines.length, 3, `Narrator memory must cap at 3 facts (got ${lines.length})`);
    assert.ok(lines[0].includes('遗落了铜钥匙'), `1st line should be strongest hit bg_top_5, got: ${lines[0]}`);
    assert.ok(lines[1].includes('烧塌了地下室入口'), `2nd line should be 2nd strongest hit bg_strong_4, got: ${lines[1]}`);
    assert.ok(lines[2].includes('三年前发生大火'), `3rd line should be 3rd strongest hit bg_mid_3, got: ${lines[2]}`);
    assert.ok(!rankedPrompt.includes('常年大雾弥漫'), 'Weakest fact bg_weak_1 must be excluded');
    assert.ok(!rankedPrompt.includes('外墙爬满枯藤'), 'Weakest fact bg_weak_2 must be excluded');

    // 3b: Oversized top line skipped -> continue to next fitting lines (not break!)
    const gLong = new LongTermEpistemicGraph(null);
    gLong.ensureNpc('甲', '甲');
    gLong.ensureNpc('乙', '乙');

    const longPadding = '详尽的历史考证记录'.repeat(35); // ~315 chars
    await gLong.ingestEvent({
        event: { id: 'evt_long', messageId: 1, timestamp: '第1楼', participants: ['甲', '乙'] },
        facts: [
            { id: 'f_s', content: '甲和乙站在古堡石门前', entities: ['甲', '乙', '古堡'], keywords: ['古堡'] },
            { id: 'bg_huge_1', content: `古堡大火地下室钥匙${longPadding}`, entities: ['古堡'], keywords: ['大火', '地下室', '钥匙'] },
            { id: 'bg_short_2', content: '古堡大火波及地下室', entities: ['古堡'], keywords: ['大火', '地下室'] },
            { id: 'bg_short_3', content: '古堡发生大火', entities: ['古堡'], keywords: ['大火'] },
            { id: 'bg_short_4', content: '古堡建于悬崖', entities: ['古堡'], keywords: [] }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'f_s', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'f_s', sourceType: 'WITNESS' }
        ]
    });

    for (const id of ['bg_huge_1', 'bg_short_2', 'bg_short_3', 'bg_short_4']) {
        gLong.setNarratorBackground(id, true);
    }

    // Budget formula in buildSceneEpistemicPrompt: max(400, maxPromptChars - header - footer - 40).
    // With maxPromptChars = 500, budget is 400. Character shared block takes ~80 chars, leaving ~320 chars:
    // bg_huge_1 line (~360 chars + tags ~55 = 415 > 320) cannot fit, while bg_short_2, bg_short_3, bg_short_4 easily fit!
    const skipPrompt = await gLong.buildSceneEpistemicPrompt(['甲', '乙'], 5, '古堡 大火 地下室 钥匙', { maxPromptChars: 500 });
    const skipLines = extractNarratorLines(skipPrompt);
    assert.ok(!skipPrompt.includes('详尽的历史考证记录'), 'Oversized top narrator line must be skipped when it does not fit remaining budget');
    assert.equal(skipLines.length, 3, `Should continue past oversized line and fill up to 3 shorter facts (got ${skipLines.length})`);
    assert.ok(skipLines[0].includes('古堡大火波及地下室'), 'bg_short_2 should be selected after skipping bg_huge_1');
    assert.ok(skipLines[1].includes('古堡发生大火'), 'bg_short_3 should be selected');
    assert.ok(skipLines[2].includes('古堡建于悬崖'), 'bg_short_4 should be selected');

    // 3c: Narrator facts NEVER squeeze out character shared or private memories
    const gBudget = new LongTermEpistemicGraph(null);
    gBudget.ensureNpc('甲', '甲');
    gBudget.ensureNpc('乙', '乙');

    await gBudget.ingestEvent({
        event: { id: 'evt_budget', messageId: 1, timestamp: '第1楼', participants: ['甲', '乙'] },
        facts: [
            { id: 'fc_shared', content: `甲和乙共同目睹了月牙湖灯塔熄灭并记录下完整坐标${'甲乙共知细节'.repeat(20)}`, entities: ['甲', '乙', '月牙湖'], keywords: ['月牙湖', '灯塔'] },
            { id: 'fc_priv_a', content: `甲私下把月牙湖灯塔备用密钥缝进了外套夹层${'甲私有细节'.repeat(16)}`, entities: ['甲', '月牙湖'], keywords: ['月牙湖', '密钥'] },
            { id: 'fc_priv_b', content: `乙独自听到月牙湖灯塔底层传来金属敲击声${'乙私有细节'.repeat(16)}`, entities: ['乙', '月牙湖'], keywords: ['月牙湖', '敲击声'] },
            { id: 'fb_1', content: '月牙湖灯塔始建于百年前的雾季', entities: ['月牙湖'], keywords: ['灯塔'] },
            { id: 'fb_2', content: '月牙湖灯塔地基埋着旧帝国密文石碑', entities: ['月牙湖'], keywords: ['灯塔', '密文'] }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'fc_shared', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'fc_shared', sourceType: 'WITNESS' },
            { npcId: '甲', factId: 'fc_priv_a', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'fc_priv_b', sourceType: 'ACTOR' }
        ]
    });

    // Tight budget (body budget = 400): fc_shared (~190) + fc_priv_a (~175) = ~365, leaving ~35 chars (< narrator tag overhead)
    const baselineTight = await gBudget.buildSceneEpistemicPrompt(['甲', '乙'], 5, '月牙湖 灯塔 密钥 敲击声', { maxPromptChars: 550 });
    const baselineRoomy = await gBudget.buildSceneEpistemicPrompt(['甲', '乙'], 5, '月牙湖 灯塔 密钥 敲击声', { maxPromptChars: 1200 });
    gBudget.setNarratorBackground('fb_1', true);
    gBudget.setNarratorBackground('fb_2', true);
    const withNarratorTight = await gBudget.buildSceneEpistemicPrompt(['甲', '乙'], 5, '月牙湖 灯塔 密钥 敲击声', { maxPromptChars: 550 });
    const withNarratorRoomy = await gBudget.buildSceneEpistemicPrompt(['甲', '乙'], 5, '月牙湖 灯塔 密钥 敲击声', { maxPromptChars: 1200 });

    assert.equal(
        withNarratorTight,
        baselineTight,
        'When remaining budget cannot fit narrator block, prompt must stay identical with zero character memories squeezed out'
    );
    assert.ok(!withNarratorTight.includes('<narrator_memory>'), 'Tight budget must omit narrator block rather than squeezing characters');

    assert.equal(
        stripNarratorBlock(withNarratorRoomy),
        baselineRoomy,
        'When narrator block fits in remaining budget, all character shared/private blocks must remain byte-for-byte identical'
    );
    assert.ok(withNarratorRoomy.includes('<narrator_memory>'), 'Roomy budget should include narrator block in remaining budget');

    console.log('[PASS] Test 3: Hit-strength ranking, max 3 cap, long-line skip continue, and character budget protection');
}

// Test 4: supersededBy checks superseding fact messageId <= currentMsgId
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    g.ensureNpc('乙', '乙');

    await g.ingestEvent({
        event: { id: 'evt_sup_1', messageId: 1, timestamp: '第1楼', participants: ['甲', '乙'] },
        facts: [
            { id: 'f_s_sup', content: '甲和乙讨论月牙湖铁桥通行情况', entities: ['甲', '乙', '月牙湖'], keywords: ['月牙湖', '铁桥'] },
            { id: 'f_bridge_v1', content: '月牙湖铁桥在一楼时完好无损', entities: ['月牙湖', '铁桥'], keywords: ['月牙湖', '铁桥'], messageId: 1 }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'f_s_sup', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'f_s_sup', sourceType: 'WITNESS' }
        ]
    });

    // Floor 6 supersedes Floor 1
    await g.ingestEvent({
        event: { id: 'evt_sup_2', messageId: 6, timestamp: '第6楼', participants: [] },
        facts: [
            {
                id: 'f_bridge_v2',
                content: '月牙湖铁桥在六楼出现严重裂缝',
                entities: ['月牙湖', '铁桥'],
                keywords: ['月牙湖', '铁桥'],
                messageId: 6,
                supersedesFactId: 'f_bridge_v1'
            }
        ]
    });

    // Floor 12 supersedes Floor 6
    await g.ingestEvent({
        event: { id: 'evt_sup_3', messageId: 12, timestamp: '第12楼', participants: [] },
        facts: [
            {
                id: 'f_bridge_v3',
                content: '月牙湖铁桥在十二楼彻底坍塌',
                entities: ['月牙湖', '铁桥'],
                keywords: ['月牙湖', '铁桥'],
                messageId: 12,
                supersedesFactId: 'f_bridge_v2'
            }
        ]
    });

    g.setNarratorBackground('f_bridge_v1', true);
    g.setNarratorBackground('f_bridge_v2', true);

    // At currentMsgId = 4 (< 6): f_bridge_v1 MUST still be active (superseding fact is at floor 6 > 4)
    const pAt4 = await g.buildSceneEpistemicPrompt(['甲', '乙'], 4, '月牙湖 铁桥');
    assert.ok(pAt4.includes('一楼时完好无损'), 'At floor 4, f_bridge_v1 must remain active because superseding fact is at floor 6');
    assert.ok(!pAt4.includes('六楼出现严重裂缝'), 'At floor 4, future floor 6 fact must not appear');

    // At currentMsgId = 6 (=== 6): f_bridge_v1 IS superseded (floor 6 <= 6), f_bridge_v2 IS active (superseding fact at floor 12 > 6)
    const pAt6 = await g.buildSceneEpistemicPrompt(['甲', '乙'], 6, '月牙湖 铁桥');
    assert.ok(!pAt6.includes('一楼时完好无损'), 'At floor 6, f_bridge_v1 must be superseded by floor 6 fact');
    assert.ok(pAt6.includes('六楼出现严重裂缝'), 'At floor 6, f_bridge_v2 must remain active because its superseder is at floor 12');

    // At currentMsgId = 12 (=== 12): both f_bridge_v1 and f_bridge_v2 are superseded (f_bridge_v3 not marked)
    const pAt12 = await g.buildSceneEpistemicPrompt(['甲', '乙'], 12, '月牙湖 铁桥');
    assert.ok(!pAt12.includes('一楼时完好无损'), 'At floor 12, f_bridge_v1 must be superseded');
    assert.ok(!pAt12.includes('六楼出现严重裂缝'), 'At floor 12, f_bridge_v2 must be superseded by floor 12 fact');
    assert.ok(!pAt12.includes('<narrator_memory>'), 'At floor 12, no active marked narrator fact remains');

    console.log('[PASS] Test 4: supersededBy checks superseding fact messageId <= currentMsgId (including multi-hop)');
}

// Test 5: ingestEvent blocks raw model facts from auto-enabling narratorBackground; only manual API or deserialize can enable/restore
{
    const g = new LongTermEpistemicGraph(null);
    g.ensureNpc('甲', '甲');
    g.ensureNpc('乙', '乙');

    await g.ingestEvent({
        event: { id: 'evt_llm', messageId: 1, timestamp: '第1楼', participants: ['甲', '乙'] },
        facts: [
            { id: 'f_s_llm', content: '甲和乙在图书馆查阅古籍', entities: ['甲', '乙', '图书馆'], keywords: ['图书馆'] },
            {
                id: 'f_llm_attempt',
                content: '图书馆禁书区藏有失传星图',
                entities: ['图书馆', '星图'],
                keywords: ['图书馆', '星图'],
                narratorBackground: true // Simulated raw LLM payload trying to self-enable narrator background
            }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'f_s_llm', sourceType: 'ACTOR' },
            { npcId: '乙', factId: 'f_s_llm', sourceType: 'WITNESS' }
        ]
    });

    // Must be forced to false on ingestEvent
    assert.equal(g.facts.get('f_llm_attempt').narratorBackground, false, 'ingestEvent must NOT auto-enable narratorBackground from raw facts');
    const candBefore = g.listNarratorCandidates().find(c => c.id === 'f_llm_attempt');
    assert.equal(candBefore?.enabled, false, 'Candidate must remain disabled after ingestEvent');

    const promptBeforeManual = await g.buildSceneEpistemicPrompt(['甲', '乙'], 5, '图书馆 星图');
    assert.ok(!promptBeforeManual.includes('<narrator_memory>'), 'Unapproved LLM fact must NOT appear in narrator memory');

    // Manual API enables it
    assert.equal(g.setNarratorBackground('f_llm_attempt', true), true);
    const promptAfterManual = await g.buildSceneEpistemicPrompt(['甲', '乙'], 5, '图书馆 星图');
    assert.ok(promptAfterManual.includes('<narrator_memory>'), 'Manually enabled fact must appear in narrator memory');
    assert.ok(promptAfterManual.includes('失传星图'), 'Manually enabled fact content must appear');

    // Persistence roundtrip (serialize -> deserialize) restores it
    const saved = g.serialize();
    const gRestored = new LongTermEpistemicGraph(null);
    gRestored.deserialize(saved);
    assert.equal(gRestored.facts.get('f_llm_attempt').narratorBackground, true, 'deserialize must restore persisted narratorBackground=true');
    const promptRestored = await gRestored.buildSceneEpistemicPrompt(['甲', '乙'], 5, '图书馆 星图');
    assert.ok(promptRestored.includes('<narrator_memory>'), 'Persisted narrator fact must appear after deserialize');
    assert.ok(promptRestored.includes('失传星图'), 'Persisted narrator fact content must appear after deserialize');

    console.log('[PASS] Test 5: ingestEvent blocks raw narratorBackground auto-enable; manual API and deserialize restore work');
}

console.log('[PASS] verify_narrator_selection: All regression tests passed!');
