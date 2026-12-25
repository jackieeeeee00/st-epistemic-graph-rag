/**
 * Epistemic GraphRAG — 动态剧情与角色状态栏组件 (status_bar.js)
 * 挂载于 SillyTavern #sheld 容器内（#sheldheader 之后、#chat 之前）：
 * - 折叠态：单行紧凑胶囊条（flex: 0 0 auto，高度 32~36px，不挤占聊天区）
 * - 展开态：绝对定位悬浮抽屉（position: absolute; top: 100%，绝不撑高文档流挤压 #chat）
 */

export const STATUS_BAR_FIELDS = [
    { key: 'location', label: '地点', placeholder: '单独位置（留空继承场景地点）', maxLength: 60 },
    { key: 'state', label: '状态', placeholder: '当前动作或状态…', maxLength: 60 },
    { key: 'mood', label: '情绪', placeholder: '当前情绪或态度…', maxLength: 60 },
    { key: 'outfit', label: '衣着', placeholder: '当前穿着打扮…', maxLength: 60 },
    { key: 'goal', label: '目标', placeholder: '当前意图或目标…', maxLength: 60 },
    { key: 'items', label: '持有物品', placeholder: '如：青铜钥匙、旧信封', maxLength: 120 },
    { key: 'personality', label: '人物性格', placeholder: '如：冷静克制、嘴硬心软', maxLength: 120 }
];

const VALID_TABS = new Set(['npcs', 'relations', 'runtime']);

/**
 * 严格转义 HTML 特殊字符（& < > " '）防止 XSS 注入
 */
export function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeUiState(uiState = {}) {
    const rawTab = typeof uiState?.activeTab === 'string' ? uiState.activeTab.trim() : 'npcs';
    const activeTab = VALID_TABS.has(rawTab) ? rawTab : 'npcs';
    const showAllNpcs = Boolean(
        uiState?.showAllNpcs ??
        (uiState?.npcScope === 'all' || uiState?.npcFilter === 'all') ??
        (uiState?.onlyPresent !== undefined ? !uiState.onlyPresent : false)
    );
    const editingNpcId = typeof uiState?.editingNpcId === 'string' && uiState.editingNpcId.trim()
        ? uiState.editingNpcId.trim()
        : null;
    const rawExpandedCores = uiState?.expandedCoreIds;
    const expandedCoreIds = new Set();
    if (rawExpandedCores instanceof Set || Array.isArray(rawExpandedCores)) {
        for (const key of rawExpandedCores) {
            if (typeof key === 'string' && key.trim()) expandedCoreIds.add(key.trim());
        }
    }
    return {
        expanded: Boolean(uiState?.expanded),
        activeTab,
        showAllNpcs,
        editingNpcId,
        expandedCoreIds
    };
}

function extractNormalizedViewModel(viewModel = {}) {
    const vm = viewModel && typeof viewModel === 'object' ? viewModel : {};
    const snap = vm.snapshot && typeof vm.snapshot === 'object' ? vm.snapshot : vm;
    const runtime = vm.runtime && typeof vm.runtime === 'object' ? vm.runtime : vm;

    const storyTime = typeof (vm.storyTime ?? snap.storyTime) === 'string'
        ? (vm.storyTime ?? snap.storyTime).trim()
        : '';
    const location = typeof (vm.location ?? snap.location) === 'string'
        ? (vm.location ?? snap.location).trim()
        : '';
    const npcs = Array.isArray(vm.npcs)
        ? vm.npcs
        : (Array.isArray(snap.npcs) ? snap.npcs : []);
    const presentNpcIds = Array.isArray(vm.presentNpcIds)
        ? vm.presentNpcIds
        : (Array.isArray(snap.presentNpcIds) ? snap.presentNpcIds : []);
    const relations = Array.isArray(vm.relations)
        ? vm.relations
        : (Array.isArray(snap.relations) ? snap.relations : []);
    const coreFacts = Array.isArray(vm.coreFacts)
        ? vm.coreFacts
        : (Array.isArray(snap.coreFacts) ? snap.coreFacts : []);
    const rawProtagonist = vm.protagonist ?? snap.protagonist ?? null;
    const protagonist = rawProtagonist && typeof rawProtagonist === 'object' ? rawProtagonist : null;
    const remoteCallbackNpc = typeof vm.remoteCallbackNpc === 'string'
        ? vm.remoteCallbackNpc.trim()
        : '';

    const followLabel = typeof (vm.followLabel ?? runtime.followLabel) === 'string' && (vm.followLabel ?? runtime.followLabel).trim()
        ? (vm.followLabel ?? runtime.followLabel).trim()
        : '自动跟随';
    const npcCount = Number.isFinite(Number(vm.npcCount ?? runtime.npcCount))
        ? Number(vm.npcCount ?? runtime.npcCount)
        : npcs.length;
    const factCount = Number.isFinite(Number(vm.factCount ?? runtime.factCount))
        ? Number(vm.factCount ?? runtime.factCount)
        : 0;
    const coveredFloorCount = Number.isFinite(Number(vm.coveredFloorCount ?? runtime.coveredFloorCount))
        ? Number(vm.coveredFloorCount ?? runtime.coveredFloorCount)
        : 0;
    const pluginHiddenCount = Number.isFinite(Number(vm.pluginHiddenCount ?? runtime.pluginHiddenCount))
        ? Number(vm.pluginHiddenCount ?? runtime.pluginHiddenCount)
        : 0;
    const backendSyncLabel = typeof (vm.backendSyncLabel ?? runtime.backendSyncLabel ?? vm.backendSyncStatus) === 'string'
        && (vm.backendSyncLabel ?? runtime.backendSyncLabel ?? vm.backendSyncStatus).trim()
        ? (vm.backendSyncLabel ?? runtime.backendSyncLabel ?? vm.backendSyncStatus).trim()
        : '未同步';

    return {
        enabled: vm.enabled !== false,
        hasActiveChat: vm.hasActiveChat !== false,
        chatId: typeof vm.chatId === 'string' ? vm.chatId : '',
        storyTime,
        location,
        npcs,
        presentNpcIds,
        relations,
        coreFacts,
        protagonist,
        remoteCallbackNpc,
        followLabel,
        npcCount,
        factCount,
        coveredFloorCount,
        pluginHiddenCount,
        backendSyncLabel
    };
}

/**
 * 纯渲染函数：根据 viewModel 与 uiState 生成状态栏 HTML，便于 Node 单元测试直接断言结构与 XSS 转义
 */
export function renderStatusBarHtml(viewModel = {}, uiState = {}) {
    const vm = extractNormalizedViewModel(viewModel);
    const ui = normalizeUiState(uiState);

    const presentSet = new Set(vm.presentNpcIds);
    const hasExplicitPresence = vm.presentNpcIds.length > 0 || vm.npcs.some(n => typeof n?.isPresent === 'boolean');
    const isNpcPresent = (npc) => {
        if (!npc) return false;
        if (typeof npc.isPresent === 'boolean') return npc.isPresent;
        if (presentSet.size > 0) return presentSet.has(npc.id);
        return !hasExplicitPresence;
    };
    const isNpcRemote = (npc) => {
        if (!npc || !vm.remoteCallbackNpc) return false;
        return npc.id === vm.remoteCallbackNpc || npc.name === vm.remoteCallbackNpc;
    };

    const hasStoryActivity = Boolean(
        vm.storyTime ||
        vm.location ||
        vm.npcs.length > 0 ||
        vm.factCount > 0 ||
        vm.relations.length > 0 ||
        vm.coreFacts.length > 0
    );
    const showProtagonist = Boolean(
        vm.protagonist &&
        typeof vm.protagonist.name === 'string' &&
        vm.protagonist.name.trim() &&
        (hasStoryActivity || vm.protagonist.hasStatusData)
    );

    // 顶栏芯片：主角芯片（最前）+ 物理在场角色 + 远程通话/回拨对象（标 📞）
    const chipItems = [];
    const seenChipIds = new Set();
    for (const npc of vm.npcs) {
        if (!npc || !npc.id) continue;
        const present = isNpcPresent(npc);
        const remote = isNpcRemote(npc);
        if (!present && !remote) continue;
        seenChipIds.add(npc.id);
        chipItems.push({
            id: npc.id,
            name: npc.name || npc.id,
            isPresent: present,
            isRemote: remote
        });
    }
    if (vm.remoteCallbackNpc && !seenChipIds.has(vm.remoteCallbackNpc)) {
        const matched = vm.npcs.find(n => n && (n.id === vm.remoteCallbackNpc || n.name === vm.remoteCallbackNpc));
        const rId = matched?.id || vm.remoteCallbackNpc;
        if (!seenChipIds.has(rId)) {
            seenChipIds.add(rId);
            chipItems.push({
                id: rId,
                name: matched?.name || vm.remoteCallbackNpc,
                isPresent: false,
                isRemote: true
            });
        }
    }

    const protagonistChipHtml = showProtagonist
        ? `<button type="button" class="eg-sbar-chip eg-sbar-chip--protagonist" data-sbar-action="select-protagonist-chip" data-action="select-protagonist-chip" title="查看主角状态">🧑 ${escapeHtml(vm.protagonist.name)}</button>`
        : '';

    const npcChipsHtml = chipItems.map(chip => {
        const cls = [
            'eg-sbar-chip',
            chip.isPresent ? 'is-present' : '',
            chip.isRemote ? 'is-remote' : ''
        ].filter(Boolean).join(' ');
        const prefix = chip.isRemote ? '<span class="eg-sbar-chip-phone" aria-hidden="true">📞</span>' : '';
        return `<button type="button" class="${cls}" data-sbar-action="select-npc-chip" data-npc-id="${escapeHtml(chip.id)}" title="${escapeHtml(chip.name)}${chip.isRemote ? '（远程通话/回拨）' : '（在场）'}">${prefix}<span class="eg-sbar-chip-name">${escapeHtml(chip.name)}</span></button>`;
    }).join('');

    const chipsHtml = (protagonistChipHtml || npcChipsHtml)
        ? `${protagonistChipHtml}${npcChipsHtml}`
        : '<span class="eg-sbar-empty-hint">等待首轮剧情同步</span>';

    const displayTime = vm.storyTime || '时间未定';
    const displayLocation = vm.location || '地点未明';

    // Tab 1: 主角状态卡（独立置顶）+ 在场角色 / 全部角色
    let protagonistCardHtml = '';
    if (showProtagonist) {
        const p = vm.protagonist;
        const pId = String(p.id || p.name || '__USER__');
        const pName = String(p.name || p.id || '主角');
        const pOverriddenSet = new Set(Array.isArray(p.overriddenFields) ? p.overriddenFields : []);
        const isEditingProtagonist = ui.editingNpcId === pId;
        const pCores = Array.isArray(p.coreFacts) ? p.coreFacts : [];

        const pFieldRows = STATUS_BAR_FIELDS.map(({ key, label }) => {
            const rawVal = typeof p[key] === 'string' ? p[key].trim() : '';
            const isOverridden = pOverriddenSet.has(key);
            if (!rawVal && !isOverridden) return '';
            const isInheritedLoc = key === 'location' && Boolean(p.locationInherited) && !isOverridden;
            return `<div class="eg-sbar-field-row" data-field="${key}"><span class="eg-sbar-field-label">${escapeHtml(label)}</span><span class="eg-sbar-field-value">${escapeHtml(rawVal || '（已清空）')}</span>${isInheritedLoc ? '<span class="eg-sbar-field-tag eg-sbar-field-tag--inherited">同步场景</span>' : ''}${isOverridden ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</div>`;
        }).filter(Boolean);

        const pEditFormRows = STATUS_BAR_FIELDS.map(({ key, label, placeholder, maxLength }) => {
            const isOverridden = pOverriddenSet.has(key);
            const isInheritedLoc = key === 'location' && Boolean(p.locationInherited) && !isOverridden;
            const currentVal = isInheritedLoc ? '' : (typeof p[key] === 'string' ? p[key] : '');
            return `
            <div class="eg-sbar-edit-row" data-field="${key}">
              <label class="eg-sbar-edit-label">
                <span>${escapeHtml(label)}</span>
                ${isOverridden ? '<span class="eg-sbar-override-tag">手改</span>' : ''}
              </label>
              <input type="text" class="eg-sbar-input" data-sbar-input="${key}" data-sbar-field="${key}" data-npc-id="${escapeHtml(pId)}" value="${escapeHtml(currentVal)}" placeholder="${escapeHtml(placeholder)}" maxlength="${maxLength || 60}" />
              <div class="eg-sbar-edit-actions">
                <button type="button" class="eg-sbar-mini-btn eg-sbar-save-btn" data-sbar-action="save-override" data-npc-id="${escapeHtml(pId)}" data-sbar-field="${key}">保存</button>
                <button type="button" class="eg-sbar-mini-btn eg-sbar-clear-btn" data-sbar-action="clear-override" data-npc-id="${escapeHtml(pId)}" data-sbar-field="${key}" title="清空手工覆写并恢复随剧情自动追踪">恢复</button>
              </div>
            </div>`;
        }).join('');

        protagonistCardHtml = `
        <article class="eg-sbar-npc-card eg-sbar-protagonist-card" data-protagonist-card="1" data-npc-card="${escapeHtml(pId)}" data-npc-id="${escapeHtml(pId)}">
          <header class="eg-sbar-card-head">
            <div class="eg-sbar-card-title-wrap">
              <strong class="eg-sbar-npc-name">${escapeHtml(pName)}</strong>
              <span class="eg-sbar-badge eg-sbar-badge--protagonist">主角</span>
            </div>
            <div class="eg-sbar-card-actions">
              <button type="button" class="eg-sbar-card-btn eg-sbar-edit-toggle ${isEditingProtagonist ? 'is-active' : ''}" data-sbar-action="toggle-edit" data-action="toggle-edit" data-npc-id="${escapeHtml(pId)}" aria-expanded="${isEditingProtagonist ? 'true' : 'false'}">${isEditingProtagonist ? '✓ 收起编辑' : '✏️ 改状态'}</button>
              <button type="button" class="eg-sbar-card-btn eg-sbar-open-mem" data-sbar-action="open-memory" data-action="open-memory" data-npc-id="__USER__">记忆中心 →</button>
            </div>
          </header>
          <div class="eg-sbar-edit-form" data-npc-edit-form="${escapeHtml(pId)}" ${isEditingProtagonist ? '' : 'hidden'}>
            ${pEditFormRows}
          </div>
          ${!isEditingProtagonist && pFieldRows.length > 0 ? `<div class="eg-sbar-fields">${pFieldRows.join('')}</div>` : ''}
          ${!isEditingProtagonist && !p.hasStatusData ? '<div class="eg-sbar-card-muted eg-sbar-muted eg-sbar-protagonist-hint">后续剧情将自动记录主角状态，也可点「改状态」手动补充</div>' : ''}
          ${pCores.length > 0 ? `<div class="eg-sbar-npc-cores eg-sbar-core-list">${pCores.map((cf, idx) => {
              const coreKey = `protagonist:${pId}:${cf.factId || cf.shortId || idx}`;
              const isCoreExpanded = ui.expandedCoreIds.has(coreKey);
              return `<div class="eg-sbar-core-item ${isCoreExpanded ? 'is-expanded' : ''}" data-sbar-action="toggle-core-expand" data-core-key="${escapeHtml(coreKey)}" data-fact-id="${escapeHtml(cf.factId || cf.shortId || '')}" role="button" tabindex="0" aria-expanded="${isCoreExpanded ? 'true' : 'false'}" title="点击展开/收起完整核心记忆"><div class="eg-sbar-core-meta"><span class="eg-sbar-core-star" aria-hidden="true">⭐</span>${cf.storyTime ? `<span class="eg-sbar-core-time">${escapeHtml(cf.storyTime)}</span>` : ''}</div><div class="eg-sbar-core-text">${escapeHtml(cf.content || '')}</div></div>`;
          }).join('')}</div>` : ''}
        </article>`;
    }

    const presentOrRemoteNpcs = vm.npcs.filter(n => n && (isNpcPresent(n) || isNpcRemote(n)));
    const displayedNpcs = ui.showAllNpcs ? vm.npcs : presentOrRemoteNpcs;

    const npcCardsHtml = displayedNpcs.length > 0
        ? displayedNpcs.map(npc => {
            const npcId = String(npc.id || npc.name || '');
            const npcName = String(npc.name || npc.id || '未知角色');
            const present = isNpcPresent(npc);
            const remote = isNpcRemote(npc);
            const overriddenSet = new Set(Array.isArray(npc.overriddenFields) ? npc.overriddenFields : []);
            const isEditing = ui.editingNpcId === npcId;
            const npcLoc = typeof npc.location === 'string' ? npc.location.trim() : '';
            const showSeparateLoc = Boolean(npcLoc && (npcLoc !== vm.location || overriddenSet.has('location')));
            const abilities = Array.isArray(npc.abilities) ? npc.abilities.filter(Boolean) : [];
            const npcCores = Array.isArray(npc.coreFacts) ? npc.coreFacts.slice(0, 2) : [];

            const presenceBadges = [];
            if (present) {
                presenceBadges.push('<span class="eg-sbar-presence-badge is-present">在场</span>');
            }
            if (remote) {
                presenceBadges.push('<span class="eg-sbar-presence-badge is-remote">📞远程</span>');
            }
            if (!present && !remote) {
                presenceBadges.push('<span class="eg-sbar-presence-badge is-absent">离场</span>');
            }

            const statusBadges = [];
            if (npc.state || overriddenSet.has('state')) {
                statusBadges.push(
                    `<span class="eg-sbar-badge eg-sbar-badge-state" data-field="state">状态：${escapeHtml(npc.state || '（已清空）')}${overriddenSet.has('state') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</span>`
                );
            }
            if (npc.mood || overriddenSet.has('mood')) {
                statusBadges.push(
                    `<span class="eg-sbar-badge eg-sbar-badge-mood" data-field="mood">情绪：${escapeHtml(npc.mood || '（已清空）')}${overriddenSet.has('mood') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</span>`
                );
            }

            const detailLines = [];
            if (npc.outfit || overriddenSet.has('outfit')) {
                detailLines.push(
                    `<div class="eg-sbar-field-row" data-field="outfit"><span class="eg-sbar-field-label">衣着</span><span class="eg-sbar-field-value">${escapeHtml(npc.outfit || '（已清空）')}</span>${overriddenSet.has('outfit') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</div>`
                );
            }
            if (npc.goal || overriddenSet.has('goal')) {
                detailLines.push(
                    `<div class="eg-sbar-field-row" data-field="goal"><span class="eg-sbar-field-label">目标</span><span class="eg-sbar-field-value">${escapeHtml(npc.goal || '（已清空）')}</span>${overriddenSet.has('goal') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</div>`
                );
            }
            if (npc.items || overriddenSet.has('items')) {
                detailLines.push(
                    `<div class="eg-sbar-field-row" data-field="items"><span class="eg-sbar-field-label">持有物品</span><span class="eg-sbar-field-value">${escapeHtml(npc.items || '（已清空）')}</span>${overriddenSet.has('items') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</div>`
                );
            }
            if (npc.personality || overriddenSet.has('personality')) {
                detailLines.push(
                    `<div class="eg-sbar-field-row" data-field="personality"><span class="eg-sbar-field-label">人物性格</span><span class="eg-sbar-field-value">${escapeHtml(npc.personality || '（已清空）')}</span>${overriddenSet.has('personality') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</div>`
                );
            }

            const editFormRows = STATUS_BAR_FIELDS.map(({ key, label, placeholder, maxLength }) => {
                const currentVal = typeof npc[key] === 'string' ? npc[key] : '';
                const isOverridden = overriddenSet.has(key);
                return `
                <div class="eg-sbar-edit-row" data-field="${key}">
                  <label class="eg-sbar-edit-label">
                    <span>${escapeHtml(label)}</span>
                    ${isOverridden ? '<span class="eg-sbar-override-tag">手改</span>' : ''}
                  </label>
                  <input type="text" class="eg-sbar-input" data-sbar-input="${key}" data-sbar-field="${key}" data-npc-id="${escapeHtml(npcId)}" value="${escapeHtml(currentVal)}" placeholder="${escapeHtml(placeholder)}" maxlength="${maxLength || 60}" />
                  <div class="eg-sbar-edit-actions">
                    <button type="button" class="eg-sbar-mini-btn eg-sbar-save-btn" data-sbar-action="save-override" data-npc-id="${escapeHtml(npcId)}" data-sbar-field="${key}">保存</button>
                    <button type="button" class="eg-sbar-mini-btn eg-sbar-clear-btn" data-sbar-action="clear-override" data-npc-id="${escapeHtml(npcId)}" data-sbar-field="${key}" title="清空手工覆写并恢复随剧情自动追踪">恢复</button>
                  </div>
                </div>`;
            }).join('');

            return `
            <article class="eg-sbar-npc-card ${present ? 'is-present' : 'is-absent'} ${remote ? 'is-remote' : ''}" data-npc-id="${escapeHtml(npcId)}">
              <header class="eg-sbar-card-head">
                <div class="eg-sbar-card-title-wrap">
                  <strong class="eg-sbar-npc-name">${escapeHtml(npcName)}</strong>
                  ${presenceBadges.join('')}
                  ${showSeparateLoc ? `<span class="eg-sbar-npc-loc" data-field="location">📍 ${escapeHtml(npcLoc)}${overriddenSet.has('location') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</span>` : ''}
                </div>
                <div class="eg-sbar-card-actions">
                  <button type="button" class="eg-sbar-card-btn eg-sbar-edit-toggle ${isEditing ? 'is-active' : ''}" data-sbar-action="toggle-edit" data-npc-id="${escapeHtml(npcId)}" aria-expanded="${isEditing ? 'true' : 'false'}">${isEditing ? '✓ 收起编辑' : '✏️ 改状态'}</button>
                  <button type="button" class="eg-sbar-card-btn eg-sbar-open-mem" data-sbar-action="open-memory" data-npc-id="${escapeHtml(npcId)}">记忆中心 →</button>
                </div>
              </header>
              <div class="eg-sbar-edit-form" data-npc-edit-form="${escapeHtml(npcId)}" ${isEditing ? '' : 'hidden'}>
                ${editFormRows}
              </div>
              ${!isEditing && statusBadges.length > 0 ? `<div class="eg-sbar-badges">${statusBadges.join('')}</div>` : ''}
              ${!isEditing && detailLines.length > 0 ? `<div class="eg-sbar-fields">${detailLines.join('')}</div>` : ''}
              ${abilities.length > 0 ? `<div class="eg-sbar-abilities"><span class="eg-sbar-field-label">专长</span>${abilities.map(a => `<span class="eg-sbar-ability-tag">${escapeHtml(a)}</span>`).join('')}</div>` : ''}
              ${npcCores.length > 0 ? `<div class="eg-sbar-npc-cores">${npcCores.map((cf, idx) => {
                  const coreKey = `npc:${npcId}:${cf.factId || cf.shortId || idx}`;
                  const isCoreExpanded = ui.expandedCoreIds.has(coreKey);
                  return `<div class="eg-sbar-core-item ${isCoreExpanded ? 'is-expanded' : ''}" data-sbar-action="toggle-core-expand" data-core-key="${escapeHtml(coreKey)}" data-fact-id="${escapeHtml(cf.factId || cf.shortId || '')}" role="button" tabindex="0" aria-expanded="${isCoreExpanded ? 'true' : 'false'}" title="点击展开/收起完整核心记忆"><div class="eg-sbar-core-meta"><span class="eg-sbar-core-star" aria-hidden="true">⭐</span>${cf.storyTime ? `<span class="eg-sbar-core-time">${escapeHtml(cf.storyTime)}</span>` : ''}</div><div class="eg-sbar-core-text">${escapeHtml(cf.content || '')}</div></div>`;
              }).join('')}</div>` : ''}
              ${!isEditing && (!statusBadges.length && !detailLines.length && !abilities.length && !npcCores.length) ? '<div class="eg-sbar-card-muted">暂无状态记录（对话推进后自动更新，或点右上角「改状态」手填）</div>' : ''}
            </article>`;
        }).join('')
        : (showProtagonist && vm.npcs.length === 0
            ? ''
            : `<div class="eg-sbar-empty-panel">${
                vm.npcs.length > 0 && !ui.showAllNpcs
                    ? '当前场景暂无在场角色，可切换至「全部角色」查看离场人物状态'
                    : '等待首轮剧情同步角色状态'
            }</div>`);

    // Tab 2: 人物关系
    const npcNameMap = new Map();
    if (vm.protagonist) {
        const pDisplayName = vm.protagonist.name || vm.protagonist.id || '';
        if (vm.protagonist.id && pDisplayName) npcNameMap.set(vm.protagonist.id, pDisplayName);
        if (pDisplayName) npcNameMap.set('__USER__', pDisplayName);
    }
    for (const n of vm.npcs) {
        if (n && n.id) npcNameMap.set(n.id, n.name || n.id);
    }
    const relationsHtml = vm.relations.length > 0
        ? `<ul class="eg-sbar-relation-list">${vm.relations.map(rel => {
            const fromName = npcNameMap.get(rel.from) || rel.from || '';
            const toName = npcNameMap.get(rel.to) || rel.to || '';
            const label = rel.label || '';
            return `<li class="eg-sbar-relation-item"><span class="eg-sbar-rel-from">${escapeHtml(fromName)}</span><span class="eg-sbar-rel-arrow">→</span><span class="eg-sbar-rel-to">${escapeHtml(toName)}</span><span class="eg-sbar-rel-colon">：</span><span class="eg-sbar-rel-label">${escapeHtml(label)}</span></li>`;
        }).join('')}</ul>`
        : '<div class="eg-sbar-empty-panel">暂未记录角色间关系变化</div>';

    // Tab 3: 剧情与运行
    const coreFactsHtml = vm.coreFacts.length > 0
        ? `<ul class="eg-sbar-core-list">${vm.coreFacts.map((cf, idx) => {
            const coreKey = `runtime:${cf.factId || cf.shortId || idx}`;
            const isCoreExpanded = ui.expandedCoreIds.has(coreKey);
            return `
            <li class="eg-sbar-core-row eg-sbar-core-item ${isCoreExpanded ? 'is-expanded' : ''}" data-sbar-action="toggle-core-expand" data-core-key="${escapeHtml(coreKey)}" data-fact-id="${escapeHtml(cf.factId || cf.shortId || '')}" role="button" tabindex="0" aria-expanded="${isCoreExpanded ? 'true' : 'false'}" title="点击展开/收起完整核心记忆">
              <div class="eg-sbar-core-meta">
                <span class="eg-sbar-core-star" aria-hidden="true">⭐</span>
                ${cf.storyTime ? `<span class="eg-sbar-core-time">${escapeHtml(cf.storyTime)}</span>` : ''}
              </div>
              <div class="eg-sbar-core-text eg-sbar-core-content">${escapeHtml(cf.content || '')}</div>
            </li>`;
        }).join('')}</ul>`
        : '<div class="eg-sbar-empty-sub">暂未记录关键剧情转折与核心记忆</div>';

    const runtimeHtml = `
      <div class="eg-sbar-runtime-grid">
        <div class="eg-sbar-runtime-section">
          <h4 class="eg-sbar-sec-title">核心记忆与关键转折</h4>
          ${coreFactsHtml}
        </div>
        <div class="eg-sbar-runtime-section">
          <div class="eg-sbar-sec-head">
            <h4 class="eg-sbar-sec-title">哈罗运行态速览</h4>
            <button type="button" class="eg-sbar-disable-btn" data-sbar-action="disable-status-bar" title="隐藏聊天顶部动态状态栏（可在扩展设置或记忆中心重新开启）">关闭状态栏</button>
          </div>
          <div class="eg-sbar-metrics">
            <div class="eg-sbar-metric-item">
              <span class="eg-sbar-metric-label">下轮记忆注入视角</span>
              <strong class="eg-sbar-metric-val">${escapeHtml(vm.followLabel)}</strong>
            </div>
            <div class="eg-sbar-metric-item">
              <span class="eg-sbar-metric-label">活跃角色 / 总记忆</span>
              <strong class="eg-sbar-metric-val">${escapeHtml(String(vm.npcCount))} 位角色 · ${escapeHtml(String(vm.factCount))} 条记忆</strong>
            </div>
            <div class="eg-sbar-metric-item">
              <span class="eg-sbar-metric-label">已覆盖 / 小幽灵隐藏</span>
              <strong class="eg-sbar-metric-val">已覆盖 ${escapeHtml(String(vm.coveredFloorCount))} 楼 · 小幽灵 ${escapeHtml(String(vm.pluginHiddenCount))} 楼</strong>
            </div>
            <div class="eg-sbar-metric-item">
              <span class="eg-sbar-metric-label">后端同步状态</span>
              <strong class="eg-sbar-metric-val">${escapeHtml(vm.backendSyncLabel)}</strong>
            </div>
          </div>
        </div>
      </div>`;

    return `
      <div class="eg-sbar-bar" data-sbar-collapsed-bar="true">
        <div class="eg-sbar-meta" data-sbar-action="toggle-expand" role="button" tabindex="0" aria-expanded="${ui.expanded ? 'true' : 'false'}" title="点击展开/收起剧情与角色状态抽屉">
          <span class="eg-sbar-time" title="当前剧情时间：${escapeHtml(displayTime)}">🕒 <span class="eg-sbar-time-text">${escapeHtml(displayTime)}</span></span>
          <span class="eg-sbar-divider" aria-hidden="true">·</span>
          <span class="eg-sbar-location" title="当前场景地点：${escapeHtml(displayLocation)}">📍 <span class="eg-sbar-location-text">${escapeHtml(displayLocation)}</span></span>
        </div>
        <div class="eg-sbar-chips" role="list" aria-label="在场角色">
          ${chipsHtml}
        </div>
        <div class="eg-sbar-actions">
          <button type="button" class="eg-sbar-btn eg-sbar-toggle-btn" data-sbar-action="toggle-expand" aria-expanded="${ui.expanded ? 'true' : 'false'}" title="${ui.expanded ? '收起状态栏详情' : '展开状态栏详情'}">${ui.expanded ? '▴' : '▾'}</button>
          <button type="button" class="eg-sbar-btn eg-sbar-center-btn" data-sbar-action="open-memory-center" title="打开哈罗记忆中心">🧠</button>
        </div>
      </div>
      <div class="eg-sbar-drawer ${ui.expanded ? 'is-open' : ''}" data-sbar-drawer="true" ${ui.expanded ? '' : 'hidden'}>
        <div class="eg-sbar-tabs-bar">
          <div class="eg-sbar-tabs" role="tablist">
            <button type="button" role="tab" class="eg-sbar-tab ${ui.activeTab === 'npcs' ? 'is-active' : ''}" data-sbar-action="switch-tab" data-sbar-tab="npcs" aria-selected="${ui.activeTab === 'npcs' ? 'true' : 'false'}">在场角色 (${presentOrRemoteNpcs.length}/${vm.npcs.length})</button>
            <button type="button" role="tab" class="eg-sbar-tab ${ui.activeTab === 'relations' ? 'is-active' : ''}" data-sbar-action="switch-tab" data-sbar-tab="relations" aria-selected="${ui.activeTab === 'relations' ? 'true' : 'false'}">人物关系 (${vm.relations.length})</button>
            <button type="button" role="tab" class="eg-sbar-tab ${ui.activeTab === 'runtime' ? 'is-active' : ''}" data-sbar-action="switch-tab" data-sbar-tab="runtime" aria-selected="${ui.activeTab === 'runtime' ? 'true' : 'false'}">剧情与运行</button>
          </div>
          ${ui.activeTab === 'npcs' ? `
          <div class="eg-sbar-scope-switch">
            <button type="button" class="eg-sbar-scope-btn ${!ui.showAllNpcs ? 'is-active' : ''}" data-sbar-action="set-npc-scope" data-sbar-scope="present">仅在场</button>
            <button type="button" class="eg-sbar-scope-btn ${ui.showAllNpcs ? 'is-active' : ''}" data-sbar-action="set-npc-scope" data-sbar-scope="all">全部角色</button>
          </div>` : ''}
        </div>
        <div class="eg-sbar-panel ${ui.activeTab === 'npcs' ? 'is-active' : ''}" data-sbar-panel="npcs" ${ui.activeTab === 'npcs' ? '' : 'hidden'}>
          ${protagonistCardHtml}
          ${npcCardsHtml ? `<div class="eg-sbar-npc-list">${npcCardsHtml}</div>` : ''}
        </div>
        <div class="eg-sbar-panel ${ui.activeTab === 'relations' ? 'is-active' : ''}" data-sbar-panel="relations" ${ui.activeTab === 'relations' ? '' : 'hidden'}>
          ${relationsHtml}
        </div>
        <div class="eg-sbar-panel ${ui.activeTab === 'runtime' ? 'is-active' : ''}" data-sbar-panel="runtime" ${ui.activeTab === 'runtime' ? '' : 'hidden'}>
          ${runtimeHtml}
        </div>
      </div>`;
}

function containsNode(root, target) {
    if (!root || !target) return false;
    if (root === target) return true;
    if (typeof root.contains === 'function') {
        try { return Boolean(root.contains(target)); } catch { /* fall through */ }
    }
    let cur = target;
    while (cur) {
        if (cur === root) return true;
        cur = cur.parentElement || cur.parentNode || null;
    }
    return false;
}

function findActionNode(target, root) {
    if (!target) return null;
    if (typeof target.closest === 'function') {
        try {
            const found = target.closest('[data-sbar-action], [data-action]');
            if (found && containsNode(root, found)) return found;
        } catch { /* fall through */ }
    }
    let cur = target;
    while (cur) {
        const action = cur.dataset?.sbarAction ?? cur.getAttribute?.('data-sbar-action') ?? cur.dataset?.action ?? cur.getAttribute?.('data-action');
        if (action) return cur;
        if (cur === root) break;
        cur = cur.parentElement || cur.parentNode || null;
    }
    return null;
}

function readAttr(el, camelKey, attrName) {
    if (!el) return '';
    const fromDataset = el.dataset?.[camelKey];
    if (fromDataset !== undefined && fromDataset !== null) return String(fromDataset);
    if (typeof el.getAttribute === 'function') {
        const fromAttr = el.getAttribute(attrName);
        if (fromAttr !== null && fromAttr !== undefined) return String(fromAttr);
    }
    return '';
}

function findFieldInputValue(root, npcId, field) {
    if (!root) return '';
    const checkList = [];
    if (typeof root.querySelectorAll === 'function') {
        try {
            const inputs = root.querySelectorAll('input');
            for (const item of inputs) checkList.push(item);
        } catch { /* ignore */ }
    }
    if (checkList.length === 0 && Array.isArray(root.children)) {
        const walk = (node) => {
            if (!node) return;
            if (node.tagName === 'INPUT') checkList.push(node);
            if (Array.isArray(node.children)) {
                for (const c of node.children) walk(c);
            }
        };
        walk(root);
    }
    for (const inp of checkList) {
        const iNpc = readAttr(inp, 'npcId', 'data-npc-id');
        const iField = readAttr(inp, 'sbarField', 'data-sbar-field') || readAttr(inp, 'sbarInput', 'data-sbar-input');
        if (iNpc === npcId && iField === field) {
            return typeof inp.value === 'string' ? inp.value : String(inp.value ?? '');
        }
    }
    return '';
}

/**
 * 创建状态栏 DOM 挂载与交互控制器
 */
export function createStatusBarController(options = {}) {
    const {
        onOpenMemoryPanel,
        onSaveOverride,
        onClearOverride,
        onToggleEnabled
    } = options || {};

    let rootEl = null;
    let listenersBound = false;
    let lastChatId = '';
    let lastViewModel = {
        enabled: true,
        hasActiveChat: false
    };
    const uiState = {
        expanded: false,
        activeTab: 'npcs',
        showAllNpcs: false,
        editingNpcId: null,
        expandedCoreIds: new Set()
    };

    function syncVisibilityAndRender() {
        if (!rootEl) return;
        const vm = extractNormalizedViewModel(lastViewModel);
        const visible = Boolean(vm.enabled && vm.hasActiveChat);
        if (!visible) {
            uiState.expanded = false;
            uiState.editingNpcId = null;
        }
        rootEl.hidden = !visible;
        if (typeof rootEl.setAttribute === 'function' && typeof rootEl.removeAttribute === 'function') {
            if (!visible) rootEl.setAttribute('hidden', '');
            else rootEl.removeAttribute('hidden');
        }
        rootEl.dataset.expanded = uiState.expanded ? 'true' : 'false';
        rootEl.dataset.activeTab = uiState.activeTab;
        rootEl.innerHTML = renderStatusBarHtml(lastViewModel, uiState);
    }

    async function handleRootClick(ev) {
        if (!rootEl) return;
        const actionEl = findActionNode(ev?.target, rootEl);
        if (!actionEl) return;
        const action = readAttr(actionEl, 'sbarAction', 'data-sbar-action') || readAttr(actionEl, 'action', 'data-action');
        if (!action) return;

        if (action === 'toggle-expand') {
            uiState.expanded = !uiState.expanded;
            if (!uiState.expanded) uiState.editingNpcId = null;
            syncVisibilityAndRender();
            return;
        }

        if (action === 'select-npc-chip' || action === 'select-protagonist-chip') {
            uiState.activeTab = 'npcs';
            uiState.expanded = true;
            syncVisibilityAndRender();
            return;
        }

        if (action === 'open-memory-center') {
            if (typeof onOpenMemoryPanel === 'function') {
                await onOpenMemoryPanel();
            }
            return;
        }

        if (action === 'open-memory') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            if (typeof onOpenMemoryPanel === 'function') {
                await onOpenMemoryPanel(npcId || undefined);
            }
            return;
        }

        if (action === 'switch-tab') {
            const nextTab = readAttr(actionEl, 'sbarTab', 'data-sbar-tab');
            if (VALID_TABS.has(nextTab)) {
                uiState.activeTab = nextTab;
                syncVisibilityAndRender();
            }
            return;
        }

        if (action === 'set-npc-scope') {
            const scope = readAttr(actionEl, 'sbarScope', 'data-sbar-scope');
            uiState.showAllNpcs = scope === 'all';
            syncVisibilityAndRender();
            return;
        }

        if (action === 'toggle-edit') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            if (!npcId) return;
            uiState.editingNpcId = uiState.editingNpcId === npcId ? null : npcId;
            syncVisibilityAndRender();
            return;
        }

        if (action === 'save-override') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            const field = readAttr(actionEl, 'sbarField', 'data-sbar-field');
            if (!npcId || !field) return;
            const val = findFieldInputValue(rootEl, npcId, field);
            if (typeof onSaveOverride === 'function') {
                const res = await onSaveOverride(npcId, field, val);
                if (res?.ok !== false) {
                    uiState.editingNpcId = null;
                    syncVisibilityAndRender();
                }
            }
            return;
        }

        if (action === 'clear-override') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            const field = readAttr(actionEl, 'sbarField', 'data-sbar-field');
            if (!npcId || !field) return;
            if (typeof onClearOverride === 'function') {
                const res = await onClearOverride(npcId, field);
                if (res?.ok !== false) {
                    uiState.editingNpcId = null;
                    syncVisibilityAndRender();
                }
            }
            return;
        }

        if (action === 'toggle-core-expand') {
            ev?.stopPropagation?.();
            const coreKey = readAttr(actionEl, 'coreKey', 'data-core-key') || readAttr(actionEl, 'factId', 'data-fact-id');
            if (!coreKey) return;
            if (uiState.expandedCoreIds.has(coreKey)) {
                uiState.expandedCoreIds.delete(coreKey);
            } else {
                uiState.expandedCoreIds.add(coreKey);
            }
            syncVisibilityAndRender();
            return;
        }

        if (action === 'disable-status-bar') {
            uiState.expanded = false;
            uiState.editingNpcId = null;
            if (typeof onToggleEnabled === 'function') {
                await onToggleEnabled(false);
            }
            syncVisibilityAndRender();
        }
    }

    function handleRootKeydown(ev) {
        if (!ev) return;
        if (ev.key === 'Enter' && ev.target) {
            const inputField = readAttr(ev.target, 'sbarField', 'data-sbar-field') || readAttr(ev.target, 'sbarInput', 'data-sbar-input');
            const npcId = readAttr(ev.target, 'npcId', 'data-npc-id');
            if (inputField && npcId && typeof onSaveOverride === 'function') {
                ev.preventDefault?.();
                const val = typeof ev.target.value === 'string' ? ev.target.value : '';
                void onSaveOverride(npcId, inputField, val);
                return;
            }
        }
        if ((ev.key === 'Enter' || ev.key === ' ') && ev.target && rootEl) {
            const actionEl = findActionNode(ev.target, rootEl);
            if (actionEl && readAttr(actionEl, 'sbarAction', 'data-sbar-action') === 'toggle-core-expand') {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                const coreKey = readAttr(actionEl, 'coreKey', 'data-core-key') || readAttr(actionEl, 'factId', 'data-fact-id');
                if (coreKey) {
                    if (uiState.expandedCoreIds.has(coreKey)) uiState.expandedCoreIds.delete(coreKey);
                    else uiState.expandedCoreIds.add(coreKey);
                    syncVisibilityAndRender();
                }
            }
        }
    }

    function handleDocumentClickOutside(ev) {
        if (!uiState.expanded || !rootEl || rootEl.hidden) return;
        const target = ev?.target;
        if (!target) return;
        if (!containsNode(rootEl, target)) {
            uiState.expanded = false;
            uiState.editingNpcId = null;
            syncVisibilityAndRender();
        }
    }

    function handleDocumentKeydown(ev) {
        if (!uiState.expanded || !rootEl || rootEl.hidden) return;
        if (ev?.key === 'Escape') {
            uiState.expanded = false;
            uiState.editingNpcId = null;
            syncVisibilityAndRender();
        }
    }

    function bindGlobalListeners() {
        if (listenersBound) return;
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('click', handleDocumentClickOutside, true);
            document.addEventListener('keydown', handleDocumentKeydown);
            listenersBound = true;
        }
    }

    function unbindGlobalListeners() {
        if (!listenersBound) return;
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('click', handleDocumentClickOutside, true);
            document.removeEventListener('keydown', handleDocumentKeydown);
        }
        listenersBound = false;
    }

    function mount() {
        if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
            return false;
        }
        const chatEl = document.querySelector('#chat');
        const parent = chatEl?.parentElement || null;
        if (!chatEl || !parent) {
            return false;
        }

        if (!rootEl) {
            const existing = typeof document.getElementById === 'function'
                ? document.getElementById('eg-status-bar')
                : parent.querySelector?.('#eg-status-bar');
            if (existing) {
                rootEl = existing;
            } else {
                rootEl = document.createElement('div');
                rootEl.id = 'eg-status-bar';
                rootEl.className = 'eg-sbar';
            }
            rootEl.addEventListener?.('click', handleRootClick);
            rootEl.addEventListener?.('keydown', handleRootKeydown);
        }

        if (rootEl.parentElement !== parent) {
            if (typeof parent.insertBefore === 'function') {
                parent.insertBefore(rootEl, chatEl);
            } else if (typeof parent.appendChild === 'function') {
                parent.appendChild(rootEl);
            }
        }

        bindGlobalListeners();
        syncVisibilityAndRender();
        return true;
    }

    function update(viewModel = {}) {
        const nextVm = viewModel && typeof viewModel === 'object' ? viewModel : {};
        const nextChatId = typeof nextVm.chatId === 'string' ? nextVm.chatId : '';
        if (nextChatId !== lastChatId) {
            if (lastChatId !== '') {
                uiState.expanded = false;
                uiState.editingNpcId = null;
                uiState.expandedCoreIds.clear();
            }
            lastChatId = nextChatId;
        }
        lastViewModel = nextVm;
        if (!rootEl) {
            mount();
        } else {
            syncVisibilityAndRender();
        }
    }

    function collapse() {
        if (uiState.expanded || uiState.editingNpcId) {
            uiState.expanded = false;
            uiState.editingNpcId = null;
            syncVisibilityAndRender();
        }
    }

    function expand(tab) {
        if (tab && VALID_TABS.has(tab)) {
            uiState.activeTab = tab;
        }
        uiState.expanded = true;
        syncVisibilityAndRender();
    }

    function unmount() {
        unbindGlobalListeners();
        if (rootEl) {
            rootEl.removeEventListener?.('click', handleRootClick);
            rootEl.removeEventListener?.('keydown', handleRootKeydown);
            if (typeof rootEl.remove === 'function') {
                rootEl.remove();
            } else if (rootEl.parentElement && typeof rootEl.parentElement.removeChild === 'function') {
                rootEl.parentElement.removeChild(rootEl);
            }
        }
        rootEl = null;
        uiState.expanded = false;
        uiState.editingNpcId = null;
        uiState.expandedCoreIds.clear();
    }

    return {
        mount,
        unmount,
        update,
        collapse,
        expand,
        getUiState: () => ({ ...uiState, expandedCoreIds: [...uiState.expandedCoreIds] }),
        getRootElement: () => rootEl
    };
}
