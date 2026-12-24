import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { STATUS_BAR_FIELDS, renderStatusBarHtml, createStatusBarController } from '../status_bar.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const styleCss = fs.readFileSync(path.join(__dirname, '../style.css'), 'utf8');
const memoryPanelJs = fs.readFileSync(path.join(__dirname, '../memory_panel.js'), 'utf8');

console.log('=== 验证 Issue #61 / #62 / #63 前端 UI 与样式回归 ===');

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
        } else {
            return false;
        }
    }
    return true;
}

function matchSelectorPath(el, pathStr) {
    const tokens = pathStr.split(/\s+/).filter(Boolean);
    if (!tokens.length) return false;
    if (!matchSimple(el, tokens[tokens.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !matchSimple(cur, tokens[i])) {
            cur = cur.parentElement;
        }
        if (!cur) return false;
        cur = cur.parentElement;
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

// ===========================================================================
// 1. Issue #61: 状态栏原位就地编辑 + 持有物品 / 人物性格
// ===========================================================================
{
    assert.equal(STATUS_BAR_FIELDS.length, 7, 'STATUS_BAR_FIELDS 应扩展为 7 项');
    const fieldKeys = STATUS_BAR_FIELDS.map(f => f.key);
    assert.deepEqual(fieldKeys, ['location', 'state', 'mood', 'outfit', 'goal', 'items', 'personality']);

    const vmData = {
        enabled: true,
        hasActiveChat: true,
        chatId: 'issue-61-chat',
        storyTime: '第3天·黄昏',
        location: '旧图书馆',
        presentNpcIds: ['LinMo'],
        protagonist: {
            id: '__USER__',
            name: '主角以诺',
            hasStatusData: true,
            location: '旧图书馆',
            state: '翻阅手稿',
            mood: '专注',
            outfit: '深灰风衣',
            goal: '寻找密室入口',
            items: '青铜钥匙、旧信封',
            personality: '冷静克制、观察入微',
            overriddenFields: ['items'],
            coreFacts: [{ factId: 'p-core-1', storyTime: '第1天', content: '主角核心记忆' }]
        },
        npcs: [
            {
                id: 'LinMo',
                name: '林默',
                isPresent: true,
                state: '整理书架',
                mood: '警惕',
                outfit: '白色针织衫',
                goal: '隐瞒禁书位置',
                items: '银色怀表',
                personality: '嘴硬心软、谨慎',
                overriddenFields: ['personality'],
                abilities: ['古籍修复'],
                coreFacts: [{ factId: 'n-core-1', storyTime: '第2天', content: '林默核心记忆' }]
            }
        ],
        relations: [],
        coreFacts: []
    };

    // 1a. 非编辑态渲染持有物品与人物性格（含手改角标）
    const viewHtml = renderStatusBarHtml(vmData, { expanded: true, activeTab: 'npcs' });
    assert.match(viewHtml, /data-field="items"[^>]*><span class="eg-sbar-field-label">持有物品<\/span><span class="eg-sbar-field-value">青铜钥匙、旧信封<\/span><span class="eg-sbar-override-tag">手改<\/span>/);
    assert.match(viewHtml, /data-field="personality"[^>]*><span class="eg-sbar-field-label">人物性格<\/span><span class="eg-sbar-field-value">冷静克制、观察入微<\/span>/);
    assert.match(viewHtml, /data-field="items"[^>]*><span class="eg-sbar-field-label">持有物品<\/span><span class="eg-sbar-field-value">银色怀表<\/span>/);
    assert.match(viewHtml, /data-field="personality"[^>]*><span class="eg-sbar-field-label">人物性格<\/span><span class="eg-sbar-field-value">嘴硬心软、谨慎<\/span><span class="eg-sbar-override-tag">手改<\/span>/);

    // 1b. 编辑态：NPC 卡片原位就地编辑（表单紧跟 header、在 abilities 与 npcCores 之前，且隐藏静态状态字段）
    const npcEditHtml = renderStatusBarHtml(vmData, { expanded: true, activeTab: 'npcs', editingNpcId: 'LinMo' });
    const linMoCardStart = npcEditHtml.indexOf('<article class="eg-sbar-npc-card is-present " data-npc-id="LinMo"');
    const linMoCardEnd = npcEditHtml.indexOf('</article>', linMoCardStart);
    const linMoCardChunk = npcEditHtml.slice(linMoCardStart, linMoCardEnd);
    const headerEndIdx = linMoCardChunk.indexOf('</header>');
    const editFormIdx = linMoCardChunk.indexOf('data-npc-edit-form="LinMo"');
    const abilitiesIdx = linMoCardChunk.indexOf('class="eg-sbar-abilities"');
    const coresIdx = linMoCardChunk.indexOf('class="eg-sbar-npc-cores"');
    assert.ok(headerEndIdx > 0 && editFormIdx > headerEndIdx, '编辑表单应紧跟卡片 header 之后');
    assert.ok(editFormIdx < abilitiesIdx && editFormIdx < coresIdx, '编辑表单必须位于 abilities 与 npcCores 之前（原位就地编辑）');
    assert.equal(linMoCardChunk.includes('class="eg-sbar-badges"'), false, 'NPC 编辑态下应隐藏静态 statusBadges 避免重复叠两份');
    assert.equal(linMoCardChunk.includes('class="eg-sbar-fields"'), false, 'NPC 编辑态下应隐藏静态 detailLines 避免重复叠两份');
    assert.match(linMoCardChunk, /data-sbar-input="items"[^>]*maxlength="120"/, 'items 输入框 maxlength 应为 120');
    assert.match(linMoCardChunk, /data-sbar-input="personality"[^>]*maxlength="120"/, 'personality 输入框 maxlength 应为 120');
    assert.match(linMoCardChunk, /data-sbar-input="mood"[^>]*maxlength="60"/, '常规字段 maxlength 应保持 60');

    // 1c. 编辑态：主角卡片同样原位就地编辑（在核心记忆之前，隐藏静态字段）
    const protagEditHtml = renderStatusBarHtml(vmData, { expanded: true, activeTab: 'npcs', editingNpcId: '__USER__' });
    const protagCardEnd = protagEditHtml.indexOf('</article>');
    const protagCardChunk = protagEditHtml.slice(0, protagCardEnd);
    const pHeaderEnd = protagCardChunk.indexOf('</header>');
    const pEditFormIdx = protagCardChunk.indexOf('data-npc-edit-form="__USER__"');
    const pCoresIdx = protagCardChunk.indexOf('class="eg-sbar-npc-cores');
    assert.ok(pHeaderEnd > 0 && pEditFormIdx > pHeaderEnd && pEditFormIdx < pCoresIdx, '主角编辑表单必须紧跟 header 并在核心记忆之前');
    assert.equal(protagCardChunk.includes('class="eg-sbar-fields"'), false, '主角编辑态下应隐藏静态 eg-sbar-fields');

    // 1d. 交互测试：createStatusBarController 点击 toggle-edit 并保存 items / personality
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
    const saveCalls = [];
    try {
        const controller = createStatusBarController({
            onSaveOverride: async (npcId, field, value) => {
                saveCalls.push({ npcId, field, value });
                return { ok: true };
            }
        });
        controller.mount();
        controller.update(vmData);
        controller.expand('npcs');
        const rootEl = controller.getRootElement();

        // 点击林默的 toggle-edit
        const npcToggle = rootEl.querySelector('article[data-npc-id="LinMo"] [data-sbar-action="toggle-edit"]');
        await rootEl.dispatch('click', npcToggle);
        assert.equal(controller.getUiState().editingNpcId, 'LinMo');
        const linMoCard = rootEl.querySelector('article[data-npc-id="LinMo"]');
        assert.equal(linMoCard.querySelector('.eg-sbar-fields'), null, '点击 toggle-edit 后静态字段应隐藏');
        const itemsInput = linMoCard.querySelector('input[data-sbar-input="items"]');
        itemsInput.value = '银色怀表、黄铜罗盘';
        await rootEl.dispatch('click', linMoCard.querySelector('[data-sbar-action="save-override"][data-sbar-field="items"]'));
        assert.deepEqual(saveCalls[0], { npcId: 'LinMo', field: 'items', value: '银色怀表、黄铜罗盘' });

        // 点击主角的 toggle-edit 并保存 personality
        const protagToggle = rootEl.querySelector('article[data-protagonist-card="1"] [data-sbar-action="toggle-edit"]');
        await rootEl.dispatch('click', protagToggle);
        const protagCard = rootEl.querySelector('article[data-protagonist-card="1"]');
        assert.equal(protagCard.querySelector('.eg-sbar-fields'), null, '主角进入编辑态后静态字段应隐藏');
        const persInput = protagCard.querySelector('input[data-sbar-input="personality"]');
        persInput.value = '沉着果断';
        await rootEl.dispatch('click', protagCard.querySelector('[data-sbar-action="save-override"][data-sbar-field="personality"]'));
        assert.deepEqual(saveCalls[1], { npcId: '__USER__', field: 'personality', value: '沉着果断' });

        controller.unmount();
    } finally {
        globalThis.document = prevDoc;
    }

    console.log('[PASS] 1. Issue #61: 7 字段（含持有物品/人物性格）与主角/NPC 原位就地编辑');
}

// ===========================================================================
// 2. Issue #62: 旁白背景设定与世界书开局设定弹窗独立滚动视口
// ===========================================================================
{
    assert.match(styleCss, /\.eg-wb-tools-row\s*\{[\s\S]*?flex-wrap:\s*wrap/, 'style.css 必须为 .eg-wb-tools-row 设置 flex-wrap: wrap');
    assert.match(styleCss, /\.eg-wb-tools-row\s*>\s*details\[open\]\s*\{[\s\S]*?flex:\s*1\s+1\s+100%/, '展开的 details 必须占满行宽');
    assert.match(styleCss, /\.eg-wb-tools-row\s+\.egm-seed-panel[\s\S]*?max-height:\s*min\(42vh,\s*320px\)[\s\S]*?overflow-y:\s*auto[\s\S]*?overscroll-behavior:\s*contain/, '.egm-seed-panel 必须具备独立 max-height、overflow-y: auto 与 overscroll-behavior: contain');
    assert.match(styleCss, /\[data-wb="narratorBackground"\]\s+\.egm-seed-panel/, 'style.css 必须覆盖 [data-wb="narratorBackground"] .egm-seed-panel');
    assert.match(styleCss, /\[data-wb="worldbookSeed"\]\s+\.egm-seed-panel/, 'style.css 必须覆盖 [data-wb="worldbookSeed"] .egm-seed-panel');
    assert.match(styleCss, /@media\s*\(max-width:\s*780px\)[\s\S]*?\.eg-wb-tools-row\s+\.egm-seed-panel[\s\S]*?max-height:\s*min\(45vh,\s*320px\)[\s\S]*?overflow-y:\s*auto[\s\S]*?touch-action:\s*pan-y/, '移动端必须具备 max-height、overflow-y: auto 与 touch-action: pan-y');

    console.log('[PASS] 2. Issue #62: 旁白背景与世界书开局设定独立滚动样式规则');
}

// ===========================================================================
// 3. Issue #63: 记忆卡片行内编辑器支持增删修改知情人（knowers）
// ===========================================================================
{
    assert.match(styleCss, /\.eg-knower-editor-list\s*\{/, 'style.css 必须包含 .eg-knower-editor-list');
    assert.match(styleCss, /\.eg-knower-check-chip\s*\{/, 'style.css 必须包含 .eg-knower-check-chip');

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
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
        setTimeout: () => 0,
        clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(vmSrc, sandbox, { filename: 'memory_panel.js' });

    const allFacts = [
        {
            factId: 'f-shared-1',
            shortId: 'F1',
            messageId: 4,
            content: '地下室保险箱密码是 0419。',
            entities: ['地下室', '保险箱'],
            keywords: ['密码'],
            sourceType: 'ACTOR',
            isCore: false,
            isSecret: true,
            knowers: [{ id: 'amo', name: '阿莫' }]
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
        settings: {
            recentWindowSize: 16,
            topK: 8,
            maxPromptChars: 3200,
            showHaroFab: true,
            statusBarEnabled: true
        },
        inspector: {
            chatId: 'issue-63-chat',
            activeSpeaker: 'amo',
            sceneParticipation: { floor: 4, present: ['amo', 'linmo'], heardPlayer: [] },
            npcs: [
                { id: 'amo', name: '阿莫', aliases: [], abilities: [] },
                { id: 'linmo', name: '林默', aliases: [], abilities: [] }
            ],
            archivedNpcs: [
                { id: 'chen', name: '老陈', aliases: [], abilities: [], isArchived: true }
            ],
            factCount: 1,
            coveredFloorCount: 4,
            pluginHiddenCount: 0
        }
    };

    const updateCalls = [];
    const actions = {
        getState: () => state,
        inspectAllFacts: () => ({ items: allFacts.map(x => ({ ...x, knowers: [...x.knowers] })) }),
        inspectNpc: id => ({
            npcId: id,
            items: allFacts.filter(f => f.knowers.some(k => k.id === id))
        }),
        async updateFact(chatId, factId, patch) {
            updateCalls.push({ chatId, factId, patch: JSON.parse(JSON.stringify(patch)) });
            const target = allFacts.find(f => f.factId === factId);
            if (target && Array.isArray(patch.knowers)) {
                const npcLookup = new Map([
                    ['amo', { id: 'amo', name: '阿莫' }],
                    ['linmo', { id: 'linmo', name: '林默' }],
                    ['chen', { id: 'chen', name: '老陈' }]
                ]);
                target.knowers = patch.knowers.map(id => npcLookup.get(id) || { id, name: id });
            }
            return { ok: true, factId };
        },
        listNarratorCandidates: () => [],
        onPanelStateChange() {}
    };

    assert.equal(sandbox.mountMemoryWand(actions), true);
    assert.equal(sandbox.openMemoryCenter('memories', { npcId: '__ALL__' }), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    const openBtn = panel.querySelector('[data-action="openFactEditor"][data-fact-id="f-shared-1"]');
    assert.ok(openBtn);
    await panel.dispatch('click', openBtn);

    const editor = panel.querySelector('.eg-fact-editor[data-fact-id="f-shared-1"]');
    assert.ok(editor, '应展开行内编辑器');
    const knowersBox = editor.querySelector('[data-role="edit-knowers"]');
    assert.ok(knowersBox, '编辑器应渲染 data-role="edit-knowers" 区块');

    const checkboxes = knowersBox.querySelectorAll('input[data-role="edit-knower-checkbox"]');
    assert.equal(checkboxes.length, 3, '应列出全部活跃与背景角色（阿莫、林默、老陈）');
    const cbAmo = checkboxes.find(c => c.value === 'amo');
    const cbLinmo = checkboxes.find(c => c.value === 'linmo');
    const cbChen = checkboxes.find(c => c.value === 'chen');
    assert.equal(cbAmo.checked, true, '原知情人阿莫默认勾选');
    assert.equal(cbLinmo.checked, false, '非知情人林默默认未勾选');
    assert.equal(cbChen.checked, false, '背景角色老陈默认未勾选');

    // 取消阿莫，改勾林默和老陈
    cbAmo.checked = false;
    cbLinmo.checked = true;
    cbChen.checked = true;
    await panel.dispatch('click', editor.querySelector('[data-action="saveFactEditor"]'));

    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0].patch.knowers, ['linmo', 'chen'], 'saveFactEditor 应把勾选后的 knowers 数组准确传给 actions.updateFact');

    // 再次打开并全部取消勾选 -> 传空数组 []
    await panel.dispatch('click', panel.querySelector('[data-action="openFactEditor"][data-fact-id="f-shared-1"]'));
    const editor2 = panel.querySelector('.eg-fact-editor[data-fact-id="f-shared-1"]');
    for (const cb of editor2.querySelectorAll('input[data-role="edit-knower-checkbox"]')) {
        cb.checked = false;
    }
    await panel.dispatch('click', editor2.querySelector('[data-action="saveFactEditor"]'));
    assert.equal(updateCalls.length, 2);
    assert.deepEqual(updateCalls[1].patch.knowers, [], '全部取消勾选时应传空数组 []');

    console.log('[PASS] 3. Issue #63: 记忆卡片行内编辑器知情人（knowers）勾选增删与保存传递');
}

console.log('=== Issue #61 / #62 / #63 前端 UI 与样式全部回归断言通过 🚀 ===');
