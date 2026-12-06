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
                location: ev.location || '',
                participants,
                summary: ev.summary || '',
                ...(ev.floorStamp !== undefined && { floorStamp: ev.floorStamp }),
                ...(Array.isArray(ev.userMsgPresent) && { userMsgPresent: [...ev.userMsgPresent] }),
                ...(ev.backfill && { backfill: ev.backfill })
            },
            facts: cleanFacts
        });

        factCount += cleanFacts.length;
        grantsToApply.push(...validGrants.map(g => ({ learnedAtMsg: Number(ev.messageId ?? 0), ...g })));
    }

    const refused = targetGraph.applyGrants(grantsToApply);
    if (Array.isArray(payload.archivedNpcs)) {
        for (const id of payload.archivedNpcs) {
            if (typeof id === 'string' && targetGraph.npcs.has(id)) targetGraph.archiveNpc(id);
        }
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
        edges: grantsToApply.length - refused.length,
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
            location: ev.location,
            participants: ev.participants,
            summary: ev.summary,
            ...(ev.floorStamp != null && { floorStamp: ev.floorStamp }),
            ...(Array.isArray(ev.userMsgPresent) && { userMsgPresent: ev.userMsgPresent }),
            ...(ev.backfill && { backfill: ev.backfill }),
            facts: (factsByEvent.get(ev.id) || []).map(([, f]) => ({
                id: f.id,
                ...(f.shortId && { shortId: f.shortId }),
                content: f.content,
                entities: f.entities,
                keywords: f.keywords,
                isSecret: f.isSecret,
                ...(f.anchor && { anchor: f.anchor }),
                ...(f.supersedesFactId && { supersedesFactId: f.supersedesFactId }),
                ...(f.subtle && { subtle: true }),
                ...(f.inferenceTarget && { inferenceTarget: true }),
                ...(f.requiresAbilities?.length && { requiresAbilities: f.requiresAbilities }),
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
        ...(data.coveredFloors?.length && { coveredFloors: data.coveredFloors })
    }, null, 2);
}
