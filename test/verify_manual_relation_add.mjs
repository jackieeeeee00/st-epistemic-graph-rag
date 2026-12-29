import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { renderStatusBarHtml } from '../status_bar.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const memoryPanelSrc = fs.readFileSync(path.join(__dirname, '../memory_panel.js'), 'utf8');
const indexJsSrc = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');

console.log('=== 验证手动人物关系增删改修复 (v0.9.0-dev.14) ===');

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
        this._rawHtml = String(html ?? '');
        this.children = [];
        this._text = '';
        const parsed = parseHtmlFragment(this._rawHtml);
        for (const child of parsed.children) {
            this.appendChild(child);
        }
    }

    setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k === 'value') this._value = String(v);
    }

    getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }

    appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
    }

    append(...nodes) {
        for (const node of nodes) {
            if (typeof node === 'string') {
                this._text += node;
            } else if (node) {
                this.appendChild(node);
            }
        }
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
                stack[stack.length - 1]._text += text;
            }
        }
    }
    return root;
}

function createPanelHarness(graph, { protagonistName = '林东', presentIds = ['Alice'] } = {}) {
    const bodyEl = new MiniElement('body');
    const menu = new MiniElement('div', { id: 'extensionsMenu' });
    bodyEl.appendChild(menu);
    let lastPopup = null;
    const fakeDoc = {
        activeElement: null,
        documentElement: new MiniElement('html'),
        body: bodyEl,
        createElement: tag => new MiniElement(tag),
        getElementById: id => {
            if (id === 'eg-memory-panel' && lastPopup) {
                return lastPopup.dlg.querySelector('#eg-memory-panel');
            }
            if (id === 'extensionsMenu') return menu;
            return bodyEl.querySelector(`#${id}`);
        },
        querySelector: sel => {
            if (sel === '#extensionsMenu') return menu;
            return bodyEl.querySelector(sel);
        }
    };
    const fakeStore = new Map();
    const fakeLocalStorage = {
        getItem: k => (fakeStore.has(k) ? fakeStore.get(k) : null),
        setItem: (k, v) => fakeStore.set(k, String(v)),
        removeItem: k => fakeStore.delete(k)
    };
    class MockPopup {
        constructor(html, type, inputValue, opts = {}) {
            this.dlg = new MiniElement('dialog');
            this.dlg.innerHTML = html;
            bodyEl.appendChild(this.dlg);
            this.opts = opts;
            lastPopup = this;
        }
        show() { this.opts.onOpen?.(); }
        complete() { this.opts.onClose?.(); }
        completeCancelled() { this.opts.onClose?.(); }
    }

    const vmSrc = memoryPanelSrc
        .replace(/import\s*\{[^}]+\}\s*from\s*['"][^'"]+['"];?\s*/g, '')
        .replace(/export\s+function\s+/g, 'function ')
        .replace(/export\s+const\s+/g, 'const ');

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

    const buildSnap = () => {
        const snap = graph.getEffectiveStatusSnapshot({
            sceneParticipation: presentIds,
            protagonistName,
            userNames: [protagonistName]
        });
        const resolveName = (id) => {
            if (id === '__USER__' || id === protagonistName) return protagonistName;
            return graph.npcs.get(id)?.name || id;
        };
        return {
            ...snap,
            protagonist: {
                id: '__USER__',
                name: protagonistName,
                isProtagonist: true,
                overriddenFields: []
            },
            relations: snap.relations.map(r => ({
                ...r,
                fromName: resolveName(r.from),
                toName: resolveName(r.to)
            }))
        };
    };

    const buildInspectorNpcs = () => {
        const list = [];
        for (const npc of graph.npcs.values()) {
            list.push({
                id: npc.id,
                name: npc.name,
                aliases: [...(npc.aliases || [])],
                abilities: [...(npc.abilities || [])],
                isArchived: Boolean(npc.archived),
                factCount: 0,
                coreCount: 0
            });
        }
        return list;
    };

    let customUpsertOverride = null;
    const actions = {
        getState: () => ({
            hasChat: true,
            running: false,
            mode: 'gap',
            progress: '就绪',
            profiles: [],
            summaryApi: { mode: 'tavern' },
            vectorApi: { mode: 'disabled' },
            settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200, showHaroFab: true, statusBarEnabled: true },
            inspector: {
                chatId: 'manual-rel-test',
                sceneParticipation: { floor: 5, present: presentIds, heardPlayer: [] },
                protagonist: { id: '__USER__', name: protagonistName, factCount: 0, coreCount: 0, soloCount: 0 },
                npcs: buildInspectorNpcs(),
                archivedNpcs: [],
                factCount: 0,
                coveredFloorCount: 5,
                pluginHiddenCount: 0
            }
        }),
        inspectAllFacts: () => ({ items: [] }),
        inspectProtagonist: () => ({ items: [] }),
        inspectNpc: () => ({ items: [] }),
        listNarratorCandidates: () => [],
        getStatusSnapshot: buildSnap,
        async upsertRelation(from, to, label) {
            if (customUpsertOverride) return customUpsertOverride(from, to, label);
            const norm = id => (id === '__USER__' || id === protagonistName ? '__USER__' : id);
            return graph.upsertManualRelation(norm(from), norm(to), label);
        },
        async deleteRelation(from, to) {
            const norm = id => (id === '__USER__' || id === protagonistName ? '__USER__' : id);
            return graph.deleteManualRelation(norm(from), norm(to));
        },
        async clearRelationOverride(from, to) {
            const norm = id => (id === '__USER__' || id === protagonistName ? '__USER__' : id);
            const ok = graph.clearManualRelationOverride(norm(from), norm(to));
            return { ok };
        },
        onPanelStateChange() {}
    };

    assert.equal(sandbox.mountMemoryWand(actions), true);
    assert.equal(sandbox.openMemoryCenter('relations'), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    return {
        panel,
        setCustomUpsert: fn => { customUpsertOverride = fn; }
    };
}

// ===========================================================================
// 场景 1 & 2 & 3 & 6: 前端筛选自动放宽、归档 NPC 过滤与拦截、失败报错
// ===========================================================================
{
    const g = new LongTermEpistemicGraph();
    g.ensureNpc('Alice', '爱丽丝');
    g.ensureNpc('Bob', '鲍勃');
    g.ensureNpc('Charlie', '查理');
    g.ensureNpc('Ghost', '已归档幽灵');
    g.archiveNpc('Ghost');

    // 验证后端归档拦截 (场景 3 后端)
    const archRes1 = g.upsertManualRelation('__USER__', 'Ghost', '幽灵关系');
    assert.deepEqual(archRes1, { ok: false, reason: 'archived_npc' }, '后端应拒绝向已归档角色添加关系');
    const archRes2 = g.upsertManualRelation('Ghost', 'Alice', '幽灵关系');
    assert.deepEqual(archRes2, { ok: false, reason: 'archived_npc' }, '后端应拒绝由已归档角色发起关系');

    // 打开面板：仅 Alice 在场，Bob/Charlie 离场，Ghost 已归档
    const { panel, setCustomUpsert } = createPanelHarness(g, { protagonistName: '林东', presentIds: ['Alice'] });

    // 场景 1: 默认 relScope === 'present'，新增含离场 NPC (Bob) 的关系
    await panel.dispatch('click', panel.querySelector('[data-action="toggleRelAddForm"]'));
    const addFromSel = panel.querySelector('[data-rel="addFrom"]');
    const addToSel = panel.querySelector('[data-rel="addTo"]');
    const addLabelInp = panel.querySelector('[data-rel="addLabel"]');

    // 场景 3 前端: Ghost 不应在下拉框中，且离场角色应标注（离场）
    const toOpts = addToSel.querySelectorAll('option').map(o => ({ val: o.value, text: o.textContent }));
    assert.equal(toOpts.some(o => o.val === 'Ghost'), false, '已归档角色 Ghost 不应出现在新增关系下拉框中');
    const bobOpt = toOpts.find(o => o.val === 'Bob');
    assert.ok(bobOpt && bobOpt.text.includes('（离场）'), '离场角色选项应标注（离场）');

    addFromSel.value = '__USER__';
    addToSel.value = 'Bob';
    addLabelInp.value = '旧日战友';
    await panel.dispatch('click', panel.querySelector('[data-action="submitRelAdd"]'));

    const notice1 = panel.querySelector('[data-state="notice"]')?.textContent || '';
    assert.ok(notice1.includes('已保存人物关系'), '应提示已保存人物关系');
    assert.ok(notice1.includes('已自动切换为显示全部关系'), '因含离场角色，应提示已自动切换为显示全部关系');
    assert.equal(panel.querySelector('[data-rel-pair="Bob::__USER__"]') !== null, true, '新增离场关系应立即渲染在关系网中');
    assert.equal(panel.querySelector('[data-action="setRelScope"][data-rel-scope="all"]')?.classList.contains('active'), true, 'relScope 应自动切换为 all');

    // 场景 2a: relScope === 'protagonist' 时新增不含主角的关系 (Alice -> Charlie)
    await panel.dispatch('click', panel.querySelector('[data-action="setRelScope"][data-rel-scope="protagonist"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="toggleRelAddForm"]'));
    panel.querySelector('[data-rel="addFrom"]').value = 'Alice';
    panel.querySelector('[data-rel="addTo"]').value = 'Charlie';
    panel.querySelector('[data-rel="addLabel"]').value = '师徒';
    await panel.dispatch('click', panel.querySelector('[data-action="submitRelAdd"]'));
    assert.equal(panel.querySelector('[data-rel-pair="Alice::Charlie"]') !== null, true, 'protagonist 模式下新增非主角关系应自动放宽并立即可见');

    // 场景 2b: relFocusNpcId === 'Alice' 且 relSearchQuery === '完全不匹配词' 时新增 (__USER__ -> Charlie)
    const focusSel = panel.querySelector('[data-rel="focusNpc"]');
    focusSel.value = 'Alice';
    await panel.dispatch('change', focusSel);
    const searchInp = panel.querySelector('[data-rel="search"]');
    searchInp.value = '完全不匹配词';
    await panel.dispatch('input', searchInp);

    await panel.dispatch('click', panel.querySelector('[data-action="toggleRelAddForm"]'));
    panel.querySelector('[data-rel="addFrom"]').value = '__USER__';
    panel.querySelector('[data-rel="addTo"]').value = 'Charlie';
    panel.querySelector('[data-rel="addLabel"]').value = '委托人';
    await panel.dispatch('click', panel.querySelector('[data-action="submitRelAdd"]'));
    assert.equal(panel.querySelector('[data-rel-pair="Charlie::__USER__"]') !== null, true, '聚焦和搜索词不匹配时应自动放宽筛选并立即渲染新关系');
    assert.equal(panel.querySelector('[data-rel="search"]')?.value || '', '', '不匹配的搜索词应被自动清空');

    // 场景 6: upsertRelation 返回 undefined 或 { ok: false } 时必须明确报错
    await panel.dispatch('click', panel.querySelector('[data-action="toggleRelAddForm"]'));
    panel.querySelector('[data-rel="addFrom"]').value = '__USER__';
    panel.querySelector('[data-rel="addTo"]').value = 'Alice';
    panel.querySelector('[data-rel="addLabel"]').value = '测试失败';

    setCustomUpsert(async () => undefined);
    await panel.dispatch('click', panel.querySelector('[data-action="submitRelAdd"]'));
    const errNotice1 = panel.querySelector('[data-state="notice"]')?.textContent || '';
    assert.ok(errNotice1.includes('添加关系失败'), `返回 undefined 时应明确报错，实际: ${errNotice1}`);
    assert.equal(panel.querySelector('[data-wb="relAddForm"]') !== null, true, '保存失败时不应关闭新增表单');

    setCustomUpsert(async () => ({ ok: false, reason: 'archived_npc' }));
    await panel.dispatch('click', panel.querySelector('[data-action="submitRelAdd"]'));
    const errNotice2 = panel.querySelector('[data-state="notice"]')?.textContent || '';
    assert.ok(errNotice2.includes('不能为已归档角色添加关系'), `archived_npc 应报对应中文错误，实际: ${errNotice2}`);

    console.log('[PASS] 场景 1/2/3/6: 前端防隐藏自动放宽、归档拦截与离场标注、失败严格报错');
}

// ===========================================================================
// 场景 4 & 5: AI 主角真名关系归一化、status_bar 去重、floor 覆盖、序列化重载
// ===========================================================================
{
    const g = new LongTermEpistemicGraph();
    g.ensureNpc('Alice', '爱丽丝');
    await g.ingestEvent({
        event: {
            messageId: 3,
            summary: '开学典礼相遇',
            participants: ['林东', 'Alice']
        },
        relations: [
            { from: '林东', to: 'Alice', label: '同学' }
        ]
    });

    const snap1 = g.getEffectiveStatusSnapshot({
        protagonistName: '林东',
        userNames: ['林东']
    });
    const rels1 = snap1.relations.filter(r => r.to === 'Alice');
    assert.equal(rels1.length, 1, '主角真名关系应归一化为单条记录');
    assert.equal(rels1[0].from, '__USER__', 'getEffectiveStatusSnapshot 应将主角真名归一化为 __USER__');
    assert.equal(rels1[0].label, '同学');

    // 前端编辑后不重复（先测试传入真名与 __USER__ 在 index.js 中归一化）
    assert.match(indexJsSrc, /isProtagonistOrUserIdentity\(from,\s*userNames,\s*graph\)/, 'index.js upsertRelation/deleteRelation 应归一化主角端点');

    const upRes = g.upsertManualRelation('__USER__', 'Alice', '挚友');
    assert.equal(upRes.ok, true);
    assert.equal(upRes.floor, 3);

    // 即使已有高楼层 override，再次不传 floor 写入也应 >= existingOverrideFloor
    g.relationOverrides.get('__USER__\u0000Alice').floor = 10;
    const upRes2 = g.upsertManualRelation('__USER__', 'Alice', '生死之交');
    assert.equal(upRes2.ok, true);
    assert.equal(upRes2.floor, 10, '未显式传入 floor 时应取 max(maxEventFloor, existingOverrideFloor)');

    const snap2 = g.getEffectiveStatusSnapshot({
        protagonistName: '林东',
        userNames: ['林东']
    });
    assert.equal(snap2.relations.length, 1, '编辑主角关系后不应产生重复记录');
    assert.equal(snap2.relations[0].label, '生死之交');
    assert.equal(snap2.relations[0].overridden, true);

    // status_bar.js 渲染时即使上游传入混用主角真名和 __USER__，pairMap 也应合并去重
    const sbarHtml = renderStatusBarHtml({
        protagonist: { id: '__USER__', name: '林东', overriddenFields: [] },
        npcs: [{ id: 'Alice', name: '爱丽丝', isPresent: true, overriddenFields: [] }],
        presentNpcIds: ['Alice'],
        relations: [
            { from: '林东', to: 'Alice', label: '同学' },
            { from: '__USER__', to: 'Alice', label: '生死之交' }
        ],
        coreFacts: []
    }, { activeTab: 'relations' });
    const pairMatches = sbarHtml.match(/data-rel-pair="/g) || [];
    assert.equal(pairMatches.length, 1, 'status_bar.js 中主角真名与 __USER__ 应合并为同一张关系卡片');
    assert.ok(sbarHtml.includes('生死之交'));

    // 场景 5: serialize() -> fromJSON() 重载后关系与 overridden 完整保留
    const json = g.serialize();
    const gReloaded = LongTermEpistemicGraph.fromJSON(json);
    const snapReloaded = gReloaded.getEffectiveStatusSnapshot({
        protagonistName: '林东',
        userNames: ['林东']
    });
    assert.equal(snapReloaded.relations.length, 1);
    assert.equal(snapReloaded.relations[0].from, '__USER__');
    assert.equal(snapReloaded.relations[0].to, 'Alice');
    assert.equal(snapReloaded.relations[0].label, '生死之交');
    assert.equal(snapReloaded.relations[0].overridden, true);

    // 删除后彻底消失
    const delRes = gReloaded.deleteManualRelation('__USER__', 'Alice');
    assert.equal(delRes.ok, true);
    const snapDeleted = gReloaded.getEffectiveStatusSnapshot({
        protagonistName: '林东',
        userNames: ['林东']
    });
    assert.equal(snapDeleted.relations.length, 0, '删除后关系应彻底消失');

    console.log('[PASS] 场景 4 & 5: AI 主角真名归一化、status_bar 去重、floor 覆盖、序列化重载与删除');
}

console.log('=== verify_manual_relation_add: ALL PASSED ===');
