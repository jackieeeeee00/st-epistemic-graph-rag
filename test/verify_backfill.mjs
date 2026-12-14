import assert from 'node:assert/strict';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    floorStamp, summaryBook, planSources, nextBatch, decodeBatch, updateCoverage, extractionRules, filterConvertedArchive,
    extractJsonPayload, sanitizeJsonStringControls, repairUnescapedInnerQuotes, detectRefusalText,
    encodeUnicodeEscapes, buildEscapedBackfillPrompt, previewBackfillFloor, formatBackfillSkipSummary,
    formatEmptySmartBackfillMessage, compileBackfillStoryFilter
} from '../backfill.js';

const META = 'ta_big_summary_v1';
const chat = [
    { is_system: true, mes: 'TRANS-AM archive source', name: 'Archive' },
    { mes_id: 1, name: 'Ada', mes: 'Ada found the brass key in the east archive.' },
    { mes_id: 2, name: 'Bea', mes: 'Bea heard Ada say the brass key is in the east archive.' },
    { mes_id: 3, name: 'Cy', mes: 'Cy plans to search the west tower.' },
    { mes_id: 4, name: 'Ada', mes: 'A private fact.<ta_graph_delta>{"facts":[]}</ta_graph_delta>' },
];
const ctx = { chat, chatId: 'chat-a', getCurrentChatId: () => 'chat-a', chatMetadata: { world_info: 'TRANS-AM L1' } };
const stamp = i => floorStamp(chat[i]);
chat[0].extra = { [META]: { batch: 'b1', floor: 0 } };
chat[1].extra = { [META]: { batch: 'b1', floor: 1 } };
const entry = (batch, index, source, content, extra = {}, disable = false) => ({
    content, disable, extra: { [META]: { batch, index, source, ...extra } },
});
const book = entries => ({ entries: Object.fromEntries(entries.map((e, i) => [i, e])) });

assert.equal(floorStamp(chat[1]), floorStamp({ ...chat[1] }), 'floor stamps are stable for unchanged source rows');
assert.equal(summaryBook({ chatId: 'chat-a', chatMetadata: { world_info: 'legacy book' } }), 'legacy book');
assert.equal(summaryBook({ chatId: 'chat-a', chatMetadata: { main_chat: true, world_info: 'wrong chat' } }), '');
assert.equal(summaryBook({ chatId: 'chat-a', getCurrentChatId: () => 'chat-a', chatMetadata: { ta_big_summary_v1: { ownerChatId: 'other', book: 'wrong chat' } } }), '');

const valid = entry('b1', 0, [[0, stamp(0)], [1, stamp(1)]], 'Ada found the brass key in the east archive.');
const pending = entry('b2', 0, [[0, stamp(0)], [2, stamp(2)]], 'pending', { isPending: true });
const disabled = entry('b3', 0, [[0, stamp(0)], [3, stamp(3)]], 'disabled', {}, true);
const stagedMember = entry('b4', 0, [[0, stamp(0)], [2, stamp(2)]], 'stage member', { closedByStage: 'stage-1' }, true);
const stale = entry('b5', 0, [[0, stamp(0)], [3, 'stale']], 'stale row');
const wrongBranch = entry('b6', 0, [[0, stamp(0)], [4, stamp(4)]], 'wrong swipe');
const activeBook = book([valid, pending, disabled, stagedMember, stale, wrongBranch]);
const planned = planSources(ctx, 'TRANS-AM L1', activeBook, false);
assert.ok(planned.some(s => s.book === 'TRANS-AM L1' && s.text === valid.content), 'valid active worldbook entry is retained');
assert.ok(!planned.some(s => /pending|disabled|stage member|stale row|wrong swipe/.test(s.text)), 'pending, disabled, staged member, stale and branch-mismatched entries are rejected');
assert.ok(planned.some(s => s.key.includes(JSON.stringify(['chat', 3]))), 'raw uncovered story row fills a worldbook gap');
assert.ok(!planned.some(s => s.key.includes(JSON.stringify(['chat', 1]))), 'raw row covered by valid worldbook source is not duplicated');
assert.ok(!planned.find(s => s.key.includes(JSON.stringify(['chat', 4])) )?.text.includes('<ta_graph_delta>'), 'graph payload is stripped from raw source');
const bookOnly = planSources(ctx, 'TRANS-AM L1', activeBook, true);
assert.equal(bookOnly.length, 1, 'book-only mode excludes raw gap fill');

const makeGraph = () => ({ events: new Map(), coveredFloors: new Map() });
const graph = makeGraph();
const a = { key: 'a', stamp: 'a1', refs: [[1, 's1']], text: 'source a' };
const b = { key: 'b', stamp: 'b1', refs: [[2, 's2']], text: 'source b' };
assert.deepEqual(nextBatch([a, b], graph), [a, b], 'unprocessed sources are batched');
graph.events.set('a', { backfill: { stamp: 'a1' } });
assert.deepEqual(nextBatch([a, b], graph), [b], 'matching receipt resumes after completed source');
graph.events.set('a', { backfill: { stamp: 'old' } });
assert.deepEqual(nextBatch([a, b], graph), [a, b], 'changed source stamp is reprocessed');

const batch = [{ key: 'src', stamp: 'stamp', refs: [[1, stamp(1)]], text: `${chat[1].mes} ${chat[2].mes}`, book: 'TRANS-AM L1' }];
const raw = JSON.stringify({ items: [{ source: 0, participants: ['Ada'], facts: [
    { id: 'key', content: 'Key is in the archive.', quote: 'brass key in the east archive', subtle: false },
], grants: [
    { npcId: 'Ada', factId: 'key', sourceType: 'ACTOR', quote: 'Ada found the brass key' },
    { npcId: 'Bea', factId: 'key', sourceType: 'WITNESS', quote: 'Bea heard Ada say', },
    { npcId: 'Cy', factId: 'key', sourceType: 'ACTOR', quote: 'Ada found the brass key' },
    { npcId: 'Ada', factId: 'key', sourceType: 'HEARSAY', sourceNpc: 'Bea', distortedContent: 'key is east', quote: 'Ada found the brass key' },
    { npcId: 'Bea', factId: 'key', sourceType: 'HEARSAY', sourceNpc: 'Ada', distortedContent: 'the brass key is in the east archive', quote: 'Bea heard Ada say the brass key is in the east archive' },
] }] });
const decoded = decodeBatch(raw, batch)[0];
assert.equal(decoded.epistemicGrants.length, 2, 'only quote-backed participant and hearsay grants survive');
assert.equal(decoded.skipped, 3, 'unsupported attribution, missing source attribution and unsupported types are counted');
assert.throws(() => decodeBatch(JSON.stringify({ items: [{ source: 0, participants: [], grants: [], facts: [{ id: 'bad', content: 'invented', quote: 'not present' }] }] }), batch), /引文/);
assert.match(extractionRules, /Never invent abilities, observations or attribution/);

const coverage = makeGraph();
coverage.events.set('src', { backfill: { stamp: 'stamp', usable: true } });
updateCoverage(coverage, batch);
assert.equal(coverage.coveredFloors.get(1), stamp(1), 'usable backfill marks the exact raw floor covered');
coverage.events.set('src', { backfill: { stamp: 'stamp', usable: false } });
updateCoverage(coverage, batch);
assert.equal(coverage.coveredFloors.has(1), false, 'book receipt without usable extraction does not cover raw history');
assert.equal(coverage.coveredFloors.has(2), false, 'unprocessed old floors remain uncovered');

const archiveMessage = { role: 'system', content: `[TRANS-AM CHAT EVENT ARCHIVE]\nTRANS-AM L1\n\n${valid.content}\n\n【当前未决定事项】\nkeep this pending ledger` };
const settingsMessage = { role: 'system', content: 'unrelated settings' };
const archiveData = { type: 'normal', messages: [archiveMessage, settingsMessage] };
const archiveCtx = { ...ctx, async loadWorldInfo() { return activeBook; } };
const archiveGraph = { events: new Map([[planned[0].key, { backfill: { stamp: planned[0].stamp, usable: true, book: 'TRANS-AM L1' } }]]) };
await filterConvertedArchive(archiveData, archiveCtx, archiveGraph);
assert.equal(archiveMessage.content.includes(valid.content), false, 'validated converted archive paragraph is removed');
assert.match(archiveMessage.content, /keep this pending ledger/, 'pending ledger survives archive cleanup');
assert.equal(archiveData.messages[1], settingsMessage, 'unrelated settings message is preserved');
const unreceipted = { role: 'system', content: `[TRANS-AM CHAT EVENT ARCHIVE]\nTRANS-AM L1\n\n${valid.content}` };
const untouchedData = { type: 'normal', messages: [unreceipted] };
await filterConvertedArchive(untouchedData, archiveCtx, { events: new Map() });
assert.equal(unreceipted.content.includes(valid.content), true, 'archive paragraph stays when its usable receipt is missing');

const boundaryGraph = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
const coveredFloor = { mes_id: 98, name: 'Narrator', mes: 'Cy hid the brass key in the west tower.' };
const playerFloor = { mes_id: 100, is_user: true, name: 'Player', mes: 'Where is the key?' };
boundaryGraph.coveredFloors.set(98, floorStamp(coveredFloor));
boundaryGraph.ensureNpc('Ada');
const outboundStrict = boundaryGraph.sanitizeChatHistoryForNpc([coveredFloor, { mes_id: 99, name: 'Ada', mes: 'The weather is clear.' }, playerFloor], 'Ada', 16, { isolationMode: 'strict' });
assert.doesNotMatch(outboundStrict[0].mes, /Cy hid the brass key/, 'verified covered nearby source with no knowledge grant is masked in strict mode');
const outboundDefault = boundaryGraph.sanitizeChatHistoryForNpc([coveredFloor, { mes_id: 99, name: 'Ada', mes: 'The weather is clear.' }, playerFloor], 'Ada', 16);
assert.match(outboundDefault[0].mes, /Cy hid the brass key/, 'default cache_friendly preserves covered nearby source in recent window');
assert.equal(outboundDefault.at(-1).mes, playerFloor.mes, 'last player input remains intact');

// Regression checks for smaller default batches, decodeBatch resilience, and Chinese punctuation matching
const c = { key: 'c', stamp: 'c1', refs: [[3, 's3']], text: 'source c' };
assert.deepEqual(nextBatch([a, b, c], makeGraph()), [a, b], 'default nextBatch caps at 2 sources');
const big1 = { key: 'big1', stamp: 'b1', refs: [[4, 's4']], text: 'x'.repeat(2000) };
const big2 = { key: 'big2', stamp: 'b2', refs: [[5, 's5']], text: 'y'.repeat(2000) };
assert.deepEqual(nextBatch([big1, big2], makeGraph()), [big1], 'default nextBatch caps at 3600 chars');
const oversized = { key: 'huge', stamp: 'h1', refs: [[6, 's6']], text: 'z'.repeat(4500) };
assert.deepEqual(nextBatch([oversized], makeGraph()), [oversized], 'single source > 3600 chars still returns 1 item without stalling');

const singleBatch = [{ key: 's0', stamp: 'st0', refs: [[10, 'f10']], text: '林东说道：「钥匙在东厢房，别告诉别人。」', book: 'B' }];
const singleObjRaw = JSON.stringify({
    facts: [{ id: 'k1', content: '钥匙在东厢房', quote: '钥匙在东厢房, 别告诉别人.' }],
    participants: ['林东'],
    grants: [{ npcId: '林东', factId: 'k1', sourceType: 'ACTOR', quote: '林东说道:"钥匙在东厢房,别告诉别人."' }]
});
const singleDecoded = decodeBatch(singleObjRaw, singleBatch);
assert.equal(singleDecoded.length, 1, 'unwraps single object without items array when batch.length === 1');
assert.equal(singleDecoded[0].facts.length, 1, 'Chinese/English punctuation differences match in quoteMatches');

const twoBatch = [
    { key: 's1', stamp: 'st1', refs: [[11, 'f11']], text: '小王走进仓库。', book: 'B' },
    { key: 's2', stamp: 'st2', refs: [[12, 'f12']], text: '小李锁上了大门。', book: 'B' },
];
const partialStrIdxRaw = JSON.stringify({
    items: [{
        sourceIndex: '1',
        facts: [{ id: 'f1', content: '小李锁上了大门', quote: '小李锁上了大门。' }],
        participants: ['小李'],
        grants: [{ npcId: '小李', factId: 'f1', sourceType: 'ACTOR', quote: '小李锁上了大门。' }]
    }]
});
const partialDecoded = decodeBatch(partialStrIdxRaw, twoBatch);
assert.equal(partialDecoded.length, 1, 'partial sourceIndex response returns matched item instead of failing whole batch');
assert.equal(partialDecoded[0].event.id, 's2', 'string sourceIndex "1" maps to batch[1]');

const dupAndOobRaw = JSON.stringify({
    items: [
        { sourceIndex: 0, facts: [{ id: 'f0', content: '小王走进仓库', quote: '小王走进仓库。' }], participants: ['小王'], grants: [{ npcId: '小王', factId: 'f0', sourceType: 'ACTOR', quote: '小王走进仓库。' }] },
        { sourceIndex: 0, facts: [{ id: 'f0b', content: '重复项', quote: '小王走进仓库。' }], participants: ['小王'], grants: [] },
        { sourceIndex: 99, facts: [{ id: 'f99', content: '越界项', quote: '小王走进仓库。' }], participants: [], grants: [] },
    ]
});
const dupDecoded = decodeBatch(dupAndOobRaw, twoBatch);
assert.equal(dupDecoded.length, 1, 'duplicate sourceIndex takes first and out-of-bounds sourceIndex is ignored');
assert.equal(dupDecoded[0].facts[0].content, '小王走进仓库', 'first duplicate sourceIndex entry is kept');
assert.throws(() => decodeBatch(JSON.stringify({
    items: [{ sourceIndex: 99, facts: [], participants: [], grants: [] }]
}), twoBatch), /缺少来源/, 'all out-of-bounds sourceIndex throws');

// v0.8.3: JSON tolerance, refusal detection, and Unicode escape helpers
{
    assert.ok(extractionRules.includes('STRUCTURED CONTINUITY ARCHIVE TASK'));

    // 1. sanitizeJsonStringControls handles raw newlines/tabs inside JSON strings
    const rawNewlineJson = '{\n  "items": [{"source": 0, "facts": [{"id": "a", "content": "第一行\n第二行\t缩进", "quote": "q"}], "participants": [], "grants": []}]\n}';
    const parsedNewline = extractJsonPayload(rawNewlineJson);
    assert.equal(parsedNewline.items[0].facts[0].content, '第一行\n第二行\t缩进');

    // 2. repairUnescapedInnerQuotes handles unescaped English quotes inside Chinese prose
    const brokenQuotes = '{"items":[{"source":0,"facts":[{"id":"a","content":"他说"秘密"在这里","quote":"他说"秘密"在这里"}],"participants":[],"grants":[]}]}';
    const parsedQuotes = extractJsonPayload(brokenQuotes);
    assert.equal(parsedQuotes.items[0].facts[0].content, '他说"秘密"在这里');

    // 3. Top-level [...] array unwrapped as { items: [...] } in decodeBatch
    const topArr = JSON.stringify([
        { source: 0, facts: [{ id: 'f0', content: '小王走进仓库', quote: '小王走进仓库。' }], participants: ['小王'], grants: [{ npcId: '小王', factId: 'f0', sourceType: 'ACTOR', quote: '小王走进仓库。' }] }
    ]);
    const arrDecoded = decodeBatch(topArr, [twoBatch[0]]);
    assert.equal(arrDecoded.length, 1);
    assert.equal(arrDecoded[0].facts[0].content, '小王走进仓库');

    // 3b. Prose citation brackets like [1] or ["注"] must NOT hijack {"items":[...]}
    const withBrackets = '参考 [1] 与 ["注"]：\n{"items":[{"source":0,"facts":[{"id":"f0","content":"小王走进仓库","quote":"小王走进仓库。"}],"participants":["小王"],"grants":[{"npcId":"小王","factId":"f0","sourceType":"ACTOR","quote":"小王走进仓库。"}]}]}';
    const bracketDecoded = decodeBatch(withBrackets, [twoBatch[0]]);
    assert.equal(bracketDecoded.length, 1);
    assert.equal(bracketDecoded[0].facts[0].content, '小王走进仓库');

    // 4. <reasoning> / <antThinking> stripping
    const withReasoning = '<reasoning>thinking about {"bad": 1</reasoning>\n```json\n{"items":[]}\n```';
    assert.deepEqual(extractJsonPayload(withReasoning), { items: [] });

    // 5. detectRefusalText & MODEL_REFUSAL error vs valid JSON with dialogue containing "抱歉"
    assert.equal(detectRefusalText('Sorry, I cannot assist with this request due to content policy.'), true);
    assert.equal(detectRefusalText('抱歉，我无法处理包含敏感内容的请求。'), true);
    let refusalErr;
    try {
        extractJsonPayload('I cannot fulfill this request because it goes against my guidelines.');
    } catch (e) {
        refusalErr = e;
    }
    assert.equal(refusalErr?.code, 'MODEL_REFUSAL');
    assert.match(refusalErr?.message || '', /模型拒答，未返回 JSON（共 \d+ 字，开头：「I cannot fulfill/);

    const validSorryJson = JSON.stringify({
        items: [{ source: 0, facts: [{ id: 'f0', content: '小王说抱歉，我无法答应你。', quote: '小王说抱歉' }], participants: [], grants: [] }]
    });
    assert.equal(extractJsonPayload(validSorryJson).items[0].facts[0].content, '小王说抱歉，我无法答应你。');

    // 6. encodeUnicodeEscapes & buildEscapedBackfillPrompt lossless round-trip
    const orig = '小王在仓库藏了钥匙！';
    const esc = encodeUnicodeEscapes(orig);
    assert.equal(/[^\x00-\x7f]/.test(esc), false, 'encoded text must be pure ASCII');
    assert.equal(JSON.parse(`"${esc}"`), orig, 'Unicode escapes must decode losslessly');
    const escPrompt = buildEscapedBackfillPrompt([{ text: orig }]);
    assert.ok(escPrompt.includes('ARCHIVE ENCODING NOTICE'));
    assert.ok(escPrompt.includes(esc));

    // Direct helper smoke checks
    assert.equal(sanitizeJsonStringControls('{"a":"x\ny"}'), '{"a":"x\\ny"}');
    assert.equal(repairUnescapedInnerQuotes('{"a":"x"y"z"}'), '{"a":"x\\"y\\"z"}');
}

// v0.8.5: story-only extraction rules, skip diagnostics, floor preview, and boundary handling
{
    const storyChat = [
        { is_user: true, name: '玩家', mes: '我在医院门口等林护士。' },
        { name: '旁白', mes: '<story>医院三楼走廊的灯管一闪一闪，林护士推开了 307 病房的门。</story><ta_status>{"hp":80}</ta_status>' },
        { name: '旁白', mes: '<story>码头的雨越下越大，老周把货箱踢进水里。</story><ta_npc_inner>他其实很害怕。</ta_npc_inner>' },
        { name: '旁白', mes: '车站广播响起：开往北城的列车即将进站。' },
        { is_user: true, name: '玩家', mes: '压缩占位', extra: { transam_history_window: { compact: '压缩占位', original: '那我先去码头找老周。' } } },
        { name: '旁白', mes: '<ta_status>{"hp":80}</ta_status>' },
    ];
    const storyCtx = { chatId: 'chat-story', getCurrentChatId: () => 'chat-story', chatMetadata: { world_info: '' }, chat: storyChat };
    const storyFilter = {
        includeTags: 'story',
        includeRegex: '车站广播[^\\n]*',
        excludeTags: 'ta_status, ta_npc_inner',
    };
    const compiled = compileBackfillStoryFilter(storyFilter);
    assert.equal(compiled.valid, true, 'tag and regex rules compile');
    assert.equal(compiled.configured, true, 'configured rules are detected');

    const diag = {};
    const storyPlanned = planSources(storyCtx, '', null, false, { storyFilter, diagnostics: diag });
    const storyText = key => storyPlanned.find(s => s.key.includes(JSON.stringify(['chat', key])))?.text || '';

    assert.equal(storyText(0), '玩家：我在医院门口等林护士。', 'player input is preserved verbatim');
    assert.match(storyText(1), /医院三楼走廊的灯管一闪一闪/, 'hospital scene extracted from include tag');
    assert.doesNotMatch(storyText(1), /ta_status|hp/, 'status payload is excluded from hospital scene');
    assert.match(storyText(2), /码头的雨越下越大/, 'dock scene extracted from include tag');
    assert.doesNotMatch(storyText(2), /他其实很害怕|ta_npc_inner/, 'npc inner payload is excluded from dock scene');
    assert.equal(storyText(3), '旁白：车站广播响起：开往北城的列车即将进站。', 'station scene extracted by include regex');
    assert.equal(storyText(4), '玩家：那我先去码头找老周。', 'player history-window backup text is reused via rowData');
    assert.equal(storyText(5), '', 'assistant floor without any include match is skipped');
    assert.equal(diag.skippedFloors.length, 1, 'skipped floor is recorded for diagnostics');
    assert.equal(diag.skippedFloors[0].index, 5, 'diagnostics record the exact floor index');
    assert.equal(diag.skippedFloors[0].status, 'include_miss', 'diagnostics record the skip status');
    assert.equal(diag.includeMissCount, 1, 'include-miss counter is incremented');
    assert.equal(diag.storyFilterSignature, compiled.signature, 'diagnostics expose the compiled rule signature');
    assert.equal(storyPlanned.every(s => s.text.trim()), true, 'every planned source still has content');

    assert.equal(diag.summary, formatBackfillSkipSummary(diag), 'diagnostics summary delegates to formatBackfillSkipSummary');
    assert.match(diag.summary, /1 楼未命中正文包含规则/, 'summary reports the include-miss floor');

    // Excluded-to-empty and default-strip-to-empty diagnostics
    const excludedDiag = {};
    planSources({ chatId: 'c1', chat: [{ name: '旁白', mes: '<story>仅正文</story>' }] }, '', null, false, {
        storyFilter: { includeTags: 'story', excludeRegex: '仅正文' }, diagnostics: excludedDiag,
    });
    assert.equal(excludedDiag.excludedEmptyCount, 1, 'exclude-empty floor is counted');
    assert.match(excludedDiag.summary, /1 楼排除后为空/, 'exclude-empty floor appears in summary');

    const defaultDiag = {};
    planSources({ chatId: 'c2', chat: [{ name: '旁白', mes: '<ta_status>{"hp":80}</ta_status>' }] }, '', null, false, { diagnostics: defaultDiag });
    assert.equal(defaultDiag.defaultEmptyCount, 1, 'default strip to empty is counted');
    assert.match(defaultDiag.summary, /1 楼清理后为空/, 'default-empty floor appears in summary');

    // Preview: player/system pass through, assistant obeys rules, history backups reused
    const playerPreview = previewBackfillFloor(storyChat[0], storyFilter);
    assert.equal(playerPreview.raw, storyChat[0].mes, 'preview raw is the original player text');
    assert.equal(playerPreview.text, storyChat[0].mes, 'preview keeps player text unchanged');
    assert.equal(playerPreview.status, 'user_preserved', 'preview marks player floors as preserved');
    assert.match(playerPreview.reason, /玩家输入始终保留/, 'preview explains player preservation');

    const backupPreview = previewBackfillFloor(storyChat[4], storyFilter);
    assert.equal(backupPreview.raw, '那我先去码头找老周。', 'preview resolves history-window backup via rowData');

    const hospitalPreview = previewBackfillFloor(storyChat[1], storyFilter);
    assert.equal(hospitalPreview.ok, true, 'preview succeeds for hospital floor');
    assert.equal(hospitalPreview.text, '医院三楼走廊的灯管一闪一闪，林护士推开了 307 病房的门。', 'preview returns hospital story only');
    assert.equal(hospitalPreview.status, 'matched', 'preview reports the extraction status');
    assert.match(hospitalPreview.reason, /提取/, 'preview explains extraction outcome');

    const legacyPreview = previewBackfillFloor({ name: '旁白', mes: '<thinking>草稿</thinking>车站的钟敲了七下。' });
    assert.equal(legacyPreview.status, 'legacy', 'unconfigured rules keep legacy behavior');
    assert.equal(legacyPreview.text, '车站的钟敲了七下。', 'legacy preview strips built-in noise tags');
    assert.match(legacyPreview.reason, /沿用默认正文处理/, 'legacy preview explains the default path');

    // Breakpoint: unclosed include tag still yields the trailing story segment
    const unclosedPreview = previewBackfillFloor({ name: '旁白', mes: '<story>码头尽头的仓库没有开灯。' }, { includeTags: 'story' });
    assert.equal(unclosedPreview.text, '码头尽头的仓库没有开灯。', 'unclosed include tag is handled at the tail');
    assert.equal(unclosedPreview.status, 'matched', 'unclosed include tag still counts as matched');

    // Invalid rules fail closed instead of silently writing unfiltered text
    const badRegexPreview = previewBackfillFloor(storyChat[1], { includeRegex: '/(/' });
    assert.equal(badRegexPreview.ok, false, 'invalid regex preview fails');
    assert.equal(badRegexPreview.text, '', 'invalid regex preview returns no text');
    assert.equal(badRegexPreview.status, 'invalid_rule', 'invalid regex is labelled');
    assert.match(badRegexPreview.reason, /正则语法错误/, 'invalid regex reason is actionable');

    const badTagPreview = previewBackfillFloor(storyChat[1], { includeTags: '<bad tag>' });
    assert.equal(badTagPreview.ok, false, 'invalid tag preview fails');
    assert.match(badTagPreview.reason, /正文标签格式无效/, 'invalid tag reason is actionable');

    assert.throws(
        () => planSources(storyCtx, '', null, false, { storyFilter: { includeRegex: '/(/' } }),
        err => err?.code === 'INVALID_STORY_FILTER' && /正文提取规则无效/.test(err.message),
        'planSources refuses to plan with invalid rules'
    );
    assert.doesNotThrow(
        () => planSources(storyCtx, '', null, true, { storyFilter: { includeRegex: '/(/' } }),
        'book-only planning does not depend on story rules'
    );

    // Unconfigured planning remains byte-identical to the legacy strip path
    const legacyCtx = { chatId: 'legacy', chat: [{ is_user: true, name: '玩家', mes: '去车站。' }, { name: '旁白', mes: '车站的钟敲了七下。<ta_graph_delta>{}</ta_graph_delta>' }] };
    const legacyPlanned = planSources(legacyCtx, '', null, false);
    assert.equal(legacyPlanned.find(s => s.key.includes(JSON.stringify(['chat', 0])))?.text, '玩家：去车站。', 'legacy player input is unchanged');
    assert.equal(legacyPlanned.find(s => s.key.includes(JSON.stringify(['chat', 1])))?.text, '旁白：车站的钟敲了七下。', 'legacy assistant strip is unchanged');

    // Empty smart-backfill explanation: accurate, includes recent N-floor reserve, never overclaims
    const empty16 = formatEmptySmartBackfillMessage({ tailReserve: 16 });
    assert.match(empty16, /暂无可提取/, 'empty message states no extractable sources');
    assert.match(empty16, /设置为保留最近 16 楼原文/, 'empty message states recent N-floor reserve setting');
    assert.doesNotMatch(empty16, /回填完成；处理 0 个来源/, 'empty message must not falsely claim 0-source backfill completion');
    assert.doesNotMatch(empty16, /所有楼层都在最近|全部.*最近|没有绑定.*世界书|无世界书/, 'empty message must not overclaim all floors are recent or no worldbook');

    const empty24WithSkip = formatEmptySmartBackfillMessage({
        tailReserve: 24,
        diagnostics: {
            skippedFloors: [{ index: 0 }, { index: 1 }],
            includeMissCount: 2,
            excludedEmptyCount: 0,
            defaultEmptyCount: 0,
        },
    });
    assert.match(empty24WithSkip, /设置为保留最近 24 楼原文/, 'empty message reflects custom recentWindowSize setting');
    assert.match(empty24WithSkip, /2 楼未命中正文包含规则/, 'empty message includes skip summary when floors were filtered');

    const emptyNoReserve = formatEmptySmartBackfillMessage({ tailReserve: 0 });
    assert.doesNotMatch(emptyNoReserve, /保留最近 0 楼/, 'zero reserve omits recent-floor clause');
    assert.match(emptyNoReserve, /当前没有可提取的旧楼或可核对总结条目/, 'zero reserve still explains absence of extractable sources');

    // Negative string source index ("-1") must be rejected rather than parsed as 1
    const negRes = decodeBatch(
        JSON.stringify({
            items: [
                {
                    source: 0,
                    facts: [{ id: 'f_ok', content: '正常事实0', quote: '原文0' }],
                    participants: ['A'],
                    grants: [{ npcId: 'A', factId: 'f_ok', sourceType: 'ACTOR', quote: '原文0' }]
                },
                {
                    source: '-1',
                    facts: [{ id: 'f_neg', content: '不应被映射到 source 1', quote: '原文1' }],
                    participants: ['A'],
                    grants: [{ npcId: 'A', factId: 'f_neg', sourceType: 'ACTOR', quote: '原文1' }]
                }
            ]
        }),
        [
            { key: '["chat",0]', book: false, stamp: '0', refs: [[0, '0']], text: '原文0' },
            { key: '["chat",1]', book: false, stamp: '1', refs: [[1, '1']], text: '原文1' }
        ]
    );
    assert.equal(negRes.length, 1, 'negative source index "-1" must return null and not map to source 1');
    assert.equal(negRes[0].facts[0].content, '正常事实0');
}

console.log('[PASS] worldbook-first backfill: provenance, gaps, resume, quote validation, coverage, and story-only rules');
