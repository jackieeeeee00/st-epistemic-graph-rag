/**
 * Epistemic Hybrid GraphRAG 核心引擎
 * 解决多角色知情边界（Epistemic Boundary）与百楼级长期记忆（500+ Floors Long-Term Memory）
 */
import { floorStamp, floorStampMatches } from './backfill.js';

const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

const SINGLE_CHAR_STOPWORDS = new Set([
    '的', '了', '把', '在', '是', '和', '与', '就', '都', '而', '及', '着', '过',
    '被', '给', '让', '向', '往', '从', '到', '于', '呢', '吗', '吧', '啊', '呀', '哦', '嘛'
]);

const ENGLISH_STOPWORDS = new Set([
    'the', 'a', 'an', 'in', 'on', 'at', 'to', 'of', 'for', 'is', 'are', 'was', 'were',
    'be', 'been', 'and', 'or', 'but', 'with', 'by', 'from', 'as', 'it', 'its', 'this',
    'that', 'has', 'have', 'had', 'not', 'no', 'do', 'does', 'did'
]);

const GROUP_TERMS = new Set(['众人', '大家', '全员', '所有人', '在场所有人', '*', 'all']);
const OPENING_MEMORY_LABEL = '世界书开局设定，仅说明当时；当前状态须有后续证据';
const STANDING_ADDRESS_CONVENTION_RE = /(?:专属称呼|私密称呼|私下称呼|爱称|昵称|改口(?:叫|喊|称)|约定(?:好)?(?:互相)?(?:叫|喊|称呼)|称呼(?:约定|规矩|习惯|方式)|私下(?:里)?(?:叫|喊|唤|称)|外人面前(?:叫|喊|称)|只有(?:两人|私下|独处)时(?:叫|喊|称)|以后(?:就)?(?:叫|喊|唤)|只准.{0,8}(?:叫|喊|称)|【(?:称呼约定|专属称呼|私密称呼|爱称约定)】)/;
const STANDING_CONVENTION_TIP = '（请严格延续上述约定称呼；若属私密称呼，仅在私下/符合约定场合自然使用，切勿遗忘或在旁人面前无意暴露）';

export function isStandingAddressOrVowFact(fact, overrideText = null) {
    if (!fact || fact.isEpisode || fact.supersededBy) return false;
    if (fact.isStandingConvention === true) return true;
    const text = typeof overrideText === 'string' ? overrideText : fact.content;
    return typeof text === 'string' && STANDING_ADDRESS_CONVENTION_RE.test(text);
}

const EDGE_PRIORITY = {
    ACTOR: 5,
    WORLD_BOOK: 4,
    WITNESS: 4,
    INFERRED: 3,
    HEARSAY: 2,
    RUMOR_FALSE: 1
};

function words(text, extraDictTerms = []) {
    const terms = new Set();
    if (typeof text !== 'string' || !text) return terms;
    const lower = text.toLowerCase();
    for (const part of wordSegmenter.segment(lower)) {
        if (!part.isWordLike) continue;
        const seg = part.segment;
        if (seg.length === 1 && SINGLE_CHAR_STOPWORDS.has(seg)) continue;
        if (ENGLISH_STOPWORDS.has(seg)) continue;
        terms.add(seg);
    }
    if (Array.isArray(extraDictTerms) && extraDictTerms.length) {
        const sorted = [...new Set(extraDictTerms
            .filter(t => typeof t === 'string' && t.trim().length >= 2)
            .map(t => t.trim().toLowerCase()))]
            .sort((a, b) => b.length - a.length);
        for (const dictTerm of sorted) {
            if (lower.includes(dictTerm)) {
                terms.add(dictTerm);
            }
        }
    }
    return terms;
}

function abilityNames(values) {
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string' || !v.trim())) {
        throw new Error('能力请填写为非空名称的数组');
    }
    return [...new Set(values.map(v => v.trim()))];
}

function normalizeFactAbilities(values) {
    if (values == null) return [];
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string')) {
        throw new Error('能力请填写为非空名称的数组');
    }
    return [...new Set(values.map(v => v.trim()).filter(Boolean))];
}

function normalizeNpcNameList(values) {
    if (!Array.isArray(values)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of values) {
        if (typeof raw !== 'string') continue;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(trimmed);
    }
    return out;
}

function isConflictRumorCandidate(edge) {
    return Boolean(edge && (edge.sourceType === 'RUMOR_FALSE' || (edge.sourceType === 'HEARSAY' && edge.distortedContent)));
}

function pickLatestConflictRumor(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    const msgA = Number.isFinite(a.learnedAtMsg) ? a.learnedAtMsg : -Infinity;
    const msgB = Number.isFinite(b.learnedAtMsg) ? b.learnedAtMsg : -Infinity;
    return msgB > msgA ? b : a;
}

function cloneAndRemapEdge(edge, remapRef = v => v) {
    if (!edge || typeof edge !== 'object') return edge;
    const { _termsCache, ...rest } = edge;
    const next = {
        ...rest,
        sourceNpc: rest.sourceNpc ? remapRef(rest.sourceNpc) : null,
        ...(rest.distortedEmbedding ? { distortedEmbedding: new Float32Array(rest.distortedEmbedding) } : {}),
        ...(Array.isArray(rest.basisFactIds) ? { basisFactIds: [...rest.basisFactIds] } : {})
    };
    if (rest.conflictRumor && typeof rest.conflictRumor === 'object') {
        next.conflictRumor = {
            ...rest.conflictRumor,
            sourceNpc: rest.conflictRumor.sourceNpc ? remapRef(rest.conflictRumor.sourceNpc) : null
        };
    }
    return next;
}

function mergeKnowledgeEdge(existingEdge, incomingEdge) {
    if (!existingEdge) return incomingEdge;
    if (!incomingEdge) return existingEdge;

    const pExisting = EDGE_PRIORITY[existingEdge.sourceType] || 0;
    const pIncoming = EDGE_PRIORITY[incomingEdge.sourceType] || 0;

    let winner = existingEdge;
    let loser = incomingEdge;

    if (pIncoming > pExisting) {
        winner = incomingEdge;
        loser = existingEdge;
    } else if (pIncoming === pExisting) {
        const existingDistorted = Boolean(existingEdge.distortedContent);
        const incomingDistorted = Boolean(incomingEdge.distortedContent);
        if (existingDistorted !== incomingDistorted) {
            if (!incomingDistorted) {
                winner = incomingEdge;
                loser = existingEdge;
            }
        } else {
            const msgExisting = Number.isFinite(existingEdge.learnedAtMsg) ? existingEdge.learnedAtMsg : Infinity;
            const msgIncoming = Number.isFinite(incomingEdge.learnedAtMsg) ? incomingEdge.learnedAtMsg : Infinity;
            if (msgIncoming < msgExisting) {
                winner = incomingEdge;
                loser = existingEdge;
            } else if (msgIncoming === msgExisting && (incomingEdge.confidence ?? 0) > (existingEdge.confidence ?? 0)) {
                winner = incomingEdge;
                loser = existingEdge;
            }
        }
    }

    const merged = cloneAndRemapEdge(winner);
    let conflictRumor = pickLatestConflictRumor(winner.conflictRumor, loser.conflictRumor);
    const winnerPriority = EDGE_PRIORITY[winner.sourceType] || 0;
    if (winnerPriority >= 4 && isConflictRumorCandidate(loser)) {
        const loserAsRumor = {
            sourceType: loser.sourceType,
            sourceNpc: loser.sourceNpc || null,
            learnedAtMsg: loser.learnedAtMsg,
            distortedContent: loser.distortedContent || ''
        };
        conflictRumor = pickLatestConflictRumor(conflictRumor, loserAsRumor);
    }
    if (conflictRumor) {
        merged.conflictRumor = { ...conflictRumor };
    }
    if (!merged.noticedCue && loser.noticedCue && winnerPriority >= 4) {
        merged.noticedCue = loser.noticedCue;
    }
    return merged;
}

function remapRefArray(arr, remapFn) {
    if (!Array.isArray(arr)) return arr;
    const seen = new Set();
    const out = [];
    for (const item of arr) {
        const mapped = typeof item === 'string' ? remapFn(item) : item;
        if (!seen.has(mapped)) {
            seen.add(mapped);
            out.push(mapped);
        }
    }
    return out;
}

export const STATUS_FIELDS = ['location', 'state', 'mood', 'outfit', 'goal', 'items', 'personality'];

export function statusFieldMaxLen(field) {
    return (field === 'items' || field === 'personality') ? 120 : 60;
}

const STATUS_FIELD_ALIASES = {
    items: ['inventory'],
    goal: ['goals'],
    personality: ['traits'],
    outfit: ['clothing', 'clothes'],
    mood: ['emotion'],
};

export function normalizeStatusFieldValue(field, rawVal) {
    if (rawVal === undefined) return undefined;
    if (rawVal === null || rawVal === '') return '';
    if (typeof rawVal === 'string') {
        return rawVal.trim().slice(0, statusFieldMaxLen(field));
    }
    if (Array.isArray(rawVal)) {
        const seen = new Set();
        const parts = [];
        for (const item of rawVal) {
            if (typeof item !== 'string' && typeof item !== 'number') continue;
            const trimmed = String(item).trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            parts.push(trimmed);
        }
        return parts.join('、').slice(0, statusFieldMaxLen(field));
    }
    return undefined;
}

export function extractNormalizedStatusFields(fieldsObj) {
    if (!fieldsObj || typeof fieldsObj !== 'object' || Array.isArray(fieldsObj)) return {};
    const out = {};
    for (const field of STATUS_FIELDS) {
        let hasVal = Object.prototype.hasOwnProperty.call(fieldsObj, field) && fieldsObj[field] !== undefined;
        let rawVal = hasVal ? fieldsObj[field] : undefined;
        if (!hasVal) {
            const aliases = STATUS_FIELD_ALIASES[field];
            if (aliases) {
                for (const alias of aliases) {
                    if (Object.prototype.hasOwnProperty.call(fieldsObj, alias) && fieldsObj[alias] !== undefined) {
                        rawVal = fieldsObj[alias];
                        hasVal = true;
                        break;
                    }
                }
            }
        }
        if (!hasVal) continue;
        const cleanVal = normalizeStatusFieldValue(field, rawVal);
        if (cleanVal !== undefined) {
            out[field] = cleanVal;
        }
    }
    return out;
}

export function normalizeNpcMatchKey(raw) {
    if (typeof raw !== 'string') return '';
    const stripped = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (!stripped) return '';
    return stripped
        .replace(/（[^）]*）/g, '')
        .replace(/\([^)]*\)/g, '')
        .replace(/【[^】]*】/g, '')
        .replace(/\[[^\]]*\]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function cloneStatusOverrideFieldMap(fieldMap) {
    const out = {};
    if (!fieldMap || typeof fieldMap !== 'object') return out;
    for (const field of STATUS_FIELDS) {
        const ov = fieldMap[field];
        if (!ov || typeof ov !== 'object') continue;
        if (typeof ov.value !== 'string') continue;
        const floor = Number.isFinite(Number(ov.floor)) ? Math.max(0, Math.floor(Number(ov.floor))) : 0;
        out[field] = {
            value: ov.value.trim().slice(0, statusFieldMaxLen(field)),
            floor
        };
    }
    return out;
}

function normalizeTagInputList(input) {
    const rawItems = Array.isArray(input)
        ? input.flatMap(item => (typeof item === 'string' ? item.split(/[,，、;；\r\n]+/) : []))
        : (typeof input === 'string' ? input.split(/[,，、;；\r\n]+/) : []);
    const seen = new Set();
    const out = [];
    for (const raw of rawItems) {
        const trimmed = raw.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

function eventHasNpcRef(ev, isRefFn) {
    if (!ev || typeof ev !== 'object') return false;
    if (Array.isArray(ev.participants) && ev.participants.some(isRefFn)) return true;
    if (Array.isArray(ev.earlierParticipants) && ev.earlierParticipants.some(isRefFn)) return true;
    if (Array.isArray(ev.userMsgPresent) && ev.userMsgPresent.some(isRefFn)) return true;
    if (isRefFn(ev.worldbookSeed?.subject)) return true;
    if (Array.isArray(ev.worldbookSeed?.knowers) && ev.worldbookSeed.knowers.some(isRefFn)) return true;
    if (ev.statusDelta && typeof ev.statusDelta === 'object' && Object.keys(ev.statusDelta).some(isRefFn)) return true;
    if (Array.isArray(ev.relationDelta) && ev.relationDelta.some(r => r && (isRefFn(r.from) || isRefFn(r.to)))) return true;
    return false;
}

function remapEventRecord(ev, remapFn) {
    if (!ev || typeof ev !== 'object') return ev;
    const next = {
        ...ev,
        ...(typeof ev.protagonistPresent === 'boolean'
            ? { protagonistPresent: ev.protagonistPresent }
            : (ev.protagonistPresent === null ? { protagonistPresent: null } : {})),
        narratorBackground: Boolean(ev.narratorBackground || ev.__narratorBackground),
        ...(ev.shujukuBaseline ? { shujukuBaseline: true } : {}),
        ...(typeof ev.acuAiKey === 'string' && ev.acuAiKey ? { acuAiKey: ev.acuAiKey } : {}),
        ...(Array.isArray(ev.participants) ? { participants: remapRefArray(ev.participants, remapFn) } : {}),
        ...(Array.isArray(ev.earlierParticipants) ? { earlierParticipants: remapRefArray(ev.earlierParticipants, remapFn) } : {}),
        ...(Array.isArray(ev.userMsgPresent) ? { userMsgPresent: remapRefArray(ev.userMsgPresent, remapFn) } : {}),
        ...(Array.isArray(ev.coveredPairFloors) ? { coveredPairFloors: [...ev.coveredPairFloors] } : {})
    };
    if (ev.worldbookSeed && typeof ev.worldbookSeed === 'object') {
        next.worldbookSeed = {
            ...ev.worldbookSeed,
            ...(typeof ev.worldbookSeed.subject === 'string' && ev.worldbookSeed.subject
                ? { subject: remapFn(ev.worldbookSeed.subject) }
                : {}),
            ...(Array.isArray(ev.worldbookSeed.knowers)
                ? { knowers: remapRefArray(ev.worldbookSeed.knowers, remapFn) }
                : {})
        };
    }
    if (ev.statusDelta && typeof ev.statusDelta === 'object') {
        const nextStatus = {};
        const entries = Object.entries(ev.statusDelta);
        for (const pass of [0, 1]) {
            for (const [rawKey, fields] of entries) {
                if (!fields || typeof fields !== 'object') continue;
                const mappedKey = typeof rawKey === 'string' ? remapFn(rawKey) : rawKey;
                if (typeof mappedKey !== 'string' || !mappedKey.trim()) continue;
                const cleanKey = mappedKey.trim();
                const isNative = cleanKey === rawKey;
                if ((pass === 0 && isNative) || (pass === 1 && !isNative)) continue;
                for (const f of STATUS_FIELDS) {
                    if (typeof fields[f] === 'string') {
                        if (!nextStatus[cleanKey]) nextStatus[cleanKey] = {};
                        nextStatus[cleanKey][f] = fields[f].trim().slice(0, statusFieldMaxLen(f));
                    }
                }
            }
        }
        if (Object.keys(nextStatus).length > 0) {
            next.statusDelta = nextStatus;
        } else {
            delete next.statusDelta;
        }
    }
    if (Array.isArray(ev.relationDelta)) {
        const relMap = new Map();
        for (const rel of ev.relationDelta) {
            if (!rel || typeof rel !== 'object') continue;
            const rawFrom = typeof rel.from === 'string' ? rel.from.trim() : '';
            const rawTo = typeof rel.to === 'string' ? rel.to.trim() : '';
            if (!rawFrom || !rawTo) continue;
            const mappedFrom = remapFn(rawFrom);
            const mappedTo = remapFn(rawTo);
            if (typeof mappedFrom !== 'string' || typeof mappedTo !== 'string') continue;
            const cleanFrom = mappedFrom.trim();
            const cleanTo = mappedTo.trim();
            if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) continue;
            const label = typeof rel.label === 'string' ? rel.label.trim().slice(0, 60) : '';
            const key = `${cleanFrom}\u0000${cleanTo}`;
            const isNative = cleanFrom === rawFrom && cleanTo === rawTo;
            const existing = relMap.get(key);
            if (!existing || isNative || !existing._isNative) {
                relMap.set(key, { from: cleanFrom, to: cleanTo, label, _isNative: isNative });
            }
        }
        const nextRels = Array.from(relMap.values()).map(({ from, to, label }) => ({ from, to, label }));
        if (nextRels.length > 0) {
            next.relationDelta = nextRels;
        } else {
            delete next.relationDelta;
        }
    }
    return next;
}

function escapeXmlCloseTags(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/<\/(epistemic_long_term_memory|private_memory|narrator_memory)\b/gi, '&lt;/$1');
}

function splitBalancedSentences(text) {
    if (typeof text !== 'string' || !text) return [];
    const sentences = [];
    let current = '';
    let curlyDouble = 0;
    let curlySingle = 0;
    let corner = 0;
    let doubleCorner = 0;
    let straightDouble = false;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        current += ch;
        if (ch === '“') curlyDouble++;
        else if (ch === '”') curlyDouble = Math.max(0, curlyDouble - 1);
        else if (ch === '‘') curlySingle++;
        else if (ch === '’') curlySingle = Math.max(0, curlySingle - 1);
        else if (ch === '「') corner++;
        else if (ch === '」') corner = Math.max(0, corner - 1);
        else if (ch === '『') doubleCorner++;
        else if (ch === '』') doubleCorner = Math.max(0, doubleCorner - 1);
        else if (ch === '"') straightDouble = !straightDouble;

        const balanced = curlyDouble === 0 && curlySingle === 0 && corner === 0 && doubleCorner === 0 && !straightDouble;
        if (balanced && (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?' || ch === '\n')) {
            sentences.push(current);
            current = '';
        }
    }
    if (current) sentences.push(current);
    return sentences;
}

export function isGenericFloorLabel(label) {
    if (typeof label !== 'string') return true;
    const trimmed = label.trim();
    if (!trimmed) return true;
    return /^(?:第\s*\d+\s*楼|floor\s*#?\s*\d+|楼层\s*#?\s*\d+|#\s*\d+)$/i.test(trimmed);
}

export function normalizeStoryTime(raw) {
    if (typeof raw !== 'string') return '';
    let s = raw.trim();
    while (/^(?:\[.*\]|\(.*\)|（.*）|【.*】)$/.test(s)) {
        s = s.slice(1, -1).trim();
    }
    s = s.replace(/\s+/g, ' ').trim().slice(0, 48).trim();
    return isGenericFloorLabel(s) ? '' : s;
}

export function extractTimeAnchorFromOpeningText(text) {
    if (typeof text !== 'string' || !text.trim()) return '';
    const stripped = text
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(style|script|thinking|think|thought|ta_plan|ta_graph_delta|graph_op|ta_status|ta_hub|ta_record|ta_choices|UpdateVariable|JSONPatch)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
    const clean = stripped.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200);
    const patterns = [
        /\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日(?:\s*[·•]?\s*(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜|\d{1,2}:\d{2}))?/,
        /\d{4}-\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?/,
        /(?:\d{1,2}|[一二三四五六七八九十零]+)\s*月\s*(?:\d{1,2}|[一二三四五六七八九十零]+)\s*日(?:\s*[·•]?\s*(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜|\d{1,2}:\d{2}))?/,
        /第\s*[一二三四五六七八九十百\d]+\s*天(?:\s*[·•]?\s*(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜|初始|开场))?/,
        /(?:星期|周)[一二三四五六日天](?:\s*[·•]?\s*(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜))?/,
        /(?:民国|太初|元和|贞观|开元|永乐|康熙|乾隆|大唐|大宋|大明|大清)[一二三四五六七八九十百\d]*年(?:\s*[一二三四五六七八九十冬腊\d]+月)?/,
        /(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚时分|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜)/
    ];
    for (const re of patterns) {
        const m = re.exec(clean);
        if (m) {
            const norm = normalizeStoryTime(m[0]);
            if (norm) return norm;
        }
    }
    return '';
}

function parseChineseNumeral(token) {
    if (typeof token !== 'string' || !token.trim()) return null;
    const s = token.trim();
    if (/^\d+$/.test(s)) return Number(s);
    const digits = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
    const units = { '十': 10, '百': 100 };
    let total = 0;
    let current = 0;
    let seen = false;
    for (const ch of s) {
        if (ch in digits) {
            current = digits[ch];
            seen = true;
        } else if (ch in units) {
            const u = units[ch];
            total += (current || (u === 10 && !seen ? 1 : 1)) * u;
            current = 0;
            seen = true;
        } else {
            return null;
        }
    }
    return seen ? total + current : null;
}

function parseTimePeriodRank(label) {
    if (typeof label !== 'string' || !label) return null;
    const hm = /\b(\d{1,2}):(\d{2})\b/.exec(label);
    if (hm) {
        const h = Number(hm[1]);
        const m = Number(hm[2]);
        if (h >= 0 && h <= 23 && m >= 0 && m <= 59) return h * 60 + m;
    }
    const table = [
        [/凌晨|午夜/, 120],
        [/清晨|早晨|早上|拂晓/, 390],
        [/上午/, 570],
        [/正午|中午/, 720],
        [/午后|下午/, 900],
        [/傍晚|黄昏/, 1080],
        [/晚上|夜晚|夜里|入夜|雨夜/, 1230],
        [/深夜/, 1380]
    ];
    for (const [re, rank] of table) {
        if (re.test(label)) return rank;
    }
    return null;
}

function makeValidatedUtcDays(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const ms = Date.UTC(year, month - 1, day);
    const dt = new Date(ms);
    if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
    return Math.floor(ms / 86400000);
}

export function parseStoryDayKey(label, refYear = null) {
    if (typeof label !== 'string' || !label.trim()) return null;
    const text = label.trim();
    const periodRank = parseTimePeriodRank(text);

    const dayMatch = /第\s*(\d+|[一二三四五六七八九十百两]+)\s*[天日]/.exec(text) || /\bDay\s*(\d+)\b/i.exec(text);
    if (dayMatch) {
        const dayNum = parseChineseNumeral(dayMatch[1]);
        if (Number.isInteger(dayNum) && dayNum >= 0) {
            return { kind: 'day', day: dayNum, periodRank };
        }
    }

    const fullDateMatch = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(text)
        || /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text);
    if (fullDateMatch) {
        const year = Number(fullDateMatch[1]);
        const month = Number(fullDateMatch[2]);
        const day = Number(fullDateMatch[3]);
        const epochDays = makeValidatedUtcDays(year, month, day);
        if (epochDays !== null) {
            return { kind: 'gregorian', year, month, day, epochDays, periodRank };
        }
        return null;
    }

    const mdMatch = /(\d{1,2}|[一二三四五六七八九十]+)\s*月\s*(\d{1,2}|[一二三四五六七八九十]+)\s*日/.exec(text);
    if (mdMatch) {
        const month = parseChineseNumeral(mdMatch[1]);
        const day = parseChineseNumeral(mdMatch[2]);
        const year = Number.isInteger(refYear) ? refYear : 2001;
        const epochDays = makeValidatedUtcDays(year, month, day);
        if (epochDays !== null) {
            return { kind: 'monthday', year, month, day, epochDays, periodRank };
        }
        return null;
    }

    return null;
}

export function formatRelativeTimeOffset(factTime, currentTime, { factFloor = null, currentFloor = null } = {}) {
    const cur = parseStoryDayKey(currentTime);
    if (!cur) return '';
    const fact = parseStoryDayKey(factTime, cur.kind === 'gregorian' ? cur.year : null);
    if (!fact) return '';

    let diff = null;
    if (cur.kind === 'day' && fact.kind === 'day') {
        diff = cur.day - fact.day;
    } else if ((cur.kind === 'gregorian' || cur.kind === 'monthday') && (fact.kind === 'gregorian' || fact.kind === 'monthday')) {
        let curEpoch = cur.epochDays;
        let factEpoch = fact.epochDays;
        if (cur.kind === 'monthday' && fact.kind === 'gregorian') {
            curEpoch = makeValidatedUtcDays(fact.year, cur.month, cur.day) ?? curEpoch;
            const rawDiff = curEpoch - factEpoch;
            if (rawDiff < -180) {
                curEpoch = makeValidatedUtcDays(fact.year + 1, cur.month, cur.day) ?? curEpoch;
            } else if (rawDiff > 180) {
                curEpoch = makeValidatedUtcDays(fact.year - 1, cur.month, cur.day) ?? curEpoch;
            }
        } else if (fact.kind === 'monthday') {
            const rawDiff = curEpoch - factEpoch;
            if (rawDiff < -180) {
                const prevEpoch = makeValidatedUtcDays(cur.year - 1, fact.month, fact.day);
                if (prevEpoch !== null) factEpoch = prevEpoch;
            } else if (rawDiff > 180) {
                const nextEpoch = makeValidatedUtcDays(cur.year + 1, fact.month, fact.day);
                if (nextEpoch !== null) factEpoch = nextEpoch;
            }
        }
        diff = curEpoch - factEpoch;
    } else {
        return '';
    }

    if (diff === 0) {
        if (fact.periodRank !== null && cur.periodRank !== null) {
            if (fact.periodRank < cur.periodRank) return '今天稍早';
            if (fact.periodRank > cur.periodRank) return '今天稍后';
            return '今天';
        }
        if (Number.isInteger(factFloor) && Number.isInteger(currentFloor) && factFloor < currentFloor) {
            return '今天稍早';
        }
        return '今天';
    }
    if (diff === 1) return '昨天';
    if (diff === 2) return '前天';
    if (diff >= 3) return `${diff}天前`;
    if (diff === -1) return '明天';
    if (diff === -2) return '后天';
    return `${Math.abs(diff)}天后`;
}

export function compareFactsChronologically(a, b) {
    const aFact = a?.fact || a || {};
    const bFact = b?.fact || b || {};
    const aEdge = a?.edge || a || {};
    const bEdge = b?.edge || b || {};

    const msgA = Number.isFinite(aFact.messageId) ? aFact.messageId : (Number.isFinite(aEdge.learnedAtMsg) ? aEdge.learnedAtMsg : 0);
    const msgB = Number.isFinite(bFact.messageId) ? bFact.messageId : (Number.isFinite(bEdge.learnedAtMsg) ? bEdge.learnedAtMsg : 0);
    if (msgA !== msgB) return msgA - msgB;

    const orderA = Number.isFinite(aFact.orderIndex) ? aFact.orderIndex : 0;
    const orderB = Number.isFinite(bFact.orderIndex) ? bFact.orderIndex : 0;
    if (orderA !== orderB) return orderA - orderB;

    const learnedA = Number.isFinite(aEdge.learnedAtMsg) ? aEdge.learnedAtMsg : msgA;
    const learnedB = Number.isFinite(bEdge.learnedAtMsg) ? bEdge.learnedAtMsg : msgB;
    if (learnedA !== learnedB) return learnedA - learnedB;

    return String(aFact.id ?? aFact.factId ?? '').localeCompare(String(bFact.id ?? bFact.factId ?? ''));
}

export function formatChronologicalLabel(fact, edge, currentStoryTime = '', currentFloor = null) {
    const msgId = Number.isInteger(fact?.messageId)
        ? fact.messageId
        : (Number.isInteger(edge?.learnedAtMsg) ? edge.learnedAtMsg : null);
    const learnedAt = Number.isInteger(edge?.learnedAtMsg) ? edge.learnedAtMsg : null;
    const isEp = Boolean(fact?.isEpisode && Array.isArray(fact.floorRange) && fact.floorRange.length >= 2);
    const floorLabel = isEp
        ? ((fact.floorRange[0] < 0 && fact.floorRange[1] < 0) ? '前情纪要' : `第${fact.floorRange[0]}~${fact.floorRange[1]}楼`)
        : (msgId === -1 ? '开局设定' : msgId !== null ? `第${msgId}楼` : '');
    const rawTs = (isEp && typeof fact?.timeRangeLabel === 'string' && fact.timeRangeLabel.trim())
        ? fact.timeRangeLabel.trim()
        : (typeof fact?.timestamp === 'string' ? fact.timestamp.trim() : '');
    const rel = currentStoryTime
        ? formatRelativeTimeOffset(rawTs, currentStoryTime, { factFloor: msgId, currentFloor })
        : '';

    if (learnedAt !== null && msgId !== null && learnedAt > msgId) {
        const delayedLabel = `${floorLabel}${msgId === -1 ? '' : '事件'}·第${learnedAt}楼获知`;
        if (rawTs && rawTs !== floorLabel && rawTs !== `第${learnedAt}楼获知`) {
            return rel ? `${delayedLabel}（${rel}，${rawTs}）` : `${delayedLabel} (${rawTs})`;
        }
        return delayedLabel;
    }

    if (rawTs) {
        if (floorLabel && !rawTs.includes(floorLabel) && !/^第\d+(?:~\d+)?楼/.test(rawTs)) {
            return rel ? `${floorLabel} · ${rel}（${rawTs}）` : `${floorLabel} · ${rawTs}`;
        }
        return rel && !rawTs.includes(rel) ? `${rel}（${rawTs}）` : rawTs;
    }
    return floorLabel || '未知时间';
}

export class LongTermEpistemicGraph {
    static isStandingAddressOrVowFact(fact, overrideText = null) {
        return isStandingAddressOrVowFact(fact, overrideText);
    }

    isStandingAddressOrVowFact(fact, overrideText = null) {
        return isStandingAddressOrVowFact(fact, overrideText);
    }

    _formatProtagonistRelationLine(npcId, { upToFloor = Infinity, userName = '', userNames = null, snapshot = null } = {}) {
        const resolvedNpc = this.resolveNpcId(npcId);
        if (!resolvedNpc || resolvedNpc === '__USER__' || this.archivedNpcs.has(resolvedNpc)) return '';
        const snap = snapshot || this.getEffectiveStatusSnapshot({
            upToFloor,
            protagonistName: userName,
            userNames,
            includeCoreFacts: false
        });
        const rels = Array.isArray(snap?.relations) ? snap.relations : [];
        const forward = rels.find(r => r.from === resolvedNpc && r.to === '__USER__' && typeof r.label === 'string' && r.label.trim());
        const reverse = rels.find(r => r.from === '__USER__' && r.to === resolvedNpc && typeof r.label === 'string' && r.label.trim());
        const fwdLabel = forward?.label?.trim() || '';
        const revLabel = reverse?.label?.trim() || '';
        if (!fwdLabel && !revLabel) return '';
        let combined = (fwdLabel && revLabel && fwdLabel !== revLabel)
            ? `${fwdLabel}（对方视其为：${revLabel}）`
            : (fwdLabel || revLabel);
        combined = combined.replace(/[\r\n]+/g, ' ').trim();
        if (combined.length > 60) {
            combined = combined.slice(0, 59) + '…';
        }
        return combined;
    }
    normalizeStoryTime(raw) {
        return normalizeStoryTime(raw);
    }

    constructor(embeddingService) {
        this.embedder = embeddingService;
        this.npcs = new Map();             // npcId -> { id, name, aliases, abilities?, archived? }
        this.archivedNpcs = new Set();     // 当前聊天已归档的稳定 npcId，仅软标记，不删除历史与知识边
        this.entities = new Map();         // entityName -> Set<factId>
        this.events = new Map();           // eventId -> { id, messageId, timestamp, location, participants, summary, floorStamp, userMsgPresent, backfill? }
        this.facts = new Map();            // factId -> { id, shortId, eventId, messageId, timestamp, content, anchor, entities[], keywords[], supersededBy, supersedesFactId, isSecret, subtle, inferenceTarget, requiresAbilities, embedding, embeddingSpace }
        this.knowledgeEdges = new Map();   // npcId -> Map<factId, { factId, sourceType, sourceNpc, learnedAtMsg, confidence, distortedContent, distortedEmbedding?, distortedEmbeddingSpace?, conflictRumor?, basisFactIds?, noticedCue? }>
        this.messagePresence = new Map();  // messageId -> Set<npcId>
        this.coveredFloors = new Map();    // source floor -> verified archive stamp
        this.factSeq = 0;                  // 单调递增短编号序列
        this.swipeBranches = new Map();    // Map<floorIndex, Map<swipeId, Snapshot>> (最多保留最近 3 个楼层)
        this.timeAnchor = null;            // { baseLabel, baseFloor, currentLabel, currentFloor, autoCreated }
        this.statusOverrides = new Map();  // npcId -> { [field]: { value: string, floor: number } }
        this.relationOverrides = new Map(); // "${fromId}\u0000${toId}" -> { from, to, label, deleted: boolean, floor: number }
        this.consolidationCooldownKeys = new Set();
        this.consolidationAttempts = new Map();
    }

    clear() {
        this.npcs.clear();
        this.archivedNpcs.clear();
        this.entities.clear();
        this.events.clear();
        this.facts.clear();
        this.knowledgeEdges.clear();
        this.messagePresence.clear();
        this.coveredFloors.clear();
        this.factSeq = 0;
        this.swipeBranches.clear();
        this.timeAnchor = null;
        this.statusOverrides.clear();
        this.relationOverrides.clear();
        this.consolidationCooldownKeys?.clear();
        this.consolidationAttempts?.clear();
    }

    nextShortId() {
        return 'f' + (++this.factSeq);
    }

    findExistingNpcByNormalizedName(raw) {
        if (typeof raw !== 'string') return null;
        const normKey = normalizeNpcMatchKey(raw);
        if (!normKey || (normKey.length < 2 && !/[\u4E00-\u9FFF]/.test(normKey))) {
            return null;
        }
        const matchedIds = new Set();
        for (const npc of this.npcs.values()) {
            if (!npc || !npc.id) continue;
            if (normalizeNpcMatchKey(npc.id) === normKey ||
                (typeof npc.name === 'string' && normalizeNpcMatchKey(npc.name) === normKey) ||
                (Array.isArray(npc.aliases) && npc.aliases.some(a => typeof a === 'string' && normalizeNpcMatchKey(a) === normKey))) {
                matchedIds.add(npc.id);
            }
        }
        return matchedIds.size === 1 ? [...matchedIds][0] : null;
    }

    resolveNpcId(nameOrAlias) {
        if (typeof nameOrAlias !== 'string') return nameOrAlias;
        const trimmed = nameOrAlias.trim();
        if (!trimmed) return trimmed;
        if (this.npcs.has(trimmed)) return trimmed;
        for (const npc of this.npcs.values()) {
            if (npc.name === trimmed || (Array.isArray(npc.aliases) && npc.aliases.includes(trimmed))) {
                return npc.id;
            }
        }
        const lower = trimmed.toLowerCase();
        for (const npc of this.npcs.values()) {
            if (npc.id.toLowerCase() === lower || npc.name?.toLowerCase() === lower ||
                (Array.isArray(npc.aliases) && npc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower))) {
                return npc.id;
            }
        }
        for (const archivedId of this.archivedNpcs) {
            if (typeof archivedId === 'string' && archivedId.toLowerCase() === lower) {
                return archivedId;
            }
        }
        const normalizedMatch = this.findExistingNpcByNormalizedName(trimmed);
        if (normalizedMatch) {
            return normalizedMatch;
        }
        return trimmed;
    }

    resolveFactRef(ref) {
        if (typeof ref !== 'string' || !ref.trim()) return null;
        const key = ref.trim();
        if (this.facts.has(key)) return this.facts.get(key);
        for (const fact of this.facts.values()) {
            if (fact.shortId === key) return fact;
        }
        return null;
    }

    expandParticipants(participants, sceneFallback = null, options = {}) {
        if (!Array.isArray(participants)) return [];
        const result = new Set();
        const userNames = options?.userNames instanceof Set
            ? options.userNames
            : new Set(Array.isArray(options?.userNames) ? options.userNames : []);
        const fallbackList = Array.isArray(sceneFallback) || sceneFallback instanceof Set
            ? [...sceneFallback]
            : [...this.npcs.keys()].filter(id => !this.archivedNpcs.has(id) && !userNames.has(id) && !userNames.has(this.resolveNpcId(id)));
        for (const raw of participants) {
            if (typeof raw !== 'string' || !raw.trim()) continue;
            const trimmed = raw.trim();
            if (GROUP_TERMS.has(trimmed.toLowerCase())) {
                for (const id of fallbackList) {
                    const resolved = this.resolveNpcId(id);
                    if (resolved && !this.archivedNpcs.has(resolved) && !userNames.has(resolved)) result.add(resolved);
                }
            } else {
                result.add(this.resolveNpcId(trimmed));
            }
        }
        return [...result];
    }

    registerNpc(npcId, name = npcId, aliases = []) {
        const resolved = this.resolveNpcId(npcId);
        if (resolved === '__USER__') return '__USER__';
        const cleanAliases = Array.isArray(aliases)
            ? [...new Set(aliases.filter(a => typeof a === 'string' && a.trim()).map(a => a.trim()))]
            : [];
        if (!this.npcs.has(resolved)) {
            this.npcs.set(resolved, { id: resolved, name: name || resolved, aliases: cleanAliases });
            this.knowledgeEdges.set(resolved, new Map());
        } else {
            const npc = this.npcs.get(resolved);
            if (name && name !== resolved) npc.name = name;
            if (cleanAliases.length) {
                npc.aliases = [...new Set([...(npc.aliases || []), ...cleanAliases])];
            }
        }
        return resolved;
    }

    ensureNpc(npcId, name = npcId, aliases = []) {
        return this.registerNpc(npcId, name, aliases);
    }

    /**
     * 按聊天软归档角色：只写入稳定 npcId，不删除任何事件、事实或知识边，
     * 因而共同历史与其他角色的授权保持原样。
     */
    archiveNpc(npcId) {
        const resolved = this.resolveNpcId(npcId);
        if (typeof resolved !== 'string' || !resolved.trim()) return null;
        this.archivedNpcs.add(resolved);
        const npc = this.npcs.get(resolved);
        if (npc) npc.archived = true;
        return resolved;
    }

    /**
     * 恢复角色：沿用归档时保存的同一稳定 npcId，不生成新 id，也不重建知识边。
     */
    restoreNpc(npcId) {
        const resolved = this.resolveNpcId(npcId);
        if (typeof resolved !== 'string' || !resolved.trim()) return null;
        if (!this.archivedNpcs.has(resolved)) return null;
        this.archivedNpcs.delete(resolved);
        const npc = this.npcs.get(resolved);
        if (npc) delete npc.archived;
        return resolved;
    }

    isNpcArchived(npcId) {
        if (typeof npcId !== 'string' || !npcId.trim()) return false;
        const resolved = this.resolveNpcId(npcId);
        if (typeof resolved === 'string' && this.archivedNpcs.has(resolved)) return true;
        const lower = npcId.trim().toLowerCase();
        for (const archivedId of this.archivedNpcs) {
            if (typeof archivedId === 'string' && archivedId.toLowerCase() === lower) return true;
        }
        return false;
    }

    /**
     * 获取旁白背景候选事实列表
     * 条件：零知情边(含归档) 或 已标记为旁白背景 (narratorBackground === true)
     */
    listNarratorCandidates() {
        const knownFactIds = new Set();
        for (const npcEdges of this.knowledgeEdges.values()) {
            if (!npcEdges) continue;
            for (const factId of npcEdges.keys()) {
                knownFactIds.add(factId);
            }
        }

        const candidates = [];
        for (const fact of this.facts.values()) {
            const isMarked = Boolean(fact.narratorBackground);
            const hasZeroEdges = !knownFactIds.has(fact.id);
            if (hasZeroEdges || isMarked) {
                candidates.push({
                    id: fact.id,
                    content: fact.content,
                    isSecret: Boolean(fact.isSecret),
                    enabled: isMarked
                });
            }
        }
        return candidates;
    }

    /**
     * 设置/修改事实的旁白背景标记 (fact.narratorBackground)
     */
    setNarratorBackground(id, enabled) {
        const fact = this.resolveFactRef(id);
        if (!fact) {
            throw new Error(`未找到事实: ${id}`);
        }

        if (enabled && !fact.narratorBackground && this.hasFactHolderAtFloor(fact.id, Infinity)) {
            throw new Error(`事实「${id}」已存在角色知情边，无法标记为旁白背景`);
        }
        fact.narratorBackground = Boolean(enabled);
        return fact.narratorBackground;
    }

    /**
     * 设置/修改事实的核心记忆标记 (fact.isCore)
     */
    setFactCore(id, isCore) {
        const fact = this.resolveFactRef(id);
        if (!fact) return false;
        const nextCore = Boolean(isCore);
        if (fact.isEpisode && nextCore) return false;
        fact.isCore = nextCore;
        if (fact.isCore && fact.consolidatedInto) {
            const parent = this.facts.get(fact.consolidatedInto);
            fact.consolidatedInto = null;
            if (parent && parent.isEpisode && Array.isArray(parent.childFactIds)) {
                parent.childFactIds = parent.childFactIds.filter(cid => cid !== fact.id);
                const validRemaining = parent.childFactIds.filter(cid => this.facts.has(cid));
                if (validRemaining.length < 2) {
                    this.unconsolidateEpisode(parent.id);
                } else {
                    this.rebuildDerivedIndexes();
                }
            }
        }
        return true;
    }

    /**
     * 原子记忆与转跳关键词/失真认知边编辑 API
     */
    updateFact(factId, patch = {}) {
        const fact = this.facts.get(factId) || this.resolveFactRef(factId);
        if (!fact) {
            return { ok: false, reason: 'not_found' };
        }
        const targetFactId = fact.id;
        const safePatch = patch && typeof patch === 'object' ? patch : {};
        const oldFactEntities = Array.isArray(fact.entities) ? [...fact.entities] : [];
        const oldFactKeywords = Array.isArray(fact.keywords) ? [...fact.keywords] : [];

        let nextContent = null;
        if (Object.prototype.hasOwnProperty.call(safePatch, 'content') && safePatch.content !== undefined) {
            nextContent = typeof safePatch.content === 'string' ? safePatch.content.trim() : '';
            if (!nextContent) {
                return { ok: false, reason: 'empty_content' };
            }
        }

        let contentChanged = false;
        if (nextContent !== null && nextContent !== fact.content) {
            fact.content = nextContent;
            fact.embedding = null;
            fact.embeddingSpace = null;
            contentChanged = true;
        }

        if (Object.prototype.hasOwnProperty.call(safePatch, 'entities') && safePatch.entities !== undefined) {
            const rawEntities = normalizeTagInputList(safePatch.entities);
            const seenEnts = new Set();
            const normalizedEntities = [];
            for (const item of rawEntities) {
                const resolved = this.resolveNpcId(item);
                const finalEnt = this.npcs.has(resolved) ? resolved : item;
                if (finalEnt && !seenEnts.has(finalEnt)) {
                    seenEnts.add(finalEnt);
                    normalizedEntities.push(finalEnt);
                }
            }
            fact.entities = normalizedEntities;
        }

        if (Object.prototype.hasOwnProperty.call(safePatch, 'keywords') && safePatch.keywords !== undefined) {
            fact.keywords = normalizeTagInputList(safePatch.keywords);
        }

        if (Object.prototype.hasOwnProperty.call(safePatch, 'isCore') && safePatch.isCore !== undefined && !fact.isEpisode) {
            this.setFactCore(targetFactId, Boolean(safePatch.isCore));
        }

        if (Object.prototype.hasOwnProperty.call(safePatch, 'isSecret') && safePatch.isSecret !== undefined) {
            fact.isSecret = Boolean(safePatch.isSecret);
        }

        if (Object.prototype.hasOwnProperty.call(safePatch, 'timestamp') && typeof safePatch.timestamp === 'string') {
            const nextTime = normalizeStoryTime(safePatch.timestamp) || safePatch.timestamp.trim();
            if (nextTime) fact.timestamp = nextTime;
        }

        if (Object.prototype.hasOwnProperty.call(safePatch, 'location') && typeof safePatch.location === 'string') {
            fact.location = safePatch.location.trim();
        }

        let distortedChanged = false;
        if (
            typeof safePatch.npcId === 'string' &&
            safePatch.npcId.trim() &&
            Object.prototype.hasOwnProperty.call(safePatch, 'distortedContent') &&
            safePatch.distortedContent !== undefined
        ) {
            const resolvedNpc = this.resolveNpcId(safePatch.npcId.trim());
            const edge = this.knowledgeEdges.get(resolvedNpc)?.get(targetFactId);
            if (edge) {
                const trimmed = typeof safePatch.distortedContent === 'string' ? safePatch.distortedContent.trim() : '';
                const nextDistorted = trimmed || null;
                if (edge.distortedContent !== nextDistorted) {
                    distortedChanged = true;
                }
                edge.distortedContent = nextDistorted;
                edge.distortedEmbedding = null;
                edge.distortedEmbeddingSpace = null;
                delete edge._termsCache;
            }
        }

        delete fact._termsCache;

        let parentUpdated = false;
        if (fact.consolidatedInto) {
            const parent = this.facts.get(fact.consolidatedInto);
            if (parent && parent.isEpisode) {
                const nextChildEntities = Array.isArray(fact.entities) ? fact.entities : [];
                const nextChildKeywords = Array.isArray(fact.keywords) ? fact.keywords : [];
                const nextChildEntSet = new Set(nextChildEntities);
                const nextChildKwSet = new Set(nextChildKeywords);

                const siblingEntSet = new Set();
                const siblingKwSet = new Set();
                const childIds = Array.isArray(parent.childFactIds) ? parent.childFactIds : [];
                for (const cid of childIds) {
                    if (cid === targetFactId) continue;
                    const sib = this.facts.get(cid);
                    if (!sib) continue;
                    if (Array.isArray(sib.entities)) {
                        for (const e of sib.entities) siblingEntSet.add(e);
                    }
                    if (Array.isArray(sib.keywords)) {
                        for (const k of sib.keywords) siblingKwSet.add(k);
                    }
                }

                const removedEntities = new Set(
                    oldFactEntities.filter(e => !nextChildEntSet.has(e) && !siblingEntSet.has(e))
                );
                const removedKeywords = new Set(
                    oldFactKeywords.filter(k => !nextChildKwSet.has(k) && !siblingKwSet.has(k))
                );

                const prevEntities = (Array.isArray(parent.entities) ? parent.entities : [])
                    .filter(e => !removedEntities.has(e));
                const prevKeywords = (Array.isArray(parent.keywords) ? parent.keywords : [])
                    .filter(k => !removedKeywords.has(k));

                parent.entities = [...new Set([...prevEntities, ...nextChildEntities])];
                parent.keywords = [...new Set([...prevKeywords, ...nextChildKeywords])];
                delete parent._termsCache;
                parentUpdated = true;
            }
        }

        let knowersResult = null;
        if (Array.isArray(safePatch.knowers)) {
            knowersResult = this.updateFactKnowers(targetFactId, safePatch.knowers);
        }

        this.rebuildDerivedIndexes();
        return {
            ok: true,
            fact,
            contentChanged,
            distortedChanged,
            parentUpdated,
            ...(knowersResult ? { knowers: knowersResult.knowers } : {})
        };
    }

    /**
     * 直接增删修改单条记忆的知情人列表（knowers）
     */
    updateFactKnowers(factId, nextKnowerIds = []) {
        const fact = this.facts.get(factId) || this.resolveFactRef(factId);
        if (!fact) return null;
        const targetFactId = fact.id;

        const rawList = Array.isArray(nextKnowerIds) ? nextKnowerIds : [];
        const nextSet = new Set();
        for (const raw of rawList) {
            if (typeof raw !== 'string') continue;
            const trimmed = raw.trim();
            if (!trimmed) continue;
            const resolved = this.ensureNpc(this.resolveNpcId(trimmed));
            if (resolved) nextSet.add(resolved);
        }

        const removed = [];
        for (const [npcId, npcEdges] of this.knowledgeEdges) {
            if (npcEdges.has(targetFactId) && !nextSet.has(npcId)) {
                npcEdges.delete(targetFactId);
                removed.push(npcId);
            }
        }

        const added = [];
        const learnedAtMsg = Number.isFinite(fact.messageId) ? fact.messageId : 0;
        for (const npcId of nextSet) {
            this.ensureNpc(npcId);
            const npcEdges = this.knowledgeEdges.get(npcId);
            if (!npcEdges.has(targetFactId)) {
                npcEdges.set(targetFactId, {
                    factId: targetFactId,
                    sourceType: 'ACTOR',
                    sourceNpc: null,
                    learnedAtMsg,
                    confidence: 1.0,
                    distortedContent: null
                });
                added.push(npcId);
            }
        }

        if (nextSet.size > 0 && fact.narratorBackground === true) {
            fact.narratorBackground = false;
        }
        delete fact._termsCache;

        this.rebuildDerivedIndexes();
        return {
            factId: targetFactId,
            knowers: [...nextSet],
            added,
            removed
        };
    }

    setAbilities(npcId, values) {
        const abilities = abilityNames(values);
        const resolved = this.ensureNpc(npcId);
        this.npcs.get(resolved).abilities = abilities;
    }

    findAliasConflict(candidateAliases, { excludeNpcIds = [] } = {}) {
        const excludeSet = new Set(
            (Array.isArray(excludeNpcIds) ? excludeNpcIds : [])
                .filter(id => typeof id === 'string' && id.trim())
                .map(id => id.trim().toLowerCase())
        );
        const cleaned = normalizeNpcNameList(candidateAliases);
        for (const alias of cleaned) {
            const lower = alias.toLowerCase();
            for (const [otherId, otherNpc] of this.npcs) {
                if (excludeSet.has(otherId.toLowerCase())) continue;
                const keys = [
                    otherId,
                    otherNpc?.name,
                    ...(Array.isArray(otherNpc?.aliases) ? otherNpc.aliases : [])
                ];
                if (keys.some(k => typeof k === 'string' && k.trim().toLowerCase() === lower)) {
                    return {
                        alias,
                        ownerId: otherId,
                        ownerName: otherNpc?.name || otherId,
                        archived: this.isNpcArchived(otherId)
                    };
                }
            }
            for (const archivedId of this.archivedNpcs) {
                if (typeof archivedId !== 'string' || !archivedId.trim()) continue;
                if (excludeSet.has(archivedId.trim().toLowerCase())) continue;
                if (archivedId.trim().toLowerCase() === lower) {
                    return {
                        alias,
                        ownerId: archivedId,
                        ownerName: archivedId,
                        archived: true
                    };
                }
            }
        }
        return null;
    }

    setAliases(npcId, values) {
        if (!Array.isArray(values)) {
            throw new Error('别名请填写为数组');
        }
        const resolved = this.resolveNpcId(npcId);
        const npc = typeof resolved === 'string' ? this.npcs.get(resolved) : null;
        if (!npc) {
            throw new Error(`角色「${npcId}」不存在，无法保存别名`);
        }
        const ownKeys = new Set(
            [resolved, npc.name]
                .filter(v => typeof v === 'string' && v.trim())
                .map(v => v.trim().toLowerCase())
        );
        const cleaned = normalizeNpcNameList(values).filter(a => !ownKeys.has(a.toLowerCase()));
        const conflict = this.findAliasConflict(cleaned, { excludeNpcIds: [resolved] });
        if (conflict) {
            if (conflict.archived) {
                throw new Error(`别名「${conflict.alias}」已被背景角色「${conflict.ownerName}」使用，请先恢复或合并`);
            }
            throw new Error(`别名「${conflict.alias}」已被其他活跃角色「${conflict.ownerName}」使用，不能抢占；如为同一人请使用「合并到…」`);
        }
        npc.aliases = cleaned;
        return cleaned;
    }

    previewMergeNpc(sourceNpcId, targetNpcId) {
        const sourceInput = typeof sourceNpcId === 'string' ? sourceNpcId.trim() : '';
        const targetInput = typeof targetNpcId === 'string' ? targetNpcId.trim() : '';
        if (!sourceInput || !targetInput) {
            throw new Error('请选择要合并的源角色和保留目标角色');
        }
        const sourceId = this.resolveNpcId(sourceInput);
        const targetId = this.resolveNpcId(targetInput);
        const sourceNpc = this.npcs.get(sourceId);
        const targetNpc = this.npcs.get(targetId);
        if (!sourceNpc) {
            throw new Error(`源角色「${sourceInput}」不存在`);
        }
        if (!targetNpc) {
            throw new Error(`保留目标角色「${targetInput}」不存在`);
        }
        if (this.isNpcArchived(sourceId)) {
            throw new Error(`源角色「${sourceNpc.name || sourceId}」在背景角色中，请先恢复为活跃角色再合并`);
        }
        if (this.isNpcArchived(targetId)) {
            throw new Error(`目标角色「${targetNpc.name || targetId}」在背景角色中，请选择活跃角色作为保留目标`);
        }
        if (sourceId === targetId) {
            throw new Error('不能将角色合并到自身，请选择另一个保留目标');
        }

        const sourceKeys = new Set(
            [sourceId, sourceNpc.name, ...(Array.isArray(sourceNpc.aliases) ? sourceNpc.aliases : [])]
                .filter(v => typeof v === 'string' && v.trim())
                .map(v => v.trim().toLowerCase())
        );
        const isSourceRef = (v) => typeof v === 'string' && v.trim() !== '' && sourceKeys.has(v.trim().toLowerCase());

        const targetOwnKeys = new Set(
            [targetId, targetNpc.name]
                .filter(v => typeof v === 'string' && v.trim())
                .map(v => v.trim().toLowerCase())
        );
        const mergedAliases = normalizeNpcNameList([
            ...(Array.isArray(targetNpc.aliases) ? targetNpc.aliases : []),
            sourceNpc.name,
            sourceId,
            ...(Array.isArray(sourceNpc.aliases) ? sourceNpc.aliases : [])
        ]).filter(a => !targetOwnKeys.has(a.toLowerCase()));

        const conflict = this.findAliasConflict(mergedAliases, { excludeNpcIds: [sourceId, targetId] });
        if (conflict) {
            throw new Error(`合并后的别名「${conflict.alias}」与其他角色「${conflict.ownerName}」冲突，请先处理冲突别名`);
        }

        const existingTargetAliasKeys = new Set(
            (Array.isArray(targetNpc.aliases) ? targetNpc.aliases : [])
                .filter(v => typeof v === 'string' && v.trim())
                .map(v => v.trim().toLowerCase())
        );
        const addedAliases = mergedAliases.filter(a => !existingTargetAliasKeys.has(a.toLowerCase()));
        const mergedAbilities = [...new Set([
            ...(Array.isArray(targetNpc.abilities) ? targetNpc.abilities : []),
            ...(Array.isArray(sourceNpc.abilities) ? sourceNpc.abilities : [])
        ])];

        const sourceEdges = this.knowledgeEdges.get(sourceId) || new Map();
        const targetEdges = this.knowledgeEdges.get(targetId) || new Map();
        const sourceFactIds = new Set([...sourceEdges.keys()].filter(fid => this.facts.has(fid)));
        const targetFactIds = new Set([...targetEdges.keys()].filter(fid => this.facts.has(fid)));
        let overlapMemoryCount = 0;
        for (const fid of sourceFactIds) {
            if (targetFactIds.has(fid)) overlapMemoryCount++;
        }
        const sourceMemoryCount = sourceFactIds.size;
        const targetMemoryCount = targetFactIds.size;
        const mergedMemoryCount = sourceMemoryCount + targetMemoryCount - overlapMemoryCount;

        let affectedEventCount = 0;
        for (const ev of this.events.values()) {
            if (eventHasNpcRef(ev, isSourceRef)) affectedEventCount++;
        }

        let affectedFactCount = 0;
        for (const fact of this.facts.values()) {
            if (Array.isArray(fact.entities) && fact.entities.some(isSourceRef)) affectedFactCount++;
        }

        let affectedPresenceCount = 0;
        for (const present of this.messagePresence.values()) {
            if (present && [...present].some(isSourceRef)) affectedPresenceCount++;
        }

        let affectedOtherEdgeCount = 0;
        for (const [npcKey, edges] of this.knowledgeEdges) {
            if (npcKey === sourceId) continue;
            for (const edge of edges.values()) {
                if (isSourceRef(edge.sourceNpc) || isSourceRef(edge.conflictRumor?.sourceNpc)) {
                    affectedOtherEdgeCount++;
                }
            }
        }

        let affectedSwipeBranchCount = 0;
        for (const branchMap of this.swipeBranches.values()) {
            for (const snap of branchMap.values()) {
                const hit = (Array.isArray(snap.events) && snap.events.some(([, ev]) =>
                    eventHasNpcRef(ev, isSourceRef)
                )) ||
                (Array.isArray(snap.facts) && snap.facts.some(([, fact]) =>
                    Array.isArray(fact?.entities) && fact.entities.some(isSourceRef)
                )) ||
                (Array.isArray(snap.edges) && snap.edges.some(([nid, , edge]) =>
                    isSourceRef(nid) || isSourceRef(edge?.sourceNpc) || isSourceRef(edge?.conflictRumor?.sourceNpc)
                )) ||
                (snap.presence && [...snap.presence].some(isSourceRef));
                if (hit) affectedSwipeBranchCount++;
            }
        }

        return {
            sourceId,
            sourceName: sourceNpc.name || sourceId,
            sourceMemoryCount,
            sourceAliases: Array.isArray(sourceNpc.aliases) ? [...sourceNpc.aliases] : [],
            sourceAbilities: Array.isArray(sourceNpc.abilities) ? [...sourceNpc.abilities] : [],
            targetId,
            targetName: targetNpc.name || targetId,
            targetMemoryCount,
            targetAliases: Array.isArray(targetNpc.aliases) ? [...targetNpc.aliases] : [],
            targetAbilities: Array.isArray(targetNpc.abilities) ? [...targetNpc.abilities] : [],
            overlapMemoryCount,
            mergedMemoryCount,
            addedAliases,
            mergedAliases,
            mergedAbilities,
            affectedEventCount,
            affectedFactCount,
            affectedPresenceCount,
            affectedOtherEdgeCount,
            affectedSwipeBranchCount
        };
    }

    /**
     * 原子化合并同聊天中的两个活跃角色：
     * - 保留 targetId 为规范 ID，source 旧名及别名自动并入 target.aliases
     * - 合并知识边（按既有 EDGE_PRIORITY / conflictRumor 规则）与专长，绝不向旁观角色授权
     * - 迁移事实实体与实体索引、事件参与者/userMsgPresent/worldbookSeed、在场记录、
     *   其他角色边的 sourceNpc/conflictRumor.sourceNpc 以及历史 swipe 分支快照
     */
    mergeNpc(sourceNpcId, targetNpcId) {
        const plan = this.previewMergeNpc(sourceNpcId, targetNpcId);
        const { sourceId, targetId } = plan;
        const sourceNpc = this.npcs.get(sourceId);
        const targetNpc = this.npcs.get(targetId);

        const sourceKeys = new Set(
            [sourceId, sourceNpc.name, ...(Array.isArray(sourceNpc.aliases) ? sourceNpc.aliases : [])]
                .filter(v => typeof v === 'string' && v.trim())
                .map(v => v.trim().toLowerCase())
        );
        const isSourceRef = (v) => typeof v === 'string' && v.trim() !== '' && sourceKeys.has(v.trim().toLowerCase());
        const remapRef = (v) => (isSourceRef(v) ? targetId : v);

        const nextTargetNpc = {
            ...targetNpc,
            id: targetId,
            name: targetNpc.name || targetId,
            aliases: [...plan.mergedAliases]
        };
        if (plan.mergedAbilities.length > 0) {
            nextTargetNpc.abilities = [...plan.mergedAbilities];
        } else if (Array.isArray(targetNpc.abilities)) {
            nextTargetNpc.abilities = [...targetNpc.abilities];
        }

        // 1. 更新角色表与归档集合
        this.npcs.set(targetId, nextTargetNpc);
        this.npcs.delete(sourceId);
        this.archivedNpcs.delete(sourceId);

        // 2. 合并目标知识边并迁移其他角色边中的来源者/冲突传闻引用（绝不向旁人新增授权）
        const sourceEdges = this.knowledgeEdges.get(sourceId) || new Map();
        const targetEdges = this.knowledgeEdges.get(targetId) || new Map();
        const nextTargetEdges = new Map();
        for (const [fid, edge] of targetEdges) {
            nextTargetEdges.set(fid, cloneAndRemapEdge(edge, remapRef));
        }
        for (const [fid, edge] of sourceEdges) {
            const incoming = cloneAndRemapEdge(edge, remapRef);
            const existing = nextTargetEdges.get(fid);
            nextTargetEdges.set(fid, existing ? mergeKnowledgeEdge(existing, incoming) : incoming);
        }
        this.knowledgeEdges.set(targetId, nextTargetEdges);
        this.knowledgeEdges.delete(sourceId);

        for (const [otherNpcId, otherEdges] of this.knowledgeEdges) {
            if (otherNpcId === targetId) continue;
            const nextOtherEdges = new Map();
            let changed = false;
            for (const [fid, edge] of otherEdges) {
                if (isSourceRef(edge.sourceNpc) || isSourceRef(edge.conflictRumor?.sourceNpc)) {
                    nextOtherEdges.set(fid, cloneAndRemapEdge(edge, remapRef));
                    changed = true;
                } else {
                    nextOtherEdges.set(fid, edge);
                }
            }
            if (changed) this.knowledgeEdges.set(otherNpcId, nextOtherEdges);
        }

        // 3. 迁移事件参与者、userMsgPresent、worldbookSeed、statusDelta、relationDelta
        for (const [evId, ev] of this.events) {
            if (eventHasNpcRef(ev, isSourceRef)) {
                this.events.set(evId, remapEventRecord(ev, remapRef));
            }
        }

        // 3b. 迁移手工状态覆写表 statusOverrides（冲突时保留 floor 更高者）
        for (const [key, srcFieldMap] of [...this.statusOverrides.entries()]) {
            if (!isSourceRef(key)) continue;
            this.statusOverrides.delete(key);
            if (!srcFieldMap || typeof srcFieldMap !== 'object') continue;
            const targetFieldMap = { ...(this.statusOverrides.get(targetId) || {}) };
            for (const field of STATUS_FIELDS) {
                const srcOv = srcFieldMap[field];
                if (!srcOv || typeof srcOv !== 'object' || typeof srcOv.value !== 'string') continue;
                const srcFloor = Number.isFinite(Number(srcOv.floor)) ? Number(srcOv.floor) : 0;
                const existingOv = targetFieldMap[field];
                const existingFloor = existingOv && Number.isFinite(Number(existingOv.floor)) ? Number(existingOv.floor) : -Infinity;
                if (!existingOv || srcFloor > existingFloor) {
                    targetFieldMap[field] = {
                        value: srcOv.value.trim().slice(0, statusFieldMaxLen(field)),
                        floor: srcFloor
                    };
                }
            }
            if (Object.keys(targetFieldMap).length > 0) {
                this.statusOverrides.set(targetId, targetFieldMap);
            }
        }

        // 3c. 迁移手工人物关系覆写表 relationOverrides（冲突时保留 floor 更高者，避免自环）
        for (const [key, ov] of [...this.relationOverrides.entries()]) {
            if (!ov || (!isSourceRef(ov.from) && !isSourceRef(ov.to))) continue;
            this.relationOverrides.delete(key);
            const nextFrom = this._normalizeRelationEndpoint(remapRef(ov.from));
            const nextTo = this._normalizeRelationEndpoint(remapRef(ov.to));
            if (!nextFrom || !nextTo || nextFrom === nextTo) continue;
            const nextKey = `${nextFrom}\u0000${nextTo}`;
            const srcFloor = Number.isFinite(Number(ov.floor)) ? Number(ov.floor) : 0;
            const existingOv = this.relationOverrides.get(nextKey);
            const existingFloor = existingOv && Number.isFinite(Number(existingOv.floor)) ? Number(existingOv.floor) : -Infinity;
            if (!existingOv || srcFloor > existingFloor) {
                this.relationOverrides.set(nextKey, {
                    from: nextFrom,
                    to: nextTo,
                    label: ov.deleted ? '' : (typeof ov.label === 'string' ? ov.label.trim().slice(0, 120) : ''),
                    deleted: Boolean(ov.deleted),
                    floor: srcFloor
                });
            }
        }

        // 4. 迁移事实实体并清理词项缓存（随后统一重建实体索引）
        for (const [fid, fact] of this.facts) {
            const { _termsCache, ...rest } = fact;
            if (Array.isArray(fact.entities) && fact.entities.some(isSourceRef)) {
                this.facts.set(fid, {
                    ...rest,
                    entities: remapRefArray(fact.entities, remapRef)
                });
            } else if (_termsCache) {
                this.facts.set(fid, rest);
            }
        }

        // 5. 迁移楼层在场记录
        for (const [msgId, presentSet] of this.messagePresence) {
            if (presentSet && [...presentSet].some(isSourceRef)) {
                const nextSet = new Set();
                for (const id of presentSet) {
                    nextSet.add(remapRef(id));
                }
                this.messagePresence.set(msgId, nextSet);
            }
        }

        // 6. 迁移历史 swipe 分支快照（防止切回旧分支时崩溃或复活旧角色）
        for (const [floor, branchMap] of this.swipeBranches) {
            const nextBranchMap = new Map();
            for (const [swipeId, snap] of branchMap) {
                const nextEvents = Array.isArray(snap.events)
                    ? snap.events.map(([evId, ev]) => [evId, remapEventRecord(ev, remapRef)])
                    : [];
                const nextFacts = Array.isArray(snap.facts)
                    ? snap.facts.map(([fid, fact]) => {
                        if (!fact || typeof fact !== 'object') return [fid, fact];
                        const { _termsCache, ...rest } = fact;
                        return [
                            fid,
                            {
                                ...rest,
                                ...(Array.isArray(fact.entities) ? { entities: remapRefArray(fact.entities, remapRef) } : {})
                            }
                        ];
                    })
                    : [];
                const edgeBucket = new Map();
                for (const [nid, fid, edge] of (Array.isArray(snap.edges) ? snap.edges : [])) {
                    const mappedNid = remapRef(nid);
                    const mappedEdge = cloneAndRemapEdge(edge, remapRef);
                    const key = `${mappedNid}\u0000${fid}`;
                    const prev = edgeBucket.get(key);
                    edgeBucket.set(key, prev
                        ? [mappedNid, fid, mergeKnowledgeEdge(prev[2], mappedEdge)]
                        : [mappedNid, fid, mappedEdge]
                    );
                }
                const nextPresence = snap.presence
                    ? new Set([...snap.presence].map(id => remapRef(id)))
                    : null;
                nextBranchMap.set(swipeId, {
                    ...snap,
                    events: nextEvents,
                    facts: nextFacts,
                    edges: [...edgeBucket.values()],
                    presence: nextPresence
                });
            }
            this.swipeBranches.set(floor, nextBranchMap);
        }

        // 7. 重建实体等派生索引
        this.rebuildDerivedIndexes();

        return { ok: true, ...plan };
    }

    /**
     * 全图谱安全更名（无损重映射角色 ID、名称、别名、知识边、事件、事实、在场记录、状态/关系覆写与历史 swipe 分支）。
     * 若目标新名称与其他已有角色（或其名称/别名）冲突，返回 name_conflict 而不静默合并。
     */
    renameNpc(oldIdOrName, rawNewName) {
        const rawOld = typeof oldIdOrName === 'string' ? oldIdOrName.trim() : '';
        if (!rawOld) {
            return { ok: false, reason: 'npc_not_found' };
        }
        const oldId = this.resolveNpcId(rawOld);
        if (oldId === '__USER__') {
            return { ok: false, reason: 'invalid_npc' };
        }
        const npc = this.npcs.get(oldId);
        if (!npc) {
            return { ok: false, reason: 'npc_not_found' };
        }

        const newName = String(rawNewName || '').trim();
        if (!newName || newName === '__USER__') {
            return { ok: false, reason: 'invalid_new_name' };
        }
        if (newName === oldId && npc.name === newName) {
            return { ok: true, oldId, newId: oldId, unchanged: true };
        }

        // 冲突检测：检查是否存在其他 NPC 命中 newName
        const resolvedNew = this.resolveNpcId(newName);
        if (resolvedNew && resolvedNew !== oldId && this.npcs.has(resolvedNew)) {
            return { ok: false, reason: 'name_conflict', conflictNpcId: resolvedNew };
        }
        const newLower = newName.toLowerCase();
        for (const [otherId, otherNpc] of this.npcs) {
            if (otherId === oldId) continue;
            if (
                otherId === newName ||
                otherId.toLowerCase() === newLower ||
                otherNpc?.name === newName ||
                (typeof otherNpc?.name === 'string' && otherNpc.name.trim().toLowerCase() === newLower) ||
                (Array.isArray(otherNpc?.aliases) && otherNpc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === newLower))
            ) {
                return { ok: false, reason: 'name_conflict', conflictNpcId: otherId };
            }
        }

        const remap = (v) => (v === oldId ? newName : v);

        // 1. 更新 npcs 与 aliases（保留旧 ID 与旧 name 到 aliases，剔除 newName 自身）
        const nextAliases = normalizeNpcNameList([
            ...(Array.isArray(npc.aliases) ? npc.aliases : []),
            oldId,
            npc.name
        ]).filter(a => a.toLowerCase() !== newLower);

        const nextNpc = {
            ...npc,
            id: newName,
            name: newName,
            aliases: nextAliases
        };
        this.npcs.delete(oldId);
        this.npcs.set(newName, nextNpc);

        // 2. 重映射 knowledgeEdges（自身边 Map 迁移 + 全部角色边的 sourceNpc / conflictRumor.sourceNpc）
        const oldEdges = this.knowledgeEdges.get(oldId);
        if (oldEdges) {
            this.knowledgeEdges.delete(oldId);
            const remappedOwnEdges = new Map();
            for (const [fid, edge] of oldEdges) {
                remappedOwnEdges.set(fid, cloneAndRemapEdge(edge, remap));
            }
            this.knowledgeEdges.set(newName, remappedOwnEdges);
        }
        for (const [otherNpcId, edgeMap] of this.knowledgeEdges) {
            if (otherNpcId === newName) continue;
            const nextEdgeMap = new Map();
            let changed = false;
            for (const [fid, edge] of edgeMap) {
                if (edge?.sourceNpc === oldId || edge?.conflictRumor?.sourceNpc === oldId) {
                    nextEdgeMap.set(fid, cloneAndRemapEdge(edge, remap));
                    changed = true;
                } else {
                    nextEdgeMap.set(fid, edge);
                }
            }
            if (changed) this.knowledgeEdges.set(otherNpcId, nextEdgeMap);
        }

        // 3. 重映射 events（participants、earlierParticipants、userMsgPresent、worldbookSeed、statusDelta、relationDelta）
        for (const [evId, ev] of this.events) {
            this.events.set(evId, remapEventRecord(ev, remap));
        }

        // 4. 重映射 facts.entities 并清理词项缓存
        for (const [fid, fact] of this.facts) {
            const { _termsCache, ...rest } = fact;
            if (Array.isArray(fact.entities) && fact.entities.includes(oldId)) {
                this.facts.set(fid, {
                    ...rest,
                    entities: remapRefArray(fact.entities, remap)
                });
            } else if (_termsCache) {
                this.facts.set(fid, rest);
            }
        }

        // 5. 重映射 messagePresence
        for (const [msgId, presentSet] of this.messagePresence) {
            if (presentSet && presentSet.has(oldId)) {
                const nextSet = new Set();
                for (const id of presentSet) {
                    nextSet.add(remap(id));
                }
                this.messagePresence.set(msgId, nextSet);
            }
        }

        // 6. 重映射 statusOverrides
        if (this.statusOverrides.has(oldId)) {
            const ov = this.statusOverrides.get(oldId);
            this.statusOverrides.delete(oldId);
            if (ov && typeof ov === 'object') {
                this.statusOverrides.set(newName, ov);
            }
        }

        // 7. 重映射 relationOverrides
        for (const [key, ov] of [...this.relationOverrides.entries()]) {
            if (!ov || (ov.from !== oldId && ov.to !== oldId)) continue;
            this.relationOverrides.delete(key);
            const nextFrom = this._normalizeRelationEndpoint(remap(ov.from));
            const nextTo = this._normalizeRelationEndpoint(remap(ov.to));
            if (!nextFrom || !nextTo || nextFrom === nextTo) continue;
            const nextKey = `${nextFrom}\u0000${nextTo}`;
            this.relationOverrides.set(nextKey, {
                ...ov,
                from: nextFrom,
                to: nextTo
            });
        }

        // 8. 重映射 archivedNpcs
        if (this.archivedNpcs.has(oldId)) {
            this.archivedNpcs.delete(oldId);
            this.archivedNpcs.add(newName);
        }

        // 9. 重映射 swipeBranches
        for (const [floor, branchMap] of this.swipeBranches) {
            const nextBranchMap = new Map();
            for (const [swipeId, snap] of branchMap) {
                const nextEvents = Array.isArray(snap.events)
                    ? snap.events.map(([evId, ev]) => [evId, remapEventRecord(ev, remap)])
                    : [];
                const nextFacts = Array.isArray(snap.facts)
                    ? snap.facts.map(([fid, fact]) => {
                        if (!fact || typeof fact !== 'object') return [fid, fact];
                        const { _termsCache, ...rest } = fact;
                        return [
                            fid,
                            {
                                ...rest,
                                ...(Array.isArray(fact.entities) ? { entities: remapRefArray(fact.entities, remap) } : {})
                            }
                        ];
                    })
                    : [];
                const edgeBucket = new Map();
                for (const [nid, fid, edge] of (Array.isArray(snap.edges) ? snap.edges : [])) {
                    const mappedNid = remap(nid);
                    const mappedEdge = cloneAndRemapEdge(edge, remap);
                    const key = `${mappedNid}\u0000${fid}`;
                    const prev = edgeBucket.get(key);
                    edgeBucket.set(key, prev
                        ? [mappedNid, fid, mergeKnowledgeEdge(prev[2], mappedEdge)]
                        : [mappedNid, fid, mappedEdge]
                    );
                }
                const nextPresence = snap.presence
                    ? new Set([...snap.presence].map(id => remap(id)))
                    : null;
                nextBranchMap.set(swipeId, {
                    ...snap,
                    events: nextEvents,
                    facts: nextFacts,
                    edges: [...edgeBucket.values()],
                    presence: nextPresence
                });
            }
            this.swipeBranches.set(floor, nextBranchMap);
        }

        // 10. 重建派生索引
        this.rebuildDerivedIndexes();

        return {
            ok: true,
            oldId,
            newId: newName,
            preservedAlias: oldId !== newName ? oldId : null
        };
    }

    /**
     * 彻底删除角色节点并清理所有悬空引用；
     * 共同记忆完好保留给其他角色，独有记忆默认转为无持有人事实并标记为旁白背景板（preserveFactsAsBackground: true）。
     */
    deleteNpc(npcId, { preserveFactsAsBackground = true } = {}) {
        const resolvedId = this.resolveNpcId(npcId);
        if (typeof resolvedId !== 'string' || !resolvedId.trim() || !this.npcs.has(resolvedId)) {
            return null;
        }
        const targetNpc = this.npcs.get(resolvedId);
        const sourceKeys = new Set(
            [resolvedId, targetNpc?.name, ...(Array.isArray(targetNpc?.aliases) ? targetNpc.aliases : [])]
                .filter(v => typeof v === 'string' && v.trim())
                .map(v => v.trim().toLowerCase())
        );
        const isTargetRef = (v) => typeof v === 'string' && v.trim() !== '' && sourceKeys.has(v.trim().toLowerCase());

        let preservedSharedFacts = 0;
        let convertedBackgroundFacts = 0;
        let removedEdges = 0;
        const exclusiveFactIds = [];

        const npcEdges = this.knowledgeEdges.get(resolvedId);
        if (npcEdges) {
            for (const factId of npcEdges.keys()) {
                removedEdges++;
                let hasOtherHolder = false;
                for (const [otherId, otherEdges] of this.knowledgeEdges) {
                    if (otherId === resolvedId || this.archivedNpcs.has(otherId)) continue;
                    if (otherEdges && otherEdges.has(factId)) {
                        hasOtherHolder = true;
                        break;
                    }
                }
                if (hasOtherHolder) {
                    preservedSharedFacts++;
                } else {
                    convertedBackgroundFacts++;
                    exclusiveFactIds.push(factId);
                }
            }
        }

        // 1. 删除角色节点、归档标记与知识边
        this.npcs.delete(resolvedId);
        this.archivedNpcs.delete(resolvedId);
        this.knowledgeEdges.delete(resolvedId);

        // 2. 清理其他角色知识边中对该角色的 sourceNpc 引用
        for (const [otherId, otherEdges] of this.knowledgeEdges) {
            if (!otherEdges) continue;
            for (const [fid, edge] of otherEdges) {
                if (!edge || typeof edge !== 'object') continue;
                let changed = false;
                const nextEdge = { ...edge };
                if (isTargetRef(nextEdge.sourceNpc)) {
                    nextEdge.sourceNpc = null;
                    changed = true;
                }
                if (nextEdge.conflictRumor && typeof nextEdge.conflictRumor === 'object' && isTargetRef(nextEdge.conflictRumor.sourceNpc)) {
                    nextEdge.conflictRumor = { ...nextEdge.conflictRumor, sourceNpc: null };
                    changed = true;
                }
                if (changed) otherEdges.set(fid, nextEdge);
            }
        }

        // 3. 清理手工状态覆写表 statusOverrides
        for (const key of [...this.statusOverrides.keys()]) {
            if (isTargetRef(key)) {
                this.statusOverrides.delete(key);
            }
        }

        // 3b. 清理手工人物关系覆写表 relationOverrides
        for (const [key, ov] of [...this.relationOverrides.entries()]) {
            if (!ov || isTargetRef(ov.from) || isTargetRef(ov.to)) {
                this.relationOverrides.delete(key);
            }
        }

        // 4. 清理楼层在场记录 messagePresence
        for (const presentSet of this.messagePresence.values()) {
            if (!presentSet) continue;
            for (const id of [...presentSet]) {
                if (isTargetRef(id)) presentSet.delete(id);
            }
        }

        // 5. 清理事件中的参与者与状态/关系引用（绝不删除事件本身）
        for (const [evId, ev] of this.events) {
            if (!ev || typeof ev !== 'object') continue;
            let changed = false;
            const nextEv = { ...ev };
            for (const arrKey of ['participants', 'earlierParticipants', 'earlierPresent', 'userMsgPresent']) {
                if (Array.isArray(nextEv[arrKey]) && nextEv[arrKey].some(isTargetRef)) {
                    nextEv[arrKey] = nextEv[arrKey].filter(id => !isTargetRef(id));
                    changed = true;
                }
            }
            if (nextEv.worldbookSeed && typeof nextEv.worldbookSeed === 'object') {
                const ws = { ...nextEv.worldbookSeed };
                let wsChanged = false;
                if (isTargetRef(ws.subject)) {
                    delete ws.subject;
                    wsChanged = true;
                }
                if (Array.isArray(ws.knowers) && ws.knowers.some(isTargetRef)) {
                    ws.knowers = ws.knowers.filter(id => !isTargetRef(id));
                    wsChanged = true;
                }
                if (wsChanged) {
                    nextEv.worldbookSeed = ws;
                    changed = true;
                }
            }
            if (nextEv.statusDelta && typeof nextEv.statusDelta === 'object') {
                const nextStatus = {};
                let stChanged = false;
                for (const [k, v] of Object.entries(nextEv.statusDelta)) {
                    if (isTargetRef(k)) {
                        stChanged = true;
                    } else {
                        nextStatus[k] = v;
                    }
                }
                if (stChanged) {
                    if (Object.keys(nextStatus).length > 0) {
                        nextEv.statusDelta = nextStatus;
                    } else {
                        delete nextEv.statusDelta;
                    }
                    changed = true;
                }
            }
            if (Array.isArray(nextEv.relationDelta) && nextEv.relationDelta.some(r => r && (isTargetRef(r.from) || isTargetRef(r.to)))) {
                const nextRels = nextEv.relationDelta.filter(r => r && !isTargetRef(r.from) && !isTargetRef(r.to));
                if (nextRels.length > 0) {
                    nextEv.relationDelta = nextRels;
                } else {
                    delete nextEv.relationDelta;
                }
                changed = true;
            }
            if (changed) this.events.set(evId, nextEv);
        }

        // 6. 清理历史 swipe 分支快照中的悬空引用
        for (const [floor, branchMap] of this.swipeBranches) {
            const nextBranchMap = new Map();
            for (const [swipeId, snap] of branchMap) {
                const nextEvents = Array.isArray(snap.events)
                    ? snap.events.map(([evId, ev]) => {
                        if (!ev || typeof ev !== 'object') return [evId, ev];
                        const nextEv = { ...ev };
                        for (const arrKey of ['participants', 'earlierParticipants', 'earlierPresent', 'userMsgPresent']) {
                            if (Array.isArray(nextEv[arrKey])) {
                                nextEv[arrKey] = nextEv[arrKey].filter(id => !isTargetRef(id));
                            }
                        }
                        if (nextEv.statusDelta && typeof nextEv.statusDelta === 'object') {
                            const nextStatus = {};
                            for (const [k, v] of Object.entries(nextEv.statusDelta)) {
                                if (!isTargetRef(k)) nextStatus[k] = v;
                            }
                            if (Object.keys(nextStatus).length > 0) nextEv.statusDelta = nextStatus;
                            else delete nextEv.statusDelta;
                        }
                        if (Array.isArray(nextEv.relationDelta)) {
                            const nextRels = nextEv.relationDelta.filter(r => r && !isTargetRef(r.from) && !isTargetRef(r.to));
                            if (nextRels.length > 0) nextEv.relationDelta = nextRels;
                            else delete nextEv.relationDelta;
                        }
                        return [evId, nextEv];
                    })
                    : [];
                const nextEdges = Array.isArray(snap.edges)
                    ? snap.edges.filter(([nid]) => !isTargetRef(nid))
                    : [];
                const nextPresence = snap.presence
                    ? new Set([...snap.presence].filter(id => !isTargetRef(id)))
                    : null;
                nextBranchMap.set(swipeId, {
                    ...snap,
                    events: nextEvents,
                    edges: nextEdges,
                    presence: nextPresence
                });
            }
            this.swipeBranches.set(floor, nextBranchMap);
        }

        // 7. 独有事实：默认保留为旁白背景板；若明确传 preserveFactsAsBackground: false 则删除
        if (preserveFactsAsBackground === false) {
            for (const fid of exclusiveFactIds) {
                this.removeFact(fid);
            }
        } else {
            for (const fid of exclusiveFactIds) {
                const fact = this.facts.get(fid);
                if (fact) {
                    fact.narratorBackground = true;
                    delete fact._termsCache;
                }
            }
        }

        this.rebuildDerivedIndexes();
        return {
            deletedNpcId: resolvedId,
            preservedSharedFacts,
            convertedBackgroundFacts,
            removedEdges
        };
    }

    perspectiveFor(npcId) {
        const resolved = this.resolveNpcId(npcId);
        const abilities = this.npcs.get(resolved)?.abilities || [];
        return [
            `当前发言角色：${resolved}。已登记的专长：${abilities.join('、') || '暂无'}。`,
            '从本人的位置、感官、注意方向和实际接触过的信息描写。日常观察、自身公开背景与常识推断照常；细微信号需要当时确实能察觉的具体机会，专业解读还需要相应专长。',
            '角色卡或世界书中关于他人未公开的私事不能充当本人证据。仅作内部认知边界约束，严禁在故事正文中机械解释为何知情或不知情。'
        ].join('\n');
    }

    /**
     * 录入客观事件与拆解后的原子事实切片（原子预校验 + 批量向量化）
     */
    async ingestEvent(
        { event, facts = [], epistemicGrants = [], status = null, statusDelta = null, relations = null, relationDelta = null },
        options = {}
    ) {
        const validFacts = [];
        for (const f of facts) {
            if (!f || typeof f.id !== 'string' || !f.id.trim() || typeof f.content !== 'string' || !f.content.trim()) {
                console.warn('[EpistemicGraph] 跳过畸形事实（缺少非空 id 或 content）:', f);
                continue;
            }
            const reqAbilities = normalizeFactAbilities(f.requiresAbilities);
            validFacts.push({ raw: f, reqAbilities });
        }

        const embedderActive = Boolean(this.embedder && this.embedder.enabled !== false && !options.skipEmbedding);
        const pendingTexts = [];
        const pendingIndices = [];
        if (embedderActive) {
            for (let i = 0; i < validFacts.length; i++) {
                if (!validFacts[i].raw.embedding) {
                    pendingTexts.push(validFacts[i].raw.content);
                    pendingIndices.push(i);
                }
            }
        }

        const computedVectors = new Map();
        if (pendingTexts.length > 0) {
            if (typeof this.embedder.embedTexts === 'function') {
                const vecs = await this.embedder.embedTexts(pendingTexts);
                for (let j = 0; j < pendingIndices.length; j++) {
                    computedVectors.set(pendingIndices[j], vecs?.[j] || null);
                }
            } else if (typeof this.embedder.embedText === 'function') {
                for (let j = 0; j < pendingIndices.length; j++) {
                    const vec = await this.embedder.embedText(pendingTexts[j]);
                    computedVectors.set(pendingIndices[j], vec || null);
                }
            }
        }

        const {
            status: evStatus,
            statusDelta: evStatusDelta,
            relations: evRelations,
            relationDelta: evRelationDelta,
            ...restEvent
        } = event || {};
        const rawStatusInput = statusDelta ?? status ?? evStatusDelta ?? evStatus ?? null;
        const rawRelationInput = relationDelta ?? relations ?? evRelationDelta ?? evRelations ?? null;

        const isFiltered = typeof options?.isFilteredCardTitle === 'function' ? options.isFilteredCardTitle : null;
        const isBlockedNpcName = (name) => {
            if (typeof name !== 'string' || !name.trim()) return true;
            const trimmed = name.trim();
            if (isFiltered && isFiltered(trimmed)) return true;
            const resolved = this.resolveNpcId(trimmed);
            if (typeof resolved !== 'string' || !resolved.trim()) return true;
            if (isFiltered && isFiltered(resolved)) return true;
            return false;
        };

        const protagonistNameSet = new Set(['__USER__']);
        const addProtagonistName = (raw) => {
            if (typeof raw !== 'string' || !raw.trim()) return;
            const trimmed = raw.trim();
            protagonistNameSet.add(trimmed);
            const resolved = this.resolveNpcId(trimmed);
            if (resolved) protagonistNameSet.add(resolved);
        };
        const optNames = options?.protagonistNames;
        if (Array.isArray(optNames) || optNames instanceof Set) {
            for (const n of optNames) addProtagonistName(n);
        } else if (typeof optNames === 'string') {
            addProtagonistName(optNames);
        }
        const optUserNames = options?.userNames;
        if (Array.isArray(optUserNames) || optUserNames instanceof Set) {
            for (const n of optUserNames) addProtagonistName(n);
        } else if (typeof optUserNames === 'string') {
            addProtagonistName(optUserNames);
        }
        if (typeof options?.protagonistName === 'string') {
            addProtagonistName(options.protagonistName);
        }
        const isProtagonistName = (raw) => {
            if (typeof raw !== 'string' || !raw.trim()) return false;
            const trimmed = raw.trim();
            if (protagonistNameSet.has(trimmed)) return true;
            const resolved = this.resolveNpcId(trimmed);
            return Boolean(resolved && protagonistNameSet.has(resolved));
        };

        const expandedParticipants = Array.isArray(restEvent.participants)
            ? this.expandParticipants(restEvent.participants, null, { userNames: protagonistNameSet })
            : restEvent.participants;

        const rawEarlier = restEvent.earlierPresent || restEvent.earlierParticipants;
        const expandedEarlier = Array.isArray(rawEarlier)
            ? this.expandParticipants(rawEarlier, null, { userNames: protagonistNameSet }).filter(p => !isBlockedNpcName(p))
            : [];

        const coveredPairFloors = Array.isArray(restEvent.coveredPairFloors)
            ? [...new Set(restEvent.coveredPairFloors.filter(idx => Number.isInteger(idx) && idx >= 0))].sort((a, b) => a - b)
            : null;

        let protagonistPresent = typeof restEvent.protagonistPresent === 'boolean' ? restEvent.protagonistPresent : null;
        if (protagonistPresent === null && rawStatusInput) {
            const absentStateRe = /睡觉|熟睡|睡着|沉睡|入睡|昏迷|昏睡|晕倒|失去意识|不在场|已离开|切视角/;
            let hasAbsentProtagonistState = false;
            if (Array.isArray(rawStatusInput)) {
                for (const item of rawStatusInput) {
                    if (!item || typeof item !== 'object') continue;
                    const rawName = item.npcId ?? item.npc ?? item.name ?? item.id;
                    if (typeof rawName !== 'string' || !rawName.trim()) continue;
                    const trimmed = rawName.trim();
                    if (protagonistNameSet.has(trimmed) || protagonistNameSet.has(this.resolveNpcId(trimmed))) {
                        if (typeof item.state === 'string' && absentStateRe.test(item.state)) {
                            hasAbsentProtagonistState = true;
                            break;
                        }
                    }
                }
            } else if (typeof rawStatusInput === 'object') {
                for (const [rawName, fieldsObj] of Object.entries(rawStatusInput)) {
                    if (!fieldsObj || typeof fieldsObj !== 'object') continue;
                    const trimmed = rawName.trim();
                    if (protagonistNameSet.has(trimmed) || protagonistNameSet.has(this.resolveNpcId(trimmed))) {
                        if (typeof fieldsObj.state === 'string' && absentStateRe.test(fieldsObj.state)) {
                            hasAbsentProtagonistState = true;
                            break;
                        }
                    }
                }
            }
            if (hasAbsentProtagonistState) {
                const hasNonProtagonistParticipant = Array.isArray(expandedParticipants) && expandedParticipants.some(p => {
                    if (typeof p !== 'string' || !p.trim()) return false;
                    const trimmed = p.trim();
                    return !protagonistNameSet.has(trimmed) && !protagonistNameSet.has(this.resolveNpcId(trimmed));
                });
                if (hasNonProtagonistParticipant || validFacts.length > 0) {
                    protagonistPresent = false;
                }
            }
        }

        const isShujukuBaseline = Boolean(restEvent.shujukuBaseline);
        const acuAiKey = (typeof restEvent.acuAiKey === 'string' && restEvent.acuAiKey.trim()) ? restEvent.acuAiKey.trim() : '';
        const isAcuAi = Boolean(acuAiKey);
        const eventRecord = {
            ...restEvent,
            ...(isShujukuBaseline ? { shujukuBaseline: true } : {}),
            ...(isAcuAi ? { acuAiKey } : {}),
            participants: expandedParticipants,
            earlierParticipants: expandedEarlier,
            floorStamp: restEvent.floorStamp ?? null,
            protagonistPresent,
            narratorBackground: Boolean(restEvent.narratorBackground || restEvent.__narratorBackground),
            userMsgPresent: Array.isArray(restEvent.userMsgPresent)
                ? this.expandParticipants(restEvent.userMsgPresent, expandedParticipants, { userNames: protagonistNameSet })
                : null,
            ...(coveredPairFloors ? { coveredPairFloors } : {})
        };
        if (!isShujukuBaseline) {
            delete eventRecord.shujukuBaseline;
        }
        if (!isAcuAi) {
            delete eventRecord.acuAiKey;
        }

        // 入库清洗与防模型全量复读剪枝
        if (rawStatusInput || rawRelationInput) {
            const isBaselineOrBaibaiSeed = Boolean(isShujukuBaseline || isAcuAi || eventRecord.baibaiImport?.seed === true);
            const msgId = Number.isFinite(Number(eventRecord.messageId)) ? Number(eventRecord.messageId) : 0;
            const priorSnap = isBaselineOrBaibaiSeed ? null : this.getEffectiveStatusSnapshot({ upToFloor: msgId - 1, userNames: protagonistNameSet });
            const priorStatusByNpc = new Map();
            if (priorSnap) {
                for (const npc of priorSnap.npcs) {
                    priorStatusByNpc.set(npc.id, npc);
                }
                if (priorSnap.protagonist) {
                    priorStatusByNpc.set('__USER__', priorSnap.protagonist);
                }
            }
            const priorRelByKey = new Map();
            if (priorSnap) {
                for (const rel of priorSnap.relations) {
                    const pFrom = isProtagonistName(rel.from) ? '__USER__' : rel.from;
                    const pTo = isProtagonistName(rel.to) ? '__USER__' : rel.to;
                    priorRelByKey.set(`${pFrom}\u0000${pTo}`, rel.label);
                }
            }

            if (rawStatusInput) {
                const rawStatusEntries = [];
                if (Array.isArray(rawStatusInput)) {
                    for (const item of rawStatusInput) {
                        if (!item || typeof item !== 'object') continue;
                        const rawName = item.npcId ?? item.npc ?? item.name ?? item.id;
                        if (typeof rawName === 'string' && rawName.trim()) {
                            rawStatusEntries.push([rawName, item]);
                        }
                    }
                } else if (typeof rawStatusInput === 'object') {
                    for (const [rawName, fieldsObj] of Object.entries(rawStatusInput)) {
                        if (fieldsObj && typeof fieldsObj === 'object') {
                            rawStatusEntries.push([rawName, fieldsObj]);
                        }
                    }
                }

                const candidateByNpc = new Map();
                for (const [rawName, fieldsObj] of rawStatusEntries) {
                    if (isBlockedNpcName(rawName)) continue;
                    const npcId = isProtagonistName(rawName) ? '__USER__' : this.resolveNpcId(rawName.trim());
                    const normalizedFields = extractNormalizedStatusFields(fieldsObj);
                    if (Object.keys(normalizedFields).length === 0) continue;
                    let bucket = candidateByNpc.get(npcId);
                    if (!bucket) {
                        bucket = {};
                        candidateByNpc.set(npcId, bucket);
                    }
                    Object.assign(bucket, normalizedFields);
                }

                const prunedStatusDelta = {};
                for (const [npcId, bucket] of candidateByNpc) {
                    const priorNpc = priorStatusByNpc.get(npcId);
                    const npcDelta = {};
                    for (const field of STATUS_FIELDS) {
                        if (!Object.prototype.hasOwnProperty.call(bucket, field)) continue;
                        const nextVal = bucket[field];
                        if (!isBaselineOrBaibaiSeed) {
                            const prevVal = priorNpc ? (priorNpc[field] || '') : '';
                            if (nextVal === prevVal) continue;
                        }
                        npcDelta[field] = nextVal;
                    }
                    if (Object.keys(npcDelta).length > 0) {
                        prunedStatusDelta[npcId] = npcDelta;
                        if (npcId !== '__USER__' && typeof eventRecord.messageId === 'number' && eventRecord.messageId >= 0) {
                            this.ensureNpc(npcId);
                        }
                    }
                }
                if (Object.keys(prunedStatusDelta).length > 0) {
                    eventRecord.statusDelta = prunedStatusDelta;
                }
            }

            if (Array.isArray(rawRelationInput)) {
                const candidateRelMap = new Map();
                for (const item of rawRelationInput) {
                    if (!item || typeof item !== 'object') continue;
                    const rawFrom = typeof item.from === 'string' ? item.from.trim() : '';
                    const rawTo = typeof item.to === 'string' ? item.to.trim() : '';
                    if (isBlockedNpcName(rawFrom) || isBlockedNpcName(rawTo)) continue;
                    const from = isProtagonistName(rawFrom) ? '__USER__' : this.resolveNpcId(rawFrom);
                    const to = isProtagonistName(rawTo) ? '__USER__' : this.resolveNpcId(rawTo);
                    if (from === to) continue;
                    let cleanLabel;
                    if (item.label === null || item.label === undefined || item.label === '') {
                        cleanLabel = '';
                    } else if (typeof item.label === 'string') {
                        cleanLabel = item.label.trim().slice(0, 60);
                    } else {
                        continue;
                    }
                    candidateRelMap.set(`${from}\u0000${to}`, { from, to, label: cleanLabel });
                }

                const prunedRelations = [];
                for (const [key, rel] of candidateRelMap) {
                    if (!isBaselineOrBaibaiSeed) {
                        const prevLabel = priorRelByKey.get(key) || '';
                        if (rel.label === prevLabel) continue;
                    }
                    prunedRelations.push(rel);
                    if (typeof eventRecord.messageId === 'number' && eventRecord.messageId >= 0) {
                        if (rel.from !== '__USER__') this.ensureNpc(rel.from);
                        if (rel.to !== '__USER__') this.ensureNpc(rel.to);
                    }
                }
                if (prunedRelations.length > 0) {
                    eventRecord.relationDelta = prunedRelations;
                }
            }
        }

        this.events.set(eventRecord.id, eventRecord);
        if (typeof eventRecord.messageId === 'number' && Array.isArray(eventRecord.participants)) {
            if (!eventRecord.backfill && !eventRecord.shujukuBaseline && !eventRecord.acuAiKey && eventRecord.baibaiImport?.seed !== true && eventRecord.messageId >= 0) {
                this.messagePresence.set(eventRecord.messageId, new Set(eventRecord.participants));
            }
            for (const p of eventRecord.participants) {
                if (!isProtagonistName(p)) {
                    this.ensureNpc(p);
                }
            }
        }

        for (let i = 0; i < validFacts.length; i++) {
            const { raw: f, reqAbilities } = validFacts[i];
            const embeddingSpace = f.embedding ? (f.embeddingSpace ?? null) : (this.embedder?.spaceId ?? null);
            const rawVec = f.embedding || computedVectors.get(i) || null;
            const vec = rawVec ? new Float32Array(rawVec) : null;

            let shortId = typeof f.shortId === 'string' && /^f\d+$/.test(f.shortId)
                ? f.shortId
                : (/^f\d+$/.test(f.id) ? f.id : this.nextShortId());
            const numMatch = /^f(\d+)$/.exec(shortId);
            if (numMatch) {
                const n = Number(numMatch[1]);
                if (n > this.factSeq) this.factSeq = n;
            }

            const supersedesFactId = f.supersedesFactId
                ? (this.resolveFactRef(f.supersedesFactId)?.id || f.supersedesFactId)
                : null;

            const rawEntities = Array.isArray(f.entities) ? f.entities : [];
            const normalizedEntities = [...new Set(rawEntities.map(ent => {
                if (typeof ent !== 'string') return ent;
                const trimmed = ent.trim();
                if (!trimmed) return '';
                const resolved = this.resolveNpcId(trimmed);
                return this.npcs.has(resolved) ? resolved : trimmed;
            }).filter(Boolean))];

            const allowConsolidation = options?.allowConsolidationFields === true;
            const isEpisode = allowConsolidation ? Boolean(f.isEpisode) : false;
            const factRecord = {
                id: f.id,
                shortId,
                eventId: eventRecord.id,
                messageId: f.messageId ?? eventRecord.messageId ?? 0,
                orderIndex: Number.isInteger(f.orderIndex) ? f.orderIndex : i,
                timestamp: f.timestamp || eventRecord.timestamp || `第${eventRecord.messageId ?? 0}楼`,
                content: f.content,
                anchor: typeof f.anchor === 'string' ? f.anchor.trim() : '',
                entities: normalizedEntities,
                keywords: Array.isArray(f.keywords) ? f.keywords : [],
                supersededBy: f.supersededBy || null,
                supersedesFactId,
                isSecret: Boolean(f.isSecret),
                isCore: isEpisode ? false : Boolean(f.isCore || f.core || f.importance === 'core'),
                narratorBackground: typeof f.narratorBackground === 'boolean' ? f.narratorBackground : Boolean(eventRecord.narratorBackground),
                protagonistKnown: typeof f.protagonistKnown === 'boolean'
                    ? f.protagonistKnown
                    : ((Boolean(eventRecord.acuAiKey) && typeof eventRecord.protagonistPresent === 'boolean')
                        ? eventRecord.protagonistPresent
                        : ((eventRecord.protagonistPresent === false || eventRecord.narratorBackground === true || Boolean(eventRecord.worldbookSeed))
                            ? false
                            : (eventRecord.protagonistPresent === true ? true : null))),
                ...(typeof f.protagonistKnownSource === 'string' && f.protagonistKnownSource
                    ? { protagonistKnownSource: f.protagonistKnownSource }
                    : {}),
                subtle: f.subtle === true,
                inferenceTarget: f.inferenceTarget === true,
                requiresAbilities: reqAbilities,
                embedding: vec,
                embeddingSpace: vec ? embeddingSpace : null,
                ...(allowConsolidation && isEpisode ? { isEpisode: true } : {}),
                ...(allowConsolidation && Array.isArray(f.childFactIds) ? { childFactIds: [...f.childFactIds] } : {}),
                ...(allowConsolidation && Array.isArray(f.floorRange) && f.floorRange.length >= 2 ? { floorRange: [Number(f.floorRange[0]), Number(f.floorRange[1])] } : {}),
                ...(allowConsolidation && typeof f.timeRangeLabel === 'string' && f.timeRangeLabel ? { timeRangeLabel: f.timeRangeLabel } : {}),
                ...(allowConsolidation && typeof f.consolidatedInto === 'string' && f.consolidatedInto.trim() ? { consolidatedInto: f.consolidatedInto.trim() } : {}),
                ...(allowConsolidation && Number.isInteger(f.createdAtMsgId) ? { createdAtMsgId: f.createdAtMsgId } : {})
            };
            this.facts.set(f.id, factRecord);

            if (supersedesFactId && this.facts.has(supersedesFactId)) {
                this.facts.get(supersedesFactId).supersededBy = f.id;
            }

            for (const ent of factRecord.entities) {
                if (!this.entities.has(ent)) {
                    this.entities.set(ent, new Set());
                }
                this.entities.get(ent).add(f.id);
            }
        }

        if (!(Number.isInteger(eventRecord.messageId) && eventRecord.messageId < 0 && this.timeAnchor && this.timeAnchor.autoCreated === false)) {
            this.recomputeCurrentStoryTime();
        }
        return this.applyGrants(epistemicGrants.map(g => ({ learnedAtMsg: eventRecord.messageId, ...g })));
    }

    ensureBaselineTimeAnchor(rawChat = []) {
        if (this.timeAnchor?.baseLabel) return this.timeAnchor;
        if (Array.isArray(rawChat)) {
            for (const idx of [0, 1]) {
                const row = rawChat[idx];
                const text = typeof row?.mes === 'string' ? row.mes : '';
                const extracted = extractTimeAnchorFromOpeningText(text);
                if (extracted) {
                    this.timeAnchor = {
                        baseLabel: extracted,
                        baseFloor: idx,
                        currentLabel: extracted,
                        currentFloor: idx,
                        autoCreated: false
                    };
                    return this.timeAnchor;
                }
            }
        }
        const firstFloor = Array.isArray(rawChat) && rawChat.length > 0 && !rawChat[0] && rawChat[1] ? 1 : 0;
        this.timeAnchor = {
            baseLabel: '第1天·初始',
            baseFloor: firstFloor,
            currentLabel: '第1天·初始',
            currentFloor: firstFloor,
            autoCreated: true
        };
        return this.timeAnchor;
    }

    recomputeCurrentStoryTime() {
        if (!this.timeAnchor) return null;
        const timedItems = [];
        for (const ev of this.events.values()) {
            if (ev.worldbookSeed) continue;
            const label = normalizeStoryTime(ev.timestamp);
            if (label) {
                timedItems.push({
                    messageId: Number.isInteger(ev.messageId) ? ev.messageId : 0,
                    orderIndex: -1,
                    label
                });
            }
        }
        for (const fact of this.facts.values()) {
            if (fact.isEpisode) continue;
            if (this.events.get(fact.eventId)?.worldbookSeed) continue;
            const label = normalizeStoryTime(fact.timestamp);
            if (label) {
                timedItems.push({
                    messageId: Number.isInteger(fact.messageId) ? fact.messageId : 0,
                    orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                    label
                });
            }
        }
        timedItems.sort((a, b) => (a.messageId - b.messageId) || (a.orderIndex - b.orderIndex));

        if (this.timeAnchor.autoCreated === true) {
            const earlyReal = timedItems.find(item => item.messageId <= 2 && item.label !== '第1天·初始');
            if (earlyReal) {
                this.timeAnchor.baseLabel = earlyReal.label;
                this.timeAnchor.baseFloor = earlyReal.messageId;
                this.timeAnchor.autoCreated = false;
            }
        }

        const hasNonNegativeLatest = timedItems.some(item => item.messageId >= 0);
        const latest = timedItems.length ? timedItems[timedItems.length - 1] : null;
        if (latest && (hasNonNegativeLatest || this.timeAnchor.autoCreated === true || !this.timeAnchor.currentLabel || this.timeAnchor.currentLabel === '第1天·初始')) {
            this.timeAnchor.currentLabel = latest.label;
            this.timeAnchor.currentFloor = latest.messageId;
        } else if (!latest) {
            if (this.timeAnchor.autoCreated === false && this.timeAnchor.currentLabel && this.timeAnchor.currentLabel !== '第1天·初始') {
                // 保留手动/导入设置的非初始 currentLabel 与 baseLabel，绝不重置为 '第1天·初始'
            } else {
                this.timeAnchor.currentLabel = this.timeAnchor.baseLabel;
                this.timeAnchor.currentFloor = this.timeAnchor.baseFloor;
            }
        }
        return this.timeAnchor;
    }

    _getMaxNonNegativeEventFloor() {
        let maxFloor = 0;
        for (const ev of this.events.values()) {
            if (ev && !ev.worldbookSeed && Number.isFinite(ev.messageId) && ev.messageId >= 0) {
                if (ev.messageId > maxFloor) maxFloor = ev.messageId;
            }
        }
        return maxFloor;
    }

    _getMaxPresenceOrEventFloor() {
        let maxFloor = this._getMaxNonNegativeEventFloor();
        if (this.messagePresence instanceof Map) {
            for (const msgId of this.messagePresence.keys()) {
                if (Number.isFinite(msgId) && msgId >= 0 && msgId > maxFloor) {
                    maxFloor = msgId;
                }
            }
        }
        return Math.max(0, maxFloor);
    }

    setManualNpcPresence(npcId, present, floor = null) {
        const rawNpc = typeof npcId === 'string' ? npcId.trim() : '';
        if (!rawNpc || rawNpc === '__USER__') {
            return { ok: false, reason: 'invalid_npc' };
        }
        const resolvedNpc = this.resolveNpcId(rawNpc);
        if (!resolvedNpc || resolvedNpc === '__USER__' || !this.npcs.has(resolvedNpc)) {
            return { ok: false, reason: 'npc_not_found' };
        }
        const baseMaxFloor = this._getMaxPresenceOrEventFloor();
        const targetFloor = (floor !== null && floor !== undefined && Number.isFinite(Number(floor)))
            ? Math.max(0, Math.floor(Number(floor)), baseMaxFloor)
            : baseMaxFloor;

        let set = this.messagePresence.get(targetFloor);
        if (!(set instanceof Set)) {
            const baseline = this.getEffectiveStatusSnapshot({ upToFloor: targetFloor }).presentNpcIds || [];
            set = new Set(baseline);
        } else {
            set = new Set(set);
        }

        const nextPresent = Boolean(present);
        if (nextPresent) {
            set.add(resolvedNpc);
        } else {
            set.delete(resolvedNpc);
        }
        this.messagePresence.set(targetFloor, set);

        return {
            ok: true,
            npcId: resolvedNpc,
            present: nextPresent,
            floor: targetFloor,
            presentNpcIds: [...set]
        };
    }

    clearCurrentPresence(floor = null) {
        const baseMaxFloor = this._getMaxPresenceOrEventFloor();
        const targetFloor = (floor !== null && floor !== undefined && Number.isFinite(Number(floor)))
            ? Math.max(0, Math.floor(Number(floor)), baseMaxFloor)
            : baseMaxFloor;
        const prevPresent = this.getEffectiveStatusSnapshot({ upToFloor: targetFloor }).presentNpcIds || [];
        this.messagePresence.set(targetFloor, new Set());
        return {
            ok: true,
            floor: targetFloor,
            clearedCount: prevPresent.length
        };
    }

    _getDefaultManualStatusFloor(resolvedNpc) {
        let maxFloor = this._getMaxPresenceOrEventFloor();
        const existingOv = this.statusOverrides.get(resolvedNpc);
        if (existingOv && typeof existingOv === 'object') {
            for (const f of STATUS_FIELDS) {
                const ov = existingOv[f];
                if (ov && typeof ov === 'object' && Number.isFinite(Number(ov.floor))) {
                    const ovFloor = Math.floor(Number(ov.floor));
                    if (ovFloor > maxFloor) maxFloor = ovFloor;
                }
            }
        }
        for (const ev of this.events.values()) {
            if (!ev || !Number.isFinite(ev.messageId) || ev.messageId < 0) continue;
            const floorNum = Math.floor(ev.messageId);
            if (floorNum <= maxFloor) continue;
            const inParticipants = Array.isArray(ev.participants) && ev.participants.some(p => this.resolveNpcId(p) === resolvedNpc);
            const inEarlier = Array.isArray(ev.earlierParticipants) && ev.earlierParticipants.some(p => this.resolveNpcId(p) === resolvedNpc);
            const inStatusDelta = ev.statusDelta && typeof ev.statusDelta === 'object' && Object.keys(ev.statusDelta).some(k => this.resolveNpcId(k) === resolvedNpc);
            if (inParticipants || inEarlier || inStatusDelta) {
                maxFloor = floorNum;
            }
        }
        return Math.max(0, maxFloor);
    }

    setManualStatusOverride(npcId, field, value, floor = null) {
        if (typeof field !== 'string' || !STATUS_FIELDS.includes(field)) {
            return { ok: false, reason: 'invalid_field' };
        }
        const rawNpc = typeof npcId === 'string' ? npcId.trim() : '';
        if (!rawNpc) {
            return { ok: false, reason: 'invalid_npc' };
        }
        const candidateId = this.resolveNpcId(rawNpc);
        const resolvedNpc = (rawNpc === '__USER__' || candidateId === '__USER__')
            ? '__USER__'
            : this.ensureNpc(candidateId);
        const effectiveFloor = (floor !== null && floor !== undefined && Number.isFinite(Number(floor)))
            ? Math.max(0, Math.floor(Number(floor)))
            : this._getDefaultManualStatusFloor(resolvedNpc);
        const cleanValue = value == null ? '' : String(value).trim().slice(0, statusFieldMaxLen(field));

        const existing = this.statusOverrides.get(resolvedNpc) || {};
        existing[field] = { value: cleanValue, floor: effectiveFloor };
        this.statusOverrides.set(resolvedNpc, existing);

        return {
            ok: true,
            npcId: resolvedNpc,
            field,
            value: cleanValue,
            floor: effectiveFloor
        };
    }

    setManualStatusOverridesBatch(npcId, patch = {}, floor = null) {
        const rawNpc = typeof npcId === 'string' ? npcId.trim() : '';
        if (!rawNpc) {
            return { ok: false, reason: 'invalid_npc' };
        }
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            return { ok: false, reason: 'invalid_patch' };
        }
        const fieldsToUpdate = STATUS_FIELDS.filter(field => Object.prototype.hasOwnProperty.call(patch, field));
        if (fieldsToUpdate.length === 0) {
            return { ok: false, reason: 'no_valid_fields' };
        }
        const candidateId = this.resolveNpcId(rawNpc);
        const resolvedTarget = (rawNpc === '__USER__' || candidateId === '__USER__')
            ? '__USER__'
            : candidateId;
        const effectiveFloor = (floor !== null && floor !== undefined && Number.isFinite(Number(floor)))
            ? Math.max(0, Math.floor(Number(floor)))
            : this._getDefaultManualStatusFloor(resolvedTarget);
        let resolvedNpc = '';
        const updatedFields = [];
        for (const field of fieldsToUpdate) {
            const res = this.setManualStatusOverride(rawNpc, field, patch[field], effectiveFloor);
            if (res?.ok) {
                resolvedNpc = res.npcId;
                updatedFields.push(field);
            }
        }
        if (updatedFields.length === 0) {
            return { ok: false, reason: 'no_valid_fields' };
        }
        return {
            ok: true,
            npcId: resolvedNpc,
            updatedFields,
            floor: effectiveFloor
        };
    }

    _normalizeRelationEndpoint(rawId) {
        if (typeof rawId !== 'string') return '';
        const trimmed = rawId.trim();
        if (!trimmed) return '';
        if (trimmed === '__USER__') return '__USER__';
        return this.resolveNpcId(trimmed);
    }

    upsertManualRelation(fromId, toId, label, floor = null) {
        const from = this._normalizeRelationEndpoint(fromId);
        const to = this._normalizeRelationEndpoint(toId);
        if (!from || !to) {
            return { ok: false, reason: 'invalid_endpoint' };
        }
        if (from === to) {
            return { ok: false, reason: 'self_relation' };
        }
        if ((from !== '__USER__' && this.isNpcArchived(from)) || (to !== '__USER__' && this.isNpcArchived(to))) {
            return { ok: false, reason: 'archived_npc' };
        }
        const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 120) : '';
        if (!cleanLabel) {
            return { ok: false, reason: 'empty_label' };
        }
        const key = `${from}\u0000${to}`;
        const existingOvFloor = Number.isFinite(Number(this.relationOverrides.get(key)?.floor))
            ? Math.max(0, Math.floor(Number(this.relationOverrides.get(key).floor)))
            : 0;
        const effectiveFloor = (floor !== null && floor !== undefined && Number.isFinite(Number(floor)))
            ? Math.max(0, Math.floor(Number(floor)))
            : Math.max(this._getMaxNonNegativeEventFloor(), existingOvFloor);
        this.relationOverrides.set(key, {
            from,
            to,
            label: cleanLabel,
            deleted: false,
            floor: effectiveFloor
        });
        return {
            ok: true,
            from,
            to,
            label: cleanLabel,
            floor: effectiveFloor
        };
    }

    deleteManualRelation(fromId, toId, floor = null) {
        const from = this._normalizeRelationEndpoint(fromId);
        const to = this._normalizeRelationEndpoint(toId);
        if (!from || !to) {
            return { ok: false, reason: 'invalid_endpoint' };
        }
        if (from === to) {
            return { ok: false, reason: 'self_relation' };
        }
        const key = `${from}\u0000${to}`;
        const existingOvFloor = Number.isFinite(Number(this.relationOverrides.get(key)?.floor))
            ? Math.max(0, Math.floor(Number(this.relationOverrides.get(key).floor)))
            : 0;
        const effectiveFloor = (floor !== null && floor !== undefined && Number.isFinite(Number(floor)))
            ? Math.max(0, Math.floor(Number(floor)))
            : Math.max(this._getMaxNonNegativeEventFloor(), existingOvFloor);
        this.relationOverrides.set(key, {
            from,
            to,
            label: '',
            deleted: true,
            floor: effectiveFloor
        });
        return {
            ok: true,
            from,
            to,
            floor: effectiveFloor
        };
    }

    _buildExtraUserNameSet(extraUserNames) {
        if (!extraUserNames) return null;
        const set = new Set(['__USER__']);
        const addName = (v) => {
            if (typeof v !== 'string' || !v.trim()) return;
            const trimmed = v.trim();
            set.add(trimmed);
            const resolved = this.resolveNpcId(trimmed);
            if (resolved) set.add(resolved);
        };
        if (extraUserNames instanceof Set || Array.isArray(extraUserNames)) {
            for (const item of extraUserNames) addName(item);
        } else if (typeof extraUserNames === 'string') {
            addName(extraUserNames);
        }
        return set;
    }

    clearManualRelationOverride(fromId, toId, extraUserNames = null) {
        const from = this._normalizeRelationEndpoint(fromId);
        const to = this._normalizeRelationEndpoint(toId);
        if (!from || !to) return false;
        const userSet = this._buildExtraUserNameSet(extraUserNames);
        const rawFromTrim = typeof fromId === 'string' ? fromId.trim() : '';
        const rawToTrim = typeof toId === 'string' ? toId.trim() : '';
        const fromIsUser = Boolean(userSet && (userSet.has(from) || (rawFromTrim && userSet.has(rawFromTrim))));
        const toIsUser = Boolean(userSet && (userSet.has(to) || (rawToTrim && userSet.has(rawToTrim))));
        if (!fromIsUser && !toIsUser) {
            return this.relationOverrides.delete(`${from}\u0000${to}`);
        }
        let changed = false;
        for (const [key, ov] of [...this.relationOverrides.entries()]) {
            if (!ov || typeof ov !== 'object') continue;
            const ovFrom = this._normalizeRelationEndpoint(ov.from);
            const ovTo = this._normalizeRelationEndpoint(ov.to);
            const ovRawFrom = typeof ov.from === 'string' ? ov.from.trim() : '';
            const ovRawTo = typeof ov.to === 'string' ? ov.to.trim() : '';
            const matchFrom = fromIsUser
                ? Boolean(userSet.has(ovFrom) || (ovRawFrom && userSet.has(ovRawFrom)))
                : ovFrom === from;
            const matchTo = toIsUser
                ? Boolean(userSet.has(ovTo) || (ovRawTo && userSet.has(ovRawTo)))
                : ovTo === to;
            if (matchFrom && matchTo) {
                this.relationOverrides.delete(key);
                changed = true;
            }
        }
        if (this.relationOverrides.delete(`${from}\u0000${to}`)) {
            changed = true;
        }
        return changed;
    }

    clearManualStatusOverride(npcId, field = null, extraUserNames = null) {
        const rawNpc = typeof npcId === 'string' ? npcId.trim() : '';
        if (!rawNpc) return false;
        const resolvedNpc = this.resolveNpcId(rawNpc);
        const userSet = this._buildExtraUserNameSet(extraUserNames);
        const targets = new Set([resolvedNpc]);
        if (userSet && (userSet.has(rawNpc) || userSet.has(resolvedNpc))) {
            for (const u of userSet) targets.add(u);
            for (const k of this.statusOverrides.keys()) {
                if (userSet.has(k) || userSet.has(this.resolveNpcId(k))) {
                    targets.add(k);
                }
            }
        }
        let changed = false;
        for (const targetKey of targets) {
            const existing = this.statusOverrides.get(targetKey);
            if (!existing) continue;
            if (field === null || field === undefined || field === '') {
                this.statusOverrides.delete(targetKey);
                changed = true;
            } else if (Object.prototype.hasOwnProperty.call(existing, field)) {
                delete existing[field];
                if (Object.keys(existing).length === 0) {
                    this.statusOverrides.delete(targetKey);
                }
                changed = true;
            }
        }
        return changed;
    }

    clearAllManualOverrides() {
        let clearedStatusFields = 0;
        for (const fieldMap of this.statusOverrides.values()) {
            if (fieldMap && typeof fieldMap === 'object') {
                clearedStatusFields += Object.keys(fieldMap).length;
            }
        }
        const clearedRelations = this.relationOverrides.size;
        this.statusOverrides.clear();
        this.relationOverrides.clear();
        return {
            ok: true,
            clearedStatusFields,
            clearedRelations
        };
    }

    setFactProtagonistKnown(factId, known) {
        const fact = this.facts.get(factId) || this.resolveFactRef(factId);
        if (!fact) return { ok: false, reason: 'fact_not_found' };
        fact.protagonistKnown = Boolean(known);
        fact.protagonistKnownSource = 'manual';
        return { ok: true, factId: fact.id, protagonistKnown: fact.protagonistKnown };
    }

    isProtagonistOwnedSeedFact(fact, ev, userNameSet, pName) {
        if (!fact || typeof fact !== 'object') return false;
        if (
            ev?.worldbookSeed &&
            typeof ev.worldbookSeed === 'object' &&
            (ev.worldbookSeed.subject === '__USER__' || (ev.worldbookSeed.subject && userNameSet.has(ev.worldbookSeed.subject)))
        ) {
            return true;
        }
        if (/^shujuku:(protag|protagonist|skill|quest)[:_]/i.test(String(fact.id || ''))) {
            return true;
        }
        if (
            ev?.worldbookSeed &&
            pName &&
            (String(fact.content || '').startsWith(pName + '技能/能力：') ||
                String(fact.content || '').startsWith(pName + '背景设定：'))
        ) {
            return true;
        }
        return false;
    }

    isFactKnownByProtagonist(fact, options = {}) {
        if (!fact || typeof fact !== 'object') return false;

        const {
            userNames = new Set(),
            protagonistName = '',
            userDirectFactIds = null,
            knowersCount = null
        } = options || {};

        const ev = fact.eventId ? this.events.get(fact.eventId) : null;
        const userNameSet = userNames instanceof Set
            ? userNames
            : new Set(Array.isArray(userNames) ? userNames : []);
        const pName = typeof protagonistName === 'string' ? protagonistName.trim() : '';

        // Priority 1: 手动标记绝对优先；否则若 protagonistKnown === true 返回 true；
        // 若为主角自身设定/技能/任务/总结且非 manual，自动自愈返回 true；其余 false 返回 false
        if (fact.protagonistKnownSource === 'manual') {
            if (typeof fact.protagonistKnown === 'boolean') return fact.protagonistKnown;
        } else {
            if (fact.protagonistKnown === true) return true;
            if (this.isProtagonistOwnedSeedFact(fact, ev, userNameSet, pName)) return true;
            if (fact.protagonistKnown === false) return false;
        }

        if (ev?.protagonistPresent === false) return false;
        if (ev?.narratorBackground === true || Boolean(ev?.worldbookSeed)) {
            return Boolean(userDirectFactIds?.has(fact.id));
        }
        if (ev?.protagonistPresent === true) return true;

        if (userDirectFactIds?.has(fact.id)) return true;

        const entityMatch = Array.isArray(fact.entities) && fact.entities.some(ent => {
            if (typeof ent !== 'string' || !ent.trim()) return false;
            const trimmed = ent.trim();
            return userNameSet.has(trimmed) || userNameSet.has(this.resolveNpcId(trimmed));
        });
        const contentMatch = Boolean(pName && String(fact.content || '').includes(pName));

        let knCount = knowersCount;
        if (knCount === null || knCount === undefined || !Number.isFinite(Number(knCount))) {
            knCount = 0;
            for (const [nid, edges] of this.knowledgeEdges) {
                if (nid === '__USER__' || userNameSet.has(nid)) continue;
                const e = edges?.get(fact.id);
                if (e && e.sourceType !== 'RUMOR_FALSE') {
                    knCount++;
                }
            }
        }

        if (knCount === 0 && Number.isFinite(fact.messageId) && fact.messageId >= 0) {
            if (!ev || !Array.isArray(ev.participants) || ev.participants.length === 0 || entityMatch || contentMatch) {
                return true;
            }
            return false;
        }
        return Boolean(entityMatch || contentMatch);
    }

    getEffectiveStatusSnapshot(options = {}) {
        const upToFloor = (
            options?.upToFloor !== undefined &&
            options?.upToFloor !== null &&
            Number.isFinite(Number(options.upToFloor))
        )
            ? Number(options.upToFloor)
            : Infinity;

        const sortedEvents = [];
        for (const ev of this.events.values()) {
            if (!ev || typeof ev !== 'object') continue;
            const isShujukuBaseline = Boolean(ev.shujukuBaseline);
            const isAcuAi = Boolean(ev.acuAiKey);
            const isBaibaiSeed = ev.baibaiImport?.seed === true;
            if (ev.worldbookSeed && !isShujukuBaseline && !isAcuAi && !isBaibaiSeed) continue;
            if (!isShujukuBaseline && !isAcuAi && !isBaibaiSeed && (!Number.isFinite(ev.messageId) || ev.messageId < 0 || ev.messageId > upToFloor)) continue;
            sortedEvents.push(ev);
        }
        const getEventTier = (ev) => {
            if (ev.shujukuBaseline === true) return 0;
            if (Boolean(ev.acuAiKey)) return 1;
            if (ev.baibaiImport?.seed === true) return 2;
            return 3;
        };
        sortedEvents.sort((a, b) => {
            const tierDiff = getEventTier(a) - getEventTier(b);
            if (tierDiff !== 0) return tierDiff;
            const msgDiff = (a.messageId ?? 0) - (b.messageId ?? 0);
            if (msgDiff !== 0) return msgDiff;
            const aBai = a.baibaiImport ? 0 : 1;
            const bBai = b.baibaiImport ? 0 : 1;
            return aBai - bBai;
        });

        const maxFloor = sortedEvents.length > 0 ? Math.max(0, sortedEvents[sortedEvents.length - 1].messageId) : 0;

        let location = '';
        let protagonistSceneLocation = '';
        let protagonistIsPresent = true;
        let latestEventStoryTime = '';
        for (const ev of sortedEvents) {
            if (typeof ev.location === 'string' && ev.location.trim()) {
                location = ev.location.trim();
                if (ev.protagonistPresent !== false && !ev.worldbookSeed && !ev.narratorBackground) {
                    protagonistSceneLocation = ev.location.trim();
                }
            }
            if (!ev.worldbookSeed && !ev.narratorBackground && !ev.shujukuBaseline && !ev.acuAiKey && ev.baibaiImport?.seed !== true) {
                protagonistIsPresent = ev.protagonistPresent !== false;
            }
            const normTs = normalizeStoryTime(ev.timestamp);
            if (normTs) {
                latestEventStoryTime = normTs;
            }
        }
        const storyTime = this.timeAnchor?.currentLabel || latestEventStoryTime || '';

        let rawPresentList = [];
        const extScene = Array.isArray(options?.sceneParticipation)
            ? options.sceneParticipation
            : (options?.sceneParticipation instanceof Set
                ? [...options.sceneParticipation]
                : (Array.isArray(options?.sceneParticipation?.present)
                    ? options.sceneParticipation.present
                    : null));
        if (extScene && extScene.length > 0) {
            rawPresentList = extScene;
        } else {
            let bestPresenceFloor = -Infinity;
            let bestPresenceSet = null;
            for (const [msgId, set] of this.messagePresence.entries()) {
                if (!Number.isFinite(msgId) || msgId < 0 || msgId > upToFloor) continue;
                if (set instanceof Set && msgId > bestPresenceFloor) {
                    bestPresenceFloor = msgId;
                    bestPresenceSet = set;
                }
            }
            if (bestPresenceSet) {
                rawPresentList = [...bestPresenceSet];
            } else {
                for (let i = sortedEvents.length - 1; i >= 0; i--) {
                    const pts = sortedEvents[i]?.participants;
                    if (Array.isArray(pts) && pts.length > 0) {
                        rawPresentList = pts;
                        break;
                    }
                }
            }
        }

        const presentNpcIds = [];
        const presentSet = new Set();
        const pNameInput = typeof options?.protagonistName === 'string' ? options.protagonistName.trim() : '';
        const userNamesRaw = [];
        if (pNameInput) {
            userNamesRaw.push(pNameInput);
        }
        const optionsUserNames = Array.isArray(options?.userNames)
            ? options.userNames
            : (options?.userNames instanceof Set
                ? [...options.userNames]
                : (typeof options?.userNames === 'string' && options.userNames.trim() ? [options.userNames.trim()] : []));
        for (const u of optionsUserNames) {
            if (typeof u === 'string' && u.trim() && !userNamesRaw.includes(u.trim())) {
                userNamesRaw.push(u.trim());
            }
        }
        const userIdSet = new Set(['__USER__']);
        for (const u of userNamesRaw) {
            if (typeof u === 'string' && u.trim()) {
                const trimmed = u.trim();
                userIdSet.add(trimmed);
                const resolved = this.resolveNpcId(trimmed);
                if (resolved) userIdSet.add(resolved);
            }
        }

        for (const rawName of rawPresentList) {
            if (typeof rawName !== 'string' || !rawName.trim()) continue;
            const resolved = this.resolveNpcId(rawName.trim());
            if (!resolved || this.isNpcArchived(resolved) || presentSet.has(resolved) || userIdSet.has(resolved)) continue;
            presentSet.add(resolved);
            presentNpcIds.push(resolved);
        }

        const statusByNpc = new Map();
        const fieldFloorByNpc = new Map();
        const lastSeenByNpc = new Map();
        const relationsMap = new Map();

        const ensureNpcState = (npcId) => {
            if (!statusByNpc.has(npcId)) {
                statusByNpc.set(npcId, { location: '', state: '', mood: '', outfit: '', goal: '', items: '', personality: '' });
            }
            if (!fieldFloorByNpc.has(npcId)) {
                fieldFloorByNpc.set(npcId, { location: -1, state: -1, mood: -1, outfit: -1, goal: -1, items: -1, personality: -1 });
            }
        };

        for (const ev of sortedEvents) {
            const floor = ev.messageId;
            const evFloor = ev.shujukuBaseline
                ? -0.5
                : (ev.acuAiKey ? -0.35 : (ev.baibaiImport?.seed === true ? -0.25 : floor));
            const shouldTrackLastSeen = !ev.shujukuBaseline && !ev.acuAiKey && ev.baibaiImport?.seed !== true;
            if (shouldTrackLastSeen && Array.isArray(ev.participants)) {
                for (const p of ev.participants) {
                    if (typeof p !== 'string' || !p.trim()) continue;
                    const pid = this.resolveNpcId(p.trim());
                    if (pid) {
                        lastSeenByNpc.set(pid, Math.max(lastSeenByNpc.get(pid) ?? -1, floor));
                    }
                }
            }
            if (shouldTrackLastSeen && Array.isArray(ev.earlierParticipants)) {
                for (const p of ev.earlierParticipants) {
                    if (typeof p !== 'string' || !p.trim()) continue;
                    const pid = this.resolveNpcId(p.trim());
                    if (pid) {
                        lastSeenByNpc.set(pid, Math.max(lastSeenByNpc.get(pid) ?? -1, floor));
                    }
                }
            }
            if (ev.statusDelta && typeof ev.statusDelta === 'object') {
                for (const [rawNpc, deltaFields] of Object.entries(ev.statusDelta)) {
                    if (!deltaFields || typeof deltaFields !== 'object') continue;
                    if (typeof rawNpc !== 'string' || !rawNpc.trim()) continue;
                    const npcId = this.resolveNpcId(rawNpc.trim());
                    if (!npcId) continue;
                    if (shouldTrackLastSeen) {
                        lastSeenByNpc.set(npcId, Math.max(lastSeenByNpc.get(npcId) ?? -1, floor));
                    }
                    ensureNpcState(npcId);
                    const st = statusByNpc.get(npcId);
                    const ff = fieldFloorByNpc.get(npcId);
                    for (const field of STATUS_FIELDS) {
                        if (Object.prototype.hasOwnProperty.call(deltaFields, field) && typeof deltaFields[field] === 'string') {
                            st[field] = deltaFields[field];
                            ff[field] = evFloor;
                        }
                    }
                }
            }
            if (Array.isArray(ev.relationDelta)) {
                for (const rel of ev.relationDelta) {
                    if (!rel || typeof rel !== 'object') continue;
                    const rawFrom = typeof rel.from === 'string' ? rel.from.trim() : '';
                    const rawTo = typeof rel.to === 'string' ? rel.to.trim() : '';
                    if (!rawFrom || !rawTo) continue;
                    const resolvedFrom = this.resolveNpcId(rawFrom);
                    const resolvedTo = this.resolveNpcId(rawTo);
                    const from = ((resolvedFrom && userIdSet.has(resolvedFrom)) || userIdSet.has(rawFrom)) ? '__USER__' : resolvedFrom;
                    const to = ((resolvedTo && userIdSet.has(resolvedTo)) || userIdSet.has(rawTo)) ? '__USER__' : resolvedTo;
                    if (!from || !to || from === to) continue;
                    const key = `${from}\u0000${to}`;
                    const label = typeof rel.label === 'string' ? rel.label.trim() : '';
                    if (label === '') {
                        relationsMap.delete(key);
                    } else {
                        relationsMap.set(key, { from, to, label, floor: evFloor });
                    }
                }
            }
        }

        for (const [msgId, set] of this.messagePresence.entries()) {
            if (!Number.isFinite(msgId) || msgId < 0 || msgId > upToFloor || !set) continue;
            for (const rawId of set) {
                if (typeof rawId !== 'string' || !rawId.trim()) continue;
                const pid = this.resolveNpcId(rawId.trim());
                if (pid) {
                    lastSeenByNpc.set(pid, Math.max(lastSeenByNpc.get(pid) ?? -1, msgId));
                }
            }
        }

        const overriddenByNpc = new Map();
        for (const [rawNpc, fieldMap] of this.statusOverrides.entries()) {
            if (!fieldMap || typeof fieldMap !== 'object') continue;
            if (typeof rawNpc !== 'string' || !rawNpc.trim()) continue;
            const npcId = this.resolveNpcId(rawNpc.trim());
            if (!npcId) continue;
            ensureNpcState(npcId);
            const st = statusByNpc.get(npcId);
            const ff = fieldFloorByNpc.get(npcId);
            for (const field of STATUS_FIELDS) {
                const ov = fieldMap[field];
                if (!ov || typeof ov !== 'object' || typeof ov.value !== 'string') continue;
                const ovFloor = Number.isFinite(Number(ov.floor)) ? Number(ov.floor) : 0;
                if (ovFloor > upToFloor) continue;
                const lastFieldFloor = ff[field] ?? -1;
                if (lastFieldFloor <= ovFloor) {
                    st[field] = ov.value;
                    if (!overriddenByNpc.has(npcId)) overriddenByNpc.set(npcId, new Set());
                    overriddenByNpc.get(npcId).add(field);
                }
            }
        }

        const bestRelOvByKey = new Map();
        for (const ov of this.relationOverrides.values()) {
            if (!ov || typeof ov !== 'object') continue;
            const normFrom = this._normalizeRelationEndpoint(ov.from);
            const normTo = this._normalizeRelationEndpoint(ov.to);
            const rawFromTrim = typeof ov.from === 'string' ? ov.from.trim() : '';
            const rawToTrim = typeof ov.to === 'string' ? ov.to.trim() : '';
            const from = ((normFrom && userIdSet.has(normFrom)) || (rawFromTrim && userIdSet.has(rawFromTrim))) ? '__USER__' : normFrom;
            const to = ((normTo && userIdSet.has(normTo)) || (rawToTrim && userIdSet.has(rawToTrim))) ? '__USER__' : normTo;
            if (!from || !to || from === to) continue;
            const ovFloor = Number.isFinite(Number(ov.floor)) ? Math.max(0, Math.floor(Number(ov.floor))) : 0;
            if (ovFloor > upToFloor) continue;
            const key = `${from}\u0000${to}`;
            const isUserEndpoint = (ov.from === '__USER__' || ov.to === '__USER__');
            const prev = bestRelOvByKey.get(key);
            if (!prev || ovFloor > prev.ovFloor || (ovFloor === prev.ovFloor && (isUserEndpoint || !prev.isUserEndpoint))) {
                bestRelOvByKey.set(key, { from, to, ov, ovFloor, isUserEndpoint });
            }
        }
        for (const [key, { from, to, ov, ovFloor }] of bestRelOvByKey.entries()) {
            const existing = relationsMap.get(key);
            const existingFloor = existing && Number.isFinite(Number(existing.floor)) ? Number(existing.floor) : -1;
            if (!existing || ovFloor >= existingFloor) {
                if (ov.deleted || !ov.label) {
                    relationsMap.delete(key);
                } else {
                    relationsMap.set(key, {
                        from,
                        to,
                        label: String(ov.label).trim().slice(0, 120),
                        floor: ovFloor,
                        overridden: true
                    });
                }
            }
        }

        const allActiveCoreFacts = [];
        if (options?.includeCoreFacts !== false) {
            for (const f of this.facts.values()) {
                if (!f || !f.isCore || f.isEpisode || f.consolidatedInto) continue;
                if (Number.isFinite(f.messageId) && f.messageId > upToFloor) continue;
                if (f.supersededBy) {
                    const supFact = this.facts.get(f.supersededBy);
                    if (!supFact || !Number.isFinite(supFact.messageId) || supFact.messageId <= upToFloor) {
                        continue;
                    }
                }
                allActiveCoreFacts.push(f);
            }
        }
        allActiveCoreFacts.sort((a, b) => ((b.messageId ?? 0) - (a.messageId ?? 0)) || ((b.orderIndex ?? 0) - (a.orderIndex ?? 0)));

        const coreFacts = allActiveCoreFacts.slice(0, 12).map(f => ({
            factId: f.id,
            shortId: f.shortId || f.id,
            content: f.content,
            storyTime: normalizeStoryTime(f.timestamp) || (typeof f.timestamp === 'string' ? f.timestamp.trim() : ''),
            messageId: f.messageId
        }));

        const allNpcIds = new Set([
            ...this.npcs.keys(),
            ...presentNpcIds,
            ...statusByNpc.keys(),
            ...overriddenByNpc.keys()
        ]);

        const presentOrderMap = new Map();
        presentNpcIds.forEach((id, idx) => presentOrderMap.set(id, idx));

        const npcs = [];
        for (const npcId of allNpcIds) {
            if (!npcId || npcId === '__USER__' || this.isNpcArchived(npcId) || userIdSet.has(npcId)) continue;
            const npcObj = this.npcs.get(npcId);
            if (npcObj?.name && userIdSet.has(npcObj.name)) continue;
            const st = statusByNpc.get(npcId) || { location: '', state: '', mood: '', outfit: '', goal: '' };
            const ovSet = overriddenByNpc.get(npcId);
            const overriddenFields = ovSet ? STATUS_FIELDS.filter(f => ovSet.has(f)) : [];
            const npcEdges = this.knowledgeEdges.get(npcId);

            const npcCoreFacts = [];
            for (const f of allActiveCoreFacts) {
                const edge = npcEdges?.get(f.id);
                const knownByEdge = Boolean(edge && (edge.learnedAtMsg ?? f.messageId ?? 0) <= upToFloor && edge.sourceType !== 'RUMOR_FALSE');
                const relatedByEntity = Array.isArray(f.entities) && f.entities.some(ent => this.resolveNpcId(ent) === npcId);
                if (knownByEdge || relatedByEntity) {
                    npcCoreFacts.push({
                        factId: f.id,
                        shortId: f.shortId || f.id,
                        content: f.content,
                        storyTime: normalizeStoryTime(f.timestamp) || (typeof f.timestamp === 'string' ? f.timestamp.trim() : '')
                    });
                    if (npcCoreFacts.length >= 3) break;
                }
            }

            npcs.push({
                id: npcId,
                name: npcObj?.name || npcId,
                aliases: Array.isArray(npcObj?.aliases) ? [...npcObj.aliases] : [],
                abilities: Array.isArray(npcObj?.abilities) ? [...npcObj.abilities] : [],
                isPresent: presentSet.has(npcId),
                archived: false,
                location: st.location || '',
                state: st.state || '',
                mood: st.mood || '',
                outfit: st.outfit || '',
                goal: st.goal || '',
                items: st.items || '',
                personality: st.personality || '',
                overriddenFields,
                coreFacts: npcCoreFacts,
                lastSeenFloor: lastSeenByNpc.has(npcId) ? lastSeenByNpc.get(npcId) : null
            });
        }

        npcs.sort((a, b) => {
            if (a.isPresent !== b.isPresent) return a.isPresent ? -1 : 1;
            if (a.isPresent && b.isPresent) {
                return (presentOrderMap.get(a.id) ?? 0) - (presentOrderMap.get(b.id) ?? 0);
            }
            const seenDiff = (b.lastSeenFloor ?? -1) - (a.lastSeenFloor ?? -1);
            if (seenDiff !== 0) return seenDiff;
            return a.id.localeCompare(b.id);
        });

        const relations = [];
        for (const rel of relationsMap.values()) {
            if ((rel.from !== '__USER__' && this.isNpcArchived(rel.from)) || (rel.to !== '__USER__' && this.isNpcArchived(rel.to))) continue;
            relations.push(rel);
        }

        let protagonist = null;
        let hasRealUserRecord = false;
        for (const uid of userIdSet) {
            if (statusByNpc.has(uid) || overriddenByNpc.has(uid) || this.npcs.has(uid)) {
                hasRealUserRecord = true;
                break;
            }
        }

        if (pNameInput || hasRealUserRecord) {
            let matchedProtagonistId = '';
            if (pNameInput) {
                matchedProtagonistId = this.resolveNpcId(pNameInput) || pNameInput;
            } else {
                for (const uid of userIdSet) {
                    if (statusByNpc.has(uid) || overriddenByNpc.has(uid) || this.npcs.has(uid)) {
                        matchedProtagonistId = uid;
                        break;
                    }
                }
            }
            if (!matchedProtagonistId) {
                matchedProtagonistId = [...userIdSet][0] || '__USER__';
            }
            const pName = pNameInput || (matchedProtagonistId !== '__USER__' ? matchedProtagonistId : '主角');

            const st = { location: '', state: '', mood: '', outfit: '', goal: '', items: '', personality: '' };
            const overriddenFieldsSet = new Set();

            for (const field of STATUS_FIELDS) {
                let maxFloor = -2;
                let bestValue = '';
                let bestIsOverride = false;
                let bestIsMatched = false;

                for (const uid of userIdSet) {
                    const isMatched = (uid === matchedProtagonistId || uid === this.resolveNpcId(matchedProtagonistId));
                    let candFloor = -1;
                    let candValue = '';
                    let candIsOverride = false;
                    let hasCand = false;

                    const s = statusByNpc.get(uid);
                    const ff = fieldFloorByNpc.get(uid);
                    const deltaFloor = (ff && ff[field] !== undefined) ? ff[field] : -1;

                    let ovFloor = -1;
                    let ovValue = '';
                    let hasOv = false;
                    const ovMap = this.statusOverrides.get(uid);
                    if (ovMap && ovMap[field] && typeof ovMap[field] === 'object' && typeof ovMap[field].value === 'string') {
                        const f = Number.isFinite(Number(ovMap[field].floor)) ? Number(ovMap[field].floor) : 0;
                        if (f <= upToFloor) {
                            hasOv = true;
                            ovFloor = f;
                            ovValue = ovMap[field].value;
                        }
                    }

                    if (hasOv && ovFloor >= deltaFloor) {
                        hasCand = true;
                        candFloor = ovFloor;
                        candValue = ovValue;
                        candIsOverride = true;
                    } else if (deltaFloor > -1 && s && s[field] !== undefined) {
                        hasCand = true;
                        candFloor = deltaFloor;
                        candValue = s[field];
                        candIsOverride = false;
                    }

                    if (hasCand) {
                        if (candFloor > maxFloor) {
                            maxFloor = candFloor;
                            bestValue = candValue;
                            bestIsOverride = candIsOverride;
                            bestIsMatched = isMatched;
                        } else if (candFloor === maxFloor) {
                            if (candIsOverride && !bestIsOverride) {
                                maxFloor = candFloor;
                                bestValue = candValue;
                                bestIsOverride = true;
                                bestIsMatched = isMatched;
                            } else if (candIsOverride === bestIsOverride && ((isMatched && !bestIsMatched) || (!bestIsMatched && uid === '__USER__'))) {
                                maxFloor = candFloor;
                                bestValue = candValue;
                                bestIsOverride = candIsOverride;
                                bestIsMatched = isMatched || uid === '__USER__';
                            }
                        }
                    }
                }

                if (maxFloor > -1) {
                    st[field] = bestValue;
                    if (bestIsOverride) {
                        overriddenFieldsSet.add(field);
                    }
                }
            }

            const overriddenFields = STATUS_FIELDS.filter(f => overriddenFieldsSet.has(f));

            let locationInherited = false;
            let finalLocation = st.location || '';
            if (!finalLocation) {
                finalLocation = protagonistSceneLocation;
                locationInherited = Boolean(protagonistSceneLocation);
            }

            const hasStatusData = Boolean(
                (st.location && !locationInherited) || st.state || st.mood || st.outfit || st.goal || st.items || st.personality || overriddenFields.length > 0
            );

            let relationCount = 0;
            for (const rel of relationsMap.values()) {
                if (userIdSet.has(rel.from) || userIdSet.has(rel.to)) {
                    relationCount++;
                }
            }

            const userDirectFactIds = new Set();
            for (const uid of userIdSet) {
                const uEdges = this.knowledgeEdges.get(uid);
                if (!uEdges) continue;
                for (const [fid, e] of uEdges) {
                    const factObj = this.facts.get(fid);
                    if (e && (e.learnedAtMsg ?? factObj?.messageId ?? 0) <= upToFloor && e.sourceType !== 'RUMOR_FALSE') {
                        userDirectFactIds.add(fid);
                    }
                }
            }

            const protagonistCoreFacts = [];
            for (const f of allActiveCoreFacts) {
                let nonUserKnowerCount = 0;
                for (const [nid, edges] of this.knowledgeEdges) {
                    if (userIdSet.has(nid)) continue;
                    const e = edges.get(f.id);
                    if (e && (e.learnedAtMsg ?? f.messageId ?? 0) <= upToFloor && e.sourceType !== 'RUMOR_FALSE') {
                        nonUserKnowerCount++;
                    }
                }

                if (this.isFactKnownByProtagonist(f, {
                    userNames: userIdSet,
                    protagonistName: pName,
                    userDirectFactIds,
                    knowersCount: nonUserKnowerCount
                })) {
                    protagonistCoreFacts.push({
                        factId: f.id,
                        shortId: f.shortId || f.id,
                        content: f.content,
                        storyTime: normalizeStoryTime(f.timestamp) || (typeof f.timestamp === 'string' ? f.timestamp.trim() : '')
                    });
                    if (protagonistCoreFacts.length >= 3) break;
                }
            }

            protagonist = {
                id: matchedProtagonistId,
                name: pName,
                isProtagonist: true,
                isPresent: protagonistIsPresent,
                location: finalLocation,
                locationInherited: locationInherited && !overriddenFields.includes('location'),
                state: st.state || '',
                mood: st.mood || '',
                outfit: st.outfit || '',
                goal: st.goal || '',
                items: st.items || '',
                personality: st.personality || '',
                overriddenFields,
                coreFacts: protagonistCoreFacts,
                hasStatusData,
                relationCount
            };
        }

        return {
            storyTime,
            location,
            maxFloor,
            presentNpcIds,
            npcs,
            relations,
            coreFacts,
            protagonist
        };
    }

    applyGrants(grants) {
        let pending = grants;
        while (pending.length) {
            const unresolved = pending.filter(grant => !this.grantKnowledge(grant));
            if (unresolved.length === pending.length) break;
            pending = unresolved;
        }
        return pending;
    }

    /**
     * 授予某个 NPC 对某条原子事实的认知边（含 ACTOR 豁免、防穿透拆层门控与单调边优先级）
     */
    grantKnowledge({
        npcId,
        factId,
        sourceType = 'WITNESS',
        sourceNpc = null,
        learnedAtMsg,
        confidence = 1.0,
        distortedContent = null,
        noticedCue = '',
        basisFactIds = [],
        conflictRumor = null,
        remote = false
    }) {
        const resolvedNpc = this.resolveNpcId(npcId);
        const resolvedSourceNpc = sourceNpc ? this.resolveNpcId(sourceNpc) : null;
        const fact = this.resolveFactRef(factId);
        const resolvedFactId = fact?.id;
        learnedAtMsg ??= fact?.messageId;

        if (!fact || !resolvedNpc || !Number.isFinite(learnedAtMsg) || fact.messageId > learnedAtMsg) return false;
        if (this.archivedNpcs.has(resolvedNpc)) return false;
        this.ensureNpc(resolvedNpc);

        const required = fact.requiresAbilities || [];
        const needsCue = Boolean(fact.subtle) || required.length > 0;
        const needsPresenceOrSource = needsCue || Boolean(fact.isSecret);
        const ev = this.events.get(fact.eventId);
        const isBackfill = Boolean(ev?.backfill);
        const resolvedBasisIds = Array.isArray(basisFactIds)
            ? basisFactIds.map(id => this.resolveFactRef(id)?.id ?? id)
            : [];

        if (sourceType === 'WORLD_BOOK') {
            if (learnedAtMsg !== -1 || !ev?.worldbookSeed?.knowers?.includes(resolvedNpc)) return false;
        } else if (sourceType === 'ACTOR') {
            if (!isBackfill) {
                if (learnedAtMsg !== fact.messageId) return false;
                if (!ev?.participants?.includes(resolvedNpc)) {
                    const inEarlierParticipants = Array.isArray(ev?.earlierParticipants) && ev.earlierParticipants.includes(resolvedNpc);

                    const npcEntry = this.npcs.get(resolvedNpc);
                    const surfaceForms = [
                        resolvedNpc,
                        npcEntry?.name,
                        ...(Array.isArray(npcEntry?.aliases) ? npcEntry.aliases : [])
                    ].filter(v => typeof v === 'string' && v.trim()).map(v => v.trim().toLowerCase());
                    const entityHit = Array.isArray(fact.entities) && fact.entities.some(e => {
                        if (typeof e !== 'string') return false;
                        const lower = e.trim().toLowerCase();
                        return this.resolveNpcId(e) === resolvedNpc || surfaceForms.includes(lower);
                    });
                    const contentLower = typeof fact.content === 'string' ? fact.content.toLowerCase() : '';
                    const contentHit = surfaceForms.some(form => contentLower.includes(form));
                    const REMOTE_COMM_RE = /电话|致电|通话|来电|接听|拨打|拨通|挂断|听筒|那头|语音|短讯|短信|私信|微信|消息|发信|发函|邮件|传音|连线|视频通话/;
                    const isRemoteComm = remote === true || REMOTE_COMM_RE.test(fact.content || '') || REMOTE_COMM_RE.test(ev?.summary || '');

                    let isMultiSceneActor = false;
                    if (!fact.isSecret &&
                        !fact.inferenceTarget &&
                        (!Array.isArray(fact.requiresAbilities) || fact.requiresAbilities.length === 0) &&
                        (entityHit && contentHit)) {

                        const inUserMsgPresent = Array.isArray(ev?.userMsgPresent) && ev.userMsgPresent.includes(resolvedNpc);
                        const inStatusDelta = Boolean(ev?.statusDelta && typeof ev.statusDelta === 'object' && Object.keys(ev.statusDelta).some(k => this.resolveNpcId(k) === resolvedNpc));
                        const inRelationDelta = Array.isArray(ev?.relationDelta) && ev.relationDelta.some(r => r && this.resolveNpcId(r.from) === resolvedNpc);

                        const evFacts = Array.from(this.facts.values()).filter(f => f.eventId === ev?.id);
                        const hasMultiFacts = evFacts.length >= 2;
                        const DEFAULT_USER_IDS = new Set(['user', 'User', '玩家', '你', '__USER__', '__user__']);
                        const hasCoPresentOther = Array.isArray(fact.entities) && fact.entities.some(e => {
                            if (typeof e !== 'string' || !e.trim()) return false;
                            const otherId = this.resolveNpcId(e.trim());
                            if (!otherId || otherId === resolvedNpc) return false;
                            if (DEFAULT_USER_IDS.has(otherId) || DEFAULT_USER_IDS.has(e.trim())) return false;
                            if (Array.isArray(ev?.participants) && (ev.participants.includes(otherId) || ev.participants.includes(e.trim()))) return false;
                            return (Array.isArray(ev?.userMsgPresent) && ev.userMsgPresent.includes(otherId)) ||
                                (ev?.statusDelta && typeof ev.statusDelta === 'object' && Object.keys(ev.statusDelta).some(k => this.resolveNpcId(k) === otherId)) ||
                                (Array.isArray(ev?.relationDelta) && ev.relationDelta.some(r => r && this.resolveNpcId(r.from) === otherId)) ||
                                (Array.isArray(ev?.earlierParticipants) && ev.earlierParticipants.includes(otherId));
                        });
                        const multiFactEvidence = hasMultiFacts && hasCoPresentOther;

                        if (inUserMsgPresent || inStatusDelta || inRelationDelta || multiFactEvidence) {
                            isMultiSceneActor = true;
                        }
                    }

                    if (!inEarlierParticipants && !((entityHit || contentHit) && isRemoteComm) && !isMultiSceneActor) return false;
                }
            }
            if (fact.inferenceTarget && !required.every(a => this.npcs.get(resolvedNpc).abilities?.includes(a))) {
                return false;
            }
        } else if (sourceType === 'WITNESS') {
            if (!required.every(a => this.npcs.get(resolvedNpc).abilities?.includes(a))) return false;
            if (needsPresenceOrSource && !isBackfill) {
                if (learnedAtMsg === fact.messageId) {
                    const isPresentInTurn = ev?.participants?.includes(resolvedNpc) || (Array.isArray(ev?.earlierParticipants) && ev.earlierParticipants.includes(resolvedNpc));
                    if (!isPresentInTurn) return false;
                } else {
                    const floorEv = Array.from(this.events.values()).find(
                        e => e.messageId === learnedAtMsg && e.participants?.includes(resolvedNpc)
                    );
                    if (!floorEv || typeof noticedCue !== 'string' || !noticedCue.trim()) return false;
                }
            }
            if (needsCue && (typeof noticedCue !== 'string' || !noticedCue.trim())) return false;
        } else if (sourceType === 'HEARSAY' || sourceType === 'RUMOR_FALSE') {
            if (needsPresenceOrSource) {
                if (!resolvedSourceNpc || resolvedSourceNpc === resolvedNpc) return false;
                const srcEdge = this.knowledgeEdges.get(resolvedSourceNpc)?.get(resolvedFactId);
                const srcHasFact = srcEdge && (srcEdge.learnedAtMsg ?? fact.messageId) <= learnedAtMsg;
                if (!srcHasFact) {
                    if (sourceType === 'RUMOR_FALSE') {
                        let hasOriginalHolder = false;
                        for (const edges of this.knowledgeEdges.values()) {
                            const e = edges.get(resolvedFactId);
                            if (e && ['ACTOR', 'WITNESS', 'WORLD_BOOK', 'INFERRED'].includes(e.sourceType)) {
                                hasOriginalHolder = true;
                                break;
                            }
                        }
                        const srcPresent = this.messagePresence.get(learnedAtMsg)?.has(resolvedSourceNpc) ||
                            Array.from(this.events.values()).some(
                                e => e.messageId === learnedAtMsg && e.participants?.includes(resolvedSourceNpc)
                            );
                        if (hasOriginalHolder || !srcPresent) return false;
                    } else {
                        return false;
                    }
                }
            }
        } else if (sourceType === 'INFERRED') {
            if (!required.every(a => this.npcs.get(resolvedNpc).abilities?.includes(a))) return false;
            const known = this.knowledgeEdges.get(resolvedNpc);
            if (!resolvedBasisIds.length ||
                !resolvedBasisIds.every(id => id !== resolvedFactId && known.get(id)?.learnedAtMsg <= learnedAtMsg)) {
                return false;
            }
            fact.inferenceTarget = true;
        } else {
            return false;
        }

        const npcEdges = this.knowledgeEdges.get(resolvedNpc);
        const existing = npcEdges.get(resolvedFactId);
        const newPriority = EDGE_PRIORITY[sourceType] || 0;
        const oldPriority = existing ? (EDGE_PRIORITY[existing.sourceType] || 0) : 0;

        if (existing) {
            if (oldPriority >= 4 && (sourceType === 'RUMOR_FALSE' || (sourceType === 'HEARSAY' && distortedContent))) {
                existing.conflictRumor = {
                    sourceType,
                    sourceNpc: resolvedSourceNpc,
                    learnedAtMsg,
                    distortedContent: distortedContent || ''
                };
                return true;
            }
            if (newPriority < oldPriority) {
                return true;
            }
        }

        const keepDistortedVec = existing && existing.distortedContent === distortedContent && existing.distortedEmbedding;
        npcEdges.set(resolvedFactId, {
            factId: resolvedFactId,
            sourceType,
            sourceNpc: resolvedSourceNpc,
            learnedAtMsg,
            confidence,
            distortedContent,
            ...(keepDistortedVec ? {
                distortedEmbedding: existing.distortedEmbedding,
                distortedEmbeddingSpace: existing.distortedEmbeddingSpace
            } : {}),
            ...(conflictRumor && { conflictRumor }),
            ...(sourceType === 'INFERRED' && { basisFactIds: [...resolvedBasisIds] }),
            ...(noticedCue && { noticedCue })
        });
        return true;
    }

    /**
     * 角色间信息传递：NPC A 将某条自己已知的事实（或局部/失真版本）告知 NPC B
     */
    propagateFact({
        fromNpcId,
        toNpcId,
        factId,
        learnedAtMsg,
        confidence = 0.8,
        partialOrDistortedText = null,
        isFalseRumor = false,
        requireCoPresence = false,
        currentMsgId = null,
        remote = false
    }) {
        const from = this.resolveNpcId(fromNpcId);
        const to = this.resolveNpcId(toNpcId);
        const fact = this.resolveFactRef(factId);
        const resolvedFactId = fact?.id ?? factId;

        if (this.archivedNpcs.has(to)) return false;

        const senderEdges = this.knowledgeEdges.get(from);
        if (!senderEdges || !senderEdges.has(resolvedFactId)) {
            throw new Error(`违规传递：角色 [${from}] 自身并不知道事实 [${resolvedFactId}]，无法向 [${to}] 传递`);
        }

        if (requireCoPresence && !remote) {
            const msgId = currentMsgId ?? learnedAtMsg;
            const present = this.messagePresence.get(msgId);
            if (!present || !present.has(from) || !present.has(to)) {
                return false;
            }
        }

        return this.grantKnowledge({
            npcId: to,
            factId: resolvedFactId,
            sourceType: isFalseRumor ? 'RUMOR_FALSE' : 'HEARSAY',
            sourceNpc: from,
            learnedAtMsg: learnedAtMsg ?? senderEdges.get(resolvedFactId).learnedAtMsg,
            confidence,
            distortedContent: partialOrDistortedText || senderEdges.get(resolvedFactId).distortedContent
        });
    }

    tell({
        fromNpcId,
        fromNpc,
        toNpcId,
        toNpc,
        factId,
        learnedAtMsg,
        confidence = 0.8,
        partialOrDistortedText = null,
        distortedContent = null,
        isFalseRumor = false,
        requireCoPresence = false,
        currentMsgId = null,
        remote = false
    }) {
        return this.propagateFact({
            fromNpcId: fromNpcId ?? fromNpc,
            toNpcId: toNpcId ?? toNpc,
            factId,
            learnedAtMsg,
            confidence,
            partialOrDistortedText: partialOrDistortedText ?? distortedContent,
            isFalseRumor,
            requireCoPresence,
            currentMsgId,
            remote
        });
    }

    async ensureDistortedEmbeddings() {
        const embedderActive = Boolean(this.embedder && this.embedder.enabled !== false);
        const space = this.embedder?.spaceId;
        if (!embedderActive || !space) return 0;

        const targets = [];
        for (const npcEdges of this.knowledgeEdges.values()) {
            for (const edge of npcEdges.values()) {
                if (edge.distortedContent && (!edge.distortedEmbedding || edge.distortedEmbeddingSpace !== space)) {
                    targets.push(edge);
                }
            }
        }
        if (!targets.length) return 0;

        const texts = targets.map(e => e.distortedContent);
        let vectors = [];
        if (typeof this.embedder.embedTexts === 'function') {
            vectors = (await this.embedder.embedTexts(texts)) || [];
        } else if (typeof this.embedder.embedText === 'function') {
            for (const t of texts) {
                vectors.push(await this.embedder.embedText(t));
            }
        }

        let updated = 0;
        for (let i = 0; i < targets.length; i++) {
            if (vectors[i]) {
                targets[i].distortedEmbedding = new Float32Array(vectors[i]);
                targets[i].distortedEmbeddingSpace = space;
                updated++;
            }
        }
        return updated;
    }

    /**
     * 核心：受角色知情边界严格限制的混合 GraphRAG 检索（含 2-Hop 与失真边向量）
     */
    async retrieveContextForNpc({ npcId, queryText = '', querySpec = null, currentMsgId, topK = 8, visibleFullFloors = null }) {
        const resolvedNpc = this.resolveNpcId(npcId);
        if (!resolvedNpc) {
            return { activeFacts: [], historicalFacts: [] };
        }
        if (this.archivedNpcs.has(resolvedNpc)) {
            return { activeFacts: [], historicalFacts: [] };
        }
        const npcEdges = this.knowledgeEdges.get(resolvedNpc);
        if (!npcEdges || npcEdges.size === 0) {
            return { activeFacts: [], historicalFacts: [] };
        }

        const visible = new Map();
        const byTerm = new Map();
        const effectiveUserQuery = (typeof querySpec?.userQuery === 'string' && querySpec.userQuery.trim())
            ? querySpec.userQuery.trim()
            : '';
        const effectiveContextQuery = (typeof querySpec?.contextQuery === 'string' && querySpec.contextQuery.trim())
            ? querySpec.contextQuery.trim()
            : '';
        const hasStructuredQuery = Boolean(querySpec && (effectiveUserQuery || effectiveContextQuery));
        const effectiveQueryText = hasStructuredQuery
            ? [effectiveUserQuery, effectiveContextQuery].filter(Boolean).join('\n')
            : (typeof queryText === 'string' ? queryText : '');
        const query = effectiveQueryText.toLowerCase();
        const userQueryLower = effectiveUserQuery.toLowerCase();

        // 仅收集当前角色可见词典，防止未获知实体的词频/分词影响已知子图排序
        const visibleDictTerms = [];
        const npcNameBlacklist = new Set();
        for (const npc of this.npcs.values()) {
            if (npc.id) {
                visibleDictTerms.push(npc.id);
                npcNameBlacklist.add(npc.id.trim().toLowerCase());
            }
            if (npc.name) {
                visibleDictTerms.push(npc.name);
                npcNameBlacklist.add(npc.name.trim().toLowerCase());
            }
            if (Array.isArray(npc.aliases)) {
                visibleDictTerms.push(...npc.aliases);
                for (const al of npc.aliases) {
                    if (typeof al === 'string' && al.trim()) npcNameBlacklist.add(al.trim().toLowerCase());
                }
            }
        }
        for (const [factId, edge] of npcEdges) {
            const fact = this.facts.get(factId);
            if (!fact || (edge.learnedAtMsg ?? fact.messageId) > (currentMsgId ?? Infinity)) continue;
            if (!edge.distortedContent) {
                if (Array.isArray(fact.entities)) visibleDictTerms.push(...fact.entities);
                if (Array.isArray(fact.keywords)) visibleDictTerms.push(...fact.keywords);
            }
        }

        const isShortDigitNoise = (term) => /^\d{1,2}$/.test(term);
        const queryTermWeights = new Map();
        const addQueryTerms = (text, baseWeight) => {
            if (!text) return;
            for (const term of words(text, visibleDictTerms)) {
                if (isShortDigitNoise(term)) continue;
                const w = baseWeight * (term.length === 1 ? 0.2 : 1.0);
                queryTermWeights.set(term, Math.max(queryTermWeights.get(term) || 0, w));
            }
        };
        if (hasStructuredQuery) {
            addQueryTerms(effectiveUserQuery, 2.5);
            addQueryTerms(effectiveContextQuery, 0.55);
        } else {
            addQueryTerms(effectiveQueryText, 1.0);
        }
        const queryTerms = new Set(queryTermWeights.keys());

        const COMPOUND_TAIL_STOPWORDS = new Set([
            '助理', '经理', '人员', '时候', '地方', '东西', '事情', '问题',
            '方面', '情况', '房间', '走廊', '大厅', '中心', '系统', '部门',
            '公司', '手机', '终端'
        ]);
        const extractCompoundTail = (label) => {
            if (typeof label !== 'string') return null;
            const trimmed = label.trim();
            if (trimmed.length < 4) return null;
            const resolvedEnt = this.resolveNpcId(trimmed);
            if (this.npcs.has(trimmed) || this.npcs.has(resolvedEnt)) return null;
            let lastSeg = null;
            for (const part of wordSegmenter.segment(trimmed.toLowerCase())) {
                if (!part.isWordLike) continue;
                if (part.segment.length >= 2) lastSeg = part.segment;
            }
            if (!lastSeg || lastSeg === trimmed.toLowerCase()) return null;
            if (COMPOUND_TAIL_STOPWORDS.has(lastSeg) || isShortDigitNoise(lastSeg)) return null;
            return lastSeg;
        };

        for (const [factId, edge] of npcEdges) {
            const fact = this.facts.get(factId);
            if (!fact || (edge.learnedAtMsg ?? fact.messageId) > (currentMsgId ?? Infinity)) continue;
            const text = edge.distortedContent || fact.content;
            const cacheHolder = edge.distortedContent ? edge : fact;
            let terms;
            if (cacheHolder._termsCache && cacheHolder._termsCache.key === text) {
                terms = new Set(cacheHolder._termsCache.terms);
            } else {
                terms = words(text, visibleDictTerms);
                cacheHolder._termsCache = { key: text, terms: new Set(terms) };
            }

            if (edge.conflictRumor?.distortedContent) {
                for (const ct of words(edge.conflictRumor.distortedContent, visibleDictTerms)) {
                    terms.add(ct);
                }
            }

            const entities = [];
            const compoundTails = new Set();
            const nonLiteralKeywords = new Set();
            if (!edge.distortedContent) {
                const literal = text.toLowerCase();
                const namedEntities = new Set(fact.entities || []);
                for (const label of new Set([...namedEntities, ...(fact.keywords || [])])) {
                    if (typeof label !== 'string') continue;
                    const term = label.trim().toLowerCase();
                    if (!term || isShortDigitNoise(term)) continue;
                    const npcEntry = this.npcs.get(label);
                    const surfaceForms = npcEntry
                        ? [npcEntry.id, npcEntry.name, ...(Array.isArray(npcEntry.aliases) ? npcEntry.aliases : [])]
                            .filter(v => typeof v === 'string' && v.trim())
                            .map(v => v.trim().toLowerCase())
                        : [term];
                    const isNamedEntity = namedEntities.has(label);
                    const isLiteralHit = surfaceForms.some(form => literal.includes(form));
                    terms.add(term);
                    if (!isLiteralHit && !isNamedEntity) {
                        nonLiteralKeywords.add(term);
                    }
                    if (surfaceForms.some(form => query.includes(form))) {
                        const baseW = hasStructuredQuery
                            ? (surfaceForms.some(form => userQueryLower.includes(form)) ? 2.5 : 0.55)
                            : 1.0;
                        const w = baseW * (term.length === 1 ? 0.2 : 1.0);
                        queryTermWeights.set(term, Math.max(queryTermWeights.get(term) || 0, w));
                        queryTerms.add(term);
                    }
                    if (isNamedEntity) {
                        entities.push(label);
                        const tail = extractCompoundTail(label);
                        if (tail) {
                            terms.add(tail);
                            compoundTails.add(tail);
                        }
                    }
                }
            }
            visible.set(factId, { fact, edge, text, terms, entities, compoundTails, nonLiteralKeywords });
            for (const term of terms) {
                if (isShortDigitNoise(term)) continue;
                if (!byTerm.has(term)) byTerm.set(term, []);
                byTerm.get(term).push(factId);
            }
        }

        const space = this.embedder?.spaceId;
        const canRankByVector = space && Array.from(visible.values()).some(({ fact, edge }) =>
            edge.distortedContent
                ? (edge.distortedEmbedding && edge.distortedEmbeddingSpace === space)
                : (fact.embedding && fact.embeddingSpace === space)
        );
        const queryVec = canRankByVector ? await this.embedder.embedText(effectiveQueryText) : null;
        const candidateMap = new Map();
        const foldedCandidates = [];

        const isFactSupersededInMind = (targetFact) => {
            let curr = targetFact;
            const visited = new Set([targetFact.id]);
            while (curr && curr.supersededBy && !visited.has(curr.supersededBy)) {
                visited.add(curr.supersededBy);
                const nextVisible = visible.get(curr.supersededBy);
                if (nextVisible && nextVisible.edge.sourceType !== 'RUMOR_FALSE') {
                    return true;
                }
                curr = this.facts.get(curr.supersededBy);
            }
            return false;
        };

        let effectiveQueryWeightSum = 0;
        for (const w of queryTermWeights.values()) effectiveQueryWeightSum += w;
        const K = Math.max(1.2, Math.min(8, effectiveQueryWeightSum * 0.22));

        const timeQueryText = effectiveUserQuery || (typeof queryText === 'string' ? queryText : '');
        const currentStoryTime = this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '';
        const currentFloor = Number.isInteger(this.timeAnchor?.currentFloor) ? this.timeAnchor.currentFloor : null;
        const asksYesterday = /昨天|昨日|昨晚|昨夜|前一晚|昨天晚上/.test(timeQueryText);
        const asksNight = /晚|夜/.test(timeQueryText);
        const asksDayBeforeYesterday = /前天|前晚|前日/.test(timeQueryText);
        const asksToday = /今天|今早|今晚|刚才|刚刚/.test(timeQueryText);

        const seedScoreMap = new Map();
        const rarity = term => Math.log((1 + visible.size) / (byTerm.get(term)?.length || 1));
        for (const [factId, { fact, edge, text, terms, entities, nonLiteralKeywords }] of visible) {
            const isSupersededInNpcMind = isFactSupersededInMind(fact);

            let overlap = 0;
            for (const term of terms) {
                const qw = queryTermWeights.get(term);
                if (!qw) continue;
                const kwMult = nonLiteralKeywords.has(term) ? 0.75 : 1.0;
                overlap += rarity(term) * qw * kwMult;
            }
            const lexicalScore = overlap / (K + overlap);

            let similarity = lexicalScore;
            let vecScore = 0;
            if (queryVec) {
                if (edge.distortedContent && edge.distortedEmbeddingSpace === space && edge.distortedEmbedding?.length === queryVec.length) {
                    similarity = this.embedder.cosineSimilarity(queryVec, edge.distortedEmbedding);
                    vecScore = similarity;
                } else if (!edge.distortedContent && fact.embeddingSpace === space && fact.embedding?.length === queryVec.length) {
                    similarity = this.embedder.cosineSimilarity(queryVec, fact.embedding);
                    vecScore = similarity;
                }
            }
            seedScoreMap.set(factId, { lexicalScore, vecScore });

            const age = Math.max(0, (currentMsgId ?? 0) - (edge.learnedAtMsg || 0));
            const recencyScore = 1 / (1 + 0.004 * age);

            let timeBoost = 0;
            if (currentStoryTime && fact.timestamp && !edge.distortedContent && (asksYesterday || asksDayBeforeYesterday || asksToday)) {
                const rel = formatRelativeTimeOffset(fact.timestamp, currentStoryTime, {
                    factFloor: fact.messageId,
                    currentFloor
                });
                if (asksYesterday && rel === '昨天') {
                    timeBoost += 0.22;
                    if (asksNight) {
                        const parsed = parseStoryDayKey(fact.timestamp);
                        if (parsed?.periodRank != null && (parsed.periodRank >= 1080 || parsed.periodRank <= 240)) {
                            timeBoost += 0.12;
                        }
                    }
                } else if (asksDayBeforeYesterday && rel === '前天') {
                    timeBoost += 0.25;
                } else if (asksToday && rel.startsWith('今天')) {
                    timeBoost += 0.15;
                }
            }

            const statusMultiplier = isSupersededInNpcMind ? 0.35 : 1.0;
            const finalScore = (
                0.55 * similarity +
                0.30 * lexicalScore +
                0.15 * recencyScore +
                timeBoost
            ) * statusMultiplier;

            const isStandingConvention = this.isStandingAddressOrVowFact(fact, text);
            const candObj = {
                factId,
                shortId: fact.shortId || factId,
                messageId: fact.messageId,
                orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                effectiveText: text,
                entities,
                timestamp: edge.distortedContent ? `第${edge.learnedAtMsg}楼获知` : fact.timestamp,
                learnedAtMsg: edge.learnedAtMsg,
                sourceType: edge.sourceType,
                sourceNpc: edge.sourceNpc,
                confidence: edge.confidence,
                ...(edge.conflictRumor && { conflictRumor: edge.conflictRumor }),
                isCore: Boolean(fact.isCore),
                isStandingConvention,
                isSecret: Boolean(fact.isSecret),
                isEpisode: Boolean(fact.isEpisode),
                ...(Array.isArray(fact.floorRange) && { floorRange: fact.floorRange }),
                isSupersededInNpcMind,
                globallyOutdatedButNpcUnaware: Boolean(fact.supersededBy && !isSupersededInNpcMind),
                isHopExpanded: false,
                viaEntity: null,
                score: finalScore
            };

            const parentEntry = fact.consolidatedInto ? visible.get(fact.consolidatedInto) : null;
            if (parentEntry && !isSupersededInNpcMind && !isFactSupersededInMind(parentEntry.fact)) {
                foldedCandidates.push({
                    ...candObj,
                    fact,
                    edge,
                    terms,
                    text,
                    nonLiteralKeywords,
                    similarity,
                    parentEpisodeId: fact.consolidatedInto
                });
            } else {
                candidateMap.set(factId, candObj);
            }
        }

        const nonSuperseded = Array.from(candidateMap.values())
            .filter(c => !c.isSupersededInNpcMind)
            .sort((a, b) => b.score - a.score);
        const hasVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
        const nonVisibleCandidates = hasVisibleFilter
            ? nonSuperseded.filter(c => !visibleFullFloors.has(c.messageId))
            : nonSuperseded;
        const visibleCandidates = hasVisibleFilter
            ? nonSuperseded.filter(c => visibleFullFloors.has(c.messageId))
            : [];
        const visibleBridgeSeeds = visibleCandidates.slice(0, 3);
        const baseCorePool = hasVisibleFilter ? nonVisibleCandidates : nonSuperseded;
        const standingFacts = baseCorePool
            .filter(c => c.isStandingConvention)
            .slice()
            .sort((a, b) => (b.messageId - a.messageId) || ((b.orderIndex ?? 0) - (a.orderIndex ?? 0)) || (b.score - a.score))
            .slice(0, 4)
            .map(c => ({ ...c, isCore: true, isStandingConvention: true }));
        const regularCoreFacts = baseCorePool
            .filter(c => c.isCore && !c.isStandingConvention)
            .slice()
            .sort((a, b) => (b.messageId - a.messageId) || ((b.orderIndex ?? 0) - (a.orderIndex ?? 0)) || (b.score - a.score))
            .slice(0, 6);
        const coreFacts = [...standingFacts, ...regularCoreFacts];

        let latestHiddenFloor = -Infinity;
        if (hasVisibleFilter) {
            for (const c of nonVisibleCandidates) {
                if (Number.isFinite(c.messageId) && c.messageId > latestHiddenFloor) {
                    latestHiddenFloor = c.messageId;
                }
            }
        }
        const sortedSeeds = nonVisibleCandidates.slice(0, topK);
        const spineQuota = (hasVisibleFilter && latestHiddenFloor >= 20 && nonVisibleCandidates.length > topK)
            ? Math.min(2, Math.floor(topK / 3))
            : 0;
        if (spineQuota > 0) {
            const spineWindowMin = latestHiddenFloor - 22;
            const inWindowCount = sortedSeeds.filter(c => c.messageId >= spineWindowMin && c.messageId <= latestHiddenFloor).length;
            const neededSpine = spineQuota - inWindowCount;
            if (neededSpine > 0) {
                const seedIdSet = new Set(sortedSeeds.map(s => s.factId));
                const spinePool = nonVisibleCandidates
                    .filter(c => !seedIdSet.has(c.factId) && c.messageId >= spineWindowMin && c.messageId <= latestHiddenFloor)
                    .map(c => ({
                        cand: c,
                        spineScore: (c.score || 0) + (c.messageId / Math.max(1, latestHiddenFloor)) * 0.08
                    }))
                    .sort((a, b) => b.spineScore - a.spineScore)
                    .slice(0, neededSpine);
                let replaceIdx = sortedSeeds.length - 1;
                for (const { cand } of spinePool) {
                    while (replaceIdx >= 3 && sortedSeeds[replaceIdx].messageId >= spineWindowMin && sortedSeeds[replaceIdx].messageId <= latestHiddenFloor) {
                        replaceIdx--;
                    }
                    if (replaceIdx >= 3) {
                        sortedSeeds[replaceIdx] = { ...cand, isRecentSpine: true };
                        replaceIdx--;
                    }
                }
            }
        }

        const selectedIds = new Set(sortedSeeds.map(s => s.factId));
        // 最近大事件常驻保底：保留最近 1~2 条非完整可见大事件，绝不挤掉 Top-3 高分线索
        const episodeAnchors = nonVisibleCandidates
            .filter(c => c.isEpisode)
            .sort((a, b) => ((b.floorRange?.[1] ?? b.messageId ?? 0) - (a.floorRange?.[1] ?? a.messageId ?? 0)) || (b.score - a.score))
            .slice(0, Math.min(2, topK));
        if (episodeAnchors.length > 0) {
            let epReplaceIdx = sortedSeeds.length - 1;
            for (const ep of episodeAnchors) {
                if (selectedIds.has(ep.factId)) continue;
                if (sortedSeeds.length < topK) {
                    sortedSeeds.push({ ...ep, isEpisodeAnchor: true });
                    selectedIds.add(ep.factId);
                } else {
                    while (epReplaceIdx >= 3 && (sortedSeeds[epReplaceIdx].isRecentSpine || sortedSeeds[epReplaceIdx].isEpisodeAnchor)) {
                        epReplaceIdx--;
                    }
                    if (epReplaceIdx >= 3) {
                        selectedIds.delete(sortedSeeds[epReplaceIdx].factId);
                        sortedSeeds[epReplaceIdx] = { ...ep, isEpisodeAnchor: true };
                        selectedIds.add(ep.factId);
                        epReplaceIdx--;
                    }
                }
            }
        }
        const activeFacts = [...sortedSeeds];
        for (const cf of coreFacts) {
            if (!selectedIds.has(cf.factId)) {
                selectedIds.add(cf.factId);
                activeFacts.push(cf);
            }
        }

        // 1-Hop 实体扩散（修复小图死锁：visible.size >= 6 才过滤高频词）
        // 仅允许有实际词法命中或有效语义向量命中的种子发起 1-Hop 扩散，避免无关近因楼层盲目扩散
        const neighbors = new Map();
        const npcLower = resolvedNpc.toLowerCase();
        const hop1SeedMap = new Map();
        const validSortedSeeds = sortedSeeds.filter(s => {
            const hit = seedScoreMap.get(s.factId);
            return hit && (hit.lexicalScore > 0 || hit.vecScore >= 0.3);
        });
        for (const s of validSortedSeeds.slice(0, 4)) hop1SeedMap.set(s.factId, s);
        for (const s of visibleBridgeSeeds.slice(0, 3)) {
            if (!hop1SeedMap.has(s.factId)) hop1SeedMap.set(s.factId, s);
        }
        for (const seed of hop1SeedMap.values()) {
            const seedEntry = visible.get(seed.factId);
            const anchors = new Set(seed.entities.map(name => name.trim().toLowerCase()));
            if (seedEntry?.compoundTails) {
                for (const tail of seedEntry.compoundTails) {
                    if (rarity(tail) >= 1.0) anchors.add(tail);
                }
            }
            for (const term of seedEntry.terms) {
                if (queryTerms.has(term) && term.length > 1 && !isShortDigitNoise(term)) anchors.add(term);
            }
            for (const term of anchors) {
                if (!term || isShortDigitNoise(term) || term === npcLower) continue;
                const linked = byTerm.get(term);
                if (!linked || linked.length < 2 || (visible.size >= 6 && linked.length * 2 > visible.size)) continue;
                for (const id of linked) {
                    const neighbor = candidateMap.get(id);
                    if (!neighbor || id === seed.factId || selectedIds.has(id) || neighbor.isSupersededInNpcMind) continue;
                    if (hasVisibleFilter && visibleFullFloors.has(neighbor.messageId)) continue;
                    if (!neighbors.has(id)) {
                        neighbors.set(id, { terms: new Set(), hop: 1, pathCount: 1, extraWeight: 0 });
                    } else {
                        const existing = neighbors.get(id);
                        existing.pathCount += 1;
                        existing.extraWeight = Math.min(2.0, existing.extraWeight + rarity(term) * 0.75 * 0.35);
                    }
                    neighbors.get(id).terms.add(term);
                }
            }
        }

        // 受限 2-Hop 扩散：按 1-Hop 综合得分降序取 Top-4，仅沿 rarity >= 1.1 的专有实体继续扩散
        const hop1Ids = [...neighbors.entries()]
            .map(([id, info]) => {
                const cand = candidateMap.get(id);
                const termRarity = [...info.terms].reduce((sum, t) => sum + rarity(t), 0);
                return { id, hop1Score: (cand?.score || 0) * 0.75 + termRarity * 0.25 + (info.extraWeight || 0) * 0.1 };
            })
            .sort((a, b) => b.hop1Score - a.hop1Score)
            .slice(0, 4)
            .map(x => x.id);
        for (const h1Id of hop1Ids) {
            const h1Entry = visible.get(h1Id);
            if (!h1Entry) continue;
            const h1Entities = new Set(h1Entry.entities.map(e => e.trim().toLowerCase()));
            if (h1Entry.compoundTails) {
                for (const tail of h1Entry.compoundTails) h1Entities.add(tail);
            }
            for (const ent of h1Entities) {
                if (!ent || isShortDigitNoise(ent) || ent === npcLower || rarity(ent) < 1.1) continue;
                const linked = byTerm.get(ent);
                if (!linked) continue;
                for (const id2 of linked) {
                    const neighbor2 = candidateMap.get(id2);
                    if (id2 === h1Id || selectedIds.has(id2) || !neighbor2 || neighbor2.isSupersededInNpcMind) continue;
                    if (hasVisibleFilter && visibleFullFloors.has(neighbor2.messageId)) continue;
                    if (neighbors.has(id2)) {
                        const existing = neighbors.get(id2);
                        existing.pathCount += 1;
                        existing.extraWeight = Math.min(2.0, existing.extraWeight + rarity(ent) * 0.45 * 0.35);
                        existing.terms.add(ent);
                        continue;
                    }
                    neighbors.set(id2, { terms: new Set([ent]), hop: 2, pathCount: 1, extraWeight: 0 });
                }
            }
        }

        const links = Array.from(neighbors, ([id, info]) => {
            const clues = [...info.terms].sort((a, b) => rarity(b) - rarity(a));
            const baseFact = candidateMap.get(id);
            const hopMult = info.hop === 1 ? 0.75 : 0.45;
            const baseWeight = clues.reduce((sum, t) => sum + rarity(t), 0) * hopMult;
            const convergenceMult = Math.min(1.35, 1 + 0.15 * Math.max(0, (info.pathCount || 1) - 1));
            return {
                fact: { ...baseFact, score: baseFact.score * hopMult * convergenceMult },
                via: clues[0],
                weight: baseWeight + (info.extraWeight || 0)
            };
        });
        links.sort((a, b) => b.weight - a.weight || b.fact.score - a.fact.score);
        for (const link of links.slice(0, 4)) {
            if (!selectedIds.has(link.fact.factId)) {
                selectedIds.add(link.fact.factId);
                activeFacts.push({ ...link.fact, isHopExpanded: true, viaEntity: link.via });
            }
        }

        // 同楼层核心事实拉齐（Sibling Fact Pull-in）
        const siblingTriggerMap = new Map();
        for (const s of coreFacts) {
            if (s.messageId >= 0 && !s.isEpisode) siblingTriggerMap.set(s.factId, s);
        }
        if (topK >= 3) {
            for (const s of sortedSeeds.slice(0, 3)) {
                if (s.messageId >= 0 && !s.isEpisode && !siblingTriggerMap.has(s.factId)) siblingTriggerMap.set(s.factId, s);
            }
            for (const s of sortedSeeds) {
                if (s.isRecentSpine && s.messageId >= 0 && !s.isEpisode && !siblingTriggerMap.has(s.factId)) {
                    siblingTriggerMap.set(s.factId, s);
                }
            }
        }
        let siblingPulledCount = 0;
        const maxSiblingPulls = 2;
        for (const seed of siblingTriggerMap.values()) {
            if (siblingPulledCount >= maxSiblingPulls) break;
            if (visible.get(seed.factId)?.edge?.distortedContent) continue;
            const seedEventId = this.facts.get(seed.factId)?.eventId;
            let bestSibling = null;
            let maxOrderSibling = null;
            for (const c of candidateMap.values()) {
                if (c.isEpisode) continue;
                if (c.messageId !== seed.messageId) continue;
                if (seedEventId && this.facts.get(c.factId)?.eventId !== seedEventId) continue;
                if (selectedIds.has(c.factId) || c.isSupersededInNpcMind) continue;
                if (visible.get(c.factId)?.edge?.distortedContent) continue;
                if (c.orderIndex === seed.orderIndex + 1) {
                    bestSibling = c;
                    break;
                }
                if (!maxOrderSibling || c.orderIndex > maxOrderSibling.orderIndex || (c.orderIndex === maxOrderSibling.orderIndex && c.score > maxOrderSibling.score)) {
                    maxOrderSibling = c;
                }
            }
            const chosen = bestSibling || maxOrderSibling;
            if (chosen) {
                selectedIds.add(chosen.factId);
                activeFacts.push({
                    ...chosen,
                    isSiblingPulled: true,
                    score: Math.max(chosen.score || 0, (seed.score || 0) * 0.88)
                });
                siblingPulledCount++;
            }
        }

        if (hasVisibleFilter && nonVisibleCandidates.length === 0 && activeFacts.length === 0 && visibleCandidates.length > 0) {
            for (const fb of visibleCandidates.slice(0, topK)) {
                selectedIds.add(fb.factId);
                activeFacts.push({ ...fb, score: fb.score * 0.35 });
            }
        } else if (hasVisibleFilter && activeFacts.length < Math.min(2, topK) && visibleBridgeSeeds.length > 0) {
            const needed = Math.min(2, topK) - activeFacts.length;
            const fallbackSeeds = visibleBridgeSeeds
                .filter(c => !selectedIds.has(c.factId))
                .map(c => ({ ...c, score: c.score * 0.35 }))
                .sort((a, b) => b.score - a.score)
                .slice(0, needed);
            for (const fb of fallbackSeeds) {
                selectedIds.add(fb.factId);
                activeFacts.push(fb);
            }
        }

        if (foldedCandidates.length > 0) {
            const DRILL_GENERIC_BLACKLIST = new Set([
                '离开', '看见', '看到', '知道', '觉得', '回答', '询问', '告诉', '开始', '继续',
                '已经', '没有', '时候', '地方', '说道', '表示', '决定', '发现', '出现', '进行',
                '发生', '使用', '认为', '希望', '需要', '准备', '经过', '来到', '回到', '走进',
                '走出', '看着', '听着', '说着', '笑着', '点头', '摇头', '起来', '下去', '出来',
                '进去', '过来', '过去', '什么', '怎么', '为什么', '哪里', '这里', '那里', '这样',
                '那样', '自己', '大家', '我们', '你们', '他们', '她们', '刚才', '昨晚', '今天',
                '昨天', '明天', '现在', '以前', '以后', '之前', '之后', '当时', '突然', '立刻',
                '上午', '下午', '早上', '晚上', '中午', '傍晚', '凌晨', '半夜', '清晨', '夜里', '白天',
                '今晚', '今早', '明早', '昨夜', '前晚', '讨论', '安排', '计划', '打算', '事情', '情况', '问题',
                '马上', '一直', '一起', '一下', '一些', '一点', '很多', '非常', '十分', '真的',
                '确实', '可能', '应该', '必须', '可以', '不能', '不会', '不是', '就是', '还是',
                '或者', '但是', '不过', '因为', '所以', '如果', '虽然', '然后', '接着', '于是'
            ]);
            const drillQuerySource = effectiveUserQuery || (typeof queryText === 'string' ? queryText : '');
            const drillTerms = [];
            if (drillQuerySource.trim()) {
                for (const t of words(drillQuerySource, visibleDictTerms)) {
                    if (!t || t.length < 2) continue;
                    if (isShortDigitNoise(t) || npcNameBlacklist.has(t) || DRILL_GENERIC_BLACKLIST.has(t)) continue;
                    drillTerms.push(t);
                }
            }
            if (drillTerms.length > 0 || queryVec) {
                const drillMatches = [];
                for (const fc of foldedCandidates) {
                    if (hasVisibleFilter && visibleFullFloors.has(fc.messageId)) continue;
                    const parentEntry = visible.get(fc.parentEpisodeId);
                    if (!parentEntry) continue;
                    const parentTextLower = parentEntry.text.toLowerCase();
                    const parentTerms = parentEntry.terms;

                    let lexicalDrillScore = 0;
                    let lexicalPassed = false;
                    if (drillTerms.length > 0) {
                        const childEntityOrKw = new Set();
                        if (!fc.edge.distortedContent) {
                            for (const ent of fc.entities) childEntityOrKw.add(ent.trim().toLowerCase());
                            for (const kw of (fc.fact.keywords || [])) {
                                if (typeof kw === 'string' && kw.trim()) childEntityOrKw.add(kw.trim().toLowerCase());
                            }
                        }
                        const distortedLower = fc.edge.distortedContent ? fc.edge.distortedContent.toLowerCase() : '';
                        for (const term of drillTerms) {
                            if (fc.edge.distortedContent) {
                                if (!distortedLower.includes(term)) continue;
                            } else if (!fc.terms.has(term) && !fc.text.toLowerCase().includes(term)) {
                                continue;
                            }
                            if (parentTerms.has(term) || parentTextLower.includes(term)) continue;
                            const df = byTerm.get(term)?.length || 1;
                            const dfRatio = df / Math.max(1, visible.size);
                            const isEntityOrKw = childEntityOrKw.has(term);
                            const isSpecialCode = /\d{3,}|[a-z0-9_-]{3,}/i.test(term);
                            if (isEntityOrKw || isSpecialCode) {
                                if (df <= 3 && dfRatio <= 0.5) {
                                    lexicalPassed = true;
                                    lexicalDrillScore += rarity(term) * 1.5;
                                }
                            } else if (df === 1 || (rarity(term) >= 1.8 && dfRatio <= 0.2)) {
                                lexicalPassed = true;
                                lexicalDrillScore += rarity(term);
                            }
                        }
                    }

                    let vectorPassed = false;
                    let childSim = fc.similarity || 0;
                    if (queryVec && this.embedder) {
                        const hasChildVec = fc.edge.distortedContent
                            ? (fc.edge.distortedEmbeddingSpace === space && fc.edge.distortedEmbedding?.length === queryVec.length)
                            : (fc.fact.embeddingSpace === space && fc.fact.embedding?.length === queryVec.length);
                        const hasParentVec = !parentEntry.edge.distortedContent && parentEntry.fact.embeddingSpace === space && parentEntry.fact.embedding?.length === queryVec.length;
                        if (hasChildVec && hasParentVec) {
                            const parentSim = this.embedder.cosineSimilarity(queryVec, parentEntry.fact.embedding);
                            if (childSim >= 0.72 && (childSim - parentSim) >= 0.08) {
                                vectorPassed = true;
                            }
                        }
                    }

                    if (lexicalPassed || vectorPassed) {
                        drillMatches.push({
                            fc,
                            drillScore: lexicalDrillScore + (vectorPassed ? childSim * 2 : 0)
                        });
                    }
                }

                drillMatches.sort((a, b) => b.drillScore - a.drillScore);
                for (const { fc } of drillMatches.slice(0, 2)) {
                    let parentItem = activeFacts.find(a => a.factId === fc.parentEpisodeId);
                    if (!parentItem) {
                        const parentCand = candidateMap.get(fc.parentEpisodeId);
                        if (!parentCand) continue;
                        parentItem = { ...parentCand, isParentPulled: true };
                        selectedIds.add(parentCand.factId);
                        activeFacts.push(parentItem);
                    }
                    if (!Array.isArray(parentItem.drilledDetails)) {
                        parentItem.drilledDetails = [];
                    }
                    parentItem.drilledDetails.push({
                        factId: fc.factId,
                        shortId: fc.shortId,
                        messageId: fc.messageId,
                        orderIndex: fc.orderIndex,
                        effectiveText: fc.effectiveText,
                        timestamp: fc.timestamp,
                        learnedAtMsg: fc.learnedAtMsg,
                        sourceType: fc.sourceType,
                        sourceNpc: fc.sourceNpc,
                        confidence: fc.confidence,
                        ...(fc.conflictRumor ? { conflictRumor: fc.conflictRumor } : {})
                    });
                    parentItem.drilledDetails.sort((a, b) => (a.messageId - b.messageId) || ((a.orderIndex ?? 0) - (b.orderIndex ?? 0)));
                }
            }
        }

        const historicalFacts = Array.from(candidateMap.values())
            .filter(c => c.isSupersededInNpcMind)
            .sort((a, b) => b.score - a.score)
            .slice(0, 3);

        return { activeFacts, coreFacts, historicalFacts };
    }

    /**
     * 保序单调游标对齐楼层下标（免疫 TRANS-AM is_system 归档偏移与同分钟 send_date 冲突）
     */
    sourceFloors(chat, original = []) {
        if (!Array.isArray(chat)) return [];
        const chatHasSystem = chat.some(r => r?.is_system);
        const candidates = [];
        for (let idx = 0; idx < original.length; idx++) {
            const orig = original[idx];
            if (!orig) continue;
            if (!chatHasSystem && orig.is_system) continue;
            candidates.push({ orig, origIdx: idx, used: false });
        }

        const dateQueues = new Map();
        for (let k = 0; k < candidates.length; k++) {
            const cand = candidates[k];
            const sd = cand.orig?.send_date;
            if (sd != null) {
                if (!dateQueues.has(sd)) dateQueues.set(sd, []);
                dateQueues.get(sd).push({ cand, candIdx: k });
            }
        }

        let cursor = 0;
        return chat.map((row, i) => {
            if (!row) return undefined;
            if (Number.isInteger(row.mes_id)) {
                const pos = candidates.findIndex((c, k) => k >= cursor && c.origIdx === row.mes_id);
                if (pos >= 0) {
                    candidates[pos].used = true;
                    cursor = pos + 1;
                }
                return row.mes_id;
            }
            if (!original.length) {
                return Number.isInteger(row.index) ? row.index : i;
            }

            // 1. 直接引用或 .extra 嵌套引用匹配
            for (let k = cursor; k < candidates.length; k++) {
                const cand = candidates[k];
                if (cand.used) continue;
                const refMatch = row === cand.orig;
                const extraMatch = Boolean(row.extra && cand.orig.extra && row.extra === cand.orig.extra &&
                    Boolean(row.is_user) === Boolean(cand.orig.is_user));
                if (refMatch || extraMatch) {
                    cand.used = true;
                    cursor = k + 1;
                    return cand.origIdx;
                }
            }

            // 2. 同分钟 send_date 队列匹配
            if (row.send_date != null && dateQueues.has(row.send_date)) {
                const q = dateQueues.get(row.send_date);
                const matchItem = q.find(item =>
                    !item.cand.used &&
                    item.candIdx >= cursor &&
                    Boolean(item.cand.orig.is_user) === Boolean(row.is_user) &&
                    (!row.name || !item.cand.orig.name || item.cand.orig.name === row.name)
                ) || q.find(item =>
                    !item.cand.used &&
                    Boolean(item.cand.orig.is_user) === Boolean(row.is_user) &&
                    (!row.name || !item.cand.orig.name || item.cand.orig.name === row.name)
                );
                if (matchItem) {
                    matchItem.cand.used = true;
                    if (matchItem.candIdx >= cursor) cursor = matchItem.candIdx + 1;
                    return matchItem.cand.origIdx;
                }
            }

            // 3. 从 cursor 向后找 (is_user, name) + floorStamp 匹配
            for (let k = cursor; k < candidates.length; k++) {
                const cand = candidates[k];
                if (cand.used) continue;
                if (Boolean(cand.orig.is_user) === Boolean(row.is_user) &&
                    (!row.name || !cand.orig.name || cand.orig.name === row.name) &&
                    floorStamp(row) === floorStamp(cand.orig)) {
                    cand.used = true;
                    cursor = k + 1;
                    return cand.origIdx;
                }
            }
            for (let k = cursor; k < candidates.length; k++) {
                const cand = candidates[k];
                if (cand.used) continue;
                if (Boolean(cand.orig.is_user) === Boolean(row.is_user) &&
                    (!row.name || !cand.orig.name || cand.orig.name === row.name)) {
                    cand.used = true;
                    cursor = k + 1;
                    return cand.origIdx;
                }
            }

            // 4. 保序对应位置兜底
            if (cursor < candidates.length) {
                const cand = candidates[cursor++];
                cand.used = true;
                return cand.origIdx;
            }
            return Number.isInteger(row.index) ? row.index : i;
        });
    }

    effectivePresenceForFloor(floorIdx, chat = [], floors = [], chatPos = -1) {
        if (Number.isInteger(floorIdx)) {
            const direct = this.messagePresence.get(floorIdx);
            if (direct?.size) return direct;
        }
        const idx = chatPos >= 0 ? chatPos : floors.indexOf(floorIdx);
        if (idx >= 0 && chat[idx]?.is_user) {
            if (idx === chat.length - 1) return null;
            for (let j = idx + 1; j < chat.length; j++) {
                if (chat[j]?.is_system || chat[j]?.is_user) continue;
                const nextFloor = floors[j];
                if (!Number.isInteger(nextFloor)) continue;
                for (const ev of this.events.values()) {
                    if (ev.messageId === nextFloor && Array.isArray(ev.userMsgPresent) && ev.userMsgPresent.length) {
                        return new Set(ev.userMsgPresent.map(p => this.resolveNpcId(p)));
                    }
                }
                const nextPres = this.messagePresence.get(nextFloor);
                if (nextPres?.size) return nextPres;
                break;
            }
            for (let j = idx - 1; j >= 0; j--) {
                if (chat[j]?.is_system || chat[j]?.is_user) continue;
                const prevFloor = floors[j];
                if (!Number.isInteger(prevFloor)) continue;
                const prevPres = this.messagePresence.get(prevFloor);
                if (prevPres?.size) return prevPres;
                break;
            }
        }
        return null;
    }

    restrictSceneDetails(chat, npcId, optionsOrOriginal = [], floorsArg) {
        let originalChat = [];
        let floors;
        let recentWindowSize = 0;
        let isolationMode = 'cache_friendly';
        let steppedWindow = false;
        let windowStartOverride = null;
        if (Array.isArray(optionsOrOriginal)) {
            originalChat = optionsOrOriginal;
            floors = floorsArg ?? this.sourceFloors(chat, originalChat);
        } else if (optionsOrOriginal && typeof optionsOrOriginal === 'object') {
            originalChat = optionsOrOriginal.originalChat || [];
            recentWindowSize = optionsOrOriginal.recentWindowSize ?? 0;
            isolationMode = optionsOrOriginal.isolationMode || 'cache_friendly';
            steppedWindow = Boolean(optionsOrOriginal.steppedWindow);
            if (Number.isInteger(optionsOrOriginal.windowStart) && optionsOrOriginal.windowStart >= 0) {
                windowStartOverride = optionsOrOriginal.windowStart;
            }
            floors = optionsOrOriginal.floors ?? floorsArg ?? this.sourceFloors(chat, originalChat);
        } else {
            floors = floorsArg ?? this.sourceFloors(chat, originalChat);
        }

        const resolvedNpc = this.resolveNpcId(npcId);
        const edges = this.knowledgeEdges.get(resolvedNpc);
        const restricted = new Set();
        const unauthorizedByFloor = new Map();

        for (const fact of this.facts.values()) {
            if (fact.isEpisode) continue;
            const edge = edges?.get(fact.id);
            if (!fact.isSecret && !fact.subtle && !fact.requiresAbilities?.length && !fact.inferenceTarget && !edge?.distortedContent) continue;
            if (!edge || edge.learnedAtMsg > fact.messageId || edge.distortedContent ||
                !['ACTOR', 'WITNESS'].includes(edge.sourceType)) {
                restricted.add(fact.messageId);
                if (!unauthorizedByFloor.has(fact.messageId)) unauthorizedByFloor.set(fact.messageId, []);
                unauthorizedByFloor.get(fact.messageId).push(fact);
            }
        }
        if (!restricted.size && !this.coveredFloors.size) return;

        const visible = new Map();
        for (const fact of this.facts.values()) {
            if (fact.isEpisode) continue;
            const edge = edges?.get(fact.id);
            if ((!restricted.has(fact.messageId) && !this.coveredFloors.has(fact.messageId)) ||
                !edge || edge.learnedAtMsg > fact.messageId) continue;
            const lines = visible.get(fact.messageId) || [];
            const source = { INFERRED: '推测', HEARSAY: '听说', RUMOR_FALSE: '传闻' }[edge.sourceType] || '当时所见所做';
            lines.push(source + '：' + (edge.distortedContent || fact.content));
            visible.set(fact.messageId, lines);
        }

        const rawWindowStart = recentWindowSize > 0 ? Math.max(0, chat.length - recentWindowSize) : 0;
        const windowStart = windowStartOverride !== null
            ? windowStartOverride
            : (steppedWindow ? Math.floor(rawWindowStart / 6) * 6 : rawWindowStart);

        for (const [i, m] of chat.entries()) {
            if (!m || m.is_system || m.is_user) continue;
            if (isolationMode === 'cache_friendly' && recentWindowSize > 0 && i >= windowStart) continue;

            const floor = floors[i];
            const covered = this.isCoveredFloor(floor, m, originalChat);
            const hasRestricted = !m.is_user && restricted.has(floor);

            if (covered && recentWindowSize > 0 && i >= windowStart && !hasRestricted && visible.has(floor)) {
                continue;
            }

            if (covered || hasRestricted) {
                const unauthFacts = unauthorizedByFloor.get(floor) || [];
                if (hasRestricted && !covered && unauthFacts.length && typeof m.mes === 'string') {
                    const sentences = splitBalancedSentences(m.mes);
                    let anyMatched = false;
                    const maskedSentences = sentences.map(sent => {
                        let hit = false;
                        for (const uf of unauthFacts) {
                            if (uf.anchor && sent.includes(uf.anchor)) {
                                hit = true;
                                break;
                            }
                            const terms = [...(uf.entities || []), ...(uf.keywords || [])];
                            for (const t of terms) {
                                if (typeof t === 'string' && t.trim().length >= 2 && t.trim() !== resolvedNpc && sent.includes(t.trim())) {
                                    hit = true;
                                    break;
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) {
                            anyMatched = true;
                            return '【未察觉细节】';
                        }
                        return sent;
                    });

                    if (anyMatched) {
                        chat[i] = { ...m, mes: maskedSentences.join('') };
                        continue;
                    }
                }
                chat[i] = { ...m, mes: (visible.get(floor) || ['【本角色未注意到该段细节】']).join('\n') };
            }
        }
    }

    isCoveredFloor(floor, message, sourceChat = []) {
        if (!Number.isInteger(floor) || !this.coveredFloors.has(floor)) return false;
        const source = sourceChat[floor] ?? message;
        return floorStampMatches(source, this.coveredFloors.get(floor));
    }

    sanitizeChatHistoryForNpc(chatArray, activeNpc, recentWindowSize = 16, options = {}) {
        if (!Array.isArray(chatArray)) return [];
        const resolvedNpc = this.resolveNpcId(activeNpc);
        const {
            originalChat = chatArray,
            steppedWindow = false,
            isolationMode = 'cache_friendly'
        } = options;
        const projected = chatArray.slice();
        const floors = this.sourceFloors(chatArray, originalChat);
        this.restrictSceneDetails(projected, resolvedNpc, {
            originalChat,
            floors,
            recentWindowSize,
            isolationMode,
            steppedWindow
        });
        const rawCutoff = Math.max(0, projected.length - recentWindowSize);
        const cutoff = steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
        return projected.flatMap((msg, i) => {
            const floor = floors[i];
            if (this.isCoveredFloor(floor, msg, originalChat) && i < cutoff) return [];
            if (isolationMode === 'cache_friendly' && i >= cutoff) return [msg];
            const present = this.effectivePresenceForFloor(floor, chatArray, floors, i);
            if (present?.size && !present.has(resolvedNpc) && !(msg.is_user && i === projected.length - 1)) {
                return [{ ...msg, mes: `[第${floor}楼历史隔离：该事件发生时 ${resolvedNpc} 不在场，无现场记忆]` }];
            }
            return [msg];
        });
    }

    rebuildDerivedIndexes() {
        this.entities = new Map();
        const episodesToUnconsolidate = [];
        for (const fact of this.facts.values()) {
            if (fact.supersededBy && !this.facts.has(fact.supersededBy)) {
                fact.supersededBy = null;
            }
            if (fact.consolidatedInto) {
                const parent = this.facts.get(fact.consolidatedInto);
                if (!parent || !parent.isEpisode) {
                    fact.consolidatedInto = null;
                }
            }
        }
        for (const fact of this.facts.values()) {
            if (fact.isEpisode) {
                fact.isCore = false;
                const validChildren = (Array.isArray(fact.childFactIds) ? fact.childFactIds : []).filter(cid => {
                    const child = this.facts.get(cid);
                    return Boolean(child && !child.isEpisode && !child.isCore);
                });
                fact.childFactIds = validChildren;
                if (validChildren.length < 2) {
                    episodesToUnconsolidate.push(fact.id);
                } else {
                    for (const cid of validChildren) {
                        this.facts.get(cid).consolidatedInto = fact.id;
                    }
                }
            }
        }
        for (const epId of episodesToUnconsolidate) {
            this.unconsolidateEpisode(epId);
        }
        for (const fact of this.facts.values()) {
            for (const ent of fact.entities || []) {
                if (!this.entities.has(ent)) this.entities.set(ent, new Set());
                this.entities.get(ent).add(fact.id);
            }
            if (fact.supersedesFactId && this.facts.has(fact.supersedesFactId)) {
                this.facts.get(fact.supersedesFactId).supersededBy = fact.id;
            }
        }
    }

    computeFactKnowersSignature(factId) {
        const fact = this.facts.get(factId);
        if (!fact) return null;
        const parts = [];
        for (const [npcId, npcEdges] of this.knowledgeEdges) {
            const edge = npcEdges.get(factId);
            if (!edge) continue;
            if (edge.distortedContent || edge.sourceType === 'RUMOR_FALSE' || edge.sourceType === 'INFERRED' || edge.conflictRumor) {
                return null;
            }
            const learnedKey = edge.learnedAtMsg === fact.messageId ? '0' : String(edge.learnedAtMsg ?? '');
            const normSource = (edge.sourceType === 'ACTOR' || edge.sourceType === 'WITNESS') ? 'DIRECT' : edge.sourceType;
            parts.push({
                npcId,
                part: `${npcId}:${normSource}:${edge.sourceNpc || ''}:${learnedKey}`
            });
        }
        if (parts.length === 0) return null;
        parts.sort((a, b) => a.npcId.localeCompare(b.npcId));
        return parts.map(p => p.part).join('|');
    }

    findPendingConsolidationGroups({ visibleFullFloors = null, currentMsgId = Infinity, minFacts = 4, maxFacts = 16, failedKeys = null, includeCooldown = false } = {}) {
        const hasVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
        const eligible = [];
        for (const f of this.facts.values()) {
            if (!Number.isInteger(f.messageId) || f.messageId < 0) continue;
            if (f.isEpisode || f.consolidatedInto || f.isCore || f.supersededBy || this.isStandingAddressOrVowFact(f)) continue;
            const outsideVisible = hasVisibleFilter
                ? !visibleFullFloors.has(f.messageId)
                : f.messageId <= (currentMsgId - 6);
            if (!outsideVisible) continue;
            const sig = this.computeFactKnowersSignature(f.id);
            if (!sig) continue;
            const pkBool = typeof f.protagonistKnown === 'boolean'
                ? f.protagonistKnown
                : this.isFactKnownByProtagonist(f);
            const pkTag = pkBool ? 'pk1' : 'pk0';
            eligible.push({ fact: f, sig: `${sig}::${pkTag}`, baseSig: sig });
        }
        if (!eligible.length) return [];

        eligible.sort((a, b) => (a.fact.messageId - b.fact.messageId) || ((a.fact.orderIndex ?? 0) - (b.fact.orderIndex ?? 0)));

        const curYear = parseStoryDayKey(this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '')?.year ?? null;
        const getLocation = (fact) => (this.events.get(fact?.eventId)?.location || '').trim();
        const isSameDayOrClose = (fA, fB) => {
            if (fA.messageId === fB.messageId) return true;
            const dA = parseStoryDayKey(fA.timestamp, curYear);
            const dB = parseStoryDayKey(fB.timestamp, curYear);
            if (dA && dB && dA.kind === dB.kind) {
                return dA.kind === 'day' ? dA.day === dB.day : dA.epochDays === dB.epochDays;
            }
            return Math.abs(fA.messageId - fB.messageId) <= 8;
        };
        const isSameCoreLoc = (locA, locB, fA, fB) => {
            if (locA && locB) {
                return locA === locB || (locA.length >= 2 && locB.length >= 2 && (locA.includes(locB) || locB.includes(locA)));
            }
            return Math.abs(fA.messageId - fB.messageId) <= 4;
        };

        const openBuckets = [];
        for (const { fact, sig, baseSig } of eligible) {
            const loc = getLocation(fact);
            let targetBucket = null;
            for (let i = openBuckets.length - 1; i >= 0; i--) {
                const b = openBuckets[i];
                if (b.sig !== sig) continue;
                if (Math.abs(fact.messageId - b.lastFact.messageId) > 10) continue;
                if (isSameDayOrClose(b.lastFact, fact) && isSameCoreLoc(b.lastLoc, loc, b.lastFact, fact)) {
                    targetBucket = b;
                    break;
                }
            }
            if (targetBucket) {
                targetBucket.facts.push(fact);
                targetBucket.lastFact = fact;
                if (loc) targetBucket.lastLoc = loc;
            } else {
                openBuckets.push({ sig, baseSig, facts: [fact], lastFact: fact, lastLoc: loc });
            }
        }

        const groups = [];
        const step = Math.max(2, Number(maxFacts) || 16);
        const minCount = Math.max(2, Number(minFacts) || 4);
        for (const bucket of openBuckets) {
            for (let i = 0; i < bucket.facts.length; i += step) {
                const chunk = bucket.facts.slice(i, i + step);
                if (chunk.length < minCount) continue;
                const floorRange = [chunk[0].messageId, chunk[chunk.length - 1].messageId];
                const key = `${bucket.sig}::${floorRange[0]}~${floorRange[1]}`;
                const cooledDown = Boolean(this.consolidationCooldownKeys?.has(key));
                const cooldownAttempts = Number(this.consolidationAttempts?.get(key) || 0);
                if ((!includeCooldown && cooledDown) || failedKeys?.has(key)) continue;
                const knowers = (bucket.baseSig || bucket.sig).split('|').map(p => p.split(':')[0]).filter(Boolean);
                const firstTime = normalizeStoryTime(chunk[0].timestamp);
                const lastTime = normalizeStoryTime(chunk[chunk.length - 1].timestamp);
                const timeRangeLabel = firstTime && lastTime
                    ? (firstTime === lastTime ? firstTime : `${firstTime} ~ ${lastTime}`)
                    : `第${floorRange[0]}~${floorRange[1]}楼`;
                const locCounts = new Map();
                for (const cf of chunk) {
                    const l = getLocation(cf);
                    if (l) locCounts.set(l, (locCounts.get(l) || 0) + 1);
                }
                let location = '';
                let bestLocCount = 0;
                for (const [l, cnt] of locCounts) {
                    if (cnt > bestLocCount) { bestLocCount = cnt; location = l; }
                }
                groups.push({ key, knowers, facts: chunk, floorRange, timeRangeLabel, location, cooledDown, cooldownAttempts });
            }
        }

        groups.sort((a, b) => (b.floorRange[1] - a.floorRange[1]) || (b.floorRange[0] - a.floorRange[0]));
        return groups;
    }

    clearConsolidationCooldown(groupKey = null) {
        if (groupKey) {
            const hadCooldown = Boolean(this.consolidationCooldownKeys?.delete(groupKey));
            this.consolidationAttempts?.delete(groupKey);
            return hadCooldown ? 1 : 0;
        }
        const cooledCount = this.consolidationCooldownKeys?.size || 0;
        this.consolidationCooldownKeys?.clear();
        this.consolidationAttempts?.clear();
        return cooledCount;
    }

    summarizePendingConsolidationGroups(allGroups = [], { targetNpcs = null, inlineConsolidateEnabled = true } = {}) {
        const groups = Array.isArray(allGroups) ? allGroups : [];
        const inlineOn = inlineConsolidateEnabled !== false;

        let autoEligibleCount = 0;
        let sceneDeferredCount = 0;
        let cooledDownCount = 0;
        let inlineDisabledCount = 0;
        let totalFacts = 0;

        for (const g of groups) {
            totalFacts += (g.facts?.length || 0);
            if (g.cooledDown) {
                cooledDownCount++;
                continue;
            }
            if (!inlineOn) {
                inlineDisabledCount++;
                continue;
            }
            if (targetNpcs == null) {
                autoEligibleCount++;
            } else if (Array.isArray(targetNpcs)) {
                const targets = targetNpcs.filter(Boolean);
                if (targets.length > 0 && targets.every(id => g.knowers?.includes(id))) {
                    autoEligibleCount++;
                } else {
                    sceneDeferredCount++;
                }
            } else {
                autoEligibleCount++;
            }
        }

        return {
            pendingGroups: groups,
            pendingCount: groups.length,
            pendingFactsCount: totalFacts,
            autoEligibleCount,
            sceneDeferredCount,
            cooledDownCount,
            inlineDisabledCount,
            inlineConsolidateEnabled: inlineOn
        };
    }

    applyEpisodeConsolidation({ childIds = [], summary = '', timestamp = '', timeRange = '', location = '', keywords = [], entities = [], createdAtMsgId = null, allowNoNpcKnowers = false } = {}) {
        const cleanSummary = typeof summary === 'string' ? summary.trim() : '';
        if (cleanSummary.length < 10) return null;

        const seenIds = new Set();
        const candidates = [];
        for (const cid of (Array.isArray(childIds) ? childIds : [])) {
            const f = this.resolveFactRef(cid);
            if (!f || seenIds.has(f.id)) continue;
            seenIds.add(f.id);
            if (f.isEpisode || f.consolidatedInto || f.isCore || f.supersededBy || this.isStandingAddressOrVowFact(f)) continue;
            const rawSig = this.computeFactKnowersSignature(f.id);
            const baseSig = rawSig || (allowNoNpcKnowers ? '__SOLO_PROTAGONIST__' : '');
            if (!baseSig) continue;
            const pkBool = typeof f.protagonistKnown === 'boolean'
                ? f.protagonistKnown
                : this.isFactKnownByProtagonist(f);
            const pkTag = pkBool ? 'pk1' : 'pk0';
            const groupSig = `${baseSig}::${pkTag}`;
            candidates.push({ fact: f, baseSig, groupSig, pkBool });
        }
        if (candidates.length < 2) return null;

        const bySig = new Map();
        for (const item of candidates) {
            if (!bySig.has(item.groupSig)) bySig.set(item.groupSig, { baseSig: item.baseSig, pkBool: item.pkBool, list: [] });
            bySig.get(item.groupSig).list.push(item.fact);
        }
        let bestSig = null;
        let bestBaseSig = null;
        let bestPkBool = true;
        let validChildren = [];
        let bestMaxFloor = -Infinity;
        for (const [sig, entry] of bySig) {
            const list = entry.list;
            const maxF = Math.max(...list.map(f => f.messageId ?? 0));
            if (list.length > validChildren.length || (list.length === validChildren.length && maxF > bestMaxFloor)) {
                bestSig = sig;
                bestBaseSig = entry.baseSig;
                bestPkBool = entry.pkBool;
                validChildren = list;
                bestMaxFloor = maxF;
            }
        }
        if (!bestSig || validChildren.length < 2) return null;

        validChildren.sort((a, b) => (a.messageId - b.messageId) || ((a.orderIndex ?? 0) - (b.orderIndex ?? 0)));
        const firstChild = validChildren[0];
        const lastChild = validChildren[validChildren.length - 1];
        const minFloor = firstChild.messageId;
        const maxFloor = lastChild.messageId;
        const floorRange = [minFloor, maxFloor];

        const rawTimeRange = typeof timeRange === 'string' ? timeRange.trim() : '';
        const rawTs = typeof timestamp === 'string' ? timestamp.trim() : '';
        const firstNormTime = normalizeStoryTime(firstChild.timestamp);
        const lastNormTime = normalizeStoryTime(lastChild.timestamp);
        const derivedTimeRange = firstNormTime && lastNormTime
            ? (firstNormTime === lastNormTime ? firstNormTime : `${firstNormTime} ~ ${lastNormTime}`)
            : '';
        const timeRangeLabel = rawTimeRange || rawTs || derivedTimeRange || ((minFloor < 0 && maxFloor < 0) ? '前情纪要' : `第${minFloor}~${maxFloor}楼`);
        const epTimestamp = timeRangeLabel || lastChild.timestamp || (maxFloor < 0 ? '前情纪要' : `第${maxFloor}楼`);

        const mergedEntities = [...new Set([
            ...(Array.isArray(entities) ? entities : []),
            ...validChildren.flatMap(c => Array.isArray(c.entities) ? c.entities : [])
        ].map(ent => {
            if (typeof ent !== 'string') return '';
            const trimmed = ent.trim();
            if (!trimmed) return '';
            const resolved = this.resolveNpcId(trimmed);
            return this.npcs.has(resolved) ? resolved : trimmed;
        }).filter(Boolean))];

        const mergedKeywords = [...new Set([
            ...(Array.isArray(keywords) ? keywords : []),
            ...validChildren.flatMap(c => Array.isArray(c.keywords) ? c.keywords : [])
        ].filter(k => typeof k === 'string' && k.trim()).map(k => k.trim()))];

        const shortId = this.nextShortId();
        let epId = `ep_${minFloor}_${maxFloor}_${shortId}`;
        while (this.facts.has(epId)) {
            epId += '_x';
        }

        const episodeProtagonistKnown = bestPkBool;

        const episodeFact = {
            id: epId,
            shortId,
            eventId: lastChild.eventId,
            messageId: maxFloor,
            orderIndex: (Number.isInteger(lastChild.orderIndex) ? lastChild.orderIndex : 0) + 1,
            timestamp: epTimestamp,
            timeRangeLabel,
            floorRange,
            isEpisode: true,
            isCore: false,
            narratorBackground: false,
            ...(typeof episodeProtagonistKnown === 'boolean' ? { protagonistKnown: episodeProtagonistKnown } : {}),
            childFactIds: validChildren.map(c => c.id),
            createdAtMsgId: Number.isInteger(createdAtMsgId) ? createdAtMsgId : null,
            content: cleanSummary,
            anchor: (typeof location === 'string' && location.trim()) ? location.trim() : (this.events.get(lastChild.eventId)?.location || ''),
            entities: mergedEntities,
            keywords: mergedKeywords,
            supersededBy: null,
            supersedesFactId: null,
            isSecret: validChildren.some(c => Boolean(c.isSecret)),
            subtle: false,
            inferenceTarget: false,
            requiresAbilities: [],
            embedding: null,
            embeddingSpace: null
        };

        this.facts.set(epId, episodeFact);
        for (const ent of mergedEntities) {
            if (!this.entities.has(ent)) this.entities.set(ent, new Set());
            this.entities.get(ent).add(epId);
        }

        const knowers = bestBaseSig === '__SOLO_PROTAGONIST__'
            ? []
            : bestBaseSig.split('|').map(p => p.split(':')[0]).filter(Boolean);
        for (const npcId of knowers) {
            const npcEdges = this.knowledgeEdges.get(npcId);
            if (!npcEdges) continue;
            let bestSourceType = 'WITNESS';
            let bestSourceNpc = null;
            let maxLearnedAt = maxFloor;
            let maxConf = 0;
            let first = true;
            for (const c of validChildren) {
                const ce = npcEdges.get(c.id);
                if (!ce) continue;
                if (first) {
                    bestSourceType = ce.sourceType;
                    bestSourceNpc = ce.sourceNpc ?? null;
                    maxLearnedAt = ce.learnedAtMsg ?? c.messageId;
                    maxConf = ce.confidence ?? 1.0;
                    first = false;
                } else {
                    if (ce.sourceType === 'ACTOR') bestSourceType = 'ACTOR';
                    if ((ce.learnedAtMsg ?? c.messageId) > maxLearnedAt) maxLearnedAt = ce.learnedAtMsg ?? c.messageId;
                    if ((ce.confidence ?? 1.0) > maxConf) maxConf = ce.confidence ?? 1.0;
                }
            }
            npcEdges.set(epId, {
                factId: epId,
                sourceType: bestSourceType,
                sourceNpc: bestSourceNpc,
                learnedAtMsg: maxLearnedAt,
                confidence: maxConf || 1.0,
                distortedContent: null
            });
        }

        for (const c of validChildren) {
            c.consolidatedInto = epId;
        }

        if (this.embedder?.enabled !== false && typeof this.embedder?.embedText === 'function') {
            Promise.resolve(this.embedder.embedText(episodeFact.content)).then(vec => {
                if (vec && this.facts.has(epId)) {
                    episodeFact.embedding = new Float32Array(vec);
                    episodeFact.embeddingSpace = this.embedder?.spaceId ?? null;
                }
            }).catch(() => {});
        }

        return episodeFact;
    }

    unconsolidateEpisode(episodeFactId) {
        const ep = this.resolveFactRef(episodeFactId);
        if (!ep || !ep.isEpisode) return false;
        for (const cid of (Array.isArray(ep.childFactIds) ? ep.childFactIds : [])) {
            const child = this.facts.get(cid);
            if (child && child.consolidatedInto === ep.id) {
                child.consolidatedInto = null;
            }
        }
        this.facts.delete(ep.id);
        for (const npcEdges of this.knowledgeEdges.values()) {
            npcEdges.delete(ep.id);
        }
        for (const ent of (ep.entities || [])) {
            this.entities.get(ent)?.delete(ep.id);
        }
        return true;
    }

    _isProtectedBaselineEvent(ev) {
        return Boolean(ev && (ev.worldbookSeed || ev.shujukuBaseline || ev.shujukuImport || ev.acuAiKey || ev.baibaiImport?.seed === true));
    }

    rollbackFloor(floorIndex) {
        const epIdsToUnconsolidate = [];
        for (const f of this.facts.values()) {
            if (!f.isEpisode) continue;
            if (f.createdAtMsgId === floorIndex || (Array.isArray(f.floorRange) && f.floorRange.length >= 2 && floorIndex >= f.floorRange[0] && floorIndex <= f.floorRange[1])) {
                epIdsToUnconsolidate.push(f.id);
            }
        }
        for (const epId of epIdsToUnconsolidate) {
            this.unconsolidateEpisode(epId);
        }
        const removedEventIds = new Set();
        const pairedFloorsToClear = new Set();
        for (const [evId, ev] of this.events) {
            if (this._isProtectedBaselineEvent(ev)) continue;
            if (!ev.backfill && ev.messageId === floorIndex) {
                removedEventIds.add(evId);
                if (Array.isArray(ev.coveredPairFloors)) {
                    for (const pIdx of ev.coveredPairFloors) {
                        if (Number.isInteger(pIdx)) pairedFloorsToClear.add(pIdx);
                    }
                }
                this.events.delete(evId);
            } else if (!ev.backfill && Array.isArray(ev.coveredPairFloors) && ev.coveredPairFloors.includes(floorIndex)) {
                ev.coveredPairFloors = ev.coveredPairFloors.filter(idx => idx !== floorIndex);
            }
        }
        const removedFactIds = new Set();
        for (const [fId, fact] of this.facts) {
            const ev = this.events.get(fact.eventId);
            if (this._isProtectedBaselineEvent(ev)) continue;
            if (removedEventIds.has(fact.eventId) || (!ev?.backfill && fact.messageId === floorIndex)) {
                removedFactIds.add(fId);
                this.facts.delete(fId);
            }
        }
        for (const npcEdges of this.knowledgeEdges.values()) {
            for (const [fId, edge] of npcEdges) {
                const fact = this.facts.get(fId);
                const ev = fact ? this.events.get(fact.eventId) : null;
                if (this._isProtectedBaselineEvent(ev)) continue;
                if (removedFactIds.has(fId) || edge.learnedAtMsg === floorIndex) {
                    npcEdges.delete(fId);
                }
            }
        }
        this.messagePresence.delete(floorIndex);
        this.coveredFloors.delete(floorIndex);
        for (const pIdx of pairedFloorsToClear) {
            this.coveredFloors.delete(pIdx);
        }
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
    }

    switchSwipeBranch(floorIndex, oldSwipeId, newSwipeId) {
        const oldKey = String(oldSwipeId ?? 0);
        const newKey = String(newSwipeId ?? 0);

        const snapEvents = [];
        const snapEventIds = new Set();
        const snapCoveredPairs = [];
        const seenPairFloors = new Set();
        for (const [evId, ev] of this.events) {
            if (this._isProtectedBaselineEvent(ev)) continue;
            if (!ev.backfill && ev.messageId === floorIndex) {
                snapEventIds.add(evId);
                snapEvents.push([
                    evId,
                    remapEventRecord(ev, v => v)
                ]);
                if (Array.isArray(ev.coveredPairFloors)) {
                    for (const pIdx of ev.coveredPairFloors) {
                        if (pIdx !== floorIndex && !seenPairFloors.has(pIdx) && this.coveredFloors.has(pIdx)) {
                            seenPairFloors.add(pIdx);
                            snapCoveredPairs.push([pIdx, this.coveredFloors.get(pIdx)]);
                        }
                    }
                }
            }
        }
        const snapFacts = [];
        const snapFactIds = new Set();
        for (const [fId, fact] of this.facts) {
            const ev = this.events.get(fact.eventId);
            if (this._isProtectedBaselineEvent(ev)) continue;
            if (snapEventIds.has(fact.eventId) || (!ev?.backfill && fact.messageId === floorIndex) || (fact.isEpisode && fact.createdAtMsgId === floorIndex)) {
                snapFactIds.add(fId);
                snapFacts.push([fId, { ...fact }]);
            }
        }
        const snapEdges = [];
        for (const [npcId, npcEdges] of this.knowledgeEdges) {
            for (const [fId, edge] of npcEdges) {
                const fact = this.facts.get(fId);
                const ev = fact ? this.events.get(fact.eventId) : null;
                if (this._isProtectedBaselineEvent(ev)) continue;
                if (snapFactIds.has(fId) || edge.learnedAtMsg === floorIndex) {
                    snapEdges.push([npcId, fId, { ...edge }]);
                }
            }
        }
        const snapPresence = this.messagePresence.has(floorIndex) ? new Set(this.messagePresence.get(floorIndex)) : null;
        const snapCovered = this.coveredFloors.has(floorIndex) ? this.coveredFloors.get(floorIndex) : undefined;

        if (!this.swipeBranches.has(floorIndex)) {
            this.swipeBranches.set(floorIndex, new Map());
        }
        this.swipeBranches.get(floorIndex).set(oldKey, {
            events: snapEvents,
            facts: snapFacts,
            edges: snapEdges,
            presence: snapPresence,
            covered: snapCovered,
            ...(snapCoveredPairs.length ? { coveredPairs: snapCoveredPairs } : {})
        });
        while (this.swipeBranches.size > 3) {
            const oldestFloor = this.swipeBranches.keys().next().value;
            this.swipeBranches.delete(oldestFloor);
        }

        this.rollbackFloor(floorIndex);

        const targetSnap = this.swipeBranches.get(floorIndex)?.get(newKey);
        if (!targetSnap) return false;

        const remapLiveNpc = v => {
            if (typeof v !== 'string' || !v.trim()) return v;
            const resolved = this.resolveNpcId(v);
            return this.npcs.has(resolved) ? resolved : v;
        };
        for (const [evId, ev] of targetSnap.events) {
            this.events.set(evId, remapEventRecord(ev, remapLiveNpc));
        }
        for (const [fId, fact] of targetSnap.facts) {
            const { _termsCache, ...rest } = fact;
            this.facts.set(fId, {
                ...rest,
                ...(Array.isArray(fact.entities) ? { entities: remapRefArray(fact.entities, remapLiveNpc) } : {})
            });
        }
        for (const [npcId, fId, edge] of targetSnap.edges) {
            const resolvedNpc = this.ensureNpc(npcId);
            const npcEdges = this.knowledgeEdges.get(resolvedNpc);
            const restoredEdge = cloneAndRemapEdge(edge, remapLiveNpc);
            const existing = npcEdges.get(fId);
            npcEdges.set(fId, existing ? mergeKnowledgeEdge(existing, restoredEdge) : restoredEdge);
        }
        if (targetSnap.presence) {
            this.messagePresence.set(floorIndex, new Set([...targetSnap.presence].map(remapLiveNpc)));
        }
        if (targetSnap.covered !== undefined) {
            this.coveredFloors.set(floorIndex, targetSnap.covered);
        }
        if (Array.isArray(targetSnap.coveredPairs)) {
            for (const [pIdx, pStamp] of targetSnap.coveredPairs) {
                if (Number.isInteger(pIdx)) {
                    this.coveredFloors.set(pIdx, pStamp);
                }
            }
        }
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
        return true;
    }

    shiftFloorsAfterDelete(deletedIndex) {
        this.rollbackFloor(deletedIndex);
        this.swipeBranches.delete(deletedIndex);

        for (const ev of this.events.values()) {
            if (typeof ev.messageId === 'number' && ev.messageId > deletedIndex) {
                ev.messageId -= 1;
            }
            if (Array.isArray(ev.backfill?.refs)) {
                ev.backfill.refs = ev.backfill.refs
                    .filter(([idx]) => idx !== deletedIndex)
                    .map(([idx, stamp]) => [idx > deletedIndex ? idx - 1 : idx, stamp]);
            }
            if (Array.isArray(ev.coveredPairFloors)) {
                ev.coveredPairFloors = ev.coveredPairFloors
                    .filter(idx => idx !== deletedIndex)
                    .map(idx => (idx > deletedIndex ? idx - 1 : idx));
            }
        }
        for (const fact of this.facts.values()) {
            if (typeof fact.messageId === 'number' && fact.messageId > deletedIndex) {
                fact.messageId -= 1;
            }
            if (fact.isEpisode) {
                if (Array.isArray(fact.floorRange)) {
                    fact.floorRange = fact.floorRange.map(fl => (typeof fl === 'number' && fl > deletedIndex ? fl - 1 : fl));
                }
                if (Number.isInteger(fact.createdAtMsgId) && fact.createdAtMsgId > deletedIndex) {
                    fact.createdAtMsgId -= 1;
                }
            }
        }
        for (const npcEdges of this.knowledgeEdges.values()) {
            for (const edge of npcEdges.values()) {
                if (typeof edge.learnedAtMsg === 'number' && edge.learnedAtMsg > deletedIndex) {
                    edge.learnedAtMsg -= 1;
                }
            }
        }

        const shiftMapKeys = (map) => {
            const next = new Map();
            for (const [k, v] of map) {
                if (k === deletedIndex) continue;
                next.set(k > deletedIndex ? k - 1 : k, v);
            }
            return next;
        };
        this.messagePresence = shiftMapKeys(this.messagePresence);
        this.coveredFloors = shiftMapKeys(this.coveredFloors);
        this.swipeBranches = shiftMapKeys(this.swipeBranches);
        for (const [npcId, fieldMap] of [...this.statusOverrides.entries()]) {
            if (!fieldMap || typeof fieldMap !== 'object') {
                this.statusOverrides.delete(npcId);
                continue;
            }
            for (const field of STATUS_FIELDS) {
                const ov = fieldMap[field];
                if (!ov || typeof ov !== 'object') continue;
                const fl = Number(ov.floor);
                if (fl === deletedIndex) {
                    delete fieldMap[field];
                } else if (Number.isFinite(fl) && fl > deletedIndex) {
                    ov.floor = fl - 1;
                }
            }
            if (Object.keys(fieldMap).length === 0) {
                this.statusOverrides.delete(npcId);
            }
        }
        for (const [key, ov] of [...this.relationOverrides.entries()]) {
            if (!ov || typeof ov !== 'object') {
                this.relationOverrides.delete(key);
                continue;
            }
            const fl = Number(ov.floor);
            if (fl === deletedIndex) {
                this.relationOverrides.delete(key);
            } else if (Number.isFinite(fl) && fl > deletedIndex) {
                ov.floor = fl - 1;
            }
        }
        this.rebuildDerivedIndexes();
        if (this.timeAnchor && Number.isInteger(this.timeAnchor.baseFloor) && this.timeAnchor.baseFloor > deletedIndex) {
            this.timeAnchor.baseFloor -= 1;
        }
        this.recomputeCurrentStoryTime();
    }

    truncateFromFloor(minFloor) {
        const epIdsToUnconsolidate = [];
        for (const f of this.facts.values()) {
            if (!f.isEpisode) continue;
            if ((Number.isInteger(f.createdAtMsgId) && f.createdAtMsgId >= minFloor) ||
                (Array.isArray(f.floorRange) && f.floorRange.length >= 2 && f.floorRange[1] >= minFloor) ||
                f.messageId >= minFloor) {
                epIdsToUnconsolidate.push(f.id);
            }
        }
        for (const epId of epIdsToUnconsolidate) {
            this.unconsolidateEpisode(epId);
        }
        const removedEventIds = new Set();
        const pairedFloorsToClear = new Set();
        for (const [evId, ev] of this.events) {
            if (this._isProtectedBaselineEvent(ev)) continue;
            if (ev.backfill && Array.isArray(ev.backfill.refs)) {
                ev.backfill.refs = ev.backfill.refs.filter(([idx]) => idx < minFloor);
                if (!ev.backfill.refs.length || ev.messageId >= minFloor) {
                    removedEventIds.add(evId);
                    this.events.delete(evId);
                }
            } else if (ev.messageId >= minFloor) {
                removedEventIds.add(evId);
                if (Array.isArray(ev.coveredPairFloors)) {
                    for (const pIdx of ev.coveredPairFloors) {
                        if (Number.isInteger(pIdx)) pairedFloorsToClear.add(pIdx);
                    }
                }
                this.events.delete(evId);
            } else if (Array.isArray(ev.coveredPairFloors)) {
                ev.coveredPairFloors = ev.coveredPairFloors.filter(idx => idx < minFloor);
            }
        }
        const removedFactIds = new Set();
        for (const [fId, fact] of this.facts) {
            const ev = this.events.get(fact.eventId);
            if (this._isProtectedBaselineEvent(ev)) continue;
            if (removedEventIds.has(fact.eventId) || fact.messageId >= minFloor) {
                removedFactIds.add(fId);
                this.facts.delete(fId);
            }
        }
        for (const npcEdges of this.knowledgeEdges.values()) {
            for (const [fId, edge] of npcEdges) {
                const fact = this.facts.get(fId);
                const ev = fact ? this.events.get(fact.eventId) : null;
                if (this._isProtectedBaselineEvent(ev)) continue;
                if (removedFactIds.has(fId) || edge.learnedAtMsg >= minFloor) {
                    npcEdges.delete(fId);
                }
            }
        }
        for (const k of [...this.messagePresence.keys()]) {
            if (k >= minFloor) this.messagePresence.delete(k);
        }
        for (const k of [...this.coveredFloors.keys()]) {
            if (k >= minFloor || pairedFloorsToClear.has(k)) this.coveredFloors.delete(k);
        }
        for (const k of [...this.swipeBranches.keys()]) {
            if (k >= minFloor) this.swipeBranches.delete(k);
        }
        for (const [npcId, fieldMap] of [...this.statusOverrides.entries()]) {
            if (!fieldMap || typeof fieldMap !== 'object') {
                this.statusOverrides.delete(npcId);
                continue;
            }
            for (const field of STATUS_FIELDS) {
                const ov = fieldMap[field];
                if (!ov || typeof ov !== 'object') continue;
                const fl = Number(ov.floor);
                if (Number.isFinite(fl) && fl >= minFloor) {
                    delete fieldMap[field];
                }
            }
            if (Object.keys(fieldMap).length === 0) {
                this.statusOverrides.delete(npcId);
            }
        }
        for (const [key, ov] of [...this.relationOverrides.entries()]) {
            if (!ov || typeof ov !== 'object') {
                this.relationOverrides.delete(key);
                continue;
            }
            const fl = Number(ov.floor);
            if (Number.isFinite(fl) && fl >= minFloor) {
                this.relationOverrides.delete(key);
            }
        }
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
    }

    removeFact(factId) {
        const fact = this.resolveFactRef(factId);
        if (!fact) return false;
        if (fact.isEpisode) {
            return this.unconsolidateEpisode(fact.id);
        }
        if (fact.consolidatedInto) {
            const parent = this.facts.get(fact.consolidatedInto);
            if (parent && parent.isEpisode && Array.isArray(parent.childFactIds)) {
                parent.childFactIds = parent.childFactIds.filter(cid => cid !== fact.id);
            }
        }
        this.facts.delete(fact.id);
        for (const npcEdges of this.knowledgeEdges.values()) {
            npcEdges.delete(fact.id);
        }
        this.rebuildDerivedIndexes();
        return true;
    }

    revokeKnowledge(npcId, factId) {
        const resolvedNpc = this.resolveNpcId(npcId);
        const fact = this.resolveFactRef(factId);
        const targetId = fact?.id ?? factId;
        const npcEdges = this.knowledgeEdges.get(resolvedNpc);
        if (!npcEdges) return false;
        const deleted = npcEdges.delete(targetId);
        if (fact?.isEpisode && Array.isArray(fact.childFactIds)) {
            for (const cid of fact.childFactIds) {
                npcEdges.delete(cid);
            }
        }
        return deleted;
    }

    /**
     * 将检索结果格式化为注入模型的双界认知边界 XML 提示词块
     */
    buildEpistemicPrompt({ npcId, activeFacts = [], coreFacts = [], historicalFacts = [], maxPromptChars = 3200, currentMsgId, userName = '', userNames = null }) {
        const resolvedNpc = this.resolveNpcId(npcId);
        if (this.archivedNpcs.has(resolvedNpc)) return '';
        const npcEdges = this.knowledgeEdges.get(resolvedNpc);
        const enrichForSort = (item) => {
            const fact = this.facts.get(item.factId);
            const edge = npcEdges?.get(item.factId);
            const isStandingConvention = Boolean(
                item.isStandingConvention ||
                this.isStandingAddressOrVowFact(fact, item.effectiveText)
            );
            return {
                item: isStandingConvention ? { ...item, isStandingConvention: true } : item,
                fact: fact || {
                    id: item.factId,
                    messageId: item.messageId,
                    orderIndex: item.orderIndex ?? 0,
                    timestamp: item.timestamp
                },
                edge: edge || { learnedAtMsg: item.learnedAtMsg }
            };
        };

        const coreById = new Map();
        for (const item of coreFacts) {
            if (item?.factId) coreById.set(item.factId, item);
        }
        for (const item of activeFacts) {
            if ((item?.isCore || item?.isStandingConvention) && item?.factId && !coreById.has(item.factId)) {
                coreById.set(item.factId, item);
            }
        }
        const coreIdSet = new Set(coreById.keys());
        const enrichedCore = [...coreById.values()].map(enrichForSort);
        const sortCorePriority = (a, b) => (
            (Number(Boolean(b.item?.isStandingConvention)) - Number(Boolean(a.item?.isStandingConvention))) ||
            ((b.fact?.messageId ?? 0) - (a.fact?.messageId ?? 0)) ||
            ((b.fact?.orderIndex ?? 0) - (a.fact?.orderIndex ?? 0)) ||
            ((b.item?.score ?? 0) - (a.item?.score ?? 0))
        );
        const prioritizedCore = enrichedCore.slice().sort(sortCorePriority);
        const sortedActive = activeFacts.filter(item => !coreIdSet.has(item?.factId)).map(enrichForSort).sort(compareFactsChronologically);
        const sortedHist = historicalFacts.map(enrichForSort).sort(compareFactsChronologically);

        const formatSource = (f) => {
            if (f.sourceType === 'WORLD_BOOK') return OPENING_MEMORY_LABEL;
            if (f.sourceType === 'ACTOR') return '亲身经历';
            if (f.sourceType === 'WITNESS') return '亲眼目击';
            if (f.sourceType === 'INFERRED') return '据本人线索推测，尚待证实';
            if (f.sourceType === 'RUMOR_FALSE') return `轻信传言(来自${f.sourceNpc || '他人'})`;
            return `听【${f.sourceNpc || '他人'}】转述(可信度${Math.round((f.confidence ?? 0.8) * 100)}%)`;
        };

        const currentStoryTime = this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '';
        const currentFloor = Number.isInteger(this.timeAnchor?.currentFloor) ? this.timeAnchor.currentFloor : null;

        const formatLine = ({ item: f, fact, edge }, i, prefix = '') => {
            const hopTag = f.isHopExpanded ? ' [关联记忆]' : '';
            const isStanding = Boolean(f.isStandingConvention);
            const isSecret = Boolean(f.isSecret || fact?.isSecret);
            const standingTag = isStanding ? (isSecret ? ' [私密称呼约定]' : ' [称呼约定]') : '';
            const shortId = f.shortId || fact?.shortId || f.factId;
            const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor);
            const conflictNote = f.conflictRumor
                ? `（注：后续曾听闻来自 ${f.conflictRumor.sourceNpc || '他人'} 的冲突传言：“${f.conflictRumor.distortedContent}”，与本人亲历不符/真伪存疑）`
                : '';
            return escapeXmlCloseTags(`${prefix}${i + 1}. [${timeLabel} | ${formatSource(f)}${hopTag}${standingTag} | id=${shortId}] ${f.effectiveText}${conflictNote}`);
        };

        const timelineHeader = this.timeAnchor?.baseLabel
            ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(this.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
            : '';

        const header = [
            `<epistemic_long_term_memory character="${escapeXmlCloseTags(resolvedNpc)}">`,
            `【当前发言角色】：${escapeXmlCloseTags(resolvedNpc)}`,
            ...(timelineHeader ? [timelineHeader] : []),
            `【${escapeXmlCloseTags(resolvedNpc)} 的当前有效认知子图（按事件发生先后从早到晚排列，越靠后越新）】：`
        ].join('\n');

        const footer = [
            `【双界认知边界铁律】：`,
            `1. 自身公开设定、常识与日常交谈可自然延续，未进入本轮检索的日常细节不必强演失忆。`,
            `2. 凡未出现在上述认知子图及本人亲历上下文中的他人私密行动、暗格口令或不在场事件，${escapeXmlCloseTags(resolvedNpc)} 一律不知情；严禁凭世界书或他人视角脑补泄密。`,
            `3. 在本人得到新证据前，按最后获知的状态行动；仅作内部认知边界约束，严禁在故事正文中机械解释为何知情或不知情。`,
            `</epistemic_long_term_memory>`
        ].join('\n');

        const selectedCore = [];
        const selectedActive = [];
        const selectedHist = [];
        const budget = Math.max(400, maxPromptChars - header.length - footer.length - 40);
        let used = 0;

        const upToFloor = Number.isFinite(Number(currentMsgId)) ? Number(currentMsgId) : Infinity;
        const relationContent = this._formatProtagonistRelationLine(resolvedNpc, { upToFloor, userName, userNames });
        const relationLine = relationContent ? escapeXmlCloseTags(`【当前对主角关系】${relationContent}`) : '';
        let relationBlock = '';
        if (relationLine && used + relationLine.length + 1 <= budget) {
            relationBlock = relationLine;
            used += relationLine.length + 1;
        }

        const coreTitle = '【⭐ 核心记忆（常驻置顶）】：';
        if (prioritizedCore.length > 0) {
            const coreCap = Math.min(900, Math.floor(maxPromptChars * 0.32));
            let coreUsed = coreTitle.length;
            const pickedEntries = [];
            for (let i = 0; i < prioritizedCore.length; i++) {
                const probeLine = formatLine(prioritizedCore[i], i, '⭐ ');
                if ((coreUsed + probeLine.length + 1 <= coreCap || pickedEntries.length === 0) && used + coreUsed + probeLine.length + 1 <= budget) {
                    pickedEntries.push(prioritizedCore[i]);
                    coreUsed += probeLine.length + 1;
                } else if (prioritizedCore[i].item?.isStandingConvention) {
                    continue;
                } else {
                    break;
                }
            }
            pickedEntries.sort(compareFactsChronologically);
            for (let i = 0; i < pickedEntries.length; i++) {
                selectedCore.push(formatLine(pickedEntries[i], i, '⭐ '));
            }
            if (selectedCore.length > 0) {
                const hasStanding = pickedEntries.some(e => Boolean(e.item?.isStandingConvention));
                if (hasStanding && used + coreUsed + STANDING_CONVENTION_TIP.length + 1 <= budget) {
                    selectedCore.push(STANDING_CONVENTION_TIP);
                    coreUsed += STANDING_CONVENTION_TIP.length + 1;
                }
                used += coreUsed + 1;
            }
        }

        let drillBudgetUsed = 0;
        const MAX_DRILL_BUDGET = 320;
        for (let i = 0; i < sortedActive.length; i++) {
            const line = formatLine(sortedActive[i], i);
            if (used + line.length + 1 <= budget || (selectedActive.length === 0 && selectedCore.length === 0)) {
                selectedActive.push(line);
                used += line.length + 1;
                const details = sortedActive[i]?.item?.drilledDetails;
                if (Array.isArray(details) && details.length > 0) {
                    for (const dc of details) {
                        const dShortId = dc.shortId || dc.factId;
                        const dLine = escapeXmlCloseTags(`  ↳ [细节补充 · 第${dc.messageId}楼 | id=${dShortId}] ${dc.effectiveText}`);
                        if (drillBudgetUsed + dLine.length <= MAX_DRILL_BUDGET && used + dLine.length + 1 <= budget) {
                            selectedActive.push(dLine);
                            used += dLine.length + 1;
                            drillBudgetUsed += dLine.length + 1;
                        }
                    }
                }
            } else {
                break;
            }
        }

        const histTitle = '\n【该角色已知晓的过往旧状态（按发生先后从早到晚排列，已被新事实取代）】：';
        if (sortedHist.length > 0 && used + histTitle.length < budget) {
            used += histTitle.length;
            for (let i = 0; i < sortedHist.length; i++) {
                const { item, fact, edge } = sortedHist[i];
                const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor);
                const line = escapeXmlCloseTags(`${i + 1}. [旧记忆@${timeLabel}] ${item.effectiveText}`);
                if (used + line.length + 1 <= budget) {
                    selectedHist.push(line);
                    used += line.length + 1;
                } else {
                    break;
                }
            }
        }

        const coreBlock = selectedCore.length ? `${coreTitle}\n${selectedCore.join('\n')}` : '';
        const activeBlock = selectedActive.length ? selectedActive.join('\n') : (selectedCore.length ? '' : '（暂无与当前话题相关的已知事实）');
        const historyBlock = selectedHist.length ? `${histTitle}\n${selectedHist.join('\n')}` : '';

        return [header, relationBlock, coreBlock, activeBlock, historyBlock, footer].filter(Boolean).join('\n');
    }

    async buildSceneEpistemicPrompt(sceneNpcs = [], currentMsgId, queryText = '', options = {}) {
        const { topK = 8, maxPromptChars = 3600, visibleFullFloors = null, querySpec = null, userName = '', userNames = null } = options;
        const npcs = [...new Set(sceneNpcs.map(n => this.resolveNpcId(n)).filter(n => n && !this.archivedNpcs.has(n)))];

        const upToFloor = Number.isFinite(Number(currentMsgId)) ? Number(currentMsgId) : Infinity;
        const statusSnapshot = this.getEffectiveStatusSnapshot({
            upToFloor,
            protagonistName: userName,
            userNames,
            includeCoreFacts: false
        });
        const relationLineByNpc = new Map();
        for (const npc of npcs) {
            const relContent = this._formatProtagonistRelationLine(npc, {
                upToFloor,
                userName,
                userNames,
                snapshot: statusSnapshot
            });
            if (relContent) {
                relationLineByNpc.set(npc, escapeXmlCloseTags(`【当前对主角关系】${relContent}`));
            }
        }

        const safeQueryText = typeof queryText === 'string' ? queryText : '';
        const factHolders = new Map(); // groupKey -> { factId, holders: Set<npc>, items: Map<npc, item> }
        for (const npc of npcs) {
            const res = await this.retrieveContextForNpc({
                npcId: npc,
                queryText: safeQueryText,
                querySpec,
                currentMsgId,
                topK,
                visibleFullFloors
            });
            const npcEdges = this.knowledgeEdges.get(npc);
            const seenNpcFacts = new Set();
            const combinedItems = [...(res.coreFacts || []), ...(res.activeFacts || [])];
            for (const item of combinedItems) {
                if (!item?.factId || seenNpcFacts.has(item.factId)) continue;
                seenNpcFacts.add(item.factId);
                const fact = this.facts.get(item.factId);
                const edge = npcEdges?.get(item.factId);
                const normalizedText = typeof item.effectiveText === 'string' ? item.effectiveText.trim() : '';
                const canonicalText = typeof fact?.content === 'string' ? fact.content.trim() : '';
                const isDistorted = Boolean(
                    edge?.distortedContent &&
                    typeof edge.distortedContent === 'string' &&
                    edge.distortedContent.trim() !== canonicalText
                );
                const isPrivateOnly = (
                    item.sourceType === 'RUMOR_FALSE' ||
                    item.sourceType === 'INFERRED' ||
                    isDistorted ||
                    Boolean(item.conflictRumor)
                );
                const groupKey = isPrivateOnly
                    ? `private::${npc}::${item.factId}`
                    : `shared::${item.factId}::${normalizedText}`;
                if (!factHolders.has(groupKey)) {
                    factHolders.set(groupKey, { factId: item.factId, holders: new Set(), items: new Map() });
                }
                const entry = factHolders.get(groupKey);
                entry.holders.add(npc);
                entry.items.set(npc, item);
            }
        }

        const sharedEntries = [];
        const privateEntriesByNpc = new Map();
        for (const [, { factId, holders, items }] of factHolders) {
            const fact = this.facts.get(factId);
            if (holders.size >= 2) {
                const sample = items.values().next().value;
                const maxScore = Math.max(...[...items.values()].map(it => it.score || 0));
                const isCore = [...items.values()].some(it => Boolean(it.isCore || it.isStandingConvention));
                const isStandingConvention = [...items.values()].some(it => Boolean(it.isStandingConvention)) || this.isStandingAddressOrVowFact(fact, sample.effectiveText);
                const isSecret = Boolean(fact?.isSecret) || [...items.values()].some(it => Boolean(it.isSecret));
                const sharedDetails = [];
                const seenDetailIds = new Set();
                for (const it of items.values()) {
                    if (!Array.isArray(it.drilledDetails)) continue;
                    for (const dc of it.drilledDetails) {
                        if (seenDetailIds.has(dc.factId)) continue;
                        seenDetailIds.add(dc.factId);
                        const childFact = this.facts.get(dc.factId);
                        let allHoldersSafe = true;
                        for (const hNpc of holders) {
                            const hEdge = this.knowledgeEdges.get(hNpc)?.get(dc.factId);
                            if (!hEdge || hEdge.distortedContent || hEdge.conflictRumor ||
                                hEdge.sourceType === 'RUMOR_FALSE' || hEdge.sourceType === 'INFERRED' ||
                                (hEdge.learnedAtMsg ?? childFact?.messageId ?? 0) > currentMsgId) {
                                allHoldersSafe = false;
                                break;
                            }
                        }
                        if (allHoldersSafe) {
                            sharedDetails.push(dc);
                        } else {
                            for (const hNpc of holders) {
                                const hEdge = this.knowledgeEdges.get(hNpc)?.get(dc.factId);
                                if (!hEdge || (hEdge.learnedAtMsg ?? childFact?.messageId ?? 0) > currentMsgId) continue;
                                if (!privateEntriesByNpc.has(hNpc)) privateEntriesByNpc.set(hNpc, []);
                                const list = privateEntriesByNpc.get(hNpc);
                                if (!list.some(pe => pe.factId === dc.factId)) {
                                    list.push({
                                        factId: dc.factId,
                                        item: {
                                            ...dc,
                                            effectiveText: hEdge.distortedContent || childFact?.content || dc.effectiveText,
                                            sourceType: hEdge.sourceType,
                                            sourceNpc: hEdge.sourceNpc,
                                            confidence: hEdge.confidence,
                                            ...(hEdge.conflictRumor && { conflictRumor: hEdge.conflictRumor })
                                        },
                                        score: it.score || 0,
                                        isCore: Boolean(childFact?.isCore),
                                        fact: childFact || { id: dc.factId, messageId: dc.messageId, orderIndex: dc.orderIndex ?? 0, timestamp: dc.timestamp },
                                        edge: hEdge
                                    });
                                }
                            }
                        }
                    }
                }
                sharedEntries.push({
                    factId,
                    holders,
                    items,
                    sample,
                    maxScore,
                    isCore,
                    isStandingConvention,
                    isSecret,
                    ...(sharedDetails.length ? { drilledDetails: sharedDetails } : {}),
                    fact: fact || { id: factId, messageId: sample.messageId, orderIndex: sample.orderIndex ?? 0, timestamp: sample.timestamp },
                    edge: null
                });
            } else {
                const onlyNpc = [...holders][0];
                const item = items.get(onlyNpc);
                const edge = this.knowledgeEdges.get(onlyNpc)?.get(factId) || { learnedAtMsg: item.learnedAtMsg };
                if (!privateEntriesByNpc.has(onlyNpc)) privateEntriesByNpc.set(onlyNpc, []);
                const isStandingConvention = Boolean(item.isStandingConvention || this.isStandingAddressOrVowFact(fact, item.effectiveText));
                const isSecret = Boolean(item.isSecret || fact?.isSecret);
                privateEntriesByNpc.get(onlyNpc).push({
                    factId,
                    item,
                    score: item.score || 0,
                    isCore: Boolean(item.isCore || isStandingConvention),
                    isStandingConvention,
                    isSecret,
                    ...(Array.isArray(item.drilledDetails) && item.drilledDetails.length ? { drilledDetails: item.drilledDetails } : {}),
                    fact: fact || { id: factId, messageId: item.messageId, orderIndex: item.orderIndex ?? 0, timestamp: item.timestamp },
                    edge
                });
            }
        }

        const currentStoryTime = this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '';
        const currentFloor = Number.isInteger(this.timeAnchor?.currentFloor) ? this.timeAnchor.currentFloor : null;

        const formatScenePrivateSource = (item) => {
            if (item.sourceType === 'WORLD_BOOK') return ' | ' + OPENING_MEMORY_LABEL;
            if (item.sourceType === 'INFERRED') return ' | 据本人线索推测，尚待证实';
            if (item.sourceType === 'RUMOR_FALSE') return ` | 轻信传言(来自${item.sourceNpc || '他人'})`;
            if (item.sourceType === 'HEARSAY') return ` | 听【${item.sourceNpc || '他人'}】转述(可信度${Math.round((item.confidence ?? 0.8) * 100)}%)`;
            return '';
        };

        let sceneDrillBudgetUsed = 0;
        const MAX_SCENE_DRILL_BUDGET = 320;
        const formatDrilledDetailLines = (details) => {
            if (!Array.isArray(details) || !details.length) return [];
            const out = [];
            for (const dc of details) {
                const dShortId = dc.shortId || dc.factId;
                const dLine = escapeXmlCloseTags(`  ↳ [细节补充 · 第${dc.messageId}楼 | id=${dShortId}] ${dc.effectiveText}`);
                if (sceneDrillBudgetUsed + dLine.length <= MAX_SCENE_DRILL_BUDGET) {
                    out.push(dLine);
                    sceneDrillBudgetUsed += dLine.length + 1;
                }
            }
            return out;
        };

        const formatSingleSharedLine = ({ factId, holders, items, sample, isCore, isStandingConvention, isSecret, drilledDetails, fact, edge }) => {
            const shortId = sample.shortId || fact?.shortId || factId;
            const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor);
            const itemList = [...items.values()];
            const hasWorldBook = itemList.some(it => it.sourceType === 'WORLD_BOOK');
            const allHearsay = itemList.length > 0 && itemList.every(it => it.sourceType === 'HEARSAY');
            const source = hasWorldBook
                ? ' | ' + OPENING_MEMORY_LABEL
                : (allHearsay ? ' | 听闻转述' : '');
            const standingTag = isStandingConvention ? (isSecret ? ' [私密称呼约定]' : ' [称呼约定]') : '';
            const coreMark = isCore ? '⭐ ' : '';
            const mainLine = escapeXmlCloseTags(`- ${coreMark}[${timeLabel}${source}${standingTag} | ${[...holders].join('、')} 共知 | id=${shortId}] ${sample.effectiveText}`);
            const detailLines = formatDrilledDetailLines(drilledDetails);
            return detailLines.length ? [mainLine, ...detailLines].join('\n') : mainLine;
        };

        const formatSinglePrivateLine = ({ factId, item, isCore, isStandingConvention, isSecret, drilledDetails, fact, edge }) => {
            const shortId = item.shortId || fact?.shortId || factId;
            const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor);
            const source = formatScenePrivateSource(item);
            const standingTag = isStandingConvention ? (isSecret ? ' [私密称呼约定]' : ' [称呼约定]') : '';
            const conflictNote = item.conflictRumor
                ? `（注：后续曾听闻来自 ${item.conflictRumor.sourceNpc || '他人'} 的冲突传言：“${item.conflictRumor.distortedContent}”，与本人亲历不符/真伪存疑）`
                : '';
            const coreMark = isCore ? '⭐ ' : '';
            const mainLine = escapeXmlCloseTags(`- ${coreMark}[${timeLabel}${source}${standingTag} | id=${shortId}] ${item.effectiveText}${conflictNote}`);
            const detailLines = formatDrilledDetailLines(drilledDetails || item?.drilledDetails);
            return detailLines.length ? [mainLine, ...detailLines].join('\n') : mainLine;
        };

        const compareSceneEntries = (a, b) => (
            (Number(Boolean(b.isStandingConvention)) - Number(Boolean(a.isStandingConvention))) ||
            (Number(Boolean(b.isCore)) - Number(Boolean(a.isCore))) ||
            compareFactsChronologically(a, b)
        );
        sharedEntries.sort(compareSceneEntries);
        const sharedLines = sharedEntries.map(formatSingleSharedLine);

        const privateByNpc = new Map();
        for (const [onlyNpc, entries] of privateEntriesByNpc) {
            entries.sort(compareSceneEntries);
            privateByNpc.set(onlyNpc, entries.map(formatSinglePrivateLine));
        }

        const timelineHeader = this.timeAnchor?.baseLabel
            ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(this.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
            : '';
        const header = [
            `<epistemic_long_term_memory scene_npcs="${escapeXmlCloseTags(npcs.join(','))}">`,
            ...(timelineHeader ? [timelineHeader] : [])
        ].join('\n');
        const footer = [
            `【多角色群像知情边界】：`,
            `1. 仅上方标注的共知事实可由同场知情角色自然呼应；<private_memory> 内事实仅限对应角色本人知晓，其余角色严禁借用。`,
            `2. 所有记忆均已按事件发生先后从早到晚排列（越靠后越新）；仅作内部认知边界约束，严禁在故事正文中机械解释为何知情或不知情。`,
            `</epistemic_long_term_memory>`
        ].join('\n');

        let budget = Math.max(400, maxPromptChars - header.length - footer.length - 40);

        const fullSharedBlock = sharedLines.length
            ? ['【同场角色共有事实（按发生先后从早到晚排列）】：', ...sharedLines].join('\n')
            : '';
        const fullPrivateBlocks = [];
        for (const npc of npcs) {
            const lines = privateByNpc.get(npc) || [];
            const relLine = relationLineByNpc.get(npc) || '';
            if (lines.length || relLine) {
                const innerLines = relLine ? [relLine, ...lines] : lines;
                fullPrivateBlocks.push(`<private_memory of="${escapeXmlCloseTags(npc)}">\n${innerLines.join('\n')}\n</private_memory>`);
            }
        }
        const fullBodyLen = [fullSharedBlock, ...fullPrivateBlocks].filter(Boolean).join('\n').length;

        const bodyParts = [];
        if (fullBodyLen <= budget) {
            if (fullSharedBlock) {
                bodyParts.push(fullSharedBlock);
                budget -= fullSharedBlock.length + 1;
            }
            for (const block of fullPrivateBlocks) {
                bodyParts.push(block);
                budget -= block.length + 1;
            }
        } else {
            const getLocation = (fact) => (this.events.get(fact?.eventId)?.location || '').trim();
            const isSameDay = (fA, fB) => {
                if ((fA?.messageId ?? -999) === (fB?.messageId ?? -998)) return true;
                const curYear = parseStoryDayKey(currentStoryTime)?.year ?? null;
                const dA = parseStoryDayKey(fA?.timestamp, curYear);
                const dB = parseStoryDayKey(fB?.timestamp, curYear);
                if (dA && dB && dA.kind === dB.kind) {
                    if (dA.kind === 'day') return dA.day === dB.day;
                    return dA.epochDays === dB.epochDays;
                }
                if (currentStoryTime && fA?.timestamp && fB?.timestamp) {
                    const rA = formatRelativeTimeOffset(fA.timestamp, currentStoryTime, { factFloor: fA.messageId, currentFloor });
                    const rB = formatRelativeTimeOffset(fB.timestamp, currentStoryTime, { factFloor: fB.messageId, currentFloor });
                    if (rA && rB) return rA === rB || (rA.startsWith('今天') && rB.startsWith('今天'));
                }
                return false;
            };
            const isSameLocation = (locA, locB) => {
                if (!locA || !locB) return false;
                if (locA === locB) return true;
                return locA.length >= 2 && locB.length >= 2 && (locA.includes(locB) || locB.includes(locA));
            };
            const canMergeCluster = (prev, next, isShared) => {
                if (prev.fact?.isEpisode || next.fact?.isEpisode) return false;
                if (prev.drilledDetails?.length || next.drilledDetails?.length ||
                    prev.item?.drilledDetails?.length || next.item?.drilledDetails?.length) return false;
                if (Boolean(prev.isCore) !== Boolean(next.isCore)) return false;
                if (Boolean(prev.isStandingConvention) !== Boolean(next.isStandingConvention)) return false;
                const fA = prev.fact;
                const fB = next.fact;
                if (Math.abs((fA?.messageId ?? 0) - (fB?.messageId ?? 0)) > 8) return false;
                if (isShared) {
                    const hA = [...prev.holders].sort().join('\0');
                    const hB = [...next.holders].sort().join('\0');
                    if (hA !== hB) return false;
                } else {
                    if (prev.item.conflictRumor || next.item.conflictRumor) return false;
                    if (prev.item.sourceType !== next.item.sourceType) return false;
                    if ((prev.item.sourceNpc || '') !== (next.item.sourceNpc || '')) return false;
                }
                return isSameDay(fA, fB) && isSameLocation(getLocation(fA), getLocation(fB));
            };
            const formatClustered = (entries, isShared) => {
                const sorted = entries.slice().sort(compareSceneEntries);
                const clusters = [];
                for (const entry of sorted) {
                    const lastCluster = clusters[clusters.length - 1];
                    if (lastCluster && canMergeCluster(lastCluster[lastCluster.length - 1], entry, isShared)) {
                        lastCluster.push(entry);
                    } else {
                        clusters.push([entry]);
                    }
                }
                return clusters.map(cluster => {
                    if (cluster.length === 1) {
                        return isShared ? formatSingleSharedLine(cluster[0]) : formatSinglePrivateLine(cluster[0]);
                    }
                    const first = cluster[0];
                    const coreMark = first.isCore ? '⭐ ' : '';
                    const loc = getLocation(first.fact);
                    const timeLabel = formatChronologicalLabel(first.fact, first.edge, currentStoryTime, currentFloor);
                    const subItems = cluster.map(e => {
                        const sid = (isShared ? e.sample.shortId : e.item.shortId) || e.fact?.shortId || e.factId;
                        const txt = isShared ? e.sample.effectiveText : e.item.effectiveText;
                        return `${txt}（id=${sid}）`;
                    }).join('；');
                    if (isShared) {
                        const itemList = cluster.flatMap(e => [...e.items.values()]);
                        const hasWorldBook = itemList.some(it => it.sourceType === 'WORLD_BOOK');
                        const allHearsay = itemList.length > 0 && itemList.every(it => it.sourceType === 'HEARSAY');
                        const source = hasWorldBook ? ' | ' + OPENING_MEMORY_LABEL : (allHearsay ? ' | 听闻转述' : '');
                        return escapeXmlCloseTags(`- ${coreMark}[${timeLabel}${loc ? ' · ' + loc : ''}${source} | ${[...first.holders].join('、')} 共知] ${subItems}`);
                    }
                    const source = formatScenePrivateSource(first.item);
                    return escapeXmlCloseTags(`- ${coreMark}[${timeLabel}${loc ? ' · ' + loc : ''}${source}] ${subItems}`);
                });
            };
            const renderSceneBody = (selShared, selPrivByNpc) => {
                sceneDrillBudgetUsed = 0;
                const parts = [];
                if (selShared.length) {
                    parts.push(['【同场角色共有事实（按发生先后从早到晚排列）】：', ...formatClustered(selShared, true)].join('\n'));
                }
                for (const npc of npcs) {
                    const list = selPrivByNpc.get(npc) || [];
                    const relLine = relationLineByNpc.get(npc) || '';
                    if (list.length || relLine) {
                        const innerLines = [];
                        if (relLine) innerLines.push(relLine);
                        if (list.length) innerLines.push(...formatClustered(list, false));
                        parts.push(`<private_memory of="${escapeXmlCloseTags(npc)}">\n${innerLines.join('\n')}\n</private_memory>`);
                    }
                }
                return parts;
            };

            const resolvedUserName = userName ? this.resolveNpcId(userName) : '';
            const privNpcs = [...privateEntriesByNpc.keys()];
            const orderedPrivNpcs = resolvedUserName && privNpcs.includes(resolvedUserName)
                ? [...privNpcs.filter(n => n !== resolvedUserName), resolvedUserName]
                : privNpcs;

            const selectedShared = [];
            const selectedPrivateByNpc = new Map();
            for (const npc of orderedPrivNpcs) {
                selectedPrivateByNpc.set(npc, []);
            }

            // 1. 核心记忆最高优先级预选（占用最多 32% 预算；称呼约定独立保活槽 <=4 优先于普通核心 <=6）
            const coreCap = Math.floor(budget * 0.32);
            const selectedCoreIds = new Set();
            const sortCoreNewest = (a, b) => (
                (Number(Boolean(b.isStandingConvention)) - Number(Boolean(a.isStandingConvention))) ||
                ((b.fact?.messageId ?? 0) - (a.fact?.messageId ?? 0)) ||
                ((b.fact?.orderIndex ?? 0) - (a.fact?.orderIndex ?? 0)) ||
                ((b.maxScore ?? b.score ?? 0) - (a.maxScore ?? a.score ?? 0))
            );
            const splitStandingAndCore = (entries) => {
                const standing = entries.filter(e => e.isStandingConvention).sort(sortCoreNewest).slice(0, 4);
                const regular = entries.filter(e => e.isCore && !e.isStandingConvention).sort(sortCoreNewest).slice(0, 6);
                return { standing, regular };
            };
            const sharedSplit = splitStandingAndCore(sharedEntries);
            const privStandingPools = new Map();
            const privStandingCursors = new Map();
            const privRegularPools = new Map();
            const privRegularCursors = new Map();
            for (const npc of orderedPrivNpcs) {
                const split = splitStandingAndCore(privateEntriesByNpc.get(npc) || []);
                privStandingPools.set(npc, split.standing);
                privStandingCursors.set(npc, 0);
                privRegularPools.set(npc, split.regular);
                privRegularCursors.set(npc, 0);
            }

            const pickSharedCandidates = (cands) => {
                for (const sCore of cands) {
                    const candidateShared = [...selectedShared, sCore];
                    const len = renderSceneBody(candidateShared, selectedPrivateByNpc).join('\n').length;
                    const totalSelected = selectedShared.length + [...selectedPrivateByNpc.values()].reduce((sum, arr) => sum + arr.length, 0);
                    if (len <= coreCap || (totalSelected === 0 && len <= budget)) {
                        selectedShared.push(sCore);
                        selectedCoreIds.add(`shared::${sCore.factId}`);
                    }
                }
            };
            const pickPrivRoundRobin = (pools, cursors) => {
                let coreProgress = true;
                while (coreProgress) {
                    coreProgress = false;
                    for (const npc of orderedPrivNpcs) {
                        const pool = pools.get(npc);
                        let idx = cursors.get(npc);
                        while (idx < pool.length) {
                            const cand = pool[idx++];
                            const nextList = [...selectedPrivateByNpc.get(npc), cand];
                            const nextPrivMap = new Map(selectedPrivateByNpc);
                            nextPrivMap.set(npc, nextList);
                            const len = renderSceneBody(selectedShared, nextPrivMap).join('\n').length;
                            const totalSelected = selectedShared.length + [...selectedPrivateByNpc.values()].reduce((sum, arr) => sum + arr.length, 0);
                            if (len <= coreCap || (totalSelected === 0 && len <= budget)) {
                                selectedPrivateByNpc.set(npc, nextList);
                                selectedCoreIds.add(`priv::${npc}::${cand.factId}`);
                                coreProgress = true;
                                break;
                            }
                        }
                        cursors.set(npc, idx);
                    }
                }
            };

            // 先纳入所有称呼约定（共享 + 私有），再纳入普通核心记忆
            pickSharedCandidates(sharedSplit.standing);
            pickPrivRoundRobin(privStandingPools, privStandingCursors);
            pickSharedCandidates(sharedSplit.regular);
            pickPrivRoundRobin(privRegularPools, privRegularCursors);

            // 2. 遥远历史两阶段 45% 软上限判定
            const hasVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
            let latestHiddenFloor = -Infinity;
            if (hasVisibleFilter) {
                for (const e of sharedEntries) {
                    if (!visibleFullFloors.has(e.fact?.messageId) && Number.isFinite(e.fact?.messageId) && e.fact.messageId > latestHiddenFloor) {
                        latestHiddenFloor = e.fact.messageId;
                    }
                }
                for (const list of privateEntriesByNpc.values()) {
                    for (const e of list) {
                        if (!visibleFullFloors.has(e.fact?.messageId) && Number.isFinite(e.fact?.messageId) && e.fact.messageId > latestHiddenFloor) {
                            latestHiddenFloor = e.fact.messageId;
                        }
                    }
                }
            }
            const useAncientSoftCap = hasVisibleFilter && latestHiddenFloor >= 35;
            const ancientThreshold = latestHiddenFloor - 30;
            const isAncientNonCore = (e) => useAncientSoftCap && !e.isCore && Number.isFinite(e.fact?.messageId) && e.fact.messageId < ancientThreshold;
            const coreUsedLen = renderSceneBody(selectedShared, selectedPrivateByNpc).join('\n').length;
            const ancientCap = useAncientSoftCap ? Math.floor(Math.max(0, budget - coreUsedLen) * 0.45) : Infinity;
            let ancientUsedChars = 0;

            const sharedCap = Math.floor(budget * 0.50);
            const sharedByScore = sharedEntries
                .filter(e => !selectedCoreIds.has(`shared::${e.factId}`))
                .sort((a, b) => b.maxScore - a.maxScore || compareFactsChronologically(a, b));
            const remainingShared = [];
            const deferredAncientShared = [];
            for (const sEntry of sharedByScore) {
                const prevLen = renderSceneBody(selectedShared, selectedPrivateByNpc).join('\n').length;
                const candidateShared = [...selectedShared, sEntry];
                const blockLen = ['【同场角色共有事实（按发生先后从早到晚排列）】：', ...formatClustered(candidateShared, true)].join('\n').length;
                if (blockLen <= sharedCap) {
                    if (isAncientNonCore(sEntry)) {
                        const nextLen = renderSceneBody(candidateShared, selectedPrivateByNpc).join('\n').length;
                        const delta = Math.max(0, nextLen - prevLen);
                        if (ancientUsedChars + delta > ancientCap) {
                            deferredAncientShared.push(sEntry);
                            continue;
                        }
                        ancientUsedChars += delta;
                    }
                    selectedShared.push(sEntry);
                } else {
                    remainingShared.push(sEntry);
                }
            }

            const privPools = new Map();
            const privCursors = new Map();
            const deferredAncientPrivByNpc = new Map();
            for (const npc of orderedPrivNpcs) {
                const sorted = (privateEntriesByNpc.get(npc) || [])
                    .filter(e => !selectedCoreIds.has(`priv::${npc}::${e.factId}`))
                    .sort((a, b) => b.score - a.score || compareFactsChronologically(a, b));
                privPools.set(npc, sorted);
                privCursors.set(npc, 0);
                deferredAncientPrivByNpc.set(npc, []);
            }

            let madeProgress = true;
            while (madeProgress) {
                madeProgress = false;
                for (const npc of orderedPrivNpcs) {
                    const pool = privPools.get(npc);
                    let idx = privCursors.get(npc);
                    while (idx < pool.length) {
                        const cand = pool[idx];
                        idx++;
                        const prevLen = renderSceneBody(selectedShared, selectedPrivateByNpc).join('\n').length;
                        const nextList = [...selectedPrivateByNpc.get(npc), cand];
                        const nextPrivMap = new Map(selectedPrivateByNpc);
                        nextPrivMap.set(npc, nextList);
                        const renderedLen = renderSceneBody(selectedShared, nextPrivMap).join('\n').length;
                        if (renderedLen <= budget) {
                            if (isAncientNonCore(cand)) {
                                const delta = Math.max(0, renderedLen - prevLen);
                                if (ancientUsedChars + delta > ancientCap) {
                                    deferredAncientPrivByNpc.get(npc).push(cand);
                                    continue;
                                }
                                ancientUsedChars += delta;
                            }
                            selectedPrivateByNpc.set(npc, nextList);
                            madeProgress = true;
                            break;
                        }
                    }
                    privCursors.set(npc, idx);
                }
            }

            for (const sEntry of remainingShared) {
                const prevLen = renderSceneBody(selectedShared, selectedPrivateByNpc).join('\n').length;
                const candidateShared = [...selectedShared, sEntry];
                const renderedLen = renderSceneBody(candidateShared, selectedPrivateByNpc).join('\n').length;
                if (renderedLen <= budget) {
                    if (isAncientNonCore(sEntry)) {
                        const delta = Math.max(0, renderedLen - prevLen);
                        if (ancientUsedChars + delta > ancientCap) {
                            deferredAncientShared.push(sEntry);
                            continue;
                        }
                        ancientUsedChars += delta;
                    }
                    selectedShared.push(sEntry);
                }
            }

            // Pass 2: 若第一轮后仍有空余预算，回填被延迟的远期旧记忆
            if (useAncientSoftCap) {
                const deferredPrivCursors = new Map(orderedPrivNpcs.map(n => [n, 0]));
                let backfillProgress = true;
                while (backfillProgress) {
                    backfillProgress = false;
                    for (const npc of orderedPrivNpcs) {
                        const pool = deferredAncientPrivByNpc.get(npc) || [];
                        let idx = deferredPrivCursors.get(npc);
                        while (idx < pool.length) {
                            const cand = pool[idx++];
                            const nextList = [...selectedPrivateByNpc.get(npc), cand];
                            const nextPrivMap = new Map(selectedPrivateByNpc);
                            nextPrivMap.set(npc, nextList);
                            if (renderSceneBody(selectedShared, nextPrivMap).join('\n').length <= budget) {
                                selectedPrivateByNpc.set(npc, nextList);
                                backfillProgress = true;
                                break;
                            }
                        }
                        deferredPrivCursors.set(npc, idx);
                    }
                }
                for (const sEntry of deferredAncientShared) {
                    const candidateShared = [...selectedShared, sEntry];
                    if (renderSceneBody(candidateShared, selectedPrivateByNpc).join('\n').length <= budget) {
                        selectedShared.push(sEntry);
                    }
                }
            }

            const finalParts = renderSceneBody(selectedShared, selectedPrivateByNpc);
            bodyParts.push(...finalParts);
            if (finalParts.length) {
                budget -= finalParts.join('\n').length + 1;
            }
        }

        const occupied = [header, ...bodyParts, footer].filter(Boolean).join('\n').length;
        const narrator = this.buildNarratorBlock(safeQueryText, currentMsgId, Math.min(budget, maxPromptChars - occupied - 1));
        if (narrator) bodyParts.push(narrator);
        return bodyParts.length ? [header, ...bodyParts, footer].join('\n') : '';
    }

    buildNarratorBlock(query, currentMsgId, budget) {
        const opening = '<narrator_memory>\nNarration only. NPCs need independent knowledge.';
        const closing = '</narrator_memory>';
        let remaining = budget - opening.length - closing.length - 1;
        if (remaining <= 0 || !query.trim()) return '';
        const queryTerms = words(query);
        if (!queryTerms.size) return '';

        const lowerQuery = query.toLowerCase();
        const currentFacts = [];
        for (const fact of this.facts.values()) {
            if (!fact.narratorBackground || fact.messageId > currentMsgId) continue;
            if (this.isSupersededAtFloor(fact, currentMsgId)) continue;
            if (fact.isSecret && this.hasFactHolderAtFloor(fact.id, currentMsgId)) continue;

            const metadata = [...new Set([...(fact.entities || []), ...(fact.keywords || [])]
                .filter(term => typeof term === 'string' && term.trim())
                .map(term => term.trim().toLowerCase()))];
            const factTerms = words([fact.content, ...metadata].join(' '));
            let score = 0;
            for (const term of queryTerms) {
                if (factTerms.has(term)) score++;
            }
            for (const term of metadata) {
                if (lowerQuery.includes(term) && words(term).size) score += 0.5;
            }
            if (score > 0) currentFacts.push({ fact, score });
        }

        currentFacts.sort((a, b) => b.score - a.score || compareFactsChronologically(a, b));
        const lines = [];
        const storyTime = this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '';
        const floor = this.timeAnchor?.currentFloor;
        for (const { fact } of currentFacts) {
            const time = formatChronologicalLabel(fact, null, storyTime, floor);
            const line = escapeXmlCloseTags(`- [${time} | 旁白背景 | id=${fact.shortId || fact.id}] ${fact.content}`);
            if (line.length + 1 > remaining) continue;
            lines.push(line);
            remaining -= line.length + 1;
            if (lines.length === 3) break;
        }
        return lines.length ? [opening, ...lines, closing].join('\n') : '';
    }

    hasFactHolderAtFloor(factId, currentMsgId) {
        for (const edges of this.knowledgeEdges.values()) {
            const edge = edges.get(factId);
            if (edge && !(edge.learnedAtMsg > currentMsgId)) return true;
        }
        return false;
    }

    isSupersededAtFloor(fact, currentMsgId) {
        const seen = new Set([fact.id]);
        let next = this.facts.get(fact.supersededBy);
        while (next && !seen.has(next.id)) {
            if (!(next.messageId > currentMsgId)) return true;
            seen.add(next.id);
            next = this.facts.get(next.supersededBy);
        }
        return false;
    }

    getLegacyUnboundVectors(expectedDim) {
        const list = [];
        for (const fact of this.facts.values()) {
            if (fact.embedding && !fact.embeddingSpace && fact.content?.trim().length >= 8) {
                if (!expectedDim || fact.embedding.length === expectedDim) {
                    list.push({
                        id: fact.id,
                        content: fact.content,
                        embedding: fact.embedding,
                        embeddingSpace: fact.embeddingSpace
                    });
                }
            }
        }
        return list;
    }

    bindLegacyEmbeddingSpace(spaceId, expectedDim) {
        if (!spaceId) return 0;
        let bound = 0;
        for (const fact of this.facts.values()) {
            if (fact.embedding && !fact.embeddingSpace && (!expectedDim || fact.embedding.length === expectedDim)) {
                fact.embeddingSpace = spaceId;
                bound++;
            }
        }
        return bound;
    }

    serialize({ binaryEmbeddings = false, includeEmbeddings = true } = {}) {
        const exportVec = vec => (!includeEmbeddings || !vec ? null : (binaryEmbeddings ? vec : Array.from(vec)));
        const serializeFact = (v) => {
            const { _termsCache, embedding, embeddingSpace, ...rest } = v;
            if (!includeEmbeddings) return rest;
            return {
                ...rest,
                ...(embeddingSpace !== undefined && { embeddingSpace }),
                embedding: exportVec(embedding)
            };
        };
        const serializeEdge = (e) => {
            const { _termsCache, distortedEmbedding, distortedEmbeddingSpace, ...rest } = e;
            if (!includeEmbeddings) return rest;
            return {
                ...rest,
                ...(distortedEmbeddingSpace !== undefined && { distortedEmbeddingSpace }),
                ...(distortedEmbedding && { distortedEmbedding: exportVec(distortedEmbedding) })
            };
        };
        const serializedOverrides = Array.from(this.statusOverrides.entries())
            .map(([npcId, fieldMap]) => [npcId, cloneStatusOverrideFieldMap(fieldMap)])
            .filter(([, fieldMap]) => Object.keys(fieldMap).length > 0);
        const serializedRelationOverrides = Array.from(this.relationOverrides.entries())
            .map(([, ov]) => {
                if (!ov || typeof ov !== 'object') return null;
                const from = this._normalizeRelationEndpoint(ov.from);
                const to = this._normalizeRelationEndpoint(ov.to);
                if (!from || !to || from === to) return null;
                const deleted = Boolean(ov.deleted);
                const label = deleted ? '' : (typeof ov.label === 'string' ? ov.label.trim().slice(0, 120) : '');
                if (!deleted && !label) return null;
                const floor = Number.isFinite(Number(ov.floor)) ? Math.max(0, Math.floor(Number(ov.floor))) : 0;
                return [`${from}\u0000${to}`, { from, to, label, deleted, floor }];
            })
            .filter(Boolean);
        return {
            factSeq: this.factSeq,
            npcs: Array.from(this.npcs.entries()),
            archivedNpcs: Array.from(this.archivedNpcs),
            entities: Array.from(this.entities.entries()).map(([k, set]) => [k, Array.from(set)]),
            events: Array.from(this.events.entries()).map(([k, ev]) => [k, remapEventRecord(ev, v => v)]),
            facts: Array.from(this.facts.entries()).map(([k, v]) => [k, serializeFact(v)]),
            knowledgeEdges: Array.from(this.knowledgeEdges.entries()).map(([npcId, edgeMap]) => [
                npcId,
                Array.from(edgeMap.entries()).map(([fid, e]) => [fid, serializeEdge(e)])
            ]),
            messagePresence: Array.from(this.messagePresence.entries()).map(([msgId, set]) => [
                msgId,
                Array.from(set)
            ]),
            coveredFloors: Array.from(this.coveredFloors.entries()),
            ...(this.timeAnchor ? { timeAnchor: { ...this.timeAnchor } } : {}),
            ...(serializedOverrides.length > 0 ? { statusOverrides: serializedOverrides } : {}),
            ...(serializedRelationOverrides.length > 0 ? { relationOverrides: serializedRelationOverrides } : {}),
            swipeBranches: Array.from(this.swipeBranches.entries()).map(([floor, branchMap]) => [
                floor,
                Array.from(branchMap.entries()).map(([swipeId, snap]) => [
                    swipeId,
                    {
                        events: (snap.events || []).map(([evId, ev]) => [evId, remapEventRecord(ev, v => v)]),
                        facts: snap.facts.map(([fid, f]) => [fid, serializeFact(f)]),
                        edges: snap.edges.map(([nid, fid, e]) => [nid, fid, serializeEdge(e)]),
                        presence: snap.presence ? Array.from(snap.presence) : null,
                        covered: snap.covered,
                        ...(Array.isArray(snap.coveredPairs) ? { coveredPairs: snap.coveredPairs } : {})
                    }
                ])
            ])
        };
    }

    toJSON(options = {}) {
        const opts = (options && typeof options === 'object') ? options : {};
        return this.serialize(opts);
    }

    fromJSON(data) {
        this.deserialize(data);
        return this;
    }

    static fromJSON(data) {
        const g = new LongTermEpistemicGraph();
        g.deserialize(data);
        return g;
    }

    deserialize(data) {
        if (!data) return;
        this.npcs = new Map((data.npcs || []).map(([id, npc]) => [
            id,
            npc && typeof npc === 'object' ? {
                ...npc,
                ...(Array.isArray(npc.aliases) ? { aliases: [...npc.aliases] } : {}),
                ...(Array.isArray(npc.abilities) ? { abilities: [...npc.abilities] } : {})
            } : npc
        ]));
        this.npcs.delete('__USER__');
        this.archivedNpcs = new Set();
        for (const rawId of Array.isArray(data.archivedNpcs) ? data.archivedNpcs : []) {
            const resolved = this.resolveNpcId(rawId);
            if (typeof resolved === 'string' && resolved.trim()) this.archivedNpcs.add(resolved);
        }
        for (const [npcId, npc] of this.npcs) {
            if (npc?.archived) this.archivedNpcs.add(npcId);
        }
        for (const npcId of this.archivedNpcs) {
            const npc = this.npcs.get(npcId);
            if (npc) npc.archived = true;
        }
        this.entities = new Map((data.entities || []).map(([k, arr]) => [k, new Set(arr)]));
        this.events = new Map((data.events || []).map(([id, ev]) => [
            id,
            remapEventRecord(ev, v => v)
        ]));
        let maxSeq = Number.isFinite(data.factSeq) ? data.factSeq : 0;
        this.facts = new Map((data.facts || []).map(([k, v]) => {
            const shortId = v.shortId || (/^f\d+$/.test(v.id) ? v.id : null);
            if (shortId) {
                const m = /^f(\d+)$/.exec(shortId);
                if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
            }
            return [
                k,
                {
                    ...v,
                    isCore: Boolean(v.isCore || v.core),
                    narratorBackground: Boolean(v.narratorBackground),
                    ...(typeof v.protagonistKnown === 'boolean'
                        ? { protagonistKnown: v.protagonistKnown }
                        : (v.protagonistKnown === null ? { protagonistKnown: null } : {})),
                    ...(typeof v.protagonistKnownSource === 'string' && v.protagonistKnownSource
                        ? { protagonistKnownSource: v.protagonistKnownSource }
                        : {}),
                    ...(v.isEpisode ? { isEpisode: true } : {}),
                    ...(Array.isArray(v.childFactIds) ? { childFactIds: [...v.childFactIds] } : {}),
                    ...(Array.isArray(v.floorRange) && v.floorRange.length >= 2 ? { floorRange: [Number(v.floorRange[0]), Number(v.floorRange[1])] } : {}),
                    ...(typeof v.timeRangeLabel === 'string' && v.timeRangeLabel ? { timeRangeLabel: v.timeRangeLabel } : {}),
                    ...(typeof v.consolidatedInto === 'string' && v.consolidatedInto ? { consolidatedInto: v.consolidatedInto } : {}),
                    ...(Number.isInteger(v.createdAtMsgId) ? { createdAtMsgId: v.createdAtMsgId } : {}),
                    ...(Array.isArray(v.entities) ? { entities: [...v.entities] } : {}),
                    ...(Array.isArray(v.keywords) ? { keywords: [...v.keywords] } : {}),
                    ...(Array.isArray(v.requiresAbilities) ? { requiresAbilities: [...v.requiresAbilities] } : {}),
                    orderIndex: Number.isInteger(v.orderIndex) ? v.orderIndex : 0,
                    ...(shortId && { shortId }),
                    embedding: v.embedding ? new Float32Array(v.embedding) : null
                }
            ];
        }));
        this.factSeq = maxSeq;
        this.knowledgeEdges = new Map((data.knowledgeEdges || []).map(([npcId, arr]) => [
            npcId,
            new Map(arr.map(([fid, e]) => [
                fid,
                cloneAndRemapEdge(e)
            ]))
        ]));
        this.messagePresence = new Map((data.messagePresence || []).map(([msgId, arr]) => [
            Number(msgId),
            new Set(arr)
        ]));
        this.coveredFloors = new Map(data.coveredFloors || []);
        this.timeAnchor = data.timeAnchor && typeof data.timeAnchor === 'object'
            ? { ...data.timeAnchor }
            : null;
        this.statusOverrides = new Map();
        const rawOverrides = Array.isArray(data.statusOverrides)
            ? data.statusOverrides
            : (data.statusOverrides && typeof data.statusOverrides === 'object'
                ? Object.entries(data.statusOverrides)
                : []);
        for (const entry of rawOverrides) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [rawNpc, rawFieldMap] = entry;
            if (typeof rawNpc !== 'string' || !rawNpc.trim()) continue;
            const resolvedNpc = this.resolveNpcId(rawNpc.trim());
            const clonedMap = cloneStatusOverrideFieldMap(rawFieldMap);
            if (resolvedNpc && Object.keys(clonedMap).length > 0) {
                this.statusOverrides.set(resolvedNpc, clonedMap);
            }
        }
        this.relationOverrides = new Map();
        const rawRelationOverrides = Array.isArray(data.relationOverrides)
            ? data.relationOverrides
            : (data.relationOverrides && typeof data.relationOverrides === 'object'
                ? Object.entries(data.relationOverrides)
                : []);
        for (const entry of rawRelationOverrides) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [, ov] = entry;
            if (!ov || typeof ov !== 'object') continue;
            const from = this._normalizeRelationEndpoint(ov.from);
            const to = this._normalizeRelationEndpoint(ov.to);
            if (!from || !to || from === to) continue;
            const deleted = Boolean(ov.deleted);
            const label = deleted ? '' : (typeof ov.label === 'string' ? ov.label.trim().slice(0, 120) : '');
            if (!deleted && !label) continue;
            const floor = Number.isFinite(Number(ov.floor)) ? Math.max(0, Math.floor(Number(ov.floor))) : 0;
            this.relationOverrides.set(`${from}\u0000${to}`, { from, to, label, deleted, floor });
        }
        this.swipeBranches = new Map((data.swipeBranches || []).map(([floor, branches]) => [
            Number(floor),
            new Map((branches || []).map(([swipeId, snap]) => [
                String(swipeId),
                {
                    events: (snap.events || []).map(([evId, ev]) => [evId, remapEventRecord(ev, v => v)]),
                    facts: (snap.facts || []).map(([fid, f]) => [
                        fid,
                        {
                            ...f,
                            isCore: Boolean(f.isCore || f.core),
                            narratorBackground: Boolean(f.narratorBackground),
                            ...(typeof f.protagonistKnown === 'boolean'
                                ? { protagonistKnown: f.protagonistKnown }
                                : (f.protagonistKnown === null ? { protagonistKnown: null } : {})),
                            ...(typeof f.protagonistKnownSource === 'string' && f.protagonistKnownSource
                                ? { protagonistKnownSource: f.protagonistKnownSource }
                                : {}),
                            ...(f.isEpisode ? { isEpisode: true } : {}),
                            ...(Array.isArray(f.childFactIds) ? { childFactIds: [...f.childFactIds] } : {}),
                            ...(Array.isArray(f.floorRange) && f.floorRange.length >= 2 ? { floorRange: [Number(f.floorRange[0]), Number(f.floorRange[1])] } : {}),
                            ...(typeof f.timeRangeLabel === 'string' && f.timeRangeLabel ? { timeRangeLabel: f.timeRangeLabel } : {}),
                            ...(typeof f.consolidatedInto === 'string' && f.consolidatedInto ? { consolidatedInto: f.consolidatedInto } : {}),
                            ...(Number.isInteger(f.createdAtMsgId) ? { createdAtMsgId: f.createdAtMsgId } : {}),
                            ...(Array.isArray(f.entities) ? { entities: [...f.entities] } : {}),
                            ...(Array.isArray(f.keywords) ? { keywords: [...f.keywords] } : {}),
                            embedding: f.embedding ? new Float32Array(f.embedding) : null
                        }
                    ]),
                    edges: (snap.edges || []).map(([nid, fid, e]) => [
                        nid,
                        fid,
                        cloneAndRemapEdge(e)
                    ]),
                    presence: snap.presence ? new Set(snap.presence) : null,
                    covered: snap.covered,
                    ...(Array.isArray(snap.coveredPairs) ? { coveredPairs: snap.coveredPairs.map(pair => [...pair]) } : {})
                }
            ]))
        ]));
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
    }
}
