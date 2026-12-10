/* Protocol tests with a stubbed server: dash-only output, thinking-only
 * output, JSON output, and empty output (the failure the user hit). */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let listener = null;
const settings = {
  endpoint: 'http://127.0.0.1:8888/v1', apiKey: '', model: 'test', mode: 'bilingual',
  target: 'English', enabled: true, disabledSites: [], maxChars: 1200, maxSegments: 24,
  temperature: 0.2, timeoutSec: 60, disableThinking: true, extraBody: ''
};

globalThis.chrome = {
  storage: {
    local: {
      _d: { settings },
      async get() { return { ...this._d }; },
      async set(o) { Object.assign(this._d, o); }
    },
    onChanged: { addListener() {} }
  },
  runtime: { onMessage: { addListener: (fn) => (listener = fn) }, onInstalled: { addListener() {} }, lastError: null },
  tabs: { onRemoved: { addListener() {} }, query: async () => [] },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
  commands: { onCommand: { addListener() {} } }
};

let reply = { content: '', reasoning_content: '' };
globalThis.fetch = async (url, opts) => {
  if (String(url).endsWith('/models')) {
    return { ok: true, json: async () => ({ data: [{ id: 'test' }] }) };
  }
  const body = JSON.parse(opts.body);
  const n = (body.messages[1].content.match(/^\s*(?:[-*•]\s*)?\d+[.):]/gm) || []).length;
  return {
    ok: true,
    json: async () => ({
      choices: [{
        finish_reason: reply.finish || 'stop',
        message: {
          content: typeof reply.content === 'function' ? reply.content(n) : reply.content,
          reasoning_content: reply.reasoning_content || ''
        }
      }]
    })
  };
};

vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'background.js'), 'utf8'), { filename: 'background.js' });
const send = (msg) => new Promise((r) => listener(msg, { tab: { id: 1 } }, r));

const fails = [];
const check = (cond, label) => { if (!cond) fails.push(label); console.log((cond ? 'PASS ' : 'FAIL ') + label); };
const TEXTS = ['今日はいい天気ですね。', '이것은 한국어입니다.', '这是中文。'];

(async () => {
  // a) well-behaved model
  reply = { content: '1. The weather is nice today.\n2. This is Korean.\n3. This is Chinese.' };
  let r = await send({ type: 'translate', texts: TEXTS });
  check(r.ok && r.translations.every((t) => t && t.startsWith('This') || t?.startsWith('The')), 'numbered lines parsed');
  console.log('   ', JSON.stringify(r.translations));

  // b) bullet-prefixed + stray preamble (common with 8B)
  reply = { content: 'Here are the translations:\n- 1. Nice weather today.\n- 2. This is Korean.\n- 3. This is Chinese.' };
  r = await send({ type: 'translate', texts: ['新しい文章です。', '또 다른 문장.', '另一个句子。'] });
  check(r.ok && r.translations.every(Boolean), 'bullets + preamble tolerated');
  console.log('   ', JSON.stringify(r.translations));

  // c) thinking model: answer only in reasoning_content
  reply = { content: '', reasoning_content: '1. A cat has no name yet.\n2. A second line.\n3. Third.' };
  r = await send({ type: 'translate', texts: ['猫は名前がない。', '二行目。', '三つ目。'] });
  check(r.ok && r.translations.every(Boolean), 'reasoning_content salvaged');

  // d) JSON still works
  reply = { content: '{"1":"One.","2":"Two.","3":"Three."}' };
  r = await send({ type: 'translate', texts: ['一。', '二。', '三。'] });
  check(r.ok && r.translations.join(' ') === 'One. Two. Three.', 'JSON output parsed');

  // d2) echoed source must be rejected, not written back as "translated"
  reply = { content: '1. 一致しました\n2. 一致しました\n3. 一致しました' };
  r = await send({ type: 'translate', texts: ['一致しました', '一致しました', '一致しました'] });
  check(r.translations.every((v) => v === null) && /unparseable|empty|echoed/.test(r.error || ''),
    'echoed source rejected: ' + JSON.stringify(String(r.error).slice(0, 90)));

  // d3) wrong direction: English source answered in Japanese is rejected
  reply = { content: '1. これは日本語で返された回答です。' };
  r = await send({ type: 'translate', texts: ['This English sentence must stay English in the output.'] });
  check(r.translations.every((v) => v === null) && /Japanese|Target/.test(r.error || ''),
    'English input answered in Japanese is rejected: ' + JSON.stringify(String(r.error).slice(0, 80)));

  // e) THE BUG: dash-only output must be rejected, not written to the page
  reply = { content: '1. -\n2. -\n3. -' };
  r = await send({ type: 'translate', texts: ['映画を見ました。', '영화를 봤어요.', '我看电影了。'] });
  check(r.translations.every((v) => v === null) && /^unparseable|empty/.test(r.error || ''),
    'dash-only output rejected: ' + JSON.stringify(r.error));

  // f) empty content (thinking ate the budget) → clear, actionable error
  reply = { content: '', finish: 'length' };
  r = await send({ type: 'translate', texts: ['電車に乗ります。', '지하철을 탑니다.', '坐地铁。'] });
  check(r.translations.every((v) => v === null) && /empty response/.test(r.error || '') && /length/.test(r.error || ''),
    'empty content explained: ' + JSON.stringify(r.error));

  // g) retry budget: the same text is not requested forever
  reply = { content: '-' };
  let attempts = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async (u, o) => { if (!String(u).endsWith('/models')) attempts++; return orig(u, o); };
  const texts = ['同じ文章です。'];
  for (let i = 0; i < 5; i++) await send({ type: 'translate', texts });
  check(attempts <= 2, `same text retried ${attempts} time(s), capped at 2`);

  console.log(fails.length ? `\n${fails.length} FAILURE(S): ${fails.join(' | ')}` : '\nALL PROTOCOL CHECKS PASSED');
  process.exit(fails.length ? 1 : 0);
})();
