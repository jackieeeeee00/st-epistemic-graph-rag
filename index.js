import { listWorldbookSeedEntries, previewWorldbookSeed, importWorldbookSeed } from './worldbook_seed.js';
import { getContext, extension_settings } from '../../../extensions.js';
import {
    eventSource,
    event_types,
    setExtensionPrompt,
    extension_prompt_types,
    saveSettings, saveSettingsDebounced
} from '../../../../script.js';
import { GraphStorage } from './db_store.js';
import { EmbeddingService } from './embedding_service.js';
import { LongTermEpistemicGraph, STATUS_FIELDS } from './long_term_graph_rag.js';
import { importGraphJson as importGraphJsonImpl, exportGraphJson as exportGraphJsonImpl, buildExportFilename } from './graph_io.js';
import {
    summaryBook,
    planSources,
    nextBatch,
    decodeBatch,
    isBackfillItemUsable,
    updateCoverage,
    extractionRules,
    buildBackfillExtractionRules,
    extractQueryFloorText,
    extractAssistantStoryText,
    describeAssistantStoryBody,
    filterConvertedArchive,
    extractJsonPayload,
    extractLastJsonPayload,
    salvageTruncatedDeltaJson,
    buildEscapedBackfillPrompt,
    floorStamp,
    floorStampMatches,
    NARRATIVE_STRIP_RE,
    QUERY_NOISE_TAG_RE,
    stripPostInjectedPlaceholders,
    countEmptyFactShellFloors,
    previewBackfillFloor,
    formatBackfillSkipSummary,
    formatEmptySmartBackfillMessage,
    estimateTokens,
    estimateBatchTokens,
    resolveBackfillBudget,
    computeBackfillResponseLength
} from './backfill.js';
import { mountMemoryWand, refreshMemoryPanel, openMemoryCenter, toggleMemoryCenter, isOpen as isMemoryCenterOpen } from './memory_panel.js';
import { generateSummary, normalizeProviderConfig, setSessionApiKey, getSavedApiKeyState, testProviderApi, fetchProviderModels, detectTransAmKernel, isTransAmPluginToolDisabled, supportsHaroMemoryTakeover, buildBackfillSystemPrompt, detectProviderModelInfo, recordSummaryRpmHit } from './provider_api.js';
import { ensureDisplayHideRegex } from './display_regex.js';
import { createHaroFab } from './haro_fab.js';
import { createStatusBarController } from './status_bar.js';
import {
    detectShujukuOnlineApi,
    isShujukuTableData,
    extractShujukuFromOnlineApi,
    parseShujukuJson,
    extractShujukuFromChat,
    classifyShujukuSheet,
    buildShujukuImportPreview,
    applyShujukuDirectImport,
    buildShujukuAiBatches,
    inferLatestFloorPresenceFromChat
} from './shujuku_import.js';
import {
    detectBaiBaiBookSource,
    previewBaiBaiImport,
    importBaiBaiToGraph
} from './baibai_importer.js';

const statusBarController = typeof createStatusBarController === 'function'
    ? createStatusBarController({
        onOpenMemoryPanel: (npcId, tab = 'memories') => {
            statusBarController?.collapse?.();
            if (typeof openMemoryCenter === 'function') {
                const targetTab = (typeof tab === 'string' && tab.trim()) ? tab.trim() : 'memories';
                const { userNames } = typeof resolveProtagonistIdentity === 'function' && typeof getContext === 'function'
                    ? resolveProtagonistIdentity(getContext(), getContext()?.chat)
                    : { userNames: new Set() };
                if (npcId === '__USER__' || (typeof isUserIdentity === 'function' && isUserIdentity(npcId, userNames))) {
                    openMemoryCenter(targetTab, { npcId: '__USER__' });
                } else {
                    openMemoryCenter(targetTab, npcId ? { npcId } : undefined);
                }
            }
        },
        onSaveOverride: (npcId, field, val) => wandActions.setStatusOverride(npcId, field, val),
        onSaveOverridesBatch: (npcId, patch) => wandActions.setStatusOverridesBatch(npcId, patch),
        onClearOverride: (npcId, field) => wandActions.clearStatusOverride(npcId, field),
        onUpsertRelation: (from, to, label) => wandActions.upsertRelation(from, to, label),
        onDeleteRelation: (from, to) => wandActions.deleteRelation(from, to),
        onToggleEnabled: (enabled) => wandActions.setStatusBarEnabled(enabled),
        onToggleDisplayMode: (nextMode) => {
            const settings = getSettings();
            settings.statusBarDisplayMode = nextMode === 'floating' ? 'floating' : 'docked';
            saveSettingsDebounced?.();
            renderStatusBar();
            if (mounted) updateStatus();
        }
    })
    : null;
import { runBatchEpisodeConsolidation } from './episode_consolidator.js';
import {
    GHOST_HIDE_META_KEY,
    computeSteppedHideTargets,
    applyGhostHideToFloors,
    restoreGhostHiddenFloors,
    countGhostHiddenFloors,
    findRealtimeCoveredFloors
} from './ghost_hide.js';
import {
    BACKEND_BACKUP_KEY,
    buildBackendBackupEnvelope,
    resolveBestGraphSnapshot,
    utf8ByteLength
} from './backend_sync.js';

const MODULE = '[EpistemicGraphRAG]';
const EXTENSION_NAME = 'st-epistemic-graph-rag';
const PROMPT_TAG = 'epistemic_graph_rag';
const BUILD_PROMPT_TAG = 'epistemic_graph_rag_build';
const PERSPECTIVE_TAG = 'epistemic_graph_perspective';
const ASSISTANT_GENERATION_TYPES = new Set(['normal', 'continue', 'regenerate', 'swipe']);

console.log(MODULE, 'index.js 开始加载');

const defaultSettings = {
    enabled: true,
    speakerMode: 'follow',
    activeSpeaker: '',
    recentWindowSize: 16,
    topK: 8,
    maskAbsentHistory: true,
    isolationMode: 'cache_friendly',
    steppedWindow: true,
    maxPromptChars: 3200,
    maxUncoveredOldFloors: 24,
    hideUnresolvedLedger: false,
    autoSeed: false,
    debugLog: false,
    backfillMode: 'gap',
    backfillBatchTokens: 0,
    summaryTimeoutSec: 600,
    autoHideCoveredFloors: true,
    showHaroFab: true,
    statusBarEnabled: true,
    statusBarDisplayMode: 'docked',
    backfillSkipUserFloors: false,
    skipRefusedSources: false,
    inlineConsolidateEnabled: true,
    includeTags: '',
    includeRegex: '',
    excludeTags: '',
    excludeRegex: '',
    summaryApi: { mode: 'tavern', maxRpm: 2, minIntervalSec: 20 },
    vectorApi: { mode: 'disabled' }
};

const storage = new GraphStorage();
const embedder = new EmbeddingService({ getConfig: () => getSettings().vectorApi });
export const graph = new LongTermEpistemicGraph(embedder);
let activeGraphChatId = '';
let activeGraphRevision = 0;
let activeGraphUpdatedAt = 0;
const chatPersistMetaCache = new Map(); // chatId -> { uid, revision, updatedAt }
let backendSyncStatus = 'idle';
let backendSyncBytes = 0;
let backendSyncError = '';
let generationEpoch = 0;
let writeQueue = Promise.resolve();
let backfillJob = null;
let lastBackfillDiagnostics = null;
let lastMissingSummaryBookName = '';
let memoryProgress = '可开始或继续当前聊天的回填';
let lastProbeStatus = 'idle';
let lastOverflowGuardInfo = null;
const probedChatIds = new Set();
const floorSwipeMap = new Map();
let lastChatFloorStamps = [];
const realtimeDeltaMissState = new Map();
const REALTIME_DELTA_MISS_WARN_THRESHOLDS = new Set([2, 5, 10]);

function pickNonBlankMessageText(...candidates) {
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate;
        }
    }
    return '';
}

function pickSwipeMessageText(msg, swipeId = msg?.swipe_id ?? 0) {
    if (!msg || typeof msg !== 'object') return '';
    const resolvedSwipeId = swipeId ?? 0;
    const swipeBackup = msg?.swipe_info?.[resolvedSwipeId]?.transam_history_window
        || msg?.swipe_info?.[resolvedSwipeId]?.extra?.transam_history_window;
    if (
        typeof swipeBackup?.original === 'string'
        && swipeBackup.original.trim()
        && (!swipeBackup.compact || msg?.mes === swipeBackup.compact || !/<ta_graph_delta\b/i.test(String(msg?.mes || '')))
    ) {
        return swipeBackup.original;
    }

    const liveMes = typeof msg?.mes === 'string' ? msg.mes : '';
    const trimmedMes = liveMes.trim();
    if (/<ta_graph_delta\b/i.test(trimmedMes)) {
        return liveMes;
    }
    if (!trimmedMes || trimmedMes === '...') {
        return '';
    }

    const extraBackup = msg?.extra?.transam_history_window;
    if (typeof extraBackup?.original === 'string' && extraBackup.original.trim()) {
        const matchesCompact = Boolean(extraBackup.compact && liveMes === extraBackup.compact);
        const matchesUncompactedSwipe = !extraBackup.compact && (
            extraBackup.swipe_id === resolvedSwipeId
            || (extraBackup.swipe_id === undefined && (resolvedSwipeId === 0 || !Array.isArray(msg?.swipes) || msg.swipes.length <= 1))
        );
        if (matchesCompact || matchesUncompactedSwipe) {
            return extraBackup.original;
        }
    }
    return liveMes;
}

function getRealtimeDeltaMissState(chatId = currentChatId()) {
    if (!chatId) return { consecutiveMisses: 0, lastReason: '', lastFloor: -1 };
    const entry = realtimeDeltaMissState.get(chatId);
    return entry
        ? { consecutiveMisses: entry.consecutiveMisses, lastReason: entry.lastReason, lastFloor: entry.lastFloor }
        : { consecutiveMisses: 0, lastReason: '', lastFloor: -1 };
}

function resetRealtimeDeltaMiss(chatId) {
    if (!chatId) return;
    realtimeDeltaMissState.delete(chatId);
}

function recordRealtimeDeltaMiss(chatId, messageIndex, reason) {
    if (!chatId || !getSettings().enabled) return null;
    const prev = realtimeDeltaMissState.get(chatId) || { consecutiveMisses: 0, lastReason: '', lastFloor: -1 };
    const next = {
        consecutiveMisses: prev.consecutiveMisses + 1,
        lastReason: String(reason || 'missing_delta'),
        lastFloor: Number.isInteger(messageIndex) ? messageIndex : -1
    };
    realtimeDeltaMissState.set(chatId, next);
    log('实时建图漏检', { chatId, messageIndex, count: next.consecutiveMisses, reason: next.lastReason });
    if (REALTIME_DELTA_MISS_WARN_THRESHOLDS.has(next.consecutiveMisses)) {
        const reasonHint = next.lastReason === 'sync_failed'
            ? '（当前会话图谱尚未同步就绪）'
            : (next.lastReason === 'empty_facts_shell'
                ? '（本楼仅记录了时间与角色，未提取到具体记忆条目，请在「提取与整理」一键补缺）'
                : '（回复中未解析到有效的 <ta_graph_delta>）');
        toast(
            `已连续 ${next.consecutiveMisses} 楼未完成实时记忆建图${reasonHint}，可点击面板「智能补缺」补建遗漏记忆。`,
            'warning'
        );
    }
    return next;
}

function currentChatId() {
    return getContext()?.chatId || '';
}

function generateGraphUid() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'eg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

function initFloorSwipeMap(chat) {
    floorSwipeMap.clear();
    lastChatFloorStamps = Array.isArray(chat) ? chat.map(m => (m ? floorStamp(m) : '')) : [];
    if (!Array.isArray(chat)) return;
    for (let i = 0; i < chat.length; i++) {
        if (chat[i]) floorSwipeMap.set(i, chat[i]?.swipe_id ?? 0);
    }
}

function enqueueGraphWrite(expectedChatId, taskFn) {
    const run = async () => {
        if (!expectedChatId || expectedChatId !== currentChatId() || activeGraphChatId !== expectedChatId) {
            return false;
        }
        return await taskFn();
    };
    const next = writeQueue.then(run, run);
    writeQueue = next.catch(err => {
        console.error(MODULE, '图谱写入队列异常:', err);
    });
    return next;
}

async function waitForWriteQueue(timeoutMs = 2500) {
    let timer;
    try {
        await Promise.race([
            writeQueue,
            new Promise(resolve => {
                if (typeof setTimeout === 'function') {
                    timer = setTimeout(resolve, timeoutMs);
                } else {
                    resolve();
                }
            })
        ]);
    } finally {
        if (timer !== undefined && typeof clearTimeout === 'function') {
            clearTimeout(timer);
        }
    }
}

function formatRpmWaitMessage({ waitMs, usedInWindow, maxRpm, reason } = {}) {
    const sec = Math.max(1, Math.ceil((waitMs || 0) / 1000));
    if (reason === 'rpm') {
        return `⏳ RPM 防封号限速：本分钟已请求 ${usedInWindow}/${maxRpm} 次，等待 ${sec} 秒后继续…`;
    }
    return `⏳ 请求间隔保护：冷却中，等待 ${sec} 秒后继续…`;
}

function setMemoryProgress(text) {
    memoryProgress = text;
    jQuery('#eg_backfill_progress').text(text);
    refreshMemoryPanel();
    syncHaroFab();
}

function stopMemoryJob() {
    if (!backfillJob) return;
    backfillJob.stop = true;
    try { backfillJob.controller?.abort(); } catch { /* ignore */ }
    setMemoryProgress('正在停止；当前操作返回后即可继续');
}

function clearGenerationPrompts() {
    setExtensionPrompt(PERSPECTIVE_TAG, '', extension_prompt_types.IN_CHAT, 1);
    setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, 1);
    setExtensionPrompt(BUILD_PROMPT_TAG, '', extension_prompt_types.IN_CHAT, 1);
}

function log(...args) {
    if (getSettings().debugLog) console.log(MODULE, ...args);
}

export const OOC_FLOOR_META_KEY = 'epistemic_graph_ooc';
const activeOocGenerationChats = new Set();

function checkPresetOocReviewEnabled(preset) {
    if (!preset || typeof preset !== 'object') return null;
    if (Array.isArray(preset.prompt_order)) {
        const globalEntry = preset.prompt_order.find(e => e && (e.character_id === 100001 || String(e.character_id) === '100001') && Array.isArray(e.order));
        const orderedEntries = globalEntry ? [globalEntry, ...preset.prompt_order.filter(e => e !== globalEntry)] : preset.prompt_order;
        for (const entry of orderedEntries) {
            if (!entry || !Array.isArray(entry.order)) continue;
            const hit = entry.order.find(item => item && item.identifier === 'ta-ooc-review');
            if (hit) {
                return hit.enabled === true;
            }
        }
    }
    if (Array.isArray(preset.prompts)) {
        const p = preset.prompts.find(item => item && item.identifier === 'ta-ooc-review');
        if (p) {
            return p.enabled === true;
        }
    }
    return null;
}

export function isTransAmOocReviewActive(context = getContext(), env = globalThis) {
    try {
        const candidates = [];
        if (context?.chatCompletionSettings && typeof context.chatCompletionSettings === 'object') {
            candidates.push(context.chatCompletionSettings);
        }
        if (env?.oai_settings && typeof env.oai_settings === 'object') {
            candidates.push(env.oai_settings);
        }
        const presetManager = typeof context?.getPresetManager === 'function'
            ? context.getPresetManager('openai')
            : null;
        if (presetManager && typeof presetManager.getCompletionPresetByName === 'function') {
            const selectedName = typeof presetManager.getSelectedPresetName === 'function'
                ? presetManager.getSelectedPresetName()
                : undefined;
            const presetObj = selectedName !== undefined
                ? presetManager.getCompletionPresetByName(selectedName)
                : presetManager.getCompletionPresetByName();
            if (presetObj && typeof presetObj === 'object') {
                candidates.push(presetObj);
            }
        }
        for (const cand of candidates) {
            const verdict = checkPresetOocReviewEnabled(cand);
            if (verdict !== null) return verdict;
        }
        if (env?.document && typeof env.document.querySelector === 'function') {
            const btn = env.document.querySelector('[data-ta-mini-ooc]');
            if (btn && typeof btn.getAttribute === 'function') {
                return btn.getAttribute('aria-pressed') === 'true';
            }
        }
    } catch { /* ignore */ }
    return false;
}

function buildOocRetconProtocolPrompt() {
    return `[TRANS-AM 拷打模式联动 · 记忆图谱只读核对与修订协议]
当前处于 OOC 拷打/讨论模式：
1. 上文记忆参考中的每条事实均附带短编号（如 [id=f12]），可用于核对既有剧情事实、知情者与状态。
2. 纯讨论、分析、挑错或提出修改建议阶段，**禁止输出任何标签**（严禁输出任何记忆建图标签或 <ta_graph_retcon>），绝不将 OOC 讨论记入角色记忆。
3. **仅当用户明确确认要删除或修改某条既有剧情/设定时**，在回复末尾附带修订标签（各字段均可选，仅包含用户已确认的改动）：
<ta_graph_retcon>{"delete":["f12"],"update":[{"id":"f15","content":"..."}],"status":{"角色名":{"location":"...","state":"..."}},"relations":[{"from":"角色A","to":"角色B","label":"..."}]}</ta_graph_retcon>`;
}

export function parseAndApplyGraphRetcon(messageText, messageId, targetGraph = graph, options = {}) {
    const emptyResult = { applied: false, deletedCount: 0, updatedCount: 0, statusUpdated: false, relationsUpdated: false };
    if (!messageText || typeof messageText !== 'string' || !targetGraph) return emptyResult;

    const cleanedText = messageText.replace(/<(thinking|think|thought|ta_plan)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
    const retconRegex = /<ta_graph_retcon\b[^>]*>([\s\S]*?)<\/ta_graph_retcon\s*>/gi;
    let lastMatch = null;
    let match;
    while ((match = retconRegex.exec(cleanedText)) !== null) {
        lastMatch = match;
    }
    if (!lastMatch) return emptyResult;

    let payload = null;
    try {
        payload = extractLastJsonPayload(lastMatch[1]);
    } catch (err) {
        console.error(MODULE, '解析 <ta_graph_retcon> 失败:', err);
        return emptyResult;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return emptyResult;
    }

    const shortIdMap = new Map();
    if (targetGraph.facts instanceof Map) {
        for (const fact of targetGraph.facts.values()) {
            if (fact?.shortId && fact?.id) {
                shortIdMap.set(fact.shortId, fact.id);
            }
        }
    }
    const resolveRealFactId = (rawId) => {
        if (typeof rawId !== 'string' && typeof rawId !== 'number') return '';
        const key = String(rawId).trim();
        if (!key) return '';
        if (shortIdMap.has(key)) return shortIdMap.get(key);
        const resolved = typeof targetGraph.resolveFactRef === 'function' ? targetGraph.resolveFactRef(key) : null;
        return resolved?.id || key;
    };

    let deletedCount = 0;
    let updatedCount = 0;
    let statusUpdated = false;
    let relationsUpdated = false;

    if (Array.isArray(payload.delete)) {
        for (const rawId of payload.delete) {
            const realId = resolveRealFactId(rawId);
            if (realId && typeof targetGraph.removeFact === 'function' && targetGraph.removeFact(realId)) {
                deletedCount++;
            }
        }
    }

    if (Array.isArray(payload.update)) {
        for (const item of payload.update) {
            if (!item || typeof item !== 'object') continue;
            const realId = resolveRealFactId(item.id);
            if (!realId || typeof targetGraph.updateFact !== 'function') continue;
            const patch = {};
            for (const key of ['content', 'timestamp', 'location', 'isSecret', 'isCore', 'keywords']) {
                if (Object.prototype.hasOwnProperty.call(item, key) && item[key] !== undefined) {
                    patch[key] = item[key];
                }
            }
            if (Object.keys(patch).length === 0) continue;
            const res = targetGraph.updateFact(realId, patch);
            if (res?.ok) {
                updatedCount++;
            }
        }
    }

    if (payload.status && typeof payload.status === 'object' && !Array.isArray(payload.status)) {
        const floor = Number.isFinite(Number(messageId)) ? Math.max(0, Math.floor(Number(messageId))) : null;
        for (const [rawNpc, fields] of Object.entries(payload.status)) {
            if (!fields || typeof fields !== 'object' || Array.isArray(fields)) continue;
            const resolvedNpc = typeof targetGraph.resolveNpcId === 'function' ? targetGraph.resolveNpcId(rawNpc) : rawNpc;
            if (!resolvedNpc || !targetGraph.npcs?.has(resolvedNpc)) continue;
            const retconStatusFields = typeof STATUS_FIELDS !== 'undefined'
                ? STATUS_FIELDS
                : ['location', 'state', 'mood', 'outfit', 'goal', 'items', 'personality'];
            for (const field of retconStatusFields) {
                if (Object.prototype.hasOwnProperty.call(fields, field) && typeof fields[field] === 'string') {
                    if (typeof targetGraph.setManualStatusOverride === 'function') {
                        const res = targetGraph.setManualStatusOverride(resolvedNpc, field, fields[field], floor);
                        if (res?.ok) statusUpdated = true;
                    }
                }
            }
        }
    }

    if (Array.isArray(payload.relations) && payload.relations.length > 0 && targetGraph.events instanceof Map) {
        const validRelations = [];
        for (const rel of payload.relations) {
            if (!rel || typeof rel !== 'object') continue;
            const rawFrom = typeof rel.from === 'string' ? rel.from.trim() : '';
            const rawTo = typeof rel.to === 'string' ? rel.to.trim() : '';
            if (!rawFrom || !rawTo) continue;
            const from = typeof targetGraph.resolveNpcId === 'function' ? targetGraph.resolveNpcId(rawFrom) : rawFrom;
            const to = typeof targetGraph.resolveNpcId === 'function' ? targetGraph.resolveNpcId(rawTo) : rawTo;
            if (!from || !to || from === to) continue;
            if (!targetGraph.npcs?.has(from) && !targetGraph.npcs?.has(to)) continue;
            const label = rel.label == null ? '' : String(rel.label).trim().slice(0, 60);
            validRelations.push({ from, to, label });
        }
        if (validRelations.length > 0) {
            const numericFloor = Number.isFinite(Number(messageId)) ? Math.max(0, Math.floor(Number(messageId))) : 0;
            let retconEvId = `evt_retcon_${numericFloor}`;
            while (targetGraph.events.has(retconEvId)) {
                retconEvId += '_r';
            }
            targetGraph.events.set(retconEvId, {
                id: retconEvId,
                messageId: numericFloor,
                timestamp: `第${numericFloor}楼`,
                location: '',
                participants: [],
                summary: '',
                relationDelta: validRelations
            });
            relationsUpdated = true;
        }
    }

    const applied = deletedCount > 0 || updatedCount > 0 || statusUpdated || relationsUpdated;
    return { applied, deletedCount, updatedCount, statusUpdated, relationsUpdated };
}

function toast(msg, level = 'info') {
    try {
        if (typeof toastr !== 'undefined' && toastr[level]) {
            toastr[level](msg, '哈罗记忆库', { timeOut: level === 'error' ? 7000 : 4000 });
        } else {
            console.log(MODULE, msg);
        }
    } catch { /* ignore */ }
}

function normalizeBackfillBatchTokens(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.min(200000, Math.max(1500, Math.round(num)));
}

function normalizeSummaryTimeoutSec(value) {
    if (value === '' || value === null || value === undefined) return 600;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return 600;
    if (n === 0) return 0;
    return Math.max(10, Math.min(3600, Math.round(n)));
}

function resolveSummaryTimeoutMs(settings) {
    const sec = normalizeSummaryTimeoutSec(settings?.summaryTimeoutSec);
    return sec === 0 ? 0 : sec * 1000;
}

function normalizeMaxUncoveredOldFloors(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return 24;
    return Math.max(0, Math.min(200, Math.floor(num)));
}

function getSettings() {
    if (!extension_settings[EXTENSION_NAME]) extension_settings[EXTENSION_NAME] = { ...defaultSettings };
    for (const k of Object.keys(defaultSettings)) {
        if (extension_settings[EXTENSION_NAME][k] === undefined) {
            extension_settings[EXTENSION_NAME][k] = defaultSettings[k];
        }
    }
    extension_settings[EXTENSION_NAME].backfillBatchTokens = normalizeBackfillBatchTokens(extension_settings[EXTENSION_NAME].backfillBatchTokens);
    extension_settings[EXTENSION_NAME].summaryTimeoutSec = normalizeSummaryTimeoutSec(extension_settings[EXTENSION_NAME].summaryTimeoutSec);
    extension_settings[EXTENSION_NAME].maxUncoveredOldFloors = normalizeMaxUncoveredOldFloors(extension_settings[EXTENSION_NAME].maxUncoveredOldFloors);
    extension_settings[EXTENSION_NAME].statusBarDisplayMode = extension_settings[EXTENSION_NAME].statusBarDisplayMode === 'floating' ? 'floating' : 'docked';
    extension_settings[EXTENSION_NAME].backfillSkipUserFloors = Boolean(extension_settings[EXTENSION_NAME].backfillSkipUserFloors);
    if (!extension_settings[EXTENSION_NAME].summaryApi || typeof extension_settings[EXTENSION_NAME].summaryApi !== 'object') {
        extension_settings[EXTENSION_NAME].summaryApi = { ...defaultSettings.summaryApi };
    } else {
        if (extension_settings[EXTENSION_NAME].summaryApi.maxRpm === undefined) {
            extension_settings[EXTENSION_NAME].summaryApi.maxRpm = 2;
        }
        if (extension_settings[EXTENSION_NAME].summaryApi.minIntervalSec === undefined) {
            extension_settings[EXTENSION_NAME].summaryApi.minIntervalSec = 20;
        }
    }
    return extension_settings[EXTENSION_NAME];
}

function persistSettings() {
    try { saveSettingsDebounced?.(); } catch { /* ignore */ }
}

function currentStoryFilter(settings = getSettings()) {
    return {
        includeTags: settings.includeTags || '',
        includeRegex: settings.includeRegex || '',
        excludeTags: settings.excludeTags || '',
        excludeRegex: settings.excludeRegex || '',
    };
}

/* ---------------------------- 测试场景 ---------------------------- */
export async function seedMvpWarehouseScenario(targetGraph = graph) {
    targetGraph.ensureNpc('小王');
    targetGraph.ensureNpc('小李');
    targetGraph.ensureNpc('小张');

    await targetGraph.ingestEvent({
        event: {
            id: 'evt_warehouse_key',
            messageId: 2,
            timestamp: 'Day 1 15:00',
            location: '仓库',
            participants: ['小王', '小李'],
            summary: '小王在仓库第三排木箱下藏了一把青铜钥匙，被门外的小李亲眼目击。'
        },
        facts: [
            { id: 'fact_visit_warehouse', content: '小王在 Day 1 下午去过仓库。', entities: ['小王', '仓库'], keywords: ['小王', '仓库', '下午', '去过'] },
            { id: 'fact_hide_key', content: '小王在仓库第三排木箱底下藏了一把青铜钥匙。', entities: ['小王', '仓库', '青铜钥匙', '木箱'], keywords: ['小王', '仓库', '钥匙', '青铜钥匙', '木箱', '藏'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '小王', factId: 'fact_visit_warehouse', sourceType: 'ACTOR', learnedAtMsg: 2, confidence: 1.0 },
            { npcId: '小王', factId: 'fact_hide_key', sourceType: 'ACTOR', learnedAtMsg: 2, confidence: 1.0 },
            { npcId: '小李', factId: 'fact_visit_warehouse', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 0.98 },
            { npcId: '小李', factId: 'fact_hide_key', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 0.98 }
        ]
    });

    targetGraph.messagePresence.set(4, new Set(['小李', '小张']));
    targetGraph.propagateFact({
        fromNpcId: '小李',
        toNpcId: '小张',
        factId: 'fact_visit_warehouse',
        learnedAtMsg: 4,
        confidence: 0.85,
        partialOrDistortedText: '听小李说，小王今天下午鬼鬼祟祟地去过一趟仓库。'
    });
}

/* ---------------------------- 导入导出 ---------------------------- */
export async function importGraphJson(text, targetGraph = graph) {
    return importGraphJsonImpl(text, targetGraph);
}

function exportGraphJson(options = {}) {
    return exportGraphJsonImpl(graph, options);
}

/* ---------------------------- 增量建图 ---------------------------- */
export function looksLikeCardTitleLabel(name) {
    if (typeof name !== 'string') return false;
    const s = name.trim();
    if (!s) return false;
    return /(?:[·•|｜/／]\s*(?:单人|多人|群像|双人|完整|正式|测试|精简|汉化|中文|英文|终极|重制|重置|典藏)?版|(?:单人版|多人版|群像版|完整版|正式版|测试版|总卡|世界卡|群像卡|剧情卡|合集|模组|剧本包|角色包)\s*$|\b(?:pack|edition|bundle|collection|scenario|world\s*card)\b)/i.test(s);
}

function activeCardTitleForFilter(ctx = getContext()) {
    const s = getSettings();
    if (s.speakerMode !== 'follow' || ctx?.groupId) return '';
    const candidate = typeof ctx?.name2 === 'string' ? ctx.name2.trim() : '';
    return looksLikeCardTitleLabel(candidate) ? candidate : '';
}

function buildCardTitleFilter(ctx = getContext()) {
    const title = activeCardTitleForFilter(ctx);
    return (name) => Boolean(title && typeof name === 'string' && name.trim().toLowerCase() === title.toLowerCase()) || looksLikeCardTitleLabel(name);
}

const SALVAGED_DELTA_KNOWN_KEYS = [
    'eventId', 'storyTime', 'timestamp', 'time', 'location', 'summary',
    'present', 'participants', 'userPresent', 'userMsgPresent',
    'earlierPresent', 'earlierParticipants', 'facts', 'grants',
    'status', 'statusDelta', 'relations', 'relationDelta', 'consolidations'
];

function extractDeltaPayload(cleanedText) {
    const deltaRegex = /<ta_graph_delta\b[^>]*>([\s\S]*?)<\/ta_graph_delta\s*>/gi;
    let lastDeltaMatch = null;
    let match;
    while ((match = deltaRegex.exec(cleanedText)) !== null) {
        lastDeltaMatch = match;
    }
    if (lastDeltaMatch) {
        const payload = extractLastJsonPayload(lastDeltaMatch[1]);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('delta payload is not a JSON object');
        }
        return { payload, salvaged: false };
    }

    const openTagRegex = /<ta_graph_delta\b[^>]*>/gi;
    let lastOpenMatch = null;
    while ((match = openTagRegex.exec(cleanedText)) !== null) {
        lastOpenMatch = match;
    }
    if (!lastOpenMatch) return null;

    const openTail = cleanedText.slice(lastOpenMatch.index + lastOpenMatch[0].length);
    const salvageFn = typeof salvageTruncatedDeltaJson === 'function' ? salvageTruncatedDeltaJson : null;
    const salvaged = salvageFn ? salvageFn(openTail) : null;
    if (!salvaged || typeof salvaged !== 'object' || Array.isArray(salvaged)) {
        return null;
    }
    const hasKnownKey = SALVAGED_DELTA_KNOWN_KEYS.some(k => Object.prototype.hasOwnProperty.call(salvaged, k));
    if (!hasKnownKey) {
        return null;
    }
    return { payload: salvaged, salvaged: true };
}

export async function parseAndApplyGraphMarkup(messageText, messageId, targetGraph = graph, options = {}) {
    if (!messageText || typeof messageText !== 'string') return false;
    let updated = false;

    const cleanedText = messageText.replace(/<(thinking|think|thought|ta_plan)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
    const idMap = new Map();

    let deltaResult = null;
    try {
        deltaResult = extractDeltaPayload(cleanedText);
    } catch (err) {
        console.error(MODULE, '解析 <ta_graph_delta> 失败:', err);
    }

    if (deltaResult) {
        try {
            const payload = deltaResult.payload;
            if (deltaResult.salvaged) {
                log('检测到未闭合 <ta_graph_delta>，已通过截断抢救恢复部分建图数据', { messageId });
            }
            const eventId = payload.eventId || `evt_msg_${messageId}`;
            const rawChat = Array.isArray(options.rawChat) ? options.rawChat : null;
            const anchor = targetGraph.ensureBaselineTimeAnchor(rawChat || []);
            let eventStoryTime = targetGraph.normalizeStoryTime(payload.storyTime || payload.timestamp || payload.time);
            if (!eventStoryTime) {
                eventStoryTime = anchor?.currentLabel || anchor?.baseLabel || '';
            }
            const rawFacts = (Array.isArray(payload.facts) && payload.facts.length > 0)
                ? payload.facts
                : ((Array.isArray(payload.memories) && payload.memories.length > 0)
                    ? payload.memories
                    : ((Array.isArray(payload.items) && payload.items.length > 0) ? payload.items : []));
            let seq = 0;
            const normalizedFacts = rawFacts
                .map(raw => {
                    if (typeof raw === 'string') {
                        const trimmed = raw.trim();
                        return trimmed ? { content: trimmed } : null;
                    }
                    if (!raw || typeof raw !== 'object') return null;
                    if (typeof raw.content === 'string' && raw.content.trim()) {
                        return raw;
                    }
                    for (const key of ['text', 'fact', 'summary', 'description', 'detail']) {
                        if (typeof raw[key] === 'string' && raw[key].trim()) {
                            return { ...raw, content: raw[key].trim() };
                        }
                    }
                    return null;
                })
                .filter(Boolean)
                .map(f => {
                const rawId = typeof f.id === 'string'
                    ? f.id.trim()
                    : (typeof f.id === 'number' && Number.isFinite(f.id) ? String(f.id) : '');
                seq++;
                const hasUniquePrefix = /^(?:fact_turn_|turn_|eg-backfill:)/.test(rawId);
                let finalId = rawId;
                if (!finalId || !hasUniquePrefix || targetGraph.facts.has(finalId) || [...idMap.values()].includes(finalId)) {
                    const safeBase = (rawId || `f${seq}`).replace(/[^A-Za-z0-9_-]/g, '_');
                    finalId = `turn_${messageId}_${seq}_${safeBase}`;
                    while (targetGraph.facts.has(finalId) || [...idMap.values()].includes(finalId)) {
                        finalId += '_x';
                    }
                }
                if (rawId) idMap.set(rawId, finalId);
                const factStoryTime = targetGraph.normalizeStoryTime(f.storyTime || f.timestamp || f.time) || eventStoryTime;
                return {
                    ...f,
                    id: finalId,
                    ...((f.isCore || f.core || f.importance === 'core') ? { isCore: true } : {}),
                    ...(typeof f.protagonistKnown === 'boolean' ? { protagonistKnown: f.protagonistKnown } : {}),
                    ...(factStoryTime ? { timestamp: factStoryTime } : {}),
                    supersedesFactId: f.supersedesFactId
                        ? (idMap.get(f.supersedesFactId) ?? f.supersedesFactId)
                        : f.supersedesFactId
                };
            });

            const rawGrants = Array.isArray(payload.grants) ? payload.grants : [];
            const normalizedGrants = rawGrants
                .filter(g => g && typeof g === 'object')
                .map(g => {
                    const rawGrantFactId = typeof g.factId === 'string'
                        ? g.factId.trim()
                        : (typeof g.factId === 'number' && Number.isFinite(g.factId) ? String(g.factId) : g.factId);
                    return {
                        ...g,
                        factId: idMap.get(rawGrantFactId) ?? rawGrantFactId,
                        ...(Array.isArray(g.basisFactIds) && {
                            basisFactIds: g.basisFactIds.map(bid => idMap.get(bid) ?? bid)
                        }),
                        learnedAtMsg: messageId
                    };
                });

            const coveredPairFloors = rawChat ? findRealtimeCoveredFloors(rawChat, messageId) : [];

            const filterCardTitle = typeof options.cardTitle === 'string' && looksLikeCardTitleLabel(options.cardTitle)
                ? options.cardTitle.trim()
                : '';
            const isFilteredCardTitle = (name) => Boolean(filterCardTitle && typeof name === 'string' && name.trim().toLowerCase() === filterCardTitle.toLowerCase());
            const protagonistProfile = resolveProtagonistProfile(
                options.context || (typeof getContext === 'function' ? getContext() : null),
                rawChat
            );
            const effectiveUserNames = new Set(protagonistProfile.userNames);
            if (options.userNames) {
                for (const u of options.userNames) {
                    if (typeof u === 'string' && u.trim()) {
                        effectiveUserNames.add(u.trim());
                        const resolvedU = targetGraph?.resolveNpcId?.(u.trim()) || graph?.resolveNpcId?.(u.trim());
                        if (resolvedU) effectiveUserNames.add(resolvedU);
                    }
                }
            }
            if (typeof options.protagonistName === 'string' && options.protagonistName.trim()) {
                const pn = options.protagonistName.trim();
                effectiveUserNames.add(pn);
                const resolvedPn = targetGraph?.resolveNpcId?.(pn) || graph?.resolveNpcId?.(pn);
                if (resolvedPn) effectiveUserNames.add(resolvedPn);
            }
            const isBlockedUserOrProtag = (name) => isProtagonistOrUserIdentity(name, effectiveUserNames, targetGraph);
            const rawParticipants = Array.isArray(payload.present || payload.participants)
                ? (payload.present || payload.participants)
                : [];
            const rawUserPresent = Array.isArray(payload.userPresent || payload.userMsgPresent)
                ? (payload.userPresent || payload.userMsgPresent)
                : null;
            const isRealNonUserNonCardNpc = (name) => typeof name === 'string' && name.trim() && !isFilteredCardTitle(name) && !isBlockedUserOrProtag(name);
            const hasRealOtherNpc = rawParticipants.some(isRealNonUserNonCardNpc)
                || normalizedGrants.some(g => isRealNonUserNonCardNpc(g?.npcId));
            const shouldStripParticipantOrGrant = (name) => isBlockedUserOrProtag(name)
                || Boolean(filterCardTitle && hasRealOtherNpc && isFilteredCardTitle(name));
            const cleanedParticipants = rawParticipants.filter(p => !shouldStripParticipantOrGrant(p));
            const cleanedUserPresent = rawUserPresent
                ? rawUserPresent.filter(p => !shouldStripParticipantOrGrant(p))
                : null;
            const cleanedGrants = normalizedGrants.filter(g => !shouldStripParticipantOrGrant(g?.npcId));
            const rawEarlierPresent = payload.earlierPresent || payload.earlierParticipants;
            const cleanedEarlierPresent = Array.isArray(rawEarlierPresent)
                ? rawEarlierPresent.filter(p => !shouldStripParticipantOrGrant(p))
                : null;
            const rawStatus = (payload.status && typeof payload.status === 'object')
                ? payload.status
                : ((payload.statusDelta && typeof payload.statusDelta === 'object') ? payload.statusDelta : null);
            const rawRelations = Array.isArray(payload.relations)
                ? payload.relations
                : (Array.isArray(payload.relationDelta) ? payload.relationDelta : null);

            let protagonistPresent = typeof payload.protagonistPresent === 'boolean'
                ? payload.protagonistPresent
                : undefined;
            if (protagonistPresent === undefined && rawStatus && typeof rawStatus === 'object') {
                const asleepOrAbsentRe = /睡觉|熟睡|睡着|沉睡|入睡|昏迷|昏睡|晕倒|失去意识|不在场|已离开|切视角/;
                const hasProtagAsleepOrAbsent = Object.entries(rawStatus).some(([k, v]) => {
                    if (!v || typeof v !== 'object') return false;
                    const isProtagKey = k === '__USER__' || isBlockedUserOrProtag(k);
                    if (!isProtagKey) return false;
                    const st = typeof v.state === 'string' ? v.state : '';
                    return asleepOrAbsentRe.test(st);
                });
                if (hasProtagAsleepOrAbsent && (cleanedParticipants.length > 0 || cleanedGrants.length > 0)) {
                    protagonistPresent = false;
                }
            }

            const rawStorySource = rawChat ? String(rawChat?.[messageId]?.mes || '') : String(messageText || '');
            const storyProseLen = stripPostInjectedPlaceholders(rawStorySource.replace(QUERY_NOISE_TAG_RE, '')).trim().length;
            const isEmptyFactsShell = normalizedFacts.length === 0 && !rawChat?.[messageId]?.is_user && storyProseLen >= 120;

            const refused = await targetGraph.ingestEvent({
                event: {
                    id: eventId,
                    messageId,
                    timestamp: eventStoryTime || `第${messageId}楼`,
                    location: payload.location || '',
                    participants: cleanedParticipants,
                    ...(cleanedEarlierPresent && cleanedEarlierPresent.length ? { earlierPresent: cleanedEarlierPresent } : {}),
                    summary: payload.summary || '',
                    floorStamp: options.stamp ?? null,
                    userMsgPresent: cleanedUserPresent,
                    ...(typeof protagonistPresent === 'boolean' ? { protagonistPresent } : {}),
                    ...(coveredPairFloors.length ? { coveredPairFloors } : {}),
                    ...(isEmptyFactsShell ? { emptyFactsShell: true } : {})
                },
                facts: normalizedFacts,
                epistemicGrants: cleanedGrants,
                status: rawStatus,
                relations: rawRelations
            }, {
                isFilteredCardTitle: (name) => isFilteredCardTitle(name) || looksLikeCardTitleLabel(name),
                protagonistNames: [...effectiveUserNames],
                protagonistName: protagonistProfile?.protagonistName || ''
            });
            if (isEmptyFactsShell) {
                log('空壳建图拦截（仅有时间/角色但 0 条事实），暂不标记已覆盖，可在智能补缺补全', eventId, '正文长度=', storyProseLen);
            } else if (rawChat) {
                for (const idx of coveredPairFloors) {
                    const m = rawChat[idx];
                    if (m) targetGraph.coveredFloors.set(idx, floorStamp(m));
                }
            }
            updated = true;
            if (refused.length) log('能力或证据不足，跳过授权', refused.map(g => [g.npcId, g.factId]));
            log('建图成功', eventId, '事实=', normalizedFacts.length);

            let appliedConsolidation = false;
            if (Array.isArray(payload.consolidations) && payload.consolidations.length > 0 && typeof targetGraph.applyEpisodeConsolidation === 'function') {
                for (const item of payload.consolidations) {
                    if (!item || typeof item !== 'object') continue;
                    const ep = targetGraph.applyEpisodeConsolidation({ ...item, createdAtMsgId: messageId });
                    if (ep) {
                        appliedConsolidation = true;
                        updated = true;
                        log('随正文合并大事件成功', ep.id, '折叠子事实=', ep.childFactIds?.length || 0);
                    }
                }
            }
            if (targetGraph._lastPromptedConsolidationKey) {
                const promptedKey = targetGraph._lastPromptedConsolidationKey;
                if (appliedConsolidation) {
                    targetGraph.consolidationAttempts?.delete(promptedKey);
                } else {
                    const nextAttempt = (targetGraph.consolidationAttempts?.get(promptedKey) || 0) + 1;
                    targetGraph.consolidationAttempts?.set(promptedKey, nextAttempt);
                    if (nextAttempt >= 2) {
                        targetGraph.consolidationCooldownKeys?.add(promptedKey);
                        console.info(MODULE, `待合并大事件桶 [${promptedKey}] 连续 2 轮未被主模型响应，已暂入冷却暂停随正文注入。可在记忆面板一键合并整理或点击解除冷却。`);
                    }
                }
                targetGraph._lastPromptedConsolidationKey = null;
            }
        } catch (err) {
            console.error(MODULE, '解析 <ta_graph_delta> 失败:', err);
        }
    }

    const opRegex = /<graph_op\b[^>]*>([\s\S]*?)<\/graph_op\s*>/gi;
    let opMatch;
    while ((opMatch = opRegex.exec(cleanedText)) !== null) {
        try {
            const op = extractJsonPayload(opMatch[1]);
            if (op.type === 'TELL') {
                const resolvedFactId = idMap.get(op.factId) || op.factId;
                const granted = targetGraph.propagateFact({
                    fromNpcId: op.from,
                    toNpcId: op.to,
                    factId: resolvedFactId,
                    learnedAtMsg: messageId,
                    confidence: op.confidence ?? 0.85,
                    partialOrDistortedText: op.text || null,
                    isFalseRumor: Boolean(op.isFalseRumor),
                    requireCoPresence: true,
                    currentMsgId: messageId,
                    remote: Boolean(op.remote)
                });
                if (granted) {
                    updated = true;
                    log('事实传播', op.from, '->', op.to, resolvedFactId);
                }
            }
        } catch (err) {
            console.error(MODULE, '解析 <graph_op> 失败:', err);
        }
    }

    if (updated && targetGraph.embedder?.enabled && typeof targetGraph.ensureDistortedEmbeddings === 'function') {
        await targetGraph.ensureDistortedEmbeddings();
    }

    return updated;
}

/* ---------------------------- 角色解析 ---------------------------- */
function resolveProtagonistIdentity(context, rawChat) {
    const userNames = collectUserNames(context, rawChat);
    let protagonistName = '';

    const ctxName = String(context?.name1 || '').trim();
    let chatUserName = '';
    
    // 从 rawChat 倒序查找
    if (Array.isArray(rawChat)) {
        for (let i = rawChat.length - 1; i >= 0; i--) {
            const m = rawChat[i];
            if (m?.is_user && typeof m.name === 'string') {
                const name = m.name.trim();
                if (name && name !== 'unused') {
                    chatUserName = name;
                    break;
                }
            }
        }
    }

    if (ctxName && ctxName !== 'unused' && ctxName !== 'User' && ctxName !== 'user') {
        protagonistName = ctxName;
    } else if (chatUserName) {
        protagonistName = chatUserName;
    } else if (ctxName && ctxName !== 'unused') {
        protagonistName = ctxName;
    }
    
    const protagonistId = protagonistName ? (graph?.resolveNpcId?.(protagonistName) || protagonistName) : '';
    
    return { userNames, protagonistName, protagonistId };
}

function isUserIdentity(nameOrId, userNames) {
    if (!nameOrId || !userNames) return false;
    if (userNames.has(nameOrId)) return true;
    const trimmed = typeof nameOrId === 'string' ? nameOrId.trim() : '';
    if (trimmed && userNames.has(trimmed)) return true;
    const resolvedId = graph?.resolveNpcId?.(trimmed || nameOrId);
    return resolvedId ? userNames.has(resolvedId) : false;
}

function isProtagonistOrUserIdentity(nameOrId, userNames, targetGraph = graph) {
    if (typeof nameOrId !== 'string') return false;
    const trimmed = nameOrId.trim();
    if (!trimmed) return false;
    if (isUserIdentity(trimmed, userNames)) return true;
    if (trimmed === '主角' && !targetGraph?.npcs?.has?.('主角')) return true;
    return false;
}

function extractDefaultPersonaFromPowerUser(pu) {
    if (!pu || typeof pu !== 'object') return '';
    const defKey = typeof pu.default_persona === 'string' ? pu.default_persona.trim() : '';
    if (!defKey || !pu.personas || typeof pu.personas !== 'object') return '';
    const entry = pu.personas[defKey];
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object' && typeof entry.description === 'string') return entry.description;
    return '';
}

export function resolveProtagonistProfile(context = (typeof getContext === 'function' ? getContext() : null), rawChat = context?.chat) {
    const { userNames, protagonistName, protagonistId } = resolveProtagonistIdentity(context, rawChat);
    const aliasSet = new Set(userNames);
    if (protagonistName) aliasSet.add(protagonistName);

    let puGlobal = null;
    try {
        puGlobal = typeof globalThis !== 'undefined' ? (globalThis.power_user || null) : null;
    } catch { /* ignore */ }

    const personaCandidates = [
        context?.powerUserSettings?.persona_description,
        puGlobal?.persona_description,
        context?.persona,
        extractDefaultPersonaFromPowerUser(context?.powerUserSettings),
        extractDefaultPersonaFromPowerUser(puGlobal),
    ];
    let rawPersona = '';
    for (const cand of personaCandidates) {
        if (typeof cand === 'string' && cand.trim()) {
            rawPersona = cand.trim();
            break;
        }
    }

    if (rawPersona) {
        const headLines = rawPersona.slice(0, 200).split(/\r?\n/).slice(0, 3);
        for (const line of headLines) {
            const m = /^(?:[-*•>#\s]*)(?:姓名|名字|真名|主角名|Name)\s*[:：]\s*([^\r\n，。,;；|\/]+?)(?:[\r\n，。,;；|\/]|$)/i.exec(line.trim());
            if (m && m[1]) {
                const candidate = m[1].trim().replace(/^["'「『【]+|["'」』】]+$/g, '').trim();
                if (candidate && candidate.length <= 16 && candidate !== 'unused' && !/[。！？!?]/.test(candidate)) {
                    aliasSet.add(candidate);
                    if (typeof graph?.resolveNpcId === 'function') {
                        const resolvedAlias = graph.resolveNpcId(candidate);
                        if (resolvedAlias) aliasSet.add(resolvedAlias);
                    }
                    break;
                }
            }
        }
    }

    const MAX_PERSONA_CHARS = 260;
    const cleanedPersona = rawPersona.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    const persona = cleanedPersona.length > MAX_PERSONA_CHARS
        ? `${cleanedPersona.slice(0, MAX_PERSONA_CHARS - 1).trimEnd()}…`
        : cleanedPersona;

    return {
        name: protagonistName,
        protagonistName,
        protagonistId,
        persona,
        aliases: [...aliasSet].filter(Boolean),
        userNames: aliasSet
    };
}

function collectUserNames(context = getContext(), rawChat = [], extraChat = null) {
    const userNames = new Set(['User', 'user', '玩家', '你']);
    if (context?.name1 && String(context.name1).trim()) {
        const rawU = String(context.name1).trim();
        userNames.add(rawU);
        userNames.add(graph.resolveNpcId(rawU));
    }
    const lists = extraChat && extraChat !== rawChat ? [rawChat, extraChat] : [rawChat];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const m of list) {
            if (m?.is_user && m?.name && String(m.name).trim()) {
                const rawU = String(m.name).trim();
                userNames.add(rawU);
                userNames.add(graph.resolveNpcId(rawU));
            }
        }
    }
    return userNames;
}

// Resolve the latest action, not every name in a story, status panel or proposed choice.
function followAction(text, userNames) {
    const forms = new Map();
    function add(form, id) {
        if (!form) return;
        if (!forms.has(form)) forms.set(form, new Set());
        forms.get(form).add(id);
    }
    for (const name of userNames) add(name, '');
    for (const [id, npc] of graph.npcs) {
        if (isNpcArchivedSafe(id) || userNames.has(id)) continue;
        for (const name of [id, npc.name, ...(Array.isArray(npc.aliases) ? npc.aliases : [])]) {
            if (typeof name !== 'string' || !name.trim()) continue;
            add(name.trim(), id);
            // Only a unique short form in an explicit address can select a character.
            if (/^[\p{Script=Han}]{3,5}$/u.test(name)) {
                add(name.slice(0, 2), id);
                add(name.slice(-2), id);
            }
        }
    }
    const names = [...forms.keys()].sort((a, b) => b.length - a.length);
    const pattern = names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const namePattern = new RegExp(pattern, 'gu');
    const addressed = new Set();
    let solo = false;
    // Quoted dialogue is not a second instruction to switch viewpoints.
    const routingText = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\r\n]*"/g, ' ').trim();
    const clauses = routingText.split(/[，。；！？\n]|然后|随后|接着/);
    const callback = /^(?:(?:之后|以后|后|即刻|随即|立刻|马上|当即|直接|顺手|就|便|她|他|我)\s*){0,6}(?:回拨(?:了)?(?:电话|过去|给?(?:他|她|对方)|$)|回电|拨回去|打回去|回了(?:电话|消息|短信)|回复(?:了)?(?:他|她|对方|消息|短信|一句|过去|$))/;
    for (const [index, clause] of clauses.entries()) {
        if (/(?:独自|独处|一个人(?:在|去|回|留|坐|走|看|写|整理|洗|睡)|自己整理|关灯休息|挂断(?:了)?(?:电话|通话)|结束(?:了)?通话|放下(?:了)?(?:手机|听筒))/.test(clause)) {
            solo = true;
            addressed.clear();
        }
        if (/(?:没有|并未|不想|不再|没打算|不打算|不准备|不接|别给|不要|想起|回忆|如果|假如|要是|打算明天)/.test(clause)) continue;
        for (const match of clause.matchAll(namePattern)) {
            const ids = forms.get(match[0]);
            if (ids.size !== 1 || ids.has('')) continue;
            const left = clause.slice(0, match.index).trimEnd();
            const right = clause.slice(match.index + match[0].length).trimStart();
            if (/(?:提起|提到|谈起|谈到|说起|聊起|关于)[^，。]*$/.test(left)) continue;
            if (/^(?:的)?(?:事|名字|照片|传闻|绯闻|秘密|事迹|故事|往事)/.test(right)) continue;
            // A named incoming sender is the interlocutor only if the user calls/replies back.
            const incoming = /(?:收到(?:来自)?|接到|看到|看见|读到|看完)$/.test(left)
                ? right.match(/^(?:(?:发来|打来)?的)(?:未接来电|短信|消息|来电|电话|语音)(.*)$/) : null;
            const rest = incoming?.[1].trim();
            const returnsContact = incoming && (callback.test(rest)
                || !rest && callback.test((clauses[index + 1] || '').trimStart()));
            const direct = returnsContact || /(?:告诉|询问|问问|追问|叫住|喊住|联系|回复|回应|回拨|致电|打电话给|发短信给|发消息给|打给|拨给|发给|递给|走向|走到|找到|敲开|去见|去找|约见|看向|切到|切换到|转到|转向|镜头转至|拨通|拨打|接听|接起|问)$/.test(left)
                || /(?:给|向|对|跟|和|与|找|叫|朝|冲|对着|朝着|转身对)$/.test(left)
                    && /^(?:哥|姐|先生|小姐)?(?:补发|发|打|回|拨|说|道|讲|聊|通话|对话|互动|联系|交谈|商量|见面|开口|打招呼|笑|挥手|点头|问|确认|约|叮嘱|解释|提|：|:)/.test(right)
                || /等$/.test(left) && /^(?:回来|下班|回家|进门).{0,10}(?:说|聊|问|谈|提起|试探)/.test(right)
                || /(?:接起|接听|接通|接了)[^，。]{0,10}$/.test(left) && /^(?:打来|拨来)?的(?:电话|来电)/.test(right)
                || !left && /^(?:哥|姐)?[：:，,]/.test(routingText.slice(match[0].length)) && routingText.startsWith(match[0]);
            if (!direct) continue;
            solo = false;
            addressed.add([...ids][0]);
        }
    }
    return addressed.size || solo ? [...addressed] : null;
}

function continuingListener(previous, input, floor, userNames) {
    // userMsgPresent describes the *previous* user floor. Never expand physical
    // presence or unmask its assistant reply on the strength of that field.
    const raw = pickNonBlankMessageText(previous?.extra?.transam_history_window?.original, previous?.mes);
    const story = (raw.match(/<ta_zh\b[^>]*>([\s\S]*?)<\/ta_zh>/i)?.[1] || raw.replace(/<(\w+)\b[^>]*>[\s\S]*?<\/\1>/g, '')).trim();
    const ends = /挂断|挂了电话|忙音|通话(?:记录|结束)|结束通话|放下听筒|切断通话/;
    if (ends.test(story.slice(-300).replace(/(?:还没|没有|并未|未)挂断/g, '通话中'))) return [];
    if (!/对着听筒|继续通话|继续对电话那头|接着对电话那头/.test(input)
        && !/通话中|还没挂断|通话还在继续|电话那[头端]|听筒[里中]/.test(story.slice(-120))) return [];
    const listeners = new Set();
    for (const ev of graph.events.values()) {
        if (ev.messageId !== floor || ev.backfill) continue;
        for (const name of ev.userMsgPresent || []) {
            const id = graph.resolveNpcId(name);
            if (graph.npcs.has(id) && !userNames.has(id) && !isNpcArchivedSafe(id)) listeners.add(id);
        }
    }
    return listeners.size === 1 ? [...listeners] : [];
}


export function resolveFollowState(context = getContext(), chatOverride = null) {
    const settings = getSettings();
    if (settings.speakerMode === 'scene') {
        return { activeNpc: '', resolvedNpc: '', isSceneMode: true, presentNpcs: [], mentionedNpcs: [] };
    }
    if (settings.speakerMode === 'manual') {
        const candidate = String(settings.activeSpeaker || '').trim();
        const activeNpc = candidate && !isNpcArchivedSafe(candidate) ? candidate : '';
        return {
            activeNpc,
            resolvedNpc: activeNpc ? graph.resolveNpcId(activeNpc) : '',
            isSceneMode: false,
            presentNpcs: [],
            mentionedNpcs: []
        };
    }

    const rawCardName = String(context?.name2 || context?.characters?.[context.characterId]?.name || '').trim();
    const cardCandidate = rawCardName && !isNpcArchivedSafe(rawCardName) ? rawCardName : '';
    const resolvedCardName = cardCandidate ? graph.resolveNpcId(cardCandidate) : '';

    if (context?.groupId || graph.npcs.size === 0) {
        return { activeNpc: cardCandidate, resolvedNpc: resolvedCardName, isSceneMode: false, presentNpcs: [], mentionedNpcs: [] };
    }

    const rawChat = Array.isArray(context?.chat) ? context.chat : [];
    const scanChat = Array.isArray(chatOverride) && chatOverride.length > 0 ? chatOverride : rawChat;
    const userNames = collectUserNames(context, rawChat, scanChat);

    const maxFloor = rawChat.length > 0
        ? rawChat.length - 1
        : Math.max(-1, ...graph.messagePresence.keys());
    let latestPresenceFloor = -1;
    const presentNpcs = [];
    for (let f = maxFloor; f >= 0; f--) {
        const pres = graph.messagePresence.get(f);
        if (pres?.size > 0) {
            latestPresenceFloor = f;
            const seen = new Set();
            for (const p of pres) {
                const resolved = graph.resolveNpcId(p);
                if (!resolved || seen.has(resolved) || userNames.has(resolved) || userNames.has(p)) continue;
                if (isNpcArchivedSafe(resolved) || !graph.npcs.has(resolved)) continue;
                seen.add(resolved);
                presentNpcs.push(resolved);
            }
            break;
        }
    }

    const tail = scanChat.findLast(m => m && !m.is_system);
    const latest = tail?.is_user ? tail : rawChat.findLast(m => m && !m.is_system);
    const input = latest?.is_user ? pickNonBlankMessageText(latest.extra?.transam_history_window?.original, latest.mes).trim() : '';
    const action = input ? followAction(input, userNames) : null;
    const select = (targetNpcs, mentionedNpcs = []) => {
        const activeNpc = targetNpcs.length === 1 ? targetNpcs[0] : '';
        return { activeNpc, resolvedNpc: activeNpc, isSceneMode: !activeNpc, targetNpcs, presentNpcs, mentionedNpcs, userNames };
    };
    if (action) return select(action, action);
    if (latestPresenceFloor >= 0 && !presentNpcs.length
        && [...graph.messagePresence.get(latestPresenceFloor)].every(p => userNames.has(p) || userNames.has(graph.resolveNpcId(p)))) {
        const lastAssistant = rawChat.findLastIndex(m => m && !m.is_system && !m.is_user);
        return select(lastAssistant === latestPresenceFloor
            ? continuingListener(rawChat[lastAssistant], input, latestPresenceFloor, userNames) : []);
    }

    if (!resolvedCardName || !graph.npcs.has(resolvedCardName)) {
        return { activeNpc: cardCandidate, resolvedNpc: resolvedCardName, isSceneMode: true, presentNpcs: [], mentionedNpcs: [], userNames };
    }

    let cardEverPresent = false;
    for (const pres of graph.messagePresence.values()) {
        if (pres?.has(resolvedCardName)) {
            cardEverPresent = true;
            break;
        }
    }
    const cardSpokeInChat = rawChat.some(
        m => m && !m.is_user && !m.is_system && m.name && graph.resolveNpcId(String(m.name).trim()) === resolvedCardName
    );
    if (!cardEverPresent && !cardSpokeInChat) {
        return { activeNpc: cardCandidate, resolvedNpc: resolvedCardName, isSceneMode: false, presentNpcs: [], mentionedNpcs: [], userNames };
    }

    if (!presentNpcs.length) {
        return { activeNpc: cardCandidate, resolvedNpc: resolvedCardName, isSceneMode: false, presentNpcs, mentionedNpcs: [], userNames };
    }
    return select(presentNpcs);
}

function resolveActiveNpc(chatOverride = null) {
    return resolveFollowState(getContext(), chatOverride).activeNpc;
}

/* ---------------------------- 拦截器 ------------------------------ */
function narrativeText(message) {
    const text = message?.mes;
    if (typeof text !== 'string' || message.is_user || message.is_system) return text;
    return text.replace(NARRATIVE_STRIP_RE, '');
}

function isKnownAbsent(npc, floor) {
    const resolved = graph.resolveNpcId(npc);
    const present = graph.messagePresence.get(floor);
    return present?.size > 0 && !present.has(resolved);
}

function buildCleanQuery(chat, floors, npc, isSceneMode = false, storyFilter = null) {
    const lines = [];
    const filter = storyFilter || currentStoryFilter();
    for (let i = chat.length - 1; i >= 0 && lines.length < 2; i--) {
        if (chat[i]?.is_system || chat[i]?.extra?.[OOC_FLOOR_META_KEY] === true) continue;
        if (!isSceneMode && npc && isKnownAbsent(npc, floors[i])) continue;
        const resolved = extractQueryFloorText(chat[i], filter);
        const cleaned = resolved.text;
        if (cleaned) lines.unshift(cleaned);
    }
    const joined = lines.join('\n');
    return joined.length > 1500 ? joined.slice(-1500) : joined;
}

const STRUCTURED_STATUS_PANEL_RE = /<(?:magazine_status|status|hud|panel|location_bar|char_status)\b[^>]*>[\s\S]*?<\/(?:magazine_status|status|hud|panel|location_bar|char_status)>/gi;

export function buildStructuredQuery(chat, floors, npc, isSceneMode = false, storyFilter = null) {
    const filter = storyFilter || currentStoryFilter();
    let userQuery = '';
    let contextQuery = '';
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_system || m.extra?.[OOC_FLOOR_META_KEY] === true) continue;
        const floor = Array.isArray(floors) ? floors[i] : i;
        if (!isSceneMode && npc && isKnownAbsent(npc, floor)) continue;
        if (m.is_user && !userQuery) {
            const resolved = extractQueryFloorText(m, filter);
            const cleaned = String(resolved?.text || '').replace(/^[\s\r\n]+/, '').trim();
            if (cleaned) {
                userQuery = cleaned.length > 600 ? cleaned.slice(-600) : cleaned;
            }
        } else if (!m.is_user && !contextQuery) {
            const resolved = extractQueryFloorText(m, filter);
            const stripped = String(resolved?.text || '').replace(STRUCTURED_STATUS_PANEL_RE, '').trim();
            if (stripped) {
                contextQuery = stripped.length > 400 ? stripped.slice(-400) : stripped;
            }
        }
        if (userQuery && contextQuery) break;
    }
    const combinedText = [contextQuery, userQuery].filter(Boolean).join('\n');
    return { userQuery, contextQuery, combinedText };
}

export function computeVisibleFullFloors(chat, precomputedFloors, rawChat, cutoff, resolvedNpc, isSceneMode, settings, targetGraph = graph) {
    const visibleFullFloors = new Set();
    if (!Array.isArray(chat) || chat.length === 0) return visibleFullFloors;
    const resolvedTargetNpc = resolvedNpc && targetGraph?.resolveNpcId ? targetGraph.resolveNpcId(resolvedNpc) : resolvedNpc;
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m) continue;
        const floorIdx = Array.isArray(precomputedFloors) ? precomputedFloors[i] : i;
        if (floorIdx == null || floorIdx < 0) continue;
        if (i < cutoff && targetGraph?.isCoveredFloor?.(floorIdx, m, rawChat)) continue;
        if (m.is_system || rawChat?.[floorIdx]?.is_system) continue;
        if (!isSceneMode && settings?.maskAbsentHistory && resolvedTargetNpc) {
            const absent = typeof targetGraph?.isKnownAbsent === 'function'
                ? targetGraph.isKnownAbsent(resolvedTargetNpc, floorIdx)
                : (() => {
                    const present = targetGraph?.messagePresence?.get(floorIdx);
                    return Boolean(present?.size > 0 && !present.has(resolvedTargetNpc));
                })();
            if (absent) continue;
        }
        const isCompressedSummaryFloor = Boolean(
            (m.extra?.transam_history_window?.compact && m.mes === m.extra.transam_history_window.compact) ||
            (!m.is_user && /<(?:ta|tw)_record\b/i.test(m.mes || '') && !extractAssistantStoryText(m.mes || '').text.trim())
        );
        if (isCompressedSummaryFloor) continue;
        visibleFullFloors.add(floorIdx);
    }
    return visibleFullFloors;
}

export function pruneUncoveredOverflowFloors(chat, precomputedFloors, rawChat, cutoff, targetGraph, maxUncoveredOldFloors = 24) {
    const limit = Number.isFinite(Number(maxUncoveredOldFloors)) ? Math.max(0, Math.floor(Number(maxUncoveredOldFloors))) : 24;
    if (!Array.isArray(chat) || chat.length === 0 || !Number.isFinite(cutoff) || cutoff <= 0 || limit <= 0) {
        return { prunedCount: 0, uncoveredTotal: 0 };
    }
    const scanEnd = Math.min(Math.floor(cutoff), chat.length);
    const uncoveredIndices = [];
    for (let i = 0; i < scanEnd; i++) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        const floorIdx = Array.isArray(precomputedFloors) ? precomputedFloors[i] : i;
        if (targetGraph?.isCoveredFloor?.(floorIdx, m, rawChat)) continue;
        uncoveredIndices.push(i);
    }
    const uncoveredTotal = uncoveredIndices.length;
    if (uncoveredTotal <= limit) {
        return { prunedCount: 0, uncoveredTotal };
    }
    const excessCount = uncoveredTotal - limit;
    for (let k = excessCount - 1; k >= 0; k--) {
        chat.splice(uncoveredIndices[k], 1);
    }
    return { prunedCount: excessCount, uncoveredTotal };
}

export function buildConsolidateTaskPrompt(group, { maxTotalChars = 2400, maxFactChars = 180 } = {}) {
    const facts = Array.isArray(group?.facts) ? group.facts : [];
    if (facts.length === 0) return '';
    const budget = Math.max(80, Math.floor(Number(maxTotalChars) || 2400));
    const factCap = Math.max(20, Math.floor(Number(maxFactChars) || 180));
    const knowersStr = Array.isArray(group?.knowers) ? group.knowers.join('、') : '';
    const timeRangeStr = group?.timeRangeLabel || '';
    const header = `<ta_consolidate_task>\n[可选记忆整理] 以下已离开近期窗口的同场景同知情组事实可合并为 1 条 120~180 字大事件总览（请保留时间、地点、核心起因与结果；若含双方约定的专属称呼、爱称或称谓规矩，必须原词保留具体称呼与使用场合，严禁概括抹除；不要包含任何 ⭐ 核心记忆）。如本回合方便，请在 <ta_graph_delta> JSON 中额外附带：\n"consolidations": [{ "childIds": [...], "summary": "...", "timeRange": "...", "location": "..." }]\n待整理事实（知情者：${knowersStr} | 建议范围：${timeRangeStr}）：\n`;
    const footer = `\n</ta_consolidate_task>`;

    const lines = [];
    let currentLen = header.length + footer.length;
    for (let i = 0; i < facts.length; i++) {
        const f = facts[i] || {};
        const cleanBody = String(f.content || '').replace(/\s+/g, ' ').trim();
        const clippedBody = cleanBody.length > factCap
            ? `${cleanBody.slice(0, Math.max(1, factCap - 1))}…`
            : cleanBody;
        let line = `- id=${f.shortId || f.id} [第${f.messageId}楼]: ${clippedBody}`;
        const sep = lines.length > 0 ? 1 : 0;
        if (currentLen + sep + line.length > budget) {
            if (lines.length < 2) {
                const avail = budget - currentLen - sep;
                if (avail > 1) {
                    line = `${line.slice(0, avail - 1)}…`;
                } else if (avail === 1) {
                    line = '…';
                } else {
                    break;
                }
            } else {
                break;
            }
        }
        lines.push(line);
        currentLen += sep + line.length;
    }

    let out = `${header}${lines.join('\n')}${footer}`;
    if (out.length > budget) {
        const openTag = '<ta_consolidate_task>\n';
        const closeTag = '\n</ta_consolidate_task>';
        const innerBudget = Math.max(0, budget - openTag.length - closeTag.length);
        const body = `${header.slice(openTag.length)}${lines.join('\n')}`.slice(0, innerBudget);
        out = `${openTag}${body}${closeTag}`;
    }
    return out;
}

function resolveSceneNpcs(rawChat, followState = null) {
    if (Array.isArray(followState?.targetNpcs)) return followState.targetNpcs.slice(0, 4);
    const picked = new Set();
    const userNames = followState?.userNames instanceof Set
        ? followState.userNames
        : collectUserNames(getContext(), rawChat);
    const seedList = [
        ...(Array.isArray(followState?.presentNpcs) ? followState.presentNpcs : []),
        ...(Array.isArray(followState?.mentionedNpcs) ? followState.mentionedNpcs : [])
    ];
    for (const id of seedList) {
        const resolved = graph.resolveNpcId(id);
        if (!resolved || userNames.has(resolved) || isNpcArchivedSafe(resolved)) continue;
        picked.add(resolved);
        if (picked.size >= 4) break;
    }
    for (let i = rawChat.length - 1; i >= 0 && picked.size < 4; i--) {
        const pres = graph.messagePresence.get(i);
        if (pres?.size) {
            for (const p of pres) {
                const resolved = graph.resolveNpcId(p);
                if (!resolved || userNames.has(resolved) || userNames.has(p) || isNpcArchivedSafe(resolved)) continue;
                picked.add(resolved);
                if (picked.size >= 4) break;
            }
        }
    }
    if (!picked.size) {
        for (const id of graph.npcs.keys()) {
            if (userNames.has(id) || isNpcArchivedSafe(id)) continue;
            picked.add(id);
            if (picked.size >= 4) break;
        }
    }
    return [...picked];
}

globalThis.epistemicGraphInterceptor = async function (chat, contextSize, abort, type) {
    clearGenerationPrompts();
    const myEpoch = ++generationEpoch;
    const s = getSettings();
    if (!s.enabled || !ASSISTANT_GENERATION_TYPES.has(type) || !Array.isArray(chat) || chat.length === 0) return;

    await waitForWriteQueue(2500);
    if (myEpoch !== generationEpoch) return;

    const initialChatId = getContext()?.chatId;
    if (!initialChatId) return;
    if (activeGraphChatId !== initialChatId) {
        const synced = await ensureChatGraphSynced(initialChatId);
        if (!synced || myEpoch !== generationEpoch) return;
    }

    const context = getContext();
    const startChatId = context?.chatId;
    if (!startChatId || startChatId !== initialChatId || activeGraphChatId !== startChatId) return;

    const rawChat = Array.isArray(context.chat) ? context.chat : [];
    const precomputedFloors = graph.sourceFloors(chat, rawChat);

    const followState = resolveFollowState(context, chat);
    const { activeNpc, resolvedNpc, isSceneMode } = followState;
    if (!isSceneMode && !activeNpc) return;

    if (event_types.CHAT_COMPLETION_SETTINGS_READY) {
        eventSource.makeLast?.(event_types.CHAT_COMPLETION_SETTINGS_READY, filterOutgoingArchive);
    }

    const totalMessages = chat.length;
    const lastRealIdx = rawChat.findLastIndex(m => !m?.is_system);
    const tailIsAssistant = lastRealIdx >= 0 && !rawChat[lastRealIdx]?.is_user;
    const isRewriteTurn = (type === 'swipe' || type === 'regenerate') && tailIsAssistant;
    const targetFloor = isRewriteTurn
        ? lastRealIdx
        : (rawChat.length || totalMessages);
    const retrievalMsgId = type === 'continue' ? targetFloor : Math.max(0, targetFloor - 1);

    const recentWindow = Math.max(4, Number(s.recentWindowSize) || 16);
    const rawCutoff = Math.max(0, totalMessages - recentWindow);
    const cutoff = s.steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
    const isolationMode = s.isolationMode === 'strict' ? 'strict' : 'cache_friendly';

    const queryText = buildCleanQuery(chat, precomputedFloors, resolvedNpc, isSceneMode, currentStoryFilter(s));
    const querySpec = buildStructuredQuery(chat, precomputedFloors, resolvedNpc, isSceneMode, currentStoryFilter(s));
    const visibleFullFloors = computeVisibleFullFloors(chat, precomputedFloors, rawChat, cutoff, resolvedNpc, isSceneMode, s, graph);
    const topK = Number(s.topK) || 8;
    const maxPromptChars = Number(s.maxPromptChars) || 3200;

    const isOocReview = isTransAmOocReviewActive(context);
    if (isOocReview) {
        activeOocGenerationChats.add(startChatId);
        const lastUserIdx = rawChat.findLastIndex(m => m && m.is_user && !m.is_system);
        const targetUserMsg = lastUserIdx >= 0
            ? rawChat[lastUserIdx]
            : (chat[chat.length - 1]?.is_user ? chat[chat.length - 1] : null);
        if (targetUserMsg && targetUserMsg.extra?.[OOC_FLOOR_META_KEY] !== true) {
            targetUserMsg.extra = { ...(targetUserMsg.extra || {}), [OOC_FLOOR_META_KEY]: true };
            Promise.resolve(context.saveChat?.()).catch(() => {});
        }
    }

    const protagonistIdentity = resolveProtagonistIdentity(context, rawChat);
    let scenePrompt = '';
    let activeFacts = [];
    let historicalFacts = [];

    if (isSceneMode) {
        const sceneNpcs = resolveSceneNpcs(rawChat, followState);
        if (sceneNpcs.length) scenePrompt = await graph.buildSceneEpistemicPrompt(sceneNpcs, retrievalMsgId, queryText, {
            topK,
            maxPromptChars,
            visibleFullFloors,
            querySpec,
            userName: context?.name1 || '',
            userNames: [...protagonistIdentity.userNames]
        });
    } else {
        const res = await graph.retrieveContextForNpc({
            npcId: resolvedNpc,
            queryText,
            querySpec,
            currentMsgId: retrievalMsgId,
            topK,
            visibleFullFloors
        });
        activeFacts = res.activeFacts;
        historicalFacts = res.historicalFacts;
    }

    // Retrieval is asynchronous; never apply a result after the user switched chats or speakers.
    if (myEpoch !== generationEpoch || !getSettings().enabled || getContext()?.chatId !== startChatId || activeGraphChatId !== startChatId) return;
    if (!isSceneMode && resolveActiveNpc(chat) !== activeNpc) return;

    // Strip graph markup from outbound generation copy only after async checks pass.
    for (let i = 0; i < chat.length; i++) {
        const mes = narrativeText(chat[i]);
        if (mes !== chat[i]?.mes) chat[i] = { ...chat[i], mes };
    }

    if (!isSceneMode) {
        graph.restrictSceneDetails(chat, resolvedNpc, {
            originalChat: rawChat,
            floors: precomputedFloors,
            recentWindowSize: recentWindow,
            isolationMode,
            steppedWindow: Boolean(s.steppedWindow),
            windowStart: cutoff
        });
        if (s.maskAbsentHistory) {
            for (let i = 0; i < chat.length; i++) {
                if (i === chat.length - 1 && chat[i]?.is_user) continue;
                if (isolationMode === 'cache_friendly' && i >= cutoff) continue;
                const floor = precomputedFloors[i];
                const present = graph.effectivePresenceForFloor(floor, chat, precomputedFloors, i);
                if (present?.size && !present.has(resolvedNpc)) {
                    chat[i] = { ...chat[i], mes: `[第${floor}楼历史隔离：该事件发生时 ${resolvedNpc} 不在场，无现场记忆]` };
                }
            }
        }
        const shouldInjectPerspective = s.speakerMode === 'manual' || Boolean(context.groupId) || graph.npcs.has(resolvedNpc);
        if (shouldInjectPerspective) {
            setExtensionPrompt(PERSPECTIVE_TAG, graph.perspectiveFor(resolvedNpc), extension_prompt_types.IN_CHAT, 1);
        }
    }

    if (type !== 'continue') {
        if (isOocReview) {
            graph._lastPromptedConsolidationKey = null;
            setExtensionPrompt(BUILD_PROMPT_TAG, buildOocRetconProtocolPrompt(), extension_prompt_types.IN_CHAT, 1);
        } else {
            const useSceneTurnTag = isSceneMode || !graph.npcs.has(resolvedNpc) || looksLikeCardTitleLabel(activeNpc);
        const turnTag = useSceneTurnTag ? 'scene' : Array.from(resolvedNpc || activeNpc, char => /[A-Za-z0-9_-]/.test(char) ? char : `u${char.codePointAt(0).toString(16)}`).join('_');
        const anchor = graph.ensureBaselineTimeAnchor(rawChat);
        let effectiveCurrentLabel = anchor.currentLabel;
        let effectiveCurrentFloor = anchor.currentFloor;
        if (isRewriteTurn) {
            let latestEv = null;
            for (const ev of graph.events.values()) {
                if (ev.messageId <= retrievalMsgId && typeof ev.timestamp === 'string' && ev.timestamp.trim()) {
                    if (!latestEv || ev.messageId >= latestEv.messageId) {
                        latestEv = ev;
                    }
                }
            }
            if (latestEv) {
                effectiveCurrentLabel = latestEv.timestamp.trim();
                effectiveCurrentFloor = latestEv.messageId;
            } else {
                effectiveCurrentLabel = anchor.baseLabel;
                effectiveCurrentFloor = 0;
            }
        }
        const timelineConstraint = `[当前剧情时间基准] 起始锚点：${anchor.baseLabel} | 最新已知时间：${effectiveCurrentLabel}（第${effectiveCurrentFloor}楼）。请延续该时间线在 storyTime 中写出本回合事件发生的具体时间。`;
        const extraConstraints = [
            `- Prefix every fact ID with this assistant turn's stable identifier: turn_${targetFloor}_${turnTag}; add a per-turn sequence number. Use actual in-story character names as npcId/present (never a card pack/title label). Reuse the same stable NPC name already present in this graph; do not create alternate names for the same person.`
        ];
        if (activeNpc && !context.groupId && s.speakerMode === 'follow' && looksLikeCardTitleLabel(activeNpc)) {
            extraConstraints.push(`- Note: "${activeNpc}" is a card/edition title, NOT a character name. NEVER output "${activeNpc}" in "present", "userPresent", or "grants[].npcId"; always use each character's actual in-story name.`);
        }
        const activeNpcNames = [...graph.npcs.keys()].filter(id => !isNpcArchivedSafe(id));
        if (activeNpcNames.length > 0) {
            extraConstraints.push('- Do not generate or inject a cast/roster list. Only name characters who are actually present in this turn; archived/background characters must stay out unless the scene explicitly brings them back.');
        }
        extraConstraints.push(
            `- Grant each fact only to named characters who directly experienced it or learned it through an explicit in-story source. A card or world name is not itself evidence that everyone knows its contents.`,
            `- Keep fact visibility scoped to each NPC's actual knowledge; do not grant world-level facts to all characters by default.`
        );
        let consolidateTagBlock = '';
        if (s.inlineConsolidateEnabled !== false && typeof graph.findPendingConsolidationGroups === 'function') {
            const pendingGroups = graph.findPendingConsolidationGroups({
                visibleFullFloors: visibleFullFloors instanceof Set && visibleFullFloors.size > 0 ? visibleFullFloors : null,
                currentMsgId: retrievalMsgId
            });
            const targets = followState.targetNpcs;
            const eligible = targets ? pendingGroups.filter(g => targets.length && targets.every(id => g.knowers.includes(id))) : pendingGroups;
            if (eligible.length > 0) {
                const firstGroup = eligible[0];
                graph._lastPromptedConsolidationKey = firstGroup.key;
                const builtBlock = buildConsolidateTaskPrompt(firstGroup);
                consolidateTagBlock = builtBlock ? `\n\n${builtBlock}` : '';
            } else {
                graph._lastPromptedConsolidationKey = null;
            }
        } else {
            graph._lastPromptedConsolidationKey = null;
        }
        const protagonistProfile = resolveProtagonistProfile(context, rawChat);
        const statusHintBlock = s?.statusBarEnabled !== false
            ? buildStatusAndRelationsHintBlock(graph, context, rawChat, followState?.presentNpcs || getSceneParticipation(rawChat)?.present, 600, isRewriteTurn ? retrievalMsgId : Infinity)
            : '';
        const statusHintSuffix = statusHintBlock ? `\n\n${statusHintBlock}` : '';
        setExtensionPrompt(BUILD_PROMPT_TAG, `${buildGraphRulesText(s, protagonistProfile)}\n\n${timelineConstraint}\n\nAdditional constraints:\n${extraConstraints.join('\n')}${statusHintSuffix}${consolidateTagBlock}`, extension_prompt_types.IN_CHAT, 1);
        }
    }

    if (isSceneMode) {
        if (scenePrompt) {
            setExtensionPrompt(PROMPT_TAG, scenePrompt, extension_prompt_types.IN_CHAT, 1);
        }
    } else if (!activeFacts.length && !historicalFacts.length) {
        log(`拦截器：${resolvedNpc} 无可召回的图谱记忆`);
    } else {
        const prompt = graph.buildEpistemicPrompt({
            npcId: resolvedNpc,
            activeFacts,
            historicalFacts,
            maxPromptChars,
            currentMsgId: retrievalMsgId,
            userName: protagonistIdentity.protagonistName || context?.name1 || '',
            userNames: [...protagonistIdentity.userNames]
        });
        setExtensionPrompt(PROMPT_TAG, prompt, extension_prompt_types.IN_CHAT, 1);
        if (s.debugLog) {
            console.log(MODULE, `注入 | 角色=${resolvedNpc} | 召回=${activeFacts.length} | 楼层=${totalMessages} | 裁剪=${cutoff}\n` + prompt);
        }
    }

    if (s.autoHideCoveredFloors && Array.isArray(rawChat) && context?.chatId === activeGraphChatId) {
        const targets = computeSteppedHideTargets(rawChat, graph, {
            recentWindow: s.recentWindowSize,
            steppedWindow: Boolean(s.steppedWindow),
            stepSize: 6
        });
        const applied = applyGhostHideToFloors(rawChat, targets, { updateDom: setDomMessageGhost });
        if (applied.length && typeof context.saveChat === 'function') {
            Promise.resolve(context.saveChat()).catch(err => log('拦截器异步保存小幽灵失败:', err));
        }
    }

    if (cutoff > 0) {
        const remainingFloors = Array.isArray(precomputedFloors) ? [...precomputedFloors] : [];
        let nextCutoff = Math.min(cutoff, chat.length);
        for (let i = nextCutoff - 1; i >= 0; i--) {
            if (graph.isCoveredFloor(remainingFloors[i], chat[i], rawChat)) {
                chat.splice(i, 1);
                if (remainingFloors.length > i) remainingFloors.splice(i, 1);
                nextCutoff--;
            }
        }
        const maxUncovered = normalizeMaxUncoveredOldFloors(s.maxUncoveredOldFloors);
        const shouldRunOverflowGuard = totalMessages >= 200;
        const overflowRes = shouldRunOverflowGuard
            ? pruneUncoveredOverflowFloors(chat, remainingFloors, rawChat, nextCutoff, graph, maxUncovered)
            : { prunedCount: 0, uncoveredTotal: 0 };
        if (overflowRes.prunedCount > 0) {
            lastOverflowGuardInfo = {
                prunedCount: overflowRes.prunedCount,
                uncoveredTotal: overflowRes.uncoveredTotal,
                maxUncoveredOldFloors: maxUncovered,
                timestamp: Date.now()
            };
            const guardMsg = `🛡️ 防爆保护：已临时截断 ${overflowRes.prunedCount} 楼超远未入库旧楼（未改动原聊天），建议打开记忆中心一键补缺`;
            log(guardMsg);
            console.warn(MODULE, guardMsg);
        } else {
            lastOverflowGuardInfo = null;
        }
    } else {
        lastOverflowGuardInfo = null;
    }
};

async function filterOutgoingArchive(data) {
    const ctx = getContext();
    const s = getSettings();
    const followState = resolveFollowState(ctx);
    if (s.enabled && activeGraphChatId && activeGraphChatId === ctx?.chatId && (followState.activeNpc || followState.isSceneMode)) {
        await filterConvertedArchive(data, ctx, graph, { hideUnresolvedLedger: Boolean(s.hideUnresolvedLedger) });
    }
}

async function startBackfill(mode = 'gap', options = {}) {
    if (backfillJob) {
        toast('当前正在执行记忆提取或向量任务，请稍候', 'info');
        return;
    }
    const initialChatId = getContext()?.chatId;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const job = backfillJob = { stop: false, chatId: initialChatId || '', controller };
    let completed = 0;
    let setProgress = text => {
        if (backfillJob === job) setMemoryProgress(text);
    };
    try {
        if (initialChatId && activeGraphChatId !== initialChatId) {
            await ensureChatGraphSynced(initialChatId);
        }
        if (job.stop) return;
        const ctx = getContext(), chatId = ctx?.chatId;
        if (!ctx || !chatId || chatId !== activeGraphChatId || !Array.isArray(ctx.chat)) {
            setMemoryProgress('回填暂停：当前环境不支持回填或尚未载入聊天');
            toast('当前环境不支持回填或尚未载入聊天', 'warning'); return;
        }
        job.chatId = chatId;
        const bookName = summaryBook(ctx);
        const onlyBook = mode === 'book';
        const s = getSettings();
        s.backfillMode = onlyBook ? 'book' : 'gap';
        const parseFloorOpt = v => {
            if (v === '' || v === null || v === undefined) return null;
            const n = Number(v);
            return Number.isFinite(n) && n >= 0 ? Math.max(0, Math.floor(n)) : null;
        };
        const effSkipUser = typeof options?.skipUserFloors === 'boolean'
            ? options.skipUserFloors
            : Boolean(s.backfillSkipUserFloors);
        let effFloorStart = parseFloorOpt(options?.floorStart);
        let effFloorEnd = parseFloorOpt(options?.floorEnd);
        if (effFloorStart !== null && effFloorEnd !== null && effFloorStart > effFloorEnd) {
            [effFloorStart, effFloorEnd] = [effFloorEnd, effFloorStart];
        }
        const isFilteredBackfill = Boolean(effSkipUser || effFloorStart !== null || effFloorEnd !== null);
        jQuery('#eg_backfill_mode').val(s.backfillMode);
        persistSettings();
        mergeRequest++;
        npcMergePreview = null;
        setMemoryProgress('正在核对当前聊天的来源');
        setProgress = text => {
            if (backfillJob === job && getContext()?.chatId === chatId) setMemoryProgress(text);
        };
        const active = () => !job.stop && backfillJob === job && activeGraphChatId === chatId && getContext()?.chatId === chatId;
    const abortErr = () => Object.assign(new Error('已停止生成'), { name: 'AbortError' });
    let lastTailReserve = onlyBook ? 0 : (s.recentWindowSize !== undefined ? Number(s.recentWindowSize) : 16);
    async function readSources() {
        const live = getContext();
        if (job.stop) throw abortErr();
        if (!active() || summaryBook(live) !== bookName) throw Error('聊天或总结书已切换');
        const book = bookName ? await live.loadWorldInfo(bookName) : null;
        if (job.stop) throw abortErr();
        if (bookName && !book) {
            lastMissingSummaryBookName = bookName;
            updateStatus();
            throw Error('无法读取当前聊天的总结书，请导入并绑定原总结世界书后重试；若已主动删除旧大总结世界书，请在「提取与整理」点击「🔓 解绑已删除的总结书」保留旧记忆并恢复按楼层补缺');
        }
        if (!active() || summaryBook(getContext()) !== bookName) throw Error('聊天或总结书已切换');
        const s = getSettings();
        const tailReserve = onlyBook ? 0 : (s.recentWindowSize !== undefined ? Number(s.recentWindowSize) : 16);
        lastTailReserve = tailReserve;
        const storyFilter = currentStoryFilter(s);
        const diagnostics = {};
        const planned = isFilteredBackfill
            ? planSources(getContext(), bookName, book, onlyBook, {
                tailReserve,
                storyFilter,
                diagnostics,
                skipUserFloors: effSkipUser,
                floorStart: effFloorStart,
                floorEnd: effFloorEnd
            })
            : planSources(getContext(), bookName, book, onlyBook, { tailReserve, storyFilter, diagnostics });
        const savedBookEvents = [...graph.events.values()].filter(event => event.backfill?.book);
        let regroup = false;
        if (savedBookEvents.length) {
            const bookSources = planned.filter(source => source.book);
            const byKey = new Map(bookSources.map(source => [source.key, source]));
            const covered = new Map(bookSources.flatMap(source => source.refs));
            for (const event of savedBookEvents) {
                const { book: originalBook, refs } = event.backfill;
                const current = byKey.get(event.id);
                if (current && originalBook === bookName && (refs?.length
                    ? JSON.stringify(refs) === JSON.stringify(current.refs)
                    : current.stamp === event.backfill.stamp)) continue;
                if (originalBook === bookName && refs?.length &&
                    refs.every(([floor, stamp]) => covered.has(floor) && covered.get(floor) === stamp)) {
                    if (!current || JSON.stringify(refs) !== JSON.stringify(current.refs)) regroup = true;
                    continue;
                }
                const bookLabel = typeof originalBook === 'string' ? '《' + originalBook + '》' : '';
                throw Error('无法核对已有总结记忆的来源，已保留旧记忆。请导入并绑定原总结世界书' + bookLabel + '，确认总结条目与楼层仍匹配后重试；若已主动删除该世界书，请在「提取与整理」点击「🔓 解绑已删除的总结书（保留旧记忆并恢复补缺）」后再重试');
            }
        }
        lastBackfillDiagnostics = diagnostics;
        return { sources: planned, regroup };
    }
    let lastHeadKey = '';
    let stagnantHeadCount = 0;
    const skippedKeys = new Set();
    const replacementItems = new Map();
    let replacementPlan;
    const bookSignature = sources => JSON.stringify(sources.filter(s => s.book).map(s => [s.key, s.stamp]));
    let skippedRefusedCount = 0;
    let skippedUnusableCount = 0;
    const timeAnchor = graph.ensureBaselineTimeAnchor(getContext()?.chat || []);
    const protagonistProfile = resolveProtagonistProfile(ctx, ctx.chat);
    const backfillExtractionRules = buildBackfillExtractionRules({
        protagonistName: protagonistProfile.name,
        protagonistPersona: protagonistProfile.persona
    });
    const initialApiCfg = getSettings().summaryApi || { mode: 'tavern' };
    const modelInfo = detectProviderModelInfo(initialApiCfg, ctx);
    const budget = resolveBackfillBudget({
        batchTokens: getSettings().backfillBatchTokens,
        model: modelInfo.model,
        maxContext: modelInfo.maxContext
    });
    const baseSysForEstimate = buildBackfillSystemPrompt(backfillExtractionRules, {
        mode: initialApiCfg.mode,
        customSystemPrefix: initialApiCfg.customSystemPrefix
    });
    const overheadTokens = estimateTokens(baseSysForEstimate) +
        estimateTokens(`TIMELINE ANCHOR: baseline="${timeAnchor.baseLabel}", latest="${timeAnchor.currentLabel}"`) + 120;
    let effectiveInputTokens = budget.inputTokens;
    let effectiveMaxCount = budget.maxCount;
    let omitResponseLength = false;
    let rateLimitSeen = false;
    const RATE_LIMIT_BATCH_PACE_MS = 1500;

    const decodeWithKnown = (rawOut, targetBatch) => {
        const liveAnchor = graph.timeAnchor || timeAnchor;
        return decodeBatch(rawOut, targetBatch, {
            fallbackStoryTime: liveAnchor?.currentLabel || liveAnchor?.baseLabel || '',
            hasKnownFact: (npc, id) => {
                const resolvedNpc = graph.resolveNpcId(npc);
                const fact = graph.resolveFactRef(id);
                return Boolean(fact && graph.knowledgeEdges.get(resolvedNpc)?.has(fact.id));
            }
        });
    };
    const isRateLimitError = err => err?.status === 429 || /429|too many requests|rate limit/i.test(`${err?.message || ''} ${err?.rawMessage || ''}`);
    const isContextOverflowError = err => err?.status === 413 || ((err?.status === 400 || !err?.status) && /context length|token limit|too many tokens|exceeds|maximum context/i.test(`${err?.message || ''} ${err?.rawMessage || ''}`));
    const isMaxTokensParamError = err => (err?.status === 400 || !err?.status) && /max_tokens|maxOutputTokens|max_completion_tokens|output token/i.test(`${err?.message || ''} ${err?.rawMessage || ''}`);
    const isOutputTruncationError = err =>
        err?.code === 'TRUNCATED_MAX_TOKENS' ||
        err?.code === 'MAX_TOKENS' ||
        /TRUNCATED_MAX_TOKENS|MAX_TOKENS|达到上限被截断|仅返回思考过程/i.test(`${err?.message || ''} ${err?.rawMessage || ''}`);
    const isRecoverableDecodeError = err => ['MODEL_REFUSAL', 'INVALID_JSON', 'EMPTY_OUTPUT', 'DECODE_VALIDATION'].includes(err?.code);
    const isTransientRetryError = err =>
        err?.code === 'TIMEOUT' ||
        [500, 502, 503, 504].includes(err?.status) ||
        /\b(500|502|503|504)\b|bad gateway|service unavailable|gateway time-?out|failed to fetch|networkerror|econnreset|load failed/i.test(
            `${err?.message || ''} ${err?.rawMessage || ''}`
        );
    const isSplitableGatewayOrTimeoutError = err =>
        err?.code === 'TIMEOUT' ||
        [502, 503, 504].includes(err?.status) ||
        /\b(502|503|504)\b|bad gateway|service unavailable|gateway time-?out|超时/i.test(
            `${err?.message || ''} ${err?.rawMessage || ''}`
        );
    const isSplitableBatchError = err =>
        ['INVALID_JSON', 'EMPTY_OUTPUT', 'DECODE_VALIDATION', 'TRUNCATED_MAX_TOKENS'].includes(err?.code) ||
        isOutputTruncationError(err) ||
        isContextOverflowError(err) ||
        isSplitableGatewayOrTimeoutError(err);
    const isToolCallDiscardError = err =>
        err?.status === 502 ||
        /\b502\b|bad gateway|没有工具调用|无工具调用|no tool[_\s-]?call|tool_choice|tool_calls|function[\s_-]?call|thought[_\s-]?signature|upstream_error|流式传输状态异常/i.test(
            `${err?.message || ''} ${err?.rawMessage || ''}`
        );
    const takeoverSupported = typeof supportsHaroMemoryTakeover === 'function' && supportsHaroMemoryTakeover();
    let forceToolFreeBypass = !takeoverSupported;
    let toolDiscardBlockedNonBypass = false;

    const waitWithAbort = (ms, signal) => new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(abortErr());
            return;
        }
        let timer = null;
        const onAbort = () => {
            if (timer !== null) clearTimeout(timer);
            reject(abortErr());
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
    });

    const runSingleAttempt = async (targetBatch, { escaped = false } = {}) => {
        const apiCfg = getSettings().summaryApi || { mode: 'tavern' };
        const isKernelManagedMode = apiCfg.mode === 'tavern' || apiCfg.mode === 'profile';
        const bypassKernelTool = forceToolFreeBypass && (isKernelManagedMode || takeoverSupported);
        const bypassTransAmFetch = takeoverSupported ? forceToolFreeBypass : (isKernelManagedMode ? forceToolFreeBypass : true);
        const useInternalEscape = Boolean(escaped);
        const baseSys = buildBackfillSystemPrompt(backfillExtractionRules, {
            mode: apiCfg.mode,
            customSystemPrefix: apiCfg.customSystemPrefix
        });
        const attemptSysPrompt = escaped
            ? `${baseSys}\n\nRETRY NOTE: Previous attempt was refused or malformed. Use strictly neutral, concise, non-graphic archival summaries in "content" and shortest clean anchor substrings in "quote". Output ONLY valid JSON.`
            : baseSys;
        const rawPrompt = useInternalEscape
            ? buildEscapedBackfillPrompt(targetBatch, {
                bracketSourceHeader: bypassKernelTool,
                protagonistName: protagonistProfile.name,
                protagonistPersona: protagonistProfile.persona
            })
            : targetBatch.map((s, i) => `${bypassKernelTool ? `[SOURCE ${i}]` : `SOURCE ${i}`}\n${s.text}`).join('\n\n');
        const liveAnchor = graph.timeAnchor || timeAnchor;
        const anchorHeader = `TIMELINE ANCHOR: baseline="${liveAnchor.baseLabel}", latest="${liveAnchor.currentLabel}"`;
        const prompt = `${anchorHeader}\n\n${rawPrompt}`;
        let lastMeta = null;
        const callOnce = async () => {
            lastMeta = null;
            const responseLength = computeBackfillResponseLength({
                budget,
                batchLength: targetBatch.length,
                omitResponseLength,
            });
            return await generateSummary(apiCfg, {
                systemPrompt: attemptSysPrompt,
                prompt,
                ...(responseLength !== undefined ? { responseLength } : {}),
                bypassTransAmFetch,
                op: useInternalEscape ? 'repair' : 'backfill',
                signal: controller?.signal,
                timeoutMs: resolveSummaryTimeoutMs(getSettings()),
                onRpmWait: info => setProgress(formatRpmWaitMessage(info)),
                onMeta: (meta) => { lastMeta = meta; },
            }, ctx);
        };
        let raw;
        try {
            raw = await callOnce();
        } catch (err) {
            if (!omitResponseLength && isMaxTokensParamError(err)) {
                omitResponseLength = true;
                raw = await callOnce();
            } else {
                throw err;
            }
        }
        if (!active()) return { aborted: true, decoded: [] };
        try {
            return { aborted: false, decoded: decodeWithKnown(raw, targetBatch) };
        } catch (decodeErr) {
            console.error(MODULE, '回填模型原始输出:', raw);
            if (decodeErr && typeof decodeErr === 'object') {
                if (lastMeta?.truncated === true) {
                    decodeErr.code = 'TRUNCATED_MAX_TOKENS';
                } else if (!decodeErr.code) {
                    decodeErr.code = 'DECODE_VALIDATION';
                }
            }
            throw decodeErr;
        }
    };

    const runAttemptWithBackoff = async (targetBatch, opts = {}) => {
        let triedNonBypass = false;
        let emptyRetryCount = 0;
        for (let retry = 0; ; retry++) {
            try {
                return await runSingleAttempt(targetBatch, opts);
            } catch (err) {
                if (!active() || err?.name === 'AbortError') throw err;
                const curMode = getSettings().summaryApi?.mode || 'tavern';
                const isKernelMode = curMode === 'tavern' || curMode === 'profile';
                if (!forceToolFreeBypass && detectTransAmKernel() && (isKernelMode || takeoverSupported) && isToolCallDiscardError(err)) {
                    forceToolFreeBypass = true;
                    toolDiscardBlockedNonBypass = true;
                    setProgress('检测到上游因工具调用异常丢弃响应 (502)，已自动切换无工具直连模式重试…');
                    continue;
                }
                if (err?.code === 'TRUNCATED_MAX_TOKENS' && !omitResponseLength) {
                    omitResponseLength = true;
                    setProgress('检测到输出达到上限（思考链可能占满输出额度），已自动解除 max_tokens 限制原批重试…');
                    continue;
                }
                if (err?.code === 'EMPTY_OUTPUT') {
                    if (forceToolFreeBypass && !triedNonBypass && !toolDiscardBlockedNonBypass && detectTransAmKernel() && isKernelMode) {
                        triedNonBypass = true;
                        forceToolFreeBypass = false;
                        setProgress('检测到主接口空返回，已尝试关闭旁路交由 TRANS-AM 内核接管重试…');
                        continue;
                    }
                    if (triedNonBypass && !forceToolFreeBypass) {
                        forceToolFreeBypass = true;
                    }
                    if (emptyRetryCount < 1 && retry < 1) {
                        emptyRetryCount++;
                        const delayMs = 1200;
                        setProgress(`检测到接口空返回，等待 ${Math.max(1, Math.ceil(delayMs / 1000))} 秒后自动重试（第 1/1 次）…`);
                        await waitWithAbort(delayMs, controller?.signal);
                        if (!active()) return { aborted: true, decoded: [] };
                        continue;
                    }
                    throw err;
                }
                if (isRateLimitError(err)) {
                    rateLimitSeen = true;
                    if (retry < 3) {
                        const delayMs = Number.isFinite(err?.retryAfterMs) ? err.retryAfterMs : (2000 * (2 ** retry));
                        setProgress(`触发接口限流 (429)，等待 ${Math.max(1, Math.ceil(delayMs / 1000))} 秒后自动重试（第 ${retry + 1}/3 次）…`);
                        await waitWithAbort(delayMs, controller?.signal);
                        if (!active()) return { aborted: true, decoded: [] };
                        continue;
                    }
                }
                if (isTransientRetryError(err) && retry < 2) {
                    const delayMs = 1500 * (2 ** retry);
                    setProgress(`检测到瞬态网络/超时/网关错误，等待 ${Math.max(1, Math.ceil(delayMs / 1000))} 秒后自动重试（第 ${retry + 1}/2 次）…`);
                    await waitWithAbort(delayMs, controller?.signal);
                    if (!active()) return { aborted: true, decoded: [] };
                    continue;
                }
                throw err;
            }
        }
    };

    while (active()) {
            const { sources, regroup } = await readSources();
            if (regroup || replacementPlan !== undefined) {
                const signature = bookSignature(sources);
                if (replacementPlan !== undefined && (!regroup || replacementPlan !== signature)) throw Error('来源已变化，请重新回填');
                replacementPlan = signature;
            }
            const eligibleSources = sources.filter(s => !skippedKeys.has(s.key) &&
                (!regroup || (s.book && !replacementItems.has(s.key))));
            const rawChat = getContext()?.chat;
            const batch = nextBatch(eligibleSources, graph, {
                maxTokens: effectiveInputTokens,
                overheadTokens,
                perSourceOverheadTokens: 32,
                maxCount: effectiveMaxCount,
                rawChat
            });
            const keys = new Set(sources.map(s => s.key));
            const obsolete = isFilteredBackfill
                ? []
                : [...graph.events.values()].filter(e => e.backfill && !keys.has(e.id) && (!onlyBook || e.backfill.book)).map(e => e.id);
            if (!batch.length && !obsolete.length && !replacementItems.size) {
                if (!sources.length && completed === 0) {
                    if (onlyBook) {
                        setProgress(bookName ? '没有可核对来源的总结条目，可选择世界书优先补缺' : '当前聊天没有绑定大总结世界书，可选择世界书优先补缺');
                    } else {
                        setProgress(formatEmptySmartBackfillMessage({ tailReserve: lastTailReserve, diagnostics: lastBackfillDiagnostics }));
                    }
                    if (!job.stop && active() && getSettings().autoHideCoveredFloors) {
                        await syncGhostHiddenFloors(getContext());
                    }
                    return;
                }
                if (sources.length > 0 && completed === 0 && skippedKeys.size === 0 && skippedRefusedCount === 0 && skippedUnusableCount === 0) {
                    setProgress(`回填完成；当前可提取的 ${sources.length} 个来源均已由实时建图或历史提取覆盖，无需重复发送给 AI`);
                    if (!job.stop && active() && getSettings().autoHideCoveredFloors) {
                        await syncGhostHiddenFloors(getContext());
                    }
                    return;
                }
                break;
            }
            let decoded = [];
            if (batch.length) {
                if (rateLimitSeen) {
                    setProgress(`已启用限流温和节流，等待 ${Math.max(1, Math.ceil(RATE_LIMIT_BATCH_PACE_MS / 1000))} 秒后继续下一批…`);
                    await waitWithAbort(RATE_LIMIT_BATCH_PACE_MS, controller?.signal);
                    if (!active()) break;
                }
                const savedCount = sources.filter(s => {
                    const receipt = graph.events.get(s.key)?.backfill;
                    return receipt?.stamp === s.stamp && receipt.usable !== false;
                }).length;
                const skipSummary = formatBackfillSkipSummary(lastBackfillDiagnostics);
                const liveSkipParts = [];
                if (skippedUnusableCount > 0) liveSkipParts.push(`已跳过 ${skippedUnusableCount} 条未通过校验的来源`);
                if (skipSummary) liveSkipParts.push(skipSummary);
                const skipSuffix = liveSkipParts.length ? ` · 已跳过: ${liveSkipParts.join('，')}` : '';
                const batchTokensEst = estimateBatchTokens(batch, { overheadTokens, perSourceOverheadTokens: 32 });
                setProgress(`提取中：已保存 ${savedCount}/${sources.length} 个来源；本批 ${batch.length} 条，约 ${batchTokensEst.toLocaleString('en-US')} tokens…${skipSuffix}`);
                let activeBatch = batch;
                let attemptRes = null;
                let lastErr = null;
                let didCapacitySplit = false;
                while (active()) {
                    try {
                        attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: false });
                        lastErr = null;
                        break;
                    } catch (err) {
                        lastErr = err;
                        if (!active() || err?.name === 'AbortError') throw err;
                        if (activeBatch.length > 1 && (isSplitableBatchError(err) || err?.code === 'MODEL_REFUSAL')) {
                            if (isSplitableBatchError(err)) didCapacitySplit = true;
                            activeBatch = activeBatch.slice(0, Math.ceil(activeBatch.length / 2));
                            const reasonLabel = err?.code === 'MODEL_REFUSAL'
                                ? '内容拒答'
                                : (err?.code === 'EMPTY_OUTPUT' ? '空返回/无文本生成' : '截断/超限或格式异常');
                            setProgress(`检测到${reasonLabel}，本批二分拆分为 ${activeBatch.length} 条继续…`);
                            continue;
                        }
                        if (activeBatch.length === 1 && isRecoverableDecodeError(err)) {
                            setProgress(err?.code === 'EMPTY_OUTPUT'
                                ? '检测到接口空返回，正在切换编码防拦截模式重试…'
                                : '检测到模型拒答/格式异常，正在切换编码防拒答模式重试…');
                            try {
                                attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: true });
                                lastErr = null;
                            } catch (escErr) {
                                lastErr = escErr;
                                if (!active() || escErr?.name === 'AbortError') throw escErr;
                            }
                        }
                        break;
                    }
                }
                if (!lastErr && didCapacitySplit && attemptRes && !attemptRes.aborted) {
                    const okTokens = estimateBatchTokens(activeBatch, { overheadTokens, perSourceOverheadTokens: 32 });
                    const targetTokens = Math.max(Math.round(okTokens * 1.2), Math.round(effectiveInputTokens * 0.6));
                    effectiveInputTokens = Math.max(2500, Math.min(effectiveInputTokens, targetTokens));
                    effectiveMaxCount = Math.max(2, activeBatch.length);
                }
                if (lastErr) {
                    if (!regroup && lastErr?.code === 'MODEL_REFUSAL' && getSettings().skipRefusedSources === true) {
                        for (const item of activeBatch) skippedKeys.add(item.key);
                        skippedRefusedCount += activeBatch.length;
                        setProgress(`已跳过 ${skippedRefusedCount} 条模型拒答来源，继续提取…`);
                        continue;
                    }
                    throw lastErr;
                }
                if (attemptRes?.aborted || !active()) break;
                decoded = attemptRes.decoded;
                const decodedKeys = new Set(decoded.map(item => item.event.id));
                if (!decodedKeys.has(activeBatch[0].key)) {
                    stagnantHeadCount = lastHeadKey === activeBatch[0].key ? stagnantHeadCount + 1 : 1;
                    lastHeadKey = activeBatch[0].key;
                    if (stagnantHeadCount >= 2) {
                        throw Error('同一来源连续 2 次未能解码任何有效记忆，已停止以避免死循环');
                    }
                } else {
                    lastHeadKey = '';
                    stagnantHeadCount = 0;
                }
            }
            // Reused keys can point to different floors. Commit the replacement book together.
            if (regroup && batch.length) {
                if (decoded.some(item => !item.facts.length)) throw Error('新总结条目未提取到可用记忆，已保留原总结记忆，请检查后重试');
                for (const item of decoded) replacementItems.set(item.event.id, item);
                continue;
            }
            if (regroup) decoded = [...replacementItems.values()];
            await enqueueGraphWrite(chatId, async () => {
                if (!active()) return;
                const staged = new LongTermEpistemicGraph(embedder);
                staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
                const replace = new Set([...obsolete, ...decoded.map(item => item.event.id)]);
                const preservedCoreIds = new Set();
                const preservedCoreByContent = new Set();
                for (const [id, fact] of staged.facts) {
                    if (!replace.has(fact.eventId)) continue;
                    if (fact.isCore) {
                        preservedCoreIds.add(id);
                        preservedCoreByContent.add(`${fact.eventId}::${String(fact.content || '').trim()}`);
                    }
                    staged.facts.delete(id);
                    for (const entity of fact.entities) staged.entities.get(entity)?.delete(id);
                    for (const edges of staged.knowledgeEdges.values()) edges.delete(id);
                }
                for (const id of replace) staged.events.delete(id);
                staged.rebuildDerivedIndexes();
                const sourceMap = new Map(sources.map(s => [s.key, s]));
                for (const item of decoded) {
                    for (const f of (item.facts || [])) {
                        if (preservedCoreIds.has(f.id) || preservedCoreByContent.has(`${item.event.id}::${String(f.content || '').trim()}`)) {
                            f.isCore = true;
                        }
                    }
                    if (Array.isArray(item.event?.participants)) {
                        item.event.participants = item.event.participants.filter(
                            p => !isProtagonistOrUserIdentity(p, protagonistProfile.userNames, staged)
                        );
                    }
                    if (Array.isArray(item.epistemicGrants)) {
                        item.epistemicGrants = item.epistemicGrants.filter(
                            g => !isProtagonistOrUserIdentity(g?.npcId, protagonistProfile.userNames, staged)
                        );
                    }
                    const src = sourceMap.get(item.event?.id);
                    const firstFloorIdx = Number.isInteger(src?.refs?.[0]?.[0]) ? src.refs[0][0] : null;
                    const firstFloorMsg = (!src?.book && firstFloorIdx !== null && Array.isArray(rawChat)) ? rawChat[firstFloorIdx] : null;
                    const srcMeta = src ? {
                        book: Boolean(src?.book),
                        isAiFloor: Boolean(firstFloorMsg && !firstFloorMsg.is_user),
                        proseLength: firstFloorMsg
                            ? stripPostInjectedPlaceholders(String(firstFloorMsg.mes || '').replace(QUERY_NOISE_TAG_RE, '')).trim().length
                            : 0
                    } : undefined;
                    const usable = isBackfillItemUsable(item, srcMeta);
                    item.event.backfill.usable = usable;
                    if (usable && item.facts.length === 0 && !item.event.backfill.book) {
                        item.event.backfill.emptyConfirmed = true;
                    } else if (!usable) {
                        skippedKeys.add(item.event.id);
                        skippedUnusableCount++;
                    }
                    await staged.ingestEvent(item);
                }
                staged.rebuildDerivedIndexes();
                if (embedder.enabled && typeof staged.ensureDistortedEmbeddings === 'function' && active() && !controller?.signal?.aborted) {
                    await staged.ensureDistortedEmbeddings();
                }
                if (!active() || controller?.signal?.aborted) return;
                const { sources: verified } = await readSources();
                if (regroup && bookSignature(verified) !== replacementPlan) throw Error('来源已变化，请重新回填');
                const stamps = new Map(verified.map(s => [s.key, s.stamp]));
                if (decoded.some(item => stamps.get(item.event.id) !== item.event.backfill.stamp) || obsolete.some(id => stamps.has(id))) throw Error('来源已变化，请重新回填');
                updateCoverage(staged, verified);
                const data = staged.serialize({ binaryEmbeddings: true });
                await persistSerializedData(chatId, data);
                if (getContext()?.chatId === chatId && activeGraphChatId === chatId) graph.deserialize(data);
                completed += decoded.length;
                if (mounted) updateStatus();
            });
            replacementItems.clear();
            replacementPlan = undefined;
            await syncGhostHiddenFloors(getContext());
        }
        if (!job.stop && active() && getSettings().autoHideCoveredFloors) {
            await syncGhostHiddenFloors(getContext());
        }
        const finalSkipSummary = formatBackfillSkipSummary(lastBackfillDiagnostics);
        const skipParts = [];
        if (skippedRefusedCount > 0) skipParts.push(`已跳过 ${skippedRefusedCount} 条拒答来源`);
        if (skippedUnusableCount > 0) skipParts.push(`已跳过 ${skippedUnusableCount} 条未通过校验的来源`);
        if (finalSkipSummary) skipParts.push(finalSkipSummary);
        if (job.stop) {
            setProgress('已停止；已保存 ' + completed + ' 个来源，可恢复' + (skipParts.length ? ` · ${skipParts.join('，')}` : ''));
            toast('已停止提取；已保存 ' + completed + ' 个来源，可恢复', 'info');
        } else if (skipParts.length > 0) {
            setProgress(`回填完成；处理 ${completed} 个来源（${skipParts.join('，')}）`);
        } else {
            setProgress('回填完成；处理 ' + completed + ' 个来源');
        }
    } catch (e) {
        if (job.stop && e?.name === 'AbortError') {
            setProgress('已停止；已保存 ' + completed + ' 个来源，可恢复');
            toast('已停止提取；已保存 ' + completed + ' 个来源，可恢复', 'info');
            return;
        }
        const msg = e?.message || String(e);
        setProgress('回填暂停：' + msg);
        toast('记忆提取失败：' + msg, 'error');
        console.error(MODULE, '长聊天回填失败:', e);
        throw e;
    } finally {
        if (backfillJob === job) backfillJob = null;
        refreshMemoryPanel();
        syncHaroFab();
    }
}

async function reindexVectors() {
    const chatId = getContext()?.chatId;
    if (!chatId || chatId !== activeGraphChatId || backfillJob) return;
    const space = embedder.spaceId;
    if (!space) { setMemoryProgress('先在向量 API 中选择连接并保存'); return; }
    const pending = [...graph.facts.values()].filter(f => !f.embedding?.length || f.embeddingSpace !== space);
    if (!pending.length) { setMemoryProgress('当前聊天没有需要补向量的事实'); return; }
    const job = backfillJob = { chatId, stop: false };
    const active = () => backfillJob === job && !job.stop && getContext()?.chatId === chatId && embedder.spaceId === space;
    let done = 0;
    try {
        for (let start = 0; start < pending.length && active(); start += 12) {
            const batch = pending.slice(start, start + 12);
            setMemoryProgress(`补向量 · 已保存 ${done}/${pending.length}，正在批量处理 ${start + 1}-${start + batch.length}/${pending.length}`);
            const batchVectors = await embedder.embedTexts(batch.map(f => f.content), { strict: true, batchSize: 12 });
            if (!active()) break;
            const vectors = new Map();
            for (let i = 0; i < batch.length; i++) {
                if (batchVectors[i]) vectors.set(batch[i].id, batchVectors[i]);
            }
            await enqueueGraphWrite(chatId, async () => {
                if (!active()) return;
                const data = graph.serialize({ binaryEmbeddings: true });
                const facts = new Map(data.facts);
                let added = 0;
                for (const f of batch) {
                    const record = facts.get(f.id);
                    if (!record || record.content !== f.content) continue;
                    record.embedding = vectors.get(f.id);
                    record.embeddingSpace = space;
                    added++;
                }
                if (!added) return;
                await persistSerializedData(chatId, data, { syncBackend: false });
                if (activeGraphChatId === chatId && getContext()?.chatId === chatId) graph.deserialize(data);
                done += added;
            });
        }
        if (backfillJob === job && embedder.enabled) {
            await enqueueGraphWrite(chatId, async () => {
                if (typeof graph.ensureDistortedEmbeddings === 'function') {
                    const distAdded = await graph.ensureDistortedEmbeddings();
                    if (distAdded > 0) await persistCurrentGraph(chatId, { syncBackend: false });
                }
            });
        }
        if (backfillJob === job) setMemoryProgress(`${job.stop ? '已停止' : '补向量完成'} · 已保存 ${done} 条`);
    } catch (err) {
        if (backfillJob === job) setMemoryProgress('补向量暂停 · ' + err.message);
    } finally {
        if (backfillJob === job) backfillJob = null;
        refreshMemoryPanel();
        syncHaroFab();
    }
}

/* ---------------------------- 聊天同步 ---------------------------- */
async function persistSerializedData(chatId, serialized, { syncBackend = true, preserveMeta = false } = {}) {
    if (!chatId) return false;
    const ctx = getContext();
    const hasMetaContext = Boolean(ctx?.chatMetadata && ctx.chatId === chatId);
    const isSameActiveChat = activeGraphChatId === chatId;
    const cachedMeta = chatPersistMetaCache.get(chatId);

    let revision = 0;
    let updatedAt = 0;
    let uid = '';
    let uidCreated = false;

    if (hasMetaContext) {
        if (syncBackend && !preserveMeta) {
            activeGraphRevision = Math.max(activeGraphRevision, 0) + 1;
            activeGraphUpdatedAt = Date.now();
        }
        revision = activeGraphRevision || 0;
        updatedAt = activeGraphUpdatedAt || 0;
        uid = ctx.chatMetadata.epistemic_graph_uid || cachedMeta?.uid || '';
        if (!uid) {
            uid = generateGraphUid();
            ctx.chatMetadata.epistemic_graph_uid = uid;
            uidCreated = true;
        }
    } else {
        uid = cachedMeta?.uid || '';
        const baseRevision = Math.max(cachedMeta?.revision || 0, isSameActiveChat ? (activeGraphRevision || 0) : 0);
        if (syncBackend && !preserveMeta) {
            revision = baseRevision + 1;
            updatedAt = Date.now();
        } else {
            revision = baseRevision;
            updatedAt = cachedMeta?.updatedAt || (isSameActiveChat ? (activeGraphUpdatedAt || 0) : 0);
        }
    }

    const localPayload = {
        ...serialized,
        _syncMeta: { uid, revision, updatedAt }
    };

    if (uid) {
        chatPersistMetaCache.set(chatId, { uid, revision, updatedAt });
    }

    if (uid && typeof storage.saveGraphWithUid === 'function') {
        await storage.saveGraphWithUid(chatId, uid, localPayload);
    } else if (hasMetaContext && typeof storage.saveGraphWithUid === 'function') {
        await storage.saveGraphWithUid(chatId, uid, localPayload);
    } else {
        await storage.saveGraph(chatId, localPayload);
    }

    const liveCtx = getContext();
    const isSameLiveChat = Boolean(liveCtx?.chatId === chatId && liveCtx?.chatMetadata);
    if (syncBackend && isSameLiveChat) {
        const built = buildBackendBackupEnvelope(serialized, { uid, ownerChatId: chatId, revision, updatedAt });
        if (!built.ok) {
            if (getContext()?.chatId === chatId) {
                backendSyncStatus = 'too_large';
                backendSyncBytes = built.bytes || 0;
                backendSyncError = `超过后端快照上限 (${Math.round((built.bytes || 0) / 1024)} KB)`;
            }
            console.warn(MODULE, '轻量图谱备份超过 4MB 上限，已跳过后端同步，仅保留本地 IndexedDB:', built);
            if (uidCreated) {
                try { liveCtx.saveMetadataDebounced?.(); } catch { /* ignore */ }
            }
        } else {
            liveCtx.chatMetadata[BACKEND_BACKUP_KEY] = built.envelope;
            if (getContext()?.chatId === chatId) {
                backendSyncBytes = built.bytes;
                backendSyncStatus = 'pending';
                backendSyncError = '';
            }
            try {
                if (typeof liveCtx.saveMetadata === 'function') {
                    await liveCtx.saveMetadata();
                } else if (typeof liveCtx.saveChat === 'function') {
                    await liveCtx.saveChat();
                } else if (typeof liveCtx.saveMetadataDebounced === 'function') {
                    liveCtx.saveMetadataDebounced();
                }
                if (getContext()?.chatId === chatId) {
                    backendSyncStatus = 'synced';
                    backendSyncError = '';
                }
            } catch (err) {
                if (getContext()?.chatId === chatId) {
                    backendSyncStatus = 'error';
                    backendSyncError = err?.message || String(err);
                }
                console.warn(MODULE, '同步图谱到酒馆后端失败（已保留本地 IndexedDB）:', err);
            }
        }
    } else if (uidCreated && isSameLiveChat) {
        try { liveCtx.saveMetadataDebounced?.(); } catch { /* ignore */ }
    }

    return true;
}

async function persistCurrentGraph(targetChatId = currentChatId(), options = {}) {
    return persistSerializedData(targetChatId, options.serialized ?? graph.serialize({ binaryEmbeddings: true }), options);
}

function scheduleLegacyProbeIfNeeded(chatId) {
    if (!chatId || !embedder.enabled || probedChatIds.has(chatId)) return;
    const legacy = graph.getLegacyUnboundVectors();
    if (!legacy.length) return;
    probedChatIds.add(chatId);
    (async () => {
        try {
            lastProbeStatus = 'probing';
            const samples = legacy.slice(0, 3).map(v => ({ text: v.content, embedding: v.embedding }));
            const res = await embedder.probeLegacySpace(samples);
            if (res?.status === 'matched' && res.spaceId) {
                await enqueueGraphWrite(chatId, async () => {
                    const bound = graph.bindLegacyEmbeddingSpace(res.spaceId);
                    if (bound > 0) await persistCurrentGraph(chatId, { syncBackend: false });
                    lastProbeStatus = `matched (${bound})`;
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
            } else {
                lastProbeStatus = res?.status ? `${res.status}${res.reason ? ':' + res.reason : ''}` : 'skipped';
                refreshMemoryPanel();
            }
        } catch (err) {
            lastProbeStatus = 'error';
            log('旧向量探针失败:', err);
        }
    })();
}

let syncInFlight = null;

async function syncCurrentChatGraphImpl(chatId) {
    const context = getContext();
    if (!context || context.chatId !== chatId) return false;

    let metaRes = null;
    let legacyData = null;

    if (context.chatMetadata && typeof storage.loadGraphByMeta === 'function') {
        const uid = context.chatMetadata.epistemic_graph_uid || null;
        const mainChatId = context.chatMetadata.main_chat || null;
        metaRes = await storage.loadGraphByMeta(chatId, { uid, mainChatId });
        if (getContext()?.chatId !== chatId) return false;
    } else {
        legacyData = await storage.loadGraph(chatId);
        if (getContext()?.chatId !== chatId) return false;
    }

    const liveContext = getContext();
    if (!liveContext || liveContext.chatId !== chatId) return false;

    const backendEnvelope = liveContext.chatMetadata?.[BACKEND_BACKUP_KEY] || null;
    const localRecord = metaRes || (legacyData ? { graph: legacyData } : null);
    const isBackendBranch = Boolean(
        liveContext.chatMetadata?.main_chat &&
        backendEnvelope?.schema === 1 &&
        !metaRes &&
        (!backendEnvelope.ownerChatId || backendEnvelope.ownerChatId !== chatId)
    );

    if (metaRes?.needsBranchClone || isBackendBranch) {
        const resolvedBranch = resolveBestGraphSnapshot(metaRes, backendEnvelope);
        graph.deserialize(resolvedBranch.data || metaRes?.graph);
        graph.truncateFromFloor(liveContext.chat?.length || 0);
        if (Array.isArray(liveContext.chat) && liveContext.chat.length > 0) {
            graph.ensureBaselineTimeAnchor(liveContext.chat);
        }
        const newUid = generateGraphUid();
        liveContext.chatMetadata.epistemic_graph_uid = newUid;
        activeGraphRevision = Math.max(resolvedBranch.revision || 0, 0) + 1;
        activeGraphUpdatedAt = Date.now();
        chatPersistMetaCache.set(chatId, { uid: newUid, revision: activeGraphRevision, updatedAt: activeGraphUpdatedAt });
        await persistCurrentGraph(chatId, { syncBackend: true, preserveMeta: true });
        activeGraphChatId = chatId;
        initFloorSwipeMap(liveContext.chat);
        updateStatus();
        scheduleLegacyProbeIfNeeded(chatId);
        return true;
    }

    const resolved = resolveBestGraphSnapshot(localRecord, backendEnvelope);
    if (resolved.source !== 'none' && resolved.data) {
        graph.deserialize(resolved.data);
        activeGraphRevision = resolved.revision || 0;
        activeGraphUpdatedAt = resolved.updatedAt || 0;
        if (liveContext.chatMetadata && !liveContext.chatMetadata.epistemic_graph_uid && metaRes?.uid) {
            liveContext.chatMetadata.epistemic_graph_uid = metaRes.uid;
        }
        const loadedUid = liveContext.chatMetadata?.epistemic_graph_uid || metaRes?.uid || '';
        if (loadedUid) {
            chatPersistMetaCache.set(chatId, {
                uid: loadedUid,
                revision: activeGraphRevision,
                updatedAt: activeGraphUpdatedAt
            });
        }
        if (Array.isArray(liveContext.chat) && liveContext.chat.length > 0) {
            graph.ensureBaselineTimeAnchor(liveContext.chat);
        }
        log('载入图谱', chatId, 'source=', resolved.source, 'rev=', activeGraphRevision, 'Facts=', graph.facts.size);

        if (resolved.needBackendSave || metaRes?.renamedFrom || metaRes?.legacyKey) {
            await persistCurrentGraph(chatId, { syncBackend: true, preserveMeta: activeGraphRevision > 0 });
        } else if (resolved.needLocalSave) {
            await persistCurrentGraph(chatId, { syncBackend: false, preserveMeta: true });
            if (backendEnvelope?.schema === 1) {
                backendSyncStatus = 'synced';
                backendSyncBytes = utf8ByteLength(JSON.stringify(backendEnvelope));
                backendSyncError = '';
            }
        } else if (backendEnvelope?.schema === 1) {
            backendSyncStatus = 'synced';
            backendSyncBytes = utf8ByteLength(JSON.stringify(backendEnvelope));
            backendSyncError = '';
        }
    } else {
        graph.deserialize({});
        activeGraphRevision = 0;
        activeGraphUpdatedAt = 0;
        backendSyncStatus = 'idle';
        backendSyncBytes = 0;
        backendSyncError = '';
        if (Array.isArray(liveContext.chat) && liveContext.chat.length > 0) {
            graph.ensureBaselineTimeAnchor(liveContext.chat);
        }
        if (getSettings().autoSeed) {
            await seedMvpWarehouseScenario(graph);
            await persistCurrentGraph(chatId);
        }
    }
    activeGraphChatId = chatId;
    initFloorSwipeMap(liveContext.chat);
    updateStatus();
    scheduleLegacyProbeIfNeeded(chatId);
    return true;
}

async function syncCurrentChatGraph() {
    const context = getContext();
    const chatId = context?.chatId;
    if (!chatId) { updateStatus('未打开聊天'); return false; }

    if (syncInFlight && syncInFlight.chatId === chatId) {
        return syncInFlight.promise;
    }

    const prev = syncInFlight?.promise;
    const task = (async () => {
        if (prev) {
            try { await prev; } catch { /* ignore */ }
            if (getContext()?.chatId !== chatId) return false;
        }
        return await syncCurrentChatGraphImpl(chatId);
    })();

    const entry = { chatId, promise: task };
    syncInFlight = entry;
    try {
        return await task;
    } finally {
        if (syncInFlight === entry) syncInFlight = null;
    }
}

async function ensureChatGraphSynced(expectedChatId = currentChatId()) {
    if (!expectedChatId) return false;
    if (activeGraphChatId === expectedChatId && currentChatId() === expectedChatId) return true;
    await writeQueue;
    if (currentChatId() !== expectedChatId) return false;
    if (activeGraphChatId !== expectedChatId) {
        await syncCurrentChatGraph();
    }
    return currentChatId() === expectedChatId && activeGraphChatId === expectedChatId;
}

/* ---------------------------- 建图规则 ---------------------------- */
const GRAPH_RULES_TEXT = `[EPISTEMIC GRAPH DELTA]
After the narrative prose, append exactly one machine-readable block. Emit it verbatim; it is stripped from display and consumed by the memory plugin.
Write fact content, entities, and keywords in the story's primary language.

<ta_graph_delta>
{"present":["<characters physically present in this scene>"],
 "earlierPresent":["<NPCs physically present in an earlier scene of this same turn before a location change, optional>"],
 "userPresent":["<characters who directly heard the user's preceding message, optional>"],
 "protagonistPresent":true,
 "storyTime":"<concrete story time (e.g. 第1天·夜晚 / 2026年5月3日 21:30)>",
 "location":"<place>",
 "facts":[{"id":"fact_<n>","storyTime":"<optional per-fact story time if flashback/time-skip>","content":"<one concrete sentence of what objectively happened>",
           "entities":["<character|object|place>"],"keywords":["<retrieval keywords>"],
           "isSecret":<true|false>,"core":<optional true for lasting turning points>,"anchor":"<3-6 char exact phrase from prose, optional for sensitive facts>",
           "supersedesFactId":"<id or shortId (e.g. f1) of the fact this new one replaces, or null>"}],
 "grants":[{"npcId":"<character>","factId":"fact_<n>","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE",
            "sourceNpc":"<who told them, null if direct>","confidence":<0-1>}]}
</ta_graph_delta>

Rules:
1. facts = only events that actually happened this turn. Never invent them. Always fill concrete "storyTime" with an explicit day count or date (e.g. "第1天·雨夜" -> "第2天·清晨" or "2026年5月3日·夜", never just "晚上" or "第X楼"); if the opening turn did not specify a date or time of day, establish a clear baseline anchor on turn 1 (e.g. 第1天·开场 or 第1天·雨夜) and advance it chronologically without going backwards (unless an explicit flashback).
2. grants = only characters who could actually know that fact. An absent character gets no grant for local events. present, earlierPresent, and grants are strictly for NPC epistemic isolation; do NOT list the player/protagonist in present or grants. A solo protagonist or private fact may have an empty grants array [], but its entities should include the protagonist's name. A direct phone/message participant can be an ACTOR only for what they actually exchanged. State the channel and recipient in that fact. Keep them out of physical present; use userPresent only for recipients of the preceding user message.
3. Multi-scene turns: if the narrative crosses multiple locations in a single turn, list only characters present at the end in present; list characters present in previous scenes of this same turn in earlierPresent, and grant them ACTOR/WITNESS normally.
4. Partial disclosure: if A tells B only part of the truth, grant B the fact with "distortedContent" set to exactly what B heard.
5. A fact that replaces an earlier state (item moved, person killed, promise broken) must set supersedesFactId (you may reference existing facts by shortId like "f1").
6. Off-screen knowledge propagation (supports shortId like "f1"):
<graph_op>{"type":"TELL","from":"<speaker>","to":"<listener>","factId":"<fact id or shortId>","text":"<what was actually said>","isFalseRumor":<true|false>}</graph_op>
7. For any setting, split a plainly perceptible cue from its interpretation. On a fact, mark easy-to-miss cues with "subtle":true and set "requiresAbilities" to the exact established ability names needed to perceive or interpret it. Ordinary observations need no ability. Names are story-specific. Never invent a skill or grant everyone a detail just because they share a scene.
8. For a subtle or skilled direct observation, include "noticedCue" on the grant: the concrete opportunity, access and attention during this scene. For INFERRED, list the IDs (or shortIds like "f1") of clues already known to that character in "basisFactIds". Keep uncertain interpretations as guesses in prose. Mere presence, profession, a narrator's statement or the correct answer itself cannot supply a premise. Grant testimony separately as what the listener heard.
9. Optional "core":true on a fact for lasting relationship/attitude turning points AND any agreed exclusive nickname, pet name, intimate form of address, or private/public addressing rule (e.g. calling protagonist X in private vs Y in front of others; usually 0-1 per scene, never routine dialogue). For private nicknames/agreements known only between the two, also set "isSecret":true and grant ONLY to the involved NPC(s), never bystanders.
10. For any substantive story scene (dialogue, action, movement, discovery, interaction, or emotional beat), ALWAYS extract at least 1 concrete atomic fact in "facts" — NEVER emit only storyTime/present with an empty "facts":[] array on a real plot turn. An empty "facts":[] array is ONLY allowed for trivial OOC/system/1-line filler.
11. Set "isSecret":true ONLY for deliberate secrets, private conspiracies, hidden items/disguises, or undisclosed private matters; ordinary dialogue, public actions, and visible scene changes must be "isSecret":false.
12. "location" must strictly match the current place explicitly stated in the prose; if no scene change occurred, keep the current scene location and never use a distant place merely mentioned in dialogue.
13. "protagonistPresent" (boolean): set to true ONLY when the protagonist is physically present and awake/conscious (or actively participating via real-time communication); for perspective-switches, off-screen/non-protagonist subplots, or when the protagonist is sleeping, unconscious, absent, or behind a closed door unable to hear, ALWAYS set "protagonistPresent":false. Even when "protagonistPresent":true, if a specific fact is an NPC's inner monologue, whispered behind the protagonist's back, or a covert action unseen by the protagonist, mark that fact with "protagonistKnown":false. When "protagonistPresent":false, do NOT write another scene's location into the protagonist's status.location (you may still record the protagonist's own state such as "熟睡中").`;

const GRAPH_STATUS_BAR_ADDON = `Optional status-bar delta fields inside <ta_graph_delta> JSON:
- "status": {"<character_or_protagonist>":{"state":"...","mood":"...","outfit":"...","goal":"...","location":"...","items":"...","personality":"..."}}
  * Record status for BOTH present/appearing NPCs and the protagonist/player.
  * Output not only when a field substantively changes this turn, but ALSO proactively fill in "personality" (性格), "items" (持有物), "goal" (当前目标), "outfit", "mood", "state", and "location" whenever they are still unrecorded/empty in the graph and already evident from the story or setting.
  * All values MUST be concise Chinese strings (separate multiple items with "、", e.g. "黑曜石魔杖、加密手机"). Fill "" to clear an old item; present characters inherit top-level "location" by default so do not repeat it unless different.
- "relations": [{"from":"<charA_or_protagonist>","to":"<charB_or_protagonist>","label":"<concise Chinese relationship/attitude>"}]
  * Cover BOTH Protagonist↔NPC and NPC↔NPC relationships.
  * Do NOT wait for the prose to literally spell out label words like "战友/师徒/恋人": whenever two characters show a clear relationship through shared identity (e.g. fellow magical girls / 同为魔法少女), fighting side by side, cooperation, protection, mentoring, hierarchy, kinship, romance, or hostility—and it is not yet recorded in the graph (or has progressed/shifted)—proactively synthesize and output a concise Chinese label (e.g. "战友，并肩作战的魔法少女同伴").`;

function buildStatusAndRelationsHintBlock(targetGraph, context, rawChat, presentIds = [], maxChars = 600, upToFloor = Infinity) {
    if (!targetGraph || typeof targetGraph.getEffectiveStatusSnapshot !== 'function') return '';
    const { userNames, protagonistName } = resolveProtagonistIdentity(context, rawChat);
    const snap = targetGraph.getEffectiveStatusSnapshot({
        sceneParticipation: Array.isArray(presentIds) ? presentIds : [],
        protagonistName,
        userNames,
        upToFloor
    });
    if (!snap) return '';

    const fieldLabels = [
        ['personality', '性格'],
        ['items', '持有物'],
        ['goal', '目标'],
        ['outfit', '衣着'],
        ['mood', '情绪'],
        ['state', '状态']
    ];
    const formatCharLine = (charObj, displayName) => {
        if (!charObj || !displayName) return '';
        const missing = [];
        const known = [];
        for (const [key, label] of fieldLabels) {
            const val = typeof charObj[key] === 'string' ? charObj[key].trim() : '';
            if (!val) missing.push(label);
            else if (known.length < 2 && (key === 'state' || key === 'mood' || key === 'goal')) {
                known.push(`${label}=${val.slice(0, 16)}`);
            }
        }
        const parts = [];
        if (missing.length > 0) parts.push(`待补：${missing.join('、')}`);
        if (known.length > 0) parts.push(`已知：${known.join('；')}`);
        return parts.length > 0 ? `${displayName}（${parts.join('；')}）` : `${displayName}（状态完整）`;
    };

    const charLines = [];
    if (snap.protagonist) {
        const pName = snap.protagonist.name || protagonistName || '主角';
        const line = formatCharLine(snap.protagonist, `${pName}[主角]`);
        if (line) charLines.push(line);
    }
    const npcs = Array.isArray(snap.npcs) ? snap.npcs : [];
    const sortedNpcs = [
        ...npcs.filter(n => n?.isPresent),
        ...npcs.filter(n => !n?.isPresent)
    ];
    for (const npc of sortedNpcs) {
        if (charLines.length >= 8) break;
        const line = formatCharLine(npc, npc.name || npc.id);
        if (line) charLines.push(line);
    }

    const rels = Array.isArray(snap.relations) ? snap.relations.slice(0, 18) : [];
    const relLine = rels.length > 0
        ? `已有关系：${rels.map(r => `${r.fromName || r.from}→${r.toName || r.to}:${String(r.label || '').trim().slice(0, 20)}`).join('；')}`
        : '已有关系：当前暂无已记录人物关系，请根据剧情互动与共同身份主动建立';

    const header = '[当前状态空缺与人物关系摘要]';
    const lines = [header];
    if (charLines.length > 0) {
        lines.push(`角色状态：${charLines.join(' | ')}`);
    }
    lines.push(relLine);

    let out = lines.join('\n');
    if (out.length > maxChars) {
        out = `${out.slice(0, Math.max(0, maxChars - 1))}…`;
    }
    return out;
}

function buildProtagonistPromptBlock({ protagonistName = '', protagonistPersona = '' } = {}) {
    const cleanName = typeof protagonistName === 'string' ? protagonistName.trim() : '';
    const cleanPersona = typeof protagonistPersona === 'string' ? protagonistPersona.trim() : '';
    if (!cleanName && !cleanPersona) return '';
    const lines = ['[PROTAGONIST IDENTITY]'];
    if (cleanName) {
        lines.push(`Current player/protagonist: "${cleanName}"`);
    } else {
        lines.push('Current player/protagonist: (player character)');
    }
    if (cleanPersona) {
        lines.push(`Protagonist persona background: ${cleanPersona}`);
    }
    const targetRef = cleanName ? `"${cleanName}"` : 'the player/protagonist';
    lines.push(
        `- Do NOT invent a separate NPC named "主角" / "protagonist" or put ${targetRef} into "present", "earlierPresent", or "grants".`,
        cleanName
            ? `- Treat the player character as "${cleanName}"${cleanPersona ? ' consistent with their persona background' : ''} (use "${cleanName}" in "entities", "status", and "relations" when recording protagonist facts/state).`
            : '- Treat the player character consistent with their persona background when recording protagonist facts/state.'
    );
    return lines.join('\n');
}

export function buildGraphRulesText(settings = getSettings(), protagonistProfile = null) {
    const statusBarOn = settings?.statusBarEnabled !== false;
    const rulesWithExample = statusBarOn
        ? GRAPH_RULES_TEXT.replace(
            `"confidence":<0-1>}]}`,
            `"confidence":<0-1>}],\n "status":{"<character_or_protagonist>":{"state":"...","mood":"...","outfit":"...","goal":"...","items":"...","personality":"..."}},\n "relations":[{"from":"<charA>","to":"<charB>","label":"<concise Chinese relationship>"}]}`
        )
        : GRAPH_RULES_TEXT;
    const base = statusBarOn
        ? `${rulesWithExample}\n\n${GRAPH_STATUS_BAR_ADDON}`
        : rulesWithExample;
    const resolvedProfile = protagonistProfile || (typeof getContext === 'function' ? resolveProtagonistProfile(getContext(), getContext()?.chat) : null);
    const protagonistBlock = buildProtagonistPromptBlock({
        protagonistName: resolvedProfile?.name,
        protagonistPersona: resolvedProfile?.persona
    });
    const parts = [base];
    if (protagonistBlock) parts.push(protagonistBlock);
    parts.push(describeAssistantStoryBody(currentStoryFilter(settings)));
    return parts.join('\n\n');
}

function setDomMessageGhost(floor, hidden) {
    if (typeof jQuery === 'undefined') return;
    const $mes = jQuery(`.mes[mesid="${floor}"]`);
    if ($mes?.length) {
        $mes.attr('is_system', String(Boolean(hidden)));
    }
}

async function syncGhostHiddenFloors(ctx = getContext(), { save = true } = {}) {
    const s = getSettings();
    if (!s.enabled || !s.autoHideCoveredFloors) return [];
    if (!ctx?.chatId || ctx.chatId !== activeGraphChatId || !Array.isArray(ctx.chat)) return [];
    const targets = computeSteppedHideTargets(ctx.chat, graph, {
        recentWindow: s.recentWindowSize,
        steppedWindow: Boolean(s.steppedWindow),
        stepSize: 6
    });
    const applied = applyGhostHideToFloors(ctx.chat, targets, { updateDom: setDomMessageGhost });
    if (applied.length) {
        if (save && typeof ctx.saveChat === 'function') {
            try { await ctx.saveChat(); } catch (err) { log('保存小幽灵隐藏状态失败:', err); }
        }
        if (mounted && currentChatId() === ctx.chatId) updateStatus();
    }
    return applied;
}

async function restoreUncoveredGhostFloors(ctx, candidateFloors = null) {
    if (!Array.isArray(ctx?.chat)) return [];
    const toRestore = [];
    if (Array.isArray(candidateFloors)) {
        for (const idx of candidateFloors) {
            const msg = ctx.chat[idx];
            if (msg?.extra?.[GHOST_HIDE_META_KEY] === true && !graph.isCoveredFloor(idx, msg, ctx.chat)) {
                toRestore.push(idx);
            }
        }
    } else {
        for (let i = 0; i < ctx.chat.length; i++) {
            const msg = ctx.chat[i];
            if (msg?.extra?.[GHOST_HIDE_META_KEY] === true && !graph.isCoveredFloor(i, msg, ctx.chat)) {
                toRestore.push(i);
            }
        }
    }
    if (!toRestore.length) return [];
    const restored = restoreGhostHiddenFloors(ctx.chat, { floorIndices: toRestore, updateDom: setDomMessageGhost });
    if (restored.length && typeof ctx.saveChat === 'function') {
        try { await ctx.saveChat(); } catch (err) { log('保存恢复小幽灵状态失败:', err); }
    }
    return restored;
}

async function restorePluginHiddenFloors() {
    const ctx = getContext();
    if (!ctx?.chatId || !Array.isArray(ctx.chat)) {
        return { restoredCount: 0, restored: [], autoHideCoveredFloors: Boolean(getSettings().autoHideCoveredFloors), message: '请先打开聊天' };
    }
    const restored = restoreGhostHiddenFloors(ctx.chat, { updateDom: setDomMessageGhost });
    const s = getSettings();
    s.autoHideCoveredFloors = false;
    if (typeof saveSettings === 'function') {
        try { await saveSettings(); } catch { persistSettings(); }
    } else {
        persistSettings();
    }
    if (restored.length && typeof ctx.saveChat === 'function') {
        try { await ctx.saveChat(); } catch (err) { log('保存恢复楼层失败:', err); }
    }
    if (typeof jQuery !== 'undefined' && jQuery('#eg_auto_hide')?.length) {
        jQuery('#eg_auto_hide').prop('checked', false);
    }
    if (mounted && currentChatId() === ctx.chatId) updateStatus();
    else refreshMemoryPanel();
    const message = restored.length
        ? `已恢复 ${restored.length} 楼为可见，并已暂停自动隐藏（随时可在设置中重新开启）`
        : '当前没有由本插件隐藏的楼层，已暂停自动隐藏（随时可在设置中重新开启）';
    toast(message, 'info');
    return { restoredCount: restored.length, restored, autoHideCoveredFloors: false, message };
}

/* ---------------------------- 面板 -------------------------------- */
/* ---------------------------- 角色背景归档 ------------------------- */
function isNpcArchivedSafe(npcId) {
    if (!npcId) return false;
    if (typeof graph.isNpcArchived === 'function') {
        try { return Boolean(graph.isNpcArchived(npcId)); } catch { /* fall through */ }
    }
    const resolved = typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(npcId) : npcId;
    if (graph.archivedNpcs instanceof Set) return graph.archivedNpcs.has(resolved);
    return Boolean(graph.npcs?.get(resolved)?.archived);
}

function archivedNpcEntries() {
    const rawChat = getContext()?.chat;
    const { userNames } = resolveProtagonistIdentity(getContext(), rawChat);
    const entries = [];
    for (const [id, npc] of graph.npcs || []) {
        if (!isNpcArchivedSafe(id) || isUserIdentity(id, userNames)) continue;
        entries.push({
            id,
            name: npc?.name || id,
            aliases: Array.isArray(npc?.aliases) ? [...npc.aliases] : [],
            abilities: Array.isArray(npc?.abilities) ? [...npc.abilities] : [],
            factCount: graph.knowledgeEdges?.get(id)?.size || 0
        });
    }
    return entries;
}

function activeNpcEntries() {
    const rawChat = getContext()?.chat;
    const { userNames } = resolveProtagonistIdentity(getContext(), rawChat);
    const entries = [];
    for (const [id, npc] of graph.npcs || []) {
        if (isNpcArchivedSafe(id) || isUserIdentity(id, userNames)) continue;
        entries.push({
            id,
            name: npc?.name || id,
            aliases: Array.isArray(npc?.aliases) ? [...npc.aliases] : [],
            abilities: Array.isArray(npc?.abilities) ? [...npc.abilities] : []
        });
    }
    return entries;
}

function getSceneParticipation(rawChat) {
    const floor = Array.isArray(rawChat) ? rawChat.findLastIndex(message =>
        message && !message.is_user && (!message.is_system || message.extra?.[GHOST_HIDE_META_KEY] === true)
        && message.extra?.type !== 'narrator'
    ) : -1;
    let maxPresFloor = -Infinity;
    let maxPresSet = null;
    if (graph?.messagePresence instanceof Map) {
        for (const [msgId, set] of graph.messagePresence.entries()) {
            if (Number.isFinite(msgId) && msgId >= 0 && set instanceof Set && msgId > maxPresFloor) {
                maxPresFloor = msgId;
                maxPresSet = set;
            }
        }
    }
    if (floor < 0) {
        if (maxPresSet) {
            const present = [];
            const seen = new Set();
            for (const name of maxPresSet) {
                if (typeof name !== 'string' || !name.trim()) continue;
                const id = graph.resolveNpcId(name.trim());
                if (!id || isNpcArchivedSafe(id) || seen.has(id)) continue;
                seen.add(id);
                present.push(id);
            }
            return { floor: maxPresFloor, present, heardPlayer: [] };
        }
        return { floor, present: [], heardPlayer: [] };
    }
    const matches = event => event?.messageId === floor && !event.backfill
        && (!event.floorStamp || floorStampMatches(rawChat[floor], event.floorStamp));
    const conventionalId = graph.events.get('evt_msg_' + floor);
    const event = matches(conventionalId) ? conventionalId : [...graph.events.values()].find(matches);
    const latestEvFloor = event ? event.messageId : floor;
    const heardPlayer = event
        ? (event.userMsgPresent || []).map(name => graph.resolveNpcId(name))
        : [];
    if (maxPresSet && maxPresFloor >= latestEvFloor) {
        const present = [];
        const seen = new Set();
        for (const name of maxPresSet) {
            if (typeof name !== 'string' || !name.trim()) continue;
            const id = graph.resolveNpcId(name.trim());
            if (!id || isNpcArchivedSafe(id) || seen.has(id)) continue;
            seen.add(id);
            present.push(id);
        }
        return {
            floor: Math.max(floor, maxPresFloor),
            present,
            heardPlayer,
        };
    }
    if (!event) return { floor, present: [], heardPlayer: [] };
    return {
        floor,
        present: (event.participants || []).map(name => graph.resolveNpcId(name)),
        heardPlayer,
    };
}

function buildInspectorState() {
    const ctx = getContext();
    const rawChat = ctx?.chat;
    const { pluginHidden, totalHidden } = countGhostHiddenFloors(rawChat);
    const activeNpcs = activeNpcEntries();
    const archivedNpcs = archivedNpcEntries();
    const boundBook = summaryBook(ctx);
    const savedBookNamesSet = new Set();
    const savedBookEventsList = [];
    for (const ev of graph.events.values()) {
        const b = ev?.backfill?.book;
        if (b) {
            savedBookNamesSet.add(b);
            savedBookEventsList.push(ev);
        }
    }
    const savedBookNames = [...savedBookNamesSet];
    const orphanedSummaryBooks = savedBookNames.filter(b => b !== boundBook);
    if (lastMissingSummaryBookName && lastMissingSummaryBookName === boundBook && !orphanedSummaryBooks.includes(lastMissingSummaryBookName)) {
        orphanedSummaryBooks.push(lastMissingSummaryBookName);
    }
    const orphanedBookSet = new Set(orphanedSummaryBooks);
    const orphanedSummaryEventCount = savedBookEventsList.filter(ev => orphanedBookSet.has(ev.backfill.book)).length;
    
    let protagonistInfo = null;
    if (graph) {
        const { protagonistName, protagonistId } = resolveProtagonistIdentity(getContext(), rawChat);
        if (protagonistName) {
            const pData = wandActions.inspectProtagonist();
            protagonistInfo = {
                id: protagonistId || protagonistName,
                name: protagonistName,
                factCount: pData.totalCount,
                soloCount: pData.soloCount,
                coreCount: pData.coreCount
            };
        }
    }

    return {
        chatId: currentChatId(),
        activeSpeaker: resolveActiveNpc(),
        sceneParticipation: getSceneParticipation(rawChat),
        protagonist: protagonistInfo,
        npcs: activeNpcs,
        archivedNpcs,
        archivedNpcCount: archivedNpcs.length,
        factCount: graph.facts.size,
        eventCount: graph.events.size,
        legacyVectorCount: graph.getLegacyUnboundVectors().length,
        coveredFloorCount: graph.coveredFloors.size,
        emptyShellFloorCount: typeof countEmptyFactShellFloors === 'function' ? countEmptyFactShellFloors(graph, rawChat) : 0,
        pluginHiddenCount: pluginHidden,
        totalHiddenCount: totalHidden,
        autoHideCoveredFloors: Boolean(getSettings().autoHideCoveredFloors),
        backendSyncStatus,
        backendSyncBytes,
        backendSyncError,
        probeStatus: lastProbeStatus,
        overflowGuard: lastOverflowGuardInfo ? { ...lastOverflowGuardInfo } : null,
        timeAnchor: graph.timeAnchor ? { ...graph.timeAnchor } : null,
        orphanedSummaryBooks,
        orphanedSummaryEventCount,
        hasOrphanedSummaryBook: orphanedSummaryBooks.length > 0
    };
}

/* ---------------------------- 角色卡世界书种子 ---------------------- */
let characterSeedPreview = null;
let seedRequest = 0;

function validateSeedChat(chatId, request) {
    if (!chatId || currentChatId() !== chatId || activeGraphChatId !== chatId || request !== seedRequest) {
        throw Error('预览已失效，请在当前聊天重新读取角色卡世界书');
    }
}

/* ---------------------------- 角色合并预览与确认 -------------------- */
let npcMergePreview = null;
let mergeRequest = 0;

function validateMergeChat(chatId, request) {
    if (!chatId || currentChatId() !== chatId || activeGraphChatId !== chatId || request !== mergeRequest) {
        throw Error('合并预览已失效，请在当前聊天重新选择要合并的角色');
    }
}

/* ---------------------------- 面板动作 ------------------------------ */
const wandActions = {
    getState() {
        const ctx = getContext();
        const s = getSettings();
        if (ctx?.chatId && activeGraphChatId !== ctx.chatId && !syncInFlight) {
            void ensureChatGraphSynced(ctx.chatId);
        }
        const hasChat = !!ctx?.chatId && ctx.chatId === activeGraphChatId;
        const manager = ctx?.ConnectionManagerRequestService;
        const profiles = manager && ctx.extensionSettings?.connectionManager?.profiles &&
            !ctx.extensionSettings.disabledExtensions?.includes('connection-manager')
            ? manager.getSupportedProfiles().map(({ id, name }) => ({ id, name })) : [];
        const space = embedder.spaceId;
        const skipSummary = formatBackfillSkipSummary(lastBackfillDiagnostics);
        const apiKeyState = typeof getSavedApiKeyState === 'function' ? {
            summary: getSavedApiKeyState('summary', s.summaryApi),
            vector: getSavedApiKeyState('vector', s.vectorApi)
        } : undefined;
        return {
            chatName: ctx?.chatId || '', hasChat, progress: memoryProgress,
            running: !!backfillJob, mode: s.backfillMode, profiles,
            factCount: hasChat ? graph.facts.size : 0,
            vectorCount: hasChat && space ? [...graph.facts.values()].filter(f => f.embedding?.length && f.embeddingSpace === space).length : 0,
            summaryApi: { ...s.summaryApi }, vectorApi: { ...s.vectorApi },
            apiKeyState,
            settings: { ...s },
            skipSummary,
            diagnostics: lastBackfillDiagnostics || null,
            summaryKey: s.summaryApi?.mode || 'tavern',
            vectorKey: s.vectorApi?.mode || 'disabled',
            inspector: hasChat ? Object.assign(buildInspectorState(), { skipSummary }) : {
                chatId: '', activeSpeaker: '', npcs: [], archivedNpcs: [], archivedNpcCount: 0,
                factCount: 0, eventCount: 0, legacyVectorCount: 0,
                coveredFloorCount: 0, emptyShellFloorCount: 0, pluginHiddenCount: 0, totalHiddenCount: 0,
                autoHideCoveredFloors: Boolean(s.autoHideCoveredFloors),
                backendSyncStatus: 'idle', backendSyncBytes: 0, backendSyncError: '',
                probeStatus: lastProbeStatus,
                overflowGuard: null,
                orphanedSummaryBooks: [],
                orphanedSummaryEventCount: 0,
                hasOrphanedSummaryBook: false,
                skipSummary
            }
        };
    },
    async saveConfig(patch = {}) {
        const s = getSettings();
        const wasAutoHide = Boolean(s.autoHideCoveredFloors);
        const prevDisplayMode = s.statusBarDisplayMode === 'floating' ? 'floating' : 'docked';
        const allowed = ['enabled', 'maskAbsentHistory', 'debugLog', 'speakerMode', 'activeSpeaker', 'recentWindowSize', 'topK', 'isolationMode', 'steppedWindow', 'maxPromptChars', 'maxUncoveredOldFloors', 'backfillBatchTokens', 'summaryTimeoutSec', 'hideUnresolvedLedger', 'autoHideCoveredFloors', 'showHaroFab', 'statusBarEnabled', 'statusBarDisplayMode', 'backfillSkipUserFloors', 'skipRefusedSources', 'inlineConsolidateEnabled', 'includeTags', 'includeRegex', 'excludeTags', 'excludeRegex'];
        for (const key of allowed) {
            if (patch[key] !== undefined) s[key] = patch[key];
        }
        s.statusBarDisplayMode = s.statusBarDisplayMode === 'floating' ? 'floating' : 'docked';
        s.backfillSkipUserFloors = Boolean(s.backfillSkipUserFloors);
        s.backfillBatchTokens = normalizeBackfillBatchTokens(s.backfillBatchTokens);
        s.summaryTimeoutSec = normalizeSummaryTimeoutSec(s.summaryTimeoutSec);
        s.maxUncoveredOldFloors = normalizeMaxUncoveredOldFloors(s.maxUncoveredOldFloors);
        if (typeof saveSettings === 'function') {
            try {
                await saveSettings();
            } catch {
                persistSettings();
            }
        } else {
            persistSettings();
        }
        if (typeof jQuery !== 'undefined' && jQuery('#eg_panel_root')?.length) {
            jQuery('#eg_enabled').prop('checked', Boolean(s.enabled));
            jQuery('#eg_mask').prop('checked', Boolean(s.maskAbsentHistory));
            jQuery('#eg_auto_hide').prop('checked', Boolean(s.autoHideCoveredFloors));
            jQuery('#eg_show_haro').prop('checked', s.showHaroFab !== false);
            jQuery('#eg_status_bar_enabled').prop('checked', s.statusBarEnabled !== false);
            jQuery('#eg_debug').prop('checked', Boolean(s.debugLog));
            jQuery('#eg_speaker_mode').val(s.speakerMode);
            jQuery('#eg_speaker').val(s.activeSpeaker).prop('hidden', s.speakerMode !== 'manual');
            jQuery('#eg_window').val(s.recentWindowSize);
            jQuery('#eg_topk').val(s.topK);
        }
        if (!wasAutoHide && s.autoHideCoveredFloors) {
            await syncGhostHiddenFloors(getContext());
        }
        if (patch.statusBarDisplayMode !== undefined || s.statusBarDisplayMode !== prevDisplayMode) {
            renderStatusBar();
        }
        updateStatus();
        return { ...s };
    },
    listNarratorCandidates(chatId) {
        if (!chatId || chatId !== currentChatId() || chatId !== activeGraphChatId) return [];
        return graph.listNarratorCandidates();
    },
    async setNarratorBackground(chatId, factId, enabled, secretConfirmed = false) {
        const saved = await enqueueGraphWrite(chatId, async () => {
            if (backfillJob) throw Error('请等待当前回填完成');
            if (!graph.facts.has(factId)) throw Error('这条事实已移除，请刷新列表');
            if (enabled && graph.facts.get(factId).isSecret && !secretConfirmed) {
                throw Error('请先确认将这条秘密用于旁白');
            }
            const staged = new LongTermEpistemicGraph(embedder);
            staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
            staged.setNarratorBackground(factId, enabled);
            const nextData = staged.serialize({ binaryEmbeddings: true });
            await persistCurrentGraph(chatId, { serialized: nextData });
            if (chatId !== currentChatId() || chatId !== activeGraphChatId) return false;
            graph.deserialize(nextData);
            return true;
        });
        if (!saved) throw Error('聊天已切换，请重新打开背景设定');
        refreshMemoryPanel();
    },
    inspectAllFacts() {
        if (!graph) return { items: [], totalCount: 0, orphanCount: 0, coreCount: 0 };
        const { userNames, protagonistName } = resolveProtagonistIdentity(getContext(), getContext()?.chat);
        
        const knowersByFact = new Map();
        const hasRumorByFact = new Map();
        for (const [npcId, edges] of graph.knowledgeEdges) {
            if (isUserIdentity(npcId, userNames)) continue;
            const npcName = graph.npcs.get(npcId)?.name || npcId;
            for (const [factId, edge] of edges) {
                if (!knowersByFact.has(factId)) knowersByFact.set(factId, []);
                const isRumorEdge = edge.sourceType === 'HEARSAY' || edge.sourceType === 'RUMOR_FALSE' || Boolean(edge.distortedContent) || Boolean(edge.conflictRumor);
                if (isRumorEdge) {
                    hasRumorByFact.set(factId, true);
                }
                knowersByFact.get(factId).push({
                    id: npcId,
                    name: npcName,
                    sourceType: edge.sourceType,
                    ...(edge.distortedContent && { distortedContent: edge.distortedContent }),
                    ...(edge.conflictRumor && { conflictRumor: edge.conflictRumor })
                });
            }
        }
        
        const userDirectFactIds = new Set();
        for (const [npcId, edges] of graph.knowledgeEdges) {
            if (isUserIdentity(npcId, userNames)) {
                for (const factId of edges.keys()) userDirectFactIds.add(factId);
            }
        }

        const rawItems = [];
        const epById = new Map();
        for (const fact of graph.facts.values()) {
            const knowers = knowersByFact.get(fact.id) || [];
            const ev = fact.eventId && graph.events instanceof Map ? graph.events.get(fact.eventId) : null;
            let knownByProtagonist = false;
            if (typeof graph.isFactKnownByProtagonist === 'function') {
                knownByProtagonist = Boolean(graph.isFactKnownByProtagonist(fact, {
                    userNames,
                    protagonistName,
                    userDirectFactIds,
                    knowersCount: knowers.length
                }));
            } else if (fact.protagonistKnown === false || ev?.protagonistPresent === false) {
                knownByProtagonist = false;
            } else if (fact.protagonistKnown === true) {
                knownByProtagonist = true;
            } else if (fact.entities?.some(e => isUserIdentity(e, userNames))) {
                knownByProtagonist = true;
            } else if (protagonistName && String(fact.content || '').includes(protagonistName)) {
                knownByProtagonist = true;
            } else if (userDirectFactIds.has(fact.id)) {
                knownByProtagonist = true;
            } else if (knowers.length === 0 && fact.messageId >= 0) {
                knownByProtagonist = true;
            }

            const hasRumor = Boolean(hasRumorByFact.get(fact.id));
            const item = {
                factId: fact.id,
                shortId: fact.shortId || fact.id,
                messageId: fact.messageId,
                orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                storyTime: graph.normalizeStoryTime(fact.timestamp),
                content: fact.content,
                entities: [...(fact.entities || [])],
                keywords: [...(fact.keywords || [])],
                isSecret: Boolean(fact.isSecret),
                isCore: Boolean(fact.isCore),
                isEpisode: Boolean(fact.isEpisode),
                ...(Array.isArray(fact.floorRange) && { floorRange: fact.floorRange }),
                ...(fact.timeRangeLabel && { timeRangeLabel: fact.timeRangeLabel }),
                ...(fact.consolidatedInto && { consolidatedInto: fact.consolidatedInto }),
                ...(Array.isArray(fact.childFactIds) && { childFactIds: [...fact.childFactIds] }),
                ...(fact.isEpisode && { childFacts: [] }),
                knowers,
                hasRumor,
                involvesProtagonist: Boolean(knownByProtagonist),
                protagonistKnown: Boolean(knownByProtagonist),
                protagonistPresent: typeof ev?.protagonistPresent === 'boolean' ? ev.protagonistPresent : null,
                soloProtagonist: knownByProtagonist === true && knowers.length === 0 && fact.messageId >= 0,
                orphanNoKnower: knowers.length === 0
            };
            rawItems.push(item);
            if (item.isEpisode) epById.set(item.factId, item);
        }
        
        const topItems = [];
        for (const item of rawItems) {
            if (!item.isEpisode && item.consolidatedInto && item.consolidatedInto !== item.factId && epById.has(item.consolidatedInto)) {
                const ep = epById.get(item.consolidatedInto);
                ep.childFacts.push(item);
                if (item.hasRumor) ep.hasRumor = true;
                // Add knowers to parent without duplicates
                const existingIds = new Set(ep.knowers.map(k => k.id));
                for (const k of item.knowers) {
                    if (!existingIds.has(k.id)) {
                        ep.knowers.push(k);
                        existingIds.add(k.id);
                    }
                }
                ep.orphanNoKnower = ep.knowers.length === 0;
            } else {
                topItems.push(item);
            }
        }
        
        for (const ep of epById.values()) {
            if (ep.childFacts && ep.childFacts.length > 0) {
                ep.childFacts.sort((a, b) => a.messageId !== b.messageId ? a.messageId - b.messageId : a.orderIndex - b.orderIndex);
                const anyChildKnown = ep.childFacts.some(c => c.involvesProtagonist === true);
                ep.involvesProtagonist = anyChildKnown;
                ep.protagonistKnown = anyChildKnown;
                ep.soloProtagonist = anyChildKnown && ep.knowers.length === 0 && ep.messageId >= 0;
            }
        }
        
        topItems.sort((a, b) => a.messageId !== b.messageId ? a.messageId - b.messageId : a.orderIndex - b.orderIndex);
        
        return {
            items: topItems,
            totalCount: topItems.length,
            orphanCount: topItems.filter(i => i.orphanNoKnower).length,
            coreCount: topItems.filter(i => i.isCore).length
        };
    },
    inspectProtagonist() {
        const { userNames, protagonistName, protagonistId } = resolveProtagonistIdentity(getContext(), getContext()?.chat);
        const data = wandActions.inspectAllFacts();
        const items = data.items.filter(item => item.involvesProtagonist);
        return {
            npcId: '__USER__',
            protagonistId,
            name: protagonistName || '主角',
            items,
            totalCount: items.length,
            soloCount: items.filter(i => i.soloProtagonist).length,
            coreCount: items.filter(i => i.isCore).length
        };
    },
    inspectNpc(npcId) {
        const { userNames } = resolveProtagonistIdentity(getContext(), getContext()?.chat);
        let fallbackNpc = '';
        if (!npcId) {
            const active = resolveActiveNpc();
            if (active && !isUserIdentity(active, userNames)) {
                fallbackNpc = active;
            } else {
                for (const id of graph.npcs.keys()) {
                    if (!isUserIdentity(id, userNames)) {
                        fallbackNpc = id;
                        break;
                    }
                }
            }
        }
        const target = npcId || fallbackNpc || '';
        if (!target) return { npcId: '', name: '', aliases: [], abilities: [], items: [], unauthorizedSecretCount: 0 };
        const resolved = graph.resolveNpcId(target);
        const npcObj = graph.npcs.get(resolved);
        const edges = graph.knowledgeEdges.get(resolved) || new Map();
        const knowersByFact = new Map();
        for (const [kNpcId, kEdges] of graph.knowledgeEdges) {
            if (isUserIdentity(kNpcId, userNames)) continue;
            const kName = graph.npcs.get(kNpcId)?.name || kNpcId;
            for (const [kFactId, kEdge] of kEdges) {
                if (!knowersByFact.has(kFactId)) knowersByFact.set(kFactId, []);
                knowersByFact.get(kFactId).push({
                    id: kNpcId,
                    name: kName,
                    sourceType: kEdge.sourceType,
                    ...(kEdge.distortedContent && { distortedContent: kEdge.distortedContent }),
                    ...(kEdge.conflictRumor && { conflictRumor: kEdge.conflictRumor })
                });
            }
        }
        const rawItems = [];
        const epById = new Map();
        for (const [fid, edge] of edges) {
            const fact = graph.facts.get(fid);
            if (!fact) continue;
            const item = {
                factId: fact.id,
                shortId: fact.shortId || fact.id,
                messageId: fact.messageId,
                orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                storyTime: graph.normalizeStoryTime(fact.timestamp),
                content: fact.content,
                distortedContent: edge.distortedContent || null,
                entities: [...(fact.entities || [])],
                keywords: [...(fact.keywords || [])],
                isSecret: Boolean(fact.isSecret),
                isCore: Boolean(fact.isCore),
                isEpisode: Boolean(fact.isEpisode),
                ...(Array.isArray(fact.floorRange) && { floorRange: fact.floorRange }),
                ...(fact.timeRangeLabel && { timeRangeLabel: fact.timeRangeLabel }),
                ...(fact.consolidatedInto && { consolidatedInto: fact.consolidatedInto }),
                ...(Array.isArray(fact.childFactIds) && { childFactIds: [...fact.childFactIds] }),
                ...(fact.isEpisode && { childFacts: [] }),
                knowers: knowersByFact.get(fact.id) || [],
                sourceType: edge.sourceType,
                sourceNpc: edge.sourceNpc || null,
                learnedAtMsg: edge.learnedAtMsg,
                conflictRumor: edge.conflictRumor || null
            };
            rawItems.push(item);
            if (item.isEpisode) {
                epById.set(item.factId, item);
            }
        }
        const items = [];
        for (const item of rawItems) {
            if (!item.isEpisode && item.consolidatedInto && epById.has(item.consolidatedInto)) {
                const ep = epById.get(item.consolidatedInto);
                ep.childFacts.push(item);
                const existingIds = new Set((ep.knowers || []).map(k => k.id));
                for (const k of (item.knowers || [])) {
                    if (!existingIds.has(k.id)) {
                        ep.knowers.push(k);
                        existingIds.add(k.id);
                    }
                }
            } else {
                items.push(item);
            }
        }
        for (const ep of epById.values()) {
            ep.childFacts.sort((a, b) => (a.messageId - b.messageId) || ((a.orderIndex ?? 0) - (b.orderIndex ?? 0)));
        }
        items.sort((a, b) => (b.messageId - a.messageId) || ((b.orderIndex ?? 0) - (a.orderIndex ?? 0)) || (b.learnedAtMsg - a.learnedAtMsg));
        let unauthorizedSecretCount = 0;
        for (const fact of graph.facts.values()) {
            if (!fact.isSecret) continue;
            const edge = edges.get(fact.id);
            if (!edge || edge.distortedContent || edge.learnedAtMsg > fact.messageId) unauthorizedSecretCount++;
        }
        return {
            npcId: resolved,
            name: npcObj?.name || resolved,
            aliases: npcObj?.aliases || [],
            abilities: npcObj?.abilities || [],
            items,
            unauthorizedSecretCount
        };
    },
    async saveNpcMeta(npcId, { aliases = [], abilities = [] } = {}) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId) {
            throw Error('请先打开聊天');
        }
        if (backfillJob) {
            throw Error('回填期间不能修改角色信息，请等待当前记忆任务结束');
        }
        const res = await enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || activeGraphChatId !== chatId) return { cancelled: true };
            if (backfillJob) throw Error('回填期间不能修改角色信息，请等待当前记忆任务结束');
            const staged = new LongTermEpistemicGraph(embedder);
            staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
            const resolved = staged.resolveNpcId(npcId);
            if (!staged.npcs.has(resolved) || staged.isNpcArchived(resolved)) {
                throw Error('请先选择当前聊天的活跃角色');
            }
            const cleanAliases = Array.isArray(aliases) ? aliases.map(a => String(a).trim()).filter(Boolean) : [];
            const cleanAbilities = Array.isArray(abilities) ? abilities.map(a => String(a).trim()).filter(Boolean) : [];
            staged.setAliases(resolved, cleanAliases);
            staged.setAbilities(resolved, cleanAbilities);
            const nextData = staged.serialize({ binaryEmbeddings: true });
            await persistCurrentGraph(chatId, { serialized: nextData });
            if (currentChatId() !== chatId || activeGraphChatId !== chatId || backfillJob) return { cancelled: true };
            graph.deserialize(nextData);
            updateStatus();
            return {
                ok: true,
                chatId,
                npcId: resolved,
                aliases: [...(graph.npcs.get(resolved)?.aliases || [])],
                abilities: [...(graph.npcs.get(resolved)?.abilities || [])]
            };
        });
        if (!res?.ok) throw Error(res?.cancelled ? '当前聊天已切换，角色信息保存已取消' : '保存角色信息失败');
        return res;
    },
    async archiveNpc(npcId) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob) {
            throw Error('请先打开聊天并等待当前记忆任务结束');
        }
        const res = await enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || activeGraphChatId !== chatId) return { cancelled: true };
            const resolved = typeof graph.archiveNpc === 'function' ? graph.archiveNpc(npcId) : null;
            if (!resolved) return { ok: false, message: '角色不存在或无法归档' };
            await persistCurrentGraph(chatId);
            updateStatus();
            return { ok: true, chatId, npcId: resolved };
        });
        if (!res?.ok) throw Error(res?.cancelled ? '当前聊天已切换，归档已取消' : (res?.message || '归档失败'));
        refreshMemoryPanel();
        return res;
    },
    async restoreNpc(npcId) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob) {
            throw Error('请先打开聊天并等待当前记忆任务结束');
        }
        const res = await enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || activeGraphChatId !== chatId) return { cancelled: true };
            const resolved = typeof graph.restoreNpc === 'function' ? graph.restoreNpc(npcId) : null;
            if (!resolved) return { ok: false, message: '角色未归档或不存在' };
            await persistCurrentGraph(chatId);
            updateStatus();
            return { ok: true, chatId, npcId: resolved };
        });
        if (!res?.ok) throw Error(res?.cancelled ? '当前聊天已切换，恢复已取消' : (res?.message || '恢复失败'));
        refreshMemoryPanel();
        return res;
    },
    async deleteNpc(npcId) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob) {
            throw Error('请先打开聊天并等待当前记忆任务结束');
        }
        const res = await enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || activeGraphChatId !== chatId) return { cancelled: true };
            const s = getSettings();
            const curSpeaker = s.activeSpeaker ? String(s.activeSpeaker).trim() : '';
            const resolvedSpeakerBefore = curSpeaker ? graph.resolveNpcId(curSpeaker) : '';
            const result = typeof graph.deleteNpc === 'function' ? graph.deleteNpc(npcId) : null;
            if (!result) return { ok: false, message: '角色不存在或无法删除' };
            if (curSpeaker) {
                if (
                    curSpeaker.toLowerCase() === String(npcId).trim().toLowerCase() ||
                    resolvedSpeakerBefore === result.deletedNpcId ||
                    curSpeaker.toLowerCase() === result.deletedNpcId.toLowerCase()
                ) {
                    s.activeSpeaker = '';
                    persistSettings();
                }
            }
            await persistCurrentGraph(chatId);
            updateStatus();
            return { ok: true, chatId, ...result };
        });
        if (!res?.ok) throw Error(res?.cancelled ? '当前聊天已切换，删除角色已取消' : (res?.message || '删除角色失败'));
        refreshMemoryPanel();
        return res;
    },
    async renameNpc(oldId, newName) {
        const chatId = currentChatId();
        if (backfillJob) return { ok: false, reason: 'backfill_running' };
        if (!chatId || chatId !== activeGraphChatId) return { ok: false, reason: 'invalid_chat' };
        return enqueueGraphWrite(chatId, async () => {
            if (backfillJob) return { ok: false, reason: 'backfill_running' };
            if (!chatId || chatId !== activeGraphChatId) return { ok: false, reason: 'invalid_chat' };
            if (typeof graph.renameNpc !== 'function') return { ok: false, reason: 'unsupported' };
            const res = graph.renameNpc(oldId, newName);
            if (!res || res.ok === false) return res;
            const s = getSettings();
            let settingsChanged = false;
            if (s.pinnedNpc === res.oldId) {
                s.pinnedNpc = res.newId;
                settingsChanged = true;
            }
            if (s.selectedNpc === res.oldId) {
                s.selectedNpc = res.newId;
                settingsChanged = true;
            }
            const curSpeaker = s.activeSpeaker ? String(s.activeSpeaker).trim() : '';
            if (curSpeaker && (curSpeaker === res.oldId || curSpeaker.toLowerCase() === String(res.oldId).toLowerCase())) {
                s.activeSpeaker = res.newId;
                settingsChanged = true;
            }
            if (settingsChanged) persistSettings();
            await persistCurrentGraph(chatId);
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            return res;
        });
    },
    async createNpc({ name = '', aliases = [], abilities = [] } = {}) {
        const chatId = currentChatId();
        const npcName = String(name || '').trim();
        if (!npcName) throw Error('请填写角色名');
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            throw Error('请先打开聊天并等待当前记忆任务结束');
        }
        const res = await enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || activeGraphChatId !== chatId) return { cancelled: true };
            if (backfillJob) throw Error('回填期间不能新建角色，请等待当前记忆任务结束');
            const staged = new LongTermEpistemicGraph(embedder);
            staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
            if (staged.npcs.has(staged.resolveNpcId(npcName)) || staged.isNpcArchived(npcName)) {
                throw Error('角色已存在，可在角色列表查看或恢复');
            }
            const resolved = staged.registerNpc(npcName, npcName, []);
            const cleanAliases = Array.isArray(aliases) ? aliases.map(a => String(a).trim()).filter(Boolean) : [];
            if (cleanAliases.length) staged.setAliases(resolved, cleanAliases);
            if (Array.isArray(abilities) && abilities.length) staged.setAbilities(resolved, abilities);
            const nextData = staged.serialize({ binaryEmbeddings: true });
            await persistCurrentGraph(chatId, { serialized: nextData });
            if (currentChatId() !== chatId || activeGraphChatId !== chatId || backfillJob) return { cancelled: true };
            graph.deserialize(nextData);
            updateStatus();
            return { ok: true, chatId, npcId: resolved, name: npcName };
        });
        if (!res?.ok) throw Error(res?.cancelled ? '当前聊天已切换，新建角色已取消' : '新建角色失败');
        refreshMemoryPanel();
        return res;
    },
    async previewMergeNpc(sourceNpcId, targetNpcId) {
        const chatId = currentChatId();
        const request = ++mergeRequest;
        npcMergePreview = null;
        validateMergeChat(chatId, request);
        if (backfillJob) throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
        const preview = graph.previewMergeNpc(sourceNpcId, targetNpcId);
        validateMergeChat(chatId, request);
        npcMergePreview = { request, chatId, sourceId: preview.sourceId, targetId: preview.targetId };
        return { token: request, chatId, ...preview };
    },
    async confirmMergeNpc({ token, sourceId = '', targetId = '' } = {}) {
        const cache = npcMergePreview;
        if (!cache || token !== cache.request) throw Error('请先选择目标角色并预览合并信息');
        const { chatId } = cache;
        validateMergeChat(chatId, token);
        if (backfillJob) throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
        if (sourceId && graph.resolveNpcId(sourceId) !== cache.sourceId) {
            throw Error('待合并源角色已变化，请重新预览');
        }
        if (targetId && graph.resolveNpcId(targetId) !== cache.targetId) {
            throw Error('保留目标角色已变化，请重新预览');
        }
        const result = await enqueueGraphWrite(chatId, async () => {
            validateMergeChat(chatId, token);
            if (backfillJob) throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
            const staged = new LongTermEpistemicGraph(embedder);
            staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
            const merged = staged.mergeNpc(cache.sourceId, cache.targetId);
            const nextData = staged.serialize({ binaryEmbeddings: true });
            await persistCurrentGraph(chatId, { serialized: nextData });
            validateMergeChat(chatId, token);
            if (backfillJob) throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
            graph.deserialize(nextData);
            npcMergePreview = null;
            mergeRequest++;
            if (characterSeedPreview?.npcId === merged.sourceId) {
                characterSeedPreview = null;
                seedRequest++;
            }
            return { ...merged, chatId };
        });
        if (!result || result.cancelled) throw Error('当前聊天已切换，合并已取消');
        updateStatus();
        refreshMemoryPanel();
        return result;
    },
    async previewCharacterSeed(npcId) {
        const chatId = currentChatId();
        const request = ++seedRequest;
        characterSeedPreview = null;
        validateSeedChat(chatId, request);
        const resolvedNpcId = graph.resolveNpcId(npcId);
        if (!graph.npcs.has(resolvedNpcId) || isNpcArchivedSafe(resolvedNpcId)) throw Error('请先选择当前聊天的活跃角色');
        const entries = await listWorldbookSeedEntries(getContext());
        validateSeedChat(chatId, request);
        characterSeedPreview = { request, chatId, npcId: resolvedNpcId, entries };
        return { token: request, chatId, entries };
    },
    async importCharacterSeed({ token, index, excerpt, storyTime, knowers, kind }) {
        const cache = characterSeedPreview;
        if (!cache || token !== cache.request) throw Error('请重新预览当前角色的世界书');
        const { chatId, npcId } = cache;
        validateSeedChat(chatId, token);
        const entry = cache.entries[index];
        if (!entry || !Number.isInteger(index)) throw Error('请选择要导入的世界书条目');
        const preview = previewWorldbookSeed(entry, { subject: npcId, excerpt, storyTime, knowers, kind });
        const result = await enqueueGraphWrite(chatId, async () => {
            validateSeedChat(chatId, token);
            const resolvedSubject = graph.resolveNpcId(npcId);
            const resolvedKnowers = preview.knowers.map(id => graph.resolveNpcId(id));
            if (backfillJob || !graph.npcs.has(resolvedSubject) || isNpcArchivedSafe(resolvedSubject)) throw Error('请等待回填完成并选择活跃角色');
            if (resolvedKnowers.some(id => !graph.npcs.has(id) || isNpcArchivedSafe(id))) throw Error('请选择当前聊天的活跃知情角色');
            const res = await importWorldbookSeed(graph, { ...preview, subject: resolvedSubject, knowers: resolvedKnowers });
            if (res.imported) await persistCurrentGraph(chatId);
            validateSeedChat(chatId, token);
            return res;
        });
        if (!result || result.cancelled) throw Error('聊天已切换，导入已取消');
        updateStatus();
        refreshMemoryPanel();
        return result;
    },
    async deleteFact(factId) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.removeFact(factId);
            if (ok) await persistCurrentGraph(chatId);
            updateStatus();
            return ok;
        });
    },
    async revokeNpcFact(npcId, factId) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.revokeKnowledge(npcId, factId);
            if (ok) await persistCurrentGraph(chatId);
            updateStatus();
            return ok;
        });
    },
    async toggleFactCore(factId, isCore) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== activeGraphChatId || backfillJob) return { ok: false, factId, isCore: false };
        return enqueueGraphWrite(chatId, async () => {
            const nextCore = Boolean(isCore);
            const ok = graph.setFactCore(factId, nextCore);
            if (ok) await persistCurrentGraph(chatId);
            updateStatus();
            return { ok, factId, isCore: ok ? nextCore : false };
        });
    },
    async setFactProtagonistKnown(factId, known) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            if (typeof graph.setFactProtagonistKnown !== 'function') {
                return { ok: false, reason: 'unsupported' };
            }
            const nextKnown = Boolean(known);
            const res = graph.setFactProtagonistKnown(factId, nextKnown);
            if (!res || res.ok === false) return { ok: false, reason: res?.reason || 'fact_not_found', factId, protagonistKnown: nextKnown };
            await persistCurrentGraph(chatId);
            renderStatusBar();
            updateStatus();
            return { ok: true, factId, protagonistKnown: nextKnown };
        });
    },
    async updateFact(chatIdOrFactId, factIdOrPatch, maybePatch) {
        let chatId = chatIdOrFactId;
        let factId = factIdOrPatch;
        let patch = maybePatch;
        if (maybePatch === undefined && factIdOrPatch && typeof factIdOrPatch === 'object') {
            chatId = currentChatId();
            factId = chatIdOrFactId;
            patch = factIdOrPatch;
        }
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const res = graph.updateFact(factId, patch);
            if (!res?.ok) return res;
            if (res.contentChanged && embedder?.enabled && embedder?.spaceId) {
                try {
                    const vec = await embedder.embedText(res.fact.content);
                    if (vec && vec.length) {
                        res.fact.embedding = new Float32Array(vec);
                        res.fact.embeddingSpace = embedder.spaceId;
                    } else {
                        res.fact.embedding = null;
                        res.fact.embeddingSpace = null;
                    }
                } catch (err) {
                    res.fact.embedding = null;
                    res.fact.embeddingSpace = null;
                    console.warn(MODULE, '重算单条事实向量失败，已降级为空向量:', err);
                }
            }
            if (res.distortedChanged && embedder?.enabled && typeof graph.ensureDistortedEmbeddings === 'function') {
                try {
                    await graph.ensureDistortedEmbeddings();
                } catch (err) {
                    console.warn(MODULE, '重算失真认知边向量失败，已降级:', err);
                }
            }
            await persistCurrentGraph(chatId);
            updateStatus();
            return {
                ok: true,
                factId: res.fact?.id || factId,
                contentChanged: res.contentChanged,
                distortedChanged: res.distortedChanged,
                parentUpdated: res.parentUpdated,
                ...(res.knowers ? { knowers: res.knowers } : {})
            };
        });
    },
    async updateFactKnowers(chatIdOrFactId, factIdOrKnowers, maybeKnowers) {
        let chatId = chatIdOrFactId;
        let factId = factIdOrKnowers;
        let knowers = maybeKnowers;
        if (maybeKnowers === undefined && Array.isArray(factIdOrKnowers)) {
            chatId = currentChatId();
            factId = chatIdOrFactId;
            knowers = factIdOrKnowers;
        }
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const res = graph.updateFactKnowers(factId, knowers);
            if (!res) return { ok: false, reason: 'not_found' };
            await persistCurrentGraph(chatId);
            updateStatus();
            refreshMemoryPanel();
            return {
                ok: true,
                ...res
            };
        });
    },
    async setStatusOverride(chatIdOrNpcId, npcIdOrField, fieldOrValue, maybeValue) {
        let chatId = chatIdOrNpcId;
        let npcId = npcIdOrField;
        let field = fieldOrValue;
        let value = maybeValue;
        if (arguments.length === 3) {
            chatId = currentChatId();
            npcId = chatIdOrNpcId;
            field = npcIdOrField;
            value = fieldOrValue;
        }
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const { userNames } = resolveProtagonistIdentity(getContext(), getContext()?.chat);
            const targetNpcId = (npcId === '__USER__' || isUserIdentity(npcId, userNames)) ? '__USER__' : npcId;
            const res = graph.setManualStatusOverride(targetNpcId, field, value);
            if (!res?.ok) return res;
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            await persistCurrentGraph(chatId);
            if (mounted && currentChatId() === chatId) {
                updateStatus();
            }
            return res;
        });
    },
    async clearStatusOverride(arg1, arg2, arg3) {
        let chatId = arg1;
        let npcId = arg2;
        let field = arg3;
        if (arguments.length === 2 && STATUS_FIELDS.includes(arg2) && arg1 !== activeGraphChatId) {
            chatId = currentChatId();
            npcId = arg1;
            field = arg2;
        } else if (arguments.length === 1) {
            chatId = currentChatId();
            npcId = arg1;
            field = null;
        }
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const { userNames } = resolveProtagonistIdentity(getContext(), getContext()?.chat);
            let cleared = false;
            if (npcId === '__USER__' || isProtagonistOrUserIdentity(npcId, userNames, graph)) {
                for (const uid of userNames) {
                    if (graph.clearManualStatusOverride(uid, field, userNames)) cleared = true;
                }
                if (graph.clearManualStatusOverride('__USER__', field, userNames)) cleared = true;
                if (npcId !== '__USER__' && graph.clearManualStatusOverride(npcId, field, userNames)) cleared = true;
            } else {
                cleared = graph.clearManualStatusOverride(npcId, field, userNames);
            }
            if (cleared) {
                if (mounted && currentChatId() === chatId) {
                    renderStatusBar();
                    updateStatus();
                }
                await persistCurrentGraph(chatId);
            }
            if (mounted && currentChatId() === chatId) {
                updateStatus();
            }
            return { ok: Boolean(cleared), npcId: graph.resolveNpcId(npcId), field: field || null };
        });
    },
    async clearAllManualOverrides() {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            let clearedStatusFields = 0;
            let clearedRelations = 0;
            if (typeof graph.clearAllManualOverrides === 'function') {
                const res = graph.clearAllManualOverrides() || {};
                clearedStatusFields = Number(res.clearedStatusFields) || 0;
                clearedRelations = Number(res.clearedRelations) || 0;
            } else {
                if (graph.statusOverrides instanceof Map) {
                    for (const fieldMap of graph.statusOverrides.values()) {
                        if (fieldMap && typeof fieldMap === 'object') {
                            clearedStatusFields += Object.keys(fieldMap).length;
                        }
                    }
                    graph.statusOverrides.clear();
                }
                if (graph.relationOverrides instanceof Map) {
                    clearedRelations = graph.relationOverrides.size;
                    graph.relationOverrides.clear();
                }
            }
            await persistCurrentGraph(chatId);
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            return { ok: true, clearedStatusFields, clearedRelations };
        });
    },
    async setStatusOverridesBatch(chatIdOrNpcId, npcIdOrPatch, maybePatch) {
        let chatId = chatIdOrNpcId;
        let npcId = npcIdOrPatch;
        let patch = maybePatch;
        if (arguments.length === 2) {
            chatId = currentChatId();
            npcId = chatIdOrNpcId;
            patch = npcIdOrPatch;
        }
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const { userNames } = resolveProtagonistIdentity(getContext(), getContext()?.chat);
            const targetNpcId = (npcId === '__USER__' || isUserIdentity(npcId, userNames)) ? '__USER__' : npcId;
            const res = graph.setManualStatusOverridesBatch(targetNpcId, patch);
            if (!res?.ok) return res;
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            await persistCurrentGraph(chatId);
            if (mounted && currentChatId() === chatId) {
                updateStatus();
            }
            return res;
        });
    },
    getStatusSnapshot() {
        const ctx = getContext();
        const scenePart = getSceneParticipation(ctx?.chat);
        const { userNames, protagonistName, protagonistId } = resolveProtagonistIdentity(ctx, ctx?.chat);
        const snap = typeof graph.getEffectiveStatusSnapshot === 'function'
            ? graph.getEffectiveStatusSnapshot({
                sceneParticipation: scenePart?.present,
                protagonistName,
                userNames
            })
            : null;
        const normalizedProtagonistName = protagonistName || snap?.protagonist?.name || '主角';
        const protagonist = snap?.protagonist
            ? {
                ...snap.protagonist,
                id: snap.protagonist.id || protagonistId || '__USER__',
                name: normalizedProtagonistName
            }
            : {
                id: protagonistId || '__USER__',
                name: normalizedProtagonistName,
                isProtagonist: true,
                location: snap?.location || '',
                locationInherited: Boolean(snap?.location),
                state: '',
                mood: '',
                outfit: '',
                goal: '',
                items: '',
                personality: '',
                overriddenFields: [],
                coreFacts: [],
                hasStatusData: false,
                relationCount: 0
            };
        const isProtagonistRef = (id) => (
            id === '__USER__' ||
            isProtagonistOrUserIdentity(id, userNames, graph)
        );
        const resolveDisplayName = (id) => {
            if (isProtagonistRef(id)) return normalizedProtagonistName;
            const resolved = graph.resolveNpcId(id);
            return graph.npcs.get(resolved)?.name || resolved || id;
        };
        const relations = Array.isArray(snap?.relations)
            ? snap.relations.map(rel => ({
                ...rel,
                fromName: resolveDisplayName(rel.from),
                toName: resolveDisplayName(rel.to)
            }))
            : [];
        return {
            storyTime: snap?.storyTime || graph.timeAnchor?.currentLabel || '',
            location: snap?.location || '',
            maxFloor: snap?.maxFloor ?? 0,
            protagonist,
            npcs: Array.isArray(snap?.npcs) ? snap.npcs : [],
            presentNpcIds: Array.isArray(snap?.presentNpcIds) ? snap.presentNpcIds : (scenePart?.present || []),
            relations,
            coreFacts: Array.isArray(snap?.coreFacts) ? snap.coreFacts : []
        };
    },
    async upsertRelation(from, to, label) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const ctx = getContext();
            const { userNames } = resolveProtagonistIdentity(ctx, ctx?.chat);
            const normFrom = (from === '__USER__' || isProtagonistOrUserIdentity(from, userNames, graph)) ? '__USER__' : from;
            const normTo = (to === '__USER__' || isProtagonistOrUserIdentity(to, userNames, graph)) ? '__USER__' : to;
            const res = graph.upsertManualRelation(normFrom, normTo, label);
            if (!res?.ok) return res;
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            await persistCurrentGraph(chatId);
            if (mounted && currentChatId() === chatId) {
                updateStatus();
            }
            return res;
        });
    },
    async deleteRelation(from, to) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const ctx = getContext();
            const { userNames } = resolveProtagonistIdentity(ctx, ctx?.chat);
            const normFrom = (from === '__USER__' || isProtagonistOrUserIdentity(from, userNames, graph)) ? '__USER__' : from;
            const normTo = (to === '__USER__' || isProtagonistOrUserIdentity(to, userNames, graph)) ? '__USER__' : to;
            const res = graph.deleteManualRelation(normFrom, normTo);
            if (!res?.ok) return res;
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            await persistCurrentGraph(chatId);
            if (mounted && currentChatId() === chatId) {
                updateStatus();
            }
            return res;
        });
    },
    async clearRelationOverride(from, to) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const ctx = getContext();
            const { userNames } = resolveProtagonistIdentity(ctx, ctx?.chat);
            const normFrom = (from === '__USER__' || isProtagonistOrUserIdentity(from, userNames, graph)) ? '__USER__' : from;
            const normTo = (to === '__USER__' || isProtagonistOrUserIdentity(to, userNames, graph)) ? '__USER__' : to;
            const cleared = graph.clearManualRelationOverride(normFrom, normTo);
            if (cleared) {
                if (mounted && currentChatId() === chatId) {
                    renderStatusBar();
                    updateStatus();
                }
                await persistCurrentGraph(chatId);
            }
            if (mounted && currentChatId() === chatId) {
                updateStatus();
            }
            return {
                ok: Boolean(cleared),
                from: normFrom === '__USER__' ? '__USER__' : graph.resolveNpcId(normFrom),
                to: normTo === '__USER__' ? '__USER__' : graph.resolveNpcId(normTo)
            };
        });
    },
    async setNpcPresence(npcId, present) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        const ctx = getContext();
        const currentFloor = Math.max(0, (Array.isArray(ctx?.chat) ? ctx.chat.length : 1) - 1);
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const res = graph.setManualNpcPresence(npcId, present, currentFloor);
            if (!res?.ok) return res;
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            await persistCurrentGraph(chatId);
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            return res;
        });
    },
    async clearAllPresence() {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        const ctx = getContext();
        const currentFloor = Math.max(0, (Array.isArray(ctx?.chat) ? ctx.chat.length : 1) - 1);
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const res = graph.clearCurrentPresence(currentFloor);
            if (!res?.ok) return res;
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            await persistCurrentGraph(chatId);
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            return res;
        });
    },
    async inferPresenceFromLatestFloor() {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
        }
        const ctx = getContext();
        return enqueueGraphWrite(chatId, async () => {
            if (!chatId || chatId !== activeGraphChatId || backfillJob) {
                return { ok: false, reason: backfillJob ? 'backfill_running' : 'invalid_chat' };
            }
            const inferred = inferLatestFloorPresenceFromChat(ctx?.chat, graph);
            if (!inferred?.ok) return inferred;
            const baseMaxFloor = typeof graph._getMaxPresenceOrEventFloor === 'function'
                ? graph._getMaxPresenceOrEventFloor()
                : 0;
            const targetFloor = Math.max(inferred.floor, baseMaxFloor);
            graph.messagePresence.set(targetFloor, new Set(inferred.presentNpcIds));
            await persistCurrentGraph(chatId);
            if (mounted && currentChatId() === chatId) {
                renderStatusBar();
                updateStatus();
            }
            return {
                ok: true,
                floor: targetFloor,
                presentNpcIds: [...inferred.presentNpcIds]
            };
        });
    },
    async setStatusBarEnabled(enabled) {
        const nextEnabled = Boolean(enabled);
        await wandActions.saveConfig({ statusBarEnabled: nextEnabled });
        return { ok: true, statusBarEnabled: nextEnabled };
    },
    resetStatusBarFloatingPosition() {
        statusBarController?.resetFloatingPosition?.();
        return { ok: true };
    },
    getConsolidationPreview() {
        const ctx = getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const currentMsgId = chat.length > 0 ? chat.length - 1 : Infinity;
        const s = getSettings();
        const keepRecentFloors = Math.max(4, Number(s.recentWindowSize) || 16);
        const inlineConsolidateEnabled = s.inlineConsolidateEnabled !== false;
        const followState = resolveFollowState(ctx, chat);
        const targetNpcs = Array.isArray(followState?.targetNpcs) ? followState.targetNpcs : null;

        let visibleFullFloors = null;
        if (chat.length > 0) {
            const rawCutoff = Math.max(0, chat.length - keepRecentFloors);
            const cutoff = s.steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
            const sourceFloors = typeof graph.sourceFloors === 'function' ? graph.sourceFloors(chat, chat) : null;
            visibleFullFloors = computeVisibleFullFloors(chat, sourceFloors, chat, cutoff, followState?.resolvedNpc, followState?.isSceneMode, s, graph);
        }

        const allGroups = typeof graph.findPendingConsolidationGroups === 'function'
            ? graph.findPendingConsolidationGroups({ visibleFullFloors, currentMsgId, includeCooldown: true })
            : [];

        const summary = typeof graph.summarizePendingConsolidationGroups === 'function'
            ? graph.summarizePendingConsolidationGroups(allGroups, { targetNpcs, inlineConsolidateEnabled })
            : {
                pendingGroups: allGroups,
                pendingCount: allGroups.length,
                pendingFactsCount: allGroups.reduce((sum, g) => sum + (g.facts?.length || 0), 0),
                autoEligibleCount: allGroups.filter(g => !g.cooledDown).length,
                sceneDeferredCount: 0,
                cooledDownCount: allGroups.filter(g => g.cooledDown).length,
                inlineDisabledCount: inlineConsolidateEnabled ? 0 : allGroups.length,
                inlineConsolidateEnabled
            };

        return {
            totalGroups: allGroups.length,
            totalFacts: summary.pendingFactsCount,
            groups: allGroups,
            pendingGroups: allGroups,
            pendingCount: allGroups.length,
            pendingFactsCount: summary.pendingFactsCount,
            autoEligibleCount: summary.autoEligibleCount,
            sceneDeferredCount: summary.sceneDeferredCount,
            cooledDownCount: summary.cooledDownCount,
            inlineDisabledCount: summary.inlineDisabledCount,
            inlineConsolidateEnabled,
            keepRecentFloors
        };
    },
    async runEpisodeConsolidation(onProgress) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) throw Error('请先打开聊天');
        if (backfillJob) throw Error('回填期间不能合并整理，请等待当前记忆任务结束');
        if (typeof runBatchEpisodeConsolidation !== 'function') {
            throw Error('当前环境不支持批量合并整理');
        }
        const ctx = getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const currentMsgId = chat.length > 0 ? chat.length - 1 : Infinity;
        const s = getSettings();
        const followState = resolveFollowState(ctx, chat);

        let visibleFullFloors = null;
        if (chat.length > 0) {
            const keepRecentFloors = Math.max(4, Number(s.recentWindowSize) || 16);
            const rawCutoff = Math.max(0, chat.length - keepRecentFloors);
            const cutoff = s.steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
            const sourceFloors = typeof graph.sourceFloors === 'function' ? graph.sourceFloors(chat, chat) : null;
            visibleFullFloors = computeVisibleFullFloors(chat, sourceFloors, chat, cutoff, followState?.resolvedNpc, followState?.isSceneMode, s, graph);
        }

        const res = await enqueueGraphWrite(chatId, async () => {
            if (typeof graph.clearConsolidationCooldown === 'function') {
                graph.clearConsolidationCooldown();
            }
            const staged = new LongTermEpistemicGraph(embedder);
            staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
            if (typeof staged.clearConsolidationCooldown === 'function') {
                staged.clearConsolidationCooldown();
            }
            const result = await runBatchEpisodeConsolidation({
                graph: staged,
                visibleFullFloors,
                currentMsgId,
                includeCooldown: true,
                providerSettings: s.summaryApi,
                ctx,
                onProgress,
                onRpmWait: info => {
                    const msg = formatRpmWaitMessage(info);
                    setMemoryProgress(msg);
                    onProgress?.({ message: msg });
                },
                timeoutMs: resolveSummaryTimeoutMs(getSettings())
            });
            if (result.consolidatedCount > 0) {
                const nextData = staged.serialize({ binaryEmbeddings: true });
                await persistCurrentGraph(chatId, { serialized: nextData });
                if (currentChatId() === chatId && activeGraphChatId === chatId) {
                    graph.deserialize(nextData);
                }
            }
            if (typeof graph.clearConsolidationCooldown === 'function') {
                graph.clearConsolidationCooldown();
            }
            return result;
        });
        updateStatus();
        return res;
    },
    resetConsolidationCooldown(groupKey = null) {
        const cleared = typeof graph.clearConsolidationCooldown === 'function'
            ? graph.clearConsolidationCooldown(groupKey)
            : 0;
        const preview = wandActions.getConsolidationPreview();
        updateStatus();
        return { ok: true, cleared, preview };
    },
    async unconsolidateEpisode(factId) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.unconsolidateEpisode(factId);
            if (ok) await persistCurrentGraph(chatId);
            updateStatus();
            return ok;
        });
    },
    async bindLegacyVectors({ force = false } = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { status: 'skipped', ok: false, noticeKind: 'muted', message: '当前状态无需认领旧向量。' };
        }
        if (!embedder.enabled) throw Error('请先配置并保存向量 API');
        if (force) {
            return enqueueGraphWrite(chatId, async () => {
                const bound = graph.bindLegacyEmbeddingSpace(embedder.spaceId);
                if (bound > 0) await persistCurrentGraph(chatId, { syncBackend: false });
                lastProbeStatus = `forced (${bound})`;
                updateStatus();
                return {
                    status: 'matched',
                    ok: true,
                    noticeKind: 'ok',
                    bound,
                    message: bound > 0 ? `已强制沿用当前向量空间（认领 ${bound} 条）。` : '当前没有需要认领的旧向量。'
                };
            });
        }
        const legacy = graph.getLegacyUnboundVectors();
        if (!legacy.length) {
            return { status: 'skipped', ok: false, noticeKind: 'muted', message: '当前没有未绑定空间的旧向量。' };
        }
        const samples = legacy.slice(0, 3).map(v => ({ text: v.content, embedding: v.embedding }));
        const res = await embedder.probeLegacySpace(samples);
        if (res?.status === 'matched' && res.spaceId) {
            let bound = 0;
            await enqueueGraphWrite(chatId, async () => {
                bound = graph.bindLegacyEmbeddingSpace(res.spaceId);
                if (bound > 0) await persistCurrentGraph(chatId, { syncBackend: false });
                lastProbeStatus = `matched (${bound})`;
                updateStatus();
            });
            return { ...res, ok: true, noticeKind: 'ok', bound, message: `探针匹配成功，已认领 ${bound} 条旧向量。` };
        }
        lastProbeStatus = res?.status ? `${res.status}${res.reason ? ':' + res.reason : ''}` : 'skipped';
        refreshMemoryPanel();
        if (res?.status === 'mismatch') {
            return {
                ...res,
                ok: false,
                noticeKind: 'warn',
                message: `旧向量与当前向量空间不匹配（${res.reason || '相似度不足'}），请点击「为旧记忆补齐向量」重新生成。`
            };
        }
        if (res?.status === 'error') {
            return {
                ...res,
                ok: false,
                noticeKind: 'error',
                message: `旧向量探针校验失败：${res.reason || '请求异常'}`
            };
        }
        return { ...(res || { status: 'skipped' }), ok: false, noticeKind: 'muted', message: '未执行旧向量认领。' };
    },
    exportGraphFile({ includeEmbeddings = false } = {}) {
        const ctx = getContext();
        const isGroup = Boolean(ctx?.groupId);
        const groupName = isGroup ? (ctx?.groups?.find(g => String(g?.id) === String(ctx.groupId))?.name || '') : '';
        const characterName = !isGroup ? (ctx?.name2 || ctx?.characters?.[ctx?.characterId]?.name || '') : '';
        const chatId = currentChatId();
        return {
            filename: buildExportFilename({ chatId, characterName, groupName, isGroup }),
            json: exportGraphJson({ includeEmbeddings })
        };
    },
    async importGraphFile(jsonText) {
        if (backfillJob) throw Error('回填期间不能导入图谱');
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) throw Error('请先打开聊天');
        const text = String(jsonText || '').trim();
        if (!text) throw Error('导入内容为空');
        if (typeof isShujukuTableData === 'function' && isShujukuTableData(text)) {
            return {
                ok: false,
                isShujukuFormat: true,
                message: '检测到这是龙血玄黄数据库导出的 JSON，请在下方「从龙血数据库导入」区域导入以预览并选择映射模式。'
            };
        }
        const res = await enqueueGraphWrite(chatId, async () => {
            const imported = await importGraphJson(text, graph);
            await persistCurrentGraph(chatId);
            return imported;
        });
        if (!res) throw Error('当前聊天已切换，导入已取消');
        updateStatus();
        return res;
    },
    detectShujukuSources() {
        const online = detectShujukuOnlineApi(globalThis);
        const ctx = getContext();
        const chatRes = extractShujukuFromChat(ctx?.chat || []);
        return {
            onlineAvailable: online.available,
            hasHistoryContext: online.hasHistoryContext,
            chatAvailable: chatRes.ok,
            chatIsolationKeys: chatRes.availableIsolationKeys || [],
            chatSnapshotFloor: chatRes.snapshotFloor ?? -1,
            chatWarnings: chatRes.warnings || []
        };
    },
    previewShujukuImport({ source = 'online', rawJson = '', isolationKey } = {}) {
        const ctx = getContext();
        let extracted;
        if (source === 'online') {
            extracted = extractShujukuFromOnlineApi(globalThis);
        } else if (source === 'chat') {
            extracted = extractShujukuFromChat(ctx?.chat || [], { isolationKey });
        } else if (source === 'json') {
            extracted = parseShujukuJson(rawJson);
        } else {
            return { ok: false, error: `未知导入通道：${source}`, sheets: [], warnings: [] };
        }
        if (!extracted?.ok) {
            return {
                ok: false,
                source: extracted?.source || source,
                error: extracted?.error || '读取龙血数据库失败',
                warnings: extracted?.warnings || [],
                availableIsolationKeys: extracted?.availableIsolationKeys || [],
                snapshotFloor: extracted?.snapshotFloor ?? -1,
                sheets: []
            };
        }
        const protagonistProfile = resolveProtagonistProfile(ctx, ctx?.chat);
        const preview = buildShujukuImportPreview(extracted.data, { protagonistName: protagonistProfile.name });
        return {
            ...preview,
            source: extracted.source,
            isolationKey: extracted.isolationKey || '',
            availableIsolationKeys: extracted.availableIsolationKeys || [],
            snapshotFloor: extracted.snapshotFloor ?? -1,
            warnings: [...(extracted.warnings || []), ...(preview.warnings || [])]
        };
    },
    async runShujukuImport({ source = 'online', rawJson = '', isolationKey, selectedSheetKeys = null, mode = 'direct', knowerMode = 'mentioned', presenceMode = undefined, syncPresence = undefined, createEpisodes = true } = {}, onProgress = null) {
        if (backfillJob) throw Error('回填期间不能导入龙血数据库');
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) throw Error('请先打开聊天');

        const ctx = getContext();
        let extracted;
        if (source === 'online') {
            extracted = extractShujukuFromOnlineApi(globalThis);
        } else if (source === 'chat') {
            extracted = extractShujukuFromChat(ctx?.chat || [], { isolationKey });
        } else if (source === 'json') {
            extracted = parseShujukuJson(rawJson);
        } else {
            throw Error(`未知导入通道：${source}`);
        }
        if (!extracted?.ok || !extracted.data) {
            throw Error(extracted?.error || '读取龙血数据库失败');
        }

        const tableData = extracted.data;
        const protagonistProfile = resolveProtagonistProfile(ctx, ctx?.chat);
        const currentFloor = Math.max(0, (Array.isArray(ctx?.chat) ? ctx.chat.length : 1) - 1);
        const effectivePresenceMode = (presenceMode === 'auto_latest' || presenceMode === 'all_absent' || presenceMode === 'table_flag')
            ? presenceMode
            : (typeof syncPresence === 'boolean' ? (syncPresence ? 'table_flag' : 'all_absent') : 'auto_latest');

        if (mode === 'direct') {
            onProgress?.({ stage: 'direct', current: 1, total: 1, message: '正在执行 0 Token 极速直导…' });
            const receipt = await enqueueGraphWrite(chatId, async () => {
                const res = await applyShujukuDirectImport(graph, tableData, {
                    selectedSheetKeys,
                    knowerMode,
                    protagonistName: protagonistProfile.name,
                    currentFloor,
                    presenceMode: effectivePresenceMode,
                    rawChat: ctx?.chat,
                    syncPresence: typeof syncPresence === 'boolean' ? syncPresence : effectivePresenceMode === 'table_flag'
                });
                await persistCurrentGraph(chatId);
                return res;
            });
            if (!receipt) throw Error('当前聊天已切换，导入已取消');
            renderStatusBar();
            updateStatus();
            return {
                ...receipt,
                source: extracted.source,
                isolationKey: extracted.isolationKey || '',
                warnings: [...(extracted.warnings || []), ...(receipt.warnings || [])]
            };
        }

        // mode === 'ai': 先对结构化表走 0 Token 直导建立基座，再对纪要/任务/自定义表走 AI 智能补知情边界
        const allSheetKeys = Object.keys(tableData).filter(k => k !== 'mate' && tableData[k] && typeof tableData[k] === 'object' && typeof tableData[k].name === 'string');
        const selectedSet = Array.isArray(selectedSheetKeys) ? new Set(selectedSheetKeys.map(String)) : new Set(allSheetKeys);
        const structuredCategories = new Set(['global', 'protagonist', 'skills', 'inventory', 'npcs', 'relations']);
        const structuredKeys = [...selectedSet].filter(k => tableData[k] && structuredCategories.has(classifyShujukuSheet(k, tableData[k])));

        onProgress?.({ stage: 'direct', current: 0, total: 1, message: '第 1 步：正在直导主角、NPC 与全局状态基座…' });
        const directReceipt = await enqueueGraphWrite(chatId, async () => {
            const res = await applyShujukuDirectImport(graph, tableData, {
                selectedSheetKeys: structuredKeys,
                knowerMode,
                protagonistName: protagonistProfile.name,
                currentFloor,
                presenceMode: effectivePresenceMode,
                rawChat: ctx?.chat,
                syncPresence: typeof syncPresence === 'boolean' ? syncPresence : effectivePresenceMode === 'table_flag'
            });
            await persistCurrentGraph(chatId);
            return res;
        });
        if (!directReceipt) throw Error('当前聊天已切换，导入已取消');
        renderStatusBar();
        updateStatus();

        const batches = buildShujukuAiBatches(tableData, {
            selectedSheetKeys: [...selectedSet],
            graph
        });
        if (!batches.length) {
            return {
                ...directReceipt,
                mode: 'ai',
                source: extracted.source,
                isolationKey: extracted.isolationKey || '',
                aiBatchesTotal: 0,
                aiBatchesSucceeded: 0,
                aiBatchesFailed: 0,
                aiEpisodesCreated: 0,
                aiErrors: [],
                warnings: [...(extracted.warnings || []), ...(directReceipt.warnings || [])]
            };
        }

        const rules = buildBackfillExtractionRules({
            protagonistName: protagonistProfile.name,
            protagonistPersona: protagonistProfile.persona
        });
        const apiCfg = getSettings().summaryApi || { mode: 'tavern' };
        const sysPrompt = buildBackfillSystemPrompt(rules, {
            mode: apiCfg.mode,
            customSystemPrefix: apiCfg.customSystemPrefix
        });

        let aiBatchesSucceeded = 0;
        let aiBatchesFailed = 0;
        let aiFactsImported = 0;
        let aiEpisodesCreated = 0;
        const aiErrors = [];

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
            const batch = batches[bIdx];
            onProgress?.({
                stage: 'ai',
                current: bIdx + 1,
                total: batches.length,
                message: `第 2 步：AI 智能补全知情边界（第 ${bIdx + 1}/${batches.length} 批）…`
            });
            try {
                const prompt = buildEscapedBackfillPrompt(batch, {
                    protagonistName: protagonistProfile.name,
                    protagonistPersona: protagonistProfile.persona
                });
                const rawOut = await generateSummary(apiCfg, {
                    systemPrompt: sysPrompt,
                    prompt,
                    op: 'backfill',
                    timeoutMs: resolveSummaryTimeoutMs(getSettings()),
                    onRpmWait: info => onProgress?.({
                        stage: 'ai',
                        current: bIdx + 1,
                        total: batches.length,
                        message: formatRpmWaitMessage(info)
                    })
                }, ctx);
                const decoded = decodeBatch(rawOut, batch, {
                    fallbackStoryTime: graph.timeAnchor?.currentLabel || directReceipt.storyTime || '',
                    hasKnownFact: (npc, id) => {
                        const resolvedNpc = graph.resolveNpcId(npc);
                        const fact = graph.resolveFactRef(id);
                        return Boolean(fact && graph.knowledgeEdges.get(resolvedNpc)?.has(fact.id));
                    }
                });
                const batchSaved = await enqueueGraphWrite(chatId, async () => {
                    let count = 0;
                    let batchEpisodes = 0;
                    for (const item of decoded) {
                        if (!item?.event) continue;
                        item.event.messageId = -1;
                        item.event.acuAiKey = item.event.id;
                        delete item.event.backfill;
                        for (const f of (item.facts || [])) {
                            if (f && typeof f === 'object') f.messageId = -1;
                        }
                        if (Array.isArray(item.event.participants)) {
                            item.event.participants = item.event.participants.filter(
                                p => !isProtagonistOrUserIdentity(p, protagonistProfile.userNames, graph)
                            );
                        }
                        if (Array.isArray(item.epistemicGrants)) {
                            item.epistemicGrants = item.epistemicGrants
                                .filter(g => !isProtagonistOrUserIdentity(g?.npcId, protagonistProfile.userNames, graph))
                                .map(g => (g && typeof g === 'object' ? { ...g, learnedAtMsg: -1 } : g));
                        }
                        const wbKnowers = (item.epistemicGrants || [])
                            .filter(g => g?.sourceType === 'WORLD_BOOK' && g.npcId)
                            .map(g => g.npcId);
                        if (wbKnowers.length > 0 && !item.event.worldbookSeed) {
                            item.event.worldbookSeed = { knowers: wbKnowers };
                        }
                        await graph.ingestEvent(item);
                        const itemFacts = Array.isArray(item.facts) ? item.facts : [];
                        count += itemFacts.length;
                        if (createEpisodes !== false && typeof graph.applyEpisodeConsolidation === 'function') {
                            const groups = new Map();
                            for (const rawF of itemFacts) {
                                const f = rawF?.id ? graph.facts.get(rawF.id) : null;
                                if (!f || f.isCore || f.isEpisode || f.consolidatedInto) continue;
                                const sig = graph.computeFactKnowersSignature(f.id) || '__NONE__';
                                const pk = f.protagonistKnown === false ? '0' : '1';
                                const key = `${sig}|${pk}`;
                                if (!groups.has(key)) groups.set(key, []);
                                groups.get(key).push(f);
                            }
                            for (const groupFacts of groups.values()) {
                                if (groupFacts.length < 2) continue;
                                const rawEvSum = typeof item.event.summary === 'string' ? item.event.summary.trim() : '';
                                const isPlaceholder = !rawEvSum || /^(无|暂无|无摘要|待补充|N\/A|none|null|-+)$/i.test(rawEvSum);
                                let epSummary = (!isPlaceholder && rawEvSum.length >= 10)
                                    ? rawEvSum
                                    : groupFacts.slice(0, 2).map(gf => String(gf.content || '').trim()).filter(Boolean).join('；');
                                if (!epSummary) continue;
                                if (epSummary.length < 10) {
                                    epSummary = `[纪要摘要] ${epSummary}`;
                                }
                                if (epSummary.length > 120) {
                                    epSummary = epSummary.slice(0, 120);
                                }
                                const ep = graph.applyEpisodeConsolidation({
                                    childIds: groupFacts.map(gf => gf.id),
                                    summary: epSummary,
                                    timestamp: item.event.timestamp || '',
                                    timeRange: item.event.timestamp || '',
                                    location: item.event.location || '',
                                    allowNoNpcKnowers: true
                                });
                                if (ep) batchEpisodes++;
                            }
                        }
                    }
                    await persistCurrentGraph(chatId);
                    return { count, batchEpisodes };
                });
                if (!batchSaved) {
                    throw Error('当前聊天已切换，导入已取消');
                }
                aiFactsImported += batchSaved.count;
                aiEpisodesCreated += batchSaved.batchEpisodes;
                aiBatchesSucceeded++;
                renderStatusBar();
                updateStatus();
            } catch (err) {
                aiBatchesFailed++;
                aiErrors.push({ batchIndex: bIdx, error: err?.message || String(err) });
            }
        }

        return {
            ...directReceipt,
            mode: 'ai',
            source: extracted.source,
            isolationKey: extracted.isolationKey || '',
            factsImported: directReceipt.factsImported + aiFactsImported,
            aiBatchesTotal: batches.length,
            aiBatchesSucceeded,
            aiBatchesFailed,
            aiEpisodesCreated,
            aiErrors,
            warnings: [...(extracted.warnings || []), ...(directReceipt.warnings || [])]
        };
    },
    detectBaiBaiImport(options = {}) {
        const ctx = getContext();
        const detected = detectBaiBaiBookSource(ctx, options);
        const totalLeaves = Array.isArray(detected.leaves) ? detected.leaves.length : 0;
        const seedLeaves = Array.isArray(detected.leaves) ? detected.leaves.filter(l => l.isSeed).length : 0;
        return {
            available: totalLeaves > 0,
            sourceMode: detected.sourceMode,
            pluginVersion: detected.pluginVersion ?? null,
            totalLeaves,
            seedLeaves,
            omittedFloors: [...(detected.omittedFloors || [])],
            staleSwipeFloors: [...(detected.staleSwipeFloors || [])],
            missingAiFloors: [...(detected.missingAiFloors || [])],
            warnings: [...(detected.warnings || [])]
        };
    },
    previewBaiBaiImport({ conflictMode = 'skip_covered', conflictStrategy, includeVars = false, api } = {}) {
        const ctx = getContext();
        const protagonistProfile = resolveProtagonistProfile(ctx, ctx?.chat);
        const isFilteredCardTitle = buildCardTitleFilter(ctx);
        const resolvedConflictMode = conflictMode || conflictStrategy || 'skip_covered';
        return previewBaiBaiImport(ctx, graph, {
            conflictStrategy: resolvedConflictMode,
            includeVars: Boolean(includeVars),
            api,
            protagonistName: protagonistProfile.name,
            isFilteredCardTitle
        });
    },
    async runBaiBaiImport({ conflictMode = 'skip_covered', conflictStrategy, includeVars = false, api } = {}) {
        if (backfillJob) throw Error('请等待当前记忆提取完成');
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) throw Error('请先打开聊天');
        const resolvedConflictMode = conflictMode || conflictStrategy || 'skip_covered';
        const res = await enqueueGraphWrite(chatId, async () => {
            if (backfillJob) throw Error('请等待当前记忆提取完成');
            await ensureChatGraphSynced(chatId);
            const ctx = getContext();
            const protagonistProfile = resolveProtagonistProfile(ctx, ctx?.chat);
            const isFilteredCardTitle = buildCardTitleFilter(ctx);
            const imported = await importBaiBaiToGraph(ctx, graph, {
                conflictStrategy: resolvedConflictMode,
                includeVars: Boolean(includeVars),
                api,
                protagonistName: protagonistProfile.name,
                isFilteredCardTitle,
                skipEmbedding: true
            });
            await persistCurrentGraph(chatId);
            return {
                ...imported,
                vectorApiEnabled: Boolean(embedder?.enabled)
            };
        });
        if (!res) throw Error('当前聊天已切换，导入已取消');
        renderStatusBar();
        updateStatus();
        return res;
    },
    async detachOrphanedSummaryBook() {
        if (backfillJob) throw Error('回填期间不能解绑总结书');
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) throw Error('请先打开聊天');
        const res = await enqueueGraphWrite(chatId, async () => {
            const ctx = getContext();
            const boundBook = summaryBook(ctx);
            const hasLoadWorldInfo = typeof ctx?.loadWorldInfo === 'function';
            const loadedBoundBook = (boundBook && hasLoadWorldInfo)
                ? await ctx.loadWorldInfo(boundBook).catch(() => null)
                : null;
            const boundBookLoaded = Boolean(boundBook && (hasLoadWorldInfo ? loadedBoundBook : true));
            let detachedEvents = 0;
            const preservedFloorSet = new Set();
            let clearedBrokenBinding = false;
            for (const ev of graph.events.values()) {
                if (!ev?.backfill?.book) continue;
                const oldBook = String(ev.backfill.book || '').trim();
                if (!oldBook || (oldBook === boundBook && boundBookLoaded)) continue;
                const floorSet = new Set(
                    Array.isArray(ev.coveredPairFloors)
                        ? ev.coveredPairFloors.filter(f => Number.isInteger(f) && f >= 0)
                        : []
                );
                const refs = Array.isArray(ev.backfill.refs) ? ev.backfill.refs : [];
                for (const ref of refs) {
                    if (!Array.isArray(ref)) continue;
                    const [floor, rawStamp] = ref;
                    if (!Number.isInteger(floor) || floor < 0) continue;
                    floorSet.add(floor);
                    const stamp = rawStamp || (ctx?.chat?.[floor] ? floorStamp(ctx.chat[floor]) : '');
                    if (stamp) {
                        graph.coveredFloors.set(floor, stamp);
                        preservedFloorSet.add(floor);
                    }
                }
                if (floorSet.size > 0) {
                    ev.coveredPairFloors = [...floorSet].sort((a, b) => a - b);
                }
                ev.detachedFromBook = oldBook;
                delete ev.backfill;
                detachedEvents++;
            }
            if (boundBook && !boundBookLoaded && ctx?.chatMetadata && typeof ctx.chatMetadata === 'object') {
                let metaChanged = false;
                if (String(ctx.chatMetadata.world_info || '').trim() === boundBook) {
                    ctx.chatMetadata.world_info = '';
                    metaChanged = true;
                }
                if (ctx.chatMetadata.ta_big_summary_v1 && typeof ctx.chatMetadata.ta_big_summary_v1 === 'object'
                    && String(ctx.chatMetadata.ta_big_summary_v1.book || '').trim() === boundBook) {
                    delete ctx.chatMetadata.ta_big_summary_v1.book;
                    metaChanged = true;
                }
                if (metaChanged) {
                    await ctx.saveMetadata?.();
                    clearedBrokenBinding = true;
                }
            }
            lastMissingSummaryBookName = '';
            await persistCurrentGraph(chatId);
            return {
                ok: true,
                detachedEvents,
                preservedFloors: preservedFloorSet.size,
                clearedBrokenBinding
            };
        });
        if (!res) throw Error('当前聊天已切换，解绑已取消');
        renderStatusBar();
        updateStatus();
        return res;
    },
    async clearGraph() {
        if (backfillJob) throw Error('回填期间不能清空图谱');
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) throw Error('请先打开聊天');
        await enqueueGraphWrite(chatId, async () => {
            graph.deserialize({});
            await persistCurrentGraph(chatId);
            const ctx = getContext();
            if (Array.isArray(ctx?.chat)) {
                const restored = restoreGhostHiddenFloors(ctx.chat, { updateDom: setDomMessageGhost });
                if (restored.length && typeof ctx.saveChat === 'function') {
                    try { await ctx.saveChat(); } catch (err) { log('清空图谱后保存恢复楼层失败:', err); }
                }
            }
        });
        updateStatus();
        return true;
    },
    unhidePluginFloors: restorePluginHiddenFloors,
    onPanelStateChange: () => syncHaroFab(),
    async saveApis({ summary, vector }) {
        if (backfillJob) throw Error('请在当前记忆任务结束后保存连接');
        const summaryApi = normalizeProviderConfig('summary', summary);
        const clampInt = (val, fallback, min, max) => {
            if (val === undefined || val === null || val === '') return fallback;
            const n = Number(val);
            if (!Number.isFinite(n)) return fallback;
            return Math.max(min, Math.min(max, Math.round(n)));
        };
        if (summaryApi.maxRpm === undefined) {
            summaryApi.maxRpm = clampInt(summary?.maxRpm, 2, 0, 120);
        } else {
            summaryApi.maxRpm = clampInt(summaryApi.maxRpm, 2, 0, 120);
        }
        if (summaryApi.minIntervalSec === undefined) {
            summaryApi.minIntervalSec = clampInt(summary?.minIntervalSec, 20, 0, 300);
        } else {
            summaryApi.minIntervalSec = clampInt(summaryApi.minIntervalSec, 20, 0, 300);
        }
        const vectorApi = normalizeProviderConfig('vector', vector);
        const settings = getSettings();
        const previous = { summaryApi: settings.summaryApi, vectorApi: settings.vectorApi };
        Object.assign(settings, { summaryApi, vectorApi });
        let confirmed = false;
        const onSaved = () => { confirmed = true; };
        eventSource.on(event_types.SETTINGS_UPDATED, onSaved);
        try {
            if (typeof saveSettings === 'function') {
                for (let i = 0; i < 4; i++) {
                    await saveSettings();
                    if (confirmed) break;
                    if (i < 3) {
                        await new Promise(r => {
                            const waitMs = i === 0 ? 400 : (i === 1 ? 700 : 1000);
                            const start = Date.now();
                            const timer = setInterval(() => {
                                if (confirmed || Date.now() - start >= waitMs) {
                                    clearInterval(timer);
                                    r();
                                }
                            }, 50);
                        });
                    }
                }
            } else {
                confirmed = true;
            }
            if (!confirmed) throw Error('酒馆尚未确认保存，请稍后重试');
        } catch (error) {
            Object.assign(settings, previous);
            throw error;
        } finally {
            eventSource.removeListener(event_types.SETTINGS_UPDATED, onSaved);
        }
        for (const [kind, config, draft] of [['summary', summaryApi, summary], ['vector', vectorApi, vector]]) {
            if (config.mode === 'openai-compatible') {
                setSessionApiKey(kind, config, draft.apiKey);
            }
        }
        refreshMemoryPanel();
    },
    testApi(kind, draft) {
        const config = normalizeProviderConfig(kind, draft);
        return testProviderApi(kind, config, getContext(), draft.apiKey);
    },
    fetchModels(kind, draft) {
        const config = normalizeProviderConfig(kind, draft, { allowEmptyModel: true });
        const key = typeof draft?.apiKey === 'string' && draft.apiKey.trim()
            ? draft.apiKey.trim()
            : (draft?.apiKey === null ? null : undefined);
        return fetchProviderModels(kind, config, key);
    },
    testSummary(draft) {
        return wandActions.testApi('summary', draft);
    },
    testVector(draft) {
        return wandActions.testApi('vector', draft);
    },
    previewFloor(floorIndex, storyFilter = null) {
        const ctx = getContext();
        const chat = ctx?.chat;
        const idx = Number(floorIndex);
        if (!Array.isArray(chat) || idx < 0 || idx >= chat.length) {
            return {
                raw: '',
                text: '',
                reason: `楼层 ${idx} 不存在（当前聊天共有 ${Array.isArray(chat) ? chat.length : 0} 楼）`,
                ok: false,
                status: 'missing_floor',
                role: null,
                errors: [],
            };
        }
        const message = chat[idx];
        const s = getSettings();
        const filter = storyFilter || {
            includeTags: s.includeTags || '',
            includeRegex: s.includeRegex || '',
            excludeTags: s.excludeTags || '',
            excludeRegex: s.excludeRegex || '',
        };
        return previewBackfillFloor(message, filter);
    },
    previewBackfillFloor,
    formatBackfillSkipSummary,
    start: (mode, options) => startBackfill(mode, options),
    startBackfill: (mode, options) => startBackfill(mode, options),
    stop: stopMemoryJob, reindex: reindexVectors,
};

function panelHtml() {
    const s = getSettings();
    const isManual = s.speakerMode === 'manual';
    return `
<div id="eg_panel_root" class="epistemic-graph-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>哈罗记忆库 (Epistemic GraphRAG) · 知情边界与长期记忆</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="eg-card">
        <div class="eg-card-row eg-header-row">
          <label class="checkbox_label eg-switch-label">
            <input id="eg_enabled" type="checkbox" ${s.enabled ? 'checked' : ''} />
            <span>启用角色记忆与防串戏</span>
          </label>
          <span class="eg-status-pill" id="eg_status">加载中…</span>
        </div>

        <div class="eg-card-row eg-perspective-row">
          <label for="eg_speaker_mode">视角</label>
          <select id="eg_speaker_mode" class="text_pole">
            <option value="follow">自动跟随（智能识别群像）</option>
            <option value="scene">群像同台</option>
            <option value="manual">锁定单角色</option>
          </select>
          <input id="eg_speaker" class="text_pole" type="text" placeholder="输入要锁定的角色名" ${isManual ? '' : 'hidden'} />
        </div>

        <div class="eg-card-row">
          <button id="eg_open_center" class="menu_button eg-primary-btn" type="button">打开记忆中心</button>
        </div>
      </div>

      <details class="eg-dev-drawer">
        <summary>高级调试</summary>
        <div class="eg-dev-body">
          <label class="checkbox_label">
            <input id="eg_mask" type="checkbox" ${s.maskAbsentHistory ? 'checked' : ''} />
            <span>遮蔽当前角色不在场的历史楼层</span>
          </label>
          <label class="checkbox_label">
            <input id="eg_auto_hide" type="checkbox" ${s.autoHideCoveredFloors ? 'checked' : ''} />
            <span>自动隐藏已入库旧楼（显示小幽灵）</span>
          </label>
          <label class="checkbox_label">
            <input id="eg_show_haro" type="checkbox" ${s.showHaroFab !== false ? 'checked' : ''} />
            <span>显示哈罗悬浮球（可拖拽贴边吸附）</span>
          </label>
          <label class="checkbox_label">
            <input id="eg_status_bar_enabled" type="checkbox" ${s.statusBarEnabled !== false ? 'checked' : ''} />
            <span>聊天区顶部动态状态栏</span>
          </label>
          <label class="checkbox_label">
            <input id="eg_debug" type="checkbox" ${s.debugLog ? 'checked' : ''} />
            <span>控制台输出注入内容（调试）</span>
          </label>

          <div class="eg-dev-grid">
            <div class="eg-row">
              <label for="eg_window">短期原文窗口（楼）</label>
              <input id="eg_window" class="text_pole" type="number" min="4" max="64" value="${s.recentWindowSize}" />
            </div>
            <div class="eg-row">
              <label for="eg_topk">召回条数 Top-K</label>
              <input id="eg_topk" class="text_pole" type="number" min="1" max="24" value="${s.topK}" />
            </div>
          </div>

          <div class="eg-actions">
            <button id="eg_preview" class="menu_button" type="button">预览本次注入</button>
            <button id="eg_abilities" class="menu_button" type="button">编辑当前角色能力</button>
            <button id="eg_unhide_floors" class="menu_button" type="button">恢复插件隐藏的楼层</button>
            <button id="eg_stats" class="menu_button" type="button">刷新状态</button>
            <button id="eg_rules" class="menu_button" type="button">复制建图规则</button>
            <button id="eg_clearlog" class="menu_button" type="button">清空输出</button>
          </div>

          <div class="eg-row">
            <label for="eg_backfill_mode">长聊天回填（快捷调试）</label>
            <div class="eg-actions">
              <select id="eg_backfill_mode" class="text_pole"><option value="gap">世界书优先补缺（默认）</option><option value="book">仅世界书</option></select>
              <button id="eg_backfill_start" class="menu_button" type="button">回填记忆</button>
              <button id="eg_backfill_stop" class="menu_button" type="button">停止回填</button>
            </div>
          </div>
          <div id="eg_backfill_progress" class="eg-status">可恢复；每批单独保存。</div>

          <div class="eg-row">
            <label for="eg_import">自定义图谱导入（JSON，合并进当前聊天的图谱；messageId = 聊天数组序号，从 0 开始）</label>
            <textarea id="eg_import" class="text_pole eg-textarea" placeholder='{"npcs":["角色A","角色B"],"events":[{"id":"evt_1","messageId":12,"participants":["角色A"],"facts":[{"id":"f1","content":"...","entities":["角色A"],"keywords":["..."]}],"grants":[{"npcId":"角色A","factId":"f1","sourceType":"ACTOR"}]}]}'></textarea>
          </div>
          <div class="eg-actions">
            <button id="eg_do_import" class="menu_button" type="button">导入 JSON</button>
            <button id="eg_do_export" class="menu_button" type="button">导出到导入框</button>
            <button id="eg_seed" class="menu_button" type="button" hidden>载入测试图谱</button>
            <button id="eg_clear" class="menu_button" type="button">清空图谱</button>
          </div>
          <pre id="eg_output" class="eg-inspector">勾选“控制台输出注入内容”，正常发消息即可看到实际注入。</pre>
        </div>
      </details>
    </div>
  </div>
</div>`;
}

function bindPanel() {
    const $ = jQuery;
    const s = getSettings();
    const syncSpeakerVisibility = mode => {
        $('#eg_speaker').prop('hidden', mode !== 'manual');
    };

    $('#eg_enabled').on('change', function () {
        s.enabled = Boolean($(this).prop('checked'));
        persistSettings();
        refreshMemoryPanel();
        syncHaroFab();
        scheduleStatusBarUpdate();
    });
    $('#eg_mask').on('change', function () { s.maskAbsentHistory = Boolean($(this).prop('checked')); persistSettings(); refreshMemoryPanel(); });
    $('#eg_auto_hide').on('change', async function () {
        s.autoHideCoveredFloors = Boolean($(this).prop('checked'));
        persistSettings();
        if (s.autoHideCoveredFloors) {
            await syncGhostHiddenFloors(getContext());
        }
        updateStatus();
    });
    $('#eg_show_haro').on('change', function () {
        s.showHaroFab = Boolean($(this).prop('checked'));
        persistSettings();
        syncHaroFab();
        refreshMemoryPanel();
    });
    $('#eg_status_bar_enabled').prop('checked', s.statusBarEnabled !== false).on('change', function () {
        const checked = Boolean($(this).prop('checked'));
        void wandActions.setStatusBarEnabled(checked);
        scheduleStatusBarUpdate();
    });
    $('#eg_debug').on('change', function () { s.debugLog = Boolean($(this).prop('checked')); persistSettings(); refreshMemoryPanel(); });
    $('#eg_speaker_mode').val(s.speakerMode).on('change', function () {
        const mode = String($(this).val());
        s.speakerMode = mode;
        syncSpeakerVisibility(mode);
        persistSettings();
        refreshMemoryPanel();
        scheduleStatusBarUpdate();
    });
    syncSpeakerVisibility(s.speakerMode);
    $('#eg_speaker').val(s.activeSpeaker).on('input change', function () {
        s.activeSpeaker = String($(this).val());
        persistSettings();
        refreshMemoryPanel();
        scheduleStatusBarUpdate();
    });
    $('#eg_window').on('change', function () { s.recentWindowSize = Number($(this).val()) || 16; persistSettings(); refreshMemoryPanel(); });
    $('#eg_topk').on('change', function () { s.topK = Number($(this).val()) || 8; persistSettings(); refreshMemoryPanel(); });

    const launchCenter = (tab = 'memories') => {
        if (typeof openMemoryCenter === 'function') {
            openMemoryCenter(tab);
        } else {
            const wandEntry = document.getElementById('eg-memory-wand-entry');
            if (wandEntry) wandEntry.click();
            else toast('请通过扩展魔杖菜单打开「记忆中心」', 'info');
        }
    };
    $('#eg_open_center').on('click', () => launchCenter('memories'));
    $('#eg_abilities').on('click', () => launchCenter('memories'));
    $('#eg_unhide_floors').on('click', () => { Promise.resolve(restorePluginHiddenFloors()).catch(() => {}); });

    $('#eg_stats').on('click', () => updateStatus());
    $('#eg_backfill_mode').val(s.backfillMode);
    $('#eg_backfill_start').on('click', () => { Promise.resolve(startBackfill(String($('#eg_backfill_mode').val() || 'gap'))).catch(() => {}); });
    $('#eg_backfill_stop').on('click', stopMemoryJob);
    $('#eg_clearlog').on('click', () => $('#eg_output').text(''));

    $('#eg_rules').on('click', async () => {
        const rulesText = buildGraphRulesText(s);
        $('#eg_output').text(rulesText);
        try { await navigator.clipboard.writeText(rulesText); toast('建图规则已复制'); }
        catch { toast('已显示在下方，手动复制', 'warning'); }
    });

    $('#eg_do_export').on('click', () => {
        try { $('#eg_import').val(exportGraphJson()); toast('已填入导入框，可编辑后重新导入'); }
        catch (e) { toast('导出失败：' + e.message, 'error'); }
    });

    $('#eg_do_import').on('click', async () => {
        if (backfillJob) { toast('回填期间不能导入图谱', 'warning'); return; }
        const text = String($('#eg_import').val() || '').trim();
        if (!text) { $('#eg_output').text('导入框是空的。'); return; }
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) { toast('请先打开聊天', 'warning'); return; }
        try {
            const r = await enqueueGraphWrite(chatId, async () => {
                const res = await importGraphJson(text, graph);
                await persistCurrentGraph(chatId);
                return res;
            });
            if (!r) return;
            updateStatus();
            $('#eg_output').text(
                `导入成功：NPC ${r.npcs} / 事件 ${r.events} / 事实 ${r.facts} / 认知边 ${r.edges}` +
                (r.warnings?.length ? '\n警告：\n- ' + r.warnings.join('\n- ') : '')
            );
            toast('自定义图谱已导入');
        } catch (e) {
            $('#eg_output').text('导入失败：' + e.message);
            toast('导入失败：' + e.message, 'error');
        }
    });

    $('#eg_seed').on('click', async () => {
        if (backfillJob) { toast('回填期间不能修改图谱', 'warning'); return; }
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) { toast('请先打开聊天', 'warning'); return; }
        await enqueueGraphWrite(chatId, async () => {
            await seedMvpWarehouseScenario(graph);
            await persistCurrentGraph(chatId);
        });
        updateStatus();
        $('#eg_output').text('测试图谱已载入。把发言角色依次设为 小王 / 小李 / 小张 点「预览本次注入」对比。');
        toast('已载入测试图谱');
    });

    $('#eg_clear').on('click', async () => {
        try {
            await wandActions.clearGraph();
            $('#eg_output').text('当前聊天的图谱已清空。');
            toast('图谱已清空');
        } catch (err) {
            toast(err?.message || '清空图谱失败', 'warning');
        }
    });

    $('#eg_preview').on('click', async () => {
        const ctx = getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const followState = resolveFollowState(ctx, chat);
        const { activeNpc: npc, resolvedNpc, isSceneMode } = followState;
        if (!isSceneMode && !npc) { $('#eg_output').text('无法确定发言角色：打开一个角色聊天，或改为手动指定。'); return; }
        const history = chat.slice();
        const floors = graph.sourceFloors(history, chat);
        const recentWindow = Math.max(4, Number(s.recentWindowSize) || 16);
        const rawCutoff = Math.max(0, history.length - recentWindow);
        const cutoff = s.steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
        const visibleFullFloors = computeVisibleFullFloors(history, floors, chat, cutoff, resolvedNpc, isSceneMode, s, graph);
        if (isSceneMode) {
            const sceneNpcs = resolveSceneNpcs(chat, followState);
            if (followState.targetNpcs?.length === 0) { $('#eg_output').text('当前没有明确的互动对象，不注入角色记忆。'); return; }
            const query = buildCleanQuery(history, floors, '', true, currentStoryFilter(s));
            const querySpec = buildStructuredQuery(history, floors, '', true, currentStoryFilter(s));
            const scenePrompt = await graph.buildSceneEpistemicPrompt(sceneNpcs, chat.length, query, {
                topK: Number(s.topK) || 8,
                maxPromptChars: Number(s.maxPromptChars) || 3200,
                visibleFullFloors,
                querySpec,
                userName: ctx?.name1 || ''
            });
            $('#eg_output').text(
                scenePrompt
                    ? `【同台群像视角 (${sceneNpcs.join('、') || '自动'})】\n──────────────\n${scenePrompt}`
                    : '【同台群像视角】\n当前没有可召回的事实。'
            );
            return;
        }
        const query = buildCleanQuery(history, floors, resolvedNpc, false, currentStoryFilter(s));
        graph.restrictSceneDetails(history, resolvedNpc, {
            originalChat: chat,
            floors,
            recentWindowSize: Number(s.recentWindowSize) || 16,
            isolationMode: s.isolationMode || 'cache_friendly',
            steppedWindow: Boolean(s.steppedWindow)
        });
        const querySpec = buildStructuredQuery(history, floors, resolvedNpc, false, currentStoryFilter(s));
        const res = await graph.retrieveContextForNpc({
            npcId: resolvedNpc,
            queryText: query,
            querySpec,
            currentMsgId: chat.length,
            topK: Number(s.topK) || 8,
            visibleFullFloors
        });
        if (!res.activeFacts.length && !res.historicalFacts.length) {
            $('#eg_output').text(graph.perspectiveFor(resolvedNpc) + '\n当前没有可召回的事实。');
            return;
        }
        const prompt = graph.buildEpistemicPrompt({ npcId: resolvedNpc, activeFacts: res.activeFacts, historicalFacts: res.historicalFacts, maxPromptChars: Number(s.maxPromptChars) || 3200 });
        $('#eg_output').text(
            `${graph.perspectiveFor(resolvedNpc)}\n【召回】${res.activeFacts.length} 条有效 / ${res.historicalFacts.length} 条旧状态\n──────────────\n${prompt}`
        );
    });

    updateStatus();
}

const haroFab = typeof createHaroFab === 'function'
    ? createHaroFab({
        onToggle: () => {
            if (typeof toggleMemoryCenter === 'function') toggleMemoryCenter('memories');
            else openMemoryCenter?.('memories');
            syncHaroFab();
        },
        getVisualInput: () => ({
            enabled: getSettings().enabled !== false,
            running: Boolean(backfillJob),
            panelOpen: typeof isMemoryCenterOpen === 'function' ? isMemoryCenterOpen() : false
        })
    })
    : null;

function syncHaroFab() {
    if (!haroFab) return;
    const s = getSettings();
    const ctx = getContext();
    const { pluginHidden } = countGhostHiddenFloors(ctx?.chat);
    const syncText = backendSyncStatus === 'synced' ? '已同步后端' : (backendSyncStatus === 'error' ? '后端同步失败' : '待同步');
    const tooltip = s.enabled === false
        ? '哈罗记忆库：已暂停（点击打开 / 拖拽贴边）'
        : (backfillJob
            ? `哈罗记忆库：${memoryProgress || '正在提取/同步…'}`
            : `哈罗记忆库：${graph.facts.size} 条记忆 · 已覆盖 ${graph.coveredFloors.size} 楼 · 小幽灵 ${pluginHidden} 楼 · ${syncText}`);
    haroFab.setVisible(s.showHaroFab !== false);
    haroFab.sync({
        enabled: s.enabled !== false,
        running: Boolean(backfillJob),
        panelOpen: typeof isMemoryCenterOpen === 'function' ? isMemoryCenterOpen() : false
    }, tooltip);
}

let statusBarUpdateFrame = null;
function scheduleStatusBarUpdate() {
    if (typeof requestAnimationFrame === 'function') {
        if (statusBarUpdateFrame !== null) cancelAnimationFrame(statusBarUpdateFrame);
        statusBarUpdateFrame = requestAnimationFrame(() => renderStatusBar());
    } else {
        renderStatusBar();
    }
}

function renderStatusBar() {
    statusBarUpdateFrame = null;
    const ctx = getContext();
    const s = getSettings();
    const scenePart = getSceneParticipation(ctx?.chat);
    
    const { userNames, protagonistName } = resolveProtagonistIdentity(ctx, ctx?.chat);
    
    const snap = typeof graph.getEffectiveStatusSnapshot === 'function'
        ? graph.getEffectiveStatusSnapshot({ sceneParticipation: scenePart?.present, protagonistName, userNames })
        : null;
    const followState = resolveFollowState(ctx);
    const { pluginHidden } = countGhostHiddenFloors(ctx?.chat);
    const syncLabel = backendSyncStatus === 'synced'
        ? `已同步后端(${Math.max(1, Math.round(backendSyncBytes / 1024))}KB)`
        : backendSyncStatus === 'too_large'
            ? '后端同步超限(仅本地)'
            : backendSyncStatus === 'error'
                ? '后端同步失败(仅本地)'
                : backendSyncStatus === 'pending'
                    ? '正在同步后端'
                    : '未同步';

    const followLabel = followState.activeNpc
        ? followState.activeNpc
        : (followState.isSceneMode ? '群像视角' : '自动跟随');

    const presentNpcIds = snap?.presentNpcIds || scenePart?.present || [];
    const presentSet = new Set(presentNpcIds);
    const scenePresentSet = new Set(scenePart?.present || []);
    const remoteHeard = Array.isArray(scenePart?.heardPlayer)
        ? [...new Set(scenePart.heardPlayer.filter(id => id && !isNpcArchivedSafe(id) && !scenePresentSet.has(id)))]
        : [];
    const resolvedFollowNpc = followState?.resolvedNpc ? graph.resolveNpcId(followState.resolvedNpc) : '';
    const remoteCallbackNpc = (
        resolvedFollowNpc &&
        graph.npcs.has(resolvedFollowNpc) &&
        !isNpcArchivedSafe(resolvedFollowNpc) &&
        !presentSet.has(resolvedFollowNpc)
    )
        ? resolvedFollowNpc
        : (remoteHeard.length === 1 ? remoteHeard[0] : (scenePart?.remoteCallbackNpc || ''));

    const viewModel = {
        enabled: Boolean(s.enabled !== false && s.statusBarEnabled !== false),
        displayMode: s.statusBarDisplayMode === 'floating' ? 'floating' : 'docked',
        hasActiveChat: Boolean(ctx?.chatId && ctx.chatId === activeGraphChatId),
        chatId: ctx?.chatId || '',
        storyTime: snap?.storyTime || graph.timeAnchor?.currentLabel || '',
        location: snap?.location || '',
        protagonist: snap?.protagonist || null,
        npcs: snap?.npcs || [],
        presentNpcIds,
        remoteCallbackNpc,
        relations: snap?.relations || [],
        coreFacts: snap?.coreFacts || [],
        followLabel,
        npcCount: snap ? snap.npcs.length : activeNpcEntries().length,
        factCount: graph.facts.size,
        coveredFloorCount: graph.coveredFloors.size,
        emptyShellFloorCount: typeof countEmptyFactShellFloors === 'function' ? countEmptyFactShellFloors(graph, ctx?.chat) : 0,
        pluginHiddenCount: pluginHidden,
        backendSyncLabel: syncLabel
    };

    if (typeof statusBarController?.update === 'function') {
        statusBarController.update(viewModel);
    }
}

function updateStatus(extra) {
    refreshMemoryPanel();
    syncHaroFab();
    scheduleStatusBarUpdate();
    const $ = jQuery;
    if (typeof $ === 'undefined' || !$('#eg_status')?.length) return;
    const ctx = getContext();
    const { activeNpc: npc, resolvedNpc, isSceneMode, targetNpcs } = resolveFollowState(ctx);
    const edges = Array.from(graph.knowledgeEdges.values()).reduce((a, m) => a + m.size, 0);
    const { pluginHidden } = countGhostHiddenFloors(ctx?.chat);
    const hasChat = Boolean(ctx?.chatId);
    const { userNames } = resolveProtagonistIdentity(ctx, ctx?.chat);
    const nonUserNpcsCount = Array.from(graph.npcs.keys()).filter(id => !isUserIdentity(id, userNames)).length;
    const oocTag = isTransAmOocReviewActive(ctx) ? ' 🔥 拷打模式联动中' : '';
    const pillText = (hasChat
        ? `${nonUserNpcsCount} 位角色 · ${graph.facts.size} 条记忆 · 已覆盖 ${graph.coveredFloors.size} 楼 · 小幽灵隐藏 ${pluginHidden} 楼`
        : '未打开聊天') + oocTag;
    const syncLabel = backendSyncStatus === 'synced'
        ? `已同步后端(${Math.max(1, Math.round(backendSyncBytes / 1024))}KB)`
        : backendSyncStatus === 'too_large'
            ? '后端同步超限(仅本地)'
            : backendSyncStatus === 'error'
                ? '后端同步失败(仅本地)'
                : backendSyncStatus === 'pending'
                    ? '正在同步后端'
                    : '未同步';
    const detailLines = [
        `聊天：${ctx?.chatId || '（未打开）'}`,
        `记忆注入：${npc || (targetNpcs?.length === 0 ? '（无明确互动对象）' : isSceneMode ? '（同台群像）' : '（未识别）')}`,
        `已登记专长：${graph.npcs.get(resolvedNpc)?.abilities?.join('、') || '暂无'}`,
        `NPC ${nonUserNpcsCount}　事件 ${graph.events.size}　事实 ${graph.facts.size}　认知边 ${edges}　已覆盖 ${graph.coveredFloors.size} 楼　小幽灵隐藏 ${pluginHidden} 楼　后端：${syncLabel}`
    ];
    if (extra) detailLines.push(extra);
    $('#eg_status')
        .text(extra ? `${pillText} · ${extra}` : pillText)
        .attr('title', detailLines.join(' | '));
}

function mountPanel() {
    if (typeof statusBarController?.mount === 'function') {
        statusBarController.mount();
    }
    if (typeof jQuery === 'undefined') return false;
    if (document.getElementById('eg_panel_root')) return true;
    const target = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!target) return false;
    target.insertAdjacentHTML('beforeend', panelHtml());
    bindPanel();
    console.log(MODULE, '设置面板已挂载到', target.id);
    return true;
}

/* ---------------------------- 启动 -------------------------------- */
let mounted = false;
function tryMount(times = 0) {
    const wandReady = mountMemoryWand(wandActions);
    if (haroFab) {
        haroFab.mount();
        syncHaroFab();
    }
    if (statusBarController) {
        statusBarController.mount();
    }
    if (mountPanel() && wandReady) { mounted = true; return; }
    if (times > 120) {
        console.error(MODULE, '设置面板挂载失败：未找到 #extensions_settings2 / #extensions_settings');
        return;
    }
    setTimeout(() => tryMount(times + 1), 500);
}

jQuery(async () => {
    try {
        console.log(MODULE, 'jQuery ready，开始初始化');
        try { ensureDisplayHideRegex(getContext()); } catch (err) { log('自动注册显示正则失败:', err); }

        if (event_types.CHAT_COMPLETION_SETTINGS_READY) {
            eventSource.on(event_types.CHAT_COMPLETION_SETTINGS_READY, filterOutgoingArchive);
        }

        if (event_types.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, async () => {
                if (typeof statusBarController?.collapse === 'function') {
                    statusBarController.collapse();
                }
                generationEpoch++;
                seedRequest++;
                characterSeedPreview = null;
                mergeRequest++;
                npcMergePreview = null;
                if (backfillJob) {
                    backfillJob.stop = true;
                    try { backfillJob.controller?.abort(); } catch { /* ignore */ }
                    backfillJob = null;
                }
                activeGraphChatId = '';
                backendSyncStatus = 'idle';
                backendSyncBytes = 0;
                backendSyncError = '';
                lastProbeStatus = 'idle';
                lastMissingSummaryBookName = '';
                floorSwipeMap.clear();
                lastChatFloorStamps = [];
                setMemoryProgress('可开始或继续当前聊天的回填');
                clearGenerationPrompts();
                await writeQueue;
                activeGraphRevision = 0;
                activeGraphUpdatedAt = 0;
                await syncCurrentChatGraph();
            });
        }

        if (event_types.GENERATION_STARTED) {
            eventSource.on(event_types.GENERATION_STARTED, (type, _options, dryRun) => {
                if (dryRun) return;
                if (type && !ASSISTANT_GENERATION_TYPES.has(type)) return;
                if (getSettings().summaryApi?.mode === 'tavern' && typeof recordSummaryRpmHit === 'function') {
                    recordSummaryRpmHit('tavern');
                }
            });
        }

        if (event_types.MESSAGE_SENT) {
            eventSource.on(event_types.MESSAGE_SENT, async () => {
                const ctx = getContext();
                if (ctx?.chatId && activeGraphChatId === ctx.chatId && Array.isArray(ctx.chat)) {
                    initFloorSwipeMap(ctx.chat);
                }
                if (!event_types.GENERATION_STARTED && getSettings().summaryApi?.mode === 'tavern' && typeof recordSummaryRpmHit === 'function') {
                    recordSummaryRpmHit('tavern');
                }
                if (mounted && currentChatId()) updateStatus();
            });
        }

        if (event_types.MESSAGE_RECEIVED) {
            eventSource.on(event_types.MESSAGE_RECEIVED, async (messageIndex) => {
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                const initMsg = initCtx?.chat?.[messageIndex];
                const isEligibleAssistantFloor = (m) => Boolean(m && !m.is_user && !m.is_system);
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) {
                        if (isEligibleAssistantFloor(initMsg)) {
                            recordRealtimeDeltaMiss(chatId, messageIndex, 'sync_failed');
                        }
                        return;
                    }
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (ctx?.chatId !== chatId) return;
                if (activeGraphChatId !== chatId) {
                    if (isEligibleAssistantFloor(msg)) {
                        recordRealtimeDeltaMiss(chatId, messageIndex, 'sync_failed');
                    }
                    return;
                }
                const nextSwipeId = msg?.swipe_id ?? 0;
                const messageText = pickSwipeMessageText(msg, nextSwipeId);
                const isOocTurn = isTransAmOocReviewActive(ctx) || activeOocGenerationChats.has(chatId);
                activeOocGenerationChats.delete(chatId);
                if (isOocTurn) {
                    initFloorSwipeMap(ctx.chat);
                    if (msg && msg.extra?.[OOC_FLOOR_META_KEY] !== true) {
                        msg.extra = { ...(msg.extra || {}), [OOC_FLOOR_META_KEY]: true };
                    }
                    if (Array.isArray(ctx?.chat)) {
                        for (let idx = messageIndex - 1; idx >= 0; idx--) {
                            const prev = ctx.chat[idx];
                            if (!prev || prev.is_system) continue;
                            if (prev.is_user && prev.extra?.[OOC_FLOOR_META_KEY] !== true) {
                                prev.extra = { ...(prev.extra || {}), [OOC_FLOOR_META_KEY]: true };
                            }
                            break;
                        }
                    }
                    Promise.resolve(ctx.saveChat?.()).catch(() => {});
                    if (messageText) {
                        await enqueueGraphWrite(chatId, async () => {
                            const retconRes = parseAndApplyGraphRetcon(messageText, messageIndex, graph);
                            if (retconRes.applied) {
                                await persistCurrentGraph(chatId);
                                toast(`🔥 拷打修订已同步：修改 ${retconRes.updatedCount} 条、删除 ${retconRes.deletedCount} 条记忆`, 'info');
                            }
                            if (mounted && currentChatId() === chatId) updateStatus();
                        });
                    } else if (mounted && currentChatId() === chatId) {
                        updateStatus();
                    }
                    return;
                }
                if (!messageText) {
                    initFloorSwipeMap(ctx.chat);
                    if (isEligibleAssistantFloor(msg)) {
                        recordRealtimeDeltaMiss(chatId, messageIndex, 'empty_message');
                    }
                    return;
                }
                const prevSwipeId = floorSwipeMap.get(messageIndex);
                initFloorSwipeMap(ctx.chat);
                await enqueueGraphWrite(chatId, async () => {
                    const hasExistingFloorData = Array.from(graph.events.values()).some(ev => !ev.backfill && ev.messageId === messageIndex)
                        || Array.from(graph.facts.values()).some(f => !f.isEpisode && f.messageId === messageIndex);
                    const affectedFloors = new Set([messageIndex]);
                    for (const ev of graph.events.values()) {
                        if (!ev.backfill && ev.messageId === messageIndex && Array.isArray(ev.coveredPairFloors)) {
                            for (const pIdx of ev.coveredPairFloors) affectedFloors.add(pIdx);
                        }
                    }
                    const currentStamp = floorStamp(msg);
                    let didRollbackOrSwitch = false;
                    let shouldParse = true;
                    if (prevSwipeId !== undefined && prevSwipeId !== nextSwipeId) {
                        const restoredFromBranch = graph.switchSwipeBranch(messageIndex, prevSwipeId, nextSwipeId);
                        didRollbackOrSwitch = true;
                        if (restoredFromBranch) {
                            const restoredEvents = Array.from(graph.events.values()).filter(ev => !ev.backfill && ev.messageId === messageIndex);
                            const restoredMatchesStamp = restoredEvents.some(ev => ev.floorStamp && floorStampMatches(msg, ev.floorStamp));
                            const restoredHasRealFacts = Array.from(graph.facts.values()).some(f => !f.isEpisode && f.messageId === messageIndex);
                            const existingIsShellOnly = restoredEvents.length > 0 && restoredEvents.every(ev => ev.emptyFactsShell === true) && !restoredHasRealFacts;
                            if (restoredMatchesStamp && !existingIsShellOnly) {
                                shouldParse = false;
                            } else {
                                graph.rollbackFloor(messageIndex);
                            }
                        }
                    } else if (hasExistingFloorData) {
                        const existingEvents = Array.from(graph.events.values()).filter(ev => !ev.backfill && ev.messageId === messageIndex);
                        const existingMatchesStamp = existingEvents.some(ev => ev.floorStamp && floorStampMatches(msg, ev.floorStamp));
                        const existingHasRealFacts = Array.from(graph.facts.values()).some(f => !f.isEpisode && f.messageId === messageIndex);
                        const existingIsShellOnly = existingEvents.length > 0 && existingEvents.every(ev => ev.emptyFactsShell === true) && !existingHasRealFacts;
                        if (existingMatchesStamp && !existingIsShellOnly) {
                            shouldParse = false;
                        } else {
                            graph.rollbackFloor(messageIndex);
                            didRollbackOrSwitch = true;
                        }
                    }

                    const changed = shouldParse
                        ? await parseAndApplyGraphMarkup(messageText, messageIndex, graph, { stamp: currentStamp, rawChat: ctx.chat, cardTitle: activeCardTitleForFilter(ctx) })
                        : false;
                    if (didRollbackOrSwitch) {
                        await restoreUncoveredGhostFloors(ctx, [...affectedFloors]);
                    }
                    if (changed) {
                        const parsedEvents = Array.from(graph.events.values()).filter(ev => !ev.backfill && ev.messageId === messageIndex);
                        const parsedHasRealFacts = Array.from(graph.facts.values()).some(f => !f.isEpisode && f.messageId === messageIndex);
                        const parsedIsShellOnly = parsedEvents.length > 0 && parsedEvents.every(ev => ev.emptyFactsShell === true) && !parsedHasRealFacts;
                        if (parsedIsShellOnly) {
                            recordRealtimeDeltaMiss(chatId, messageIndex, 'empty_facts_shell');
                        } else {
                            resetRealtimeDeltaMiss(chatId);
                        }
                        await persistCurrentGraph(chatId);
                        await syncGhostHiddenFloors(getContext());
                    } else {
                        if (didRollbackOrSwitch) {
                            await persistCurrentGraph(chatId);
                        }
                        if (shouldParse && isEligibleAssistantFloor(msg)) {
                            const missReason = /<ta_graph_delta\b/i.test(messageText) ? 'invalid_or_truncated_delta' : 'missing_delta';
                            recordRealtimeDeltaMiss(chatId, messageIndex, missReason);
                        }
                    }
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
            });
        }

        if (event_types.MESSAGE_SWIPED) {
            eventSource.on(event_types.MESSAGE_SWIPED, async (messageIndex) => {
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                const hadTrackedSwipe = floorSwipeMap.has(messageIndex);
                const prevTrackedSwipeId = floorSwipeMap.get(messageIndex);
                let didSync = false;
                if (activeGraphChatId !== chatId) {
                    didSync = true;
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!msg || ctx?.chatId !== chatId || activeGraphChatId !== chatId) return;
                const prevSwipeId = didSync
                    ? (hadTrackedSwipe ? prevTrackedSwipeId : undefined)
                    : (hadTrackedSwipe ? prevTrackedSwipeId : floorSwipeMap.get(messageIndex));
                const nextSwipeId = msg?.swipe_id ?? 0;
                initFloorSwipeMap(ctx.chat);
                await enqueueGraphWrite(chatId, async () => {
                    const affectedFloors = new Set([messageIndex]);
                    for (const ev of graph.events.values()) {
                        if (!ev.backfill && ev.messageId === messageIndex && Array.isArray(ev.coveredPairFloors)) {
                            for (const pIdx of ev.coveredPairFloors) affectedFloors.add(pIdx);
                        }
                    }
                    const restored = (prevSwipeId !== undefined && prevSwipeId !== nextSwipeId)
                        ? graph.switchSwipeBranch(messageIndex, prevSwipeId, nextSwipeId)
                        : false;
                    const restoredEvents = Array.from(graph.events.values()).filter(ev => !ev.backfill && ev.messageId === messageIndex);
                    const restoredMatchesStamp = restoredEvents.some(ev => ev.floorStamp && floorStampMatches(msg, ev.floorStamp));
                    const restoredHasRealFacts = Array.from(graph.facts.values()).some(f => !f.isEpisode && f.messageId === messageIndex);
                    const restoredIsShellOnly = restoredEvents.length > 0 && restoredEvents.every(ev => ev.emptyFactsShell === true) && !restoredHasRealFacts;
                    const alreadyValidForTarget = (restored || prevSwipeId === nextSwipeId)
                        && restoredMatchesStamp
                        && !restoredIsShellOnly;
                    if (!alreadyValidForTarget) {
                        if (restoredEvents.length > 0 || restoredHasRealFacts) {
                            graph.rollbackFloor(messageIndex);
                        }
                        const rawText = pickSwipeMessageText(msg, nextSwipeId);
                        if (rawText) {
                            const changed = await parseAndApplyGraphMarkup(rawText, messageIndex, graph, { stamp: floorStamp(msg), rawChat: ctx.chat, cardTitle: activeCardTitleForFilter(ctx) });
                            const isEligibleAssistant = Boolean(msg && !msg.is_user && !msg.is_system);
                            if (changed) {
                                const parsedEvents = Array.from(graph.events.values()).filter(ev => !ev.backfill && ev.messageId === messageIndex);
                                const parsedHasRealFacts = Array.from(graph.facts.values()).some(f => !f.isEpisode && f.messageId === messageIndex);
                                const parsedIsShellOnly = parsedEvents.length > 0 && parsedEvents.every(ev => ev.emptyFactsShell === true) && !parsedHasRealFacts;
                                if (parsedIsShellOnly) {
                                    recordRealtimeDeltaMiss(chatId, messageIndex, 'empty_facts_shell');
                                } else {
                                    resetRealtimeDeltaMiss(chatId);
                                }
                            } else if (isEligibleAssistant) {
                                recordRealtimeDeltaMiss(chatId, messageIndex, /<ta_graph_delta\b/i.test(rawText) ? 'invalid_or_truncated_delta' : 'missing_delta');
                            }
                        }
                    }
                    await restoreUncoveredGhostFloors(ctx, [...affectedFloors]);
                    await persistCurrentGraph(chatId);
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
            });
        }

        if (event_types.MESSAGE_EDITED) {
            eventSource.on(event_types.MESSAGE_EDITED, async (messageIndex) => {
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!msg || ctx?.chatId !== chatId || activeGraphChatId !== chatId) return;
                initFloorSwipeMap(ctx.chat);
                await enqueueGraphWrite(chatId, async () => {
                    const affectedFloors = new Set([messageIndex]);
                    for (const ev of graph.events.values()) {
                        if (!ev.backfill && ev.messageId === messageIndex && Array.isArray(ev.coveredPairFloors)) {
                            for (const pIdx of ev.coveredPairFloors) affectedFloors.add(pIdx);
                        }
                    }
                    graph.rollbackFloor(messageIndex);
                    const rawText = pickSwipeMessageText(msg, msg?.swipe_id ?? 0);
                    if (rawText) {
                        const changed = await parseAndApplyGraphMarkup(rawText, messageIndex, graph, { stamp: floorStamp(msg), rawChat: ctx.chat, cardTitle: activeCardTitleForFilter(ctx) });
                        if (changed) resetRealtimeDeltaMiss(chatId);
                    }
                    await restoreUncoveredGhostFloors(ctx, [...affectedFloors]);
                    await persistCurrentGraph(chatId);
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
            });
        }

        if (event_types.MESSAGE_DELETED) {
            eventSource.on(event_types.MESSAGE_DELETED, async (arg) => {
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                if (!ctx || ctx.chatId !== chatId || activeGraphChatId !== chatId || !Array.isArray(ctx.chat)) return;
                const prevStamps = lastChatFloorStamps.slice();
                const newStamps = ctx.chat.map(m => (m ? floorStamp(m) : ''));
                const prevLen = prevStamps.length;
                const newLen = newStamps.length;
                let firstDiffIdx = 0;
                while (firstDiffIdx < newLen && firstDiffIdx < prevLen && prevStamps[firstDiffIdx] === newStamps[firstDiffIdx]) {
                    firstDiffIdx++;
                }
                initFloorSwipeMap(ctx.chat);
                await enqueueGraphWrite(chatId, async () => {
                    const diff = prevLen - newLen;
                    let shiftedCount = 0;
                    if (prevLen > 0 && firstDiffIdx < prevLen && firstDiffIdx < newLen) {
                        const maxK = prevLen - firstDiffIdx - 1;
                        for (let k = 1; k <= maxK; k++) {
                            const tailLen = prevLen - (firstDiffIdx + k);
                            if (tailLen <= 0 || firstDiffIdx + tailLen > newLen) continue;
                            let allMatch = true;
                            for (let idx = 0; idx < tailLen; idx++) {
                                if (prevStamps[firstDiffIdx + k + idx] !== newStamps[firstDiffIdx + idx]) {
                                    allMatch = false;
                                    break;
                                }
                            }
                            if (allMatch) {
                                shiftedCount = k;
                                break;
                            }
                        }
                    }
                    if (shiftedCount > 0) {
                        for (let k = 0; k < shiftedCount; k++) {
                            graph.shiftFloorsAfterDelete(firstDiffIdx);
                        }
                    } else if (diff >= 1 && prevLen > 0 && firstDiffIdx <= newLen) {
                        graph.truncateFromFloor(firstDiffIdx);
                    } else if (prevLen === 0) {
                        graph.truncateFromFloor(Number.isInteger(arg) && arg >= 0 ? Math.min(arg, newLen) : newLen);
                    } else if (firstDiffIdx >= newLen) {
                        graph.truncateFromFloor(newLen);
                    }
                    await restoreUncoveredGhostFloors(ctx);
                    await persistCurrentGraph(chatId);
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
            });
        }

        if (event_types.CHAT_DELETED) {
            eventSource.on(event_types.CHAT_DELETED, async (deletedChatId) => {
                const targetId = deletedChatId || currentChatId();
                if (targetId) {
                    chatPersistMetaCache.delete(targetId);
                    resetRealtimeDeltaMiss(targetId);
                    await storage.deleteGraph(targetId);
                }
            });
        }

        await syncCurrentChatGraph();
        tryMount();

        console.log(MODULE, '初始化完成');
    } catch (err) {
        console.error(MODULE, '初始化异常:', err);
    }
});
