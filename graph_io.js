/**
 * 图谱导入 / 导出（与 SillyTavern 无关的纯逻辑，便于离线测试）
 */

export async function importGraphJson(text, targetGraph) {
    let payload;
    try {
        payload = typeof text === 'string' ? JSON.parse(text) : text;
    } catch (err) {
        throw new Error('JSON 解析失败：' + err.message);
    }
    if (!payload || typeof payload !== 'object') throw new Error('导入内容必须是 JSON 对象');

    const npcs = Array.isArray(payload.npcs) ? payload.npcs : [];
    const events = Array.isArray(payload.events) ? payload.events : [];
    if (!npcs.length && !events.length) throw new Error('JSON 里没有 npcs 或 events');

    const previouslyArchived = targetGraph.archivedNpcs instanceof Set ? new Set(targetGraph.archivedNpcs) : new Set();
    for (const id of previouslyArchived) {
        if (typeof targetGraph.restoreNpc === 'function') {
            targetGraph.restoreNpc(id);
        } else {
            targetGraph.archivedNpcs?.delete(id);
        }
    }

    for (const n of npcs) {
        const name = typeof n === 'string' ? n : (n?.name || n?.id);
        if (name) {
            const aliases = Array.isArray(n?.aliases) ? n.aliases : [];
            if (typeof targetGraph.registerNpc === 'function') {
                targetGraph.registerNpc(name, name, aliases);
            } else {
                targetGraph.ensureNpc(name, name, aliases);
            }
            if (n?.abilities !== undefined) targetGraph.setAbilities(name, n.abilities);
        }
    }

    if (typeof payload.factSeq === 'number' && Number.isFinite(payload.factSeq)) {
        targetGraph.factSeq = Math.max(targetGraph.factSeq || 0, payload.factSeq);
    }

    let factCount = 0;
    const grantsToApply = [];
    const episodeGrantsToRestore = [];
    const warnings = [];

    for (const ev of events) {
        const participants = Array.isArray(ev.participants) ? ev.participants : [];
        for (const p of participants) {
            const resolved = typeof targetGraph.resolveNpcId === 'function' ? targetGraph.resolveNpcId(p) : p;
            targetGraph.ensureNpc(resolved, resolved);
        }

        const rawFacts = Array.isArray(ev.facts) ? ev.facts : [];
        const cleanFacts = [];
        for (const f of rawFacts) {
            if (!f || typeof f.id !== 'string' || !f.id.trim() || typeof f.content !== 'string' || !f.content.trim()) {
                warnings.push(`事件 ${ev.id || '?'} 中有一条事实缺少 id 或 content，已跳过`);
                continue;
            }
            cleanFacts.push({
                ...f,
                ...(typeof f.anchor === 'string' && f.anchor.trim() ? { anchor: f.anchor.trim() } : {}),
                ...(typeof f.supersedesFactId === 'string' && f.supersedesFactId.trim() ? { supersedesFactId: f.supersedesFactId.trim() } : {})
            });
        }

        const grants = Array.isArray(ev.grants) ? ev.grants : [];
        const validFacts = new Set(cleanFacts.map(f => f.id));
        const episodeFacts = new Set(cleanFacts.filter(f => f.isEpisode === true).map(f => f.id));
        const validGrants = grants.filter(g => {
            if (!g || !g.npcId || !g.factId) {
                warnings.push(`事件 ${ev.id || '?'} 中有一条 grants 缺少 npcId/factId，已跳过`);
                return false;
            }
            if (validFacts.size && !validFacts.has(g.factId)) {
                warnings.push(`grants 指向了本事件内不存在的 factId=${g.factId}，已跳过`);
                return false;
            }
            return true;
        });

        await targetGraph.ingestEvent({
            event: {
                id: ev.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                messageId: Number(ev.messageId ?? 0),
                timestamp: ev.timestamp || '',
                ...(ev.messageId === -1 && Array.isArray(ev.worldbookSeed?.knowers) && { worldbookSeed: ev.worldbookSeed }),
                ...(ev.shujukuBaseline ? { shujukuBaseline: true } : {}),
                ...(ev.shujukuImport !== undefined ? { shujukuImport: ev.shujukuImport } : {}),
                ...(ev.acuAiKey ? { acuAiKey: ev.acuAiKey } : {}),
                ...(ev.baibaiImport !== undefined ? { baibaiImport: ev.baibaiImport } : {}),
                ...(typeof ev.protagonistPresent === 'boolean' ? { protagonistPresent: ev.protagonistPresent } : {}),
                ...(ev.narratorBackground ? { narratorBackground: true } : {}),
                ...(Array.isArray(ev.coveredPairFloors) && ev.coveredPairFloors.length > 0 ? { coveredPairFloors: [...ev.coveredPairFloors] } : {}),
                ...(Number.isInteger(ev.orderIndex) ? { orderIndex: ev.orderIndex } : {}),
                location: ev.location || '',
                participants,
                summary: ev.summary || '',
                ...(ev.floorStamp !== undefined && { floorStamp: ev.floorStamp }),
                ...(Array.isArray(ev.userMsgPresent) && { userMsgPresent: [...ev.userMsgPresent] }),
                ...(Array.isArray(ev.earlierParticipants) && { earlierParticipants: [...ev.earlierParticipants] }),
                ...(ev.backfill && { backfill: ev.backfill }),
                ...(ev.statusDelta && typeof ev.statusDelta === 'object' && { statusDelta: ev.statusDelta }),
                ...(ev.status && typeof ev.status === 'object' && !ev.statusDelta && { status: ev.status }),
                ...(Array.isArray(ev.relationDelta) && { relationDelta: ev.relationDelta }),
                ...(Array.isArray(ev.relations) && !Array.isArray(ev.relationDelta) && { relations: ev.relations })
            },
            facts: cleanFacts
        }, { allowConsolidationFields: true });

        factCount += cleanFacts.length;
        for (const g of validGrants) {
            const grantEntry = { learnedAtMsg: Number(ev.messageId ?? 0), ...g };
            if (episodeFacts.has(g.factId)) {
                episodeGrantsToRestore.push(grantEntry);
            } else {
                grantsToApply.push(grantEntry);
            }
        }
    }

    const refused = targetGraph.applyGrants(grantsToApply);
    let restoredEpisodeEdges = 0;
    for (const g of episodeGrantsToRestore) {
        const resolvedNpc = typeof targetGraph.resolveNpcId === 'function' ? targetGraph.resolveNpcId(g.npcId) : g.npcId;
        if (!resolvedNpc || !targetGraph.facts?.has(g.factId)) continue;
        targetGraph.ensureNpc(resolvedNpc);
        const npcEdges = targetGraph.knowledgeEdges?.get(resolvedNpc);
        if (npcEdges) {
            npcEdges.set(g.factId, {
                factId: g.factId,
                sourceType: g.sourceType || 'WITNESS',
                sourceNpc: g.sourceNpc ?? null,
                learnedAtMsg: Number.isFinite(Number(g.learnedAtMsg)) ? Number(g.learnedAtMsg) : (targetGraph.facts.get(g.factId)?.messageId ?? 0),
                confidence: typeof g.confidence === 'number' ? g.confidence : 1.0,
                distortedContent: g.distortedContent ?? null,
                ...(g.noticedCue && { noticedCue: g.noticedCue }),
                ...(Array.isArray(g.basisFactIds) && { basisFactIds: [...g.basisFactIds] }),
                ...(g.conflictRumor && { conflictRumor: g.conflictRumor })
            });
            restoredEpisodeEdges += 1;
        }
    }
    if (payload.statusOverrides && typeof targetGraph.setManualStatusOverride === 'function') {
        const rawOverrides = Array.isArray(payload.statusOverrides)
            ? payload.statusOverrides
            : (typeof payload.statusOverrides === 'object' ? Object.entries(payload.statusOverrides) : []);
        for (const entry of rawOverrides) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [rawNpc, fieldMap] = entry;
            if (typeof rawNpc !== 'string' || !rawNpc.trim() || !fieldMap || typeof fieldMap !== 'object') continue;
            for (const [field, ov] of Object.entries(fieldMap)) {
                if (!ov || typeof ov !== 'object' || typeof ov.value !== 'string') continue;
                targetGraph.setManualStatusOverride(rawNpc, field, ov.value, ov.floor);
            }
        }
    }
    if (Array.isArray(payload.relationOverrides)) {
        for (const entry of payload.relationOverrides) {
            const ov = Array.isArray(entry) ? entry[1] : entry;
            if (!ov || typeof ov !== 'object' || !ov.from || !ov.to) continue;
            const floor = Number.isFinite(Number(ov.floor)) ? Math.max(0, Math.floor(Number(ov.floor))) : 0;
            if (ov.deleted) {
                if (typeof targetGraph.deleteManualRelation === 'function') {
                    targetGraph.deleteManualRelation(ov.from, ov.to, floor);
                }
            } else if (typeof targetGraph.upsertManualRelation === 'function') {
                targetGraph.upsertManualRelation(ov.from, ov.to, ov.label ?? '', floor);
            }
        }
    }
    targetGraph.rebuildDerivedIndexes?.();
    if (payload.timeAnchor && typeof payload.timeAnchor === 'object') {
        targetGraph.timeAnchor = { ...payload.timeAnchor };
    }
    if (Array.isArray(payload.messagePresence) && targetGraph.messagePresence instanceof Map) {
        for (const entry of payload.messagePresence) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [floor, rawNpcs] = entry;
            if (!Number.isInteger(Number(floor)) || !Array.isArray(rawNpcs)) continue;
            const normalizedSet = new Set(
                rawNpcs
                    .filter(n => typeof n === 'string' && n.trim())
                    .map(n => (typeof targetGraph.resolveNpcId === 'function' ? targetGraph.resolveNpcId(n.trim()) : n.trim()))
            );
            targetGraph.messagePresence.set(Number(floor), normalizedSet);
        }
    }
    const toArchive = new Set(previouslyArchived);
    if (Array.isArray(payload.archivedNpcs)) {
        for (const id of payload.archivedNpcs) {
            if (typeof id === 'string' && id.trim()) toArchive.add(id.trim());
        }
    }
    for (const id of toArchive) {
        if (targetGraph.npcs.has(id)) targetGraph.archiveNpc(id);
    }
    for (const g of refused) warnings.push(`${g.npcId} → ${g.factId}：获知依据或能力条件不足，已跳过`);

    if (Array.isArray(payload.coveredFloors) && targetGraph.coveredFloors) {
        for (const [floor, stamp] of payload.coveredFloors) {
            if (Number.isInteger(Number(floor))) {
                targetGraph.coveredFloors.set(Number(floor), stamp);
            }
        }
    }

    return {
        npcs: npcs.length,
        events: events.length,
        facts: factCount,
        edges: (grantsToApply.length - refused.length) + restoredEpisodeEdges,
        warnings
    };
}

export function exportGraphJson(targetGraph, { includeEmbeddings = false } = {}) {
    const data = targetGraph.serialize({ binaryEmbeddings: false });
    const factsByEvent = new Map();
    for (const [fid, f] of data.facts) {
        if (!factsByEvent.has(f.eventId)) factsByEvent.set(f.eventId, []);
        factsByEvent.get(f.eventId).push([fid, f]);
    }

    return JSON.stringify({
        factSeq: data.factSeq ?? 0,
        ...(data.archivedNpcs?.length && { archivedNpcs: data.archivedNpcs }),
        npcs: data.npcs.map(([id, v]) => {
            const hasAbilities = Boolean(v?.abilities?.length);
            const hasAliases = Boolean(v?.aliases?.length);
            if (!hasAbilities && !hasAliases) return id;
            return {
                name: id,
                ...(hasAliases && { aliases: v.aliases }),
                ...(hasAbilities && { abilities: v.abilities })
            };
        }),
        events: data.events.map(([, ev]) => ({
            id: ev.id,
            messageId: ev.messageId,
            timestamp: ev.timestamp,
            ...(ev.worldbookSeed && { worldbookSeed: ev.worldbookSeed }),
            ...(ev.shujukuBaseline && { shujukuBaseline: true }),
            ...(ev.shujukuImport !== undefined && { shujukuImport: ev.shujukuImport }),
            ...(ev.acuAiKey && { acuAiKey: ev.acuAiKey }),
            ...(ev.baibaiImport !== undefined && { baibaiImport: ev.baibaiImport }),
            ...(typeof ev.protagonistPresent === 'boolean' && { protagonistPresent: ev.protagonistPresent }),
            ...(ev.narratorBackground && { narratorBackground: true }),
            ...(Array.isArray(ev.coveredPairFloors) && ev.coveredPairFloors.length > 0 && { coveredPairFloors: ev.coveredPairFloors }),
            ...(Number.isInteger(ev.orderIndex) && { orderIndex: ev.orderIndex }),
            location: ev.location,
            participants: ev.participants,
            summary: ev.summary,
            ...(ev.floorStamp != null && { floorStamp: ev.floorStamp }),
            ...(Array.isArray(ev.userMsgPresent) && { userMsgPresent: ev.userMsgPresent }),
            ...(Array.isArray(ev.earlierParticipants) && ev.earlierParticipants.length > 0 && { earlierParticipants: ev.earlierParticipants }),
            ...(ev.backfill && { backfill: ev.backfill }),
            ...(ev.statusDelta && typeof ev.statusDelta === 'object' && Object.keys(ev.statusDelta).length > 0 && { statusDelta: ev.statusDelta }),
            ...(Array.isArray(ev.relationDelta) && ev.relationDelta.length > 0 && { relationDelta: ev.relationDelta }),
            facts: (factsByEvent.get(ev.id) || []).map(([, f]) => ({
                id: f.id,
                ...(f.shortId && { shortId: f.shortId }),
                content: f.content,
                entities: f.entities,
                keywords: f.keywords,
                isSecret: f.isSecret,
                ...(f.isCore && { isCore: true }),
                ...(f.narratorBackground && { narratorBackground: true }),
                ...(typeof f.protagonistKnown === 'boolean' && { protagonistKnown: f.protagonistKnown }),
                ...(f.protagonistKnownSource && { protagonistKnownSource: f.protagonistKnownSource }),
                ...(f.anchor && { anchor: f.anchor }),
                ...(f.supersedesFactId && { supersedesFactId: f.supersedesFactId }),
                ...(f.subtle && { subtle: true }),
                ...(f.inferenceTarget && { inferenceTarget: true }),
                ...(f.requiresAbilities?.length && { requiresAbilities: f.requiresAbilities }),
                ...(f.isEpisode && { isEpisode: true }),
                ...(Array.isArray(f.childFactIds) && f.childFactIds.length && { childFactIds: f.childFactIds }),
                ...(Array.isArray(f.floorRange) && f.floorRange.length >= 2 && { floorRange: f.floorRange }),
                ...(f.timeRangeLabel && { timeRangeLabel: f.timeRangeLabel }),
                ...(f.consolidatedInto && { consolidatedInto: f.consolidatedInto }),
                ...(Number.isInteger(f.createdAtMsgId) && { createdAtMsgId: f.createdAtMsgId }),
                ...(includeEmbeddings && f.embedding && {
                    embedding: f.embedding,
                    embeddingSpace: f.embeddingSpace || null
                })
            })),
            grants: data.knowledgeEdges.flatMap(([npcId, edges]) =>
                edges
                    .filter(([, e]) => (factsByEvent.get(ev.id) || []).some(([fid]) => fid === e.factId))
                    .map(([, e]) => ({
                        npcId,
                        factId: e.factId,
                        sourceType: e.sourceType,
                        sourceNpc: e.sourceNpc,
                        learnedAtMsg: e.learnedAtMsg,
                        confidence: e.confidence,
                        distortedContent: e.distortedContent,
                        ...(e.noticedCue && { noticedCue: e.noticedCue }),
                        ...(e.basisFactIds && { basisFactIds: e.basisFactIds }),
                        ...(e.conflictRumor && { conflictRumor: e.conflictRumor })
                    }))
            )
        })),
        ...(data.timeAnchor ? { timeAnchor: data.timeAnchor } : {}),
        ...(Array.isArray(data.messagePresence) && data.messagePresence.length > 0 ? { messagePresence: data.messagePresence } : {}),
        ...(data.coveredFloors?.length && { coveredFloors: data.coveredFloors }),
        ...(data.statusOverrides?.length && { statusOverrides: data.statusOverrides }),
        ...(data.relationOverrides?.length && {
            relationOverrides: data.relationOverrides
                .map(entry => {
                    const ov = Array.isArray(entry) ? entry[1] : entry;
                    if (!ov || typeof ov !== 'object') return null;
                    return {
                        from: ov.from,
                        to: ov.to,
                        label: ov.label ?? '',
                        deleted: Boolean(ov.deleted),
                        floor: Number.isFinite(Number(ov.floor)) ? Math.max(0, Math.floor(Number(ov.floor))) : 0
                    };
                })
                .filter(Boolean)
        })
    }, null, 2);
}

const WINDOWS_RESERVED_FILENAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function sanitizeFilenameSegment(str, maxLen = 40) {
    let s = String(str ?? '').trim();
    if (!s) return '';
    s = s.replace(/[\\/:*?"<>|\x00-\x1f\s]+/g, '_');
    s = s.replace(/_+/g, '_').replace(/^[._]+|[._]+$/g, '');
    if (!s) return '';
    if (WINDOWS_RESERVED_FILENAME_RE.test(s)) {
        s = `_${s}`;
    }
    if (Number.isInteger(maxLen) && maxLen > 0 && s.length > maxLen) {
        s = s.slice(0, maxLen).replace(/[._]+$/g, '');
        if (WINDOWS_RESERVED_FILENAME_RE.test(s)) {
            s = `_${s}`.slice(0, maxLen);
        }
    }
    return s;
}

function formatLocalExportTimestamp(now = new Date()) {
    const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export function buildExportFilename({ chatId = '', characterName = '', groupName = '', isGroup = false, now = new Date() } = {}) {
    const rawEntity = isGroup ? (String(groupName ?? '').trim() || '群聊') : String(characterName ?? '').trim();
    const entitySeg = sanitizeFilenameSegment(rawEntity, 28);

    let rawChat = String(chatId ?? '').trim();
    if (entitySeg && rawChat) {
        for (const prefix of [rawEntity, entitySeg]) {
            if (prefix && rawChat.startsWith(prefix)) {
                const rest = rawChat.slice(prefix.length);
                if (!rest || /^[-_\s]/.test(rest)) {
                    rawChat = rest.replace(/^[-_\s]+/, '');
                    break;
                }
            }
        }
    }
    const rawChatSeg = sanitizeFilenameSegment(rawChat.replace(/@+/g, '_'), 40);
    const ts = formatLocalExportTimestamp(now);

    if (!entitySeg && !rawChatSeg) {
        return `哈罗记忆库_备份_${ts}.json`;
    }
    const chatSeg = rawChatSeg || ts;
    if (entitySeg) {
        return `哈罗记忆库_${entitySeg}_${chatSeg}.json`;
    }
    return `哈罗记忆库_${chatSeg}.json`;
}

