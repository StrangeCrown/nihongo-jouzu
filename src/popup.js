/* Local LLM Translator — popup controller */

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  endpoint: 'http://127.0.0.1:8888/v1',
  apiKey: '',
  model: '',
  mode: 'replace',
  target: 'English',
  enabled: true,
  disabledSites: [],
  maxChars: 1600,
  timeoutSec: 180,
  visibleOnly: true,
  priorityChat: true,
  composeEnabled: false,
  composeTarget: 'auto',
  composeSend: true,
  composeAllSites: false
};

const CANDIDATES = [
  'http://127.0.0.1:8888/v1',   // Unsloth Desktop
  'http://127.0.0.1:11434/v1',  // Ollama
  'http://127.0.0.1:1234/v1',   // LM Studio
  'http://127.0.0.1:8080/v1'    // llama.cpp
];

let settings = { ...DEFAULTS };
let tab = null;
let serverDown = false; // keeps the setup card's message from being overwritten

async function bg(msg) {
  try {
    return await chrome.runtime.sendMessage(msg);
  } catch (e) {
    return { ok: false, error: e?.message || 'background unreachable' };
  }
}

async function activeTab() {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t || null;
}

/* ------------------------------------------------------------------ */

const RESTRICTED_RE =
  /^(chrome|edge|about|view-source|chrome-extension|moz-extension|devtools|file):/i;

function isRestricted(url) {
  if (!url) return false; // unknown (no "tabs" permission) — just try
  if (RESTRICTED_RE.test(url)) return true;
  if (/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/.test(url)) return true;
  if (/\.pdf(?:[?#]|$)/i.test(url)) return true;
  return false;
}

/** Content scripts vanish from already-open tabs when the extension reloads. */
async function ensureContentScript() {
  if (!tab?.id || isRestricted(tab.url)) return false;
  try {
    await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['src/content.css'] });
  } catch (e) {
    /* already injected */
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/content.js'] });
    return true;
  } catch (e) {
    return false;
  }
}

async function tabMessage(msg) {
  if (!tab?.id) return { ok: false, error: 'No active tab.' };
  const send = (opts) => chrome.tabs.sendMessage(tab.id, msg, opts);

  try {
    // frameId 0 = top frame. Without it, sendMessage() is delivered to every
    // frame and the FIRST reply wins — usually an iframe reporting 0 translated.
    return await send({ frameId: 0 });
  } catch (e) {
    /* not in the top frame — fall through to the generic path */
  }
  try {
    return await send(); // any frame (frameset / iframe-only content)
  } catch (e) {
    /* nothing listening at all */
  }
  if (await ensureContentScript()) {
    try {
      return await send({ frameId: 0 });
    } catch (e) {
      /* injection raced the listener; report below */
    }
  }
  return {
    ok: false,
    error:
      tab.url && isRestricted(tab.url)
        ? 'This URL cannot be translated (browser page, extension store, or PDF viewer).'
        : 'No translator on this page yet — reload the tab, then click Translate.'
  };
}

function render() {
  $('endpoint').value = settings.endpoint;
  $('apiKey').value = settings.apiKey || '';
  $('target').value = settings.target;
  $('maxChars').value = settings.maxChars;
  $('timeoutSec').value = settings.timeoutSec;
  $('disableThinking').checked = settings.disableThinking !== false;
  $('targetLabel').textContent = settings.target;

  $('keepOriginal').checked = settings.mode === 'bilingual';
  $('visibleOnly').checked = settings.visibleOnly !== false;
  $('priorityChat').checked = settings.priorityChat !== false;

  $('composeEnabled').checked = !!settings.composeEnabled;
  $('composeTarget').value = settings.composeTarget || 'auto';
  $('composeSend').checked = settings.composeSend !== false;
  $('composeAllSites').checked = !!settings.composeAllSites;
  $('chatBox').open = !!settings.composeEnabled;

  const sel = $('model');
  if (![...sel.options].some((o) => o.value === (settings.model || ''))) {
    const opt = document.createElement('option');
    opt.value = settings.model;
    opt.textContent = settings.model || '(auto)';
    sel.append(opt);
  }
  sel.value = settings.model || '';

  const origin = tab?.url ? new URL(tab.url).origin : null;
  $('siteOff').checked = origin ? (settings.disabledSites || []).includes(origin) : false;
}

async function save(patch) {
  const res = await bg({ type: 'saveSettings', settings: patch });
  if (res.ok) settings = res.settings;
  return settings;
}

function showSetup(text) {
  const box = $('setup');
  $('setupText').textContent = text;
  box.hidden = false;
}

function hideSetup() {
  $('setup').hidden = true;
}

/** Try the well-known local ports and adopt the first one that answers. */
async function findServer() {
  const btn = $('redetect');
  btn.disabled = true;
  $('connMsg').textContent = 'Looking for a local server…';
  $('connMsg').classList.remove('err');

  const endpoints = [...new Set([$('endpoint').value.trim(), ...CANDIDATES].filter(Boolean))];
  for (const endpoint of endpoints) {
    const res = await bg({ type: 'listModels', settings: { endpoint } });
    if (res.ok && res.models?.length) {
      const model = res.models.includes(settings.model) ? settings.model : res.models[0];
      await save({ endpoint, model });
      $('endpoint').value = endpoint;
      $('model').innerHTML = res.models
        .map((m) => `<option value="${m.replace(/"/g, '&quot;')}">${m.length > 42 ? m.slice(0, 40) + '…' : m}</option>`)
        .join('');
      $('model').value = model;
      hideSetup();
      setDot('ok');
      $('connMsg').textContent = `Found ${res.models.length} model(s) at ${endpoint}`;
      btn.disabled = false;
      await tabMessage({ type: 'translateNow', reset: true });
      setTimeout(refreshTabState, 600);
      return true;
    }
  }

  btn.disabled = false;
  $('connMsg').textContent = 'No local server found on the usual ports.';
  $('connMsg').classList.add('err');
  showSetup(
    'No local server answered. Start Unsloth Desktop, load PLaMo Translate (or any 8B model) ' +
      'and press Start server — it listens on 127.0.0.1:8888.'
  );
  return false;
}

function setStatus(text, isErr) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('err', !!isErr);
}

function setDot(kind) {
  const d = $('dot');
  d.className = 'dot' + (kind ? ' ' + kind : '');
}

function setToggle(active) {
  const btn = $('toggle');
  const label = $('toggleLabel');
  btn.classList.toggle('stop', active);
  label.textContent = active ? 'Stop / restore original' : 'Translate this page';
}

async function refreshTabState() {
  if (!tab) return;
  const s = await tabMessage({ type: 'getStats' });
  if (!s.ok) {
    setToggle(false);
    // If the model server is down, that is the more useful thing to say.
    if (!serverDown) setStatus(s.error || 'Not available on this page', true);
    return;
  }
  setToggle(!!s.active);
  if (s.error) setStatus('Error: ' + s.error, true);
  else if (s.active) {
    setStatus(
      s.pending
        ? `Translating… ${s.translated} done, ${s.pending} queued → ${settings.target}`
        : `${s.translated} segments translated → ${settings.target}`
    );
  } else if (!s.translated && s.skipped) {
    const bits = [];
    if (s.skipped.offscreen) bits.push(`${s.skipped.offscreen} offscreen`);
    if (s.skipped.cooled) bits.push(`${s.skipped.cooled} cooling down`);
    if (s.skipped.parked) bits.push(`${s.skipped.parked} parked`);
    setStatus(bits.length ? 'Nothing translated yet — skipped: ' + bits.join(', ') : 'Idle');
  } else {
    setStatus('Idle');
  }
}

/* ------------------------------------------------------------------ */

let pollTimer = null;

async function init() {
  tab = await activeTab();
  const res = await bg({ type: 'getSettings' });
  if (res.ok) settings = { ...DEFAULTS, ...res.settings };
  render();
  await refreshTabState();
  checkConnection(false);

  // Live counter: translations arrive while the popup is open, so poll.
  clearInterval(pollTimer);
  pollTimer = setInterval(() => refreshTabState(), 700);
}

window.addEventListener('unload', () => clearInterval(pollTimer));

$('toggle').addEventListener('click', async () => {
  const s = await tabMessage({ type: 'getStats' });
  const wantActive = !s.active;
  if (wantActive && !settings.enabled) await save({ enabled: true });
  const r = await tabMessage({ type: 'setEnabled', enabled: wantActive });
  if (!r.ok) setStatus(r.error || 'Could not reach this page', true);
  setTimeout(refreshTabState, 250);
});

$('visibleOnly').addEventListener('change', async (e) => {
  await save({ visibleOnly: e.target.checked });
  await applyUpstreamChange();
});

$('keepOriginal').addEventListener('change', async (e) => {
  const mode = e.target.checked ? 'bilingual' : 'replace';
  await save({ mode });
  await tabMessage({ type: 'setMode', mode });
  setTimeout(refreshTabState, 400);
});

async function applyUpstreamChange() {
  // reset: true -> the content script restores the page and re-translates it,
  // so a model/target switch is not silently ignored on already-done text
  await tabMessage({ type: 'translateNow', reset: true });
  setTimeout(refreshTabState, 600);
}

$('target').addEventListener('change', async (e) => {
  await save({ target: e.target.value });
  render();
  await applyUpstreamChange();
});

$('model').addEventListener('change', async (e) => {
  await save({ model: e.target.value });
  await applyUpstreamChange();
});

let saveTimer = null;
function debouncedSave(patch) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save(patch), 400);
}

$('endpoint').addEventListener('input', (e) => debouncedSave({ endpoint: e.target.value.trim() }));
$('apiKey').addEventListener('input', (e) => debouncedSave({ apiKey: e.target.value }));
$('maxChars').addEventListener('change', (e) =>
  save({ maxChars: Math.max(200, +e.target.value || 1600) })
);
$('timeoutSec').addEventListener('change', (e) =>
  save({ timeoutSec: Math.max(10, +e.target.value || 180) })
);

$('test').addEventListener('click', () => checkConnection(true));
$('redetect').addEventListener('click', findServer);
$('openSetup').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/welcome.html') });
});

async function checkConnection(verbose) {
  const msg = $('connMsg');
  if (verbose) {
    msg.textContent = 'Contacting ' + $('endpoint').value + ' …';
    msg.classList.remove('err');
    setDot('');
  }
  const res = await bg({
    type: 'listModels',
    settings: { endpoint: $('endpoint').value.trim(), apiKey: $('apiKey').value }
  });

  if (!res.ok) {
    serverDown = true;
    setDot('err');
    msg.textContent = 'Failed: ' + res.error;
    msg.classList.add('err');
    setStatus('No model server is answering.', true);
    showSetup(
      `Nothing is listening at ${$('endpoint').value}. ` +
        'Start a local model server (Unsloth Desktop, on port 8888, is the recommended one), ' +
        'then press "Find my server".'
    );
    return;
  }
  serverDown = false;
  hideSetup();

  const models = res.models || [];
  setDot('ok');
  const sel = $('model');
  const current = settings.model || '';
  sel.innerHTML = '<option value="">(auto)</option>';
  for (const m of models) {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = m.length > 42 ? m.slice(0, 40) + '…' : m;
    sel.append(o);
  }
  if (current && models.includes(current)) sel.value = current;
  msg.textContent = models.length
    ? `${models.length} model(s) available` + (settings.model ? '' : ` — using ${models[0]}`)
    : 'Server responded but no model is loaded';
  msg.classList.remove('err');
}

$('siteOff').addEventListener('change', async (e) => {
  const origin = tab?.url ? new URL(tab.url).origin : null;
  if (!origin) return;
  const list = new Set(settings.disabledSites || []);
  if (e.target.checked) list.add(origin);
  else list.delete(origin);
  await save({ disabledSites: [...list] });
  await tabMessage({ type: 'setEnabled', enabled: !e.target.checked && settings.enabled });
  setTimeout(refreshTabState, 300);
});

for (const [id, key] of [
  ['composeEnabled', 'composeEnabled'],
  ['composeSend', 'composeSend'],
  ['composeAllSites', 'composeAllSites']
]) {
  $(id).addEventListener('change', async (e) => {
    await save({ [key]: e.target.checked });
    // the content script re-renders its chip from the storage event
    await tabMessage({ type: 'getStats' }).catch(() => {});
  });
}

$('composeTarget').addEventListener('change', async (e) => {
  await save({ composeTarget: e.target.value });
});

$('disableThinking').addEventListener('change', async (e) => {
  await save({ disableThinking: e.target.checked });
  $('connMsg').textContent = e.target.checked
    ? 'Thinking disabled — Qwen3 models will answer directly.'
    : 'Thinking enabled — reasoning models may spend tokens before answering.';
});

$('probe').addEventListener('click', async () => {
  const raw = $('raw');
  raw.textContent = '';
  $('connMsg').textContent = 'Sending a three-language probe…';
  $('connMsg').classList.remove('err');
  const res = await bg({ type: 'selfTest' });
  if (!res.ok) {
    $('connMsg').textContent = 'Probe failed: ' + res.error;
    $('connMsg').classList.add('err');
    return;
  }
  const r = res.result;
  const lines = [
    r.ok ? 'PROBE OK' : 'PROBE FAILED — model output could not be parsed',
    r.finish ? 'finish_reason: ' + r.finish : '',
    r.reasoning ? 'reasoning_content: ' + r.reasoning.slice(0, 120) + '…' : '',
    r.missing && r.missing.length ? 'missing ids: ' + r.missing.join(', ') : '',
    '---- raw content ----',
    r.raw || '(empty)'
  ].filter(Boolean);
  $('connMsg').textContent = r.ok ? 'Probe OK — the model responded correctly.' : 'Probe failed — see raw output below.';
  $('connMsg').classList.toggle('err', !r.ok);
  raw.textContent = lines.join('\n');
});

$('clearCache').addEventListener('click', async () => {
  await bg({ type: 'clearCache' });
  $('connMsg').textContent = 'Cache cleared.';
  $('connMsg').classList.remove('err');
});

init();