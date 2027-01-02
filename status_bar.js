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
export const FLOATING_POS_STORAGE_KEY = 'eg_status_bar_floating_pos_v1';

/**
 * 将悬浮状态栏左上角坐标安全钳制在视口与安全区内（支持 safeTop/safeBottom/safeLeft/safeRight）。
 */
export function clampFloatingBarPos(left, top, vw, vh, barWidth, barHeight, insets = {}) {
    const safeTop = Math.max(0, Number(insets?.safeTop ?? insets?.top) || 0);
    const safeBottom = Math.max(0, Number(insets?.safeBottom ?? insets?.bottom) || 0);
    const safeLeft = Math.max(0, Number(insets?.safeLeft ?? insets?.left) || 0);
    const safeRight = Math.max(0, Number(insets?.safeRight ?? insets?.right) || 0);
    const safeVw = Math.max(1, Number(vw) || 1280);
    const safeVh = Math.max(1, Number(vh) || 800);
    const w = Math.max(0, Number(barWidth) || 0);
    const h = Math.max(0, Number(barHeight) || 0);
    const margin = 8;
    const minLeft = safeLeft + margin;
    const minTop = safeTop + margin;
    const maxLeft = Math.max(minLeft, safeVw - w - safeRight - margin);
    const maxTop = Math.max(minTop, safeVh - h - safeBottom - margin);
    const rawLeft = Number.isFinite(Number(left)) ? Math.round(Number(left)) : Math.max(12, Math.round((safeVw - w) / 2));
    const rawTop = Number.isFinite(Number(top)) ? Math.round(Number(top)) : Math.max(76, safeTop + 64);
    return {
        left: Math.min(maxLeft, Math.max(minLeft, rawLeft)),
        top: Math.min(maxTop, Math.max(minTop, rawTop))
    };
}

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
    const inlineEdit = uiState?.inlineEdit && typeof uiState.inlineEdit === 'object'
        && typeof uiState.inlineEdit.npcId === 'string' && uiState.inlineEdit.npcId.trim()
        && typeof uiState.inlineEdit.field === 'string' && uiState.inlineEdit.field.trim()
        ? { npcId: uiState.inlineEdit.npcId.trim(), field: uiState.inlineEdit.field.trim() }
        : null;
    const inlineRelEdit = uiState?.inlineRelEdit && typeof uiState.inlineRelEdit === 'object'
        && typeof uiState.inlineRelEdit.from === 'string' && uiState.inlineRelEdit.from.trim()
        && typeof uiState.inlineRelEdit.to === 'string' && uiState.inlineRelEdit.to.trim()
        ? { from: uiState.inlineRelEdit.from.trim(), to: uiState.inlineRelEdit.to.trim() }
        : null;
    const rawExpandedCores = uiState?.expandedCoreIds;
    const expandedCoreIds = new Set();
    if (rawExpandedCores instanceof Set || Array.isArray(rawExpandedCores)) {
        for (const key of rawExpandedCores) {
            if (typeof key === 'string' && key.trim()) expandedCoreIds.add(key.trim());
        }
    }
    const displayMode = uiState?.displayMode === 'floating' ? 'floating' : 'docked';
    return {
        expanded: Boolean(uiState?.expanded),
        displayMode,
        activeTab,
        showAllNpcs,
        editingNpcId,
        inlineEdit,
        inlineRelEdit,
        errorMessage: typeof uiState?.errorMessage === 'string' ? uiState.errorMessage.trim() : '',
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
    const displayMode = viewModel?.displayMode === 'floating' || uiState?.displayMode === 'floating' ? 'floating' : 'docked';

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

    const renderInlineEditor = (cardNpcId, fieldKey, currentVal, isOverridden, placeholder, maxLength) => `
      <div class="eg-sbar-inline-edit" data-sbar-inline-editor="1" data-npc-id="${escapeHtml(cardNpcId)}" data-sbar-field="${escapeHtml(fieldKey)}">
        <input type="text" class="eg-sbar-input eg-sbar-inline-input" data-sbar-inline-input="${escapeHtml(fieldKey)}" data-sbar-field="${escapeHtml(fieldKey)}" data-npc-id="${escapeHtml(cardNpcId)}" value="${escapeHtml(currentVal)}" placeholder="${escapeHtml(placeholder || '')}" maxlength="${maxLength || 60}" />
        <button type="button" class="eg-sbar-mini-btn eg-sbar-save-btn" data-sbar-action="save-inline-override" data-npc-id="${escapeHtml(cardNpcId)}" data-sbar-field="${escapeHtml(fieldKey)}" title="保存">✓</button>
        <button type="button" class="eg-sbar-mini-btn" data-sbar-action="cancel-inline-edit" data-npc-id="${escapeHtml(cardNpcId)}" data-sbar-field="${escapeHtml(fieldKey)}" title="取消">✕</button>
        ${isOverridden ? `<button type="button" class="eg-sbar-mini-btn eg-sbar-clear-btn" data-sbar-action="clear-override" data-npc-id="${escapeHtml(cardNpcId)}" data-sbar-field="${escapeHtml(fieldKey)}" title="清空手工覆写并恢复随剧情自动追踪">恢复</button>` : ''}
      </div>`;

    // Tab 1: 主角状态卡（独立置顶）+ 在场角色 / 全部角色
    let protagonistCardHtml = '';
    if (showProtagonist) {
        const p = vm.protagonist;
        const pId = '__USER__';
        const pName = String(p.name || p.id || '主角');
        const pOverriddenSet = new Set(Array.isArray(p.overriddenFields) ? p.overriddenFields : []);
        const isEditingProtagonist = ui.editingNpcId === pId;
        const pCores = Array.isArray(p.coreFacts) ? p.coreFacts : [];

        const pFieldRows = STATUS_BAR_FIELDS.map(({ key, label, placeholder, maxLength }) => {
            const rawVal = typeof p[key] === 'string' ? p[key].trim() : '';
            const isOverridden = pOverriddenSet.has(key);
            const isInlineHere = Boolean(ui.inlineEdit && ui.inlineEdit.npcId === pId && ui.inlineEdit.field === key);
            if (!rawVal && !isOverridden && !isInlineHere) return '';
            const isInheritedLoc = key === 'location' && Boolean(p.locationInherited) && !isOverridden;
            const editVal = isInheritedLoc ? '' : (typeof p[key] === 'string' ? p[key] : '');
            if (isInlineHere) {
                return `<div class="eg-sbar-field-row is-inline-editing" data-field="${key}"><span class="eg-sbar-field-label">${escapeHtml(label)}</span>${renderInlineEditor(pId, key, editVal, isOverridden, placeholder, maxLength)}</div>`;
            }
            return `<div class="eg-sbar-field-row eg-sbar-field-editable" data-field="${key}" data-sbar-action="start-inline-edit" data-npc-id="${escapeHtml(pId)}" data-sbar-field="${key}" role="button" tabindex="0" title="点击原地修改${escapeHtml(label)}"><span class="eg-sbar-field-label">${escapeHtml(label)}</span><span class="eg-sbar-field-value">${escapeHtml(rawVal || '（已清空）')}</span>${isInheritedLoc ? '<span class="eg-sbar-field-tag eg-sbar-field-tag--inherited">同步场景</span>' : ''}${isOverridden ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</div>`;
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
              <input type="text" class="eg-sbar-input" data-sbar-input="${key}" data-sbar-field="${key}" data-npc-id="${escapeHtml(pId)}" data-initial-value="${escapeHtml(currentVal)}" value="${escapeHtml(currentVal)}" placeholder="${escapeHtml(placeholder)}" maxlength="${maxLength || 60}" />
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
              ${p.isPresent === false ? '<span class="eg-sbar-presence-badge is-absent">未在场</span>' : ''}
            </div>
            <div class="eg-sbar-card-actions">
              <button type="button" class="eg-sbar-card-btn eg-sbar-edit-toggle ${isEditingProtagonist ? 'is-active' : ''}" data-sbar-action="toggle-edit" data-action="toggle-edit" data-npc-id="${escapeHtml(pId)}" aria-expanded="${isEditingProtagonist ? 'true' : 'false'}">${isEditingProtagonist ? '✓ 收起编辑' : '✏️ 改状态'}</button>
              <button type="button" class="eg-sbar-card-btn eg-sbar-open-mem" data-sbar-action="open-memory" data-action="open-memory" data-npc-id="__USER__">记忆中心 →</button>
            </div>
          </header>
          <div class="eg-sbar-edit-form" data-npc-edit-form="${escapeHtml(pId)}" ${isEditingProtagonist ? '' : 'hidden'}>
            ${pEditFormRows}
            <div class="eg-sbar-batch-actions">
              <button type="button" class="eg-sbar-mini-btn eg-sbar-save-btn eg-sbar-batch-save-btn" data-sbar-action="save-overrides-batch" data-npc-id="${escapeHtml(pId)}">💾 保存全部修改</button>
            </div>
          </div>
          ${!isEditingProtagonist && pFieldRows.length > 0 ? `<div class="eg-sbar-fields">${pFieldRows.join('')}</div>` : ''}
          ${!isEditingProtagonist && !p.hasStatusData && pFieldRows.length === 0 ? '<div class="eg-sbar-card-muted eg-sbar-muted eg-sbar-protagonist-hint">后续剧情将自动记录主角状态，也可点「改状态」手动补充</div>' : ''}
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
            const showSeparateLoc = Boolean(!isEditing && npcLoc && (npcLoc !== vm.location || overriddenSet.has('location')));
            const abilities = Array.isArray(npc.abilities) ? npc.abilities.filter(Boolean) : [];
            const npcCores = Array.isArray(npc.coreFacts) ? npc.coreFacts.slice(0, 2) : [];
            const fieldMetaMap = Object.fromEntries(STATUS_BAR_FIELDS.map(f => [f.key, f]));
            const inlineFieldHere = ui.inlineEdit && ui.inlineEdit.npcId === npcId ? ui.inlineEdit.field : null;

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
                if (inlineFieldHere === 'state') {
                    statusBadges.push(
                        `<div class="eg-sbar-badge eg-sbar-badge-state is-inline-editing" data-field="state"><span>状态：</span>${renderInlineEditor(npcId, 'state', typeof npc.state === 'string' ? npc.state : '', overriddenSet.has('state'), fieldMetaMap.state?.placeholder, fieldMetaMap.state?.maxLength)}</div>`
                    );
                } else {
                    statusBadges.push(
                        `<span class="eg-sbar-badge eg-sbar-badge-state eg-sbar-field-editable" data-field="state" data-sbar-action="start-inline-edit" data-npc-id="${escapeHtml(npcId)}" data-sbar-field="state" role="button" tabindex="0" title="点击原地修改状态">状态：${escapeHtml(npc.state || '（已清空）')}${overriddenSet.has('state') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</span>`
                    );
                }
            }
            if (npc.mood || overriddenSet.has('mood')) {
                if (inlineFieldHere === 'mood') {
                    statusBadges.push(
                        `<div class="eg-sbar-badge eg-sbar-badge-mood is-inline-editing" data-field="mood"><span>情绪：</span>${renderInlineEditor(npcId, 'mood', typeof npc.mood === 'string' ? npc.mood : '', overriddenSet.has('mood'), fieldMetaMap.mood?.placeholder, fieldMetaMap.mood?.maxLength)}</div>`
                    );
                } else {
                    statusBadges.push(
                        `<span class="eg-sbar-badge eg-sbar-badge-mood eg-sbar-field-editable" data-field="mood" data-sbar-action="start-inline-edit" data-npc-id="${escapeHtml(npcId)}" data-sbar-field="mood" role="button" tabindex="0" title="点击原地修改情绪">情绪：${escapeHtml(npc.mood || '（已清空）')}${overriddenSet.has('mood') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</span>`
                    );
                }
            }

            const detailLines = [];
            if (inlineFieldHere === 'location') {
                detailLines.push(
                    `<div class="eg-sbar-field-row is-inline-editing" data-field="location"><span class="eg-sbar-field-label">地点</span>${renderInlineEditor(npcId, 'location', npcLoc, overriddenSet.has('location'), fieldMetaMap.location?.placeholder, fieldMetaMap.location?.maxLength)}</div>`
                );
            }
            for (const key of ['outfit', 'goal', 'items', 'personality']) {
                const meta = fieldMetaMap[key];
                const isOverridden = overriddenSet.has(key);
                const val = typeof npc[key] === 'string' ? npc[key] : '';
                if (!val && !isOverridden && inlineFieldHere !== key) continue;
                if (inlineFieldHere === key) {
                    detailLines.push(
                        `<div class="eg-sbar-field-row is-inline-editing" data-field="${key}"><span class="eg-sbar-field-label">${escapeHtml(meta.label)}</span>${renderInlineEditor(npcId, key, val, isOverridden, meta.placeholder, meta.maxLength)}</div>`
                    );
                } else {
                    detailLines.push(
                        `<div class="eg-sbar-field-row eg-sbar-field-editable" data-field="${key}" data-sbar-action="start-inline-edit" data-npc-id="${escapeHtml(npcId)}" data-sbar-field="${key}" role="button" tabindex="0" title="点击原地修改${escapeHtml(meta.label)}"><span class="eg-sbar-field-label">${escapeHtml(meta.label)}</span><span class="eg-sbar-field-value">${escapeHtml(val || '（已清空）')}</span>${isOverridden ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</div>`
                    );
                }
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
                  <input type="text" class="eg-sbar-input" data-sbar-input="${key}" data-sbar-field="${key}" data-npc-id="${escapeHtml(npcId)}" data-initial-value="${escapeHtml(currentVal)}" value="${escapeHtml(currentVal)}" placeholder="${escapeHtml(placeholder)}" maxlength="${maxLength || 60}" />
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
                  ${showSeparateLoc && inlineFieldHere !== 'location' ? `<span class="eg-sbar-npc-loc eg-sbar-field-editable" data-field="location" data-sbar-action="start-inline-edit" data-npc-id="${escapeHtml(npcId)}" data-sbar-field="location" role="button" tabindex="0" title="点击原地修改地点">📍 ${escapeHtml(npcLoc)}${overriddenSet.has('location') ? '<span class="eg-sbar-override-tag">手改</span>' : ''}</span>` : ''}
                </div>
                <div class="eg-sbar-card-actions">
                  <button type="button" class="eg-sbar-card-btn eg-sbar-edit-toggle ${isEditing ? 'is-active' : ''}" data-sbar-action="toggle-edit" data-npc-id="${escapeHtml(npcId)}" aria-expanded="${isEditing ? 'true' : 'false'}">${isEditing ? '✓ 收起编辑' : '✏️ 改状态'}</button>
                  <button type="button" class="eg-sbar-card-btn eg-sbar-open-mem" data-sbar-action="open-memory" data-npc-id="${escapeHtml(npcId)}">记忆中心 →</button>
                </div>
              </header>
              <div class="eg-sbar-edit-form" data-npc-edit-form="${escapeHtml(npcId)}" ${isEditing ? '' : 'hidden'}>
                ${editFormRows}
                <div class="eg-sbar-batch-actions">
                  <button type="button" class="eg-sbar-mini-btn eg-sbar-save-btn eg-sbar-batch-save-btn" data-sbar-action="save-overrides-batch" data-npc-id="${escapeHtml(npcId)}">💾 保存全部修改</button>
                </div>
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

    // Tab 2: 人物关系（成对合并 + 原位编辑/删除 + 全界面入口）
    const npcNameMap = new Map();
    if (vm.protagonist) {
        const pDisplayName = vm.protagonist.name || vm.protagonist.id || '';
        if (vm.protagonist.id && pDisplayName) npcNameMap.set(vm.protagonist.id, pDisplayName);
        if (pDisplayName) npcNameMap.set('__USER__', pDisplayName);
    }
    for (const n of vm.npcs) {
        if (n && n.id) npcNameMap.set(n.id, n.name || n.id);
    }
    const protagId = vm.protagonist?.id || '';
    const protagName = vm.protagonist?.name || '';
    const normRelEndpoint = (id) => {
        const s = String(id || '').trim();
        if (!s) return '';
        if (s === '__USER__' || (protagId && s === protagId) || (protagName && s === protagName)) return '__USER__';
        return s;
    };
    const pairMap = new Map();
    for (const rel of vm.relations) {
        if (!rel || !rel.from || !rel.to || rel.from === rel.to) continue;
        const a = normRelEndpoint(rel.from);
        const b = normRelEndpoint(rel.to);
        if (!a || !b || a === b) continue;
        const pairKey = [a, b].sort().join('\u0000');
        if (!pairMap.has(pairKey)) {
            pairMap.set(pairKey, { a, b, items: [] });
        }
        const entry = pairMap.get(pairKey);
        const normRel = (a === rel.from && b === rel.to) ? rel : { ...rel, from: a, to: b };
        const dupIdx = entry.items.findIndex(item => item.from === normRel.from && item.to === normRel.to);
        if (dupIdx >= 0) {
            entry.items[dupIdx] = normRel;
        } else {
            entry.items.push(normRel);
        }
    }
    const pairListHtml = pairMap.size > 0
        ? `<div class="eg-sbar-rel-pair-list">${[...pairMap.values()].map(pair => {
            const nameA = npcNameMap.get(pair.a) || pair.a;
            const nameB = npcNameMap.get(pair.b) || pair.b;
            const isBi = pair.items.length >= 2;
            const rowsHtml = pair.items.map(rel => {
                const fromName = npcNameMap.get(rel.from) || rel.from || '';
                const toName = npcNameMap.get(rel.to) || rel.to || '';
                const label = rel.label || '';
                const isEditingRel = Boolean(ui.inlineRelEdit && ui.inlineRelEdit.from === rel.from && ui.inlineRelEdit.to === rel.to);
                return `<li class="eg-sbar-relation-item${isEditingRel ? ' is-inline-editing' : ' eg-sbar-rel-editable'}" ${isEditingRel ? '' : `data-sbar-action="start-inline-rel-edit" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}" title="点击修改关系"`} data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}"><span class="eg-sbar-rel-from">${escapeHtml(fromName)}</span><span class="eg-sbar-rel-arrow">→</span><span class="eg-sbar-rel-to">${escapeHtml(toName)}</span><span class="eg-sbar-rel-colon">：</span>${isEditingRel
                    ? `<span class="eg-sbar-inline-edit"><input type="text" class="eg-sbar-input eg-sbar-rel-input" data-sbar-rel-input="1" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}" value="${escapeHtml(label)}" maxlength="80" /><button type="button" class="eg-sbar-mini-btn eg-sbar-save-btn" data-sbar-action="save-inline-rel" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}" title="保存">✓</button><button type="button" class="eg-sbar-mini-btn" data-sbar-action="cancel-inline-rel" title="取消">✕</button></span>`
                    : `<span class="eg-sbar-rel-label">${escapeHtml(label)}</span><button type="button" class="eg-sbar-mini-btn eg-sbar-rel-del-btn" data-sbar-action="delete-rel" data-rel-from="${escapeHtml(rel.from)}" data-rel-to="${escapeHtml(rel.to)}" title="删除关系">🗑</button>`
                }</li>`;
            }).join('');
            return `<div class="eg-sbar-rel-pair-card" data-rel-pair="${escapeHtml(pair.a)}::${escapeHtml(pair.b)}">
              <div class="eg-sbar-rel-pair-head">
                <span class="eg-sbar-rel-pair-title">${escapeHtml(nameA)} ${isBi ? '⇄' : '→'} ${escapeHtml(nameB)}</span>
              </div>
              <ul class="eg-sbar-relation-list">${rowsHtml}</ul>
            </div>`;
        }).join('')}</div>`
        : '<div class="eg-sbar-empty-panel">暂未记录角色间关系变化</div>';
    const relationsHtml = `${pairListHtml}<div class="eg-sbar-rel-footer"><button type="button" class="eg-sbar-card-btn eg-sbar-open-rel-center" data-sbar-action="open-relations-center">在全界面管理全部 →</button></div>`;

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
        ${displayMode === 'floating' ? '<span class="eg-sbar-drag-grip" data-sbar-drag-handle="1" title="按住拖动悬浮状态栏" aria-hidden="true">⋮⋮</span>' : ''}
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
          <button type="button" class="eg-sbar-float-toggle" data-sbar-action="toggle-float-mode" title="${displayMode === 'floating' ? '切换回顶部停靠' : '切换为悬浮窗（避开顶栏美化遮挡）'}" aria-label="${displayMode === 'floating' ? '切换回顶部停靠' : '切换为悬浮窗'}">${displayMode === 'floating' ? '📌' : '🪟'}</button>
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
          ${ui?.errorMessage ? `<div class="eg-sbar-error" data-sbar-error="1" role="alert">${escapeHtml(ui.errorMessage)}</div>` : ''}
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
        onSaveOverridesBatch,
        onClearOverride,
        onUpsertRelation,
        onDeleteRelation,
        onToggleEnabled,
        onToggleDisplayMode
    } = options || {};

    let rootEl = null;
    let listenersBound = false;
    let lastChatId = '';
    let lastViewModel = {
        enabled: true,
        hasActiveChat: false
    };
    let floatingPos = null;
    let dragState = null;
    let suppressClickUntil = 0;
    const uiState = {
        expanded: false,
        displayMode: 'docked',
        activeTab: 'npcs',
        showAllNpcs: false,
        editingNpcId: null,
        inlineEdit: null,
        inlineRelEdit: null,
        errorMessage: '',
        expandedCoreIds: new Set()
    };

    function resolveDisplayMode() {
        return (lastViewModel?.displayMode === 'floating' || uiState.displayMode === 'floating')
            ? 'floating'
            : 'docked';
    }

    function readFloatingPos() {
        try {
            if (typeof localStorage === 'undefined') return null;
            const raw = localStorage.getItem(FLOATING_POS_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (parsed && Number.isFinite(Number(parsed.left)) && Number.isFinite(Number(parsed.top))) {
                return { left: Number(parsed.left), top: Number(parsed.top) };
            }
        } catch { /* ignore */ }
        return null;
    }

    function saveFloatingPos(pos) {
        if (!pos) return;
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(FLOATING_POS_STORAGE_KEY, JSON.stringify({
                    left: Math.round(pos.left),
                    top: Math.round(pos.top)
                }));
            }
        } catch { /* ignore */ }
    }

    function clearFloatingPos() {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.removeItem(FLOATING_POS_STORAGE_KEY);
            }
        } catch { /* ignore */ }
    }

    function getViewportMetrics() {
        const vv = typeof window !== 'undefined' ? window.visualViewport : null;
        const vw = Number(vv?.width)
            || (typeof window !== 'undefined' ? Number(window.innerWidth) : 0)
            || (typeof document !== 'undefined' ? Number(document.documentElement?.clientWidth) : 0)
            || 1280;
        const vh = Number(vv?.height)
            || (typeof window !== 'undefined' ? Number(window.innerHeight) : 0)
            || (typeof document !== 'undefined' ? Number(document.documentElement?.clientHeight) : 0)
            || 800;
        return { vw, vh };
    }

    function getSafeInsets() {
        try {
            if (typeof window === 'undefined' || typeof getComputedStyle !== 'function' || !document?.documentElement) {
                return { safeTop: 0, safeBottom: 0, safeLeft: 0, safeRight: 0 };
            }
            const cs = getComputedStyle(document.documentElement);
            const parseInset = (prop) => Math.max(0, parseFloat(cs.getPropertyValue(prop)) || 0);
            return {
                safeTop: parseInset('--safe-top') || parseInset('--eg-safe-top'),
                safeBottom: parseInset('--safe-bottom') || parseInset('--eg-safe-bottom'),
                safeLeft: parseInset('--safe-left') || parseInset('--eg-safe-left'),
                safeRight: parseInset('--safe-right') || parseInset('--eg-safe-right')
            };
        } catch {
            return { safeTop: 0, safeBottom: 0, safeLeft: 0, safeRight: 0 };
        }
    }

    function getBarDimensions(vw) {
        const barEl = rootEl?.querySelector?.('.eg-sbar-bar') || rootEl;
        const barRect = typeof barEl?.getBoundingClientRect === 'function' ? barEl.getBoundingClientRect() : null;
        const rootRect = typeof rootEl?.getBoundingClientRect === 'function' ? rootEl.getBoundingClientRect() : null;
        const barWidth = (barRect?.width > 0 ? barRect.width : 0)
            || (rootRect?.width > 0 ? rootRect.width : 0)
            || Number(rootEl?.offsetWidth)
            || Math.min(Math.max(200, vw - 24), 480);
        const barHeight = (barRect?.height > 0 ? barRect.height : 0)
            || (rootRect?.height > 0 ? rootRect.height : 0)
            || Number(barEl?.offsetHeight)
            || 36;
        return { barWidth, barHeight };
    }

    function applyFloatingPosition(posOverride = null) {
        if (!rootEl) return;
        const mode = resolveDisplayMode();
        if (mode !== 'floating') {
            rootEl.classList?.remove('eg-sbar-floating', 'eg-sbar-dragging', 'eg-sbar-drop-up');
            if (rootEl.dataset) rootEl.dataset.displayMode = 'docked';
            if (rootEl.style) {
                rootEl.style.left = '';
                rootEl.style.top = '';
            }
            return;
        }
        rootEl.classList?.add('eg-sbar-floating');
        if (rootEl.dataset) rootEl.dataset.displayMode = 'floating';
        const { vw, vh } = getViewportMetrics();
        const insets = getSafeInsets();
        const { barWidth, barHeight } = getBarDimensions(vw);
        let rawPos = posOverride || floatingPos || readFloatingPos();
        if (!rawPos) {
            rawPos = {
                left: Math.max(12, Math.round((vw - barWidth) / 2)),
                top: Math.max(76, insets.safeTop + 64)
            };
        }
        const clamped = clampFloatingBarPos(rawPos.left, rawPos.top, vw, vh, barWidth, barHeight, insets);
        floatingPos = clamped;
        if (rootEl.style) {
            rootEl.style.left = `${clamped.left}px`;
            rootEl.style.top = `${clamped.top}px`;
        }
        const shouldDropUp = Boolean(uiState.expanded && clamped.top > vh * 0.55);
        rootEl.classList?.toggle('eg-sbar-drop-up', shouldDropUp);
    }

    function formatSaveError(res, fallback = '保存失败，请确认当前聊天已加载') {
        if (res?.reason === 'backfill_running') return '正在执行记忆补缺，请稍后再改';
        if (typeof res?.message === 'string' && res.message.trim()) return res.message.trim();
        return fallback;
    }

    function focusStatusBarInput(inp) {
        if (!inp) return;
        try {
            inp.focus?.();
            if (typeof inp.value === 'string' && typeof inp.setSelectionRange === 'function') {
                inp.setSelectionRange(inp.value.length, inp.value.length);
            }
        } catch {}
    }

    function isInputFocusedInRoot() {
        if (!rootEl) return false;
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (!active) return false;
        const tag = String(active.tagName || '').toUpperCase();
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
        return containsNode(rootEl, active);
    }

    function collectSbarInputs() {
        if (!rootEl) return [];
        const checkList = [];
        if (typeof rootEl.querySelectorAll === 'function') {
            try {
                for (const item of rootEl.querySelectorAll('input[data-sbar-input]')) checkList.push(item);
            } catch { /* ignore */ }
        }
        if (checkList.length === 0 && Array.isArray(rootEl.children)) {
            const walk = (node) => {
                if (!node) return;
                if (node.tagName === 'INPUT' && readAttr(node, 'sbarInput', 'data-sbar-input')) checkList.push(node);
                if (Array.isArray(node.children)) {
                    for (const c of node.children) walk(c);
                }
            };
            walk(rootEl);
        }
        return checkList;
    }

    function collectBatchPatch(npcId) {
        if (!rootEl || !npcId) return {};
        const patch = {};
        for (const inp of collectSbarInputs()) {
            const iNpc = readAttr(inp, 'npcId', 'data-npc-id');
            const iField = readAttr(inp, 'sbarField', 'data-sbar-field') || readAttr(inp, 'sbarInput', 'data-sbar-input');
            if (iNpc !== npcId || !iField) continue;
            const val = typeof inp.value === 'string' ? inp.value : String(inp.value ?? '');
            const initVal = readAttr(inp, 'initialValue', 'data-initial-value');
            if (val !== initVal) {
                patch[iField] = val;
            }
        }
        return patch;
    }

    function restoreBatchDrafts(npcId, drafts) {
        if (!rootEl || !npcId || !drafts || Object.keys(drafts).length === 0) return;
        for (const inp of collectSbarInputs()) {
            const iNpc = readAttr(inp, 'npcId', 'data-npc-id');
            const iField = readAttr(inp, 'sbarField', 'data-sbar-field') || readAttr(inp, 'sbarInput', 'data-sbar-input');
            if (iNpc !== npcId || !iField) continue;
            if (Object.prototype.hasOwnProperty.call(drafts, iField)) {
                inp.value = drafts[iField];
            }
        }
    }

    function findInlineInputValue(npcId, field) {
        if (!rootEl) return '';
        const checkList = [];
        if (typeof rootEl.querySelectorAll === 'function') {
            try {
                for (const item of rootEl.querySelectorAll('input[data-sbar-inline-input]')) checkList.push(item);
            } catch { /* ignore */ }
        }
        for (const inp of checkList) {
            const iNpc = readAttr(inp, 'npcId', 'data-npc-id');
            const iField = readAttr(inp, 'sbarField', 'data-sbar-field') || readAttr(inp, 'sbarInlineInput', 'data-sbar-inline-input');
            if (iNpc === npcId && iField === field) {
                return typeof inp.value === 'string' ? inp.value : String(inp.value ?? '');
            }
        }
        return '';
    }

    function findInlineRelInputValue(from, to) {
        if (!rootEl) return '';
        const checkList = [];
        if (typeof rootEl.querySelectorAll === 'function') {
            try {
                for (const item of rootEl.querySelectorAll('input[data-sbar-rel-input]')) checkList.push(item);
            } catch { /* ignore */ }
        }
        for (const inp of checkList) {
            const iFrom = readAttr(inp, 'relFrom', 'data-rel-from');
            const iTo = readAttr(inp, 'relTo', 'data-rel-to');
            if (iFrom === from && iTo === to) {
                return typeof inp.value === 'string' ? inp.value : String(inp.value ?? '');
            }
        }
        return '';
    }

    function syncVisibilityAndRender(force = false) {
        if (!rootEl) return;
        const vm = extractNormalizedViewModel(lastViewModel);
        const visible = Boolean(vm.enabled && vm.hasActiveChat);
        if (!visible) {
            uiState.expanded = false;
            uiState.editingNpcId = null;
            uiState.inlineEdit = null;
            uiState.inlineRelEdit = null;
            uiState.errorMessage = '';
        }
        rootEl.hidden = !visible;
        if (typeof rootEl.setAttribute === 'function' && typeof rootEl.removeAttribute === 'function') {
            if (!visible) rootEl.setAttribute('hidden', '');
            else rootEl.removeAttribute('hidden');
        }
        rootEl.dataset.expanded = uiState.expanded ? 'true' : 'false';
        rootEl.dataset.activeTab = uiState.activeTab;
        const isEditing = Boolean(uiState.editingNpcId || uiState.inlineEdit || uiState.inlineRelEdit || isInputFocusedInRoot());
        if (visible && force !== true && isEditing && rootEl.innerHTML) {
            applyFloatingPosition();
            return;
        }
        rootEl.innerHTML = renderStatusBarHtml(lastViewModel, uiState);
        applyFloatingPosition();
    }

    async function handleRootClick(ev) {
        if (!rootEl) return;
        if (Date.now() < suppressClickUntil) {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            return;
        }
        const actionEl = findActionNode(ev?.target, rootEl);
        if (!actionEl) return;
        const action = readAttr(actionEl, 'sbarAction', 'data-sbar-action') || readAttr(actionEl, 'action', 'data-action');
        if (!action) return;

        if (action === 'toggle-float-mode') {
            ev?.stopPropagation?.();
            const nextMode = resolveDisplayMode() === 'floating' ? 'docked' : 'floating';
            uiState.displayMode = nextMode;
            if (lastViewModel && typeof lastViewModel === 'object' && 'displayMode' in lastViewModel) {
                lastViewModel = { ...lastViewModel, displayMode: nextMode };
            }
            if (typeof onToggleDisplayMode === 'function') {
                await onToggleDisplayMode(nextMode);
            }
            syncVisibilityAndRender(true);
            return;
        }

        if (action === 'toggle-expand') {
            uiState.expanded = !uiState.expanded;
            uiState.errorMessage = '';
            if (!uiState.expanded) {
                uiState.editingNpcId = null;
                uiState.inlineEdit = null;
                uiState.inlineRelEdit = null;
            }
            syncVisibilityAndRender(true);
            return;
        }

        if (action === 'select-npc-chip' || action === 'select-protagonist-chip') {
            uiState.activeTab = 'npcs';
            uiState.expanded = true;
            syncVisibilityAndRender(true);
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

        if (action === 'open-relations-center') {
            if (typeof onOpenMemoryPanel === 'function') {
                await onOpenMemoryPanel('', 'relations');
            }
            return;
        }

        if (action === 'switch-tab') {
            const nextTab = readAttr(actionEl, 'sbarTab', 'data-sbar-tab');
            if (VALID_TABS.has(nextTab)) {
                uiState.activeTab = nextTab;
                uiState.inlineEdit = null;
                uiState.inlineRelEdit = null;
                uiState.errorMessage = '';
                syncVisibilityAndRender(true);
            }
            return;
        }

        if (action === 'set-npc-scope') {
            const scope = readAttr(actionEl, 'sbarScope', 'data-sbar-scope');
            uiState.showAllNpcs = scope === 'all';
            syncVisibilityAndRender(true);
            return;
        }

        if (action === 'toggle-edit') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            if (!npcId) return;
            uiState.inlineEdit = null;
            uiState.errorMessage = '';
            uiState.editingNpcId = uiState.editingNpcId === npcId ? null : npcId;
            syncVisibilityAndRender(true);
            if (uiState.editingNpcId && typeof rootEl.querySelectorAll === 'function') {
                const inputs = [...rootEl.querySelectorAll('input[data-sbar-input]')];
                const firstInp = inputs.find(inp => readAttr(inp, 'npcId', 'data-npc-id') === uiState.editingNpcId);
                focusStatusBarInput(firstInp);
            }
            return;
        }

        if (action === 'start-inline-edit') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            const field = readAttr(actionEl, 'sbarField', 'data-sbar-field');
            if (!npcId || !field) return;
            uiState.editingNpcId = null;
            uiState.errorMessage = '';
            uiState.inlineEdit = { npcId, field };
            syncVisibilityAndRender(true);
            if (typeof rootEl.querySelectorAll === 'function') {
                const inputs = [...rootEl.querySelectorAll('input[data-sbar-inline-input]')];
                const targetInp = inputs.find(inp =>
                    readAttr(inp, 'npcId', 'data-npc-id') === npcId &&
                    (readAttr(inp, 'sbarField', 'data-sbar-field') || readAttr(inp, 'sbarInlineInput', 'data-sbar-inline-input')) === field
                );
                focusStatusBarInput(targetInp);
            }
            return;
        }

        if (action === 'cancel-inline-edit') {
            uiState.inlineEdit = null;
            uiState.errorMessage = '';
            syncVisibilityAndRender(true);
            return;
        }

        if (action === 'save-inline-override') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            const field = readAttr(actionEl, 'sbarField', 'data-sbar-field');
            if (!npcId || !field) return;
            const val = findInlineInputValue(npcId, field);
            if (typeof onSaveOverride === 'function') {
                const res = await onSaveOverride(npcId, field, val);
                if (res?.ok !== false) {
                    uiState.inlineEdit = null;
                    uiState.errorMessage = '';
                    syncVisibilityAndRender(true);
                } else {
                    uiState.errorMessage = formatSaveError(res);
                    syncVisibilityAndRender(true);
                }
            } else {
                uiState.inlineEdit = null;
                uiState.errorMessage = '';
                syncVisibilityAndRender(true);
            }
            return;
        }

        if (action === 'save-override') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            const field = readAttr(actionEl, 'sbarField', 'data-sbar-field');
            if (!npcId || !field) return;
            const patch = uiState.editingNpcId ? collectBatchPatch(npcId) : null;
            const patchKeys = patch ? Object.keys(patch) : [];
            if (uiState.editingNpcId && patchKeys.length > 1 && typeof onSaveOverridesBatch === 'function') {
                const res = await onSaveOverridesBatch(npcId, patch);
                if (res?.ok !== false) {
                    uiState.editingNpcId = null;
                    uiState.errorMessage = '';
                    syncVisibilityAndRender(true);
                } else {
                    uiState.errorMessage = formatSaveError(res);
                    syncVisibilityAndRender(true);
                }
                return;
            }
            const val = findFieldInputValue(rootEl, npcId, field);
            if (typeof onSaveOverride === 'function') {
                const res = await onSaveOverride(npcId, field, val);
                if (res?.ok !== false) {
                    uiState.editingNpcId = null;
                    uiState.errorMessage = '';
                    syncVisibilityAndRender(true);
                } else {
                    uiState.errorMessage = formatSaveError(res);
                    syncVisibilityAndRender(true);
                }
            }
            return;
        }

        if (action === 'save-overrides-batch') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            if (!npcId) return;
            const patch = collectBatchPatch(npcId);
            if (Object.keys(patch).length === 0) {
                uiState.editingNpcId = null;
                uiState.errorMessage = '';
                syncVisibilityAndRender(true);
                return;
            }
            let res = { ok: true };
            if (typeof onSaveOverridesBatch === 'function') {
                res = await onSaveOverridesBatch(npcId, patch);
            } else if (typeof onSaveOverride === 'function') {
                for (const [field, val] of Object.entries(patch)) {
                    const step = await onSaveOverride(npcId, field, val);
                    if (step?.ok === false) res = step;
                }
            }
            if (res?.ok !== false) {
                uiState.editingNpcId = null;
                uiState.errorMessage = '';
                syncVisibilityAndRender(true);
            } else {
                uiState.errorMessage = formatSaveError(res);
                syncVisibilityAndRender(true);
            }
            return;
        }

        if (action === 'clear-override') {
            const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
            const field = readAttr(actionEl, 'sbarField', 'data-sbar-field');
            if (!npcId || !field) return;
            const otherDrafts = {};
            if (uiState.editingNpcId === npcId) {
                const preDrafts = collectBatchPatch(npcId);
                for (const [k, v] of Object.entries(preDrafts)) {
                    if (k !== field) otherDrafts[k] = v;
                }
            }
            const hasOtherDrafts = Object.keys(otherDrafts).length > 0;
            if (typeof onClearOverride === 'function') {
                const res = await onClearOverride(npcId, field);
                if (res?.ok !== false) {
                    if (!hasOtherDrafts) {
                        uiState.editingNpcId = null;
                    }
                    uiState.inlineEdit = null;
                    uiState.errorMessage = '';
                    syncVisibilityAndRender(true);
                    if (hasOtherDrafts) {
                        restoreBatchDrafts(npcId, otherDrafts);
                    }
                } else {
                    uiState.errorMessage = formatSaveError(res, '恢复失败，请确认当前聊天已加载');
                    syncVisibilityAndRender(true);
                    if (hasOtherDrafts) {
                        restoreBatchDrafts(npcId, otherDrafts);
                    }
                }
            }
            return;
        }

        if (action === 'start-inline-rel-edit') {
            const from = readAttr(actionEl, 'relFrom', 'data-rel-from');
            const to = readAttr(actionEl, 'relTo', 'data-rel-to');
            if (!from || !to) return;
            uiState.errorMessage = '';
            uiState.inlineRelEdit = { from, to };
            syncVisibilityAndRender(true);
            if (typeof rootEl.querySelectorAll === 'function') {
                const inputs = [...rootEl.querySelectorAll('input[data-sbar-rel-input]')];
                const targetInp = inputs.find(inp =>
                    readAttr(inp, 'relFrom', 'data-rel-from') === from &&
                    readAttr(inp, 'relTo', 'data-rel-to') === to
                ) || inputs[0];
                focusStatusBarInput(targetInp);
            }
            return;
        }

        if (action === 'cancel-inline-rel') {
            uiState.inlineRelEdit = null;
            uiState.errorMessage = '';
            syncVisibilityAndRender(true);
            return;
        }

        if (action === 'save-inline-rel') {
            const from = readAttr(actionEl, 'relFrom', 'data-rel-from');
            const to = readAttr(actionEl, 'relTo', 'data-rel-to');
            if (!from || !to) return;
            const label = findInlineRelInputValue(from, to).trim();
            if (!label) {
                uiState.errorMessage = '关系说明不能为空';
                syncVisibilityAndRender(true);
                return;
            }
            if (typeof onUpsertRelation === 'function') {
                const res = await onUpsertRelation(from, to, label);
                if (res?.ok !== false) {
                    uiState.inlineRelEdit = null;
                    uiState.errorMessage = '';
                    syncVisibilityAndRender(true);
                } else {
                    uiState.errorMessage = formatSaveError(res);
                    syncVisibilityAndRender(true);
                }
            } else {
                uiState.inlineRelEdit = null;
                uiState.errorMessage = '';
                syncVisibilityAndRender(true);
            }
            return;
        }

        if (action === 'delete-rel') {
            const from = readAttr(actionEl, 'relFrom', 'data-rel-from');
            const to = readAttr(actionEl, 'relTo', 'data-rel-to');
            if (!from || !to) return;
            if (typeof onDeleteRelation === 'function') {
                const res = await onDeleteRelation(from, to);
                if (res?.ok !== false) {
                    uiState.inlineRelEdit = null;
                    uiState.errorMessage = '';
                    syncVisibilityAndRender(true);
                } else {
                    uiState.errorMessage = formatSaveError(res, '删除失败，请确认当前聊天已加载');
                    syncVisibilityAndRender(true);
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
            syncVisibilityAndRender(true);
            return;
        }

        if (action === 'disable-status-bar') {
            uiState.expanded = false;
            uiState.editingNpcId = null;
            uiState.inlineEdit = null;
            uiState.inlineRelEdit = null;
            uiState.errorMessage = '';
            if (typeof onToggleEnabled === 'function') {
                await onToggleEnabled(false);
            }
            syncVisibilityAndRender(true);
        }
    }

    function handleRootKeydown(ev) {
        if (!ev) return;
        const targetTag = String(ev.target?.tagName || '').toUpperCase();
        if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') {
            ev.stopPropagation?.();
        }
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Escape' && (uiState.inlineEdit || uiState.inlineRelEdit || uiState.editingNpcId)) {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            uiState.inlineEdit = null;
            uiState.inlineRelEdit = null;
            uiState.editingNpcId = null;
            uiState.errorMessage = '';
            syncVisibilityAndRender(true);
            return;
        }
        if (ev.key === 'Enter' && ev.target) {
            const isRelInput = Boolean(readAttr(ev.target, 'sbarRelInput', 'data-sbar-rel-input'));
            if (isRelInput) {
                const from = readAttr(ev.target, 'relFrom', 'data-rel-from');
                const to = readAttr(ev.target, 'relTo', 'data-rel-to');
                const label = (typeof ev.target.value === 'string' ? ev.target.value : '').trim();
                if (from && to && !label) {
                    ev.preventDefault?.();
                    uiState.errorMessage = '关系说明不能为空';
                    syncVisibilityAndRender(true);
                    return;
                }
                if (from && to && label && typeof onUpsertRelation === 'function') {
                    ev.preventDefault?.();
                    void Promise.resolve(onUpsertRelation(from, to, label)).then(res => {
                        if (res?.ok !== false) {
                            uiState.inlineRelEdit = null;
                            uiState.errorMessage = '';
                            syncVisibilityAndRender(true);
                        } else {
                            uiState.errorMessage = formatSaveError(res);
                            syncVisibilityAndRender(true);
                        }
                    });
                }
                return;
            }
            const isInlineInput = Boolean(readAttr(ev.target, 'sbarInlineInput', 'data-sbar-inline-input'));
            const inputField = readAttr(ev.target, 'sbarField', 'data-sbar-field') || readAttr(ev.target, 'sbarInput', 'data-sbar-input') || readAttr(ev.target, 'sbarInlineInput', 'data-sbar-inline-input');
            const npcId = readAttr(ev.target, 'npcId', 'data-npc-id');
            if (inputField && npcId) {
                const patch = (!isInlineInput && uiState.editingNpcId) ? collectBatchPatch(npcId) : null;
                const patchKeys = patch ? Object.keys(patch) : [];
                if (!isInlineInput && uiState.editingNpcId && patchKeys.length > 1 && typeof onSaveOverridesBatch === 'function') {
                    ev.preventDefault?.();
                    void Promise.resolve(onSaveOverridesBatch(npcId, patch)).then(res => {
                        if (res?.ok !== false) {
                            uiState.editingNpcId = null;
                            uiState.errorMessage = '';
                            syncVisibilityAndRender(true);
                        } else {
                            uiState.errorMessage = formatSaveError(res);
                            syncVisibilityAndRender(true);
                        }
                    });
                    return;
                }
                if (typeof onSaveOverride === 'function') {
                    ev.preventDefault?.();
                    const val = typeof ev.target.value === 'string' ? ev.target.value : '';
                    void Promise.resolve(onSaveOverride(npcId, inputField, val)).then(res => {
                        if (res?.ok !== false) {
                            if (isInlineInput) uiState.inlineEdit = null;
                            else uiState.editingNpcId = null;
                            uiState.errorMessage = '';
                            syncVisibilityAndRender(true);
                        } else {
                            uiState.errorMessage = formatSaveError(res);
                            syncVisibilityAndRender(true);
                        }
                    });
                    return;
                }
            }
        }
        if ((ev.key === 'Enter' || ev.key === ' ') && ev.target && rootEl) {
            const actionEl = findActionNode(ev.target, rootEl);
            const actionName = actionEl ? readAttr(actionEl, 'sbarAction', 'data-sbar-action') : '';
            if (actionName === 'toggle-core-expand') {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                const coreKey = readAttr(actionEl, 'coreKey', 'data-core-key') || readAttr(actionEl, 'factId', 'data-fact-id');
                if (coreKey) {
                    if (uiState.expandedCoreIds.has(coreKey)) uiState.expandedCoreIds.delete(coreKey);
                    else uiState.expandedCoreIds.add(coreKey);
                    syncVisibilityAndRender(true);
                }
            } else if (actionName === 'start-inline-edit' && ev.key === 'Enter') {
                ev.preventDefault?.();
                const npcId = readAttr(actionEl, 'npcId', 'data-npc-id');
                const field = readAttr(actionEl, 'sbarField', 'data-sbar-field');
                if (npcId && field) {
                    uiState.editingNpcId = null;
                    uiState.errorMessage = '';
                    uiState.inlineEdit = { npcId, field };
                    syncVisibilityAndRender(true);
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
            uiState.inlineEdit = null;
            uiState.inlineRelEdit = null;
            syncVisibilityAndRender(true);
        }
    }

    function handleDocumentKeydown(ev) {
        if (!uiState.expanded || !rootEl || rootEl.hidden) return;
        if (ev?.isComposing || ev?.keyCode === 229) return;
        if (ev?.key === 'Escape') {
            if (uiState.inlineEdit || uiState.inlineRelEdit || uiState.editingNpcId) {
                uiState.inlineEdit = null;
                uiState.inlineRelEdit = null;
                uiState.editingNpcId = null;
                uiState.errorMessage = '';
                syncVisibilityAndRender(true);
                return;
            }
            uiState.expanded = false;
            uiState.editingNpcId = null;
            syncVisibilityAndRender(true);
        }
    }

    function isInsideFloatingBar(target) {
        let cur = target;
        while (cur) {
            if (cur.classList?.contains?.('eg-sbar-bar')
                || cur.dataset?.sbarCollapsedBar
                || cur.getAttribute?.('data-sbar-collapsed-bar')) {
                return true;
            }
            if (cur === rootEl) break;
            cur = cur.parentElement || cur.parentNode || null;
        }
        return false;
    }

    function isDragBlockedTarget(target) {
        let cur = target;
        while (cur) {
            if (cur.dataset?.sbarDragHandle || cur.getAttribute?.('data-sbar-drag-handle')) {
                return false;
            }
            const tag = String(cur.tagName || '').toUpperCase();
            if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'A') {
                return true;
            }
            if (cur === rootEl) break;
            cur = cur.parentElement || cur.parentNode || null;
        }
        return false;
    }

    function handleRootPointerDown(ev) {
        if (!rootEl || resolveDisplayMode() !== 'floating') return;
        if (ev?.pointerType === 'mouse' && ev?.button !== 0) return;
        if (!isInsideFloatingBar(ev?.target) || isDragBlockedTarget(ev?.target)) return;
        if (!floatingPos) {
            applyFloatingPosition();
        }
        const styleLeft = parseFloat(rootEl.style?.left);
        const styleTop = parseFloat(rootEl.style?.top);
        dragState = {
            pointerId: ev?.pointerId,
            startX: Number(ev?.clientX) || 0,
            startY: Number(ev?.clientY) || 0,
            originLeft: floatingPos?.left ?? (Number.isFinite(styleLeft) ? styleLeft : 12),
            originTop: floatingPos?.top ?? (Number.isFinite(styleTop) ? styleTop : 76),
            dragging: false
        };
        try { rootEl.setPointerCapture?.(ev.pointerId); } catch {}
    }

    function handlePointerMove(ev) {
        if (!dragState) return;
        if (ev?.pointerId !== undefined && dragState.pointerId !== undefined && ev.pointerId !== dragState.pointerId) return;
        const dx = (Number(ev?.clientX) || 0) - dragState.startX;
        const dy = (Number(ev?.clientY) || 0) - dragState.startY;
        if (!dragState.dragging) {
            if (Math.hypot(dx, dy) < 6) return;
            dragState.dragging = true;
            rootEl?.classList?.add('eg-sbar-dragging');
        }
        ev?.preventDefault?.();
        applyFloatingPosition({
            left: dragState.originLeft + dx,
            top: dragState.originTop + dy
        });
    }

    function handlePointerEnd(ev) {
        if (!dragState) return;
        if (ev?.pointerId !== undefined && dragState.pointerId !== undefined && ev.pointerId !== dragState.pointerId) return;
        const wasDragging = dragState.dragging;
        const pointerId = dragState.pointerId;
        dragState = null;
        rootEl?.classList?.remove('eg-sbar-dragging');
        try { rootEl?.releasePointerCapture?.(pointerId); } catch {}
        if (wasDragging) {
            suppressClickUntil = Date.now() + 250;
            if (floatingPos) {
                saveFloatingPos(floatingPos);
            }
        }
    }

    function handleViewportResize() {
        if (resolveDisplayMode() === 'floating' && rootEl && !rootEl.hidden) {
            applyFloatingPosition();
        }
    }

    function bindGlobalListeners() {
        if (listenersBound) return;
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('click', handleDocumentClickOutside, true);
            document.addEventListener('keydown', handleDocumentKeydown);
            listenersBound = true;
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('pointermove', handlePointerMove);
            window.addEventListener('pointerup', handlePointerEnd);
            window.addEventListener('pointercancel', handlePointerEnd);
            window.addEventListener('resize', handleViewportResize);
            window.visualViewport?.addEventListener?.('resize', handleViewportResize);
        }
    }

    function unbindGlobalListeners() {
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('click', handleDocumentClickOutside, true);
            document.removeEventListener('keydown', handleDocumentKeydown);
        }
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('pointermove', handlePointerMove);
            window.removeEventListener('pointerup', handlePointerEnd);
            window.removeEventListener('pointercancel', handlePointerEnd);
            window.removeEventListener('resize', handleViewportResize);
            window.visualViewport?.removeEventListener?.('resize', handleViewportResize);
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
            rootEl.addEventListener?.('pointerdown', handleRootPointerDown);
        }

        if (rootEl.parentElement !== parent) {
            if (typeof parent.insertBefore === 'function') {
                parent.insertBefore(rootEl, chatEl);
            } else if (typeof parent.appendChild === 'function') {
                parent.appendChild(rootEl);
            }
        }

        bindGlobalListeners();
        syncVisibilityAndRender(true);
        return true;
    }

    function update(viewModel = {}) {
        const nextVm = viewModel && typeof viewModel === 'object' ? viewModel : {};
        const nextChatId = typeof nextVm.chatId === 'string' ? nextVm.chatId : '';
        if (nextChatId !== lastChatId) {
            if (lastChatId !== '') {
                uiState.expanded = false;
                uiState.editingNpcId = null;
                uiState.inlineEdit = null;
                uiState.inlineRelEdit = null;
                uiState.errorMessage = '';
                uiState.expandedCoreIds.clear();
            }
            lastChatId = nextChatId;
        }
        lastViewModel = nextVm;
        if (nextVm.displayMode === 'floating' || nextVm.displayMode === 'docked') {
            uiState.displayMode = nextVm.displayMode;
        }
        if (!rootEl) {
            mount();
        } else {
            syncVisibilityAndRender();
        }
    }

    function collapse() {
        if (uiState.expanded || uiState.editingNpcId || uiState.inlineEdit || uiState.inlineRelEdit || uiState.errorMessage) {
            uiState.expanded = false;
            uiState.editingNpcId = null;
            uiState.inlineEdit = null;
            uiState.inlineRelEdit = null;
            uiState.errorMessage = '';
            syncVisibilityAndRender(true);
        }
    }

    function expand(tab) {
        if (tab && VALID_TABS.has(tab)) {
            uiState.activeTab = tab;
        }
        uiState.expanded = true;
        syncVisibilityAndRender(true);
    }

    function resetFloatingPosition() {
        clearFloatingPos();
        floatingPos = null;
        if (resolveDisplayMode() === 'floating' && rootEl) {
            applyFloatingPosition();
        }
    }

    function unmount() {
        unbindGlobalListeners();
        dragState = null;
        if (rootEl) {
            rootEl.removeEventListener?.('click', handleRootClick);
            rootEl.removeEventListener?.('keydown', handleRootKeydown);
            rootEl.removeEventListener?.('pointerdown', handleRootPointerDown);
            if (typeof rootEl.remove === 'function') {
                rootEl.remove();
            } else if (rootEl.parentElement && typeof rootEl.parentElement.removeChild === 'function') {
                rootEl.parentElement.removeChild(rootEl);
            }
        }
        rootEl = null;
        uiState.expanded = false;
        uiState.editingNpcId = null;
        uiState.inlineEdit = null;
        uiState.inlineRelEdit = null;
        uiState.expandedCoreIds.clear();
    }

    return {
        mount,
        unmount,
        update,
        collapse,
        expand,
        resetFloatingPosition,
        getUiState: () => ({ ...uiState, displayMode: resolveDisplayMode(), expandedCoreIds: [...uiState.expandedCoreIds] }),
        getRootElement: () => rootEl
    };
}
