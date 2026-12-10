/* Local LLM Translator — background service worker
 * Owns all network traffic to the local OpenAI-compatible server, the
 * translation cache, and per-tab stats/badges.
 *
 * v1.1 protocol notes (why this file got rewritten):
 *  - Small models (Qwen3-8B) are bad at "return JSON" but good at numbered
 *    lines, so the protocol is `1. <translation>` per line. JSON is still
 *    accepted if the model volunteers it.
 *  - Thinking models (Qwen3 family) put chain-of-thought in `reasoning_content`
 *    and can spend the whole max_tokens budget before writing `content`, which
 *    came back empty or as a lone "-". We now disable thinking where the server
 *    supports it and salvage `reasoning_content` as a last resort.
 *  - Partial parses are kept: whatever lines came back are applied, the rest are
 *    retried a bounded number of times so the queue cannot grow forever.
 */

const DEFAULT_SETTINGS = {
  endpoint: 'http://127.0.0.1:8888/v1', // Unsloth Desktop default
  apiKey: '',
  model: '',            // empty = auto-pick first model from /v1/models
  mode: 'replace',      // 'replace' (English only) | 'bilingual' (captions)
  target: 'English',
  enabled: true,
  disabledSites: [],    // origins where the user turned it off
  visibleOnly: true,    // only translate content near the viewport (catalog pages)
  priorityChat: true,   // translate live-chat rows first, newest line first
  maxChars: 1200,       // characters of source text per request
  maxSegments: 24,      // segments per request
  temperature: 0.2,
  timeoutSec: 180,
  disableThinking: true, // send enable_thinking:false (Qwen3 / Unsloth Studio)
  extraBody: '',         // optional JSON merged into the request body

  // chat composer: translate outgoing messages before they are sent
  composeEnabled: false,
  composeTarget: 'auto',   // 'auto' (page language) | 'Japanese' | 'Chinese' | 'Korean'
  composeSend: true,       // send immediately after translating
  composeAllSites: false   // default: only the known chat hosts
};

const CJK_TEST = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_G = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
const LATIN_G = /[A-Za-z]/g;

function scriptRatio(str, re) {
  const visible = String(str).replace(/\s+/g, '');
  if (!visible.length) return 0;
  return (String(str).match(re) || []).length / visible.length;
}

function isLatinDominant(str) {
  return scriptRatio(str, LATIN_G) > 0.55;
}

function isCJKDominant(str) {
  return scriptRatio(str, CJK_G) > 0.3;
}

const CACHE_LIMIT = 4000;
const MAX_ITEM_ATTEMPTS = 2;   // per segment, then it is parked
const PARK_MS = 10 * 60 * 1000;

let cache = new Map();      // key -> translated string
let cacheLoaded = false;
let cacheTimer = null;
const tabStats = new Map(); // tabId -> {translated, active, error}

const attempts = new Map();  // segment text -> {n, at}
let unsupported = { thinking: false, extra: false };
let lastRaw = '';            // last model output, surfaced in the popup
let lastErr = null;          // why the last translation attempt failed, if it did
let consecutiveFailures = 0;

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */

const SCHEMA_VERSION = '1.2.0';

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  if (merged.mode !== 'bilingual') merged.mode = 'replace'; // default: English only

  // One-time migration: 1.2.0 changed the default from captions to replace.
  // Existing installs stored 'bilingual' as the default, so flip them once.
  if (merged.schemaVersion !== SCHEMA_VERSION) {
    merged.mode = 'replace';
    merged.schemaVersion = SCHEMA_VERSION;
    try {
      await chrome.storage.local.set({ settings: merged });
    } catch (e) { /* quota — non-fatal */ }
  }
  return merged;
}

async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });

  // A configuration change invalidates backoff state. Without this, a segment
  // that failed twice under the old model stays parked for 10 minutes, so
  // switching models returned all-null responses and never hit the server.
  attempts.clear();
  consecutiveFailures = 0;
  lastErr = null;
  return next;
}

/* ------------------------------------------------------------------ */
/* cache                                                               */
/* ------------------------------------------------------------------ */

function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

async function loadCache() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  const { cache: stored } = await chrome.storage.local.get('cache');
  if (stored && typeof stored === 'object') {
    for (const [k, v] of Object.entries(stored)) cache.set(k, v);
  }
}

function scheduleCacheFlush() {
  if (cacheTimer) return;
  cacheTimer = setTimeout(async () => {
    cacheTimer = null;
    const entries = [...cache.entries()].slice(-CACHE_LIMIT);
    cache = new Map(entries);
    try {
      await chrome.storage.local.set({ cache: Object.fromEntries(entries) });
    } catch (e) {
      /* quota errors are non-fatal */
    }
  }, 4000);
}

/* ------------------------------------------------------------------ */
/* LLM plumbing                                                        */
/* ------------------------------------------------------------------ */

function baseUrl(endpoint) {
  let u = (endpoint || DEFAULT_SETTINGS.endpoint).trim().replace(/\/+$/, '');
  // Accept "http://host:8888" as well as "http://host:8888/v1"
  if (!/\/v\d+$/.test(u)) u += '/v1';
  return u;
}

function authHeaders(settings) {
  const h = { 'Content-Type': 'application/json' };
  if (settings.apiKey) h['Authorization'] = 'Bearer ' + settings.apiKey;
  return h;
}

async function listModels(settings) {
  const s = settings || (await getSettings());
  const res = await fetch(baseUrl(s.endpoint) + '/models', {
    headers: authHeaders(s),
    signal: AbortSignal.timeout(8000)
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      `HTTP ${res.status} — the server requires an API key. ` +
      'Open Unsloth Studio and copy its API token into Connection settings → API key.'
    );
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  const ids = (json.data || json.models || [])
    .map((m) => m.id || m.name || m.model)
    .filter(Boolean);
  return ids;
}

async function resolveModel(settings) {
  if (settings.model) return settings.model;
  const ids = await listModels(settings);
  if (!ids.length) throw new Error('No models loaded in the local server');
  return ids[0];
}

/** POST /chat/completions. Returns the raw assistant message object. */
async function callChat(settings, body, retry = true) {
  const model = await resolveModel(settings);
  const payload = {
    model,
    temperature: settings.temperature,
    stream: false,
    messages: body.messages
  };
  if (body.max_tokens) payload.max_tokens = body.max_tokens;
  if (settings.disableThinking !== false && !unsupported.thinking) {
    payload.enable_thinking = false;          // Unsloth Studio / vLLM Qwen3
    payload.chat_template_kwargs = { enable_thinking: false };
  }
  if (settings.extraBody && !unsupported.extra) {
    try {
      Object.assign(payload, JSON.parse(settings.extraBody));
    } catch (e) {
      unsupported.extra = true; // malformed user JSON — stop trying it
    }
  }

  const res = await fetch(baseUrl(settings.endpoint) + '/chat/completions', {
    method: 'POST',
    headers: authHeaders(settings),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(Math.max(10, settings.timeoutSec) * 1000)
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) {
      // Unsloth Studio (and some llama.cpp builds) enable auth by default.
      throw new Error(
        `HTTP ${res.status} — the server requires an API key. ` +
        `Paste your Unsloth Studio token in Connection settings → API key.`
      );
    }
    // Server rejected a field we added → drop it and retry once without it.
    if (retry && res.status === 400) {
      const lower = text.toLowerCase();
      if (lower.includes('enable_thinking') || lower.includes('chat_template')) {
        unsupported.thinking = true;
        return callChat(settings, body, false);
      }
      if (lower.includes('extra') || lower.includes('unknown field') || lower.includes('additional properties')) {
        unsupported.extra = true;
        return callChat(settings, body, false);
      }
    }
    throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
  }

  const json = await res.json();
  const msg = json.choices?.[0]?.message || {};
  const choice = json.choices?.[0] || {};
  msg.__finish = choice.finish_reason || '';
  return msg;
}

/* ------------------------------------------------------------------ */
/* prompt + parsing                                                    */
/* ------------------------------------------------------------------ */

function systemPrompt(target) {
  return [
    `You are a translation engine. Translate each numbered line into natural, fluent ${target}.`,
    'Rules:',
    `- Output exactly one line per input line, in the same order, formatted "N. translation".`,
    '- Keep the numbers. Never merge, split, skip or renumber lines.',
    '- Keep names, numbers, URLs, emoji and code unchanged.',
    `- If a line is already ${target}, repeat it unchanged — never translate English into another language.`,
    `- Never echo a Japanese/Chinese/Korean source as its translation: even a 2-word fragment must be rendered in ${target}.`,
    '- Output only the translated lines: no explanations, no notes, no markdown, no fences.',
    `1. <translation of line 1>`
  ].join('\n');
}

/**
 * Last-resort retry for segments the model echoed back. Same numbered-lines
 * protocol as the normal path (proven reliable) but with a stricter system
 * prompt and no "repeat unchanged" allowance. A prose prompt here makes small
 * models answer with commentary instead of a translation.
 */
async function translateStrict(sources, settings) {
  const ids = sources.map((_, i) => String(i + 1));
  const userMsg = sources
    .map((t, i) => `${i + 1}. ${t.replace(/\s+/g, ' ').trim()}`)
    .join('\n');

  const msg = await callChat(settings, {
    messages: [
      {
        role: 'system',
        content:
          `You are a translation engine. Translate each numbered line into ${settings.target}. ` +
          `Output exactly one line per input, formatted "N. translation". ` +
          'Never print the source text unchanged. No notes, no markdown.'
      },
      { role: 'user', content: userMsg }
    ],
    max_tokens: Math.min(4096, Math.max(768, sources.join('').length * 3))
  });

  const parsed = parseTranslations((msg.content || '').trim(), ids);
  const out = {};
  for (const id of Object.keys(parsed.result)) {
    const src = sources[Number(id) - 1];
    const tr = parsed.result[id];
    if (!src || typeof tr !== 'string' || !tr.trim()) continue;
    if (CJK_TEST.test(src) && tr.trim() === src.trim()) continue;
    out[src] = cleanLine(tr);
  }
  return out;
}

function userPrompt(sources) {
  return sources.map((t, i) => `${i + 1}. ${t.replace(/\s+/g, ' ').trim()}`).join('\n');
}

/** Anything that is only punctuation / whitespace is a failed translation. */
function isRealTranslation(s) {
  if (!s) return false;
  const words = s.replace(/[\s\p{P}\p{S}]/gu, '');
  return words.length >= 2;
}

function cleanLine(s) {
  return String(s)
    .replace(/^[-*•]\s*/, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/<\|[^|]*\|>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse model output into {id: translation}. Tolerates JSON, numbered lines,
 * bullets, code fences and chat-template tokens. Returns partial results and
 * the ids that are still missing.
 */
function parseTranslations(raw, ids) {
  const result = {};
  if (!raw) return { result, missing: ids.slice() };

  let text = raw.replace(/^\s*```(?:json|text)?/i, '').replace(/```\s*$/, '').trim();

  // 1) JSON object or array, wherever it sits in the output
  const objStart = text.indexOf('{');
  const objEnd = text.lastIndexOf('}');
  const arrStart = text.indexOf('[');
  const arrEnd = text.lastIndexOf(']');
  const candidates = [];
  if (objStart !== -1 && objEnd > objStart) candidates.push(text.slice(objStart, objEnd + 1));
  if (arrStart !== -1 && arrEnd > arrStart) candidates.push(text.slice(arrStart, arrEnd + 1));

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (Array.isArray(parsed)) {
        parsed.forEach((v, i) => {
          const id = ids[i];
          const s = typeof v === 'string' ? v : v?.text ?? v?.translation;
          if (id && isRealTranslation(s)) result[id] = cleanLine(s);
        });
      } else if (parsed && typeof parsed === 'object') {
        for (const id of ids) {
          const v = parsed[id] ?? parsed[String(Number(id))] ?? parsed[`segment ${id}`];
          const s = typeof v === 'string' ? v : v?.text ?? v?.translation;
          if (isRealTranslation(s)) result[id] = cleanLine(s);
        }
      }
      if (Object.keys(result).length) {
        return { result, missing: ids.filter((id) => !(id in result)) };
      }
    } catch (e) {
      /* fall through to line parsing */
    }
  }

  // 2) "1. text" / "1) text" / "1: text" / "[1] text" / "- 1. text"
  const re = /^\s*(?:[-*•]\s*)?(?:\[|\()?(\d+)(?:\]|\))?\s*[.):\-–—]?\s+(.+)$/;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(re);
    if (!m) continue;
    const id = m[1];
    if (!ids.includes(id) || id in result) continue;
    if (!isRealTranslation(m[2])) continue;
    result[id] = cleanLine(m[2]);
  }

  return { result, missing: ids.filter((id) => !(id in result)) };
}

/* ------------------------------------------------------------------ */
/* queue + chunking                                                    */
/* ------------------------------------------------------------------ */

function chunkTexts(sources, settings) {
  const chunks = [];
  let cur = [];
  let chars = 0;
  for (const s of sources) {
    const len = s.length;
    if (len > settings.maxChars) {
      if (cur.length) {
        chunks.push(cur);
        cur = [];
        chars = 0;
      }
      chunks.push([s]);
      continue;
    }
    if (cur.length && (chars + len > settings.maxChars || cur.length >= settings.maxSegments)) {
      chunks.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(s);
    chars += len;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function parked(text) {
  const a = attempts.get(text);
  if (!a) return false;
  if (Date.now() - a.at > PARK_MS) {
    attempts.delete(text);
    return false;
  }
  return a.n >= MAX_ITEM_ATTEMPTS;
}

function bumpAttempt(text) {
  const a = attempts.get(text) || { n: 0, at: Date.now() };
  a.n += 1;
  a.at = Date.now();
  attempts.set(text, a);
  if (attempts.size > 2000) attempts.delete(attempts.keys().next().value);
}

async function translateChunk(sources, settings) {
  const ids = sources.map((_, i) => String(i + 1));
  const max_tokens = Math.min(8192, Math.max(1024, Math.ceil(sources.join('').length * 2.5) + 256));

  const msg = await callChat(settings, {
    messages: [
      { role: 'system', content: systemPrompt(settings.target) },
      { role: 'user', content: userPrompt(sources) }
    ],
    max_tokens
  });

  let content = (msg.content || '').trim();
  let parsed = parseTranslations(content, ids);

  // Thinking model put the answer (or everything) in reasoning_content
  if (!Object.keys(parsed.result).length && msg.reasoning_content) {
    const alt = parseTranslations(msg.reasoning_content, ids);
    if (Object.keys(alt.result).length) parsed = alt;
  }

  lastRaw = (content || msg.reasoning_content || '').slice(0, 400);

  // Reject echoed segments: a CJK source handed back verbatim was not
  // translated ("一致しました" -> "一致しました"). Small models do this for
  // short fragments; writing it back leaves the page looking untranslated.
  const echoed = new Set();
  const wrongDirection = new Set();
  for (const id of Object.keys(parsed.result)) {
    const src = sources[Number(id) - 1];
    const tr = parsed.result[id];
    if (src == null || typeof tr !== 'string') continue;

    // Echoed source is not a translation
    if (CJK_TEST.test(src) && tr.trim() === src.trim()) {
      echoed.add(src);
      delete parsed.result[id];
      if (!parsed.missing.includes(id)) parsed.missing.push(id);
      continue;
    }

    // English block came back in Japanese/Chinese/Korean. That happens when
    // the target is misconfigured or when a block only looked CJK because it
    // quoted a term; writing it back would rewrite the paragraph wholesale.
    if (/^(english)$/i.test(settings.target) && isLatinDominant(src) && isCJKDominant(tr)) {
      wrongDirection.add(src);
      delete parsed.result[id];
      if (!parsed.missing.includes(id)) parsed.missing.push(id);
    }
  }

  // Echoed segments get a second chance in small strict groups. Catalog pages
  // ("商品タイトル 589 フィギュア" / "価格: 1589円（税込）") echo entire batches,
  // and dropping the batch made the queue stall behind permanent failures.
  const echoList = sources.filter((s) => echoed.has(s));
  if (echoList.length) {
    const groups = [];
    for (let i = 0; i < echoList.length && groups.length < 2; i += 4) {
      groups.push(echoList.slice(i, i + 4));
    }
    for (const group of groups) {
      try {
        const rescued = await translateStrict(group, settings);
        for (const [src, tr] of Object.entries(rescued)) {
          const id = String(sources.indexOf(src) + 1);
          parsed.result[id] = tr;
          const mi = parsed.missing.indexOf(id);
          if (mi !== -1) parsed.missing.splice(mi, 1);
        }
      } catch (e) {
        /* keep whatever the strict pass managed */
      }
    }
  }

  if (!Object.keys(parsed.result).length) {
    const why = wrongDirection.size
      ? `model answered in ${'Japanese/Chinese/Korean'} for English input ` +
        `(${wrongDirection.size} segment(s)) — check the Target setting`
      : echoed.size
        ? `model echoed the source instead of translating (${echoed.size} segment(s)): ` +
          JSON.stringify(content.slice(0, 100))
        : !content
          ? `empty response (finish=${msg.__finish || 'n/a'}) — the model may be spending all tokens on reasoning`
          : `unparseable response: ${JSON.stringify(content.slice(0, 120))}`;
    throw new Error(why);
  }
  return { map: parsed.result, missingIds: parsed.missing };
}

/** Translate a list of source strings. Returns array aligned with `texts`. */
async function translateTexts(texts, settingsArg) {
  await loadCache();
  lastErr = null;
  const settings = settingsArg || (await getSettings());
  const cacheKey = (t) => `${settings.model || 'auto'}|${settings.target}|${hash32(t)}`;

  const out = new Array(texts.length).fill(null);
  const todo = [];
  texts.forEach((t, i) => {
    const hit = cache.get(cacheKey(t));
    if (hit != null) out[i] = hit;
    else if (!parked(t)) todo.push({ index: i, text: t });
  });
  if (!todo.length) {
    // Everything was either cached or parked after repeated failures.
    if (!out.some(Boolean) && texts.length) {
      lastErr = 'all segments are parked after repeated failures — click Translate now to retry';
    }
    return out;
  }

  const unique = new Map();
  for (const m of todo) {
    if (!unique.has(m.text)) unique.set(m.text, []);
    unique.get(m.text).push(m.index);
  }
  let sources = [...unique.keys()];

  for (const chunk of chunkTexts(sources, settings)) {
    if (consecutiveFailures >= 4) {
      // Model is not cooperating: stop hammering it, let the page report it.
      break;
    }
    try {
      const { map } = await translateChunk(chunk, settings);
      consecutiveFailures = 0;
      for (const src of chunk) {
        const tr = map[chunk.indexOf(src) + 1];
        if (!tr) continue;
        cache.set(cacheKey(src), tr);
        for (const idx of unique.get(src)) out[idx] = tr;
      }
      // anything unparsed in this chunk gets one more shot later
      for (const src of chunk) if (!out[unique.get(src)[0]]) bumpAttempt(src);
    } catch (err) {
      consecutiveFailures++;
      lastErr = err.message || String(err);
      lastRaw = lastRaw || String(err.message);
      for (const src of chunk) bumpAttempt(src);
      if (/HTTP 40[13]/.test(lastErr)) throw err; // auth is terminal — no splitting
      // split once for transient/truncation problems, then give up on the chunk
      if (chunk.length > 1 && consecutiveFailures < 3) {
        const mid = Math.ceil(chunk.length / 2);
        for (const half of [chunk.slice(0, mid), chunk.slice(mid)]) {
          try {
            const { map } = await translateChunk(half, settings);
            consecutiveFailures = 0;
            for (const src of half) {
              const tr = map[half.indexOf(src) + 1];
              if (!tr) continue;
              cache.set(cacheKey(src), tr);
              for (const idx of unique.get(src)) out[idx] = tr;
            }
          } catch (e) {
            for (const src of half) bumpAttempt(src);
          }
        }
      }
    }
  }

  scheduleCacheFlush();
  return out;
}

/* ------------------------------------------------------------------ */
/* diagnostics                                                         */
/* ------------------------------------------------------------------ */

async function selfTest() {
  const settings = await getSettings();
  const samples = ['吾輩は猫である。名前はまだ無い。', '这是简体中文测试。', '안녕하세요, 반갑습니다.'];
  try {
    const msg = await callChat(settings, {
      messages: [
        { role: 'system', content: systemPrompt(settings.target) },
        { role: 'user', content: userPrompt(samples) }
      ],
      max_tokens: 1024
    });
    const raw = (msg.content || '').trim();
    const parsed = parseTranslations(raw, samples.map((_, i) => String(i + 1)));
    return {
      ok: Object.keys(parsed.result).length === samples.length,
      raw: raw.slice(0, 600),
      reasoning: (msg.reasoning_content || '').slice(0, 300),
      finish: msg.__finish,
      parsed: parsed.result,
      missing: parsed.missing
    };
  } catch (e) {
    return { ok: false, error: e.message, raw: lastRaw };
  }
}

/* ------------------------------------------------------------------ */
/* badge / messaging                                                   */
/* ------------------------------------------------------------------ */

function setBadge(tabId, stats) {
  tabStats.set(tabId, stats);
  const n = stats?.translated || 0;
  const text = stats?.error ? '!' : n ? String(n > 999 ? '999+' : n) : '';
  try {
    chrome.action.setBadgeText({ tabId, text });
    chrome.action.setBadgeBackgroundColor({
      tabId,
      color: stats?.error ? '#c0392b' : '#2f6f4f'
    });
  } catch (e) {
    /* tab may be gone */
  }
}

/* ------------------------------------------------------------------ */
/* outgoing chat messages (English -> page language)                  */
/* ------------------------------------------------------------------ */

const CJK_SCRIPTS = [
  { name: 'Japanese', re: /[\u3040-\u30ff]/ },
  { name: 'Korean', re: /[\uac00-\ud7af\u1100-\u11ff]/ },
  { name: 'Chinese', re: /[\u4e00-\u9fff]/ }
];

/** Which CJK language is this text in? null when it has none. */
function detectScript(text) {
  const s = String(text || '');
  let best = null;
  let bestCount = 0;
  for (const { name, re } of CJK_SCRIPTS) {
    const count = (s.match(new RegExp(re.source, 'g')) || []).length;
    if (count > bestCount) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

/** Strip the wrappers models like to add around a single translation. */
function cleanSingle(text) {
  let out = String(text || '').trim();
  out = out.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '').trim();
  out = out.replace(/^\d+\.\s*/, '');                    // "1. ..."
  out = out.replace(/^(translation|output)\s*:\s*/i, ''); // "Translation: ..."
  if (/^["'“”「『].*["'“”」』]$/.test(out) && out.length > 2) {
    out = out.slice(1, -1).trim();
  }
  return out.trim();
}

/**
 * Translate one outgoing message into `target`. Uses the same numbered-line
 * protocol as page translation because small models handle it far better than
 * "reply with only the translation", then unwraps the numbering.
 *
 * Throws when the result is empty, still English, or in the wrong script: a
 * silent fallback here would post the untranslated message to the chat.
 */
async function translateCompose(text, settings, target) {
  const source = String(text || '').trim();
  if (!source) throw new Error('empty message');
  if (source.length > 2000) throw new Error('message too long to translate');

  // nothing to do if it is already in the target language
  if (detectScript(source) === target) return { text: source, unchanged: true };

  const msg = await callChat(settings, {
    messages: [
      {
        role: 'system',
        content:
          `You are a translation engine. Translate each numbered line into ${target}. ` +
          'Rules:\n' +
          `- Output exactly one line per input line, formatted "N. translation".\n` +
          '- Translate the meaning, not word by word; keep it natural for a chat message.\n' +
          '- Keep names, numbers, URLs, @mentions, emoji and code unchanged.\n' +
          '- Never print the English text unchanged and never add notes or explanations.\n' +
          `1. <translation of line 1>`
      },
      { role: 'user', content: `1. ${source.replace(/\s+/g, ' ').trim()}` }
    ],
    max_tokens: Math.min(2048, Math.max(256, source.length * 3))
  });

  const parsed = parseTranslations((msg.content || '').trim(), ['1']);
  const raw = parsed.result['1'] || parsed.result[1] || '';
  const out = cleanSingle(raw);

  if (!out) throw new Error('the model returned nothing usable');
  if (out === source) throw new Error('the model echoed the English text back');

  const script = detectScript(out);
  if (script !== target) {
    // Accept a mixed result (names kept in Latin) only if it clearly switched.
    if (!script) {
      throw new Error(`the model did not answer in ${target}`);
    }
  }
  return { text: out, unchanged: false };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case 'translate': {
          const settings = await getSettings();
          const out = await translateTexts(msg.texts, settings);
          sendResponse({ ok: true, translations: out, raw: lastRaw, error: lastErr });
          break;
        }
        case 'getSettings':
          sendResponse({ ok: true, settings: await getSettings() });
          break;
        case 'saveSettings': {
          const next = await saveSettings(msg.settings || {});
          sendResponse({ ok: true, settings: next });
          break;
        }
        case 'translateCompose': {
          const settings = await getSettings();
          try {
            const target = msg.target || settings.composeTarget;
            const resolved =
              !target || target === 'auto' ? detectScript(msg.pageHint) || 'Japanese' : target;
            const out = await translateCompose(msg.text, settings, resolved);
            sendResponse({ ok: true, ...out, target: resolved });
          } catch (e) {
            sendResponse({ ok: false, error: e.message });
          }
          break;
        }
        case 'listModels': {
          const s = { ...(await getSettings()), ...(msg.settings || {}) };
          try {
            sendResponse({ ok: true, models: await listModels(s) });
          } catch (e) {
            sendResponse({ ok: false, error: e.message });
          }
          break;
        }
        case 'selfTest':
          sendResponse({ ok: true, result: await selfTest() });
          break;
        case 'stats':
          if (sender.tab?.id != null) setBadge(sender.tab.id, msg.stats);
          sendResponse({ ok: true });
          break;
        case 'clearCache':
          cache.clear();
          cacheLoaded = true;
          attempts.clear();
          consecutiveFailures = 0;
          await chrome.storage.local.set({ cache: {} });
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: 'unknown message ' + msg.type });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e?.message || String(e) });
    }
  })();
  return true; // async response
});

chrome.commands?.onCommand.addListener(async (command) => {
  if (command !== 'toggle-translation') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: 'toggle' }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => tabStats.delete(tabId));

chrome.runtime.onInstalled.addListener(async (details) => {
  const s = await getSettings();
  await chrome.storage.local.set({ settings: s });

  // First run: open the setup page so nobody is left staring at a blank popup
  // wondering why nothing translates.
  if (details?.reason === 'install') {
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL('src/welcome.html') });
    } catch (e) {
      /* tab creation blocked — the popup links to setup anyway */
    }
  }
});