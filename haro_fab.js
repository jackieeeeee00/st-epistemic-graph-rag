import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from './haro_assets.js';

export const HARO_FAB_SIZE = 52;
export const HARO_EDGE_MARGIN = 10;
export const HARO_DRAG_THRESHOLD = 5;
export const HARO_DEFAULT_BOTTOM = 162;

function normalizeInsets(insets) {
    return {
        top: Math.max(0, Number(insets?.top) || 0),
        right: Math.max(0, Number(insets?.right) || 0),
        bottom: Math.max(0, Number(insets?.bottom) || 0),
        left: Math.max(0, Number(insets?.left) || 0)
    };
}

/**
 * 将悬浮球左上角坐标钳制在当前视口安全范围内。
 */
export function clampFabCoords(x, y, vw, vh, size = HARO_FAB_SIZE, margin = HARO_EDGE_MARGIN, insets = null) {
    const safeInsets = normalizeInsets(insets);
    const safeVw = Math.max(size + margin * 2 + safeInsets.left + safeInsets.right, Number(vw) || 1280);
    const safeVh = Math.max(size + margin * 2 + safeInsets.top + safeInsets.bottom, Number(vh) || 800);
    const minX = margin + safeInsets.left;
    const minY = margin + safeInsets.top;
    const maxX = Math.max(minX, safeVw - size - margin - safeInsets.right);
    const maxY = Math.max(minY, safeVh - size - margin - safeInsets.bottom);
    const nx = Number.isFinite(Number(x)) ? Math.round(Number(x)) : maxX;
    const ny = Number.isFinite(Number(y)) ? Math.round(Number(y)) : maxY;
    return {
        left: Math.min(maxX, Math.max(minX, nx)),
        top: Math.min(maxY, Math.max(minY, ny))
    };
}

/**
 * 根据球心位置判定吸附左/右边缘，并计算钳制后的坐标与相对高度比例 topRatio。
 */
export function computeSnapState(x, y, vw, vh, size = HARO_FAB_SIZE, margin = HARO_EDGE_MARGIN, insets = null) {
    const safeInsets = normalizeInsets(insets);
    const safeVw = Math.max(size + margin * 2 + safeInsets.left + safeInsets.right, Number(vw) || 1280);
    const safeVh = Math.max(size + margin * 2 + safeInsets.top + safeInsets.bottom, Number(vh) || 800);
    const clamped = clampFabCoords(x, y, safeVw, safeVh, size, margin, safeInsets);
    const minX = margin + safeInsets.left;
    const minY = margin + safeInsets.top;
    const maxX = Math.max(minX, safeVw - size - margin - safeInsets.right);
    const maxY = Math.max(minY, safeVh - size - margin - safeInsets.bottom);
    const side = (clamped.left + size / 2) < (safeVw / 2) ? 'left' : 'right';
    const left = side === 'left' ? minX : maxX;
    const usableH = Math.max(1, maxY - minY);
    const topRatio = Math.min(1, Math.max(0, (clamped.top - minY) / usableH));
    return { side, left, top: clamped.top, topRatio };
}

/**
 * 根据持久化的 { side, topRatio } 还原当前视口下的贴边坐标（默认右下角避让 bottom: 162）。
 */
export function resolveCoordsFromDockState(dockState, vw, vh, size = HARO_FAB_SIZE, margin = HARO_EDGE_MARGIN, insets = null) {
    const safeInsets = normalizeInsets(insets);
    const safeVw = Math.max(size + margin * 2 + safeInsets.left + safeInsets.right, Number(vw) || 1280);
    const safeVh = Math.max(size + margin * 2 + safeInsets.top + safeInsets.bottom, Number(vh) || 800);
    const minX = margin + safeInsets.left;
    const minY = margin + safeInsets.top;
    const maxX = Math.max(minX, safeVw - size - margin - safeInsets.right);
    const maxY = Math.max(minY, safeVh - size - margin - safeInsets.bottom);
    const side = dockState?.side === 'left' ? 'left' : 'right';
    const left = side === 'left' ? minX : maxX;

    let top;
    if (dockState && Number.isFinite(Number(dockState.topRatio))) {
        const ratio = Math.min(1, Math.max(0, Number(dockState.topRatio)));
        const usableH = Math.max(1, maxY - minY);
        top = Math.round(minY + ratio * usableH);
    } else {
        top = safeVh - size - HARO_DEFAULT_BOTTOM - safeInsets.bottom;
    }

    const clamped = clampFabCoords(left, top, safeVw, safeVh, size, margin, safeInsets);
    return { side, left: clamped.left, top: clamped.top };
}

/**
 * 计算哈罗悬浮球的视觉状态：运行态徽点/光晕、张耳/闭耳动画、贴边半藏吸附。
 */
export function resolveHaroVisualState({
    enabled = true,
    running = false,
    panelOpen = false,
    hovered = false,
    dragging = false,
    idleDocked = false,
    side = 'right'
} = {}) {
    const state = !enabled ? 'off' : (running ? 'running' : 'on');
    const activeWake = Boolean(panelOpen || running || hovered || dragging);
    const ears = (panelOpen || running || hovered) ? 'open' : 'closed';
    const docked = (!activeWake && idleDocked) ? (side === 'left' ? 'left' : 'right') : 'none';
    return { state, ears, docked };
}

/**
 * 创建可拖拽、松手贴边吸附、闲置半藏的哈罗悬浮球控制器。
 */
export function createHaroFab({
    onToggle,
    getVisualInput,
    storageKey = 'eg_haro_dock_v1',
    idleDelayMs = 2500
} = {}) {
    let button = null;
    let visible = true;
    let hovered = false;
    let dragging = false;
    let idleDocked = false;
    let idleTimer = null;
    let dockState = readDockState();
    let currentLeft = 0;
    let currentTop = 0;
    let dragInfo = null;
    let lastInput = { enabled: true, running: false, panelOpen: false };
    let lastTooltip = '哈罗记忆库（点击开关 / 拖拽贴边吸附）';
    let lastPointerToggleAt = 0;
    let lastDragEndAt = 0;

    function readDockState() {
        try {
            if (typeof localStorage === 'undefined') return null;
            const parsed = JSON.parse(localStorage.getItem(storageKey) || 'null');
            if (parsed && typeof parsed === 'object') return parsed;
        } catch { /* ignore */ }
        return null;
    }

    function saveDockState(next) {
        dockState = next;
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(storageKey, JSON.stringify({
                    side: next.side,
                    topRatio: Number(next.topRatio.toFixed(4))
                }));
            }
        } catch { /* ignore */ }
    }

    function readSafeAreaInsets() {
        try {
            if (typeof window === 'undefined' || typeof getComputedStyle !== 'function' || !document?.documentElement) {
                return null;
            }
            const cs = getComputedStyle(document.documentElement);
            const parseInset = (prop) => Math.max(0, parseFloat(cs.getPropertyValue(prop)) || 0);
            return {
                top: parseInset('--safe-top') || parseInset('--eg-safe-top'),
                right: parseInset('--safe-right') || parseInset('--eg-safe-right'),
                bottom: parseInset('--safe-bottom') || parseInset('--eg-safe-bottom'),
                left: parseInset('--safe-left') || parseInset('--eg-safe-left')
            };
        } catch {
            return null;
        }
    }

    function viewportSize() {
        if (typeof window === 'undefined') return { vw: 1280, vh: 800 };
        return {
            vw: Number(window.innerWidth || document.documentElement?.clientWidth || 1280),
            vh: Number(window.innerHeight || document.documentElement?.clientHeight || 800)
        };
    }

    function applyPosition(left, top) {
        currentLeft = left;
        currentTop = top;
        if (!button) return;
        button.style.left = `${left}px`;
        button.style.top = `${top}px`;
    }

    function clearIdleTimer() {
        if (idleTimer !== null && typeof clearTimeout === 'function') {
            clearTimeout(idleTimer);
            idleTimer = null;
        }
    }

    function scheduleIdleDock() {
        clearIdleTimer();
        if (!button || !visible) return;
        const input = typeof getVisualInput === 'function' ? { ...lastInput, ...getVisualInput() } : lastInput;
        if (input.panelOpen || input.running || hovered || dragging) {
            if (idleDocked) {
                idleDocked = false;
                applyVisualState(input);
            }
            return;
        }
        if (typeof setTimeout === 'function') {
            idleTimer = setTimeout(() => {
                idleTimer = null;
                const latest = typeof getVisualInput === 'function' ? { ...lastInput, ...getVisualInput() } : lastInput;
                if (!latest.panelOpen && !latest.running && !hovered && !dragging) {
                    idleDocked = true;
                    applyVisualState(latest);
                }
            }, idleDelayMs);
        }
    }

    function applyVisualState(input = lastInput) {
        if (!button) return;
        const side = dockState?.side === 'left' ? 'left' : 'right';
        const vis = resolveHaroVisualState({
            enabled: input.enabled !== false,
            running: Boolean(input.running),
            panelOpen: Boolean(input.panelOpen),
            hovered,
            dragging,
            idleDocked,
            side
        });
        button.dataset.state = vis.state;
        button.dataset.ears = vis.ears;
        button.dataset.docked = vis.docked;
        button.dataset.dragging = dragging ? 'true' : 'false';
        button.hidden = !visible;
        if (lastTooltip) button.title = lastTooltip;
    }

    function wakeAndSync(input = lastInput) {
        idleDocked = false;
        applyVisualState(input);
        scheduleIdleDock();
    }

    function onResize() {
        if (!button) return;
        const { vw, vh } = viewportSize();
        const resolved = resolveCoordsFromDockState(dockState, vw, vh, HARO_FAB_SIZE, HARO_EDGE_MARGIN, readSafeAreaInsets());
        applyPosition(resolved.left, resolved.top);
        applyVisualState();
    }

    function onPointerDown(ev) {
        if (!button) return;
        if (ev.pointerType === 'mouse' && ev.button !== 0) return;
        dragInfo = {
            pointerId: ev.pointerId,
            sx: ev.clientX,
            sy: ev.clientY,
            ox: currentLeft,
            oy: currentTop,
            moved: false
        };
        idleDocked = false;
        clearIdleTimer();
        try { button.setPointerCapture?.(ev.pointerId); } catch { /* ignore */ }
    }

    function onPointerMove(ev) {
        if (!dragInfo || ev.pointerId !== dragInfo.pointerId) return;
        const dx = ev.clientX - dragInfo.sx;
        const dy = ev.clientY - dragInfo.sy;
        if (!dragInfo.moved && Math.hypot(dx, dy) <= HARO_DRAG_THRESHOLD) return;
        dragInfo.moved = true;
        dragging = true;
        if (ev.cancelable) ev.preventDefault();
        const { vw, vh } = viewportSize();
        const clamped = clampFabCoords(dragInfo.ox + dx, dragInfo.oy + dy, vw, vh, HARO_FAB_SIZE, HARO_EDGE_MARGIN, readSafeAreaInsets());
        applyPosition(clamped.left, clamped.top);
        applyVisualState();
    }

    function onPointerUp(ev) {
        if (!dragInfo || ev.pointerId !== dragInfo.pointerId) return;
        const wasMoved = dragInfo.moved;
        try { button?.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
        dragInfo = null;
        dragging = false;

        if (wasMoved) {
            lastDragEndAt = Date.now();
            const { vw, vh } = viewportSize();
            const snapped = computeSnapState(currentLeft, currentTop, vw, vh, HARO_FAB_SIZE, HARO_EDGE_MARGIN, readSafeAreaInsets());
            applyPosition(snapped.left, snapped.top);
            saveDockState({ side: snapped.side, topRatio: snapped.topRatio });
            wakeAndSync();
            return;
        }

        lastPointerToggleAt = Date.now();
        wakeAndSync();
        onToggle?.();
    }

    function onPointerCancel(ev) {
        if (!dragInfo || ev.pointerId !== dragInfo.pointerId) return;
        try { button?.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
        dragInfo = null;
        dragging = false;
        const { vw, vh } = viewportSize();
        const restored = resolveCoordsFromDockState(dockState, vw, vh, HARO_FAB_SIZE, HARO_EDGE_MARGIN, readSafeAreaInsets());
        applyPosition(restored.left, restored.top);
        wakeAndSync();
    }

    function onClick(ev) {
        const now = Date.now();
        if (now - lastPointerToggleAt < 400 || now - lastDragEndAt < 400) {
            return;
        }
        wakeAndSync();
        onToggle?.();
    }

    function onKeyDown(ev) {
        if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            wakeAndSync();
            onToggle?.();
        }
    }

    function onPointerEnter(ev) {
        if (ev?.pointerType !== 'mouse') return;
        hovered = true;
        wakeAndSync();
    }

    function onPointerLeave(ev) {
        if (ev?.pointerType && ev.pointerType !== 'mouse') return;
        hovered = false;
        scheduleIdleDock();
        applyVisualState();
    }

    function onFocus() {
        if (button?.matches?.(':focus-visible')) {
            hovered = true;
            wakeAndSync();
        }
    }

    function onBlur() {
        hovered = false;
        scheduleIdleDock();
        applyVisualState();
    }

    function mount() {
        if (typeof document === 'undefined' || !document.body) return false;
        if (button && button.isConnected) return true;
        const existing = document.getElementById('eg-haro-fab');
        if (existing) existing.remove();

        button = document.createElement('button');
        button.id = 'eg-haro-fab';
        button.type = 'button';
        button.className = 'eg-haro-fab';
        button.setAttribute('aria-label', '打开哈罗记忆库');
        button.innerHTML =
            `<img class="eg-haro-img eg-haro-closed" alt="" src="${HARO_CLOSED_DATA_URL}">` +
            `<img class="eg-haro-img eg-haro-open" alt="" src="${HARO_OPEN_DATA_URL}">` +
            `<span class="eg-haro-badge" aria-hidden="true"></span>`;

        const { vw, vh } = viewportSize();
        const initial = resolveCoordsFromDockState(dockState, vw, vh, HARO_FAB_SIZE, HARO_EDGE_MARGIN, readSafeAreaInsets());
        applyPosition(initial.left, initial.top);

        button.addEventListener('pointerdown', onPointerDown);
        button.addEventListener('pointermove', onPointerMove);
        button.addEventListener('pointerup', onPointerUp);
        button.addEventListener('pointercancel', onPointerCancel);
        button.addEventListener('click', onClick);
        button.addEventListener('keydown', onKeyDown);
        button.addEventListener('pointerenter', onPointerEnter);
        button.addEventListener('pointerleave', onPointerLeave);
        button.addEventListener('focus', onFocus);
        button.addEventListener('blur', onBlur);
        window?.addEventListener?.('resize', onResize);

        document.body.appendChild(button);
        wakeAndSync();
        return true;
    }

    function unmount() {
        clearIdleTimer();
        if (button) {
            button.removeEventListener('pointerdown', onPointerDown);
            button.removeEventListener('pointermove', onPointerMove);
            button.removeEventListener('pointerup', onPointerUp);
            button.removeEventListener('pointercancel', onPointerCancel);
            button.removeEventListener('click', onClick);
            button.removeEventListener('keydown', onKeyDown);
            button.removeEventListener('pointerenter', onPointerEnter);
            button.removeEventListener('pointerleave', onPointerLeave);
            button.removeEventListener('focus', onFocus);
            button.removeEventListener('blur', onBlur);
            button.remove();
            button = null;
        }
        if (typeof window !== 'undefined') {
            window.removeEventListener('resize', onResize);
        }
    }

    function setVisible(nextVisible) {
        const next = Boolean(nextVisible);
        if (next === visible) return;
        visible = next;
        if (!visible) clearIdleTimer();
        if (button) {
            button.hidden = !visible;
            if (visible) wakeAndSync();
        }
    }

    function sync(input = {}, tooltip = '') {
        lastInput = { ...lastInput, ...input };
        if (tooltip) lastTooltip = tooltip;
        if (!button) return;
        if (lastInput.panelOpen || lastInput.running) {
            idleDocked = false;
            clearIdleTimer();
        }
        applyVisualState(lastInput);
        scheduleIdleDock();
    }

    return { mount, unmount, setVisible, sync };
}
