/* Screenshot the extension popup itself. node tools/shot_popup.js [browserExe] <out.png> */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('./config');

const [exe, out] = cfg.browserArgs(process.argv.slice(2));
const extDir = path.resolve(__dirname, '..');
const port = 9225;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'llmt-pop-'));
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
      sw = targets.find((t) => t.type === 'service_worker' && t.url.endsWith('/src/background.js'));
    } catch (e) {}
    if (!sw) await wait(500);
  }
  const id = sw.url.split('/')[2];
  await wait(800);

  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(`chrome-extension://${id}/src/popup.html`)}`, { method: 'PUT' })).json();
  const c = new CDP(t.webSocketDebuggerUrl);
  await c.ready();
  await c.send('Page.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 620, deviceScaleFactor: 2, mobile: false });
  await wait(1800);
  const shot = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('saved', out);
  b.kill();
  process.exit(0);
})();