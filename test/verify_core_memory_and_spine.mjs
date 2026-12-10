import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { decodeBatch } from '../backfill.js';

const dummyEmbedder = { enabled: false };

async function runTests() {
    console.log('=== Running Core Memory & Recent Spine Verification Tests ===');

    // 1. isCore 全链路持久化：ingestEvent / setFactCore / serialize+deserialize (含 swipeBranches) / export+import / decodeBatch
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        await g.ingestEvent({
            event: { id: 'ev1', messageId: 5, storyTime: '第1天·夜晚', location: '走廊', participants: ['林澈', '周屿'] },
            facts: [
                { id: 'fact_c1', content: '林澈在走廊尽头拒绝了周屿的表白。', isCore: true, keywords: ['拒绝', '表白'] },
                { id: 'fact_c2', content: '周屿把钥匙放回桌面。', core: true, keywords: ['钥匙'] },
                { id: 'fact_c3', content: '走廊灯光明暗不定。', importance: 'core', keywords: ['灯光'] },
                { id: 'fact_n1', content: '两人各自回房休息。', keywords: ['回房'] }
            ],
            epistemicGrants: [
                { npcId: '林澈', factId: 'fact_c1', sourceType: 'ACTOR' },
                { npcId: '周屿', factId: 'fact_c1', sourceType: 'ACTOR' },
                { npcId: '林澈', factId: 'fact_n1', sourceType: 'ACTOR' }
            ]
        });

        assert.equal(g.facts.get('fact_c1').isCore, true);
        assert.equal(g.facts.get('fact_c2').isCore, true);
        assert.equal(g.facts.get('fact_c3').isCore, true);
        assert.equal(g.facts.get('fact_n1').isCore, false);

        // setFactCore by shortId & full id & non-existent
        const n1Short = g.facts.get('fact_n1').shortId;
        assert.equal(g.setFactCore(n1Short, true), true);
        assert.equal(g.facts.get('fact_n1').isCore, true);
        assert.equal(g.setFactCore('fact_n1', false), true);
        assert.equal(g.facts.get('fact_n1').isCore, false);
        assert.equal(g.setFactCore('non_existent_id', true), false);

        // swipeBranches snapshot preserve isCore
        g.switchSwipeBranch(5, '0', '1');
        assert.equal(g.facts.has('fact_c1'), false);

        const raw = g.serialize();
        const g2 = new LongTermEpistemicGraph(dummyEmbedder);
        g2.deserialize(raw);
        assert.equal(g2.swipeBranches.get(5).get('0').facts.find(([fid]) => fid === 'fact_c1')[1].isCore, true);
        assert.equal(g2.switchSwipeBranch(5, '1', '0'), true);
        assert.equal(g2.facts.get('fact_c1').isCore, true);
        assert.equal(g2.facts.get('fact_c2').isCore, true);

        // exportGraphJson + importGraphJson
        g2.setFactCore('fact_c1', true);
        const exportedText = exportGraphJson(g2);
        const exported = JSON.parse(exportedText);
        const ev1Export = exported.events.find(e => e.id === 'ev1');
        assert.equal(ev1Export.facts.find(f => f.id === 'fact_c1').isCore, true);
        assert.equal('isCore' in ev1Export.facts.find(f => f.id === 'fact_n1'), false);

        const g3 = new LongTermEpistemicGraph(dummyEmbedder);
        await importGraphJson(exportedText, g3);
        assert.equal(g3.facts.get('fact_c1').isCore, true);
        assert.equal(g3.facts.get('fact_n1').isCore, false);

        // backfill.decodeBatch
        const sources = [{
            key: 'eg-backfill:msg:10',
            messageId: 10,
            refs: [[10, 's1']],
            text: '第1天·夜，陈默在天台撕毁了契约。陈默收起碎片。',
            stamp: 's1'
        }];
        const decoded = decodeBatch(JSON.stringify({
            items: [{
                source: 0,
                storyTime: '第1天·夜晚',
                facts: [{
                    id: 'a',
                    content: '陈默在天台撕毁了契约。',
                    quote: '陈默在天台撕毁了契约',
                    entities: ['陈默'],
                    keywords: ['撕毁', '契约'],
                    core: true
                }],
                participants: ['陈默'],
                grants: [{
                    npcId: '陈默',
                    factId: 'a',
                    sourceType: 'ACTOR',
                    quote: '陈默在天台撕毁了契约'
                }]
            }]
        }), sources);
        assert.equal(decoded[0].facts[0].isCore, true);
        console.log('[PASS] 1. isCore persistence across ingest, setFactCore, swipeBranches, export/import, decodeBatch');
    }

    // 2. 单角色 & 群像核心记忆常驻顶栏、PR #22 隔离与 supersedes 退出
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        await g.ingestEvent({
            event: { id: 'ev10', messageId: 10, storyTime: '第1天·夜晚', location: '天台', participants: ['沈砚', '顾屿'] },
            facts: [
                { id: 'f_shared_core', content: '沈砚与顾屿在天台立下三年互不干涉的约定。', isCore: true, keywords: ['天台', '约定'] },
                { id: 'f_priv_core', content: '沈砚暗中藏起了顾屿的旧怀表。', isCore: true, isSecret: true, keywords: ['怀表'] },
                { id: 'f_rumor_core', content: '传闻顾屿早就买通了评审。', isCore: true, keywords: ['评审'] },
                { id: 'f_to_supersede', content: '顾屿打算离开剧组。', isCore: true, keywords: ['剧组'] }
            ],
            epistemicGrants: [
                { npcId: '沈砚', factId: 'f_shared_core', sourceType: 'ACTOR' },
                { npcId: '顾屿', factId: 'f_shared_core', sourceType: 'ACTOR' },
                { npcId: '沈砚', factId: 'f_priv_core', sourceType: 'ACTOR' },
                { npcId: '顾屿', factId: 'f_rumor_core', sourceType: 'RUMOR_FALSE', sourceNpc: '路人', distortedContent: '顾屿听说评审被买通了。' },
                { npcId: '沈砚', factId: 'f_to_supersede', sourceType: 'ACTOR' }
            ]
        });
        // Supersede f_to_supersede at floor 12
        await g.ingestEvent({
            event: { id: 'ev12', messageId: 12, storyTime: '第2天·清晨', location: '片场', participants: ['沈砚'] },
            facts: [
                { id: 'f_new_state', content: '顾屿决定留在剧组继续拍摄。', supersedesFactId: 'f_to_supersede', keywords: ['剧组', '拍摄'] }
            ],
            epistemicGrants: [
                { npcId: '沈砚', factId: 'f_new_state', sourceType: 'WITNESS' }
            ]
        });

        // Unrelated query should STILL surface core memories at the top
        const singleRes = await g.retrieveContextForNpc({
            npcId: '沈砚',
            queryText: '今天天气真好喝杯咖啡',
            currentMsgId: 20,
            topK: 4
        });
        assert.ok(singleRes.coreFacts.some(f => f.factId === 'f_shared_core'), 'shared core must surface');
        assert.ok(singleRes.coreFacts.some(f => f.factId === 'f_priv_core'), 'own private core must surface');
        assert.ok(!singleRes.coreFacts.some(f => f.factId === 'f_to_supersede'), 'superseded core must exit active coreFacts');

        const singlePrompt = g.buildEpistemicPrompt({ npcId: '沈砚', ...singleRes, maxPromptChars: 3200 });
        assert.ok(singlePrompt.includes('【⭐ 核心记忆（常驻置顶）】'), 'single prompt must render pinned core section');
        const coreSecIdx = singlePrompt.indexOf('【⭐ 核心记忆（常驻置顶）】');
        const starLineIdx = singlePrompt.indexOf('⭐ 1.');
        assert.ok(coreSecIdx > 0 && starLineIdx > coreSecIdx);

        // Scene prompt: PR #22 isolation & tight budget priority
        const scenePrompt = await g.buildSceneEpistemicPrompt(['沈砚', '顾屿'], 20, '今天天气真好喝杯咖啡', { maxPromptChars: 1200 });
        const sharedBlock = scenePrompt.split('<private_memory')[0];
        assert.ok(sharedBlock.includes('⭐ ') && sharedBlock.includes('三年互不干涉的约定'), 'shared core must be in public section with star');
        assert.ok(!sharedBlock.includes('旧怀表'), 'private core must NEVER leak to shared section');
        assert.ok(!sharedBlock.includes('评审被买通'), 'rumor core must NEVER leak to shared section');
        assert.ok(scenePrompt.includes('<private_memory of="沈砚">') && scenePrompt.includes('旧怀表'));
        assert.ok(scenePrompt.includes('<private_memory of="顾屿">') && scenePrompt.includes('评审被买通'));
        console.log('[PASS] 2. Pinned core top section, PR #22 private/rumor isolation, and superseded exit');
    }

    // 3. 零 isCore 时 spy 计数为 0（保护 verify_narrator_selection.mjs）
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        await g.ingestEvent({
            event: { id: 'ev1', messageId: 1, storyTime: '第1天·上午', location: '客厅', participants: ['甲', '乙'] },
            facts: [{ id: 'f1', content: '甲乙在客厅喝茶。', keywords: ['客厅', '喝茶'] }],
            epistemicGrants: [
                { npcId: '甲', factId: 'f1', sourceType: 'ACTOR' },
                { npcId: '乙', factId: 'f1', sourceType: 'ACTOR' }
            ]
        });
        let factsValuesCalls = 0;
        let npcsValuesCalls = 0;
        let edgesValuesCalls = 0;
        const origF = g.facts.values.bind(g.facts);
        const origN = g.npcs.values.bind(g.npcs);
        const origE = g.knowledgeEdges.values.bind(g.knowledgeEdges);
        g.facts.values = () => { factsValuesCalls++; return origF(); };
        g.npcs.values = () => { npcsValuesCalls++; return origN(); };
        g.knowledgeEdges.values = () => { edgesValuesCalls++; return origE(); };

        await g.buildSceneEpistemicPrompt(['甲', '乙'], 5, '喝茶');
        assert.ok(factsValuesCalls <= 1);
        assert.equal(npcsValuesCalls, 2);
        assert.equal(edgesValuesCalls, 0);
        console.log('[PASS] 3. Zero extra .values() calls on facts/npcs/knowledgeEdges');
    }

    // 4. 近期隐藏主线保底 + 远期 45% 两阶段软上限（有近期时压低旧事，纯追忆时 Pass 2 回填）
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        // 15 个高匹配远期旧记忆 (#2~#16)
        for (let i = 2; i <= 16; i++) {
            await g.ingestEvent({
                event: { id: `ev_old_${i}`, messageId: i, storyTime: `第1天·上午`, location: `旧棚_${i}`, participants: ['林', '夏'] },
                facts: [{ id: `f_old_${i}`, content: `旧棚拍摄现场第${i}幕记录了灯光与站位细节。`, keywords: ['旧棚', '灯光', '站位'] }],
                epistemicGrants: [
                    { npcId: '林', factId: `f_old_${i}`, sourceType: 'ACTOR' },
                    { npcId: '夏', factId: `f_old_${i}`, sourceType: 'ACTOR' }
                ]
            });
        }
        // 8 个近期隐藏主线记忆 (#65~#72)
        for (let i = 65; i <= 72; i++) {
            await g.ingestEvent({
                event: { id: `ev_rec_${i}`, messageId: i, storyTime: `第2天·夜晚`, location: `夜街_${i}`, participants: ['林', '夏'] },
                facts: [{ id: `f_rec_${i}`, content: `昨晚第${i}楼两人在雨中争执并各自离开。`, keywords: ['雨中', '争执'] }],
                epistemicGrants: [
                    { npcId: '林', factId: `f_rec_${i}`, sourceType: 'ACTOR' },
                    { npcId: '夏', factId: `f_rec_${i}`, sourceType: 'ACTOR' }
                ]
            });
        }

        const visible = new Set([73, 74, 75, 76, 77]);
        const res = await g.retrieveContextForNpc({
            npcId: '林',
            queryText: '旧棚 灯光 站位',
            currentMsgId: 78,
            topK: 8,
            visibleFullFloors: visible
        });
        const spineItems = res.activeFacts.filter(f => f.isRecentSpine);
        assert.ok(spineItems.length >= 2, `Expected >=2 recent spine items, got ${spineItems.length}`);
        assert.ok(res.activeFacts.some(f => f.factId === 'f_old_16'), 'Top-3 ancient exact clues must NOT be evicted');

        const promptMixed = await g.buildSceneEpistemicPrompt(['林', '夏'], 78, '旧棚 灯光 站位', {
            topK: 8,
            maxPromptChars: 1400,
            visibleFullFloors: visible
        });
        const recentCount = (promptMixed.match(/雨中争执/g) || []).length;
        const ancientCount = (promptMixed.match(/旧棚拍摄现场/g) || []).length;
        assert.ok(recentCount >= 2, `Recent hidden spine should retain >=2 items under soft cap, got ${recentCount}`);
        assert.ok(ancientCount < 10, `Ancient soft cap should limit old items, got ${ancientCount}`);

        // Pure reminiscing (only ancient facts exist) -> Pass 2 should backfill full budget
        const gAncientOnly = new LongTermEpistemicGraph(dummyEmbedder);
        for (let i = 2; i <= 14; i++) {
            await gAncientOnly.ingestEvent({
                event: { id: `ev_ao_${i}`, messageId: i, storyTime: `第1天·上午`, location: `旧棚_${i}`, participants: ['林', '夏'] },
                facts: [{ id: `f_ao_${i}`, content: `旧棚拍摄现场第${i}幕记录了非常详细的镜头调度与走位细节。`, keywords: ['旧棚', '镜头'] }],
                epistemicGrants: [
                    { npcId: '林', factId: `f_ao_${i}`, sourceType: 'ACTOR' },
                    { npcId: '夏', factId: `f_ao_${i}`, sourceType: 'ACTOR' }
                ]
            });
        }
        // Add 1 hidden floor at 40 so latestHiddenFloor >= 35
        await gAncientOnly.ingestEvent({
            event: { id: 'ev_ao_40', messageId: 40, storyTime: '第2天·夜晚', location: '走廊', participants: ['甲'] },
            facts: [{ id: 'f_ao_40', content: '路人甲路过走廊。', keywords: ['路人'] }],
            epistemicGrants: [{ npcId: '甲', factId: 'f_ao_40', sourceType: 'ACTOR' }]
        });
        const promptPureOld = await gAncientOnly.buildSceneEpistemicPrompt(['林', '夏'], 45, '旧棚 镜头', {
            topK: 12,
            maxPromptChars: 1500,
            visibleFullFloors: new Set([41, 42, 43, 44])
        });
        const backfilledCount = (promptPureOld.match(/旧棚拍摄现场/g) || []).length;
        assert.ok(backfilledCount >= 8, `Pass 2 backfill should utilize budget when no recent items compete, got ${backfilledCount}`);
        console.log('[PASS] 4. Recent hidden spine + two-pass 45% ancient soft cap & Pass 2 backfill');
    }

    // 5. 同楼层核心事实拉齐（Sibling Fact Pull-in）与 -1 世界书防误拉/防泄密
    {
        const g = new LongTermEpistemicGraph(dummyEmbedder);
        for (let i = 10; i <= 19; i++) {
            await g.ingestEvent({
                event: { id: `ev_pad_${i}`, messageId: i, storyTime: '第1天·上午', location: '影棚', participants: ['B'] },
                facts: [{ id: `f_pad_${i}`, content: `B在影棚${i}号位整理摄影师器材。`, keywords: ['摄影师', '影棚'] }],
                epistemicGrants: [{ npcId: 'B', factId: `f_pad_${i}`, sourceType: 'ACTOR' }]
            });
        }
        await g.ingestEvent({
            event: { id: 'ev_wb', messageId: -1, storyTime: '开局', location: '城市', participants: ['A', 'B'] },
            facts: [
                { id: 'wb_1', content: 'A是知名摄影师。', keywords: ['摄影师'] },
                { id: 'wb_2', content: 'B是秘密调查员。', isSecret: true, keywords: ['调查员'] }
            ],
            epistemicGrants: [
                { npcId: 'A', factId: 'wb_1', sourceType: 'WORLD_BOOK' },
                { npcId: 'B', factId: 'wb_2', sourceType: 'WORLD_BOOK' }
            ]
        });
        await g.ingestEvent({
            event: { id: 'ev_30', messageId: 30, storyTime: '第1天·傍晚', location: '天台', participants: ['A', 'B'] },
            facts: [
                { id: 'f30_a', content: 'B在天台收到关于摄影师的匿名信。', keywords: ['摄影师', '匿名信'] },
                { id: 'f30_b', content: 'B当场决定推迟次日行程。', keywords: ['推迟', '行程'] }
            ],
            epistemicGrants: [
                { npcId: 'A', factId: 'f30_a', sourceType: 'ACTOR' },
                { npcId: 'B', factId: 'f30_a', sourceType: 'ACTOR' },
                { npcId: 'B', factId: 'f30_b', sourceType: 'ACTOR' }
            ]
        });
        await g.ingestEvent({
            event: { id: 'ev_68', messageId: 68, storyTime: '第2天·夜晚', location: '雨巷', participants: ['A', 'B'] },
            facts: [
                { id: 'f162', content: 'B在雨巷截断了A的告白，气氛骤冷。', keywords: ['雨巷', '告白'] },
                { id: 'f163', content: 'B转身离开并拒绝接受A的真心。', keywords: ['转身', '离开'] },
                { id: 'f164', content: 'A独自站在路灯下淋雨（B不知）。', isSecret: true, keywords: ['路灯'] }
            ],
            epistemicGrants: [
                { npcId: 'A', factId: 'f162', sourceType: 'ACTOR' },
                { npcId: 'B', factId: 'f162', sourceType: 'ACTOR' },
                { npcId: 'A', factId: 'f163', sourceType: 'WITNESS' },
                { npcId: 'B', factId: 'f163', sourceType: 'ACTOR' },
                { npcId: 'A', factId: 'f164', sourceType: 'ACTOR' }
            ]
        });

        const resB = await g.retrieveContextForNpc({
            npcId: 'B',
            queryText: '告白 摄影师 匿名信',
            currentMsgId: 80,
            topK: 8,
            visibleFullFloors: new Set([75, 76, 77, 78, 79])
        });
        assert.ok(resB.activeFacts.some(f => f.factId === 'f30_a'), 'f30_a matched');
        assert.ok(resB.activeFacts.some(f => f.factId === 'f30_b' && f.isSiblingPulled), 'f30_b must be sibling-pulled from floor 30');
        assert.ok(resB.activeFacts.some(f => f.factId === 'f162'), 'f162 matched');
        assert.ok(resB.activeFacts.some(f => f.factId === 'f163'), 'f163 must be present from floor 68');
        assert.ok(!resB.activeFacts.some(f => f.factId === 'f164'), 'unauthorized f164 must NOT leak to B');
        assert.ok(!resB.activeFacts.some(f => f.factId === 'wb_1'), 'worldbook -1 must NOT trigger sibling pull-in or leak');
        console.log('[PASS] 5. Sibling fact pull-in (f162->f163), zero leak, and -1 worldbook guard');
    }

    // 6. memory_panel.js toggleFactCore 点击路径回归（防 refresh is not defined）
    {
        const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
        const toggleBlockMatch = panelSrc.match(/action === 'toggleFactCore'[\s\S]*?else if \(action === 'revokeFact'\)/);
        assert.ok(toggleBlockMatch, 'toggleFactCore branch must exist in memory_panel.js');
        assert.equal(/\brefresh\s*\(/.test(toggleBlockMatch[0]), false, 'toggleFactCore must not call undefined refresh()');
        assert.ok(/\brefreshMemoryPanel\s*\(/.test(toggleBlockMatch[0]), 'toggleFactCore must call refreshMemoryPanel()');
        assert.ok(/\bfunction refreshMemoryPanel\s*\(/.test(panelSrc), 'refreshMemoryPanel must be defined in memory_panel.js');

        const cleanedSrc = panelSrc
            .replace(/^import[\s\S]*?;\r?\n/gm, '')
            .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
        const notices = [];
        const calls = [];
        let refreshCount = 0;
        const stubPanel = {
            querySelector() { return null; },
            querySelectorAll() { return []; },
            classList: { toggle() {} }
        };
        const mockState = { hasChat: true, inspector: { chatId: 'chat_1', npcs: [] }, settings: {} };
        const ui = vm.runInNewContext(cleanedSrc + `
            popup = { dlg: { querySelector: () => stubPanel } };
            actions = mockActions;
            setNotice = captureNotice;
            const origRefresh = refreshMemoryPanel;
            refreshMemoryPanel = () => { countRefresh(); return origRefresh(); };
            ({ handleClick })
        `, {
            stubPanel,
            mockActions: {
                getState: () => mockState,
                toggleFactCore: async (factId, nextCore) => {
                    calls.push({ factId, nextCore });
                    return { ok: true, factId, isCore: nextCore };
                }
            },
            captureNotice: (text, kind) => notices.push({ text, kind }),
            countRefresh: () => { refreshCount++; },
            document: { activeElement: null },
            console
        });

        const btnOn = { dataset: { action: 'toggleFactCore', factId: 'fact_star_1', isCore: '0' }, matches: () => false, isConnected: true };
        await ui.handleClick({ target: { closest: sel => sel.includes('data-action') ? btnOn : null } });
        assert.deepEqual(calls[0], { factId: 'fact_star_1', nextCore: true });
        assert.equal(notices[0]?.kind, 'ok');
        assert.match(notices[0]?.text || '', /已标为核心记忆/);
        assert.ok(refreshCount >= 1, 'refreshMemoryPanel must execute without ReferenceError');

        const btnOff = { dataset: { action: 'toggleFactCore', factId: 'fact_star_1', isCore: '1' }, matches: () => false, isConnected: true };
        await ui.handleClick({ target: { closest: sel => sel.includes('data-action') ? btnOff : null } });
        assert.deepEqual(calls[1], { factId: 'fact_star_1', nextCore: false });
        assert.equal(notices[1]?.kind, 'ok');
        assert.match(notices[1]?.text || '', /已取消核心记忆标记/);
        assert.equal(notices.some(n => n.kind === 'error'), false, 'must not emit error notice');
        console.log('[PASS] 6. memory_panel.js toggleFactCore click path executes cleanly with refreshMemoryPanel()');
    }

    console.log('=== verify_core_memory_and_spine: ALL PASSED ===');
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
