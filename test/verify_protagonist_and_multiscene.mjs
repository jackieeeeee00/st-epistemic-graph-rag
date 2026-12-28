import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { EmbeddingService } from '../embedding_service.js';
import { renderStatusBarHtml } from '../status_bar.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const memoryPanelJs = fs.readFileSync(path.join(__dirname, '../memory_panel.js'), 'utf8');

console.log('=== 验证主角状态栏/记忆视角与单回合跨场景 ACTOR 授权及防读心红线 ===');

// ---------------------------------------------------------------------------
// Minimal DOM stub for offline VM testing (memory_panel.js)
// ---------------------------------------------------------------------------
const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);

function decodeEntities(str) {
    return String(str || '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

class MiniElement {
    constructor(tagName, attrs = {}) {
        this.tagName = tagName.toUpperCase();
        this.attrs = {};
        this.children = [];
        this.parentElement = null;
        this.listeners = new Map();
        this._text = '';
        this.isConnected = true;
        this.disabled = false;
        this.checked = false;
        this.hidden = false;
        this.open = false;
        this._value = undefined;
        this.title = '';
        this.placeholder = '';
        this.tabIndex = 0;
        this.style = {};

        this.dataset = new Proxy({}, {
            get: (_, prop) => {
                const attrName = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
                return this.attrs[attrName];
            },
            set: (_, prop, val) => {
                const attrName = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
                this.attrs[attrName] = String(val);
                return true;
            }
        });

        this.classList = {
            _list: () => (this.attrs.class || '').split(/\s+/).filter(Boolean),
            add: (...cls) => {
                const set = new Set(this.classList._list());
                cls.forEach(c => set.add(c));
                this.attrs.class = [...set].join(' ');
            },
            remove: (...cls) => {
                const set = new Set(this.classList._list());
                cls.forEach(c => set.delete(c));
                this.attrs.class = [...set].join(' ');
            },
            toggle: (c, force) => {
                const has = this.classList._list().includes(c);
                const want = force === undefined ? !has : Boolean(force);
                if (want) this.classList.add(c);
                else this.classList.remove(c);
                return want;
            },
            contains: c => this.classList._list().includes(c)
        };

        for (const [k, v] of Object.entries(attrs)) {
            this.setAttribute(k, v);
        }
    }

    get id() { return this.attrs.id || ''; }
    set id(v) { this.attrs.id = String(v); }
    get className() { return this.attrs.class || ''; }
    set className(v) { this.attrs.class = String(v); }

    get value() {
        if (this.tagName === 'SELECT') {
            if (this._value !== undefined) return this._value;
            const opts = this.querySelectorAll('option');
            const sel = opts.find(o => o.attrs.selected !== undefined) || opts[0];
            return sel ? sel.value : '';
        }
        if (this._value !== undefined) return this._value;
        return this.attrs.value ?? '';
    }

    set value(v) {
        this._value = String(v ?? '');
        this.attrs.value = this._value;
    }

    get textContent() {
        if (!this.children.length) return this._text;
        return this._text + this.children.map(c => c.textContent).join('');
    }

    set textContent(v) {
        this.children = [];
        this._text = String(v ?? '');
    }

    get innerHTML() {
        return this._rawHtml || this.textContent;
    }

    set innerHTML(html) {
        this._rawHtml = String(html || '');
        this._text = '';
        this.children = [];
        this._value = undefined;
        const parsed = parseHtmlFragment(this._rawHtml);
        for (const child of parsed) this.appendChild(child);
    }

    setAttribute(name, value) {
        const key = name.toLowerCase();
        const val = value === undefined ? '' : String(value);
        this.attrs[key] = val;
        if (key === 'hidden') this.hidden = true;
        if (key === 'disabled') this.disabled = true;
        if (key === 'checked') this.checked = true;
        if (key === 'open') this.open = true;
        if (key === 'value') this._value = val;
        if (key === 'placeholder') this.placeholder = val;
        if (key === 'title') this.title = val;
    }

    removeAttribute(name) {
        const key = name.toLowerCase();
        delete this.attrs[key];
        if (key === 'hidden') this.hidden = false;
        if (key === 'disabled') this.disabled = false;
        if (key === 'checked') this.checked = false;
        if (key === 'open') this.open = false;
    }

    getAttribute(name) {
        const key = name.toLowerCase();
        return key in this.attrs ? this.attrs[key] : null;
    }

    hasAttribute(name) {
        return name.toLowerCase() in this.attrs;
    }

    appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
    }

    insertBefore(child, refNode) {
        child.parentElement = this;
        const idx = this.children.indexOf(refNode);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
    }

    append(...nodes) {
        for (const n of nodes) this.appendChild(n);
    }

    remove() {
        this.isConnected = false;
        if (this.parentElement) {
            this.parentElement.children = this.parentElement.children.filter(c => c !== this);
            this.parentElement = null;
        }
    }

    focus() {}
    click() { return this.dispatch('click', this); }

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }

    removeEventListener(type, fn) {
        if (!this.listeners.has(type)) return;
        this.listeners.set(type, this.listeners.get(type).filter(f => f !== fn));
    }

    async dispatch(type, target = this, extra = {}) {
        const event = { type, target, preventDefault() {}, ...extra };
        let cur = target;
        const chain = [];
        while (cur) {
            chain.push(cur);
            cur = cur.parentElement;
        }
        for (const node of chain) {
            const fns = node.listeners.get(type) || [];
            for (const fn of fns) {
                await fn(event);
            }
        }
    }

    matches(selector) {
        return selector.split(',').some(part => matchSelectorPath(this, part.trim()));
    }

    closest(selector) {
        let cur = this;
        while (cur) {
            if (cur.matches(selector)) return cur;
            cur = cur.parentElement;
        }
        return null;
    }

    querySelectorAll(selector) {
        const results = [];
        const parts = selector.split(',').map(s => s.trim());
        const walk = node => {
            for (const child of node.children) {
                if (parts.some(p => matchSelectorPath(child, p))) results.push(child);
                walk(child);
            }
        };
        walk(this);
        return results;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }
}

function matchSimple(el, sel) {
    if (!sel) return false;
    let rest = sel;
    const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch) {
        if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
        rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
        if (rest.startsWith('#')) {
            const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
            if (!m || el.id !== m[1]) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith('.')) {
            const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
            if (!m || !el.classList.contains(m[1])) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith('[')) {
            const m = rest.match(/^\[([^=\]]+)(?:="([^"]*)")?\]/);
            if (!m) return false;
            const attrName = m[1].toLowerCase();
            if (!(attrName in el.attrs)) return false;
            if (m[2] !== undefined && el.attrs[attrName] !== m[2]) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith(':checked')) {
            if (!el.checked) return false;
            rest = rest.slice(':checked'.length);
        } else {
            return false;
        }
    }
    return true;
}

function matchSelectorPath(el, selector) {
    const tokens = selector.trim().split(/\s+/);
    if (!matchSimple(el, tokens[tokens.length - 1])) return false;
    if (tokens.length === 1) return true;
    let cur = el.parentElement;
    let idx = tokens.length - 2;
    while (cur && idx >= 0) {
        if (matchSimple(cur, tokens[idx])) idx--;
        cur = cur.parentElement;
    }
    return idx < 0;
}

function parseAttributes(attrStr) {
    const attrs = {};
    const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
        attrs[m[1]] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
    }
    return attrs;
}

function parseHtmlFragment(html) {
    const root = new MiniElement('div');
    const stack = [root];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
        if (m[0].startsWith('<!--')) continue;
        if (m[1]) {
            const closeTag = m[1].toUpperCase();
            while (stack.length > 1) {
                const top = stack.pop();
                if (top.tagName === closeTag) break;
            }
        } else if (m[2]) {
            const tag = m[2].toLowerCase();
            const selfClosing = m[3].trim().endsWith('/') || VOID_TAGS.has(tag);
            const attrText = m[3].replace(/\/\s*$/, '');
            const el = new MiniElement(tag, parseAttributes(attrText));
            stack[stack.length - 1].appendChild(el);
            if (!selfClosing) stack.push(el);
        } else if (m[4]) {
            const txt = decodeEntities(m[4]);
            if (txt.trim()) stack[stack.length - 1]._text += txt;
        }
    }
    return root.children;
}

// ---------------------------------------------------------------------------
// 1. 主角状态快照与旧档案空壳净化
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    // 模拟旧存档：无 participants、无 statusDelta，主角仅被 relationDelta 塞进 graph.npcs
    await g.ingestEvent({
        event: {
            id: 'evt_legacy_prot',
            messageId: 1,
            timestamp: '第1天·夜',
            location: '废弃营地'
        },
        relationDelta: [
            { from: '蕾娜', to: '空条以诺', label: '警惕地保持距离' }
        ]
    });
    assert.ok(g.npcs.has('空条以诺'), '旧存档模拟前提：主角已被 relationDelta 写入 graph.npcs');

    let snap = g.getEffectiveStatusSnapshot({
        protagonistName: '空条以诺',
        userNames: new Set(['空条以诺', 'User'])
    });
    assert.ok(!snap.npcs.some(n => n.id === '空条以诺' || n.name === '空条以诺'), 'npcs 绝不应包含主角空壳');
    assert.ok(!snap.presentNpcIds.includes('空条以诺'), 'presentNpcIds 绝不应包含主角');
    assert.ok(snap.protagonist, 'protagonist 快照应非空');
    assert.equal(snap.protagonist.name, '空条以诺');
    assert.equal(snap.protagonist.location, '废弃营地');
    assert.equal(snap.protagonist.locationInherited, true);
    assert.equal(snap.protagonist.relationCount, 1);
    assert.equal(snap.protagonist.hasStatusData, false);

    await g.ingestEvent({
        event: {
            id: 'evt_prot_status',
            messageId: 2,
            timestamp: '第1天·夜',
            location: '废弃营地',
            participants: []
        },
        statusDelta: {
            '空条以诺': { outfit: '暗银旅袍', mood: '警觉' }
        }
    });
    const overrideRes = g.setManualStatusOverride('空条以诺', 'goal', '清剿营地');
    assert.equal(overrideRes.ok, true);
    snap = g.getEffectiveStatusSnapshot({
        protagonistName: '空条以诺',
        userNames: new Set(['空条以诺', 'User'])
    });
    assert.equal(snap.protagonist.outfit, '暗银旅袍');
    assert.equal(snap.protagonist.mood, '警觉');
    assert.equal(snap.protagonist.goal, '清剿营地');
    assert.equal(snap.protagonist.hasStatusData, true);
    assert.ok(snap.protagonist.overriddenFields.includes('goal'));
    assert.ok(!snap.npcs.some(n => n.id === '空条以诺' || n.name === '空条以诺'), '有主角状态后仍不得混入 npcs');

    g.clearManualStatusOverride('空条以诺', 'goal');
    snap = g.getEffectiveStatusSnapshot({
        protagonistName: '空条以诺',
        userNames: new Set(['空条以诺', 'User'])
    });
    assert.equal(snap.protagonist.goal, '');
    assert.ok(!snap.protagonist.overriddenFields.includes('goal'));
    console.log('[PASS] 1. 主角状态快照、旧存档空壳净化、状态增量与手工覆写水位线');
}

// ---------------------------------------------------------------------------
// 2. 状态栏前端渲染（主角芯片/主角卡片/同步场景/关系表/空图态）
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: {
            id: 'evt_sbar_1',
            messageId: 1,
            timestamp: '第2天·晨',
            location: '废弃营地',
            participants: ['蕾娜']
        },
        facts: [
            {
                id: 'f_sbar_1',
                content: '空条以诺在废弃营地整顿装备。',
                entities: ['空条以诺'],
                keywords: ['整顿']
            }
        ],
        relationDelta: [
            { from: '蕾娜', to: '空条以诺', label: '勉强合作' }
        ]
    });
    const snap = g.getEffectiveStatusSnapshot({
        protagonistName: '空条以诺',
        userNames: new Set(['空条以诺', 'User'])
    });
    assert.ok(snap.protagonist && snap.protagonist.name === '空条以诺');
    assert.ok(snap.protagonist.location === '废弃营地');
    assert.ok(!snap.npcs.some(n => n.name === '空条以诺'));

    const vmView = {
        enabled: true,
        hasActiveChat: true,
        chatId: 'chat-protag-sbar',
        storyTime: snap.storyTime,
        location: snap.location,
        npcs: snap.npcs,
        presentNpcIds: snap.presentNpcIds,
        relations: snap.relations,
        coreFacts: snap.coreFacts,
        protagonist: snap.protagonist,
        factCount: 1
    };
    const html = renderStatusBarHtml(vmView, { expanded: true, activeTab: 'npcs', showAllNpcs: true });
    assert.match(html, /eg-sbar-chip--protagonist/);
    assert.match(html, /data-protagonist-card="1"/);
    assert.match(html, /eg-sbar-badge--protagonist">主角</);
    assert.match(html, /data-npc-id="__USER__"/);
    assert.match(html, /同步场景/);
    assert.match(html, /蕾娜/);
    assert.match(html, /空条以诺/);

    const npcsPanel = html.slice(
        html.indexOf('data-sbar-panel="npcs"'),
        html.indexOf('data-sbar-panel="relations"')
    );
    assert.ok(npcsPanel.includes('data-protagonist-card="1"'));
    assert.equal((npcsPanel.match(/data-npc-card="__USER__"/g) || []).length, 1, 'npcs 面板中主角应作为唯一主角卡片出现');
    assert.equal((npcsPanel.match(/data-npc-card="空条以诺"/g) || []).length, 0, 'npcs 面板中不得重复渲染主角同名 NPC 卡片');
    assert.equal((npcsPanel.match(/class="eg-sbar-npc-card is-absent/g) || []).length, 0, '不应再渲染空壳离场主角 NPC 卡片');
    assert.equal((npcsPanel.match(/<article class="eg-sbar-npc-card [^"]*" data-npc-id="蕾娜"/g) || []).length, 1, '蕾娜应作为 NPC 卡片渲染');

    const relHtml = renderStatusBarHtml(vmView, { expanded: true, activeTab: 'relations' });
    assert.match(relHtml, /蕾娜/);
    assert.match(relHtml, /空条以诺/);
    assert.match(relHtml, /勉强合作/);

    const emptyHtml = renderStatusBarHtml({
        enabled: true,
        hasActiveChat: true,
        storyTime: '',
        location: '',
        npcs: [],
        presentNpcIds: [],
        relations: [],
        coreFacts: [],
        protagonist: null
    }, { expanded: true, activeTab: 'npcs' });
    assert.match(emptyHtml, /等待首轮剧情同步/);
    assert.equal(emptyHtml.includes('data-protagonist-card'), false, '空图态不得渲染主角卡');
    console.log('[PASS] 2. 状态栏主角芯片/卡片/同步场景标记、关系表与空图态渲染');
}

// ---------------------------------------------------------------------------
// 3. 记忆中心全量事实与主角视角（index.js 桥接 + memory_panel.js VM）
// ---------------------------------------------------------------------------
let bridgeAllFacts = null;
let bridgeProtagonist = null;
{
    const projectRoot = new URL('../', import.meta.url);
    let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
    source = source
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));

    const prompts = new Map();
    const handlers = new Map();
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            statusBarEnabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 8,
            maskAbsentHistory: true,
            isolationMode: 'strict',
            steppedWindow: true
        }
    };
    const context = {
        chatId: 'protag-bridge-chat',
        groupId: null,
        name1: '空条以诺',
        name2: '合集·单人版',
        characters: [{ name: '合集·单人版' }],
        chatMetadata: {},
        chat: [
            { is_user: true, is_system: false, name: '空条以诺', mes: '清点完背包就出发。' }
        ]
    };
    let readyPromise;
    function jquery(arg) {
        if (typeof arg === 'function') {
            readyPromise = Promise.resolve().then(arg);
            return;
        }
        return {
            length: 1,
            on() { return this; },
            val() { return this; },
            text() { return this; },
            attr() { return this; },
            prop() { return false; },
            insertAdjacentHTML() {}
        };
    }
    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        createStatusBarController: () => ({
            mount: () => true,
            unmount: () => {},
            update: () => {},
            collapse: () => {},
            expand: () => {}
        }),
        mountMemoryWand: () => true,
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        toggleMemoryCenter: () => {},
        createHaroFab: () => ({ mount() { return true; }, setVisible() {}, sync() {} }),
        ensureDisplayHideRegex: () => {},
        runBatchEpisodeConsolidation: async () => ({}),
        listWorldbookSeedEntries: async () => [],
        previewWorldbookSeed: async () => ({}),
        importWorldbookSeed: async () => ({}),
        generateSummary: async () => '',
        normalizeProviderConfig: x => x,
        setSessionApiKey: () => {},
        testProviderApi: async () => ({}),
        fetchProviderModels: async () => [],
        detectTransAmKernel: () => false,
        isTransAmPluginToolDisabled: () => false,
        buildBackfillSystemPrompt: () => '',
        detectProviderModelInfo: () => ({}),
        buildExportFilename: () => 'graph.json',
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
        toastr: undefined,
        jQuery: jquery,
        extension_settings: settings,
        eventSource: { on: (event, handler) => handlers.set(event, handler) },
        event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received' },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (key, value) => prompts.set(key, value),
        getRequestHeaders: () => ({}),
        saveSettings: () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class {
            async loadGraph() { return null; }
            async saveGraph() {}
        },
        EmbeddingService: class { async embedText() { return null; } },
        LongTermEpistemicGraph: class { constructor() { return graphInstance; } },
        importGraphJsonImpl: async () => ({}),
        exportGraphJsonImpl: () => '{}',
        document: { getElementById: () => null, querySelector: () => null },
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        clearTimeout: () => {},
        globalThis: null
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'index.js' });
    await readyPromise;
    // index.js 初始化阶段会 graph.deserialize({}) 清空预注入数据，故在初始化完成后再注入夹具
    await graphInstance.registerNpc('蕾娜', '蕾娜', []);
    await graphInstance.ingestEvent({
        event: {
            id: 'evt_bridge_npc',
            messageId: 1,
            timestamp: '第1天·晨',
            location: '营地',
            participants: ['蕾娜']
        },
        facts: [
            {
                id: 'f_npc_known',
                content: '蕾娜把铜钥匙交给空条以诺。',
                entities: ['蕾娜', '空条以诺'],
                keywords: ['铜钥匙']
            }
        ],
        epistemicGrants: [
            { npcId: '蕾娜', factId: 'f_npc_known', sourceType: 'ACTOR' }
        ]
    });
    await graphInstance.ingestEvent({
        event: {
            id: 'evt_bridge_solo',
            messageId: 2,
            timestamp: '第1天·午',
            location: '营地',
            participants: []
        },
        facts: [
            {
                id: 'f_solo_protag',
                content: '空条以诺独自在营地清点背包。',
                entities: ['空条以诺'],
                keywords: ['清点']
            },
            {
                id: 'f_secret_orphan',
                content: '黑曜石徽章被藏在祭坛下。',
                entities: ['黑曜石徽章'],
                keywords: ['祭坛'],
                isSecret: true
            }
        ],
        epistemicGrants: []
    });

    const wandActions = vm.runInContext('wandActions', sandbox);
    bridgeAllFacts = wandActions.inspectAllFacts();
    bridgeProtagonist = wandActions.inspectProtagonist();

    assert.equal(bridgeAllFacts.totalCount, 3, 'inspectAllFacts 必须返回 100% 全部事实（0 隐身）');
    const allIds = new Set(bridgeAllFacts.items.map(i => i.factId));
    assert.deepEqual([...allIds].sort(), ['f_npc_known', 'f_secret_orphan', 'f_solo_protag']);
    assert.equal(bridgeAllFacts.orphanCount, 2);
    const byId = new Map(bridgeAllFacts.items.map(i => [i.factId, i]));

    const npcKnown = byId.get('f_npc_known');
    assert.equal(npcKnown.knowers.length, 1);
    assert.equal(npcKnown.knowers[0].id, '蕾娜');
    assert.equal(npcKnown.involvesProtagonist, true);
    assert.equal(npcKnown.soloProtagonist, false);
    assert.equal(npcKnown.orphanNoKnower, false);

    const solo = byId.get('f_solo_protag');
    assert.equal(solo.knowers.length, 0);
    assert.equal(solo.involvesProtagonist, true);
    assert.equal(solo.soloProtagonist, true);
    assert.equal(solo.orphanNoKnower, true);

    const secret = byId.get('f_secret_orphan');
    assert.equal(secret.isSecret, true);
    assert.equal(secret.knowers.length, 0);
    assert.equal(secret.soloProtagonist, true);
    assert.equal(secret.orphanNoKnower, true);

    assert.equal(bridgeProtagonist.name, '空条以诺');
    assert.equal(bridgeProtagonist.totalCount, 3, 'inspector 主角视角应返回涉及主角及独行/0-NPC 的全部事实');
    assert.equal(bridgeProtagonist.soloCount, 2);
    assert.deepEqual(new Set(bridgeProtagonist.items.map(i => i.factId)), new Set(['f_npc_known', 'f_solo_protag', 'f_secret_orphan']));
    console.log('[PASS] 3A. index.js 桥接 inspectAllFacts（3/3 全量、0 隐身）与 inspectProtagonist');
}

// 3B. memory_panel.js VM：主角视角、__ALL__ 标签、__USER__ 编辑器保存不传 distortedContent
{
    const vmSrc = memoryPanelJs
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const menu = new MiniElement('div', { id: 'extensionsMenu' });
    const fakeDoc = {
        activeElement: null,
        documentElement: new MiniElement('html'),
        body: new MiniElement('body'),
        getElementById: id => (id === 'extensionsMenu' ? menu : menu.querySelector(`#${id}`)),
        querySelector: sel => (sel === '#extensionsMenu' ? menu : null),
        createElement: tag => new MiniElement(tag)
    };
    let lastPopup = null;
    class MockPopup {
        constructor(html, _type, _input, opts = {}) {
            this.dlg = new MiniElement('div');
            this.dlg.innerHTML = html;
            this.opts = opts;
            this.closed = false;
            lastPopup = this;
        }
        show() { this.opts.onOpen?.(); }
        complete() { this.closed = true; this.opts.onClose?.(); }
        completeCancelled() { this.closed = true; this.opts.onClose?.(); }
    }

    const sandbox = {
        Popup: MockPopup,
        POPUP_TYPE: { DISPLAY: 1 },
        HARO_CLOSED_DATA_URL,
        HARO_OPEN_DATA_URL,
        document: fakeDoc,
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const clone = obj => JSON.parse(JSON.stringify(obj));
    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: {
            recentWindowSize: 16,
            topK: 8,
            maxPromptChars: 3200,
            showHaroFab: true,
            statusBarEnabled: true,
            maskAbsentHistory: true,
            autoHideCoveredFloors: true,
            inlineConsolidateEnabled: true,
            hideUnresolvedLedger: false,
            skipRefusedSources: false
        },
        inspector: {
            chatId: 'protag-bridge-chat',
            activeSpeaker: '蕾娜',
            sceneParticipation: { floor: 2, present: [], heardPlayer: [] },
            protagonist: {
                id: '空条以诺',
                name: '空条以诺',
                factCount: bridgeProtagonist.totalCount,
                soloCount: bridgeProtagonist.soloCount,
                coreCount: bridgeProtagonist.coreCount
            },
            npcs: [{ id: '蕾娜', name: '蕾娜', aliases: [], abilities: [], factCount: 1 }],
            archivedNpcs: [],
            factCount: bridgeAllFacts.totalCount,
            coveredFloorCount: 2,
            pluginHiddenCount: 0
        }
    };
    const updateFactCalls = [];
    const actions = {
        getState: () => clone(state),
        inspectAllFacts: () => clone(bridgeAllFacts),
        inspectProtagonist: () => clone(bridgeProtagonist),
        inspectNpc: id => {
            if (id !== '蕾娜') return { npcId: id, items: [] };
            return {
                npcId: '蕾娜',
                items: clone(bridgeAllFacts.items.filter(i => i.knowers.some(k => k.id === '蕾娜')))
            };
        },
        async saveConfig(patch) { Object.assign(state.settings, patch); },
        async setStatusBarEnabled(enabled) { state.settings.statusBarEnabled = Boolean(enabled); return { ok: true, statusBarEnabled: Boolean(enabled) }; },
        async updateFact(chatId, factId, patch) {
            updateFactCalls.push({ chatId, factId, patch: clone(patch) });
            return { ok: true, factId };
        },
        listNarratorCandidates: () => [],
        onPanelStateChange() {}
    };
    assert.equal(sandbox.mountMemoryWand(actions), true);
    assert.equal(sandbox.openMemoryCenter('memories'), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    assert.ok(panel);

    const desktopList = panel.querySelector('[data-wb="desktopNpcList"]');
    assert.ok(desktopList);
    assert.match(desktopList.textContent, /🧑 主角视角/);
    assert.ok(desktopList.querySelector('[data-action="selectNpc"][data-npc-id="__USER__"]'), '左侧应展示可点击的 __USER__ 主角视角入口');

    const memoryList = panel.querySelector('[data-wb="memoryList"]');
    assert.equal(memoryList.querySelectorAll('.eg-memory-card').length, 3, '__ALL__ 应展示全部 3 条事实');
    const soloChips = memoryList.querySelectorAll('.eg-knower-chip--solo');
    assert.equal(soloChips.length, 2, '0-NPC 事实应带「🧑 仅主角知情」标签');
    assert.ok(soloChips.every(c => c.textContent.includes('🧑 仅主角知情')));
    assert.match(memoryList.textContent, /蕾娜把铜钥匙交给空条以诺/);
    assert.match(memoryList.textContent, /空条以诺独自在营地清点背包/);
    assert.match(memoryList.textContent, /黑曜石徽章被藏在祭坛下/);

    // 切换到 __USER__ 主角视角
    const userEntry = desktopList.querySelector('[data-action="selectNpc"][data-npc-id="__USER__"]');
    await panel.dispatch('click', userEntry);
    const wbTitle = panel.querySelector('[data-wb="wbTitle"]');
    assert.match(wbTitle.textContent, /🧑 主角视角 · 空条以诺/);
    assert.equal(memoryList.querySelectorAll('.eg-memory-card').length, 3, '主角视角应展示主角全部经历与独行事实');
    const wbActions = panel.querySelector('[data-wb="wbActions"]');
    assert.equal(wbActions.innerHTML.includes('archiveNpc'), false, '主角视角应隐藏移入背景按钮');
    assert.equal(wbActions.innerHTML.includes('openMergeNpc'), false, '主角视角应隐藏合并按钮');
    assert.equal(memoryList.querySelectorAll('[data-action="revokeFact"]').length, 0, '主角视角应隐藏遗忘/撤销按钮');

    // 点开编辑器并保存：不得传 distortedContent / npcId
    const editBtn = memoryList.querySelector('[data-action="openFactEditor"][data-fact-id="f_solo_protag"]');
    assert.ok(editBtn, '主角视角卡片应可点开编辑器');
    await panel.dispatch('click', editBtn);
    const editor = memoryList.querySelector('.eg-fact-editor[data-fact-id="f_solo_protag"]');
    assert.ok(editor);
    assert.equal(editor.querySelector('[data-role="edit-distorted"]'), null, '主角共享视角编辑器不应出现单角色失真输入框');
    editor.querySelector('[data-role="edit-content"]').value = '空条以诺独自在营地清点背包与干粮。';
    editor.querySelector('[data-role="edit-entities"]').value = '空条以诺、背包';
    editor.querySelector('[data-role="edit-keywords"]').value = '清点、干粮';
    await panel.dispatch('click', editor.querySelector('[data-action="saveFactEditor"]'));
    assert.equal(updateFactCalls.length, 1);
    assert.equal(updateFactCalls[0].chatId, 'protag-bridge-chat');
    assert.equal(updateFactCalls[0].factId, 'f_solo_protag');
    assert.equal(updateFactCalls[0].patch.content, '空条以诺独自在营地清点背包与干粮。');
    assert.equal('distortedContent' in updateFactCalls[0].patch, false, '主角视角保存 updateFact 不得传 distortedContent');
    assert.equal('npcId' in updateFactCalls[0].patch, false, '主角视角保存 updateFact 不得传 npcId');
    console.log('[PASS] 3B. memory_panel.js VM 主角视角入口、__ALL__ 全量+仅主角知情标签、__USER__ 隐藏操作按钮与安全保存');
}

// ---------------------------------------------------------------------------
// 4. 单回合跨场景 ACTOR 授权修复与防读心安全红线
// ---------------------------------------------------------------------------
{
    // 4a. 显式 earlierPresent：索林 ACTOR 与同楼 WITNESS 入库，messagePresence 仅含当前在场加雷斯
    const g = new LongTermEpistemicGraph();
    g.registerNpc('加雷斯', '加雷斯', []);
    g.registerNpc('索林', '索林', []);
    const floor = 5;
    await g.ingestEvent({
        event: {
            id: 'evt_explicit_earlier',
            messageId: floor,
            timestamp: '第1天·晨',
            location: '新厅',
            participants: ['加雷斯'],
            earlierPresent: ['索林']
        },
        facts: [
            {
                id: 'f_explicit_actor',
                content: '索林在旧厅击败了守卫，随后加雷斯赶到新厅。',
                entities: ['索林', '加雷斯'],
                keywords: ['旧厅']
            },
            {
                id: 'f_explicit_witness',
                content: '索林在旧厅低声说出了密道的位置。',
                entities: ['索林'],
                keywords: ['密道'],
                isSecret: true,
                subtle: true
            }
        ],
        epistemicGrants: [
            { npcId: '索林', factId: 'f_explicit_actor', sourceType: 'ACTOR', noticedCue: '' },
            { npcId: '索林', factId: 'f_explicit_witness', sourceType: 'WITNESS', noticedCue: '低声说出了密道的位置' }
        ]
    });
    const evExplicit = g.events.get('evt_explicit_earlier');
    assert.ok(evExplicit.earlierParticipants.includes('索林'));
    assert.ok(g.knowledgeEdges.get('索林')?.has('f_explicit_actor'), 'earlierPresent 的 ACTOR 应成功入库');
    assert.equal(g.knowledgeEdges.get('索林')?.get('f_explicit_actor')?.sourceType, 'ACTOR');
    assert.ok(g.knowledgeEdges.get('索林')?.has('f_explicit_witness'), 'earlierPresent 的 WITNESS 应成功入库');
    assert.equal(g.knowledgeEdges.get('索林')?.get('f_explicit_witness')?.sourceType, 'WITNESS');
    assert.equal(g.knowledgeEdges.get('加雷斯')?.has('f_explicit_actor'), false, '加雷斯不应凭空获得未授予的边');
    assert.deepEqual([...g.messagePresence.get(floor)], ['加雷斯'], 'messagePresence 只登记当前在场，不得污染 earlierPresent');

    // 4b. 无 earlierPresent 回退：evt_msg_2 模拟（participants:[], statusDelta/relationDelta, 多事实）
    const g2 = new LongTermEpistemicGraph();
    g2.registerNpc('蕾娜', '蕾娜', []);
    g2.registerNpc('汉斯', '汉斯', []);
    g2.ensureNpc('空条以诺');
    await g2.ingestEvent({
        event: {
            id: 'evt_msg_2',
            messageId: 2,
            timestamp: '第1天·午',
            location: '红玫瑰大厅',
            participants: []
        },
        facts: [
            {
                id: 'f1',
                content: '蕾娜与汉斯在红玫瑰大厅交换了情报。',
                entities: ['蕾娜', '汉斯'],
                keywords: ['情报']
            },
            {
                id: 'f2',
                content: '蕾娜把一枚银戒藏进袖口。',
                entities: ['蕾娜'],
                keywords: ['银戒']
            },
            {
                id: 'f3',
                content: '空条以诺独自在回廊等待。',
                entities: ['空条以诺'],
                keywords: ['回廊']
            }
        ],
        statusDelta: { '蕾娜': { mood: '紧张', location: '红玫瑰大厅' } },
        relationDelta: [
            { from: '蕾娜', to: '空条以诺', label: '暗中依赖' }
        ],
        epistemicGrants: [
            { npcId: '蕾娜', factId: 'f1', sourceType: 'ACTOR' },
            { npcId: '汉斯', factId: 'f1', sourceType: 'ACTOR' },
            { npcId: '蕾娜', factId: 'f2', sourceType: 'ACTOR' }
        ]
    });
    assert.ok(g2.knowledgeEdges.get('蕾娜')?.has('f1'), 'evt_msg_2 蕾娜 ACTOR 应入库');
    assert.ok(g2.knowledgeEdges.get('汉斯')?.has('f1'), 'evt_msg_2 汉斯 ACTOR 应入库');
    assert.ok(g2.knowledgeEdges.get('蕾娜')?.has('f2'), 'evt_msg_2 蕾娜 f2 ACTOR 应入库');

    // evt_msg_18 模拟：participants 非空但 relationDelta 涉及索林
    const g3 = new LongTermEpistemicGraph();
    g3.registerNpc('蕾娜', '蕾娜', []);
    g3.registerNpc('汉斯', '汉斯', []);
    g3.registerNpc('索林', '索林', []);
    g3.ensureNpc('空条以诺');
    await g3.ingestEvent({
        event: {
            id: 'evt_msg_18',
            messageId: 18,
            timestamp: '第2天·夜',
            location: '钟楼',
            participants: ['蕾娜', '汉斯']
        },
        facts: [
            {
                id: 'f_sorin',
                content: '索林独自潜入钟楼底层夺取了密匣。',
                entities: ['索林'],
                keywords: ['密匣']
            }
        ],
        relationDelta: [
            { from: '索林', to: '空条以诺', label: '决意复仇' }
        ],
        epistemicGrants: [
            { npcId: '索林', factId: 'f_sorin', sourceType: 'ACTOR' }
        ]
    });
    assert.ok(g3.knowledgeEdges.get('索林')?.has('f_sorin'), 'evt_msg_18 索林 ACTOR 应入库（不再 0 记忆）');
    assert.equal(g3.knowledgeEdges.get('索林')?.get('f_sorin')?.sourceType, 'ACTOR');

    // 4c. 防读心安全红线
    const gs = new LongTermEpistemicGraph();
    gs.registerNpc('加雷斯', '加雷斯', []);
    gs.registerNpc('蕾娜', '蕾娜', []);
    gs.registerNpc('索林', '索林', []);

    // 红线1：isSecret:true 的非在场 NPC ACTOR，即便有 statusDelta/entities 也必须被拒
    await gs.ingestEvent({
        event: {
            id: 'evt_redline_secret',
            messageId: 30,
            timestamp: '第3天·晨',
            location: '营地',
            participants: ['加雷斯']
        },
        facts: [
            {
                id: 'f_red_secret',
                content: '索林偷偷把一枚黑曜石徽章塞进暗格。',
                entities: ['索林'],
                keywords: ['徽章'],
                isSecret: true
            }
        ],
        statusDelta: { '索林': { mood: '阴险' } },
        epistemicGrants: [
            { npcId: '索林', factId: 'f_red_secret', sourceType: 'ACTOR' }
        ]
    });
    assert.equal(gs.knowledgeEdges.get('索林')?.has('f_red_secret'), false, '秘密事实的非在场 NPC ACTOR 必须被拒');

    // 红线2：单场景闲聊提及的非在场 NPC（无任何跨场景证据）ACTOR 必须被拒
    await gs.ingestEvent({
        event: {
            id: 'evt_redline_gossip',
            messageId: 31,
            timestamp: '第3天·午',
            location: '营地',
            participants: ['蕾娜']
        },
        facts: [
            {
                id: 'f_red_gossip',
                content: '蕾娜向加雷斯提起索林昨天去了北境。',
                entities: ['蕾娜', '索林'],
                keywords: ['北境']
            },
            {
                id: 'f_red_gossip_2',
                content: '蕾娜说索林欠了她一笔旧账。',
                entities: ['蕾娜', '索林'],
                keywords: ['旧账']
            }
        ],
        epistemicGrants: [
            { npcId: '索林', factId: 'f_red_gossip', sourceType: 'ACTOR' },
            { npcId: '索林', factId: 'f_red_gossip_2', sourceType: 'ACTOR' }
        ]
    });
    assert.equal(gs.knowledgeEdges.get('索林')?.has('f_red_gossip'), false, '单场景闲聊中缺席 NPC 的 ACTOR 必须被拒');
    assert.equal(gs.knowledgeEdges.get('索林')?.has('f_red_gossip_2'), false, '单场景多条事实也不得放大缺席 NPC 授权');

    // 红线3：未出现在 entities 或 content 中的缺席伪冒 ACTOR 必须被拒
    await gs.ingestEvent({
        event: {
            id: 'evt_redline_fake',
            messageId: 32,
            timestamp: '第3天·夜',
            location: '营地',
            participants: ['加雷斯']
        },
        facts: [
            {
                id: 'f_red_fake',
                content: '加雷斯在营地清点物资。',
                entities: ['加雷斯'],
                keywords: ['物资']
            }
        ],
        epistemicGrants: [
            { npcId: '索林', factId: 'f_red_fake', sourceType: 'ACTOR' }
        ]
    });
    assert.equal(gs.knowledgeEdges.get('索林')?.has('f_red_fake'), false, '缺席伪冒 ACTOR 必须被拒');
    assert.equal(gs.knowledgeEdges.get('加雷斯')?.has('f_red_gossip'), false, '未授予的在场 NPC 也不应凭空获得边');
    console.log('[PASS] 4. 显式 earlierPresent、跨场景回退 ACTOR 授权与三条防读心安全红线');
}

console.log('=== 主角视角与单回合跨场景全部断言通过 ===');
