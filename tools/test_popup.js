/* Popup unit test: live counter, top-frame addressing, captions toggle. */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const popupHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'popup.html'), 'utf8');
const popupJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'popup.js'), 'utf8');

const fails = [];
const check = (cond, label) => { if (!cond) fails.push(label); console.log((cond ? 'PASS ' : 'FAIL ') + label); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const dom = new JSDOM(popupHtml, { url: 'chrome-extension://abc/src/popup.html', runScripts: 'outside-only' });
const { window } = dom;

const settings = { endpoint: 'http://127.0.0.1:8888/v1', apiKey: '', model: 'm1', mode: 'replace', target: 'English', enabled: true, disabledSites: [], maxChars: 1200, maxSegments: 24, temperature: 0.2, timeoutSec: 180, disableThinking: true, extraBody: '' };
const tabSends = [];
const tabOpts = [];
let statsReply = { ok: true, origin: 'https://misskey.io', active: true, translated: 0, pending: 3 };

let injected = 0;
let failFrame0 = false;
window.chrome = {
  scripting: {
    insertCSS: async () => {},
    executeScript: async () => {
      injected++;
      failFrame0 = false; // the injected script now answers
      return [];
    }
  },
  runtime: {
    sendMessage: async (msg) => {
      if (msg.type === 'getSettings') return { ok: true, settings };
      if (msg.type === 'saveSettings') return { ok: true, settings: { ...settings, ...msg.settings } };
      if (msg.type === 'listModels') return { ok: true, models: ['m1'] };
      if (msg.type === 'selfTest') return { ok: true, result: { ok: true, raw: '1. x' } };
      if (msg.type === 'clearCache') return { ok: true };
      return { ok: true };
    },
    onMessage: { addListener() {} }
  },
  tabs: {
    query: async () => [{ id: 42, url: 'https://misskey.io/' }],
    sendMessage: async (tabId, msg, opts) => {
      tabSends.push(msg.type);
      tabOpts.push(opts);
      if (failFrame0) throw new Error('Could not establish connection. Receiving end does not exist.');
      if (msg.type === 'getStats') return statsReply;
      return { ok: true };
    }
  }
};

window.eval(popupJs);

(async () => {
  await wait(300);
  const doc = window.document;
  const status = () => doc.getElementById('status').textContent;

  check(tabOpts.length > 0 && tabOpts.every((o) => o && o.frameId === 0), 'messages are addressed to frameId 0');
  check(doc.getElementById('keepOriginal').checked === false, 'captions toggle off by default (replace mode)');

  // counter updates live without reopening the popup
  statsReply = { ...statsReply, translated: 0, pending: 2 };
  await wait(800);
  check(/0 segments|Translating/.test(status()) || /queued/.test(status()), 'shows pending state: ' + JSON.stringify(status()));
  statsReply = { ...statsReply, translated: 7, pending: 0 };
  await wait(900);
  check(/7 segments translated/.test(status()), 'counter updates live to 7: ' + JSON.stringify(status()));

  // badge-style error surfaces
  statsReply = { ...statsReply, error: 'unparseable response: "-"' };
  await wait(800);
  check(/unparseable/.test(status()), 'error is shown in the popup: ' + JSON.stringify(status()));

  // toggling captions saves mode and re-runs translation
  statsReply = { ...statsReply, error: null, translated: 3 };
  const box = doc.getElementById('keepOriginal');
  box.checked = true;
  box.dispatchEvent(new window.Event('change'));
  await wait(300);
  check(tabSends.includes('setMode'), 'toggling captions tells the page to re-render');

  // ---- orphaned content script (extension reloaded after the tab opened) ----
  // Every sendMessage fails, then injection happens and it starts answering.
  failFrame0 = true;
  const tab = { id: 42, url: 'https://example.com/article' };
  const dom2 = new JSDOM(popupHtml, { url: 'chrome-extension://abc/src/popup.html', runScripts: 'outside-only' });
  const w2 = dom2.window;
  w2.chrome = {
    scripting: {
      insertCSS: async () => {},
      executeScript: async () => {
        injected++;
        failFrame0 = false;
        return [];
      }
    },
    runtime: { sendMessage: async (m) => (m.type === 'getSettings' ? { ok: true, settings } : { ok: true }), onMessage: { addListener() {} } },
    tabs: {
      query: async () => [tab],
      sendMessage: async () => {
        if (failFrame0) throw new Error('Could not establish connection. Receiving end does not exist.');
        return { ok: true, origin: 'https://example.com', active: true, translated: 4, pending: 0 };
      }
    }
  };
  w2.eval(popupJs);
  await wait(400);
  check(injected === 1, 'popup injects the content script into an orphaned tab (injected=' + injected + ')');
  check(/4 segments translated/.test(w2.document.getElementById('status').textContent),
    'popup recovers after injection: ' + JSON.stringify(w2.document.getElementById('status').textContent));

  // ---- restricted page: no injection, clear message ----
  const before = injected;
  const dom3 = new JSDOM(popupHtml, { url: 'chrome-extension://abc/src/popup.html', runScripts: 'outside-only' });
  const w3 = dom3.window;
  w3.chrome = {
    scripting: { insertCSS: async () => {}, executeScript: async () => { injected++; return []; } },
    runtime: { sendMessage: async (m) => (m.type === 'getSettings' ? { ok: true, settings } : { ok: true }), onMessage: { addListener() {} } },
    tabs: {
      query: async () => [{ id: 7, url: 'chrome://extensions/' }],
      sendMessage: async () => { throw new Error('nope'); }
    }
  };
  w3.eval(popupJs);
  await wait(400);
  check(injected === before, 'no injection attempted on chrome:// pages');
  check(/cannot be translated/i.test(w3.document.getElementById('status').textContent),
    'restricted page explains itself: ' + JSON.stringify(w3.document.getElementById('status').textContent));

  console.log(fails.length ? `\n${fails.length} FAILURE(S): ${fails.join(' | ')}` : '\nALL POPUP CHECKS PASSED');
  process.exit(fails.length ? 1 : 0);
})();
