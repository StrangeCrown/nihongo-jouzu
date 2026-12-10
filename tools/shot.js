/* Screenshot helper: launches the extension, translates a page, saves a PNG.
 * node tools/shot.js <browserExe> <url> <out.png> [mode]
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cfg = require('./config');
const [exe, url, out, mode = 'bilingual'] = cfg.browserArgs(process.argv.slice(2));
const extDir = path.resolve(__dirname, '..');
const port = 9224;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'llmt-shot-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(u) {
    this.ws = new WebSocket(u);
    this.id = 0;
    this.p = new Map();
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.p.has(m.id)) {
        const { resolve, reject } = this.p.get(m.id);
        this.p.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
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
      this.p.set(id, { resolve });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

(async () => {
  const b = spawn(
    exe,
    ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
     `--load-extension=${extDir}`, `--disable-extensions-except=${extDir}`,
     '--no-first-run', '--no-default-browser-check', '--window-size=1280,1000', 'about:blank'],
    { stdio: 'ignore' }
  );

  let targets = [];
  for (let i = 0; i < 40; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      if (targets.length) break;
    } catch (e) {}
    await wait(500);
  }
  let sw = null;
  for (let i = 0; i < 40 && !sw; i++) {
    targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    sw = targets.find((t) => t.type === 'service_worker' && t.url.endsWith('/src/background.js'));
    if (!sw) await wait(500);
  }
  const swc = new CDP(sw.webSocketDebuggerUrl);
  await swc.ready();
  await swc.send('Runtime.enable');
  await swc.send('Runtime.evaluate', {
    expression: `chrome.storage.local.set({settings:{endpoint:${JSON.stringify(cfg.endpoint)},model:${JSON.stringify(cfg.model)},mode:'${mode}',target:'English',enabled:true,disabledSites:[],maxChars:1600,maxSegments:32,temperature:0.2,timeoutSec:180,composeEnabled:${process.env.LLMT_COMPOSE === '1'},composeTarget:'auto',composeSend:true,composeAllSites:true}})`,
    awaitPromise: true
  });

  const page = targets.find((t) => t.type === 'page');
  const pc = new CDP(page.webSocketDebuggerUrl);
  await pc.ready();
  await pc.send('Page.enable');
  await pc.send('Emulation.setDeviceMetricsOverride', {
    width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false
  });
  await pc.send('Page.navigate', { url });
  await wait(2500);

  let count = 0;
  let stable = 0;
  for (let i = 0; i < 150; i++) {
    await wait(1000);
    const r = await pc.send('Runtime.evaluate', {
      expression: 'document.querySelectorAll(".llmt-tr").length',
      returnByValue: true
    });
    const next = r.result.value || 0;
    stable = next === count && next > 0 ? stable + 1 : 0;
    count = next;
    if (stable >= 5) break;   // nothing new for 5s -> finished
  }
  const diag = await swc.send('Runtime.evaluate', {
    expression: `chrome.storage.local.get('settings').then(x => JSON.stringify({ep: x.settings?.endpoint, model: x.settings?.model, enabled: x.settings?.enabled}))`,
    awaitPromise: true, returnByValue: true
  });
  const state = await pc.send('Runtime.evaluate', {
    expression: `JSON.stringify({loaded: !!window.__llmtLoaded, spans: document.querySelectorAll('.llmt-tr').length, title: document.title})`,
    returnByValue: true
  });
  console.log('diag:', diag.result.value, state.result.value);
  const shot = await pc.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log(`saved ${out} (${count} translations)`);
  b.kill();
  process.exit(0);
})();