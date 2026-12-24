import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as providerApi from '../provider_api.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as episodeConsolidator from '../episode_consolidator.js';

const projectRoot = new URL('../', import.meta.url);
const rawIndexSource = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');

function buildDeltaBlock(summary, factContent, time = '08:00') {
    const payload = {
        time,
        location: '医务室门外',
        present: ['林晓'],
        summary,
        facts: [
            {
                id: 'f1',
                content: factContent,
                who: ['林晓'],
                type: 'event'
            }
        ],
        grants: [
            {
                npc: '林晓',
                factId: 'f1',
                certainty: 'observed',
                source: '亲眼所见'
            }
        ]
    };
    return `\n<ta_graph_delta>\n${JSON.stringify(payload)}\n</ta_graph_delta>`;
}

// ============================================================================
// Part 1: Issue #67 (Swipe new branch / Regenerate / No-delta rollback)
// ============================================================================
{
    let source = rawIndexSource
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const handlers = new Map();
    const prompts = new Map();
    const sessionStore = new Map();
    const mockStorage = {
        getItem(k) { return sessionStore.has(k) ? sessionStore.get(k) : null; },
        setItem(k, v) { sessionStore.set(k, String(v)); },
        removeItem(k) { sessionStore.delete(k); }
    };
    globalThis.localStorage = mockStorage;
    globalThis.sessionStorage = mockStorage;

    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 8,
            maskAbsentHistory: true,
            isolationMode: 'cache_friendly',
            steppedWindow: true,
            maxPromptChars: 3200
        }
    };

    const chatMetadata = {};
    const chat = [];
    // Populate 0..601 so index 602 is valid
    for (let i = 0; i < 602; i++) {
        chat.push({
            is_user: i % 2 === 0,
            is_system: false,
            name: i % 2 === 0 ? 'User' : '林晓',
            mes: `第${i}楼正文`,
            swipe_id: 0
        });
    }

    const context = {
        chatId: 'chat-issue-67',
        name2: '剧团总卡',
        characters: [{ name: '剧团总卡' }],
        chat,
        chatMetadata,
        saveMetadata: async () => {},
        saveChat: async () => {}
    };

    let readyPromise;
    function jquery(arg) {
        if (typeof arg === 'function') {
            readyPromise = Promise.resolve().then(arg);
            return;
        }
        return {
            length: 0,
            on() { return this; },
            val() { return this; },
            text() { return this; },
            prop() { return this; },
            insertAdjacentHTML() {}
        };
    }

    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));

    const sandbox = {
        ...backfill,
        ...providerApi,
        ...ghostHide,
        ...backendSync,
        ...episodeConsolidator,
        mountMemoryWand: () => true,
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        console,
        URL,
        Map,
        Set,
        JSON,
        Math,
        Number,
        Array,
        String,
        Boolean,
        Promise,
        RegExp,
        Object,
        Error,
        Date,
        setTimeout,
        clearTimeout,
        localStorage: mockStorage,
        sessionStorage: mockStorage,
        toastr: undefined,
        jQuery: jquery,
        extension_settings: settings,
        eventSource: {
            on: (event, handler) => handlers.set(event, handler),
            removeListener: () => {},
            makeLast: () => {}
        },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_EDITED: 'message_edited',
            MESSAGE_SWIPED: 'message_swiped',
            MESSAGE_DELETED: 'message_deleted',
            SETTINGS_UPDATED: 'settings_updated'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (key, value) => prompts.set(key, value),
        getRequestHeaders: () => ({}),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class {
            async loadGraph() { return null; }
            async saveGraph() {}
        },
        EmbeddingService,
        LongTermEpistemicGraph: class { constructor() { return graphInstance; } },
        importGraphJsonImpl: async () => ({}),
        exportGraphJsonImpl: () => '{}',
        navigator: { clipboard: { writeText: async () => {} } },
        window: {
            location: { pathname: '/' },
            registerEpistemicGraphInterceptor: () => {}
        },
        document: {
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => []
        }
    };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;

    vm.runInNewContext(source, sandbox);
    await readyPromise;

    const onMessageReceived = handlers.get('message_received');
    const onMessageSwiped = handlers.get('message_swiped');
    assert.equal(typeof onMessageReceived, 'function', 'MESSAGE_RECEIVED handler must be registered');
    assert.equal(typeof onMessageSwiped, 'function', 'MESSAGE_SWIPED handler must be registered');

    // Trigger CHAT_CHANGED first so activeGraphChatId syncs cleanly
    const onChatChanged = handlers.get('chat_changed');
    if (onChatChanged) await onChatChanged('chat-issue-67');

    // Scene A: F602 receives Swipe 0, then user generates Swipe 1 directly via MESSAGE_RECEIVED(602)
    chat[602] = {
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 0,
        mes: '正文A' + buildDeltaBlock('门外观察窗旁守候', '林晓在门外观察窗旁守候', '08:00')
    };
    await onMessageReceived(602);

    const factsAfterSwipe0 = Array.from(graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 602);
    assert.equal(factsAfterSwipe0.length, 1, 'F602 Swipe 0 must produce 1 core fact');
    assert.equal(factsAfterSwipe0[0].content, '林晓在门外观察窗旁守候');

    // User clicks right arrow to generate Swipe 1 -> ST fires MESSAGE_RECEIVED(602) directly without MESSAGE_SWIPED
    chat[602] = {
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 1,
        mes: '正文B' + buildDeltaBlock('退到门口走廊等候', '林晓退到门口走廊等候', '08:05')
    };
    await onMessageReceived(602);

    const factsAfterSwipe1 = Array.from(graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 602);
    assert.equal(factsAfterSwipe1.length, 1, 'F602 Swipe 1 must have ONLY 1 fact (old Swipe 0 rolled back)');
    assert.equal(factsAfterSwipe1[0].content, '林晓退到门口走廊等候');
    const eventsAfterSwipe1 = Array.from(graphInstance.events.values()).filter(ev => !ev.backfill && ev.messageId === 602);
    assert.equal(eventsAfterSwipe1.length, 1, 'F602 Swipe 1 must have ONLY 1 event');
    assert.equal(eventsAfterSwipe1[0].summary, '退到门口走廊等候');

    // Now simulate MESSAGE_SWIPED(602) switching back to swipe_id = 0 -> lossless restore of Swipe 0
    chat[602] = {
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 0,
        mes: '正文A' + buildDeltaBlock('门外观察窗旁守候', '林晓在门外观察窗旁守候', '08:00')
    };
    await onMessageSwiped(602);

    const factsRestored0 = Array.from(graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 602);
    assert.equal(factsRestored0.length, 1, 'Switching back to Swipe 0 must restore exactly 1 fact');
    assert.equal(factsRestored0[0].content, '林晓在门外观察窗旁守候');
    assert.ok(!factsRestored0.some(f => f.content.includes('走廊等候')), 'Restored Swipe 0 must not contain Swipe 1');
    console.log('[PASS] #67 Scene A: Swipe new branch rolls back old branch & MESSAGE_SWIPED restores Swipe 0 losslessly');

    // Scene B: In-place Regenerate overwriting same swipe_id = 0 with new text -> old memory rolled back, no duplicate
    chat[602] = {
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 0,
        mes: '正文C（原地重生成）' + buildDeltaBlock('转身离开医务室', '林晓转身离开医务室', '08:10')
    };
    await onMessageReceived(602);

    const factsAfterRegen = Array.from(graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 602);
    assert.equal(factsAfterRegen.length, 1, 'In-place regenerate on same swipe_id must roll back old fact without stacking');
    assert.equal(factsAfterRegen[0].content, '林晓转身离开医务室');
    console.log('[PASS] #67 Scene B: In-place regenerate on same swipe_id rolls back old memory cleanly');

    // Scene C: New Swipe without <ta_graph_delta> -> old branch still rolled back and persisted
    chat[602] = {
        is_user: false,
        is_system: false,
        name: '林晓',
        swipe_id: 2,
        mes: '正文D（新Swipe漏写delta，纯叙事文本）'
    };
    await onMessageReceived(602);

    const factsAfterNoDelta = Array.from(graphInstance.facts.values()).filter(f => !f.isEpisode && f.messageId === 602);
    const eventsAfterNoDelta = Array.from(graphInstance.events.values()).filter(ev => !ev.backfill && ev.messageId === 602);
    assert.equal(factsAfterNoDelta.length, 0, 'New swipe without delta must still roll back old branch facts');
    assert.equal(eventsAfterNoDelta.length, 0, 'New swipe without delta must still roll back old branch events');
    const backup = chatMetadata.epistemic_graph_backup_v1;
    assert.ok(backup && backup.graph, 'Persisted graph backup must be written after no-delta swipe');
    const persistedFacts602 = (backup.graph.facts || []).filter(([, f]) => !f.isEpisode && f.messageId === 602);
    const persistedEvents602 = (backup.graph.events || []).filter(([, ev]) => !ev.backfill && ev.messageId === 602);
    assert.equal(persistedFacts602.length, 0, 'Persisted graph backup must not retain rolled-back old branch facts after no-delta swipe');
    assert.equal(persistedEvents602.length, 0, 'Persisted graph backup must not retain rolled-back old branch events after no-delta swipe');
    console.log('[PASS] #67 Scene C: New swipe without <ta_graph_delta> rolls back old branch and persists');
}

// ============================================================================
// Part 2: Issue #68 (400 missing thought_signature / upstream_error fallback)
// ============================================================================
{
    const { requestWithBackoff } = episodeConsolidator;

    // Scene A: HTTP 400 missing thought_signature under takeover switches to bypassTransAmFetch = true and succeeds
    {
        const seenBypass = [];
        let calls = 0;
        const result = await requestWithBackoff(
            async ({ bypassTransAmFetch }) => {
                seenBypass.push(bypassTransAmFetch);
                calls++;
                if (calls === 1) {
                    throw Object.assign(new Error('HTTP 400: Function call is missing a thought_signature'), { status: 400 });
                }
                return { ok: true };
            },
            {
                initialBypassTransAmFetch: false,
                supportsTakeover502Fallback: true,
                delayFn: async () => {}
            }
        );
        assert.deepEqual(result, { ok: true });
        assert.deepEqual(seenBypass, [false, true], '400 missing thought_signature under takeover must switch to bypassTransAmFetch=true');
        console.log('[PASS] #68 Scene A: 400 missing thought_signature switches to bypassTransAmFetch=true and succeeds');
    }

    // Scene B1: upstream_error / 流式传输状态异常 under takeover switches to bypassTransAmFetch = true and succeeds
    for (const errMsg of ['HTTP 400: upstream_error from gateway', '流式传输状态异常']) {
        const seenBypass = [];
        let calls = 0;
        const result = await requestWithBackoff(
            async ({ bypassTransAmFetch }) => {
                seenBypass.push(bypassTransAmFetch);
                calls++;
                if (calls === 1) {
                    throw Object.assign(new Error(errMsg), { status: 400 });
                }
                return { ok: errMsg };
            },
            {
                initialBypassTransAmFetch: false,
                supportsTakeover502Fallback: true,
                delayFn: async () => {}
            }
        );
        assert.deepEqual(result, { ok: errMsg });
        assert.deepEqual(seenBypass, [false, true], `${errMsg} must switch to bypassTransAmFetch=true`);
    }

    // Scene B2: initialBypassTransAmFetch: true + ordinary HTTP 400 throws immediately without retrying
    {
        let calls = 0;
        await assert.rejects(
            () => requestWithBackoff(
                async () => {
                    calls++;
                    throw Object.assign(new Error('HTTP 400: bad request'), { status: 400 });
                },
                {
                    initialBypassTransAmFetch: true,
                    supportsTakeover502Fallback: true,
                    delayFn: async () => {}
                }
            ),
            /HTTP 400: bad request/
        );
        assert.equal(calls, 1, 'HTTP 400 when already bypassTransAmFetch=true must throw immediately without retry');
        console.log('[PASS] #68 Scene B: upstream_error / 流式传输状态异常 switches to bypass, while already-bypass HTTP 400 throws immediately');
    }

    // Scene C: index.js backfill isToolCallDiscardError also matches thought_signature / function call / upstream_error / 流式传输状态异常
    {
        const match = rawIndexSource.match(/const isToolCallDiscardError = err =>[\s\S]*?;\r?\n/);
        assert.ok(match, 'index.js must define isToolCallDiscardError');
        const fn = new Function(`return (${match[0].replace(/^const isToolCallDiscardError = /, '').replace(/;\r?\n$/, '')});`)();
        assert.equal(fn(Object.assign(new Error('HTTP 400: Function call is missing a thought_signature'), { status: 400 })), true);
        assert.equal(fn(new Error('invalid function call payload')), true);
        assert.equal(fn(new Error('upstream_error occurred')), true);
        assert.equal(fn(new Error('流式传输状态异常')), true);
        assert.equal(fn(Object.assign(new Error('HTTP 400: unrelated validation error'), { status: 400 })), false);
        console.log('[PASS] #68 Scene C: index.js backfill isToolCallDiscardError covers thought_signature / function call / upstream_error');
    }
}

console.log('=== verify_issues_67_68_swipe_and_takeover: ALL PASSED ===');
