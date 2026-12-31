export const BACKEND_BACKUP_KEY = 'epistemic_graph_backup_v1';
export const BACKEND_BACKUP_SCHEMA = 1;
export const BACKEND_BACKUP_MAX_BYTES = 4 * 1024 * 1024;

export function utf8ByteLength(text) {
    const str = String(text ?? '');
    return typeof TextEncoder !== 'undefined'
        ? new TextEncoder().encode(str).length
        : str.length;
}

function stripFactEmbeddings(fact) {
    if (!fact || typeof fact !== 'object') return fact;
    const { embedding, embeddingSpace, _termsCache, ...rest } = fact;
    return rest;
}

function stripEdgeEmbeddings(edge) {
    if (!edge || typeof edge !== 'object') return edge;
    const { distortedEmbedding, distortedEmbeddingSpace, _termsCache, ...rest } = edge;
    return rest;
}

function cloneEventForBackup(ev) {
    if (!ev || typeof ev !== 'object') return ev;
    return {
        ...ev,
        ...(Array.isArray(ev.participants) ? { participants: [...ev.participants] } : {}),
        ...(Array.isArray(ev.userMsgPresent) ? { userMsgPresent: [...ev.userMsgPresent] } : {}),
        ...(Array.isArray(ev.earlierParticipants) ? { earlierParticipants: [...ev.earlierParticipants] } : {}),
        ...(ev.statusDelta && typeof ev.statusDelta === 'object'
            ? {
                statusDelta: Object.fromEntries(
                    Object.entries(ev.statusDelta).map(([npcId, fields]) => [
                        npcId,
                        fields && typeof fields === 'object' ? { ...fields } : fields
                    ])
                )
            }
            : {}),
        ...(Array.isArray(ev.relationDelta)
            ? { relationDelta: ev.relationDelta.map(r => (r && typeof r === 'object' ? { ...r } : r)) }
            : {})
    };
}

function cloneStatusOverridesForBackup(rawOverrides) {
    if (Array.isArray(rawOverrides)) {
        return rawOverrides.map(([npcId, fieldMap]) => [
            npcId,
            fieldMap && typeof fieldMap === 'object'
                ? Object.fromEntries(
                    Object.entries(fieldMap).map(([f, ov]) => [f, ov && typeof ov === 'object' ? { ...ov } : ov])
                )
                : fieldMap
        ]);
    }
    if (rawOverrides && typeof rawOverrides === 'object') {
        return Object.fromEntries(
            Object.entries(rawOverrides).map(([npcId, fieldMap]) => [
                npcId,
                fieldMap && typeof fieldMap === 'object'
                    ? Object.fromEntries(
                        Object.entries(fieldMap).map(([f, ov]) => [f, ov && typeof ov === 'object' ? { ...ov } : ov])
                    )
                    : fieldMap
            ])
        );
    }
    return null;
}

function cloneRelationOverridesForBackup(rawOverrides) {
    if (Array.isArray(rawOverrides)) {
        return rawOverrides.map(([key, ov]) => [
            key,
            ov && typeof ov === 'object' ? { ...ov } : ov
        ]);
    }
    if (rawOverrides && typeof rawOverrides === 'object') {
        return Object.fromEntries(
            Object.entries(rawOverrides).map(([key, ov]) => [
                key,
                ov && typeof ov === 'object' ? { ...ov } : ov
            ])
        );
    }
    return null;
}

/**
 * 深拷贝序列化图谱并剥离全部向量字段，生成轻量纯 JSON 安全对象。
 * @param {object} serialized
 * @returns {object}
 */
export function stripEmbeddingsFromSerialized(serialized) {
    if (!serialized || typeof serialized !== 'object') return {};
    const clonedOverrides = cloneStatusOverridesForBackup(serialized.statusOverrides);
    const hasOverrides = Array.isArray(clonedOverrides)
        ? clonedOverrides.length > 0
        : Boolean(clonedOverrides && Object.keys(clonedOverrides).length > 0);
    const clonedRelOverrides = cloneRelationOverridesForBackup(serialized.relationOverrides);
    const hasRelOverrides = Array.isArray(clonedRelOverrides)
        ? clonedRelOverrides.length > 0
        : Boolean(clonedRelOverrides && Object.keys(clonedRelOverrides).length > 0);
    const out = {
        factSeq: Number.isFinite(serialized.factSeq) ? serialized.factSeq : 0,
        ...(Array.isArray(serialized.archivedNpcs) ? { archivedNpcs: [...serialized.archivedNpcs] } : {}),
        npcs: Array.isArray(serialized.npcs) ? serialized.npcs.map(([k, v]) => [k, v ? { ...v } : v]) : [],
        entities: Array.isArray(serialized.entities) ? serialized.entities.map(([k, arr]) => [k, Array.isArray(arr) ? [...arr] : []]) : [],
        events: Array.isArray(serialized.events) ? serialized.events.map(([k, v]) => [k, cloneEventForBackup(v)]) : [],
        facts: Array.isArray(serialized.facts) ? serialized.facts.map(([k, v]) => [k, stripFactEmbeddings(v)]) : [],
        knowledgeEdges: Array.isArray(serialized.knowledgeEdges)
            ? serialized.knowledgeEdges.map(([npcId, edgeList]) => [
                npcId,
                Array.isArray(edgeList) ? edgeList.map(([fid, e]) => [fid, stripEdgeEmbeddings(e)]) : []
            ])
            : [],
        messagePresence: Array.isArray(serialized.messagePresence)
            ? serialized.messagePresence.map(([msgId, arr]) => [msgId, Array.isArray(arr) ? [...arr] : []])
            : [],
        coveredFloors: Array.isArray(serialized.coveredFloors) ? serialized.coveredFloors.map(([k, v]) => [k, v]) : [],
        ...(serialized.timeAnchor && typeof serialized.timeAnchor === 'object' ? { timeAnchor: { ...serialized.timeAnchor } } : {}),
        ...(hasOverrides ? { statusOverrides: clonedOverrides } : {}),
        ...(hasRelOverrides ? { relationOverrides: clonedRelOverrides } : {}),
        swipeBranches: Array.isArray(serialized.swipeBranches)
            ? serialized.swipeBranches.map(([floor, branches]) => [
                floor,
                Array.isArray(branches)
                    ? branches.map(([swipeId, snap]) => [
                        swipeId,
                        snap && typeof snap === 'object'
                            ? {
                                ...snap,
                                events: Array.isArray(snap.events) ? snap.events.map(([k, v]) => [k, cloneEventForBackup(v)]) : [],
                                facts: Array.isArray(snap.facts) ? snap.facts.map(([fid, f]) => [fid, stripFactEmbeddings(f)]) : [],
                                edges: Array.isArray(snap.edges) ? snap.edges.map(([nid, fid, e]) => [nid, fid, stripEdgeEmbeddings(e)]) : [],
                                presence: Array.isArray(snap.presence) ? [...snap.presence] : (snap.presence ?? null),
                                ...(Array.isArray(snap.coveredPairs) ? { coveredPairs: snap.coveredPairs.map(pair => [...pair]) } : {})
                            }
                            : snap
                    ])
                    : []
            ])
            : []
    };
    return out;
}

/**
 * 打包用于写入酒馆 chatMetadata 的轻量备份信封，并校验体积上限。
 */
export function buildBackendBackupEnvelope(
    serialized,
    { uid = '', ownerChatId = '', revision = 1, updatedAt = Date.now(), maxBytes = BACKEND_BACKUP_MAX_BYTES } = {}
) {
    const envelope = {
        schema: BACKEND_BACKUP_SCHEMA,
        uid: String(uid || ''),
        ...(ownerChatId ? { ownerChatId: String(ownerChatId) } : {}),
        revision: Number.isFinite(Number(revision)) ? Number(revision) : 1,
        updatedAt: Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : Date.now(),
        graph: stripEmbeddingsFromSerialized(serialized)
    };
    const bytes = utf8ByteLength(JSON.stringify(envelope));
    if (bytes > maxBytes) {
        return { ok: false, reason: 'too_large', bytes, maxBytes };
    }
    return { ok: true, envelope, bytes };
}

function cloneVector(vec) {
    if (!vec) return null;
    if (vec instanceof Float32Array) return new Float32Array(vec);
    if (Array.isArray(vec) && vec.length) return new Float32Array(vec);
    return null;
}

/**
 * 从本地 IndexedDB 序列化数据中无损回挂向量到目标图谱副本（严格校验 id + 内容一致）。
 */
export function reattachLocalEmbeddings(targetSerialized, localSerialized) {
    if (!targetSerialized || typeof targetSerialized !== 'object') return targetSerialized;
    const base = {
        ...targetSerialized,
        facts: Array.isArray(targetSerialized.facts) ? targetSerialized.facts.map(([k, v]) => [k, v ? { ...v } : v]) : [],
        knowledgeEdges: Array.isArray(targetSerialized.knowledgeEdges)
            ? targetSerialized.knowledgeEdges.map(([npcId, list]) => [
                npcId,
                Array.isArray(list) ? list.map(([fid, e]) => [fid, e ? { ...e } : e]) : []
            ])
            : []
    };
    if (!localSerialized || typeof localSerialized !== 'object') return base;

    const localFacts = new Map();
    if (Array.isArray(localSerialized.facts)) {
        for (const [fid, fact] of localSerialized.facts) {
            if (!fact || typeof fact !== 'object') continue;
            const vec = cloneVector(fact.embedding);
            if (vec) {
                localFacts.set(fid, {
                    content: fact.content,
                    embedding: vec,
                    embeddingSpace: fact.embeddingSpace ?? null
                });
            }
        }
    }

    const localEdges = new Map();
    if (Array.isArray(localSerialized.knowledgeEdges)) {
        for (const [npcId, edgeList] of localSerialized.knowledgeEdges) {
            if (!Array.isArray(edgeList)) continue;
            for (const [fid, edge] of edgeList) {
                if (!edge || typeof edge !== 'object') continue;
                const vec = cloneVector(edge.distortedEmbedding);
                if (vec && edge.distortedContent) {
                    localEdges.set(`${npcId}\u0000${fid}`, {
                        distortedContent: edge.distortedContent,
                        distortedEmbedding: vec,
                        distortedEmbeddingSpace: edge.distortedEmbeddingSpace ?? null
                    });
                }
            }
        }
    }

    for (const [, fact] of base.facts) {
        if (!fact || fact.embedding) continue;
        const cached = localFacts.get(fact.id);
        if (cached && cached.content === fact.content) {
            fact.embedding = new Float32Array(cached.embedding);
            if (cached.embeddingSpace !== undefined) fact.embeddingSpace = cached.embeddingSpace;
        }
    }

    for (const [npcId, edgeList] of base.knowledgeEdges) {
        if (!Array.isArray(edgeList)) continue;
        for (const [fid, edge] of edgeList) {
            if (!edge || edge.distortedEmbedding || !edge.distortedContent) continue;
            const cached = localEdges.get(`${npcId}\u0000${fid}`);
            if (cached && cached.distortedContent === edge.distortedContent) {
                edge.distortedEmbedding = new Float32Array(cached.distortedEmbedding);
                if (cached.distortedEmbeddingSpace !== undefined) {
                    edge.distortedEmbeddingSpace = cached.distortedEmbeddingSpace;
                }
            }
        }
    }

    return base;
}

/**
 * 从本地 IndexedDB 记录（或 loadGraphByMeta 结果）提取 _syncMeta 与图谱本体。
 */
export function extractLocalSyncMeta(localRecord) {
    if (!localRecord || typeof localRecord !== 'object') {
        return { data: null, uid: '', revision: 0, updatedAt: 0 };
    }
    const data = localRecord.graph && typeof localRecord.graph === 'object' ? localRecord.graph : localRecord;
    const hasGraphBody = Boolean(
        data && typeof data === 'object' && (
            Array.isArray(data.facts) ||
            Array.isArray(data.events) ||
            Array.isArray(data.npcs) ||
            data._syncMeta
        )
    );
    if (!hasGraphBody) {
        return { data: null, uid: '', revision: 0, updatedAt: 0 };
    }
    const meta = data._syncMeta || localRecord._syncMeta || {};
    const uid = String(meta.uid || localRecord.uid || '');
    const revision = Number.isFinite(Number(meta.revision)) ? Number(meta.revision) : 0;
    const updatedAt = Number.isFinite(Number(meta.updatedAt))
        ? Number(meta.updatedAt)
        : (Number.isFinite(Number(localRecord.updatedAt)) ? Number(localRecord.updatedAt) : 0);
    return { data, uid, revision, updatedAt };
}

function isValidBackendEnvelope(envelope) {
    return Boolean(
        envelope &&
        typeof envelope === 'object' &&
        envelope.schema === BACKEND_BACKUP_SCHEMA &&
        envelope.graph &&
        typeof envelope.graph === 'object'
    );
}

/**
 * 仲裁本地 IndexedDB 与酒馆后端 chatMetadata 快照，返回最优图谱与双向同步方向。
 */
export function resolveBestGraphSnapshot(localRecord, backendEnvelope) {
    const local = extractLocalSyncMeta(localRecord);
    const hasLocal = Boolean(local.data);
    const hasBackend = isValidBackendEnvelope(backendEnvelope);

    if (!hasLocal && !hasBackend) {
        return {
            source: 'none',
            data: null,
            revision: 0,
            updatedAt: 0,
            needLocalSave: false,
            needBackendSave: false
        };
    }

    if (!hasLocal && hasBackend) {
        return {
            source: 'backend',
            data: backendEnvelope.graph,
            revision: Number(backendEnvelope.revision) || 1,
            updatedAt: Number(backendEnvelope.updatedAt) || 0,
            needLocalSave: true,
            needBackendSave: false
        };
    }

    if (hasLocal && !hasBackend) {
        return {
            source: 'local',
            data: local.data,
            revision: local.revision || 0,
            updatedAt: local.updatedAt || 0,
            needLocalSave: false,
            needBackendSave: true
        };
    }

    const backendUid = String(backendEnvelope.uid || backendEnvelope.graph?._syncMeta?.uid || '');
    const localUid = String(local.uid || '');
    const backendRev = Number(backendEnvelope.revision) || 0;
    const backendUpdated = Number(backendEnvelope.updatedAt) || 0;
    const localRev = local.revision || 0;
    const localUpdated = local.updatedAt || 0;

    const uidMismatch = Boolean(backendUid && localUid && backendUid !== localUid);
    const localIsBranchClone = Boolean(
        localRecord?.needsBranchClone === true &&
        backendUid &&
        backendEnvelope.ownerChatId
    );
    if (uidMismatch || localIsBranchClone) {
        return {
            source: 'backend',
            data: backendEnvelope.graph,
            revision: backendRev || 1,
            updatedAt: backendUpdated,
            needLocalSave: true,
            needBackendSave: false
        };
    }

    if (backendRev > localRev || (backendRev === localRev && backendUpdated > localUpdated)) {
        return {
            source: 'backend',
            data: reattachLocalEmbeddings(backendEnvelope.graph, local.data),
            revision: backendRev,
            updatedAt: backendUpdated,
            needLocalSave: true,
            needBackendSave: false
        };
    }

    if (localRev > backendRev || (localRev === backendRev && localUpdated > backendUpdated)) {
        return {
            source: 'local',
            data: local.data,
            revision: localRev,
            updatedAt: localUpdated,
            needLocalSave: false,
            needBackendSave: true
        };
    }

    return {
        source: 'local',
        data: local.data,
        revision: localRev,
        updatedAt: localUpdated,
        needLocalSave: false,
        needBackendSave: false
    };
}
