/* Model-switch regression test.
 * A text that failed twice gets parked for 10 minutes. Switching the model must
 * un-park it, clear the error, and issue a real request with the new model id —
 * otherwise the popup shows "no usable output" while nothing hits the server.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let listener = null;
const settings = {
  endpoint: 'http://127.0.0.1:9/v1', apiKey: '', model: 'model-a', mode: 'replace',
  target: 'English', enabled: true, disabledSites: [], maxChars: 1600, maxSegments: 32,
  temperature: 0.2, timeoutSec: 30, disableThinking: true, extraBody: '', schemaVersion: '1.2.0'
};

globalThis.chrome = {
  storage: {
    local: {
      _d: { settings: { ...settings }, cache: {} },
      async get(k) { return k ? { [k]: this._d[k] } : { ...this._d }; },
      async set(o) { Object.assign(this._d, o); }
    },
    onChanged: { addListener() {} }
  },
  runtime: { onMessage: { addListener: (fn) => (listener = fn) }, onInstalled: { addListener() {} }, lastError: null },
  tabs: { onRemoved: { addListener() {} }, query: async () => [] },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
  commands: { onCommand: { addListener() {} } }
};

let chatCalls = [];
let mode = 'fail'; // 'fail' -> malformed body, 'ok' -> real translations
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body || '{}');
  if (String(url).endsWith('/models')) {
    return { ok: true, json: async () => ({ data: [{ id: 'model-a' }, { id: 'model-b' }] }) };
  }
  chatCalls.push({ model: body.model, n: (body.messages?.[1]?.content || '').split('\n').length });
  if (mode === 'fail') {
    return { ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: '-' } }] }) };
  }
  const lines = (body.messages[1].content.match(/^\s*\d+\.\s*(.*)$/gm) || []).map(
    (l) => l.replace(/^\s*\d+\.\s*/, '')
  );
  return {
    ok: true,
    json: async () => ({
      choices: [{
        finish_reason: 'stop',
        message: { content: lines.map((t, i) => `${i + 1}. EN(${t})`).join('\n') }
      }]
    })
  };
};

vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'background.js'), 'utf8'), { filename: 'background.js' });
const send = (msg) => new Promise((r) => listener(msg, { tab: { id: 1 } }, r));

const fails = [];
const check = (cond, label) => { if (!cond) fails.push(label); console.log((cond ? 'PASS ' : 'FAIL ') + label); };

(async () => {
  const texts = ['パスワードが一致しません。'];

  // burn the retry budget: two failed batches park the text
  await send({ type: 'translate', texts });
  await send({ type: 'translate', texts });
  const parkedCallCount = chatCalls.length;
  check(parkedCallCount === 2, `parked after 2 attempts (chat calls = ${parkedCallCount})`);

  // sanity: while parked, a new attempt is swallowed (this was the bug)
  const before = chatCalls.length;
  const parked = await send({ type: 'translate', texts });
  check(chatCalls.length === before && parked.translations.every((v) => v === null),
    'parked text returns all-null without any request (the reported symptom)');

  // switching the model must clear parked state + error and re-request
  mode = 'ok';
  await send({ type: 'saveSettings', settings: { model: 'model-b' } });
  const sw = await send({ type: 'translate', texts });
  check(chatCalls.length === before + 1, 'a request is issued after switching models');
  check(chatCalls.at(-1)?.model === 'model-b', 'request uses the newly selected model: ' + chatCalls.at(-1)?.model);
  check(sw.translations?.[0] === 'EN(パスワードが一致しません。)', 'translation applied: ' + JSON.stringify(sw.translations));
  check(!sw.error, 'no stale error after a successful switch: ' + JSON.stringify(sw.error));

  // a failing switch must clear the old error instead of carrying it forward
  mode = 'fail';
  await send({ type: 'saveSettings', settings: { model: 'model-a' } });
  const bad = await send({ type: 'translate', texts: ['新しい文章です。'] });
  check(/unparseable|empty/.test(bad.error || ''), 'failure is reported with a reason: ' + JSON.stringify(bad.error));

  console.log(fails.length ? `\n${fails.length} FAILURE(S): ${fails.join(' | ')}` : '\nALL MODEL-SWITCH CHECKS PASSED');
  process.exit(fails.length ? 1 : 0);
})();
