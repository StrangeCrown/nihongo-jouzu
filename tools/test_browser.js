/* Live browser test: loads the unpacked extension into headless Edge/Chrome,
 * configures it to point at a local OpenAI-compatible server, visits a
 * Japanese page, and asserts that translations were injected into the DOM.
 *
 * node tools/test_browser.js [browserExe] [pageUrl] [llmEndpoint] [model]
 *   browserExe is optional: LLMT_BROWSER, or the first Chrome/Edge/Chromium found.
 *   llmEndpoint/model default to LLMT_ENDPOINT / LLMT_MODEL, i.e. 127.0.0.1:8888.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cfg = require('./config');
const [exe, ...rest] = cfg.browserArgs(process.argv.slice(2));
const pageUrl = rest[0] || 'http://127.0.0.1:8899/index.html';
const endpoint = rest[1] || cfg.endpoint;
const model = rest[2] || cfg.model;
const extDir = path.resolve(__dirname, '..');
const port = 9223;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'llmt-prof-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function getJSON(url, method = 'GET') {
  return fetch(url, { method }).then((r) => r.json());
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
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
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('timeout ' + method));
        }
      }, 120000);
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  }
}

(async () => {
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
      '--disable-gpu',
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let logs = '';
  browser.stderr.on('data', (d) => (logs += d.toString()));

  let version = null;
  for (let i = 0; i < 40; i++) {
    try {
      version = await getJSON(`http://127.0.0.1:${port}/json/version`);
      break;
    } catch (e) {
      await wait(500);
    }
  }
  if (!version) {
    console.error('browser never came up\n' + logs.slice(-2000));
    process.exit(1);
  }
  console.log('browser:', version.Browser);

  // find the extension's service worker
  let sw = null;
  for (let i = 0; i < 40; i++) {
    const targets = await getJSON(`http://127.0.0.1:${port}/json/list`);
    sw = targets.find(
      (t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://') && t.url.endsWith('/src/background.js')
    );
    if (sw) break;
    await wait(500);
  }
  if (!sw) {
    console.error('extension service worker not found — extension failed to load');
    process.exit(1);
  }
  console.log('service worker:', sw.url);

  const swc = new CDP(sw.webSocketDebuggerUrl);
  await swc.ready();
  await swc.send('Runtime.enable');

  const settings = {
    endpoint,
    model,
    mode: 'bilingual',
    target: 'English',
    enabled: true,
    disabledSites: [],
    maxChars: 1600,
    maxSegments: 32,
    temperature: 0.2,
    timeoutSec: 180,
    extraBody: ''
  };
  await swc.eval(`chrome.storage.local.set({settings: ${JSON.stringify(settings)}}).then(()=> 'stored')`);
  console.log('settings stored:', await swc.eval('chrome.storage.local.get("settings").then(x=>x.settings.endpoint)'));

  // open the test page
  const pages = await getJSON(`http://127.0.0.1:${port}/json/list`);
  const page = pages.find((t) => t.type === 'page');
  const pc = new CDP(page.webSocketDebuggerUrl);
  await pc.ready();
  await pc.send('Page.enable');
  await pc.send('Runtime.enable');
  await pc.send('Page.navigate', { url: pageUrl });
  await wait(2000);

  // wait for translations to appear (model inference is slow on first token)
  let count = 0;
  for (let i = 0; i < 60; i++) {
    await wait(1000);
    // The extension translates what is near the viewport and rescans on scroll,
    // so walk down the page the way a reader would.
    await pc.eval('(()=>{const h=window.scrollY+window.innerHeight;'
      + 'if(h>=document.documentElement.scrollHeight)window.scrollTo(0,0);'
      + 'else window.scrollBy(0,window.innerHeight);return 1})()').catch(() => 0);
    count = await pc.eval('document.querySelectorAll(".llmt-tr").length').catch(() => 0);
    if (count >= 4) break;
  }
  await wait(6000); // let deferred/dynamic content settle

  const report = await pc.eval(`(() => {
    const trs = [...document.querySelectorAll('.llmt-tr')];
    return {
      count: trs.length,
      samples: trs.slice(0, 8).map(s => ({ host: s.parentElement.tagName, src: (s.parentElement.textContent || '').replace(s.textContent, '').trim().slice(0, 40), tr: s.textContent.slice(0, 80) })),
      preText: document.querySelector('pre')?.textContent ?? null,
      placeholder: document.querySelector('input')?.getAttribute('placeholder') ?? null,
      laterHasTranslation: document.getElementById('later')
        ? !!document.getElementById('later').querySelector('.llmt-tr')
        : null,
      bodyLen: document.body.innerText.length
    };
  })()`);

  console.log(JSON.stringify(report, null, 2));

  const fails = [];
  if (report.count < 4) fails.push('too few translations: ' + report.count);
  if (/[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/.test(report.samples.map((s) => s.tr).join(''))) fails.push('translation still contains CJK');
  if (report.preText && report.preText.length > 400) fails.push('<pre> was modified');
  if (report.placeholder && /[\u3040-\u30ff\u4e00-\u9fff]/.test(report.placeholder)) fails.push('placeholder not translated');
  if (report.laterHasTranslation === false) fails.push('dynamically added text not translated');
  if (report.samples.some((s) => s.host === 'BODY')) fails.push('translation attached to <body> instead of a block');

  // popup page renders without JS errors
  const popupUrl = sw.url.replace('/src/background.js', '/src/popup.html').replace(/^chrome-extension:\/\/([a-z]+)\/.*/, 'chrome-extension://$1/src/popup.html');
  const t = await getJSON(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(popupUrl)}`, 'PUT').catch(() => null);
  if (t && t.webSocketDebuggerUrl) {
    const pcx = new CDP(t.webSocketDebuggerUrl);
    await pcx.ready();
    await pcx.send('Runtime.enable');
    await wait(1500);
    const ui = await pcx.eval(`({title: document.title, hasToggle: !!document.getElementById('toggle'), status: document.getElementById('status')?.textContent, models: [...document.getElementById('model').options].map(o=>o.value)})`);
    console.log('popup:', JSON.stringify(ui));
    if (!ui.hasToggle) fails.push('popup did not render');
  } else {
    console.log('popup: could not open (non-fatal)');
  }

  const errs = swc.events.filter((e) => e.method === 'Runtime.exceptionThrown');
  if (errs.length) fails.push('service worker exceptions: ' + JSON.stringify(errs[0].params).slice(0, 300));

  console.log(fails.length ? '\nFAILURES:\n- ' + fails.join('\n- ') : '\nBROWSER TEST PASSED');
  browser.kill();
  await wait(500);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => {
  console.error('harness error:', e);
  process.exit(1);
});