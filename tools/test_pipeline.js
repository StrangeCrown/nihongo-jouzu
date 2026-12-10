/* Headless harness: loads background.js with stubbed chrome.* APIs and runs
 * real translation requests against a live OpenAI-compatible server.
 * Usage: node tools/test_pipeline.js <endpoint> <model>
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const cfg = require('./config');
const endpoint = process.argv[2] || cfg.endpoint;
const model = process.argv[3] || cfg.model;

let handler = null;
const listeners = { onMessage: [], onInstalled: [], onCommand: [] };

globalThis.chrome = {
  storage: {
    local: {
      _data: { settings: { endpoint, model, mode: 'bilingual', target: 'English' } },
      async get() { return { ...this._data }; },
      async set(obj) { Object.assign(this._data, obj); }
    },
    onChanged: { addListener() {} }
  },
  runtime: {
    onMessage: { addListener(fn) { listeners.onMessage.push(fn); } },
    onInstalled: { addListener(fn) { listeners.onInstalled.push(fn); } },
    lastError: null
  },
  tabs: { onRemoved: { addListener() {} }, query: async () => [] },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
  commands: { onCommand: { addListener(fn) { listeners.onCommand.push(fn); } } }
};

const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'background.js'), 'utf8');
vm.runInThisContext(code, { filename: 'background.js' });
if (!listeners.onMessage.length) throw new Error('handler not registered');
handler = listeners.onMessage[0];

function send(msg) {
  return new Promise((resolve) => {
    const ret = handler(msg, { tab: { id: 1 } }, resolve);
    if (ret !== true) resolve({ ok: false, error: 'sync handler' });
  });
}

const CASES = {
  ja: [
    '吾輩は猫である。名前はまだ無い。',
    '東京都渋谷区で新しいカフェがオープンしました。',
    'このページには翻訳すべきテキストが含まれています。'
  ],
  zh: [
    '这是一段简体中文，用于测试翻译质量。',
    '请把这段文字翻译成英文，不要添加任何解释。',
    '2026年第三季度的营收同比增长 18.4%。'
  ],
  ko: [
    '안녕하세요, 오늘 날씨가 정말 좋네요.',
    '이 문장은 한국어에서 영어로 번역되어야 합니다.',
    '가격은 12,000원이며 배송비는 무료입니다.'
  ]
};

(async () => {
  let fails = 0;
  for (const [lang, texts] of Object.entries(CASES)) {
    const t0 = Date.now();
    const res = await send({ type: 'translate', texts });
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    if (!res.ok) {
      console.log(`[${lang}] FAILED: ${res.error}`);
      fails++;
      continue;
    }
    const tr = res.translations || [];
    let okCount = 0;
    texts.forEach((src, i) => {
      const out = tr[i];
      const bad = !out || /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/.test(out);
      if (!bad) okCount++;
      console.log(
        `[${lang} ${bad ? 'BAD ' : 'ok  '}] ${src}\n      -> ${out ?? '<null>'}`
      );
    });
    if (okCount !== texts.length) fails++;
    console.log(`[${lang}] ${okCount}/${texts.length} translated in ${dt}s\n`);
  }

  // cache hit check: repeat first batch, should be instant
  const t0 = Date.now();
  await send({ type: 'translate', texts: CASES.ja });
  console.log(`cache replay: ${Date.now() - t0} ms (should be ~0)`);

  // model list
  const models = await send({ type: 'listModels' });
  console.log('models:', models.ok ? models.models.join(', ') : 'ERR ' + models.error);

  console.log(fails ? `\n${fails} batch(es) failed` : '\nALL BATCHES OK');
  process.exit(fails ? 1 : 0);
})();