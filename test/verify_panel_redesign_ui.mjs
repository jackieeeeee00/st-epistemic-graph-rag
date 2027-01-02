import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { renderStatusBarHtml, createStatusBarController } from '../status_bar.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const styleCss = fs.readFileSync(path.join(__dirname, '../style.css'), 'utf8');
const memoryPanelJs = fs.readFileSync(path.join(__dirname, '../memory_panel.js'), 'utf8');

console.log('=== 验证 Stage B 前端：状态栏原地编辑/批量保存 + 记忆中心档案卡折叠 + 独立人物关系页签 + 跨端样式 ===');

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
        const event = { type, target, preventDefault() {}, stopPropagation() {}, ...extra };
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
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
        if (el.tagName !== tagMatch[0].toUpperCase()) return false;
        rest = rest.slice(tagMatch[0].length);
    }
    while (rest) {
        if (rest.startsWith('#')) {
            const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
            if (!m || el.id !== m[1]) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith('.')) {
            const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
            if (!m || !el.classList.contains(m[1])) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith('[')) {
            const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
            if (!m) return false;
            const attrVal = el.getAttribute(m[1]);
            if (m[2] !== undefined) {
                if (attrVal !== m[2]) return false;
            } else if (attrVal === null) {
                return false;
            }
            rest = rest.slice(m[0].length);
        } else {
            return false;
        }
    }
    return true;
}

function matchSelectorPath(el, selector) {
    const tokens = selector.trim().split(/\s+/);
    if (!matchSimple(el, tokens[tokens.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !matchSimple(cur, tokens[i])) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
    }
    return true;
}

function parseHtmlFragment(html) {
    const root = new MiniElement('div');
    const stack = [root];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)>|<([a-zA-Z0-9_-]+)([^>]*?)(\/?)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
        if (m[0].startsWith('<!--')) continue;
        if (m[1]) {
            const tag = m[1].toUpperCase();
            while (stack.length > 1 && stack[stack.length - 1].tagName !== tag) stack.pop();
            if (stack.length > 1) stack.pop();
        } else if (m[2]) {
            const tag = m[2].toLowerCase();
            const attrs = {};
            const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
            let am;
            while ((am = attrRe.exec(m[3])) !== null) {
                attrs[am[1]] = am[2] !== undefined ? decodeEntities(am[2]) : '';
            }
            const el = new MiniElement(tag, attrs);
            stack[stack.length - 1].appendChild(el);
            if (!m[4] && !VOID_TAGS.has(tag)) stack.push(el);
        } else if (m[5]) {
            const text = decodeEntities(m[5]);
            if (text && stack[stack.length - 1]) {
                const parent = stack[stack.length - 1];
                parent._text += text;
            }
        }
    }
    return root.children;
}

// ===========================================================================
// 1. status_bar.js: 顶栏保留、真正原地编辑、批量保存零丢字、小框关系成对合并
// ===========================================================================
{
    const vmData = {
        enabled: true,
        hasActiveChat: true,
        chatId: 'sbar-redesign-1',
        storyTime: '第3天·黄昏 17:40',
        location: '旧港区仓库',
        protagonist: {
            id: '__USER__',
            name: '陈默',
            location: '旧港区仓库',
            locationInherited: true,
            state: '警戒观察',
            mood: '冷静',
            outfit: '黑色风衣',
            goal: '接应线人',
            items: '加密终端',
            personality: '谨慎',
            overriddenFields: [],
            hasStatusData: true
        },
        npcs: [
            {
                id: 'Eileen',
                name: '艾琳',
                isPresent: true,
                location: '旧港区仓库二层',
                state: '架起望远镜',
                mood: '紧张',
                outfit: '深灰风衣',
                goal: '确认接头信号',
                items: '信号枪',
                personality: '敏锐',
                overriddenFields: []
            },
            {
                id: 'Captain',
                name: '老船长',
                isPresent: true,
                location: '旧港区仓库',
                state: '抽烟斗',
                mood: '沉默',
                overriddenFields: []
            }
        ],
        presentNpcIds: ['Eileen', 'Captain'],
        relations: [
            { from: 'Eileen', to: 'Captain', label: '昔日搭档，如今互相试探' },
            { from: 'Captain', to: 'Eileen', label: '暗中保护但嘴上不承认' }
        ]
    };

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

    const inlineCalls = [];
    const batchCalls = [];
    const relUpserts = [];
    const relDeletes = [];
    const openCalls = [];

    try {
        const controller = createStatusBarController({
            onOpenMemoryPanel: (npcId, tab) => openCalls.push({ npcId, tab }),
            onSaveOverride: async (npcId, field, value) => {
                inlineCalls.push({ npcId, field, value });
                return { ok: true };
            },
            onSaveOverridesBatch: async (npcId, patch) => {
                batchCalls.push({ npcId, patch });
                return { ok: true };
            },
            onUpsertRelation: async (from, to, label) => {
                relUpserts.push({ from, to, label });
                return { ok: true };
            },
            onDeleteRelation: async (from, to) => {
                relDeletes.push({ from, to });
                return { ok: true };
            }
        });
        controller.mount();
        controller.update(vmData);
        controller.expand('npcs');
        const rootEl = controller.getRootElement();

        // 1a. 顶栏保留剧情时间与场景地点
        assert.match(rootEl.querySelector('.eg-sbar-time-text').textContent, /第3天·黄昏 17:40/);
        assert.match(rootEl.querySelector('.eg-sbar-location-text').textContent, /旧港区仓库/);

        // 1b. 非批量态点击单字段进入原地编辑并保存
        const outfitRow = rootEl.querySelector('article[data-npc-id="Eileen"] [data-sbar-action="start-inline-edit"][data-sbar-field="outfit"]');
        assert.ok(outfitRow, '应能点击衣着字段触发原地编辑');
        await rootEl.dispatch('click', outfitRow);
        const inlineInp = rootEl.querySelector('input[data-sbar-inline-input="outfit"][data-npc-id="Eileen"]');
        assert.ok(inlineInp, '应原位渲染单行输入框');
        inlineInp.value = '战术风衣';
        await rootEl.dispatch('click', rootEl.querySelector('[data-sbar-action="save-inline-override"][data-npc-id="Eileen"][data-sbar-field="outfit"]'));
        assert.deepEqual(inlineCalls[0], { npcId: 'Eileen', field: 'outfit', value: '战术风衣' });
        assert.equal(controller.getUiState().inlineEdit, null, '保存后应退出原地编辑态');

        // 1c. 批量编辑一次性修改 3 个字段，点保存全部修改零丢字
        await rootEl.dispatch('click', rootEl.querySelector('article[data-npc-id="Eileen"] [data-sbar-action="toggle-edit"]'));
        const eileenCard = rootEl.querySelector('article[data-npc-id="Eileen"]');
        assert.equal(eileenCard.querySelector('.eg-sbar-npc-loc'), null, '批量编辑态下卡片头部不应重复显示地点胶囊');
        eileenCard.querySelector('input[data-sbar-input="state"]').value = '蹲伏隐蔽';
        eileenCard.querySelector('input[data-sbar-input="mood"]').value = '警觉';
        eileenCard.querySelector('input[data-sbar-input="goal"]').value = '撤离码头';
        await rootEl.dispatch('click', eileenCard.querySelector('[data-sbar-action="save-overrides-batch"]'));
        assert.equal(batchCalls.length, 1);
        assert.deepEqual(batchCalls[0], {
            npcId: 'Eileen',
            patch: { state: '蹲伏隐蔽', mood: '警觉', goal: '撤离码头' }
        });

        // 1d. 小框关系页签成对合并 + 原位改关系 + 删除 + 打开全界面
        await rootEl.dispatch('click', rootEl.querySelector('[data-sbar-action="switch-tab"][data-sbar-tab="relations"]'));
        const pairCards = rootEl.querySelectorAll('.eg-sbar-rel-pair-card');
        assert.equal(pairCards.length, 1, '双向关系应合并为 1 张成对卡片');
        assert.match(pairCards[0].querySelector('.eg-sbar-rel-pair-title').textContent, /⇄/);
        await rootEl.dispatch('click', pairCards[0].querySelector('[data-sbar-action="start-inline-rel-edit"][data-rel-from="Eileen"][data-rel-to="Captain"]'));
        const relInput = rootEl.querySelector('input[data-sbar-rel-input="1"]');
        assert.ok(relInput);
        relInput.value = '信任的战友';
        await rootEl.dispatch('click', rootEl.querySelector('[data-sbar-action="save-inline-rel"]'));
        assert.deepEqual(relUpserts[0], { from: 'Eileen', to: 'Captain', label: '信任的战友' });

        await rootEl.dispatch('click', rootEl.querySelector('[data-sbar-action="delete-rel"][data-rel-from="Captain"][data-rel-to="Eileen"]'));
        assert.deepEqual(relDeletes[0], { from: 'Captain', to: 'Eileen' });

        await rootEl.dispatch('click', rootEl.querySelector('[data-sbar-action="open-relations-center"]'));
        assert.deepEqual(openCalls[0], { npcId: '', tab: 'relations' });

        controller.unmount();
    } finally {
        globalThis.document = prevDoc;
    }

    console.log('[PASS] 1. status_bar.js 原地单字段编辑、批量多字段零丢字保存与关系成对合并');
}

// ===========================================================================
// 2. memory_panel.js: 4 页签 + 档案卡独立折叠 + 手机端防叠字 + 人物关系页签
// ===========================================================================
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

    const sandbox = {
        Popup: MockPopup,
        POPUP_TYPE: { DISPLAY: 1 },
        HARO_CLOSED_DATA_URL,
        HARO_OPEN_DATA_URL,
        document: fakeDoc,
        localStorage: fakeLocalStorage,
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    // 构造 35 组在场关系（测试 30 组分页）+ 1 组离场关系（测试全部模式离场折叠）
    const extraNpcs = [];
    const manyRelations = [
        { from: 'Eileen', to: '__USER__', label: '暗中观察并协助', fromName: '艾琳', toName: '陈默' },
        { from: 'OffA', to: 'OffB', label: '旧日仇敌', fromName: '离场甲', toName: '离场乙' }
    ];
    const presentIds = ['Eileen'];
    for (let i = 1; i <= 32; i++) {
        const id = `Pres${i}`;
        extraNpcs.push({ id, name: `在场角色${i}`, isPresent: true, state: '待命', mood: '平静', overriddenFields: [] });
        presentIds.push(id);
        manyRelations.push({ from: '__USER__', to: id, label: `同行关系${i}`, fromName: '陈默', toName: `在场角色${i}` });
    }

    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
        inspector: {
            chatId: 'panel-redesign-chat',
            sceneParticipation: { floor: 10, present: presentIds, heardPlayer: [] },
            protagonist: { id: '__USER__', name: '陈默', factCount: 2, coreCount: 0, soloCount: 1 },
            npcs: [
                { id: 'Eileen', name: '艾琳', aliases: ['小艾'], abilities: ['侦察'], factCount: 1, coreCount: 0 },
                ...extraNpcs.map(n => ({ id: n.id, name: n.name, aliases: [], abilities: [], factCount: 0, coreCount: 0 })),
                { id: 'OffA', name: '离场甲', aliases: [], abilities: [], factCount: 0, coreCount: 0 },
                { id: 'OffB', name: '离场乙', aliases: [], abilities: [], factCount: 0, coreCount: 0 }
            ],
            archivedNpcs: [],
            factCount: 3,
            coveredFloorCount: 10,
            pluginHiddenCount: 0
        }
    };

    const statusBatchCalls = [];
    const upsertCalls = [];
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: [] }),
        inspectProtagonist: () => ({ items: [] }),
        inspectNpc: () => ({ items: [] }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: () => ({
            storyTime: '第3天·黄昏',
            location: '旧港区仓库',
            protagonist: { id: '__USER__', name: '陈默', location: '旧港区仓库', state: '警戒', mood: '冷静', overriddenFields: [] },
            npcs: [
                { id: 'Eileen', name: '艾琳', isPresent: true, location: '二层', state: '架起望远镜', mood: '紧张', outfit: '深灰风衣', goal: '接头', items: '信号枪', personality: '敏锐', overriddenFields: [] },
                ...extraNpcs,
                { id: 'OffA', name: '离场甲', isPresent: false, overriddenFields: [] },
                { id: 'OffB', name: '离场乙', isPresent: false, overriddenFields: [] }
            ],
            presentNpcIds: presentIds,
            relations: manyRelations
        }),
        async setStatusOverridesBatch(npcId, patch) {
            statusBatchCalls.push({ npcId, patch });
            return { ok: true };
        },
        async upsertRelation(from, to, label) {
            upsertCalls.push({ from, to, label });
            manyRelations.push({ from, to, label, fromName: from, toName: to });
            return { ok: true };
        },
        async deleteRelation() { return { ok: true }; },
        onPanelStateChange() {}
    };

    assert.equal(sandbox.mountMemoryWand(actions), true);
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: 'Eileen' }), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');

    // 2a. 4 个页签与窄屏短文案
    const tabBtns = panel.querySelectorAll('.eg-main-tabs [role="tab"]');
    assert.deepEqual(tabBtns.map(b => b.dataset.tab), ['memories', 'relations', 'backfill', 'settings']);
    assert.equal(tabBtns.every(b => b.querySelector('.eg-tab-long') && b.querySelector('.eg-tab-short')), true, '4 个页签均应同时包含桌面长文案与窄屏短文案');

    // 2b. 手机端快捷切换条无首字重复
    const quickStrip = panel.querySelector('[data-wb="mobileQuickStrip"]');
    assert.equal(quickStrip.textContent.includes('艾 艾琳'), false, '手机端角色切换条严禁出现首字重复（如 艾 艾琳）');
    assert.match(quickStrip.textContent, /🟢 艾琳/);

    // 2c. 角色档案卡：标题无状态/情绪堆砌；状态默认展开、关系默认折叠；批量保存同步
    const profileCard = panel.querySelector('[data-wb="profileCard"]');
    assert.ok(profileCard, '单角色视图应渲染角色档案卡');
    const titleWrapText = profileCard.querySelector('.eg-profile-head .eg-profile-title-wrap').textContent;
    assert.equal(titleWrapText.includes('紧张'), false, '档案卡标题行不应重复堆叠情绪标签');
    assert.ok(profileCard.querySelector('[data-wb="profileStatusSec"] .eg-status-grid'), '当前状态默认展开');
    assert.equal(profileCard.querySelector('[data-wb="profileRelSec"] .eg-rel-chips'), null, '人际关系默认折叠');

    // 展开人际关系并折叠当前状态
    await panel.dispatch('click', profileCard.querySelector('[data-action="togglePanelRelFold"]'));
    assert.ok(panel.querySelector('[data-wb="profileRelSec"] .eg-rel-chips'), '点击后应展开人际关系芯片');
    assert.equal(fakeLocalStorage.getItem('epistemic_graph_panel_rel_collapsed'), '0');

    await panel.dispatch('click', panel.querySelector('[data-action="togglePanelStatusFold"]'));
    assert.equal(panel.querySelector('[data-wb="profileStatusSec"] .eg-status-grid'), null, '点击后应折叠当前状态');
    assert.equal(fakeLocalStorage.getItem('epistemic_graph_panel_status_collapsed'), '1');

    // 点批量编辑并保存多字段
    await panel.dispatch('click', panel.querySelector('[data-action="togglePanelBatchStatus"]'));
    const batchForm = panel.querySelector('[data-panel-batch-form="Eileen"]');
    assert.ok(batchForm, '点批量编辑应展开批量表单');
    batchForm.querySelector('input[data-panel-batch-input="mood"]').value = '专注';
    batchForm.querySelector('input[data-panel-batch-input="items"]').value = '加密电台';
    await panel.dispatch('click', batchForm.querySelector('[data-action="savePanelBatchStatus"]'));
    assert.deepEqual(JSON.parse(JSON.stringify(statusBatchCalls[0])), { npcId: 'Eileen', patch: { mood: '专注', items: '加密电台' } });

    // 2d. 切换到「人物关系」页签：30 组分页、单向补写反向、全部模式离场折叠
    await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="relations"]'));
    const relBoard = panel.querySelector('[data-wb="relationsBoard"]');
    assert.equal(relBoard.querySelectorAll('.eg-rel-pair-card').length, 30, '在场关系超过 30 组时首屏应分页展示 30 组');
    assert.ok(relBoard.querySelector('[data-wb="relLoadMore"]'), '应渲染加载更多分页条');

    // 点加载更多显示全部 33 组在场关系
    await panel.dispatch('click', relBoard.querySelector('[data-action="loadMoreRels"]'));
    assert.equal(relBoard.querySelectorAll('.eg-rel-pair-card').length, 33);

    // 聚焦艾琳并补写反向关系
    await panel.dispatch('click', relBoard.querySelector('[data-action="focusRelNpc"][data-npc-id="Eileen"]'));
    assert.equal(relBoard.querySelectorAll('.eg-rel-pair-card').length, 1);
    await panel.dispatch('click', relBoard.querySelector('[data-action="startRelReverseAdd"]'));
    const revInput = relBoard.querySelector('input[data-rel="reverseInput"]');
    revInput.value = '默契配合';
    await panel.dispatch('click', relBoard.querySelector('[data-action="saveRelReverseAdd"]'));
    assert.deepEqual(JSON.parse(JSON.stringify(upsertCalls[0])), { from: '__USER__', to: 'Eileen', label: '默契配合' });

    // 取消聚焦并切到「全部」模式 -> 仅离场角色关系默认收纳进 <details data-wb="absentRelGroup">
    await panel.dispatch('click', relBoard.querySelector('[data-action="focusRelNpc"][data-npc-id="Eileen"]'));
    await panel.dispatch('click', relBoard.querySelector('[data-action="setRelScope"][data-rel-scope="all"]'));
    const absentGroup = relBoard.querySelector('details[data-wb="absentRelGroup"]');
    assert.ok(absentGroup, '全部模式且无搜索/聚焦时应渲染离场角色折叠分组');
    assert.equal(absentGroup.open, false, '离场角色关系分组默认折叠');

    console.log('[PASS] 2. memory_panel.js 4 页签、档案卡独立折叠、手机端防叠字与人物关系页签');
}

// ===========================================================================
// 3. style.css: 跨端兼容指标与大括号配对检查
// ===========================================================================
{
    let depth = 0;
    for (const ch of styleCss) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        assert.ok(depth >= 0, 'style.css 不应存在多余的闭合大括号');
    }
    assert.equal(depth, 0, 'style.css 大括号必须完全配对');
    assert.match(styleCss, /100dvh/, 'style.css 必须包含 100dvh 动态视口支持');
    assert.match(styleCss, /safe-area-inset-/, 'style.css 必须包含 safe-area-inset 安全区适配');
    assert.match(styleCss, /#eg-memory-panel input[\s\S]*?font-size:\s*16px\s*!important/, '移动端必须强制输入框 >= 16px 防止 iOS 自动缩放');
    assert.match(styleCss, /\.eg-rel-chip strong\s*\{[\s\S]*?white-space:\s*nowrap/, '.eg-rel-chip strong 必须设置 white-space: nowrap 防止人名折断');
    assert.match(styleCss, /\.eg-memory-workbench\s*\{[^}]*overflow-y:\s*auto;[^}]*-webkit-overflow-scrolling:\s*touch;/s, '.eg-memory-workbench 必须启用一体化竖向滚动（overflow-y: auto + -webkit-overflow-scrolling: touch）');
    assert.match(styleCss, /\.eg-memory-workbench\s*>\s*\.eg-feed-scroll\s*\{[^}]*overflow-y:\s*visible;/s, '.eg-memory-workbench > .eg-feed-scroll 必须设为 overflow-y: visible 防止挤压死锁');
    assert.match(styleCss, /\.eg-all-status-chip\s*\{[^}]*text-align:\s*left;/s, '.eg-all-status-chip 必须左对齐防止居中错位');
    assert.match(styleCss, /\.eg-all-status-name\s*\{[^}]*white-space:\s*nowrap;/s, '.eg-all-status-name 必须禁止换行防止圆点与名字拆行');

    console.log('[PASS] 3. style.css 跨端兼容硬指标与语法完整性');
}

// ===========================================================================
// 4. 移动端一体化滚动分页 + 全员当前状态速览一键折叠
// ===========================================================================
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

    const sandbox = {
        Popup: MockPopup,
        POPUP_TYPE: { DISPLAY: 1 },
        HARO_CLOSED_DATA_URL,
        HARO_OPEN_DATA_URL,
        document: fakeDoc,
        localStorage: fakeLocalStorage,
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        requestAnimationFrame: fn => fn(),
        setTimeout: fn => { if (typeof fn === 'function') fn(); return 0; },
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const manyFacts = Array.from({ length: 65 }, (_, i) => ({
        id: `fact-${i + 1}`,
        npcId: 'Eileen',
        npcName: '艾琳',
        text: `第 ${i + 1} 条测试记忆`,
        floor: i + 1,
        messageId: i + 1,
        timestamp: 1000 + i
    }));

    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
        inspector: {
            chatId: 'panel-mobile-scroll-chat',
            sceneParticipation: { floor: 65, present: ['Eileen'], heardPlayer: [] },
            protagonist: { id: '__USER__', name: '陈默', factCount: 0, coreCount: 0, soloCount: 0 },
            npcs: [{ id: 'Eileen', name: '艾琳', aliases: [], abilities: [], factCount: 65, coreCount: 0 }],
            archivedNpcs: [],
            factCount: 65,
            coveredFloorCount: 65,
            pluginHiddenCount: 0
        }
    };

    let mockPresentIds = ['Eileen'];
    let inferCalls = 0;
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: manyFacts }),
        inspectProtagonist: () => ({ items: [] }),
        inspectNpc: () => ({ items: manyFacts }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: () => ({
            storyTime: '第3天·黄昏',
            location: '旧港区仓库',
            protagonist: { id: '__USER__', name: '陈默', location: '旧港区仓库', state: '警戒', mood: '冷静', overriddenFields: [] },
            npcs: [{ id: 'Eileen', name: '艾琳', isPresent: mockPresentIds.includes('Eileen'), location: '二层', state: '架起望远镜', mood: '紧张', overriddenFields: [] }],
            presentNpcIds: [...mockPresentIds],
            relations: [{ from: 'Eileen', to: '__USER__', label: '搭档', fromName: '艾琳', toName: '陈默' }]
        }),
        async setNpcPresence(npcId, present) {
            mockPresentIds = present ? [npcId] : [];
            return { ok: true, npcId, present: Boolean(present), presentNpcIds: [...mockPresentIds] };
        },
        async clearAllPresence() {
            mockPresentIds = [];
            return { ok: true, clearedCount: 1 };
        },
        async inferPresenceFromLatestFloor() {
            inferCalls++;
            mockPresentIds = ['Eileen'];
            return { ok: true, floor: 5, presentNpcIds: ['Eileen'] };
        },
        onPanelStateChange() {}
    };

    assert.equal(sandbox.mountMemoryWand(actions), true);
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: '__ALL__' }), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');

    // 4a. 全员状态速览芯片结构、防叠字样式与一键折叠持久化
    const overview = panel.querySelector('[data-wb="allStatusOverview"]');
    assert.ok(overview, '全部角色视图应渲染全员状态速览');
    assert.match(overview.textContent, /📋 全员状态速览（\d+ 人）/, '全员状态速览标题应使用紧凑文案');
    assert.match(overview.textContent, /关系网 \(\d+\) →/, '右侧关系网按钮应使用紧凑文案');
    assert.ok(overview.querySelector('.eg-all-status-chip .eg-all-status-name'), '芯片必须包含 .eg-all-status-name 防止圆点与名字拆行');
    assert.ok(overview.querySelector('.eg-all-status-strip'), '默认应展开全员状态芯片条');

    const foldHeadRule = styleCss.match(/\.eg-fold-head\s*\{([^}]*)\}/)?.[1] || '';
    const foldLeftRule = styleCss.match(/\.eg-fold-left\s*\{([^}]*)\}/)?.[1] || '';
    const foldTitleRule = styleCss.match(/\.eg-fold-title\s*\{([^}]*)\}/)?.[1] || '';
    const foldRightRule = styleCss.match(/\.eg-fold-right\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(foldHeadRule, /flex-wrap:\s*wrap/, '.eg-fold-head 必须开启 flex-wrap: wrap');
    assert.match(foldLeftRule, /overflow:\s*hidden/, '.eg-fold-left 必须包含 overflow: hidden 防止文字溢出叠字');
    assert.match(foldTitleRule, /overflow:\s*hidden/, '.eg-fold-title 必须包含 overflow: hidden');
    assert.match(foldTitleRule, /text-overflow:\s*ellipsis/, '.eg-fold-title 必须包含 text-overflow: ellipsis');
    assert.doesNotMatch(foldTitleRule, /flex-shrink:\s*0/, '.eg-fold-title 不得再使用会冲破父盒子的 flex-shrink: 0');
    assert.match(foldRightRule, /margin-left:\s*auto/, '.eg-fold-right 应保持 margin-left: auto 换行后右对齐');

    const searchBoxReinforcedRule = styleCss.match(/#eg-memory-panel\s+\.eg-search-box\s+input[^{]*\{([^}]*)\}/)?.[1] || '';
    assert.match(searchBoxReinforcedRule, /padding-left:\s*30px\s*!important/, 'style.css 必须强化 #eg-memory-panel .eg-search-box input 的 padding-left: 30px !important 防止图标压字');

    await panel.dispatch('click', overview.querySelector('[data-action="toggleAllStatusFold"]'));
    assert.equal(fakeLocalStorage.getItem('epistemic_graph_panel_all_status_collapsed'), '1', '点击折叠后应持久化到 localStorage');
    const overviewCollapsed = panel.querySelector('[data-wb="allStatusOverview"]');
    assert.equal(overviewCollapsed.querySelector('.eg-all-status-strip'), null, '折叠后应隐藏全员状态芯片条');
    assert.match(overviewCollapsed.textContent, /展开 ▾/);

    await panel.dispatch('click', overviewCollapsed.querySelector('[data-action="toggleAllStatusFold"]'));
    assert.equal(fakeLocalStorage.getItem('epistemic_graph_panel_all_status_collapsed'), '0', '再次点击应恢复展开并更新 localStorage');
    assert.ok(panel.querySelector('[data-wb="allStatusOverview"] .eg-all-status-strip'), '展开后应恢复渲染全员状态芯片条');

    // 4b. .eg-memory-workbench 触发 scroll 也能自动触发分页追载
    const initialCards = panel.querySelectorAll('.eg-memory-card').length;
    assert.equal(initialCards, 40, `首屏应渲染 40 张卡片，实际=${initialCards}`);
    const workbenchEl = panel.querySelector('.eg-memory-workbench');
    workbenchEl.scrollTop = 1800;
    workbenchEl.clientHeight = 600;
    workbenchEl.scrollHeight = 2500;
    await workbenchEl.dispatch('scroll', workbenchEl);
    const loadedCards = panel.querySelectorAll('.eg-memory-card').length;
    assert.equal(loadedCards, 65, `.eg-memory-workbench 触底滚动后应追载至全部 65 张卡片，实际=${loadedCards}`);

    // 4c. 全员状态速览「全员设为离场」按钮、「按最新楼层识别在场」按钮与单角色卡「在场/离场」一键切换按钮
    const clearAllBtn = panel.querySelector('[data-action="clearAllPresence"]');
    assert.ok(clearAllBtn, '存在在场角色时全员状态速览应渲染「全员设为离场」按钮');
    assert.ok(panel.querySelector('[data-action="inferPresenceFromLatest"]'), '全员状态速览应渲染「按最新楼层识别在场」按钮');
    await panel.dispatch('click', clearAllBtn);
    assert.deepEqual(mockPresentIds, [], '点击「全员设为离场」后应清空在场名单');
    assert.equal(panel.querySelector('[data-action="clearAllPresence"]'), null, '全员离场后应隐藏「全员设为离场」按钮');

    const inferBtn = panel.querySelector('[data-action="inferPresenceFromLatest"]');
    assert.ok(inferBtn, '即使当前 0 人在场，仍必须显示「按最新楼层识别在场」按钮');
    await panel.dispatch('click', inferBtn);
    assert.equal(inferCalls, 1, '点击「按最新楼层识别在场」应调用一次 inferPresenceFromLatestFloor');
    assert.deepEqual(mockPresentIds, ['Eileen'], '点击「按最新楼层识别在场」后应自动恢复在场名单');
    const clearAllBtnAgain = panel.querySelector('[data-action="clearAllPresence"]');
    assert.ok(clearAllBtnAgain, '识别出在场角色后应重新显示「全员设为离场」按钮');
    await panel.dispatch('click', clearAllBtnAgain);
    assert.deepEqual(mockPresentIds, []);

    assert.equal(sandbox.openMemoryCenter('memories', { npcId: 'Eileen' }), true);
    const toggleBtn = panel.querySelector('[data-action="toggleNpcPresence"]');
    assert.ok(toggleBtn, '单角色档案卡头部应渲染在场/离场切换按钮');
    assert.equal(toggleBtn.dataset.nextPresent, '1', '当前离场时 nextPresent 应为 1');
    await panel.dispatch('click', toggleBtn);
    assert.deepEqual(mockPresentIds, ['Eileen'], '点击离场按钮后应将艾琳设为在场');
    assert.equal(panel.querySelector('[data-action="toggleNpcPresence"]')?.dataset.nextPresent, '0', '切换为在场后 nextPresent 应变为 0');

    console.log('[PASS] 4. 移动端一体化滚动分页 + 全员当前状态速览一键折叠与芯片防错位 + 手动在场/离场切换');
}

// ===========================================================================
// 5. v0.9.0-dev.6 修复回归：防刷新冲毁输入框 + 主角 __USER__ 统一 + 失败明确提示
// ===========================================================================
{
    assert.match(memoryPanelJs, /const version = "v0\.9\.0-dev\.20";/, 'memory_panel.js 顶栏版本号应更新为 v0.9.0-dev.20');

    // 5a. status_bar.js 主角卡片使用 __USER__，编辑态下外部 update() 不破坏输入框，保存失败显示明确错误提示
    const sheld = new MiniElement('div', { id: 'sheld' });
    const chatEl = new MiniElement('div', { id: 'chat' });
    sheld.appendChild(chatEl);
    const prevDoc = globalThis.document;
    globalThis.document = {
        activeElement: null,
        querySelector: sel => (sel === '#chat' ? chatEl : (sel === '#sheld' ? sheld : null)),
        getElementById: id => (id === 'eg-status-bar' ? sheld.querySelector('#eg-status-bar') : null),
        createElement: tag => new MiniElement(tag),
        addEventListener: () => {},
        removeEventListener: () => {}
    };

    try {
        let saveResult = { ok: false, reason: 'backfill_running' };
        const vmBase = {
            enabled: true,
            hasActiveChat: true,
            chatId: 'dev6-sbar-guard',
            storyTime: '第1天·夜',
            location: '旧街区',
            protagonist: {
                id: '陈默',
                name: '陈默',
                state: '巡逻中',
                mood: '警惕',
                overriddenFields: [],
                hasStatusData: true
            },
            npcs: [],
            presentNpcIds: [],
            relations: []
        };
        const controller = createStatusBarController({
            onSaveOverride: async () => saveResult
        });
        controller.mount();
        controller.update(vmBase);
        controller.expand('npcs');
        const rootEl = controller.getRootElement();

        const protagCard = rootEl.querySelector('[data-protagonist-card="1"]');
        assert.equal(protagCard.getAttribute('data-npc-id'), '__USER__', '主角状态卡 data-npc-id 应统一为 __USER__');

        // 进入主角行内编辑并输入未保存内容，外部 update() 不得销毁输入框
        const stateRow = protagCard.querySelector('[data-sbar-action="start-inline-edit"][data-sbar-field="state"]');
        await rootEl.dispatch('click', stateRow);
        const inlineInp = rootEl.querySelector('input[data-sbar-inline-input="state"][data-npc-id="__USER__"]');
        assert.ok(inlineInp, '主角行内输入框 data-npc-id 应为 __USER__');
        inlineInp.value = '正在输入中的主角状态';

        controller.update({ ...vmBase, storyTime: '第1天·深夜' });
        const keptInp = rootEl.querySelector('input[data-sbar-inline-input="state"][data-npc-id="__USER__"]');
        assert.ok(keptInp, '编辑态下外部 controller.update() 不应销毁正在编辑的输入框');
        assert.equal(keptInp.value, '正在输入中的主角状态', '外部 update() 不应覆盖用户已键入的内容');

        // 保存返回 backfill_running 时应保留编辑态并显示明确错误提示
        await rootEl.dispatch('click', rootEl.querySelector('[data-sbar-action="save-inline-override"][data-npc-id="__USER__"][data-sbar-field="state"]'));
        const errBox = rootEl.querySelector('[data-sbar-error="1"]');
        assert.ok(errBox, '保存失败时应在状态栏展示错误提示条');
        assert.match(errBox.textContent, /正在执行记忆补缺，请稍后再改/);
        assert.ok(controller.getUiState().inlineEdit, '保存失败时应保留行内编辑态避免丢失输入');

        controller.unmount();
    } finally {
        globalThis.document = prevDoc;
    }

    // 5b. memory_panel.js 正在编辑状态输入框时调用 refreshMemoryPanel() 不销毁编辑态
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
    const storageMap = new Map();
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
        localStorage: {
            getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
            setItem: (k, v) => { storageMap.set(k, String(v)); }
        },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
        inspector: {
            chatId: 'dev6-panel-guard',
            sceneParticipation: { floor: 2, present: ['Eileen'], heardPlayer: [] },
            protagonist: { id: '__USER__', name: '陈默', factCount: 0, coreCount: 0, soloCount: 0 },
            npcs: [{ id: 'Eileen', name: '艾琳', aliases: [], abilities: [], factCount: 0, coreCount: 0 }],
            archivedNpcs: [],
            factCount: 0,
            coveredFloorCount: 2,
            pluginHiddenCount: 0
        }
    };
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: [] }),
        inspectProtagonist: () => ({ items: [] }),
        inspectNpc: () => ({ items: [] }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: () => ({
            storyTime: '第1天·夜',
            location: '旧街区',
            protagonist: { id: '__USER__', name: '陈默', state: '巡逻', overriddenFields: [] },
            npcs: [{ id: 'Eileen', name: '艾琳', isPresent: true, state: '待命', overriddenFields: [] }],
            presentNpcIds: ['Eileen'],
            relations: []
        }),
        onPanelStateChange() {}
    };
    assert.equal(sandbox.mountMemoryWand(actions), true);
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: 'Eileen' }), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    await panel.dispatch('click', panel.querySelector('[data-action="startPanelInlineStatus"][data-field="state"]'));
    const panelInlineInp = panel.querySelector('input[data-panel-inline-input="state"]');
    assert.ok(panelInlineInp);
    panelInlineInp.value = '正在输入中的面板状态';
    fakeDoc.activeElement = panelInlineInp;

    sandbox.refreshMemoryPanel();
    const keptPanelInp = panel.querySelector('input[data-panel-inline-input="state"]');
    assert.ok(keptPanelInp, 'refreshMemoryPanel() 不应销毁正在编辑的行内状态输入框');
    assert.equal(keptPanelInp.value, '正在输入中的面板状态', 'refreshMemoryPanel() 不应覆盖用户输入');

    console.log('[PASS] 5. v0.9.0-dev.6 编辑器防刷新冲毁 + 主角 __USER__ 统一 + 失败明确提示');
}

// ===========================================================================
// 6. v0.9.0-dev.7 主角知情隔离 UI + 状态栏未在场徽章回归
// ===========================================================================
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
    const storageMap = new Map();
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
        localStorage: {
            getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
            setItem: (k, v) => { storageMap.set(k, String(v)); }
        },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const setKnownCalls = [];
    const facts = [
        {
            factId: 'f_unknown',
            shortId: 'f_unknown',
            messageId: 3,
            content: '艾琳趁主角熟睡时独自在走廊打电话。',
            entities: ['艾琳'],
            keywords: ['走廊', '打电话'],
            knowers: [{ id: 'Eileen', name: '艾琳', sourceType: 'ACTOR' }],
            involvesProtagonist: false,
            protagonistKnown: false,
            soloProtagonist: false
        },
        {
            factId: 'f_known',
            shortId: 'f_known',
            messageId: 4,
            content: '陈默和艾琳在码头碰面。',
            entities: ['陈默', '艾琳'],
            keywords: ['码头'],
            knowers: [{ id: 'Eileen', name: '艾琳', sourceType: 'ACTOR' }],
            involvesProtagonist: true,
            protagonistKnown: true,
            soloProtagonist: false
        }
    ];
    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
        inspector: {
            chatId: 'dev7-epistemic-ui',
            sceneParticipation: { floor: 4, present: ['Eileen'], heardPlayer: [] },
            protagonist: { id: '__USER__', name: '陈默', isPresent: false, factCount: 1, coreCount: 0, soloCount: 0 },
            npcs: [{ id: 'Eileen', name: '艾琳', aliases: [], abilities: [], factCount: 2, coreCount: 0 }],
            archivedNpcs: [],
            factCount: 2,
            coveredFloorCount: 4,
            pluginHiddenCount: 0
        }
    };
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: facts }),
        inspectProtagonist: () => ({ items: facts.filter(f => f.involvesProtagonist) }),
        inspectNpc: () => ({ items: [] }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: () => ({
            storyTime: '第1天·夜',
            location: '旧港区',
            protagonist: { id: '__USER__', name: '陈默', isPresent: false, state: '熟睡中', overriddenFields: [] },
            npcs: [{ id: 'Eileen', name: '艾琳', isPresent: true, state: '密谈', overriddenFields: [] }],
            presentNpcIds: ['Eileen'],
            relations: []
        }),
        async setFactProtagonistKnown(factId, known) {
            setKnownCalls.push({ factId, known });
            return { ok: true, factId, protagonistKnown: Boolean(known) };
        },
        onPanelStateChange() {}
    };

    assert.equal(sandbox.mountMemoryWand(actions), true);

    // 6a. 全部视图下 protagonistKnown: false 卡片显示「🙈 主角不知情」与「👁️ 标为主角已知」按钮
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: '__ALL__' }), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    const unknownCard = panel.querySelector('article[data-fact-id="f_unknown"]');
    assert.ok(unknownCard, '全部视图应渲染 f_unknown 记忆卡片');
    assert.match(unknownCard.innerHTML, /🙈 主角不知情/, '全部视图中主角不知情卡片应显示 🙈 主角不知情 标记');
    const markKnownBtn = unknownCard.querySelector('[data-action="toggleFactProtagonistKnown"][data-next-known="1"]');
    assert.ok(markKnownBtn, '全部视图中主角不知情卡片应显示 👁️ 标为主角已知 按钮');

    // 6b. 主角视图下显示未在场徽章，点击「🙈 设为不知情」触发 actions.setFactProtagonistKnown(factId, false)
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: '__USER__' }), true);
    const protagProfileCard = panel.querySelector('[data-wb="profileCard"][data-npc-id="__USER__"]');
    assert.ok(protagProfileCard, '主角视图应渲染主角档案卡');
    assert.match(protagProfileCard.innerHTML, /未在场 \/ 切视角/, '主角未在场时应显示未在场/切视角徽章');
    const knownCard = panel.querySelector('article[data-fact-id="f_known"]');
    assert.ok(knownCard, '主角视图应渲染 f_known 记忆卡片');
    const markUnknownBtn = knownCard.querySelector('[data-action="toggleFactProtagonistKnown"][data-next-known="0"]');
    assert.ok(markUnknownBtn, '主角视图记忆卡片应显示 🙈 设为不知情 按钮');
    await panel.dispatch('click', markUnknownBtn);
    assert.deepEqual(setKnownCalls, [{ factId: 'f_known', known: false }], '点击 🙈 设为不知情 应触发 setFactProtagonistKnown(factId, false)');

    // 6c. status_bar.js 在 protagonist.isPresent === false 时渲染「未在场」徽章
    const sbarHtml = renderStatusBarHtml({
        enabled: true,
        hasActiveChat: true,
        chatId: 'dev7-sbar',
        storyTime: '第1天·夜',
        location: '旧港区',
        protagonist: { id: '__USER__', name: '陈默', isPresent: false, state: '熟睡中', overriddenFields: [], hasStatusData: true },
        npcs: [],
        presentNpcIds: [],
        relations: []
    }, { expandedTab: 'npcs' });
    assert.match(sbarHtml, /<span class="eg-sbar-presence-badge is-absent">未在场<\/span>/, 'status_bar.js 在 protagonist.isPresent === false 时应渲染 未在场 徽章');

    console.log('[PASS] 6. v0.9.0-dev.7 主角知情隔离 UI + 状态栏未在场徽章回归');
}

// ===========================================================================
// 7. v0.9.0-dev.8 全员状态速览一键清除全部手改锁定按钮回归
// ===========================================================================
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
    const storageMap = new Map();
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
        localStorage: {
            getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
            setItem: (k, v) => { storageMap.set(k, String(v)); }
        },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    let clearAllCalls = 0;
    let mockOverrideMode = 'status'; // 'status' | 'relation' | 'none'
    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
        inspector: {
            chatId: 'dev8-clear-override-test',
            sceneParticipation: { floor: 1, present: ['Eileen'], heardPlayer: [] },
            protagonist: { id: '__USER__', name: '陈默', isPresent: true, factCount: 1, coreCount: 0, soloCount: 0 },
            npcs: [{ id: 'Eileen', name: '艾琳', aliases: [], abilities: [], factCount: 1, coreCount: 0 }],
            archivedNpcs: [],
            factCount: 1,
            coveredFloorCount: 1,
            pluginHiddenCount: 0
        }
    };
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: [{
            factId: 'f1',
            shortId: 'f1',
            messageId: 1,
            content: '艾琳在仓库观察。',
            entities: ['艾琳'],
            keywords: ['仓库'],
            knowers: [{ id: 'Eileen', name: '艾琳', sourceType: 'ACTOR' }],
            involvesProtagonist: true,
            protagonistKnown: true,
            soloProtagonist: false
        }] }),
        inspectProtagonist: () => ({ items: [] }),
        inspectNpc: () => ({ items: [] }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: () => ({
            storyTime: '第1天·夜',
            location: '旧港区',
            protagonist: { id: '__USER__', name: '陈默', isPresent: true, state: '警戒', overriddenFields: mockOverrideMode === 'status' ? ['state'] : [] },
            npcs: [{ id: 'Eileen', name: '艾琳', isPresent: true, state: '密谈', overriddenFields: [] }],
            presentNpcIds: ['Eileen'],
            relations: mockOverrideMode === 'relation' ? [{ from: '__USER__', to: 'Eileen', label: '盟友', overridden: true }] : []
        }),
        async clearAllManualOverrides() {
            clearAllCalls += 1;
            mockOverrideMode = 'none';
            return { ok: true, clearedStatusFields: 1, clearedRelations: 1 };
        },
        onPanelStateChange() {}
    };

    assert.equal(sandbox.mountMemoryWand(actions), true);
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: '__ALL__' }), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    const clearBtn = panel.querySelector('[data-action="clearAllManualOverrides"]');
    assert.ok(clearBtn, '存在状态手改覆写时，全员状态速览应渲染 🔓 清除全部手改锁定 按钮');

    // 验证仅存在关系手改覆写时也渲染该按钮
    mockOverrideMode = 'relation';
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: '__ALL__' }), true);
    const panelRel = lastPopup.dlg.querySelector('#eg-memory-panel');
    const clearBtnRel = panelRel.querySelector('[data-action="clearAllManualOverrides"]');
    assert.ok(clearBtnRel, '存在关系手改覆写时，全员状态速览应渲染 🔓 清除全部手改锁定 按钮');

    await panelRel.dispatch('click', clearBtnRel);
    assert.equal(clearAllCalls, 1, '点击 🔓 清除全部手改锁定 应触发 actions.clearAllManualOverrides()');
    const clearBtnAfter = panelRel.querySelector('[data-action="clearAllManualOverrides"]');
    assert.equal(clearBtnAfter, null, '没有任何手改覆写时，不应渲染 🔓 清除全部手改锁定 按钮');

    console.log('[PASS] 7. v0.9.0-dev.8 全员状态速览一键清除全部手改锁定按钮回归');
}

// ===========================================================================
// 8. v0.9.0-dev.9 角色档案卡原地「✏️ 改名」交互与防重绘保护回归
// ===========================================================================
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
    const storageMap = new Map();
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
        localStorage: {
            getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
            setItem: (k, v) => { storageMap.set(k, String(v)); }
        },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const renameCalls = [];
    let nextRenameResult = { ok: true, oldId: 'Eileen', newId: '艾琳·改' };
    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
        inspector: {
            chatId: 'dev9-rename-test',
            sceneParticipation: { floor: 1, present: ['Eileen'], heardPlayer: [] },
            protagonist: { id: '__USER__', name: '陈默', isPresent: true, factCount: 1, coreCount: 0, soloCount: 0 },
            npcs: [
                { id: 'Eileen', name: '艾琳', aliases: [], abilities: [], factCount: 1, coreCount: 0 },
                { id: 'Lily', name: '莉莉', aliases: [], abilities: [], factCount: 1, coreCount: 0 }
            ],
            archivedNpcs: [],
            factCount: 2,
            coveredFloorCount: 1,
            pluginHiddenCount: 0
        }
    };
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: [] }),
        inspectProtagonist: () => ({ items: [] }),
        inspectNpc: (npcId) => ({ items: [], npc: state.inspector.npcs.find(n => n.id === npcId) || null }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: () => ({
            storyTime: '第1天·夜',
            location: '旧港区',
            protagonist: { id: '__USER__', name: '陈默', isPresent: true, state: '警戒', overriddenFields: [] },
            npcs: state.inspector.npcs.map(n => ({ id: n.id, name: n.name, isPresent: true, state: '正常', overriddenFields: [] })),
            presentNpcIds: ['Eileen', 'Lily'],
            relations: []
        }),
        async renameNpc(oldId, newName) {
            renameCalls.push({ oldId, newName });
            if (nextRenameResult.ok) {
                const target = state.inspector.npcs.find(n => n.id === oldId);
                if (target) {
                    target.id = nextRenameResult.newId;
                    target.name = nextRenameResult.newId;
                }
            }
            return nextRenameResult;
        },
        onPanelStateChange() {}
    };

    assert.equal(sandbox.mountMemoryWand(actions), true);

    // 1. 全部视图与主角视图不应渲染 startRenameNpc
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: '__ALL__' }), true);
    let panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    assert.equal(panel.querySelector('[data-action="startRenameNpc"]'), null, '全部视图不应渲染 ✏️ 改名 按钮');

    assert.equal(sandbox.openMemoryCenter('memories', { npcId: '__USER__' }), true);
    panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    assert.equal(panel.querySelector('[data-action="startRenameNpc"]'), null, '主角视图不应渲染 ✏️ 改名 按钮');

    // 2. 选中 NPC 视图应渲染 startRenameNpc
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: 'Eileen' }), true);
    panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    const renameBtn = panel.querySelector('[data-action="startRenameNpc"][data-npc-id="Eileen"]');
    assert.ok(renameBtn, '选中 NPC 视图时应渲染 ✏️ 改名 按钮');

    // 3. 点击 startRenameNpc 渲染输入框，且后台 refreshMemoryPanel() 不冲毁输入框
    await panel.dispatch('click', renameBtn);
    let renameInput = panel.querySelector('[data-wb="renameNpcInput"]');
    assert.ok(renameInput, '点击 ✏️ 改名 后应渲染 [data-wb="renameNpcInput"]');
    renameInput.value = '临时输入中';
    sandbox.refreshMemoryPanel();
    const renameInputAfterRefresh = panel.querySelector('[data-wb="renameNpcInput"]');
    assert.ok(renameInputAfterRefresh, '后台 refreshMemoryPanel() 不应冲毁改名输入框');
    assert.equal(renameInputAfterRefresh.value, '临时输入中', '后台 refreshMemoryPanel() 应保留用户正在输入的内容');

    // 4. 名称冲突时保留错误提示且不丢失编辑态
    nextRenameResult = { ok: false, reason: 'name_conflict', conflictNpcId: 'Lily' };
    renameInputAfterRefresh.value = '莉莉';
    const saveConflictBtn = panel.querySelector('[data-action="saveRenameNpc"]');
    await panel.dispatch('click', saveConflictBtn);
    assert.deepEqual(renameCalls[0], { oldId: 'Eileen', newName: '莉莉' }, '点击保存应触发 actions.renameNpc(oldId, newName)');
    const noticeNode = panel.querySelector('[data-state="notice"]');
    assert.ok(noticeNode && /已存在同名角色/.test(noticeNode.textContent), '返回 name_conflict 时应展示已存在同名角色错误提示');
    assert.ok(panel.querySelector('[data-wb="renameNpcInput"]'), 'name_conflict 报错后应保留改名输入框以便修改');

    // 5. 正常改名成功
    nextRenameResult = { ok: true, oldId: 'Eileen', newId: '艾琳·改' };
    panel.querySelector('[data-wb="renameNpcInput"]').value = '艾琳·改';
    await panel.dispatch('click', panel.querySelector('[data-action="saveRenameNpc"]'));
    assert.deepEqual(renameCalls[1], { oldId: 'Eileen', newName: '艾琳·改' });
    assert.equal(panel.querySelector('[data-wb="renameNpcInput"]'), null, '改名成功后应关闭改名输入框');
    assert.match(panel.querySelector('.eg-profile-name')?.textContent || '', /艾琳·改/, '改名成功后档案卡标题应更新为新名字');

    console.log('[PASS] 8. v0.9.0-dev.9 角色档案卡原地「✏️ 改名」交互与防重绘保护回归');
}

// ===========================================================================
// 9. v0.9.0-dev.11 空壳楼层提醒横幅展示与动态刷新回归
// ===========================================================================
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
    const storageMap = new Map();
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
        localStorage: {
            getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
            setItem: (k, v) => { storageMap.set(k, String(v)); }
        },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
        inspector: {
            chatId: 'dev11-empty-shell-ui',
            factCount: 1,
            coveredFloorCount: 0,
            pluginHiddenCount: 0,
            emptyShellFloorCount: 3,
            npcs: [],
            archivedNpcs: []
        }
    };
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: [] }),
        inspectProtagonist: () => ({ items: [] }),
        inspectNpc: () => ({ items: [], npc: null }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: () => ({ storyTime: '', location: '', protagonist: null, npcs: [], presentNpcIds: [], relations: [] })
    };

    sandbox.mountMemoryWand(actions);
    sandbox.openMemoryCenter();
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    assert.ok(panel, '应挂载记忆中心面板');

    const banner = panel.querySelector('[data-wb="emptyShellBanner"]');
    assert.ok(banner, '提取与整理页签应渲染 [data-wb="emptyShellBanner"]');
    assert.equal(banner.hidden, false, 'emptyShellFloorCount = 3 时 [data-wb="emptyShellBanner"] 应可见');
    assert.ok(
        banner.textContent.includes('检测到 3 个楼层仅有时间/角色但缺少具体记忆'),
        'emptyShellBanner 应包含检测到 3 个楼层的提示文案'
    );

    state.inspector.emptyShellFloorCount = 0;
    sandbox.refreshMemoryPanel();
    const bannerAfter = panel.querySelector('[data-wb="emptyShellBanner"]');
    assert.equal(bannerAfter.hidden, true, 'emptyShellFloorCount = 0 时 [data-wb="emptyShellBanner"] 应隐藏');

    console.log('[PASS] 9. v0.9.0-dev.11 空壳楼层提醒横幅展示与动态刷新回归');
}

// ===========================================================================
// 10. v0.9.0-dev.12 防封限速（RPM / 最小间隔）表单、快捷档与状态提示回归
// ===========================================================================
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
    const storageMap = new Map();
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
        localStorage: {
            getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
            setItem: (k, v) => { storageMap.set(k, String(v)); }
        },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const savedPayloads = [];
    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
        inspector: {
            chatId: 'dev12-rpm-ui',
            factCount: 1,
            coveredFloorCount: 0,
            pluginHiddenCount: 0,
            emptyShellFloorCount: 0,
            npcs: [],
            archivedNpcs: []
        }
    };
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: [] }),
        inspectProtagonist: () => ({ items: [] }),
        inspectNpc: () => ({ items: [], npc: null }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: () => ({ storyTime: '', location: '', protagonist: null, npcs: [], presentNpcIds: [], relations: [] }),
        saveApis: async (payload) => {
            savedPayloads.push(payload);
            state.summaryApi = { ...payload.summary };
            state.vectorApi = { ...payload.vector };
        }
    };

    sandbox.mountMemoryWand(actions);
    sandbox.openMemoryCenter();
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    assert.ok(panel, '应挂载记忆中心面板');

    const rpmInput = panel.querySelector('[data-api-kind="summary"][data-api-field="maxRpm"]');
    const intervalInput = panel.querySelector('[data-api-kind="summary"][data-api-field="minIntervalSec"]');
    assert.ok(rpmInput && intervalInput, '设置页签应渲染 maxRpm 与 minIntervalSec 输入框');
    assert.equal(rpmInput.value, '2', 'maxRpm 默认值应为 2');
    assert.equal(intervalInput.value, '20', 'minIntervalSec 默认值应为 20');

    const badge = panel.querySelector('[data-wb="rpmPolicyBadge"]');
    assert.ok(badge, '提取与整理页签应渲染 [data-wb="rpmPolicyBadge"]');
    assert.ok(badge.textContent.includes('每分钟最多 2 次') && badge.textContent.includes('最小间隔 20 秒'), '默认应显示 2 次/分 · 最小间隔 20 秒');

    const strictPreset = panel.querySelector('[data-action="applySummaryRpmPreset"][data-rpm="1"][data-interval="60"]');
    assert.ok(strictPreset, '应渲染极严快捷档按钮');
    await strictPreset.click();
    assert.equal(rpmInput.value, '1', '点击极严快捷档应回填 maxRpm = 1');
    assert.equal(intervalInput.value, '60', '点击极严快捷档应回填 minIntervalSec = 60');
    assert.equal(panel.querySelector('[data-action="start"]').disabled, true, '点击快捷档后应标记 apiDirty.summary = true 并禁用开始按钮直到保存');

    const saveBtn = panel.querySelector('[data-role="summaryRpmBox"] [data-action="save"][data-kind="summary"]');
    assert.ok(saveBtn && !saveBtn.disabled, '保存按钮应处于可用状态');
    await saveBtn.click();
    assert.equal(savedPayloads.length, 1, '点击保存应调用 saveApis');
    assert.equal(savedPayloads[0].summary.maxRpm, 1);
    assert.equal(savedPayloads[0].summary.minIntervalSec, 60);
    assert.ok(badge.textContent.includes('每分钟最多 1 次') && badge.textContent.includes('最小间隔 60 秒'), '保存后 rpmPolicyBadge 应更新为 1 次/分 · 60 秒');

    const unlimitedPreset = panel.querySelector('[data-action="applySummaryRpmPreset"][data-rpm="0"][data-interval="0"]');
    await unlimitedPreset.click();
    assert.equal(rpmInput.value, '0', '点击不限快捷档应严格保留 0');
    assert.equal(intervalInput.value, '0', '点击不限快捷档应严格保留 0');
    await saveBtn.click();
    assert.equal(savedPayloads[1].summary.maxRpm, 0);
    assert.equal(savedPayloads[1].summary.minIntervalSec, 0);
    assert.ok(badge.textContent.includes('已关闭'), '0/0 时 rpmPolicyBadge 应显示已关闭');

    console.log('[PASS] 10. v0.9.0-dev.12 防封限速（RPM / 最小间隔）表单、快捷档与状态提示回归');
}

// ===========================================================================
// 11. v0.9.0-dev.13 孤儿总结世界书提醒横幅展示、动态刷新与一键解绑回归
// ===========================================================================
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
    const storageMap = new Map();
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
        localStorage: {
            getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
            setItem: (k, v) => { storageMap.set(k, String(v)); }
        },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const state = {
        hasChat: true,
        running: false,
        mode: 'gap',
        progress: '就绪',
        profiles: [],
        summaryApi: { mode: 'tavern' },
        vectorApi: { mode: 'disabled' },
        settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
        inspector: {
            chatId: 'dev13-orphaned-book-ui',
            factCount: 2,
            coveredFloorCount: 2,
            pluginHiddenCount: 0,
            emptyShellFloorCount: 0,
            hasOrphanedSummaryBook: true,
            orphanedSummaryBooks: ['旧大总结书'],
            orphanedSummaryEventCount: 3,
            npcs: [],
            archivedNpcs: []
        }
    };
    let detachCalls = 0;
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: [] }),
        inspectProtagonist: () => ({ items: [] }),
        inspectNpc: () => ({ items: [], npc: null }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: () => ({ storyTime: '', location: '', protagonist: null, npcs: [], presentNpcIds: [], relations: [] }),
        detachOrphanedSummaryBook: async () => {
            detachCalls++;
            state.inspector.hasOrphanedSummaryBook = false;
            state.inspector.orphanedSummaryBooks = [];
            state.inspector.orphanedSummaryEventCount = 0;
            return { ok: true, detachedEvents: 3, preservedFloors: 2, clearedBrokenBinding: true };
        }
    };

    sandbox.mountMemoryWand(actions);
    sandbox.openMemoryCenter();
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    assert.ok(panel, '应挂载记忆中心面板');

    const banner = panel.querySelector('[data-wb="orphanedBookBanner"]');
    assert.ok(banner, '提取与整理页签应渲染 [data-wb="orphanedBookBanner"]');
    assert.equal(banner.hidden, false, 'hasOrphanedSummaryBook = true 时 [data-wb="orphanedBookBanner"] 应可见');
    assert.ok(banner.textContent.includes('《旧大总结书》') && banner.textContent.includes('3 条总结记录'), '横幅应展示旧书名与条数');

    const detachBtn = banner.querySelector('[data-action="detachOrphanedSummaryBook"]');
    assert.ok(detachBtn, '横幅内应包含 detachOrphanedSummaryBook 按钮');
    await detachBtn.click();
    assert.equal(detachCalls, 1, '点击按钮应触发 actions.detachOrphanedSummaryBook()');
    assert.equal(banner.hidden, true, '解绑后 refreshMemoryPanel 应隐藏 [data-wb="orphanedBookBanner"]');

    console.log('[PASS] 11. v0.9.0-dev.13 孤儿总结世界书提醒横幅展示、动态刷新与一键解绑回归');
}

console.log('=== Stage B 前端与验收全部测试通过 🚀 ===');
