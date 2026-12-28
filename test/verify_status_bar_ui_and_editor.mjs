import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { renderStatusBarHtml, createStatusBarController } from '../status_bar.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { EmbeddingService } from '../embedding_service.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const styleCss = fs.readFileSync(path.join(__dirname, '../style.css'), 'utf8');
const memoryPanelJs = fs.readFileSync(path.join(__dirname, '../memory_panel.js'), 'utf8');

console.log('=== 验证 Stage 3B: 状态栏视图/XSS 防护、<ta_graph_delta> 状态解析链路与 v2 记忆卡片就地编辑 ===');

// ---------------------------------------------------------------------------
// Minimal DOM stub for offline VM testing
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
// 1. status_bar.js 纯视图与 XSS 防护测试
// ---------------------------------------------------------------------------
{
    // 1a. 无记忆占位 + 折叠态
    const emptyHtml = renderStatusBarHtml({
        enabled: true,
        hasActiveChat: true,
        storyTime: '',
        location: '',
        npcs: [],
        presentNpcIds: [],
        relations: [],
        coreFacts: []
    }, { expanded: false });
    assert.match(emptyHtml, /时间未定/, '无时间时应显示“时间未定”');
    assert.match(emptyHtml, /地点未明/, '无地点时应显示“地点未明”');
    assert.match(emptyHtml, /等待首轮剧情同步/, '无在场角色时顶栏显示占位提示');

    // 1b. 折叠态 + 展开态 3 个 Tab（在场角色、人物关系、剧情与运行）+ 远程 📞 标 + 手改标 + 专长 + 核心记忆 + 运行指标
    const richVm = {
        enabled: true,
        hasActiveChat: true,
        chatId: 'chat-sbar-1',
        storyTime: '第2天·深夜 23:15',
        location: '钟楼天台',
        presentNpcIds: ['Alice'],
        remoteCallbackNpc: 'Bob',
        followLabel: '📞 鲍勃（自动跟随）',
        npcCount: 2,
        factCount: 15,
        coveredFloorCount: 12,
        pluginHiddenCount: 6,
        backendSyncLabel: '已同步 (18 KB)',
        npcs: [
            {
                id: 'Alice',
                name: '爱丽丝',
                isPresent: true,
                location: '钟楼天台边缘',
                state: '架设狙击镜',
                mood: '冷静',
                outfit: '黑色风衣',
                goal: '掩护撤离',
                overriddenFields: ['outfit', 'goal'],
                abilities: ['远距狙击', '夜视'],
                coreFacts: [
                    { factId: 'cf1', storyTime: '第1天·夜', content: '爱丽丝答应保护信使。' }
                ]
            },
            {
                id: 'Bob',
                name: '鲍勃',
                isPresent: false,
                location: '地下通信室',
                state: '破译密码',
                mood: '焦急',
                outfit: '',
                goal: '',
                overriddenFields: [],
                abilities: ['密码学'],
                coreFacts: []
            }
        ],
        relations: [
            { from: 'Alice', to: 'Bob', label: '无线电掩护搭档' }
        ],
        coreFacts: [
            { factId: 'cf1', storyTime: '第1天·夜', content: '爱丽丝答应保护信使。' }
        ]
    };

    const expandedNpcsHtml = renderStatusBarHtml(richVm, {
        expanded: true,
        activeTab: 'npcs',
        showAllNpcs: false,
        editingNpcId: 'Alice'
    });
    assert.match(expandedNpcsHtml, /第2天·深夜 23:15/);
    assert.match(expandedNpcsHtml, /钟楼天台/);
    assert.match(expandedNpcsHtml, /eg-sbar-chip-phone[^>]*>📞<\/span><span class="eg-sbar-chip-name">鲍勃<\/span>/, '远程通话角色芯片应带 📞 标');
    assert.match(expandedNpcsHtml, /在场角色 \(2\/2\)/);
    assert.match(expandedNpcsHtml, /人物关系 \(1\)/);
    assert.match(expandedNpcsHtml, /剧情与运行/);
    assert.match(expandedNpcsHtml, /eg-sbar-override-tag">手改<\/span>/, '手工覆写字段应渲染“手改”标签');
    assert.match(expandedNpcsHtml, /远距狙击/);
    assert.match(expandedNpcsHtml, /爱丽丝答应保护信使。/);
    assert.match(expandedNpcsHtml, /data-npc-edit-form="Alice"/);

    const expandedRelHtml = renderStatusBarHtml(richVm, {
        expanded: true,
        activeTab: 'relations'
    });
    assert.match(expandedRelHtml, /爱丽丝<\/span><span class="eg-sbar-rel-arrow">→<\/span><span class="eg-sbar-rel-to">鲍勃<\/span><span class="eg-sbar-rel-colon">：<\/span><span class="eg-sbar-rel-label">无线电掩护搭档/);

    const expandedRuntimeHtml = renderStatusBarHtml(richVm, {
        expanded: true,
        activeTab: 'runtime'
    });
    assert.match(expandedRuntimeHtml, /📞 鲍勃（自动跟随）/, '运行态 Tab 应显示下轮记忆注入视角');
    assert.match(expandedRuntimeHtml, /已覆盖 12 楼 · 小幽灵 6 楼/, '运行态 Tab 应显示已覆盖与小幽灵隐藏楼层');
    assert.match(expandedRuntimeHtml, /已同步 \(18 KB\)/);

    // 1c. XSS 防护测试：注入恶意 <img src=x onerror=alert(1)> 到角色名/地点/状态/关系/核心记忆
    const xssPayload = '<img src=x onerror=alert(1)>';
    const xssHtml = renderStatusBarHtml({
        enabled: true,
        hasActiveChat: true,
        storyTime: `时间${xssPayload}`,
        location: `地点${xssPayload}`,
        remoteCallbackNpc: xssPayload,
        followLabel: `视角${xssPayload}`,
        npcs: [
            {
                id: xssPayload,
                name: `角色${xssPayload}`,
                isPresent: true,
                location: `分地点${xssPayload}`,
                state: `状态${xssPayload}`,
                mood: `情绪${xssPayload}`,
                outfit: `衣着${xssPayload}`,
                goal: `目标${xssPayload}`,
                abilities: [`专长${xssPayload}`],
                coreFacts: [{ factId: xssPayload, storyTime: xssPayload, content: `核心${xssPayload}` }]
            }
        ],
        relations: [
            { from: xssPayload, to: xssPayload, label: `关系${xssPayload}` }
        ],
        coreFacts: [
            { factId: xssPayload, storyTime: xssPayload, content: `全局核心${xssPayload}` }
        ]
    }, { expanded: true, activeTab: 'npcs', editingNpcId: xssPayload });

    assert.equal(xssHtml.includes('<img'), false, 'renderStatusBarHtml 绝不能包含未转义的裸 <img 标签');
    assert.equal(xssHtml.includes('<script'), false, 'renderStatusBarHtml 绝不能包含未转义的裸 <script 标签');
    const strippedEscapedTagsHtml = xssHtml.replace(/&lt;img src=x onerror=alert\(1\)&gt;/g, '');
    assert.equal(strippedEscapedTagsHtml.includes('onerror='), false, '剥离已转义实体后绝不能残留任何裸 onerror= 事件属性');
    assert.ok(xssHtml.includes('&lt;img src=x onerror=alert(1)&gt;'), '恶意标签必须被完整 HTML 转义');

    // 1d. enabled: false 或 hasActiveChat: false 隐藏逻辑
    const sheld = new MiniElement('div', { id: 'sheld' });
    const chatEl = new MiniElement('div', { id: 'chat' });
    sheld.appendChild(chatEl);
    const prevDoc = globalThis.document;
    globalThis.document = {
        querySelector: sel => (sel === '#chat' ? chatEl : (sel === '#sheld' ? sheld : null)),
        getElementById: id => (id === 'eg-status-bar' ? sheld.querySelector('#eg-status-bar') : null),
        createElement: tag => new MiniElement(tag),
        addEventListener: () => {},
        removeEventListener: () => {}
    };
    try {
        const controller = createStatusBarController();
        assert.equal(controller.mount(), true);
        const rootEl = controller.getRootElement();
        assert.ok(rootEl, '状态栏根节点应成功挂载到 #chat 之前');
        assert.equal(rootEl.hidden, true, '初始 hasActiveChat: false 时状态栏必须隐藏');

        controller.update({ enabled: true, hasActiveChat: true, chatId: 'c1', storyTime: '第1天', location: '大厅' });
        assert.equal(rootEl.hidden, false, 'enabled: true && hasActiveChat: true 时状态栏显示');

        controller.expand('relations');
        assert.equal(controller.getUiState().expanded, true);

        controller.update({ enabled: false, hasActiveChat: true, chatId: 'c1' });
        assert.equal(rootEl.hidden, true, 'enabled: false 时状态栏必须隐藏并自动收起抽屉');
        assert.equal(controller.getUiState().expanded, false);

        controller.update({ enabled: true, hasActiveChat: false, chatId: '' });
        assert.equal(rootEl.hidden, true, 'hasActiveChat: false 时状态栏必须隐藏');
        controller.unmount();
    } finally {
        globalThis.document = prevDoc;
    }

    console.log('[PASS] 1. status_bar.js 纯视图、3 Tab 渲染、显隐控制与 XSS 100% 转义防护');
}

// ---------------------------------------------------------------------------
// 2. index.js <ta_graph_delta> 状态与关系解析链路 + GRAPH_RULES_TEXT + 防读心隔离测试
// ---------------------------------------------------------------------------
{
    const projectRoot = new URL('../', import.meta.url);
    let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
    source = source
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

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
        chatId: 'status-delta-chat',
        groupId: null,
        name1: '玩家',
        name2: '合集·单人版',
        characters: [{ name: '合集·单人版' }],
        chatMetadata: {},
        chat: []
    };
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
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

    const capturedStatusBarUpdates = [];
    const openMemoryCenterCalls = [];
    let statusBarCollapseCount = 0;
    let capturedStatusBarCallbacks = null;

    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        createStatusBarController: (cbs = {}) => {
            capturedStatusBarCallbacks = cbs;
            return {
                mount: () => true,
                unmount: () => {},
                update: (vm) => { capturedStatusBarUpdates.push(vm); },
                collapse: () => { statusBarCollapseCount++; },
                expand: () => {}
            };
        },
        mountMemoryWand: () => true,
        refreshMemoryPanel: () => {},
        openMemoryCenter: (tab, opts) => {
            openMemoryCenterCalls.push({ tab, opts });
            return true;
        },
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
    vm.runInNewContext(source, sandbox, { filename: 'index.js' });
    await readyPromise;

    // 2a. 验证 parseAndApplyGraphMarkup 解析带 status 与 relations 的 <ta_graph_delta> 并过滤卡名噪音 "合集·单人版"
    const deltaMsg = `正文叙述：苏晴在实验室检视样本，林默在一旁记录。
<ta_graph_delta>
{
  "present": ["苏晴", "林默", "合集·单人版"],
  "storyTime": "第1天·傍晚 18:20",
  "location": "第三生物实验室",
  "facts": [
    {
      "id": "fact_1",
      "content": "苏晴把蓝色试剂瓶锁进了低温保险柜。",
      "entities": ["苏晴", "蓝色试剂瓶", "低温保险柜"],
      "keywords": ["试剂瓶", "保险柜"],
      "isSecret": true
    }
  ],
  "grants": [
    { "npcId": "苏晴", "factId": "fact_1", "sourceType": "ACTOR", "confidence": 1 },
    { "npcId": "合集·单人版", "factId": "fact_1", "sourceType": "WITNESS", "confidence": 1 }
  ],
  "status": {
    "苏晴": {
      "state": "锁紧低温柜",
      "mood": "戒备",
      "outfit": "白大褂与护目镜",
      "goal": "隐藏绝密样本"
    },
    "林默": {
      "location": "实验室外走廊",
      "state": "整理实验日志",
      "mood": "疑惑"
    },
    "合集·单人版": {
      "state": "卡名噪音状态绝不应入库"
    }
  },
  "relations": [
    { "from": "苏晴", "to": "林默", "label": "表面合作但有所隐瞒" },
    { "from": "合集·单人版", "to": "苏晴", "label": "卡名噪音关系绝不应入库" }
  ]
}
</ta_graph_delta>`;

    const applied = await sandbox.parseAndApplyGraphMarkup(deltaMsg, 1, graphInstance, {
        cardTitle: '合集·单人版'
    });
    assert.equal(applied, true, 'parseAndApplyGraphMarkup 应成功解析带 status/relations 的 delta');
    assert.equal(graphInstance.npcs.has('合集·单人版'), false, '角色卡标题噪音“合集·单人版”必须被过滤');

    const snap = graphInstance.getEffectiveStatusSnapshot();
    assert.equal(snap.storyTime, '第1天·傍晚 18:20');
    assert.equal(snap.location, '第三生物实验室');
    const suQing = snap.npcs.find(n => n.name === '苏晴' || n.id === '苏晴');
    const linMo = snap.npcs.find(n => n.name === '林默' || n.id === '林默');
    assert.ok(suQing && linMo, '苏晴与林默应存在于状态快照中');
    assert.equal(suQing.state, '锁紧低温柜');
    assert.equal(suQing.mood, '戒备');
    assert.equal(suQing.outfit, '白大褂与护目镜');
    assert.equal(suQing.goal, '隐藏绝密样本');
    assert.equal(linMo.location, '实验室外走廊');
    assert.deepEqual(
        snap.relations.map(r => ({ from: r.from, to: r.to, label: r.label })),
        [{ from: '苏晴', to: '林默', label: '表面合作但有所隐瞒' }],
        '人物关系应准确入库且剔除卡名噪音关系'
    );

    // 2b. 验证 buildGraphRulesText 在 statusBarEnabled: true/false 下的规则输出
    const rulesWhenOn = sandbox.buildGraphRulesText({ statusBarEnabled: true });
    assert.match(rulesWhenOn, /"status":/, 'statusBarEnabled: true 时建图规则应包含可选 status 字段说明');
    assert.match(rulesWhenOn, /"relations":/, 'statusBarEnabled: true 时建图规则应包含可选 relations 字段说明');
    const rulesWhenOff = sandbox.buildGraphRulesText({ statusBarEnabled: false });
    assert.doesNotMatch(rulesWhenOff, /Optional status-bar delta fields/, 'statusBarEnabled: false 时不应附带状态栏建图规则');

    // 2c. 验证状态栏字段（如苏晴的 goal="隐藏绝密样本"、state="锁紧低温柜"、关系“有所隐瞒”）绝不会被注入到林默的 retrieveContextForNpc / buildEpistemicPrompt 中破坏防读心隔离
    const linMoContext = await graphInstance.retrieveContextForNpc({
        npcId: '林默',
        queryText: '蓝色试剂瓶 隐藏绝密样本 低温保险柜',
        currentMsgId: 2,
        topK: 8
    });
    assert.equal(linMoContext.activeFacts.length, 0, '林默未获授权的秘密事实与苏晴的状态栏目标绝不能被林默检索到');
    const linMoPrompt = graphInstance.buildEpistemicPrompt(linMoContext);
    assert.equal(linMoPrompt.includes('隐藏绝密样本'), false, '状态栏私密 goal 字段绝不能混入角色记忆提示词');
    assert.equal(linMoPrompt.includes('锁紧低温柜'), false, '状态栏 state 字段绝不能混入角色记忆提示词');
    assert.equal(linMoPrompt.includes('表面合作但有所隐瞒'), false, '状态栏 relation 字段绝不能混入角色记忆提示词');

    // 2d. 端到端验证 renderStatusBar() 传给 statusBarController.update(vm) 的真实 viewModel 实参、总开关联动与 onOpenMemoryPanel(npcId) 精准跳转
    context.chat = [
        { is_user: true, is_system: false, name: '玩家', mes: '实验室情况如何？' },
        { is_user: false, is_system: false, name: '苏晴', mes: deltaMsg }
    ];
    sandbox.renderStatusBar();
    const lastVm = capturedStatusBarUpdates[capturedStatusBarUpdates.length - 1];
    assert.ok(lastVm, 'renderStatusBar() 必须向 statusBarController.update 传入真实 viewModel');
    assert.equal(lastVm.enabled, true);
    assert.equal(lastVm.hasActiveChat, true);
    assert.equal(lastVm.storyTime, '第1天·傍晚 18:20', 'vm.storyTime 必须来自 getEffectiveStatusSnapshot 的真实非空时间');
    assert.equal(lastVm.location, '第三生物实验室', 'vm.location 必须来自 getEffectiveStatusSnapshot 的真实非空地点');
    assert.ok(Array.isArray(lastVm.npcs) && lastVm.npcs.length === 2, 'vm.npcs 必须包含真实非空角色状态列表');
    assert.equal(lastVm.npcCount, 2, 'vm.npcCount 必须与活跃角色数一致');
    assert.deepEqual(lastVm.presentNpcIds, ['苏晴', '林默'], 'vm.presentNpcIds 必须为真实在场角色列表');
    assert.deepEqual(
        lastVm.relations.map(r => ({ from: r.from, to: r.to, label: r.label })),
        [{ from: '苏晴', to: '林默', label: '表面合作但有所隐瞒' }],
        'vm.relations 必须包含真实人物关系'
    );

    // 验证关闭插件总开关 s.enabled 时 vm.enabled === false
    settings['st-epistemic-graph-rag'].enabled = false;
    sandbox.renderStatusBar();
    const vmWhenDisabled = capturedStatusBarUpdates[capturedStatusBarUpdates.length - 1];
    assert.equal(vmWhenDisabled.enabled, false, '关闭插件总开关 s.enabled 时 vm.enabled 必须为 false');
    settings['st-epistemic-graph-rag'].enabled = true;

    // 验证点击状态栏「记忆中心 →」回调 onOpenMemoryPanel('阿岚') 自动收起抽屉并传 { npcId: '阿岚' }
    assert.ok(typeof capturedStatusBarCallbacks?.onOpenMemoryPanel === 'function');
    capturedStatusBarCallbacks.onOpenMemoryPanel('阿岚');
    assert.equal(statusBarCollapseCount, 1, '点击状态栏跳转记忆中心时应先收起状态栏抽屉');
    assert.deepEqual(
        JSON.parse(JSON.stringify(openMemoryCenterCalls[openMemoryCenterCalls.length - 1])),
        { tab: 'memories', opts: { npcId: '阿岚' } },
        'onOpenMemoryPanel("阿岚") 必须调用 openMemoryCenter("memories", { npcId: "阿岚" })'
    );

    console.log('[PASS] 2. <ta_graph_delta> 状态与关系解析、renderStatusBar 端到端 viewModel、总开关联动、跳转目标与防读心零污染');
}

// ---------------------------------------------------------------------------
// 3. memory_panel.js v2 卡片标签、搜索过滤、状态栏设置开关与三类卡片就地编辑测试
// ---------------------------------------------------------------------------
{
    // 3a. 静态契约与样式表选择器检查
    for (const token of [
        'statusBarEnabled',
        'openFactEditor',
        'saveFactEditor',
        'cancelFactEditor',
        'edit-content',
        'edit-distorted',
        'edit-entities',
        'edit-keywords',
        'eg-fact-tags',
        'eg-fact-editor'
    ]) {
        assert.ok(memoryPanelJs.includes(token), `memory_panel.js 缺少必需标识: ${token}`);
    }
    for (const sel of ['.eg-fact-tags', '.eg-fact-tag.is-entity', '.eg-fact-tag.is-keyword', '.eg-fact-editor']) {
        assert.ok(styleCss.includes(sel), `style.css 缺少必需选择器: ${sel}`);
    }

    // 3b. 离线 VM DOM 完整交互测试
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

    const npcItems = {
        amo: [
            {
                factId: 'f-atomic-1',
                shortId: 'F1',
                messageId: 3,
                content: '阿莫在医疗站找到了休眠仓钥匙。',
                distortedContent: '听说阿莫在走廊捡到了普通钥匙。',
                entities: ['阿莫', '休眠仓钥匙', '<img src=x onerror=alert(1)>'],
                keywords: ['医疗站', '密码锁'],
                sourceType: 'HEARSAY',
                sourceNpc: '老陈',
                isCore: true,
                isSecret: false
            },
            {
                factId: 'ep-10',
                shortId: 'EP1',
                messageId: 10,
                isEpisode: true,
                floorRange: [8, 10],
                content: '实验室停电排查大事件总览',
                entities: ['主控室', '阿莫'],
                keywords: ['停电排查'],
                sourceType: 'WITNESS',
                isCore: false,
                childFacts: [
                    {
                        factId: 'f-child-1',
                        shortId: 'C1',
                        messageId: 8,
                        content: '备用电源保险丝已被人为拔除。',
                        entities: ['备用电源'],
                        keywords: ['拔除保险丝'],
                        isCore: false
                    }
                ]
            }
        ]
    };

    const savedState = {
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
            chatId: 'stage3b-chat',
            activeSpeaker: 'amo',
            sceneParticipation: { floor: 10, present: ['amo'], heardPlayer: [] },
            npcs: [{ id: 'amo', name: '阿莫', aliases: ['小莫'], abilities: ['急救'] }],
            archivedNpcs: [],
            factCount: 3,
            coveredFloorCount: 10,
            pluginHiddenCount: 0
        }
    };

    const updateFactCalls = [];
    const statusBarToggleCalls = [];
    let simulateUpdateError = null;

    const actions = {
        getState: () => ({
            ...savedState,
            settings: { ...savedState.settings },
            inspector: {
                ...savedState.inspector,
                npcs: savedState.inspector.npcs.map(n => ({ ...n }))
            }
        }),
        inspectNpc: id => ({
            npcId: id,
            items: (npcItems[id] || []).map(x => ({
                ...x,
                entities: [...(x.entities || [])],
                keywords: [...(x.keywords || [])],
                ...(Array.isArray(x.childFacts) && {
                    childFacts: x.childFacts.map(c => ({
                        ...c,
                        entities: [...(c.entities || [])],
                        keywords: [...(c.keywords || [])]
                    }))
                })
            }))
        }),
        async saveConfig(patch) {
            Object.assign(savedState.settings, patch);
        },
        async setStatusBarEnabled(enabled) {
            statusBarToggleCalls.push(Boolean(enabled));
            savedState.settings.statusBarEnabled = Boolean(enabled);
            return { ok: true, statusBarEnabled: Boolean(enabled) };
        },
        async updateFact(chatId, factId, patch) {
            updateFactCalls.push({
                chatId,
                factId,
                patch: JSON.parse(JSON.stringify(patch))
            });
            if (simulateUpdateError) {
                return { ok: false, reason: simulateUpdateError };
            }
            for (const list of Object.values(npcItems)) {
                for (const item of list) {
                    if (item.factId === factId) {
                        if (patch.content) item.content = patch.content;
                        if (patch.entities) item.entities = [...patch.entities];
                        if (patch.keywords) item.keywords = [...patch.keywords];
                        if ('distortedContent' in patch) item.distortedContent = patch.distortedContent || null;
                    }
                    if (Array.isArray(item.childFacts)) {
                        for (const c of item.childFacts) {
                            if (c.factId === factId) {
                                if (patch.content) c.content = patch.content;
                                if (patch.entities) c.entities = [...patch.entities];
                                if (patch.keywords) c.keywords = [...patch.keywords];
                            }
                        }
                    }
                }
            }
            return { ok: true, factId };
        },
        listNarratorCandidates: () => [],
        onPanelStateChange() {}
    };

    assert.equal(sandbox.mountMemoryWand(actions), true);
    assert.equal(sandbox.openMemoryCenter('memories'), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    assert.ok(panel, '面板根节点应挂载');

    // (1) 验证设置 Tab 中的 statusBarEnabled 开关与 setStatusBarEnabled 调用
    const sbarSwitch = panel.querySelector('.eg-switch[data-field="statusBarEnabled"]');
    assert.ok(sbarSwitch, '设置 Tab 必须包含 statusBarEnabled 开关');
    assert.equal(sbarSwitch.classList.contains('on'), true, 'statusBarEnabled 默认应处于开启态');
    await panel.dispatch('click', sbarSwitch);
    assert.equal(sbarSwitch.classList.contains('on'), false);
    assert.deepEqual(statusBarToggleCalls, [false], '切换开关应调用 actions.setStatusBarEnabled(false)');
    assert.equal(savedState.settings.statusBarEnabled, false);

    savedState.settings.statusBarEnabled = true;
    sandbox.refreshMemoryPanel();
    assert.equal(sbarSwitch.classList.contains('on'), true, 'refreshMemoryPanel / syncPanelFromSettings 应同步恢复开关开启态');

    // (2) 验证卡片标签渲染（.eg-fact-tag.is-entity 与 .is-keyword）及 XSS 转义
    const memoryList = panel.querySelector('[data-wb="memoryList"]');
    assert.equal(memoryList.innerHTML.includes('<img src=x'), false, '卡片转跳词标签必须严格转义 XSS');
    const entityTags = memoryList.querySelectorAll('.eg-fact-tag.is-entity');
    const keywordTags = memoryList.querySelectorAll('.eg-fact-tag.is-keyword');
    assert.ok(entityTags.length >= 4, '应渲染转跳词标签 .eg-fact-tag.is-entity');
    assert.ok(keywordTags.length >= 3, '应渲染检索词标签 .eg-fact-tag.is-keyword');
    assert.ok(entityTags.some(t => t.textContent.includes('🔗 休眠仓钥匙')));
    assert.ok(keywordTags.some(t => t.textContent.includes('#密码锁')));

    // (3) 验证搜索框按转跳词、检索词以及折叠子记忆的转跳词/检索词过滤
    const searchInput = panel.querySelector('[data-wb="search"]');
    assert.equal(searchInput.placeholder, '搜索记忆内容、转跳词、关键词、底层细节...');

    // 搜索普通记忆的检索词 "密码锁"
    searchInput.value = '密码锁';
    await panel.dispatch('input', searchInput);
    assert.equal(memoryList.querySelectorAll('.eg-memory-card').length, 1);
    assert.match(memoryList.textContent, /休眠仓钥匙/);

    // 搜索大事件折叠子记忆的检索词 "拔除保险丝"，应命中大事件并自动展开子记忆
    searchInput.value = '拔除保险丝';
    await panel.dispatch('input', searchInput);
    assert.equal(memoryList.querySelectorAll('.eg-memory-card').length, 1);
    assert.ok(memoryList.querySelector('.eg-child-item'), '搜索命中子记忆关键词时应自动展开大事件细节');

    // 清空搜索，并验证全局时间线（__ALL__）不被单角色 distortedContent 覆盖
    await panel.dispatch('click', panel.querySelector('[data-action="clearMemSearch"]'));
    assert.equal(memoryList.querySelectorAll('.eg-memory-card').length, 2);
    assert.match(memoryList.textContent, /阿莫在医疗站找到了休眠仓钥匙。/, '全局时间线应显示客观事实而非单角色失真传闻');
    assert.doesNotMatch(memoryList.textContent, /听说阿莫在走廊捡到了普通钥匙。/, '全局时间线不得被单角色失真传闻覆盖');

    // (4) 测试 openMemoryCenter('memories', { npcId: 'amo' }) 精准定位到目标角色“阿莫”视角，测试三类卡片（普通记忆、大事件、折叠子记忆）就地编辑
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: 'amo' }), true);
    assert.match(memoryList.textContent, /听说阿莫在走廊捡到了普通钥匙。/, '单角色视角应展示该角色的失真传闻内容');

    // 4a. 普通记忆卡片就地编辑（含单角色 distortedContent 编辑、空内容拦截、失败保留输入、成功保存）
    const openAtomicEditBtn = panel.querySelector('[data-action="openFactEditor"][data-fact-id="f-atomic-1"]');
    assert.ok(openAtomicEditBtn, '普通记忆卡片应包含编辑按钮');
    await panel.dispatch('click', openAtomicEditBtn);

    let editor = panel.querySelector('.eg-fact-editor[data-fact-id="f-atomic-1"]');
    assert.ok(editor, '点击编辑后应在卡片内展开 .eg-fact-editor');
    const contentEl = editor.querySelector('[data-role="edit-content"]');
    const distortedEl = editor.querySelector('[data-role="edit-distorted"]');
    const entitiesEl = editor.querySelector('[data-role="edit-entities"]');
    const keywordsEl = editor.querySelector('[data-role="edit-keywords"]');
    assert.ok(contentEl && distortedEl && entitiesEl && keywordsEl, '单角色失真边编辑态应同时渲染 content/distorted/entities/keywords 输入框');
    assert.equal(contentEl.value, '阿莫在医疗站找到了休眠仓钥匙。');
    assert.equal(distortedEl.value, '听说阿莫在走廊捡到了普通钥匙。');

    // 校验空正文拦截：不调用 updateFact 且保留编辑器
    contentEl.value = '   ';
    await panel.dispatch('click', editor.querySelector('[data-action="saveFactEditor"]'));
    assert.equal(updateFactCalls.length, 0, '正文为空时不得提交 updateFact');
    assert.match(panel.querySelector('[data-state="notice"]').textContent, /不能为空/);

    // 模拟保存失败（如回填占用）：友好提示且保留用户输入不丢失
    simulateUpdateError = 'backfill_running';
    contentEl.value = '阿莫在第三医疗站暗格找到了休眠仓主钥匙。';
    distortedEl.value = '';
    entitiesEl.value = '阿莫、休眠仓主钥匙，第三医疗站';
    keywordsEl.value = '医疗站、暗格';
    await panel.dispatch('click', editor.querySelector('[data-action="saveFactEditor"]'));
    assert.equal(updateFactCalls.length, 1);
    editor = panel.querySelector('.eg-fact-editor[data-fact-id="f-atomic-1"]');
    assert.ok(editor, '保存失败时编辑器不应关闭');
    assert.equal(editor.querySelector('[data-role="edit-content"]').value, '阿莫在第三医疗站暗格找到了休眠仓主钥匙。', '保存失败时必须保留用户输入不丢失');

    // 恢复正常保存：验证参数签名 actions.updateFact(currentChatId, factId, patch)
    simulateUpdateError = null;
    await panel.dispatch('click', editor.querySelector('[data-action="saveFactEditor"]'));
    assert.equal(updateFactCalls.length, 2);
    assert.deepEqual(updateFactCalls[1], {
        chatId: 'stage3b-chat',
        factId: 'f-atomic-1',
        patch: {
            content: '阿莫在第三医疗站暗格找到了休眠仓主钥匙。',
            entities: ['阿莫', '休眠仓主钥匙', '第三医疗站'],
            keywords: ['医疗站', '暗格'],
            npcId: 'amo',
            distortedContent: ''
        }
    });
    assert.equal(panel.querySelector('.eg-fact-editor'), null, '保存成功后应关闭编辑器');
    assert.match(panel.querySelector('[data-state="notice"]').textContent, /已保存记忆与转跳词/);
    assert.match(panel.querySelector('[data-wb="memoryList"]').textContent, /休眠仓主钥匙/);

    // 4b. 大事件卡片就地编辑 + 取消按钮
    const openEpEditBtn = panel.querySelector('[data-action="openFactEditor"][data-fact-id="ep-10"]');
    assert.ok(openEpEditBtn, '大事件卡片底部动作栏应包含编辑按钮');
    await panel.dispatch('click', openEpEditBtn);
    editor = panel.querySelector('.eg-fact-editor[data-fact-id="ep-10"]');
    assert.ok(editor, '大事件卡片应展开 .eg-fact-editor');
    assert.match(editor.textContent, /大事件总览摘要/);
    await panel.dispatch('click', editor.querySelector('[data-action="cancelFactEditor"]'));
    assert.equal(panel.querySelector('.eg-fact-editor'), null, '点击取消应关闭编辑表单');

    // 4c. 展开后的折叠子记忆就地编辑
    const openChildEditBtn = panel.querySelector('.eg-child-item [data-action="openFactEditor"][data-fact-id="f-child-1"]');
    assert.ok(openChildEditBtn, '展开后的折叠子记忆右侧应包含编辑按钮');
    assert.equal(openChildEditBtn.dataset.isChild, '1');
    await panel.dispatch('click', openChildEditBtn);
    editor = panel.querySelector('.eg-child-item .eg-fact-editor[data-fact-id="f-child-1"]');
    assert.ok(editor, '折叠子记忆内部应展开 .eg-fact-editor');
    editor.querySelector('[data-role="edit-content"]').value = '备用电源保险丝与跳线均被人为拔除。';
    editor.querySelector('[data-role="edit-entities"]').value = '备用电源、跳线';
    editor.querySelector('[data-role="edit-keywords"]').value = '拔除保险丝、人为破坏';
    await panel.dispatch('click', editor.querySelector('[data-action="saveFactEditor"]'));
    assert.equal(updateFactCalls.length, 3);
    assert.deepEqual(updateFactCalls[2], {
        chatId: 'stage3b-chat',
        factId: 'f-child-1',
        patch: {
            content: '备用电源保险丝与跳线均被人为拔除。',
            entities: ['备用电源', '跳线'],
            keywords: ['拔除保险丝', '人为破坏']
        }
    });
    assert.match(panel.querySelector('.eg-child-item').textContent, /🔗 跳线/);

    console.log('[PASS] 3. memory_panel.js v2 状态栏开关、转跳词/检索词标签、增强搜索与三类卡片就地编辑');
}

// 4. 状态栏覆写保存/清空时必须立即刷新 DOM（不等待耗时后端 saveMetadata）且关闭编辑态
{
    const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const setOverrideBlock = indexSrc.slice(
        indexSrc.indexOf('async setStatusOverride('),
        indexSrc.indexOf('async clearStatusOverride(')
    );
    assert.ok(
        setOverrideBlock.indexOf('renderStatusBar()') >= 0 &&
        setOverrideBlock.indexOf('renderStatusBar()') < setOverrideBlock.indexOf('await persistCurrentGraph(chatId)'),
        'setStatusOverride 必须在 await persistCurrentGraph 前立即调用 renderStatusBar() 刷新 DOM'
    );
    const clearOverrideBlock = indexSrc.slice(
        indexSrc.indexOf('async clearStatusOverride('),
        indexSrc.indexOf('async setStatusBarEnabled(')
    );
    assert.ok(
        clearOverrideBlock.indexOf('renderStatusBar()') >= 0 &&
        clearOverrideBlock.indexOf('renderStatusBar()') < clearOverrideBlock.indexOf('await persistCurrentGraph(chatId)'),
        'clearStatusOverride 必须在 await persistCurrentGraph 前立即调用 renderStatusBar() 刷新 DOM'
    );
    const sbarSrc = fs.readFileSync(new URL('../status_bar.js', import.meta.url), 'utf8');
    const saveActionBlock = sbarSrc.slice(
        sbarSrc.indexOf("if (action === 'save-override')"),
        sbarSrc.indexOf("if (action === 'clear-override')")
    );
    assert.match(saveActionBlock, /uiState\.editingNpcId\s*=\s*null/, 'save-override 成功后应退出编辑态');
    assert.match(saveActionBlock, /syncVisibilityAndRender\((?:true)?\)/, 'save-override 成功后应立即重绘状态栏');
    console.log('[PASS] 4. 状态栏行内覆写即时刷新 DOM 与退出编辑态回归断言');
}

// 5. 手机端状态栏核心记忆垂直两行堆叠布局、超长 storyTime 换行、点击 toggle-core-expand 展开/收起与空卡片提示
{
    const longTime = '第35天·午后15:41—15:43（2025年11月22日）';
    const longContent = '林岚在暴雨夜的钟楼顶层与沈墨达成秘密协议：'.repeat(8); // > 150 chars
    assert.ok(longContent.length >= 150, '测试核心记忆应不少于 150 字');

    const mobileVm = {
        enabled: true,
        hasActiveChat: true,
        chatId: 'mobile-stack-chat',
        storyTime: longTime,
        location: '旧港区钟楼顶层露天观测台',
        presentNpcIds: ['LinLan', 'BlankNpc'],
        npcs: [
            {
                id: 'LinLan',
                name: '林岚',
                isPresent: true,
                state: '',
                mood: '',
                outfit: '',
                goal: '',
                abilities: [],
                coreFacts: [
                    { factId: 'cf-long-1', storyTime: longTime, content: longContent }
                ]
            },
            {
                id: 'BlankNpc',
                name: '路人甲',
                isPresent: true,
                state: '',
                mood: '',
                outfit: '',
                goal: '',
                abilities: [],
                coreFacts: []
            }
        ],
        relations: [{ from: 'LinLan', to: 'BlankNpc', label: '在暴雨夜达成长期暗中联络协议的秘密观察对象' }],
        coreFacts: [
            { factId: 'cf-long-1', storyTime: longTime, content: longContent }
        ]
    };

    // 5a. Tab 1 & Tab 3 均渲染 .eg-sbar-core-meta + .eg-sbar-core-text 垂直堆叠结构，且无状态字段空卡片文案正确
    const tab1Html = renderStatusBarHtml(mobileVm, { expanded: true, activeTab: 'npcs' });
    assert.match(tab1Html, /class="eg-sbar-core-item\s*"[^>]*data-sbar-action="toggle-core-expand"/);
    assert.match(tab1Html, /<div class="eg-sbar-core-meta"><span class="eg-sbar-core-star"[^>]*>⭐<\/span><span class="eg-sbar-core-time">第35天·午后15:41—15:43（2025年11月22日）<\/span><\/div><div class="eg-sbar-core-text">/);
    assert.match(tab1Html, /暂无状态记录（对话推进后自动更新，或点右上角「改状态」手填）/);

    const tab3Html = renderStatusBarHtml(mobileVm, { expanded: true, activeTab: 'runtime' });
    assert.match(tab3Html, /class="eg-sbar-core-row eg-sbar-core-item\s*"[^>]*data-sbar-action="toggle-core-expand"/);
    assert.match(tab3Html, /class="eg-sbar-core-meta"/);
    assert.match(tab3Html, /class="eg-sbar-core-text eg-sbar-core-content"/);

    // 5b. CSS 规则断言：.eg-sbar-core-item 为 flex-direction: column；.eg-sbar-core-time 允许换行不强制 nowrap；.eg-sbar-core-text 默认 3 行截断，.is-expanded 展开全文
    const coreItemCss = styleCss.match(/\.eg-sbar-core-item,\s*\.eg-sbar-core-row\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(coreItemCss, /display:\s*flex/, '.eg-sbar-core-item 必须为 flex 容器');
    assert.match(coreItemCss, /flex-direction:\s*column/, '.eg-sbar-core-item 必须为 flex-direction: column 垂直堆叠');
    assert.match(coreItemCss, /align-items:\s*stretch/, '.eg-sbar-core-item 必须 align-items: stretch');

    const coreTimeCss = styleCss.match(/\.eg-sbar-core-time\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(coreTimeCss, /white-space:\s*normal/, '.eg-sbar-core-time 必须允许自动换行 white-space: normal');
    assert.match(coreTimeCss, /word-break:\s*break-word/, '.eg-sbar-core-time 必须 word-break: break-word');
    assert.doesNotMatch(coreTimeCss, /white-space:\s*nowrap/, '.eg-sbar-core-time 严禁强制 white-space: nowrap 挤压正文');

    const coreTextCss = styleCss.match(/\.eg-sbar-core-text,\s*\.eg-sbar-core-content\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(coreTextCss, /width:\s*100%/, '.eg-sbar-core-text 必须占满 100% 宽度');
    assert.match(coreTextCss, /-webkit-line-clamp:\s*3/, '.eg-sbar-core-text 默认应 3 行截断');

    const coreExpandedCss = styleCss.match(/\.eg-sbar-core-item\.is-expanded[\s\S]*?\{[\s\S]*?\}/)?.[0] || '';
    assert.match(coreExpandedCss, /-webkit-line-clamp:\s*unset/, '.is-expanded 时必须解除 3 行截断');

    // 5c. 交互验证：点击 toggle-core-expand 切换 .is-expanded 展开/收起，且绝不关闭抽屉
    const sheld = new MiniElement('div', { id: 'sheld' });
    const chatEl = new MiniElement('div', { id: 'chat' });
    sheld.appendChild(chatEl);
    const docListeners = new Map();
    const prevDoc = globalThis.document;
    globalThis.document = {
        querySelector: sel => (sel === '#chat' ? chatEl : (sel === '#sheld' ? sheld : null)),
        getElementById: id => (id === 'eg-status-bar' ? sheld.querySelector('#eg-status-bar') : null),
        createElement: tag => new MiniElement(tag),
        addEventListener: (type, fn) => {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(fn);
        },
        removeEventListener: (type, fn) => {
            if (!docListeners.has(type)) return;
            docListeners.set(type, docListeners.get(type).filter(f => f !== fn));
        }
    };
    try {
        const controller = createStatusBarController();
        assert.equal(controller.mount(), true);
        controller.update(mobileVm);
        controller.expand('npcs');
        const rootEl = controller.getRootElement();
        let coreItem = rootEl.querySelector('.eg-sbar-core-item');
        assert.ok(coreItem, '应渲染出核心记忆项 .eg-sbar-core-item');
        assert.equal(coreItem.classList.contains('is-expanded'), false, '初始核心记忆应处于 3 行收起态');
        assert.equal(coreItem.getAttribute('aria-expanded'), 'false');

        // 模拟真实点击（先触发 document capture，再冒泡至 rootEl）
        const textNode = coreItem.querySelector('.eg-sbar-core-text');
        for (const fn of (docListeners.get('click') || [])) fn({ target: textNode });
        await rootEl.dispatch('click', textNode);

        assert.equal(controller.getUiState().expanded, true, '点击核心记忆展开绝不能关闭状态栏抽屉');
        coreItem = rootEl.querySelector('.eg-sbar-core-item');
        assert.equal(coreItem.classList.contains('is-expanded'), true, '首次点击后应添加 .is-expanded 展开全文');
        assert.equal(coreItem.getAttribute('aria-expanded'), 'true');

        // 再次点击收起
        await rootEl.dispatch('click', coreItem);
        assert.equal(controller.getUiState().expanded, true, '再次点击核心记忆收起同样不能关闭状态栏抽屉');
        coreItem = rootEl.querySelector('.eg-sbar-core-item');
        assert.equal(coreItem.classList.contains('is-expanded'), false, '再次点击后应移除 .is-expanded 收起全文');
        assert.equal(coreItem.getAttribute('aria-expanded'), 'false');

        controller.unmount();
    } finally {
        globalThis.document = prevDoc;
    }

    console.log('[PASS] 5. 手机端核心记忆垂直堆叠、超长 storyTime 换行、toggle-core-expand 展开收起与空卡片提示');
}

// 6. 强调/主操作按钮全主题高对比度回归断言（禁配 --SmartThemeEmColor）
{
    assert.doesNotMatch(
        styleCss,
        /--eg-acc-fg:\s*var\(--SmartThemeEmColor/,
        'style.css 中禁止再将 --eg-acc-fg 绑定到酒馆斜体色 --SmartThemeEmColor'
    );
    const accentBtnCss = styleCss.match(/\.eg-btn-accent\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(accentBtnCss, /color:\s*var\(--eg-fg\)/, '.eg-btn-accent 必须使用 var(--eg-fg) 高对比度前景色');
    assert.match(accentBtnCss, /background:\s*color-mix\(in srgb,\s*var\(--eg-acc\)/, '.eg-btn-accent 必须使用 color-mix 强调底色');

    const accentSoftCss = styleCss.match(/\.eg-btn-accent-soft\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(accentSoftCss, /color:\s*var\(--eg-fg\)/, '.eg-btn-accent-soft 必须提供 var(--eg-fg) 高对比度回退前景色');
    assert.match(accentSoftCss, /color:\s*color-mix\(in srgb,\s*var\(--eg-acc\)\s*45%,\s*var\(--eg-fg\)\)/, '.eg-btn-accent-soft 必须使用 45% 混合前景色保证对比度');

    const primaryBtnCss = styleCss.match(/\.egm-btn-primary\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(primaryBtnCss, /color:\s*var\(--eg-fg\)\s*!important/, '.egm-btn-primary 必须提供 var(--eg-fg) !important 高对比度回退前景色');
    assert.match(primaryBtnCss, /color:\s*color-mix\(in srgb,\s*var\(--eg-acc\)\s*45%,\s*var\(--eg-fg\)\)\s*!important/, '.egm-btn-primary 必须使用 45% 混合前景色并保留 !important');

    console.log('[PASS] 6. 强调/主操作按钮高对比度样式回归断言（--eg-acc-fg / .eg-btn-accent / .eg-btn-accent-soft / .egm-btn-primary）');
}

// 7. 顶栏通知条移出 header 独立成行 & 横向 Flex 防竖排挤压回归断言
{
    const headerStart = memoryPanelJs.indexOf('<header class="eg-modal-header">');
    const headerEnd = memoryPanelJs.indexOf('</header>', headerStart);
    assert.ok(headerStart >= 0 && headerEnd > headerStart, 'memory_panel.js 必须包含 <header class="eg-modal-header">...</header>');
    const headerChunk = memoryPanelJs.slice(headerStart, headerEnd + '</header>'.length);
    assert.equal(headerChunk.includes('data-state="notice"'), false, '顶栏 <header> 与 .eg-header-right 内不得包含 [data-state="notice"] 通知条');

    const afterHeaderChunk = memoryPanelJs.slice(headerEnd + '</header>'.length, headerEnd + '</header>'.length + 200);
    assert.match(
        afterHeaderChunk,
        /^\s*<div class="egm-notice" data-state="notice" aria-live="polite"><\/div>/,
        '[data-state="notice"] 必须紧跟 </header> 之后作为 #eg-memory-panel 的直接子元素'
    );

    const parsedModal = new MiniElement('div');
    parsedModal.innerHTML = `<div id="eg-memory-panel" class="eg-panel-modal">${memoryPanelJs.slice(headerStart, headerEnd + '</header>'.length)}<div class="egm-notice" data-state="notice" aria-live="polite"></div></div>`;
    const panelRoot = parsedModal.querySelector('#eg-memory-panel');
    const noticeNode = panelRoot.querySelector('[data-state="notice"]');
    assert.ok(noticeNode, '解析后的面板 DOM 必须包含 [data-state="notice"]');
    assert.equal(noticeNode.parentElement, panelRoot, '[data-state="notice"] 必须是 #eg-memory-panel 的直接子元素');
    assert.equal(noticeNode.closest('.eg-header-right'), null, '[data-state="notice"] 绝不能位于 .eg-header-right 内');
    assert.equal(noticeNode.closest('.eg-modal-header'), null, '[data-state="notice"] 绝不能位于 .eg-modal-header 内');

    const mainTabCss = styleCss.match(/\.eg-main-tab\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(mainTabCss, /white-space:\s*nowrap/, '.eg-main-tab 必须包含 white-space: nowrap');
    assert.match(mainTabCss, /flex-shrink:\s*0/, '.eg-main-tab 必须包含 flex-shrink: 0');

    const mainTabsCss = styleCss.match(/\.eg-main-tabs\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(mainTabsCss, /min-width:\s*0/, '.eg-main-tabs 必须包含 min-width: 0');
    assert.match(mainTabsCss, /overflow-x:\s*auto/, '.eg-main-tabs 必须包含 overflow-x: auto');

    const actionBannerCss = styleCss.match(/\.eg-action-banner\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(actionBannerCss, /flex-wrap:\s*wrap/, '.eg-action-banner 必须包含 flex-wrap: wrap');

    const actionBannerTextCss = styleCss.match(/\.eg-action-banner-text\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(actionBannerTextCss, /min-width:\s*180px/, '.eg-action-banner-text 必须包含 min-width: 180px');

    const directNoticeCss = styleCss.match(/:where\(#eg-memory-panel,\s*\.eg-panel-modal\)\s*>\s*\.egm-notice\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(directNoticeCss, /white-space:\s*normal/, '直接子元素 .egm-notice 必须允许自动换行 white-space: normal');
    assert.match(directNoticeCss, /max-width:\s*none/, '直接子元素 .egm-notice 必须取消最大宽度限制 max-width: none');

    const cardH3SpanCss = styleCss.match(/\.eg-panel-card\s+h3\s*>\s*span:first-child\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(cardH3SpanCss, /white-space:\s*nowrap/, '.eg-panel-card h3 > span:first-child 必须包含 white-space: nowrap');

    const wbTitleH2Css = styleCss.match(/\.eg-wb-title-left\s+h2\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(wbTitleH2Css, /white-space:\s*nowrap/, '.eg-wb-title-left h2 必须包含 white-space: nowrap');
    assert.match(wbTitleH2Css, /text-overflow:\s*ellipsis/, '.eg-wb-title-left h2 必须包含 text-overflow: ellipsis');

    console.log('[PASS] 7. 顶栏通知条移出 header 独立成行与横向 Flex 防竖排挤压回归断言');
}

console.log('=== Stage 3B 全部 UI / 解析 / 编辑回归断言通过 🚀 ===');
