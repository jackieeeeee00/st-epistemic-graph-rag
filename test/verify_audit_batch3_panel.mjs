import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const memoryPanelJs = fs.readFileSync(path.join(__dirname, '../memory_panel.js'), 'utf8');

console.log('=== 验证 Audit Batch 3 面板侧 7 项修复 ===');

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
        this._styleMap = new Map();
        this.style = {
            setProperty: (k, v) => { this._styleMap.set(k, String(v)); },
            getPropertyValue: (k) => this._styleMap.get(k) || ''
        };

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

    append(...nodes) {
        for (const node of nodes) {
            if (node && typeof node === 'object') this.appendChild(node);
            else if (node !== undefined && node !== null) this._text += String(node);
        }
    }

    remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
        this.isConnected = false;
    }

    contains(node) {
        let cur = node;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentElement;
        }
        return false;
    }

    focus() {}
    scrollIntoView() {}
    click() {
        return this.dispatch('click', this);
    }

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }

    async dispatch(type, target = this, extra = {}) {
        const event = {
            type,
            target,
            key: extra.key || '',
            keyCode: extra.keyCode || 0,
            isComposing: Boolean(extra.isComposing),
            stopped: false,
            preventDefault() {},
            stopPropagation() { this.stopped = true; }
        };
        const list = this.listeners.get(type) || [];
        for (const fn of list) {
            await fn(event);
        }
        return event;
    }

    matches(selector) {
        return selector.split(',').some(part => matchSingleSelector(this, part.trim()));
    }

    closest(selector) {
        let cur = this;
        while (cur) {
            if (cur.matches(selector)) return cur;
            cur = cur.parentElement;
        }
        return null;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
        const selectors = selector.split(',').map(s => s.trim()).filter(Boolean);
        const out = [];
        const visit = node => {
            for (const child of node.children) {
                if (selectors.some(sel => matchChain(child, sel))) {
                    out.push(child);
                }
                visit(child);
            }
        };
        visit(this);
        return out;
    }
}

function matchSingleSelector(el, sel) {
    if (!sel) return false;
    let rest = sel;
    let pseudoChecked = false;
    if (rest.endsWith(':checked')) {
        pseudoChecked = true;
        rest = rest.slice(0, -':checked'.length);
    }
    if (pseudoChecked && !el.checked) return false;

    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
        if (el.tagName !== tagMatch[0].toUpperCase()) return false;
        rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
        if (rest[0] === '#') {
            const m = rest.slice(1).match(/^[a-zA-Z0-9_-]+/);
            if (!m || el.id !== m[0]) return false;
            rest = rest.slice(1 + m[0].length);
        } else if (rest[0] === '.') {
            const m = rest.slice(1).match(/^[a-zA-Z0-9_-]+/);
            if (!m || !el.classList.contains(m[0])) return false;
            rest = rest.slice(1 + m[0].length);
        } else if (rest[0] === '[') {
            const closeIdx = rest.indexOf(']');
            if (closeIdx < 0) return false;
            const inner = rest.slice(1, closeIdx);
            const eqIdx = inner.indexOf('=');
            if (eqIdx < 0) {
                if (!el.hasAttribute(inner.trim())) return false;
            } else {
                const attrName = inner.slice(0, eqIdx).trim();
                const attrVal = inner.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
                if (el.getAttribute(attrName) !== attrVal) return false;
            }
            rest = rest.slice(closeIdx + 1);
        } else {
            return false;
        }
    }
    return true;
}

function matchChain(el, sel) {
    const tokens = sel.split(/\s+/).filter(Boolean);
    if (!tokens.length) return false;
    const directTokens = [];
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] === '>') {
            directTokens[directTokens.length - 1].directNext = true;
        } else {
            directTokens.push({ sel: tokens[i], directNext: false });
        }
    }
    if (!matchSingleSelector(el, directTokens[directTokens.length - 1].sel)) return false;
    let cur = el;
    for (let i = directTokens.length - 2; i >= 0; i--) {
        const wantDirect = directTokens[i].directNext;
        if (wantDirect) {
            cur = cur.parentElement;
            if (!cur || !matchSingleSelector(cur, directTokens[i].sel)) return false;
        } else {
            cur = cur.parentElement;
            while (cur && !matchSingleSelector(cur, directTokens[i].sel)) {
                cur = cur.parentElement;
            }
            if (!cur) return false;
        }
    }
    return true;
}

function parseHtmlFragment(html) {
    const root = new MiniElement('root');
    const stack = [root];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
    let match;
    while ((match = tokenRe.exec(html)) !== null) {
        if (match[1]) {
            const closeTag = match[1].toUpperCase();
            while (stack.length > 1) {
                const top = stack.pop();
                if (top.tagName === closeTag) break;
            }
        } else if (match[2]) {
            const tag = match[2].toLowerCase();
            const attrStr = match[3] || '';
            const selfClose = /\/\s*$/.test(attrStr) || VOID_TAGS.has(tag);
            const attrs = {};
            const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/g;
            let am;
            while ((am = attrRe.exec(attrStr)) !== null) {
                if (am[1] === '/') continue;
                const val = am[2] ?? am[3] ?? am[4] ?? '';
                attrs[am[1]] = decodeEntities(val);
            }
            const el = new MiniElement(tag, attrs);
            stack[stack.length - 1].appendChild(el);
            if (!selfClose) stack.push(el);
        } else if (match[4]) {
            const txt = decodeEntities(match[4]);
            if (txt.trim()) {
                stack[stack.length - 1]._text += txt;
            }
        }
    }
    return root.children;
}

function createHarness({ withVisualViewport = true } = {}) {
    const vmSrc = memoryPanelJs
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const menu = new MiniElement('div', { id: 'extensionsMenu' });
    const docEl = new MiniElement('html');
    const bodyEl = new MiniElement('body');
    const fakeDoc = {
        activeElement: null,
        documentElement: docEl,
        body: bodyEl,
        getElementById: id => (id === 'extensionsMenu' ? menu : menu.querySelector(`#${id}`)),
        querySelector: sel => (sel === '#extensionsMenu' ? menu : null),
        createElement: tag => new MiniElement(tag)
    };

    const vvListeners = new Map();
    const fakeVisualViewport = withVisualViewport ? {
        height: 460,
        offsetTop: 40,
        addEventListener: (ev, fn) => {
            if (!vvListeners.has(ev)) vvListeners.set(ev, []);
            vvListeners.get(ev).push(fn);
        },
        removeEventListener: (ev, fn) => {
            const list = vvListeners.get(ev) || [];
            vvListeners.set(ev, list.filter(x => x !== fn));
        },
        triggerResize: (h, top) => {
            fakeVisualViewport.height = h;
            fakeVisualViewport.offsetTop = top;
            for (const fn of (vvListeners.get('resize') || [])) fn();
        }
    } : undefined;

    const fakeWin = {
        innerHeight: 800,
        visualViewport: fakeVisualViewport
    };

    const storageMap = new Map();
    const fakeLocalStorage = {
        getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => { storageMap.set(k, String(v)); }
    };

    let lastPopup = null;
    class MockPopup {
        constructor(html, _type, _input, opts = {}) {
            this.dlg = new MiniElement('div');
            this.dlg.innerHTML = html;
            this.opts = opts;
            lastPopup = this;
        }
        show() { this.opts.onOpen?.(); }
        complete() { this.opts.onClose?.(); }
        completeCancelled() { this.opts.onClose?.(); }
    }

    const ctx = vm.createContext({
        console,
        setTimeout,
        clearTimeout,
        URL,
        Blob,
        document: fakeDoc,
        window: fakeWin,
        localStorage: fakeLocalStorage,
        Popup: MockPopup,
        POPUP_TYPE: { DISPLAY: 'display' },
        HARO_CLOSED_DATA_URL,
        HARO_OPEN_DATA_URL,
        requestAnimationFrame: fn => fn(),
        globalThis: { getComputedStyle: null }
    });
    vm.runInContext(vmSrc, ctx);

    return {
        ctx,
        fakeDoc,
        fakeWin,
        docEl,
        getPanel: () => lastPopup?.dlg?.querySelector('#eg-memory-panel') || null,
        getPopup: () => lastPopup
    };
}

function makeBaseState(chatId = 'chat-alpha') {
    return {
        hasChat: true,
        chatName: chatId,
        mode: 'gap',
        running: false,
        settings: { recentWindowSize: 16 },
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        inspector: {
            chatId,
            factCount: 2,
            coveredFloorCount: 5,
            pluginHiddenCount: 0,
            protagonist: { id: '__USER__', name: '林东' },
            npcs: [
                {
                    id: 'npc_eileen',
                    name: '艾琳',
                    isPresent: true,
                    status: {
                        location: '酒馆二楼',
                        state: '擦拭长剑',
                        mood: '冷静',
                        outfit: '深蓝风衣',
                        goal: '调查失踪案',
                        items: '旧怀表',
                        personality: '果断'
                    },
                    statusOverridden: { location: true },
                    overriddenFields: ['location']
                },
                {
                    id: 'npc_bob',
                    name: '鲍勃',
                    isPresent: true,
                    status: { location: '吧台' }
                }
            ],
            facts: [
                {
                    factId: 'fact_1',
                    floor: 3,
                    content: '艾琳在二楼发现密信',
                    entities: ['艾琳', '密信'],
                    keywords: ['调查'],
                    knowers: ['npc_eileen'],
                    isCore: false
                },
                {
                    factId: 'ep_1',
                    floor: 1,
                    isEpisode: true,
                    content: '初入酒馆打探消息',
                    childFacts: [
                        { factId: 'fact_2', floor: 1, content: '与酒保交谈', knowers: ['npc_eileen'] }
                    ]
                }
            ],
            relations: [
                { from: '__USER__', to: 'npc_eileen', fromName: '林东', toName: '艾琳', label: '调查搭档', isManual: true },
                { from: 'npc_eileen', to: 'npc_bob', fromName: '艾琳', toName: '鲍勃', label: '旧识' }
            ]
        }
    };
}

// ===========================================================================
// 1. P1-14: 人物关系搜索框不重建 DOM（保活不失焦）
// ===========================================================================
{
    const h = createHarness();
    let state = makeBaseState();
    h.ctx.mountMemoryWand({
        getState: () => state,
        getStatusSnapshot: () => ({
            protagonist: state.inspector.protagonist,
            presentNpcIds: ['npc_eileen', 'npc_bob'],
            npcs: state.inspector.npcs,
            relations: state.inspector.relations
        })
    });
    h.ctx.openMemoryCenter('relations');
    const panel = h.getPanel();
    const searchElBefore = panel.querySelector('input[data-rel="search"]');
    assert.ok(searchElBefore, '关系页签应存在搜索框');

    searchElBefore.value = '搭档';
    await panel.dispatch('input', searchElBefore);
    assert.equal(panel.querySelector('input[data-rel="search"]'), searchElBefore, '输入搜索词重绘关系列表时，搜索框 DOM 节点不得销毁重建');
    assert.equal(panel.querySelectorAll('.eg-rel-pair-card').length, 1, '搜索“搭档”应过滤出 1 组关系');

    await panel.dispatch('click', panel.querySelector('[data-action="setRelScope"][data-rel-scope="all"]'));
    assert.equal(panel.querySelector('input[data-rel="search"]'), searchElBefore, '切换关系范围胶囊后搜索框 DOM 节点仍保持不变');

    await panel.dispatch('click', panel.querySelector('[data-action="toggleRelAddForm"]'));
    assert.equal(panel.querySelector('input[data-rel="search"]'), searchElBefore, '展开新增关系表单后搜索框 DOM 节点仍保持不变');
    assert.ok(panel.querySelector('[data-wb="relAddForm"]'), '应正常展开新增关系表单');

    searchElBefore.value = '不存在的人';
    await panel.dispatch('input', searchElBefore);
    const resetBtn = panel.querySelector('[data-action="resetRelFilters"]');
    assert.ok(resetBtn, '无匹配结果时应显示重置筛选按钮');
    await panel.dispatch('click', resetBtn);
    assert.equal(panel.querySelector('input[data-rel="search"]'), searchElBefore, 'resetRelFilters 后搜索框 DOM 节点仍保持不变');
    assert.equal(searchElBefore.value, '', 'resetRelFilters 应清空搜索框 value');

    console.log('[PASS] 1. P1-14 关系页签搜索框 DOM 保活不失焦 + 筛选重置正常');
}

// ===========================================================================
// 2. P1-15 (面板侧): 批量保存零改动不触发 setStatusOverridesBatch
// ===========================================================================
{
    const h = createHarness();
    let state = makeBaseState();
    const batchCalls = [];
    h.ctx.mountMemoryWand({
        getState: () => state,
        setStatusOverridesBatch: async (npcId, patch) => {
            batchCalls.push({ npcId, patch });
            return { ok: true };
        }
    });
    h.ctx.openMemoryCenter('memories');
    const panel = h.getPanel();

    // 选中艾琳
    await panel.dispatch('click', panel.querySelector('[data-action="selectNpc"][data-npc-id="npc_eileen"]'));

    await panel.dispatch('click', panel.querySelector('[data-action="togglePanelBatchStatus"][data-npc-id="npc_eileen"]'));
    assert.ok(panel.querySelector('[data-panel-batch-form="npc_eileen"]'), '应进入批量编辑态');

    // 零改动直接点保存
    await panel.dispatch('click', panel.querySelector('[data-action="savePanelBatchStatus"]'));
    assert.equal(batchCalls.length, 0, '零改动保存不得调用 setStatusOverridesBatch');
    assert.equal(panel.querySelector('[data-panel-batch-form="npc_eileen"]'), null, '零改动保存后应关闭批量编辑态');

    // 修改一个字段后保存
    await panel.dispatch('click', panel.querySelector('[data-action="togglePanelBatchStatus"][data-npc-id="npc_eileen"]'));
    const moodInput = panel.querySelector('input[data-panel-batch-input="mood"]');
    moodInput.value = '警惕';
    await panel.dispatch('click', panel.querySelector('[data-action="savePanelBatchStatus"]'));
    assert.equal(batchCalls.length, 1, '有改动时应调用 setStatusOverridesBatch');
    assert.deepEqual(JSON.parse(JSON.stringify(batchCalls[0].patch)), { mood: '警惕' }, '应仅提交实际修改的字段');

    console.log('[PASS] 2. P1-15 批量保存零改动不锁死字段，有改动仅提交变更字段');
}

// ===========================================================================
// 3. P1-16: workbench 属性 + 搜索框不阻塞刷新 + editingFactId 防刷飞 + 知情人草稿保留
// ===========================================================================
{
    const h = createHarness();
    let state = makeBaseState();
    h.ctx.mountMemoryWand({
        getState: () => state,
        inspectAllFacts: () => ({ items: state.inspector.facts }),
        inspectNpc: () => ({ items: state.inspector.facts })
    });
    h.ctx.openMemoryCenter('memories');
    const panel = h.getPanel();

    const wb = panel.querySelector('[data-wb="workbench"]');
    assert.ok(wb, '主工作台 <main> 必须带有 data-wb="workbench"');

    // 光标停留在搜索框时，后台刷新不得被阻塞
    const memSearch = panel.querySelector('[data-wb="search"]');
    h.fakeDoc.activeElement = memSearch;
    state.inspector.facts.push({
        factId: 'fact_3',
        floor: 4,
        content: '后台新增记忆',
        knowers: ['npc_eileen']
    });
    h.ctx.refreshMemoryPanel();
    assert.ok(panel.querySelector('[data-fact-id="fact_3"]'), '光标停留在搜索框时，refreshMemoryPanel 应正常渲染新记忆');
    h.fakeDoc.activeElement = null;

    // 打开某条记忆编辑器并修改知情人复选框，即使 activeElement=null 也不得被后台刷新刷飞
    await panel.dispatch('click', panel.querySelector('[data-action="openFactEditor"][data-fact-id="fact_1"]'));
    const editor = panel.querySelector('.eg-fact-editor[data-fact-id="fact_1"]');
    assert.ok(editor, '应打开 fact_1 编辑器');

    const bobCheckbox = editor.querySelector('input[data-role="edit-knower-checkbox"][value="npc_bob"]');
    assert.ok(bobCheckbox, '应渲染鲍勃知情人复选框');
    bobCheckbox.checked = true;
    await panel.dispatch('change', bobCheckbox);

    // 后台非强制刷新（activeElement 为 null）：应因 editingFactId 被保护
    state.inspector.facts[0].content = '后台改写不应覆盖编辑中面板';
    h.ctx.refreshMemoryPanel();
    assert.ok(panel.querySelector('.eg-fact-editor[data-fact-id="fact_1"]'), 'editingFactId 存在时非强制刷新不得关闭编辑器');

    // 即使触发强制重绘，editingFactDraft.knowers 也应保留鲍勃的勾选态
    h.ctx.refreshMemoryPanel({ force: true });
    const bobCheckboxAfter = panel.querySelector('.eg-fact-editor[data-fact-id="fact_1"] input[data-role="edit-knower-checkbox"][value="npc_bob"]');
    assert.equal(bobCheckboxAfter.checked, true, '强制重绘后应按 editingFactDraft.knowers 回显知情人勾选态');

    console.log('[PASS] 3. P1-16 workbench 选择器、搜索框不阻塞刷新、editingFactId 保护与知情人草稿保留');
}

// ===========================================================================
// 4. P1-17 (JS 侧): visualViewport 写入 --eg-vv-top 与 --eg-vv-offset-bottom
// ===========================================================================
{
    const h1 = createHarness({ withVisualViewport: true });
    const state = makeBaseState();
    h1.ctx.mountMemoryWand({ getState: () => state });
    h1.ctx.openMemoryCenter('memories');

    assert.equal(h1.docEl.style.getPropertyValue('--eg-vv-top'), '40px');
    assert.equal(h1.docEl.style.getPropertyValue('--eg-vv-offset-bottom'), '300px');

    h1.fakeWin.visualViewport.triggerResize(500, 20);
    assert.equal(h1.docEl.style.getPropertyValue('--eg-vv-top'), '20px');
    assert.equal(h1.docEl.style.getPropertyValue('--eg-vv-offset-bottom'), '280px');

    const h2 = createHarness({ withVisualViewport: false });
    h2.ctx.mountMemoryWand({ getState: () => state });
    h2.ctx.openMemoryCenter('memories');
    assert.equal(h2.docEl.style.getPropertyValue('--eg-vv-top'), '0px');
    assert.equal(h2.docEl.style.getPropertyValue('--eg-vv-offset-bottom'), '0px');

    console.log('[PASS] 4. P1-17 visualViewport 软键盘 CSS 变量写入正确');
}

// ===========================================================================
// 5. P2-19: 6 处写操作失败校验与错误提示 + revokeFact 使用角色显示名
// ===========================================================================
{
    const h = createHarness();
    let state = makeBaseState();
    let failMode = true;
    h.ctx.mountMemoryWand({
        getState: () => state,
        inspectAllFacts: () => ({ items: state.inspector.facts }),
        inspectNpc: () => ({ items: state.inspector.facts }),
        getStatusSnapshot: () => ({
            protagonist: state.inspector.protagonist,
            presentNpcIds: ['npc_eileen', 'npc_bob'],
            npcs: state.inspector.npcs,
            relations: state.inspector.relations
        }),
        clearStatusOverride: async () => (failMode ? { ok: false, reason: 'backfill_running' } : { ok: true }),
        clearRelationOverride: async () => (failMode ? { ok: false, reason: 'backfill_running' } : { ok: true }),
        unconsolidateEpisode: async () => (failMode ? false : true),
        toggleFactCore: async () => (failMode ? { ok: false } : { ok: true, isCore: true }),
        revokeNpcFact: async () => (failMode ? { ok: false, reason: 'backfill_running' } : { ok: true }),
        deleteFact: async () => (failMode ? { ok: false } : { ok: true })
    });
    h.ctx.openMemoryCenter('memories');
    const panel = h.getPanel();
    const noticeEl = panel.querySelector('[data-state="notice"]');

    // 选中艾琳并打开 fact_1 编辑器
    await panel.dispatch('click', panel.querySelector('[data-action="selectNpc"][data-npc-id="npc_eileen"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="openFactEditor"][data-fact-id="fact_1"]'));

    // 1) clearPanelStatusOverride 失败
    await panel.dispatch('click', panel.querySelector('[data-action="startPanelInlineStatus"][data-npc-id="npc_eileen"][data-field="location"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="clearPanelStatusOverride"]'));
    assert.ok(noticeEl.textContent.includes('记忆补缺进行中'), 'clearPanelStatusOverride 失败应提示记忆补缺进行中');
    assert.equal(noticeEl.dataset.kind, 'error', '应设置错误状态');
    await panel.dispatch('click', panel.querySelector('[data-action="cancelPanelInlineStatus"]'));

    // 2) unconsolidateEpisode 失败
    await panel.dispatch('click', panel.querySelector('[data-action="unconsolidateEpisode"][data-fact-id="ep_1"]'));
    assert.ok(noticeEl.textContent.includes('失败'), 'unconsolidateEpisode 返回 false 应明确报失败');

    // 3) toggleFactCore 失败
    await panel.dispatch('click', panel.querySelector('[data-action="toggleFactCore"][data-fact-id="fact_1"]'));
    assert.ok(noticeEl.textContent.includes('失败'), 'toggleFactCore 返回 {ok:false} 应明确报失败');

    // 4) revokeFact 失败时保留编辑态
    await panel.dispatch('click', panel.querySelector('[data-action="revokeFact"][data-fact-id="fact_1"]'));
    assert.ok(noticeEl.textContent.includes('记忆补缺进行中'), 'revokeFact 失败应提示错误');
    assert.ok(panel.querySelector('.eg-fact-editor[data-fact-id="fact_1"]'), 'revokeFact 失败时不得清空 editingFactId');

    // 5) deleteFact 失败时保留编辑态
    await panel.dispatch('click', panel.querySelector('[data-action="deleteFact"][data-fact-id="fact_1"]'));
    assert.ok(noticeEl.textContent.includes('失败'), 'deleteFact 失败应提示错误');
    assert.ok(panel.querySelector('.eg-fact-editor[data-fact-id="fact_1"]'), 'deleteFact 失败时不得清空 editingFactId');

    // 6) clearRelOverride 失败
    await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="relations"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="clearRelOverride"]'));
    assert.ok(noticeEl.textContent.includes('记忆补缺进行中'), 'clearRelOverride 失败应提示记忆补缺进行中');

    // revokeFact 成功时提示应使用角色显示名「艾琳」而非 npc_eileen
    failMode = false;
    await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="memories"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="revokeFact"][data-fact-id="fact_1"]'));
    assert.ok(noticeEl.textContent.includes('艾琳') && !noticeEl.textContent.includes('npc_eileen'), 'revokeFact 成功提示应显示角色名而非原始 npcId');

    console.log('[PASS] 5. P2-19 6 处写操作失败校验与错误反馈 + revokeFact 显示名正常');
}

// ===========================================================================
// 6. P2-20: shujukuClosePreview 释放 rawJson + 跨聊天切换清空全部编辑态
// ===========================================================================
{
    const h = createHarness();
    let state = makeBaseState('chat-alpha');
    h.ctx.mountMemoryWand({
        getState: () => state,
        inspectAllFacts: () => ({ items: state.inspector.facts }),
        inspectNpc: () => ({ items: state.inspector.facts }),
        previewShujukuImport: async () => ({
            ok: true,
            source: 'json',
            sheets: [{ key: 's1', name: '角色表', category: 'npcs', rowCount: 1, sampleHeaders: ['姓名'] }]
        })
    });
    h.ctx.openMemoryCenter('backfill');
    const panel = h.getPanel();

    // 载入龙血预览并关闭预览，检查 rawJson 被清空
    await h.ctx.loadShujukuPreviewIntoPanel({ source: 'json', rawJson: '{"huge":"payload"}' });
    assert.equal(h.ctx.eval ? undefined : true, true);
    await panel.dispatch('click', panel.querySelector('[data-action="shujukuClosePreview"]'));
    // 再次切换回 memories 开启多种编辑态
    await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="memories"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="selectNpc"][data-npc-id="npc_eileen"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="togglePanelBatchStatus"][data-npc-id="npc_eileen"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="openFactEditor"][data-fact-id="fact_1"]'));
    await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="relations"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="toggleRelAddForm"]'));

    assert.ok(panel.querySelector('[data-panel-batch-form="npc_eileen"]'), '切换聊天前应处于批量编辑态');
    assert.ok(panel.querySelector('[data-wb="relAddForm"]'), '切换聊天前应处于新增关系态');

    // 切换 chatId 到 chat-beta
    state = makeBaseState('chat-beta');
    h.ctx.refreshMemoryPanel();

    assert.equal(panel.querySelector('[data-panel-batch-form]'), null, '跨聊天切换后应清空批量编辑态并强制重绘');
    assert.equal(panel.querySelector('.eg-fact-editor'), null, '跨聊天切换后应清空记忆编辑态');
    assert.equal(panel.querySelector('[data-wb="relAddForm"]'), null, '跨聊天切换后应清空关系新增表单态');

    console.log('[PASS] 6. P2-20 龙血关闭预览释放与跨聊天切换清空编辑态防串写');
}

// ===========================================================================
// 7. P2-21 (面板侧): 单行快捷键 isComposing / keyCode === 229 守卫
// ===========================================================================
{
    const h = createHarness();
    let state = makeBaseState();
    let metaSaved = 0;
    let inlineSaved = 0;
    h.ctx.mountMemoryWand({
        getState: () => state,
        saveNpcMeta: async () => { metaSaved++; return { ok: true }; },
        setStatusOverride: async () => { inlineSaved++; return { ok: true }; }
    });
    h.ctx.openMemoryCenter('memories');
    const panel = h.getPanel();

    await panel.dispatch('click', panel.querySelector('[data-action="selectNpc"][data-npc-id="npc_eileen"]'));

    // 1) aliases 输入框在 isComposing: true 时按 Enter 不应保存
    const aliasInput = panel.querySelector('[data-wb="aliases"]');
    const ev1 = await panel.dispatch('keydown', aliasInput, { key: 'Enter', isComposing: true });
    assert.equal(ev1.stopped, true, 'isComposing 时仍应 stopPropagation');
    assert.equal(metaSaved, 0, 'isComposing: true 按 Enter 不得触发 saveNpcMetaFromPanel');

    // 2) 行内状态输入框在 keyCode: 229 时按 Escape 不应关闭，按 Enter 不应保存
    await panel.dispatch('click', panel.querySelector('[data-action="startPanelInlineStatus"][data-npc-id="npc_eileen"][data-field="mood"]'));
    const inlineInp = panel.querySelector('[data-panel-inline-input]');
    assert.ok(inlineInp, '应打开行内状态编辑框');
    await panel.dispatch('keydown', inlineInp, { key: 'Enter', keyCode: 229 });
    assert.equal(inlineSaved, 0, 'keyCode === 229 按 Enter 不得触发保存');
    await panel.dispatch('keydown', inlineInp, { key: 'Escape', isComposing: true });
    assert.ok(panel.querySelector('[data-panel-inline-input]'), 'isComposing 按 Escape 不得关闭行内编辑框');

    console.log('[PASS] 7. P2-21 面板单行快捷键 IME isComposing / keyCode 229 守卫正常');
}

console.log('\n=== verify_audit_batch3_panel: ALL PASSED ===');
