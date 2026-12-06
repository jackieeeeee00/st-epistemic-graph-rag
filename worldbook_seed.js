// Chat summaries and globally enabled books are not character bindings.
export async function listWorldbookSeedEntries(ctx, charLore) {
    const character = ctx?.characters?.[ctx.characterId];
    if (!character) return [];
    const primary = character.data?.extensions?.world;
    if (charLore === undefined) {
        const host = await import('/scripts/world-info.js');
        charLore = host.world_info?.charLore;
    }
    const cardKey = character.avatar?.replace(/\.[^/.]+$/, '');
    const extraBooks = cardKey && Array.isArray(charLore)
        ? charLore.find(binding => binding.name === cardKey)?.extraBooks : [];
    const books = new Set([primary, ...(Array.isArray(extraBooks) ? extraBooks : [])]
        .filter(name => typeof name === 'string' && name.trim()));
    const result = [];
    for (const name of books) {
        const book = await ctx.loadWorldInfo(name);
        if (!book) throw new Error(`无法读取角色绑定世界书「${name}」`);
        for (const [key, entry] of Object.entries(book.entries || {})) {
            if (!entry || entry.disable || typeof entry.content !== 'string' || !entry.content.trim()) continue;
            const uid = String(entry.uid ?? key);
            result.push({
                book: name, uid, title: entry.comment?.trim() || `条目 ${uid}`,
                content: entry.content,
            });
        }
    }
    return result;
}

export function previewWorldbookSeed(entry, { excerpt, storyTime, knowers, subject = '', kind } = {}) {
    if (kind !== 'fact') throw new Error('请确认摘选是开局时已经成立的事实；触发条件和未来事件请保留在世界书中。');
    if (!entry?.book || entry.uid == null || typeof entry.content !== 'string') throw new Error('请选择角色世界书条目。');
    const content = String(excerpt ?? entry.content).trim();
    if (!content || !entry.content.includes(content)) throw new Error('请选择条目中的连续原文作为摘选。');
    if (typeof storyTime !== 'string' || !storyTime.trim()) throw new Error('请填写这条设定适用的剧情时间。');
    if (!Array.isArray(knowers) || knowers.some(id => typeof id !== 'string' || !id.trim())) {
        throw new Error('请明确选择知情者，或留空作为仅作者可见的背景。');
    }
    return {
        book: entry.book, uid: String(entry.uid), title: entry.title, content,
        subject: String(subject || '').trim(), storyTime: storyTime.trim(), kind,
        knowers: [...new Set(knowers.map(id => id.trim()))],
    };
}

export async function importWorldbookSeed(graph, preview) {
    const seed = previewWorldbookSeed(preview, { ...preview, excerpt: preview.content });
    const eventId = 'worldbook:' + JSON.stringify([seed.book, seed.uid]);
    const factId = eventId + ':initial';
    // One confirmed import per source entry, even if the worldbook was edited later.
    if (graph.events.has(eventId)) return { imported: false, eventId, factId };
    const subject = seed.subject ? graph.resolveNpcId(seed.subject) : '';
    const knowers = [...new Set(seed.knowers.map(id => graph.resolveNpcId(id)))];
    for (const npcId of new Set([subject, ...knowers].filter(Boolean))) {
        if (!graph.npcs.has(npcId) || graph.isNpcArchived(npcId)) {
            throw new Error(`请先登记或恢复角色「${npcId}」。`);
        }
    }
    // The prologue predates every editable/swipable chat floor, including floor zero.
    const messageId = -1;
    await graph.ingestEvent({
        event: {
            id: eventId, messageId, timestamp: seed.storyTime,
            worldbookSeed: { book: seed.book, uid: seed.uid, title: seed.title, knowers, subject },
        },
        facts: [{ id: factId, content: seed.content, entities: subject ? [subject] : [],
            isSecret: true }],
        epistemicGrants: knowers.map(npcId => ({ npcId, factId, sourceType: 'WORLD_BOOK' })),
    }, { skipEmbedding: true });
    return { imported: true, eventId, factId };
}
