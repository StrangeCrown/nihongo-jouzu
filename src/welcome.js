/* Nihongo Jouzu — onboarding controller.
 * Detects a local OpenAI-compatible server, configures the extension, and
 * verifies with a real translation round-trip.
 */

const $ = (id) => document.getElementById(id);

const CANDIDATES = [
  { label: 'Unsloth Desktop', endpoint: 'http://127.0.0.1:8888/v1' },
  { label: 'Ollama', endpoint: 'http://127.0.0.1:11434/v1' },
  { label: 'LM Studio', endpoint: 'http://127.0.0.1:1234/v1' },
  { label: 'llama.cpp', endpoint: 'http://127.0.0.1:8080/v1' }
];

let settings = null;

async function bg(msg) {
  try {
    return await chrome.runtime.sendMessage(msg);
  } catch (e) {
    return { ok: false, error: e?.message || 'extension background unreachable' };
  }
}

function setStep(id, state, text) {
  const li = $(id);
  li.className = state || '';
  if (text) li.querySelector('.txt').textContent = text;
}

function log(text) {
  const el = $('log');
  el.hidden = false;
  el.textContent = text;
}

async function loadSettings() {
  const res = await bg({ type: 'getSettings' });
  settings = res.ok ? res.settings : null;
  return settings;
}

async function save(patch) {
  const res = await bg({ type: 'saveSettings', settings: patch });
  if (res.ok) settings = res.settings;
  return settings;
}

/* ------------------------------------------------------------------ */

async function detect() {
  const btn = $('detect');
  btn.disabled = true;
  setStep('step-server', 'busy', 'Looking for a local server…');

  await loadSettings();
  const tried = [];

  // Try the configured endpoint first, then the well-known ports.
  const endpoints = [];
  if (settings?.endpoint) {
    endpoints.push({ label: 'current setting', endpoint: settings.endpoint });
  }
  for (const c of CANDIDATES) {
    if (!endpoints.some((e) => e.endpoint === c.endpoint)) endpoints.push(c);
  }

  for (const cand of endpoints) {
    const res = await bg({ type: 'listModels', settings: { endpoint: cand.endpoint } });
    tried.push(`${cand.endpoint} → ${res.ok ? `${res.models.length} model(s)` : res.error}`);
    if (res.ok && res.models?.length) {
      const model = settings?.model && res.models.includes(settings.model)
        ? settings.model
        : res.models[0];
      await save({ endpoint: cand.endpoint, model });
      const label = cand.label === 'current setting' ? 'your configured server' : cand.label;
      setStep('step-server', 'ok', `Found ${label} at ${cand.endpoint}`);
      setStep('step-model', 'ok', `Using model: ${model}`);
      log(tried.join('\n'));
      btn.disabled = false;
      btn.textContent = 'Detect again';
      return true;
    }
  }

  setStep('step-server', 'err', 'No local server answered on the usual ports');
  setStep('step-model', '', 'Start a server, then press "Find my server" again');
  log(
    tried.join('\n') +
      '\n\nStart Unsloth Desktop, load a model and press Start server (port 8888).' +
      '\nUsing Ollama? Launch it with OLLAMA_ORIGINS=chrome-extension://*'
  );
  btn.disabled = false;
  btn.textContent = 'Try again';
  return false;
}

async function test() {
  const btn = $('test');
  btn.disabled = true;
  setStep('step-test', 'busy', 'Sending a three-language probe…');

  const res = await bg({ type: 'selfTest' });
  btn.disabled = false;

  if (!res.ok) {
    setStep('step-test', 'err', 'Probe failed: ' + res.error);
    log(String(res.error || ''));
    return;
  }
  const r = res.result;
  if (r.ok) {
    setStep('step-test', 'ok', 'Translation works');
    log(
      'Sent 3 short probes (Japanese, Chinese, Korean) and got 3 translations back.\n\n' +
        Object.values(r.parsed || {}).map((v, i) => `${i + 1}. ${v}`).join('\n')
    );
  } else {
    setStep('step-test', 'err', 'The model answered, but not with a usable translation');
    log(
      [
        r.finish ? 'finish_reason: ' + r.finish : '',
        '---- raw model output ----',
        r.raw || '(empty)'
      ]
        .filter(Boolean)
        .join('\n')
    );
  }
}

/* ------------------------------------------------------------------ */

$('detect').addEventListener('click', detect);
$('test').addEventListener('click', test);
$('openPopup').addEventListener('click', () => {
  // Popups can't be opened programmatically; point at the toolbar instead.
  log('Click the Nihongo Jouzu icon in the toolbar to change endpoint, model, display mode or timeouts.');
});

(async () => {
  await loadSettings();
  if (settings?.endpoint && settings.endpoint !== 'http://127.0.0.1:8888/v1') {
    setStep('step-server', '', `Configured endpoint: ${settings.endpoint}`);
  }
  // Auto-detect on first open so a working setup needs zero clicks.
  detect();
})();