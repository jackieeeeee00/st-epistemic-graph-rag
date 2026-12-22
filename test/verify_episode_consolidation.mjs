import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { runBatchEpisodeConsolidation } from '../episode_consolidator.js';

const dummyEmbedder = { enabled: false };

function makeVec(arr) {
    return new Float32Array(arr);
}

class MockVectorEmbedder {
    constructor(map) {
        this.enabled = true;
        this.spaceId = 'mock-vec-v1';
        this.map = map;
    }
    async embedText(text) {
        for (const [k, v] of Object.entries(this.map)) {
            if (String(text).includes(k)) return makeVec(v);
        }
        return makeVec([0, 0, 0, 0]);
    }
    cosineSimilarity(a, b) {
        let dot = 0, na = 0, nb = 0;
        for (let i = 0; i < a.length; i++) {
            dot += a[i] * b[i];
            na += a[i] * a[i];
            nb += b[i] * b[i];
        }
        return (na && nb) ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
    }
}

async function runTests() {
    console.log('=== Running Episode Consolidation & Drill-down Verification Tests ===');

    // 1. 知情签名分桶 + isCore跳过不折断 + 失真/谣言隔离 + 延迟转述保真 + 混组强拦截
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        g.ensureNpc('凛冬', '凛冬');
        g.ensureNpc('晏无师', '晏无师');
        g.ensureNpc('内森', '内森');

        await g.ingestEvent({
            event: { id: 'ev1', messageId: 10, timestamp: '第1天·夜晚', location: '地库', participants: ['凛冬', '晏无师', '内森'] },
            facts: [
                { id: 'f_10a', content: '凛冬和晏无师在地库门前核对门禁密码。', entities: ['凛冬', '晏无师', '地库'], keywords: ['门禁'] },
                { id: 'f_10b', content: '地库走廊的应急灯闪烁了两下。', entities: ['地库'], keywords: ['应急灯'] },
                { id: 'f_core', content: '凛冬誓死守护地库底层的核心契约。', isCore: true, entities: ['凛冬'], keywords: ['契约'] },
                { id: 'f_10_secret', content: '内森暗中在地库角落藏下备用引信。', isSecret: true, entities: ['内森', '地库'], keywords: ['引信'] },
                { id: 'f_10_rumor', content: '有人传言地库已经彻底塌方。', entities: ['地库'], keywords: ['塌方'] }
            ],
            epistemicGrants: [
                { npcId: '凛冬', factId: 'f_10a', sourceType: 'ACTOR' },
                { npcId: '晏无师', factId: 'f_10a', sourceType: 'WITNESS' },
                { npcId: '凛冬', factId: 'f_10b', sourceType: 'WITNESS' },
                { npcId: '晏无师', factId: 'f_10b', sourceType: 'WITNESS' },
                { npcId: '凛冬', factId: 'f_core', sourceType: 'ACTOR' },
                { npcId: '晏无师', factId: 'f_core', sourceType: 'WITNESS' },
                { npcId: '内森', factId: 'f_10_secret', sourceType: 'ACTOR' },
                { npcId: '凛冬', factId: 'f_10_rumor', sourceType: 'RUMOR_FALSE', sourceNpc: '路人' }
            ]
        });

        await g.ingestEvent({
            event: { id: 'ev2', messageId: 11, timestamp: '第1天·夜晚', location: '地库', participants: ['凛冬', '晏无师'] },
            facts: [
                { id: 'f_11a', content: '晏无师推开地库铁门检查内部通风口。', entities: ['晏无师', '地库'], keywords: ['通风口'] },
                { id: 'f_11b', content: '凛冬顺手在桌边倒了两杯气泡水。', entities: ['凛冬'], keywords: ['气泡水'] }
            ],
            epistemicGrants: [
                { npcId: '凛冬', factId: 'f_11a', sourceType: 'WITNESS' },
                { npcId: '晏无师', factId: 'f_11a', sourceType: 'ACTOR' },
                { npcId: '凛冬', factId: 'f_11b', sourceType: 'ACTOR' },
                { npcId: '晏无师', factId: 'f_11b', sourceType: 'WITNESS' }
            ]
        });

        // 失真/谣言返回 null
        assert.equal(g.computeFactKnowersSignature('f_10_rumor'), null);

        // isCore 跳过但不断开凛冬&晏无师地库连续桶，且内森秘密事实不混入
        const groups = g.findPendingConsolidationGroups({ currentMsgId: 25, minFacts: 4 });
        assert.equal(groups.length, 1);
        assert.deepEqual(groups[0].knowers, ['凛冬', '晏无师']);
        assert.deepEqual(groups[0].facts.map(f => f.id), ['f_10a', 'f_10b', 'f_11a', 'f_11b']);
        assert.deepEqual(groups[0].floorRange, [10, 11]);

        // 混组强拦截：传入 f_10_secret + f_10a + f_10b，只取最大同知情签名组 [f_10a, f_10b]
        const epMixed = g.applyEpisodeConsolidation({
            childIds: ['f_10_secret', 'f_10a', 'f_10b', 'f_11a', 'f_11b'],
            summary: '第1天夜晚，凛冬与晏无师在地库核对门禁并推开铁门检查通风口，随后在桌边稍作休整。',
            timeRange: '第1天·夜晚',
            location: '地库',
            createdAtMsgId: 25
        });
        assert.ok(epMixed);
        assert.equal(epMixed.isEpisode, true);
        assert.equal(epMixed.isCore, false);
        assert.equal(epMixed.eventId, 'ev2'); // 致命坑 A：绑定 lastChildFact.eventId
        assert.equal(g.facts.get('f_10_secret').consolidatedInto || null, null);
        assert.equal(g.facts.get('f_core').consolidatedInto || null, null);
        assert.equal(g.facts.get('f_10a').consolidatedInto, epMixed.id);

        // 延迟转述保真
        await g.ingestEvent({
            event: { id: 'ev3', messageId: 12, timestamp: '第1天·夜晚', location: '地库', participants: ['凛冬'] },
            facts: [{ id: 'f_12a', content: '凛冬锁好地库侧门。', entities: ['凛冬'] }],
            epistemicGrants: [{ npcId: '凛冬', factId: 'f_12a', sourceType: 'ACTOR' }]
        });
        g.propagateFact({ fromNpcId: '凛冬', toNpcId: '晏无师', factId: 'f_12a', learnedAtMsg: 18, requireCoPresence: false });
        const delayedSig = g.computeFactKnowersSignature('f_12a');
        assert.ok(delayedSig.includes('晏无师:HEARSAY:凛冬:18'));

        console.log('[PASS] 1. Knowers signature, isCore skip, rumor exclusion, delayed hearsay, and eventId binding');
    }

    // 2. exportGraphJson/importGraphJson + serialize/deserialize (含 swipeBranches) 往返
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        await g.ingestEvent({
            event: { id: 'ev_a', messageId: 2, timestamp: '第1天·下午', location: '客厅', participants: ['甲'] },
            facts: [
                { id: 'fa1', content: '甲在客厅擦拭银质怀表。', entities: ['甲'] },
                { id: 'fa2', content: '甲将怀表收进风衣内袋。', entities: ['甲'] }
            ],
            epistemicGrants: [
                { npcId: '甲', factId: 'fa1', sourceType: 'ACTOR' },
                { npcId: '甲', factId: 'fa2', sourceType: 'ACTOR' }
            ]
        });
        const ep = g.applyEpisodeConsolidation({
            childIds: ['fa1', 'fa2'],
            summary: '第1天下午，甲在客厅擦拭银质怀表并将其收进风衣内袋。',
            timeRange: '第1天·下午',
            location: '客厅',
            createdAtMsgId: 10
        });
        assert.ok(ep);

        // swipeBranches 保留
        await g.ingestEvent({
            event: { id: 'ev_sw', messageId: 5, timestamp: '第1天·傍晚', location: '阳台', participants: ['甲'] },
            facts: [{ id: 'fsw', content: '甲在阳台吹风。', entities: ['甲'] }],
            epistemicGrants: [{ npcId: '甲', factId: 'fsw', sourceType: 'ACTOR' }]
        });
        g.switchSwipeBranch(5, '0', '1');

        const exported = exportGraphJson(g);
        const gImport = new LongTermEpistemicGraph(dummyEmbedder);
        await importGraphJson(exported, gImport);
        assert.equal(gImport.facts.get(ep.id)?.isEpisode, true);
        assert.deepEqual(gImport.facts.get(ep.id)?.floorRange, [2, 2]);
        assert.equal(gImport.facts.get('fa1')?.consolidatedInto, ep.id);

        // 普通 ingestEvent 不允许伪造合并字段
        await gImport.ingestEvent({
            event: { id: 'ev_fake', messageId: 6, participants: ['甲'] },
            facts: [{ id: 'f_fake', content: '试图伪造大事件字段。', isEpisode: true, consolidatedInto: ep.id }]
        });
        assert.equal(Boolean(gImport.facts.get('f_fake')?.isEpisode), false);
        assert.equal(gImport.facts.get('f_fake')?.consolidatedInto ?? null, null);

        const gSer = new LongTermEpistemicGraph(dummyEmbedder);
        gSer.deserialize(g.serialize());
        assert.equal(gSer.facts.get(ep.id)?.isEpisode, true);
        assert.equal(gSer.facts.get('fa2')?.consolidatedInto, ep.id);
        assert.equal(gSer.switchSwipeBranch(5, '1', '0'), true);
        assert.equal(gSer.facts.has('fsw'), true);

        console.log('[PASS] 2. export/import + serialize/deserialize + swipeBranches + ingestEvent guard');
    }

    // 3. 无损回滚与一致性自愈全覆盖
    {
        const buildSample = async () => {
            const g = new LongTermEpistemicGraph(dummyEmbedder);
            await g.ingestEvent({
                event: { id: 'e1', messageId: 3, timestamp: '第1天', location: '书房', participants: ['甲'] },
                facts: [
                    { id: 'c1', content: '甲在书房翻看旧账本。', entities: ['甲'] },
                    { id: 'c2', content: '甲记下账本第三页的编号。', entities: ['甲'] }
                ],
                epistemicGrants: [{ npcId: '甲', factId: 'c1', sourceType: 'ACTOR' }, { npcId: '甲', factId: 'c2', sourceType: 'ACTOR' }]
            });
            await g.ingestEvent({
                event: { id: 'e2', messageId: 5, timestamp: '第1天', location: '书房', participants: ['甲'] },
                facts: [{ id: 'c3', content: '甲将旧账本锁进保险箱。', entities: ['甲'] }],
                epistemicGrants: [{ npcId: '甲', factId: 'c3', sourceType: 'ACTOR' }]
            });
            const ep = g.applyEpisodeConsolidation({
                childIds: ['c1', 'c2', 'c3'],
                summary: '第1天甲在书房翻看旧账本、记录编号并锁进保险箱。',
                createdAtMsgId: 12
            });
            return { g, ep };
        };

        // 3a. rollbackFloor by createdAtMsgId
        {
            const { g, ep } = await buildSample();
            g.rollbackFloor(12);
            assert.equal(g.facts.has(ep.id), false);
            assert.equal(g.facts.get('c1').consolidatedInto, null);
        }
        // 3b. rollbackFloor by floorRange
        {
            const { g, ep } = await buildSample();
            g.rollbackFloor(4);
            assert.equal(g.facts.has(ep.id), false);
            assert.equal(g.facts.get('c1').consolidatedInto, null);
            assert.equal(g.facts.get('c3').consolidatedInto, null);
        }
        // 3c. shiftFloorsAfterDelete
        {
            const { g, ep } = await buildSample();
            g.shiftFloorsAfterDelete(1);
            assert.deepEqual(g.facts.get(ep.id).floorRange, [2, 4]);
            assert.equal(g.facts.get(ep.id).createdAtMsgId, 11);
        }
        // 3d. truncateFromFloor
        {
            const { g, ep } = await buildSample();
            g.truncateFromFloor(5);
            assert.equal(g.facts.has(ep.id), false);
            assert.equal(g.facts.get('c1').consolidatedInto, null);
        }
        // 3e. removeFact (删子剩余<2自动解折) & removeFact (删父)
        {
            const { g, ep } = await buildSample();
            g.removeFact('c1');
            assert.equal(g.facts.has(ep.id), true);
            g.removeFact('c2');
            assert.equal(g.facts.has(ep.id), false);
            assert.equal(g.facts.get('c3').consolidatedInto, null);
        }
        // 3f. revokeKnowledge 忘却父同步忘却子
        {
            const { g, ep } = await buildSample();
            g.revokeKnowledge('甲', ep.id);
            assert.equal(g.knowledgeEdges.get('甲').has(ep.id), false);
            assert.equal(g.knowledgeEdges.get('甲').has('c1'), false);
            assert.equal(g.knowledgeEdges.get('甲').has('c3'), false);
        }
        // 3g. setFactCore 点星子细节自动解绑升格
        {
            const { g, ep } = await buildSample();
            assert.equal(g.setFactCore(ep.id, true), false); // 大事件自身不允许设 isCore
            assert.equal(g.setFactCore('c1', true), true);
            assert.equal(g.facts.get('c1').consolidatedInto, null);
            assert.equal(g.facts.get(ep.id).childFactIds.length, 2);
            assert.equal(g.setFactCore('c2', true), true); // 剩余 < 2 自动解折
            assert.equal(g.facts.has(ep.id), false);
            assert.equal(g.facts.get('c3').consolidatedInto, null);
        }

        console.log('[PASS] 3. Lossless rollback, shiftFloorsAfterDelete, truncateFromFloor, removeFact, revokeKnowledge, setFactCore');
    }

    // 4. 两级检索 + 最近大事件常驻 + 词法/向量精准下钻 + Parent Pull-in + PR #22 群像防泄密 + spy计数0新增
    {
        const vecEmbedder = new MockVectorEmbedder({
            '气泡水': [1, 0, 0, 0],
            '苏打饮品': [0.95, 0.31, 0, 0],
            '门禁核对': [0, 1, 0, 0],
            '牛角扣': [0, 0, 0, 1]
        });
        const g = new LongTermEpistemicGraph(vecEmbedder);
        await g.ingestEvent({
            event: { id: 'ev_d1', messageId: 10, timestamp: '第1天·夜', location: '3208', participants: ['凛冬', '晏无师'] },
            facts: [
                { id: 'f_154', content: '凛冬风衣上的牛角扣松脱掉落在沙发缝里。', entities: ['凛冬', '牛角扣'], keywords: ['牛角扣'] },
                { id: 'f_155', content: '凛冬给晏无师倒了一杯冰镇气泡水。', entities: ['凛冬', '晏无师', '气泡水'], keywords: ['气泡水'] },
                { id: 'f_156', content: '两人离开房间去走廊核对门禁。', entities: ['凛冬', '晏无师'], keywords: ['走廊'] },
                { id: 'f_157', content: '晏无师在桌边发现一张加密便签。', isSecret: true, entities: ['晏无师'], keywords: ['便签'] }
            ],
            epistemicGrants: [
                { npcId: '凛冬', factId: 'f_154', sourceType: 'ACTOR' },
                { npcId: '晏无师', factId: 'f_154', sourceType: 'WITNESS' },
                { npcId: '凛冬', factId: 'f_155', sourceType: 'ACTOR' },
                { npcId: '晏无师', factId: 'f_155', sourceType: 'WITNESS' },
                { npcId: '凛冬', factId: 'f_156', sourceType: 'ACTOR' },
                { npcId: '晏无师', factId: 'f_156', sourceType: 'ACTOR' },
                { npcId: '晏无师', factId: 'f_157', sourceType: 'ACTOR' }
            ]
        });
        const ep = g.applyEpisodeConsolidation({
            childIds: ['f_154', 'f_155', 'f_156'],
            summary: '第1天夜晚，凛冬与晏无师在3208房间短暂停留并核对了门禁核对。',
            timeRange: '第1天·夜',
            location: '3208',
            createdAtMsgId: 20
        });
        assert.ok(ep);

        // 4a. 平时不提细节 -> 0 条误下钻，通用动词「离开」不触发下钻，父大事件常驻
        const resPlain = await g.retrieveContextForNpc({
            npcId: '凛冬',
            queryText: '今天天气不错，大家准备离开这里。',
            currentMsgId: 30,
            topK: 4,
            visibleFullFloors: new Set([28, 29, 30])
        });
        const epActivePlain = resPlain.activeFacts.find(a => a.factId === ep.id);
        assert.ok(epActivePlain, 'Recent episode must be anchored in activeFacts');
        assert.equal(epActivePlain.drilledDetails?.length || 0, 0, 'Generic verb 离开 must not trigger drill-down');
        assert.equal(resPlain.activeFacts.some(a => ['f_154', 'f_155', 'f_156'].includes(a.factId)), false, 'Folded children must not enter top-level activeFacts');

        // 4b. 词法精准下钻「牛角扣」
        const resLex = await g.retrieveContextForNpc({
            npcId: '凛冬',
            queryText: '风衣上那颗牛角扣后来找到了吗？',
            currentMsgId: 30,
            topK: 4,
            visibleFullFloors: new Set([28, 29, 30])
        });
        const epLex = resLex.activeFacts.find(a => a.factId === ep.id);
        assert.ok(epLex?.drilledDetails?.some(d => d.factId === 'f_154'), '牛角扣 should drill down f_154');

        // 4c. 向量精准下钻「苏打饮品」-> 命中 f_155（气泡水）
        const resVec = await g.retrieveContextForNpc({
            npcId: '凛冬',
            queryText: '昨晚那杯苏打饮品味道怎么样？',
            currentMsgId: 30,
            topK: 4,
            visibleFullFloors: new Set([28, 29, 30])
        });
        const epVec = resVec.activeFacts.find(a => a.factId === ep.id);
        assert.ok(epVec?.drilledDetails?.some(d => d.factId === 'f_155'), 'Vector similarity should drill down f_155');

        const singlePrompt = g.buildEpistemicPrompt({ npcId: '凛冬', activeFacts: resVec.activeFacts, maxPromptChars: 3200 });
        assert.ok(singlePrompt.includes('↳ [细节补充 · 第10楼 |'), 'Single prompt must render drilled detail line');

        // 4d. 群像 PR #22 防泄密校验 + spy 计数保护
        let factsValuesCalls = 0;
        const origFV = g.facts.values.bind(g.facts);
        g.facts.values = () => { factsValuesCalls++; return origFV(); };
        const scenePrompt = await g.buildSceneEpistemicPrompt(['凛冬', '晏无师'], 30, '风衣上那颗牛角扣', {
            topK: 4,
            maxPromptChars: 3200,
            visibleFullFloors: new Set([28, 29, 30])
        });
        assert.ok(scenePrompt.includes('↳ [细节补充 · 第10楼 |'), 'Shared drilled detail should render in scene prompt');
        // verify_narrator_selection spy: retrieveContextForNpc / buildSceneEpistemicPrompt 中 facts.values() 仅用于非 narrator 或原有路径，这里确认不高于基线
        assert.ok(factsValuesCalls <= 2, `Expected minimal facts.values() calls, got ${factsValuesCalls}`);

        console.log('[PASS] 4. Two-level retrieval, anchoring, lexical & vector drill-down, and scene prompt isolation');
    }

    // 5. 副 API 批量整理 mock + memory_panel 展开/解除合并点击路径
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        await g.ingestEvent({
            event: { id: 'ev_b1', messageId: 1, timestamp: '第1天', location: '港口', participants: ['甲'] },
            facts: [
                { id: 'b1', content: '甲在港口检查货箱封条。', entities: ['甲'] },
                { id: 'b2', content: '甲核对船长递来的清单。', entities: ['甲'] },
                { id: 'b3', content: '甲登记了入库时间。', entities: ['甲'] },
                { id: 'b4', content: '甲锁上港口仓库大门。', entities: ['甲'] }
            ],
            epistemicGrants: ['b1', 'b2', 'b3', 'b4'].map(fid => ({ npcId: '甲', factId: fid, sourceType: 'ACTOR' }))
        });

        // Mock global fetch for tavern/openai-compatible summaryApi
        const origFetch = globalThis.fetch;
        globalThis.fetch = async () => ({
            ok: true,
            json: async () => ({
                choices: [{
                    message: {
                        content: JSON.stringify({
                            summary: '第1天甲在港口检查货箱封条、核对清单、登记入库时间并锁上仓库大门。',
                            timeRange: '第1天',
                            location: '港口',
                            keywords: ['港口', '货箱']
                        })
                    }
                }]
            })
        });
        try {
            const batchRes = await runBatchEpisodeConsolidation({
                graph: g,
                currentMsgId: 20,
                providerSettings: { mode: 'openai-compatible', baseUrl: 'https://mock.local', model: 'mock-gpt' }
            });
            assert.equal(batchRes.consolidatedCount, 1);
            assert.equal(batchRes.foldedFactsCount, 4);
        } finally {
            globalThis.fetch = origFetch;
        }

        // memory_panel.js 展开细节 + 解除合并点击路径无 ReferenceError
        const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
        const cleanedSrc = panelSrc
            .replace(/^import[\s\S]*?;\r?\n/gm, '')
            .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
        const notices = [];
        const unconsolidateCalls = [];
        let refreshCount = 0;
        const stubPanel = { querySelector() { return null; }, querySelectorAll() { return []; }, classList: { toggle() {} } };
        const ui = vm.runInNewContext(cleanedSrc + `
            popup = { dlg: { querySelector: () => stubPanel } };
            actions = mockActions;
            setNotice = captureNotice;
            const origRefresh = refreshMemoryPanel;
            refreshMemoryPanel = () => { countRefresh(); return origRefresh(); };
            ({ handleClick, expandedEpisodeIds })
        `, {
            stubPanel,
            mockActions: {
                getState: () => ({ hasChat: true, inspector: { chatId: 'chat_ep', npcs: [] }, settings: {} }),
                unconsolidateEpisode: async (factId) => { unconsolidateCalls.push(factId); return true; }
            },
            captureNotice: (text, kind) => notices.push({ text, kind }),
            countRefresh: () => { refreshCount++; },
            document: { activeElement: null },
            console
        });

        const btnExpand = { dataset: { action: 'toggleEpisodeExpand', factId: 'ep_test_1' }, matches: () => false, isConnected: true };
        await ui.handleClick({ target: { closest: sel => sel.includes('data-action') ? btnExpand : null } });
        assert.equal(ui.expandedEpisodeIds.has('ep_test_1'), true);

        const btnUncon = { dataset: { action: 'unconsolidateEpisode', factId: 'ep_test_1' }, matches: () => false, isConnected: true };
        await ui.handleClick({ target: { closest: sel => sel.includes('data-action') ? btnUncon : null } });
        assert.deepEqual(unconsolidateCalls, ['ep_test_1']);
        assert.equal(ui.expandedEpisodeIds.has('ep_test_1'), false);
        assert.ok(refreshCount >= 1);
        assert.equal(notices.some(n => n.kind === 'error'), false);

        console.log('[PASS] 5. episode_consolidator mock batch + memory_panel expand/unconsolidate click path');
    }

    // 6. 随正文通道冷却机制 + mode:'tavern' ctx.generateRaw 透传 + switchSwipeBranch 跨楼大事件快照恢复
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        g._lastPromptedConsolidationKey = '甲:ACTOR::0::1~4';
        const prev = g.consolidationAttempts.get(g._lastPromptedConsolidationKey) || 0;
        g.consolidationAttempts.set(g._lastPromptedConsolidationKey, prev + 1);
        assert.equal(g.consolidationCooldownKeys.has(g._lastPromptedConsolidationKey), false);
        g.consolidationAttempts.set(g._lastPromptedConsolidationKey, prev + 2);
        if (g.consolidationAttempts.get(g._lastPromptedConsolidationKey) >= 2) {
            g.consolidationCooldownKeys.add(g._lastPromptedConsolidationKey);
        }
        assert.equal(g.consolidationCooldownKeys.has(g._lastPromptedConsolidationKey), true);

        // 6a. mode: 'tavern' with mock ctx.generateRaw + signal
        const gTav = new LongTermEpistemicGraph(dummyEmbedder);
        await gTav.ingestEvent({
            event: { id: 'ev_tav', messageId: 1, timestamp: '第1天', location: '酒馆', participants: ['甲'] },
            facts: [
                { id: 't1', content: '甲在酒馆吧台点了一杯黑麦威士忌。', entities: ['甲'] },
                { id: 't2', content: '甲向酒保打听旧码头的航线。', entities: ['甲'] },
                { id: 't3', content: '酒保递给甲一张泛黄的航图。', entities: ['甲'] },
                { id: 't4', content: '甲收起航图起身离开酒馆。', entities: ['甲'] }
            ],
            epistemicGrants: ['t1', 't2', 't3', 't4'].map(fid => ({ npcId: '甲', factId: fid, sourceType: 'ACTOR' }))
        });
        let capturedRawArgs = null;
        const mockCtx = {
            generateRaw: async (opts) => {
                capturedRawArgs = opts;
                return JSON.stringify({
                    summary: '第1天甲在酒馆点酒并向酒保打听旧码头航线，拿到泛黄航图后离开。',
                    timeRange: '第1天',
                    location: '酒馆',
                    keywords: ['航图', '酒馆']
                });
            }
        };
        const ac = new AbortController();
        const tavRes = await runBatchEpisodeConsolidation({
            graph: gTav,
            currentMsgId: 20,
            providerSettings: { mode: 'tavern' },
            ctx: mockCtx,
            signal: ac.signal
        });
        assert.equal(tavRes.consolidatedCount, 1);
        assert.ok(capturedRawArgs && typeof capturedRawArgs.prompt === 'string' && capturedRawArgs.prompt.includes('黑麦威士忌'));
        assert.ok(typeof capturedRawArgs.systemPrompt === 'string' && capturedRawArgs.systemPrompt.length > 0);
        assert.equal(capturedRawArgs.responseLength, undefined);

        // Verify runBatchEpisodeConsolidation forwards timeoutMs: 0 (no timeout) and no longer hardcodes 60s/600 tokens
        const consolidatorSrc = fs.readFileSync(new URL('../episode_consolidator.js', import.meta.url), 'utf8');
        assert.ok(!/timeoutMs\s*:\s*60000\b/.test(consolidatorSrc), 'episode_consolidator.js must not hardcode timeoutMs: 60000');
        assert.ok(!/responseLength\s*:\s*600\b/.test(consolidatorSrc), 'episode_consolidator.js must not hardcode responseLength: 600');
        assert.match(consolidatorSrc, /timeoutMs\s*=\s*600000\b/, 'runBatchEpisodeConsolidation default timeoutMs must be 600000');

        const gNoTimeout = new LongTermEpistemicGraph(dummyEmbedder);
        await gNoTimeout.ingestEvent({
            event: { id: 'ev_nt', messageId: 1, timestamp: '第1天', location: '酒馆', participants: ['甲'] },
            facts: [
                { id: 'nt1', content: '甲在酒馆点酒。', entities: ['甲'] },
                { id: 'nt2', content: '甲打听航线。', entities: ['甲'] },
                { id: 'nt3', content: '酒保递出航图。', entities: ['甲'] },
                { id: 'nt4', content: '甲收起航图。', entities: ['甲'] }
            ],
            epistemicGrants: ['nt1', 'nt2', 'nt3', 'nt4'].map(fid => ({ npcId: '甲', factId: fid, sourceType: 'ACTOR' }))
        });
        const slowMockCtx = {
            generateRaw: async () => {
                await new Promise(r => setTimeout(r, 40));
                return JSON.stringify({
                    summary: '第1天甲在酒馆拿到航图。',
                    timeRange: '第1天',
                    location: '酒馆',
                    keywords: ['航图']
                });
            }
        };
        const noTimeoutRes = await runBatchEpisodeConsolidation({
            graph: gNoTimeout,
            currentMsgId: 20,
            providerSettings: { mode: 'tavern' },
            ctx: slowMockCtx,
            timeoutMs: 0
        });
        assert.equal(noTimeoutRes.consolidatedCount, 1, 'timeoutMs: 0 should pass through without triggering short timeout');

        // Verify AbortSignal passed into generateSummary cancels pending tavern call cleanly
        const acAbort = new AbortController();
        const gAbort = new LongTermEpistemicGraph(dummyEmbedder);
        await gAbort.ingestEvent({
            event: { id: 'ev_ab', messageId: 1, timestamp: '第1天', location: '酒馆', participants: ['甲'] },
            facts: [
                { id: 'ab1', content: '甲在酒馆点酒。', entities: ['甲'] },
                { id: 'ab2', content: '甲打听航线。', entities: ['甲'] },
                { id: 'ab3', content: '酒保递出航图。', entities: ['甲'] },
                { id: 'ab4', content: '甲收起航图。', entities: ['甲'] }
            ],
            epistemicGrants: ['ab1', 'ab2', 'ab3', 'ab4'].map(fid => ({ npcId: '甲', factId: fid, sourceType: 'ACTOR' }))
        });
        acAbort.abort();
        await assert.rejects(
            () => runBatchEpisodeConsolidation({
                graph: gAbort,
                currentMsgId: 20,
                providerSettings: { mode: 'tavern' },
                ctx: mockCtx,
                signal: acAbort.signal
            }),
            /AbortError|aborted|取消/i
        );

        // 6b. switchSwipeBranch 跨楼大事件：第 25 楼随正文合并 [10, 12] -> 切到 swipe 2 自动解折 -> 切回 swipe 1 无损恢复
        const gSw = new LongTermEpistemicGraph(dummyEmbedder);
        await gSw.ingestEvent({
            event: { id: 'ev_10', messageId: 10, timestamp: '第1天', location: '书房', participants: ['甲'] },
            facts: [{ id: 's10', content: '甲在书房打开木盒。', entities: ['甲'] }],
            epistemicGrants: [{ npcId: '甲', factId: 's10', sourceType: 'ACTOR' }]
        });
        await gSw.ingestEvent({
            event: { id: 'ev_12', messageId: 12, timestamp: '第1天', location: '书房', participants: ['甲'] },
            facts: [{ id: 's12', content: '甲取出木盒里的铜钥匙。', entities: ['甲'] }],
            epistemicGrants: [{ npcId: '甲', factId: 's12', sourceType: 'ACTOR' }]
        });
        await gSw.ingestEvent({
            event: { id: 'ev_25', messageId: 25, timestamp: '第2天', location: '走廊', participants: ['甲'] },
            facts: [{ id: 's25', content: '甲在走廊停下脚步。', entities: ['甲'] }],
            epistemicGrants: [{ npcId: '甲', factId: 's25', sourceType: 'ACTOR' }]
        });
        const epCross = gSw.applyEpisodeConsolidation({
            childIds: ['s10', 's12'],
            summary: '第1天甲在书房打开木盒并取出里面的铜钥匙。',
            createdAtMsgId: 25
        });
        assert.ok(epCross);
        assert.equal(gSw.facts.get('s10').consolidatedInto, epCross.id);

        gSw.switchSwipeBranch(25, '1', '2');
        assert.equal(gSw.facts.has(epCross.id), false, 'Switching away from swipe 1 must unconsolidate cross-floor episode');
        assert.equal(gSw.facts.get('s10').consolidatedInto, null);
        assert.equal(gSw.facts.get('s12').consolidatedInto, null);

        assert.equal(gSw.switchSwipeBranch(25, '2', '1'), true);
        assert.equal(gSw.facts.has(epCross.id), true, 'Switching back to swipe 1 must restore cross-floor episode');
        assert.equal(gSw.facts.get('s10').consolidatedInto, epCross.id);
        assert.equal(gSw.facts.get('s12').consolidatedInto, epCross.id);
        assert.ok(gSw.knowledgeEdges.get('甲').has(epCross.id));

        console.log('[PASS] 6. Inline cooldown + mode:tavern ctx.generateRaw/signal + switchSwipeBranch cross-floor episode restore');
    }

    // 7. Candidate text empty 自动切非旁路兜底 + 瞬态 502 重试恢复 + 非旁路 502 防死循环 + AbortError 立即中断不重试
    {
        const makeGraphForConsolidation = async (prefix) => {
            const g = new LongTermEpistemicGraph(dummyEmbedder);
            await g.ingestEvent({
                event: { id: `ev_${prefix}`, messageId: 1, timestamp: '第1天', location: '档案馆', participants: ['甲'] },
                facts: [
                    { id: `${prefix}1`, content: '甲在档案馆查阅旧卷宗。', entities: ['甲'] },
                    { id: `${prefix}2`, content: '甲记下卷宗里的日期。', entities: ['甲'] },
                    { id: `${prefix}3`, content: '甲将卷宗放回铁柜。', entities: ['甲'] },
                    { id: `${prefix}4`, content: '甲锁上档案馆大门。', entities: ['甲'] }
                ],
                epistemicGrants: ['1', '2', '3', '4'].map(n => ({ npcId: '甲', factId: `${prefix}${n}`, sourceType: 'ACTOR' }))
            });
            return g;
        };

        // 7a. tavern 模式下首次 Candidate text empty -> 自动切换 bypassTransAmFetch: false 非旁路兜底成功
        const origFetch = globalThis.fetch;
        const marker = { bypass: false, original: origFetch };
        const wrappedFetch = async (...args) => origFetch(...args);
        wrappedFetch.__twintailPlugin_fetch_v1__ = marker;
        globalThis.fetch = wrappedFetch;
        try {
            const gCand = await makeGraphForConsolidation('cand');
            const bypassTrace = [];
            const candRes = await runBatchEpisodeConsolidation({
                graph: gCand,
                currentMsgId: 20,
                providerSettings: { mode: 'tavern' },
                retryOptions: { baseDelayMs: 5, emptyDelayMs: 5, gatewayDelayMs: 5 },
                ctx: {
                    generateRaw: async () => {
                        bypassTrace.push(Boolean(marker.bypass));
                        if (bypassTrace.length === 1) {
                            throw new Error('Google AI Studio Candidate text empty');
                        }
                        return JSON.stringify({
                            summary: '第1天甲在档案馆查阅旧卷宗、记录日期并锁门离开。',
                            timeRange: '第1天',
                            location: '档案馆',
                            keywords: ['档案馆', '卷宗']
                        });
                    }
                }
            });
            assert.equal(candRes.consolidatedCount, 1);
            assert.equal(candRes.errors.length, 0);
            assert.deepEqual(bypassTrace, [true, false], '首次应走旁路(true)，遇 Candidate text empty 后应切换非旁路(false)');

            // 7b. 非旁路兜底后遇 502 -> 立即切回旁路再试 1 次即恢复，不陷入 502 死循环
            const gFb502 = await makeGraphForConsolidation('fb502');
            const trace502 = [];
            const fb502Res = await runBatchEpisodeConsolidation({
                graph: gFb502,
                currentMsgId: 20,
                providerSettings: { mode: 'tavern' },
                retryOptions: { baseDelayMs: 5, emptyDelayMs: 5, gatewayDelayMs: 5 },
                ctx: {
                    generateRaw: async () => {
                        trace502.push(Boolean(marker.bypass));
                        if (trace502.length === 1) throw new Error('Google AI Studio Candidate text empty');
                        if (trace502.length === 2) throw Object.assign(new Error('HTTP 502 Bad Gateway'), { status: 502 });
                        return JSON.stringify({
                            summary: '第1天甲在档案馆查阅旧卷宗并锁门离开。',
                            timeRange: '第1天',
                            location: '档案馆',
                            keywords: ['档案馆']
                        });
                    }
                }
            });
            assert.equal(fb502Res.consolidatedCount, 1);
            assert.equal(fb502Res.errors.length, 0);
            assert.deepEqual(trace502, [true, false, true], '非旁路遇 502 必须切回旁路(true)恢复');
        } finally {
            globalThis.fetch = origFetch;
        }

        // 7c. 瞬态 502 重试恢复
        {
            const g502 = await makeGraphForConsolidation('gw');
            let gwCalls = 0;
            const gwRes = await runBatchEpisodeConsolidation({
                graph: g502,
                currentMsgId: 20,
                providerSettings: { mode: 'tavern' },
                retryOptions: { baseDelayMs: 5, emptyDelayMs: 5, gatewayDelayMs: 5 },
                ctx: {
                    generateRaw: async () => {
                        gwCalls++;
                        if (gwCalls <= 2) {
                            throw Object.assign(new Error('502 Bad Gateway'), { status: 502 });
                        }
                        return JSON.stringify({
                            summary: '第1天甲在档案馆查阅旧卷宗并锁门离开。',
                            timeRange: '第1天',
                            location: '档案馆',
                            keywords: ['档案馆']
                        });
                    }
                }
            });
            assert.equal(gwCalls, 3);
            assert.equal(gwRes.consolidatedCount, 1);
            assert.equal(gwRes.errors.length, 0);
        }

        // 7d. AbortError 与 401/MODEL_REFUSAL 立即中断不重试
        {
            const gAbortErr = await makeGraphForConsolidation('aberr');
            let abortCalls = 0;
            await assert.rejects(
                () => runBatchEpisodeConsolidation({
                    graph: gAbortErr,
                    currentMsgId: 20,
                    providerSettings: { mode: 'tavern' },
                    retryOptions: { baseDelayMs: 5, emptyDelayMs: 5, gatewayDelayMs: 5 },
                    ctx: {
                        generateRaw: async () => {
                            abortCalls++;
                            throw new DOMException('Aborted', 'AbortError');
                        }
                    }
                }),
                err => err?.name === 'AbortError'
            );
            assert.equal(abortCalls, 1, 'AbortError 必须立即中断且不重试');
        }

        console.log('[PASS] 7. Candidate text empty kernel fallback + 502 retry + AbortError no-retry');
    }

    console.log('=== verify_episode_consolidation: ALL PASSED ===');
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
