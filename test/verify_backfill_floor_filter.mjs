import assert from 'node:assert/strict';
import {
    SKIP_REASON_LABELS,
    countEmptyFactShellFloors,
    countSkippedCoveredSources,
    floorStamp,
    nextBatch,
    normalizeBackfillFloorFilter,
    planSources,
} from '../backfill.js';

const META = 'ta_big_summary_v1';

// Helper to build a realistic chat array with user & char floors
function makeChat() {
    return [
        { is_user: true, name: 'Player', mes: '第0楼玩家开场输入。' },
        { is_user: false, name: 'Ada', mes: '第1楼 Ada 抵达东塔档案室，找到黄铜钥匙。' },
        { is_user: true, name: 'Player', mes: '第2楼玩家询问钥匙的用途。' },
        { is_user: false, name: 'Ada', mes: '第3楼 Ada 解释黄铜钥匙能打开地下金库。' },
        { is_user: true, name: 'Player', mes: '第4楼玩家决定前往地下金库。' },
        { is_user: false, name: 'Bea', mes: '第5楼 Bea 在走廊拦截了两人，警告金库有陷阱。' },
        { is_user: true, name: 'Player', mes: '第6楼玩家坚持要试探金库大门。' },
        { is_user: false, name: 'Ada', mes: '第7楼 Ada 小心翼翼地用钥匙开启了暗门。' },
    ];
}

// 0. normalizeBackfillFloorFilter & SKIP_REASON_LABELS sanity checks
assert.equal(SKIP_REASON_LABELS.userFloorSkipped, '已按设置跳过玩家输入楼层');
assert.equal(SKIP_REASON_LABELS.outOfRange, '不在指定楼层范围内');

assert.deepEqual(normalizeBackfillFloorFilter(), {
    skipUserFloors: false,
    floorStart: null,
    floorEnd: null,
    filteredMode: false,
    floorRange: null,
});
assert.deepEqual(normalizeBackfillFloorFilter(null), {
    skipUserFloors: false,
    floorStart: null,
    floorEnd: null,
    filteredMode: false,
    floorRange: null,
});
assert.deepEqual(normalizeBackfillFloorFilter({ skipUserFloors: 1, floorStart: '', floorEnd: '  ' }), {
    skipUserFloors: true,
    floorStart: null,
    floorEnd: null,
    filteredMode: true,
    floorRange: null,
});
assert.deepEqual(normalizeBackfillFloorFilter({ floorStart: -3, floorEnd: 'abc', skipUserFloors: false }), {
    skipUserFloors: false,
    floorStart: null,
    floorEnd: null,
    filteredMode: false,
    floorRange: null,
});
assert.deepEqual(normalizeBackfillFloorFilter({ floorStart: 5.9, floorEnd: 2.1 }), {
    skipUserFloors: false,
    floorStart: 2,
    floorEnd: 5,
    filteredMode: true,
    floorRange: [2, 5],
});
assert.deepEqual(normalizeBackfillFloorFilter({ floorStart: false, floorEnd: [] }), {
    skipUserFloors: false,
    floorStart: null,
    floorEnd: null,
    filteredMode: false,
    floorRange: null,
});

// 1. Default parameters (skipUserFloors: false, floorStart: null, floorEnd: null)
{
    const chat = makeChat();
    const ctx = { chat, chatId: 'chat-1', getCurrentChatId: () => 'chat-1', chatMetadata: {} };
    const diagDefault = {};
    const resDefault = planSources(ctx, '', null, false, { diagnostics: diagDefault });
    const resExplicitFalse = planSources(ctx, '', null, false, {
        skipUserFloors: false,
        floorStart: null,
        floorEnd: null,
        diagnostics: {},
    });
    assert.equal(resDefault.length, 8, 'default planSources keeps all 8 floors');
    assert.deepEqual(resDefault.map(s => s.refs[0][0]), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(resExplicitFalse.map(s => s.refs[0][0]), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.equal(diagDefault.filteredMode, false, 'default filteredMode is false');
    assert.equal(diagDefault.skipUserFloors, false, 'default skipUserFloors is false');
    assert.equal(diagDefault.floorRange, null, 'default floorRange is null');
    assert.equal(diagDefault.skipCounts.userFloorSkipped, 0);
    assert.equal(diagDefault.skipCounts.outOfRange, 0);
}

// 2. skipUserFloors: true
{
    const chat = makeChat();
    const ctx = { chat, chatId: 'chat-2', getCurrentChatId: () => 'chat-2', chatMetadata: {} };
    const diag = {};
    const res = planSources(ctx, '', null, false, { skipUserFloors: true, diagnostics: diag });
    assert.deepEqual(res.map(s => s.refs[0][0]), [1, 3, 5, 7], 'only non-user (Char) floors are kept');
    assert.equal(diag.filteredMode, true);
    assert.equal(diag.skipUserFloors, true);
    assert.equal(diag.floorRange, null);
    assert.equal(diag.skipCounts.userFloorSkipped, 4, '4 user floors counted in userFloorSkipped');
    assert.equal(diag.skipCounts.outOfRange, 0);
}

// 3. Floor range filtering: [2, 5], start-only, end-only, single [3, 3], reversed [5, 2]
{
    const chat = makeChat();
    const ctx = { chat, chatId: 'chat-3', getCurrentChatId: () => 'chat-3', chatMetadata: {} };

    const diagRange = {};
    const resRange = planSources(ctx, '', null, false, { floorStart: 2, floorEnd: 5, diagnostics: diagRange });
    assert.deepEqual(resRange.map(s => s.refs[0][0]), [2, 3, 4, 5]);
    assert.equal(diagRange.filteredMode, true);
    assert.deepEqual(diagRange.floorRange, [2, 5]);
    assert.equal(diagRange.skipCounts.outOfRange, 4, 'floors 0,1,6,7 skipped as outOfRange');

    const diagStartOnly = {};
    const resStartOnly = planSources(ctx, '', null, false, { floorStart: 5, diagnostics: diagStartOnly });
    assert.deepEqual(resStartOnly.map(s => s.refs[0][0]), [5, 6, 7]);
    assert.deepEqual(diagStartOnly.floorRange, [5, null]);
    assert.equal(diagStartOnly.skipCounts.outOfRange, 5);

    const diagEndOnly = {};
    const resEndOnly = planSources(ctx, '', null, false, { floorEnd: 2, diagnostics: diagEndOnly });
    assert.deepEqual(resEndOnly.map(s => s.refs[0][0]), [0, 1, 2]);
    assert.deepEqual(diagEndOnly.floorRange, [null, 2]);
    assert.equal(diagEndOnly.skipCounts.outOfRange, 5);

    const diagSingle = {};
    const resSingle = planSources(ctx, '', null, false, { floorStart: 3, floorEnd: 3, diagnostics: diagSingle });
    assert.deepEqual(resSingle.map(s => s.refs[0][0]), [3]);
    assert.deepEqual(diagSingle.floorRange, [3, 3]);
    assert.equal(diagSingle.skipCounts.outOfRange, 7);

    const diagSwapped = {};
    const resSwapped = planSources(ctx, '', null, false, { floorStart: 5, floorEnd: 2, diagnostics: diagSwapped });
    assert.deepEqual(resSwapped.map(s => s.refs[0][0]), [2, 3, 4, 5]);
    assert.deepEqual(diagSwapped.floorRange, [2, 5]);
    assert.equal(diagSwapped.skipCounts.outOfRange, 4);
}

// 4. Combined skipUserFloors + floorStart + floorEnd with tailReserve, coveredFloors, and emptyFactsShell recovery
{
    const chat = makeChat();
    const ctx = { chat, chatId: 'chat-4', getCurrentChatId: () => 'chat-4', chatMetadata: {} };
    const diag = {};
    // tailReserve = 1 => floor 7 excluded by tailReserve before range/user checks
    // range [1, 6] => floor 0 is outOfRange (1); floors 1..6 checked for skipUserFloors => 2,4,6 skipped (3), 1,3,5 kept
    const sources = planSources(ctx, '', null, false, {
        tailReserve: 1,
        skipUserFloors: true,
        floorStart: 1,
        floorEnd: 6,
        diagnostics: diag,
    });
    assert.deepEqual(sources.map(s => s.refs[0][0]), [1, 3, 5]);
    assert.equal(diag.skipCounts.outOfRange, 1);
    assert.equal(diag.skipCounts.userFloorSkipped, 3);
    assert.equal(diag.filteredMode, true);
    assert.equal(diag.skipUserFloors, true);
    assert.deepEqual(diag.floorRange, [1, 6]);

    // Covered floor skipping + emptyFactsShell recovery
    const graph = {
        events: new Map([
            ['ev-covered-1', { id: 'ev-covered-1', messageId: 1 }],
            ['ev-empty-3', { id: 'ev-empty-3', messageId: 3, emptyFactsShell: true }],
        ]),
        facts: new Map([
            ['f-1', { id: 'f-1', eventId: 'ev-covered-1', messageId: 1 }],
        ]),
        coveredFloors: new Map([
            [1, floorStamp(chat[1])],
            [3, floorStamp(chat[3])],
        ]),
    };
    assert.equal(countEmptyFactShellFloors(graph, chat), 1, 'floor 3 emptyFactsShell is detected');
    assert.equal(countSkippedCoveredSources(sources, graph, chat), 1, 'floor 1 with real fact is skipped as covered');
    const batch = nextBatch(sources, graph, 10, 50000, chat);
    assert.deepEqual(batch.map(s => s.refs[0][0]), [3, 5], 'floor 1 skipped, floor 3 emptyFactsShell recovered, floor 5 pending');
}

// 5. Summary worldbook entries under floorStart / floorEnd
{
    const chat = [
        { is_system: true, name: 'Archive', mes: 'TRANS-AM archive source' },
        { is_user: false, name: 'Ada', mes: '第1楼 Ada 抵达东塔。' },
        { is_user: false, name: 'Ada', mes: '第2楼 Ada 找到钥匙。' },
        { is_user: false, name: 'Bea', mes: '第3楼 Bea 守在门口。' },
        { is_user: false, name: 'Ada', mes: '第4楼 Ada 打开暗门。' },
    ];
    const stamp = i => floorStamp(chat[i]);
    chat[0].extra = { [META]: { batch: 'b1', floor: 0 } };
    chat[1].extra = { [META]: { batch: 'b1', floor: 1 } };
    chat[2].extra = { [META]: { batch: 'b1', floor: 2 } };
    chat[3].extra = { [META]: { batch: 'b1', floor: 3 } };
    chat[4].extra = { [META]: { batch: 'b1', floor: 4 } };

    const book = {
        entries: {
            0: { content: '总结1：0-1楼事件', disable: false, extra: { [META]: { batch: 'b1', index: 0, source: [[0, stamp(0)], [1, stamp(1)]] } } },
            1: { content: '总结2：2-3楼事件', disable: false, extra: { [META]: { batch: 'b1', index: 1, source: [[0, stamp(0)], [2, stamp(2)], [3, stamp(3)]] } } },
            2: { content: '总结3：4楼事件', disable: false, extra: { [META]: { batch: 'b1', index: 2, source: [[0, stamp(0)], [4, stamp(4)]] } } },
        },
    };
    const ctx = { chat, chatId: 'chat-5', getCurrentChatId: () => 'chat-5', chatMetadata: { world_info: 'TRANS-AM L1' } };

    // Range [2, 3]: 总结1 refs=[0,1] has no intersection -> outOfRange; 总结2 refs=[0,2,3] intersects -> kept; 总结3 refs=[0,4] no intersection -> outOfRange
    const diagBook = {};
    const bookSourcesRes = planSources(ctx, 'TRANS-AM L1', book, true, {
        floorStart: 2,
        floorEnd: 3,
        diagnostics: diagBook,
    });
    assert.equal(bookSourcesRes.length, 1, 'only intersecting summary entry is retained');
    assert.equal(bookSourcesRes[0].text, '总结2：2-3楼事件');
    assert.equal(diagBook.skipCounts.outOfRange, 2, '2 non-intersecting summary entries counted in outOfRange');
    assert.equal(diagBook.filteredMode, true);
    assert.deepEqual(diagBook.floorRange, [2, 3]);
}

console.log('verify_backfill_floor_filter: ALL PASSED');
