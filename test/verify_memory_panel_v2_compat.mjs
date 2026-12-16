import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const styleCss = fs.readFileSync(path.join(__dirname, '../style.css'), 'utf8');
const memoryPanelJs = fs.readFileSync(path.join(__dirname, '../memory_panel.js'), 'utf8');

// Minimal DOM stub (no external npm dependencies)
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

function verifyCssBraceBalance(css) {
  const stripped = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
  let depth = 0;
  let openCount = 0;
  for (const ch of stripped) {
    if (ch === '{') { depth++; openCount++; }
    else if (ch === '}') {
      depth--;
      assert.ok(depth >= 0, 'style.css has an unmatched closing brace');
    }
  }
  assert.equal(depth, 0, 'style.css braces must be balanced');
  assert.ok(openCount > 50, 'style.css should contain real rules');
}

async function verify() {
  console.log('--- Verifying V2 Compat & Behavioral Contracts ---');

  // 0. 静态结构与 style.css 关键选择器 & 括号配平
  assert(memoryPanelJs.includes('eg-haro-closed'), 'Missing haro closed icon class');
  assert(memoryPanelJs.includes('eg-haro-open'), 'Missing haro open icon class');
  assert(!/class="eg-haro-open"[^>]*style="display:\s*none/i.test(memoryPanelJs), 'eg-haro-open must not carry inline display:none');
  assert(memoryPanelJs.includes('data-tab="memories"'), 'Missing memories tab');
  assert(memoryPanelJs.includes('data-tab="backfill"'), 'Missing backfill (ops) tab');
  assert(memoryPanelJs.includes('data-tab="settings"'), 'Missing settings tab');
  assert(memoryPanelJs.includes('data-wb="desktopNpcList"'), 'Missing desktopNpcList');
  assert(memoryPanelJs.includes('id="mobileDrawer"'), 'Missing mobileDrawer');
  assert(memoryPanelJs.includes('data-wb="consolidateBanner"'), 'Missing consolidate banner');
  assert(memoryPanelJs.includes('detectTheme'), 'Missing theme detector');
  assert(memoryPanelJs.includes('data-eg-theme'), 'Missing data-eg-theme attribute usage');

  assert(styleCss.includes('color-mix('), 'No color-mix usage found');
  assert(styleCss.includes('env(safe-area-inset-'), 'Missing safe-area-inset');
  assert(styleCss.includes('overscroll-behavior: contain'), 'Missing overscroll-behavior');
  assert(styleCss.includes('font-size: 16px'), 'Missing font-size: 16px for mobile inputs');
  assert(styleCss.includes('--SmartThemeBlurTintColor'), 'Missing SmartTheme var');
  for (const sel of ['.epistemic-graph-settings', '.eg-haro-fab', '.popup:has(#eg-memory-panel)', '.egm-apis', '.eg-btn-danger']) {
    assert(styleCss.includes(sel), `style.css missing required selector: ${sel}`);
  }
  verifyCssBraceBalance(styleCss);

  // 加载 memory_panel.js 到离线 VM DOM 环境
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
      { factId: 'f-core', shortId: 'F1', messageId: 3, content: '阿莫誓死守护休眠仓钥匙。', sourceType: 'ACTOR', isCore: true, isSecret: true },
      { factId: 'f-shared', shortId: 'F2', messageId: 6, content: '三号通道午夜十二点开启。', sourceType: 'WITNESS', isCore: false },
      {
        factId: 'ep-1', shortId: 'EP1', messageId: 10, isEpisode: true, floorRange: [8, 10],
        content: '实验室停电排查大事件', sourceType: 'WITNESS', isCore: false,
        childFacts: [
          { factId: 'f-child-core', shortId: 'C1', messageId: 8, content: '备用电源密码已变更。', isCore: true }
        ]
      }
    ],
    mo: [
      { factId: 'f-shared', shortId: 'F2', messageId: 6, content: '三号通道午夜十二点开启。', sourceType: 'WITNESS', isCore: false }
    ],
    'bg-chen': [
      { factId: 'f-bg-1', shortId: 'B1', messageId: 2, content: '老陈收走了柜台账本。', sourceType: 'ACTOR', isCore: false }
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
      maskAbsentHistory: true,
      autoHideCoveredFloors: true,
      inlineConsolidateEnabled: true,
      hideUnresolvedLedger: true,
      skipRefusedSources: true
    },
    inspector: {
      chatId: 'v2-compat-chat',
      activeSpeaker: 'amo',
      sceneParticipation: { floor: 20, present: [], heardPlayer: ['mo'] },
      npcs: [
        { id: 'amo', name: '阿莫', aliases: ['小莫'], abilities: ['急救'] },
        { id: 'mo', name: '莫研究员', aliases: ['莫组长'], abilities: ['测序'] }
      ],
      archivedNpcs: [
        { id: 'bg-chen', name: '酒保老陈', aliases: ['老陈'], abilities: [], factCount: 1 }
      ],
      factCount: 4,
      coveredFloorCount: 10,
      pluginHiddenCount: 0
    }
  };

  const saveConfigCalls = [];
  const toggleCoreCalls = [];
  const revokeCalls = [];
  const restoreCalls = [];
  const createCalls = [];
  const mergeConfirmCalls = [];
  const seedPreviewCalls = [];

  const actions = {
    getState: () => ({
      ...savedState,
      settings: { ...savedState.settings },
      inspector: {
        ...savedState.inspector,
        npcs: savedState.inspector.npcs.map(n => ({ ...n })),
        archivedNpcs: savedState.inspector.archivedNpcs.map(n => ({ ...n }))
      }
    }),
    inspectNpc: id => ({ npcId: id, items: (npcItems[id] || []).map(x => ({ ...x })) }),
    async saveConfig(patch) {
      saveConfigCalls.push({ ...patch });
      Object.assign(savedState.settings, patch);
    },
    async toggleFactCore(factId, nextCore) {
      toggleCoreCalls.push([factId, nextCore]);
      for (const list of Object.values(npcItems)) {
        for (const it of list) {
          if (it.factId === factId) it.isCore = nextCore;
          if (Array.isArray(it.childFacts)) {
            for (const c of it.childFacts) {
              if (c.factId === factId) c.isCore = nextCore;
            }
          }
        }
      }
      return { ok: true, isCore: nextCore };
    },
    async revokeNpcFact(npcId, factId) {
      revokeCalls.push([npcId, factId]);
    },
    async restoreNpc(npcId) {
      restoreCalls.push(npcId);
      const idx = savedState.inspector.archivedNpcs.findIndex(n => n.id === npcId);
      if (idx >= 0) {
        const [restored] = savedState.inspector.archivedNpcs.splice(idx, 1);
        savedState.inspector.npcs.push(restored);
      }
      return { npcId };
    },
    async archiveNpc(npcId) {
      const idx = savedState.inspector.npcs.findIndex(n => n.id === npcId);
      if (idx >= 0) {
        const [archived] = savedState.inspector.npcs.splice(idx, 1);
        savedState.inspector.archivedNpcs.push(archived);
      }
    },
    async createNpc({ name }) {
      createCalls.push(name);
      savedState.inspector.npcs.push({ id: name, name, aliases: [], abilities: [] });
      npcItems[name] = [];
      return { npcId: name };
    },
    async previewMergeNpc(sourceId, targetId) {
      return {
        token: 'merge-tok-1',
        chatId: savedState.inspector.chatId,
        sourceId,
        targetId,
        sourceLabel: sourceId,
        targetLabel: targetId,
        sourceMemoryCount: 1,
        targetMemoryCount: 2,
        overlapMemoryCount: 0,
        mergedMemoryCount: 3,
        addedAliases: [sourceId],
        mergedAbilities: []
      };
    },
    async confirmMergeNpc(payload) {
      mergeConfirmCalls.push(payload);
      savedState.inspector.npcs = savedState.inspector.npcs.filter(n => n.id !== payload.sourceId);
      return { ok: true, targetId: payload.targetId };
    },
    async previewCharacterSeed(npcId) {
      seedPreviewCalls.push(npcId);
      return {
        token: 7,
        chatId: savedState.inspector.chatId,
        entries: [{ book: '设定集', uid: 1, title: '阿莫档案', content: '阿莫曾任职于第三医疗站。' }]
      };
    },
    listNarratorCandidates() {
      return [{ id: 'nar-1', content: '旧城区地下管网与三号通道相连。', enabled: false, isSecret: false }];
    },
    onPanelStateChange() {}
  };

  assert.equal(sandbox.mountMemoryWand(actions), true);
  assert.equal(sandbox.openMemoryCenter('memories'), true);
  const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
  assert.ok(panel, 'Memory panel root must mount');

  // (1) 普通设置保存不丢失 6 个布尔 true；点击 .eg-switch 正常翻转；refreshMemoryPanel 同步 .eg-switch.on
  const boolKeys = [
    'showHaroFab',
    'maskAbsentHistory',
    'autoHideCoveredFloors',
    'inlineConsolidateEnabled',
    'hideUnresolvedLedger',
    'skipRefusedSources'
  ];
  const topKInput = panel.querySelector('[data-config-field="topK"]');
  assert.ok(topKInput, 'topK config input must exist');
  topKInput.value = '12';
  await panel.dispatch('change', topKInput);
  assert.equal(saveConfigCalls.length, 1);
  assert.equal(saveConfigCalls[0].topK, 12);
  for (const key of boolKeys) {
    assert.equal(saveConfigCalls[0][key], true, `Saving ordinary field must preserve ${key}=true`);
  }

  const fabSwitch = panel.querySelector('.eg-switch[data-field="showHaroFab"]');
  assert.ok(fabSwitch.classList.contains('on'), 'showHaroFab switch starts .on');
  await panel.dispatch('click', fabSwitch);
  assert.equal(saveConfigCalls.at(-1).showHaroFab, false, 'Clicking .eg-switch flips showHaroFab to false');
  assert.equal(fabSwitch.classList.contains('on'), false);

  savedState.settings.showHaroFab = true;
  savedState.settings.hideUnresolvedLedger = false;
  sandbox.refreshMemoryPanel();
  assert.equal(panel.querySelector('.eg-switch[data-field="showHaroFab"]').classList.contains('on'), true);
  assert.equal(panel.querySelector('.eg-switch[data-field="hideUnresolvedLedger"]').classList.contains('on'), false);

  // (4) __ALL__ 视角聚合知情角色 .eg-knower-tag，且不渲染/不触发 '__ALL__' 的 revokeNpcFact
  const knowerTags = panel.querySelectorAll('.eg-fact-knowers .eg-knower-tag');
  assert.deepEqual(
    knowerTags.map(btn => btn.textContent.trim()),
    ['阿莫', '阿莫', '阿莫', '莫研究员', '酒保老陈'],
    '__ALL__ view must aggregate knower tags across facts'
  );
  const sharedCard = panel.querySelectorAll('.eg-memory-card').find(c => c.textContent.includes('三号通道午夜十二点开启'));
  assert.ok(sharedCard, 'Shared fact card must render in __ALL__');
  assert.deepEqual(
    sharedCard.querySelectorAll('.eg-knower-tag').map(b => b.dataset.npcId),
    ['amo', 'mo'],
    'Shared fact card must list both amo and mo as knowers'
  );
  assert.equal(panel.querySelector('[data-action="revokeFact"]'), null, '__ALL__ view must not render revokeFact button');

  const fakeRevokeBtn = new MiniElement('button', { 'data-action': 'revokeFact', 'data-fact-id': 'f-shared' });
  panel.appendChild(fakeRevokeBtn);
  await panel.dispatch('click', fakeRevokeBtn);
  fakeRevokeBtn.remove();
  assert.equal(revokeCalls.length, 0, 'revokeFact guard must block __ALL__');

  // (2) 星标按钮对 isCore: true 渲染 data-is-core="1" 并触发 false；对 isCore: false 触发 true（含大事件子事实）
  const amoKnowerBtn = sharedCard.querySelector('.eg-knower-tag[data-npc-id="amo"]');
  const mobileDrawer = panel.querySelector('#mobileDrawer');
  mobileDrawer.classList.add('open');
  await panel.dispatch('click', amoKnowerBtn);
  assert.equal(mobileDrawer.classList.contains('open'), false, 'Selecting NPC must auto-close mobileDrawer');
  assert.ok(panel.querySelector('[data-action="revokeFact"]'), 'Single NPC view renders revokeFact button');

  const coreStar = panel.querySelector('.eg-btn-star[data-fact-id="f-core"]');
  assert.equal(coreStar.dataset.isCore, '1');
  assert.equal(coreStar.getAttribute('aria-pressed'), 'true');
  await panel.dispatch('click', coreStar);
  assert.deepEqual(toggleCoreCalls.at(-1), ['f-core', false], 'Clicking starred fact must pass false');

  const plainStar = panel.querySelector('.eg-btn-star[data-fact-id="f-shared"]');
  assert.equal(plainStar.dataset.isCore, '0');
  assert.equal(plainStar.getAttribute('aria-pressed'), 'false');
  await panel.dispatch('click', plainStar);
  assert.deepEqual(toggleCoreCalls.at(-1), ['f-shared', true], 'Clicking unstarred fact must pass true');

  const expandEpBtn = panel.querySelector('[data-action="toggleEpisodeExpand"][data-fact-id="ep-1"]');
  await panel.dispatch('click', expandEpBtn);
  const childStar = panel.querySelector('.eg-btn-star[data-fact-id="f-child-core"]');
  assert.ok(childStar, 'Expanded episode child star button must render');
  assert.equal(childStar.dataset.isCore, '1');
  assert.equal(childStar.getAttribute('aria-pressed'), 'true');
  await panel.dispatch('click', childStar);
  assert.deepEqual(toggleCoreCalls.at(-1), ['f-child-core', false], 'Clicking starred child fact must pass false');

  // (3) inspector.archivedNpcs 在背景角色分组渲染，选中后显示并可触发 restoreNpc
  const desktopList = panel.querySelector('[data-wb="desktopNpcList"]');
  const mobileList = panel.querySelector('[data-wb="mobileNpcList"]');
  assert.match(desktopList.textContent, /背景与路人\s*\(1\)/, 'Desktop list renders background NPC group count');
  assert.match(mobileList.textContent, /背景与路人\s*\(1\)/, 'Mobile drawer renders background NPC group count');
  for (const list of [desktopList, mobileList]) {
    assert.match(list.textContent, /本场参与\s*\(1\)/, 'Scene list comes from recorded participation');
    const card = list.querySelector('[data-npc-id="amo"]');
    const listener = list.querySelector('[data-npc-id="mo"]');
    assert.equal(card.querySelector('.eg-online-dot'), null, 'Card-name fallback must not mark participation');
    assert.ok(listener.querySelector('.eg-online-dot'), 'Direct listener is included in scene participation');
    assert.match(listener.textContent, /直接听到玩家发言/);
  }
  await panel.dispatch('click', mobileList.querySelector('[data-npc-id="amo"]'));
  assert.equal(panel.querySelector('[data-wb="wbTitle"]').textContent, '阿莫', 'The user can still inspect a nonparticipant');
  assert.ok(mobileList.querySelector('[data-npc-id="mo"] .eg-online-dot'), 'Picking a viewpoint must not alter participation');

  mobileDrawer.classList.add('open');
  const bgNpcBtn = mobileList.querySelector('[data-action="selectNpc"][data-npc-id="bg-chen"]');
  assert.ok(bgNpcBtn, 'Archived NPC row must be selectable');
  await panel.dispatch('click', bgNpcBtn);
  assert.equal(mobileDrawer.classList.contains('open'), false, 'Selecting archived NPC closes mobile drawer');
  assert.equal(panel.querySelector('[data-wb="wbTitle"]').textContent, '酒保老陈');

  const restoreBtn = panel.querySelector('[data-wb="wbActions"] [data-action="restoreNpc"]');
  assert.ok(restoreBtn, 'Archived NPC workbench shows restoreNpc button');
  assert.equal(restoreBtn.dataset.npcId, 'bg-chen');
  assert.equal(panel.querySelector('[data-wb="wbActions"] [data-action="archiveNpc"]'), null, 'archiveNpc hidden when archived');

  await panel.dispatch('click', restoreBtn);
  assert.deepEqual(restoreCalls, ['bg-chen']);
  assert.ok(panel.querySelector('[data-wb="wbActions"] [data-action="archiveNpc"]'), 'Restored NPC shows archiveNpc again');

  // (5) [data-wb="npcSearch"] 过滤与双端同步、.eg-search-clear.visible、[data-wb="mergeBox"] 展开、seedBox/createNpc/narratorBackground 挂载
  const desktopSearch = panel.querySelector('#npcSearchDesktop');
  const mobileSearch = panel.querySelector('#npcSearchMobile');
  const desktopClearBtn = panel.querySelector('#npcSearchClearDesktop');
  const mobileClearBtn = panel.querySelector('#npcSearchClearMobile');
  assert.equal(desktopClearBtn.classList.contains('visible'), false, 'npcSearch clear starts hidden');
  desktopSearch.value = '莫研';
  await panel.dispatch('input', desktopSearch);
  assert.equal(mobileSearch.value, '莫研', 'npcSearch syncs across desktop and mobile inputs');
  assert.equal(desktopClearBtn.classList.contains('visible'), true, 'desktop npcSearch input sets .eg-search-clear.visible');
  assert.equal(mobileClearBtn.classList.contains('visible'), true, 'mobile npcSearch clear syncs .visible');
  assert.ok(desktopList.querySelector('[data-npc-id="mo"]'), 'Matching NPC remains in filtered list');
  assert.equal(desktopList.querySelector('[data-npc-id="amo"]'), null, 'Non-matching NPC filtered out');
  await panel.dispatch('click', desktopClearBtn);
  assert.equal(desktopSearch.value, '');
  assert.equal(mobileSearch.value, '');
  assert.equal(desktopClearBtn.classList.contains('visible'), false, 'clearNpcSearch removes .visible');
  assert.equal(mobileClearBtn.classList.contains('visible'), false, 'clearNpcSearch removes mobile .visible');
  assert.ok(desktopList.querySelector('[data-npc-id="amo"]'));

  const memSearch = panel.querySelector('[data-wb="search"]');
  const memClearBtn = panel.querySelector('[data-action="clearMemSearch"]');
  assert.equal(memClearBtn.classList.contains('visible'), false, 'memSearch clear starts hidden');
  memSearch.value = '三号通道';
  await panel.dispatch('input', memSearch);
  assert.equal(memClearBtn.classList.contains('visible'), true, 'memSearch input sets .eg-search-clear.visible');
  await panel.dispatch('click', memClearBtn);
  assert.equal(memSearch.value, '');
  assert.equal(memClearBtn.classList.contains('visible'), false, 'clearMemSearch removes .visible');

  // createNpc (含移动端抽屉新建角色栏 + 点击遮罩关闭) + mergeBox
  mobileDrawer.classList.add('open');
  await panel.dispatch('click', mobileDrawer);
  assert.equal(mobileDrawer.classList.contains('open'), false, 'Clicking #mobileDrawer backdrop directly closes drawer');

  const drawerNewInput = panel.querySelector('#mobileDrawer [data-wb="newNpcName"]');
  const drawerCreateBtn = panel.querySelector('#mobileDrawer [data-action="createNpc"]');
  assert.ok(drawerNewInput && drawerCreateBtn, 'mobileDrawer must mount newNpcName and createNpc');

  const newNpcInput = panel.querySelector('[data-wb="newNpcName"]');
  const createNpcBtn = panel.querySelector('[data-action="createNpc"]');
  assert.ok(newNpcInput && createNpcBtn, 'newNpcName and createNpc must be mounted');
  newNpcInput.value = '林月';
  drawerNewInput.value = '残留草稿';
  await panel.dispatch('click', createNpcBtn);
  assert.deepEqual(createCalls, ['林月']);
  assert.equal(newNpcInput.value, '', 'desktop newNpcName cleared after createNpc');
  assert.equal(drawerNewInput.value, '', 'mobile newNpcName cleared after createNpc');
  assert.equal(panel.querySelector('[data-wb="wbTitle"]').textContent, '林月');

  const mergeBox = panel.querySelector('[data-wb="mergeBox"]');
  assert.ok(mergeBox && mergeBox.hidden, 'mergeBox starts hidden');
  await panel.dispatch('click', panel.querySelector('[data-action="openMergeNpc"]'));
  assert.equal(mergeBox.hidden, false, 'openMergeNpc expands mergeBox');
  const mergeSelect = mergeBox.querySelector('[data-wb="mergeTarget"]');
  assert.ok(mergeSelect, 'mergeTarget select rendered');
  mergeSelect.value = 'amo';
  await panel.dispatch('change', mergeSelect);
  const mergeConfirmBox = mergeBox.querySelector('[data-wb="mergeConfirmed"]');
  assert.ok(mergeConfirmBox, 'merge preview renders mergeConfirmed checkbox');
  mergeConfirmBox.checked = true;
  await panel.dispatch('click', mergeBox.querySelector('[data-action="confirmMergeNpc"]'));
  assert.equal(mergeConfirmCalls.length, 1);
  assert.equal(mergeConfirmCalls[0].sourceId, '林月');
  assert.equal(mergeConfirmCalls[0].targetId, 'amo');
  assert.equal(mergeBox.hidden, true, 'mergeBox closes after confirmMergeNpc');

  // seedBox + loadCharacterSeed + narratorBackground
  const seedBox = panel.querySelector('[data-wb="seedBox"]');
  const loadSeedBtn = panel.querySelector('[data-action="loadCharacterSeed"]');
  assert.ok(seedBox && loadSeedBtn, 'seedBox and loadCharacterSeed must be mounted');
  await panel.dispatch('click', loadSeedBtn);
  assert.deepEqual(seedPreviewCalls, ['amo']);
  assert.ok(panel.querySelector('[data-wb="seedEditor"] [data-action="importCharacterSeed"]'), 'seedEditor renders worldbook entry importer');

  const narratorSection = panel.querySelector('[data-wb="narratorBackground"]');
  assert.ok(narratorSection, 'narratorBackground section must be mounted');
  narratorSection.open = true;
  await narratorSection.dispatch('toggle', narratorSection);
  assert.match(narratorSection.textContent, /旧城区地下管网与三号通道相连/, 'narratorCandidates renders when opened');

  // (6) Tab 切换 active + is-active 双类名同步、runEpisodeConsolidation 双按钮禁用态、顶栏动态刷新、__ALL__ 核心计数按 factId 去重
  for (const tabName of ['backfill', 'settings', 'memories']) {
    const tabBtn = panel.querySelector(`[role="tab"][data-tab="${tabName}"]`);
    const tabPanel = panel.querySelector(`[role="tabpanel"][data-tabpanel="${tabName}"]`);
    await panel.dispatch('click', tabBtn);
    assert.equal(tabBtn.classList.contains('active'), true, `${tabName} tab button must have .active`);
    assert.equal(tabBtn.classList.contains('is-active'), true, `${tabName} tab button must have .is-active`);
    assert.equal(tabPanel.classList.contains('active'), true, `${tabName} tabpanel must have .active`);
    assert.equal(tabPanel.classList.contains('is-active'), true, `${tabName} tabpanel must have .is-active`);
    assert.equal(tabPanel.hidden, false, `${tabName} tabpanel must not be hidden`);
    for (const other of ['memories', 'backfill', 'settings'].filter(t => t !== tabName)) {
      const otherBtn = panel.querySelector(`[role="tab"][data-tab="${other}"]`);
      const otherPanel = panel.querySelector(`[role="tabpanel"][data-tabpanel="${other}"]`);
      assert.equal(otherBtn.classList.contains('active'), false, `inactive ${other} tab button must drop .active`);
      assert.equal(otherBtn.classList.contains('is-active'), false, `inactive ${other} tab button must drop .is-active`);
      assert.equal(otherPanel.classList.contains('active'), false, `inactive ${other} tabpanel must drop .active`);
      assert.equal(otherPanel.classList.contains('is-active'), false, `inactive ${other} tabpanel must drop .is-active`);
      assert.equal(otherPanel.hidden, true, `inactive ${other} tabpanel must be hidden`);
    }
  }

  const consolidateBtns = panel.querySelectorAll('[data-action="runEpisodeConsolidation"]');
  assert.equal(consolidateBtns.length, 2, 'Both banner and backfill runEpisodeConsolidation buttons must exist');
  savedState.running = true;
  savedState.inspector.chatId = 'refreshed-chat-99';
  savedState.inspector.factCount = 42;
  sandbox.refreshMemoryPanel();
  for (const btn of consolidateBtns) {
    assert.equal(btn.disabled, true, 'All runEpisodeConsolidation buttons must be disabled when running=true');
  }
  assert.equal(panel.querySelector('[data-state="chat"]').textContent, 'refreshed-chat-99', 'Header [data-state="chat"] dynamically updates');
  assert.match(panel.querySelector('[data-state="counts"]').textContent, /3 位角色 · 42 条记忆/, 'Header [data-state="counts"] dynamically updates');
  savedState.running = false;
  sandbox.refreshMemoryPanel();
  for (const btn of consolidateBtns) {
    assert.equal(btn.disabled, false, 'All runEpisodeConsolidation buttons re-enable when running=false');
  }

  // __ALL__ 核心记忆按唯一 factId 去重（amo 与 mo 共知同一条核心 f-shared 时只计 1 次）
  for (const it of npcItems.amo) it.isCore = it.factId === 'f-core' || it.factId === 'f-shared';
  for (const it of npcItems.mo) it.isCore = it.factId === 'f-shared';
  sandbox.refreshMemoryPanel();
  const allRowCore = panel.querySelector('[data-wb="desktopNpcList"] [data-npc-id="__ALL__"] .eg-core-mini');
  assert.ok(allRowCore, '__ALL__ row renders .eg-core-mini');
  assert.equal(allRowCore.textContent.trim(), '⭐2', '__ALL__ coreCount must deduplicate shared core factId (f-core + f-shared = 2, not 3)');

  // 预留残留 npcSearchQuery 后关闭并重开 openMemoryCenter()，应自动重置为空
  desktopSearch.value = '阿莫';
  await panel.dispatch('input', desktopSearch);
  assert.equal(panel.querySelector('#npcSearchClearDesktop').classList.contains('visible'), true);

  // isOpen 在宿主 dlg 处于 closing 动画瞬态时应返回 false
  lastPopup.dlg.setAttribute('closing', '');
  assert.equal(sandbox.isOpen(), false, 'isOpen() returns false when dlg has closing attribute');
  lastPopup.dlg.removeAttribute('closing');
  assert.equal(sandbox.isOpen(), true, 'isOpen() returns true once closing attribute is absent');

  // .eg-close-x 关闭（存在 complete 时不额外同步调 dlg.close）
  let rawDlgCloseCalled = 0;
  lastPopup.dlg.close = () => { rawDlgCloseCalled++; };
  assert.equal(sandbox.isOpen(), true, 'Panel is open before clicking .eg-close-x');
  const closeBtn = panel.querySelector('.eg-close-x');
  assert.ok(closeBtn, '.eg-close-x must exist');
  await panel.dispatch('click', closeBtn);
  assert.equal(lastPopup.closed, true, 'Clicking .eg-close-x closes popup');
  assert.equal(rawDlgCloseCalled, 0, 'closeMemoryPanelPopup must not call dlg.close() when complete/completeAffirmative handles close');
  assert.equal(sandbox.isOpen(), false, 'Panel is closed after clicking .eg-close-x');

  // 重开面板验证残留 npcSearchQuery 已清空 + 暖纸浅色主题 #f7f3eb 自动识别 data-eg-theme="light"
  sandbox.getComputedStyle = () => ({
    backgroundColor: 'rgb(247, 243, 235)',
    getPropertyValue: prop => (prop === '--SmartThemeBlurTintColor' ? '#f7f3eb' : '')
  });
  assert.equal(sandbox.openMemoryCenter('memories'), true);
  const reopenedPanel = lastPopup.dlg.querySelector('#eg-memory-panel');
  assert.equal(reopenedPanel.getAttribute('data-eg-theme'), 'light', 'Warm paper theme #f7f3eb sets data-eg-theme="light"');
  assert.equal(reopenedPanel.querySelector('#npcSearchDesktop').value, '', 'Reopening panel resets residual npcSearchQuery');
  assert.equal(reopenedPanel.querySelector('#npcSearchClearDesktop').classList.contains('visible'), false, 'Reopening panel resets clear button visibility');
  assert.ok(reopenedPanel.querySelector('[data-wb="desktopNpcList"] [data-npc-id="mo"]'), 'Unfiltered NPC list restored on reopen');

  console.log('V2 Compatibility & Behavioral Checks Passed! 🚀');
}

await verify();
