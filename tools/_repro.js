/* Reproduce the "empty / just a dash" failure and inspect raw model output. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const cfg = require('./config');
const endpoint = process.argv[2] || cfg.endpoint;
const model = process.argv[3] || cfg.model;

let listener = null;
globalThis.chrome = {
  storage: {
    local: {
      _d: { settings: { endpoint, model, mode: 'bilingual', target: 'English', maxChars: 1600, maxSegments: 32, temperature: 0.2, timeoutSec: 180, enabled: true, disabledSites: [], extraBody: '' } },
      async get() { return { ...this._d }; },
      async set(o) { Object.assign(this._d, o); }
    },
    onChanged: { addListener() {} }
  },
  runtime: {
    onMessage: { addListener: (fn) => (listener = fn) },
    onInstalled: { addListener() {} }, lastError: null
  },
  tabs: { onRemoved: { addListener() {} }, query: async () => [] },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
  commands: { onCommand: { addListener() {} } }
};

// capture raw responses
const raws = [];
const _fetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const res = await _fetch(url, opts);
  if (String(url).includes('chat/completions')) {
    const clone = res.clone();
    const body = await clone.text();
    raws.push({ req: JSON.parse(opts.body), res: body });
  }
  return res;
};

vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'background.js'), 'utf8'), { filename: 'background.js' });

const send = (msg) => new Promise((r) => listener(msg, { tab: { id: 1 } }, r));

(async () => {
  const texts = [
    '今日はいい天気ですね。散歩でも行きましょうか。',
    '新作のゲームを買ったけど、まだ全然やる時間がない……仕事が忙しすぎる。',
    'このアプリ、通知が来ないんだけど設定どこにあるの？'
  ];
  const t0 = Date.now();
  const res = await send({ type: 'translate', texts });
  console.log('result ok=%s  %sms', res.ok, Date.now() - t0);
  console.log('translations:', JSON.stringify(res.translations, null, 1));
  console.log('error:', res.error || '-');

  raws.forEach((r, i) => {
    const m = r.res ? JSON.parse(r.res).choices?.[0]?.message?.content : null;
    const fr = r.res ? JSON.parse(r.res).choices?.[0]?.finish_reason : null;
    console.log(`\n--- request ${i + 1}: ${r.req.messages[1].content.length} chars in, max_tokens=${r.req.max_tokens}, finish=${fr}`);
    console.log('RAW CONTENT >>>', JSON.stringify(m));
  });
  process.exit(0);
})();
