import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

console.log('=== 验证 Issue #16 (多跳扩散最小热修) + Issue #39 (手机端记忆面板顶栏可折叠) ===');

// ---------------------------------------------------------------------------
// 1. Issue #16-A: 2-Hop 多路径汇聚加分 (两条不同 1-Hop 路径指向目标事实 T，压过单路径干扰事实 D)
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星', '沈星');

    // 种子事实（floor 10）：直接命中 query "星辰密函"，连接两条 1-Hop 路径
    await g.ingestEvent({
        event: { id: 'e_seed', messageId: 10, timestamp: '第2天·早', participants: ['沈星'] },
        facts: [{
            id: 'f_seed',
            content: '沈星在书房拆开了星辰密函，里面提到了旧怀表与红漆木匣。',
            entities: ['沈星', '星辰密函', '旧怀表', '红漆木匣'],
            keywords: ['星辰密函']
        }]
    });

    // 1-Hop 路径 A（floor 8）：旧怀表 -> 指向目标 T（铜锁暗格）
    await g.ingestEvent({
        event: { id: 'e_h1a', messageId: 8, timestamp: '第1天·晚', participants: ['沈星'] },
        facts: [{
            id: 'f_h1_a',
            content: '沈星发现旧怀表背面刻着铜锁暗格的编号。',
            entities: ['沈星', '旧怀表', '铜锁暗格'],
            keywords: ['旧怀表', '铜锁暗格']
        }]
    });

    // 1-Hop 路径 B（floor 7）：红漆木匣 -> 同样指向目标 T（铜锁暗格）
    await g.ingestEvent({
        event: { id: 'e_h1b', messageId: 7, timestamp: '第1天·晚', participants: ['沈星'] },
        facts: [{
            id: 'f_h1_b',
            content: '沈星记得红漆木匣的夹层正好能塞进铜锁暗格。',
            entities: ['沈星', '红漆木匣', '铜锁暗格'],
            keywords: ['红漆木匣', '铜锁暗格']
        }]
    });

    // 1-Hop 路径 C（floor 9）：仅连接干扰项 D（单路径，且基础楼层略近于 T）
    await g.ingestEvent({
        event: { id: 'e_h1c', messageId: 9, timestamp: '第1天·晚', participants: ['沈星'] },
        facts: [{
            id: 'f_h1_c',
            content: '沈星把星辰密函的火漆印交给门房老周。',
            entities: ['沈星', '星辰密函', '门房老周'],
            keywords: ['星辰密函', '门房老周']
        }]
    });

    // 目标事实 T（floor 3）：被两条 1-Hop 路径（f_h1_a, f_h1_b）同时通过 铜锁暗格 汇聚指向
    await g.ingestEvent({
        event: { id: 'e_target', messageId: 3, timestamp: '第1天·早', participants: ['沈星'] },
        facts: [{
            id: 'f_target',
            content: '沈星曾在地下室见过那个铜锁暗格。',
            entities: ['沈星', '铜锁暗格'],
            keywords: ['铜锁暗格']
        }]
    });

    // 干扰事实 D（floor 4）：只有单条 1-Hop 路径（f_h1_c -> 门房老周）指向
    await g.ingestEvent({
        event: { id: 'e_dist', messageId: 4, timestamp: '第1天·早', participants: ['沈星'] },
        facts: [{
            id: 'f_distractor',
            content: '门房老周昨晚值班时打了个盹。',
            entities: ['沈星', '门房老周'],
            keywords: ['门房老周']
        }]
    });

    // 背景噪声事实（凑足 visible.size >= 6 让 rarity 过滤正常生效）
    for (let i = 1; i <= 4; i++) {
        await g.ingestEvent({
            event: { id: `e_bg_${i}`, messageId: i, timestamp: '第1天·早', participants: ['沈星'] },
            facts: [{
                id: `f_bg_${i}`,
                content: `沈星整理日常账目第 ${i} 页。`,
                entities: ['沈星', `账目${i}`]
            }]
        });
    }

    const allIds = ['f_seed', 'f_h1_a', 'f_h1_b', 'f_h1_c', 'f_target', 'f_distractor', 'f_bg_1', 'f_bg_2', 'f_bg_3', 'f_bg_4'];
    g.applyGrants(allIds.map(fid => ({
        npcId: '沈星',
        factId: fid,
        sourceType: 'ACTOR',
        learnedAtMsg: Number(g.facts.get(fid)?.messageId ?? 1)
    })));

    const res = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '星辰密函',
        currentMsgId: 12,
        topK: 1,
        visibleFullFloors: new Set([12])
    });

    const targetFact = res.activeFacts.find(f => f.factId === 'f_target');
    const distractorFact = res.activeFacts.find(f => f.factId === 'f_distractor');
    assert.ok(targetFact, 'converged 2-Hop target fact f_target must be recalled');
    if (distractorFact) {
        assert.ok(
            targetFact.score > distractorFact.score,
            `multi-path converged target (${targetFact.score}) must score higher than single-path distractor (${distractorFact.score})`
        );
    }
    console.log('[PASS] Issue #16-A: 2-Hop 多路径汇聚加分生效');
}

// ---------------------------------------------------------------------------
// 2. Issue #16-B: 零命中近因种子不盲目扩多跳
// ---------------------------------------------------------------------------
{
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星', '沈星');

    // 远古无关事实（floor 1）：包含实体 "青花瓷瓶"
    await g.ingestEvent({
        event: { id: 'e_anc', messageId: 1, timestamp: '第1天·早', participants: ['沈星'] },
        facts: [{
            id: 'f_ancient_unrelated',
            content: '沈星在古董店买了一只青花瓷瓶。',
            entities: ['沈星', '青花瓷瓶'],
            keywords: ['青花瓷瓶']
        }]
    });

    // 近期无关事实（floor 49）：对 query "星辰密函" 既无词法命中也无向量命中，仅因楼层近排进 sortedSeeds
    await g.ingestEvent({
        event: { id: 'e_rec', messageId: 49, timestamp: '第10天·晚', participants: ['沈星'] },
        facts: [{
            id: 'f_recent_unrelated',
            content: '沈星擦拭了桌上的青花瓷瓶。',
            entities: ['沈星', '青花瓷瓶'],
            keywords: ['青花瓷瓶']
        }]
    });

    // 真正命中 query 的事实（floor 20）
    await g.ingestEvent({
        event: { id: 'e_hit', messageId: 20, timestamp: '第5天·早', participants: ['沈星'] },
        facts: [{
            id: 'f_hit',
            content: '沈星把星辰密函锁进了铁皮柜。',
            entities: ['沈星', '星辰密函'],
            keywords: ['星辰密函']
        }]
    });

    // 补充背景事实
    for (let i = 2; i <= 5; i++) {
        await g.ingestEvent({
            event: { id: `e_n_${i}`, messageId: i, timestamp: '第1天·早', participants: ['沈星'] },
            facts: [{
                id: `f_n_${i}`,
                content: `沈星记录普通巡逻日志 ${i}。`,
                entities: ['沈星', `巡逻${i}`]
            }]
        });
    }

    const ids = ['f_ancient_unrelated', 'f_recent_unrelated', 'f_hit', 'f_n_2', 'f_n_3', 'f_n_4', 'f_n_5'];
    g.applyGrants(ids.map(fid => ({
        npcId: '沈星',
        factId: fid,
        sourceType: 'ACTOR',
        learnedAtMsg: Number(g.facts.get(fid)?.messageId ?? 1)
    })));

    const res = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '星辰密函',
        currentMsgId: 50,
        topK: 2,
        visibleFullFloors: new Set([50])
    });

    assert.equal(
        res.activeFacts.some(f => f.factId === 'f_ancient_unrelated'),
        false,
        'zero-hit recency seed must NOT blindly 1-Hop expand unrelated ancient entity'
    );
    console.log('[PASS] Issue #16-B: 零命中近因种子不会盲目扩多跳');
}

// ---------------------------------------------------------------------------
// 3. Issue #39: 手机端记忆面板 v2 顶栏可折叠（memory_panel.js + style.css）
// ---------------------------------------------------------------------------
{
    const memoryPanelJs = fs.readFileSync(path.join(rootDir, 'memory_panel.js'), 'utf8');
    const styleCss = fs.readFileSync(path.join(rootDir, 'style.css'), 'utf8');

    assert.match(memoryPanelJs, /let\s+mobileHeaderCollapsed\s*=\s*false/, 'memory_panel.js should track mobileHeaderCollapsed state');
    assert.match(memoryPanelJs, /data-action="toggleMobileHeaderCollapse"/, 'memory_panel.js should render toggleMobileHeaderCollapse button');
    assert.match(memoryPanelJs, /is-mobile-header-collapsed/, 'memory_panel.js should toggle is-mobile-header-collapsed class');
    assert.match(memoryPanelJs, /收起顶部 ▴/, 'memory_panel.js should render expanded label 收起顶部 ▴');
    assert.match(memoryPanelJs, /展开筛选 ▾/, 'memory_panel.js should render collapsed label 展开筛选 ▾');

    // 验证 style.css 仅在 @media (max-width: 780px) 内折叠顶部冗余区，且保留 .eg-feed-scroll 扩展能力
    const mobileBlockMatch = styleCss.match(/@media\s*\(max-width:\s*780px\)\s*\{[\s\S]*?\.eg-memory-workbench\.is-mobile-header-collapsed[\s\S]*?\}\s*\}/);
    assert.ok(mobileBlockMatch, 'style.css must define .eg-memory-workbench.is-mobile-header-collapsed inside @media (max-width: 780px)');
    const mobileBlock = mobileBlockMatch[0];
    assert.match(mobileBlock, /\.eg-mobile-quick-strip/, 'mobile collapsed rule must hide .eg-mobile-quick-strip');
    assert.match(mobileBlock, /\.eg-workbench-head/, 'mobile collapsed rule must hide .eg-workbench-head');
    assert.match(mobileBlock, /\[data-wb="metaEditorHolder"\]/, 'mobile collapsed rule must hide metaEditorHolder');
    assert.match(mobileBlock, /\.eg-wb-tools-row/, 'mobile collapsed rule must hide .eg-wb-tools-row');
    assert.match(mobileBlock, /\.eg-action-banner/, 'mobile collapsed rule must hide .eg-action-banner');
    assert.match(mobileBlock, /\.eg-panel-modal\.is-mobile-header-collapsed/, 'mobile collapsed rule must define .eg-panel-modal.is-mobile-header-collapsed rules');
    assert.doesNotMatch(mobileBlock, /\.eg-feed-scroll/, 'mobile collapsed rule must never hide .eg-feed-scroll');
    assert.match(styleCss, /\.eg-feed-scroll\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;/s, '.eg-feed-scroll must keep flex: 1 and min-height: 0');

    // 验证 memory_panel.js 实际点击 toggleMobileHeaderCollapse 的 DOM 状态切换与 localStorage 持久化
    const stripped = memoryPanelJs
        .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '')
        .replace(/^\s*export\s+/gm, '');

    const makeClassList = (el) => ({
        _set: new Set(),
        add(...cls) { cls.forEach(c => this._set.add(c)); },
        remove(...cls) { cls.forEach(c => this._set.delete(c)); },
        toggle(c, force) {
            const want = force === undefined ? !this._set.has(c) : Boolean(force);
            if (want) this._set.add(c); else this._set.delete(c);
            return want;
        },
        contains(c) { return this._set.has(c); }
    });

    const wbEl = { classList: makeClassList() };
    const toggleBtn = {
        dataset: { action: 'toggleMobileHeaderCollapse' },
        attrs: { 'aria-expanded': 'true' },
        textContent: '收起顶部 ▴',
        isConnected: true,
        matches: () => false,
        setAttribute(k, v) { this.attrs[k] = String(v); },
        closest(sel) { return sel.includes('data-action') ? this : null; }
    };
    let clickHandler = null;
    const panelStub = {
        classList: makeClassList(),
        addEventListener(type, fn) { if (type === 'click') clickHandler = fn; },
        querySelector(sel) {
            if (sel === '.eg-memory-workbench') return wbEl;
            if (sel === '[data-action="toggleMobileHeaderCollapse"]') return toggleBtn;
            return null;
        },
        querySelectorAll() { return []; }
    };

    const mockStorage = new Map();
    const localStorageMock = {
        getItem: (k) => mockStorage.get(k) ?? null,
        setItem: (k, v) => mockStorage.set(k, String(v)),
        removeItem: (k) => mockStorage.delete(k),
        clear: () => mockStorage.clear()
    };

    const sandbox = {
        console, Map, Set, Array, Object, String, Number, Boolean, Date, Math, JSON, RegExp, Error,
        Popup: class {},
        POPUP_TYPE: {},
        HARO_CLOSED_DATA_URL: '',
        HARO_OPEN_DATA_URL: '',
        localStorage: localStorageMock,
        document: {
            getElementById: (id) => (id === 'eg-memory-panel' ? panelStub : null),
            querySelectorAll: () => []
        },
        window: { localStorage: localStorageMock },
        setTimeout, clearTimeout
    };
    vm.createContext(sandbox);
    vm.runInContext(stripped, sandbox);
    vm.runInContext(`popup = { dlg: { querySelector: (sel) => (sel === '#eg-memory-panel' ? globalThis.__panelStub : null) } };`, Object.assign(sandbox, { __panelStub: panelStub }));

    // 触发 handleClick 测试 toggleMobileHeaderCollapse 的 DOM 状态切换与 localStorage 持久化
    assert.equal(typeof sandbox.refreshMemoryPanel, 'function');
    assert.equal(typeof sandbox.handleClick, 'function', 'handleClick must exist in memory_panel.js');

    await sandbox.handleClick({ target: toggleBtn });
    assert.equal(wbEl.classList.contains('is-mobile-header-collapsed'), true, 'clicking toggle must add is-mobile-header-collapsed to workbench');
    assert.equal(panelStub.classList.contains('is-mobile-header-collapsed'), true, 'clicking toggle must add is-mobile-header-collapsed to modal panel root');
    assert.equal(localStorageMock.getItem('epistemic_graph_mobile_header_collapsed'), '1', 'clicking toggle must persist 1 to localStorage');
    assert.equal(toggleBtn.textContent, '展开筛选 ▾', 'button text must switch to 展开筛选 ▾');
    assert.equal(toggleBtn.attrs['aria-expanded'], 'false', 'aria-expanded must switch to false');

    await sandbox.handleClick({ target: toggleBtn });
    assert.equal(wbEl.classList.contains('is-mobile-header-collapsed'), false, 'clicking toggle again must remove is-mobile-header-collapsed from workbench');
    assert.equal(panelStub.classList.contains('is-mobile-header-collapsed'), false, 'clicking toggle again must remove is-mobile-header-collapsed from modal panel root');
    assert.equal(localStorageMock.getItem('epistemic_graph_mobile_header_collapsed'), '0', 'clicking toggle again must persist 0 to localStorage');
    assert.equal(toggleBtn.textContent, '收起顶部 ▴', 'button text must switch back to 收起顶部 ▴');
    assert.equal(toggleBtn.attrs['aria-expanded'], 'true', 'aria-expanded must switch back to true');

    console.log('[PASS] Issue #39: 手机端记忆面板 v2 顶栏可折叠交互与样式规则全部通过');
}

console.log('[PASS] verify_issues_16_39: all assertions passed');
