/* Screenshot an extension page (welcome/privacy/popup) with optional seeded settings.
 * node tools/shot_page.js [browserExe] <pagePath> <out.png> [endpoint] [model] [w] [h]
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('./config');

const [exe, pagePath, out, endpoint, model, w = '900', h = '1100'] = cfg.browserArgs(process.argv.slice(2));
const extDir = path.resolve(__dirname, '..');
const port = 9226;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'llmt-page-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(u) {
    this.ws = new WebSocket(u);
    this.id = 0;
    this.p = new Map();
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.p.has(m.id)) {
        const { resolve } = this.p.get(m.id);
        this.p.delete(m.id);
        resolve(m.result);
      }
    });
  }
  ready() { return new Promise((res) => this.ws.addEventListener('open', res, { once: true })); }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.p.set(id, { resolve });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

(async () => {
  const b = spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    `--load-extension=${extDir}`, `--disable-extensions-except=${extDir}`, '--no-first-run',
    '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });

  let sw = null, targets = [];
  for (let i = 0; i < 40 && !sw; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
      for (const t of targets.filter((x) => x.type === 'service_worker')) {
        try {
          const c = new CDP(t.webSocketDebuggerUrl);
          await c.ready();
          await c.send('Runtime.enable');
          const r = await c.send('Runtime.evaluate', { expression: 'chrome.runtime.getManifest().name', returnByValue: true });
          if (r.result.value === manifest.name) { sw = t; break; }
        } catch (e) { /* builtin worker */ }
      }
    } catch (e) {}
    if (!sw) await wait(500);
  }
  if (!sw) { console.error('no service worker'); process.exit(1); }

  const id = sw.url.split('/')[2];
  const swc = new CDP(sw.webSocketDebuggerUrl);
  await swc.ready();
  await swc.send('Runtime.enable');
  if (endpoint) {
    await swc.send('Runtime.evaluate', {
      expression: `chrome.storage.local.set({settings:{endpoint:${JSON.stringify(endpoint)},model:${JSON.stringify(model || '')},mode:'replace',target:'English',enabled:true,disabledSites:[],visibleOnly:true,maxChars:1200,maxSegments:24,temperature:0.2,timeoutSec:180,disableThinking:true,extraBody:'',composeEnabled:${process.env.LLMT_COMPOSE === '1'},composeTarget:'auto',composeSend:true,composeAllSites:false,schemaVersion:'1.5.0'}})`,
      awaitPromise: true
    });
  }
  await wait(600);

  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(`chrome-extension://${id}/${pagePath}`)}`, { method: 'PUT' })).json();
  const c = new CDP(t.webSocketDebuggerUrl);
  await c.ready();
  await c.send('Page.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: +w, height: +h, deviceScaleFactor: 1.5, mobile: false });
  await wait(2600);
  const shot = await c.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('saved', out);
  b.kill();
  process.exit(0);
})();