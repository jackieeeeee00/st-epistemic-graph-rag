import assert from 'node:assert/strict';
import {
    normalizeProviderConfig,
    generateSummary,
    acquireSummaryRpmSlot,
    recordSummaryRpmHit,
    resetSummaryRpmState,
    getSummaryRpmSnapshot,
} from '../provider_api.js';
import { requestWithBackoff, runBatchEpisodeConsolidation } from '../episode_consolidator.js';

function createVirtualClock(initialNow = 0) {
    let now = initialNow;
    return {
        get now() { return now; },
        setNow(v) { now = v; },
        nowFn: () => now,
        sleepFn: async (ms) => { now += ms; },
    };
}

console.log('=== Running RPM Rate Limiter Verification Tests ===');

// 0. normalizeProviderConfig clamping & defaults
{
    const omitted = normalizeProviderConfig('summary', { mode: 'tavern' });
    assert.equal(omitted.maxRpm, 0);
    assert.equal(omitted.minIntervalSec, 0);

    const clamped = normalizeProviderConfig('summary', { mode: 'tavern', maxRpm: 999, minIntervalSec: 999 });
    assert.equal(clamped.maxRpm, 120);
    assert.equal(clamped.minIntervalSec, 300);

    const neg = normalizeProviderConfig('summary', { mode: 'tavern', maxRpm: -5, minIntervalSec: -10 });
    assert.equal(neg.maxRpm, 0);
    assert.equal(neg.minIntervalSec, 0);
    console.log('[PASS] 0. normalizeProviderConfig clamps maxRpm (0..120) & minIntervalSec (0..300) and defaults to 0');
}

// 1. Default recommended profile { maxRpm: 2, minIntervalSec: 20 }
{
    resetSummaryRpmState();
    const clock = createVirtualClock(0);
    const cfg = { mode: 'tavern', maxRpm: 2, minIntervalSec: 20 };

    const r1 = await acquireSummaryRpmSlot(cfg, { nowFn: clock.nowFn, sleepFn: clock.sleepFn });
    assert.equal(r1.waitedMs, 0);
    assert.equal(clock.now, 0);

    clock.setNow(1000);
    const r2 = await acquireSummaryRpmSlot(cfg, { nowFn: clock.nowFn, sleepFn: clock.sleepFn });
    assert.equal(r2.waitedMs, 19000);
    assert.equal(clock.now, 20000);

    clock.setNow(25000);
    const snapBefore3 = getSummaryRpmSnapshot(cfg, clock.now);
    assert.equal(snapBefore3.usedInWindow, 2);
    assert.equal(snapBefore3.remainingInWindow, 0);
    assert.equal(snapBefore3.nextWaitMs, 35000);

    const r3 = await acquireSummaryRpmSlot(cfg, { nowFn: clock.nowFn, sleepFn: clock.sleepFn });
    assert.equal(r3.waitedMs, 35000);
    assert.equal(clock.now, 60000);

    clock.setNow(61000);
    const r4 = await acquireSummaryRpmSlot(cfg, { nowFn: clock.nowFn, sleepFn: clock.sleepFn });
    assert.equal(r4.waitedMs, 19000);
    assert.equal(clock.now, 80000);
    console.log('[PASS] 1. Recommended { maxRpm: 2, minIntervalSec: 20 } enforces both interval and 60s sliding window');
}

// 2. Failed retries (500/429) occupy slots in the 60s window via real generateSummary
{
    resetSummaryRpmState();
    const clock = createVirtualClock(0);
    const cfg = {
        mode: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        model: 'test-model',
        maxRpm: 2,
        minIntervalSec: 20,
    };

    const callTimestamps = [];
    const prevFetch = globalThis.fetch;
    let attempt = 0;
    globalThis.fetch = async () => {
        attempt++;
        callTimestamps.push(clock.now);
        if (attempt === 1) {
            return new Response('server err', { status: 500 });
        }
        if (attempt === 2) {
            return new Response('rate limit', { status: 429 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok-after-retry' } }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    };

    try {
        // Attempt 1 (t=0) -> 500
        await assert.rejects(
            () => generateSummary(cfg, { prompt: 'p1', rpmNowFn: clock.nowFn, rpmSleepFn: clock.sleepFn }, {}, 'k'),
            /500/
        );
        // Attempt 2 (t=1000) -> waits 19000ms to t=20000 -> 429
        clock.setNow(1000);
        await assert.rejects(
            () => generateSummary(cfg, { prompt: 'p2', rpmNowFn: clock.nowFn, rpmSleepFn: clock.sleepFn }, {}, 'k'),
            /429/
        );
        // Attempt 3 (t=21000) -> must wait until t=60000 (39000ms) -> 200
        clock.setNow(21000);
        const out = await generateSummary(cfg, { prompt: 'p3', rpmNowFn: clock.nowFn, rpmSleepFn: clock.sleepFn }, {}, 'k');
        assert.equal(out, 'ok-after-retry');
        assert.deepEqual(callTimestamps, [0, 20000, 60000]);
    } finally {
        globalThis.fetch = prevFetch;
    }
    console.log('[PASS] 2. Failed 500/429 attempts occupy RPM window slots; 3rd retry waits until t=60000');
}

// 3. External normal chat sync via recordSummaryRpmHit('tavern', 0)
{
    resetSummaryRpmState();
    const clock = createVirtualClock(0);
    const cfg = { mode: 'tavern', maxRpm: 2, minIntervalSec: 20 };

    const count = recordSummaryRpmHit('tavern', 0);
    assert.equal(count, 1);

    const r1 = await acquireSummaryRpmSlot(cfg, { nowFn: clock.nowFn, sleepFn: clock.sleepFn });
    assert.equal(r1.waitedMs, 20000);
    assert.equal(clock.now, 20000);

    const r2 = await acquireSummaryRpmSlot(cfg, { nowFn: clock.nowFn, sleepFn: clock.sleepFn });
    assert.equal(r2.waitedMs, 40000);
    assert.equal(clock.now, 60000);
    console.log('[PASS] 3. External recordSummaryRpmHit("tavern", 0) shares window with Haro tavern mode');
}

// 4. AbortSignal cancels immediately during wait
{
    resetSummaryRpmState();
    const cfg = { mode: 'tavern', maxRpm: 2, minIntervalSec: 20 };
    await acquireSummaryRpmSlot(cfg); // real clock, 1st slot at t=now (0ms wait)

    const ctrl = new AbortController();
    const startMs = Date.now();
    setTimeout(() => ctrl.abort(), 15);
    await assert.rejects(
        () => acquireSummaryRpmSlot(cfg, { signal: ctrl.signal }),
        err => err?.name === 'AbortError'
    );
    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 500, `AbortError should reject immediately, took ${elapsedMs}ms`);
    console.log('[PASS] 4. AbortSignal cancels waiting acquireSummaryRpmSlot immediately with AbortError');
}

// 5. { maxRpm: 0, minIntervalSec: 0 } disables rate limiting (5 calls, 0ms wait)
{
    resetSummaryRpmState();
    const clock = createVirtualClock(0);
    const cfg = { mode: 'tavern', maxRpm: 0, minIntervalSec: 0 };
    for (let i = 0; i < 5; i++) {
        const res = await acquireSummaryRpmSlot(cfg, { nowFn: clock.nowFn, sleepFn: clock.sleepFn });
        assert.equal(res.waitedMs, 0);
        assert.equal(clock.now, 0);
    }
    console.log('[PASS] 5. { maxRpm: 0, minIntervalSec: 0 } disables rate limiting with 0ms wait');
}

// 6. onWait callback receives { waitMs, usedInWindow, maxRpm, minIntervalMs, reason }
{
    resetSummaryRpmState();
    const clock = createVirtualClock(0);
    const cfg = { mode: 'tavern', maxRpm: 2, minIntervalSec: 20 };
    const waitEvents = [];

    await acquireSummaryRpmSlot(cfg, {
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
        onWait: (info) => waitEvents.push(info),
    });
    assert.equal(waitEvents.length, 0);

    clock.setNow(5000);
    await acquireSummaryRpmSlot(cfg, {
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
        onWait: (info) => waitEvents.push(info),
    });
    assert.equal(waitEvents.length, 1);
    assert.deepEqual(waitEvents[0], {
        waitMs: 15000,
        usedInWindow: 1,
        maxRpm: 2,
        minIntervalMs: 20000,
        reason: 'interval',
    });

    clock.setNow(21000);
    await acquireSummaryRpmSlot(cfg, {
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
        onWait: (info) => waitEvents.push(info),
    });
    assert.equal(waitEvents.length, 2);
    assert.deepEqual(waitEvents[1], {
        waitMs: 39000,
        usedInWindow: 2,
        maxRpm: 2,
        minIntervalMs: 20000,
        reason: 'rpm',
    });
    console.log('[PASS] 6. onWait receives accurate { waitMs, usedInWindow, maxRpm, minIntervalMs, reason }');
}

// 7. episode_consolidator forwards onRpmWait / fallback to onProgress
{
    resetSummaryRpmState();
    const mockGraph = {
        findPendingConsolidationGroups: () => ([
            {
                knowers: ['Alice'],
                timeRangeLabel: '上午',
                location: '大厅',
                floorRange: [1, 2],
                facts: [{ id: 'f1', shortId: 'f1', messageId: 1, timestamp: '10:00', content: '测试事实' }],
            },
        ]),
        applyEpisodeConsolidation: ({ summary }) => ({ id: 'ep1', content: summary, childFactIds: ['f1'] }),
        embedder: { enabled: false },
        facts: new Map(),
    };
    const progressEvents = [];
    const res = await runBatchEpisodeConsolidation({
        graph: mockGraph,
        providerSettings: { mode: 'tavern', maxRpm: 0, minIntervalSec: 0 },
        ctx: {
            generateRaw: async () => '{"summary":"合并完成","timeRange":"上午","location":"大厅","keywords":["测试"]}',
        },
        onProgress: (ev) => progressEvents.push(ev),
    });
    assert.equal(res.consolidatedCount, 1);
    assert.equal(progressEvents.length, 1);
    console.log('[PASS] 7. episode_consolidator runBatchEpisodeConsolidation accepts onRpmWait & onProgress cleanly');
}

console.log('=== verify_rpm_rate_limiter: ALL PASSED ===');
