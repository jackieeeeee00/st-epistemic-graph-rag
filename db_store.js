const DB_NAME = 'ST_EpistemicGraphRAG_DB';
const DB_VERSION = 1;
const STORE_NAME = 'chat_graphs';

export class GraphStorage {
    constructor() {
        this.db = null;
        this.memoryFallback = new Map();
    }

    async init() {
        if (this.db) return this.db;
        if (typeof indexedDB === 'undefined') {
            return null;
        }
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'chatId' });
                }
            };
            req.onsuccess = (e) => {
                this.db = e.target.result;
                resolve(this.db);
            };
            req.onerror = (e) => reject(e.target.error);
        });
    }

    async saveGraph(chatId, serializedData) {
        if (!chatId) return false;
        const db = await this.init();
        if (!db) {
            this.memoryFallback.set(chatId, { chatId, updatedAt: Date.now(), ...serializedData });
            return true;
        }
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put({
                chatId,
                updatedAt: Date.now(),
                ...serializedData
            });
            tx.oncomplete = () => resolve(true);
            tx.onerror = (e) => reject(e.target.error);
        });
    }

    async loadGraph(chatId) {
        if (!chatId) return null;
        const db = await this.init();
        if (!db) {
            return this.memoryFallback.get(chatId) || null;
        }
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).get(chatId);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = (e) => reject(e.target.error);
        });
    }

    async saveGraphWithUid(chatId, uid, graphData) {
        if (!chatId || !uid) return false;
        const prevRec = await this.loadGraph('uid:' + uid);
        let staleAliasKey = null;
        if (prevRec?.ownerChatId && prevRec.ownerChatId !== chatId) {
            const oldAlias = await this.loadGraph('alias:' + prevRec.ownerChatId);
            if (oldAlias?.targetUid === uid) {
                staleAliasKey = 'alias:' + prevRec.ownerChatId;
            }
        }
        const now = Date.now();
        const uidRec = { chatId: 'uid:' + uid, ownerChatId: chatId, updatedAt: now, graph: graphData };
        const aliasRec = { chatId: 'alias:' + chatId, targetUid: uid, updatedAt: now };
        const db = await this.init();
        if (!db) {
            if (staleAliasKey) this.memoryFallback.delete(staleAliasKey);
            this.memoryFallback.set(uidRec.chatId, uidRec);
            this.memoryFallback.set(aliasRec.chatId, aliasRec);
            return true;
        }
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            if (staleAliasKey) store.delete(staleAliasKey);
            store.put(uidRec);
            store.put(aliasRec);
            tx.oncomplete = () => resolve(true);
            tx.onerror = (e) => reject(e.target.error);
        });
    }

    async loadGraphByMeta(chatId, { uid = null, mainChatId = null } = {}) {
        if (!chatId) return null;

        if (uid) {
            const rec = await this.loadGraph('uid:' + uid);
            if (rec?.graph) {
                if (mainChatId && rec.ownerChatId && rec.ownerChatId !== chatId) {
                    return {
                        graph: rec.graph,
                        uid: null,
                        branchedFromUid: uid,
                        needsBranchClone: true
                    };
                }
                return {
                    graph: rec.graph,
                    uid,
                    renamedFrom: rec.ownerChatId && rec.ownerChatId !== chatId ? rec.ownerChatId : null
                };
            }
        }

        if (mainChatId) {
            let parentGraph = null;
            const parentAlias = await this.loadGraph('alias:' + mainChatId);
            if (uid) {
                if (parentAlias?.targetUid === uid) {
                    const parentUidRec = await this.loadGraph('uid:' + parentAlias.targetUid);
                    parentGraph = parentUidRec?.graph || null;
                }
            } else {
                if (parentAlias?.targetUid) {
                    const parentUidRec = await this.loadGraph('uid:' + parentAlias.targetUid);
                    parentGraph = parentUidRec?.graph || null;
                }
                if (!parentGraph) {
                    const parentLegacy = await this.loadGraph(mainChatId);
                    if (parentLegacy) {
                        parentGraph = parentLegacy.graph ?? parentLegacy;
                    }
                }
            }
            if (parentGraph) {
                return {
                    graph: parentGraph,
                    uid: null,
                    branchedFromChatId: mainChatId,
                    needsBranchClone: true
                };
            }
        }

        const aliasRec = await this.loadGraph('alias:' + chatId);
        if (aliasRec?.targetUid) {
            const uidMismatch = Boolean(uid && aliasRec.targetUid !== uid);
            if (!uidMismatch) {
                const uidRec = await this.loadGraph('uid:' + aliasRec.targetUid);
                const staleRenamedAlias = Boolean(!uid && uidRec?.ownerChatId && uidRec.ownerChatId !== chatId);
                if (uidRec?.graph && !staleRenamedAlias) {
                    return {
                        graph: uidRec.graph,
                        uid: aliasRec.targetUid,
                        renamedFrom: uidRec.ownerChatId && uidRec.ownerChatId !== chatId ? uidRec.ownerChatId : null
                    };
                }
            }
        }

        const legacyRec = await this.loadGraph(chatId);
        if (legacyRec) {
            const legacyGraph = legacyRec.graph ?? legacyRec;
            const legacyUid = legacyRec.uid || legacyGraph?._syncMeta?.uid || null;
            const uidMismatch = Boolean(uid && legacyUid && legacyUid !== uid);
            if (!uidMismatch) {
                return {
                    graph: legacyGraph,
                    uid: null,
                    legacyKey: true
                };
            }
        }

        return null;
    }

    async deleteGraph(chatId) {
        if (!chatId) return false;
        const db = await this.init();
        if (!db) {
            const aliasRec = this.memoryFallback.get('alias:' + chatId);
            if (aliasRec?.targetUid) {
                const uidRec = this.memoryFallback.get('uid:' + aliasRec.targetUid);
                if (uidRec?.ownerChatId === chatId) {
                    this.memoryFallback.delete('uid:' + aliasRec.targetUid);
                }
            }
            const delAlias = this.memoryFallback.delete('alias:' + chatId);
            const delBare = this.memoryFallback.delete(chatId);
            return delAlias || delBare;
        }
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const aliasKey = 'alias:' + chatId;
            const aliasReq = store.get(aliasKey);
            aliasReq.onsuccess = () => {
                const aliasRec = aliasReq.result;
                if (aliasRec?.targetUid) {
                    const uidKey = 'uid:' + aliasRec.targetUid;
                    const uidReq = store.get(uidKey);
                    uidReq.onsuccess = () => {
                        if (uidReq.result?.ownerChatId === chatId) {
                            store.delete(uidKey);
                        }
                    };
                }
                store.delete(aliasKey);
                store.delete(chatId);
            };
            tx.oncomplete = () => resolve(true);
            tx.onerror = (e) => reject(e.target.error);
        });
    }
}
