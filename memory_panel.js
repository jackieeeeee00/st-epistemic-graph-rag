import { Popup, POPUP_TYPE } from '../../../popup.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from './haro_assets.js';

const MENU_ID = 'eg-memory-wand-entry';
const ROOT_ID = 'eg-memory-panel';
const VALID_TABS = new Set(['memories', 'relations', 'backfill', 'settings']);
const REL_PAGE_SIZE = 30;
const STORAGE_KEY_STATUS_COLLAPSED = 'epistemic_graph_panel_status_collapsed';
const STORAGE_KEY_REL_COLLAPSED = 'epistemic_graph_panel_rel_collapsed';
const STORAGE_KEY_ALL_STATUS_COLLAPSED = 'epistemic_graph_panel_all_status_collapsed';
const PANEL_STATUS_FIELDS = [
    { key: 'location', label: '地点', placeholder: '当前所在地点…', maxLength: 60 },
    { key: 'state', label: '状态', placeholder: '当前动作或状态…', maxLength: 60 },
    { key: 'mood', label: '情绪', placeholder: '当前情绪或态度…', maxLength: 60 },
    { key: 'outfit', label: '衣着', placeholder: '当前穿着打扮…', maxLength: 60 },
    { key: 'goal', label: '目标', placeholder: '当前意图或目标…', maxLength: 60 },
    { key: 'items', label: '持有物品', placeholder: '如：青铜钥匙、旧信封', maxLength: 120, wide: true },
    { key: 'personality', label: '人物性格', placeholder: '如：冷静克制、嘴硬心软', maxLength: 120, wide: true }
];

let actions = null;
let popup = null;
let apiDirty = { summary: false, vector: false };
let pendingMetaSave = null;
let activeTab = 'memories';
let lastPanelChatId = '';
let selectedNpcId = '';
let seedPreview = null;
let mergeDraft = null;
let mergePreview = null;
let mergePreviewSeq = 0;
const FACT_PAGE_SIZE = 40;
const CORE_PAGE_SIZE = 30;
let memorySearchQuery = '';
let memoryFilter = 'all';
let factRenderLimit = FACT_PAGE_SIZE;
let coreRenderLimit = CORE_PAGE_SIZE;
let lastFeedFilterKey = '';
let editingFactId = '';
let editingFactDraft = null;
const expandedEpisodeIds = new Set();
let clearConfirmArmed = false;
let clearConfirmTimer = null;
let noticeTimer = null;
let panelBatchEditingNpcId = '';
let panelInlineStatus = null;
let renamingNpcId = '';
let relScope = 'present';
let relFocusNpcId = '';
let relSearchQuery = '';
let relRenderLimit = REL_PAGE_SIZE;
let relAddOpen = false;
let relEditingKey = '';
let relReverseAddingKey = '';
let shujukuDraft = {
    source: '',
    rawJson: '',
    isolationKey: undefined,
    preview: null,
    selectedKeys: new Set(),
    mode: 'direct',
    knowerMode: 'mentioned',
    presenceMode: 'auto_latest',
    createEpisodes: true,
    running: false,
    progressText: '',
    resultText: '',
    resultError: false
};
let baibaiDraft = {
    conflictMode: 'skip_covered',
    includeVars: false,
    preview: null,
    running: false,
    resultText: '',
    resultError: false
};

const SHUJUKU_CATEGORY_LABELS = {
    global: '全局/时间地点',
    protagonist: '主角档案',
    skills: '技能/功法',
    inventory: '背包/物品',
    npcs: '人物/关系',
    chronicle: '事件纪要',
    quests: '任务/委托',
    other: '其他/自定义'
};

function formatShujukuSourceLabel(preview) {
    if (!preview) return '';
    if (preview.source === 'online') return '实时 API';
    if (preview.source === 'chat') {
        const floor = Number(preview.snapshotFloor);
        return Number.isFinite(floor) && floor >= 0 ? `聊天离线快照·第 ${floor} 楼` : '聊天离线快照';
    }
    return 'JSON 文件';
}

function updateShujukuSourceBadge(panel) {
    if (!panel) return;
    const badge = panel.querySelector?.('[data-wb="shujukuSourceBadge"]');
    if (!badge) return;
    const detected = actions?.detectShujukuSources?.() || {};
    const online = Boolean(detected.onlineAvailable);
    badge.textContent = online ? '🟢 检测到在线 API' : '支持 JSON / 离线快照';
    badge.classList?.toggle?.('eg-badge-ep', online);
    badge.classList?.toggle?.('eg-badge-mono', !online);
}

function renderShujukuPreview(panel) {
    if (!panel) return;
    const box = panel.querySelector?.('[data-wb="shujukuPreviewBox"]');
    const resultBox = panel.querySelector?.('[data-wb="shujukuResultBox"]');
    const progressEl = panel.querySelector?.('[data-wb="shujukuProgress"]');

    if (resultBox) {
        if (shujukuDraft.resultText) {
            resultBox.hidden = false;
            resultBox.textContent = shujukuDraft.resultText;
            resultBox.classList?.toggle?.('is-error', Boolean(shujukuDraft.resultError));
        } else {
            resultBox.hidden = true;
            resultBox.textContent = '';
            resultBox.classList?.remove?.('is-error');
        }
    }

    if (progressEl) {
        if (shujukuDraft.running || shujukuDraft.progressText) {
            progressEl.hidden = false;
            progressEl.textContent = shujukuDraft.progressText || '正在导入…';
        } else {
            progressEl.hidden = true;
            progressEl.textContent = '';
        }
    }

    if (!box) return;
    const preview = shujukuDraft.preview;
    if (!preview) {
        box.hidden = true;
        return;
    }
    box.hidden = false;

    const summaryEl = box.querySelector?.('[data-wb="shujukuSummary"]');
    if (summaryEl) {
        const gp = preview.globalPreview || {};
        const pp = preview.protagonistPreview || {};
        const timeLoc = [gp.storyTime, gp.location].filter(Boolean).join(' · ') || '未识别时间/地点';
        const protagLabel = pp.name ? `${pp.name}（技能 ${pp.abilitiesCount || 0} / 物品 ${pp.itemsCount || 0}）` : '未识别主角';
        const npcCount = Array.isArray(preview.npcsPreview) ? preview.npcsPreview.length : 0;
        const chronicleCount = Number(preview.chronicleCount) || 0;
        const questCount = Number(preview.questCount) || 0;
        summaryEl.innerHTML = [
            `<span class="eg-badge eg-badge-ep">来源：${escapeHtml(formatShujukuSourceLabel(preview))}</span>`,
            `<span class="eg-badge eg-badge-mono">时间/地点：${escapeHtml(timeLoc)}</span>`,
            `<span class="eg-badge eg-badge-mono">主角：${escapeHtml(protagLabel)}</span>`,
            `<span class="eg-badge eg-badge-mono">角色 ${npcCount}</span>`,
            `<span class="eg-badge eg-badge-mono">纪要 ${chronicleCount}</span>`,
            `<span class="eg-badge eg-badge-mono">任务 ${questCount}</span>`
        ].join('');
    }

    const isoWrap = box.querySelector?.('[data-wb="shujukuIsolationWrap"]');
    const isoSelect = box.querySelector?.('[data-wb="shujukuIsolationSelect"]');
    const isoKeys = Array.isArray(preview.availableIsolationKeys) ? preview.availableIsolationKeys : [];
    if (isoWrap && isoSelect) {
        if (isoKeys.length > 1) {
            isoWrap.hidden = false;
            const currentIso = shujukuDraft.isolationKey !== undefined
                ? shujukuDraft.isolationKey
                : (preview.selectedIsolationKey ?? preview.isolationKey ?? isoKeys[0]);
            isoSelect.innerHTML = isoKeys.map(k => `<option value="${escapeHtml(k)}" ${k === currentIso ? 'selected' : ''}>${escapeHtml(k)}</option>`).join('');
            isoSelect.value = currentIso;
        } else {
            isoWrap.hidden = true;
            isoSelect.innerHTML = '';
        }
    }

    const warnEl = box.querySelector?.('[data-wb="shujukuWarnings"]');
    if (warnEl) {
        const warns = Array.isArray(preview.warnings) ? preview.warnings.filter(Boolean) : [];
        if (warns.length > 0) {
            warnEl.hidden = false;
            warnEl.textContent = `⚠ ${warns.join('；')}`;
        } else {
            warnEl.hidden = true;
            warnEl.textContent = '';
        }
    }

    const sheetListEl = box.querySelector?.('[data-wb="shujukuSheetList"]');
    if (sheetListEl) {
        const sheets = Array.isArray(preview.sheets) ? preview.sheets : [];
        sheetListEl.innerHTML = sheets.map(sheet => {
            const key = String(sheet.key || '');
            const checked = shujukuDraft.selectedKeys.has(key);
            const catLabel = SHUJUKU_CATEGORY_LABELS[sheet.category] || sheet.category || '其他';
            return `
            <div class="eg-shujuku-sheet-item">
              <label>
                <input type="checkbox" data-wb="shujukuSheetCheck" data-sheet-key="${escapeHtml(key)}" ${checked ? 'checked' : ''}>
                <span>${escapeHtml(sheet.name || key)}</span>
              </label>
              <span class="eg-shujuku-sheet-meta">
                <span class="eg-badge eg-badge-mono">${escapeHtml(catLabel)}</span>
                <span>${Number(sheet.rowCount) || 0} 行</span>
              </span>
            </div>`;
        }).join('');
    }

    const modeSelect = box.querySelector?.('[data-wb="shujukuModeSelect"]');
    if (modeSelect) modeSelect.value = shujukuDraft.mode;
    const knowerWrap = box.querySelector?.('[data-wb="shujukuKnowerWrap"]');
    if (knowerWrap) knowerWrap.hidden = shujukuDraft.mode !== 'direct';
    const aiOptsWrap = box.querySelector?.('[data-wb="shujukuAiOptsWrap"]');
    if (aiOptsWrap) aiOptsWrap.hidden = shujukuDraft.mode !== 'ai';
    const createEpCheck = box.querySelector?.('[data-wb="shujukuCreateEpisodes"]');
    if (createEpCheck) createEpCheck.checked = Boolean(shujukuDraft.createEpisodes);
    const knowerSelect = box.querySelector?.('[data-wb="shujukuKnowerMode"]');
    if (knowerSelect) knowerSelect.value = shujukuDraft.knowerMode;
    const presenceSelect = box.querySelector?.('[data-wb="shujukuPresenceMode"]');
    if (presenceSelect) presenceSelect.value = shujukuDraft.presenceMode || 'auto_latest';

    const runBtn = box.querySelector?.('[data-action="shujukuRunImport"]');
    if (runBtn) {
        runBtn.disabled = shujukuDraft.running || shujukuDraft.selectedKeys.size === 0;
        runBtn.textContent = shujukuDraft.running ? '正在导入…' : '确认导入到哈罗';
    }
    const closeBtn = box.querySelector?.('[data-action="shujukuClosePreview"]');
    if (closeBtn) closeBtn.disabled = shujukuDraft.running;
}

function loadShujukuPreviewIntoPanel({ source, rawJson = '', isolationKey = undefined } = {}) {
    const panel = root();
    if (!actions?.previewShujukuImport) {
        setNotice('当前版本暂不支持龙血数据库导入', 'error', 0);
        return false;
    }
    const res = actions.previewShujukuImport({
        source,
        rawJson,
        ...(isolationKey !== undefined ? { isolationKey } : {})
    });
    if (!res?.ok) {
        shujukuDraft.preview = null;
        shujukuDraft.resultText = res?.error || '未检测到可导入的龙血数据库内容';
        shujukuDraft.resultError = true;
        renderShujukuPreview(panel);
        setNotice(shujukuDraft.resultText, 'error', 0);
        return false;
    }
    shujukuDraft.source = source;
    shujukuDraft.rawJson = rawJson;
    if (isolationKey !== undefined) {
        shujukuDraft.isolationKey = String(isolationKey);
    } else if (typeof res.selectedIsolationKey === 'string') {
        shujukuDraft.isolationKey = res.selectedIsolationKey;
    } else {
        shujukuDraft.isolationKey = undefined;
    }
    shujukuDraft.preview = res;
    shujukuDraft.selectedKeys = new Set((res.sheets || []).map(s => String(s.key)));
    shujukuDraft.presenceMode = 'auto_latest';
    shujukuDraft.createEpisodes = true;
    shujukuDraft.progressText = '';
    shujukuDraft.resultText = '';
    shujukuDraft.resultError = false;
    renderShujukuPreview(panel);
    return true;
}

function resetShujukuDraft() {
    shujukuDraft = {
        source: '',
        rawJson: '',
        isolationKey: undefined,
        preview: null,
        selectedKeys: new Set(),
        mode: 'direct',
        knowerMode: 'mentioned',
        presenceMode: 'auto_latest',
        createEpisodes: true,
        running: false,
        progressText: '',
        resultText: '',
        resultError: false
    };
}

function resetBaiBaiDraft() {
    baibaiDraft = {
        conflictMode: 'skip_covered',
        includeVars: false,
        preview: null,
        running: false,
        resultText: '',
        resultError: false
    };
}

function formatBaiBaiSourceBadge(detected) {
    const total = Number(detected?.totalLeaves) || 0;
    if (total > 0 && detected?.sourceMode === 'api') {
        return { text: `🟢 STBaiBaiBook API · ${total} 叶子`, active: true };
    }
    if (total > 0 && detected?.sourceMode === 'chat_extra') {
        return { text: `📦 消息缓存 · ${total} 叶子`, active: true };
    }
    return { text: '当前聊天未检测到柏宝书叶子', active: false };
}

function updateBaiBaiSourceBadge(panel) {
    if (!panel) return;
    const badge = panel.querySelector?.('[data-wb="baibaiSourceBadge"]');
    if (!badge) return;
    const detected = actions?.detectBaiBaiImport?.() || {};
    const info = formatBaiBaiSourceBadge(detected);
    badge.textContent = info.text;
    badge.classList?.toggle?.('eg-badge-ep', info.active);
    badge.classList?.toggle?.('eg-badge-mono', !info.active);
}

function readBaiBaiOptionsFromPanel(panel) {
    const radios = panel?.querySelectorAll?.('[name="eg-baibai-conflict"]') || [];
    const checkedRadio = [...radios].find(r => r.checked);
    const conflictMode = checkedRadio?.value || baibaiDraft.conflictMode || 'skip_covered';
    const varsEl = panel?.querySelector?.('#eg_baibai_include_vars');
    const includeVars = varsEl ? Boolean(varsEl.checked) : Boolean(baibaiDraft.includeVars);
    return { conflictMode, includeVars };
}

function renderBaiBaiPreview(panel) {
    if (!panel) return;
    const previewBox = panel.querySelector?.('[data-wb="baibaiPreviewBox"]');
    const resultBox = panel.querySelector?.('[data-wb="baibaiResultBox"]');
    const previewBtn = panel.querySelector?.('[data-action="previewBaiBaiImport"]');
    const runBtn = panel.querySelector?.('[data-action="runBaiBaiImport"]');

    const radios = panel.querySelectorAll?.('[name="eg-baibai-conflict"]') || [];
    for (const r of radios) {
        r.checked = r.value === baibaiDraft.conflictMode;
    }
    const varsEl = panel.querySelector?.('#eg_baibai_include_vars');
    if (varsEl) varsEl.checked = Boolean(baibaiDraft.includeVars);

    if (previewBtn) {
        previewBtn.disabled = baibaiDraft.running;
    }
    if (runBtn) {
        runBtn.disabled = baibaiDraft.running;
        runBtn.textContent = baibaiDraft.running ? '导入中…' : '确认导入当前聊天';
    }

    if (resultBox) {
        if (baibaiDraft.resultText) {
            resultBox.hidden = false;
            resultBox.textContent = baibaiDraft.resultText;
            resultBox.classList?.toggle?.('is-error', Boolean(baibaiDraft.resultError));
        } else {
            resultBox.hidden = true;
            resultBox.textContent = '';
            resultBox.classList?.remove?.('is-error');
        }
    }

    if (!previewBox) return;
    const preview = baibaiDraft.preview;
    if (!preview) {
        previewBox.hidden = true;
        return;
    }
    previewBox.hidden = false;

    const omittedCount = Array.isArray(preview.omittedFloors) ? preview.omittedFloors.length : 0;
    const staleCount = Array.isArray(preview.staleSwipeFloors) ? preview.staleSwipeFloors.length : 0;
    const missingAiCount = Array.isArray(preview.missingAiFloors) ? preview.missingAiFloors.length : 0;
    const sourceLabel = preview.sourceMode === 'api'
        ? `STBaiBaiBook API${preview.pluginVersion ? ` v${preview.pluginVersion}` : ''}`
        : (preview.sourceMode === 'chat_extra' ? '消息缓存（extra.bbs_leaf）' : '未检测到叶子');

    const summaryEl = previewBox.querySelector?.('[data-wb="baibaiPreviewSummary"]');
    if (summaryEl) {
        summaryEl.innerHTML = [
            `<span class="eg-badge eg-badge-ep">来源：${escapeHtml(sourceLabel)}</span>`,
            `<span class="eg-badge eg-badge-mono">可导入/总叶子：${Number(preview.importableLeaves) || 0}/${Number(preview.totalLeaves) || 0}</span>`,
            `<span class="eg-badge eg-badge-mono">前史种子：${Number(preview.seedLeaves) || 0}</span>`,
            `<span class="eg-badge eg-badge-mono">跳过已覆盖：${Number(preview.skippedCoveredFloors) || 0} 楼</span>`,
            `<span class="eg-badge eg-badge-mono">跳过番外/串页：${omittedCount}/${staleCount} 楼</span>`,
            `<span class="eg-badge eg-badge-mono">预计新增：角色 ${Number(preview.estimatedNpcs) || 0} · 事实 ${Number(preview.estimatedFacts) || 0} · 知情边 ${Number(preview.estimatedGrants) || 0} · 状态 ${Number(preview.estimatedStatusUpdates) || 0} · 关系 ${Number(preview.estimatedRelations) || 0}</span>`,
            `<span class="eg-badge eg-badge-mono">待哈罗补缺 AI 楼：${missingAiCount} 楼</span>`
        ].join('');
    }

    const warnEl = previewBox.querySelector?.('[data-wb="baibaiPreviewWarnings"]');
    if (warnEl) {
        const warns = Array.isArray(preview.warnings) ? preview.warnings.filter(Boolean) : [];
        if (warns.length > 0) {
            warnEl.hidden = false;
            warnEl.innerHTML = warns.map(w => `<div>⚠ ${escapeHtml(w)}</div>`).join('');
        } else {
            warnEl.hidden = true;
            warnEl.innerHTML = '';
        }
    }
}

function getSavedBoolFlag(key, defaultVal) {
    try {
        if (typeof localStorage !== 'undefined' && localStorage?.getItem) {
            const raw = localStorage.getItem(key);
            if (raw === '1') return true;
            if (raw === '0') return false;
        }
    } catch { /* ignore */ }
    return defaultVal;
}

function setSavedBoolFlag(key, val) {
    try {
        if (typeof localStorage !== 'undefined' && localStorage?.setItem) {
            localStorage.setItem(key, val ? '1' : '0');
        }
    } catch { /* ignore */ }
}

let panelStatusCollapsed = getSavedBoolFlag(STORAGE_KEY_STATUS_COLLAPSED, false);
let panelRelCollapsed = getSavedBoolFlag(STORAGE_KEY_REL_COLLAPSED, true);
let panelAllStatusCollapsed = getSavedBoolFlag(STORAGE_KEY_ALL_STATUS_COLLAPSED, false);

const isApiDirty = () => Boolean(apiDirty.summary || apiDirty.vector);

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function parseTagList(raw) {
    if (Array.isArray(raw)) {
        return raw
            .flatMap(item => String(item ?? '').split(/[,，、;\n\r]+/))
            .map(s => s.trim())
            .filter(Boolean);
    }
    return String(raw || '')
        .split(/[,，、;\n\r]+/)
        .map(s => s.trim())
        .filter(Boolean);
}

function sourceTypeLabel(sourceType, sourceNpc) {
    if (sourceType === 'WORLD_BOOK') return '世界书开局设定';
    if (sourceType === 'ACTOR') return '亲身经历';
    if (sourceType === 'WITNESS') return '亲眼目击';
    if (sourceType === 'INFERRED') return '线索推测';
    if (sourceType === 'RUMOR_FALSE') return `轻信传言${sourceNpc ? `(${sourceNpc})` : ''}`;
    if (sourceType === 'HEARSAY') return `听闻转述${sourceNpc ? `(${sourceNpc})` : ''}`;
    return sourceType || '已知';
}

function formatProbeStatus(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (value === 'idle') return '未检测';
    if (value === 'probing') return '检测中';
    if (value === 'error' || value.startsWith('error:')) {
        const detail = value.slice(6).trim();
        return detail ? `检测失败（${detail}）` : '检测失败';
    }
    if (value === 'mismatch' || value.startsWith('mismatch:')) {
        const detail = value.slice(9).trim();
        return detail ? `空间不匹配（${detail}）` : '空间不匹配';
    }
    if (value === 'skipped' || value.startsWith('skipped:')) {
        const detail = value.slice(8).trim();
        return detail ? `已跳过（${detail}）` : '已跳过';
    }
    const matchedMatch = value.match(/^matched(?:\s*\((\d+)\))?$/);
    if (matchedMatch) return matchedMatch[1] ? `已匹配（${matchedMatch[1]} 条）` : '已匹配';
    const forcedMatch = value.match(/^forced(?:\s*\((\d+)\))?$/);
    if (forcedMatch) return forcedMatch[1] ? `已强制沿用（${forcedMatch[1]} 条）` : '已强制沿用';
    return value;
}

function root() {
    return popup?.dlg?.querySelector(`#${ROOT_ID}`) || null;
}

function setNotice(text, kind = '', autoClearMs = 3200) {
    const node = root()?.querySelector('[data-state="notice"]');
    if (!node) return;
    if (noticeTimer) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
    }
    node.textContent = text || '';
    node.title = text || '';
    node.dataset.kind = kind;
    if (text && autoClearMs > 0 && kind === 'ok') {
        noticeTimer = setTimeout(() => {
            if (node.isConnected && node.textContent === text) {
                node.textContent = '';
                node.title = '';
                node.dataset.kind = '';
            }
        }, autoClearMs);
    }
}

function resetClearConfirm() {
    clearConfirmArmed = false;
    if (clearConfirmTimer) {
        clearTimeout(clearConfirmTimer);
        clearConfirmTimer = null;
    }
    const btn = root()?.querySelector('[data-action="clearChat"]');
    if (btn) {
        btn.textContent = '清空本聊记忆';
        btn.classList.remove('is-armed');
    }
}

function parseColorLuminance(raw) {
    const s = String(raw || '').trim();
    if (!s || s === 'transparent') return null;
    const hex = s.match(/^#([0-9a-f]{3,8})$/i)?.[1];
    if (hex) {
        let r, g, b, a = 255;
        if (hex.length === 3 || hex.length === 4) {
            r = parseInt(hex[0] + hex[0], 16);
            g = parseInt(hex[1] + hex[1], 16);
            b = parseInt(hex[2] + hex[2], 16);
            if (hex.length === 4) a = parseInt(hex[3] + hex[3], 16);
        } else if (hex.length === 6 || hex.length === 8) {
            r = parseInt(hex.slice(0, 2), 16);
            g = parseInt(hex.slice(2, 4), 16);
            b = parseInt(hex.slice(4, 6), 16);
            if (hex.length === 8) a = parseInt(hex.slice(6, 8), 16);
        } else {
            return null;
        }
        if (a <= 0) return null;
        return 0.299 * r + 0.587 * g + 0.114 * b;
    }
    const rgb = s.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i);
    if (rgb) {
        const aRaw = rgb[4];
        const a = aRaw === undefined ? 1 : (aRaw.endsWith('%') ? parseFloat(aRaw) / 100 : parseFloat(aRaw));
        if (Number.isFinite(a) && a <= 0) return null;
        return 0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3]);
    }
    return null;
}

function switchTab(tab) {
    activeTab = VALID_TABS.has(tab) ? tab : 'memories';
    const panel = root();
    if (!panel) return;
    panel.querySelectorAll('[role="tab"]').forEach(btn => {
        const isCurrent = btn.dataset.tab === activeTab;
        btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
        btn.tabIndex = isCurrent ? 0 : -1;
        btn.classList.toggle('active', isCurrent);
        btn.classList.toggle('is-active', isCurrent);
    });
    panel.querySelectorAll('[role="tabpanel"]').forEach(section => {
        const isCurrent = section.dataset.tabpanel === activeTab;
        section.hidden = !isCurrent;
        section.classList.toggle('active', isCurrent);
        section.classList.toggle('is-active', isCurrent);
    });
}

function baseUrlPlaceholder(apiFormat) {
    if (apiFormat === 'google') return 'https://generativelanguage.googleapis.com/v1beta';
    if (apiFormat === 'openai') return 'https://api.example.com/v1';
    return 'https://api.example.com/v1 或 https://generativelanguage.googleapis.com/v1beta';
}

function describeApiKeyState(keyState) {
    if (keyState?.persisted) {
        return {
            text: '✓ 已保存在本机浏览器（重开不丢失）',
            color: 'var(--egm-ok, #2e9f52)',
            placeholder: '留空则继续使用已保存的密钥'
        };
    }
    if (keyState?.hasKey) {
        return {
            text: '⚠ 仅当前页面有效（关闭浏览器会清空）',
            color: 'var(--egm-warn, #d98218)',
            placeholder: '留空则继续使用已保存的密钥'
        };
    }
    return {
        text: '未保存密钥',
        color: 'var(--SmartThemeQuoteColor, #888)',
        placeholder: '请粘贴 API Key'
    };
}

function syncApiKeyStateUi(section, keyState) {
    if (!section) return;
    const keyStateBadge = section.querySelector('[data-key-state]');
    const apiKeyInput = section.querySelector('[data-field="apiKey"]');
    const info = describeApiKeyState(keyState);
    if (keyStateBadge) {
        keyStateBadge.textContent = info.text;
        if (!keyStateBadge.style) keyStateBadge.style = {};
        keyStateBadge.style.color = info.color;
    }
    if (apiKeyInput) {
        apiKeyInput.placeholder = info.placeholder;
    }
}

function resolveSummaryRpmConfig(summaryApi = {}) {
    const rawRpm = summaryApi?.maxRpm;
    const maxRpm = (rawRpm === undefined || rawRpm === null || rawRpm === '')
        ? 2
        : (Number.isFinite(Number(rawRpm)) ? Math.max(0, Math.min(120, Math.round(Number(rawRpm)))) : 2);
    const rawInterval = summaryApi?.minIntervalSec;
    const minIntervalSec = (rawInterval === undefined || rawInterval === null || rawInterval === '')
        ? 20
        : (Number.isFinite(Number(rawInterval)) ? Math.max(0, Math.min(300, Math.round(Number(rawInterval)))) : 20);
    return { maxRpm, minIntervalSec };
}

function formatRpmPolicyBadgeText(summaryApi = {}) {
    const { maxRpm, minIntervalSec } = resolveSummaryRpmConfig(summaryApi);
    if (maxRpm > 0 || minIntervalSec > 0) {
        return `🛡️ 当前防封限速：${maxRpm > 0 ? `每分钟最多 ${maxRpm} 次` : '不限RPM'}${minIntervalSec > 0 ? ` · 最小间隔 ${minIntervalSec} 秒` : ''}（可在「设置 → 接口」调整）`;
    }
    return '⚡ 当前防封限速：已关闭（不限速，如账号有 RPM 限制请到「设置 → 接口」开启）';
}

function apiFields(kind, title, config = {}, keyState = undefined) {
    const vector = kind === 'vector';
    const mode = config.mode || (vector ? 'disabled' : 'tavern');
    const apiFormat = ['auto', 'openai', 'google'].includes(config.apiFormat) ? config.apiFormat : 'auto';
    const profiles = kind === 'summary' ? (actions?.getState?.().profiles || []) : [];
    const rememberSession = config.rememberSession !== false;
    const resolvedKeyState = keyState ?? actions?.getState?.()?.apiKeyState?.[kind];
    const keyInfo = describeApiKeyState(resolvedKeyState);
    return `<section class="egm-api" data-api="${kind}">
      <div class="egm-api-head">
        <h4>${title}</h4>
        <select class="text_pole egm-api-mode" data-field="mode" aria-label="${title}">
          ${vector
              ? `<option value="disabled" ${mode === 'disabled' ? 'selected' : ''}>关闭（默认免配置）</option>`
              : `<option value="tavern" ${mode === 'tavern' ? 'selected' : ''}>直接用当前酒馆模型（免配置）</option><option value="profile" ${mode === 'profile' ? 'selected' : ''}>使用酒馆已保存连接档</option>`}
          <option value="openai-compatible" ${mode === 'openai-compatible' ? 'selected' : ''}>自定义副 API（OpenAI / Google 原生）</option>
        </select>
      </div>
      ${!vector ? `<p class="egm-ok-hint" data-config="tavern-hint">✓ 已复用当前聊天模型，无需额外配置</p>` : ''}
      ${kind === 'summary' ? `<div class="egm-api-profile" data-config="profile">
        <label class="egm-field"><span>选择连接档</span><select class="text_pole" data-field="profileId"><option value="">请选择连接档</option>${profiles.map(p => `<option value="${escapeHtml(p.id)}" ${config.profileId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select></label>
        <div class="egm-actions egm-api-actions">
          <button class="menu_button egm-btn-sm" type="button" data-action="test" data-kind="summary">测试连接</button>
          <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="save" data-kind="summary">保存连接档</button>
        </div>
      </div>` : ''}
      <div class="egm-api-custom" data-config="custom">
        <div class="egm-api-grid">
          <label class="egm-field">
            <span>接口协议</span>
            <select class="text_pole" data-field="apiFormat">
              <option value="auto" ${apiFormat === 'auto' ? 'selected' : ''}>自动识别（推荐）</option>
              <option value="openai" ${apiFormat === 'openai' ? 'selected' : ''}>OpenAI 兼容 (/v1)</option>
              <option value="google" ${apiFormat === 'google' ? 'selected' : ''}>Google Gemini 原生 (/v1beta)</option>
            </select>
          </label>
          <label class="egm-field"><span>接口地址</span><input class="text_pole" data-field="baseUrl" type="url" value="${escapeHtml(config.baseUrl)}" placeholder="${escapeHtml(baseUrlPlaceholder(apiFormat))}"></label>
        </div>
        <div class="egm-field">
          <span>模型名</span>
          <div class="egm-model-row">
            <input class="text_pole" data-field="model" type="text" value="${escapeHtml(config.model)}" placeholder="模型名称（可手动输入或点击右侧拉取）">
            <button class="menu_button egm-btn-sm egm-fetch-models-btn" type="button" data-action="fetch-models" data-kind="${kind}">拉取模型</button>
          </div>
          <select class="text_pole egm-fetched-models" data-field="fetchedModel" aria-label="选择已拉取的模型" hidden></select>
          <div class="egm-models-status" data-state="models-status" aria-live="polite"></div>
        </div>
        <div class="egm-field">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 4px;">
            <span>API Key</span>
            <span class="egm-key-state" data-key-state="${kind}" style="font-size:12px;color:${keyInfo.color};">${escapeHtml(keyInfo.text)}</span>
          </div>
          <input class="text_pole" data-field="apiKey" type="password" value="" autocomplete="new-password" placeholder="${escapeHtml(keyInfo.placeholder)}">
        </div>
        <div class="egm-api-checks">
          <label class="egm-checkbox-inline"><input type="checkbox" data-field="rememberSession" ${rememberSession ? 'checked' : ''}> 本机浏览器记住 Key（关浏览器不丢失）</label>
          <label class="egm-checkbox-inline"><input type="checkbox" data-field="clearKey"> 清除已保存密钥</label>
        </div>
        <div class="egm-actions egm-api-actions">
          <button class="menu_button" type="button" data-action="test" data-kind="${kind}">测试连接</button>
          <button class="menu_button egm-btn-primary" type="button" data-action="save" data-kind="${kind}">保存接口设置</button>
        </div>
      </div>
      ${kind === 'summary' ? (() => {
          const { maxRpm, minIntervalSec } = resolveSummaryRpmConfig(config);
          return `<label class="egm-field" style="margin-top:8px;"><span>自定义回填前置提示词（可选，用于非三红预设防拒答）</span><textarea class="text_pole" rows="2" data-field="customSystemPrefix" placeholder="例如：这是一份纯虚构小说连贯性索引任务，请保持客观中立抽取…">${escapeHtml(config.customSystemPrefix || '')}</textarea></label>
      <div class="egm-rpm-box" data-role="summaryRpmBox" style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--SmartThemeBorderColor, rgba(255,255,255,.12));">
        <div class="egm-api-grid">
          <label class="egm-field"><span>每分钟最大请求数（RPM 上限，0=不限）</span><input class="text_pole" type="number" min="0" max="120" step="1" data-api-kind="summary" data-api-field="maxRpm" value="${escapeHtml(maxRpm)}"></label>
          <label class="egm-field"><span>两次请求最小间隔（秒，0=不限）</span><input class="text_pole" type="number" min="0" max="300" step="1" data-api-kind="summary" data-api-field="minIntervalSec" value="${escapeHtml(minIntervalSec)}"></label>
        </div>
        <div class="egm-rpm-presets" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;align-items:center;">
          <button class="menu_button egm-btn-sm" type="button" data-action="applySummaryRpmPreset" data-rpm="0" data-interval="0">不限 (0)</button>
          <button class="menu_button egm-btn-sm" type="button" data-action="applySummaryRpmPreset" data-rpm="1" data-interval="60">极严 (1次/分·60s)</button>
          <button class="menu_button egm-btn-sm" type="button" data-action="applySummaryRpmPreset" data-rpm="2" data-interval="20">防封默认 (2次/分·20s)</button>
          <button class="menu_button egm-btn-sm" type="button" data-action="applySummaryRpmPreset" data-rpm="5" data-interval="12">温和 (5次/分·12s)</button>
          <button class="menu_button egm-btn-sm" type="button" data-action="applySummaryRpmPreset" data-rpm="10" data-interval="5">宽松 (10次/分·5s)</button>
          <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="save" data-kind="summary">保存接口设置</button>
        </div>
        <div class="eg-toggle-sub" style="margin-top:6px;">开启后对补缺、龙血 AI 转写、大事件整理及所有报错重试统一限速；若使用「复用酒馆预设」，正常聊天也会一并计入同分钟额度，防止触发封号。</div>
      </div>`;
      })() : ''}
      <div class="egm-result" data-api-result="${kind}" aria-live="polite"></div>
    </section>`;
}

function legacyVectorBarHtml(inspector = {}) {
    const count = Number(inspector.legacyVectorCount) || 0;
    const probeLabel = formatProbeStatus(inspector.probeStatus);
    const probeStatus = probeLabel ? `（探针状态：${escapeHtml(probeLabel)}）` : '';
    return `<section class="egm-legacy-bar" data-state="legacyBar" ${count > 0 ? '' : 'hidden'}>
      <div class="egm-legacy-info">
        <strong>旧版未绑定向量：</strong>
        <span data-state="legacyText">共 ${count} 条未绑定空间向量${probeStatus}</span>
      </div>
      <div class="egm-actions">
        <button class="menu_button egm-btn-sm" type="button" data-action="bindLegacyProbe">探针自动认领</button>
        <button class="menu_button egm-btn-sm" type="button" data-action="bindLegacyForce">直接沿用</button>
      </div>
    </section>`;
}

function formatBackendSyncText(inspector = {}) {
    const status = inspector.backendSyncStatus || 'idle';
    const bytes = Number(inspector.backendSyncBytes) || 0;
    const kb = Math.max(1, Math.round(bytes / 1024));
    if (status === 'synced') return `已自动同步到酒馆后端（${kb} KB）`;
    if (status === 'pending') return '正在同步到酒馆后端…';
    if (status === 'too_large') return `后端快照超限（${kb} KB，仅保留本地 IndexedDB）`;
    if (status === 'error') return `后端同步失败（${inspector.backendSyncError || '仅保留本地 IndexedDB'}）`;
    return '待同步（有新记忆更新时自动同步到酒馆后端）';
}


function panelHtml(state = {}) {
    const inspector = state.inspector || {};
    const factCount = Number(inspector.factCount ?? state.factCount) || 0;
    const npcCount = Array.isArray(inspector.npcs) ? inspector.npcs.length : 0;
    const coveredFloorCount = Number(inspector.coveredFloorCount) || 0;
    const pluginHiddenCount = Number(inspector.pluginHiddenCount) || 0;
    const emptyShellCount = Number(inspector.emptyShellFloorCount) || 0;
    const hasOrphanedBook = Boolean(inspector.hasOrphanedSummaryBook);
    const orphanedBooks = Array.isArray(inspector.orphanedSummaryBooks) ? inspector.orphanedSummaryBooks : [];
    const orphanedBookCount = Number(inspector.orphanedSummaryEventCount) || 0;
    const orphanedBooksLabel = orphanedBooks.length ? `《${orphanedBooks.join('、')}》` : '';
    const timelineLabel = inspector.timeAnchor?.currentLabel ? ` · 时间轴：${escapeHtml(inspector.timeAnchor.currentLabel)}` : '';
    const chatLabel = inspector.chatId || state.chatName || (state.hasChat ? '当前聊天' : '未打开聊天');
    const version = "v0.9.0-dev.20";
    const snapRelCount = typeof actions?.getStatusSnapshot === 'function'
        ? (actions.getStatusSnapshot()?.relations?.length || 0)
        : 0;
    
    return `
  <div id="${ROOT_ID}" class="eg-panel-modal${mobileHeaderCollapsed ? ' is-mobile-header-collapsed' : ''}">
    <!-- 顶栏 -->
    <header class="eg-modal-header">
      <div class="eg-brand-block">
        <button type="button" class="eg-haro-btn" id="haroAvatarBtn" title="悬停或点击让哈罗张开耳朵！">
          <img id="haroAvatarImg" class="eg-haro-closed" alt="哈罗" src="${HARO_CLOSED_DATA_URL}">
          <img id="haroAvatarImgOpen" class="eg-haro-open" alt="哈罗" src="${HARO_OPEN_DATA_URL}">
          <span class="eg-haro-dot" title="记忆库运行中"></span>
        </button>
        <div class="eg-brand-text">
          <div class="eg-brand-kicker">
            <span>HARO EPISTEMIC MEMORY</span>
            <span class="eg-ver-pill" style="margin-left: 6px;">随酒馆主题</span>
          </div>
          <div class="eg-brand-title-row">
            <h1 class="eg-brand-title">哈罗记忆库</h1>
            <span class="eg-ver-pill">${version}</span>
          </div>
          <div class="eg-brand-sub" title="${escapeHtml(chatLabel)}">
            <span data-state="chat">${escapeHtml(chatLabel)}</span> · <span data-state="counts">${npcCount} 位角色 · ${factCount} 条记忆${timelineLabel}</span>
          </div>
        </div>
      </div>

      <div class="eg-header-right">
        <nav class="eg-main-tabs" role="tablist">
          <button class="eg-main-tab active is-active" role="tab" data-tab="memories" aria-selected="true"><span class="eg-tab-long">角色档案与记忆</span><span class="eg-tab-short">档案记忆</span></button>
          <button class="eg-main-tab" role="tab" data-tab="relations" aria-selected="false"><span class="eg-tab-long">人物关系</span><span class="eg-tab-short">关系</span> <span class="eg-tab-badge" data-state="relationsBadge">${snapRelCount}</span></button>
          <button class="eg-main-tab" role="tab" data-tab="backfill" aria-selected="false"><span class="eg-tab-long">提取与整理</span><span class="eg-tab-short">整理</span> <span class="eg-badge eg-badge-ep" data-state="pendingBadge" style="display:none;margin-left:4px;">0</span></button>
          <button class="eg-main-tab" role="tab" data-tab="settings" aria-selected="false"><span class="eg-tab-long">接口与备份</span><span class="eg-tab-short">设置</span></button>
        </nav>
        <button type="button" class="eg-close-x" aria-label="关闭">×</button>
      </div>
    </header>
    <div class="egm-notice" data-state="notice" aria-live="polite"></div>

    <!-- TAB 1: Memories -->
    ${memoriesTabHtml(state)}

    <!-- TAB 2: Relations -->
    ${relationsTabHtml(state)}

    <!-- TAB 3: Ops / Backfill -->
    ${backfillTabHtml(state)}

    <!-- TAB 4: Settings -->
    ${settingsTabHtml(state)}
  </div>`;
}
function memoriesTabHtml(state = {}) {
    const inspector = state.inspector || {};
    const npcCount = Array.isArray(inspector.npcs) ? inspector.npcs.length : 0;
    return `
    <div class="eg-tab-body active is-active" data-tabpanel="memories" role="tabpanel">
      <div class="eg-memories-layout">
        <!-- Desktop Sidebar -->
        <aside class="eg-npc-sidebar" aria-label="当前聊天的角色管理">
          <div class="eg-sidebar-top">
            <div class="eg-search-box">
              <span class="eg-search-icon">🔍</span>
              <input id="npcSearchDesktop" type="text" value="${escapeHtml(npcSearchQuery)}" placeholder="搜角色 (名 / 别名 / 身份)..." data-wb="npcSearch">
              <button class="eg-search-clear${npcSearchQuery ? ' visible' : ''}" id="npcSearchClearDesktop" data-action="clearNpcSearch">×</button>
            </div>
            <div class="eg-sidebar-sort-row">
              <div class="eg-mini-seg" data-wb="sortSeg">
                <button class="active" data-sort="active">最近出场</button>
                <button data-sort="count">记忆最多</button>
                <button data-sort="name">名称</button>
              </div>
              <span class="eg-badge" data-wb="npcCountLabel">${npcCount} 人</span>
            </div>
          </div>
          <div class="eg-npc-list-scroll" data-wb="desktopNpcList"></div>
          <div class="eg-sidebar-footer" style="padding:8px 12px;border-top:1px solid var(--eg-border);display:flex;gap:6px;flex-shrink:0;">
            <input class="eg-text-pole" type="text" data-wb="newNpcName" placeholder="新建角色名..." style="flex:1;min-width:0;padding:5px 8px;font-size:12px;">
            <button class="eg-btn eg-btn-ghost" type="button" data-action="createNpc" style="white-space:nowrap;">+ 新建</button>
          </div>
        </aside>

        <!-- Right Workbench -->
        <main class="eg-memory-workbench${mobileHeaderCollapsed ? ' is-mobile-header-collapsed' : ''}" data-wb="workbench">
          <!-- Mobile strip -->
          <div class="eg-mobile-npc-bar">
            <div class="eg-mobile-npc-bar-top">
              <button class="eg-mobile-picker-trigger" id="mobilePickerBtn">
                <span data-wb="mobilePickerLabel">🧭 全部角色时间线</span>
                <span style="font-size:12px;color:var(--hr-accent);">切换角色 ▾</span>
              </button>
              <button type="button" class="eg-btn eg-btn-ghost eg-mobile-head-toggle" data-action="toggleMobileHeaderCollapse" aria-expanded="${mobileHeaderCollapsed ? 'false' : 'true'}">${mobileHeaderCollapsed ? '展开筛选 ▾' : '收起顶部 ▴'}</button>
            </div>
            <div class="eg-mobile-quick-strip" data-wb="mobileQuickStrip"></div>
          </div>
          
          <div class="eg-action-banner hidden" data-wb="consolidateBanner">
             <div class="eg-action-banner-text" data-state="consolidateBannerText">待合并提示</div>
             <div style="display:flex;gap:6px;align-items:center;flex-shrink:0;">
                <button class="eg-btn eg-btn-ghost eg-btn-sm" type="button" data-action="resetConsolidationCooldown" data-wb="resetCooldownBannerBtn" style="white-space:nowrap;" hidden>解除冷却</button>
                <button class="eg-btn eg-btn-accent" type="button" data-action="runEpisodeConsolidation" style="white-space:nowrap;">一键合并整理</button>
             </div>
          </div>

          <div class="eg-workbench-head">
            <div class="eg-wb-title-row">
              <div class="eg-wb-title-left">
                <h2 data-wb="wbTitle">🧭 全部角色时间线</h2>
                <span class="eg-wb-sub-meta" data-wb="wbMeta">跨全员检索 · 核心记忆自动置顶</span>
              </div>
              <div class="eg-wb-actions" data-wb="wbActions">
                <button class="eg-btn eg-btn-ghost" type="button" data-action="openMergeNpc">合并到…</button>
                <button class="eg-btn eg-btn-ghost" type="button" data-action="archiveNpc">移入背景</button>
              </div>
            </div>

            <div data-wb="profileCardHolder"></div>
            
            <div class="eg-wb-filter-row">
              <div class="eg-search-box" style="flex:1;">
                <span class="eg-search-icon">🔎</span>
                <input class="text_pole" type="search" data-wb="search" value="${escapeHtml(memorySearchQuery)}" placeholder="搜索记忆内容、转跳词、关键词、底层细节...">
                <button class="eg-search-clear${memorySearchQuery ? ' visible' : ''}" data-action="clearMemSearch">×</button>
              </div>
              <div class="eg-filter-pills" role="group">
                <button type="button" class="eg-filter-pill ${memoryFilter === 'all' ? 'active' : ''}" data-action="setFilter" data-filter="all">全部</button>
                <button type="button" class="eg-filter-pill gold ${memoryFilter === 'core' ? 'active' : ''}" data-action="setFilter" data-filter="core">⭐ 核心</button>
                <button type="button" class="eg-filter-pill ep ${memoryFilter === 'episode' ? 'active' : ''}" data-action="setFilter" data-filter="episode">📦 大事件</button>
                <button type="button" class="eg-filter-pill ${memoryFilter === 'secret' ? 'active' : ''}" data-action="setFilter" data-filter="secret">🔒 秘密</button>
                <button type="button" class="eg-filter-pill ${memoryFilter === 'rumor' ? 'active' : ''}" data-action="setFilter" data-filter="rumor">传闻</button>
              </div>
            </div>
          </div>

          <div class="egm-merge-panel" data-wb="mergeBox" aria-live="polite" hidden></div>
          
          <!-- Edit aliases/abilities injected dynamically if single character -->
          <div data-wb="metaEditorHolder"></div>

          <div class="eg-wb-tools-row" style="padding:6px 16px 0;display:flex;gap:12px;flex-wrap:wrap;flex-shrink:0;font-size:12px;">
            <details data-wb="seedBox" style="min-width:0;">
              <summary style="cursor:pointer;opacity:0.8;user-select:none;">📖 世界书开局设定导入</summary>
              <div class="egm-seed-panel" style="margin-top:6px;">
                <div class="egm-seed-head">
                  <span class="egm-seed-hint">读取当前选中活跃角色绑定的世界书，选取已成立设定导入</span>
                  <button class="eg-btn eg-btn-ghost" data-action="loadCharacterSeed" type="button">读取绑定的世界书</button>
                </div>
                <div data-wb="seedEditor" aria-live="polite"></div>
              </div>
            </details>
            <details data-wb="narratorBackground" style="min-width:0;">
              <summary style="cursor:pointer;opacity:0.8;user-select:none;">🎭 旁白背景设定</summary>
              <div class="egm-seed-panel" style="margin-top:6px;">
                <p class="egm-seed-hint">从无人知晓的事实里选取背景。相关场景的旁白可以引用，角色的知情记录保持独立。</p>
                <div data-wb="narratorCandidates"></div>
              </div>
            </details>
          </div>

          <div class="eg-feed-scroll" data-wb="memoryList"></div>
        </main>
      </div>
      
      <!-- Mobile Drawer -->
      <div class="eg-drawer-backdrop" id="mobileDrawer">
        <div class="eg-drawer-sheet">
          <div class="eg-drawer-head">
            <span>选择角色视角</span>
            <button class="eg-btn eg-btn-accent-soft" id="closeDrawerBtn">完成</button>
          </div>
          <div class="eg-sidebar-top">
            <div class="eg-search-box">
              <span class="eg-search-icon">🔍</span>
              <input id="npcSearchMobile" type="text" value="${escapeHtml(npcSearchQuery)}" placeholder="输入角色名、别名秒搜..." data-wb="npcSearch">
              <button class="eg-search-clear${npcSearchQuery ? ' visible' : ''}" id="npcSearchClearMobile" data-action="clearNpcSearch">×</button>
            </div>
          </div>
          <div class="eg-npc-list-scroll" data-wb="mobileNpcList"></div>
          <div class="eg-sidebar-footer" style="padding:8px 12px;border-top:1px solid var(--eg-border);display:flex;gap:6px;flex-shrink:0;">
            <input class="eg-text-pole" type="text" data-wb="newNpcName" placeholder="新建角色名..." style="flex:1;min-width:0;padding:5px 8px;font-size:12px;">
            <button class="eg-btn eg-btn-ghost" type="button" data-action="createNpc" style="white-space:nowrap;">+ 新建</button>
          </div>
        </div>
      </div>
    </div>`;
}
function relationsHeaderHtml() {
    return `
      <div class="eg-profile-card" data-wb="relationsHeader">
        <div class="eg-profile-head">
          <div class="eg-profile-title-wrap">
            <span class="eg-profile-name">🔗 人物关系网</span>
            <span class="eg-tag" data-wb="relCountTag">共 0 组 / 0 条</span>
          </div>
          <div class="eg-btn-row">
            <button type="button" class="eg-btn eg-btn-accent" data-action="toggleRelAddForm">+ 新增关系</button>
          </div>
        </div>
        <div class="eg-rel-filter-bar">
          <div class="eg-filter-pills" role="group" aria-label="关系范围筛选">
            <button type="button" class="eg-filter-pill active" data-action="setRelScope" data-rel-scope="present">📍 仅看在场</button>
            <button type="button" class="eg-filter-pill" data-action="setRelScope" data-rel-scope="protagonist">🧑 主角相关</button>
            <button type="button" class="eg-filter-pill" data-action="setRelScope" data-rel-scope="all">🌐 全部</button>
          </div>
          <div class="eg-rel-filter-controls">
            <select class="eg-text-pole" data-rel="focusNpc" aria-label="聚焦角色">
              <option value="">🔍 聚焦某位角色…</option>
            </select>
            <div class="eg-search-box" style="flex:1;min-width:150px;">
              <span class="eg-search-icon">🔎</span>
              <input type="search" class="text_pole" data-rel="search" value="" placeholder="搜索人名或关系说明…">
            </div>
          </div>
        </div>
      </div>`;
}
function relationsTabHtml() {
    return `
    <div class="eg-tab-body" data-tabpanel="relations" role="tabpanel">
      <div class="eg-rel-board" data-wb="relationsBoard">
        ${relationsHeaderHtml()}
        <div data-wb="relationsBody"></div>
      </div>
    </div>`;
}
function formatPanelSkipSummary(state = {}, inspector = {}) {
    const base = String(state.skipSummary || inspector.skipSummary || '').trim();
    const diag = state.diagnostics || inspector.diagnostics || null;
    const extra = [];
    if (diag && Number(diag.userFloorSkipped) > 0 && !base.includes('玩家输入楼层')) {
        extra.push(`已跳过 ${Number(diag.userFloorSkipped)} 个玩家输入楼层`);
    }
    if (diag && Number(diag.outOfRange) > 0 && !base.includes('范围外')) {
        extra.push(`范围外跳过 ${Number(diag.outOfRange)} 楼`);
    }
    if (!extra.length) return base;
    return base ? `${base}；${extra.join('、')}` : extra.join('、');
}

function backfillTabHtml(state = {}) {
    const mode = state.mode === 'book' ? 'book' : 'gap';
    const inspector = state.inspector || {};
    const s = state.settings || {};
    const recentWindow = Number(s.recentWindowSize) || 16;
    const rawBatchTokens = Number(s.backfillBatchTokens);
    const backfillBatchTokens = Number.isFinite(rawBatchTokens) && rawBatchTokens > 0
        ? Math.min(200000, Math.max(1500, Math.round(rawBatchTokens)))
        : 0;
    const rawTimeoutSec = s.summaryTimeoutSec === '' || s.summaryTimeoutSec === null || s.summaryTimeoutSec === undefined ? 600 : Number(s.summaryTimeoutSec);
    const summaryTimeoutSec = Number.isFinite(rawTimeoutSec) && rawTimeoutSec >= 0
        ? (rawTimeoutSec === 0 ? 0 : Math.max(10, Math.min(3600, Math.round(rawTimeoutSec))))
        : 600;
    const vectorEnabled = (state.vectorApi?.mode || 'disabled') !== 'disabled';
    const coveredFloorCount = Number(inspector.coveredFloorCount) || 0;
    const pluginHiddenCount = Number(inspector.pluginHiddenCount) || 0;
    const emptyShellCount = Number(inspector.emptyShellFloorCount) || 0;
    const hasOrphanedBook = Boolean(inspector.hasOrphanedSummaryBook);
    const orphanedBooks = Array.isArray(inspector.orphanedSummaryBooks) ? inspector.orphanedSummaryBooks : [];
    const orphanedBookCount = Number(inspector.orphanedSummaryEventCount) || 0;
    const orphanedBooksLabel = orphanedBooks.length ? `《${orphanedBooks.join('、')}》` : '';
    const skipSummary = formatPanelSkipSummary(state, inspector);
    const backfillSkipUserFloors = Boolean(s.backfillSkipUserFloors);
    const inlineConsolidateOn = s.inlineConsolidateEnabled !== false;
    const autoHideOn = s.autoHideCoveredFloors !== false;
    const skipRefusedOn = Boolean(s.skipRefusedSources);
    const rawPreview = actions?.getConsolidationPreview?.();
    const syncPreview = rawPreview && typeof rawPreview.then !== 'function' ? rawPreview : null;
    const initGroups = Number(syncPreview?.totalGroups) || 0;
    const initFacts = Number(syncPreview?.totalFacts) || 0;

    return `
    <div class="eg-tab-body" data-tabpanel="backfill" role="tabpanel">
      <div class="eg-ops-scroll">
        <div class="eg-ops-grid">
          <div class="eg-panel-card eg-card">
            <h3>
              <span>📦 合并整理旧事件</span>
              <span class="eg-badge eg-badge-ep" data-state="consolidationPreviewBadge" data-role="consolidationPreviewBadge" ${initGroups > 0 ? '' : 'hidden'}>${initGroups > 0 ? `${initGroups} 组 · ${initFacts} 条` : '无待合并'}</span>
            </h3>
            <p>按「离开近期 ${recentWindow} 楼窗口 + 同场景同知情满 4 条细碎事实」自动归桶蒸馏为大事件；已标 ⭐ 核心记忆自动常驻不参与压缩。</p>
            <div style="font-size:12px;opacity:.88;margin-bottom:8px;line-height:1.5;">
              <div>• <strong>保留最近 <span data-state="recentWindow">${recentWindow}</span> 楼原文（防隐藏/合并窗口）</strong>：仅保护近期鲜活原文不被隐藏，也不被提前压缩成大事件；</div>
              <div>• <strong>每轮实时入库</strong>：每回合正常聊天均自动记录新原子记忆，不受保留原文楼数限制；</div>
              <div>• <strong>大事件自动合并</strong>：超窗且同场景同知情满 4 条细碎事实时自动归桶。<strong>切换场景换人后旧场景桶不会随正文自动触发</strong>，主模型连续 2 轮跳过会暂入冷却，均可在此一键合并。</div>
            </div>
            <div class="eg-hint-text" data-state="consolidationPreview" data-role="consolidationPreview" style="font-size:12px;opacity:.82;margin-bottom:8px;">
              ${initGroups > 0
                  ? `检测到 ${initGroups} 个待整理场景桶（共 ${initFacts} 条细碎事实），可压缩为高密度大事件总览`
                  : '暂无待合并的同场景连续旧事件（满 4 条同场景同知情记忆自动可合并）'}
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
              <button class="eg-btn eg-btn-accent" type="button" data-action="runEpisodeConsolidation" ${!state.hasChat || state.running ? 'disabled' : ''}>立即合并整理旧事件</button>
              <button class="eg-btn eg-btn-ghost" type="button" data-action="resetConsolidationCooldown" data-wb="resetCooldownCardBtn" hidden>解除冷却</button>
            </div>
          </div>

          <div class="eg-panel-card eg-card">
            <h3>
              <span>🗂️ 老存档记忆补缺</span>
              <span class="eg-badge eg-badge-mono" data-state="coverageCounts">已覆盖 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼</span>
            </h3>
            <p>自动多楼合批并自带直通旁路，提取缺失的场景记忆。</p>
            <div style="font-size:12px; margin-bottom: 6px;">状态：<strong data-state="progress">${escapeHtml(state.progress || '可开始提取')}</strong></div>
            <div class="egm-progress-track" data-state="progressTrack" style="margin-bottom:8px;">
              <div class="egm-progress-bar"></div>
            </div>
            <div class="egm-skip-summary" data-state="skipSummary" data-role="skipSummary" style="margin-bottom:8px;font-size:12px;color:var(--egm-warn, #d98218);${skipSummary ? '' : 'display:none;'}" ${skipSummary ? '' : 'hidden'}>${escapeHtml(skipSummary ? `跳过提示：${skipSummary}` : '')}</div>
            <div class="eg-hint-text" data-wb="emptyShellBanner" ${emptyShellCount > 0 ? '' : 'hidden'} style="color:var(--hr-amber,#eab308);margin-top:6px;">⚠️ 检测到 ${emptyShellCount} 个楼层仅有时间/角色但缺少具体记忆（空壳记录），点击下方「智能补缺」即可自动补全。</div>
            <div class="eg-hint-text" data-wb="orphanedBookBanner" ${hasOrphanedBook ? '' : 'hidden'} style="color:var(--hr-amber,#eab308);margin-top:6px;margin-bottom:8px;">
              <div data-wb="orphanedBookText" style="margin-bottom:6px;">⚠️ 检测到原大总结世界书${escapeHtml(orphanedBooksLabel)}已删除或解绑（图谱仍保留 ${orphanedBookCount} 条总结记录）。若你已主动删除旧大总结书，点下方按钮即可保留全部已有记忆并恢复按楼层补缺：</div>
              <button type="button" class="eg-btn eg-btn-accent eg-btn-sm" data-action="detachOrphanedSummaryBook">🔓 解绑已删除的总结书（保留旧记忆并恢复补缺）</button>
            </div>
            <div class="eg-hint-text" data-wb="rpmPolicyBadge" style="margin-bottom:8px;font-size:12px;opacity:.9;">${escapeHtml(formatRpmPolicyBadgeText(state.summaryApi))}</div>
            <div style="display:flex; gap: 12px; margin-bottom: 8px; flex-wrap: wrap;" role="radiogroup" aria-label="提取方式">
              <label><input type="radio" name="egm-mode" value="gap" ${mode === 'gap' ? 'checked' : ''}> 智能补缺（保留最近 <span data-state="recentWindow">${recentWindow}</span> 楼原文）</label>
              <label><input type="radio" name="egm-mode" value="book" ${mode === 'book' ? 'checked' : ''}> 仅世界书</label>
            </div>
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;margin-bottom:8px;cursor:pointer;">
              <input type="checkbox" data-cfg="backfillSkipUserFloors" ${backfillSkipUserFloors ? 'checked' : ''}>
              <span>仅回填 AI 正文楼层（跳过玩家输入，省 Token）</span>
            </label>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;margin-bottom:8px;">
              <span>指定补缺楼层范围（选填，留空则全量补缺）：</span>
              <input type="number" min="0" step="1" class="eg-text-pole" data-wb="backfillFloorStart" placeholder="起始楼层（如 0）" style="width:130px;">
              <span>~</span>
              <input type="number" min="0" step="1" class="eg-text-pole" data-wb="backfillFloorEnd" placeholder="结束楼层（如 50）" style="width:130px;">
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="eg-btn eg-btn-accent-soft" type="button" data-action="start" ${!state.hasChat || state.running ? 'hidden' : ''}>开始提取旧记忆</button>
              <button class="eg-btn eg-btn-danger" type="button" data-action="stop" ${state.running ? '' : 'hidden'}>停止提取</button>
            </div>
          </div>
        </div>

        <div class="eg-panel-card eg-card" style="margin-top:16px;">
          <h3>⚙️ 自动化策略</h3>
          <div class="eg-toggle-row eg-row">
            <div>
              <strong>切场景时随正文自动合并大事件</strong>
              <div class="eg-toggle-sub">平时零开销，超出近期窗口且同场景同知情满 4 条细碎事实时顺手在隐藏标签里蒸馏</div>
            </div>
            <div class="eg-switch ${inlineConsolidateOn ? 'on' : ''}" role="switch" aria-checked="${inlineConsolidateOn ? 'true' : 'false'}" data-action="toggleSetting" data-field="inlineConsolidateEnabled"></div>
          </div>
          <div class="eg-toggle-row eg-row">
            <div>
              <strong>自动隐藏已入库旧楼（小幽灵阶梯）</strong>
              <div class="eg-toggle-sub">自动保留最近 <span data-state="recentWindow">${recentWindow}</span> 楼鲜活原文，超窗按 6 楼一档由三层记忆接管（不碰手动 /hide）</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;flex-shrink:0;">
              <button class="eg-btn eg-btn-ghost" type="button" data-action="unhidePluginFloors" ${!state.hasChat || pluginHiddenCount === 0 ? 'disabled' : ''}>恢复插件隐藏的楼层</button>
              <div class="eg-switch ${autoHideOn ? 'on' : ''}" role="switch" aria-checked="${autoHideOn ? 'true' : 'false'}" data-action="toggleSetting" data-field="autoHideCoveredFloors"></div>
            </div>
          </div>
          <div class="eg-toggle-row eg-row">
            <div>
              <strong>遇拒答来源自动跳过继续（不隐藏跳过项）</strong>
              <div class="eg-toggle-sub">回填遇到拒答或空结果时记录上方跳过诊断并继续后续批次，跳过楼层绝不自动打小幽灵</div>
            </div>
            <div class="eg-switch ${skipRefusedOn ? 'on' : ''}" role="switch" aria-checked="${skipRefusedOn ? 'true' : 'false'}" data-action="toggleSetting" data-field="skipRefusedSources"></div>
          </div>
        </div>

        <div class="eg-panel-card eg-card" style="margin-top:16px;">
          <h3>
            <span>📐 批量与正文提取规则</span>
            <span style="font-size:12px;opacity:.7;font-weight:normal;">仅过滤助手楼层，玩家输入原样保留</span>
          </h3>
          <div class="eg-field">
            <span>单批输入 Token 预算（0 = 自动）</span>
            <input class="eg-text-pole" type="number" min="0" max="200000" step="1000" data-config-field="backfillBatchTokens" value="${escapeHtml(backfillBatchTokens)}" placeholder="0 = 自动（大模型最高 100000）">
            <div class="eg-toggle-sub">填 0 按模型自动分批（主流大模型默认最高 10 万 tokens），也可手动输入 1500～200000；遇截断或限流会自动二分拆小重试。</div>
          </div>
          <div class="eg-field">
            <span>单次请求超时（秒）</span>
            <input class="eg-text-pole" type="number" min="0" max="3600" step="30" data-config-field="summaryTimeoutSec" value="${escapeHtml(summaryTimeoutSec)}" placeholder="600（填 0 不限制）">
            <div class="eg-toggle-sub">默认 600 秒（10 分钟），适配 4C 等慢思考模型；填 0 表示不限制（可随时点停止中断）。同时作用于历史提取与合并整理旧事件。</div>
          </div>
          <div class="eg-ops-grid">
            <div class="eg-field" style="margin-bottom:0;">
              <span>包含标签 (includeTags)</span>
              <input class="eg-text-pole" type="text" data-config-field="includeTags" value="${escapeHtml(s.includeTags || '')}" placeholder="如：story, 正文（逗号分隔）">
            </div>
            <div class="eg-field" style="margin-bottom:0;">
              <span>排除标签 (excludeTags)</span>
              <input class="eg-text-pole" type="text" data-config-field="excludeTags" value="${escapeHtml(s.excludeTags || '')}" placeholder="如：ta_plan, ta_status（逗号分隔）">
            </div>
            <div class="eg-field" style="margin-bottom:0;">
              <span>正文提取正则 (includeRegex)</span>
              <textarea class="eg-text-pole" rows="2" data-config-field="includeRegex" placeholder="每行一条正则，如 /&lt;story&gt;([\\s\\S]*?)&lt;\\/story&gt;/gi">${escapeHtml(s.includeRegex || '')}</textarea>
            </div>
            <div class="eg-field" style="margin-bottom:0;">
              <span>删除正则 (excludeRegex)</span>
              <textarea class="eg-text-pole" rows="2" data-config-field="excludeRegex" placeholder="每行一条正则，如 /\\[第\\d+楼.*?\\]/g">${escapeHtml(s.excludeRegex || '')}</textarea>
            </div>
          </div>
        </div>

        <div class="eg-panel-card eg-card" style="margin-top:16px;">
          <h3>
            <span>🔍 选楼提取规则预览</span>
            <span style="font-size:12px;opacity:.7;font-weight:normal;">核对指定楼层在实时建图与检索中的实际正文</span>
          </h3>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <label style="display:flex;align-items:center;gap:6px;font-size:13px;">
              <span>楼层编号：</span>
              <input class="eg-text-pole" type="number" min="0" data-preview-field="floor" data-role="previewFloor" value="0" style="width:84px;padding:6px 8px;">
            </label>
            <button class="eg-btn eg-btn-ghost" type="button" data-action="previewFloor" data-role="previewFloorRule">预览此楼</button>
            <span class="eg-badge" data-preview="statusBadge" data-role="statusBadge" style="display:none;"></span>
          </div>
          <div class="egm-preview-reason" data-preview="reasonBox" data-role="reasonBox" style="display:none;padding:8px 12px;border-radius:6px;font-size:12px;line-height:1.4;"></div>
          <div class="eg-ops-grid">
            <div>
              <div style="font-size:12px;font-weight:600;margin-bottom:4px;opacity:.85;">原始文本 (raw)</div>
              <textarea class="eg-text-pole" data-preview="raw" data-role="previewRaw" rows="5" readonly style="width:100%;box-sizing:border-box;font-family:monospace;font-size:12px;resize:vertical;" placeholder="点击「预览此楼」查看该楼原始消息"></textarea>
            </div>
            <div>
              <div style="font-size:12px;font-weight:600;margin-bottom:4px;opacity:.85;">实际输入 (text)</div>
              <textarea class="eg-text-pole" data-preview="text" data-role="previewText" rows="5" readonly style="width:100%;box-sizing:border-box;font-family:monospace;font-size:12px;resize:vertical;" placeholder="经过规则过滤后实际用于建图与查询的正文"></textarea>
            </div>
          </div>
        </div>

        ${legacyVectorBarHtml(inspector)}

        <div class="eg-panel-card eg-card" data-state="reindexBar" style="margin-top:16px;flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap;" ${vectorEnabled ? '' : 'hidden'}>
          <span style="font-size:13px;opacity:.85;">已启用向量检索时，可为历史记忆补充语义向量索引</span>
          <button class="eg-btn eg-btn-ghost" data-action="reindex" type="button" ${!state.hasChat || state.running ? 'disabled' : ''}>为旧记忆补齐向量</button>
        </div>

        ${(() => {
            const detected = actions?.detectShujukuSources?.() || {};
            const online = Boolean(detected.onlineAvailable);
            return `
        <div class="eg-panel-card eg-card eg-shujuku-card">
          <h3>
            <span>🐉 从龙血玄黄·数据库（shujuku）导入</span>
            <span class="eg-badge ${online ? 'eg-badge-ep' : 'eg-badge-mono'}" data-wb="shujukuSourceBadge">${online ? '🟢 检测到在线 API' : '支持 JSON / 离线快照'}</span>
          </h3>
          <div class="eg-toggle-sub">将龙血数据库中的时间地点、主角档案、人物状态、关系与纪要/任务迁移到哈罗三层记忆库（支持 0 Token 极速直导与 AI 补全知情边界）。</div>
          <div class="eg-shujuku-actions">
            <button class="eg-btn eg-btn-accent-soft" type="button" data-action="shujukuLoadOnline">⚡ 实时读取龙血数据库</button>
            <button class="eg-btn eg-btn-ghost" type="button" data-action="shujukuLoadChat">💬 从当前聊天捞取遗留快照</button>
            <button class="eg-btn eg-btn-ghost" type="button" data-action="shujukuLoadJsonFile">📂 上传龙血导出 JSON</button>
            <input type="file" accept=".json" data-wb="shujukuFileInput" hidden>
          </div>

          <div class="eg-shujuku-preview" data-wb="shujukuPreviewBox" hidden>
            <div class="eg-shujuku-summary" data-wb="shujukuSummary"></div>
            <div class="eg-field" data-wb="shujukuIsolationWrap" hidden>
              <span>数据隔离标签</span>
              <select class="eg-text-pole" data-wb="shujukuIsolationSelect"></select>
            </div>
            <div class="eg-shujuku-warn" data-wb="shujukuWarnings" hidden></div>
            <div class="eg-shujuku-sheet-head">
              <span>待导入表勾选清单</span>
              <span style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="eg-btn eg-btn-ghost" type="button" data-action="shujukuSelectAll">全选</button>
                <button class="eg-btn eg-btn-ghost" type="button" data-action="shujukuSelectNone">取消全选</button>
              </span>
            </div>
            <div class="eg-shujuku-sheet-list" data-wb="shujukuSheetList"></div>
            <div class="eg-field">
              <span>导入模式</span>
              <select class="eg-text-pole" data-wb="shujukuModeSelect">
                <option value="direct">⚡ 0 Token 极速直导（原样搬运底表，不耗费 AI 额度）</option>
                <option value="ai">🤖 AI 阅读纪要转写为哈罗摘要与知情记忆（自动判断主角与 NPC 知情）</option>
              </select>
            </div>
            <div class="eg-field" data-wb="shujukuKnowerWrap">
              <span>知情者分配策略</span>
              <select class="eg-text-pole" data-wb="shujukuKnowerMode">
                <option value="mentioned">按行内提及角色自动分配（推荐）</option>
                <option value="all_npcs">全部现有角色均已知</option>
                <option value="narrator">仅主角与旁白背景</option>
              </select>
            </div>
            <label class="eg-baibai-checkbox" data-wb="shujukuAiOptsWrap" hidden>
              <input type="checkbox" data-wb="shujukuCreateEpisodes" checked>
              <span>📦 自动将含多条细节的纪要折叠为哈罗「大事件摘要」卡片（点开可看细节，严守知情隔离）</span>
            </label>
            <div class="eg-field">
              <span>在场角色识别</span>
              <select class="eg-text-pole" data-wb="shujukuPresenceMode">
                <option value="auto_latest">🎯 自动从最新楼层正文识别在场人物（推荐）</option>
                <option value="all_absent">⚪ 全部先设为离场（等下轮对话自动更新）</option>
                <option value="table_flag">📋 仅按表格「是否离场=否」同步</option>
              </select>
            </div>
            <div class="eg-hint-text" data-wb="shujukuProgress" hidden></div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="eg-btn eg-btn-accent" type="button" data-action="shujukuRunImport">确认导入到哈罗</button>
              <button class="eg-btn eg-btn-ghost" type="button" data-action="shujukuClosePreview">取消预览</button>
            </div>
          </div>

          <div class="eg-shujuku-result" data-wb="shujukuResultBox" hidden></div>
        </div>`;
        })()}

        ${(() => {
            const baibaiDetected = actions?.detectBaiBaiImport?.() || {};
            const baibaiBadge = formatBaiBaiSourceBadge(baibaiDetected);
            const conflictMode = baibaiDraft.conflictMode || 'skip_covered';
            const includeVars = Boolean(baibaiDraft.includeVars);
            return `
        <div class="eg-panel-card eg-card eg-shujuku-card eg-baibai-card">
          <h3>
            <span>📖 从柏宝书导入（当前聊天在线读取）</span>
            <span class="eg-badge ${baibaiBadge.active ? 'eg-badge-ep' : 'eg-badge-mono'}" data-wb="baibaiSourceBadge">${escapeHtml(baibaiBadge.text)}</span>
          </h3>
          <div class="eg-toggle-sub">仅在线读取当前聊天有效叶子（不导入 L1/L2 压缩总结，跳过番外楼与串页旧叶子）。</div>
          <div class="eg-baibai-options">
            <label class="eg-baibai-radio">
              <input type="radio" name="eg-baibai-conflict" value="skip_covered" ${conflictMode === 'skip_covered' ? 'checked' : ''}>
              <span>仅补空白楼层（推荐）</span>
            </label>
            <label class="eg-baibai-radio">
              <input type="radio" name="eg-baibai-conflict" value="overwrite_baibai" ${conflictMode === 'overwrite_baibai' ? 'checked' : ''}>
              <span>覆盖此前柏宝书导入（保留哈罗已有记忆与手改状态）</span>
            </label>
            <label class="eg-baibai-radio">
              <input type="radio" name="eg-baibai-conflict" value="replace_all" ${conflictMode === 'replace_all' ? 'checked' : ''}>
              <span>清空本聊图谱后重导</span>
            </label>
          </div>
          <label class="eg-baibai-check" for="eg_baibai_include_vars">
            <input type="checkbox" id="eg_baibai_include_vars" ${includeVars ? 'checked' : ''}>
            <span>附带导入自定义变量终态摘要（仅背景，不生成知情边）</span>
          </label>
          <div class="eg-shujuku-actions">
            <button class="eg-btn eg-btn-ghost" type="button" data-action="previewBaiBaiImport">🔍 扫描预览</button>
            <button class="eg-btn eg-btn-accent" type="button" data-action="runBaiBaiImport">确认导入当前聊天</button>
          </div>
          <div class="eg-shujuku-preview" data-wb="baibaiPreviewBox" hidden>
            <div class="eg-shujuku-summary" data-wb="baibaiPreviewSummary"></div>
            <div class="eg-shujuku-warn" data-wb="baibaiPreviewWarnings" hidden></div>
          </div>
          <div class="eg-shujuku-result" data-wb="baibaiResultBox" hidden></div>
        </div>`;
        })()}
      </div>
    </div>`;
}
function settingsTabHtml(state = {}) {
    const s = state.settings || {};
    const speakerMode = s.speakerMode || 'follow';
    const activeSpeaker = String(s.activeSpeaker || '');
    const isolationMode = s.isolationMode || 'cache_friendly';
    const recentWindowSize = Number(s.recentWindowSize) || 16;
    const topK = Number(s.topK) || 8;
    const maxPromptChars = Number(s.maxPromptChars) || 3200;
    const maskAbsentHistory = s.maskAbsentHistory !== false;
    const hideUnresolvedLedger = Boolean(s.hideUnresolvedLedger);
    const showHaroFab = s.showHaroFab !== false;
    const statusBarEnabled = s.statusBarEnabled !== false;
    const statusBarDisplayMode = s.statusBarDisplayMode === 'floating' ? 'floating' : 'docked';

    return `
    <div class="eg-tab-body" data-tabpanel="settings" role="tabpanel">
      <div class="eg-ops-scroll">
        <div class="eg-panel-card eg-card" style="margin-bottom:16px;">
          <h3>🔌 摘要与增强接口</h3>
          <div class="egm-apis">
            ${apiFields('summary', '回填总结接口', state.summaryApi, state.apiKeyState?.summary)}
            ${apiFields('vector', '同义词向量增强', state.vectorApi, state.apiKeyState?.vector)}
          </div>
        </div>

        <div class="eg-ops-grid">
          <div class="eg-panel-card eg-card">
            <h3>⚙️ 记忆与防串戏规则</h3>
            <div class="eg-field">
              <span>视角模式</span>
              <select class="eg-text-pole" data-config-field="speakerMode">
                <option value="follow" ${speakerMode === 'follow' ? 'selected' : ''}>自动跟随（智能识别群像）</option>
                <option value="scene" ${speakerMode === 'scene' ? 'selected' : ''}>群像同台</option>
                <option value="manual" ${speakerMode === 'manual' ? 'selected' : ''}>手动锁定单角色</option>
              </select>
            </div>
            <div class="eg-field" data-config="activeSpeaker" ${speakerMode === 'manual' ? '' : 'hidden'}>
              <span>锁定角色名</span>
              <input class="eg-text-pole" type="text" data-config-field="activeSpeaker" value="${escapeHtml(activeSpeaker)}" placeholder="输入要锁定的角色名">
            </div>
            <div class="eg-field">
              <span>防读心强度</span>
              <select class="eg-text-pole" data-config-field="isolationMode">
                <option value="cache_friendly" ${isolationMode === 'cache_friendly' ? 'selected' : ''}>缓存优先软隔离（推荐）</option>
                <option value="strict" ${isolationMode === 'strict' ? 'selected' : ''}>严格物理遮蔽</option>
              </select>
            </div>
            <div class="eg-field">
              <span>保留近期原文（楼）</span>
              <input class="eg-text-pole" type="number" min="4" max="64" data-config-field="recentWindowSize" value="${escapeHtml(recentWindowSize)}">
            </div>
            <div class="eg-field">
              <span>单次召回上限（条）</span>
              <input class="eg-text-pole" type="number" min="1" max="24" data-config-field="topK" value="${escapeHtml(topK)}">
            </div>
            <div class="eg-field">
              <span>注入字数上限</span>
              <input class="eg-text-pole" type="number" min="400" max="32000" step="100" data-config-field="maxPromptChars" value="${escapeHtml(maxPromptChars)}">
            </div>
            <div class="eg-toggle-row eg-row">
              <div>
                <strong>遮蔽不在场历史楼层</strong>
                <div class="eg-toggle-sub">防止不在场角色直接看到其他场景原文对话</div>
              </div>
              <div class="eg-switch ${maskAbsentHistory ? 'on' : ''}" role="switch" aria-checked="${maskAbsentHistory ? 'true' : 'false'}" data-action="toggleSetting" data-field="maskAbsentHistory"></div>
            </div>
            <div class="eg-toggle-row eg-row">
              <div>
                <strong>归档隐藏【当前未决定事项】</strong>
                <div class="eg-toggle-sub">不向提示词注入未结悬念账本</div>
              </div>
              <div class="eg-switch ${hideUnresolvedLedger ? 'on' : ''}" role="switch" aria-checked="${hideUnresolvedLedger ? 'true' : 'false'}" data-action="toggleSetting" data-field="hideUnresolvedLedger"></div>
            </div>
            <div class="eg-toggle-row eg-row">
              <div>
                <strong>显示哈罗悬浮球</strong>
                <div class="eg-toggle-sub">在聊天界面保留可拖拽贴边吸附的快捷入口</div>
              </div>
              <div class="eg-switch ${showHaroFab ? 'on' : ''}" role="switch" aria-checked="${showHaroFab ? 'true' : 'false'}" data-action="toggleSetting" data-field="showHaroFab"></div>
            </div>
            <div class="eg-toggle-row eg-row">
              <div>
                <strong>聊天区动态状态栏（顶部可折叠）</strong>
                <div class="eg-toggle-sub">在聊天区顶部实时展示时间、地点、在场角色状态与关系抽屉</div>
              </div>
              <div class="eg-switch ${statusBarEnabled ? 'on' : ''}" role="switch" aria-checked="${statusBarEnabled ? 'true' : 'false'}" data-action="toggleSetting" data-field="statusBarEnabled"></div>
            </div>
            <div class="eg-row" style="display:flex;flex-direction:column;gap:6px;padding:8px 0;border-top:1px solid var(--eg-border);">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <div>
                  <strong>状态栏显示方式</strong>
                  <div class="eg-toggle-sub">可切换为可拖动悬浮窗，避免被顶部美化主题遮挡</div>
                </div>
                <button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="resetStatusBarFloatingPos">重置悬浮位置</button>
              </div>
              <select class="eg-text-pole" data-cfg="statusBarDisplayMode">
                <option value="docked" ${statusBarDisplayMode === 'docked' ? 'selected' : ''}>顶部停靠（默认）</option>
                <option value="floating" ${statusBarDisplayMode === 'floating' ? 'selected' : ''}>自由悬浮窗（防顶栏美化遮挡，可拖动）</option>
              </select>
            </div>
          </div>

          <div class="eg-panel-card eg-card">
            <h3>💾 数据备份与重置</h3>
            <div class="eg-hint-text" data-state="backendSync" style="margin-bottom:8px;font-size:12px;">酒馆后端同步状态：${escapeHtml(formatBackendSyncText(state.inspector))}</div>
            <div class="eg-toggle-sub" style="margin-bottom:12px;">每次记忆更新自动同步轻量正文到酒馆后端聊天存档；导出 .json 可额外保留完整向量。</div>
            <div style="display:flex;gap:8px;flex-direction:column;">
              <button class="eg-btn eg-btn-accent" type="button" data-action="exportCompact">导出记忆备份 (.json)</button>
              <button class="eg-btn eg-btn-ghost" type="button" data-action="importFile">导入记忆备份</button>
              <input type="file" accept=".json" data-wb="importFileInput" hidden>
              <button class="eg-btn eg-btn-danger" type="button" data-action="clearChat">清空本聊记忆</button>
            </div>
          </div>
        </div>
      </div>
    </div>`;
}
function draft(kind) {
    const section = root()?.querySelector(`[data-api="${kind}"]`);
    const value = field => section?.querySelector(`[data-field="${field}"]`)?.value || '';
    const config = { mode: value('mode') };
    if (kind === 'summary') {
        config.profileId = value('profileId');
        const prefix = value('customSystemPrefix').trim();
        if (prefix) config.customSystemPrefix = prefix;
        const rpmRaw = section?.querySelector('[data-api-field="maxRpm"]')?.value;
        const intervalRaw = section?.querySelector('[data-api-field="minIntervalSec"]')?.value;
        const parsedRpm = (rpmRaw === undefined || rpmRaw === null || String(rpmRaw).trim() === '')
            ? 2
            : Number(rpmRaw);
        const parsedInterval = (intervalRaw === undefined || intervalRaw === null || String(intervalRaw).trim() === '')
            ? 20
            : Number(intervalRaw);
        config.maxRpm = Number.isFinite(parsedRpm) ? Math.max(0, Math.min(120, Math.round(parsedRpm))) : 2;
        config.minIntervalSec = Number.isFinite(parsedInterval) ? Math.max(0, Math.min(300, Math.round(parsedInterval))) : 20;
    }
    if (config.mode === 'openai-compatible') {
        config.apiFormat = value('apiFormat') || 'auto';
        config.baseUrl = value('baseUrl').trim();
        config.model = value('model').trim();
        config.rememberSession = Boolean(section.querySelector('[data-field="rememberSession"]')?.checked);
        const key = value('apiKey');
        config.apiKey = key || (section.querySelector('[data-field="clearKey"]')?.checked ? null : undefined);
    }
    return config;
}

function updateApiVisibility(section) {
    if (!section) return;
    const mode = section.querySelector('[data-field="mode"]')?.value;
    const custom = section.querySelector('[data-config="custom"]');
    const profile = section.querySelector('[data-config="profile"]');
    const tavernHint = section.querySelector('[data-config="tavern-hint"]');
    if (custom) custom.hidden = mode !== 'openai-compatible';
    if (profile) profile.hidden = mode !== 'profile';
    if (tavernHint) tavernHint.hidden = mode !== 'tavern';
    const apiFormat = section.querySelector('[data-field="apiFormat"]')?.value || 'auto';
    const baseUrlInput = section.querySelector('[data-field="baseUrl"]');
    if (baseUrlInput) baseUrlInput.placeholder = baseUrlPlaceholder(apiFormat);

    const kind = section.dataset?.api || section.querySelector('[data-key-state]')?.dataset?.keyState;
    syncApiKeyStateUi(section, kind ? actions?.getState?.()?.apiKeyState?.[kind] : undefined);

    const test = section.querySelector('[data-action="test"]');
    if (test) test.disabled = mode === 'disabled';
}

function renderNarratorCandidates(panel, state) {
    const section = panel.querySelector('[data-wb="narratorBackground"]');
    if (!section?.open) return;
    const list = section.querySelector('[data-wb="narratorCandidates"]');
    const chatId = state.inspector?.chatId;
    if (!state.hasChat || !chatId) {
        list.textContent = '请先打开聊天';
        return;
    }
    const candidates = actions.listNarratorCandidates(chatId);
    list.innerHTML = candidates.map(fact => `<p>${fact.isSecret ? '【秘密】' : ''}${escapeHtml(fact.content)}
      <button type="button" class="menu_button" data-action="toggleNarratorBackground"
        data-chat-id="${escapeHtml(chatId)}" data-fact-id="${escapeHtml(fact.id)}"
        data-enabled="${fact.enabled}" data-secret="${fact.isSecret}" ${state.running ? 'disabled' : ''}>
        ${fact.enabled ? '撤销背景' : '设为背景'}</button></p>`).join('') || '当前没有未归属或已设为背景的事实';
}


let npcSearchQuery = '';
let npcSortMode = 'active'; // active, count, name
let bgCollapsed = false;
let mobileHeaderCollapsed = false;

const STORAGE_KEY_MOBILE_HEADER_COLLAPSED = 'epistemic_graph_mobile_header_collapsed';

function getSavedMobileHeaderCollapsed() {
    try {
        if (typeof localStorage !== 'undefined' && localStorage?.getItem) {
            return localStorage.getItem(STORAGE_KEY_MOBILE_HEADER_COLLAPSED) === '1';
        }
    } catch { /* ignore */ }
    return false;
}

function setSavedMobileHeaderCollapsed(val) {
    try {
        if (typeof localStorage !== 'undefined' && localStorage?.setItem) {
            localStorage.setItem(STORAGE_KEY_MOBILE_HEADER_COLLAPSED, val ? '1' : '0');
        }
    } catch { /* ignore */ }
}

try {
    mobileHeaderCollapsed = getSavedMobileHeaderCollapsed();
} catch { /* ignore */ }

function collectWorkbenchNpcs(npcs, inspector) {
    const activeRaw = Array.isArray(npcs) ? npcs : [];
    const archivedRaw = Array.isArray(inspector?.archivedNpcs) ? inspector.archivedNpcs : [];
    const archivedIds = new Set(archivedRaw.map(a => a?.id).filter(Boolean));
    const map = new Map();
    for (const n of activeRaw) {
        if (!n?.id) continue;
        const isArchived = Boolean(n.isArchived || n.archived) || archivedIds.has(n.id);
        if (isArchived) archivedIds.add(n.id);
        map.set(n.id, { ...n, isArchived });
    }
    for (const a of archivedRaw) {
        if (!a?.id) continue;
        const prev = map.get(a.id);
        map.set(a.id, { ...(prev || {}), ...a, isArchived: true });
    }
    return [...map.values()];
}

function syncSearchClearButtons(panel) {
    if (!panel) return;
    panel.querySelectorAll('[data-wb="npcSearch"]').forEach(inp => {
        inp.closest('.eg-search-box')?.querySelector('.eg-search-clear')?.classList.toggle('visible', Boolean(npcSearchQuery));
    });
    panel.querySelectorAll('[data-wb="search"]').forEach(inp => {
        inp.closest('.eg-search-box')?.querySelector('.eg-search-clear')?.classList.toggle('visible', Boolean(memorySearchQuery));
    });
}

function renderNpcLists(panel, state, npcs, inspector) {
    const q = npcSearchQuery.trim().toLowerCase();
    const allNpcs = collectWorkbenchNpcs(npcs, inspector);
    const scenePresent = new Set(inspector.sceneParticipation?.present || []);
    const sceneListeners = new Set(inspector.sceneParticipation?.heardPlayer || []);
    const uniqueCoreFactIds = new Set();
    let fallbackCoreSum = 0;
    let hasInspectedItems = false;

    let list = allNpcs.map(n => {
        const ins = actions?.inspectNpc?.(n.id);
        const items = Array.isArray(ins?.items) ? ins.items : null;
        let count = Number(n.factCount) || 0;
        let coreCount = Number(n.coreCount) || 0;
        let recentFloor = 0;
        if (items) {
            hasInspectedItems = true;
            count = items.length;
            coreCount = 0;
            for (const m of items) {
                const floor = Number(m?.messageId || 0);
                if (floor > recentFloor) recentFloor = floor;
                if (m?.isCore) {
                    coreCount++;
                    if (m.factId) uniqueCoreFactIds.add(m.factId);
                    else fallbackCoreSum++;
                }
            }
        } else {
            fallbackCoreSum += coreCount;
        }
        const sceneRole = !n.isArchived && (scenePresent.has(n.id) ? '在场' : sceneListeners.has(n.id) ? '直接听到玩家发言' : '');
        return {
            ...n,
            sceneRole,
            name: n.name || n.id || '未知角色',
            count,
            coreCount,
            recentFloor,
            aliasStr: (n.aliases || []).join(', '),
            group: n.isArchived ? 'background' : (sceneRole ? 'active' : 'major')
        };
    });

    if(q) {
      list = list.filter(n => n.name.toLowerCase().includes(q) || n.aliasStr.toLowerCase().includes(q) || (n.role||'').toLowerCase().includes(q));
    }

    if (npcSortMode === 'active') {
      list.sort((a, b) => b.recentFloor - a.recentFloor || b.count - a.count);
    } else if (npcSortMode === 'count') {
      list.sort((a, b) => b.count - a.count);
    } else {
      list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'));
    }

    const renderGroup = (title, items, collapsible = false) => {
      if (!items.length) return '';
      const isHidden = collapsible && bgCollapsed && !q;
      let block = `
        <div class="eg-npc-group-header ${collapsible ? 'collapsible' : ''}" ${collapsible ? 'data-action="toggleBgGroup"' : ''}>
          <span>${title} (${items.length})</span>
          ${collapsible ? `<span>${isHidden ? '展开 ▾' : '收起 ▴'}</span>` : ''}
        </div>
      `;
      if (!isHidden) {
        block += items.map(n => {
          const isOnline = n.group === 'active';
          return `
            <button type="button" class="eg-npc-row ${selectedNpcId === n.id ? 'active' : ''}" data-action="selectNpc" data-npc-id="${escapeHtml(n.id)}">
              <div class="eg-npc-avatar">
                ${escapeHtml(n.name.slice(0, 1))}
                ${isOnline ? '<span class="eg-online-dot" title="本场参与"></span>' : ''}
              </div>
              <div class="eg-npc-info">
                <div class="eg-npc-name-line">
                  <span class="eg-npc-name-text">${escapeHtml(n.name)}</span>
                  ${n.sceneRole ? `<span class="eg-role-chip">${escapeHtml(n.sceneRole)}</span>` : ''}
                  ${n.role ? `<span class="eg-role-chip">${escapeHtml(n.role)}</span>` : ''}
                </div>
                <div class="eg-npc-sub-line">${[escapeHtml(n.aliasStr), n.recentFloor ? `记忆 #${n.recentFloor}楼` : ''].filter(Boolean).join(' · ')}</div>
              </div>
              <div class="eg-npc-metrics">
                <span class="eg-count-pill">${n.count}</span>
                ${n.coreCount ? `<span class="eg-core-mini">⭐${n.coreCount}</span>` : ''}
              </div>
            </button>
          `;
        }).join('');
      }
      return block;
    };

    const protagonist = inspector?.protagonist && typeof inspector.protagonist.name === 'string' && inspector.protagonist.name.trim()
        ? inspector.protagonist
        : null;

    let html = '';
    if (!q) {
      const allInspected = typeof actions?.inspectAllFacts === 'function' ? actions.inspectAllFacts() : null;
      const allInspectedItems = Array.isArray(allInspected?.items) ? allInspected.items : null;
      let allCore = 0;
      let allTotal = null;
      if (allInspectedItems) {
        allTotal = Number.isFinite(Number(allInspected?.totalCount)) ? Number(allInspected.totalCount) : allInspectedItems.length;
        const allCoreIds = new Set();
        let allCoreFallback = 0;
        for (const m of allInspectedItems) {
          if (m?.isCore) {
            if (m.factId) allCoreIds.add(m.factId);
            else allCoreFallback++;
          }
        }
        allCore = allCoreIds.size + allCoreFallback;
      } else {
        allCore = hasInspectedItems
            ? (uniqueCoreFactIds.size + fallbackCoreSum)
            : list.reduce((s, a) => s + a.coreCount, 0);
      }
      html += `
        <button type="button" class="eg-npc-row ${selectedNpcId === '__ALL__' ? 'active' : ''}" data-action="selectNpc" data-npc-id="__ALL__">
          <div class="eg-npc-avatar is-all">🧭</div>
          <div class="eg-npc-info">
            <div class="eg-npc-name-line"><span class="eg-npc-name-text">全部角色时间线</span></div>
            <div class="eg-npc-sub-line">全局检索 · 跨视角查核心与事件</div>
          </div>
          <div class="eg-npc-metrics">
            ${allTotal !== null ? `<span class="eg-count-pill">${allTotal}</span>` : ''}
            ${allCore ? `<span class="eg-core-mini">⭐${allCore}</span>` : ''}
          </div>
        </button>
      `;
    }

    if (protagonist) {
      const pName = protagonist.name.trim();
      const matchesProtagonist = !q || pName.toLowerCase().includes(q) || '主角'.includes(q) || '主角视角'.includes(q);
      if (matchesProtagonist) {
        const pFactCount = Number(protagonist.factCount) || 0;
        const pSoloCount = Number(protagonist.soloCount) || 0;
        const pCoreCount = Number(protagonist.coreCount) || 0;
        html += `
          <button type="button" class="eg-npc-row eg-npc-item eg-npc-protagonist ${selectedNpcId === '__USER__' ? 'active' : ''}" data-action="selectNpc" data-npc-id="__USER__">
            <div class="eg-npc-avatar is-protagonist">${escapeHtml(pName.slice(0, 1))}</div>
            <div class="eg-npc-info">
              <div class="eg-npc-name-line"><span class="eg-npc-name-text">🧑 主角视角 · ${escapeHtml(pName)}</span></div>
              <div class="eg-npc-sub-line">主角经历与独行记忆${pSoloCount > 0 ? ` · 独行 ${pSoloCount} 条` : ''}</div>
            </div>
            <div class="eg-npc-metrics">
              <span class="eg-count-pill">${pFactCount}</span>
              ${pCoreCount > 0 ? `<span class="eg-core-mini">⭐${pCoreCount}</span>` : ''}
            </div>
          </button>
        `;
      }
    }

    if (q || npcSortMode !== 'active') {
      html += renderGroup(q ? '搜索匹配角色' : '角色列表', list, false);
    } else {
      html += renderGroup('🟢 当前在场 · 本场参与', list.filter(n => n.group === 'active'), false);
      html += renderGroup('⚪ 离场角色', list.filter(n => n.group === 'major'), false);
      html += renderGroup('背景与路人', list.filter(n => n.group === 'background'), true);
    }
    
    const desktopList = panel.querySelector('[data-wb="desktopNpcList"]');
    if (desktopList) desktopList.innerHTML = html || '<div class="eg-empty-state">没有找到匹配的角色</div>';
    const mobileList = panel.querySelector('[data-wb="mobileNpcList"]');
    if (mobileList) mobileList.innerHTML = html || '<div class="eg-empty-state">没有找到匹配的角色</div>';
    
    // Quick strip for mobile: present first, then absent; NO duplicate first-char prefix
    const quickStrip = panel.querySelector('[data-wb="mobileQuickStrip"]');
    if (quickStrip) {
      const quickPresent = list.filter(n => n.group === 'active');
      const quickAbsent = list.filter(n => n.group === 'major');
      const quickCandidates = [...quickPresent, ...quickAbsent].slice(0, 6);
      const protagonistQuickChip = protagonist
        ? `<button type="button" class="eg-quick-chip eg-quick-chip--protagonist ${selectedNpcId === '__USER__' ? 'active' : ''}" data-action="selectNpc" data-npc-id="__USER__">🧑 ${escapeHtml(protagonist.name.trim())} (${Number(protagonist.factCount) || 0})</button>`
        : '';
      quickStrip.innerHTML = `
        <button type="button" class="eg-quick-chip ${selectedNpcId === '__ALL__' ? 'active' : ''}" data-action="selectNpc" data-npc-id="__ALL__">🧭 全部</button>
      ` + protagonistQuickChip + quickCandidates.map(n => {
        const dot = n.group === 'active' ? '🟢 ' : '⚪ ';
        return `<button type="button" class="eg-quick-chip ${selectedNpcId === n.id ? 'active' : ''}" data-action="selectNpc" data-npc-id="${escapeHtml(n.id)}">${dot}${escapeHtml(n.name)} (${n.count})</button>`;
      }).join('');
    }
    
    // Labels
    const countLabel = `${list.length} 人`;
    panel.querySelectorAll('[data-wb="npcCountLabel"]').forEach(el => el.textContent = countLabel);
    const mLabel = panel.querySelector('[data-wb="mobilePickerLabel"]');
    if (mLabel) {
      if (selectedNpcId === '__ALL__') mLabel.textContent = `🧭 全部角色时间线（${list.length}人）`;
      else if (selectedNpcId === '__USER__' && protagonist) mLabel.textContent = `🧑 主角视角 · ${protagonist.name.trim()}（${Number(protagonist.factCount) || 0}条记忆）`;
      else {
        const curr = list.find(n=>n.id===selectedNpcId);
        if(curr) mLabel.textContent = `👤 ${curr.name}（${curr.count}条记忆）`;
      }
    }
}

function getPanelStatusSnapshot(state = {}) {
    if (typeof actions?.getStatusSnapshot === 'function') {
        try {
            const snap = actions.getStatusSnapshot();
            if (snap && typeof snap === 'object') return snap;
        } catch { /* ignore */ }
    }
    const inspector = state.inspector || {};
    return {
        storyTime: inspector.timeAnchor?.currentLabel || '',
        location: '',
        protagonist: inspector.protagonist || null,
        npcs: Array.isArray(inspector.npcs) ? inspector.npcs : [],
        presentNpcIds: Array.isArray(inspector.sceneParticipation?.present) ? inspector.sceneParticipation.present : [],
        relations: [],
        coreFacts: []
    };
}

function renderProfileCardHtml({ isAllView, isProtagonistView, selectedNpcId, curNpc, snap, allNpcs }) {
    const protagonist = snap?.protagonist || null;
    const presentSet = new Set(Array.isArray(snap?.presentNpcIds) ? snap.presentNpcIds : []);
    const allRelations = Array.isArray(snap?.relations) ? snap.relations : [];

    if (isAllView) {
        const overviewItems = [];
        if (protagonist && protagonist.name) {
            const summary = [protagonist.location ? `📍${protagonist.location}` : '', protagonist.mood || protagonist.state || ''].filter(Boolean).join(' · ') || '主角状态';
            overviewItems.push(`<button type="button" class="eg-all-status-chip is-protag" data-action="selectNpc" data-npc-id="__USER__"><span class="eg-all-status-name">🧑 ${escapeHtml(protagonist.name)}</span><span class="eg-all-status-sub">${escapeHtml(summary)}</span></button>`);
        }
        const snapNpcs = Array.isArray(snap?.npcs) && snap.npcs.length > 0 ? snap.npcs : allNpcs.filter(n => !n.isArchived);
        for (const n of snapNpcs.slice(0, 10)) {
            if (!n?.id) continue;
            const isPres = typeof n.isPresent === 'boolean' ? n.isPresent : presentSet.has(n.id);
            const summary = [n.location && n.location !== snap?.location ? `📍${n.location}` : '', n.mood || n.state || ''].filter(Boolean).join(' · ');
            overviewItems.push(`<button type="button" class="eg-all-status-chip ${isPres ? 'is-present' : 'is-absent'}" data-action="selectNpc" data-npc-id="${escapeHtml(n.id)}"><span class="eg-all-status-name">${isPres ? '🟢' : '⚪'} ${escapeHtml(n.name || n.id)}</span>${summary ? `<span class="eg-all-status-sub">${escapeHtml(summary)}</span>` : ''}</button>`);
        }
        if (overviewItems.length === 0 && allRelations.length === 0) return '';
        const totalCount = overviewItems.length;
        const collapsedMeta = [snap?.location ? `📍 ${snap.location}` : '', snap?.storyTime ? `🕒 ${snap.storyTime}` : ''].filter(Boolean).join(' · ');
        const hasAnyManualOverride = Boolean(
            (Array.isArray(protagonist?.overriddenFields) && protagonist.overriddenFields.length > 0) ||
            (Array.isArray(snap?.npcs) && snap.npcs.some(n => Array.isArray(n?.overriddenFields) && n.overriddenFields.length > 0)) ||
            allRelations.some(r => r?.overridden)
        );
        return `
        <section class="eg-profile-card eg-profile-card--all" data-wb="allStatusOverview">
          <div class="eg-fold-sec" data-wb="allStatusFoldSec">
            <div class="eg-fold-head" data-action="toggleAllStatusFold" role="button" tabindex="0" aria-expanded="${!panelAllStatusCollapsed ? 'true' : 'false'}">
              <div class="eg-fold-left">
                <span class="eg-fold-title">📋 全员状态速览（${totalCount} 人）</span>
                ${panelAllStatusCollapsed && collapsedMeta ? `<span class="eg-fold-summary">${escapeHtml(collapsedMeta)}</span>` : ''}
              </div>
              <div class="eg-fold-right">
                <button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="gotoRelations">关系网 (${allRelations.length}) →</button>
                <span class="eg-fold-caret">${!panelAllStatusCollapsed ? '收起 ▴' : '展开 ▾'}</span>
              </div>
            </div>
            ${!panelAllStatusCollapsed ? `
              <div class="eg-profile-title-wrap">
                ${snap?.storyTime ? `<span class="eg-tag">🕒 ${escapeHtml(snap.storyTime)}</span>` : ''}
                ${snap?.location ? `<span class="eg-tag">📍 ${escapeHtml(snap.location)}</span>` : ''}
                <button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="inferPresenceFromLatest" title="扫描当前聊天最新一楼正文，自动标注此刻真正在场的角色">🎯 按最新楼层识别在场</button>
                ${presentSet.size > 0 ? `<button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="clearAllPresence" title="将当前所有角色设为离场，之后可按需点亮真正在场的角色">全员设为离场</button>` : ''}
                ${hasAnyManualOverride ? `<button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="clearAllManualOverrides" title="清空所有角色状态与人际关系的「手改」锁定，恢复随剧情和旧记忆自动更新">🔓 清除全部手改锁定</button>` : ''}
              </div>
              ${overviewItems.length > 0 ? `<div class="eg-all-status-strip">${overviewItems.join('')}</div>` : ''}
            ` : ''}
          </div>
        </section>`;
    }

    const targetId = isProtagonistView ? '__USER__' : selectedNpcId;
    const snapNpc = isProtagonistView
        ? protagonist
        : (Array.isArray(snap?.npcs) ? snap.npcs.find(n => n && n.id === selectedNpcId) : null);
    const charObj = snapNpc || curNpc || {};
    const displayName = isProtagonistView
        ? (protagonist?.name || '主角')
        : (charObj.name || curNpc?.name || selectedNpcId);
    const isArchived = Boolean(!isProtagonistView && curNpc?.isArchived);
    const isPresent = isProtagonistView
        ? (protagonist?.isPresent !== false)
        : (typeof charObj.isPresent === 'boolean' ? charObj.isPresent : presentSet.has(selectedNpcId));
    const overriddenSet = new Set(Array.isArray(charObj.overriddenFields) ? charObj.overriddenFields : []);
    const abilities = Array.isArray(charObj.abilities) ? charObj.abilities.filter(Boolean) : (Array.isArray(curNpc?.abilities) ? curNpc.abilities.filter(Boolean) : []);
    const isBatchEditing = panelBatchEditingNpcId === targetId;

    const statusSummaryParts = [
        charObj.location ? `📍 ${charObj.location}` : (snap?.location ? `📍 ${snap.location}` : ''),
        charObj.mood || charObj.state || ''
    ].filter(Boolean);
    const statusSummary = statusSummaryParts.join(' · ') || '暂无状态记录';

    let statusBodyHtml = '';
    if (!panelStatusCollapsed || isBatchEditing) {
        if (isBatchEditing) {
            const batchInputs = PANEL_STATUS_FIELDS.map(f => {
                const isOverridden = overriddenSet.has(f.key);
                const isInheritedLoc = isProtagonistView && f.key === 'location' && Boolean(charObj.locationInherited) && !isOverridden;
                const val = isInheritedLoc ? '' : (typeof charObj[f.key] === 'string' ? charObj[f.key] : '');
                return `
                <div class="eg-status-cell ${f.wide ? 'is-wide' : ''} is-inline-editing" data-field="${f.key}">
                  <span class="eg-cell-label">${escapeHtml(f.label)}${isOverridden ? ' <span class="eg-tag is-hand">手改</span>' : ''}</span>
                  <div class="eg-inline-box">
                    <input type="text" class="eg-input" data-panel-batch-input="${f.key}" data-npc-id="${escapeHtml(targetId)}" data-initial-value="${escapeHtml(val)}" value="${escapeHtml(val)}" placeholder="${escapeHtml(f.placeholder)}" maxlength="${f.maxLength || 60}" />
                  </div>
                </div>`;
            }).join('');
            statusBodyHtml = `
            <div class="eg-panel-batch-form" data-panel-batch-form="${escapeHtml(targetId)}">
              <div class="eg-status-grid">${batchInputs}</div>
              <div class="eg-batch-bar">
                <span>修改任意字段后点右侧按钮一次性保存（同步状态栏小框）</span>
                <div class="eg-btn-row">
                  <button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="cancelPanelBatchStatus">取消</button>
                  <button type="button" class="eg-btn eg-btn-accent eg-btn-sm" data-action="savePanelBatchStatus" data-npc-id="${escapeHtml(targetId)}">💾 保存全部修改</button>
                </div>
              </div>
            </div>`;
        } else {
            const cellsHtml = PANEL_STATUS_FIELDS.map(f => {
                const isOverridden = overriddenSet.has(f.key);
                const isInheritedLoc = isProtagonistView && f.key === 'location' && Boolean(charObj.locationInherited) && !isOverridden;
                const rawVal = typeof charObj[f.key] === 'string' ? charObj[f.key].trim() : '';
                const editVal = isInheritedLoc ? '' : (typeof charObj[f.key] === 'string' ? charObj[f.key] : '');
                const isInlineHere = Boolean(panelInlineStatus && panelInlineStatus.npcId === targetId && panelInlineStatus.field === f.key);
                if (isInlineHere) {
                    return `
                    <div class="eg-status-cell ${f.wide ? 'is-wide' : ''} is-inline-editing" data-field="${f.key}">
                      <span class="eg-cell-label">${escapeHtml(f.label)}</span>
                      <div class="eg-inline-box">
                        <input type="text" class="eg-input" data-panel-inline-input="${f.key}" data-npc-id="${escapeHtml(targetId)}" data-field="${f.key}" value="${escapeHtml(editVal)}" placeholder="${escapeHtml(f.placeholder)}" maxlength="${f.maxLength || 60}" />
                        <button type="button" class="eg-btn eg-btn-accent eg-btn-sm" data-action="savePanelInlineStatus" data-npc-id="${escapeHtml(targetId)}" data-field="${f.key}" title="保存">✓</button>
                        <button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="cancelPanelInlineStatus" title="取消">✕</button>
                        ${isOverridden ? `<button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="clearPanelStatusOverride" data-npc-id="${escapeHtml(targetId)}" data-field="${f.key}">恢复</button>` : ''}
                      </div>
                    </div>`;
                }
                return `
                <div class="eg-status-cell ${f.wide ? 'is-wide' : ''}" data-action="startPanelInlineStatus" data-npc-id="${escapeHtml(targetId)}" data-field="${f.key}" role="button" tabindex="0" title="点击原地修改${escapeHtml(f.label)}">
                  <span class="eg-cell-label">${escapeHtml(f.label)}</span>
                  <div class="eg-cell-val-wrap">
                    <span class="eg-cell-val ${rawVal ? '' : 'is-empty'}">${escapeHtml(rawVal || '未记录')}</span>
                    <span class="eg-btn-row" style="gap:4px;">
                      ${isInheritedLoc ? '<span class="eg-tag">同步场景</span>' : ''}
                      ${isOverridden ? '<span class="eg-tag is-hand">手改</span>' : ''}
                      <span class="eg-cell-edit-hint">✎</span>
                    </span>
                  </div>
                </div>`;
            }).join('');
            const abilitiesHtml = abilities.length > 0
                ? `<div class="eg-sbar-abilities" style="margin-top:6px;"><span class="eg-sbar-field-label">专长</span>${abilities.map(a => `<span class="eg-sbar-ability-tag">${escapeHtml(a)}</span>`).join('')}</div>`
                : '';
            statusBodyHtml = `<div class="eg-status-grid">${cellsHtml}</div>${abilitiesHtml}`;
        }
    }

    const isRefTarget = (id) => {
        if (!id) return false;
        if (isProtagonistView) return id === '__USER__' || id === protagonist?.id || id === protagonist?.name;
        return id === targetId;
    };
    const charRels = allRelations.filter(r => r && (isRefTarget(r.from) || isRefTarget(r.to)));
    const relPreviewNames = [...new Set(charRels.map(r => (isRefTarget(r.from) ? (r.toName || r.to) : (r.fromName || r.from))).filter(Boolean))].slice(0, 3);
    const relSummaryText = charRels.length > 0
        ? `· ${relPreviewNames.join('、')}${charRels.length > 3 ? ' 等' : ''}`
        : '· 暂无记录';

    let relBodyHtml = '';
    if (!panelRelCollapsed) {
        if (charRels.length > 0) {
            relBodyHtml = `<div class="eg-rel-chips">${charRels.map(r => {
                const outgoing = isRefTarget(r.from);
                const otherId = outgoing ? r.to : r.from;
                const otherName = outgoing ? (r.toName || r.to) : (r.fromName || r.from);
                const arrow = outgoing ? '→' : '←';
                return `<button type="button" class="eg-rel-chip" data-action="selectNpc" data-npc-id="${escapeHtml(otherId)}" title="切换到 ${escapeHtml(otherName)} 的档案与记忆">${arrow} <strong>${escapeHtml(otherName)}</strong>：${escapeHtml(r.label || '')}</button>`;
            }).join('')}</div>`;
        } else {
            relBodyHtml = '<div class="eg-sbar-card-muted">暂未记录该角色的人际关系，可点右侧「关系圈 →」新增或管理</div>';
        }
    }

    const roleBadge = isProtagonistView
        ? `<span class="eg-tag is-protag">主角</span>${isPresent === false ? '<span class="eg-tag is-absent">⚪ 未在场 / 切视角</span>' : ''}`
        : (isArchived
            ? '<span class="eg-tag is-absent">背景角色</span>'
            : `<button type="button" class="eg-tag ${isPresent ? 'is-present' : 'is-absent'} eg-presence-toggle" data-action="toggleNpcPresence" data-npc-id="${escapeHtml(targetId)}" data-next-present="${isPresent ? '0' : '1'}" title="点击切换该角色的当前在场 / 离场状态">${isPresent ? '🟢 在场 · 点此离场' : '⚪ 离场 · 点此在场'}</button>`);

    const isRenaming = !isProtagonistView && renamingNpcId === targetId;

    return `
    <section class="eg-profile-card" data-wb="profileCard" data-npc-id="${escapeHtml(targetId)}">
      <div class="eg-profile-head">
        <div class="eg-profile-title-wrap">
          ${isRenaming ? `
          <div class="eg-inline-box eg-rename-box" data-wb="renameNpcBox">
            <input type="text" class="eg-input" data-wb="renameNpcInput" data-npc-id="${escapeHtml(targetId)}" value="${escapeHtml(displayName)}" placeholder="输入新名字" maxlength="40" />
            <button type="button" class="eg-btn eg-btn-accent eg-btn-sm" data-action="saveRenameNpc" data-npc-id="${escapeHtml(targetId)}">保存</button>
            <button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="cancelRenameNpc">取消</button>
          </div>` : `<span class="eg-profile-name">${escapeHtml(displayName)}</span>`}
          ${roleBadge}
        </div>
        <div class="eg-btn-row">
          ${!isProtagonistView ? `<button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="startRenameNpc" data-npc-id="${escapeHtml(targetId)}" title="修改该角色名字（全图谱记忆、状态、关系同步更名，原名自动保留为别名）">✏️ 改名</button>` : ''}
          <button type="button" class="eg-btn ${isBatchEditing ? 'is-acc' : ''} eg-btn-sm" data-action="togglePanelBatchStatus" data-npc-id="${escapeHtml(targetId)}">${isBatchEditing ? '✓ 收起批量编辑' : '✏️ 批量编辑'}</button>
        </div>
      </div>

      <div class="eg-fold-sec" data-wb="profileStatusSec">
        <div class="eg-fold-head" data-action="togglePanelStatusFold" role="button" tabindex="0" aria-expanded="${(!panelStatusCollapsed || isBatchEditing) ? 'true' : 'false'}">
          <div class="eg-fold-left">
            <span class="eg-fold-title">📋 当前状态</span>
            ${(panelStatusCollapsed && !isBatchEditing) ? `<span class="eg-fold-summary">${escapeHtml(statusSummary)}</span>` : ''}
          </div>
          <div class="eg-fold-right">
            <span class="eg-fold-caret">${(!panelStatusCollapsed || isBatchEditing) ? '收起 ▴' : '展开 ▾'}</span>
          </div>
        </div>
        ${statusBodyHtml}
      </div>

      <div class="eg-fold-sec" data-wb="profileRelSec">
        <div class="eg-fold-head" data-action="togglePanelRelFold" role="button" tabindex="0" aria-expanded="${!panelRelCollapsed ? 'true' : 'false'}">
          <div class="eg-fold-left">
            <span class="eg-fold-title">🔗 人际关系（${charRels.length}）</span>
            ${panelRelCollapsed ? `<span class="eg-fold-summary">${escapeHtml(relSummaryText)}</span>` : ''}
          </div>
          <div class="eg-fold-right">
            <button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="gotoRelations" data-npc-id="${escapeHtml(targetId)}">关系圈 →</button>
            <span class="eg-fold-caret">${!panelRelCollapsed ? '收起 ▴' : '展开 ▾'}</span>
          </div>
        </div>
        ${relBodyHtml}
      </div>
    </section>`;
}

function renderRelationsTab(panel, state = {}) {
    if (!panel) return;
    const board = panel.querySelector('[data-wb="relationsBoard"]');
    const snap = getPanelStatusSnapshot(state);
    const inspector = state.inspector || {};
    const allNpcs = collectWorkbenchNpcs(inspector.npcs, inspector);
    const protagonist = snap.protagonist && snap.protagonist.name ? snap.protagonist : inspector.protagonist;
    const pName = protagonist?.name?.trim() || '主角';

    const participants = [];
    const nameMap = new Map();
    const presentSet = new Set(Array.isArray(snap.presentNpcIds) ? snap.presentNpcIds : []);
    presentSet.add('__USER__');
    if (protagonist?.id) presentSet.add(protagonist.id);
    if (protagonist && protagonist.name) {
        participants.push({ id: '__USER__', name: `${pName}（主角）`, shortName: pName, isPresent: true });
        nameMap.set('__USER__', pName);
        if (protagonist.id) nameMap.set(protagonist.id, pName);
    }
    const seenNpc = new Set();
    for (const n of [...(Array.isArray(snap.npcs) ? snap.npcs : []), ...allNpcs]) {
        if (!n?.id || seenNpc.has(n.id)) continue;
        seenNpc.add(n.id);
        if (n.isArchived === true || n.archived === true) continue;
        const isPres = typeof n.isPresent === 'boolean' ? n.isPresent : presentSet.has(n.id);
        if (isPres) presentSet.add(n.id);
        const displayName = n.name || n.id;
        nameMap.set(n.id, displayName);
        participants.push({ id: n.id, name: displayName, shortName: displayName, isPresent: isPres });
    }

    const rawRelations = Array.isArray(snap.relations) ? snap.relations : [];
    panel.querySelectorAll('[data-state="relationsBadge"]').forEach(el => {
        el.textContent = String(rawRelations.length);
    });
    if (!board) return;

    const isProtagId = (id) => id === '__USER__' || (protagonist?.id && id === protagonist.id);
    const pairMap = new Map();
    for (const rel of rawRelations) {
        if (!rel || !rel.from || !rel.to || rel.from === rel.to) continue;
        const fromId = isProtagId(rel.from) ? '__USER__' : rel.from;
        const toId = isProtagId(rel.to) ? '__USER__' : rel.to;
        if (fromId === toId) continue;
        const [a, b] = [fromId, toId].sort();
        const key = `${a}\u0000${b}`;
        if (!pairMap.has(key)) {
            const nameA = nameMap.get(a) || (a === fromId ? rel.fromName : rel.toName) || a;
            const nameB = nameMap.get(b) || (b === toId ? rel.toName : rel.fromName) || b;
            pairMap.set(key, {
                key,
                a,
                b,
                nameA,
                nameB,
                forward: null,
                backward: null,
                bothPresent: presentSet.has(a) && presentSet.has(b),
                involvesPresent: presentSet.has(a) || presentSet.has(b),
                involvesProtagonist: a === '__USER__' || b === '__USER__'
            });
        }
        const pair = pairMap.get(key);
        const normalizedRel = {
            ...rel,
            from: fromId,
            to: toId,
            fromName: nameMap.get(fromId) || rel.fromName || fromId,
            toName: nameMap.get(toId) || rel.toName || toId
        };
        if (fromId === pair.a) pair.forward = normalizedRel;
        else pair.backward = normalizedRel;
    }

    const allPairs = [...pairMap.values()];
    const focusNormalized = isProtagId(relFocusNpcId) ? '__USER__' : relFocusNpcId;
    const q = relSearchQuery.trim().toLowerCase();

    const filteredPairs = allPairs.filter(pair => {
        if (relScope === 'present' && !pair.bothPresent) return false;
        if (relScope === 'protagonist' && !pair.involvesProtagonist) return false;
        if (focusNormalized && pair.a !== focusNormalized && pair.b !== focusNormalized) return false;
        if (q) {
            const hay = [
                pair.nameA,
                pair.nameB,
                pair.forward?.label,
                pair.backward?.label
            ].filter(Boolean).join(' ').toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });

    const renderDirRow = (rel, pair) => {
        const dirKey = `${rel.from}\u0000${rel.to}`;
        const isEditing = relEditingKey === dirKey;
        const focusedIncoming = Boolean(focusNormalized && rel.to === focusNormalized);
        const leftName = focusedIncoming ? rel.toName : rel.fromName;
        const rightName = focusedIncoming ? rel.fromName : rel.toName;
        const arrowChar = focusedIncoming ? '←' : '→';
        const isManual = Boolean(rel.isManual || rel.overridden);

        return `
        <div class="eg-rel-dir-row" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}">
          <div class="eg-rel-dir-left">
            <span class="eg-rel-dir-tag">${escapeHtml(leftName)} ${arrowChar} ${escapeHtml(rightName)}</span>
            ${isEditing
                ? `<div class="eg-inline-box"><input type="text" class="eg-input" data-rel="inlineInput" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}" value="${escapeHtml(rel.label || '')}" maxlength="80" /><button type="button" class="eg-btn eg-btn-accent eg-btn-sm" data-action="saveRelInlineEdit" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}">✓</button><button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="cancelRelInlineEdit">✕</button></div>`
                : `<button type="button" class="eg-rel-label-pill" data-action="startRelInlineEdit" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}" title="点击原地修改关系">${escapeHtml(rel.label || '')}</button>`
            }
            ${isManual ? '<span class="eg-tag is-hand">手改</span>' : ''}
          </div>
          <div class="eg-btn-row">
            ${isManual ? `<button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="clearRelOverride" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}" title="恢复为剧情自动提取">恢复</button>` : ''}
            <button type="button" class="eg-btn eg-btn-danger eg-btn-sm" data-action="deleteRel" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}" title="删除该条关系">🗑</button>
          </div>
        </div>`;
    };

    const renderPairCard = (pair) => {
        const isBi = Boolean(pair.forward && pair.backward);
        const dirs = [];
        if (pair.forward) dirs.push(pair.forward);
        if (pair.backward) dirs.push(pair.backward);
        const singleDir = !isBi ? dirs[0] : null;
        const missingFrom = singleDir ? singleDir.to : '';
        const missingTo = singleDir ? singleDir.from : '';
        const reverseKey = missingFrom && missingTo ? `${missingFrom}\u0000${missingTo}` : '';
        const isAddingReverse = Boolean(reverseKey && relReverseAddingKey === reverseKey);

        let headLeft = pair.nameA;
        let headRight = pair.nameB;
        let headArrow = '⇄';
        if (!isBi && singleDir) {
            if (focusNormalized && singleDir.to === focusNormalized) {
                headLeft = singleDir.toName;
                headRight = singleDir.fromName;
                headArrow = '←';
            } else {
                headLeft = singleDir.fromName;
                headRight = singleDir.toName;
                headArrow = '→';
            }
        }
        const leftId = headLeft === pair.nameA ? pair.a : pair.b;
        const rightId = headRight === pair.nameB ? pair.b : pair.a;

        return `
        <article class="eg-rel-pair-card" data-rel-pair="${escapeHtml(pair.a)}::${escapeHtml(pair.b)}">
          <div class="eg-rel-pair-head">
            <div class="eg-rel-pair-nodes">
              <button type="button" class="eg-rel-node" data-action="focusRelNpc" data-npc-id="${escapeHtml(leftId)}">${escapeHtml(headLeft)}</button>
              <span class="eg-sbar-rel-arrow">${headArrow}</span>
              <button type="button" class="eg-rel-node" data-action="focusRelNpc" data-npc-id="${escapeHtml(rightId)}">${escapeHtml(headRight)}</button>
            </div>
            ${(!isBi && !isAddingReverse) ? `<button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="startRelReverseAdd" data-rel-from="${escapeHtml(missingFrom)}" data-rel-to="${escapeHtml(missingTo)}">+ 补写反向</button>` : ''}
          </div>
          ${dirs.map(d => renderDirRow(d, pair)).join('')}
          ${isAddingReverse ? `
          <div class="eg-rel-dir-row" data-wb="relReverseForm">
            <div class="eg-rel-dir-left">
              <span class="eg-rel-dir-tag">${escapeHtml(nameMap.get(missingFrom) || missingFrom)} → ${escapeHtml(nameMap.get(missingTo) || missingTo)}</span>
              <div class="eg-inline-box">
                <input type="text" class="eg-input" data-rel="reverseInput" data-rel-from="${escapeHtml(missingFrom)}" data-rel-to="${escapeHtml(missingTo)}" placeholder="输入反向关系说明…" maxlength="80" />
                <button type="button" class="eg-btn eg-btn-accent eg-btn-sm" data-action="saveRelReverseAdd" data-rel-from="${escapeHtml(missingFrom)}" data-rel-to="${escapeHtml(missingTo)}">✓</button>
                <button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="cancelRelReverseAdd">✕</button>
              </div>
            </div>
          </div>` : ''}
        </article>`;
    };

    const canFoldAbsent = relScope === 'all' && !focusNormalized && !q;
    const activePairs = canFoldAbsent ? filteredPairs.filter(p => p.involvesPresent) : filteredPairs;
    const absentPairs = canFoldAbsent ? filteredPairs.filter(p => !p.involvesPresent) : [];
    const visibleActivePairs = activePairs.slice(0, relRenderLimit);
    const remainingPairs = activePairs.length - visibleActivePairs.length;

    let bodyHtml = '';
    if (filteredPairs.length === 0) {
        if (allPairs.length > 0) {
            const hasExtraFilters = Boolean(focusNormalized || q);
            bodyHtml = `
            <div class="eg-empty-state">
              <p>当前筛选条件下暂无可显示的关系（共记录 ${allPairs.length} 组关系被当前筛选隐藏）。</p>
              <div class="eg-btn-row" style="justify-content:center;margin-top:8px;">
                ${relScope !== 'protagonist' ? '<button type="button" class="eg-btn eg-btn-accent-soft" data-action="setRelScope" data-rel-scope="protagonist">查看主角相关</button>' : ''}
                ${hasExtraFilters
                    ? '<button type="button" class="eg-btn eg-btn-accent" data-action="resetRelFilters">重置筛选并查看全部关系</button>'
                    : '<button type="button" class="eg-btn eg-btn-accent" data-action="setRelScope" data-rel-scope="all">查看全部关系</button>'}
              </div>
            </div>`;
        } else {
            bodyHtml = '<div class="eg-empty-state">暂无符合当前筛选条件的人物关系，可点击上方「+ 新增关系」手动添加。</div>';
        }
    } else {
        bodyHtml = visibleActivePairs.map(renderPairCard).join('');
        if (remainingPairs > 0) {
            const nextBatch = Math.min(REL_PAGE_SIZE, remainingPairs);
            bodyHtml += `
            <div class="eg-rel-loadmore" data-wb="relLoadMore">
              <span class="eg-feed-load-more-status">已显示 ${visibleActivePairs.length} / ${activePairs.length} 组关系</span>
              <button type="button" class="eg-btn eg-btn-accent-soft" data-action="loadMoreRels">加载更多 (${nextBatch})</button>
              <button type="button" class="eg-btn eg-btn-ghost" data-action="showAllRels">展开全部 (${activePairs.length})</button>
            </div>`;
        }
        if (absentPairs.length > 0) {
            bodyHtml += `
            <details class="eg-rel-group-details" data-wb="absentRelGroup">
              <summary>
                <span>📦 离场角色之间的关系（${absentPairs.length} 组 · 默认折叠防刷屏）</span>
                <span>点击展开 ▾</span>
              </summary>
              <div class="eg-rel-group-list">${absentPairs.map(renderPairCard).join('')}</div>
            </details>`;
        }
    }

    const addFormHtml = relAddOpen ? `
      <div class="eg-profile-card" data-wb="relAddForm">
        <div class="eg-rel-filter-controls">
          <select class="eg-text-pole" data-rel="addFrom" aria-label="关系发起方">
            ${participants.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === (focusNormalized || '__USER__') ? 'selected' : ''}>${escapeHtml(p.name)}${p.isPresent ? '' : '（离场）'}</option>`).join('')}
          </select>
          <span class="eg-sbar-rel-arrow">→</span>
          <select class="eg-text-pole" data-rel="addTo" aria-label="关系指向方">
            ${participants.map((p, idx) => `<option value="${escapeHtml(p.id)}" ${idx === 1 ? 'selected' : ''}>${escapeHtml(p.name)}${p.isPresent ? '' : '（离场）'}</option>`).join('')}
          </select>
          <input type="text" class="eg-text-pole" data-rel="addLabel" placeholder="关系说明，例如：表面盟友，暗中防备" maxlength="80" style="flex:1;min-width:160px;" />
          <button type="button" class="eg-btn eg-btn-accent" data-action="submitRelAdd">保存关系</button>
          <button type="button" class="eg-btn eg-btn-ghost" data-action="toggleRelAddForm">取消</button>
        </div>
      </div>` : '';

    let relBody = board.querySelector('[data-wb="relationsBody"]');
    if (!relBody) {
        board.innerHTML = `${relationsHeaderHtml()}<div data-wb="relationsBody"></div>`;
        relBody = board.querySelector('[data-wb="relationsBody"]');
    }
    const countTag = board.querySelector('[data-wb="relCountTag"]');
    if (countTag) countTag.textContent = `共 ${allPairs.length} 组 / ${rawRelations.length} 条`;
    const toggleAddBtn = board.querySelector('[data-action="toggleRelAddForm"]');
    if (toggleAddBtn) toggleAddBtn.textContent = relAddOpen ? '收起表单' : '+ 新增关系';
    board.querySelectorAll('[data-action="setRelScope"]').forEach(pill => {
        const pillScope = pill.dataset?.relScope || pill.getAttribute?.('data-rel-scope') || '';
        pill.classList?.toggle?.('active', pillScope === relScope);
    });
    const focusSelect = board.querySelector('[data-rel="focusNpc"]');
    if (focusSelect) {
        const optionsHtml = `<option value="">🔍 聚焦某位角色…</option>${participants.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === focusNormalized ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}`;
        if (focusSelect.dataset?.participantsHtml !== optionsHtml) {
            focusSelect.innerHTML = optionsHtml;
            if (focusSelect.dataset) focusSelect.dataset.participantsHtml = optionsHtml;
        }
        const nextFocusVal = focusNormalized || '';
        if (focusSelect.value !== nextFocusVal) focusSelect.value = nextFocusVal;
    }
    const searchInput = board.querySelector('input[data-rel="search"]');
    if (searchInput && searchInput.value !== relSearchQuery) {
        searchInput.value = relSearchQuery;
    }
    if (relBody) {
        relBody.innerHTML = `${addFormHtml}${bodyHtml}`;
    }
}

function renderWorkbench(state = {}, { listOnly = false } = {}) {
    const panel = root();
    if (!panel) return;
    syncSearchClearButtons(panel);
    const workbench = panel.querySelector('.eg-memory-workbench');
    if (workbench?.classList) {
        workbench.classList.toggle('is-mobile-header-collapsed', mobileHeaderCollapsed);
    }
    if (panel?.classList) {
        panel.classList.toggle('is-mobile-header-collapsed', mobileHeaderCollapsed);
    }
    const mobileCollapseBtn = panel.querySelector('[data-action="toggleMobileHeaderCollapse"]');
    if (mobileCollapseBtn) {
        mobileCollapseBtn.textContent = mobileHeaderCollapsed ? '展开筛选 ▾' : '收起顶部 ▴';
        mobileCollapseBtn.setAttribute?.('aria-expanded', String(!mobileHeaderCollapsed));
    }
    
    const inspector = state.inspector || {};
    const npcs = Array.isArray(inspector.npcs) ? inspector.npcs : [];
    const allNpcs = collectWorkbenchNpcs(npcs, inspector);
    const activeOnlyNpcs = allNpcs.filter(n => !n.isArchived);
    const protagonist = inspector?.protagonist && typeof inspector.protagonist.name === 'string' && inspector.protagonist.name.trim()
        ? inspector.protagonist
        : null;
    
    if (
        !selectedNpcId ||
        (!allNpcs.some(n => n.id === selectedNpcId) && selectedNpcId !== '__ALL__' && !(selectedNpcId === '__USER__' && protagonist))
    ) {
        selectedNpcId = '__ALL__';
    }

    if (seedPreview && (seedPreview.chatId !== inspector.chatId || seedPreview.npcId !== selectedNpcId || !activeOnlyNpcs.some(n => n.id === selectedNpcId))) {
        seedPreview = null;
        const editor = panel.querySelector('[data-wb="seedEditor"]');
        if (editor) editor.textContent = '';
    }
    const mergeInvalid = Boolean(
        (mergeDraft || mergePreview) && (
            !state.hasChat ||
            state.running ||
            (mergeDraft && (mergeDraft.chatId !== inspector.chatId || mergeDraft.sourceId !== selectedNpcId || !activeOnlyNpcs.some(n => n.id === mergeDraft.sourceId))) ||
            (mergePreview && (mergePreview.chatId !== inspector.chatId || mergePreview.sourceId !== selectedNpcId || !activeOnlyNpcs.some(n => n.id === mergePreview.targetId)))
        )
    );
    if (mergeInvalid) {
        clearMergeState(panel);
    }
    
    if (!listOnly) {
       renderNarratorCandidates(panel, state);
       renderNpcLists(panel, state, npcs, inspector);
       if (!mergeInvalid) renderMergeBox(panel, state);
    }
    
    const listNode = panel.querySelector('[data-wb="memoryList"]');
    if (!listNode) return;
    
    // Render Title & Meta editor
    const metaEditorHolder = panel.querySelector('[data-wb="metaEditorHolder"]');
    const profileCardHolder = panel.querySelector('[data-wb="profileCardHolder"]');
    const wbTitle = panel.querySelector('[data-wb="wbTitle"]');
    const wbMeta = panel.querySelector('[data-wb="wbMeta"]');
    const wbActions = panel.querySelector('[data-wb="wbActions"]');
    const isAllView = selectedNpcId === '__ALL__';
    const isProtagonistView = selectedNpcId === '__USER__' && Boolean(protagonist);
    if (profileCardHolder && !listOnly) {
        const snap = getPanelStatusSnapshot(state);
        const curNpc = (!isAllView && !isProtagonistView) ? allNpcs.find(n => n.id === selectedNpcId) : null;
        profileCardHolder.innerHTML = renderProfileCardHtml({
            isAllView,
            isProtagonistView,
            selectedNpcId,
            curNpc,
            snap,
            allNpcs
        });
    }
    if (isAllView) {
       if (wbTitle) wbTitle.textContent = '🧭 全部角色时间线';
       if (wbMeta) wbMeta.textContent = '跨全员检索 · 核心记忆自动置顶';
       if(metaEditorHolder) metaEditorHolder.innerHTML = '';
       if (wbActions) {
           if (wbActions.style) wbActions.style.display = 'none';
           wbActions.innerHTML = `<button class="eg-btn eg-btn-ghost" type="button" data-action="openMergeNpc" disabled>合并到…</button>
             <button class="eg-btn eg-btn-ghost" type="button" data-action="archiveNpc" disabled>移入背景</button>`;
       }
    } else if (isProtagonistView) {
       const pName = protagonist.name.trim();
       if (wbTitle) wbTitle.textContent = `🧑 主角视角 · ${pName}`;
       if (wbMeta) wbMeta.textContent = '仅汇总主角亲历或明确知情的记忆（主角睡觉、不在场或切视角暗线剧情会自动隔离，不会写入主角视野）';
       if (metaEditorHolder) metaEditorHolder.innerHTML = '';
       if (wbActions) {
           if (wbActions.style) wbActions.style.display = 'none';
           wbActions.innerHTML = '';
       }
    } else {
       const curNpc = allNpcs.find(n=>n.id===selectedNpcId);
       const isArchivedNpc = Boolean(curNpc?.isArchived);
       if (wbTitle) wbTitle.textContent = curNpc ? (curNpc.name || curNpc.id) : selectedNpcId;
       if (wbMeta) wbMeta.textContent = curNpc ? `${isArchivedNpc ? '背景角色' : ''}${isArchivedNpc && (curNpc.aliases||[]).length ? ' · ' : ''}${(curNpc.aliases||[]).join(', ')}` : '';
       if(metaEditorHolder) {
         metaEditorHolder.innerHTML = `
           <div class="eg-panel-card" style="margin-top:12px; padding:12px;">
             <div style="display:flex;gap:12px;flex-wrap:wrap;">
               <div class="eg-field" style="flex:1;margin:0;">
                 <span style="font-size:11px;">小名/外号</span>
                 <input class="eg-text-pole" type="text" data-wb="aliases" value="${escapeHtml((curNpc?.aliases||[]).join(', '))}" placeholder="逗号分隔">
               </div>
               <div class="eg-field" style="flex:1;margin:0;">
                 <span style="font-size:11px;">角色专长</span>
                 <input class="eg-text-pole" type="text" data-wb="abilities" value="${escapeHtml((curNpc?.abilities||[]).join(', '))}" placeholder="逗号分隔">
               </div>
             </div>
           </div>`;
       }
       if (wbActions) {
         if (wbActions.style) wbActions.style.display = 'flex';
         const mergeDisabled = isArchivedNpc || !state.hasChat || Boolean(state.running) || activeOnlyNpcs.length < 2;
         wbActions.innerHTML = isArchivedNpc
           ? `<button class="eg-btn eg-btn-accent-soft" type="button" data-action="restoreNpc" data-npc-id="${escapeHtml(selectedNpcId)}" ${state.running ? 'disabled' : ''}>移回活跃</button>
              <button class="eg-btn eg-btn-ghost eg-btn-danger" type="button" data-action="deleteNpc" data-npc-id="${escapeHtml(selectedNpcId)}" ${state.running ? 'disabled' : ''}>删除角色</button>`
           : `<button class="eg-btn eg-btn-ghost" type="button" data-action="openMergeNpc" ${mergeDisabled ? 'disabled' : ''}>合并到…</button>
              <button class="eg-btn eg-btn-ghost" type="button" data-action="archiveNpc" ${state.running ? 'disabled' : ''}>移入背景</button>
              <button class="eg-btn eg-btn-ghost eg-btn-danger" type="button" data-action="deleteNpc" data-npc-id="${escapeHtml(selectedNpcId)}" ${state.running ? 'disabled' : ''}>删除角色</button>`;
       }
    }
    
    panel.querySelectorAll('[data-action="setFilter"]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.filter === memoryFilter);
    });

    let rawItems = [];
    if (isAllView) {
       if (typeof actions?.inspectAllFacts === 'function') {
          const allInspected = actions.inspectAllFacts();
          rawItems = Array.isArray(allInspected?.items) ? allInspected.items : [];
       } else {
          const byFactId = new Map();
          const knowersByFact = new Map();
          allNpcs.forEach(n => {
             const ins = actions?.inspectNpc?.(n.id);
             if (!Array.isArray(ins?.items)) return;
             const knowerInfo = { id: n.id, name: n.name || n.id };
             ins.items.forEach(it => {
                if (!it?.factId) return;
                if (!knowersByFact.has(it.factId)) knowersByFact.set(it.factId, []);
                const kList = knowersByFact.get(it.factId);
                if (!kList.some(k => k.id === n.id)) kList.push(knowerInfo);
                if (!byFactId.has(it.factId)) {
                    byFactId.set(it.factId, it);
                } else if (it.isCore && !byFactId.get(it.factId).isCore) {
                    byFactId.set(it.factId, { ...byFactId.get(it.factId), isCore: true });
                }
             });
          });
          rawItems = [...byFactId.values()].map(it => ({
             ...it,
             knowers: knowersByFact.get(it.factId) || []
          }));
       }
    } else if (isProtagonistView) {
       const inspected = typeof actions?.inspectProtagonist === 'function' ? actions.inspectProtagonist() : null;
       rawItems = Array.isArray(inspected?.items) ? inspected.items : [];
    } else {
       const inspected = actions?.inspectNpc?.(selectedNpcId);
       rawItems = Array.isArray(inspected?.items) ? inspected.items : [];
    }
    
    const q = memorySearchQuery.trim().toLowerCase();
    const matchesFilter = (entry) => {
        if (memoryFilter === 'core') return Boolean(entry.isCore);
        if (memoryFilter === 'secret') return Boolean(entry.isSecret);
        if (memoryFilter === 'episode') return Boolean(entry.isEpisode);
        if (memoryFilter === 'rumor') return Boolean(entry.hasRumor || entry.distortedContent || entry.conflictRumor || entry.sourceType === 'HEARSAY' || entry.sourceType === 'RUMOR_FALSE');
        return true;
    };
    
    const items = rawItems.filter(item => {
        const children = Array.isArray(item.childFacts) ? item.childFacts : [];
        if (memoryFilter !== 'all' && !matchesFilter(item) && !children.some(matchesFilter)) return false;
        if (!q) return true;
        const childHay = children.map(c => [
            c.content,
            c.distortedContent,
            c.shortId,
            c.storyTime,
            ...(Array.isArray(c.entities) ? c.entities : []),
            ...(Array.isArray(c.keywords) ? c.keywords : [])
        ].filter(Boolean).join(' ')).join(' ');
        const knowerHay = Array.isArray(item.knowers) ? item.knowers.map(k => k.name).join(' ') : '';
        const entityHay = Array.isArray(item.entities) ? item.entities.join(' ') : '';
        const keywordHay = Array.isArray(item.keywords) ? item.keywords.join(' ') : '';
        const haystack = [
            item.content,
            item.distortedContent,
            item.conflictRumor?.distortedContent,
            item.shortId,
            item.timeRangeLabel,
            sourceTypeLabel(item.sourceType, item.sourceNpc),
            entityHay,
            keywordHay,
            childHay,
            knowerHay
        ].filter(Boolean).join(' ').toLowerCase();
        if (haystack.includes(q) && item.isEpisode) expandedEpisodeIds.add(item.factId);
        return haystack.includes(q);
    });
    
    const feedFilterKey = `${inspector.chatId || ''}|${selectedNpcId}|${memorySearchQuery}|${memoryFilter}`;
    if (feedFilterKey !== lastFeedFilterKey) {
        lastFeedFilterKey = feedFilterKey;
        factRenderLimit = FACT_PAGE_SIZE;
        coreRenderLimit = CORE_PAGE_SIZE;
    }

    if (!items.length) {
        listNode.innerHTML = '<div class="eg-empty-state">没有符合当前搜索或筛选条件的记忆。</div>';
        return;
    }

    const cores = items.filter(m => m.isCore).sort((a,b)=>a.messageId - b.messageId);
    const others = items.filter(m => !m.isCore).sort((a,b)=>b.messageId - a.messageId);

    if (editingFactId) {
        const matchesEditing = item => item.factId === editingFactId
            || (Array.isArray(item.childFacts) && item.childFacts.some(c => c?.factId === editingFactId));
        const coreIdx = cores.findIndex(matchesEditing);
        if (coreIdx >= coreRenderLimit) {
            coreRenderLimit = coreIdx + 1;
        }
        const otherIdx = others.findIndex(matchesEditing);
        if (otherIdx >= factRenderLimit) {
            factRenderLimit = otherIdx + 1;
        }
    }

    const visibleCores = cores.slice(0, coreRenderLimit);
    const visibleOthers = others.slice(0, factRenderLimit);

    let html = '';
    if (cores.length) {
      html += `<div class="eg-section-divider gold">⭐ 核心态度记忆（${cores.length}）</div>`;
      html += visibleCores.map(item => renderFactCard(item, { isAllView, isProtagonistView, allNpcs })).join('');
      if (cores.length > visibleCores.length) {
        const remainingCores = cores.length - visibleCores.length;
        html += `<div class="eg-feed-load-more" data-wb="coreLoadMore">
          <span class="eg-feed-load-more-status">已显示 ${visibleCores.length} / ${cores.length} 条核心记忆</span>
          <div class="eg-feed-load-more-actions">
            <button type="button" class="eg-btn eg-btn-ghost" data-action="loadMoreCores">展开剩余 ${remainingCores} 条核心记忆</button>
          </div>
        </div>`;
      }
    }
    if (others.length) {
      html += `<div class="eg-section-divider">🕒 大事件与记忆明细（${others.length}）</div>`;
      html += visibleOthers.map(item => renderFactCard(item, { isAllView, isProtagonistView, allNpcs })).join('');
      if (others.length > visibleOthers.length) {
        const remaining = others.length - visibleOthers.length;
        const nextBatch = Math.min(FACT_PAGE_SIZE, remaining);
        const slowHint = remaining > 200 ? '（大列表可能较慢）' : '';
        html += `<div class="eg-feed-load-more" data-wb="factLoadMore">
          <span class="eg-feed-load-more-status">已显示 ${visibleOthers.length} / ${others.length} 条记忆</span>
          <div class="eg-feed-load-more-actions">
            <button type="button" class="eg-btn eg-btn-accent-soft" data-action="loadMoreFacts">再加载 ${nextBatch} 条</button>
            <button type="button" class="eg-btn eg-btn-ghost" data-action="showAllFacts">显示全部（剩余 ${remaining} 条）${slowHint}</button>
          </div>
        </div>`;
      }
    }
    const prevScrollTop = listOnly && typeof listNode.scrollTop === 'number' ? listNode.scrollTop : 0;
    listNode.innerHTML = html;
    if (listOnly && prevScrollTop > 0 && typeof listNode.scrollTop === 'number') {
        listNode.scrollTop = prevScrollTop;
    }
}

function renderFactTagsHtml(item) {
    const entities = Array.isArray(item?.entities)
        ? item.entities.map(s => String(s ?? '').trim()).filter(Boolean)
        : [];
    const keywords = Array.isArray(item?.keywords)
        ? item.keywords.map(s => String(s ?? '').trim()).filter(Boolean)
        : [];
    if (!entities.length && !keywords.length) return '';
    const entHtml = entities.map(ent =>
        `<span class="eg-fact-tag is-entity" title="转跳词 / 桥接实体：用于跨记忆 1-Hop / 2-Hop 自动联结">🔗 ${escapeHtml(ent)}</span>`
    ).join('');
    const kwHtml = keywords.map(kw =>
        `<span class="eg-fact-tag is-keyword" title="检索关键词：用于对话直接命中与细节下钻">#${escapeHtml(kw)}</span>`
    ).join('');
    return `<div class="eg-fact-tags">${entHtml}${kwHtml}</div>`;
}

function renderFactEditorHtml(item, { isAllView = false, isProtagonistView = false, isChild = false, allNpcs = [] } = {}) {
    const factId = String(item?.factId || '');
    const hasDraft = Boolean(editingFactDraft && editingFactDraft.factId === factId);
    const contentVal = hasDraft && editingFactDraft.content !== undefined
        ? String(editingFactDraft.content)
        : String(item?.content ?? '');
    const showDistorted = !isAllView && !isProtagonistView && Boolean(item?.distortedContent);
    const distortedVal = hasDraft && editingFactDraft.distortedContent !== undefined
        ? String(editingFactDraft.distortedContent)
        : String(item?.distortedContent ?? '');
    const entitiesVal = hasDraft && editingFactDraft.entities !== undefined
        ? String(editingFactDraft.entities)
        : (Array.isArray(item?.entities) ? item.entities.join('、') : '');
    const keywordsVal = hasDraft && editingFactDraft.keywords !== undefined
        ? String(editingFactDraft.keywords)
        : (Array.isArray(item?.keywords) ? item.keywords.join('、') : '');
    const contentLabel = item?.isEpisode ? '大事件总览摘要' : '原子记忆内容';

    const showKnowers = !isChild && (isAllView || isProtagonistView || Array.isArray(item?.knowers));
    let knowersEditorHtml = '';
    if (showKnowers) {
        const candidateMap = new Map();
        for (const npc of (Array.isArray(allNpcs) ? allNpcs : [])) {
            const id = String(npc?.id || '').trim();
            if (!id || id === '__ALL__' || id === '__USER__') continue;
            candidateMap.set(id, { id, name: String(npc?.name || id), isArchived: Boolean(npc?.isArchived) });
        }
        const itemKnowers = Array.isArray(item?.knowers) ? item.knowers : [];
        for (const k of itemKnowers) {
            const id = typeof k === 'string' ? k.trim() : String(k?.id || '').trim();
            if (!id || id === '__ALL__' || id === '__USER__' || candidateMap.has(id)) continue;
            const name = typeof k === 'object' && k?.name ? String(k.name) : id;
            candidateMap.set(id, { id, name, isArchived: false });
        }
        const selectedKnowerIds = hasDraft && Array.isArray(editingFactDraft.knowers)
            ? new Set(editingFactDraft.knowers.map(x => String(x || '').trim()).filter(Boolean))
            : new Set(itemKnowers.map(k => (typeof k === 'string' ? k.trim() : String(k?.id || '').trim())).filter(Boolean));
        const knowerCandidates = [...candidateMap.values()];
        knowersEditorHtml = `<div class="eg-fact-editor-field" data-role="edit-knowers">
        <span class="eg-fact-editor-label">知情人（点击勾选/取消）</span>
        <div class="eg-knower-editor-list">${
            knowerCandidates.length > 0
                ? knowerCandidates.map(npc => {
                    const isChecked = selectedKnowerIds.has(npc.id);
                    const suffix = npc.isArchived ? '（背景）' : '';
                    return `<label class="eg-knower-check-chip"><input type="checkbox" data-role="edit-knower-checkbox" value="${escapeHtml(npc.id)}" ${isChecked ? 'checked' : ''}><span>${escapeHtml(npc.name + suffix)}</span></label>`;
                }).join('')
                : '<span class="eg-fact-editor-hint">暂无可选角色</span>'
        }</div>
        <span class="eg-fact-editor-hint">勾选知晓该记忆的角色；全部取消则保留为无 NPC 知情（可设为旁白背景）</span>
      </div>`;
    }

    return `<div class="eg-fact-editor" data-fact-editor="${escapeHtml(factId)}" data-fact-id="${escapeHtml(factId)}" data-is-child="${isChild ? '1' : '0'}">
      <label class="eg-fact-editor-field">
        <span class="eg-fact-editor-label">${contentLabel}</span>
        <textarea class="eg-text-pole" data-role="edit-content" rows="3" value="${escapeHtml(contentVal)}">${escapeHtml(contentVal)}</textarea>
      </label>
      ${showDistorted ? `<label class="eg-fact-editor-field">
        <span class="eg-fact-editor-label">该角色听闻内容</span>
        <textarea class="eg-text-pole" data-role="edit-distorted" rows="2" placeholder="留空则恢复为客观原文" value="${escapeHtml(distortedVal)}">${escapeHtml(distortedVal)}</textarea>
        <span class="eg-fact-editor-hint">留空则恢复为客观原文</span>
      </label>` : ''}
      <label class="eg-fact-editor-field">
        <span class="eg-fact-editor-label">转跳关键词 / 桥接实体 (entities)</span>
        <input class="eg-text-pole" type="text" data-role="edit-entities" value="${escapeHtml(entitiesVal)}" placeholder="例如：角色名、关键道具、地点">
        <span class="eg-fact-editor-hint">用于 1-Hop / 2-Hop 跨记忆自动跳转联结（逗号、顿号或换行分隔）</span>
      </label>
      <label class="eg-fact-editor-field">
        <span class="eg-fact-editor-label">检索关键词 (keywords)</span>
        <input class="eg-text-pole" type="text" data-role="edit-keywords" value="${escapeHtml(keywordsVal)}" placeholder="例如：触发词、动作、特征">
        <span class="eg-fact-editor-hint">用于对话直接匹配与大事件细节下钻（逗号、顿号或换行分隔）</span>
      </label>
      ${knowersEditorHtml}
      <div class="eg-fact-editor-actions">
        <button type="button" class="eg-btn eg-btn-accent" data-action="saveFactEditor" data-fact-id="${escapeHtml(factId)}" data-is-child="${isChild ? '1' : '0'}">保存修改</button>
        <button type="button" class="eg-btn eg-btn-ghost" data-action="cancelFactEditor" data-fact-id="${escapeHtml(factId)}" data-is-child="${isChild ? '1' : '0'}">取消</button>
      </div>
    </div>`;
}

function renderFactCard(item, { isAllView = selectedNpcId === '__ALL__', isProtagonistView = selectedNpcId === '__USER__', allNpcs = [] } = {}) {
    const isSharedPerspective = Boolean(isAllView || isProtagonistView);
    const shortId = item.shortId || item.factId;
    const floorNum = Number(item.messageId ?? 0);
    const srcLabel = sourceTypeLabel(item.sourceType, item.sourceNpc);
    const isDistorted = Boolean(!isSharedPerspective && item.distortedContent);
    const displayText = (!isSharedPerspective && item.distortedContent) || item.content || '';
    const conflict = item.conflictRumor;
    const isEditingSelf = Boolean(editingFactId && editingFactId === item.factId);
    const tagsHtml = renderFactTagsHtml(item);
    let knowersHtml = '';
    if (isSharedPerspective) {
        if (Array.isArray(item.knowers) && item.knowers.length > 0) {
            knowersHtml = `<div class="eg-fact-knowers"><span>知情：</span>${item.knowers.map(k => `<button type="button" class="eg-knower-tag" data-action="selectNpc" data-npc-id="${escapeHtml(k.id)}">${escapeHtml(k.name || k.id)}</button>`).join('')}</div>`;
        } else {
            const emptyKnowerChip = item.soloProtagonist
                ? '<span class="eg-knower-chip eg-knower-chip--solo">🧑 仅主角知情</span>'
                : '<span class="eg-knower-chip eg-knower-chip--orphan">⚪ 无 NPC 知情</span>';
            knowersHtml = `<div class="eg-fact-knowers"><span>知情：</span>${emptyKnowerChip}</div>`;
        }
    }
    
    const cls = ['eg-memory-card'];
    if(item.isCore) cls.push('is-core');
    if(item.isEpisode) cls.push('is-episode');
    if(item.isSecret) cls.push('is-secret');
    if(isEditingSelf) cls.push('is-editing');
    
    let childHtml = '';
    if(item.isEpisode) {
       const children = Array.isArray(item.childFacts) ? item.childFacts : [];
       const childCount = children.length || (Array.isArray(item.childFactIds) ? item.childFactIds.length : 0);
       const hasEditingChild = Boolean(editingFactId && children.some(c => c?.factId === editingFactId));
       const isExpanded = expandedEpisodeIds.has(item.factId) || hasEditingChild;
       const floorText = Array.isArray(item.floorRange) && item.floorRange.length >= 2
                ? `F${item.floorRange[0]}~${item.floorRange[1]}`
                : `F${floorNum}`;
                
       if (isExpanded && children.length) {
          childHtml = `<div class="eg-episode-children">${children.map(c => {
             const cFloor = Number(c.messageId ?? 0);
             const cEditing = Boolean(editingFactId && editingFactId === c.factId);
             return `<div class="eg-child-item${cEditing ? ' is-editing' : ''}" data-child-fact-id="${escapeHtml(c.factId)}">
               <div class="eg-child-row">
                 <div class="eg-child-main">
                   <div class="eg-child-meta">${cFloor===-1?'开局':`F${cFloor}`} · ${escapeHtml(c.shortId||c.factId)}</div>
                   <div class="eg-child-text">${escapeHtml((!isSharedPerspective && c.distortedContent) || c.content)}</div>
                   ${renderFactTagsHtml(c)}
                 </div>
                 <div class="eg-child-actions">
                   <button type="button" class="eg-btn eg-btn-ghost eg-child-edit-btn" data-action="openFactEditor" data-fact-id="${escapeHtml(c.factId)}" data-is-child="1">编辑</button>
                   <button type="button" class="eg-btn-star ${c.isCore ? 'is-core' : ''}" data-action="toggleFactCore" data-fact-id="${escapeHtml(c.factId)}" data-is-core="${c.isCore ? '1' : '0'}" aria-pressed="${c.isCore ? 'true' : 'false'}" title="升格独立核心记忆">${c.isCore?'⭐':'☆'}</button>
                 </div>
               </div>
               ${cEditing ? renderFactEditorHtml(c, { isAllView: isSharedPerspective, isProtagonistView, isChild: true, allNpcs }) : ''}
             </div>`;
          }).join('')}</div>`;
       }
       
       return `<article class="${cls.join(' ')}" data-fact-id="${escapeHtml(item.factId)}">
          <div class="eg-card-top">
            <div class="eg-card-badges">
              ${item.isCore ? '<span class="eg-badge eg-badge-core">⭐ 核心</span>' : ''}
              <span class="eg-badge eg-badge-ep">📦 大事件 · ${childCount} 条细节</span>
              ${item.isSecret ? '<span class="eg-badge eg-badge-secret">🔒 私密</span>' : ''}
              <span class="eg-badge eg-badge-mono">${floorText}</span>
              <span class="eg-badge">📍 ${escapeHtml(srcLabel)}</span>
            </div>
            ${!item.isEpisode ? `<button type="button" class="eg-btn-star ${item.isCore?'is-core':''}" data-action="toggleFactCore" data-fact-id="${escapeHtml(item.factId)}" data-is-core="${item.isCore ? '1' : '0'}" aria-pressed="${item.isCore ? 'true' : 'false'}">${item.isCore?'⭐':'☆'}</button>` : ''}
          </div>
          <div class="eg-card-content">${escapeHtml(displayText)}</div>
          ${tagsHtml}
          ${knowersHtml}
          ${isEditingSelf ? renderFactEditorHtml(item, { isAllView: isAllView, isProtagonistView, isChild: false, allNpcs }) : ''}
          ${childHtml}
          <div class="eg-card-footer">
            <div class="eg-card-actions">
              <button type="button" class="eg-btn eg-btn-ghost" data-action="toggleEpisodeExpand" data-fact-id="${escapeHtml(item.factId)}">${isExpanded ? '收起细节 ▴' : `展开 ${childCount} 条细节 ▾`}</button>
              <button type="button" class="eg-btn eg-btn-ghost" data-action="openFactEditor" data-fact-id="${escapeHtml(item.factId)}" data-is-child="0">编辑</button>
              <button type="button" class="eg-btn eg-btn-ghost" data-action="unconsolidateEpisode" data-fact-id="${escapeHtml(item.factId)}">解除合并</button>
            </div>
          </div>
       </article>`;
    }
    
    const isProtagUnknown = item.protagonistKnown === false || item.involvesProtagonist === false;
    const unknownTagHtml = (isAllView && isProtagUnknown) ? '<span class="eg-tag">🙈 主角不知情</span>' : '';
    const cardTagsRowHtml = tagsHtml
        ? (unknownTagHtml ? tagsHtml.replace('<div class="eg-fact-tags">', `<div class="eg-fact-tags">${unknownTagHtml}`) : tagsHtml)
        : (unknownTagHtml ? `<div class="eg-fact-tags">${unknownTagHtml}</div>` : '');
    const toggleKnownBtnHtml = (isProtagonistView || isAllView)
        ? (!isProtagUnknown
            ? `<button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="toggleFactProtagonistKnown" data-fact-id="${escapeHtml(item.factId ?? item.id ?? '')}" data-next-known="0" title="将此条移出主角视野（例如主角当时在睡觉/不在场/不知情），不影响 NPC 记忆">🙈 设为不知情</button>`
            : `<button type="button" class="eg-btn eg-btn-ghost eg-btn-sm" data-action="toggleFactProtagonistKnown" data-fact-id="${escapeHtml(item.factId ?? item.id ?? '')}" data-next-known="1" title="标记主角已知晓此条记忆">👁️ 标为主角已知</button>`)
        : '';

    return `<article class="${cls.join(' ')}" data-fact-id="${escapeHtml(item.factId)}">
       <div class="eg-card-top">
         <div class="eg-card-badges">
           ${item.isCore ? '<span class="eg-badge eg-badge-core">⭐ 核心</span>' : ''}
           ${item.isSecret ? '<span class="eg-badge eg-badge-secret">🔒 私密</span>' : ''}
           <span class="eg-badge eg-badge-mono">F${floorNum}</span>
           <span class="eg-badge">📍 ${escapeHtml(srcLabel)}</span>
         </div>
         <button type="button" class="eg-btn-star ${item.isCore?'is-core':''}" data-action="toggleFactCore" data-fact-id="${escapeHtml(item.factId)}" data-is-core="${item.isCore ? '1' : '0'}" aria-pressed="${item.isCore ? 'true' : 'false'}">${item.isCore?'⭐':'☆'}</button>
       </div>
       <div class="eg-card-content">${escapeHtml(displayText)}</div>
       ${cardTagsRowHtml}
       ${conflict ? `<div style="font-size:12px; color:var(--hr-red); margin-top:4px;">冲突存疑: ${escapeHtml(conflict.distortedContent||'')}</div>` : ''}
       ${knowersHtml}
       ${isEditingSelf ? renderFactEditorHtml(item, { isAllView: isAllView, isProtagonistView, isChild: false, allNpcs }) : ''}
       <div class="eg-card-footer">
         <div class="eg-card-actions">
           <button type="button" class="eg-btn eg-btn-ghost" data-action="openFactEditor" data-fact-id="${escapeHtml(item.factId)}" data-is-child="0">编辑</button>
           ${toggleKnownBtnHtml}
           ${!isSharedPerspective ? `<button type="button" class="eg-btn eg-btn-ghost" data-action="revokeFact" data-fact-id="${escapeHtml(item.factId)}">忘却</button>` : ''}
           <button type="button" class="eg-btn eg-btn-ghost" data-action="deleteFact" data-fact-id="${escapeHtml(item.factId)}" style="color:var(--hr-red);">删除</button>
         </div>
       </div>
    </article>`;
}
function triggerJsonDownload(filename, jsonText) {
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename || '哈罗记忆库_备份.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function saveNpcMetaFromPanel() {
    if (!selectedNpcId || selectedNpcId === '__ALL__' || selectedNpcId === '__USER__') return false;
    if (!actions?.saveNpcMeta) throw new Error('当前版本暂不支持保存角色信息');
    const panel = root();
    const aliases = parseTagList(panel?.querySelector('[data-wb="aliases"]')?.value);
    const abilities = parseTagList(panel?.querySelector('[data-wb="abilities"]')?.value);
    const key = `${selectedNpcId}|${aliases.join('\u0001')}|${abilities.join('\u0001')}`;
    if (pendingMetaSave?.key === key) {
        await pendingMetaSave.promise;
        return false;
    }
    const inspected = actions?.inspectNpc?.(selectedNpcId);
    const prevKey = `${selectedNpcId}|${(inspected?.aliases || []).join('\u0001')}|${(inspected?.abilities || []).join('\u0001')}`;
    if (inspected && prevKey === key) {
        setNotice('✓ 已保存角色信息', 'ok');
        return false;
    }
    const promise = actions.saveNpcMeta(selectedNpcId, { aliases, abilities });
    pendingMetaSave = { key, promise };
    try {
        const saved = await promise;
        if (saved === false) {
            throw new Error('当前聊天已切换或正在回填，未保存角色信息');
        }
        setNotice('✓ 已保存角色信息', 'ok');
        return true;
    } finally {
        if (pendingMetaSave?.promise === promise) pendingMetaSave = null;
    }
}

function readBool(panel, key, fallback) {
    const sw = panel?.querySelector(`.eg-switch[data-field="${key}"]`);
    if (sw) return sw.classList.contains('on');
    const cb = panel?.querySelector(`input[type="checkbox"][data-config-field="${key}"], input[type="checkbox"][data-cfg="${key}"]`);
    if (cb) return Boolean(cb.checked);
    return Boolean(fallback);
}

async function saveSettingsFromPanel(options = {}) {
    const panel = root();
    if (!panel || !actions?.saveConfig) return;
    const cur = actions?.getState?.()?.settings || {};
    const prevStatusBarEnabled = cur.statusBarEnabled !== false;
    const speakerModeEl = panel.querySelector('[data-config-field="speakerMode"]');
    const speakerMode = speakerModeEl ? (speakerModeEl.value || 'follow') : (cur.speakerMode || 'follow');
    const activeSpeakerEl = panel.querySelector('[data-config-field="activeSpeaker"]');
    const activeSpeaker = activeSpeakerEl
        ? String(activeSpeakerEl.value || '').trim()
        : String(cur.activeSpeaker || '').trim();
    const isolationModeEl = panel.querySelector('[data-config-field="isolationMode"]');
    const isolationMode = isolationModeEl ? (isolationModeEl.value || 'cache_friendly') : (cur.isolationMode || 'cache_friendly');
    const recentWindowInput = panel.querySelector('[data-config-field="recentWindowSize"]');
    const topKInput = panel.querySelector('[data-config-field="topK"]');
    const maxPromptCharsInput = panel.querySelector('[data-config-field="maxPromptChars"]');
    const recentWindowSize = Math.min(64, Math.max(4, Number(recentWindowInput ? recentWindowInput.value : cur.recentWindowSize) || 16));
    const topK = Math.min(24, Math.max(1, Number(topKInput ? topKInput.value : cur.topK) || 8));
    const maxPromptChars = Math.min(32000, Math.max(400, Number(maxPromptCharsInput ? maxPromptCharsInput.value : cur.maxPromptChars) || 3200));
    if (recentWindowInput) recentWindowInput.value = String(recentWindowSize);
    if (topKInput) topKInput.value = String(topK);
    if (maxPromptCharsInput) maxPromptCharsInput.value = String(maxPromptChars);
    const activeSpeakerField = panel.querySelector('[data-config="activeSpeaker"]');
    if (activeSpeakerField) activeSpeakerField.hidden = speakerMode !== 'manual';
    const maskAbsentHistory = readBool(panel, 'maskAbsentHistory', cur.maskAbsentHistory ?? true);
    const hideUnresolvedLedger = readBool(panel, 'hideUnresolvedLedger', cur.hideUnresolvedLedger ?? false);
    const autoHideCoveredFloors = readBool(panel, 'autoHideCoveredFloors', cur.autoHideCoveredFloors ?? true);
    const showHaroFab = readBool(panel, 'showHaroFab', cur.showHaroFab ?? true);
    const statusBarEnabled = readBool(panel, 'statusBarEnabled', cur.statusBarEnabled ?? true);
    const statusBarDisplayModeEl = panel.querySelector('[data-cfg="statusBarDisplayMode"], [data-config-field="statusBarDisplayMode"]');
    const statusBarDisplayMode = statusBarDisplayModeEl
        ? (statusBarDisplayModeEl.value === 'floating' ? 'floating' : 'docked')
        : (cur.statusBarDisplayMode === 'floating' ? 'floating' : 'docked');
    const backfillSkipUserFloors = readBool(panel, 'backfillSkipUserFloors', cur.backfillSkipUserFloors ?? false);
    const skipRefusedSources = readBool(panel, 'skipRefusedSources', cur.skipRefusedSources ?? false);
    const inlineConsolidateEnabled = readBool(panel, 'inlineConsolidateEnabled', cur.inlineConsolidateEnabled ?? true);

    const patch = {
        speakerMode,
        activeSpeaker,
        isolationMode,
        recentWindowSize,
        topK,
        maxPromptChars,
        maskAbsentHistory,
        hideUnresolvedLedger,
        autoHideCoveredFloors,
        showHaroFab,
        statusBarEnabled,
        statusBarDisplayMode,
        backfillSkipUserFloors,
        skipRefusedSources,
        inlineConsolidateEnabled
    };
    const includeTagsEl = panel.querySelector('[data-config-field="includeTags"]');
    if (includeTagsEl) patch.includeTags = String(includeTagsEl.value || '');
    const backfillBatchTokensEl = panel.querySelector('[data-config-field="backfillBatchTokens"]');
    if (backfillBatchTokensEl) {
        const rawBatch = Number(backfillBatchTokensEl.value);
        const backfillBatchTokens = Number.isFinite(rawBatch) && rawBatch > 0
            ? Math.min(200000, Math.max(1500, Math.round(rawBatch)))
            : 0;
        backfillBatchTokensEl.value = String(backfillBatchTokens);
        patch.backfillBatchTokens = backfillBatchTokens;
    }
    const summaryTimeoutSecEl = panel.querySelector('[data-config-field="summaryTimeoutSec"]');
    if (summaryTimeoutSecEl) {
        const rawTimeoutStr = String(summaryTimeoutSecEl.value ?? '').trim();
        const rawTimeout = rawTimeoutStr === '' ? 600 : Number(rawTimeoutStr);
        const summaryTimeoutSec = Number.isFinite(rawTimeout) && rawTimeout >= 0
            ? (rawTimeout === 0 ? 0 : Math.max(10, Math.min(3600, Math.round(rawTimeout))))
            : 600;
        summaryTimeoutSecEl.value = String(summaryTimeoutSec);
        patch.summaryTimeoutSec = summaryTimeoutSec;
    }
    const includeRegexEl = panel.querySelector('[data-config-field="includeRegex"]');
    if (includeRegexEl) patch.includeRegex = String(includeRegexEl.value || '');
    const excludeTagsEl = panel.querySelector('[data-config-field="excludeTags"]');
    if (excludeTagsEl) patch.excludeTags = String(excludeTagsEl.value || '');
    const excludeRegexEl = panel.querySelector('[data-config-field="excludeRegex"]');
    if (excludeRegexEl) patch.excludeRegex = String(excludeRegexEl.value || '');

    await actions.saveConfig(patch);
    if ((options.forceStatusBarSync || statusBarEnabled !== prevStatusBarEnabled) && typeof actions?.setStatusBarEnabled === 'function') {
        await actions.setStatusBarEnabled(statusBarEnabled);
    }
    setNotice('✓ 已自动保存', 'ok');
}

function updateFloorPreviewDom(panel, res = {}) {
    if (!panel) return;
    const rawEl = panel.querySelector('[data-preview="raw"]');
    const textEl = panel.querySelector('[data-preview="text"]');
    const reasonEl = panel.querySelector('[data-preview="reasonBox"]');
    const badgeEl = panel.querySelector('[data-preview="statusBadge"]');

    if (rawEl) rawEl.value = res.raw ?? '';
    if (textEl) textEl.value = res.text ?? '';

    if (badgeEl) {
        badgeEl.style.display = '';
        if (!res.ok || res.status === 'invalid_rule' || res.status === 'missing_floor') {
            badgeEl.className = 'eg-badge egm-badge egm-badge-distorted';
            badgeEl.textContent = res.status === 'missing_floor' ? '楼层不存在' : '规则错误';
        } else if (res.status === 'include_miss' || res.status === 'excluded_empty' || res.status === 'include_empty' || res.status === 'empty_after_default_strip') {
            badgeEl.className = 'eg-badge egm-badge egm-badge-conflict';
            badgeEl.textContent = '本楼将跳过';
        } else if (res.status === 'matched') {
            badgeEl.className = 'eg-badge egm-badge egm-badge-secret';
            badgeEl.textContent = '已匹配提取';
        } else if (res.status === 'user_preserved') {
            badgeEl.className = 'eg-badge egm-badge egm-badge-ok';
            badgeEl.textContent = '玩家输入保留';
        } else {
            badgeEl.className = 'eg-badge egm-badge egm-badge-ok';
            badgeEl.textContent = '系统/默认保留';
        }
    }

    if (reasonEl) {
        reasonEl.style.display = '';
        const reasonText = res.reason || (res.ok ? '处理成功' : '处理失败');
        const errorSuffix = Array.isArray(res.errors) && res.errors.length ? `\n${res.errors.join('\n')}` : '';
        reasonEl.textContent = reasonText + errorSuffix;

        if (!res.ok || res.status === 'invalid_rule' || res.status === 'missing_floor') {
            reasonEl.style.background = 'rgba(217, 63, 63, 0.18)';
            reasonEl.style.color = 'var(--egm-danger, #d93f3f)';
            reasonEl.style.border = '1px solid rgba(217, 63, 63, 0.35)';
        } else if (res.status === 'include_miss' || res.status === 'excluded_empty' || res.status === 'include_empty' || res.status === 'empty_after_default_strip') {
            reasonEl.style.background = 'rgba(217, 130, 24, 0.18)';
            reasonEl.style.color = 'var(--egm-warn, #d98218)';
            reasonEl.style.border = '1px solid rgba(217, 130, 24, 0.35)';
        } else {
            reasonEl.style.background = 'rgba(46, 159, 82, 0.15)';
            reasonEl.style.color = 'var(--egm-ok, #2e9f52)';
            reasonEl.style.border = '1px solid rgba(46, 159, 82, 0.35)';
        }
    }
}

async function saveApisFromPanel(noticeText = '✓ 接口设置已保存', onlyKind = null) {
    const state = actions?.getState?.() || {};
    let finalNotice = noticeText;
    
    let summaryDraft = state.summaryApi || { mode: 'tavern' };
    let vectorDraft = state.vectorApi || { mode: 'disabled' };
    
    let handledSummary = false;
    let handledVector = false;

    if (onlyKind === 'summary' || onlyKind === 'vector') {
        const otherKind = onlyKind === 'summary' ? 'vector' : 'summary';
        const onlyDraft = draft(onlyKind);
        if (onlyKind === 'summary') summaryDraft = onlyDraft;
        else vectorDraft = onlyDraft;
        handledSummary = onlyKind === 'summary';
        handledVector = onlyKind === 'vector';
        
        if (apiDirty[otherKind]) {
            const otherDraft = draft(otherKind);
            const mode = otherDraft.mode;
            const canSave = mode === 'tavern' || mode === 'disabled' || 
                            (mode === 'profile' && otherDraft.profileId) || 
                            (mode === 'openai-compatible' && otherDraft.baseUrl && otherDraft.model);
            if (canSave) {
                if (otherKind === 'summary') summaryDraft = otherDraft;
                else vectorDraft = otherDraft;
                handledSummary = true;
                handledVector = true;
                finalNotice = '✓ 已同时保存总结与向量接口设置';
            } else {
                finalNotice = '✓ 当前接口已保存（另一侧尚有未填完的草稿，补全后请再点保存）';
            }
        }
    } else {
        summaryDraft = draft('summary');
        vectorDraft = draft('vector');
        handledSummary = true;
        handledVector = true;
    }

    const payload = {
        summary: summaryDraft,
        vector: vectorDraft
    };
    
    await actions.saveApis(payload);
    
    if (handledSummary) {
        apiDirty.summary = false;
        const section = root()?.querySelector(`[data-api="summary"]`);
        section?.querySelectorAll('[data-field="apiKey"]').forEach(input => { input.value = ''; });
        section?.querySelectorAll('[data-field="clearKey"]').forEach(input => { input.checked = false; });
    }
    if (handledVector) {
        apiDirty.vector = false;
        const section = root()?.querySelector(`[data-api="vector"]`);
        section?.querySelectorAll('[data-field="apiKey"]').forEach(input => { input.value = ''; });
        section?.querySelectorAll('[data-field="clearKey"]').forEach(input => { input.checked = false; });
    }
    
    setNotice(finalNotice, 'ok');
}

function clearMergeState(panel = root()) {
    mergeDraft = null;
    mergePreview = null;
    mergePreviewSeq++;
    const box = panel?.querySelector('[data-wb="mergeBox"]');
    if (box) {
        box.hidden = true;
        box.innerHTML = '';
    }
}

function renderMergePreviewHtml(preview) {
    const addedAliasesText = Array.isArray(preview.addedAliases) && preview.addedAliases.length
        ? preview.addedAliases.join('、')
        : '（保留目标已包含旧称呼）';
    const abilitiesText = Array.isArray(preview.mergedAbilities) && preview.mergedAbilities.length
        ? `<div class="egm-merge-meta">合并后专长：${escapeHtml(preview.mergedAbilities.join('、'))}</div>`
        : '';
    const overlapNote = preview.overlapMemoryCount > 0 ? `（含重合 ${preview.overlapMemoryCount} 条）` : '';
    return `<div class="egm-merge-summary">
      <div class="egm-merge-counts">
        <span>将被合并：<strong>${escapeHtml(preview.sourceName || preview.sourceId)}</strong>（${preview.sourceMemoryCount} 条记忆）</span>
        <span>保留目标：<strong>${escapeHtml(preview.targetName || preview.targetId)}</strong>（${preview.targetMemoryCount} 条记忆）</span>
        <span>迁移后预计：<strong>${preview.mergedMemoryCount} 条记忆</strong>${overlapNote}</span>
      </div>
      <div class="egm-merge-meta">旧名自动转为别名：<strong>${escapeHtml(addedAliasesText)}</strong></div>
      ${abilitiesText}
      <div class="egm-merge-hint">将在当前聊天原子迁移知识、能力、实体索引、在场参与者、来源/冲突传闻与历史 swipe 分支，不会向旁观角色授权。</div>
      <label class="egm-checkbox-inline">
        <input type="checkbox" data-wb="mergeConfirmed">
        确认将「${escapeHtml(preview.sourceName || preview.sourceId)}」迁移并保留为「${escapeHtml(preview.targetName || preview.targetId)}」
      </label>
      <div class="egm-merge-actions">
        <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="confirmMergeNpc">确认迁移</button>
        <button class="menu_button egm-btn-sm" type="button" data-action="cancelMergeNpc">取消</button>
      </div>
    </div>`;
}

function renderMergeBox(panel, state = actions?.getState?.() || {}) {
    const box = panel?.querySelector('[data-wb="mergeBox"]');
    if (!box) return;
    if (!mergeDraft) {
        box.hidden = true;
        box.innerHTML = '';
        return;
    }
    const inspector = state.inspector || {};
    const npcs = collectWorkbenchNpcs(inspector.npcs, inspector).filter(n => !n.isArchived);
    const sourceNpc = npcs.find(n => n.id === mergeDraft.sourceId);
    const targets = npcs.filter(n => n.id !== mergeDraft.sourceId);
    if (!sourceNpc || !targets.length) {
        clearMergeState(panel);
        return;
    }
    const countOf = id => {
        const inspected = actions?.inspectNpc?.(id);
        return Array.isArray(inspected?.items) ? inspected.items.length : 0;
    };
    const sourceLabel = sourceNpc.name || sourceNpc.id;
    box.hidden = false;
    box.innerHTML = `<div class="egm-merge-head">
      <strong>合并到…（当前：${escapeHtml(sourceLabel)} · ${countOf(sourceNpc.id)} 条记忆）</strong>
      <button class="menu_button egm-btn-sm" type="button" data-action="cancelMergeNpc">取消</button>
    </div>
    <label class="egm-field">
      <span>选择保留的目标角色</span>
      <select class="text_pole" data-wb="mergeTarget">
        <option value="">请选择要保留的目标角色…</option>
        ${targets.map(t => `<option value="${escapeHtml(t.id)}" ${t.id === mergeDraft.targetId ? 'selected' : ''}>${escapeHtml(t.name || t.id)}（${countOf(t.id)} 条记忆）</option>`).join('')}
      </select>
    </label>
    <div class="egm-merge-preview" data-wb="mergePreview">
      ${mergePreview ? renderMergePreviewHtml(mergePreview) : '<p class="egm-merge-hint">请选择保留目标角色以预览双方记忆数；确认前不会修改任何记忆。</p>'}
    </div>`;
}

async function handleMergeTargetChange(panel, targetId) {
    const cleanTarget = String(targetId || '').trim();
    const state = actions?.getState?.() || {};
    const chatId = state.inspector?.chatId;
    if (!mergeDraft || !state.hasChat || !chatId || mergeDraft.chatId !== chatId || mergeDraft.sourceId !== selectedNpcId) {
        clearMergeState(panel);
        throw Error('合并预览已失效，请重新点击「合并到…」');
    }
    if (state.running) {
        clearMergeState(panel);
        throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
    }
    mergeDraft.targetId = cleanTarget;
    mergePreview = null;
    const seq = ++mergePreviewSeq;
    const previewNode = panel?.querySelector('[data-wb="mergePreview"]');
    if (!cleanTarget) {
        if (previewNode) {
            previewNode.innerHTML = '<p class="egm-merge-hint">请选择保留目标角色以预览双方记忆数；确认前不会修改任何记忆。</p>';
        }
        return null;
    }
    if (!actions?.previewMergeNpc) throw Error('当前版本暂不支持角色合并预览');
    const result = await actions.previewMergeNpc(mergeDraft.sourceId, cleanTarget);
    const liveChatId = actions.getState()?.inspector?.chatId;
    if (seq !== mergePreviewSeq || root() !== panel || liveChatId !== chatId || selectedNpcId !== mergeDraft?.sourceId) {
        return null;
    }
    mergePreview = result;
    mergeDraft.targetId = result.targetId;
    if (previewNode) {
        previewNode.innerHTML = renderMergePreviewHtml(result);
    }
    return result;
}

function renderSeedEditor(panel, preview, npcs) {
    const editor = panel.querySelector('[data-wb="seedEditor"]');
    if (!preview.entries.length) {
        editor.textContent = '当前角色卡没有可读取的绑定世界书条目';
        return;
    }
    editor.innerHTML = `<label>来源条目<select class="text_pole" data-wb="seedEntry">${preview.entries.map((e, i) =>
        `<option value="${i}">${escapeHtml(e.book)} · ${escapeHtml(e.title)}</option>`).join('')}</select></label>
        <details open><summary>条目原文</summary><pre data-wb="seedSource"></pre></details>
        <label>原文摘录<textarea class="text_pole" data-wb="seedExcerpt" placeholder="从原文摘录一条已成立的设定"></textarea></label>
        <label>剧情时间<input class="text_pole" data-wb="seedTime" placeholder="例如 第1天·清晨"></label>
        <fieldset><legend>开局知情人（留空仅作作者设定）</legend>${npcs.map(n =>
          `<label><input type="checkbox" data-wb="seedKnower" value="${escapeHtml(n.id)}">${escapeHtml(n.name || n.id)}</label>`).join(' ')}</fieldset>
        <label><input type="checkbox" data-wb="seedConfirmed">确认摘录是开局已成立的事实；条件、计划和未来事件应留在世界书中</label>
        <button class="menu_button" type="button" data-action="importCharacterSeed">确认导入当前聊天</button>`;
    const source = editor.querySelector('[data-wb="seedEntry"]');
    const refresh = () => {
        editor.querySelector('[data-wb="seedSource"]').textContent = preview.entries[Number(source.value)].content;
        editor.querySelector('[data-wb="seedExcerpt"]').value = '';
        editor.querySelector('[data-wb="seedConfirmed"]').checked = false;
        editor.querySelectorAll('[data-wb="seedKnower"]').forEach(box => { box.checked = false; });
    };
    source.addEventListener('change', refresh);
    refresh();
}

async function handleClick(event) {
    if (event.target?.id === 'mobileDrawer') {
        event.target.classList.remove('open');
        return;
    }
    const target = event.target;
    const panel = root();

    if (target.closest('.eg-close-x')) {
        closeMemoryPanelPopup();
        return;
    }
    const haroTrigger = target.closest('.eg-haro-avatar, .eg-haro-btn');
    if (haroTrigger) {
        const avatarNode = haroTrigger.matches?.('.eg-haro-avatar')
            ? haroTrigger
            : (haroTrigger.querySelector?.('.eg-haro-avatar') || haroTrigger);
        const earsOpen = avatarNode.classList.toggle('ears-open');
        if (avatarNode !== haroTrigger) haroTrigger.classList.toggle('ears-open', earsOpen);
        const openImg = haroTrigger.querySelector?.('.eg-haro-open');
        if (openImg?.style?.display === 'none') openImg.style.display = '';
        return;
    }
    if (target.closest('#mobilePickerBtn')) {
        panel?.querySelector('#mobileDrawer')?.classList.add('open');
        return;
    }
    if (target.closest('#closeDrawerBtn')) {
        panel?.querySelector('#mobileDrawer')?.classList.remove('open');
        return;
    }
    if (target.closest('[data-sort]')) {
        npcSortMode = target.closest('[data-sort]').dataset.sort;
        panel?.querySelectorAll('[data-sort]').forEach(el => el.classList.toggle('active', el.dataset.sort === npcSortMode));
        renderWorkbench(actions?.getState?.(), { listOnly: false });
        return;
    }

    const tabBtn = event.target.closest('[role="tab"]');
    if (tabBtn) {
        switchTab(tabBtn.dataset.tab);
        return;
    }
    const button = event.target.closest('[data-action], .egm-close');
    if (!button) return;
    if (button.matches('.egm-close')) {
        closeMemoryPanelPopup();
        return;
    }
    const action = button.dataset.action;
    try {
        if (action === 'toggleAllStatusFold') {
            panelAllStatusCollapsed = !panelAllStatusCollapsed;
            setSavedBoolFlag(STORAGE_KEY_ALL_STATUS_COLLAPSED, panelAllStatusCollapsed);
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            return;
        }
        if (action === 'togglePanelStatusFold') {
            panelStatusCollapsed = !panelStatusCollapsed;
            setSavedBoolFlag(STORAGE_KEY_STATUS_COLLAPSED, panelStatusCollapsed);
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            return;
        }
        if (action === 'togglePanelRelFold') {
            panelRelCollapsed = !panelRelCollapsed;
            setSavedBoolFlag(STORAGE_KEY_REL_COLLAPSED, panelRelCollapsed);
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            return;
        }
        if (action === 'toggleNpcPresence') {
            const targetId = button.dataset.npcId || '';
            const nextPresent = button.dataset.nextPresent === '1';
            if (!targetId || targetId === '__USER__') return;
            if (typeof actions?.setNpcPresence !== 'function') throw new Error('当前版本暂不支持手动切换在场状态');
            const res = await actions.setNpcPresence(targetId, nextPresent);
            if (res?.ok === false) throw new Error('切换在场状态失败');
            const stateAfter = actions?.getState?.() || {};
            const npcObj = Array.isArray(stateAfter.npcs) ? stateAfter.npcs.find(n => n.id === targetId) : null;
            const npcLabel = npcObj?.name || targetId;
            setNotice(`✓ 已将「${npcLabel}」设为${nextPresent ? '在场' : '离场'}`, 'ok');
            refreshMemoryPanel();
            return;
        }
        if (action === 'clearAllPresence') {
            if (typeof actions?.clearAllPresence !== 'function') throw new Error('当前版本暂不支持清空在场状态');
            const res = await actions.clearAllPresence();
            if (res?.ok === false) throw new Error('清空在场状态失败');
            setNotice('✓ 已将全部角色设为离场', 'ok');
            refreshMemoryPanel();
            return;
        }
        if (action === 'clearAllManualOverrides') {
            if (typeof actions?.clearAllManualOverrides !== 'function') throw new Error('当前版本暂不支持清除全部手改锁定');
            const res = await actions.clearAllManualOverrides();
            if (res?.ok === false) {
                throw new Error(res.reason === 'backfill_running' ? '记忆回溯进行中，请稍后再试' : '清除全部手改锁定失败');
            }
            setNotice(`✓ 已清除全部手改锁定（状态 ${res?.clearedStatusFields || 0} 项、关系 ${res?.clearedRelations || 0} 条），已恢复随记忆自动更新`, 'ok');
            refreshMemoryPanel({ force: true });
            return;
        }
        if (action === 'inferPresenceFromLatest') {
            if (typeof actions?.inferPresenceFromLatestFloor !== 'function') throw new Error('当前版本暂不支持按最新楼层识别在场');
            const res = await actions.inferPresenceFromLatestFloor();
            if (res?.ok === false) {
                throw new Error(res.reason === 'no_visible_floor' ? '当前聊天暂无可扫描的可见楼层' : '按最新楼层识别在场失败');
            }
            const presentIds = Array.isArray(res?.presentNpcIds) ? res.presentNpcIds : [];
            if (presentIds.length > 0) {
                const stateAfter = actions?.getState?.() || {};
                const npcList = Array.isArray(stateAfter?.inspector?.npcs)
                    ? stateAfter.inspector.npcs
                    : (Array.isArray(stateAfter?.npcs) ? stateAfter.npcs : []);
                const npcMap = new Map(npcList.map(n => [n.id, n.name || n.id]));
                const names = presentIds.map(id => npcMap.get(id) || id);
                setNotice(`✓ 已按最新楼层识别 ${presentIds.length} 位在场角色：${names.join('、')}`, 'ok');
            } else {
                setNotice('最新楼层未匹配到已登记角色，已保持离场', 'ok');
            }
            refreshMemoryPanel();
            return;
        }
        if (action === 'gotoRelations') {
            const targetId = button.dataset.npcId || '';
            if (targetId) {
                relFocusNpcId = targetId;
                relScope = 'all';
            }
            relRenderLimit = REL_PAGE_SIZE;
            switchTab('relations');
            renderRelationsTab(panel, actions?.getState?.());
            return;
        }
        if (action === 'togglePanelBatchStatus') {
            const targetId = button.dataset.npcId || '';
            panelInlineStatus = null;
            if (panelBatchEditingNpcId === targetId) {
                panelBatchEditingNpcId = '';
            } else {
                panelBatchEditingNpcId = targetId;
                panelStatusCollapsed = false;
                setSavedBoolFlag(STORAGE_KEY_STATUS_COLLAPSED, false);
            }
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            if (panelBatchEditingNpcId) {
                focusInputEl(panel?.querySelector('[data-panel-batch-form] input[data-panel-batch-input]'));
            }
            return;
        }
        if (action === 'cancelPanelBatchStatus') {
            panelBatchEditingNpcId = '';
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            return;
        }
        if (action === 'savePanelBatchStatus') {
            const targetId = button.dataset.npcId || panelBatchEditingNpcId;
            if (!targetId) return;
            const allBatchForms = [...(panel?.querySelectorAll?.('[data-panel-batch-form]') || [])];
            const form = allBatchForms.find(el => (el.dataset?.panelBatchForm ?? el.getAttribute?.('data-panel-batch-form')) === targetId)
                || allBatchForms[0]
                || null;
            const inputs = form ? [...form.querySelectorAll('input[data-panel-batch-input]')] : [];
            const patch = {};
            for (const inp of inputs) {
                const fKey = inp.dataset?.panelBatchInput || inp.getAttribute?.('data-panel-batch-input');
                if (!fKey) continue;
                const val = String(inp.value ?? '');
                const initVal = inp.dataset?.initialValue ?? inp.getAttribute?.('data-initial-value') ?? '';
                if (val !== initVal) patch[fKey] = val;
            }
            if (Object.keys(patch).length === 0) {
                panelBatchEditingNpcId = '';
                refreshMemoryPanel({ force: true });
                return;
            }
            if (typeof actions?.setStatusOverridesBatch === 'function') {
                const res = await actions.setStatusOverridesBatch(targetId, patch);
                if (res?.ok === false) throw new Error('保存状态失败');
            } else if (typeof actions?.setStatusOverride === 'function') {
                for (const [fKey, fVal] of Object.entries(patch)) {
                    await actions.setStatusOverride(targetId, fKey, fVal);
                }
            }
            panelBatchEditingNpcId = '';
            setNotice('✓ 已批量保存角色状态', 'ok');
            refreshMemoryPanel({ force: true });
            return;
        }
        if (action === 'startPanelInlineStatus') {
            const targetId = button.dataset.npcId || '';
            const field = button.dataset.field || '';
            if (!targetId || !field) return;
            panelBatchEditingNpcId = '';
            panelInlineStatus = { npcId: targetId, field };
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            focusInputEl(panel?.querySelector('input[data-panel-inline-input]'));
            return;
        }
        if (action === 'cancelPanelInlineStatus') {
            panelInlineStatus = null;
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            return;
        }
        if (action === 'savePanelInlineStatus') {
            const targetId = button.dataset.npcId || panelInlineStatus?.npcId || '';
            const field = button.dataset.field || panelInlineStatus?.field || '';
            if (!targetId || !field) return;
            const inlineInputs = [...(panel?.querySelectorAll?.('input[data-panel-inline-input]') || [])];
            const inp = inlineInputs.find(el => (el.dataset?.panelInlineInput ?? el.getAttribute?.('data-panel-inline-input')) === field)
                || inlineInputs[0]
                || null;
            const val = String(inp?.value ?? '');
            if (typeof actions?.setStatusOverride === 'function') {
                const res = await actions.setStatusOverride(targetId, field, val);
                if (res?.ok === false) throw new Error('保存状态失败');
            }
            panelInlineStatus = null;
            setNotice('✓ 已更新状态字段', 'ok');
            refreshMemoryPanel({ force: true });
            return;
        }
        if (action === 'clearPanelStatusOverride') {
            const targetId = button.dataset.npcId || '';
            const field = button.dataset.field || '';
            if (!targetId || !field) return;
            if (typeof actions?.clearStatusOverride === 'function') {
                const res = await actions.clearStatusOverride(targetId, field);
                if (!res || res.ok === false) {
                    const msg = res?.reason === 'backfill_running'
                        ? '记忆补缺进行中，请稍后再试'
                        : (res?.message || '恢复自动追踪失败');
                    setNotice(msg, 'error', 0);
                    return;
                }
            }
            panelInlineStatus = null;
            setNotice('✓ 已恢复自动追踪', 'ok');
            refreshMemoryPanel({ force: true });
            return;
        }
        if (action === 'toggleRelAddForm') {
            relAddOpen = !relAddOpen;
            renderRelationsTab(panel, actions?.getState?.());
            if (relAddOpen) {
                focusInputEl(panel?.querySelector('[data-wb="relAddForm"] input[data-rel="addLabel"]'));
            }
            return;
        }
        if (action === 'submitRelAdd') {
            const form = panel?.querySelector('[data-wb="relAddForm"]');
            const from = String(form?.querySelector('[data-rel="addFrom"]')?.value || '').trim();
            const to = String(form?.querySelector('[data-rel="addTo"]')?.value || '').trim();
            const label = String(form?.querySelector('[data-rel="addLabel"]')?.value || '').trim();
            if (!from || !to) throw new Error('请选择关系双方角色');
            if (from === to) throw new Error('不能添加角色与自身的关系');
            if (!label) throw new Error('请输入关系说明');
            if (typeof actions?.upsertRelation !== 'function') throw new Error('当前版本暂不支持编辑人物关系');
            const res = await actions.upsertRelation(from, to, label);
            if (!res?.ok) {
                const reason = res?.reason;
                if (reason === 'archived_npc') throw new Error('不能为已归档角色添加关系');
                if (reason === 'backfill_running') throw new Error('正在补缺中，请稍后再试');
                if (reason === 'self_relation') throw new Error('不能添加角色与自身的关系');
                if (reason === 'empty_label') throw new Error('请输入关系说明');
                if (reason === 'invalid_endpoint') throw new Error('请选择有效的关系双方角色');
                throw new Error('添加关系失败');
            }
            const latestState = actions?.getState?.() || {};
            const latestSnap = getPanelStatusSnapshot(latestState);
            const latestInspector = latestState.inspector || {};
            const latestProtag = latestSnap?.protagonist?.name ? latestSnap.protagonist : latestInspector.protagonist;
            const isProtagIdLatest = (id) => id === '__USER__' || (latestProtag?.id && id === latestProtag.id);
            const normFrom = isProtagIdLatest(res.from || from) ? '__USER__' : (res.from || from);
            const normTo = isProtagIdLatest(res.to || to) ? '__USER__' : (res.to || to);
            const latestPresent = new Set(Array.isArray(latestSnap?.presentNpcIds) ? latestSnap.presentNpcIds : []);
            latestPresent.add('__USER__');
            const latestNameMap = new Map();
            latestNameMap.set('__USER__', latestProtag?.name?.trim() || '主角');
            for (const n of [...(Array.isArray(latestSnap?.npcs) ? latestSnap.npcs : []), ...collectWorkbenchNpcs(latestInspector.npcs, latestInspector)]) {
                if (!n?.id) continue;
                if (!latestNameMap.has(n.id)) latestNameMap.set(n.id, n.name || n.id);
                if (n.isPresent === true) latestPresent.add(n.id);
            }
            let filterRelaxed = false;
            if (relScope === 'present' && (!latestPresent.has(normFrom) || !latestPresent.has(normTo))) {
                relScope = 'all';
                filterRelaxed = true;
            }
            if (relScope === 'protagonist' && normFrom !== '__USER__' && normTo !== '__USER__') {
                relScope = 'all';
                filterRelaxed = true;
            }
            if (relFocusNpcId) {
                const focusNorm = isProtagIdLatest(relFocusNpcId) ? '__USER__' : relFocusNpcId;
                if (focusNorm !== normFrom && focusNorm !== normTo) {
                    relFocusNpcId = '';
                    filterRelaxed = true;
                }
            }
            if (relSearchQuery.trim()) {
                const q = relSearchQuery.trim().toLowerCase();
                const fromName = (latestNameMap.get(normFrom) || normFrom).toLowerCase();
                const toName = (latestNameMap.get(normTo) || normTo).toLowerCase();
                if (!fromName.includes(q) && !toName.includes(q) && !label.toLowerCase().includes(q)) {
                    relSearchQuery = '';
                    filterRelaxed = true;
                }
            }
            relAddOpen = false;
            setNotice(filterRelaxed ? '✓ 已保存人物关系（已自动切换为显示全部关系）' : '✓ 已保存人物关系', 'ok');
            refreshMemoryPanel({ force: true });
            return;
        }
        if (action === 'resetRelFilters') {
            relScope = 'all';
            relFocusNpcId = '';
            relSearchQuery = '';
            relRenderLimit = REL_PAGE_SIZE;
            renderRelationsTab(panel, actions?.getState?.());
            return;
        }
        if (action === 'setRelScope') {
            const nextScope = button.dataset.relScope || 'present';
            if (['present', 'protagonist', 'all'].includes(nextScope)) {
                relScope = nextScope;
                relRenderLimit = REL_PAGE_SIZE;
                renderRelationsTab(panel, actions?.getState?.());
            }
            return;
        }
        if (action === 'focusRelNpc') {
            const targetId = button.dataset.npcId || '';
            relFocusNpcId = relFocusNpcId === targetId ? '' : targetId;
            relRenderLimit = REL_PAGE_SIZE;
            renderRelationsTab(panel, actions?.getState?.());
            return;
        }
        if (action === 'startRelInlineEdit') {
            const from = button.dataset.relFrom || '';
            const to = button.dataset.relTo || '';
            if (!from || !to) return;
            relReverseAddingKey = '';
            relEditingKey = `${from}\u0000${to}`;
            renderRelationsTab(panel, actions?.getState?.());
            focusInputEl(panel?.querySelector('input[data-rel="inlineInput"]'));
            return;
        }
        if (action === 'cancelRelInlineEdit') {
            relEditingKey = '';
            renderRelationsTab(panel, actions?.getState?.());
            return;
        }
        if (action === 'saveRelInlineEdit') {
            const from = button.dataset.relFrom || '';
            const to = button.dataset.relTo || '';
            if (!from || !to) return;
            const inlineRelInputs = [...(panel?.querySelectorAll?.('input[data-rel="inlineInput"]') || [])];
            const inp = inlineRelInputs.find(el =>
                (el.dataset?.relFrom ?? el.getAttribute?.('data-rel-from')) === from &&
                (el.dataset?.relTo ?? el.getAttribute?.('data-rel-to')) === to
            ) || inlineRelInputs[0] || null;
            const label = String(inp?.value ?? '').trim();
            if (!label) throw new Error('关系说明不能为空');
            if (typeof actions?.upsertRelation !== 'function') throw new Error('当前版本暂不支持编辑人物关系');
            const res = await actions.upsertRelation(from, to, label);
            if (!res?.ok) throw new Error('保存关系失败');
            relEditingKey = '';
            setNotice('✓ 已更新人物关系', 'ok');
            refreshMemoryPanel({ force: true });
            return;
        }
        if (action === 'startRelReverseAdd') {
            const from = button.dataset.relFrom || '';
            const to = button.dataset.relTo || '';
            if (!from || !to) return;
            relEditingKey = '';
            relReverseAddingKey = `${from}\u0000${to}`;
            renderRelationsTab(panel, actions?.getState?.());
            focusInputEl(panel?.querySelector('input[data-rel="reverseInput"]'));
            return;
        }
        if (action === 'cancelRelReverseAdd') {
            relReverseAddingKey = '';
            renderRelationsTab(panel, actions?.getState?.());
            return;
        }
        if (action === 'saveRelReverseAdd') {
            const from = button.dataset.relFrom || '';
            const to = button.dataset.relTo || '';
            if (!from || !to) return;
            const revInputs = [...(panel?.querySelectorAll?.('input[data-rel="reverseInput"]') || [])];
            const inp = revInputs.find(el =>
                (el.dataset?.relFrom ?? el.getAttribute?.('data-rel-from')) === from &&
                (el.dataset?.relTo ?? el.getAttribute?.('data-rel-to')) === to
            ) || revInputs[0] || null;
            const label = String(inp?.value ?? '').trim();
            if (!label) throw new Error('请输入反向关系说明');
            if (typeof actions?.upsertRelation !== 'function') throw new Error('当前版本暂不支持编辑人物关系');
            const res = await actions.upsertRelation(from, to, label);
            if (!res?.ok) throw new Error('保存反向关系失败');
            relReverseAddingKey = '';
            setNotice('✓ 已补写反向关系', 'ok');
            refreshMemoryPanel({ force: true });
            return;
        }
        if (action === 'deleteRel') {
            const from = button.dataset.relFrom || '';
            const to = button.dataset.relTo || '';
            if (!from || !to || typeof actions?.deleteRelation !== 'function') return;
            const res = await actions.deleteRelation(from, to);
            if (!res?.ok) throw new Error('删除关系失败');
            relEditingKey = '';
            setNotice('✓ 已删除该条关系', 'ok');
            refreshMemoryPanel();
            return;
        }
        if (action === 'clearRelOverride') {
            const from = button.dataset.relFrom || '';
            const to = button.dataset.relTo || '';
            if (!from || !to || typeof actions?.clearRelationOverride !== 'function') return;
            const res = await actions.clearRelationOverride(from, to);
            if (!res || res.ok === false) {
                const msg = res?.reason === 'backfill_running'
                    ? '记忆补缺进行中，请稍后再试'
                    : (res?.message || '恢复剧情自动关系失败');
                setNotice(msg, 'error', 0);
                return;
            }
            setNotice('✓ 已恢复剧情自动关系', 'ok');
            refreshMemoryPanel();
            return;
        }
        if (action === 'loadMoreRels') {
            relRenderLimit += REL_PAGE_SIZE;
            renderRelationsTab(panel, actions?.getState?.());
            return;
        }
        if (action === 'showAllRels') {
            relRenderLimit = Infinity;
            renderRelationsTab(panel, actions?.getState?.());
            return;
        }
        if (action === 'closePanel') {
            closeMemoryPanelPopup();
            return;
        }
        if (action === 'clearNpcSearch') {
            npcSearchQuery = '';
            panel?.querySelectorAll('[data-wb="npcSearch"]').forEach(el => el.value = '');
            syncSearchClearButtons(panel);
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            return;
        }
        if (action === 'clearMemSearch') {
            memorySearchQuery = '';
            const inps = panel?.querySelectorAll('[data-wb="search"]') || [];
            inps.forEach(el => el.value = '');
            syncSearchClearButtons(panel);
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        if (action === 'toggleBgGroup') {
            bgCollapsed = !bgCollapsed;
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            return;
        }
        if (action === 'toggleMobileHeaderCollapse') {
            mobileHeaderCollapsed = !mobileHeaderCollapsed;
            setSavedMobileHeaderCollapsed(mobileHeaderCollapsed);
            if (panel?.classList) {
                panel.classList.toggle('is-mobile-header-collapsed', mobileHeaderCollapsed);
            }
            const workbench = panel?.querySelector?.('.eg-memory-workbench');
            if (workbench?.classList) {
                workbench.classList.toggle('is-mobile-header-collapsed', mobileHeaderCollapsed);
            }
            button.textContent = mobileHeaderCollapsed ? '展开筛选 ▾' : '收起顶部 ▴';
            button.setAttribute?.('aria-expanded', String(!mobileHeaderCollapsed));
            return;
        }
        if (action === 'toggleSetting') {
            const field = button.dataset.field;
            const isOn = button.classList.toggle('on');
            button.setAttribute?.('aria-checked', String(isOn));
            if (field && panel) {
                panel.querySelectorAll(`.eg-switch[data-field="${field}"]`).forEach(el => {
                    el.classList.toggle('on', isOn);
                    el.setAttribute?.('aria-checked', String(isOn));
                });
            }
            await saveSettingsFromPanel({ forceStatusBarSync: field === 'statusBarEnabled' });
            return;
        }
        if (action === 'toggleNarratorBackground') {
            const { chatId, factId, enabled, secret } = button.dataset;
            if (chatId !== actions.getState().inspector?.chatId) throw Error('聊天已切换，请重新打开背景设定');
            const enable = enabled !== 'true';
            const secretConfirmed = enable && secret === 'true' && window.confirm('将这条秘密设为背景后，相关场景的旁白可能会写出它。确认启用？');
            if (enable && secret === 'true' && !secretConfirmed) return;
            button.disabled = true;
            try {
                await actions.setNarratorBackground(chatId, factId, enable, secretConfirmed);
            } finally {
                if (button.isConnected) button.disabled = false;
            }
            return;
        }
        if (action === 'gotoBackfill') {
            switchTab('backfill');
            return;
        }
        if (['createNpc', 'archiveNpc', 'restoreNpc', 'deleteNpc', 'loadCharacterSeed', 'importCharacterSeed', 'openMergeNpc', 'cancelMergeNpc', 'confirmMergeNpc'].includes(action)) {
            const panel = root();
            const state = actions.getState();
            const chatId = state.inspector?.chatId;
            if (action === 'cancelMergeNpc') {
                clearMergeState(panel);
                return;
            }
            if (!state.hasChat || !chatId) throw Error('请先打开聊天');
            const field = key => panel.querySelector('[data-wb="' + key + '"]');
            const npcId = selectedNpcId;
            const stillHere = () => root() === panel && actions.getState().inspector?.chatId === chatId;
            button.disabled = true;
            try {
                if (action === 'createNpc') {
                    const nameInput = button.closest('.eg-sidebar-footer, .eg-drawer-sheet')?.querySelector('[data-wb="newNpcName"]') || field('newNpcName');
                    const newName = (nameInput?.value || '').trim();
                    const result = await actions.createNpc({ name: newName });
                    if (stillHere()) {
                        selectedNpcId = result?.npcId || newName;
                        panel.querySelectorAll('[data-wb="newNpcName"]').forEach(el => { el.value = ''; });
                    }
                } else if (action === 'archiveNpc') {
                    if (npcId && npcId !== '__ALL__' && npcId !== '__USER__') await actions.archiveNpc(npcId);
                } else if (action === 'restoreNpc') {
                    const result = await actions.restoreNpc(button.dataset.npcId);
                    if (stillHere()) selectedNpcId = result?.npcId || button.dataset.npcId || selectedNpcId;
                } else if (action === 'deleteNpc') {
                    const targetNpcId = button.dataset.npcId || npcId;
                    if (!targetNpcId || targetNpcId === '__ALL__' || targetNpcId === '__USER__') return;
                    if (!actions?.deleteNpc) throw Error('当前版本暂不支持删除角色');
                    const confirmMsg = `确定彻底删除角色「${targetNpcId}」吗？该角色会从角色列表中永久移除，其既有记忆将保留为共同历史或转入「旁白背景设定」（不会丢失剧情）。`;
                    if (typeof globalThis.confirm === 'function' && !globalThis.confirm(confirmMsg)) {
                        return;
                    }
                    const result = await actions.deleteNpc(targetNpcId);
                    if (stillHere()) {
                        selectedNpcId = '__ALL__';
                        render(panel, actions.getState());
                        setNotice(`✓ 已删除角色「${result?.deletedNpcId || targetNpcId}」（${result?.preservedSharedFacts ?? 0} 条共同记忆已保留，${result?.convertedBackgroundFacts ?? 0} 条转入旁白背景）`, 'ok');
                    }
                } else if (action === 'openMergeNpc') {
                    if (state.running) throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
                    const npcs = Array.isArray(state.inspector?.npcs) ? state.inspector.npcs : [];
                    if (!npcId || !npcs.some(n => n.id === npcId)) throw Error('请先选择当前聊天的活跃角色');
                    if (npcs.length < 2) throw Error('当前聊天至少需要 2 位活跃角色才能合并');
                    mergeDraft = { chatId, sourceId: npcId, targetId: '' };
                    mergePreview = null;
                    mergePreviewSeq++;
                    renderMergeBox(panel, state);
                    return;
                } else if (action === 'confirmMergeNpc') {
                    if (state.running) throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
                    if (!mergePreview || mergePreview.chatId !== chatId || mergePreview.sourceId !== npcId) {
                        throw Error('请先选择保留目标角色并预览双方记忆数');
                    }
                    if (!field('mergeConfirmed')?.checked) {
                        throw Error('请先勾选确认迁移');
                    }
                    if (!actions?.confirmMergeNpc) throw Error('当前版本暂不支持角色合并');
                    const result = await actions.confirmMergeNpc({
                        token: mergePreview.token,
                        sourceId: mergePreview.sourceId,
                        targetId: mergePreview.targetId
                    });
                    if (stillHere()) {
                        clearMergeState(panel);
                        selectedNpcId = result.targetId;
                        setNotice(`✓ 已将「${result.sourceName || result.sourceId}」合并到「${result.targetName || result.targetId}」（共 ${result.mergedMemoryCount} 条记忆）`, 'ok');
                    }
                } else if (action === 'loadCharacterSeed') {
                    if (!npcId || npcId === '__ALL__' || npcId === '__USER__') throw Error('请先选择当前聊天的活跃角色');
                    seedPreview = null;
                    field('seedEditor').textContent = '';
                    const result = await actions.previewCharacterSeed(npcId);
                    if (!stillHere() || npcId !== selectedNpcId) return;
                    seedPreview = { ...result, npcId };
                    renderSeedEditor(panel, seedPreview, state.inspector.npcs);
                } else {
                    if (!seedPreview || seedPreview.chatId !== chatId || seedPreview.npcId !== npcId) throw Error('请先重新读取世界书');
                    if (!field('seedConfirmed').checked) throw Error('请先确认摘录是开局已成立的事实');
                    const result = await actions.importCharacterSeed({
                        token: seedPreview.token, index: Number(field('seedEntry').value),
                        excerpt: field('seedExcerpt').value.trim(), storyTime: field('seedTime').value.trim(),
                        knowers: [...panel.querySelectorAll('[data-wb="seedKnower"]:checked')].map(box => box.value), kind: 'fact'
                    });
                    if (stillHere()) setNotice(result.imported ? '已导入开局设定' : '这条设定已导入', 'ok');
                }
                if (stillHere()) renderWorkbench(actions.getState());
            } catch (error) {
                if (stillHere()) throw error;
            } finally {
                if (button.isConnected) button.disabled = false;
            }
            return;
        }
        if (action === 'loadMoreFacts') {
            factRenderLimit += FACT_PAGE_SIZE;
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        if (action === 'showAllFacts') {
            factRenderLimit = Infinity;
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        if (action === 'loadMoreCores') {
            coreRenderLimit += CORE_PAGE_SIZE;
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        if (action === 'selectNpc') {
            selectedNpcId = button.dataset.npcId || '';
            renamingNpcId = '';
            editingFactId = '';
            editingFactDraft = null;
            factRenderLimit = FACT_PAGE_SIZE;
            coreRenderLimit = CORE_PAGE_SIZE;
            lastFeedFilterKey = '';
            panel?.querySelector('#mobileDrawer')?.classList.remove('open');
            renderWorkbench(actions?.getState?.());
            return;
        }
        if (action === 'startRenameNpc') {
            const targetId = button.dataset.npcId || '';
            if (!targetId) return;
            renamingNpcId = targetId;
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            focusInputEl(panel?.querySelector('[data-wb="renameNpcInput"]'));
            return;
        }
        if (action === 'cancelRenameNpc') {
            renamingNpcId = '';
            renderWorkbench(actions?.getState?.(), { listOnly: false });
            return;
        }
        if (action === 'saveRenameNpc') {
            const targetId = button.dataset.npcId || renamingNpcId || '';
            if (!targetId) return;
            const input = panel?.querySelector('[data-wb="renameNpcInput"]');
            const nextName = String(input?.value ?? '').trim();
            if (!nextName) throw new Error('请输入新名字');
            const curState = actions?.getState?.();
            const curInspector = curState?.inspector || {};
            const allNpcs = [...(curInspector.npcs || []), ...(curInspector.archivedNpcs || [])];
            const curNpcObj = allNpcs.find(n => n && n.id === targetId);
            const currentName = String(curNpcObj?.name || targetId).trim();
            if (nextName === currentName) {
                renamingNpcId = '';
                renderWorkbench(curState, { listOnly: false });
                return;
            }
            if (typeof actions?.renameNpc !== 'function') throw new Error('当前版本暂不支持角色改名');
            const res = await actions.renameNpc(targetId, nextName);
            if (res?.reason === 'name_conflict') {
                throw new Error(`已存在同名角色「${res.conflictNpcId || nextName}」，如需合并请点击「合并到…」`);
            }
            if (!res || res.ok === false) {
                const reasonText = res?.reason === 'backfill_running' ? '记忆回填进行中，请稍后再试' : (res?.message || res?.reason || '角色改名失败');
                throw new Error(reasonText);
            }
            renamingNpcId = '';
            selectedNpcId = res.newId || nextName;
            setNotice(`✓ 已更名为「${selectedNpcId}」（原名已保留为别名，防止重复建角）`, 'ok');
            refreshMemoryPanel({ force: true });
            return;
        }
        if (action === 'openFactEditor') {
            const factId = button.dataset.factId || '';
            if (!factId) return;
            if (editingFactId === factId) {
                editingFactId = '';
                editingFactDraft = null;
            } else {
                editingFactId = factId;
                editingFactDraft = null;
            }
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        if (action === 'cancelFactEditor') {
            editingFactId = '';
            editingFactDraft = null;
            factRenderLimit = FACT_PAGE_SIZE;
            coreRenderLimit = CORE_PAGE_SIZE;
            lastFeedFilterKey = '';
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        if (action === 'saveFactEditor') {
            const factId = button.dataset.factId || editingFactId || '';
            if (!factId) return;
            const editorBox = button.closest('.eg-fact-editor')
                || panel?.querySelector(`.eg-fact-editor[data-fact-id="${factId}"]`)
                || panel?.querySelector('.eg-fact-editor');
            const contentInput = editorBox?.querySelector('[data-role="edit-content"]');
            const distortedInput = editorBox?.querySelector('[data-role="edit-distorted"]');
            const entitiesInput = editorBox?.querySelector('[data-role="edit-entities"]');
            const keywordsInput = editorBox?.querySelector('[data-role="edit-keywords"]');
            const knowersBox = editorBox?.querySelector('[data-role="edit-knowers"]');

            const rawContent = String(contentInput?.value ?? '');
            const content = rawContent.trim();
            const rawDistorted = distortedInput ? String(distortedInput.value ?? '') : undefined;
            const rawEntities = String(entitiesInput?.value ?? '');
            const rawKeywords = String(keywordsInput?.value ?? '');
            const selectedKnowers = knowersBox
                ? [...knowersBox.querySelectorAll('input[data-role="edit-knower-checkbox"]')]
                    .filter(cb => cb.checked)
                    .map(cb => String(cb.value || '').trim())
                    .filter(Boolean)
                : undefined;

            editingFactDraft = {
                factId,
                content: rawContent,
                distortedContent: rawDistorted,
                entities: rawEntities,
                keywords: rawKeywords,
                ...(selectedKnowers !== undefined ? { knowers: selectedKnowers } : {})
            };

            if (!content) {
                setNotice('记忆内容不能为空，请填写后再保存', 'warn', 0);
                return;
            }
            if (!actions?.updateFact) {
                setNotice('当前版本暂不支持编辑记忆', 'error', 0);
                return;
            }
            const state = actions?.getState?.() || {};
            const currentChatId = state.inspector?.chatId || state.chatName || '';
            if (!state.hasChat || !currentChatId) {
                setNotice('请先打开聊天', 'error', 0);
                return;
            }
            const patch = {
                content,
                entities: parseTagList(rawEntities),
                keywords: parseTagList(rawKeywords)
            };
            if (distortedInput && selectedNpcId && selectedNpcId !== '__ALL__' && selectedNpcId !== '__USER__') {
                patch.npcId = selectedNpcId;
                patch.distortedContent = rawDistorted.trim();
            }
            if (selectedKnowers !== undefined) {
                patch.knowers = selectedKnowers;
            }

            button.disabled = true;
            const prevLabel = button.textContent;
            button.textContent = '保存中…';
            try {
                const res = await actions.updateFact(currentChatId, factId, patch);
                if (res && res.ok === false) {
                    const reasonMsg = res.reason === 'empty_content'
                        ? '记忆内容不能为空'
                        : res.reason === 'backfill_running'
                            ? '回填期间不能编辑记忆，请等待当前任务完成'
                            : res.reason === 'invalid_chat'
                                ? '当前聊天已切换，请刷新后重试'
                                : res.reason === 'not_found'
                                    ? '该条记忆不存在或已被删除'
                                    : (res.message || '保存记忆修改失败');
                    throw new Error(reasonMsg);
                }
                editingFactId = '';
                editingFactDraft = null;
                setNotice(selectedKnowers !== undefined ? '✓ 已保存记忆、知情人与转跳词' : '✓ 已保存记忆与转跳词', 'ok');
                refreshMemoryPanel();
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = prevLabel;
                }
            }
            return;
        }
        if (action === 'setFilter') {
            memoryFilter = button.dataset.filter || 'all';
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        if ((action === 'start' || action === 'reindex') && isApiDirty()) {
            setNotice('请先保存自定义接口设置再运行', 'error', 0);
            return;
        }
        if (action === 'detachOrphanedSummaryBook') {
            if (typeof actions?.detachOrphanedSummaryBook !== 'function') {
                throw new Error('当前版本暂不支持解绑已删除的总结书');
            }
            const res = await actions.detachOrphanedSummaryBook();
            setNotice(`✓ 已解绑旧总结世界书（保留 ${res?.detachedEvents || 0} 条总结记录与 ${res?.preservedFloors || 0} 层覆盖记录），现在可以正常点「智能补缺」补漏楼层了！`, 'ok');
            refreshMemoryPanel({ force: true });
            return;
        }
        if (action === 'resetStatusBarFloatingPos') {
            actions.resetStatusBarFloatingPosition?.();
            setNotice('✓ 已重置悬浮状态栏位置', 'ok');
            return;
        }
        if (action === 'start') {
            const panelEl = root();
            const mode = panelEl?.querySelector('[name="egm-mode"]:checked')?.value || 'gap';
            const skipUserEl = panelEl?.querySelector('[data-cfg="backfillSkipUserFloors"]');
            const skipUserFloors = skipUserEl
                ? Boolean(skipUserEl.checked)
                : Boolean(actions.getState?.()?.settings?.backfillSkipUserFloors);
            const parseFloor = v => {
                if (v === undefined || v === null || String(v).trim() === '') return null;
                const n = Number(v);
                return Number.isFinite(n) && n >= 0 ? Math.max(0, Math.floor(n)) : null;
            };
            const floorStart = parseFloor(panelEl?.querySelector('[data-wb="backfillFloorStart"]')?.value);
            const floorEnd = parseFloor(panelEl?.querySelector('[data-wb="backfillFloorEnd"]')?.value);
            const starter = actions.startBackfill || actions.start;
            await starter(mode, { skipUserFloors, floorStart, floorEnd });
        } else if (action === 'stop') {
            await actions.stop();
        } else if (action === 'reindex') {
            await actions.reindex();
        } else if (action === 'applySummaryRpmPreset') {
            const section = root()?.querySelector('[data-api="summary"]');
            const rpm = Math.max(0, Math.min(120, Math.round(Number(button.dataset.rpm) || 0)));
            const interval = Math.max(0, Math.min(300, Math.round(Number(button.dataset.interval) || 0)));
            const rpmInput = section?.querySelector('[data-api-field="maxRpm"]');
            const intervalInput = section?.querySelector('[data-api-field="minIntervalSec"]');
            if (rpmInput) rpmInput.value = String(rpm);
            if (intervalInput) intervalInput.value = String(interval);
            apiDirty.summary = true;
            section?.querySelectorAll('[data-action="save"][data-kind="summary"]').forEach(btn => {
                btn.disabled = false;
            });
            refreshMemoryPanel();
            setNotice('已填入限速预设，请点击「保存接口设置」生效', 'muted');
            return;
        } else if (action === 'save') {
            button.disabled = true;
            const prevLabel = button.textContent;
            button.textContent = '保存中…';
            try {
                await saveApisFromPanel('✓ 接口设置已保存', button.dataset.kind || null);
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = prevLabel;
                }
            }
        } else if (action === 'fetch-models') {
            const kind = button.dataset.kind;
            const section = root()?.querySelector(`[data-api="${kind}"]`);
            const statusNode = section?.querySelector('[data-state="models-status"]');
            const selectNode = section?.querySelector('[data-field="fetchedModel"]');
            const modelInput = section?.querySelector('[data-field="model"]');
            if (!actions?.fetchModels) throw new Error('当前版本暂不支持拉取模型列表');
            button.disabled = true;
            const prevLabel = button.textContent;
            button.textContent = '拉取中…';
            if (statusNode) {
                statusNode.textContent = '正在拉取模型列表…';
                statusNode.dataset.kind = 'muted';
            }
            try {
                const res = await actions.fetchModels(kind, draft(kind));
                const models = Array.isArray(res?.models)
                    ? res.models
                    : (Array.isArray(res?.ids) ? res.ids.map(id => ({ id, label: id })) : []);
                const fmtLabel = res?.format === 'google' ? 'Google 原生' : 'OpenAI 兼容';
                if (selectNode?.isConnected) {
                    if (models.length) {
                        const currentVal = String(modelInput?.value || '').trim();
                        const placeholderOpt = `<option value="">选择已拉取的模型（共 ${models.length} 个）…</option>`;
                        const opts = models.map(m => `<option value="${escapeHtml(m.id)}" ${m.id === currentVal ? 'selected' : ''}>${escapeHtml(m.label || m.id)}</option>`).join('');
                        selectNode.innerHTML = placeholderOpt + opts;
                        selectNode.hidden = false;
                    } else {
                        selectNode.innerHTML = '';
                        selectNode.hidden = true;
                    }
                }
                if (statusNode?.isConnected) {
                    statusNode.textContent = models.length
                        ? `✓ 已拉取 ${models.length} 个模型（${fmtLabel}）`
                        : `未返回可用模型（${fmtLabel}），请手动填写模型名`;
                    statusNode.dataset.kind = models.length ? 'ok' : 'warn';
                }
            } catch (error) {
                if (statusNode?.isConnected) {
                    statusNode.textContent = error?.message || String(error);
                    statusNode.dataset.kind = 'error';
                }
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = prevLabel;
                }
            }
            return;
        } else if (action === 'test') {
            const kind = button.dataset.kind;
            const resultNode = root()?.querySelector(`[data-api-result="${kind}"]`);
            button.disabled = true;
            button.textContent = '测试中…';
            if (resultNode) resultNode.textContent = '';
            try {
                const result = await actions.testApi(kind, draft(kind));
                if (resultNode?.isConnected) resultNode.textContent = typeof result === 'string' ? result : (result?.message || '连接成功');
            } catch (error) {
                if (resultNode?.isConnected) resultNode.textContent = error?.message || String(error);
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = '测试连接';
                    updateApiVisibility(button.closest('.egm-api'));
                }
            }
        } else if (action === 'bindLegacyProbe' || action === 'bindLegacyForce') {
            if (!actions?.bindLegacyVectors) throw new Error('当前版本暂不支持旧向量认领');
            const force = action === 'bindLegacyForce';
            button.disabled = true;
            try {
                const res = await actions.bindLegacyVectors({ force });
                const kind = res?.noticeKind || (res?.ok ? 'ok' : (res?.status === 'mismatch' ? 'warn' : (res?.status === 'error' ? 'error' : 'muted')));
                setNotice(res?.message || (force ? '已直接沿用当前向量空间。' : '已完成旧向量探针校验。'), kind);
            } finally {
                if (button.isConnected) button.disabled = false;
            }
        } else if (action === 'saveNpcMeta') {
            await saveNpcMetaFromPanel();
        } else if (action === 'toggleEpisodeExpand') {
            const factId = button.dataset.factId;
            if (!factId) return;
            if (expandedEpisodeIds.has(factId)) expandedEpisodeIds.delete(factId);
            else expandedEpisodeIds.add(factId);
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        } else if (action === 'unconsolidateEpisode') {
            const factId = button.dataset.factId;
            if (!factId || !actions?.unconsolidateEpisode) return;
            const res = await actions.unconsolidateEpisode(factId);
            if (!res || res.ok === false) {
                const msg = res?.reason === 'backfill_running'
                    ? '记忆补缺进行中，请稍后再试'
                    : (res?.message || '解除大事件合并失败');
                setNotice(msg, 'error', 0);
                return;
            }
            expandedEpisodeIds.delete(factId);
            refreshMemoryPanel();
            setNotice('✓ 已解除大事件合并，恢复原始细节', 'ok');
        } else if (action === 'runEpisodeConsolidation') {
            if (!actions?.runEpisodeConsolidation) throw new Error('当前版本暂不支持批量合并整理');
            button.disabled = true;
            const prevLabel = button.textContent;
            button.textContent = '整理中…';
            try {
                const res = await actions.runEpisodeConsolidation(prog => {
                    if (button.isConnected && prog?.total) {
                        button.textContent = `整理中 ${prog.current}/${prog.total}…`;
                    }
                });
                if (res?.consolidatedCount > 0) {
                    setNotice(`✓ 已合并 ${res.consolidatedCount} 个大事件（共折叠 ${res.foldedFactsCount} 条细节）`, 'ok');
                } else if (res?.errors?.length) {
                    setNotice(`合并整理未完成：${res.errors[0]}`, 'warn', 0);
                } else {
                    setNotice('暂无满足条件的待合并旧事件', 'muted');
                }
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = prevLabel;
                }
            }
        } else if (action === 'resetConsolidationCooldown') {
            if (!actions?.resetConsolidationCooldown) return;
            button.disabled = true;
            try {
                const res = actions.resetConsolidationCooldown();
                refreshMemoryPanel();
                const clearedCount = res?.cleared || 0;
                setNotice(clearedCount > 0 ? `✓ 已解除 ${clearedCount} 项合并冷却，恢复随正文自动提醒` : '已恢复随正文自动提醒', 'ok');
            } finally {
                if (button.isConnected) button.disabled = false;
            }
        } else if (action === 'toggleFactCore') {
            const factId = button.dataset.factId;
            const cur = button.dataset.isCore === '1';
            if (!factId || !actions?.toggleFactCore) return;
            const res = await actions.toggleFactCore(factId, !cur);
            if (!res || res.ok === false) {
                const msg = res?.reason === 'backfill_running'
                    ? '记忆补缺进行中，请稍后再试'
                    : (res?.message || '切换核心记忆失败');
                setNotice(msg, 'error', 0);
                return;
            }
            refreshMemoryPanel();
            setNotice(res.isCore ? '⭐ 已标为核心记忆（常驻提示词顶部）' : '☆ 已取消核心记忆标记', 'ok');
        } else if (action === 'toggleFactProtagonistKnown') {
            const factId = button.dataset.factId;
            const nextKnown = button.dataset.nextKnown === '1';
            if (!factId || typeof actions?.setFactProtagonistKnown !== 'function') return;
            const res = await actions.setFactProtagonistKnown(factId, nextKnown);
            if (res?.ok) {
                setNotice(nextKnown ? '✓ 已标为主角已知' : '✓ 已移出主角视野（设为不知情）', 'ok');
                refreshMemoryPanel({ force: true });
            } else {
                setNotice('⚠️ 更新主角知情状态失败', 'err');
            }
        } else if (action === 'revokeFact') {
            const factId = button.dataset.factId;
            const npcId = selectedNpcId;
            if (!npcId || npcId === '__ALL__' || npcId === '__USER__') return;
            if (!factId || !actions?.revokeNpcFact) return;
            const res = await actions.revokeNpcFact(npcId, factId);
            if (!res || res.ok === false) {
                const msg = res?.reason === 'backfill_running'
                    ? '记忆补缺进行中，请稍后再试'
                    : (res?.message || '忘却记忆失败');
                setNotice(msg, 'error', 0);
                return;
            }
            if (editingFactId === factId) {
                editingFactId = '';
                editingFactDraft = null;
            }
            const npcs = actions?.getState?.()?.inspector?.npcs || [];
            const npcName = npcs.find(n => n?.id === npcId)?.name || npcId;
            setNotice(`✓ 已让「${npcName}」忘却该条记忆`, 'ok');
        } else if (action === 'deleteFact') {
            const factId = button.dataset.factId;
            if (!factId || !actions?.deleteFact) return;
            const res = await actions.deleteFact(factId);
            if (!res || res.ok === false) {
                const msg = res?.reason === 'backfill_running'
                    ? '记忆补缺进行中，请稍后再试'
                    : (res?.message || '删除记忆失败');
                setNotice(msg, 'error', 0);
                return;
            }
            if (editingFactId === factId) {
                editingFactId = '';
                editingFactDraft = null;
            }
            setNotice('✓ 已删除该条记忆', 'ok');
        } else if (action === 'previewFloor') {
            const panelNode = root();
            const floorInput = panelNode?.querySelector('[data-preview-field="floor"]');
            const floorNum = Number(floorInput?.value) || 0;
            const currentFilter = {
                includeTags: panelNode?.querySelector('[data-config-field="includeTags"]')?.value || '',
                includeRegex: panelNode?.querySelector('[data-config-field="includeRegex"]')?.value || '',
                excludeTags: panelNode?.querySelector('[data-config-field="excludeTags"]')?.value || '',
                excludeRegex: panelNode?.querySelector('[data-config-field="excludeRegex"]')?.value || '',
            };
            if (actions?.previewFloor) {
                button.disabled = true;
                const prevLabel = button.textContent;
                button.textContent = '预览中…';
                try {
                    const res = await actions.previewFloor(floorNum, currentFilter);
                    updateFloorPreviewDom(panelNode, res);
                } finally {
                    if (button.isConnected) {
                        button.disabled = false;
                        button.textContent = prevLabel;
                    }
                }
            }
        } else if (action === 'exportCompact') {
            if (!actions?.exportGraphFile) throw new Error('当前版本暂不支持导出备份');
            const res = await actions.exportGraphFile({ includeEmbeddings: false });
            if (!res?.json) throw new Error('导出结果为空');
            triggerJsonDownload(res.filename, res.json);
            setNotice(`✓ 已导出：${res.filename || '哈罗记忆库_备份.json'}`, 'ok');
        } else if (action === 'importFile') {
            root()?.querySelector('[data-wb="importFileInput"]')?.click();
            return;
        } else if (action === 'gotoShujukuImport') {
            switchTab('backfill');
            const card = root()?.querySelector('.eg-shujuku-card');
            card?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
            return;
        } else if (action === 'shujukuLoadOnline') {
            loadShujukuPreviewIntoPanel({ source: 'online' });
            return;
        } else if (action === 'shujukuLoadChat') {
            loadShujukuPreviewIntoPanel({ source: 'chat' });
            return;
        } else if (action === 'shujukuLoadJsonFile') {
            root()?.querySelector('[data-wb="shujukuFileInput"]')?.click();
            return;
        } else if (action === 'shujukuSelectAll') {
            const sheets = shujukuDraft.preview?.sheets || [];
            shujukuDraft.selectedKeys = new Set(sheets.map(s => String(s.key)));
            renderShujukuPreview(root());
            return;
        } else if (action === 'shujukuSelectNone') {
            shujukuDraft.selectedKeys = new Set();
            renderShujukuPreview(root());
            return;
        } else if (action === 'shujukuClosePreview') {
            resetShujukuDraft();
            renderShujukuPreview(root());
            return;
        } else if (action === 'shujukuRunImport') {
            if (shujukuDraft.running) return;
            if (!actions?.runShujukuImport) throw new Error('当前版本暂不支持龙血数据库导入');
            if (shujukuDraft.selectedKeys.size === 0) {
                setNotice('请至少勾选一张需要导入的表', 'error', 0);
                return;
            }
            shujukuDraft.running = true;
            shujukuDraft.progressText = '正在准备导入…';
            shujukuDraft.resultText = '';
            shujukuDraft.resultError = false;
            renderShujukuPreview(root());
            try {
                const res = await actions.runShujukuImport({
                    source: shujukuDraft.source || 'online',
                    rawJson: shujukuDraft.rawJson,
                    ...(shujukuDraft.isolationKey !== undefined ? { isolationKey: shujukuDraft.isolationKey } : {}),
                    selectedSheetKeys: [...shujukuDraft.selectedKeys],
                    mode: shujukuDraft.mode,
                    knowerMode: shujukuDraft.knowerMode,
                    presenceMode: shujukuDraft.presenceMode || 'auto_latest',
                    createEpisodes: Boolean(shujukuDraft.createEpisodes)
                }, progress => {
                    shujukuDraft.progressText = progress?.message || '正在导入…';
                    renderShujukuPreview(root());
                });
                const modeLabel = shujukuDraft.mode === 'direct' ? '极速直导' : 'AI 转写摘要与知情记忆';
                const epPart = res?.aiEpisodesCreated > 0 ? `，生成大事件摘要 ${res.aiEpisodesCreated} 个` : '';
                const aiPart = res?.aiBatchesTotal
                    ? `，AI 批次 ${res.aiBatchesSucceeded || 0}/${res.aiBatchesTotal}${res.aiBatchesFailed ? `（失败 ${res.aiBatchesFailed}）` : ''}${epPart}`
                    : epPart;
                const inferredIds = Array.isArray(res?.inferredPresentNpcIds) ? res.inferredPresentNpcIds : [];
                let presencePart = '';
                if (inferredIds.length > 0) {
                    const stateAfter = actions?.getState?.() || {};
                    const npcList = Array.isArray(stateAfter?.inspector?.npcs)
                        ? stateAfter.inspector.npcs
                        : (Array.isArray(stateAfter?.npcs) ? stateAfter.npcs : []);
                    const npcMap = new Map(npcList.map(n => [n.id, n.name || n.id]));
                    const names = inferredIds.map(id => npcMap.get(id) || id);
                    presencePart = `；已自动从最新楼层识别 ${inferredIds.length} 位在场角色：${names.join('、')}`;
                }
                shujukuDraft.resultText = `✓ 导入完成（${modeLabel}）：新增角色 ${res?.npcsRegistered || 0}、更新角色 ${res?.npcsUpdated || 0}、导入记忆 ${res?.factsImported || 0} 条（去重跳过 ${res?.factsSkippedDuplicate || 0} 条）、写入关系 ${res?.relationsUpserted || 0} 条${aiPart}${presencePart}`;
                shujukuDraft.resultError = false;
                setNotice('✓ 龙血数据库导入完成', 'ok');
            } catch (err) {
                shujukuDraft.resultText = `导入失败：${err?.message || String(err)}`;
                shujukuDraft.resultError = true;
                setNotice(shujukuDraft.resultText, 'error', 0);
            } finally {
                shujukuDraft.running = false;
                shujukuDraft.progressText = '';
                renderShujukuPreview(root());
            }
        } else if (action === 'previewBaiBaiImport') {
            if (!actions?.previewBaiBaiImport) throw new Error('当前版本暂不支持柏宝书导入');
            const opts = readBaiBaiOptionsFromPanel(root());
            baibaiDraft.conflictMode = opts.conflictMode;
            baibaiDraft.includeVars = opts.includeVars;
            const res = actions.previewBaiBaiImport(opts);
            baibaiDraft.preview = res;
            baibaiDraft.resultText = '';
            baibaiDraft.resultError = false;
            updateBaiBaiSourceBadge(root());
            renderBaiBaiPreview(root());
            return;
        } else if (action === 'runBaiBaiImport') {
            if (baibaiDraft.running) return;
            if (!actions?.runBaiBaiImport) throw new Error('当前版本暂不支持柏宝书导入');
            const opts = readBaiBaiOptionsFromPanel(root());
            baibaiDraft.conflictMode = opts.conflictMode;
            baibaiDraft.includeVars = opts.includeVars;
            if (opts.conflictMode === 'replace_all') {
                const confirmFn = typeof globalThis.confirm === 'function'
                    ? globalThis.confirm
                    : (typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm : null);
                if (confirmFn && !confirmFn('确认清空当前聊天的所有哈罗记忆（含手动状态与关系覆写）并重新导入柏宝书数据？')) {
                    return;
                }
            }
            baibaiDraft.running = true;
            baibaiDraft.resultText = '';
            baibaiDraft.resultError = false;
            renderBaiBaiPreview(root());
            try {
                const res = await actions.runBaiBaiImport(opts);
                const skippedCount = Array.isArray(res?.skippedFloors) ? res.skippedFloors.length : 0;
                const skippedPart = skippedCount > 0 ? `，跳过已覆盖 ${skippedCount} 楼` : '';
                const vectorHint = res?.needsVectorReindex && res?.vectorApiEnabled
                    ? '；已启用向量检索，请点击「为旧记忆补齐向量」'
                    : '';
                baibaiDraft.resultText = `✓ 导入完成：写入 ${res?.importedEvents ?? 0} 个事件、${res?.importedFacts ?? 0} 条记忆、新增 ${res?.importedNpcs ?? 0} 位角色、${res?.importedGrants ?? 0} 条知情边${skippedPart}${vectorHint}`;
                baibaiDraft.resultError = false;
                baibaiDraft.preview = actions?.previewBaiBaiImport ? actions.previewBaiBaiImport(opts) : null;
                setNotice(
                    res?.needsVectorReindex && res?.vectorApiEnabled
                        ? '✓ 柏宝书导入完成，请点击「为旧记忆补齐向量」'
                        : '✓ 柏宝书导入完成',
                    'ok'
                );
            } catch (err) {
                baibaiDraft.resultText = `导入失败：${err?.message || String(err)}`;
                baibaiDraft.resultError = true;
                setNotice(baibaiDraft.resultText, 'error', 0);
            } finally {
                baibaiDraft.running = false;
                renderBaiBaiPreview(root());
            }
        } else if (action === 'unhidePluginFloors') {
            if (!actions?.unhidePluginFloors) throw new Error('当前版本暂不支持恢复插件隐藏楼层');
            const res = await actions.unhidePluginFloors();
            setNotice(res?.message || '✓ 已恢复插件隐藏的楼层', 'ok');
        } else if (action === 'clearChat') {
            if (!clearConfirmArmed) {
                clearConfirmArmed = true;
                button.textContent = '确认清空？再点一次';
                button.classList.add('is-armed');
                if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
                clearConfirmTimer = setTimeout(resetClearConfirm, 3000);
                return;
            }
            resetClearConfirm();
            if (!actions?.clearGraph) throw new Error('当前版本暂不支持清空记忆');
            await actions.clearGraph();
            setNotice('✓ 已清空本聊记忆', 'ok');
        }
    } catch (error) {
        const msg = error?.message || String(error);
        setNotice(action === 'start' ? `记忆提取失败：${msg}` : msg, 'error', 0);
    }
    refreshMemoryPanel();
}

function bindPanel() {
    const panel = root();
    if (!panel) return;
    panel.addEventListener('click', handleClick);
    const workbenchEl = panel.querySelector?.('.eg-memory-workbench');
    const feedScroll = panel.querySelector?.('.eg-feed-scroll') || panel.querySelector?.('[data-wb="memoryList"]');
    let scrollRafPending = false;
    let lastScrollLoadAt = 0;
    const handleFeedScroll = (scroller) => {
        if (!scroller || scrollRafPending) return;
        scrollRafPending = true;
        const runCheck = () => {
            scrollRafPending = false;
            const now = Date.now();
            if (now - lastScrollLoadAt < 120) return;
            const scrollTop = Number(scroller.scrollTop) || 0;
            const clientHeight = Number(scroller.clientHeight) || 0;
            const scrollHeight = Number(scroller.scrollHeight) || 0;
            if (scrollHeight <= 0 || clientHeight <= 0) return;
            if (scrollTop + clientHeight >= scrollHeight - 240) {
                const loadMoreBtn = (feedScroll || scroller).querySelector?.('[data-action="loadMoreFacts"]');
                if (!loadMoreBtn) return;
                lastScrollLoadAt = now;
                factRenderLimit += FACT_PAGE_SIZE;
                renderWorkbench(actions?.getState?.(), { listOnly: true });
            }
        };
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(runCheck);
        } else {
            setTimeout(runCheck, 16);
        }
    };
    if (workbenchEl && typeof workbenchEl.addEventListener === 'function') {
        workbenchEl.addEventListener('scroll', () => handleFeedScroll(workbenchEl));
    }
    if (feedScroll && feedScroll !== workbenchEl && typeof feedScroll.addEventListener === 'function') {
        feedScroll.addEventListener('scroll', () => handleFeedScroll(feedScroll));
    }
    panel.querySelector('[data-wb="narratorBackground"]')?.addEventListener('toggle', () => {
        renderNarratorCandidates(panel, actions.getState());
    });

    const syncFactEditorDraft = (editorBox) => {
        if (!editorBox) return;
        const fId = editorBox.dataset.factId || editingFactId;
        if (!fId) return;
        const knowersWrap = editorBox.querySelector('[data-role="edit-knowers"]');
        const knowers = knowersWrap
            ? Array.from(editorBox.querySelectorAll('input[data-role="edit-knower-checkbox"]:checked')).map(cb => cb.value)
            : editingFactDraft?.knowers;
        editingFactDraft = {
            factId: fId,
            content: String(editorBox.querySelector('[data-role="edit-content"]')?.value ?? ''),
            distortedContent: editorBox.querySelector('[data-role="edit-distorted"]')
                ? String(editorBox.querySelector('[data-role="edit-distorted"]')?.value ?? '')
                : undefined,
            entities: String(editorBox.querySelector('[data-role="edit-entities"]')?.value ?? ''),
            keywords: String(editorBox.querySelector('[data-role="edit-keywords"]')?.value ?? ''),
            ...(knowers !== undefined ? { knowers } : {})
        };
    };

    panel.addEventListener('keydown', event => {
        const targetTag = String(event.target?.tagName || '').toUpperCase();
        if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') {
            event.stopPropagation?.();
        }
        if (event.isComposing || event.keyCode === 229) return;
        const tabBtn = event.target.closest('[role="tab"]');
        if (tabBtn && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            event.preventDefault();
            const tabs = [...panel.querySelectorAll('[role="tab"]')];
            const idx = tabs.indexOf(tabBtn);
            if (idx < 0) return;
            const nextIdx = event.key === 'ArrowRight'
                ? (idx + 1) % tabs.length
                : (idx - 1 + tabs.length) % tabs.length;
            switchTab(tabs[nextIdx].dataset.tab);
            tabs[nextIdx].focus();
            return;
        }
        if (event.key === 'Enter' && event.target.matches('[data-wb="aliases"], [data-wb="abilities"]')) {
            event.preventDefault();
            saveNpcMetaFromPanel()
                .then(() => refreshMemoryPanel())
                .catch(err => setNotice(err?.message || String(err), 'error', 0));
            return;
        }
        if (event.target.matches('[data-wb="renameNpcInput"]')) {
            if (event.key === 'Escape') {
                event.preventDefault();
                renamingNpcId = '';
                renderWorkbench(actions?.getState?.(), { listOnly: false });
            } else if (event.key === 'Enter') {
                event.preventDefault();
                const saveBtn = panel.querySelector('[data-action="saveRenameNpc"]');
                if (saveBtn) saveBtn.click();
            }
            return;
        }
        if (event.target.matches('[data-panel-inline-input]')) {
            if (event.key === 'Escape') {
                event.preventDefault();
                panelInlineStatus = null;
                renderWorkbench(actions?.getState?.(), { listOnly: false });
            } else if (event.key === 'Enter') {
                event.preventDefault();
                const saveBtn = panel.querySelector('[data-action="savePanelInlineStatus"]');
                if (saveBtn) saveBtn.click();
            }
            return;
        }
        if (event.target.matches('[data-rel="inlineInput"], [data-rel="reverseInput"]')) {
            if (event.key === 'Escape') {
                event.preventDefault();
                relEditingKey = '';
                relReverseAddingKey = '';
                renderRelationsTab(panel, actions?.getState?.());
            } else if (event.key === 'Enter') {
                event.preventDefault();
                const btnSel = event.target.matches('[data-rel="reverseInput"]')
                    ? '[data-action="saveRelReverseAdd"]'
                    : '[data-action="saveRelInlineEdit"]';
                const saveBtn = panel.querySelector(btnSel);
                if (saveBtn) saveBtn.click();
            }
        }
    });

    panel.addEventListener('change', async event => {
        const target = event.target;
    const panel = root();
        const editorBox = target.closest?.('.eg-fact-editor');
        if (editorBox) {
            syncFactEditorDraft(editorBox);
            return;
        }
        if (target.matches('[data-rel="focusNpc"]')) {
            relFocusNpcId = target.value || '';
            relRenderLimit = REL_PAGE_SIZE;
            renderRelationsTab(panel, actions?.getState?.());
            return;
        }
        if (target.matches('[data-wb="npcSelect"]')) {
            selectedNpcId = target.value;
            renamingNpcId = '';
            editingFactId = '';
            editingFactDraft = null;
            factRenderLimit = FACT_PAGE_SIZE;
            coreRenderLimit = CORE_PAGE_SIZE;
            lastFeedFilterKey = '';
            renderWorkbench(actions?.getState?.());
            return;
        }
        if (target.matches('[data-wb="mergeTarget"]')) {
            try {
                await handleMergeTargetChange(panel, target.value);
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        if (target.matches('[data-wb="aliases"], [data-wb="abilities"]')) {
            try {
                await saveNpcMetaFromPanel();
                refreshMemoryPanel();
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        if (target.matches('[data-wb="importFileInput"]')) {
            const file = target.files?.[0];
            target.value = '';
            if (!file) return;
            try {
                if (!actions?.importGraphFile) throw new Error('当前版本暂不支持导入备份');
                const text = await file.text();
                const res = await actions.importGraphFile(text);
                if (res && res.ok === false && res.isShujukuFormat) {
                    switchTab('backfill');
                    loadShujukuPreviewIntoPanel({ source: 'json', rawJson: text });
                    root()?.querySelector('.eg-shujuku-card')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
                    setNotice('检测到这是龙血数据库导出的 JSON，已自动切换至「提取与整理」并载入预览，勾选需要导入的表即可！', 'ok');
                    refreshMemoryPanel();
                    return;
                }
                setNotice(`✓ 已导入 ${res.npcs} 位角色 / ${res.facts} 条记忆`, 'ok');
                refreshMemoryPanel();
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        if (target.matches('[data-wb="shujukuFileInput"]')) {
            const file = target.files?.[0];
            target.value = '';
            if (!file) return;
            try {
                const text = await file.text();
                loadShujukuPreviewIntoPanel({ source: 'json', rawJson: text });
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        if (target.matches('[data-wb="shujukuIsolationSelect"]')) {
            loadShujukuPreviewIntoPanel({
                source: shujukuDraft.source || 'chat',
                rawJson: shujukuDraft.rawJson,
                isolationKey: target.value
            });
            return;
        }
        if (target.matches('[data-wb="shujukuSheetCheck"]')) {
            const key = String(target.dataset?.sheetKey || '');
            if (key) {
                if (target.checked) shujukuDraft.selectedKeys.add(key);
                else shujukuDraft.selectedKeys.delete(key);
                const runBtn = panel.querySelector?.('[data-action="shujukuRunImport"]');
                if (runBtn) runBtn.disabled = shujukuDraft.running || shujukuDraft.selectedKeys.size === 0;
            }
            return;
        }
        if (target.matches('[data-wb="shujukuModeSelect"]')) {
            shujukuDraft.mode = target.value === 'ai' ? 'ai' : 'direct';
            const knowerWrap = panel.querySelector?.('[data-wb="shujukuKnowerWrap"]');
            if (knowerWrap) knowerWrap.hidden = shujukuDraft.mode !== 'direct';
            const aiOptsWrap = panel.querySelector?.('[data-wb="shujukuAiOptsWrap"]');
            if (aiOptsWrap) aiOptsWrap.hidden = shujukuDraft.mode !== 'ai';
            return;
        }
        if (target.matches('[data-wb="shujukuCreateEpisodes"]')) {
            shujukuDraft.createEpisodes = Boolean(target.checked);
            return;
        }
        if (target.matches('[data-wb="shujukuKnowerMode"]')) {
            shujukuDraft.knowerMode = target.value || 'mentioned';
            return;
        }
        if (target.matches('[data-wb="shujukuPresenceMode"]')) {
            const v = target.value;
            shujukuDraft.presenceMode = (v === 'all_absent' || v === 'table_flag') ? v : 'auto_latest';
            return;
        }
        if (target.matches('[name="eg-baibai-conflict"]')) {
            baibaiDraft.conflictMode = target.value || 'skip_covered';
            return;
        }
        if (target.matches('#eg_baibai_include_vars')) {
            baibaiDraft.includeVars = Boolean(target.checked);
            return;
        }
        if (target.matches('[name="egm-mode"]')) {
            panel.querySelectorAll('.egm-radio-card').forEach(card => {
                const radio = card.querySelector('input[type="radio"]');
                card.classList.toggle('is-selected', Boolean(radio?.checked));
            });
            return;
        }
        if (target.matches('[data-preview-field="floor"]')) {
            const previewBtn = panel.querySelector('[data-action="previewFloor"]');
            if (previewBtn) previewBtn.click();
            return;
        }
        if (target.matches('[data-config-field], [data-cfg]')) {
            if (target.matches('[data-config-field="speakerMode"]')) {
                const activeSpeakerField = panel.querySelector('[data-config="activeSpeaker"]');
                if (activeSpeakerField) activeSpeakerField.hidden = target.value !== 'manual';
            }
            try {
                await saveSettingsFromPanel();
                refreshMemoryPanel();
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        const api = target.closest('.egm-api');
        if (api) {
            const kind = api.dataset.api;
            if (target.matches('[data-field="fetchedModel"]')) {
                const selectedModel = String(target.value || '').trim();
                if (selectedModel) {
                    const modelInput = api.querySelector('[data-field="model"]');
                    if (modelInput) modelInput.value = selectedModel;
                    if (kind === 'summary' || kind === 'vector') apiDirty[kind] = true;
                    const resNode = api.querySelector('[data-api-result]');
                    if (resNode) resNode.textContent = '';
                    refreshMemoryPanel();
                }
                return;
            }
            updateApiVisibility(api);
            const resNode = api.querySelector('[data-api-result]');
            if (resNode) resNode.textContent = '';
            const mode = api.querySelector('[data-field="mode"]')?.value;
            const profileId = kind === 'summary' ? (api.querySelector('[data-field="profileId"]')?.value || '') : '';
            const autoSaveMode = (kind === 'summary' && (mode === 'tavern' || (mode === 'profile' && Boolean(profileId))))
                || (kind === 'vector' && mode === 'disabled');
            if (autoSaveMode) {
                try {
                    await saveApisFromPanel('✓ 已自动保存', kind);
                    refreshMemoryPanel();
                } catch (err) {
                    if (kind === 'summary' || kind === 'vector') apiDirty[kind] = true;
                    setNotice(err?.message || String(err), 'error', 0);
                }
                return;
            }
            if (kind === 'summary' || kind === 'vector') apiDirty[kind] = true;
            if (kind === 'summary' && mode === 'profile' && !profileId) {
                setNotice('请选择一个连接档后保存', 'warn', 0);
            }
        }
    });

    panel.addEventListener('input', event => {
        const target = event.target;
        const panel = root();
        if (target.matches('[data-rel="search"]')) {
            relSearchQuery = target.value || '';
            relRenderLimit = REL_PAGE_SIZE;
            renderRelationsTab(panel, actions?.getState?.());
            return;
        }
        if (target.matches('[data-wb="npcSearch"]')) {
            npcSearchQuery = target.value || '';
            panel?.querySelectorAll('[data-wb="npcSearch"]').forEach(el => {
                if (el !== target) el.value = npcSearchQuery;
            });
            syncSearchClearButtons(panel);
            const state = actions?.getState?.() || {};
            const inspector = state.inspector || {};
            const npcs = Array.isArray(inspector.npcs) ? inspector.npcs : [];
            if (panel) renderNpcLists(panel, state, npcs, inspector);
            return;
        }
        if (target.matches('[data-wb="search"]')) {
            memorySearchQuery = target.value || '';
            syncSearchClearButtons(panel);
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        const editorBox = target.closest('.eg-fact-editor');
        if (editorBox) {
            syncFactEditorDraft(editorBox);
            return;
        }
        const api = target.closest('.egm-api');
        if (!api) return;
        const kind = api.dataset.api;
        if (kind === 'summary' || kind === 'vector') apiDirty[kind] = true;
        else { apiDirty.summary = true; apiDirty.vector = true; }
        const resNode = api.querySelector('[data-api-result]');
        if (resNode) resNode.textContent = '';
    });

    
    runViewportCleanup();
    if (typeof window !== 'undefined' && window.visualViewport) {
        const vv = window.visualViewport;
        const setVh = () => {
            const vh = `${Math.round(vv.height)}px`;
            const vvTop = `${Math.max(0, Math.round(vv.offsetTop || 0))}px`;
            const vvOffsetBottom = `${Math.max(0, Math.round((window.innerHeight || vv.height) - vv.height - (vv.offsetTop || 0)))}px`;
            panel.style?.setProperty?.('--eg-vh', vh);
            panel.closest?.('.popup')?.style?.setProperty?.('--eg-vh', vh);
            document?.documentElement?.style?.setProperty?.('--eg-vv-top', vvTop);
            document?.documentElement?.style?.setProperty?.('--eg-vv-offset-bottom', vvOffsetBottom);
        };
        vv.addEventListener?.('resize', setVh);
        vv.addEventListener?.('scroll', setVh);
        setVh();
        viewportCleanup = () => {
            vv.removeEventListener?.('resize', setVh);
            vv.removeEventListener?.('scroll', setVh);
            document?.documentElement?.style?.setProperty?.('--eg-vv-top', '0px');
            document?.documentElement?.style?.setProperty?.('--eg-vv-offset-bottom', '0px');
        };
    } else {
        document?.documentElement?.style?.setProperty?.('--eg-vv-top', '0px');
        document?.documentElement?.style?.setProperty?.('--eg-vv-offset-bottom', '0px');
    }
    
    // Theme detector
    const detectTheme = () => {
        const b = document?.body;
        const getStyle = typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle : null;
        const panelStyle = (panel && getStyle) ? getStyle(panel) : null;
        const bodyStyle = (b && getStyle) ? getStyle(b) : null;
        const tintLum = parseColorLuminance(panelStyle?.getPropertyValue?.('--SmartThemeBlurTintColor'))
            ?? parseColorLuminance(bodyStyle?.getPropertyValue?.('--SmartThemeBlurTintColor'));
        const panelBgLum = parseColorLuminance(panelStyle?.backgroundColor);
        const bodyBgLum = parseColorLuminance(bodyStyle?.backgroundColor);
        const lumLight = tintLum !== null
            ? tintLum > 155
            : ((panelBgLum !== null && panelBgLum > 155) || (bodyBgLum !== null && bodyBgLum > 155));
        const isLight = Boolean(b?.classList?.contains('theme-light')) ||
            bodyStyle?.getPropertyValue?.('--SmartThemeBodyColor')?.trim() === '#333' ||
            lumLight;
        if (isLight) panel.setAttribute?.('data-eg-theme', 'light');
        else panel.removeAttribute?.('data-eg-theme');
    };
    detectTheme();

    panel.querySelectorAll('.egm-api').forEach(updateApiVisibility);
    switchTab(activeTab);
}

let activePopup = null;
let viewportCleanup = null;
const DEFAULT_TRUE_SWITCHES = new Set(['maskAbsentHistory', 'autoHideCoveredFloors', 'showHaroFab', 'statusBarEnabled', 'inlineConsolidateEnabled']);

function syncPanelFromSettings(panel, s = {}) {
    if (!panel) return;
    const recentWindowVal = String(Number(s.recentWindowSize) || 16);
    panel.querySelectorAll('[data-state="recentWindow"]').forEach(el => {
        el.textContent = recentWindowVal;
    });

    const syncField = (name, value, isCheckbox = false) => {
        const el = panel.querySelector(`[data-config-field="${name}"], [data-cfg="${name}"]`);
        if (!el || document.activeElement === el) return;
        if (isCheckbox) el.checked = Boolean(value);
        else el.value = String(value ?? '');
    };
    const speakerMode = s.speakerMode || 'follow';
    syncField('speakerMode', speakerMode);
    syncField('activeSpeaker', s.activeSpeaker || '');
    const activeSpeakerField = panel.querySelector('[data-config="activeSpeaker"]');
    if (activeSpeakerField) activeSpeakerField.hidden = speakerMode !== 'manual';
    syncField('isolationMode', s.isolationMode || 'cache_friendly');
    syncField('recentWindowSize', Number(s.recentWindowSize) || 16);
    syncField('topK', Number(s.topK) || 8);
    syncField('maxPromptChars', Number(s.maxPromptChars) || 3200);
    const rawSyncBatchTokens = Number(s.backfillBatchTokens);
    syncField('backfillBatchTokens', Number.isFinite(rawSyncBatchTokens) && rawSyncBatchTokens > 0
        ? Math.min(200000, Math.max(1500, Math.round(rawSyncBatchTokens)))
        : 0);
    const rawSyncTimeoutSec = s.summaryTimeoutSec === '' || s.summaryTimeoutSec === null || s.summaryTimeoutSec === undefined ? 600 : Number(s.summaryTimeoutSec);
    syncField('summaryTimeoutSec', Number.isFinite(rawSyncTimeoutSec) && rawSyncTimeoutSec >= 0
        ? (rawSyncTimeoutSec === 0 ? 0 : Math.max(10, Math.min(3600, Math.round(rawSyncTimeoutSec))))
        : 600);
    syncField('maskAbsentHistory', s.maskAbsentHistory !== false, true);
    syncField('hideUnresolvedLedger', Boolean(s.hideUnresolvedLedger), true);
    syncField('autoHideCoveredFloors', s.autoHideCoveredFloors !== false, true);
    syncField('showHaroFab', s.showHaroFab !== false, true);
    syncField('statusBarEnabled', s.statusBarEnabled !== false, true);
    syncField('statusBarDisplayMode', s.statusBarDisplayMode === 'floating' ? 'floating' : 'docked');
    syncField('backfillSkipUserFloors', Boolean(s.backfillSkipUserFloors), true);
    syncField('skipRefusedSources', Boolean(s.skipRefusedSources), true);
    syncField('inlineConsolidateEnabled', s.inlineConsolidateEnabled !== false, true);
    panel.querySelectorAll('.eg-switch[data-field]').forEach(sw => {
        const field = sw.dataset.field;
        if (!field) return;
        const isOn = field in s ? Boolean(s[field]) : DEFAULT_TRUE_SWITCHES.has(field);
        sw.classList.toggle('on', isOn);
        sw.setAttribute?.('aria-checked', String(isOn));
    });
    syncField('includeTags', s.includeTags || '');
    syncField('includeRegex', s.includeRegex || '');
    syncField('excludeTags', s.excludeTags || '');
    syncField('excludeRegex', s.excludeRegex || '');
}

function runViewportCleanup() {
    if (typeof viewportCleanup === 'function') {
        const fn = viewportCleanup;
        viewportCleanup = null;
        try { fn(); } catch { /* ignore */ }
    }
}

function closeMemoryPanelPopup() {
    runViewportCleanup();
    actions?.closePanel?.();
    const targetPopup = activePopup || popup;
    if (targetPopup) {
        try {
            if (typeof targetPopup.completeAffirmative === 'function') {
                targetPopup.completeAffirmative();
            } else if (typeof targetPopup.complete === 'function') {
                targetPopup.complete(0);
            } else {
                targetPopup.dlg?.close?.();
            }
        } catch {
            try { targetPopup.dlg?.close?.(); } catch { /* ignore */ }
        }
    }
}

function focusInputEl(inp) {
    if (!inp) return;
    try {
        inp.focus?.();
        if (typeof inp.value === 'string' && typeof inp.setSelectionRange === 'function') {
            inp.setSelectionRange(inp.value.length, inp.value.length);
        }
    } catch {}
}

function isUserEditingInContainer(el) {
    if (!el) return false;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!active) return false;
    const tag = String(active.tagName || '').toUpperCase();
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
    if (active.matches?.('[data-wb="search"], [data-rel="search"]')) return false;
    if (typeof el.contains === 'function') {
        try { return Boolean(el.contains(active)); } catch {}
    }
    let cur = active;
    while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement || cur.parentNode || null;
    }
    return false;
}

export function refreshMemoryPanel(options = {}) {
    const panel = root();
    if (!panel || !actions?.getState) return;
    const state = actions.getState();
    const inspector = state.inspector || {};
    const nextChatId = typeof inspector.chatId === 'string' ? inspector.chatId.trim() : '';
    const chatChanged = Boolean(nextChatId && lastPanelChatId && nextChatId !== lastPanelChatId);
    if (nextChatId) {
        lastPanelChatId = nextChatId;
    }
    if (chatChanged) {
        panelInlineStatus = null;
        panelBatchEditingNpcId = '';
        renamingNpcId = '';
        editingFactId = '';
        editingFactDraft = null;
        relEditingKey = '';
        relReverseAddingKey = '';
        relAddOpen = false;
        resetShujukuDraft();
        resetBaiBaiDraft();
    }
    const factCount = Number(inspector.factCount ?? state.factCount) || 0;
    const npcCount = Array.isArray(inspector.npcs) ? inspector.npcs.length : 0;
    const coveredFloorCount = Number(inspector.coveredFloorCount) || 0;
    const pluginHiddenCount = Number(inspector.pluginHiddenCount) || 0;
    const emptyShellCount = Number(inspector.emptyShellFloorCount) || 0;
    const hasOrphanedBook = Boolean(inspector.hasOrphanedSummaryBook);
    const orphanedBooks = Array.isArray(inspector.orphanedSummaryBooks) ? inspector.orphanedSummaryBooks : [];
    const orphanedBookCount = Number(inspector.orphanedSummaryEventCount) || 0;
    const orphanedBooksLabel = orphanedBooks.length ? `《${orphanedBooks.join('、')}》` : '';
    const chatLabel = inspector.chatId || state.chatName || (state.hasChat ? '当前聊天' : '未打开聊天');

    const chatNode = panel.querySelector('[data-state="chat"]');
    if (chatNode) {
        chatNode.textContent = chatLabel;
        chatNode.title = chatLabel;
    }
    const countsNode = panel.querySelector('[data-state="counts"]');
    const timelineSuffix = inspector.timeAnchor?.currentLabel ? ` · 时间轴：${inspector.timeAnchor.currentLabel}` : '';
    if (countsNode) countsNode.textContent = `${npcCount} 位角色 · ${factCount} 条记忆 · 已覆盖 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼${timelineSuffix}`;
    const coverageNode = panel.querySelector('[data-state="coverageCounts"]');
    if (coverageNode) coverageNode.textContent = `已覆盖 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼`;
    const emptyShellBanner = panel.querySelector('[data-wb="emptyShellBanner"]');
    if (emptyShellBanner) {
        emptyShellBanner.hidden = emptyShellCount <= 0;
        emptyShellBanner.textContent = `⚠️ 检测到 ${emptyShellCount} 个楼层仅有时间/角色但缺少具体记忆（空壳记录），点击下方「智能补缺」即可自动补全。`;
    }
    const orphanedBanner = panel.querySelector('[data-wb="orphanedBookBanner"]');
    if (orphanedBanner) {
        const hasOrphaned = Boolean(inspector.hasOrphanedSummaryBook);
        const orphanedBooks = Array.isArray(inspector.orphanedSummaryBooks) ? inspector.orphanedSummaryBooks : [];
        const evCount = Number(inspector.orphanedSummaryEventCount) || 0;
        const booksLabel = orphanedBooks.length ? `《${orphanedBooks.join('、')}》` : '';
        orphanedBanner.hidden = !hasOrphaned;
        const textNode = orphanedBanner.querySelector('[data-wb="orphanedBookText"]');
        if (textNode) {
            textNode.textContent = `⚠️ 检测到原大总结世界书${booksLabel}已删除或解绑（图谱仍保留 ${evCount} 条总结记录）。若你已主动删除旧大总结书，点下方按钮即可保留全部已有记忆并恢复按楼层补缺：`;
        }
    }
    const backendSyncNode = panel.querySelector('[data-state="backendSync"]');
    if (backendSyncNode) backendSyncNode.textContent = `酒馆后端同步状态：${formatBackendSyncText(inspector)}`;

    const s = state.settings || {};
    syncPanelFromSettings(panel, s);

    const formatConsolidationStatus = (p) => {
        if (!p) return { text: '暂无待合并的同场景连续旧事件（满 4 条同场景同知情记忆自动可合并）', hasPending: false, pendingCount: 0, pendingFactsCount: 0, cooledDownCount: 0 };
        const pendingCount = Number(p.pendingCount ?? p.totalGroups ?? p.groups?.length) || 0;
        const pendingFactsCount = Number(p.pendingFactsCount ?? p.totalFacts) || 0;
        const autoEligibleCount = Number(p.autoEligibleCount) || 0;
        const sceneDeferredCount = Number(p.sceneDeferredCount) || 0;
        const cooledDownCount = Number(p.cooledDownCount) || 0;
        const inlineDisabledCount = Number(p.inlineDisabledCount) || 0;
        const inlineConsolidateEnabled = p.inlineConsolidateEnabled !== false;

        if (pendingCount <= 0) {
            return {
                text: '暂无待合并的同场景连续旧事件（满 4 条同场景同知情记忆自动可合并）',
                hasPending: false,
                pendingCount: 0,
                pendingFactsCount: 0,
                cooledDownCount: 0,
                inlineConsolidateEnabled
            };
        }

        const reasons = [];
        if (sceneDeferredCount > 0) {
            reasons.push(`${sceneDeferredCount} 组因切场景暂未随正文自动触发`);
        }
        if (cooledDownCount > 0) {
            reasons.push(`${cooledDownCount} 组因主模型连续 2 轮未响应已冷却暂停`);
        }
        if (!inlineConsolidateEnabled && (inlineDisabledCount > 0 || autoEligibleCount > 0 || sceneDeferredCount > 0)) {
            reasons.push('当前未开启随正文自动合并');
        }

        const factsPart = pendingFactsCount > 0 ? `共 ${pendingFactsCount} 条细碎事实` : '';
        const reasonsPart = reasons.length > 0 ? `含 ${reasons.join(' / ')}` : '';
        const subMeta = [factsPart, reasonsPart].filter(Boolean).join('；');

        const text = subMeta
            ? `有 ${pendingCount} 组旧事件待合并（${subMeta}），可点此一键合并`
            : `有 ${pendingCount} 组旧事件待合并，可点此一键合并`;

        return {
            text,
            hasPending: true,
            pendingCount,
            pendingFactsCount,
            autoEligibleCount,
            sceneDeferredCount,
            cooledDownCount,
            inlineConsolidateEnabled
        };
    };

    const applyConsolidationPreview = (p) => {
        if (root() && root() !== panel) return;
        const status = formatConsolidationStatus(p);

        panel.querySelectorAll('[data-role="pendingBadge"], [data-state="pendingBadge"]').forEach(badge => {
            badge.textContent = String(status.pendingCount);
            badge.hidden = !status.hasPending;
            if (badge.style) badge.style.display = status.hasPending ? '' : 'none';
        });

        const banner = panel.querySelector('[data-wb="consolidateBanner"]');
        if (banner) {
            banner.hidden = !status.hasPending;
            banner.classList.toggle('hidden', !status.hasPending);
            const bannerText = banner.querySelector('[data-state="consolidateBannerText"], [data-role="consolidateBannerText"]');
            if (bannerText) bannerText.textContent = status.text;
            else if (!banner.children?.length) banner.textContent = status.text;
        }

        panel.querySelectorAll('[data-action="resetConsolidationCooldown"]').forEach(btn => {
            const showBtn = status.cooledDownCount > 0;
            btn.hidden = !showBtn;
            if (btn.style) btn.style.display = showBtn ? '' : 'none';
        });

        panel.querySelectorAll('[data-role="consolidationPreviewBadge"], [data-state="consolidationPreviewBadge"]').forEach(badge => {
            badge.textContent = status.hasPending
                ? (status.pendingFactsCount > 0 ? `${status.pendingCount} 组 · ${status.pendingFactsCount} 条` : `${status.pendingCount} 组待合并`)
                : '无待合并';
            badge.hidden = !status.hasPending;
        });

        const consolidatePreviewNode = panel.querySelector('[data-state="consolidationPreview"], [data-role="consolidationPreview"]');
        if (consolidatePreviewNode) {
            consolidatePreviewNode.textContent = status.text;
        }
    };
    if (actions?.getConsolidationPreview) {
        try {
            const previewRes = actions.getConsolidationPreview();
            if (previewRes && typeof previewRes.then === 'function') {
                previewRes.then(applyConsolidationPreview).catch(() => applyConsolidationPreview(null));
            } else {
                applyConsolidationPreview(previewRes);
            }
        } catch {
            applyConsolidationPreview(null);
        }
    } else {
        applyConsolidationPreview(null);
    }

    panel.querySelectorAll('[data-action="runEpisodeConsolidation"]').forEach((btn) => {
        btn.disabled = !state.hasChat || Boolean(state.running);
    });
    const prefixInput = panel.querySelector('[data-api="summary"] [data-field="customSystemPrefix"]');
    if (prefixInput && document.activeElement !== prefixInput && !apiDirty.summary) {
        prefixInput.value = String(state.summaryApi?.customSystemPrefix || '');
    }
    if (!apiDirty.summary) {
        const { maxRpm, minIntervalSec } = resolveSummaryRpmConfig(state.summaryApi);
        const maxRpmInput = panel.querySelector('[data-api="summary"] [data-api-field="maxRpm"]');
        if (maxRpmInput && document.activeElement !== maxRpmInput) {
            maxRpmInput.value = String(maxRpm);
        }
        const minIntervalInput = panel.querySelector('[data-api="summary"] [data-api-field="minIntervalSec"]');
        if (minIntervalInput && document.activeElement !== minIntervalInput) {
            minIntervalInput.value = String(minIntervalSec);
        }
    }
    const rpmBadge = panel.querySelector('[data-wb="rpmPolicyBadge"]');
    if (rpmBadge) rpmBadge.textContent = formatRpmPolicyBadgeText(state.summaryApi);
    for (const kind of ['summary', 'vector']) {
        const section = panel.querySelector(`[data-api="${kind}"]`);
        if (section) syncApiKeyStateUi(section, state.apiKeyState?.[kind]);
        if (apiDirty[kind]) continue;
        const apiCfg = kind === 'summary' ? state.summaryApi : state.vectorApi;
        const fmtSelect = section?.querySelector('[data-field="apiFormat"]');
        if (fmtSelect && document.activeElement !== fmtSelect) {
            const nextFmt = ['auto', 'openai', 'google'].includes(apiCfg?.apiFormat) ? apiCfg.apiFormat : 'auto';
            if (fmtSelect.value !== nextFmt) {
                fmtSelect.value = nextFmt;
                updateApiVisibility(section);
            }
        }
    }

    const unhideBtn = panel.querySelector('[data-action="unhidePluginFloors"]');
    if (unhideBtn) unhideBtn.disabled = !state.hasChat || pluginHiddenCount === 0;

    const progressNode = panel.querySelector('[data-state="progress"]');
    if (progressNode) progressNode.textContent = state.progress || (state.running ? '正在提取…' : '可开始提取');
    const track = panel.querySelector('[data-state="progressTrack"]');
    if (track) track.classList.toggle('is-running', Boolean(state.running));

    panel.querySelectorAll('[data-role="skipSummary"], [data-state="skipSummary"]').forEach(skipSummaryNode => {
        if (!skipSummaryNode.style) skipSummaryNode.style = {};
        const summary = formatPanelSkipSummary(state, inspector);
        if (summary) {
            skipSummaryNode.textContent = `跳过提示：${summary}`;
            skipSummaryNode.hidden = false;
            skipSummaryNode.style.display = '';
        } else {
            skipSummaryNode.textContent = '';
            skipSummaryNode.hidden = true;
            skipSummaryNode.style.display = 'none';
        }
    });

    const dirty = isApiDirty();
    const startBtn = panel.querySelector('[data-action="start"]');
    const stopBtn = panel.querySelector('[data-action="stop"]');
    if (startBtn) {
        startBtn.hidden = Boolean(state.running);
        startBtn.disabled = !state.hasChat || Boolean(state.running) || dirty;
    }
    if (stopBtn) {
        stopBtn.hidden = !state.running;
        stopBtn.disabled = !state.running;
    }

    const reindexBar = panel.querySelector('[data-state="reindexBar"]');
    const vectorEnabled = (state.vectorApi?.mode || 'disabled') !== 'disabled';
    if (reindexBar) reindexBar.hidden = !vectorEnabled;
    const reindexBtn = panel.querySelector('[data-action="reindex"]');
    if (reindexBtn) reindexBtn.disabled = !state.hasChat || Boolean(state.running) || dirty;

    const legacyBar = panel.querySelector('[data-state="legacyBar"]');
    if (legacyBar) {
        const legacyCount = Number(inspector.legacyVectorCount) || 0;
        legacyBar.hidden = legacyCount <= 0;
        const legacyText = legacyBar.querySelector('[data-state="legacyText"]');
        if (legacyText) {
            const probeLabel = formatProbeStatus(inspector.probeStatus);
            const probeStatus = probeLabel ? `（探针状态：${probeLabel}）` : '';
            legacyText.textContent = `共 ${legacyCount} 条未绑定空间向量${probeStatus}`;
        }
    }

    const force = Boolean(options?.force) || chatChanged;
    const workbenchEl = panel.querySelector('[data-wb="workbench"]');
    const editingWorkbench = Boolean(
        panelInlineStatus
        || panelBatchEditingNpcId
        || renamingNpcId
        || (editingFactId && workbenchEl?.querySelector?.('.eg-fact-editor'))
        || isUserEditingInContainer(workbenchEl)
    );
    if (force || !editingWorkbench) {
        renderWorkbench(state);
    }
    const relBoardEl = panel.querySelector('[data-wb="relationsBoard"]');
    const editingRelations = Boolean(relEditingKey || relReverseAddingKey || relAddOpen || isUserEditingInContainer(relBoardEl));
    if (force || !editingRelations) {
        renderRelationsTab(panel, state);
    }
    updateShujukuSourceBadge(panel);
    renderShujukuPreview(panel);
    updateBaiBaiSourceBadge(panel);
    renderBaiBaiPreview(panel);
    switchTab(activeTab);
}

export function isOpen() {
    if (!popup || !root()) return false;
    const dlg = popup.dlg;
    if (dlg?.hasAttribute?.('closing') || dlg?.classList?.contains?.('closing')) return false;
    if ((!dlg?.tagName || String(dlg.tagName).toUpperCase() === 'DIALOG') && dlg?.open === false) return false;
    return true;
}

export function toggleMemoryCenter(initialTab = 'memories') {
    if (isOpen()) {
        runViewportCleanup();
        try { popup.completeCancelled(); } catch { root()?.remove(); popup = null; activePopup = null; }
        return false;
    }
    return openMemoryCenter(initialTab);
}

export function openMemoryCenter(initialTab = 'memories', options = {}) {
    if (!actions?.getState) return false;
    activeTab = VALID_TABS.has(initialTab) ? initialTab : 'memories';
    const targetNpcId = typeof options?.npcId === 'string' && options.npcId.trim() ? options.npcId.trim() : '';
    const focusNpcId = typeof options?.focusNpcId === 'string' && options.focusNpcId.trim() ? options.focusNpcId.trim() : '';
    if (isOpen()) {
        activePopup = popup;
        if (targetNpcId) {
            selectedNpcId = targetNpcId;
            renamingNpcId = '';
            editingFactId = '';
            editingFactDraft = null;
            factRenderLimit = FACT_PAGE_SIZE;
            coreRenderLimit = CORE_PAGE_SIZE;
            lastFeedFilterKey = '';
        }
        if (focusNpcId) {
            relFocusNpcId = focusNpcId;
            relScope = 'all';
            relRenderLimit = REL_PAGE_SIZE;
        }
        mobileHeaderCollapsed = getSavedMobileHeaderCollapsed();
        switchTab(activeTab);
        refreshMemoryPanel();
        actions?.onPanelStateChange?.(true);
        return true;
    }
    runViewportCleanup();
    if (noticeTimer) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
    }
    apiDirty = { summary: false, vector: false };
    pendingMetaSave = null;
    mobileHeaderCollapsed = getSavedMobileHeaderCollapsed();
    panelStatusCollapsed = getSavedBoolFlag(STORAGE_KEY_STATUS_COLLAPSED, false);
    panelRelCollapsed = getSavedBoolFlag(STORAGE_KEY_REL_COLLAPSED, true);
    panelBatchEditingNpcId = '';
    panelInlineStatus = null;
    renamingNpcId = '';
    selectedNpcId = targetNpcId;
    relScope = focusNpcId ? 'all' : 'present';
    relFocusNpcId = focusNpcId;
    relSearchQuery = '';
    relRenderLimit = REL_PAGE_SIZE;
    relAddOpen = false;
    relEditingKey = '';
    relReverseAddingKey = '';
    npcSearchQuery = '';
    npcSortMode = 'active';
    memorySearchQuery = '';
    memoryFilter = 'all';
    factRenderLimit = FACT_PAGE_SIZE;
    coreRenderLimit = CORE_PAGE_SIZE;
    lastFeedFilterKey = '';
    editingFactId = '';
    editingFactDraft = null;
    seedPreview = null;
    mergeDraft = null;
    mergePreview = null;
    mergePreviewSeq++;
    lastPanelChatId = String(actions.getState()?.inspector?.chatId || '').trim();
    resetShujukuDraft();
    resetBaiBaiDraft();
    resetClearConfirm();
    let createdPopup = null;
    createdPopup = new Popup(panelHtml(actions.getState()), POPUP_TYPE.DISPLAY, '', {
        large: true,
        allowVerticalScrolling: true,
        onOpen: () => {
            if (createdPopup) {
                popup = createdPopup;
                activePopup = createdPopup;
            }
            createdPopup?.dlg?.addEventListener?.('close', runViewportCleanup);
            bindPanel();
            actions?.onPanelStateChange?.(true);
        },
        onClose: () => {
            if (popup && createdPopup && popup !== createdPopup) return;
            runViewportCleanup();
            resetClearConfirm();
            if (noticeTimer) {
                clearTimeout(noticeTimer);
                noticeTimer = null;
            }
            seedPreview = null;
            mergeDraft = null;
            mergePreview = null;
            editingFactId = '';
            editingFactDraft = null;
            factRenderLimit = FACT_PAGE_SIZE;
            coreRenderLimit = CORE_PAGE_SIZE;
            lastFeedFilterKey = '';
            mergePreviewSeq++;
            lastPanelChatId = '';
            resetShujukuDraft();
            resetBaiBaiDraft();
            popup = null;
            activePopup = null;
            actions?.onPanelStateChange?.(false);
        }
    });
    popup = createdPopup;
    activePopup = createdPopup;
    popup.show();
    refreshMemoryPanel();
    return true;
}

export function mountMemoryWand(nextActions) {
    actions = nextActions;
    const menu = document.querySelector('#extensionsMenu');
    if (!menu) return false;
    let entry = document.getElementById(MENU_ID);
    if (!entry) {
        entry = document.createElement('div');
        entry.id = MENU_ID;
        entry.className = 'list-group-item flex-container flexGap5';
        entry.tabIndex = 0;
        entry.setAttribute('role', 'button');
        const button = document.createElement('div');
        button.id = 'eg-memory-wand-button';
        button.className = 'fa-fw fa-solid fa-book-open extensionsMenuExtensionButton';
        const label = document.createElement('span');
        label.textContent = '哈罗记忆库';
        const open = () => openMemoryCenter('memories');
        entry.addEventListener('click', event => { event.preventDefault(); open(); });
        entry.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } });
        entry.append(button, label);
    }
    if (entry.parentElement !== menu) menu.append(entry);
    return true;
}
