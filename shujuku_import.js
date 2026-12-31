/**
 * 龙血玄黄·数据库（AlbusKen/shujuku）三通道只读导入核心模块
 * 支持：
 *   通道 A：在线实时 API（AutoCardUpdaterAPI.exportTableAsJson / getTableHistoryContext）
 *   通道 B：JSON 文件导入与格式识别（区分龙血表格 JSON 与哈罗图谱备份 JSON）
 *   通道 C：当前聊天记录（ctx.chat）离线扫描与 V2 storageFrame / V1 incrementalData / 旧版字段回放
 *   模式 1：0 Token 极速直导（applyShujukuDirectImport）
 *   模式 2：AI 智能补知情边界分批打包（buildShujukuAiBatches）
 */

import { QUERY_NOISE_TAG_RE, stripPostInjectedPlaceholders } from './backfill.js';

const CATEGORY_LABELS = {
    global: '全局状态',
    protagonist: '主角信息',
    skills: '主角技能',
    inventory: '背包物品',
    npcs: '重要角色',
    relations: '人际关系',
    chronicle: '纪要/经历',
    quests: '任务/事件',
    other: '其他自定义表'
};

export function stripNpcNameBrackets(raw) {
    if (typeof raw !== 'string') return '';
    return raw
        .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
        .replace(/[（(][^）)]*[）)]|【[^】]*】|\[[^\]]*\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

export function normalizeNpcNameForDedup(raw) {
    return stripNpcNameBrackets(raw).toLowerCase();
}

export function matchExistingNpcId(graph, rawName, extraAliases = []) {
    if (!graph || !graph.npcs) return null;
    const candidates = [rawName, ...(Array.isArray(extraAliases) ? extraAliases : [])]
        .map(v => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean);
    if (candidates.length === 0) return null;

    if (typeof graph.resolveNpcId === 'function') {
        for (const cand of candidates) {
            const resolved = graph.resolveNpcId(cand);
            if (resolved && resolved !== '__USER__' && graph.npcs.has(resolved)) {
                return resolved;
            }
        }
        const cleanPrimary = stripNpcNameBrackets(candidates[0]);
        if (cleanPrimary && cleanPrimary !== candidates[0]) {
            const resolvedClean = graph.resolveNpcId(cleanPrimary);
            if (resolvedClean && resolvedClean !== '__USER__' && graph.npcs.has(resolvedClean)) {
                return resolvedClean;
            }
        }
    }

    const targetKeys = new Set();
    for (const cand of candidates) {
        const norm = normalizeNpcNameForDedup(cand);
        if (norm) targetKeys.add(norm);
    }
    if (targetKeys.size === 0) return null;

    const matchedIds = new Set();
    for (const npc of graph.npcs.values()) {
        if (!npc || !npc.id || npc.id === '__USER__') continue;
        const npcForms = [npc.id, npc.name, ...(Array.isArray(npc.aliases) ? npc.aliases : [])];
        for (const form of npcForms) {
            const normForm = normalizeNpcNameForDedup(form);
            if (normForm && targetKeys.has(normForm)) {
                matchedIds.add(npc.id);
                break;
            }
        }
    }

    if (matchedIds.size === 1) {
        return [...matchedIds][0];
    }
    return null;
}

function cloneJson(value) {
    if (value === null || value === undefined) return value;
    return JSON.parse(JSON.stringify(value));
}

function safeParseJson(raw) {
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        return JSON.parse(trimmed);
    } catch {
        return null;
    }
}

function isPlainObject(val) {
    return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isSheetObject(val) {
    if (!isPlainObject(val)) return false;
    if (typeof val.name !== 'string' || !val.name.trim()) return false;
    if (!Array.isArray(val.content)) return false;
    if (val.content.length > 0 && !Array.isArray(val.content[0])) return false;
    return true;
}

/**
 * 通道 A 检测：检查宿主 window 上是否挂载了龙血数据库只读 API
 */
export function detectShujukuOnlineApi(win = globalThis) {
    const api = win?.AutoCardUpdaterAPI;
    const available = typeof api?.exportTableAsJson === 'function';
    const hasHistoryContext = typeof api?.getTableHistoryContext === 'function';
    return { available, hasHistoryContext };
}

/**
 * 识别输入是否为龙血玄黄数据库导出的表格对象（TableDataObject_ACU）
 * 准确区分龙血 JSON 与哈罗自身图谱备份 JSON（含 facts/events/npcs）
 */
export function isShujukuTableData(input) {
    const obj = typeof input === 'string' ? safeParseJson(input) : input;
    if (!isPlainObject(obj)) return false;

    const entries = Object.entries(obj);
    let sheetCount = 0;
    for (const [key, val] of entries) {
        if (key === 'mate') continue;
        if (isSheetObject(val)) {
            sheetCount++;
        }
    }
    if (sheetCount > 0) return true;

    // 若明显是哈罗图谱备份格式且无有效表格，返回 false
    if (Array.isArray(obj.npcs) || Array.isArray(obj.events) || Array.isArray(obj.facts)) {
        return false;
    }
    return false;
}

/**
 * 通道 A：在线实时读取龙血数据库（单向只读）
 */
export function extractShujukuFromOnlineApi(win = globalThis) {
    const { available, hasHistoryContext } = detectShujukuOnlineApi(win);
    if (!available) {
        return {
            ok: false,
            source: 'online',
            data: null,
            isolationKey: '',
            warnings: [],
            error: '未检测到龙血玄黄数据库在线 API（AutoCardUpdaterAPI.exportTableAsJson）'
        };
    }
    let data = null;
    try {
        data = win.AutoCardUpdaterAPI.exportTableAsJson();
    } catch (err) {
        return {
            ok: false,
            source: 'online',
            data: null,
            isolationKey: '',
            warnings: [],
            error: `读取龙血数据库在线 API 失败：${err?.message || err}`
        };
    }
    if (!isShujukuTableData(data)) {
        return {
            ok: false,
            source: 'online',
            data: null,
            isolationKey: '',
            warnings: [],
            error: '龙血数据库在线 API 返回的数据不是有效的表格结构'
        };
    }
    let isolationKey = '';
    const warnings = [];
    if (hasHistoryContext) {
        try {
            const histCtx = win.AutoCardUpdaterAPI.getTableHistoryContext();
            if (isPlainObject(histCtx)) {
                const rawIso = histCtx.isolationKey ?? histCtx.currentIsolationKey ?? histCtx.activeIsolationKey ?? '';
                if (rawIso !== undefined && rawIso !== null) isolationKey = String(rawIso);
            }
        } catch (err) {
            warnings.push(`读取隔离槽上下文失败（已忽略）：${err?.message || err}`);
        }
    }
    return {
        ok: true,
        source: 'online',
        data: cloneJson(data),
        isolationKey,
        warnings
    };
}

/**
 * 通道 B：解析龙血数据库导出的 JSON 字符串或对象
 */
export function parseShujukuJson(raw) {
    if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) {
        return {
            ok: false,
            source: 'json',
            data: null,
            warnings: [],
            error: '导入内容为空'
        };
    }
    const parsed = typeof raw === 'string' ? safeParseJson(raw) : raw;
    if (!parsed) {
        return {
            ok: false,
            source: 'json',
            data: null,
            warnings: [],
            error: 'JSON 解析失败，请检查文件内容是否完整'
        };
    }
    if (!isShujukuTableData(parsed)) {
        return {
            ok: false,
            source: 'json',
            data: null,
            warnings: [],
            error: '该 JSON 不是有效的龙血玄黄数据库导出格式'
        };
    }
    return {
        ok: true,
        source: 'json',
        data: cloneJson(parsed),
        warnings: []
    };
}

function applyRowUpsertToTable(tableData, sheetKey, row, explicitRowId) {
    if (!isPlainObject(tableData) || !sheetKey || !Array.isArray(row)) return false;
    const sheet = tableData[sheetKey];
    if (!isSheetObject(sheet)) return false;
    const rowId = explicitRowId !== undefined && explicitRowId !== null ? String(explicitRowId) : String(row[0] ?? '');
    const content = sheet.content;
    if (content.length === 0) {
        content.push(cloneJson(row));
        return true;
    }
    const idx = content.findIndex((r, i) => i > 0 && Array.isArray(r) && String(r[0] ?? '') === rowId);
    if (idx > 0) {
        content[idx] = cloneJson(row);
    } else {
        content.push(cloneJson(row));
    }
    return true;
}

function applyRowDeleteToTable(tableData, sheetKey, explicitRowId) {
    if (!isPlainObject(tableData) || !sheetKey) return false;
    const sheet = tableData[sheetKey];
    if (!isSheetObject(sheet)) return false;
    const targetId = String(explicitRowId ?? '');
    if (!targetId && targetId !== '0') return false;
    const header = sheet.content[0];
    const body = sheet.content.slice(1).filter(r => !Array.isArray(r) || String(r[0] ?? '') !== targetId);
    sheet.content = header ? [header, ...body] : body;
    return true;
}

function applySheetCheckpointsToTable(tableData, sheetCheckpoints) {
    if (!sheetCheckpoints) return false;
    let changed = false;
    const entries = Array.isArray(sheetCheckpoints)
        ? sheetCheckpoints.map(cp => [cp?.sheetKey || cp?.key, cp])
        : (isPlainObject(sheetCheckpoints) ? Object.entries(sheetCheckpoints) : []);
    for (const [sheetKey, cp] of entries) {
        if (!sheetKey || !isPlainObject(cp)) continue;
        if (cp.timeline?.kind === 'sheet_hide' || cp.kind === 'sheet_hide') {
            delete tableData[sheetKey];
            changed = true;
        } else if (cp.kind === 'sheet_full' && isSheetObject(cp.data)) {
            tableData[sheetKey] = cloneJson(cp.data);
            changed = true;
        } else if (isSheetObject(cp.data)) {
            tableData[sheetKey] = cloneJson(cp.data);
            changed = true;
        }
    }
    return changed;
}

function pickCheckpointDataFromSlot(slot) {
    if (!isPlainObject(slot)) return null;
    if (isPlainObject(slot.storageFrame?.checkpoint) && slot.storageFrame.checkpoint.kind === 'full' && isShujukuTableData(slot.storageFrame.checkpoint.data)) {
        return slot.storageFrame.checkpoint.data;
    }
    if (isShujukuTableData(slot.spv79TransitionCheckpoint?.data)) {
        return slot.spv79TransitionCheckpoint.data;
    }
    if (isShujukuTableData(slot.compatTransitionCheckpoint?.data)) {
        return slot.compatTransitionCheckpoint.data;
    }
    if (isShujukuTableData(slot.storageFrame?.data)) {
        return slot.storageFrame.data;
    }
    return null;
}

function replayV2StorageFrame(rawChat, isoKey, warnings) {
    let baseFloor = -1;
    let baseData = null;

    for (let i = 0; i < rawChat.length; i++) {
        const msg = rawChat[i];
        if (!msg) continue;
        const isoMap = safeParseJson(msg.TavernDB_ACU_IsolatedData);
        const slot = isPlainObject(isoMap) ? isoMap[isoKey] : null;
        if (!isPlainObject(slot)) continue;
        const cpData = pickCheckpointDataFromSlot(slot);
        if (cpData) {
            baseFloor = i;
            baseData = cloneJson(cpData);
        }
    }

    if (!baseData) return null;

    let snapshotFloor = baseFloor;
    let sqlDetected = false;

    for (let i = baseFloor; i < rawChat.length; i++) {
        const msg = rawChat[i];
        if (!msg) continue;
        const isoMap = safeParseJson(msg.TavernDB_ACU_IsolatedData);
        const slot = isPlainObject(isoMap) ? isoMap[isoKey] : null;
        if (!isPlainObject(slot) || !isPlainObject(slot.storageFrame)) continue;
        const frame = slot.storageFrame;

        // baseFloor 当层的 full checkpoint 已作为起点；仅在后续楼层应用增量或同层附加 sheetCheckpoints/logs
        if (i > baseFloor && frame.sheetCheckpoints) {
            if (applySheetCheckpointsToTable(baseData, frame.sheetCheckpoints)) {
                snapshotFloor = i;
            }
        } else if (i === baseFloor && frame.sheetCheckpoints && !frame.checkpoint) {
            if (applySheetCheckpointsToTable(baseData, frame.sheetCheckpoints)) {
                snapshotFloor = i;
            }
        }

        const ops = Array.isArray(frame.logs)
            ? frame.logs
            : (Array.isArray(frame.operations) ? frame.operations : []);
        for (const op of ops) {
            if (!isPlainObject(op)) continue;
            const kind = String(op.kind || op.type || op.op || '').trim();
            if (kind === 'sql_batch' || kind === 'sql_sheet_batch') {
                sqlDetected = true;
                continue;
            }
            if (i === baseFloor && frame.checkpoint?.kind === 'full') continue;
            if (kind === 'data_replace' && isShujukuTableData(op.data)) {
                baseData = cloneJson(op.data);
                snapshotFloor = i;
            } else if (kind === 'sheet_replace' && op.sheetKey && isSheetObject(op.data)) {
                baseData[op.sheetKey] = cloneJson(op.data);
                snapshotFloor = i;
            } else if (kind === 'row_upsert') {
                const sk = op.sheetKey || op.tableKey || op.sheet;
                const row = op.row || op.data;
                if (applyRowUpsertToTable(baseData, sk, row, op.rowId)) {
                    snapshotFloor = i;
                }
            } else if (kind === 'row_delete') {
                const sk = op.sheetKey || op.tableKey || op.sheet;
                if (applyRowDeleteToTable(baseData, sk, op.rowId ?? op.id)) {
                    snapshotFloor = i;
                }
            }
        }
    }

    if (sqlDetected) {
        warnings.push(`检测到 SQL 增量日志，离线模式已恢复至第 ${snapshotFloor} 楼检查点；若已安装龙血数据库建议使用实时 API 读取`);
    }

    return { data: baseData, snapshotFloor };
}

function replayV1IncrementalData(rawChat, isoKey) {
    let baseFloor = -1;
    let baseData = null;

    for (let i = 0; i < rawChat.length; i++) {
        const msg = rawChat[i];
        if (!msg) continue;
        const isoMap = safeParseJson(msg.TavernDB_ACU_IsolatedData);
        const slot = isPlainObject(isoMap) ? isoMap[isoKey] : null;
        if (!isPlainObject(slot)) continue;
        const indep = safeParseJson(slot.independentData);
        if (isShujukuTableData(indep)) {
            baseFloor = i;
            baseData = cloneJson(indep);
        }
    }

    if (!baseData) return null;

    let snapshotFloor = baseFloor;
    for (let i = baseFloor + 1; i < rawChat.length; i++) {
        const msg = rawChat[i];
        if (!msg) continue;
        const isoMap = safeParseJson(msg.TavernDB_ACU_IsolatedData);
        const slot = isPlainObject(isoMap) ? isoMap[isoKey] : null;
        if (!isPlainObject(slot)) continue;
        const inc = safeParseJson(slot.incrementalData);
        if (!isPlainObject(inc)) continue;
        for (const [sheetKey, delta] of Object.entries(inc)) {
            if (!isPlainObject(delta) || !Array.isArray(delta.rowDeltas)) continue;
            for (const rd of delta.rowDeltas) {
                if (!isPlainObject(rd)) continue;
                const op = String(rd.op || rd.type || '').trim();
                if (op === 'upsert') {
                    if (applyRowUpsertToTable(baseData, sheetKey, rd.row || rd.data, rd.rowId)) {
                        snapshotFloor = i;
                    }
                } else if (op === 'delete') {
                    if (applyRowDeleteToTable(baseData, sheetKey, rd.rowId ?? rd.id)) {
                        snapshotFloor = i;
                    }
                }
            }
        }
    }

    return { data: baseData, snapshotFloor };
}

/**
 * 通道 C：离线扫描当前聊天记录 ctx.chat 中遗留的龙血数据库快照
 */
export function extractShujukuFromChat(rawChat, { isolationKey } = {}) {
    if (!Array.isArray(rawChat) || rawChat.length === 0) {
        return {
            ok: false,
            source: 'chat',
            data: null,
            isolationKey: '',
            availableIsolationKeys: [],
            snapshotFloor: -1,
            warnings: [],
            error: '当前聊天没有可扫描的消息记录'
        };
    }

    const warnings = [];
    const isoKeysOrder = [];
    const isoKeySet = new Set();
    let latestIsoKey = '';

    for (let i = 0; i < rawChat.length; i++) {
        const msg = rawChat[i];
        if (!msg) continue;
        const isoMap = safeParseJson(msg.TavernDB_ACU_IsolatedData);
        if (!isPlainObject(isoMap)) continue;
        for (const k of Object.keys(isoMap)) {
            if (!isoKeySet.has(k)) {
                isoKeySet.add(k);
                isoKeysOrder.push(k);
            }
            latestIsoKey = k;
        }
    }

    if (isoKeysOrder.length > 0) {
        const hasRequested = isolationKey !== undefined && isolationKey !== null;
        const requestedKey = hasRequested ? String(isolationKey) : '';
        const shouldFallbackEmpty = hasRequested && requestedKey === '' && !isoKeySet.has('');
        const targetIsoKey = (hasRequested && !shouldFallbackEmpty) ? requestedKey : latestIsoKey;
        if (hasRequested && !shouldFallbackEmpty && !isoKeySet.has(targetIsoKey)) {
            return {
                ok: false,
                source: 'chat',
                data: null,
                isolationKey: targetIsoKey,
                availableIsolationKeys: isoKeysOrder,
                snapshotFloor: -1,
                warnings,
                error: `未在聊天记录中找到隔离槽 "${targetIsoKey}" 的数据`
            };
        }

        const v2Result = replayV2StorageFrame(rawChat, targetIsoKey, warnings);
        if (v2Result && isShujukuTableData(v2Result.data)) {
            return {
                ok: true,
                source: 'chat',
                data: v2Result.data,
                isolationKey: targetIsoKey,
                availableIsolationKeys: isoKeysOrder,
                snapshotFloor: v2Result.snapshotFloor,
                warnings
            };
        }

        const v1Result = replayV1IncrementalData(rawChat, targetIsoKey);
        if (v1Result && isShujukuTableData(v1Result.data)) {
            return {
                ok: true,
                source: 'chat',
                data: v1Result.data,
                isolationKey: targetIsoKey,
                availableIsolationKeys: isoKeysOrder,
                snapshotFloor: v1Result.snapshotFloor,
                warnings
            };
        }
    }

    // 回退扫描旧版兼容字段：TavernDB_ACU_IndependentData / TavernDB_ACU_Data / TavernDB_ACU_SummaryData
    let merged = null;
    let snapshotFloor = -1;
    const legacyFields = ['TavernDB_ACU_IndependentData', 'TavernDB_ACU_Data', 'TavernDB_ACU_SummaryData'];

    for (let i = 0; i < rawChat.length; i++) {
        const msg = rawChat[i];
        if (!msg) continue;
        for (const field of legacyFields) {
            const parsed = safeParseJson(msg[field]);
            if (!isShujukuTableData(parsed)) continue;
            if (!merged) merged = {};
            if (isPlainObject(parsed.mate)) merged.mate = cloneJson(parsed.mate);
            for (const [k, v] of Object.entries(parsed)) {
                if (k === 'mate') continue;
                if (isSheetObject(v)) {
                    merged[k] = cloneJson(v);
                }
            }
            snapshotFloor = i;
        }
    }

    if (merged && isShujukuTableData(merged)) {
        return {
            ok: true,
            source: 'chat',
            data: merged,
            isolationKey: '',
            availableIsolationKeys: isoKeysOrder,
            snapshotFloor,
            warnings
        };
    }

    return {
        ok: false,
        source: 'chat',
        data: null,
        isolationKey: '',
        availableIsolationKeys: isoKeysOrder,
        snapshotFloor: -1,
        warnings,
        error: '当前聊天记录中未检测到龙血玄黄数据库快照'
    };
}

function getSheetEntries(tableData) {
    if (!isPlainObject(tableData)) return [];
    const entries = [];
    for (const [key, sheet] of Object.entries(tableData)) {
        if (key === 'mate' || !isSheetObject(sheet)) continue;
        entries.push([key, sheet]);
    }
    entries.sort((a, b) => {
        const oa = Number.isFinite(Number(a[1].orderNo)) ? Number(a[1].orderNo) : Number.MAX_SAFE_INTEGER;
        const ob = Number.isFinite(Number(b[1].orderNo)) ? Number(b[1].orderNo) : Number.MAX_SAFE_INTEGER;
        if (oa !== ob) return oa - ob;
        return a[0].localeCompare(b[0]);
    });
    return entries;
}

function getSheetHeadersAndRows(sheet) {
    const content = Array.isArray(sheet?.content) ? sheet.content : [];
    const headers = Array.isArray(content[0]) ? content[0].map(h => String(h ?? '').trim()) : [];
    const rows = content.slice(1).filter(r => Array.isArray(r) && r.some((c, idx) => idx > 0 ? String(c ?? '').trim() !== '' : false));
    // 若只有一列（或无 row_id 列），保留任意非空行
    const finalRows = rows.length > 0
        ? rows
        : content.slice(1).filter(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== ''));
    return { headers, rows: finalRows };
}

function isRelationsSheet(name, headers, joinedHeaders) {
    const hasProfileCols = /外貌|衣着|穿着|服饰|性格|持有物|持有的重要物品|过往经历|是否离场|是否在场/.test(joinedHeaders);
    if (hasProfileCols) return false;
    if (/人际关系|人物关系|关系网|关系表|relations?/i.test(name)) return true;
    const hasSideA = headers.some(h => /角色A|人物A|人物1|发起方|甲方|主体|来源|角色甲|from|source/i.test(h));
    const hasSideB = headers.some(h => /角色B|人物B|人物2|对象|乙方|目标|对方|角色乙|to|target/i.test(h));
    if (hasSideA && hasSideB) return true;
    const nameColsCount = headers.filter(h => /姓名|角色|人物|名字|名称/.test(h) && !/关系|态度|描述|备注/.test(h)).length;
    const hasRelCol = headers.some(h => /关系|描述|态度|印象|立场|说明|标签/.test(h));
    return nameColsCount >= 2 && hasRelCol;
}

/**
 * 识别单张龙血表格的语义类别
 */
export function classifyShujukuSheet(sheetKey, sheet) {
    const name = String(sheet?.name || '').trim();
    const headers = Array.isArray(sheet?.content?.[0]) ? sheet.content[0].map(h => String(h ?? '').trim()) : [];
    const joinedHeaders = headers.join('|');

    if (/全局数据|全局信息|全局状态|世界状态|场景时间|global/i.test(name)) return 'global';
    if (/主角信息|主角状态|主角设定|主角档案|主角表|protagonist|player/i.test(name) && !/技能|背包|物品/.test(name)) return 'protagonist';
    if (/技能|功法|能力|天赋|法术|skills?|abilities/i.test(name)) return 'skills';
    if (/背包|物品|道具|行囊|装备|仓库|inventory|items?/i.test(name)) return 'inventory';
    if (isRelationsSheet(name, headers, joinedHeaders)) return 'relations';
    if (/重要角色|角色表|人物表|NPC|同伴|companions?|characters?/i.test(name)) return 'npcs';
    if (/纪要|大事记|编年史|剧情回顾|总结表|事件记录|chronicle|summary/i.test(name)) return 'chronicle';
    if (/任务|事件表|委托|支线|主线|quests?|missions?/i.test(name)) return 'quests';

    // 表头启发式兜底（支持用户自定义魔改表名）
    if (/当前时间/.test(joinedHeaders) && /所在地点|地点/.test(joinedHeaders) && !/姓名|人物名称|纪要/.test(joinedHeaders)) return 'global';
    if (/人物名称/.test(joinedHeaders) && (/外貌特征|职业\/身份|性格特点/.test(joinedHeaders))) return 'protagonist';
    if (/技能名称/.test(joinedHeaders) || (/技能类型/.test(joinedHeaders) && /效果描述/.test(joinedHeaders))) return 'skills';
    if (/物品名称/.test(joinedHeaders) && /数量/.test(joinedHeaders)) return 'inventory';
    if ((/姓名|角色名|名字/.test(joinedHeaders)) && (/是否离场|一句话介绍|好感|关系|外貌/.test(joinedHeaders))) return 'npcs';
    if (/纪要/.test(joinedHeaders) || (/时间跨度/.test(joinedHeaders) && /概览/.test(joinedHeaders))) return 'chronicle';
    if (/任务名称/.test(joinedHeaders) || (/发布者/.test(joinedHeaders) && /当前进度/.test(joinedHeaders))) return 'quests';

    return 'other';
}

function rowToMap(headers, row) {
    const map = {};
    for (let i = 0; i < headers.length; i++) {
        const h = headers[i] || `col_${i}`;
        map[h] = String(row?.[i] ?? '').trim();
    }
    return map;
}

function findCellByPatterns(headers, row, patterns) {
    for (const pattern of patterns) {
        for (let i = 0; i < headers.length; i++) {
            const h = headers[i];
            if (!h || /^row_id$/i.test(h)) continue;
            if (pattern.test(h)) {
                const val = String(row?.[i] ?? '').trim();
                if (val) return val;
            }
        }
    }
    return '';
}

export function detectRowExplicitPresence(headers, row) {
    if (!Array.isArray(headers) || headers.length === 0) return false;
    const hasPositiveCol = headers.some(h => h && !/^row_id$/i.test(h) && /是否在场|在场状态|当前在场/.test(h));
    if (hasPositiveCol) {
        const val = findCellByPatterns(headers, row, [/是否在场|在场状态|当前在场/]);
        if (!val) return false;
        if (/^(是|true|1|在场|当前在场|yes)$/i.test(val)) return true;
        if (/^(否|false|0|离场|已离场|不在场|离开|no)$/i.test(val)) return false;
        return false;
    }
    const hasNegativeCol = headers.some(h => h && !/^row_id$/i.test(h) && /是否离场|离场/.test(h));
    if (hasNegativeCol) {
        const val = findCellByPatterns(headers, row, [/是否离场/, /离场/]);
        if (!val) return false;
        return /^(否|false|0|在场|未离场|当前在场|no)$/i.test(val);
    }
    return false;
}

function formatRowReadable(headers, row) {
    const parts = [];
    for (let i = 0; i < headers.length; i++) {
        const h = headers[i];
        if (i === 0 && /^row_id$/i.test(h)) continue;
        const val = String(row?.[i] ?? '').trim();
        if (!val) continue;
        parts.push(h ? `${h}: ${val}` : val);
    }
    if (parts.length === 0) {
        for (let i = 1; i < (row?.length || 0); i++) {
            const val = String(row[i] ?? '').trim();
            if (val) parts.push(val);
        }
    }
    return parts.join(' | ');
}

/**
 * 构建导入前预览摘要
 */
export function buildShujukuImportPreview(tableData, options = {}) {
    if (!isShujukuTableData(tableData)) {
        return {
            ok: false,
            error: '无效的龙血数据库表格数据',
            sheets: [],
            globalPreview: { storyTime: '', location: '' },
            protagonistPreview: { name: options.protagonistName || '', fieldsCount: 0, abilitiesCount: 0, itemsCount: 0 },
            npcsPreview: [],
            relationCount: 0,
            chronicleCount: 0,
            questCount: 0,
            otherRowCount: 0,
            warnings: ['未检测到有效表格']
        };
    }

    const entries = getSheetEntries(tableData);
    const sheets = [];
    const globalPreview = { storyTime: '', location: '' };
    const protagonistPreview = {
        name: String(options.protagonistName || '').trim(),
        fieldsCount: 0,
        abilitiesCount: 0,
        itemsCount: 0
    };
    const npcsPreview = [];
    let relationCount = 0;
    let chronicleCount = 0;
    let questCount = 0;
    let otherRowCount = 0;
    const warnings = [];

    for (const [key, sheet] of entries) {
        const category = classifyShujukuSheet(key, sheet);
        const { headers, rows } = getSheetHeadersAndRows(sheet);
        const sampleLines = rows.slice(0, 3).map(r => formatRowReadable(headers, r).slice(0, 120)).filter(Boolean);

        sheets.push({
            key,
            uid: sheet.uid || key,
            name: sheet.name,
            category,
            categoryLabel: CATEGORY_LABELS[category] || CATEGORY_LABELS.other,
            headers,
            rowCount: rows.length,
            sampleLines,
            defaultSelected: rows.length > 0
        });

        if (category === 'global' && rows.length > 0) {
            const latestRow = rows[rows.length - 1];
            const t = findCellByPatterns(headers, latestRow, [/当前时间/, /时间/, /日期/]);
            const loc = findCellByPatterns(headers, latestRow, [/主角当前所在地点/, /所在地点/, /当前地点/, /地点/, /位置/]);
            if (t) globalPreview.storyTime = t;
            if (loc) globalPreview.location = loc;
        } else if (category === 'protagonist' && rows.length > 0) {
            const row = rows[rows.length - 1];
            const nameVal = findCellByPatterns(headers, row, [/^(人物名称|主角名称|姓名|名字|名称)$/]);
            if (nameVal) protagonistPreview.name = nameVal;
            let cnt = 0;
            for (let i = 0; i < headers.length; i++) {
                if (i === 0 && /^row_id$/i.test(headers[i])) continue;
                if (String(row[i] ?? '').trim()) cnt++;
            }
            protagonistPreview.fieldsCount += cnt;
        } else if (category === 'skills') {
            protagonistPreview.abilitiesCount += rows.length;
        } else if (category === 'inventory') {
            protagonistPreview.itemsCount += rows.length;
        } else if (category === 'npcs') {
            for (const row of rows) {
                const npcName = findCellByPatterns(headers, row, [/^(姓名|名字|人物名称|角色名|名称)$/]) || String(row[1] ?? '').trim();
                if (!npcName) continue;
                const present = detectRowExplicitPresence(headers, row);
                const relVal = findCellByPatterns(headers, row, [/关系|态度|好感|印象|立场/]);
                let fieldsCount = 0;
                for (let i = 0; i < headers.length; i++) {
                    if (i === 0 && /^row_id$/i.test(headers[i])) continue;
                    if (String(row[i] ?? '').trim()) fieldsCount++;
                }
                npcsPreview.push({
                    name: npcName,
                    present,
                    hasRelation: Boolean(relVal),
                    fieldsCount
                });
            }
        } else if (category === 'relations') {
            relationCount += rows.length;
        } else if (category === 'chronicle') {
            chronicleCount += rows.length;
        } else if (category === 'quests') {
            questCount += rows.length;
        } else {
            otherRowCount += rows.length;
        }
    }

    if (sheets.every(s => s.rowCount === 0)) {
        warnings.push('所有表格当前均为空，没有可导入的数据行');
    }

    return {
        ok: true,
        sheets,
        globalPreview,
        protagonistPreview,
        npcsPreview,
        relationCount,
        chronicleCount,
        questCount,
        otherRowCount,
        warnings
    };
}

function escapeRegExpLiteral(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractCleanFloorStoryText(msg) {
    const raw = String(msg?.mes || '');
    if (!raw) return '';
    return stripPostInjectedPlaceholders(raw.replace(QUERY_NOISE_TAG_RE, '')).trim();
}

function scanCleanTextForNpcs(cleanText, graph, excludedSet) {
    if (!cleanText || !graph?.npcs) return [];
    const results = [];
    for (const [npcId, npc] of graph.npcs.entries()) {
        if (!npcId || npcId === '__USER__' || graph.archivedNpcs?.has(npcId) || excludedSet.has(npcId)) continue;
        const rawCandidates = [npcId, npc?.name, ...(Array.isArray(npc?.aliases) ? npc.aliases : [])];
        const termSet = new Set();
        for (const item of rawCandidates) {
            if (typeof item !== 'string') continue;
            const trimmed = item.trim();
            if (!trimmed) continue;
            if (trimmed.length === 1 && !/[\p{L}\p{N}]/u.test(trimmed)) continue;
            termSet.add(trimmed);
        }
        if (termSet.size === 0) continue;
        const terms = [...termSet].sort((a, b) => b.length - a.length);
        const re = new RegExp(terms.map(escapeRegExpLiteral).join('|'), 'g');
        let hits = 0;
        let firstPos = -1;
        for (const match of cleanText.matchAll(re)) {
            hits++;
            if (firstPos === -1) firstPos = match.index ?? 0;
        }
        if (hits > 0) {
            results.push({ npcId, hits, firstPos });
        }
    }
    return results;
}

/**
 * 纯本地 0 Token：从最新可见楼层正文中自动扫描并推断当前在场 NPC
 */
export function inferLatestFloorPresenceFromChat(rawChat, graph, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const { excludedNpcIds = null, maxNpcs = 6 } = opts;
    if (!Array.isArray(rawChat) || rawChat.length === 0) {
        return { ok: false, floor: -1, presentNpcIds: [], reason: 'no_visible_floor' };
    }

    let targetFloor = -1;
    let targetMsg = null;
    let isAiFloor = false;
    let fallbackUserFloor = -1;
    let fallbackUserMsg = null;

    for (let i = rawChat.length - 1; i >= 0; i--) {
        const m = rawChat[i];
        if (!m || typeof m !== 'object' || m.is_system || m.extra?.epistemic_graph_ooc === true) continue;
        if (!m.is_user) {
            targetFloor = i;
            targetMsg = m;
            isAiFloor = true;
            break;
        }
        if (fallbackUserFloor === -1) {
            fallbackUserFloor = i;
            fallbackUserMsg = m;
        }
    }

    if (targetFloor === -1) {
        if (fallbackUserFloor !== -1) {
            targetFloor = fallbackUserFloor;
            targetMsg = fallbackUserMsg;
            isAiFloor = false;
        } else {
            return { ok: false, floor: -1, presentNpcIds: [], reason: 'no_visible_floor' };
        }
    }

    const excludedSet = excludedNpcIds instanceof Set
        ? excludedNpcIds
        : (Array.isArray(excludedNpcIds) ? new Set(excludedNpcIds) : new Set());
    const limit = Number.isFinite(Number(maxNpcs)) ? Math.max(1, Math.floor(Number(maxNpcs))) : 6;

    const primaryText = extractCleanFloorStoryText(targetMsg);
    let matches = scanCleanTextForNpcs(primaryText, graph, excludedSet);

    if (matches.length === 0 && isAiFloor && targetFloor > 0) {
        const prevMsg = rawChat[targetFloor - 1];
        if (prevMsg && typeof prevMsg === 'object' && !prevMsg.is_system && prevMsg.extra?.epistemic_graph_ooc !== true && prevMsg.is_user) {
            const fallbackText = extractCleanFloorStoryText(prevMsg);
            matches = scanCleanTextForNpcs(fallbackText, graph, excludedSet);
        }
    }

    matches.sort((a, b) => (b.hits - a.hits) || (a.firstPos - b.firstPos));
    const presentNpcIds = matches.slice(0, limit).map(m => m.npcId);

    return {
        ok: true,
        floor: targetFloor,
        presentNpcIds,
        matchedCount: presentNpcIds.length
    };
}

function detectRowExplicitAbsence(headers, row) {
    if (!Array.isArray(headers) || headers.length === 0) return false;
    const hasPositiveCol = headers.some(h => h && !/^row_id$/i.test(h) && /是否在场|在场状态|当前在场/.test(h));
    if (hasPositiveCol) {
        const val = findCellByPatterns(headers, row, [/是否在场|在场状态|当前在场/]);
        if (!val) return false;
        return /^(否|false|0|离场|已离场|不在场|离开|no)$/i.test(val);
    }
    const hasNegativeCol = headers.some(h => h && !/^row_id$/i.test(h) && /是否离场|离场/.test(h));
    if (hasNegativeCol) {
        const val = findCellByPatterns(headers, row, [/是否离场/, /离场/]);
        if (!val) return false;
        return /^(是|true|1|离场|已离场|不在场|离开|yes)$/i.test(val);
    }
    return false;
}

function getRowStableId(headers, row, fallbackIndex) {
    const hasRowIdCol = headers.length > 0 && /^row_id$/i.test(headers[0]);
    const rawId = hasRowIdCol ? String(row?.[0] ?? '').trim() : '';
    return rawId || `r${fallbackIndex + 1}`;
}

function findMentionedNpcs(text, graph) {
    if (!text || !graph?.npcs) return [];
    const matched = [];
    for (const [npcId, npc] of graph.npcs.entries()) {
        if (npcId === '__USER__' || graph.archivedNpcs?.has(npcId)) continue;
        const candidates = [npcId, npc?.name, ...(Array.isArray(npc?.aliases) ? npc.aliases : [])]
            .filter(v => typeof v === 'string' && v.trim().length > 0);
        if (candidates.some(term => text.includes(term.trim()))) {
            matched.push(npcId);
        }
    }
    return matched;
}

function getAllActiveNpcs(graph) {
    if (!graph?.npcs) return [];
    const list = [];
    for (const npcId of graph.npcs.keys()) {
        if (npcId === '__USER__' || graph.archivedNpcs?.has(npcId)) continue;
        list.push(npcId);
    }
    return list;
}

function isProtagonistEndpoint(raw, protagonistName) {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (/^(主角|玩家|user|__user__|你|我)$/i.test(trimmed)) return true;
    if (protagonistName) {
        const normRaw = normalizeNpcNameForDedup(trimmed);
        const normProtag = normalizeNpcNameForDedup(protagonistName);
        if (normRaw && normProtag && normRaw === normProtag) return true;
    }
    return false;
}

function isRelationNoiseWord(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return true;
    return /^(无|未知|暂无|空|-|—|none|null|n\/a)$/i.test(trimmed);
}

function resolveOrRegisterRelationEndpoint(graph, rawName, protagonistName) {
    const trimmed = String(rawName || '').trim();
    if (!trimmed || isRelationNoiseWord(trimmed)) return { id: null, registered: false };
    if (isProtagonistEndpoint(trimmed, protagonistName)) return { id: '__USER__', registered: false };
    const matchedId = matchExistingNpcId(graph, trimmed);
    if (matchedId) {
        return { id: matchedId, registered: false };
    }
    const cleanName = stripNpcNameBrackets(trimmed) || trimmed;
    const aliases = trimmed !== cleanName ? [trimmed] : [];
    const newId = graph.registerNpc(cleanName, cleanName, aliases);
    return { id: newId, registered: true };
}

function buildKnownNpcTermEntries(graph) {
    const entries = [];
    const seen = new Set();
    if (!graph?.npcs) return entries;
    for (const npc of graph.npcs.values()) {
        if (!npc || !npc.id || npc.id === '__USER__' || graph.archivedNpcs?.has(npc.id)) continue;
        const rawForms = [npc.id, npc.name, ...(Array.isArray(npc.aliases) ? npc.aliases : [])];
        for (const form of rawForms) {
            if (typeof form !== 'string') continue;
            const trimmed = form.trim();
            if (!trimmed) continue;
            const candidates = [trimmed];
            const clean = stripNpcNameBrackets(trimmed);
            if (clean && clean !== trimmed) candidates.push(clean);
            for (const term of candidates) {
                if (term.length < 2 && !/[\p{L}\p{N}]/u.test(term)) continue;
                const key = `${npc.id}\u0000${term.toLowerCase()}`;
                if (seen.has(key)) continue;
                seen.add(key);
                entries.push({ npcId: npc.id, term, lower: term.toLowerCase() });
            }
        }
    }
    entries.sort((a, b) => b.term.length - a.term.length);
    return entries;
}

function resolveClauseTargetNpcIds(clause, currentNpcId, graph, knownEntries, protagonistName) {
    const cleanClause = String(clause || '').trim();
    if (!cleanClause) return [];

    // 1. 先检查显式句首引导词（如 `对主角：...`、`对苏雪：...`、`与苏雪是闺蜜`、`苏雪（闺蜜）`）
    const prefixMatch = cleanClause.match(/^(?:对|与|和|向|跟)\s*([^\s:：，,（(\[]+?)(?:\s*[:：]|(?:是|为|之间|关系)|[（(\[]|$)/);
    const colonOrParenMatch = !prefixMatch ? cleanClause.match(/^([^\s:：，,（(\[]+?)\s*(?:[:：]|[（(\[])/) : null;
    const explicitTarget = (prefixMatch?.[1] || colonOrParenMatch?.[1] || '').trim();
    if (explicitTarget) {
        if (isProtagonistEndpoint(explicitTarget, protagonistName)) {
            return ['__USER__'];
        }
        const matched = matchExistingNpcId(graph, explicitTarget);
        if (matched && matched !== currentNpcId && !graph.archivedNpcs?.has(matched)) {
            return [matched];
        }
    }

    // 2. 扫描子句中出现的其他已知 NPC 名称（按名称长度降序）
    const lowerClause = cleanClause.toLowerCase();
    const matchedNpcIds = [];
    const seenNpc = new Set();
    for (const entry of knownEntries) {
        if (entry.npcId === currentNpcId) continue;
        if (lowerClause.includes(entry.lower) && !seenNpc.has(entry.npcId)) {
            seenNpc.add(entry.npcId);
            matchedNpcIds.push(entry.npcId);
        }
    }
    if (matchedNpcIds.length > 0) {
        return matchedNpcIds;
    }

    // 3. 明确指向主角或未提及任何其他已知 NPC 时，归入主角关系
    return ['__USER__'];
}

const PROTAG_REL_HEADER_RE = /与主角|对主角|与玩家|对玩家|主角关系|好感/;
const GENERAL_REL_HEADER_RE = /人际关系|关系网|社会关系|与其他角色|他人关系|关系|态度|印象|立场/;

function findAllCellsByHeaderPredicate(headers, row, predicate) {
    const results = [];
    for (let i = 0; i < headers.length; i++) {
        const h = headers[i];
        if (!h || /^row_id$/i.test(h)) continue;
        if (predicate(h)) {
            const val = String(row?.[i] ?? '').trim();
            if (val) results.push({ header: h, value: val });
        }
    }
    return results;
}

function findCellWithExclude(headers, row, includeRe, excludeRe) {
    for (let i = 0; i < headers.length; i++) {
        const h = headers[i];
        if (!h || /^row_id$/i.test(h)) continue;
        if (includeRe.test(h) && (!excludeRe || !excludeRe.test(h))) {
            const val = String(row?.[i] ?? '').trim();
            if (val) return val;
        }
    }
    return '';
}

function normalizeSelectedSet(entries, selectedSheetKeys) {
    if (!Array.isArray(selectedSheetKeys)) {
        return new Set(entries.map(([k]) => k));
    }
    return new Set(selectedSheetKeys.map(k => String(k)));
}

/**
 * 模式 1：0 Token 极速直导
 * 将龙血数据库表格直接映射到哈罗图谱的时间锚点、主角/NPC 状态覆写、关系与幂等事实事件
 */
export async function applyShujukuDirectImport(graph, tableData, options = {}) {
    if (!graph) throw new Error('图谱实例无效');
    if (!isShujukuTableData(tableData)) throw new Error('无效的龙血数据库表格数据');

    const {
        selectedSheetKeys = null,
        knowerMode = 'mentioned',
        protagonistName = '',
        currentFloor = 0,
        syncPresence,
        presenceMode: rawPresenceMode,
        rawChat = null
    } = options;

    let presenceMode;
    if (rawPresenceMode === 'auto_latest' || rawPresenceMode === 'all_absent' || rawPresenceMode === 'table_flag') {
        presenceMode = rawPresenceMode;
    } else if (typeof syncPresence === 'boolean') {
        presenceMode = syncPresence ? 'table_flag' : 'all_absent';
    } else if (Array.isArray(rawChat) && rawChat.length > 0) {
        presenceMode = 'auto_latest';
    } else {
        presenceMode = 'all_absent';
    }

    const entries = getSheetEntries(tableData);
    const selectedSet = normalizeSelectedSet(entries, selectedSheetKeys);
    const floor = Number.isFinite(Number(currentFloor)) ? Math.max(0, Math.floor(Number(currentFloor))) : 0;

    let storyTime = '';
    let location = '';
    let protagonistUpdatedFields = 0;
    let npcsRegistered = 0;
    let npcsUpdated = 0;
    let relationsUpserted = 0;
    let factsImported = 0;
    let factsSkippedDuplicate = 0;
    const warnings = [];

    const prevBaselineEv = graph.events?.get?.('shujuku:status_baseline');
    const baselineStatus = {};
    if (prevBaselineEv?.shujukuBaseline && prevBaselineEv.statusDelta && typeof prevBaselineEv.statusDelta === 'object') {
        for (const [npcKey, fields] of Object.entries(prevBaselineEv.statusDelta)) {
            if (fields && typeof fields === 'object' && Object.keys(fields).length > 0) {
                baselineStatus[npcKey] = { ...fields };
            }
        }
    }
    const baselineRelMap = new Map();
    if (prevBaselineEv?.shujukuBaseline && Array.isArray(prevBaselineEv.relationDelta)) {
        for (const rel of prevBaselineEv.relationDelta) {
            if (!rel || typeof rel !== 'object') continue;
            const from = typeof rel.from === 'string' ? rel.from.trim() : '';
            const to = typeof rel.to === 'string' ? rel.to.trim() : '';
            const label = typeof rel.label === 'string' ? rel.label.trim() : '';
            if (from && to && from !== to && label) {
                baselineRelMap.set(`${from}\u0000${to}`, { from, to, label });
            }
        }
    }
    const addBaselineRelation = (rawFrom, rawTo, rawLabel) => {
        const fromTrim = typeof rawFrom === 'string' ? rawFrom.trim() : '';
        const toTrim = typeof rawTo === 'string' ? rawTo.trim() : '';
        const from = fromTrim === '__USER__' ? '__USER__' : (typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(fromTrim) : fromTrim);
        const to = toTrim === '__USER__' ? '__USER__' : (typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(toTrim) : toTrim);
        const label = typeof rawLabel === 'string' ? rawLabel.trim().slice(0, 60) : '';
        if (!from || !to || from === to || !label) return false;
        baselineRelMap.set(`${from}\u0000${to}`, { from, to, label });
        relationsUpserted++;
        return true;
    };

    const byCategory = {
        global: [],
        protagonist: [],
        skills: [],
        inventory: [],
        npcs: [],
        relations: [],
        chronicle: [],
        quests: [],
        other: []
    };
    for (const [key, sheet] of entries) {
        if (!selectedSet.has(key)) continue;
        const cat = classifyShujukuSheet(key, sheet);
        byCategory[cat].push([key, sheet]);
    }

    // 1. 全局数据表：时间锚点 + 兜底地点
    for (const [, sheet] of byCategory.global) {
        const { headers, rows } = getSheetHeadersAndRows(sheet);
        if (!rows.length) continue;
        const latestRow = rows[rows.length - 1];
        const t = findCellByPatterns(headers, latestRow, [/当前时间/, /时间/, /日期/]);
        const loc = findCellByPatterns(headers, latestRow, [/主角当前所在地点/, /所在地点/, /当前地点/, /地点/, /位置/]);
        if (t) storyTime = t;
        if (loc) location = loc;
    }

    if (storyTime) {
        if (typeof graph.updateTimeAnchor === 'function') {
            graph.updateTimeAnchor(storyTime, floor);
        } else {
            const existing = graph.timeAnchor && typeof graph.timeAnchor === 'object' ? graph.timeAnchor : {};
            graph.timeAnchor = {
                baseLabel: (existing.baseLabel && existing.baseLabel !== '第1天·初始') ? existing.baseLabel : storyTime,
                baseFloor: Number.isFinite(existing.baseFloor) ? existing.baseFloor : floor,
                currentLabel: storyTime,
                currentFloor: floor,
                autoCreated: false
            };
        }
    }

    // 2. 主角信息 + 背包物品 + 技能
    const protagPatch = {};
    let resolvedProtagName = String(protagonistName || '').trim();
    const protagBioEntries = [];

    for (const [sheetKey, sheet] of byCategory.protagonist) {
        const sheetUid = sheet.uid || sheetKey;
        const { headers, rows } = getSheetHeadersAndRows(sheet);
        if (!rows.length) continue;
        const row = rows[rows.length - 1];
        const rowId = getRowStableId(headers, row, rows.length - 1);

        const nameVal = findCellByPatterns(headers, row, [/^(人物名称|主角名称|姓名|名字|名称)$/]);
        if (nameVal && !resolvedProtagName) resolvedProtagName = nameVal;

        const pLoc = findCellByPatterns(headers, row, [/当前地点/, /所在地点/, /地点/, /位置/]);
        const pOutfit = findCellByPatterns(headers, row, [/外貌特征/, /外貌/, /衣着/, /穿着/, /服饰/]);
        const pPers = findCellByPatterns(headers, row, [/性格特点/, /性格/, /个性/]);
        const pState = findCellByPatterns(headers, row, [/当前状态/, /状态/, /职业\/身份/, /职业/, /身份/]);
        const pMood = findCellByPatterns(headers, row, [/情绪/, /心情/]);
        const pGoal = findCellByPatterns(headers, row, [/目标/, /意图/, /愿望/]);

        if (pLoc) protagPatch.location = pLoc;
        if (pOutfit) protagPatch.outfit = pOutfit;
        if (pPers) protagPatch.personality = pPers;
        if (pState) protagPatch.state = pState;
        if (pMood) protagPatch.mood = pMood;
        if (pGoal) protagPatch.goal = pGoal;

        const bio = findCellByPatterns(headers, row, [/过往经历/, /背景故事/, /经历/, /生平/]);
        if (bio) {
            protagBioEntries.push({
                eventId: `acu:protag_bio:${sheetUid}:${rowId}`,
                content: `${resolvedProtagName || '主角'}过往经历：${bio}`
            });
        }
    }

    if (!protagPatch.location && location) {
        protagPatch.location = location;
    }

    const itemParts = [];
    for (const [, sheet] of byCategory.inventory) {
        const { headers, rows } = getSheetHeadersAndRows(sheet);
        for (const row of rows) {
            const itemName = findCellByPatterns(headers, row, [/物品名称/, /道具名称/, /名称/, /物品/]) || String(row[1] ?? '').trim();
            if (!itemName) continue;
            const qty = findCellByPatterns(headers, row, [/数量/]);
            const desc = findCellByPatterns(headers, row, [/描述\/效果/, /描述/, /效果/, /备注/]);
            let piece = itemName;
            if (qty) piece += `×${qty}`;
            if (desc) piece += `(${desc})`;
            itemParts.push(piece);
        }
    }
    if (itemParts.length > 0) {
        protagPatch.items = itemParts.join('、').slice(0, 120);
    }

    if (Object.keys(protagPatch).length > 0) {
        baselineStatus['__USER__'] = {
            ...(baselineStatus['__USER__'] || {}),
            ...protagPatch
        };
        protagonistUpdatedFields += Object.keys(protagPatch).length;
    }

    for (const bioEntry of protagBioEntries) {
        const factId = `${bioEntry.eventId}:fact`;
        if (graph.events.has(bioEntry.eventId)) {
            const existingFact = graph.facts?.get?.(factId);
            if (existingFact && existingFact.protagonistKnownSource !== 'manual') {
                existingFact.protagonistKnown = true;
            }
            factsSkippedDuplicate++;
            continue;
        }
        await graph.ingestEvent({
            event: {
                id: bioEntry.eventId,
                messageId: -1,
                timestamp: storyTime || '',
                location: protagPatch.location || location || '',
                participants: [],
                summary: bioEntry.content.slice(0, 120),
                worldbookSeed: { subject: '__USER__', knowers: [] }
            },
            facts: [{
                id: factId,
                content: bioEntry.content,
                entities: [],
                timestamp: storyTime || '',
                protagonistKnown: true
            }],
            epistemicGrants: []
        }, { skipEmbedding: true });
        factsImported++;
    }

    for (const [sheetKey, sheet] of byCategory.skills) {
        const sheetUid = sheet.uid || sheetKey;
        const { headers, rows } = getSheetHeadersAndRows(sheet);
        for (let rIdx = 0; rIdx < rows.length; rIdx++) {
            const row = rows[rIdx];
            const rowId = getRowStableId(headers, row, rIdx);
            const readable = formatRowReadable(headers, row);
            if (!readable) continue;
            const eventId = `acu:protag:${sheetUid}:${rowId}`;
            const factId = `${eventId}:fact`;
            if (graph.events.has(eventId)) {
                const existingFact = graph.facts?.get?.(factId);
                if (existingFact && existingFact.protagonistKnownSource !== 'manual') {
                    existingFact.protagonistKnown = true;
                }
                factsSkippedDuplicate++;
                continue;
            }
            const content = `${resolvedProtagName || '主角'}技能/能力：${readable}`;
            await graph.ingestEvent({
                event: {
                    id: eventId,
                    messageId: -1,
                    timestamp: storyTime || '',
                    location: protagPatch.location || location || '',
                    participants: [],
                    summary: content.slice(0, 120),
                    worldbookSeed: { subject: '__USER__', knowers: [] }
                },
                facts: [{
                    id: factId,
                    content,
                    entities: [],
                    timestamp: storyTime || '',
                    protagonistKnown: true
                }],
                epistemicGrants: []
            }, { skipEmbedding: true });
            factsImported++;
        }
    }

    // 3. 重要角色表：Pass 1 登记/去重合并 NPC + 状态覆写 + 角色背景事实；Pass 2 解析主角关系与 NPC↔NPC 关系
    const presentNpcIds = [];
    const explicitlyLeftNpcIds = new Set();
    const resolvedNpcRows = [];

    for (const [sheetKey, sheet] of byCategory.npcs) {
        const sheetUid = sheet.uid || sheetKey;
        const { headers, rows } = getSheetHeadersAndRows(sheet);
        for (let rIdx = 0; rIdx < rows.length; rIdx++) {
            const row = rows[rIdx];
            const rowId = getRowStableId(headers, row, rIdx);
            const name = findCellByPatterns(headers, row, [/^(姓名|名字|人物名称|角色名|名称)$/]) || String(row[1] ?? '').trim();
            if (!name) continue;

            const aliasRaw = findCellByPatterns(headers, row, [/别名|昵称|称呼|外号/]);
            const rowAliases = aliasRaw
                ? aliasRaw.split(/[,，、;；/|]+/).map(s => s.trim()).filter(Boolean)
                : [];

            let npcId = matchExistingNpcId(graph, name, rowAliases);
            const isNew = !npcId || !graph.npcs?.has(npcId);
            if (isNew) {
                const cleanName = stripNpcNameBrackets(name) || name;
                const initialAliases = [...new Set([
                    ...(name !== cleanName ? [name] : []),
                    ...rowAliases.filter(a => a && a !== cleanName)
                ])];
                npcId = graph.registerNpc(cleanName, cleanName, initialAliases);
                npcsRegistered++;
            } else {
                if (graph.archivedNpcs?.has(npcId)) {
                    warnings.push(`角色「${name}」已归档，已跳过状态与关系覆写`);
                    continue;
                }
                const existingNpc = graph.npcs.get(npcId);
                if (existingNpc) {
                    const extraAliasCandidates = [name, stripNpcNameBrackets(name), ...rowAliases]
                        .map(a => String(a || '').trim())
                        .filter(a => a && a !== existingNpc.id && a !== existingNpc.name);
                    if (extraAliasCandidates.length > 0) {
                        const prevAliases = Array.isArray(existingNpc.aliases) ? existingNpc.aliases : [];
                        existingNpc.aliases = [...new Set([...prevAliases, ...extraAliasCandidates])];
                    }
                }
            }

            if (detectRowExplicitAbsence(headers, row)) {
                explicitlyLeftNpcIds.add(npcId);
            }

            const present = presenceMode === 'table_flag' && detectRowExplicitPresence(headers, row) === true;
            if (present && npcId && npcId !== '__USER__' && !presentNpcIds.includes(npcId)) {
                presentNpcIds.push(npcId);
            }

            const npcPatch = {};
            const nLoc = findCellByPatterns(headers, row, [/位置/, /地点/, /所在/]);
            const nState = findCellByPatterns(headers, row, [/当前状态/, /状态/, /动作/, /一句话介绍/, /职业\/身份/, /职业/, /身份/]);
            const nMood = findCellByPatterns(headers, row, [/情绪/, /心情/]);
            const nOutfit = findCellByPatterns(headers, row, [/外貌特征/, /外貌/, /衣着/, /穿着/, /服饰/]);
            const nGoal = findCellByPatterns(headers, row, [/目标/, /意图/]);
            const nItems = findCellByPatterns(headers, row, [/持有的重要物品/, /持有物品/, /重要物品/, /物品/, /装备/]);
            const nPers = findCellByPatterns(headers, row, [/性格特点/, /性格/, /特点/]);

            if (nLoc) npcPatch.location = nLoc;
            if (nState) npcPatch.state = nState;
            if (nMood) npcPatch.mood = nMood;
            if (nOutfit) npcPatch.outfit = nOutfit;
            if (nGoal) npcPatch.goal = nGoal;
            if (nItems) npcPatch.items = nItems;
            if (nPers) npcPatch.personality = nPers;

            let updatedThisNpc = false;
            if (Object.keys(npcPatch).length > 0) {
                baselineStatus[npcId] = {
                    ...(baselineStatus[npcId] || {}),
                    ...npcPatch
                };
                npcsUpdated++;
                updatedThisNpc = true;
            }
            if (!isNew && !updatedThisNpc) {
                npcsUpdated++;
            }

            resolvedNpcRows.push({ headers, row, npcId });

            const bioText = findCellByPatterns(headers, row, [/过往经历/, /背景/, /一句话介绍/]);
            if (bioText) {
                const eventId = `acu:npc:${sheetUid}:${rowId}`;
                if (graph.events.has(eventId)) {
                    factsSkippedDuplicate++;
                } else {
                    const content = `${name}：${bioText}`;
                    const factId = `${eventId}:fact`;
                    await graph.ingestEvent({
                        event: {
                            id: eventId,
                            messageId: -1,
                            timestamp: storyTime || '',
                            location: nLoc || '',
                            participants: [npcId],
                            summary: content.slice(0, 120),
                            worldbookSeed: { knowers: [npcId] }
                        },
                        facts: [{
                            id: factId,
                            content,
                            entities: [npcId],
                            timestamp: storyTime || ''
                        }],
                        epistemicGrants: [{
                            npcId,
                            factId,
                            sourceType: 'WORLD_BOOK'
                        }]
                    }, { skipEmbedding: true });
                    factsImported++;
                }
            }
        }
    }

    // Pass 2: 解析重要角色表中的所有关系列（支持 NPC↔主角 与 NPC↔NPC）
    if (resolvedNpcRows.length > 0) {
        const knownNpcEntries = buildKnownNpcTermEntries(graph);
        for (const { headers, row, npcId } of resolvedNpcRows) {
            const protagRelCells = findAllCellsByHeaderPredicate(headers, row, h => PROTAG_REL_HEADER_RE.test(h));
            for (const { value } of protagRelCells) {
                addBaselineRelation(npcId, '__USER__', value);
            }

            const generalRelCells = findAllCellsByHeaderPredicate(
                headers,
                row,
                h => GENERAL_REL_HEADER_RE.test(h) && !PROTAG_REL_HEADER_RE.test(h)
            );
            for (const { value } of generalRelCells) {
                const clauses = value.split(/[;；\n|]+/).map(c => c.trim()).filter(Boolean);
                for (const clause of clauses) {
                    const targets = resolveClauseTargetNpcIds(clause, npcId, graph, knownNpcEntries, resolvedProtagName);
                    for (const targetId of targets) {
                        addBaselineRelation(npcId, targetId, clause);
                    }
                }
            }
        }
    }

    // 3b. 独立人际关系表 / 关系网表
    for (const [, sheet] of byCategory.relations) {
        const { headers, rows } = getSheetHeadersAndRows(sheet);
        const nameCols = [];
        for (let i = 0; i < headers.length; i++) {
            const h = headers[i];
            if (!h || /^row_id$/i.test(h)) continue;
            if (/姓名|角色|人物|名字|名称|发起方|甲方|主体|来源|对象|乙方|目标|对方|from|to|source|target/i.test(h)
                && !/关系|描述|态度|印象|立场|说明|标签/.test(h)) {
                nameCols.push(i);
            }
        }

        for (const row of rows) {
            let fromRaw = findCellByPatterns(headers, row, [
                /^(角色A|人物A|人物1|发起方|甲方|主体|来源|角色甲|from|source)$/i,
                /角色A|人物A|人物1|发起方|甲方|主体|来源|角色甲/
            ]);
            let toRaw = findCellByPatterns(headers, row, [
                /^(角色B|人物B|人物2|对象|乙方|目标|对方|角色乙|to|target)$/i,
                /角色B|人物B|人物2|对象|乙方|目标|对方|角色乙/
            ]);
            if (!fromRaw && nameCols.length >= 1) fromRaw = String(row?.[nameCols[0]] ?? '').trim();
            if (!toRaw && nameCols.length >= 2) toRaw = String(row?.[nameCols[1]] ?? '').trim();

            const label = findCellWithExclude(
                headers,
                row,
                /关系|描述|态度|印象|立场|说明|标签|label|relation/i,
                /反向|双向|对方|回向/
            );
            const reverseLabel = findCellByPatterns(headers, row, [/反向关系|双向关系|对方态度|对方印象|回向关系/]);

            if (!fromRaw || !toRaw) continue;
            const fromRes = resolveOrRegisterRelationEndpoint(graph, fromRaw, resolvedProtagName);
            if (fromRes.registered) npcsRegistered++;
            const toRes = resolveOrRegisterRelationEndpoint(graph, toRaw, resolvedProtagName);
            if (toRes.registered) npcsRegistered++;

            if (!fromRes.id || !toRes.id) continue;
            if (label) {
                addBaselineRelation(fromRes.id, toRes.id, label);
            }
            if (reverseLabel) {
                addBaselineRelation(toRes.id, fromRes.id, reverseLabel);
            }
        }
    }

    const baselineRelations = [...baselineRelMap.values()];
    if (Object.keys(baselineStatus).length > 0 || baselineRelations.length > 0) {
        await graph.ingestEvent({
            event: {
                id: 'shujuku:status_baseline',
                messageId: 0,
                shujukuBaseline: true,
                shujukuImport: true,
                location: location || '',
                timestamp: storyTime || '',
                participants: [],
                protagonistPresent: true
            },
            facts: [],
            epistemicGrants: [],
            status: baselineStatus,
            relations: baselineRelations
        }, { skipEmbedding: true });

        // 自动迁移清理旧版假「手改」锁定（仅清理与底表同值的条目，保留玩家真实修改）
        const storedBaseline = graph.events?.get?.('shujuku:status_baseline');
        const storedStatus = storedBaseline?.statusDelta || baselineStatus;
        if (graph.statusOverrides instanceof Map && typeof graph.clearManualStatusOverride === 'function') {
            for (const [targetId, patch] of Object.entries(storedStatus)) {
                if (!patch || typeof patch !== 'object') continue;
                const resolvedTarget = targetId === '__USER__' ? '__USER__' : (graph.resolveNpcId?.(targetId) || targetId);
                const ovMap = graph.statusOverrides.get(resolvedTarget);
                if (!ovMap || typeof ovMap !== 'object') continue;
                for (const [field, rawVal] of Object.entries(patch)) {
                    const cleanVal = typeof rawVal === 'string' ? rawVal.trim() : '';
                    if (!cleanVal) continue;
                    if (ovMap[field]?.value === cleanVal) {
                        graph.clearManualStatusOverride(resolvedTarget, field);
                    }
                }
            }
        }
        const storedRelations = storedBaseline?.relationDelta || baselineRelations;
        if (graph.relationOverrides instanceof Map && typeof graph.clearManualRelationOverride === 'function') {
            for (const rel of storedRelations) {
                if (!rel || typeof rel !== 'object') continue;
                const from = rel.from === '__USER__' ? '__USER__' : (graph.resolveNpcId?.(rel.from) || rel.from);
                const to = rel.to === '__USER__' ? '__USER__' : (graph.resolveNpcId?.(rel.to) || rel.to);
                const label = typeof rel.label === 'string' ? rel.label.trim() : '';
                if (!from || !to || !label) continue;
                const ov = graph.relationOverrides.get(`${from}\u0000${to}`);
                if (ov && !ov.deleted && ov.label === label) {
                    graph.clearManualRelationOverride(from, to);
                }
            }
        }
    }

    // 4. 纪要表 / 任务与事件表 / 其他自定义表
    const protagKnownNarrativeSheets = new Set(byCategory.quests.map(([, s]) => s));
    const narrativeSheets = [...byCategory.chronicle, ...byCategory.quests, ...byCategory.other];
    for (const [sheetKey, sheet] of narrativeSheets) {
        const sheetUid = sheet.uid || sheetKey;
        const isProtagKnownNarrative = protagKnownNarrativeSheets.has(sheet);
        const { headers, rows } = getSheetHeadersAndRows(sheet);
        for (let rIdx = 0; rIdx < rows.length; rIdx++) {
            const row = rows[rIdx];
            const rowId = getRowStableId(headers, row, rIdx);
            const readable = formatRowReadable(headers, row);
            if (!readable) continue;

            const eventId = `acu:row:${sheetUid}:${rowId}`;
            const factId = `${eventId}:fact`;
            if (graph.events.has(eventId)) {
                if (isProtagKnownNarrative) {
                    const existingFact = graph.facts?.get?.(factId);
                    if (existingFact && existingFact.protagonistKnownSource !== 'manual') {
                        existingFact.protagonistKnown = true;
                    }
                }
                factsSkippedDuplicate++;
                continue;
            }

            const rowTime = findCellByPatterns(headers, row, [/时间跨度/, /当前时间/, /时间/, /时限/]) || storyTime || '';
            const rowLoc = findCellByPatterns(headers, row, [/地点/, /位置/, /所在/]) || '';

            let knowers = [];
            if (knowerMode === 'all_npcs') {
                knowers = getAllActiveNpcs(graph);
            } else if (knowerMode === 'mentioned') {
                knowers = findMentionedNpcs(readable, graph);
            } else {
                knowers = [];
            }

            const content = `[${sheet.name}] ${readable}`;
            await graph.ingestEvent({
                event: {
                    id: eventId,
                    messageId: -1,
                    timestamp: rowTime,
                    location: rowLoc,
                    participants: knowers,
                    summary: content.slice(0, 120),
                    worldbookSeed: { knowers }
                },
                facts: [{
                    id: factId,
                    content,
                    entities: knowers,
                    timestamp: rowTime,
                    ...(isProtagKnownNarrative ? { protagonistKnown: true } : {})
                }],
                epistemicGrants: knowers.map(npcId => ({
                    npcId,
                    factId,
                    sourceType: 'WORLD_BOOK'
                }))
            }, { skipEmbedding: true });
            factsImported++;
        }
    }

    let inferredPresentNpcIds = [];
    if (presenceMode === 'auto_latest') {
        const inferred = inferLatestFloorPresenceFromChat(rawChat, graph, { excludedNpcIds: explicitlyLeftNpcIds });
        if (inferred.ok && inferred.presentNpcIds.length > 0 && graph.messagePresence instanceof Map) {
            inferredPresentNpcIds = [...inferred.presentNpcIds];
            graph.messagePresence.set(inferred.floor, new Set(inferredPresentNpcIds));
        }
    } else if (presenceMode === 'table_flag' && presentNpcIds.length > 0 && graph.messagePresence instanceof Map) {
        const existingSet = graph.messagePresence.get(floor);
        if (!existingSet || existingSet.size === 0) {
            graph.messagePresence.set(floor, new Set(presentNpcIds));
        } else {
            for (const pid of presentNpcIds) {
                existingSet.add(pid);
            }
        }
    }

    if (storyTime) {
        if (typeof graph.updateTimeAnchor === 'function') {
            graph.updateTimeAnchor(storyTime, floor);
        } else {
            const existing = graph.timeAnchor && typeof graph.timeAnchor === 'object' ? graph.timeAnchor : {};
            graph.timeAnchor = {
                baseLabel: (existing.baseLabel && existing.baseLabel !== '第1天·初始') ? existing.baseLabel : storyTime,
                baseFloor: Number.isFinite(existing.baseFloor) ? existing.baseFloor : floor,
                currentLabel: storyTime,
                currentFloor: floor,
                autoCreated: false
            };
        }
    }

    graph.rebuildDerivedIndexes?.();

    return {
        ok: true,
        mode: 'direct',
        presenceMode,
        inferredPresentNpcIds,
        storyTime,
        location,
        protagonistUpdatedFields,
        npcsRegistered,
        npcsUpdated,
        relationsUpserted,
        factsImported,
        factsSkippedDuplicate,
        warnings
    };
}

/**
 * 模式 2：将纪要 / 任务 / 自定义表打包为兼容 backfill.js 的批次，供 AI 拆解与补全知情边界
 */
export function buildShujukuAiBatches(tableData, options = {}) {
    if (!isShujukuTableData(tableData)) return [];

    const {
        selectedSheetKeys = null,
        graph = null,
        maxCharsPerBatch = 3200
    } = options;

    const charLimit = Math.max(100, Number(maxCharsPerBatch) || 3200);
    const entries = getSheetEntries(tableData);
    const selectedSet = normalizeSelectedSet(entries, selectedSheetKeys);

    const items = [];
    for (const [sheetKey, sheet] of entries) {
        if (!selectedSet.has(sheetKey)) continue;
        const category = classifyShujukuSheet(sheetKey, sheet);
        if (category !== 'chronicle' && category !== 'quests' && category !== 'other') continue;

        const sheetUid = sheet.uid || sheetKey;
        const { headers, rows } = getSheetHeadersAndRows(sheet);
        for (let rIdx = 0; rIdx < rows.length; rIdx++) {
            const row = rows[rIdx];
            const rowId = getRowStableId(headers, row, rIdx);
            const acuAiKey = `acu_ai:${sheetUid}:${rowId}`;
            const directKey = `acu:row:${sheetUid}:${rowId}`;

            if (graph?.events) {
                if (graph.events.has(acuAiKey) || graph.events.has(directKey)) continue;
                let alreadyMatched = false;
                for (const ev of graph.events.values()) {
                    if (ev?.acuAiKey === acuAiKey) {
                        alreadyMatched = true;
                        break;
                    }
                }
                if (alreadyMatched) continue;
            }

            const readable = formatRowReadable(headers, row);
            if (!readable) continue;

            const rowTime = findCellByPatterns(headers, row, [/时间跨度/, /当前时间/, /时间/, /时限/]);
            const rowLoc = findCellByPatterns(headers, row, [/地点/, /位置/, /所在/]);
            const text = `[龙血数据库·${sheet.name} #${rowId}]\n${readable}`;

            items.push({
                key: acuAiKey,
                acuAiKey,
                sheetKey,
                sheetUid,
                sheetName: sheet.name,
                rowId,
                category,
                storyTime: rowTime,
                location: rowLoc,
                refs: [],
                text
            });
        }
    }

    const batches = [];
    let currentBatch = [];
    let currentChars = 0;

    for (const item of items) {
        const len = item.text.length;
        if (currentBatch.length > 0 && currentChars + len > charLimit) {
            batches.push(currentBatch);
            currentBatch = [];
            currentChars = 0;
        }
        currentBatch.push(item);
        currentChars += len;
    }
    if (currentBatch.length > 0) {
        batches.push(currentBatch);
    }

    return batches;
}
