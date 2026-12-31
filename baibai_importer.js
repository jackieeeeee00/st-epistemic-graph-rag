/**
 * 柏宝书（ST-BaiBai-Book）在线只读导入核心模块
 *
 * 严格遵循 ST-BaiBai-Book v1.3.7 权威数据结构：
 * - 全局只读 API：globalThis.STBaiBaiBook (apiVersion === 1, pluginVersion, getSnapshot, getFloor)
 * - 消息落盘真源：ctx.chat[i].extra.bbs_leaf (LeafExtra)
 * - 严格限定同聊天（跨聊天 API 自动拒绝并降级直读当前 ctx.chat）
 * - 仅导入叶子，忽略 chatMetadata.baibai_book.summaries
 * - 跳过 bbs_omit 番外楼与 swipe 串页旧叶子
 */

import { floorStamp } from './backfill.js';

const AFFINITY_INNER_LABELS = Object.freeze({
    [-2]: '强烈反感',
    [-1]: '不喜欢',
    0: '中性',
    1: '有好感',
    2: '感情深厚',
});

const AFFINITY_OUTER_LABELS = Object.freeze({
    [-2]: '明显敌对',
    [-1]: '冷淡疏远',
    0: '中性',
    1: '友善亲近',
    2: '积极亲近',
});

function isPlainObject(val) {
    return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function cloneJson(val) {
    if (val === null || val === undefined) return val;
    try {
        return JSON.parse(JSON.stringify(val));
    } catch {
        return val;
    }
}

export function formatAffinityInner(level) {
    if (level === undefined || level === null || !Number.isInteger(level)) return '';
    return AFFINITY_INNER_LABELS[level] ?? '';
}

export function formatAffinityOuter(level) {
    if (level === undefined || level === null || !Number.isInteger(level)) return '';
    return AFFINITY_OUTER_LABELS[level] ?? '';
}

function getChatId(ctx) {
    if (!ctx) return '';
    try {
        const fromGetter = typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : '';
        return String(fromGetter || ctx.chatId || '').trim();
    } catch {
        return String(ctx.chatId || '').trim();
    }
}

function slugifyKey(raw, fallback = 'x') {
    const str = String(raw ?? '').trim();
    if (!str) return fallback;
    const ascii = str.replace(/[^A-Za-z0-9_\u4e00-\u9fff-]+/g, '_').replace(/^_+|_+$/g, '');
    if (ascii) return ascii.slice(0, 40);
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h = Math.imul(h ^ str.charCodeAt(i), 16777619);
    }
    return `${fallback}_${(h >>> 0).toString(16)}`;
}

function normalizeLocation(delta) {
    if (!isPlainObject(delta)) return '';
    if (Array.isArray(delta.locationPath) && delta.locationPath.length > 0) {
        const parts = delta.locationPath
            .map(p => String(p ?? '').trim())
            .filter(Boolean);
        if (parts.length > 0) return parts.join(' > ');
    }
    if (typeof delta.location === 'string' && delta.location.trim()) {
        return delta.location.trim();
    }
    return '';
}

function normalizeTimestamp(leaf, delta) {
    const candidates = [
        leaf?.timeEnd,
        leaf?.timeStart,
        leaf?.timeLabel,
        delta?.time,
    ];
    for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) return c.trim();
    }
    return '';
}

function stripNpcNameBrackets(raw) {
    if (typeof raw !== 'string') return '';
    return raw
        .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
        .replace(/[（(][^）)]*[）)]|【[^】]*】|\[[^\]]*\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeNpcNameForDedup(raw) {
    return stripNpcNameBrackets(raw).toLowerCase();
}

function matchExistingNpcId(graph, rawName) {
    if (!graph || !graph.npcs || typeof rawName !== 'string') return null;
    const trimmed = rawName.trim();
    if (!trimmed) return null;

    if (typeof graph.resolveNpcId === 'function') {
        const resolved = graph.resolveNpcId(trimmed);
        if (resolved && resolved !== '__USER__' && graph.npcs.has(resolved)) {
            return resolved;
        }
        const clean = stripNpcNameBrackets(trimmed);
        if (clean && clean !== trimmed) {
            const resolvedClean = graph.resolveNpcId(clean);
            if (resolvedClean && resolvedClean !== '__USER__' && graph.npcs.has(resolvedClean)) {
                return resolvedClean;
            }
        }
    }

    const normTarget = normalizeNpcNameForDedup(trimmed);
    if (!normTarget) return null;

    const matchedIds = new Set();
    for (const npc of graph.npcs.values()) {
        if (!npc || !npc.id || npc.id === '__USER__') continue;
        const forms = [npc.id, npc.name, ...(Array.isArray(npc.aliases) ? npc.aliases : [])];
        for (const f of forms) {
            if (normalizeNpcNameForDedup(f) === normTarget) {
                matchedIds.add(npc.id);
                break;
            }
        }
    }
    return matchedIds.size === 1 ? [...matchedIds][0] : null;
}

function resolveOrEnsureNpcForBaiBai(graph, rawName, registeredNpcIds) {
    const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
    if (!trimmed) return trimmed;
    const matchedId = matchExistingNpcId(graph, trimmed);
    if (matchedId) {
        const existing = graph.npcs.get(matchedId);
        if (existing) {
            const clean = stripNpcNameBrackets(trimmed);
            const extras = [trimmed, clean].filter(a => a && a !== existing.id && a !== existing.name);
            if (extras.length > 0) {
                const prev = Array.isArray(existing.aliases) ? existing.aliases : [];
                existing.aliases = [...new Set([...prev, ...extras])];
            }
        }
        return matchedId;
    }
    const cleanName = stripNpcNameBrackets(trimmed) || trimmed;
    const initialAliases = trimmed !== cleanName ? [trimmed] : [];
    const newId = graph.ensureNpc(cleanName, cleanName, initialAliases);
    if (newId && newId !== '__USER__') {
        registeredNpcIds.add(newId);
    }
    return newId;
}

function isProtagonistName(name, protagonistName) {
    if (typeof name !== 'string') return false;
    const trimmed = name.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (lower === 'user' || lower === '__user__' || lower === '主角' || lower === '玩家') {
        return true;
    }
    if (protagonistName && lower === protagonistName.trim().toLowerCase()) {
        return true;
    }
    return false;
}

function resolveProtagonistIdentity(ctx, options = {}) {
    const name = String(options.protagonistName || ctx?.name1 || '').trim();
    const id = name || '__USER__';
    return { name, id };
}

function isBaiBaiEvent(evId, ev) {
    if (typeof evId === 'string' && evId.startsWith('evt_bbs_')) return true;
    if (ev && typeof ev === 'object' && ev.baibaiImport) return true;
    return false;
}

function buildNpcDeltaSummaryText(npcDelta) {
    const parts = [];
    if (npcDelta.gender) parts.push(`性别：${npcDelta.gender}`);
    if (npcDelta.age) {
        const ageText = npcDelta.ageTime ? `${npcDelta.age}（${npcDelta.ageTime}）` : String(npcDelta.age);
        parts.push(`年龄：${ageText}`);
    }
    if (npcDelta.title) parts.push(`身份/称谓：${npcDelta.title}`);
    if (npcDelta.desc) parts.push(`外貌/简介：${npcDelta.desc}`);
    if (npcDelta.personality) parts.push(`性格：${npcDelta.personality}`);
    if (npcDelta.ties) parts.push(`社会关系：${npcDelta.ties}`);
    return parts.join('；');
}

function buildProtagonistProfileText(proto) {
    const parts = [];
    if (proto.gender) parts.push(`性别：${proto.gender}`);
    if (proto.age) {
        const ageText = proto.ageTime ? `${proto.age}（${proto.ageTime}）` : String(proto.age);
        parts.push(`年龄：${ageText}`);
    }
    if (proto.identity) parts.push(`身份：${proto.identity}`);
    if (proto.appearance) parts.push(`外貌：${proto.appearance}`);
    return parts.join('；');
}

function buildSceneFocusText(focus) {
    if (!isPlainObject(focus)) return '';
    const parts = [];
    if (typeof focus.situation === 'string' && focus.situation.trim()) {
        parts.push(focus.situation.trim());
    }
    if (typeof focus.currentFocus === 'string' && focus.currentFocus.trim()) {
        parts.push(`焦点：${focus.currentFocus.trim()}`);
    }
    if (typeof focus.tension === 'string' && focus.tension.trim()) {
        parts.push(`张力：${focus.tension.trim()}`);
    }
    if (typeof focus.pendingBeat === 'string' && focus.pendingBeat.trim()) {
        parts.push(`待接节拍：${focus.pendingBeat.trim()}`);
    }
    return parts.join('；');
}

function applyVarOp(targetVars, opObj) {
    if (!isPlainObject(targetVars) || !isPlainObject(opObj)) return;
    const rawPath = typeof opObj.path === 'string' ? opObj.path.trim() : '';
    if (!rawPath) return;
    const parts = rawPath.split('.').map(p => p.trim()).filter(Boolean);
    if (!parts.length) return;
    if (parts.some(p => p === '__proto__' || p === 'constructor' || p === 'prototype')) return;

    const op = opObj.op;
    let cursor = targetVars;
    for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        if (!isPlainObject(cursor[seg])) {
            if (op === 'remove') return;
            cursor[seg] = {};
        }
        cursor = cursor[seg];
    }
    const lastKey = parts[parts.length - 1];

    if (op === 'set') {
        cursor[lastKey] = cloneJson(opObj.value);
    } else if (op === 'assign') {
        if (opObj.key !== undefined && opObj.key !== null) {
            const subKey = String(opObj.key);
            if (subKey === '__proto__' || subKey === 'constructor' || subKey === 'prototype') return;
            if (!isPlainObject(cursor[lastKey])) cursor[lastKey] = {};
            cursor[lastKey][subKey] = cloneJson(opObj.value);
        } else if (isPlainObject(opObj.value)) {
            if (!isPlainObject(cursor[lastKey])) cursor[lastKey] = {};
            Object.assign(cursor[lastKey], cloneJson(opObj.value));
        } else {
            cursor[lastKey] = cloneJson(opObj.value);
        }
    } else if (op === 'remove') {
        if (opObj.key !== undefined && opObj.key !== null) {
            const subKey = String(opObj.key);
            if (isPlainObject(cursor[lastKey])) delete cursor[lastKey][subKey];
        } else {
            delete cursor[lastKey];
        }
    } else if (op === 'add') {
        const deltaNum = Number(opObj.delta ?? opObj.value ?? 0);
        if (!Number.isFinite(deltaNum)) return;
        const curNum = Number(cursor[lastKey] ?? 0);
        cursor[lastKey] = (Number.isFinite(curNum) ? curNum : 0) + deltaNum;
    }
}

function formatCarriedItemsSummary(itemsMap) {
    const carried = [];
    for (const item of itemsMap.values()) {
        if (!item || item.carried === false) continue;
        let label = item.name;
        if (Number.isFinite(item.qty) && item.qty !== 1) {
            label += `×${item.qty}`;
        }
        if (item.desc) {
            label += `（${item.desc}）`;
        }
        carried.push(label);
    }
    return carried.join('、').slice(0, 120);
}

/**
 * 探测当前聊天的柏宝书叶子数据源（仅在线 API 与当前 ctx.chat[i].extra.bbs_leaf）
 */
export function detectBaiBaiBookSource(ctx, { api } = {}) {
    const warnings = [];
    const omittedFloors = [];
    const staleSwipeFloors = [];
    const leaves = [];

    if (!ctx || !Array.isArray(ctx.chat)) {
        return {
            sourceMode: 'none',
            pluginVersion: null,
            chatId: '',
            leaves,
            omittedFloors,
            staleSwipeFloors,
            missingAiFloors: [],
            hasVars: false,
            snapshotVars: null,
            warnings: ['当前上下文或聊天记录无效'],
        };
    }

    const chatId = getChatId(ctx);
    const stApi = api !== undefined ? api : globalThis.STBaiBaiBook;
    let useApi = false;
    let pluginVersion = null;
    let snapshot = null;

    if (stApi && typeof stApi === 'object' && stApi.apiVersion === 1) {
        pluginVersion = typeof stApi.pluginVersion === 'string' ? stApi.pluginVersion : null;
        let apiChatId = '';
        try {
            if (typeof stApi.getSnapshot === 'function') {
                snapshot = stApi.getSnapshot();
                if (snapshot?.chat?.id) apiChatId = String(snapshot.chat.id).trim();
            }
            if (!apiChatId && typeof stApi.getFloor === 'function') {
                const probe = stApi.getFloor(0);
                if (probe?.chat?.id) apiChatId = String(probe.chat.id).trim();
            }
        } catch (err) {
            warnings.push(`读取柏宝书在线 API 失败，已降级为直读聊天记录：${err?.message || err}`);
            snapshot = null;
        }

        if (apiChatId && chatId && apiChatId !== chatId) {
            warnings.push(`柏宝书在线 API 当前聊天 ID（${apiChatId}）与当前聊天（${chatId}）不一致，已拒绝采信跨聊天 API 并降级直读聊天记录`);
            useApi = false;
            snapshot = null;
        } else if (typeof stApi.getFloor === 'function' || typeof stApi.getSnapshot === 'function') {
            useApi = true;
        }
    }

    const hasApiCoverage = Array.isArray(snapshot?.coverage?.missingAiFloors);
    const coveredOrOmittedFloors = new Set();
    let sawApiLeaf = false;
    let sawExtraLeaf = false;
    let hasVarOps = false;

    for (let i = 0; i < ctx.chat.length; i++) {
        const msg = ctx.chat[i];
        if (!msg || typeof msg !== 'object') continue;
        const rawExtra = isPlainObject(msg.extra) ? msg.extra : {};
        const rawLeaf = isPlainObject(rawExtra.bbs_leaf) ? rawExtra.bbs_leaf : null;

        let floorDto = null;
        if (useApi && typeof stApi.getFloor === 'function') {
            try {
                const dto = stApi.getFloor(i);
                const dtoChatId = dto?.chat?.id ? String(dto.chat.id).trim() : '';
                if (dtoChatId && chatId && dtoChatId !== chatId) {
                    warnings.push(`第 ${i} 楼柏宝书 API 返回跨聊天数据，已忽略该楼 API 结果`);
                } else if (dto && typeof dto === 'object') {
                    floorDto = dto;
                }
            } catch (err) {
                warnings.push(`读取第 ${i} 楼柏宝书 API 失败（已回退 extra.bbs_leaf）：${err?.message || err}`);
            }
        }

        if (rawExtra.bbs_omit === true || floorDto?.omitted === true) {
            omittedFloors.push(i);
            coveredOrOmittedFloors.add(i);
            continue;
        }

        const apiHasStoredLeaf = Boolean(floorDto?.memory?.stored);
        if (apiHasStoredLeaf) {
            if (floorDto.memory.valid === false) {
                staleSwipeFloors.push(i);
                continue;
            }
            const leafId = String(floorDto.memory.id || rawLeaf?.id || `floor_${i}`).trim();
            if (!leafId) continue;
            const delta = isPlainObject(floorDto.memory.delta)
                ? cloneJson(floorDto.memory.delta)
                : (isPlainObject(rawLeaf?.delta) ? cloneJson(rawLeaf.delta) : {});
            if (Array.isArray(delta.varOps) && delta.varOps.length > 0) hasVarOps = true;
            const isSeed = Boolean(floorDto?.memory?.seed ?? rawLeaf?.seed ?? rawLeaf?.isSeed);
            const leaf = {
                id: leafId,
                text: typeof floorDto.memory.summary === 'string'
                    ? floorDto.memory.summary
                    : (typeof rawLeaf?.text === 'string' ? rawLeaf.text : ''),
                delta,
                timeStart: floorDto.memory.timeStart ?? rawLeaf?.timeStart ?? undefined,
                timeEnd: floorDto.memory.timeEnd ?? rawLeaf?.timeEnd ?? undefined,
                timeLabel: floorDto.memory.timeLabel ?? rawLeaf?.timeLabel ?? undefined,
                createdAt: floorDto.memory.createdAt ?? rawLeaf?.createdAt ?? 0,
                seed: isSeed,
                floor: i,
                isSeed,
                msg,
                stamp: floorStamp(msg),
                source: 'api',
            };
            leaves.push(leaf);
            coveredOrOmittedFloors.add(i);
            sawApiLeaf = true;
            continue;
        }

        if (rawLeaf && typeof rawLeaf.id === 'string' && rawLeaf.id.trim()) {
            const leafSwipe = Number.isInteger(rawLeaf.swipe) ? rawLeaf.swipe : 0;
            const msgSwipe = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
            if (leafSwipe !== msgSwipe) {
                staleSwipeFloors.push(i);
                continue;
            }
            const delta = isPlainObject(rawLeaf.delta) ? cloneJson(rawLeaf.delta) : {};
            if (Array.isArray(delta.varOps) && delta.varOps.length > 0) hasVarOps = true;
            const isSeed = Boolean(floorDto?.memory?.seed ?? rawLeaf?.seed ?? rawLeaf?.isSeed);
            const leaf = {
                id: rawLeaf.id.trim(),
                text: typeof rawLeaf.text === 'string' ? rawLeaf.text : '',
                delta,
                timeStart: rawLeaf.timeStart ?? undefined,
                timeEnd: rawLeaf.timeEnd ?? undefined,
                timeLabel: rawLeaf.timeLabel ?? undefined,
                createdAt: rawLeaf.createdAt ?? 0,
                seed: isSeed,
                floor: i,
                isSeed,
                msg,
                stamp: floorStamp(msg),
                source: 'chat_extra',
            };
            leaves.push(leaf);
            coveredOrOmittedFloors.add(i);
            sawExtraLeaf = true;
        }
    }

    let missingAiFloors = [];
    if (hasApiCoverage) {
        missingAiFloors = snapshot.coverage.missingAiFloors.filter(f => Number.isInteger(f) && f >= 0);
    } else {
        for (let i = 0; i < ctx.chat.length; i++) {
            const msg = ctx.chat[i];
            if (!msg || typeof msg !== 'object') continue;
            const rawExtra = isPlainObject(msg.extra) ? msg.extra : {};
            if (msg.is_user || msg.is_system || rawExtra.bbs_hidden === true || rawExtra.bbs_omit === true) continue;
            if (!coveredOrOmittedFloors.has(i)) {
                missingAiFloors.push(i);
            }
        }
    }

    const snapshotVars = useApi && isPlainObject(snapshot?.vars) ? cloneJson(snapshot.vars) : null;
    const hasSnapshotVars = Boolean(snapshotVars && Object.keys(snapshotVars).length > 0);
    const hasVars = hasSnapshotVars || hasVarOps;

    let sourceMode = 'none';
    if (useApi && (sawApiLeaf || hasSnapshotVars || leaves.length === 0)) {
        sourceMode = sawApiLeaf ? 'api' : (sawExtraLeaf ? 'chat_extra' : 'api');
    } else if (sawExtraLeaf) {
        sourceMode = 'chat_extra';
    }

    return {
        sourceMode,
        pluginVersion,
        chatId,
        leaves,
        omittedFloors,
        staleSwipeFloors,
        missingAiFloors,
        hasVars,
        snapshotVars,
        warnings,
    };
}

/**
 * 判断某条叶子在当前冲突策略下是否会被跳过，并收集其目标事件 ID
 */
function classifyLeafConflict(leaf, graph, conflictStrategy) {
    const eventId = leaf.isSeed ? `evt_bbs_seed_${leaf.id}` : `evt_bbs_leaf_${leaf.id}`;
    if (conflictStrategy === 'replace_all') {
        return { skip: false, eventId, reason: '' };
    }
    if (!graph) {
        return { skip: false, eventId, reason: '' };
    }
    if (conflictStrategy === 'overwrite_baibai') {
        // overwrite_baibai 会在导入前先清理所有旧柏宝书事件；若同楼层仍被非柏宝书事件占据，仍正常导入或按楼层记录
        return { skip: false, eventId, reason: '' };
    }
    // 默认 skip_covered
    if (leaf.isSeed) {
        if (graph.events?.has(eventId)) {
            return { skip: true, eventId, reason: 'seed_exists' };
        }
        return { skip: false, eventId, reason: '' };
    }
    if (graph.coveredFloors?.has(leaf.floor)) {
        return { skip: true, eventId, reason: 'covered_floor' };
    }
    if (graph.events) {
        for (const [evId, ev] of graph.events.entries()) {
            if (!ev || isBaiBaiEvent(evId, ev)) continue;
            if (ev.shujukuBaseline === true || ev.shujukuImport === true) continue;
            if (ev.messageId === leaf.floor) {
                return { skip: true, eventId, reason: 'non_baibai_floor_event' };
            }
        }
    }
    return { skip: false, eventId, reason: '' };
}

function isSkippedNpc(name, protagonistName, isFilteredCardTitle) {
    if (typeof name !== 'string' || !name.trim()) return true;
    const trimmed = name.trim();
    if (isProtagonistName(trimmed, protagonistName)) return true;
    if (typeof isFilteredCardTitle === 'function' && isFilteredCardTitle(trimmed)) return true;
    return false;
}

/**
 * 将单条柏宝书叶子编译为图谱 ingestEvent 载荷及跨楼状态变更
 */
function compileLeafPayload(leaf, state, options) {
    const { protagonistName, protagonistId, isFilteredCardTitle } = options;
    const delta = isPlainObject(leaf.delta) ? leaf.delta : {};
    const eventId = leaf.isSeed ? `evt_bbs_seed_${leaf.id}` : `evt_bbs_leaf_${leaf.id}`;
    const messageId = leaf.isSeed ? -1 : leaf.floor;
    const timestamp = normalizeTimestamp(leaf, delta);
    const location = normalizeLocation(delta);

    const absentStateRe = /睡觉|熟睡|睡着|沉睡|入睡|昏迷|昏睡|晕倒|失去意识|不在场|已离开|切视角/;
    let protagonistPresent = undefined;
    if (!leaf.isSeed) {
        const protoCondition = typeof delta.protagonist?.condition === 'string'
            ? delta.protagonist.condition.trim()
            : '';
        const protoStateText = typeof delta.protagonist?.state === 'string'
            ? delta.protagonist.state.trim()
            : (typeof delta.protagonistState === 'string' ? delta.protagonistState.trim() : '');
        const explicitAbsentByScene = isPlainObject(delta.sceneFocus) && delta.sceneFocus.protagonistPresent === false;
        const explicitAbsentByDelta = delta.protagonistPresent === false;
        const sceneFocusTextForAbsence = isPlainObject(delta.sceneFocus)
            ? [delta.sceneFocus.situation, delta.sceneFocus.currentFocus].filter(v => typeof v === 'string').join(' ')
            : '';
        const isProtagonistAbsent = explicitAbsentByScene
            || explicitAbsentByDelta
            || absentStateRe.test(protoCondition)
            || absentStateRe.test(protoStateText)
            || /主角不在场|切视角|离开现场|主角已离开|主角昏迷|主角熟睡/.test(sceneFocusTextForAbsence);
        protagonistPresent = !isProtagonistAbsent;
    }

    const facts = [];
    const epistemicGrants = [];
    const statusDelta = {};
    const relationDelta = [];
    const revokedKnowledge = [];
    const sceneParticipantsSet = new Set();

    const addParticipant = (rawName) => {
        if (isSkippedNpc(rawName, protagonistName, isFilteredCardTitle)) return null;
        const npcId = rawName.trim();
        sceneParticipantsSet.add(npcId);
        state.discoveredNpcs.add(npcId);
        return npcId;
    };

    // 1. 收集 sceneFocus.participants 与 npcs.add/update 的在场 NPC
    if (isPlainObject(delta.sceneFocus) && Array.isArray(delta.sceneFocus.participants)) {
        for (const p of delta.sceneFocus.participants) {
            addParticipant(p);
        }
    }
    const npcBucket = isPlainObject(delta.npcs) ? delta.npcs : {};
    const npcRecords = [
        ...(Array.isArray(npcBucket.add) ? npcBucket.add : []),
        ...(Array.isArray(npcBucket.update) ? npcBucket.update : []),
    ];
    for (const n of npcRecords) {
        if (!isPlainObject(n) || typeof n.name !== 'string') continue;
        addParticipant(n.name);
    }
    const sceneParticipants = [...sceneParticipantsSet];

    const ensureStatusBucket = (id) => {
        if (!statusDelta[id]) statusDelta[id] = {};
        return statusDelta[id];
    };

    const pushFactWithGrants = (factObj, grants = [], isNarratorBg = false) => {
        const cleanGrants = isNarratorBg ? [] : grants.filter(g => g && g.npcId && g.factId);
        const narratorBackground = cleanGrants.length === 0 ? true : false;
        facts.push({
            ...factObj,
            __narratorBackground: narratorBackground,
        });
        for (const g of cleanGrants) {
            epistemicGrants.push(g);
        }
    };

    // 2. 叙事摘要 leaf.text
    const summaryText = typeof leaf.text === 'string' ? leaf.text.trim() : '';
    if (summaryText) {
        const factId = `fact_bbs_${leaf.id}_summary`;
        const grants = sceneParticipants.map(npcId => ({
            npcId,
            factId,
            sourceType: 'WITNESS',
            learnedAtMsg: messageId,
        }));
        pushFactWithGrants({
            id: factId,
            content: summaryText,
            entities: [...sceneParticipants],
            ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
            timestamp,
        }, grants, sceneParticipants.length === 0);
    }

    // 3. sceneFocus（仅在有内容且不等同于 leaf.text 时生成）
    const focusText = buildSceneFocusText(delta.sceneFocus);
    if (focusText && focusText !== summaryText) {
        const factId = `fact_bbs_${leaf.id}_focus`;
        const grants = sceneParticipants.map(npcId => ({
            npcId,
            factId,
            sourceType: 'WITNESS',
            learnedAtMsg: messageId,
        }));
        pushFactWithGrants({
            id: factId,
            content: focusText,
            entities: [...sceneParticipants],
            ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
            timestamp,
        }, grants, sceneParticipants.length === 0);
    }

    // 4. 主角状态与长期档案
    if (isPlainObject(delta.protagonist)) {
        const proto = delta.protagonist;
        const pStatus = {};
        if (typeof proto.outfit === 'string' && proto.outfit.trim()) {
            pStatus.outfit = proto.outfit.trim();
        }
        if (typeof proto.condition === 'string' && proto.condition.trim()) {
            pStatus.state = proto.condition.trim();
        }
        if (Object.keys(pStatus).length > 0) {
            Object.assign(ensureStatusBucket(protagonistId), pStatus);
        }
        const profileText = buildProtagonistProfileText(proto);
        if (profileText) {
            const factId = `fact_bbs_${leaf.id}_protagonist`;
            pushFactWithGrants({
                id: factId,
                content: `${protagonistName || '主角'}档案：${profileText}`,
                entities: [protagonistId],
                isCore: true,
                protagonistKnown: true,
                timestamp,
            }, [], true);
        }
    }
    if (location) {
        ensureStatusBucket(protagonistId).location = location;
    }

    // 5. NPC 状态、档案、外在关系、私密内心好感
    for (let idx = 0; idx < npcRecords.length; idx++) {
        const n = npcRecords[idx];
        if (!isPlainObject(n) || isSkippedNpc(n.name, protagonistName, isFilteredCardTitle)) continue;
        const npcId = n.name.trim();
        const slug = slugifyKey(npcId, `n${idx}`);

        const nStatus = {};
        if (typeof n.outfit === 'string' && n.outfit.trim()) nStatus.outfit = n.outfit.trim();
        if (typeof n.condition === 'string' && n.condition.trim()) nStatus.state = n.condition.trim();
        if (typeof n.location === 'string' && n.location.trim()) nStatus.location = n.location.trim();
        if (typeof n.personality === 'string' && n.personality.trim()) nStatus.personality = n.personality.trim();
        if (Object.keys(nStatus).length > 0) {
            Object.assign(ensureStatusBucket(npcId), nStatus);
        }

        const profileText = buildNpcDeltaSummaryText(n);
        if (profileText) {
            const factId = `fact_bbs_${leaf.id}_npc_${slug}`;
            const grants = [
                {
                    npcId,
                    factId,
                    sourceType: 'ACTOR',
                    learnedAtMsg: messageId,
                },
                ...sceneParticipants
                    .filter(p => p !== npcId)
                    .map(p => ({
                        npcId: p,
                        factId,
                        sourceType: 'WITNESS',
                        learnedAtMsg: messageId,
                    })),
            ];
            pushFactWithGrants({
                id: factId,
                content: `${npcId}档案：${profileText}`,
                entities: [npcId],
                isCore: Boolean(n.important),
                ...(leaf.isSeed === true ? { protagonistKnown: false } : (protagonistPresent === true ? { protagonistKnown: true } : {})),
                timestamp,
            }, grants, false);
        }

        // 外在态度与关系（注意：0 是有效值！）
        const outerLabel = formatAffinityOuter(n.affinityOuter);
        const relParts = [];
        if (typeof n.relation === 'string' && n.relation.trim()) {
            relParts.push(n.relation.trim());
        }
        if (outerLabel) {
            relParts.push(`态度：${outerLabel}`);
        }
        if (relParts.length > 0 && npcId !== protagonistId) {
            relationDelta.push({
                from: npcId,
                to: protagonistId,
                label: relParts.join(' / ').slice(0, 60),
            });
        }

        // 内心好感防读心（注意：0 是有效值！仅授予本人 ACTOR 边）
        const hasAffinityInner = n.affinityInner !== undefined && n.affinityInner !== null && Number.isInteger(n.affinityInner);
        const innerLabel = hasAffinityInner ? formatAffinityInner(n.affinityInner) : '';
        const affinityNote = typeof n.affinityNote === 'string' ? n.affinityNote.trim() : '';
        if (innerLabel || affinityNote) {
            const parts = [];
            if (innerLabel) parts.push(`内心好感：${innerLabel}（${n.affinityInner}）`);
            if (affinityNote) parts.push(`备注：${affinityNote}`);
            const factId = `fact_bbs_${leaf.id}_affinity_${slug}`;
            pushFactWithGrants({
                id: factId,
                content: `${npcId}对${protagonistName || '主角'}的真实心意：${parts.join('；')}`,
                entities: [npcId, protagonistId],
                isSecret: true,
                protagonistKnown: false,
                timestamp,
            }, [{
                npcId,
                factId,
                sourceType: 'ACTOR',
                learnedAtMsg: messageId,
            }], false);
        }
    }

    // 6. 物品增量（跨楼维护随身物品 Map）
    if (isPlainObject(delta.items)) {
        const itemsBucket = delta.items;
        let carriedChanged = false;
        let itemFactIdx = 0;

        if (Array.isArray(itemsBucket.add)) {
            for (const item of itemsBucket.add) {
                if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
                const name = item.name.trim();
                const entry = {
                    name,
                    desc: typeof item.desc === 'string' ? item.desc.trim() : '',
                    qty: Number.isFinite(item.qty) ? item.qty : 1,
                    carried: item.carried !== false,
                    location: typeof item.location === 'string' ? item.location.trim() : '',
                };
                state.itemsMap.set(name, entry);
                if (entry.carried) {
                    carriedChanged = true;
                } else {
                    const factId = `fact_bbs_${leaf.id}_item_${itemFactIdx++}`;
                    const locText = entry.location ? `存放于${entry.location}` : '未随身携带';
                    const content = `物品「${entry.name}」×${entry.qty}（${locText}${entry.desc ? '；' + entry.desc : ''}）`;
                    const grants = sceneParticipants.map(p => ({ npcId: p, factId, sourceType: 'WITNESS', learnedAtMsg: messageId }));
                    pushFactWithGrants({
                        id: factId,
                        content,
                        entities: [...sceneParticipants],
                        ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
                        timestamp,
                    }, grants, sceneParticipants.length === 0);
                }
            }
        }
        if (Array.isArray(itemsBucket.update)) {
            for (const item of itemsBucket.update) {
                if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
                const name = item.name.trim();
                const prev = state.itemsMap.get(name) || { name, desc: '', qty: 1, carried: true, location: '' };
                const wasCarried = prev.carried !== false;
                const next = {
                    name,
                    desc: item.desc !== undefined ? String(item.desc ?? '').trim() : prev.desc,
                    qty: item.qty !== undefined && Number.isFinite(item.qty) ? item.qty : prev.qty,
                    carried: item.carried !== undefined ? item.carried !== false : prev.carried,
                    location: item.location !== undefined ? String(item.location ?? '').trim() : prev.location,
                };
                state.itemsMap.set(name, next);
                if (wasCarried || next.carried) carriedChanged = true;
                if (!next.carried && next.location) {
                    const factId = `fact_bbs_${leaf.id}_item_${itemFactIdx++}`;
                    const content = `物品「${next.name}」×${next.qty}存放于${next.location}${next.desc ? '（' + next.desc + '）' : ''}`;
                    const grants = sceneParticipants.map(p => ({ npcId: p, factId, sourceType: 'WITNESS', learnedAtMsg: messageId }));
                    pushFactWithGrants({
                        id: factId,
                        content,
                        entities: [...sceneParticipants],
                        ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
                        timestamp,
                    }, grants, sceneParticipants.length === 0);
                }
            }
        }
        if (Array.isArray(itemsBucket.remove)) {
            for (const rawName of itemsBucket.remove) {
                if (typeof rawName !== 'string' || !rawName.trim()) continue;
                const name = rawName.trim();
                const prev = state.itemsMap.get(name);
                if (prev?.carried !== false) carriedChanged = true;
                state.itemsMap.delete(name);
                const factId = `fact_bbs_${leaf.id}_item_${itemFactIdx++}`;
                const content = `物品「${name}」已移除/消耗。`;
                const grants = sceneParticipants.map(p => ({ npcId: p, factId, sourceType: 'WITNESS', learnedAtMsg: messageId }));
                pushFactWithGrants({
                    id: factId,
                    content,
                    entities: [...sceneParticipants],
                    ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
                    timestamp,
                }, grants, sceneParticipants.length === 0);
            }
        }
        if (carriedChanged) {
            ensureStatusBucket(protagonistId).items = formatCarriedItemsSummary(state.itemsMap);
        }
    }

    // 7. 场景描述增量（add / update / ops）
    if (isPlainObject(delta.scenes)) {
        let sceneIdx = 0;
        const emitSceneDesc = (pathArr, desc) => {
            if (typeof desc !== 'string' || !desc.trim()) return;
            const pathLabel = Array.isArray(pathArr)
                ? pathArr.map(p => String(p ?? '').trim()).filter(Boolean).join(' > ')
                : '';
            const factId = `fact_bbs_${leaf.id}_scene_${sceneIdx++}`;
            const content = pathLabel ? `地点「${pathLabel}」：${desc.trim()}` : `地点描述：${desc.trim()}`;
            pushFactWithGrants({
                id: factId,
                content,
                entities: [],
                ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
                timestamp,
            }, [], true);
        };
        if (Array.isArray(delta.scenes.add)) {
            for (const s of delta.scenes.add) {
                if (isPlainObject(s)) emitSceneDesc(s.path, s.desc);
            }
        }
        if (Array.isArray(delta.scenes.update)) {
            for (const s of delta.scenes.update) {
                if (isPlainObject(s)) emitSceneDesc(s.path, s.desc);
            }
        }
        if (Array.isArray(delta.scenes.ops)) {
            for (const op of delta.scenes.ops) {
                if (isPlainObject(op) && (op.op === 'add' || op.op === 'update')) {
                    emitSceneDesc(op.path, op.desc);
                }
            }
        }
    }

    // 8. 计划与悬念（支持确定性 ID 跨楼 supersedesFactId 链）
    if (isPlainObject(delta.plans)) {
        const plans = delta.plans;
        if (Array.isArray(plans.add)) {
            for (let addIdx = 0; addIdx < plans.add.length; addIdx++) {
                const p = plans.add[addIdx];
                if (!isPlainObject(p) || typeof p.content !== 'string' || !p.content.trim()) continue;
                const planId = `plan:${leaf.id}#${addIdx}`;
                const factId = `fact_bbs_${leaf.id}_plan_${addIdx}`;
                const kindLabel = p.kind === 'suspense' ? '悬念' : '计划';
                const extra = p.targetTime ? `（目标时间：${p.targetTime}）` : '';
                const grants = sceneParticipants.map(npcId => ({ npcId, factId, sourceType: 'WITNESS', learnedAtMsg: messageId }));
                pushFactWithGrants({
                    id: factId,
                    content: `[${kindLabel}] ${p.content.trim()}${extra}`,
                    entities: [...sceneParticipants],
                    ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
                    timestamp: p.createdTime || timestamp,
                }, grants, sceneParticipants.length === 0);
                state.planFactMap.set(planId, factId);
            }
        }
        if (Array.isArray(plans.update)) {
            for (let updIdx = 0; updIdx < plans.update.length; updIdx++) {
                const p = plans.update[updIdx];
                if (!isPlainObject(p) || typeof p.id !== 'string' || !p.id.trim()) continue;
                const planId = p.id.trim();
                const prevFactId = state.planFactMap.get(planId) || null;
                const factId = `fact_bbs_${leaf.id}_plan_u${updIdx}`;
                const parts = [];
                if (typeof p.content === 'string' && p.content.trim()) parts.push(p.content.trim());
                if (typeof p.targetTime === 'string' && p.targetTime.trim()) parts.push(`目标时间：${p.targetTime.trim()}`);
                if (!parts.length) continue;
                const grants = sceneParticipants.map(npcId => ({ npcId, factId, sourceType: 'WITNESS', learnedAtMsg: messageId }));
                pushFactWithGrants({
                    id: factId,
                    content: `[计划更新] ${parts.join('；')}`,
                    entities: [...sceneParticipants],
                    supersedesFactId: prevFactId,
                    ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
                    timestamp,
                }, grants, sceneParticipants.length === 0);
                state.planFactMap.set(planId, factId);
            }
        }
        if (Array.isArray(plans.resolve)) {
            for (let resIdx = 0; resIdx < plans.resolve.length; resIdx++) {
                const item = plans.resolve[resIdx];
                const planId = typeof item === 'string' ? item.trim() : (isPlainObject(item) ? String(item.id || '').trim() : '');
                if (!planId) continue;
                const outcome = isPlainObject(item) && item.outcome ? String(item.outcome) : 'done';
                const reason = isPlainObject(item) && typeof item.reason === 'string' ? item.reason.trim() : '';
                const outcomeLabel = outcome === 'cancelled' ? '已取消' : (outcome === 'failed' ? '已失败' : '已完成');
                const prevFactId = state.planFactMap.get(planId) || null;
                const factId = `fact_bbs_${leaf.id}_plan_r${resIdx}`;
                const content = `[计划${outcomeLabel}] ${reason || planId}`;
                const grants = sceneParticipants.map(npcId => ({ npcId, factId, sourceType: 'WITNESS', learnedAtMsg: messageId }));
                pushFactWithGrants({
                    id: factId,
                    content,
                    entities: [...sceneParticipants],
                    supersedesFactId: prevFactId,
                    ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
                    timestamp,
                }, grants, sceneParticipants.length === 0);
                state.planFactMap.set(planId, factId);
            }
        }
    }

    // 9. 生活细节（支持确定性 ID 跨楼 supersedesFactId 链）
    if (isPlainObject(delta.lifeDetails)) {
        const ld = delta.lifeDetails;
        const emitLifeDetail = (item, factId, prevFactId, detailId) => {
            if (!isPlainObject(item) || typeof item.text !== 'string' || !item.text.trim()) return;
            const rawSubject = typeof item.subject === 'string' ? item.subject.trim() : '';
            const isProto = !rawSubject || isProtagonistName(rawSubject, protagonistName);
            const isCore = item.tier === 'pinned';
            if (isProto) {
                const grants = sceneParticipants.map(npcId => ({ npcId, factId, sourceType: 'WITNESS', learnedAtMsg: messageId }));
                pushFactWithGrants({
                    id: factId,
                    content: item.text.trim(),
                    entities: [protagonistId, ...sceneParticipants],
                    isCore,
                    isSecret: sceneParticipants.length === 0,
                    supersedesFactId: prevFactId,
                    ...(protagonistPresent === true ? { protagonistKnown: true } : {}),
                    timestamp,
                }, grants, sceneParticipants.length === 0);
            } else {
                const npcId = addParticipant(rawSubject) || rawSubject;
                if (isSkippedNpc(npcId, protagonistName, isFilteredCardTitle)) return;
                const grants = [
                    { npcId, factId, sourceType: 'ACTOR', learnedAtMsg: messageId },
                    ...sceneParticipants
                        .filter(p => p !== npcId)
                        .map(p => ({ npcId: p, factId, sourceType: 'WITNESS', learnedAtMsg: messageId })),
                ];
                pushFactWithGrants({
                    id: factId,
                    content: `${npcId}：${item.text.trim()}`,
                    entities: [npcId],
                    isCore,
                    supersedesFactId: prevFactId,
                    timestamp,
                }, grants, false);
            }
            if (detailId) state.detailFactMap.set(detailId, factId);
        };

        if (Array.isArray(ld.add)) {
            for (let addIdx = 0; addIdx < ld.add.length; addIdx++) {
                const item = ld.add[addIdx];
                const detailId = `detail:${leaf.id}#${addIdx}`;
                const factId = `fact_bbs_${leaf.id}_detail_${addIdx}`;
                emitLifeDetail(item, factId, null, detailId);
            }
        }
        if (Array.isArray(ld.update)) {
            for (let updIdx = 0; updIdx < ld.update.length; updIdx++) {
                const item = ld.update[updIdx];
                if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
                const detailId = item.id.trim();
                const prevFactId = state.detailFactMap.get(detailId) || null;
                const factId = `fact_bbs_${leaf.id}_detail_u${updIdx}`;
                emitLifeDetail(item, factId, prevFactId, detailId);
            }
        }
    }

    // 10. 知识隔离 op（op: 'add' | 'update' | 'remove'）
    if (Array.isArray(delta.knowledge)) {
        for (let opIdx = 0; opIdx < delta.knowledge.length; opIdx++) {
            const op = delta.knowledge[opIdx];
            if (!isPlainObject(op)) continue;
            if (op.op === 'add') {
                if (typeof op.text !== 'string' || !op.text.trim()) continue;
                if (isSkippedNpc(op.subject, protagonistName, isFilteredCardTitle)) continue;
                const npcId = op.subject.trim();
                addParticipant(npcId);
                const knowId = `know:${leaf.id}#${opIdx}`;
                const factId = `fact_bbs_${leaf.id}_know_${opIdx}`;
                pushFactWithGrants({
                    id: factId,
                    content: `${npcId}已知/认为关于${protagonistName || '主角'}：${op.text.trim()}`,
                    entities: [protagonistId, npcId],
                    isSecret: true,
                    protagonistKnown: false,
                    timestamp,
                }, [{
                    npcId,
                    factId,
                    sourceType: 'ACTOR',
                    learnedAtMsg: messageId,
                }], false);
                state.knowledgeMap.set(knowId, { factId, npcId, text: op.text.trim() });
            } else if (op.op === 'update') {
                const knowId = typeof op.id === 'string' ? op.id.trim() : '';
                const prev = knowId ? state.knowledgeMap.get(knowId) : null;
                const rawNpc = (typeof op.subject === 'string' && op.subject.trim()) ? op.subject.trim() : (prev?.npcId || '');
                if (!rawNpc || isSkippedNpc(rawNpc, protagonistName, isFilteredCardTitle)) continue;
                const text = typeof op.text === 'string' ? op.text.trim() : (prev?.text || '');
                if (!text) continue;
                addParticipant(rawNpc);
                const factId = `fact_bbs_${leaf.id}_know_${opIdx}`;
                pushFactWithGrants({
                    id: factId,
                    content: `${rawNpc}已知/认为关于${protagonistName || '主角'}：${text}`,
                    entities: [protagonistId, rawNpc],
                    isSecret: true,
                    protagonistKnown: false,
                    supersedesFactId: prev?.factId || null,
                    timestamp,
                }, [{
                    npcId: rawNpc,
                    factId,
                    sourceType: 'ACTOR',
                    learnedAtMsg: messageId,
                }], false);
                if (knowId) {
                    state.knowledgeMap.set(knowId, { factId, npcId: rawNpc, text });
                }
            } else if (op.op === 'remove') {
                const knowId = typeof op.id === 'string' ? op.id.trim() : '';
                const prev = knowId ? state.knowledgeMap.get(knowId) : null;
                if (prev) {
                    revokedKnowledge.push({ npcId: prev.npcId, factId: prev.factId });
                    state.knowledgeMap.delete(knowId);
                }
            }
        }
    }

    const finalParticipants = [...sceneParticipantsSet];

    return {
        event: {
            id: eventId,
            messageId,
            timestamp,
            location,
            participants: finalParticipants,
            summary: (summaryText || focusText || (leaf.isSeed ? '柏宝书前史种子' : `第${leaf.floor}楼柏宝书叶子`)).slice(0, 120),
            floorStamp: leaf.isSeed ? null : leaf.stamp,
            ...(typeof protagonistPresent === 'boolean' ? { protagonistPresent } : {}),
            baibaiImport: leaf.isSeed
                ? { leafId: leaf.id, floor: -1, seed: true }
                : { leafId: leaf.id, floor: leaf.floor, stamp: leaf.stamp },
        },
        facts,
        epistemicGrants,
        statusDelta,
        relationDelta,
        revokedKnowledge,
        leaf,
        timestamp,
    };
}

function createCompileState() {
    return {
        itemsMap: new Map(),
        planFactMap: new Map(),
        detailFactMap: new Map(),
        knowledgeMap: new Map(),
        discoveredNpcs: new Set(),
    };
}

function countOverwriteTargets(graph) {
    if (!graph?.events) return 0;
    let count = 0;
    for (const [evId, ev] of graph.events.entries()) {
        if (isBaiBaiEvent(evId, ev)) count++;
    }
    return count;
}

/**
 * 纯只读预检导入统计（绝不修改 graph）
 */
export function previewBaiBaiImport(ctx, graph, options = {}) {
    const conflictStrategy = options.conflictStrategy || 'skip_covered';
    const includeVars = Boolean(options.includeVars);
    const detected = detectBaiBaiBookSource(ctx, { api: options.api });
    const { name: protagonistName, id: protagonistId } = resolveProtagonistIdentity(ctx, options);
    const isFilteredCardTitle = typeof options.isFilteredCardTitle === 'function' ? options.isFilteredCardTitle : null;

    let seedLeaves = 0;
    let importableLeaves = 0;
    let skippedCoveredFloors = 0;
    let estimatedFacts = 0;
    let estimatedGrants = 0;
    let estimatedStatusUpdates = 0;
    let estimatedRelations = 0;
    let estimatedKnowledge = 0;

    const state = createCompileState();
    const replayedVars = {};
    let hasVarOps = false;

    for (const leaf of detected.leaves) {
        if (leaf.isSeed) seedLeaves++;
        if (Array.isArray(leaf.delta?.varOps) && leaf.delta.varOps.length > 0) {
            hasVarOps = true;
            for (const op of leaf.delta.varOps) {
                applyVarOp(replayedVars, op);
            }
        }
        const compiled = compileLeafPayload(leaf, state, { protagonistName, protagonistId, isFilteredCardTitle });
        const conflict = classifyLeafConflict(leaf, graph, conflictStrategy);
        if (conflict.skip) {
            skippedCoveredFloors++;
            continue;
        }
        importableLeaves++;
        estimatedFacts += compiled.facts.length;
        estimatedGrants += compiled.epistemicGrants.length;
        estimatedStatusUpdates += Object.keys(compiled.statusDelta).length;
        estimatedRelations += compiled.relationDelta.length;
        if (Array.isArray(leaf.delta?.knowledge)) {
            estimatedKnowledge += leaf.delta.knowledge.filter(k => isPlainObject(k) && (k.op === 'add' || k.op === 'update')).length;
        }
    }

    const varsObj = detected.snapshotVars || (hasVarOps ? replayedVars : null);
    const hasVars = Boolean(varsObj && Object.keys(varsObj).length > 0);
    if (includeVars && hasVars && importableLeaves > 0) {
        estimatedFacts += 1;
    }

    return {
        sourceMode: detected.sourceMode,
        pluginVersion: detected.pluginVersion,
        totalLeaves: detected.leaves.length,
        seedLeaves,
        importableLeaves,
        skippedCoveredFloors,
        overwriteBaiBaiCount: conflictStrategy === 'overwrite_baibai' ? countOverwriteTargets(graph) : 0,
        omittedFloors: detected.omittedFloors,
        staleSwipeFloors: detected.staleSwipeFloors,
        missingAiFloors: detected.missingAiFloors,
        estimatedNpcs: state.discoveredNpcs.size,
        estimatedFacts,
        estimatedGrants,
        estimatedStatusUpdates,
        estimatedRelations,
        estimatedKnowledge,
        hasVars,
        warnings: [...detected.warnings],
    };
}

/**
 * 精准移除所有旧柏宝书事件、关联事实、关联知情边及仅由柏宝书覆盖的楼层
 * 绝不动非柏宝书事件与用户手动 statusOverrides / relationOverrides
 */
function removeExistingBaiBaiEvents(graph) {
    if (!graph?.events) return 0;
    const removedEventIds = new Set();
    const removedFloors = new Set();

    for (const [evId, ev] of [...graph.events.entries()]) {
        if (!isBaiBaiEvent(evId, ev)) continue;
        removedEventIds.add(evId);
        if (Number.isInteger(ev?.messageId) && ev.messageId >= 0) {
            removedFloors.add(ev.messageId);
        }
        graph.events.delete(evId);
    }
    if (removedEventIds.size === 0) return 0;

    // 清理关联事实及其知情边
    const removedFactIds = new Set();
    for (const [fid, fact] of [...graph.facts.entries()]) {
        if (removedEventIds.has(fact?.eventId)) {
            removedFactIds.add(fid);
            graph.facts.delete(fid);
        }
    }
    if (removedFactIds.size > 0) {
        for (const npcEdges of graph.knowledgeEdges.values()) {
            for (const fid of removedFactIds) {
                npcEdges.delete(fid);
            }
        }
    }

    // 仅清理不再被任何剩余事件覆盖的楼层
    const stillCoveredFloors = new Set();
    for (const ev of graph.events.values()) {
        if (!ev) continue;
        if (ev.backfill?.usable) {
            for (const ref of ev.backfill.refs || []) {
                if (Array.isArray(ref) && Number.isInteger(ref[0]) && ref[0] >= 0) {
                    stillCoveredFloors.add(ref[0]);
                }
            }
        } else {
            if (Number.isInteger(ev.messageId) && ev.messageId >= 0) {
                stillCoveredFloors.add(ev.messageId);
            }
            if (Array.isArray(ev.coveredPairFloors)) {
                for (const idx of ev.coveredPairFloors) {
                    if (Number.isInteger(idx) && idx >= 0) stillCoveredFloors.add(idx);
                }
            }
        }
    }
    for (const floor of removedFloors) {
        if (!stillCoveredFloors.has(floor)) {
            graph.coveredFloors.delete(floor);
            graph.messagePresence?.delete(floor);
        }
    }

    graph.rebuildDerivedIndexes?.();
    graph.recomputeCurrentStoryTime?.();
    return removedEventIds.size;
}

/**
 * 将柏宝书叶子数据导入哈罗图谱
 */
export async function importBaiBaiToGraph(ctx, graph, options = {}) {
    if (!graph) throw new Error('图谱实例无效');
    const conflictStrategy = options.conflictStrategy || 'skip_covered';
    const includeVars = Boolean(options.includeVars);
    const detected = detectBaiBaiBookSource(ctx, { api: options.api });
    const warnings = [...detected.warnings];
    const { name: protagonistName, id: protagonistId } = resolveProtagonistIdentity(ctx, options);
    const isFilteredCardTitle = typeof options.isFilteredCardTitle === 'function' ? options.isFilteredCardTitle : null;

    if (conflictStrategy === 'replace_all') {
        if (typeof graph.clear === 'function') {
            graph.clear();
        } else {
            graph.npcs?.clear();
            graph.archivedNpcs?.clear();
            graph.entities?.clear();
            graph.events?.clear();
            graph.facts?.clear();
            graph.knowledgeEdges?.clear();
            graph.messagePresence?.clear();
            graph.coveredFloors?.clear();
            graph.statusOverrides?.clear();
            graph.relationOverrides?.clear();
            graph.timeAnchor = null;
        }
    } else if (conflictStrategy === 'overwrite_baibai') {
        removeExistingBaiBaiEvents(graph);
    }

    const state = createCompileState();
    const replayedVars = {};
    let hasVarOps = false;
    const toIngest = [];
    const skippedFloors = [];

    for (const leaf of detected.leaves) {
        if (Array.isArray(leaf.delta?.varOps) && leaf.delta.varOps.length > 0) {
            hasVarOps = true;
            for (const op of leaf.delta.varOps) {
                applyVarOp(replayedVars, op);
            }
        }
        const compiled = compileLeafPayload(leaf, state, { protagonistName, protagonistId, isFilteredCardTitle });
        const conflict = classifyLeafConflict(leaf, graph, conflictStrategy);
        if (conflict.skip) {
            if (!leaf.isSeed) skippedFloors.push(leaf.floor);
            continue;
        }
        toIngest.push(compiled);
    }

    // 若勾选了变量快照且非空，则附加到最后一个导入事件上
    if (includeVars && toIngest.length > 0) {
        const finalVars = detected.snapshotVars || (hasVarOps ? replayedVars : null);
        if (finalVars && Object.keys(finalVars).length > 0) {
            const last = toIngest[toIngest.length - 1];
            last.facts.push({
                id: 'fact_bbs_vars_snapshot',
                content: `柏宝书变量快照：${JSON.stringify(finalVars)}`,
                entities: [],
                timestamp: last.timestamp || '',
                __narratorBackground: true,
            });
        }
    }

    let importedEvents = 0;
    let importedFacts = 0;
    let importedGrants = 0;
    let latestTimestamp = '';
    let maxImportedFloor = -1;
    const npcBefore = new Set(graph.npcs?.keys() || []);
    const registeredNpcIds = new Set();

    const mapNpcRef = rawId => {
        if (typeof rawId !== 'string') return rawId;
        const trimmed = rawId.trim();
        if (!trimmed || trimmed === '__USER__' || trimmed === protagonistId) return trimmed;
        if (isSkippedNpc(trimmed, protagonistName, isFilteredCardTitle)) return trimmed;
        return resolveOrEnsureNpcForBaiBai(graph, trimmed, registeredNpcIds);
    };

    for (const payload of toIngest) {
        // 先确保所有非主角参与者已按规范化去重解析并注册/合并别名
        const mappedParticipants = [];
        const seenParticipants = new Set();
        for (const npcId of payload.event.participants || []) {
            if (!isSkippedNpc(npcId, protagonistName, isFilteredCardTitle)) {
                const resolvedId = resolveOrEnsureNpcForBaiBai(graph, npcId, registeredNpcIds);
                if (resolvedId && !seenParticipants.has(resolvedId)) {
                    seenParticipants.add(resolvedId);
                    mappedParticipants.push(resolvedId);
                }
            }
        }
        payload.event.participants = mappedParticipants;

        const mappedStatusDelta = {};
        for (const [rawKey, patch] of Object.entries(payload.statusDelta || {})) {
            const targetKey = rawKey === '__USER__' ? '__USER__' : mapNpcRef(rawKey);
            mappedStatusDelta[targetKey] = mappedStatusDelta[targetKey]
                ? { ...mappedStatusDelta[targetKey], ...patch }
                : patch;
        }

        const mappedRelationDelta = (payload.relationDelta || []).map(r => (r ? {
            ...r,
            from: mapNpcRef(r.from),
            to: mapNpcRef(r.to),
        } : r));

        const mappedGrants = (payload.epistemicGrants || []).map(g => (g ? {
            ...g,
            npcId: mapNpcRef(g.npcId),
        } : g));

        const cleanFacts = payload.facts.map(f => {
            const { __narratorBackground, ...rest } = f;
            if (Array.isArray(rest.entities)) {
                rest.entities = [...new Set(rest.entities.map(ent => mapNpcRef(ent)).filter(Boolean))];
            }
            return rest;
        });

        await graph.ingestEvent({
            event: payload.event,
            facts: cleanFacts,
            epistemicGrants: mappedGrants,
            statusDelta: Object.keys(mappedStatusDelta).length > 0 ? mappedStatusDelta : null,
            relationDelta: mappedRelationDelta.length > 0 ? mappedRelationDelta : null,
        }, { skipEmbedding: true, isFilteredCardTitle });

        // 强制维护 narratorBackground 与 knowledgeEdges 互斥不变量
        for (const rawFact of payload.facts) {
            const factRec = graph.facts.get(rawFact.id);
            if (!factRec) continue;
            const hasHolder = graph.hasFactHolderAtFloor(factRec.id, Infinity);
            if (hasHolder) {
                factRec.narratorBackground = false;
            } else if (rawFact.__narratorBackground) {
                factRec.narratorBackground = true;
            } else {
                factRec.narratorBackground = false;
            }
        }

        // 执行 knowledge remove 撤销认知边
        if (payload.revokedKnowledge.length > 0) {
            for (const rk of payload.revokedKnowledge) {
                graph.revokeKnowledge(mapNpcRef(rk.npcId), rk.factId);
            }
        }

        if (!payload.leaf.isSeed) {
            graph.coveredFloors.set(payload.leaf.floor, payload.leaf.stamp);
            if (payload.leaf.floor >= maxImportedFloor) {
                maxImportedFloor = payload.leaf.floor;
                if (payload.timestamp) latestTimestamp = payload.timestamp;
            }
        } else if (!latestTimestamp && payload.timestamp) {
            latestTimestamp = payload.timestamp;
        }

        importedEvents += 1;
        importedFacts += cleanFacts.length;
        importedGrants += payload.epistemicGrants.length;
    }

    // 同步 timeAnchor（仅在空或导入最大楼层 >= 当前锚点楼层时更新）
    if (latestTimestamp) {
        const curFloor = Number.isInteger(graph.timeAnchor?.currentFloor) ? graph.timeAnchor.currentFloor : -1;
        const targetFloor = maxImportedFloor >= 0 ? maxImportedFloor : -1;
        if (!graph.timeAnchor || !graph.timeAnchor.baseLabel) {
            graph.timeAnchor = {
                baseLabel: latestTimestamp,
                baseFloor: targetFloor >= 0 ? targetFloor : 0,
                currentLabel: latestTimestamp,
                currentFloor: targetFloor >= 0 ? targetFloor : 0,
                autoCreated: false,
            };
        } else if (targetFloor >= curFloor) {
            graph.timeAnchor.currentLabel = latestTimestamp;
            graph.timeAnchor.currentFloor = targetFloor;
        }
    }

    graph.rebuildDerivedIndexes?.();
    graph.recomputeCurrentStoryTime?.();

    const importedNpcs = [];
    for (const npcId of registeredNpcIds) {
        if (!npcBefore.has(npcId) && graph.npcs?.has(npcId)) {
            importedNpcs.push(npcId);
        }
    }

    return {
        importedEvents,
        importedFacts,
        importedNpcs: importedNpcs.length,
        importedGrants,
        skippedFloors,
        coveredFloorsCount: graph.coveredFloors?.size ?? 0,
        warnings,
        needsVectorReindex: importedFacts > 0,
    };
}
