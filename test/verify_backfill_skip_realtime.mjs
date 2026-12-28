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
    countSkippedCoveredSources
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

console.log('ALL BACKFILL SKIP REALTIME VERIFICATIONS PASSED');
