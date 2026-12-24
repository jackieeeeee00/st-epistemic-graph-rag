import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const styleCss = fs.readFileSync(path.join(__dirname, '../style.css'), 'utf8');
const memoryPanelJs = fs.readFileSync(path.join(__dirname, '../memory_panel.js'), 'utf8');

console.log('=== 验证 Issue #69: 记忆面板千条记忆分页懒加载与移动端渲染层优化 ===');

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
        this.scrollTop = 0;
        this.clientHeight = 0;
        this.scrollHeight = 0;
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
        return this._text + this.children.map(c => c.textContent).join('');
    }
    set textContent(v) {
        this._text = String(v ?? '');
        this.children = [];
    }

    get innerHTML() {
        return this._text + this.children.map(c => c.outerHTML).join('');
    }
    set innerHTML(html) {
        this._text = '';
        this.children = [];
        for (const node of parseHtmlFragment(String(html || ''))) {
            this.appendChild(node);
        }
    }

    get outerHTML() {
        const tag = this.tagName.toLowerCase();
        const attrsStr = Object.entries(this.attrs)
            .map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`)
            .join('');
        if (VOID_TAGS.has(tag)) return `<${tag}${attrsStr}>`;
        return `<${tag}${attrsStr}>${this.innerHTML}</${tag}>`;
    }

    setAttribute(k, v) {
        const key = String(k).toLowerCase();
        this.attrs[key] = String(v ?? '');
        if (key === 'disabled') this.disabled = true;
        if (key === 'checked') this.checked = true;
        if (key === 'hidden') this.hidden = true;
        if (key === 'open') this.open = true;
    }
    getAttribute(k) { return this.attrs[String(k).toLowerCase()] ?? null; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, String(k).toLowerCase()); }
    removeAttribute(k) {
        const key = String(k).toLowerCase();
        delete this.attrs[key];
        if (key === 'disabled') this.disabled = false;
        if (key === 'checked') this.checked = false;
        if (key === 'hidden') this.hidden = false;
        if (key === 'open') this.open = false;
    }

    appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
    }
    append(...nodes) {
        for (const n of nodes) {
            if (typeof n === 'string') this._text += n;
            else if (n) this.appendChild(n);
        }
    }
    remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
    }

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }

    dispatchEvent(event) {
        const ev = event || {};
        if (!ev.target) ev.target = this;
        ev.preventDefault ??= () => {};
        ev.stopPropagation ??= () => {};
        let curr = this;
        while (curr) {
            const list = curr.listeners.get(ev.type) || [];
            for (const fn of list) fn(ev);
            if (!ev.bubbles) break;
            curr = curr.parentElement;
        }
        return true;
    }

    click() {
        return this.dispatchEvent({ type: 'click', target: this, bubbles: true });
    }

    matches(selector) {
        return selector.split(',').some(part => matchSimpleSelector(this, part.trim()));
    }

    closest(selector) {
        let curr = this;
        while (curr) {
            if (curr.matches(selector)) return curr;
            curr = curr.parentElement;
        }
        return null;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
        const out = [];
        const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
        const walk = node => {
            for (const child of node.children) {
                if (parts.some(p => matchCompoundSelector(child, p))) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }
}

function matchCompoundSelector(el, selector) {
    const tokens = selector.trim().split(/\s+/);
    if (tokens.length === 1) return matchSimpleSelector(el, tokens[0]);
    if (!matchSimpleSelector(el, tokens[tokens.length - 1])) return false;
    let curr = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i--) {
        while (curr && !matchSimpleSelector(curr, tokens[i])) {
            curr = curr.parentElement;
        }
        if (!curr) return false;
        curr = curr.parentElement;
    }
    return true;
}

function matchSimpleSelector(el, sel) {
    if (!sel) return false;
    let rest = sel;
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
        if (el.tagName !== tagMatch[0].toUpperCase()) return false;
        rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
        if (rest.startsWith('#')) {
            const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
            if (!m || el.id !== m[1]) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith('.')) {
            const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
            if (!m || !el.classList.contains(m[1])) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith('[')) {
            const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
            if (!m) return false;
            const attrName = m[1].toLowerCase();
            if (!el.hasAttribute(attrName)) return false;
            const expected = m[2] ?? m[3] ?? m[4];
            if (expected !== undefined && el.getAttribute(attrName) !== expected) return false;
            rest = rest.slice(m[0].length);
        } else {
            return false;
        }
    }
    return true;
}

function parseAttributes(attrStr) {
    const attrs = {};
    const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
        const name = m[1].toLowerCase();
        const val = m[2] ?? m[3] ?? m[4] ?? '';
        attrs[name] = decodeEntities(val);
    }
    return attrs;
}

function parseHtmlFragment(html) {
    const root = new MiniElement('div');
    const stack = [root];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)([^>]*?)\s*(\/?)>/g;
    let lastIndex = 0;
    let m;

    while ((m = tokenRe.exec(html)) !== null) {
        if (m.index > lastIndex) {
            const text = decodeEntities(html.slice(lastIndex, m.index));
            if (text) stack[stack.length - 1]._text += text;
        }
        lastIndex = tokenRe.lastIndex;

        if (m[0].startsWith('<!--')) continue;

        if (m[1]) {
            const closeTag = m[1].toUpperCase();
            for (let i = stack.length - 1; i >= 1; i--) {
                if (stack[i].tagName === closeTag) {
                    stack.length = i;
                    break;
                }
            }
            continue;
        }

        const tag = m[2].toLowerCase();
        const attrs = parseAttributes(m[3] || '');
        const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
        const el = new MiniElement(tag, attrs);
        stack[stack.length - 1].appendChild(el);
        if (!selfClose) stack.push(el);
    }

    if (lastIndex < html.length) {
        const tail = decodeEntities(html.slice(lastIndex));
        if (tail) stack[stack.length - 1]._text += tail;
    }

    return root.children;
}

function createPanelHarness(factsByNpc) {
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
            lastPopup = this;
        }
        show() { this.opts.onOpen?.(); }
        complete() { this.opts.onClose?.(); }
        completeCancelled() { this.opts.onClose?.(); }
    }

    const sandbox = {
        Popup: MockPopup,
        POPUP_TYPE: { DISPLAY: 1 },
        HARO_CLOSED_DATA_URL,
        HARO_OPEN_DATA_URL,
        document: fakeDoc,
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob, Date,
        requestAnimationFrame: fn => { fn(); return 1; },
        setTimeout: fn => { if (typeof fn === 'function') fn(); return 0; },
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const npcList = Object.keys(factsByNpc).map(id => ({ id, name: id, aliases: [], abilities: [] }));
    const totalCount = Object.values(factsByNpc).reduce((acc, arr) => acc + arr.length, 0);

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
            statusBarEnabled: true
        },
        inspector: {
            chatId: 'issue-69-chat',
            activeSpeaker: npcList[0]?.id || '',
            npcs: npcList,
            archivedNpcs: [],
            factCount: totalCount,
            coveredFloorCount: 1200,
            pluginHiddenCount: 0
        }
    };

    const actions = {
        getState: () => state,
        inspectNpc: npcId => ({
            npcId,
            aliases: [],
            abilities: [],
            items: factsByNpc[npcId] || []
        }),
        inspectAllFacts: () => ({
            items: Object.values(factsByNpc).flat()
        }),
        onPanelStateChange: () => {}
    };

    sandbox.mountMemoryWand(actions);
    sandbox.openMemoryCenter('memories');
    return {
        sandbox,
        getPanel: () => lastPopup.dlg,
        state
    };
}

// ===========================================================================
// 1. 千条记忆首屏分页 + 点击加载更多 + 触底自动追载 + 切筛选重置
// ===========================================================================
{
    const bigFacts = [];
    for (let i = 1; i <= 5; i++) {
        bigFacts.push({
            factId: `core-${i}`,
            shortId: `C${i}`,
            messageId: i,
            content: `核心记忆 ${i}`,
            sourceType: 'ACTOR',
            isCore: true
        });
    }
    for (let i = 1; i <= 1200; i++) {
        bigFacts.push({
            factId: `fact-${i}`,
            shortId: `F${i}`,
            messageId: 10 + i,
            content: i % 2 === 0 ? `普通记忆条目 ${i} alpha` : `普通记忆条目 ${i} beta`,
            sourceType: 'ACTOR',
            isCore: false
        });
    }

    const otherNpcFacts = [];
    for (let i = 1; i <= 60; i++) {
        otherNpcFacts.push({
            factId: `other-${i}`,
            shortId: `O${i}`,
            messageId: i,
            content: `另一角色记忆 ${i}`,
            sourceType: 'ACTOR',
            isCore: false
        });
    }

    const { sandbox, getPanel } = createPanelHarness({
        Alice: bigFacts,
        Bob: otherNpcFacts
    });

    const panel = getPanel();
    // 切换到 Alice（或全部视图也可，先测全部视图 1260 条普通 + 5 条核心，再切 Alice 测精确 1200 + 5）
    const aliceBtn = panel.querySelector('[data-action="selectNpc"][data-npc-id="Alice"]');
    assert.ok(aliceBtn, '应存在 Alice 角色切换按钮');
    aliceBtn.click();

    let cards = panel.querySelectorAll('.eg-memory-card');
    assert.equal(cards.length, 45, `首次渲染应仅渲染 5 核心 + 40 普通 = 45 张卡片，实际=${cards.length}`);

    const loadMoreBox = panel.querySelector('[data-wb="factLoadMore"]');
    assert.ok(loadMoreBox, '超过 40 条普通记忆时应渲染 [data-wb="factLoadMore"]');
    assert.ok(loadMoreBox.textContent.includes('已显示 40 / 1200'), '应显示 已显示 40 / 1200 文案');
    const loadMoreBtn = panel.querySelector('[data-action="loadMoreFacts"]');
    assert.ok(loadMoreBtn, '应存在 [data-action="loadMoreFacts"] 按钮');

    // 点击加载更多 -> 5 + 80 = 85
    loadMoreBtn.click();
    cards = panel.querySelectorAll('.eg-memory-card');
    assert.equal(cards.length, 85, `点击加载更多后应渲染 5 + 80 = 85 张卡片，实际=${cards.length}`);
    assert.ok(panel.querySelector('[data-wb="factLoadMore"]').textContent.includes('已显示 80 / 1200'));

    // 触底自动追载 -> 5 + 120 = 125
    const feedScroll = panel.querySelector('.eg-feed-scroll');
    feedScroll.scrollTop = 1800;
    feedScroll.clientHeight = 600;
    feedScroll.scrollHeight = 2500;
    feedScroll.dispatchEvent({ type: 'scroll', target: feedScroll });
    cards = panel.querySelectorAll('.eg-memory-card');
    assert.equal(cards.length, 125, `触底自动追载后应渲染 5 + 120 = 125 张卡片，实际=${cards.length}`);

    // 切换搜索词 -> 自动重置回 40
    const searchInput = panel.querySelector('[data-wb="search"]');
    searchInput.value = 'alpha';
    searchInput.dispatchEvent({ type: 'input', target: searchInput, bubbles: true });
    cards = panel.querySelectorAll('.eg-memory-card');
    assert.equal(cards.length, 40, `搜索后分页上限应重置为 40，实际=${cards.length}`);

    // 清空搜索词后切角色 Bob -> 重置为 40
    searchInput.value = '';
    searchInput.dispatchEvent({ type: 'input', target: searchInput, bubbles: true });
    const bobBtn = panel.querySelector('[data-action="selectNpc"][data-npc-id="Bob"]');
    bobBtn.click();
    cards = panel.querySelectorAll('.eg-memory-card');
    assert.equal(cards.length, 40, `切换角色 Bob 后分页上限应重置为 40，实际=${cards.length}`);

    console.log('[PASS] 1. 千条记忆首屏分页（45张）、点击加载更多（85张）、触底追载（125张）与筛选重置（40张）');

    // ===========================================================================
    // 2. 编辑态保底可见断言：正在编辑的卡片绝不会被分页裁掉
    // ===========================================================================
    // Bob 共有 60 条按 messageId 降序排列（60..1）。fact-other-10 位于索引 50（>= 40）
    vm.runInContext('editingFactId = "other-10";', sandbox);
    sandbox.refreshMemoryPanel();
    cards = panel.querySelectorAll('.eg-memory-card');
    assert.equal(cards.length, 51, `编辑索引 50 的卡片时应自动扩展到 51 张，实际=${cards.length}`);
    const editorEl = panel.querySelector('.eg-fact-editor[data-fact-id="other-10"]');
    assert.ok(editorEl, '正在编辑的卡片 other-10 及其行内编辑器必须保留在 DOM 中');

    console.log('[PASS] 2. 编辑态保底可见：索引 >= 40 的正在编辑卡片不会被分页裁掉');
}

// ===========================================================================
// 3. 小列表零侵入断言：10 条记忆全量渲染且不显示分页控制条
// ===========================================================================
{
    const smallFacts = [];
    for (let i = 1; i <= 10; i++) {
        smallFacts.push({
            factId: `small-${i}`,
            shortId: `S${i}`,
            messageId: i,
            content: `小列表记忆 ${i}`,
            sourceType: 'ACTOR',
            isCore: false
        });
    }

    const { getPanel } = createPanelHarness({ SmallNpc: smallFacts });
    const panel = getPanel();
    const cards = panel.querySelectorAll('.eg-memory-card');
    assert.equal(cards.length, 10, '10 条记忆应全量渲染');
    assert.equal(panel.querySelector('[data-wb="factLoadMore"]'), null, '少于 40 条时不渲染分页控制条');
    assert.equal(panel.querySelector('[data-action="loadMoreFacts"]'), null, '少于 40 条时不渲染加载更多按钮');

    console.log('[PASS] 3. 小列表零侵入：10 条记忆全量渲染且无多余分页条');
}

// ===========================================================================
// 4. CSS 渲染层优化断言
// ===========================================================================
{
    const cardBlock = styleCss.match(/\.eg-memory-card\s*\{[\s\S]*?\}/);
    assert.ok(cardBlock, 'style.css 必须包含 .eg-memory-card 规则');
    assert.match(cardBlock[0], /content-visibility:\s*auto\s*;/, '.eg-memory-card 必须包含 content-visibility: auto');
    assert.match(cardBlock[0], /contain-intrinsic-size:\s*auto\s+130px\s*;/, '.eg-memory-card 必须包含 contain-intrinsic-size: auto 130px');
    assert.match(cardBlock[0], /contain:\s*layout\s+style\s*;/, '.eg-memory-card 必须包含 contain: layout style');

    assert.match(styleCss, /\.eg-feed-load-more\s*\{/, 'style.css 必须包含 .eg-feed-load-more 样式');

    const mobileMediaMatches = styleCss.match(/@media\s*\(max-width:\s*780px\)\s*\{[\s\S]*?\n\}/g) || [];
    const hasMobileBackdropNone = mobileMediaMatches.some(block =>
        /backdrop-filter:\s*none\s*!important/.test(block)
        && /-webkit-backdrop-filter:\s*none\s*!important/.test(block)
    );
    assert.ok(hasMobileBackdropNone, '@media (max-width: 780px) 下必须包含 backdrop-filter: none !important 降合成层优化');

    console.log('[PASS] 4. CSS 渲染层优化：content-visibility: auto、contain-intrinsic-size 与移动端 backdrop-filter: none 全部命中');
}

console.log('=== Issue #69 全部前端性能与兼容性断言通过 🚀 ===');
