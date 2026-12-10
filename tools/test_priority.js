/* Two behaviours that only show up against a live page:
 *
 *  1. a framework re-rendering the same text node must not cause an
 *     English -> Japanese -> English flip (and must not re-request the model)
 *  2. live chat lines must be translated before ordinary page text, newest first
 *
 *   npm run mock
 *   LLMT_ENDPOINT=http://127.0.0.1:8877/v1 node tools/test_priority.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('./config');

const [exe] = cfg.browserArgs(process.argv.slice(2));
const endpoint = cfg.endpoint;
const model = cfg.model;
const FIXTURES = process.env.LLMT_FIXTURES || 'http://127.0.0.1:8899';
const mockBase = endpoint.replace(/\/v1\/?$/, '');
// Random port: a leaked browser from an earlier run must never be mistaken
// for this one (it would answer CDP with stale extension state).
const port = 9236 + Math.floor(Math.random() * 400);
const extDir = path.resolve(__dirname, '..');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
  if (!ok) fails.push(label);
};

class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve } = this.pending.get(m.id);
        this.pending.delete(m.id);
        resolve(m);
      }
    });
  }
  ready() {
    return new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.pending.set(id, { resolve });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return r.result?.result?.value;
  }
}

const mockCalls = async () => (await fetch(`${mockBase}/__requests`)).json();
const mockReset = async () => fetch(`${mockBase}/__reset`).then((r) => r.json());

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'llmt-prio-'));
  const browser = spawn(
    exe,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      `--load-extension=${extDir}`,
      `--disable-extensions-except=${extDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1200,900',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let sw = null;
  for (let i = 0; i < 40 && !sw; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      for (const t of targets.filter((x) => x.type === 'service_worker')) {
        const c = new CDP(t.webSocketDebuggerUrl);
        await c.ready();
        await c.send('Runtime.enable');
        const name = await c.eval('chrome.runtime.getManifest().name');
        if (name === JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')).name) {
          sw = t;
          break;
        }
      }
    } catch (e) {
      /* booting */
    }
    if (!sw) await wait(400);
  }
  if (!sw) {
    console.error('extension service worker not found');
    process.exit(1);
  }

  const swc = new CDP(sw.webSocketDebuggerUrl);
  await swc.ready();
  await swc.send('Runtime.enable');

  const settings = {
    endpoint,
    model,
    enabled: true,
    mode: 'replace',
    target: 'English',
    visibleOnly: false,
    priorityChat: true,
    disabledSites: [],
    maxChars: 1600,
    maxSegments: 32,
    timeoutSec: 60
  };
  await swc.eval(`chrome.storage.local.set({settings: ${JSON.stringify(settings)}}).then(()=>1)`);
  // let the write land before any page reads its settings
  await wait(500);

  const open = async (url) => {
    const page = await (
      await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })
    ).json();
    const c = new CDP(page.webSocketDebuggerUrl);
    await c.ready();
    await c.send('Page.enable');
    await c.send('Runtime.enable');
    return c;
  };

  /* ---------------- 1. re-render must not flip-flop ---------------- */
  await mockReset();
  const pc = await open(`${FIXTURES}/rerender/index.html`);
  await wait(3000);

  // watch the title for 3s: it must stay translated the whole time
  const samples = [];
  for (let i = 0; i < 12; i++) {
    // innerText, not textContent: the original stays in the DOM, hidden.
    // Sample the anchor (h1), which is what holds the translation block.
    samples.push(await pc.eval("document.querySelector('h1').innerText"));
    await wait(250);
  }
  const renders = await pc.eval('window.__renders');
  const nonEnglish = samples.filter((s) => /[\u3040-\u30ff\u4e00-\u9fff]/.test(s || '')).length;
  check(renders > 4, `the fixture really did re-render (${renders} renders)`);
  check(nonEnglish === 0, `title never reverted to Japanese (${nonEnglish}/${samples.length} samples were CJK)`);
  const distinct = [...new Set(samples.map((s) => (s || '').trim()))];
  check(
    distinct.length === 1 && distinct[0] === 'MOCK 1: translated',
    `title stayed on the same translation throughout (saw ${JSON.stringify(distinct)})`
  );

  const calls = await mockCalls();
  check(calls.length <= 2, `re-renders did not cost a request each (${calls.length} requests)`);

  /* ---------------- 2. chat first, newest first ---------------- */
  await mockReset();
  const pc2 = await open(`${FIXTURES}/chatfeed/index.html`);
  await wait(3500);

  const calls2 = await mockCalls();
  const first = calls2[0] || { texts: [] };
  const joined = (first.texts || []).join(' | ');
  check(!!calls2.length, `the feed produced requests (${calls2.length})`);
  check(
    /三番目|二番目/.test(joined),
    `the first batch carried chat lines: ${JSON.stringify(first.texts)}`
  );
  const firstChat = (first.texts || []).findIndex((t) => /メッセージです/.test(t));
  const firstProse = (first.texts || []).findIndex((t) => /本文の段落|見出し/.test(t));
  check(
    firstChat !== -1 && (firstProse === -1 || firstChat < firstProse),
    `chat lines came before page prose in the batch (${firstChat} < ${firstProse})`
  );

  const newer = (first.texts || []).findIndex((t) => /三番目/.test(t));
  const older = (first.texts || []).findIndex((t) => /最初の/.test(t));
  check(newer !== -1 && older !== -1, 'both newest and oldest chat lines were in the first batch');
  check(newer < older, `newest chat line came before the oldest (${newer} < ${older})`);

  if (process.platform === 'win32') {
    try {
      require('child_process').execFileSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], {
        stdio: 'ignore'
      });
    } catch (e) {
      /* already gone */
    }
  } else {
    browser.kill();
  }
  console.log(fails.length ? '\nFAILURES:\n- ' + fails.join('\n- ') : '\nPRIORITY TEST PASSED');
  process.exit(fails.length ? 1 : 0);
})();
