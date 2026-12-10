/* End-to-end test for the chat composer feature.
 *
 * Loads the unpacked extension into headless Chrome/Edge, enables the composer
 * feature, types English into a textarea composer and into a contenteditable
 * composer, presses a REAL Enter key through CDP, and checks that the message
 * the page posted is the translation — not the English.
 *
 *   node tools/test_compose.js [browserExe]
 *
 * Needs a model endpoint; the mock works and is the default in CI:
 *   npm run mock
 *   LLMT_ENDPOINT=http://127.0.0.1:8877/v1 node tools/test_compose.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('./config');

const [exe] = cfg.browserArgs(process.argv.slice(2));
const endpoint = cfg.endpoint;
const model = cfg.model;
const FIXTURE = process.env.LLMT_FIXTURE || 'http://127.0.0.1:8899/chat/index.html';
// Random port: a leaked browser from an earlier run must never be mistaken
// for this one (it would answer CDP with stale extension state).
const port = 9235 + Math.floor(Math.random() * 400);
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
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    return r.result?.result?.value;
  }
}

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'llmt-compose-'));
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
      '--window-size=1100,900',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  const list = async (pathname) =>
    (await fetch(`http://127.0.0.1:${port}${pathname}`)).json();

  // wait for our service worker
  let sw = null;
  for (let i = 0; i < 40 && !sw; i++) {
    try {
      const targets = await list('/json/list');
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
      /* browser still booting */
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
    // page translation OFF on purpose: the composer must not depend on it
    enabled: false,
    mode: 'replace',
    target: 'English',
    composeEnabled: true,
    composeTarget: 'Japanese',
    composeSend: true,
    composeAllSites: true,
    disabledSites: [],
    maxChars: 1600,
    timeoutSec: 180
  };
  await swc.eval(
    `chrome.storage.local.set({settings: ${JSON.stringify(settings)}}).then(()=> 'stored')`
  );
  console.log('settings:', JSON.stringify({ endpoint, composeTarget: 'Japanese' }));

  // open the fixture
  const page = await (await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(FIXTURE)}`,
    { method: 'PUT' }
  )).json();
  const pc = new CDP(page.webSocketDebuggerUrl);
  await pc.ready();
  await pc.send('Page.enable');
  await pc.send('Runtime.enable');
  await wait(2500);

  const exceptions = [];
  pc.ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(m.params.exceptionDetails?.exception?.description?.slice(0, 200));
    }
  });

  /** Type into a composer and press a real Enter the way a person would. */
  const typeAndEnter = async (selector, text, { shift = false } = {}) => {
    await pc.eval(
      `(()=>{const el=document.querySelector(${JSON.stringify(selector)});` +
        `el.focus(); if(el.tagName==='TEXTAREA'){el.value='';} else {el.textContent='';} return 1})()`
    );
    await pc.send('Input.insertText', { text });
    await wait(120);

    const key = {
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers: shift ? 8 : 0
    };
    await pc.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, text: '\r' });
    await pc.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };

  // ---- 1. textarea composer -------------------------------------------
  await typeAndEnter('#ta', 'Hello, this is a test message.');
  await wait(3500);
  const sent1 = await pc.eval('JSON.stringify(window.__sent || [])');
  const list1 = JSON.parse(sent1 || '[]');
  check(list1.length === 1, `textarea composer posted exactly once (${list1.length})`);
  check(
    !!list1[0] && /[぀-ヿ一-鿿]/.test(list1[0]),
    `posted message is Japanese: ${JSON.stringify(list1[0])}`
  );
  check(
    !!list1[0] && list1[0] !== 'Hello, this is a test message.',
    'the posted message is not the raw English input'
  );
  check(!!list1[0] && list1[0].startsWith('モック'), 'the model output reached the page verbatim');

  // chip reflects the language that will be used
  const chip = await pc.eval(
    "document.getElementById('llmt-compose-chip')?.textContent || ''"
  );
  check(chip === 'EN\u2192JA', `chip shows the direction: ${JSON.stringify(chip)}`);

  // ---- 2. contenteditable composer (Slate-like) ------------------------
  await typeAndEnter('#ce', 'Nice to meet you.');
  await wait(3500);
  const sent2 = JSON.parse((await pc.eval('JSON.stringify(window.__sent || [])')) || '[]');
  const second = sent2[1];
  check(sent2.length === 2, `contenteditable composer posted exactly once (${sent2.length})`);
  check(!!second && /[぀-ヿ一-鿿]/.test(second), `contenteditable posted Japanese: ${JSON.stringify(second)}`);

  // ---- 3. composer emptied after send ---------------------------------
  const left = await pc.eval(
    "JSON.stringify({ta: document.querySelector('#ta').value, ce: document.querySelector('#ce').innerText})"
  );
  const rest = JSON.parse(left);
  check(!rest.ta.trim() && !rest.ce.trim(), `composers are empty after sending: ${left}`);

  // ---- 4. shift+Enter is never intercepted ----------------------------
  await pc.eval("document.querySelector('#ta').focus()");
  await pc.send('Input.insertText', { text: 'line one' });
  await typeAndEnter('#ta', 'line two', { shift: true });
  await wait(1200);
  const afterShift = JSON.parse((await pc.eval('JSON.stringify(window.__sent || [])')) || '[]');
  check(afterShift.length === 2, 'shift+Enter did not send anything');

  // ---- 5. turning it off restores normal behaviour ---------------------
  await swc.eval(
    `chrome.storage.local.get('settings').then(x=>chrome.storage.local.set({settings:{...x.settings, composeEnabled:false}}))`
  );
  await wait(800);
  await pc.eval("(()=>{const el=document.querySelector('#ta');el.focus();el.value='';return 1})()");
  await pc.send('Input.insertText', { text: 'plain english message' });
  await wait(150);
  await pc.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r'
  });
  await pc.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13
  });
  await wait(1500);
  const off = JSON.parse((await pc.eval('JSON.stringify(window.__sent || [])')) || '[]');
  check(
    off.length === 3 && /plain english message/i.test(off[2] || ''),
    `with the switch off the message goes out untouched: ${JSON.stringify(off[2])}`
  );

  // ---- 6. the message is never posted when translation fails ----------
  await swc.eval(
    `chrome.storage.local.get('settings').then(x=>chrome.storage.local.set({settings:{...x.settings, composeEnabled:true, endpoint:'http://127.0.0.1:9/v1', timeoutSec:10}}))`
  );
  await wait(800);
  await pc.eval(
    "(()=>{const el=document.querySelector('#ta');el.focus();el.value='';return 1})()"
  );
  await pc.send('Input.insertText', { text: 'this must never be posted in english' });
  await wait(120);
  await pc.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r'
  });
  await pc.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13
  });
  await wait(3000);

  const afterFail = JSON.parse((await pc.eval('JSON.stringify(window.__sent || [])')) || '[]');
  check(afterFail.length === 3, `nothing was posted when translation failed (${afterFail.length})`);
  const kept = await pc.eval("document.querySelector('#ta').value");
  check(/never be posted/i.test(kept), 'the text is still in the box for the user to retry');
  const toast = await pc.eval("document.getElementById('llmt-toast')?.textContent || ''");
  check(/Not sent/i.test(toast), `an error was surfaced: ${JSON.stringify(toast)}`);

  if (exceptions.length) check(false, 'page threw exceptions: ' + exceptions.join(' | '));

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
  console.log(fails.length ? '\nFAILURES:\n- ' + fails.join('\n- ') : '\nCOMPOSER TEST PASSED');
  process.exit(fails.length ? 1 : 0);
})();
