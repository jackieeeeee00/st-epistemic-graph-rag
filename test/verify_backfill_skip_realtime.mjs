import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    floorStamp,
    rawFloorStamp,
    planSources,
    nextBatch,
    countSkippedCoveredSources,
    SUBSTANTIVE_FLOOR_MIN_CHARS,
    BACKFILL_SUBSTANTIVE_AI_FLOOR_MIN_CHARS,
    cleanStoryProseLength,
    countEmptyFactShellFloors,
    isBackfillItemUsable
} from '../backfill.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function makeChat(count = 11) {
    const chat = [];
    for (let i = 0; i < count; i++) {
        const isUser = i % 2 === 1;
        chat.push({
            is_user: isUser,
            is_system: false,
            name: isUser ? 'Lin' : 'Narrator',
            mes: `Floor ${i} story content at harbor.`,
        });
    }
    return chat;
}

function getBatchFloors(batch) {
    return batch.map(s => s.refs?.[0]?.[0]).filter(Number.isInteger);
}

// =========================================================================
// 测试 1：实时建图覆盖的 F1..F8 必须被 nextBatch 跳过，只返回 [F0, F9, F10]
// =========================================================================
{
    const chat = makeChat(11);
    const graph = new LongTermEpistemicGraph({ chatId: 'skip-realtime-1' });
    for (let i = 1; i <= 8; i++) {
        graph.coveredFloors.set(i, floorStamp(chat[i]));
    }
    // 偶数 AI 楼层 2,4,6,8 覆盖其自身与配对前置用户楼层 1,3,5,7
    for (const aiFloor of [2, 4, 6, 8]) {
        graph.events.set(`turn_${aiFloor}_scene_1`, {
            id: `turn_${aiFloor}_scene_1`,
            messageId: aiFloor,
            coveredPairFloors: [aiFloor - 1, aiFloor],
            summary: `Scene at floor ${aiFloor}`
        });
    }
    // 额外放一个 worldbookSeed 事件在 F0，不应误判 F0 已被实时建图覆盖
    graph.coveredFloors.set(0, floorStamp(chat[0]));
    graph.events.set('wb_seed_0', {
        id: 'wb_seed_0',
        messageId: 0,
        worldbookSeed: true,
        summary: 'Worldbook seed only'
    });

    const sources = planSources({ chat, chatId: 'skip-realtime-1' }, '', null, false, { tailReserve: 0 });
    const batch = nextBatch(sources, graph, { maxCount: 64, maxTokens: 100000, rawChat: chat });
    assert.deepEqual(getBatchFloors(batch), [0, 9, 10], '已被实时建图覆盖的 F1..F8 必须跳过，仅返回 [0, 9, 10]');
    assert.equal(countSkippedCoveredSources(sources, graph, chat), 8, '应统计到 8 个被覆盖跳过的来源');
}

// =========================================================================
// 测试 2：修改 F4 正文后，floorStamp 变化，nextBatch 必须重新纳入 F4
// =========================================================================
{
    const chat = makeChat(11);
    const graph = new LongTermEpistemicGraph({ chatId: 'skip-realtime-2' });
    for (let i = 1; i <= 8; i++) {
        graph.coveredFloors.set(i, floorStamp(chat[i]));
    }
    for (const aiFloor of [2, 4, 6, 8]) {
        graph.events.set(`turn_${aiFloor}_scene_1`, {
            id: `turn_${aiFloor}_scene_1`,
            messageId: aiFloor,
            coveredPairFloors: [aiFloor - 1, aiFloor],
            summary: `Scene at floor ${aiFloor}`
        });
    }

    // 玩家修改/划卡了 F4
    chat[4].mes = 'Floor 4 edited content: Lin found the hidden cipher.';

    const sources = planSources({ chat, chatId: 'skip-realtime-2' }, '', null, false, { tailReserve: 0 });
    const batch = nextBatch(sources, graph, { maxCount: 64, maxTokens: 100000, rawChat: chat });
    assert.deepEqual(getBatchFloors(batch), [0, 4, 9, 10], 'F4 正文变更后必须重新纳入待提取队列');
}

// =========================================================================
// 测试 3：老 MVU 存档（coveredFloors 存未剥离 <StatusPlaceHolderImpl/> 的旧指纹）仍可正确跳过
// =========================================================================
{
    const chat = makeChat(4);
    chat[2].mes = 'Floor 2 story content with MVU.\n\n<StatusPlaceHolderImpl/>';
    const graph = new LongTermEpistemicGraph({ chatId: 'skip-realtime-3' });
    // 老存档写入的是未剥离 StatusPlaceHolderImpl 的 rawFloorStamp
    graph.coveredFloors.set(1, floorStamp(chat[1]));
    graph.coveredFloors.set(2, rawFloorStamp(chat[2]));
    graph.events.set('turn_2_scene_1', {
        id: 'turn_2_scene_1',
        messageId: 2,
        coveredPairFloors: [1, 2],
        summary: 'MVU floor covered'
    });

    const sources = planSources({ chat, chatId: 'skip-realtime-3' }, '', null, false, { tailReserve: 0 });
    const batch = nextBatch(sources, graph, { maxCount: 64, maxTokens: 100000, rawChat: chat });
    assert.deepEqual(getBatchFloors(batch), [0, 3], '传入 rawChat 时老 MVU 指纹应被正确识别并跳过 F1/F2');
}

// =========================================================================
// 测试 4：memory_panel.js 中双导入卡片位于 [data-tabpanel="backfill"] 内
// =========================================================================
{
    const panelSrc = readFileSync(join(__dirname, '../memory_panel.js'), 'utf8');
    const backfillStart = panelSrc.indexOf('function backfillTabHtml(');
    const settingsStart = panelSrc.indexOf('function settingsTabHtml(');
    const draftStart = panelSrc.indexOf('function draft(');
    assert.ok(backfillStart !== -1 && settingsStart !== -1 && draftStart !== -1, '应能定位 backfillTabHtml / settingsTabHtml');

    const backfillBody = panelSrc.slice(backfillStart, settingsStart);
    const settingsBody = panelSrc.slice(settingsStart, draftStart);

    assert.ok(backfillBody.includes('data-tabpanel="backfill"'), 'backfillTabHtml 应包含 data-tabpanel="backfill"');
    assert.ok(backfillBody.includes('eg-shujuku-card'), '提取与整理页签应直接包含 .eg-shujuku-card');
    assert.ok(backfillBody.includes('eg-baibai-card'), '提取与整理页签应直接包含 .eg-baibai-card');
    assert.equal(backfillBody.includes('eg-shujuku-shortcut'), false, '提取与整理页签不应再保留旧跳转条 .eg-shujuku-shortcut');

    assert.equal(settingsBody.includes('eg-shujuku-card'), false, 'settingsTabHtml 不应再包含 .eg-shujuku-card');
    assert.equal(settingsBody.includes('eg-baibai-card'), false, 'settingsTabHtml 不应再包含 .eg-baibai-card');
}

// =========================================================================
// 测试 5：空壳事件识别、防误跳过、countEmptyFactShellFloors 与 isBackfillItemUsable 守卫
// =========================================================================
{
    assert.equal(SUBSTANTIVE_FLOOR_MIN_CHARS, 120);
    assert.equal(BACKFILL_SUBSTANTIVE_AI_FLOOR_MIN_CHARS, 200);

    const longAiProse = '林岚推开档案室厚重的铁门，空气里弥漫着陈年纸张与潮湿铁锈的气味。她打开手电筒，光束扫过一排排编号凌乱的金属柜，最终停在角落里那只上了铜锁的木箱上。她蹲下身仔细检查锁孔周围的刮痕，发现有人在不久前刚刚撬动过这把锁，木箱缝隙里还夹着半片带血迹的蓝色布料与一枚陌生的银色徽章。';
    assert.ok(longAiProse.length >= SUBSTANTIVE_FLOOR_MIN_CHARS);

    const chat = [
        { is_user: false, is_system: false, name: 'Narrator', mes: '开场白短过渡。' },
        { is_user: true, is_system: false, name: 'Lin', mes: '我决定去档案室看看。' },
        {
            is_user: false,
            is_system: false,
            name: 'Narrator',
            mes: `${longAiProse}\n<thinking>internal</thinking>\n<StatusPlaceHolderImpl/>`
        },
        { is_user: true, is_system: false, name: 'Lin', mes: '先把布料收好。' },
        { is_user: false, is_system: false, name: 'Narrator', mes: '林岚点头把门重新掩上，继续沿着走廊往前走。' }
    ];

    assert.equal(cleanStoryProseLength(chat[2]), longAiProse.length, 'cleanStoryProseLength 应剥离噪声标签与 StatusPlaceHolderImpl');

    // 5a: 带 emptyFactsShell: true 与老存档不带该标记两种情况
    for (const withFlag of [true, false]) {
        const graph = new LongTermEpistemicGraph({ chatId: `shell-test-${withFlag}` });
        for (let i = 0; i < chat.length; i++) {
            graph.coveredFloors.set(i, floorStamp(chat[i]));
        }
        const shellEvent = {
            id: 'turn_2_scene_1',
            messageId: 2,
            coveredPairFloors: [1, 2],
            storyTime: '第1天·夜',
            participants: ['林岚']
        };
        if (withFlag) shellEvent.emptyFactsShell = true;
        graph.events.set(shellEvent.id, shellEvent);

        // 极短日常/过渡 AI 楼层 F4（< 120 字）有事件但 0 事实，仍应正常跳过不死循环
        graph.events.set('turn_4_scene_1', {
            id: 'turn_4_scene_1',
            messageId: 4,
            coveredPairFloors: [3, 4],
            storyTime: '第1天·夜',
            participants: ['林岚']
        });

        const sources = planSources({ chat, chatId: `shell-test-${withFlag}` }, '', null, false, { tailReserve: 0 });
        const batch = nextBatch(sources, graph, { maxCount: 64, maxTokens: 100000, rawChat: chat });
        assert.deepEqual(
            getBatchFloors(batch),
            [0, 1, 2],
            `withFlag=${withFlag}: 空壳 AI 楼 F2 及其配对玩家楼 F1 绝不可跳过，短过渡楼 F3/F4 正常跳过`
        );
        assert.equal(countEmptyFactShellFloors(graph, chat), 1, `withFlag=${withFlag}: 应准确统计出 1 个空壳楼层`);

        // 5b: 写入 1 条真实事实后（带 emptyFactsShell 标记时同步落盘 backfill 回执），nextBatch 跳过 F1/F2，且 countEmptyFactShellFloors 归零
        graph.facts.set('fact_2_1', {
            id: 'fact_2_1',
            eventId: 'bf_turn_2',
            messageId: 2,
            content: '林岚在档案室木箱缝隙发现带血蓝色布料与银色徽章。'
        });
        if (withFlag) {
            for (const src of [sources[1], sources[2]]) {
                graph.events.set(src.key, {
                    id: src.key,
                    messageId: src.refs[0][0],
                    backfill: { stamp: src.stamp, usable: true }
                });
            }
        }
        const batchAfter = nextBatch(sources, graph, { maxCount: 64, maxTokens: 100000, rawChat: chat });
        assert.deepEqual(getBatchFloors(batchAfter), [0], '写入真实事实后，F1/F2 必须恢复正常跳过');
        assert.equal(countEmptyFactShellFloors(graph, chat), 0, '写入真实事实后，空壳计数必须归零');
    }

    // 5c: isBackfillItemUsable 长 AI 剧情楼 0 事实守卫 vs 短过渡楼放行
    const emptyItem = {
        event: { id: 'bf_2', messageId: 2, backfill: { stamp: 's2', refs: [[2, 's2']], book: '' } },
        facts: [],
        attemptedFacts: 0,
        skippedFacts: 0
    };
    assert.equal(isBackfillItemUsable(emptyItem), true, '省略 source 时保持 100% 向后兼容');
    assert.equal(
        isBackfillItemUsable(emptyItem, { book: false, isAiFloor: true, proseLength: 260 }),
        false,
        '200 字以上长剧情 AI 楼 0 事实时不可标为 usable'
    );
    assert.equal(
        isBackfillItemUsable(emptyItem, { book: false, isAiFloor: true, proseLength: 30 }),
        true,
        '短过渡 AI 楼 0 事实时允许标为 usable'
    );
}

console.log('ALL BACKFILL SKIP REALTIME VERIFICATIONS PASSED');
