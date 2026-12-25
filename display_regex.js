export const DISPLAY_HIDE_REGEX_ID = 'epistemic-graph-rag-hide-tags-v1';
export const DISPLAY_HIDE_SCRIPT_NAME = '哈罗记忆库 (Epistemic GraphRAG)：隐藏 <ta_graph_delta> / <graph_op>';
export const DISPLAY_HIDE_FIND_REGEX = '/\\s*(?:<ta_graph_delta\\b[^>]*>[\\s\\S]*?(?:<\\/ta_graph_delta\\s*>|$)|<graph_op\\b[^>]*>[\\s\\S]*?(?:<\\/graph_op\\s*>|$)|<ta_graph_retcon\\b[^>]*>[\\s\\S]*?(?:<\\/ta_graph_retcon\\s*>|$))/gi';

export function buildDisplayHideRegexScript() {
    return {
        id: DISPLAY_HIDE_REGEX_ID,
        scriptName: DISPLAY_HIDE_SCRIPT_NAME,
        findRegex: DISPLAY_HIDE_FIND_REGEX,
        replaceString: '',
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: true,
        promptOnly: false,
        runOnEdit: true,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null
    };
}

function samePlacement(a, b) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

export function ensureDisplayHideRegex(ctx) {
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return false;
    if (!Array.isArray(ext.regex)) ext.regex = [];

    const desired = buildDisplayHideRegexScript();
    const existingIdx = ext.regex.findIndex(item => item?.id === DISPLAY_HIDE_REGEX_ID);

    if (existingIdx < 0) {
        ext.regex.push(desired);
        ctx.saveSettingsDebounced?.();
        return true;
    }

    const cur = ext.regex[existingIdx] || {};
    const changed = cur.scriptName !== desired.scriptName ||
        cur.findRegex !== desired.findRegex ||
        cur.replaceString !== desired.replaceString ||
        cur.markdownOnly !== true ||
        cur.promptOnly !== false ||
        cur.runOnEdit !== true ||
        cur.substituteRegex !== 0 ||
        !samePlacement(cur.placement, desired.placement);

    if (!changed) return false;

    ext.regex[existingIdx] = {
        ...cur,
        ...desired,
        disabled: typeof cur.disabled === 'boolean' ? cur.disabled : false
    };
    ctx.saveSettingsDebounced?.();
    return true;
}
