import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import {
    renderStatusBarHtml,
    createStatusBarController,
    clampFloatingBarPos,
    FLOATING_POS_STORAGE_KEY
} from '../status_bar.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const styleCss = fs.readFileSync(path.join(__dirname, '../style.css'), 'utf8');

console.log('=== 验证顶部状态栏自由悬浮窗模式（浮动定位 / Pointer 拖拽 / 持久化 / Drop-Up / 样式） ===');

function createMockElement(tagName = 'DIV') {
    const el = {
        tagName: tagName.toUpperCase(),
        id: '',
        hidden: false,
        innerHTML: '',
        style: {},
        attrs: {},
        parentElement: null,
        children: [],
        listeners: new Map(),
        offsetWidth: 420,
        offsetHeight: 36,
        _rect: { left: 0, top: 0, width: 420, height: 36 },
        dataset: new Proxy({}, {
            get(_, prop) {
                const k = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
                return el.attrs[k];
            },
            set(_, prop, val) {
                const k = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
                el.attrs[k] = String(val);
                return true;
            }
        }),
        classList: {
            _set() {
                return new Set(String(el.attrs.class || '').split(/\s+/).filter(Boolean));
            },
            add(...cls) {
                const s = this._set();
                cls.forEach(c => s.add(c));
                el.attrs.class = [...s].join(' ');
            },
            remove(...cls) {
                const s = this._set();
                cls.forEach(c => s.delete(c));
                el.attrs.class = [...s].join(' ');
            },
            toggle(c, force) {
                const s = this._set();
                const want = force === undefined ? !s.has(c) : Boolean(force);
                if (want) s.add(c);
                else s.delete(c);
                el.attrs.class = [...s].join(' ');
                return want;
            },
            contains(c) {
                return this._set().has(c);
            }
        },
        setAttribute(k, v) {
            el.attrs[k] = String(v);
        },
        getAttribute(k) {
            return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null;
        },
        removeAttribute(k) {
            delete el.attrs[k];
        },
        addEventListener(type, fn) {
            if (!el.listeners.has(type)) el.listeners.set(type, []);
            el.listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const arr = el.listeners.get(type);
            if (!arr) return;
            el.listeners.set(type, arr.filter(f => f !== fn));
        },
        dispatchEvent(ev) {
            const arr = el.listeners.get(ev.type) || [];
            for (const fn of [...arr]) fn(ev);
        },
        getBoundingClientRect() {
            return el._rect;
        },
        querySelector(sel) {
            if (sel === '.eg-sbar-bar') {
                return {
                    tagName: 'DIV',
                    offsetWidth: el.offsetWidth,
                    offsetHeight: el.offsetHeight,
                    getBoundingClientRect: () => el._rect
                };
            }
            return null;
        },
        querySelectorAll() {
            return [];
        },
        setPointerCapture() {},
        releasePointerCapture() {},
        remove() {
            el.parentElement = null;
        }
    };
    return el;
}

function createFakeFloatingEnv({ vw = 1000, vh = 800, initialStorage = {} } = {}) {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevLS = globalThis.localStorage;

    const storageMap = new Map(Object.entries(initialStorage));
    const docListeners = new Map();
    const winListeners = new Map();
    const vvListeners = new Map();
    let rootEl = null;

    const chatEl = createMockElement('DIV');
    chatEl.id = 'chat';
    const sheldEl = createMockElement('DIV');
    sheldEl.id = 'sheld';
    chatEl.parentElement = sheldEl;
    sheldEl.insertBefore = (newNode) => {
        newNode.parentElement = sheldEl;
        rootEl = newNode;
        return newNode;
    };
    sheldEl.appendChild = (newNode) => {
        newNode.parentElement = sheldEl;
        rootEl = newNode;
        return newNode;
    };

    const fakeDoc = {
        activeElement: null,
        documentElement: { clientWidth: vw, clientHeight: vh },
        createElement: (tag) => createMockElement(tag),
        getElementById: (id) => (rootEl && rootEl.id === id ? rootEl : null),
        querySelector: (sel) => (sel === '#chat' ? chatEl : null),
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const arr = docListeners.get(type);
            if (arr) docListeners.set(type, arr.filter(f => f !== fn));
        }
    };

    const fakeVisualViewport = {
        width: vw,
        height: vh,
        addEventListener(type, fn) {
            if (!vvListeners.has(type)) vvListeners.set(type, []);
            vvListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const arr = vvListeners.get(type);
            if (arr) vvListeners.set(type, arr.filter(f => f !== fn));
        }
    };

    const fakeWin = {
        innerWidth: vw,
        innerHeight: vh,
        visualViewport: fakeVisualViewport,
        addEventListener(type, fn) {
            if (!winListeners.has(type)) winListeners.set(type, []);
            winListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const arr = winListeners.get(type);
            if (arr) winListeners.set(type, arr.filter(f => f !== fn));
        }
    };

    const fakeLS = {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => { storageMap.set(k, String(v)); },
        removeItem: (k) => { storageMap.delete(k); }
    };

    globalThis.document = fakeDoc;
    globalThis.window = fakeWin;
    globalThis.localStorage = fakeLS;

    function makeNode({ tagName = 'DIV', attrs = {}, classNames = [], parent = null } = {}) {
        const node = createMockElement(tagName);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
        if (classNames.length) node.classList.add(...classNames);
        node.parentElement = parent;
        return node;
    }

    async function dispatchRootClick(target) {
        const handlers = rootEl.listeners.get('click') || [];
        let stopped = false;
        let prevented = false;
        const ev = {
            target,
            stopPropagation() { stopped = true; },
            preventDefault() { prevented = true; }
        };
        for (const h of handlers) {
            await h(ev);
        }
        return { stopped, prevented };
    }

    function dispatchRootPointerDown({ target, pointerId = 1, pointerType = 'mouse', button = 0, clientX = 100, clientY = 100 } = {}) {
        const handlers = rootEl.listeners.get('pointerdown') || [];
        const ev = { target, pointerId, pointerType, button, clientX, clientY, preventDefault() {} };
        for (const h of handlers) h(ev);
    }

    function dispatchWinEvent(type, payload = {}) {
        const handlers = winListeners.get(type) || [];
        const ev = { type, preventDefault() {}, ...payload };
        for (const h of handlers) h(ev);
    }

    function setViewport(nextVw, nextVh) {
        fakeWin.innerWidth = nextVw;
        fakeWin.innerHeight = nextVh;
        fakeVisualViewport.width = nextVw;
        fakeVisualViewport.height = nextVh;
        fakeDoc.documentElement.clientWidth = nextVw;
        fakeDoc.documentElement.clientHeight = nextVh;
    }

    return {
        get rootEl() { return rootEl; },
        storageMap,
        winListeners,
        vvListeners,
        makeNode,
        dispatchRootClick,
        dispatchRootPointerDown,
        dispatchWinEvent,
        setViewport,
        restore() {
            globalThis.document = prevDoc;
            globalThis.window = prevWin;
            globalThis.localStorage = prevLS;
        }
    };
}

const baseVm = {
    enabled: true,
    hasActiveChat: true,
    chatId: 'chat_float_1',
    storyTime: '第1天 10:00',
    location: '咖啡馆',
    npcs: [{ id: 'Alice', name: '爱丽丝', isPresent: true }]
};

// ---------------------------------------------------------------------------
// 1. docked 与 floating HTML 渲染差异（拖拽把手、切换按钮 🪟/📌）
// ---------------------------------------------------------------------------
{
    const dockedHtml = renderStatusBarHtml(baseVm, { expanded: false });
    assert.ok(!dockedHtml.includes('data-sbar-drag-handle="1"'), 'docked 模式不应渲染拖拽把手');
    assert.ok(dockedHtml.includes('data-sbar-action="toggle-float-mode"'), 'docked 模式应渲染悬浮切换按钮');
    assert.ok(dockedHtml.includes('🪟'), 'docked 模式切换按钮应显示 🪟');
    assert.ok(!dockedHtml.includes('📌'), 'docked 模式不应显示 📌');

    const floatingFromVm = renderStatusBarHtml({ ...baseVm, displayMode: 'floating' }, { expanded: false });
    assert.ok(floatingFromVm.includes('class="eg-sbar-drag-grip" data-sbar-drag-handle="1"'), 'floating 模式应渲染拖拽把手');
    assert.ok(floatingFromVm.includes('⋮⋮'), '拖拽把手应包含 ⋮⋮');
    assert.ok(floatingFromVm.includes('📌'), 'floating 模式切换按钮应显示 📌');
    assert.ok(!floatingFromVm.includes('🪟'), 'floating 模式不应显示 🪟');

    const floatingFromUi = renderStatusBarHtml(baseVm, { displayMode: 'floating' });
    assert.ok(floatingFromUi.includes('data-sbar-drag-handle="1"'), 'uiState.displayMode=floating 也应生效');
    console.log('[PASS] 1. docked 与 floating HTML 渲染差异');
}

// ---------------------------------------------------------------------------
// 2. clampFloatingBarPos 视口边界与安全区钳制
// ---------------------------------------------------------------------------
{
    const c1 = clampFloatingBarPos(-100, -50, 1000, 800, 420, 36, { safeTop: 20, safeLeft: 10 });
    assert.deepEqual(c1, { left: 18, top: 28 }, '左上越界应被钳制到 safeInset + 8');

    const c2 = clampFloatingBarPos(2000, 2000, 1000, 800, 420, 36, { safeRight: 12, safeBottom: 24 });
    assert.deepEqual(c2, { left: 560, top: 732 }, '右下越界应被钳制到 vw/vh - barSize - safeInset - 8');

    const c3 = clampFloatingBarPos(150, 120, 1000, 800, 420, 36, {});
    assert.deepEqual(c3, { left: 150, top: 120 }, '安全区内的合法坐标应保持不变');

    const c4 = clampFloatingBarPos(50, 50, 360, 640, 400, 36, { safeLeft: 4 });
    assert.equal(c4.left, 12, '条宽大于可用宽度时应安全回落到 minLeft');
    console.log('[PASS] 2. clampFloatingBarPos 视口边界与安全区钳制');
}

// ---------------------------------------------------------------------------
// 3. 点击 toggle-float-mode 触发 onToggleDisplayMode 回调 & 内部状态切换
// ---------------------------------------------------------------------------
{
    const env = createFakeFloatingEnv({ vw: 1000, vh: 800 });
    try {
        const calls = [];
        const ctrl = createStatusBarController({
            onToggleDisplayMode: (nextMode) => { calls.push(nextMode); }
        });
        ctrl.mount();
        ctrl.update(baseVm);
        assert.equal(env.rootEl.classList.contains('eg-sbar-floating'), false);
        assert.equal(env.rootEl.dataset.displayMode, 'docked');

        const toggleBtn = env.makeNode({
            tagName: 'BUTTON',
            attrs: { 'data-sbar-action': 'toggle-float-mode' },
            parent: env.rootEl
        });
        const clickRes = await env.dispatchRootClick(toggleBtn);
        assert.equal(clickRes.stopped, true, '点击 toggle-float-mode 应阻止冒泡展开');
        assert.deepEqual(calls, ['floating']);
        assert.equal(ctrl.getUiState().expanded, false, '切换悬浮模式不应误触展开抽屉');
        assert.equal(env.rootEl.classList.contains('eg-sbar-floating'), true);
        assert.equal(env.rootEl.dataset.displayMode, 'floating');
        assert.ok(parseInt(env.rootEl.style.top, 10) >= 76, '无存档时默认 top 应避开顶栏美化 (>=76)');

        // 切回 docked
        await env.dispatchRootClick(toggleBtn);
        assert.deepEqual(calls, ['floating', 'docked']);
        assert.equal(env.rootEl.classList.contains('eg-sbar-floating'), false);
        assert.equal(env.rootEl.classList.contains('eg-sbar-drop-up'), false);
        assert.equal(env.rootEl.dataset.displayMode, 'docked');
        assert.equal(env.rootEl.style.left, '');
        assert.equal(env.rootEl.style.top, '');
        ctrl.unmount();
    } finally {
        env.restore();
    }

    // 未传 onToggleDisplayMode 时内部 uiState.displayMode 也能独立切换并重绘
    const env2 = createFakeFloatingEnv({ vw: 1000, vh: 800 });
    try {
        const ctrl2 = createStatusBarController();
        ctrl2.mount();
        ctrl2.update(baseVm);
        const toggleBtn2 = env2.makeNode({
            tagName: 'BUTTON',
            attrs: { 'data-sbar-action': 'toggle-float-mode' },
            parent: env2.rootEl
        });
        await env2.dispatchRootClick(toggleBtn2);
        assert.equal(ctrl2.getUiState().displayMode, 'floating');
        assert.ok(env2.rootEl.innerHTML.includes('data-sbar-drag-handle="1"'));
        ctrl2.unmount();
    } finally {
        env2.restore();
    }
    console.log('[PASS] 3. 点击 toggle-float-mode 触发回调、内部切换及切回 docked 清理');
}

// ---------------------------------------------------------------------------
// 4. Pointer 拖拽 >= 6px 移动并持久化 & 防误触展开；< 6px 正常点击展开
// ---------------------------------------------------------------------------
{
    const env = createFakeFloatingEnv({ vw: 1000, vh: 800 });
    try {
        const ctrl = createStatusBarController();
        ctrl.mount();
        ctrl.update({ ...baseVm, displayMode: 'floating' });

        const barEl = env.makeNode({ tagName: 'DIV', classNames: ['eg-sbar-bar'], attrs: { 'data-sbar-collapsed-bar': 'true' }, parent: env.rootEl });
        const metaEl = env.makeNode({ tagName: 'DIV', classNames: ['eg-sbar-meta'], attrs: { 'data-sbar-action': 'toggle-expand' }, parent: barEl });
        const gripEl = env.makeNode({ tagName: 'SPAN', classNames: ['eg-sbar-drag-grip'], attrs: { 'data-sbar-drag-handle': '1' }, parent: barEl });

        const initLeft = parseInt(env.rootEl.style.left, 10);
        const initTop = parseInt(env.rootEl.style.top, 10);

        // 4a. 移动距离 < 6px（3px）不应进入拖拽态，随后 click 正常展开
        env.dispatchRootPointerDown({ target: metaEl, pointerId: 1, clientX: 200, clientY: 100 });
        env.dispatchWinEvent('pointermove', { pointerId: 1, clientX: 203, clientY: 102 });
        assert.equal(env.rootEl.classList.contains('eg-sbar-dragging'), false, '< 6px 不应进入拖拽态');
        env.dispatchWinEvent('pointerup', { pointerId: 1, clientX: 203, clientY: 102 });
        await env.dispatchRootClick(metaEl);
        assert.equal(ctrl.getUiState().expanded, true, '< 6px 后 click 应正常展开抽屉');

        // 收起后再测 >= 6px 拖拽
        ctrl.collapse();
        assert.equal(ctrl.getUiState().expanded, false);

        // 4b. 从拖拽把手拖动 +120px, +180px
        env.dispatchRootPointerDown({ target: gripEl, pointerId: 2, clientX: 200, clientY: 100 });
        env.dispatchWinEvent('pointermove', { pointerId: 2, clientX: 320, clientY: 280 });
        assert.equal(env.rootEl.classList.contains('eg-sbar-dragging'), true, '>= 6px 应进入拖拽态');
        assert.equal(env.rootEl.style.left, `${initLeft + 120}px`);
        assert.equal(env.rootEl.style.top, `${initTop + 180}px`);
        env.dispatchWinEvent('pointerup', { pointerId: 2, clientX: 320, clientY: 280 });
        assert.equal(env.rootEl.classList.contains('eg-sbar-dragging'), false, '松手应移除拖拽态');

        const saved = JSON.parse(env.storageMap.get(FLOATING_POS_STORAGE_KEY));
        assert.deepEqual(saved, { left: initLeft + 120, top: initTop + 180 }, '松手后应持久化坐标到 localStorage');

        // 松手后 250ms 内误触 click 不得展开抽屉
        await env.dispatchRootClick(metaEl);
        assert.equal(ctrl.getUiState().expanded, false, '拖拽松手后短暂内点击不应误触展开');

        ctrl.unmount();
        assert.equal((env.winListeners.get('pointermove') || []).length, 0, 'unmount 应移除 window pointermove');
        assert.equal((env.winListeners.get('resize') || []).length, 0, 'unmount 应移除 window resize');
        assert.equal((env.vvListeners.get('resize') || []).length, 0, 'unmount 应移除 visualViewport resize');
    } finally {
        env.restore();
    }
    console.log('[PASS] 4. Pointer 拖拽 >= 6px 移动持久化防误触 & < 6px 正常点击展开');
}

// ---------------------------------------------------------------------------
// 5. resetFloatingPosition() 清理存档坐标并归位
// ---------------------------------------------------------------------------
{
    const env = createFakeFloatingEnv({
        vw: 1000,
        vh: 800,
        initialStorage: { [FLOATING_POS_STORAGE_KEY]: JSON.stringify({ left: 40, top: 500 }) }
    });
    try {
        const ctrl = createStatusBarController();
        ctrl.mount();
        ctrl.update({ ...baseVm, displayMode: 'floating' });
        assert.equal(env.rootEl.style.left, '40px');
        assert.equal(env.rootEl.style.top, '500px');

        ctrl.resetFloatingPosition();
        assert.equal(env.storageMap.has(FLOATING_POS_STORAGE_KEY), false, 'resetFloatingPosition 应清除 localStorage 坐标');
        assert.equal(env.rootEl.style.top, '76px', '归位后应回到默认安全 top=76px');
        assert.equal(env.rootEl.style.left, '290px', '归位后应水平居中 (1000-420)/2=290px');
        ctrl.unmount();
    } finally {
        env.restore();
    }
    console.log('[PASS] 5. resetFloatingPosition() 清理存档坐标并归位');
}

// ---------------------------------------------------------------------------
// 6. 下半屏展开自动加 eg-sbar-drop-up + 视口 resize 自动重新钳制
// ---------------------------------------------------------------------------
{
    const env = createFakeFloatingEnv({
        vw: 1000,
        vh: 800,
        initialStorage: { [FLOATING_POS_STORAGE_KEY]: JSON.stringify({ left: 500, top: 600 }) }
    });
    try {
        const ctrl = createStatusBarController();
        ctrl.mount();
        ctrl.update({ ...baseVm, displayMode: 'floating' });
        ctrl.expand('npcs');
        assert.equal(env.rootEl.classList.contains('eg-sbar-drop-up'), true, 'top > vh*0.55 展开应添加 eg-sbar-drop-up');

        // 视口缩窄到 480x500，resize 后应自动重新钳制坐标
        env.setViewport(480, 500);
        env.dispatchWinEvent('resize');
        const clampedLeft = parseInt(env.rootEl.style.left, 10);
        const clampedTop = parseInt(env.rootEl.style.top, 10);
        assert.ok(clampedLeft <= 480 - 420 - 8, `resize 后 left(${clampedLeft}) 应重新钳制`);
        assert.ok(clampedTop <= 500 - 36 - 8, `resize 后 top(${clampedTop}) 应重新钳制`);

        // 拖回上半屏（top=100）展开应移除 eg-sbar-drop-up
        ctrl.resetFloatingPosition();
        assert.equal(env.rootEl.classList.contains('eg-sbar-drop-up'), false, '上半屏展开应移除 eg-sbar-drop-up');
        ctrl.unmount();
    } finally {
        env.restore();
    }
    console.log('[PASS] 6. 下半屏展开自动加 eg-sbar-drop-up + 视口 resize 重新钳制');
}

// ---------------------------------------------------------------------------
// 7. style.css 存在 .eg-sbar-floating 与 .eg-sbar-drop-up 关键规则
// ---------------------------------------------------------------------------
{
    assert.ok(styleCss.includes('.eg-sbar-floating'), 'style.css 必须包含 .eg-sbar-floating');
    assert.ok(styleCss.includes('position: fixed !important'), '.eg-sbar-floating 必须使用 fixed 定位');
    assert.ok(styleCss.includes('z-index: 2147483000 !important'), '.eg-sbar-floating 必须包含高 z-index');
    assert.ok(styleCss.includes('.eg-sbar-drag-grip'), 'style.css 必须包含 .eg-sbar-drag-grip');
    assert.ok(styleCss.includes('.eg-sbar-float-toggle'), 'style.css 必须包含 .eg-sbar-float-toggle');
    assert.ok(styleCss.includes('.eg-sbar-floating.eg-sbar-drop-up .eg-sbar-drawer'), 'style.css 必须包含向上展开规则');
    assert.ok(styleCss.includes('bottom: calc(100% + 6px)'), 'drop-up 抽屉应设置 bottom: calc(100% + 6px)');
    console.log('[PASS] 7. style.css 存在 .eg-sbar-floating 与 .eg-sbar-drop-up 关键规则');
}

console.log('=== 顶部状态栏自由悬浮窗模式全部 7 组回归断言通过 ===');
