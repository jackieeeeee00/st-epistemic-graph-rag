import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createStatusBarController } from '../status_bar.js';
import { createHaroFab, clampFabCoords, computeSnapState, HARO_FAB_SIZE, HARO_EDGE_MARGIN } from '../haro_fab.js';

function createFakeStatusBarEnv() {
    const docListeners = new Map();
    const rootListeners = new Map();
    let activeElement = null;
    let fakeInputs = [];
    let fakeRelInputs = [];
    let fakeButtons = new Map();

    const makeFakeInput = (attrs = {}, value = '') => {
        const node = {
            tagName: 'INPUT',
            value,
            dataset: { ...attrs },
            getAttribute(name) {
                if (name === 'data-npc-id') return this.dataset.npcId ?? null;
                if (name === 'data-sbar-field') return this.dataset.sbarField ?? null;
                if (name === 'data-sbar-input') return this.dataset.sbarInput ?? null;
                if (name === 'data-sbar-inline-input') return this.dataset.sbarInlineInput ?? null;
                if (name === 'data-sbar-rel-input') return this.dataset.sbarRelInput ?? null;
                if (name === 'data-rel-from') return this.dataset.relFrom ?? null;
                if (name === 'data-rel-to') return this.dataset.relTo ?? null;
                if (name === 'data-initial-value') return this.dataset.initialValue ?? null;
                return null;
            },
            focus() { activeElement = this; }
        };
        return node;
    };

    const makeFakeActionEl = (attrs = {}) => ({
        tagName: 'BUTTON',
        dataset: { ...attrs },
        parentElement: null,
        getAttribute(name) {
            if (name === 'data-sbar-action') return this.dataset.sbarAction ?? null;
            if (name === 'data-action') return this.dataset.action ?? null;
            if (name === 'data-npc-id') return this.dataset.npcId ?? null;
            if (name === 'data-sbar-field') return this.dataset.sbarField ?? null;
            if (name === 'data-rel-from') return this.dataset.relFrom ?? null;
            if (name === 'data-rel-to') return this.dataset.relTo ?? null;
            return null;
        }
    });

    let html = '';
    const rootEl = {
        id: 'eg-status-bar',
        tagName: 'DIV',
        dataset: {},
        hidden: false,
        children: [],
        setAttribute() {},
        removeAttribute() {},
        contains(node) {
            return node === this || fakeInputs.includes(node) || fakeRelInputs.includes(node) || [...fakeButtons.values()].includes(node);
        },
        querySelectorAll(selector) {
            if (selector === 'input[data-sbar-input]') return fakeInputs;
            if (selector === 'input[data-sbar-rel-input]') return fakeRelInputs;
            if (selector === 'input[data-sbar-inline-input]') return fakeInputs.filter(i => i.dataset.sbarInlineInput);
            return [];
        },
        addEventListener(type, fn) {
            if (!rootListeners.has(type)) rootListeners.set(type, new Set());
            rootListeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            rootListeners.get(type)?.delete(fn);
        },
        remove() {},
        get innerHTML() { return html; },
        set innerHTML(val) {
            html = String(val || '');
            fakeInputs = [];
            fakeRelInputs = [];
            fakeButtons = new Map();
            // Parse <input ... data-sbar-input="1" ...>
            const inputRe = /<input\b([^>]*)>/gi;
            let m;
            while ((m = inputRe.exec(html)) !== null) {
                const attrsStr = m[1];
                const getAttr = (k) => {
                    const am = attrsStr.match(new RegExp(`${k}="([^"]*)"`, 'i'));
                    return am ? am[1] : undefined;
                };
                if (getAttr('data-sbar-rel-input')) {
                    const inp = makeFakeInput({
                        sbarRelInput: getAttr('data-sbar-rel-input'),
                        relFrom: getAttr('data-rel-from'),
                        relTo: getAttr('data-rel-to'),
                        initialValue: getAttr('data-initial-value') ?? getAttr('value') ?? ''
                    }, getAttr('value') ?? '');
                    fakeRelInputs.push(inp);
                } else if (getAttr('data-sbar-input') || getAttr('data-sbar-inline-input')) {
                    const inp = makeFakeInput({
                        sbarInput: getAttr('data-sbar-input'),
                        sbarInlineInput: getAttr('data-sbar-inline-input'),
                        npcId: getAttr('data-npc-id'),
                        sbarField: getAttr('data-sbar-field'),
                        initialValue: getAttr('data-initial-value') ?? getAttr('value') ?? ''
                    }, getAttr('value') ?? '');
                    fakeInputs.push(inp);
                }
            }
        }
    };

    const sheld = {
        querySelector: (sel) => (sel === '#eg-status-bar' ? rootEl : null),
        insertBefore: () => {}
    };
    const chat = { parentElement: sheld };

    const origDocument = globalThis.document;
    globalThis.document = {
        get activeElement() { return activeElement; },
        set activeElement(v) { activeElement = v; },
        querySelector(sel) {
            if (sel === '#chat') return chat;
            if (sel === '#sheld') return sheld;
            if (sel === '#eg-status-bar') return rootEl;
            return null;
        },
        getElementById: (id) => (id === 'eg-status-bar' ? rootEl : null),
        createElement: () => rootEl,
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, new Set());
            docListeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            docListeners.get(type)?.delete(fn);
        }
    };

    return {
        rootEl,
        makeFakeActionEl,
        getInputs: () => fakeInputs,
        getRelInputs: () => fakeRelInputs,
        setActiveElement: (el) => { activeElement = el; },
        async dispatchRootClick(actionEl) {
            for (const fn of [...(rootListeners.get('click') || [])]) {
                await fn({ target: actionEl });
            }
        },
        dispatchRootKeydown(ev) {
            for (const fn of [...(rootListeners.get('keydown') || [])]) {
                fn(ev);
            }
        },
        dispatchDocClick(target) {
            for (const fn of [...(docListeners.get('click') || [])]) {
                fn({ target });
            }
        },
        dispatchDocKeydown(ev) {
            for (const fn of [...(docListeners.get('keydown') || [])]) {
                fn(ev);
            }
        },
        restore() {
            globalThis.document = origDocument;
        }
    };
}

const baseVm = {
    enabled: true,
    hasActiveChat: true,
    chatId: 'audit-b3',
    storyTime: '第3天 夜',
    location: '图书馆',
    protagonist: { name: '主角', identity: '学生' },
    npcs: [
        {
            id: 'npc_1',
            name: '爱丽丝',
            location: '图书馆',
            posture: '站立',
            mood: '平静',
            action: '翻书',
            attire: '校服',
            tone: '轻柔',
            note: '无'
        }
    ],
    relations: [
        { from: '__USER__', to: 'npc_1', label: '同学' }
    ]
};

// 1. [P1-15] 零改动点击「💾 保存全部修改」不触发 onSaveOverridesBatch，不锁手改
{
    const env = createFakeStatusBarEnv();
    try {
        let batchCalls = 0;
        let singleCalls = 0;
        const ctrl = createStatusBarController({
            onSaveOverridesBatch: async () => { batchCalls++; return { ok: true }; },
            onSaveOverride: async () => { singleCalls++; return { ok: true }; }
        });
        assert.equal(ctrl.mount(), true);
        ctrl.update(baseVm);
        ctrl.expand('npcs');
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'toggle-edit', npcId: 'npc_1' }));
        assert.equal(ctrl.getUiState().editingNpcId, 'npc_1');
        assert.ok(env.getInputs().length >= 2, '应渲染 7 字段输入框');

        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'save-overrides-batch', npcId: 'npc_1' }));
        assert.equal(batchCalls, 0, '零改动批量保存不得调用 onSaveOverridesBatch');
        assert.equal(singleCalls, 0, '零改动批量保存不得调用 onSaveOverride');
        assert.equal(ctrl.getUiState().editingNpcId, null, '零改动批量保存后应直接退出编辑态');
        ctrl.unmount();
    } finally {
        env.restore();
    }
    console.log('[PASS] 1. [P1-15] 状态栏零改动批量保存不误锁手改');
}

// 2. [P2-17] 输入框持焦时点击外部/按 Esc 传 force=true 收起抽屉，且完整编辑态按 Esc 退出
{
    const env = createFakeStatusBarEnv();
    try {
        const ctrl = createStatusBarController();
        ctrl.mount();
        ctrl.update(baseVm);
        ctrl.expand('npcs');
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'toggle-edit', npcId: 'npc_1' }));
        const inp = env.getInputs()[0];
        env.setActiveElement(inp);

        // 2a. 完整编辑态下输入框持焦按 Esc -> 退出完整编辑态并重绘
        let stopped = false;
        env.dispatchRootKeydown({
            key: 'Escape',
            target: inp,
            preventDefault() {},
            stopPropagation() { stopped = true; }
        });
        assert.equal(stopped, true);
        assert.equal(ctrl.getUiState().editingNpcId, null, '完整编辑态按 Esc 应退出 editingNpcId');
        assert.equal(ctrl.getUiState().expanded, true, '退出编辑态不应直接关闭抽屉');

        // 2b. 再次进入编辑态并让输入框持焦，点击外部应真正收起抽屉
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'toggle-edit', npcId: 'npc_1' }));
        const inp2 = env.getInputs()[0];
        env.setActiveElement(inp2);
        env.dispatchDocClick({ tagName: 'DIV', id: 'outside' });
        assert.equal(ctrl.getUiState().expanded, false, '输入框持焦时点击外部必须传 force=true 收起抽屉');
        assert.equal(env.rootEl.dataset.expanded, 'false', 'DOM dataset.expanded 必须同步更新为 false');

        // 2c. 展开抽屉且输入框持焦时 document Escape 收起抽屉
        ctrl.expand('npcs');
        env.setActiveElement(inp2);
        env.dispatchDocKeydown({ key: 'Escape' });
        assert.equal(ctrl.getUiState().expanded, false, '输入框持焦时 document Esc 必须传 force=true 收起抽屉');
        assert.equal(env.rootEl.dataset.expanded, 'false');
        ctrl.unmount();
    } finally {
        env.restore();
    }
    console.log('[PASS] 2. [P2-17] 输入框持焦时点击外部/Esc 收起抽屉及完整编辑态 Esc 退出');
}

// 3. [P2-18] 7 字段表单改 2 行后单行保存/Enter 不丢另一行；clear-override 保留其余行草稿
{
    const env = createFakeStatusBarEnv();
    try {
        let lastBatchPatch = null;
        let singleSaveCalls = 0;
        const ctrl = createStatusBarController({
            onSaveOverridesBatch: async (npcId, patch) => {
                lastBatchPatch = { npcId, patch };
                return { ok: true };
            },
            onSaveOverride: async () => {
                singleSaveCalls++;
                return { ok: true };
            },
            onClearOverride: async () => ({ ok: true })
        });
        ctrl.mount();
        ctrl.update(baseVm);
        ctrl.expand('npcs');
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'toggle-edit', npcId: 'npc_1' }));

        const inputs = env.getInputs();
        const locInp = inputs.find(i => i.dataset.npcId === 'npc_1' && i.dataset.sbarField === 'location');
        const moodInp = inputs.find(i => i.dataset.npcId === 'npc_1' && i.dataset.sbarField === 'mood');
        assert.ok(locInp && moodInp);
        locInp.value = '钟楼';
        moodInp.value = '警觉';

        // 3a. 点单行 save-override
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'save-override', npcId: 'npc_1', sbarField: 'location' }));
        assert.equal(singleSaveCalls, 0, '多行改动时点单行保存应走批量回调');
        assert.deepEqual(lastBatchPatch, { npcId: 'npc_1', patch: { location: '钟楼', mood: '警觉' } });

        // 3b. 重新打开编辑态改 2 行后按 Enter
        lastBatchPatch = null;
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'toggle-edit', npcId: 'npc_1' }));
        const inputs2 = env.getInputs();
        const locInp2 = inputs2.find(i => i.dataset.npcId === 'npc_1' && i.dataset.sbarField === 'location');
        const moodInp2 = inputs2.find(i => i.dataset.npcId === 'npc_1' && i.dataset.sbarField === 'mood');
        locInp2.value = '天台';
        moodInp2.value = '紧张';
        env.dispatchRootKeydown({
            key: 'Enter',
            target: locInp2,
            preventDefault() {},
            stopPropagation() {}
        });
        await Promise.resolve();
        assert.deepEqual(lastBatchPatch, { npcId: 'npc_1', patch: { location: '天台', mood: '紧张' } });

        // 3c. 重新打开编辑态，改 2 行后点其中一行的 clear-override，另一行草稿应保留
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'toggle-edit', npcId: 'npc_1' }));
        const inputs3 = env.getInputs();
        const locInp3 = inputs3.find(i => i.dataset.npcId === 'npc_1' && i.dataset.sbarField === 'location');
        const moodInp3 = inputs3.find(i => i.dataset.npcId === 'npc_1' && i.dataset.sbarField === 'mood');
        locInp3.value = '礼堂';
        moodInp3.value = '期待';
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'clear-override', npcId: 'npc_1', sbarField: 'location' }));
        assert.equal(ctrl.getUiState().editingNpcId, 'npc_1', '存在其余行未提交草稿时应保持编辑态');
        const moodInpAfter = env.getInputs().find(i => i.dataset.npcId === 'npc_1' && i.dataset.sbarField === 'mood');
        assert.equal(moodInpAfter?.value, '期待', 'clear-override 重绘后必须回填其余行未提交草稿');
        ctrl.unmount();
    } finally {
        env.restore();
    }
    console.log('[PASS] 3. [P2-18] 7 字段表单单行保存/Enter 保留多行改动 & clear-override 保留其余行草稿');
}

// 4. [P2-21] 中文输入法 isComposing / keyCode 229 守卫 & 关系置空保存提示
{
    const env = createFakeStatusBarEnv();
    try {
        let saveCalls = 0;
        const ctrl = createStatusBarController({
            onSaveOverride: async () => { saveCalls++; return { ok: true }; },
            onUpsertRelation: async () => { saveCalls++; return { ok: true }; }
        });
        ctrl.mount();
        ctrl.update(baseVm);
        ctrl.expand('npcs');
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'toggle-edit', npcId: 'npc_1' }));
        const locInp = env.getInputs().find(i => i.dataset.npcId === 'npc_1' && i.dataset.sbarField === 'location');
        locInp.value = '体育馆';

        env.dispatchRootKeydown({ key: 'Enter', isComposing: true, target: locInp, preventDefault() {}, stopPropagation() {} });
        env.dispatchRootKeydown({ key: 'Enter', keyCode: 229, target: locInp, preventDefault() {}, stopPropagation() {} });
        env.dispatchRootKeydown({ key: 'Escape', isComposing: true, target: locInp, preventDefault() {}, stopPropagation() {} });
        await Promise.resolve();
        assert.equal(saveCalls, 0, 'isComposing / keyCode 229 不得触发保存');
        assert.equal(ctrl.getUiState().editingNpcId, 'npc_1', 'isComposing Esc 不得关闭编辑态');

        // 关系行内编辑置空保存提示
        ctrl.expand('relations');
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'start-inline-rel-edit', relFrom: '__USER__', relTo: 'npc_1' }));
        const relInp = env.getRelInputs()[0];
        assert.ok(relInp);
        relInp.value = '   ';
        await env.dispatchRootClick(env.makeFakeActionEl({ sbarAction: 'save-inline-rel', relFrom: '__USER__', relTo: 'npc_1' }));
        assert.equal(ctrl.getUiState().errorMessage, '关系说明不能为空');
        assert.ok(env.rootEl.innerHTML.includes('eg-sbar-error'), '应渲染 .eg-sbar-error 错误提示条');
        ctrl.unmount();
    } finally {
        env.restore();
    }
    console.log('[PASS] 4. [P2-21] isComposing/229 守卫与关系置空错误提示');
}

// 5. [P2-23] haro_fab.js 触屏 pointerenter 不卡死 hovered & 安全区边距
{
    const listeners = new Map();
    const removed = [];
    const fakeButton = {
        id: '',
        type: '',
        className: '',
        style: {},
        dataset: {},
        hidden: false,
        title: '',
        innerHTML: '',
        isConnected: true,
        setAttribute() {},
        setPointerCapture() {},
        releasePointerCapture() {},
        matches: () => false,
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            removed.push(type);
            listeners.get(type)?.delete(fn);
        },
        remove() { this.isConnected = false; },
        dispatch(type, ev = {}) {
            for (const fn of [...(listeners.get(type) || [])]) fn(ev);
        }
    };
    const origDocument = globalThis.document;
    const origWindow = globalThis.window;
    const origLocalStorage = globalThis.localStorage;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let scheduledFn = null;
    globalThis.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    globalThis.clearTimeout = () => { scheduledFn = null; };
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.window = { innerWidth: 390, innerHeight: 844, addEventListener() {}, removeEventListener() {} };
    globalThis.document = {
        body: { appendChild() {} },
        documentElement: { clientWidth: 390, clientHeight: 844 },
        getElementById: () => null,
        createElement: () => fakeButton
    };

    try {
        const fab = createHaroFab({ onToggle: () => {}, idleDelayMs: 100 });
        assert.equal(fab.mount(), true);
        assert.ok(listeners.has('pointerenter') && listeners.has('pointerleave'), '应改用 pointerenter/pointerleave');
        assert.ok(!listeners.has('mouseenter'), '不应再绑定 mouseenter');

        // 触屏触发 pointerenter + focus（非 :focus-visible）
        fakeButton.dispatch('pointerenter', { pointerType: 'touch' });
        fakeButton.dispatch('focus', {});
        assert.equal(fakeButton.dataset.ears, 'closed', '触屏 pointerenter/focus 不得将 hovered 卡在 true');

        // 触发闲置回调，应正常贴边半藏
        assert.equal(typeof scheduledFn, 'function', '应调度闲置半藏定时器');
        scheduledFn();
        assert.notEqual(fakeButton.dataset.docked, 'none', '触屏点击后闲置必须正常进入半藏态');

        // 鼠标 pointerenter 仍正常张耳唤醒，pointerleave 恢复
        fakeButton.dispatch('pointerenter', { pointerType: 'mouse' });
        assert.equal(fakeButton.dataset.ears, 'open');
        assert.equal(fakeButton.dataset.docked, 'none');
        fakeButton.dispatch('pointerleave', { pointerType: 'mouse' });

        // 安全区 insets 钳制验证
        const clampedWithInsets = clampFabCoords(0, 0, 390, 844, HARO_FAB_SIZE, HARO_EDGE_MARGIN, { top: 44, left: 12, right: 12, bottom: 34 });
        assert.deepEqual(clampedWithInsets, { left: HARO_EDGE_MARGIN + 12, top: HARO_EDGE_MARGIN + 44 });
        const snapRight = computeSnapState(390, 844, 390, 844, HARO_FAB_SIZE, HARO_EDGE_MARGIN, { top: 44, left: 12, right: 12, bottom: 34 });
        assert.equal(snapRight.left, 390 - HARO_FAB_SIZE - HARO_EDGE_MARGIN - 12);
        assert.equal(snapRight.top, 844 - HARO_FAB_SIZE - HARO_EDGE_MARGIN - 34);

        fab.unmount();
        assert.ok(removed.includes('pointerenter') && removed.includes('pointerleave'), 'unmount 必须成对移除 pointerenter/pointerleave');
    } finally {
        globalThis.document = origDocument;
        globalThis.window = origWindow;
        globalThis.localStorage = origLocalStorage;
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
    }
    console.log('[PASS] 5. [P2-23] haro_fab.js 触屏防 hovered 卡死与安全区边距');
}

// 6. [P1-17 / P2-22 / P3-10] style.css 移动端视口定位、不透明底色、containing block 与 .eg-sbar-error
{
    const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
    assert.match(css, /\.eg-panel-modal\s*\{[^}]*position:\s*relative\s*;/s, '.eg-panel-modal 必须显式声明 position: relative');
    assert.match(css, /--eg-vv-top/, 'style.css 移动端弹窗必须使用 --eg-vv-top 锚定可视视口');
    assert.match(css, /background-color:\s*#14161e/, 'style.css 移动端禁用 backdrop-filter 时必须提供深色高不透明底');
    assert.match(css, /background-color:\s*#f7f8fb/, 'style.css 移动端亮色主题必须提供浅色高不透明底');
    assert.match(css, /\.eg-sbar-error\s*\{/, 'style.css 必须定义 .eg-sbar-error 样式');
    console.log('[PASS] 6. [P1-17/P2-22/P3-10] style.css 移动端定位、不透明底与错误条样式');
}

console.log('=== Batch 3 StatusBar / HaroFab / CSS 全部回归断言通过 ===');
