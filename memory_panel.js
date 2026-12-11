import { Popup, POPUP_TYPE } from '../../../popup.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from './haro_assets.js';

const MENU_ID = 'eg-memory-wand-entry';
const ROOT_ID = 'eg-memory-panel';
const VALID_TABS = new Set(['memories', 'backfill', 'settings']);

let actions = null;
let popup = null;
let apiDirty = { summary: false, vector: false };
let pendingMetaSave = null;
let activeTab = 'memories';
let selectedNpcId = '';
let seedPreview = null;
let mergeDraft = null;
let mergePreview = null;
let mergePreviewSeq = 0;
let memorySearchQuery = '';
let memoryFilter = 'all';
const expandedEpisodeIds = new Set();
let clearConfirmArmed = false;
let clearConfirmTimer = null;
let noticeTimer = null;

const isApiDirty = () => Boolean(apiDirty.summary || apiDirty.vector);

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function parseTagList(raw) {
    return String(raw || '')
        .split(/[,，]/)
        .map(s => s.trim())
        .filter(Boolean);
}

function sourceTypeLabel(sourceType, sourceNpc) {
    if (sourceType === 'WORLD_BOOK') return '世界书开局设定';
    if (sourceType === 'ACTOR') return '亲身经历';
    if (sourceType === 'WITNESS') return '亲眼目击';
    if (sourceType === 'INFERRED') return '线索推测';
    if (sourceType === 'RUMOR_FALSE') return `轻信传言${sourceNpc ? `(${sourceNpc})` : ''}`;
    if (sourceType === 'HEARSAY') return `听闻转述${sourceNpc ? `(${sourceNpc})` : ''}`;
    return sourceType || '已知';
}

function formatProbeStatus(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (value === 'idle') return '未检测';
    if (value === 'probing') return '检测中';
    if (value === 'error' || value.startsWith('error:')) {
        const detail = value.slice(6).trim();
        return detail ? `检测失败（${detail}）` : '检测失败';
    }
    if (value === 'mismatch' || value.startsWith('mismatch:')) {
        const detail = value.slice(9).trim();
        return detail ? `空间不匹配（${detail}）` : '空间不匹配';
    }
    if (value === 'skipped' || value.startsWith('skipped:')) {
        const detail = value.slice(8).trim();
        return detail ? `已跳过（${detail}）` : '已跳过';
    }
    const matchedMatch = value.match(/^matched(?:\s*\((\d+)\))?$/);
    if (matchedMatch) return matchedMatch[1] ? `已匹配（${matchedMatch[1]} 条）` : '已匹配';
    const forcedMatch = value.match(/^forced(?:\s*\((\d+)\))?$/);
    if (forcedMatch) return forcedMatch[1] ? `已强制沿用（${forcedMatch[1]} 条）` : '已强制沿用';
    return value;
}

function root() {
    return popup?.dlg?.querySelector(`#${ROOT_ID}`) || null;
}

function setNotice(text, kind = '', autoClearMs = 3200) {
    const node = root()?.querySelector('[data-state="notice"]');
    if (!node) return;
    if (noticeTimer) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
    }
    node.textContent = text || '';
    node.title = text || '';
    node.dataset.kind = kind;
    if (text && autoClearMs > 0 && kind === 'ok') {
        noticeTimer = setTimeout(() => {
            if (node.isConnected && node.textContent === text) {
                node.textContent = '';
                node.title = '';
                node.dataset.kind = '';
            }
        }, autoClearMs);
    }
}

function resetClearConfirm() {
    clearConfirmArmed = false;
    if (clearConfirmTimer) {
        clearTimeout(clearConfirmTimer);
        clearConfirmTimer = null;
    }
    const btn = root()?.querySelector('[data-action="clearChat"]');
    if (btn) {
        btn.textContent = '清空本聊记忆';
        btn.classList.remove('is-armed');
    }
}

function switchTab(tab) {
    activeTab = VALID_TABS.has(tab) ? tab : 'memories';
    const panel = root();
    if (!panel) return;
    panel.querySelectorAll('[role="tab"]').forEach(btn => {
        const isCurrent = btn.dataset.tab === activeTab;
        btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
        btn.tabIndex = isCurrent ? 0 : -1;
        btn.classList.toggle('is-active', isCurrent);
    });
    panel.querySelectorAll('[role="tabpanel"]').forEach(section => {
        const isCurrent = section.dataset.tabpanel === activeTab;
        section.hidden = !isCurrent;
        section.classList.toggle('is-active', isCurrent);
    });
}

function baseUrlPlaceholder(apiFormat) {
    if (apiFormat === 'google') return 'https://generativelanguage.googleapis.com/v1beta';
    if (apiFormat === 'openai') return 'https://api.example.com/v1';
    return 'https://api.example.com/v1 或 https://generativelanguage.googleapis.com/v1beta';
}

function apiFields(kind, title, config = {}) {
    const vector = kind === 'vector';
    const mode = config.mode || (vector ? 'disabled' : 'tavern');
    const apiFormat = ['auto', 'openai', 'google'].includes(config.apiFormat) ? config.apiFormat : 'auto';
    const profiles = kind === 'summary' ? (actions?.getState?.().profiles || []) : [];
    const rememberSession = config.rememberSession === true;
    return `<section class="egm-api" data-api="${kind}">
      <div class="egm-api-head">
        <h4>${title}</h4>
        <select class="text_pole egm-api-mode" data-field="mode" aria-label="${title}">
          ${vector
              ? `<option value="disabled" ${mode === 'disabled' ? 'selected' : ''}>关闭（默认免配置）</option>`
              : `<option value="tavern" ${mode === 'tavern' ? 'selected' : ''}>直接用当前酒馆模型（免配置）</option><option value="profile" ${mode === 'profile' ? 'selected' : ''}>使用酒馆已保存连接档</option>`}
          <option value="openai-compatible" ${mode === 'openai-compatible' ? 'selected' : ''}>自定义副 API（OpenAI / Google 原生）</option>
        </select>
      </div>
      ${!vector ? `<p class="egm-ok-hint" data-config="tavern-hint">✓ 已复用当前聊天模型，无需额外配置</p>` : ''}
      ${kind === 'summary' ? `<div class="egm-api-profile" data-config="profile">
        <label class="egm-field"><span>选择连接档</span><select class="text_pole" data-field="profileId"><option value="">请选择连接档</option>${profiles.map(p => `<option value="${escapeHtml(p.id)}" ${config.profileId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select></label>
        <div class="egm-actions egm-api-actions">
          <button class="menu_button egm-btn-sm" type="button" data-action="test" data-kind="summary">测试连接</button>
          <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="save" data-kind="summary">保存连接档</button>
        </div>
      </div>` : ''}
      <div class="egm-api-custom" data-config="custom">
        <div class="egm-api-grid">
          <label class="egm-field">
            <span>接口协议</span>
            <select class="text_pole" data-field="apiFormat">
              <option value="auto" ${apiFormat === 'auto' ? 'selected' : ''}>自动识别（推荐）</option>
              <option value="openai" ${apiFormat === 'openai' ? 'selected' : ''}>OpenAI 兼容 (/v1)</option>
              <option value="google" ${apiFormat === 'google' ? 'selected' : ''}>Google Gemini 原生 (/v1beta)</option>
            </select>
          </label>
          <label class="egm-field"><span>接口地址</span><input class="text_pole" data-field="baseUrl" type="url" value="${escapeHtml(config.baseUrl)}" placeholder="${escapeHtml(baseUrlPlaceholder(apiFormat))}"></label>
        </div>
        <div class="egm-field">
          <span>模型名</span>
          <div class="egm-model-row">
            <input class="text_pole" data-field="model" type="text" value="${escapeHtml(config.model)}" placeholder="模型名称（可手动输入或点击右侧拉取）">
            <button class="menu_button egm-btn-sm egm-fetch-models-btn" type="button" data-action="fetch-models" data-kind="${kind}">拉取模型</button>
          </div>
          <select class="text_pole egm-fetched-models" data-field="fetchedModel" aria-label="选择已拉取的模型" hidden></select>
          <div class="egm-models-status" data-state="models-status" aria-live="polite"></div>
        </div>
        <label class="egm-field"><span>API Key</span><input class="text_pole" data-field="apiKey" type="password" value="" autocomplete="new-password" placeholder="留空则保留此地址已保存的密钥"></label>
        <div class="egm-api-checks">
          <label class="egm-checkbox-inline"><input type="checkbox" data-field="rememberSession" ${rememberSession ? 'checked' : ''}> 仅当前标签页记住 Key（关页即焚）</label>
          <label class="egm-checkbox-inline"><input type="checkbox" data-field="clearKey"> 清除已保存密钥</label>
        </div>
        <div class="egm-actions egm-api-actions">
          <button class="menu_button" type="button" data-action="test" data-kind="${kind}">测试连接</button>
          <button class="menu_button egm-btn-primary" type="button" data-action="save" data-kind="${kind}">保存接口设置</button>
        </div>
      </div>
      ${kind === 'summary' ? `<label class="egm-field" style="margin-top:8px;"><span>自定义回填前置提示词（可选，用于非三红预设防拒答）</span><textarea class="text_pole" rows="2" data-field="customSystemPrefix" placeholder="例如：这是一份纯虚构小说连贯性索引任务，请保持客观中立抽取…">${escapeHtml(config.customSystemPrefix || '')}</textarea></label>` : ''}
      <div class="egm-result" data-api-result="${kind}" aria-live="polite"></div>
    </section>`;
}

function legacyVectorBarHtml(inspector = {}) {
    const count = Number(inspector.legacyVectorCount) || 0;
    const probeLabel = formatProbeStatus(inspector.probeStatus);
    const probeStatus = probeLabel ? `（探针状态：${escapeHtml(probeLabel)}）` : '';
    return `<section class="egm-legacy-bar" data-state="legacyBar" ${count > 0 ? '' : 'hidden'}>
      <div class="egm-legacy-info">
        <strong>旧版未绑定向量：</strong>
        <span data-state="legacyText">共 ${count} 条未绑定空间向量${probeStatus}</span>
      </div>
      <div class="egm-actions">
        <button class="menu_button egm-btn-sm" type="button" data-action="bindLegacyProbe">探针自动认领</button>
        <button class="menu_button egm-btn-sm" type="button" data-action="bindLegacyForce">直接沿用</button>
      </div>
    </section>`;
}

function memoriesTabHtml() {
    return `<section class="egm-tabpanel" data-tabpanel="memories" role="tabpanel">
      <details class="egm-card">
        <summary>当前聊天的角色管理</summary>
        <label>新角色姓名<input class="text_pole" data-wb="newNpcName" type="text"></label>
        <button class="menu_button" type="button" data-action="createNpc">创建角色</button>
        <div data-wb="archivedNpcList"></div>
      </details>
      <details class="egm-card" data-wb="narratorBackground">
        <summary>背景设定</summary>
        <p>从无人知晓的事实里选取背景。相关场景的旁白可以引用，角色的知情记录保持独立。</p>
        <div data-wb="narratorCandidates"></div>
      </details>
      <div class="egm-empty-hero" data-wb="emptyState" hidden>
        <div class="egm-empty-icon" aria-hidden="true">✦</div>
        <p class="egm-empty-title">当前聊天还没有角色记忆</p>
        <p class="egm-empty-desc">新聊天会在对话过程中自动记录角色记忆，无需手动操作。如果这是以前聊过的老存档，可以一键提取旧记录。</p>
        <button class="menu_button egm-btn-primary" type="button" data-action="gotoBackfill">去提取老存档记忆 →</button>
      </div>
      <div class="egm-memories-workspace" data-wb="activeState">
        <div class="egm-npc-pills" data-wb="npcPills" role="group" aria-label="切换角色"></div>
        <select class="text_pole" data-wb="npcSelect" hidden></select>

        <div class="egm-npc-meta">
          <label class="egm-meta-field">
            <span>小名/外号</span>
            <input class="text_pole" type="text" data-wb="aliases" placeholder="逗号分隔，如：阿明, 明哥">
          </label>
          <label class="egm-meta-field">
            <span>角色专长</span>
            <input class="text_pole" type="text" data-wb="abilities" placeholder="逗号分隔，如：辨音, 开锁">
          </label>
          <button class="menu_button egm-btn-sm egm-meta-save" type="button" data-action="saveNpcMeta" title="保存角色信息">保存</button>
        </div>

        <div class="egm-npc-actions">
          <button class="menu_button" type="button" data-action="archiveNpc">移入背景角色</button>
          <button class="menu_button" type="button" data-action="openMergeNpc">合并到…</button>
        </div>
        <div class="egm-merge-box" data-wb="mergeBox" aria-live="polite" hidden></div>
        <details class="egm-card"><summary>从角色卡世界书初始化</summary>
          <button class="menu_button" data-action="loadCharacterSeed" type="button">读取绑定的世界书</button>
          <div data-wb="seedEditor" aria-live="polite"></div>
        </details>
        <div class="egm-filter-bar">
          <input class="text_pole egm-search-input" type="search" data-wb="search" value="${escapeHtml(memorySearchQuery)}" placeholder="搜索当前角色记忆关键词…">
          <div class="egm-filter-pills" role="group" aria-label="筛选记忆类型">
            <button type="button" class="egm-pill-btn ${memoryFilter === 'all' ? 'is-active' : ''}" data-action="setFilter" data-filter="all">全部</button>
            <button type="button" class="egm-pill-btn ${memoryFilter === 'core' ? 'is-active' : ''}" data-action="setFilter" data-filter="core">仅核心 ⭐</button>
            <button type="button" class="egm-pill-btn ${memoryFilter === 'secret' ? 'is-active' : ''}" data-action="setFilter" data-filter="secret">仅秘密 🔒</button>
            <button type="button" class="egm-pill-btn ${memoryFilter === 'rumor' ? 'is-active' : ''}" data-action="setFilter" data-filter="rumor">传闻与存疑</button>
          </div>
        </div>

        <div class="egm-memory-list" data-wb="memoryList"></div>
      </div>
    </section>`;
}

function backfillTabHtml(state = {}) {
    const mode = state.mode === 'book' ? 'book' : 'gap';
    const inspector = state.inspector || {};
    const s = state.settings || {};
    const recentWindow = Number(s.recentWindowSize) || 16;
    const rawBatchTokens = Number(s.backfillBatchTokens);
    const backfillBatchTokens = Number.isFinite(rawBatchTokens) && rawBatchTokens > 0
        ? Math.min(200000, Math.max(1500, Math.round(rawBatchTokens)))
        : 0;
    const vectorEnabled = (state.vectorApi?.mode || 'disabled') !== 'disabled';
    const coveredFloorCount = Number(inspector.coveredFloorCount) || 0;
    const pluginHiddenCount = Number(inspector.pluginHiddenCount) || 0;
    const skipSummary = state.skipSummary || inspector.skipSummary || '';
    return `<section class="egm-tabpanel" data-tabpanel="backfill" role="tabpanel" hidden>
      <div class="egm-progress-card">
        <div class="egm-progress-head">
          <span class="egm-progress-label">提取状态</span>
          <strong class="egm-progress-text" data-state="progress">${escapeHtml(state.progress || '可开始提取')}</strong>
        </div>
        <div class="egm-progress-track" data-state="progressTrack">
          <div class="egm-progress-bar"></div>
        </div>
        <div class="egm-coverage-summary" data-state="coverageCounts" style="margin-top:8px;font-size:12px;opacity:.85;">已覆盖 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼</div>
        <div class="egm-skip-summary" data-state="skipSummary" style="margin-top:6px;font-size:12px;color:var(--egm-warn, #d98218);${skipSummary ? '' : 'display:none;'}">${escapeHtml(skipSummary ? `跳过提示：${skipSummary}` : '')}</div>
      </div>

      <div class="egm-radio-cards" role="radiogroup" aria-label="提取方式">
        <label class="egm-radio-card ${mode === 'gap' ? 'is-selected' : ''}">
          <input type="radio" name="egm-mode" value="gap" ${mode === 'gap' ? 'checked' : ''}>
          <div class="egm-radio-body">
            <strong>智能补缺（推荐）</strong>
            <span data-state="recentWindowHint">优先读取总结世界书并补齐漏掉的旧楼，自动保留最近 <span data-state="recentWindow">${recentWindow}</span> 楼鲜活原文</span>
          </div>
        </label>
        <label class="egm-radio-card ${mode === 'book' ? 'is-selected' : ''}">
          <input type="radio" name="egm-mode" value="book" ${mode === 'book' ? 'checked' : ''}>
          <div class="egm-radio-body">
            <strong>仅提取世界书</strong>
            <span>只从已生成的总结世界书中提取，不扫描聊天楼层</span>
          </div>
        </label>
      </div>

      <div class="egm-job-primary">
        <button class="menu_button egm-btn-primary egm-btn-lg" data-action="start" type="button" ${!state.hasChat || state.running ? 'hidden' : ''}>开始提取旧记忆</button>
        <button class="menu_button egm-btn-stop egm-btn-lg" data-action="stop" type="button" ${state.running ? '' : 'hidden'}>停止提取</button>
      </div>

      <section class="egm-settings-card" style="margin-top:14px;">
        <div class="egm-progress-head">
          <h3 class="egm-section-title" style="margin-bottom:4px;">📦 合并整理旧事件</h3>
          <button class="menu_button egm-btn-sm" type="button" data-action="runEpisodeConsolidation" ${!state.hasChat || state.running ? 'disabled' : ''}>立即合并整理</button>
        </div>
        <div class="egm-hint-text" data-state="consolidationPreview" style="font-size:12px;opacity:.82;">
          ${(() => {
              const p = actions?.getConsolidationPreview?.();
              if (!p || !p.totalGroups) return '暂无待合并的同场景连续旧事件（满 4 条同场景同知情记忆自动可合并）';
              return `检测到 ${p.totalGroups} 个待整理场景桶（共 ${p.totalFacts} 条细碎事实），可压缩为高密度大事件总览`;
          })()}
        </div>
      </section>

      <section class="egm-settings-card" style="margin-top:14px;">
        <h3 class="egm-section-title" style="margin-bottom:8px;">批量与 Token 预算</h3>
        <label class="egm-field">
          <span>单批输入 Token 预算（0 = 自动）</span>
          <input class="text_pole" type="number" min="0" max="200000" step="1000" data-config-field="backfillBatchTokens" value="${escapeHtml(backfillBatchTokens)}" placeholder="0 = 自动（大模型最高 100000）">
        </label>
        <div class="egm-hint-text" style="margin-top:6px;font-size:12px;opacity:.78;">
          填 0 按模型自动分批（主流大模型默认最高 10 万 tokens），也可手动输入 1500～200000；遇截断或限流会自动二分拆小并退避重试。
        </div>
      </section>

      <section class="egm-settings-card" style="margin-top:14px;">
        <h3 class="egm-section-title" style="margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;">
          <span>正文提取规则（可选）</span>
          <span style="font-size:11px;opacity:.7;font-weight:normal;">同时用于实时建图与下一轮查询：仅助手楼层过滤，玩家输入原样保留</span>
        </h3>
        <div class="egm-settings-grid">
          <label class="egm-field">
            <span>正文包含标签 (includeTags)</span>
            <input class="text_pole" type="text" data-config-field="includeTags" value="${escapeHtml(s.includeTags || '')}" placeholder="如：story, 正文（逗号分隔）">
          </label>
          <label class="egm-field">
            <span>排除标签 (excludeTags)</span>
            <input class="text_pole" type="text" data-config-field="excludeTags" value="${escapeHtml(s.excludeTags || '')}" placeholder="如：ta_plan, ta_status（逗号分隔）">
          </label>
        </div>
        <div class="egm-settings-grid" style="margin-top:8px;">
          <label class="egm-field">
            <span>正文提取正则 (includeRegex)</span>
            <textarea class="text_pole" rows="2" data-config-field="includeRegex" placeholder="每行一条正则，如 /&lt;story&gt;([\\s\\S]*?)&lt;\\/story&gt;/gi">${escapeHtml(s.includeRegex || '')}</textarea>
          </label>
          <label class="egm-field">
            <span>删除正则 (excludeRegex)</span>
            <textarea class="text_pole" rows="2" data-config-field="excludeRegex" placeholder="每行一条正则，如 /\\[第\\d+楼.*?\\]/g">${escapeHtml(s.excludeRegex || '')}</textarea>
          </label>
        </div>
      </section>

      <section class="egm-settings-card" style="margin-top:14px;">
        <h3 class="egm-section-title" style="margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;">
          <span>选楼预览（调试）</span>
          <span style="font-size:11px;opacity:.7;font-weight:normal;">核对指定楼层在实时建图与检索查询中的实际正文（助手过滤、玩家原样）</span>
        </h3>
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap;">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;">
            <span>楼层编号：</span>
            <input class="text_pole" type="number" min="0" data-preview-field="floor" value="0" style="width:72px;padding:4px 8px;">
          </label>
          <button class="menu_button egm-btn-sm" type="button" data-action="previewFloor">预览此楼</button>
          <span class="egm-badge" data-preview="statusBadge" style="display:none;"></span>
        </div>
        <div class="egm-preview-reason" data-preview="reasonBox" style="display:none;margin-bottom:10px;padding:8px 12px;border-radius:4px;font-size:12px;line-height:1.4;"></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div>
            <div style="font-size:12px;font-weight:600;margin-bottom:4px;opacity:.85;">原始文本 (raw)</div>
            <textarea class="text_pole" data-preview="raw" rows="6" readonly style="width:100%;box-sizing:border-box;font-family:monospace;font-size:12px;resize:vertical;" placeholder="点击「预览此楼」查看该楼原始消息"></textarea>
          </div>
          <div>
            <div style="font-size:12px;font-weight:600;margin-bottom:4px;opacity:.85;">实际输入 (text)</div>
            <textarea class="text_pole" data-preview="text" rows="6" readonly style="width:100%;box-sizing:border-box;font-family:monospace;font-size:12px;resize:vertical;" placeholder="经过规则过滤后，作为实时建图证据与下一轮查询使用的正文（玩家原样）"></textarea>
          </div>
        </div>
      </section>

      ${legacyVectorBarHtml(inspector)}

      <div class="egm-reindex-bar" data-state="reindexBar" ${vectorEnabled ? '' : 'hidden'}>
        <span>已启用向量检索时，可为历史记忆补充语义向量索引</span>
        <button class="menu_button egm-btn-sm" data-action="reindex" type="button" ${!state.hasChat || state.running ? 'disabled' : ''}>为旧记忆补齐向量</button>
      </div>
    </section>`;
}

function formatBackendSyncText(inspector = {}) {
    const status = inspector.backendSyncStatus || 'idle';
    const bytes = Number(inspector.backendSyncBytes) || 0;
    const kb = Math.max(1, Math.round(bytes / 1024));
    if (status === 'synced') return `已自动同步到酒馆后端（${kb} KB）`;
    if (status === 'pending') return '正在同步到酒馆后端…';
    if (status === 'too_large') return `后端快照超限（${kb} KB，仅保留本地 IndexedDB）`;
    if (status === 'error') return `后端同步失败（${inspector.backendSyncError || '仅保留本地 IndexedDB'}）`;
    return '待同步（有新记忆更新时自动同步到酒馆后端）';
}

function settingsTabHtml(state = {}) {
    const s = state.settings || {};
    const speakerMode = s.speakerMode || 'follow';
    const activeSpeaker = String(s.activeSpeaker || '');
    const isolationMode = s.isolationMode || 'strict';
    const recentWindowSize = Number(s.recentWindowSize) || 16;
    const topK = Number(s.topK) || 8;
    const maxPromptChars = Number(s.maxPromptChars) || 3200;
    const maskAbsentHistory = s.maskAbsentHistory !== false;
    const hideUnresolvedLedger = Boolean(s.hideUnresolvedLedger);
    const autoHideCoveredFloors = s.autoHideCoveredFloors !== false;
    const showHaroFab = s.showHaroFab !== false;
    const skipRefusedSources = Boolean(s.skipRefusedSources);
    const pluginHiddenCount = Number(state.inspector?.pluginHiddenCount) || 0;

    return `<section class="egm-tabpanel" data-tabpanel="settings" role="tabpanel" hidden>
      <section class="egm-settings-card">
        <h3 class="egm-section-title">记忆与防串戏规则</h3>
        <div class="egm-settings-grid">
          <label class="egm-field">
            <span>视角模式</span>
            <select class="text_pole" data-config-field="speakerMode">
              <option value="follow" ${speakerMode === 'follow' ? 'selected' : ''}>自动跟随（智能识别群像）</option>
              <option value="scene" ${speakerMode === 'scene' ? 'selected' : ''}>群像同台</option>
              <option value="manual" ${speakerMode === 'manual' ? 'selected' : ''}>手动锁定单角色</option>
            </select>
          </label>
          <label class="egm-field">
            <span>防读心强度</span>
            <select class="text_pole" data-config-field="isolationMode">
              <option value="strict" ${isolationMode === 'strict' ? 'selected' : ''}>严格物理遮蔽（推荐）</option>
              <option value="cache_friendly" ${isolationMode === 'cache_friendly' ? 'selected' : ''}>缓存优先软隔离（长文省费）</option>
            </select>
          </label>
        </div>

        <label class="egm-field" data-config="activeSpeaker" ${speakerMode === 'manual' ? '' : 'hidden'}>
          <span>锁定角色名</span>
          <input class="text_pole" type="text" data-config-field="activeSpeaker" value="${escapeHtml(activeSpeaker)}" placeholder="输入要锁定的角色名">
        </label>

        <div class="egm-settings-grid egm-settings-nums">
          <label class="egm-field">
            <span>保留近期原文（楼）</span>
            <input class="text_pole" type="number" min="4" max="64" data-config-field="recentWindowSize" value="${escapeHtml(recentWindowSize)}">
          </label>
          <label class="egm-field">
            <span>单次召回上限（条）</span>
            <input class="text_pole" type="number" min="1" max="24" data-config-field="topK" value="${escapeHtml(topK)}">
          </label>
          <label class="egm-field">
            <span>注入字数上限</span>
            <input class="text_pole" type="number" min="400" max="32000" step="100" data-config-field="maxPromptChars" value="${escapeHtml(maxPromptChars)}">
          </label>
        </div>

        <div class="egm-settings-toggles">
          <label class="egm-checkbox-inline">
            <input type="checkbox" data-config-field="maskAbsentHistory" ${maskAbsentHistory ? 'checked' : ''}>
            遮蔽不在场历史楼层
          </label>
          <label class="egm-checkbox-inline">
            <input type="checkbox" data-config-field="hideUnresolvedLedger" ${hideUnresolvedLedger ? 'checked' : ''}>
            归档隐藏【当前未决定事项】
          </label>
          <label class="egm-checkbox-inline">
            <input type="checkbox" data-config-field="autoHideCoveredFloors" ${autoHideCoveredFloors ? 'checked' : ''}>
            自动隐藏已入库旧楼（显示小幽灵）
          </label>
          <label class="egm-checkbox-inline">
            <input type="checkbox" data-config-field="showHaroFab" ${showHaroFab ? 'checked' : ''}>
            显示哈罗悬浮球（可拖拽贴边吸附）
          </label>
          <label class="egm-checkbox-inline">
            <input type="checkbox" data-config-field="skipRefusedSources" ${skipRefusedSources ? 'checked' : ''}>
            遇拒答来源自动跳过继续（不隐藏跳过项）
          </label>
          <label class="egm-checkbox-inline">
            <input type="checkbox" data-config-field="inlineConsolidateEnabled" ${s.inlineConsolidateEnabled !== false ? 'checked' : ''}>
            切场景时随正文自动合并大事件
          </label>
        </div>
        <div class="egm-hint-text" style="margin-top:6px;font-size:12px;opacity:.78;">
          保留最近 16 楼可见，超窗后按 6 楼一档给已入库旧楼打上小幽灵，兼顾省 Token 与前缀缓存；不碰手动 /hide。
        </div>
      </section>

      <section class="egm-settings-card">
        <h3 class="egm-section-title">模型接口设置</h3>
        <div class="egm-apis">
          ${apiFields('summary', '回填总结接口', state.summaryApi)}
          ${apiFields('vector', '同义词向量增强（可选）', state.vectorApi)}
        </div>
      </section>

      <section class="egm-settings-card egm-backup-card">
        <h3 class="egm-section-title">数据备份与重置</h3>
        <div class="egm-hint-text" data-state="backendSync" style="margin-bottom:6px;font-size:12px;opacity:.88;">
          酒馆后端同步状态：${escapeHtml(formatBackendSyncText(state.inspector))}
        </div>
        <div class="egm-hint-text" style="margin-bottom:10px;font-size:12px;opacity:.75;">
          每次记忆更新都会自动同步轻量正文到酒馆后端聊天存档，换设备/清浏览器不会丢；导出 .json 可额外保留完整向量。
        </div>
        <div class="egm-backup-bar">
          <div class="egm-actions">
            <button class="menu_button" type="button" data-action="exportCompact">导出记忆备份 (.json)</button>
            <button class="menu_button" type="button" data-action="importFile">导入记忆备份 (.json)</button>
            <button class="menu_button" type="button" data-action="unhidePluginFloors" ${!state.hasChat || pluginHiddenCount === 0 ? 'disabled' : ''}>恢复插件隐藏的楼层</button>
            <input type="file" accept=".json" data-wb="importFileInput" hidden>
          </div>
          <button class="menu_button egm-btn-danger" type="button" data-action="clearChat">清空本聊记忆</button>
        </div>
      </section>
    </section>`;
}

function panelHtml(state = {}) {
    const inspector = state.inspector || {};
    const factCount = Number(inspector.factCount ?? state.factCount) || 0;
    const npcCount = Array.isArray(inspector.npcs) ? inspector.npcs.length : 0;
    const coveredFloorCount = Number(inspector.coveredFloorCount) || 0;
    const pluginHiddenCount = Number(inspector.pluginHiddenCount) || 0;
    const timelineLabel = inspector.timeAnchor?.currentLabel ? ` · 时间轴：${escapeHtml(inspector.timeAnchor.currentLabel)}` : '';
    const chatLabel = inspector.chatId || state.chatName || (state.hasChat ? '当前聊天' : '未打开聊天');
    return `<div id="${ROOT_ID}" class="eg-memory-panel">
      <header class="egm-header">
        <div class="egm-header-left">
          <div class="egm-head-haro" aria-hidden="true">
            <img class="eg-haro-closed" alt="" src="${HARO_CLOSED_DATA_URL}">
            <img class="eg-haro-open" alt="" src="${HARO_OPEN_DATA_URL}">
          </div>
          <div class="egm-title-group">
            <strong class="egm-title">哈罗记忆库 <span style="font-size:12px;font-weight:500;opacity:.7;">Epistemic GraphRAG</span></strong>
            <div class="egm-subtitle">
              <span data-state="chat" title="${escapeHtml(chatLabel)}">${escapeHtml(chatLabel)}</span>
              <span class="egm-dot" aria-hidden="true">·</span>
              <span class="egm-count-pill" data-state="counts">${npcCount} 位角色 · ${factCount} 条记忆 · 已覆盖 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼${timelineLabel}</span>
            </div>
          </div>
        </div>
        <div class="egm-header-right">
          <span class="egm-notice" data-state="notice" aria-live="polite"></span>
          <button class="egm-close" type="button" aria-label="关闭">×</button>
        </div>
      </header>
      <nav class="egm-tabs" role="tablist" aria-label="记忆中心分栏">
        <button class="egm-tab" type="button" role="tab" data-tab="memories" aria-selected="true">角色记忆</button>
        <button class="egm-tab" type="button" role="tab" data-tab="backfill" aria-selected="false">老存档回填</button>
        <button class="egm-tab" type="button" role="tab" data-tab="settings" aria-selected="false">设置与备份</button>
      </nav>
      <div class="egm-body">
        ${memoriesTabHtml()}
        ${backfillTabHtml(state)}
        ${settingsTabHtml(state)}
      </div>
    </div>`;
}

function draft(kind) {
    const section = root()?.querySelector(`[data-api="${kind}"]`);
    const value = field => section?.querySelector(`[data-field="${field}"]`)?.value || '';
    const config = { mode: value('mode') };
    if (kind === 'summary') {
        config.profileId = value('profileId');
        const prefix = value('customSystemPrefix').trim();
        if (prefix) config.customSystemPrefix = prefix;
    }
    if (config.mode === 'openai-compatible') {
        config.apiFormat = value('apiFormat') || 'auto';
        config.baseUrl = value('baseUrl').trim();
        config.model = value('model').trim();
        config.rememberSession = Boolean(section.querySelector('[data-field="rememberSession"]')?.checked);
        const key = value('apiKey');
        config.apiKey = key || (section.querySelector('[data-field="clearKey"]')?.checked ? null : undefined);
    }
    return config;
}

function updateApiVisibility(section) {
    if (!section) return;
    const mode = section.querySelector('[data-field="mode"]')?.value;
    const custom = section.querySelector('[data-config="custom"]');
    const profile = section.querySelector('[data-config="profile"]');
    const tavernHint = section.querySelector('[data-config="tavern-hint"]');
    if (custom) custom.hidden = mode !== 'openai-compatible';
    if (profile) profile.hidden = mode !== 'profile';
    if (tavernHint) tavernHint.hidden = mode !== 'tavern';
    const apiFormat = section.querySelector('[data-field="apiFormat"]')?.value || 'auto';
    const baseUrlInput = section.querySelector('[data-field="baseUrl"]');
    if (baseUrlInput) baseUrlInput.placeholder = baseUrlPlaceholder(apiFormat);
    const test = section.querySelector('[data-action="test"]');
    if (test) test.disabled = mode === 'disabled';
}

function renderNarratorCandidates(panel, state) {
    const section = panel.querySelector('[data-wb="narratorBackground"]');
    if (!section?.open) return;
    const list = section.querySelector('[data-wb="narratorCandidates"]');
    const chatId = state.inspector?.chatId;
    if (!state.hasChat || !chatId) {
        list.textContent = '请先打开聊天';
        return;
    }
    const candidates = actions.listNarratorCandidates(chatId);
    list.innerHTML = candidates.map(fact => `<p>${fact.isSecret ? '【秘密】' : ''}${escapeHtml(fact.content)}
      <button type="button" class="menu_button" data-action="toggleNarratorBackground"
        data-chat-id="${escapeHtml(chatId)}" data-fact-id="${escapeHtml(fact.id)}"
        data-enabled="${fact.enabled}" data-secret="${fact.isSecret}" ${state.running ? 'disabled' : ''}>
        ${fact.enabled ? '撤销背景' : '设为背景'}</button></p>`).join('') || '当前没有未归属或已设为背景的事实';
}

function renderWorkbench(state = {}, { listOnly = false } = {}) {
    const panel = root();
    if (!panel) return;
    if (!listOnly) renderNarratorCandidates(panel, state);
    const emptyState = panel.querySelector('[data-wb="emptyState"]');
    const activeState = panel.querySelector('[data-wb="activeState"]');
    const pillsNode = panel.querySelector('[data-wb="npcPills"]');
    const npcSelect = panel.querySelector('[data-wb="npcSelect"]');
    const aliasesInput = panel.querySelector('[data-wb="aliases"]');
    const abilitiesInput = panel.querySelector('[data-wb="abilities"]');
    const listNode = panel.querySelector('[data-wb="memoryList"]');
    if (!npcSelect || !listNode) return;

    const inspector = state.inspector || {};
    const npcs = Array.isArray(inspector.npcs) ? inspector.npcs : [];
    const archiveList = panel.querySelector('[data-wb="archivedNpcList"]');
    if (archiveList) {
        const archived = inspector.archivedNpcs || [];
        archiveList.innerHTML = archived.length ? '<p>背景角色（保留已有记忆）</p>' + archived.map(n =>
            `<button class="menu_button" type="button" data-action="restoreNpc" data-npc-id="${escapeHtml(n.id)}">恢复 ${escapeHtml(n.name || n.id)}</button>`
        ).join(' ') : '';
    }
    if (seedPreview && (seedPreview.chatId !== inspector.chatId || seedPreview.npcId !== selectedNpcId || !npcs.some(n => n.id === selectedNpcId))) {
        seedPreview = null;
        const editor = panel.querySelector('[data-wb="seedEditor"]');
        if (editor) editor.textContent = '';
    }
    const mergeInvalid = Boolean(
        (mergeDraft || mergePreview) && (
            !state.hasChat ||
            state.running ||
            (mergeDraft && (mergeDraft.chatId !== inspector.chatId || mergeDraft.sourceId !== selectedNpcId || !npcs.some(n => n.id === mergeDraft.sourceId))) ||
            (mergePreview && (mergePreview.chatId !== inspector.chatId || mergePreview.sourceId !== selectedNpcId || !npcs.some(n => n.id === mergePreview.targetId)))
        )
    );
    if (mergeInvalid) {
        clearMergeState(panel);
    }
    const openMergeBtn = panel.querySelector('[data-action="openMergeNpc"]');
    if (openMergeBtn) {
        openMergeBtn.disabled = !state.hasChat || Boolean(state.running) || npcs.length < 2;
    }
    const totalFacts = Number(inspector.factCount ?? state.factCount) || 0;

    if (totalFacts === 0 && !npcs.length) {
        selectedNpcId = '';
        if (emptyState) emptyState.hidden = false;
        if (activeState) activeState.hidden = true;
        return;
    }

    if (emptyState) emptyState.hidden = true;
    if (activeState) activeState.hidden = false;

    if (!npcs.length) {
        selectedNpcId = '';
        if (pillsNode) pillsNode.innerHTML = '';
        npcSelect.innerHTML = '<option value="">暂无已登记角色</option>';
        if (aliasesInput) aliasesInput.value = '';
        if (abilitiesInput) abilitiesInput.value = '';
        listNode.innerHTML = '<div class="egm-empty">当前图谱暂无已登记角色。</div>';
        return;
    }

    const inspectedCache = new Map();
    const getInspectedNpc = (id) => {
        if (!inspectedCache.has(id)) {
            inspectedCache.set(id, actions?.inspectNpc?.(id));
        }
        return inspectedCache.get(id);
    };

    if (!selectedNpcId || !npcs.some(n => n.id === selectedNpcId)) {
        const active = String(inspector.activeSpeaker || '').trim();
        const activeLower = active.toLowerCase();
        const matchedActive = active ? npcs.find(n =>
            n.id === active ||
            n.name === active ||
            (Array.isArray(n.aliases) && n.aliases.includes(active)) ||
            n.id.toLowerCase() === activeLower ||
            String(n.name || '').toLowerCase() === activeLower ||
            (Array.isArray(n.aliases) && n.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === activeLower))
        ) : null;
        if (matchedActive) {
            selectedNpcId = matchedActive.id;
        } else {
            let bestId = npcs[0].id;
            let bestCount = -1;
            for (const n of npcs) {
                const count = Array.isArray(getInspectedNpc(n.id)?.items) ? getInspectedNpc(n.id).items.length : 0;
                if (count > bestCount) {
                    bestCount = count;
                    bestId = n.id;
                }
            }
            selectedNpcId = bestId;
        }
    }

    const inspected = getInspectedNpc(selectedNpcId);

    if (!listOnly) {
        npcSelect.innerHTML = npcs
            .map(n => `<option value="${escapeHtml(n.id)}" ${n.id === selectedNpcId ? 'selected' : ''}>${escapeHtml(n.name || n.id)}</option>`)
            .join('');

        if (pillsNode) {
            pillsNode.innerHTML = npcs.map(n => {
                const inspectedNpc = getInspectedNpc(n.id);
                const count = Array.isArray(inspectedNpc?.items) ? inspectedNpc.items.length : 0;
                const isActive = n.id === selectedNpcId;
                return `<button type="button" class="egm-npc-pill ${isActive ? 'is-active' : ''}" data-action="selectNpc" data-npc-id="${escapeHtml(n.id)}">${escapeHtml(n.name || n.id)} <span class="egm-pill-count">${count}</span></button>`;
            }).join('');
        }

        const currentNpc = npcs.find(n => n.id === selectedNpcId) || {};
        const aliases = inspected?.aliases ?? currentNpc.aliases ?? [];
        const abilities = inspected?.abilities ?? currentNpc.abilities ?? [];
        if (aliasesInput && document.activeElement !== aliasesInput) {
            aliasesInput.value = aliases.join(', ');
        }
        if (abilitiesInput && document.activeElement !== abilitiesInput) {
            abilitiesInput.value = abilities.join(', ');
        }
    }

    panel.querySelectorAll('[data-action="setFilter"]').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.filter === memoryFilter);
    });

    const rawItems = Array.isArray(inspected?.items) ? inspected.items : [];
    const q = memorySearchQuery.trim().toLowerCase();
    const matchesFilter = (entry) => {
        if (memoryFilter === 'core') return Boolean(entry.isCore);
        if (memoryFilter === 'secret') return Boolean(entry.isSecret);
        if (memoryFilter === 'rumor') return Boolean(entry.distortedContent || entry.conflictRumor || entry.sourceType === 'HEARSAY' || entry.sourceType === 'RUMOR_FALSE');
        return true;
    };
    const items = rawItems.filter(item => {
        const children = Array.isArray(item.childFacts) ? item.childFacts : [];
        if (memoryFilter !== 'all' && !matchesFilter(item) && !children.some(matchesFilter)) return false;
        if (!q) return true;
        const childHay = children.map(c => [c.content, c.distortedContent, c.shortId, c.storyTime].filter(Boolean).join(' ')).join(' ');
        const haystack = [
            item.content,
            item.distortedContent,
            item.conflictRumor?.distortedContent,
            item.shortId,
            item.timeRangeLabel,
            sourceTypeLabel(item.sourceType, item.sourceNpc),
            childHay
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(q);
    });

    if (!rawItems.length) {
        listNode.innerHTML = '<div class="egm-empty">该角色暂无已登记的主观认知记忆。</div>';
        return;
    }
    if (!items.length) {
        listNode.innerHTML = '<div class="egm-empty">没有符合当前搜索或筛选条件的记忆。</div>';
        return;
    }

    listNode.innerHTML = items.map(item => {
        const shortId = item.shortId || item.factId;
        const floorNum = Number(item.messageId ?? 0);
        const srcLabel = sourceTypeLabel(item.sourceType, item.sourceNpc);
        const isDistorted = Boolean(item.distortedContent);
        const displayText = item.distortedContent || item.content || '';
        const conflict = item.conflictRumor;
        if (item.isEpisode) {
            const children = Array.isArray(item.childFacts) ? item.childFacts : [];
            const childCount = children.length || (Array.isArray(item.childFactIds) ? item.childFactIds.length : 0);
            const isExpanded = expandedEpisodeIds.has(item.factId);
            const floorText = Array.isArray(item.floorRange) && item.floorRange.length >= 2
                ? `第 ${item.floorRange[0]}~${item.floorRange[1]} 楼`
                : `第 ${floorNum} 楼`;
            const timeText = item.timeRangeLabel || item.storyTime || '';
            const childrenHtml = isExpanded && children.length
                ? `<div class="egm-episode-children">${children.map(c => {
                    const cShort = c.shortId || c.factId;
                    const cFloor = Number(c.messageId ?? 0);
                    return `<div class="egm-episode-child">
                      <div class="egm-episode-child-body">
                        <span class="egm-episode-child-meta">${cFloor === -1 ? '开局设定' : `第 ${cFloor} 楼`} · ${escapeHtml(cShort)}</span>
                        <span class="egm-episode-child-text">${escapeHtml(c.distortedContent || c.content || '')}</span>
                      </div>
                      <button class="menu_button egm-btn-sm egm-btn-core${c.isCore ? ' is-active' : ''}" type="button" data-action="toggleFactCore" data-fact-id="${escapeHtml(c.factId)}" data-is-core="${c.isCore ? '1' : '0'}" title="标为核心记忆：将从大事件解绑并常驻提示词顶部">${c.isCore ? '⭐' : '☆'}</button>
                    </div>`;
                }).join('')}</div>`
                : '';
            return `<article class="egm-memory-card is-episode">
              <div class="egm-memory-main">
                <div class="egm-memory-meta" style="margin-bottom:4px;">
                  <span class="egm-badge egm-badge-episode">📦 大事件 · 折叠 ${childCount} 条细节</span>
                  <span>${floorText}${timeText ? ` · ${escapeHtml(timeText)}` : ''} · ${escapeHtml(srcLabel)} · ${escapeHtml(shortId)}</span>
                </div>
                <div class="egm-memory-text">${escapeHtml(displayText)}</div>
                ${childrenHtml}
              </div>
              <div class="egm-memory-actions">
                <button class="menu_button egm-btn-sm" type="button" data-action="toggleEpisodeExpand" data-fact-id="${escapeHtml(item.factId)}">${isExpanded ? '收起 ▴' : '展开细节 ▾'}</button>
                <button class="menu_button egm-btn-sm" type="button" data-action="unconsolidateEpisode" data-fact-id="${escapeHtml(item.factId)}">解除合并</button>
              </div>
            </article>`;
        }
        return `<article class="egm-memory-card${item.isCore ? ' is-core' : ''}">
          <div class="egm-memory-main">
            <div class="egm-memory-text">${escapeHtml(displayText)}</div>
            ${isDistorted ? `<div class="egm-rumor-box"><span class="egm-badge egm-badge-distorted">失真传闻</span> 该角色记住的是局部或失真版本</div>` : ''}
            ${conflict ? `<div class="egm-rumor-box egm-conflict-rumor"><span class="egm-badge egm-badge-conflict">冲突传言存疑</span> 来自 ${escapeHtml(conflict.sourceNpc || '他人')}：${escapeHtml(conflict.distortedContent || '')}</div>` : ''}
            <div class="egm-memory-meta">
              <span>${floorNum === -1 ? '开局设定' : `第 ${floorNum} 楼`}${item.storyTime ? ` · ${escapeHtml(item.storyTime)}` : ''} · ${escapeHtml(srcLabel)} · ${escapeHtml(shortId)}</span>
              ${item.isSecret ? '<span class="egm-badge egm-badge-secret" title="秘密事实">🔒 秘密</span>' : ''}
            </div>
          </div>
          <div class="egm-memory-actions">
            <button class="menu_button egm-btn-sm egm-btn-core${item.isCore ? ' is-active' : ''}" type="button" data-action="toggleFactCore" data-fact-id="${escapeHtml(item.factId)}" data-is-core="${item.isCore ? '1' : '0'}" title="标为核心记忆：相关角色在场时常驻提示词顶部">${item.isCore ? '⭐' : '☆'}</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="revokeFact" data-fact-id="${escapeHtml(item.factId)}">忘却</button>
            <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="deleteFact" data-fact-id="${escapeHtml(item.factId)}">删除</button>
          </div>
        </article>`;
    }).join('');
}

function triggerJsonDownload(filename, jsonText) {
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename || '哈罗记忆库_备份.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function saveNpcMetaFromPanel() {
    if (!selectedNpcId) return false;
    if (!actions?.saveNpcMeta) throw new Error('当前版本暂不支持保存角色信息');
    const panel = root();
    const aliases = parseTagList(panel?.querySelector('[data-wb="aliases"]')?.value);
    const abilities = parseTagList(panel?.querySelector('[data-wb="abilities"]')?.value);
    const key = `${selectedNpcId}|${aliases.join('\u0001')}|${abilities.join('\u0001')}`;
    if (pendingMetaSave?.key === key) {
        await pendingMetaSave.promise;
        return false;
    }
    const inspected = actions?.inspectNpc?.(selectedNpcId);
    const prevKey = `${selectedNpcId}|${(inspected?.aliases || []).join('\u0001')}|${(inspected?.abilities || []).join('\u0001')}`;
    if (inspected && prevKey === key) {
        setNotice('✓ 已保存角色信息', 'ok');
        return false;
    }
    const promise = actions.saveNpcMeta(selectedNpcId, { aliases, abilities });
    pendingMetaSave = { key, promise };
    try {
        const saved = await promise;
        if (saved === false) {
            throw new Error('当前聊天已切换或正在回填，未保存角色信息');
        }
        setNotice('✓ 已保存角色信息', 'ok');
        return true;
    } finally {
        if (pendingMetaSave?.promise === promise) pendingMetaSave = null;
    }
}

async function saveSettingsFromPanel() {
    const panel = root();
    if (!panel || !actions?.saveConfig) return;
    const speakerMode = panel.querySelector('[data-config-field="speakerMode"]')?.value || 'follow';
    const activeSpeaker = String(panel.querySelector('[data-config-field="activeSpeaker"]')?.value || '').trim();
    const isolationMode = panel.querySelector('[data-config-field="isolationMode"]')?.value || 'strict';
    const recentWindowInput = panel.querySelector('[data-config-field="recentWindowSize"]');
    const topKInput = panel.querySelector('[data-config-field="topK"]');
    const maxPromptCharsInput = panel.querySelector('[data-config-field="maxPromptChars"]');
    const recentWindowSize = Math.min(64, Math.max(4, Number(recentWindowInput?.value) || 16));
    const topK = Math.min(24, Math.max(1, Number(topKInput?.value) || 8));
    const maxPromptChars = Math.min(32000, Math.max(400, Number(maxPromptCharsInput?.value) || 3200));
    if (recentWindowInput) recentWindowInput.value = String(recentWindowSize);
    if (topKInput) topKInput.value = String(topK);
    if (maxPromptCharsInput) maxPromptCharsInput.value = String(maxPromptChars);
    const activeSpeakerField = panel.querySelector('[data-config="activeSpeaker"]');
    if (activeSpeakerField) activeSpeakerField.hidden = speakerMode !== 'manual';
    const maskAbsentHistory = Boolean(panel.querySelector('[data-config-field="maskAbsentHistory"]')?.checked);
    const hideUnresolvedLedger = Boolean(panel.querySelector('[data-config-field="hideUnresolvedLedger"]')?.checked);
    const autoHideCoveredFloors = Boolean(panel.querySelector('[data-config-field="autoHideCoveredFloors"]')?.checked);
    const showHaroFab = Boolean(panel.querySelector('[data-config-field="showHaroFab"]')?.checked);
    const skipRefusedSources = Boolean(panel.querySelector('[data-config-field="skipRefusedSources"]')?.checked);
    const inlineConsolidateEnabled = Boolean(panel.querySelector('[data-config-field="inlineConsolidateEnabled"]')?.checked);

    const patch = {
        speakerMode,
        activeSpeaker,
        isolationMode,
        recentWindowSize,
        topK,
        maxPromptChars,
        maskAbsentHistory,
        hideUnresolvedLedger,
        autoHideCoveredFloors,
        showHaroFab,
        skipRefusedSources,
        inlineConsolidateEnabled
    };
    const includeTagsEl = panel.querySelector('[data-config-field="includeTags"]');
    if (includeTagsEl) patch.includeTags = String(includeTagsEl.value || '');
    const backfillBatchTokensEl = panel.querySelector('[data-config-field="backfillBatchTokens"]');
    if (backfillBatchTokensEl) {
        const rawBatch = Number(backfillBatchTokensEl.value);
        const backfillBatchTokens = Number.isFinite(rawBatch) && rawBatch > 0
            ? Math.min(200000, Math.max(1500, Math.round(rawBatch)))
            : 0;
        backfillBatchTokensEl.value = String(backfillBatchTokens);
        patch.backfillBatchTokens = backfillBatchTokens;
    }
    const includeRegexEl = panel.querySelector('[data-config-field="includeRegex"]');
    if (includeRegexEl) patch.includeRegex = String(includeRegexEl.value || '');
    const excludeTagsEl = panel.querySelector('[data-config-field="excludeTags"]');
    if (excludeTagsEl) patch.excludeTags = String(excludeTagsEl.value || '');
    const excludeRegexEl = panel.querySelector('[data-config-field="excludeRegex"]');
    if (excludeRegexEl) patch.excludeRegex = String(excludeRegexEl.value || '');

    await actions.saveConfig(patch);
    setNotice('✓ 已自动保存', 'ok');
}

function updateFloorPreviewDom(panel, res = {}) {
    if (!panel) return;
    const rawEl = panel.querySelector('[data-preview="raw"]');
    const textEl = panel.querySelector('[data-preview="text"]');
    const reasonEl = panel.querySelector('[data-preview="reasonBox"]');
    const badgeEl = panel.querySelector('[data-preview="statusBadge"]');

    if (rawEl) rawEl.value = res.raw ?? '';
    if (textEl) textEl.value = res.text ?? '';

    if (badgeEl) {
        badgeEl.style.display = '';
        if (!res.ok || res.status === 'invalid_rule' || res.status === 'missing_floor') {
            badgeEl.className = 'egm-badge egm-badge-distorted';
            badgeEl.textContent = res.status === 'missing_floor' ? '楼层不存在' : '规则错误';
        } else if (res.status === 'include_miss' || res.status === 'excluded_empty' || res.status === 'include_empty' || res.status === 'empty_after_default_strip') {
            badgeEl.className = 'egm-badge egm-badge-conflict';
            badgeEl.textContent = '本楼将跳过';
        } else if (res.status === 'matched') {
            badgeEl.className = 'egm-badge egm-badge-secret';
            badgeEl.textContent = '已匹配提取';
        } else if (res.status === 'user_preserved') {
            badgeEl.className = 'egm-badge';
            badgeEl.textContent = '玩家输入保留';
        } else {
            badgeEl.className = 'egm-badge';
            badgeEl.textContent = '系统/默认保留';
        }
    }

    if (reasonEl) {
        reasonEl.style.display = '';
        const reasonText = res.reason || (res.ok ? '处理成功' : '处理失败');
        const errorSuffix = Array.isArray(res.errors) && res.errors.length ? `\n${res.errors.join('\n')}` : '';
        reasonEl.textContent = reasonText + errorSuffix;

        if (!res.ok || res.status === 'invalid_rule' || res.status === 'missing_floor') {
            reasonEl.style.background = 'rgba(217, 63, 63, 0.18)';
            reasonEl.style.color = 'var(--egm-danger, #d93f3f)';
            reasonEl.style.border = '1px solid rgba(217, 63, 63, 0.35)';
        } else if (res.status === 'include_miss' || res.status === 'excluded_empty' || res.status === 'include_empty' || res.status === 'empty_after_default_strip') {
            reasonEl.style.background = 'rgba(217, 130, 24, 0.18)';
            reasonEl.style.color = 'var(--egm-warn, #d98218)';
            reasonEl.style.border = '1px solid rgba(217, 130, 24, 0.35)';
        } else {
            reasonEl.style.background = 'rgba(46, 159, 82, 0.15)';
            reasonEl.style.color = 'var(--egm-ok, #2e9f52)';
            reasonEl.style.border = '1px solid rgba(46, 159, 82, 0.35)';
        }
    }
}

async function saveApisFromPanel(noticeText = '✓ 接口设置已保存', onlyKind = null) {
    const state = actions?.getState?.() || {};
    const payload = {
        summary: onlyKind === 'vector' ? (state.summaryApi || { mode: 'tavern' }) : draft('summary'),
        vector: onlyKind === 'summary' ? (state.vectorApi || { mode: 'disabled' }) : draft('vector')
    };
    await actions.saveApis(payload);
    if (onlyKind === 'summary' || onlyKind === 'vector') {
        apiDirty[onlyKind] = false;
        const section = root()?.querySelector(`[data-api="${onlyKind}"]`);
        section?.querySelectorAll('[data-field="apiKey"]').forEach(input => { input.value = ''; });
        section?.querySelectorAll('[data-field="clearKey"]').forEach(input => { input.checked = false; });
    } else {
        apiDirty.summary = false;
        apiDirty.vector = false;
        root()?.querySelectorAll('[data-field="apiKey"]').forEach(input => { input.value = ''; });
        root()?.querySelectorAll('[data-field="clearKey"]').forEach(input => { input.checked = false; });
    }
    setNotice(noticeText, 'ok');
}

function clearMergeState(panel = root()) {
    mergeDraft = null;
    mergePreview = null;
    mergePreviewSeq++;
    const box = panel?.querySelector('[data-wb="mergeBox"]');
    if (box) {
        box.hidden = true;
        box.innerHTML = '';
    }
}

function renderMergePreviewHtml(preview) {
    const addedAliasesText = Array.isArray(preview.addedAliases) && preview.addedAliases.length
        ? preview.addedAliases.join('、')
        : '（保留目标已包含旧称呼）';
    const abilitiesText = Array.isArray(preview.mergedAbilities) && preview.mergedAbilities.length
        ? `<div class="egm-merge-meta">合并后专长：${escapeHtml(preview.mergedAbilities.join('、'))}</div>`
        : '';
    const overlapNote = preview.overlapMemoryCount > 0 ? `（含重合 ${preview.overlapMemoryCount} 条）` : '';
    return `<div class="egm-merge-summary">
      <div class="egm-merge-counts">
        <span>将被合并：<strong>${escapeHtml(preview.sourceName || preview.sourceId)}</strong>（${preview.sourceMemoryCount} 条记忆）</span>
        <span>保留目标：<strong>${escapeHtml(preview.targetName || preview.targetId)}</strong>（${preview.targetMemoryCount} 条记忆）</span>
        <span>迁移后预计：<strong>${preview.mergedMemoryCount} 条记忆</strong>${overlapNote}</span>
      </div>
      <div class="egm-merge-meta">旧名自动转为别名：<strong>${escapeHtml(addedAliasesText)}</strong></div>
      ${abilitiesText}
      <div class="egm-merge-hint">将在当前聊天原子迁移知识、能力、实体索引、在场参与者、来源/冲突传闻与历史 swipe 分支，不会向旁观角色授权。</div>
      <label class="egm-checkbox-inline">
        <input type="checkbox" data-wb="mergeConfirmed">
        确认将「${escapeHtml(preview.sourceName || preview.sourceId)}」迁移并保留为「${escapeHtml(preview.targetName || preview.targetId)}」
      </label>
      <div class="egm-merge-actions">
        <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="confirmMergeNpc">确认迁移</button>
        <button class="menu_button egm-btn-sm" type="button" data-action="cancelMergeNpc">取消</button>
      </div>
    </div>`;
}

function renderMergeBox(panel, state = actions?.getState?.() || {}) {
    const box = panel?.querySelector('[data-wb="mergeBox"]');
    if (!box) return;
    if (!mergeDraft) {
        box.hidden = true;
        box.innerHTML = '';
        return;
    }
    const inspector = state.inspector || {};
    const npcs = Array.isArray(inspector.npcs) ? inspector.npcs : [];
    const sourceNpc = npcs.find(n => n.id === mergeDraft.sourceId);
    const targets = npcs.filter(n => n.id !== mergeDraft.sourceId);
    if (!sourceNpc || !targets.length) {
        clearMergeState(panel);
        return;
    }
    const countOf = id => {
        const inspected = actions?.inspectNpc?.(id);
        return Array.isArray(inspected?.items) ? inspected.items.length : 0;
    };
    const sourceLabel = sourceNpc.name || sourceNpc.id;
    box.hidden = false;
    box.innerHTML = `<div class="egm-merge-head">
      <strong>合并到…（当前：${escapeHtml(sourceLabel)} · ${countOf(sourceNpc.id)} 条记忆）</strong>
      <button class="menu_button egm-btn-sm" type="button" data-action="cancelMergeNpc">取消</button>
    </div>
    <label class="egm-field">
      <span>选择保留的目标角色</span>
      <select class="text_pole" data-wb="mergeTarget">
        <option value="">请选择要保留的目标角色…</option>
        ${targets.map(t => `<option value="${escapeHtml(t.id)}" ${t.id === mergeDraft.targetId ? 'selected' : ''}>${escapeHtml(t.name || t.id)}（${countOf(t.id)} 条记忆）</option>`).join('')}
      </select>
    </label>
    <div class="egm-merge-preview" data-wb="mergePreview">
      ${mergePreview ? renderMergePreviewHtml(mergePreview) : '<p class="egm-merge-hint">请选择保留目标角色以预览双方记忆数；确认前不会修改任何记忆。</p>'}
    </div>`;
}

async function handleMergeTargetChange(panel, targetId) {
    const cleanTarget = String(targetId || '').trim();
    const state = actions?.getState?.() || {};
    const chatId = state.inspector?.chatId;
    if (!mergeDraft || !state.hasChat || !chatId || mergeDraft.chatId !== chatId || mergeDraft.sourceId !== selectedNpcId) {
        clearMergeState(panel);
        throw Error('合并预览已失效，请重新点击「合并到…」');
    }
    if (state.running) {
        clearMergeState(panel);
        throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
    }
    mergeDraft.targetId = cleanTarget;
    mergePreview = null;
    const seq = ++mergePreviewSeq;
    const previewNode = panel?.querySelector('[data-wb="mergePreview"]');
    if (!cleanTarget) {
        if (previewNode) {
            previewNode.innerHTML = '<p class="egm-merge-hint">请选择保留目标角色以预览双方记忆数；确认前不会修改任何记忆。</p>';
        }
        return null;
    }
    if (!actions?.previewMergeNpc) throw Error('当前版本暂不支持角色合并预览');
    const result = await actions.previewMergeNpc(mergeDraft.sourceId, cleanTarget);
    const liveChatId = actions.getState()?.inspector?.chatId;
    if (seq !== mergePreviewSeq || root() !== panel || liveChatId !== chatId || selectedNpcId !== mergeDraft?.sourceId) {
        return null;
    }
    mergePreview = result;
    mergeDraft.targetId = result.targetId;
    if (previewNode) {
        previewNode.innerHTML = renderMergePreviewHtml(result);
    }
    return result;
}

function renderSeedEditor(panel, preview, npcs) {
    const editor = panel.querySelector('[data-wb="seedEditor"]');
    if (!preview.entries.length) {
        editor.textContent = '当前角色卡没有可读取的绑定世界书条目';
        return;
    }
    editor.innerHTML = `<label>来源条目<select class="text_pole" data-wb="seedEntry">${preview.entries.map((e, i) =>
        `<option value="${i}">${escapeHtml(e.book)} · ${escapeHtml(e.title)}</option>`).join('')}</select></label>
        <details open><summary>条目原文</summary><pre data-wb="seedSource"></pre></details>
        <label>原文摘录<textarea class="text_pole" data-wb="seedExcerpt" placeholder="从原文摘录一条已成立的设定"></textarea></label>
        <label>剧情时间<input class="text_pole" data-wb="seedTime" placeholder="例如 第1天·清晨"></label>
        <fieldset><legend>开局知情人（留空仅作作者设定）</legend>${npcs.map(n =>
          `<label><input type="checkbox" data-wb="seedKnower" value="${escapeHtml(n.id)}">${escapeHtml(n.name || n.id)}</label>`).join(' ')}</fieldset>
        <label><input type="checkbox" data-wb="seedConfirmed">确认摘录是开局已成立的事实；条件、计划和未来事件应留在世界书中</label>
        <button class="menu_button" type="button" data-action="importCharacterSeed">确认导入当前聊天</button>`;
    const source = editor.querySelector('[data-wb="seedEntry"]');
    const refresh = () => {
        editor.querySelector('[data-wb="seedSource"]').textContent = preview.entries[Number(source.value)].content;
        editor.querySelector('[data-wb="seedExcerpt"]').value = '';
        editor.querySelector('[data-wb="seedConfirmed"]').checked = false;
        editor.querySelectorAll('[data-wb="seedKnower"]').forEach(box => { box.checked = false; });
    };
    source.addEventListener('change', refresh);
    refresh();
}

async function handleClick(event) {
    const tabBtn = event.target.closest('[role="tab"]');
    if (tabBtn) {
        switchTab(tabBtn.dataset.tab);
        return;
    }
    const button = event.target.closest('[data-action], .egm-close');
    if (!button) return;
    if (button.matches('.egm-close')) {
        popup?.complete(0);
        return;
    }
    const action = button.dataset.action;
    try {
        if (action === 'toggleNarratorBackground') {
            const { chatId, factId, enabled, secret } = button.dataset;
            if (chatId !== actions.getState().inspector?.chatId) throw Error('聊天已切换，请重新打开背景设定');
            const enable = enabled !== 'true';
            const secretConfirmed = enable && secret === 'true' && window.confirm('将这条秘密设为背景后，相关场景的旁白可能会写出它。确认启用？');
            if (enable && secret === 'true' && !secretConfirmed) return;
            button.disabled = true;
            try {
                await actions.setNarratorBackground(chatId, factId, enable, secretConfirmed);
            } finally {
                if (button.isConnected) button.disabled = false;
            }
            return;
        }
        if (action === 'gotoBackfill') {
            switchTab('backfill');
            return;
        }
        if (['createNpc', 'archiveNpc', 'restoreNpc', 'loadCharacterSeed', 'importCharacterSeed', 'openMergeNpc', 'cancelMergeNpc', 'confirmMergeNpc'].includes(action)) {
            const panel = root();
            const state = actions.getState();
            const chatId = state.inspector?.chatId;
            if (action === 'cancelMergeNpc') {
                clearMergeState(panel);
                return;
            }
            if (!state.hasChat || !chatId) throw Error('请先打开聊天');
            const field = key => panel.querySelector('[data-wb="' + key + '"]');
            const npcId = selectedNpcId;
            const stillHere = () => root() === panel && actions.getState().inspector?.chatId === chatId;
            button.disabled = true;
            try {
                if (action === 'createNpc') {
                    const result = await actions.createNpc({ name: field('newNpcName').value.trim() });
                    if (stillHere()) { selectedNpcId = result.npcId; field('newNpcName').value = ''; }
                } else if (action === 'archiveNpc') {
                    if (npcId) await actions.archiveNpc(npcId);
                } else if (action === 'restoreNpc') {
                    const result = await actions.restoreNpc(button.dataset.npcId);
                    if (stillHere()) selectedNpcId = result.npcId;
                } else if (action === 'openMergeNpc') {
                    if (state.running) throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
                    const npcs = Array.isArray(state.inspector?.npcs) ? state.inspector.npcs : [];
                    if (!npcId || !npcs.some(n => n.id === npcId)) throw Error('请先选择当前聊天的活跃角色');
                    if (npcs.length < 2) throw Error('当前聊天至少需要 2 位活跃角色才能合并');
                    mergeDraft = { chatId, sourceId: npcId, targetId: '' };
                    mergePreview = null;
                    mergePreviewSeq++;
                    renderMergeBox(panel, state);
                    return;
                } else if (action === 'confirmMergeNpc') {
                    if (state.running) throw Error('回填期间不能合并角色，请等待当前记忆任务结束');
                    if (!mergePreview || mergePreview.chatId !== chatId || mergePreview.sourceId !== npcId) {
                        throw Error('请先选择保留目标角色并预览双方记忆数');
                    }
                    if (!field('mergeConfirmed')?.checked) {
                        throw Error('请先勾选确认迁移');
                    }
                    if (!actions?.confirmMergeNpc) throw Error('当前版本暂不支持角色合并');
                    const result = await actions.confirmMergeNpc({
                        token: mergePreview.token,
                        sourceId: mergePreview.sourceId,
                        targetId: mergePreview.targetId
                    });
                    if (stillHere()) {
                        clearMergeState(panel);
                        selectedNpcId = result.targetId;
                        setNotice(`✓ 已将「${result.sourceName || result.sourceId}」合并到「${result.targetName || result.targetId}」（共 ${result.mergedMemoryCount} 条记忆）`, 'ok');
                    }
                } else if (action === 'loadCharacterSeed') {
                    seedPreview = null;
                    field('seedEditor').textContent = '';
                    const result = await actions.previewCharacterSeed(npcId);
                    if (!stillHere() || npcId !== selectedNpcId) return;
                    seedPreview = { ...result, npcId };
                    renderSeedEditor(panel, seedPreview, state.inspector.npcs);
                } else {
                    if (!seedPreview || seedPreview.chatId !== chatId || seedPreview.npcId !== npcId) throw Error('请先重新读取世界书');
                    if (!field('seedConfirmed').checked) throw Error('请先确认摘录是开局已成立的事实');
                    const result = await actions.importCharacterSeed({
                        token: seedPreview.token, index: Number(field('seedEntry').value),
                        excerpt: field('seedExcerpt').value.trim(), storyTime: field('seedTime').value.trim(),
                        knowers: [...panel.querySelectorAll('[data-wb="seedKnower"]:checked')].map(box => box.value), kind: 'fact'
                    });
                    if (stillHere()) setNotice(result.imported ? '已导入开局设定' : '这条设定已导入', 'ok');
                }
                if (stillHere()) renderWorkbench(actions.getState());
            } catch (error) {
                if (stillHere()) throw error;
            } finally {
                if (button.isConnected) button.disabled = false;
            }
            return;
        }
        if (action === 'selectNpc') {
            selectedNpcId = button.dataset.npcId || '';
            renderWorkbench(actions?.getState?.());
            return;
        }
        if (action === 'setFilter') {
            memoryFilter = button.dataset.filter || 'all';
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        if ((action === 'start' || action === 'reindex') && isApiDirty()) {
            setNotice('请先保存自定义接口设置再运行', 'error', 0);
            return;
        }
        if (action === 'start') {
            await actions.start(root().querySelector('[name="egm-mode"]:checked')?.value || 'gap');
        } else if (action === 'stop') {
            await actions.stop();
        } else if (action === 'reindex') {
            await actions.reindex();
        } else if (action === 'save') {
            button.disabled = true;
            const prevLabel = button.textContent;
            button.textContent = '保存中…';
            try {
                await saveApisFromPanel('✓ 接口设置已保存', button.dataset.kind || null);
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = prevLabel;
                }
            }
        } else if (action === 'fetch-models') {
            const kind = button.dataset.kind;
            const section = root()?.querySelector(`[data-api="${kind}"]`);
            const statusNode = section?.querySelector('[data-state="models-status"]');
            const selectNode = section?.querySelector('[data-field="fetchedModel"]');
            const modelInput = section?.querySelector('[data-field="model"]');
            if (!actions?.fetchModels) throw new Error('当前版本暂不支持拉取模型列表');
            button.disabled = true;
            const prevLabel = button.textContent;
            button.textContent = '拉取中…';
            if (statusNode) {
                statusNode.textContent = '正在拉取模型列表…';
                statusNode.dataset.kind = 'muted';
            }
            try {
                const res = await actions.fetchModels(kind, draft(kind));
                const models = Array.isArray(res?.models)
                    ? res.models
                    : (Array.isArray(res?.ids) ? res.ids.map(id => ({ id, label: id })) : []);
                const fmtLabel = res?.format === 'google' ? 'Google 原生' : 'OpenAI 兼容';
                if (selectNode?.isConnected) {
                    if (models.length) {
                        const currentVal = String(modelInput?.value || '').trim();
                        const placeholderOpt = `<option value="">选择已拉取的模型（共 ${models.length} 个）…</option>`;
                        const opts = models.map(m => `<option value="${escapeHtml(m.id)}" ${m.id === currentVal ? 'selected' : ''}>${escapeHtml(m.label || m.id)}</option>`).join('');
                        selectNode.innerHTML = placeholderOpt + opts;
                        selectNode.hidden = false;
                    } else {
                        selectNode.innerHTML = '';
                        selectNode.hidden = true;
                    }
                }
                if (statusNode?.isConnected) {
                    statusNode.textContent = models.length
                        ? `✓ 已拉取 ${models.length} 个模型（${fmtLabel}）`
                        : `未返回可用模型（${fmtLabel}），请手动填写模型名`;
                    statusNode.dataset.kind = models.length ? 'ok' : 'warn';
                }
            } catch (error) {
                if (statusNode?.isConnected) {
                    statusNode.textContent = error?.message || String(error);
                    statusNode.dataset.kind = 'error';
                }
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = prevLabel;
                }
            }
            return;
        } else if (action === 'test') {
            const kind = button.dataset.kind;
            const resultNode = root()?.querySelector(`[data-api-result="${kind}"]`);
            button.disabled = true;
            button.textContent = '测试中…';
            if (resultNode) resultNode.textContent = '';
            try {
                const result = await actions.testApi(kind, draft(kind));
                if (resultNode?.isConnected) resultNode.textContent = typeof result === 'string' ? result : (result?.message || '连接成功');
            } catch (error) {
                if (resultNode?.isConnected) resultNode.textContent = error?.message || String(error);
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = '测试连接';
                    updateApiVisibility(button.closest('.egm-api'));
                }
            }
        } else if (action === 'bindLegacyProbe' || action === 'bindLegacyForce') {
            if (!actions?.bindLegacyVectors) throw new Error('当前版本暂不支持旧向量认领');
            const force = action === 'bindLegacyForce';
            button.disabled = true;
            try {
                const res = await actions.bindLegacyVectors({ force });
                const kind = res?.noticeKind || (res?.ok ? 'ok' : (res?.status === 'mismatch' ? 'warn' : (res?.status === 'error' ? 'error' : 'muted')));
                setNotice(res?.message || (force ? '已直接沿用当前向量空间。' : '已完成旧向量探针校验。'), kind);
            } finally {
                if (button.isConnected) button.disabled = false;
            }
        } else if (action === 'saveNpcMeta') {
            await saveNpcMetaFromPanel();
        } else if (action === 'toggleEpisodeExpand') {
            const factId = button.dataset.factId;
            if (!factId) return;
            if (expandedEpisodeIds.has(factId)) expandedEpisodeIds.delete(factId);
            else expandedEpisodeIds.add(factId);
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        } else if (action === 'unconsolidateEpisode') {
            const factId = button.dataset.factId;
            if (!factId || !actions?.unconsolidateEpisode) return;
            const ok = await actions.unconsolidateEpisode(factId);
            if (ok) {
                expandedEpisodeIds.delete(factId);
                refreshMemoryPanel();
                setNotice('✓ 已解除大事件合并，恢复原始细节', 'ok');
            }
        } else if (action === 'runEpisodeConsolidation') {
            if (!actions?.runEpisodeConsolidation) throw new Error('当前版本暂不支持批量合并整理');
            button.disabled = true;
            const prevLabel = button.textContent;
            button.textContent = '整理中…';
            try {
                const res = await actions.runEpisodeConsolidation(prog => {
                    if (button.isConnected && prog?.total) {
                        button.textContent = `整理中 ${prog.current}/${prog.total}…`;
                    }
                });
                if (res?.consolidatedCount > 0) {
                    setNotice(`✓ 已合并 ${res.consolidatedCount} 个大事件（共折叠 ${res.foldedFactsCount} 条细节）`, 'ok');
                } else if (res?.errors?.length) {
                    setNotice(`合并整理未完成：${res.errors[0]}`, 'warn', 0);
                } else {
                    setNotice('暂无满足条件的待合并旧事件', 'muted');
                }
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = prevLabel;
                }
            }
        } else if (action === 'toggleFactCore') {
            const factId = button.dataset.factId;
            const cur = button.dataset.isCore === '1';
            if (!factId || !actions?.toggleFactCore) return;
            const res = await actions.toggleFactCore(factId, !cur);
            if (res?.ok) {
                refreshMemoryPanel();
                setNotice(res.isCore ? '⭐ 已标为核心记忆（常驻提示词顶部）' : '☆ 已取消核心记忆标记', 'ok');
            }
        } else if (action === 'revokeFact') {
            const factId = button.dataset.factId;
            if (!selectedNpcId || !factId || !actions?.revokeNpcFact) return;
            await actions.revokeNpcFact(selectedNpcId, factId);
            setNotice(`✓ 已让「${selectedNpcId}」忘却该条记忆`, 'ok');
        } else if (action === 'deleteFact') {
            const factId = button.dataset.factId;
            if (!factId || !actions?.deleteFact) return;
            await actions.deleteFact(factId);
            setNotice('✓ 已删除该条记忆', 'ok');
        } else if (action === 'previewFloor') {
            const panelNode = root();
            const floorInput = panelNode?.querySelector('[data-preview-field="floor"]');
            const floorNum = Number(floorInput?.value) || 0;
            const currentFilter = {
                includeTags: panelNode?.querySelector('[data-config-field="includeTags"]')?.value || '',
                includeRegex: panelNode?.querySelector('[data-config-field="includeRegex"]')?.value || '',
                excludeTags: panelNode?.querySelector('[data-config-field="excludeTags"]')?.value || '',
                excludeRegex: panelNode?.querySelector('[data-config-field="excludeRegex"]')?.value || '',
            };
            if (actions?.previewFloor) {
                button.disabled = true;
                const prevLabel = button.textContent;
                button.textContent = '预览中…';
                try {
                    const res = await actions.previewFloor(floorNum, currentFilter);
                    updateFloorPreviewDom(panelNode, res);
                } finally {
                    if (button.isConnected) {
                        button.disabled = false;
                        button.textContent = prevLabel;
                    }
                }
            }
        } else if (action === 'exportCompact') {
            if (!actions?.exportGraphFile) throw new Error('当前版本暂不支持导出备份');
            const res = await actions.exportGraphFile({ includeEmbeddings: false });
            if (!res?.json) throw new Error('导出结果为空');
            triggerJsonDownload(res.filename, res.json);
            setNotice(`✓ 已导出：${res.filename || '哈罗记忆库_备份.json'}`, 'ok');
        } else if (action === 'importFile') {
            root()?.querySelector('[data-wb="importFileInput"]')?.click();
            return;
        } else if (action === 'unhidePluginFloors') {
            if (!actions?.unhidePluginFloors) throw new Error('当前版本暂不支持恢复插件隐藏楼层');
            const res = await actions.unhidePluginFloors();
            setNotice(res?.message || '✓ 已恢复插件隐藏的楼层', 'ok');
        } else if (action === 'clearChat') {
            if (!clearConfirmArmed) {
                clearConfirmArmed = true;
                button.textContent = '确认清空？再点一次';
                button.classList.add('is-armed');
                if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
                clearConfirmTimer = setTimeout(resetClearConfirm, 3000);
                return;
            }
            resetClearConfirm();
            if (!actions?.clearGraph) throw new Error('当前版本暂不支持清空记忆');
            await actions.clearGraph();
            setNotice('✓ 已清空本聊记忆', 'ok');
        }
    } catch (error) {
        const msg = error?.message || String(error);
        setNotice(action === 'start' ? `记忆提取失败：${msg}` : msg, 'error', 0);
    }
    refreshMemoryPanel();
}

function bindPanel() {
    const panel = root();
    if (!panel) return;
    panel.addEventListener('click', handleClick);
    panel.querySelector('[data-wb="narratorBackground"]')?.addEventListener('toggle', () => {
        renderNarratorCandidates(panel, actions.getState());
    });

    panel.addEventListener('keydown', event => {
        const tabBtn = event.target.closest('[role="tab"]');
        if (tabBtn && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            event.preventDefault();
            const tabs = [...panel.querySelectorAll('[role="tab"]')];
            const idx = tabs.indexOf(tabBtn);
            if (idx < 0) return;
            const nextIdx = event.key === 'ArrowRight'
                ? (idx + 1) % tabs.length
                : (idx - 1 + tabs.length) % tabs.length;
            switchTab(tabs[nextIdx].dataset.tab);
            tabs[nextIdx].focus();
            return;
        }
        if (event.key === 'Enter' && event.target.matches('[data-wb="aliases"], [data-wb="abilities"]')) {
            event.preventDefault();
            saveNpcMetaFromPanel()
                .then(() => refreshMemoryPanel())
                .catch(err => setNotice(err?.message || String(err), 'error', 0));
        }
    });

    panel.addEventListener('change', async event => {
        const target = event.target;
        if (target.matches('[data-wb="npcSelect"]')) {
            selectedNpcId = target.value;
            renderWorkbench(actions?.getState?.());
            return;
        }
        if (target.matches('[data-wb="mergeTarget"]')) {
            try {
                await handleMergeTargetChange(panel, target.value);
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        if (target.matches('[data-wb="aliases"], [data-wb="abilities"]')) {
            try {
                await saveNpcMetaFromPanel();
                refreshMemoryPanel();
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        if (target.matches('[data-wb="importFileInput"]')) {
            const file = target.files?.[0];
            target.value = '';
            if (!file) return;
            try {
                if (!actions?.importGraphFile) throw new Error('当前版本暂不支持导入备份');
                const text = await file.text();
                const res = await actions.importGraphFile(text);
                setNotice(`✓ 已导入 ${res.npcs} 位角色 / ${res.facts} 条记忆`, 'ok');
                refreshMemoryPanel();
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        if (target.matches('[name="egm-mode"]')) {
            panel.querySelectorAll('.egm-radio-card').forEach(card => {
                const radio = card.querySelector('input[type="radio"]');
                card.classList.toggle('is-selected', Boolean(radio?.checked));
            });
            return;
        }
        if (target.matches('[data-preview-field="floor"]')) {
            const previewBtn = panel.querySelector('[data-action="previewFloor"]');
            if (previewBtn) previewBtn.click();
            return;
        }
        if (target.matches('[data-config-field]')) {
            if (target.matches('[data-config-field="speakerMode"]')) {
                const activeSpeakerField = panel.querySelector('[data-config="activeSpeaker"]');
                if (activeSpeakerField) activeSpeakerField.hidden = target.value !== 'manual';
            }
            try {
                await saveSettingsFromPanel();
                refreshMemoryPanel();
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        const api = target.closest('.egm-api');
        if (api) {
            const kind = api.dataset.api;
            if (target.matches('[data-field="fetchedModel"]')) {
                const selectedModel = String(target.value || '').trim();
                if (selectedModel) {
                    const modelInput = api.querySelector('[data-field="model"]');
                    if (modelInput) modelInput.value = selectedModel;
                    if (kind === 'summary' || kind === 'vector') apiDirty[kind] = true;
                    const resNode = api.querySelector('[data-api-result]');
                    if (resNode) resNode.textContent = '';
                    refreshMemoryPanel();
                }
                return;
            }
            updateApiVisibility(api);
            const resNode = api.querySelector('[data-api-result]');
            if (resNode) resNode.textContent = '';
            const mode = api.querySelector('[data-field="mode"]')?.value;
            const profileId = kind === 'summary' ? (api.querySelector('[data-field="profileId"]')?.value || '') : '';
            const autoSaveMode = (kind === 'summary' && (mode === 'tavern' || (mode === 'profile' && Boolean(profileId))))
                || (kind === 'vector' && mode === 'disabled');
            if (autoSaveMode) {
                try {
                    await saveApisFromPanel('✓ 已自动保存', kind);
                    refreshMemoryPanel();
                } catch (err) {
                    if (kind === 'summary' || kind === 'vector') apiDirty[kind] = true;
                    setNotice(err?.message || String(err), 'error', 0);
                }
                return;
            }
            if (kind === 'summary' || kind === 'vector') apiDirty[kind] = true;
            if (kind === 'summary' && mode === 'profile' && !profileId) {
                setNotice('请选择一个连接档后保存', 'warn', 0);
            }
        }
    });

    panel.addEventListener('input', event => {
        const target = event.target;
        if (target.matches('[data-wb="search"]')) {
            memorySearchQuery = target.value || '';
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        const api = target.closest('.egm-api');
        if (!api) return;
        const kind = api.dataset.api;
        if (kind === 'summary' || kind === 'vector') apiDirty[kind] = true;
        else { apiDirty.summary = true; apiDirty.vector = true; }
        const resNode = api.querySelector('[data-api-result]');
        if (resNode) resNode.textContent = '';
    });

    panel.querySelectorAll('.egm-api').forEach(updateApiVisibility);
    switchTab(activeTab);
}

export function refreshMemoryPanel() {
    const panel = root();
    if (!panel || !actions?.getState) return;
    const state = actions.getState();
    const inspector = state.inspector || {};
    const factCount = Number(inspector.factCount ?? state.factCount) || 0;
    const npcCount = Array.isArray(inspector.npcs) ? inspector.npcs.length : 0;
    const coveredFloorCount = Number(inspector.coveredFloorCount) || 0;
    const pluginHiddenCount = Number(inspector.pluginHiddenCount) || 0;
    const chatLabel = inspector.chatId || state.chatName || (state.hasChat ? '当前聊天' : '未打开聊天');

    const chatNode = panel.querySelector('[data-state="chat"]');
    if (chatNode) {
        chatNode.textContent = chatLabel;
        chatNode.title = chatLabel;
    }
    const countsNode = panel.querySelector('[data-state="counts"]');
    const timelineSuffix = inspector.timeAnchor?.currentLabel ? ` · 时间轴：${inspector.timeAnchor.currentLabel}` : '';
    if (countsNode) countsNode.textContent = `${npcCount} 位角色 · ${factCount} 条记忆 · 已覆盖 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼${timelineSuffix}`;
    const coverageNode = panel.querySelector('[data-state="coverageCounts"]');
    if (coverageNode) coverageNode.textContent = `已覆盖 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼`;
    const backendSyncNode = panel.querySelector('[data-state="backendSync"]');
    if (backendSyncNode) backendSyncNode.textContent = `酒馆后端同步状态：${formatBackendSyncText(inspector)}`;

    const s = state.settings || {};
    const recentWindowNode = panel.querySelector('[data-state="recentWindow"]');
    if (recentWindowNode) recentWindowNode.textContent = String(Number(s.recentWindowSize) || 16);

    const syncField = (name, value, isCheckbox = false) => {
        const el = panel.querySelector(`[data-config-field="${name}"]`);
        if (!el || document.activeElement === el) return;
        if (isCheckbox) el.checked = Boolean(value);
        else el.value = String(value ?? '');
    };
    const speakerMode = s.speakerMode || 'follow';
    syncField('speakerMode', speakerMode);
    syncField('activeSpeaker', s.activeSpeaker || '');
    const activeSpeakerField = panel.querySelector('[data-config="activeSpeaker"]');
    if (activeSpeakerField) activeSpeakerField.hidden = speakerMode !== 'manual';
    syncField('isolationMode', s.isolationMode || 'strict');
    syncField('recentWindowSize', Number(s.recentWindowSize) || 16);
    syncField('topK', Number(s.topK) || 8);
    syncField('maxPromptChars', Number(s.maxPromptChars) || 3200);
    const rawSyncBatchTokens = Number(s.backfillBatchTokens);
    syncField('backfillBatchTokens', Number.isFinite(rawSyncBatchTokens) && rawSyncBatchTokens > 0
        ? Math.min(200000, Math.max(1500, Math.round(rawSyncBatchTokens)))
        : 0);
    syncField('maskAbsentHistory', s.maskAbsentHistory !== false, true);
    syncField('hideUnresolvedLedger', Boolean(s.hideUnresolvedLedger), true);
    syncField('autoHideCoveredFloors', s.autoHideCoveredFloors !== false, true);
    syncField('showHaroFab', s.showHaroFab !== false, true);
    syncField('skipRefusedSources', Boolean(s.skipRefusedSources), true);
    syncField('inlineConsolidateEnabled', s.inlineConsolidateEnabled !== false, true);
    const consolidatePreviewNode = panel.querySelector('[data-state="consolidationPreview"]');
    if (consolidatePreviewNode && actions?.getConsolidationPreview) {
        const p = actions.getConsolidationPreview();
        consolidatePreviewNode.textContent = !p || !p.totalGroups
            ? '暂无待合并的同场景连续旧事件（满 4 条同场景同知情记忆自动可合并）'
            : `检测到 ${p.totalGroups} 个待整理场景桶（共 ${p.totalFacts} 条细碎事实），可压缩为高密度大事件总览`;
    }
    const consolidateBtn = panel.querySelector('[data-action="runEpisodeConsolidation"]');
    if (consolidateBtn) consolidateBtn.disabled = !state.hasChat || Boolean(state.running);
    syncField('includeTags', s.includeTags || '');
    syncField('includeRegex', s.includeRegex || '');
    syncField('excludeTags', s.excludeTags || '');
    syncField('excludeRegex', s.excludeRegex || '');
    const prefixInput = panel.querySelector('[data-api="summary"] [data-field="customSystemPrefix"]');
    if (prefixInput && document.activeElement !== prefixInput && !apiDirty.summary) {
        prefixInput.value = String(state.summaryApi?.customSystemPrefix || '');
    }
    for (const kind of ['summary', 'vector']) {
        if (apiDirty[kind]) continue;
        const apiCfg = kind === 'summary' ? state.summaryApi : state.vectorApi;
        const section = panel.querySelector(`[data-api="${kind}"]`);
        const fmtSelect = section?.querySelector('[data-field="apiFormat"]');
        if (fmtSelect && document.activeElement !== fmtSelect) {
            const nextFmt = ['auto', 'openai', 'google'].includes(apiCfg?.apiFormat) ? apiCfg.apiFormat : 'auto';
            if (fmtSelect.value !== nextFmt) {
                fmtSelect.value = nextFmt;
                updateApiVisibility(section);
            }
        }
    }

    const unhideBtn = panel.querySelector('[data-action="unhidePluginFloors"]');
    if (unhideBtn) unhideBtn.disabled = !state.hasChat || pluginHiddenCount === 0;

    const progressNode = panel.querySelector('[data-state="progress"]');
    if (progressNode) progressNode.textContent = state.progress || (state.running ? '正在提取…' : '可开始提取');
    const track = panel.querySelector('[data-state="progressTrack"]');
    if (track) track.classList.toggle('is-running', Boolean(state.running));

    const skipSummaryNode = panel.querySelector('[data-state="skipSummary"]');
    if (skipSummaryNode) {
        if (!skipSummaryNode.style) skipSummaryNode.style = {};
        const summary = state.skipSummary || inspector.skipSummary || '';
        if (summary) {
            skipSummaryNode.textContent = `跳过提示：${summary}`;
            skipSummaryNode.style.display = '';
        } else {
            skipSummaryNode.textContent = '';
            skipSummaryNode.style.display = 'none';
        }
    }

    const dirty = isApiDirty();
    const startBtn = panel.querySelector('[data-action="start"]');
    const stopBtn = panel.querySelector('[data-action="stop"]');
    if (startBtn) {
        startBtn.hidden = Boolean(state.running);
        startBtn.disabled = !state.hasChat || Boolean(state.running) || dirty;
    }
    if (stopBtn) {
        stopBtn.hidden = !state.running;
        stopBtn.disabled = !state.running;
    }

    const reindexBar = panel.querySelector('[data-state="reindexBar"]');
    const vectorEnabled = (state.vectorApi?.mode || 'disabled') !== 'disabled';
    if (reindexBar) reindexBar.hidden = !vectorEnabled;
    const reindexBtn = panel.querySelector('[data-action="reindex"]');
    if (reindexBtn) reindexBtn.disabled = !state.hasChat || Boolean(state.running) || dirty;

    const legacyBar = panel.querySelector('[data-state="legacyBar"]');
    if (legacyBar) {
        const legacyCount = Number(inspector.legacyVectorCount) || 0;
        legacyBar.hidden = legacyCount <= 0;
        const legacyText = legacyBar.querySelector('[data-state="legacyText"]');
        if (legacyText) {
            const probeLabel = formatProbeStatus(inspector.probeStatus);
            const probeStatus = probeLabel ? `（探针状态：${probeLabel}）` : '';
            legacyText.textContent = `共 ${legacyCount} 条未绑定空间向量${probeStatus}`;
        }
    }

    renderWorkbench(state);
    switchTab(activeTab);
}

export function isOpen() {
    return Boolean(popup && root());
}

export function toggleMemoryCenter(initialTab = 'memories') {
    if (isOpen()) {
        try { popup.completeCancelled(); } catch { root()?.remove(); popup = null; }
        return false;
    }
    return openMemoryCenter(initialTab);
}

export function openMemoryCenter(initialTab = 'memories') {
    if (!actions?.getState) return false;
    activeTab = VALID_TABS.has(initialTab) ? initialTab : 'memories';
    if (popup && root()) {
        switchTab(activeTab);
        refreshMemoryPanel();
        actions?.onPanelStateChange?.(true);
        return true;
    }
    apiDirty = { summary: false, vector: false };
    pendingMetaSave = null;
    selectedNpcId = '';
    seedPreview = null;
    mergeDraft = null;
    mergePreview = null;
    mergePreviewSeq++;
    resetClearConfirm();
    popup = new Popup(panelHtml(actions.getState()), POPUP_TYPE.DISPLAY, '', {
        large: true,
        allowVerticalScrolling: true,
        onOpen: () => {
            bindPanel();
            actions?.onPanelStateChange?.(true);
        },
        onClose: () => {
            resetClearConfirm();
            seedPreview = null;
            mergeDraft = null;
            mergePreview = null;
            mergePreviewSeq++;
            popup = null;
            actions?.onPanelStateChange?.(false);
        }
    });
    popup.show();
    refreshMemoryPanel();
    return true;
}

export function mountMemoryWand(nextActions) {
    actions = nextActions;
    const menu = document.querySelector('#extensionsMenu');
    if (!menu) return false;
    let entry = document.getElementById(MENU_ID);
    if (!entry) {
        entry = document.createElement('div');
        entry.id = MENU_ID;
        entry.className = 'list-group-item flex-container flexGap5';
        entry.tabIndex = 0;
        entry.setAttribute('role', 'button');
        const button = document.createElement('div');
        button.id = 'eg-memory-wand-button';
        button.className = 'fa-fw fa-solid fa-book-open extensionsMenuExtensionButton';
        const label = document.createElement('span');
        label.textContent = '哈罗记忆库';
        const open = () => openMemoryCenter('memories');
        entry.addEventListener('click', event => { event.preventDefault(); open(); });
        entry.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } });
        entry.append(button, label);
    }
    if (entry.parentElement !== menu) menu.append(entry);
    return true;
}
