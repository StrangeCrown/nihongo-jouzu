/* DOM-level test of content.js inside jsdom (block-unit semantics). */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = `<!DOCTYPE html><html lang="ja"><body>
  <h1>吾輩は猫である</h1>
  <p id="p1">これは<strong>テスト</strong>です。中文也跟着。</p>
  <p id="p2">これはずっと長い日本語の段落です。翻訳してもらうべき文章がここにあります。東京都渋谷区で新しいカフェがオープンしました。今日は天気がいいですね。</p>
  <pre>const x = "これは翻訳しない";</pre>
  <script>var y = "これも翻訳しない";</script>
  <code>これはコード</code>
  <input placeholder="名前を入力" />
  <div translate="no">これは翻訳しないでください</div>
  <div class="notranslate">これもだめ</div>
  <label class="sw"><input type="checkbox" id="agree" /><span class="vis">同意する</span><svg class="ic"></svg></label>
  <button class="btn"><svg class="ic"></svg><span>検索</span></button>
  <nav><a id="chan" href="#"><span aria-hidden="true" class="hash">#</span><span class="nm">JP-日本語</span></a></nav>
  <div id="host"></div>
  <div id="reply" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis"><span>猫がすごく可愛いと思いませんか？</span></div>
  <p id="en-term">The concept of 侘寂 (wabi-sabi) is central to Japanese aesthetics.</p>
  <p id="en-term2">In Japanese, 木漏れ日 means sunlight filtering through the leaves.</p>
  <p id="mixed">「The Last of Us」をプレイした感想を書きます。</p>
  <p>This is already English.</p>
  <p>1234 + 5678 = 6902</p>
  <div id="empty"></div>
</body></html>`;

const settings = {
  enabled: true, mode: 'bilingual', target: 'English',
  maxChars: 1600, maxSegments: 32, disabledSites: []
};

let msgListener = null;

function boot(s = settings) {
  const dom = new JSDOM(html, { url: 'https://example.jp/article', runScripts: 'outside-only' });
  const { window } = dom;
  const calls = [];
  window.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => (msgListener = fn) },
      sendMessage: async (msg) => {
        if (msg.type === 'getSettings') return { ok: true, settings: s };
        if (msg.type === 'stats') return { ok: true };
        if (msg.type === 'translate') {
          calls.push(msg.texts.slice());
          return { ok: true, translations: msg.texts.map((t) => '[EN] ' + t) };
        }
        return { ok: false };
      }
    },
    storage: { onChanged: { addListener() {} } }
  };
  // web-component style markup: content inside an open shadow root
  const host = window.document.getElementById('host');
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<div class="row"><span class="nm">日本語のチャンネル</span></div>';

  const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'content.js'), 'utf8');
  window.eval(code);
  return { window, calls, get msgListener() { return msgListener; } };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (cond, label) => {
  if (!cond) fails.push(label);
  console.log((cond ? 'PASS ' : 'FAIL ') + label);
};

(async () => {
  /* ---------------- bilingual mode ---------------- */
  const { window, calls } = boot();
  await wait(900);
  const body = window.document.body;
  const trs = [...body.querySelectorAll('.llmt-tr')];

  check(trs.length >= 3, `injected ${trs.length} translation blocks`);
  check(trs.every((t) => t.textContent.startsWith('[EN] ')), 'blocks hold model output');

  // one block per paragraph, not per inline fragment
  const p1 = body.querySelector('#p1');
  const p1Blocks = p1.querySelectorAll('.llmt-tr');
  check(p1Blocks.length === 1, 'paragraph with inline <strong> gets exactly ONE translation');
  check(
    p1Blocks[0].textContent === '[EN] これはテストです。中文也跟着。',
    'inline fragments joined without stray spaces: ' + p1Blocks[0].textContent
  );

  check(body.querySelector('h1').textContent.includes('吾輩は猫である'), 'original heading preserved');
  check(!body.querySelector('pre').textContent.includes('[EN]'), '<pre> skipped');
  check(!body.querySelector('code').textContent.includes('[EN]'), '<code> skipped');
  check(
    body.querySelector('div[translate=no]:not(.llmt-tr)').textContent.includes('これは翻訳しないでください'),
    'translate=no respected'
  );
  check(body.querySelector('.notranslate').textContent === 'これもだめ\n' || !body.querySelector('.notranslate').textContent.includes('[EN]'), '.notranslate respected');

  const inp = body.querySelector('input');
  check(inp.getAttribute('placeholder') === '[EN] 名前を入力', 'placeholder translated');

  // English prose quoting Japanese terms must be left completely alone
  check(!body.querySelector('#en-term .llmt-tr'), 'English prose with one Japanese term is not translated');
  check(!body.querySelector('#en-term2 .llmt-tr'), 'English prose with two Japanese terms is not translated');
  // ...but a Japanese sentence that quotes an English title still gets translated
  check(!!body.querySelector('#mixed .llmt-tr'), 'Japanese sentence quoting English text is still translated');

  // aria-hidden is an a11y hint, not a hiding mechanism: visible labels inside
  // it must still translate (this is what a chat sidebar's "# JP-日本語" is)
  check(!!body.querySelector('#chan .llmt-tr'), 'label inside aria-hidden wrapper is translated');
  check(body.querySelector('#chan .hash').getAttribute('aria-hidden') === 'true', 'aria-hidden icon left untouched');

  // shadow DOM
  const sh = body.querySelector('#host').shadowRoot;
  check(!!sh.querySelector('.llmt-tr'), 'text inside an open shadow root is translated');
  check(!!sh.querySelector('style[data-llmt]'), 'styles are injected into the shadow root');

  // single-line rows (Discord reply previews): text swap, never a block
  const reply = body.querySelector('#reply');
  check(!reply.querySelector('.llmt-tr'), 'single-line row gets no injected block');
  check(reply.textContent.trim() === '[EN] 猫がすごく可愛いと思いませんか？',
    'single-line row is translated in place: ' + JSON.stringify(reply.textContent));

  const en = [...body.querySelectorAll('p')].find((p) => p.textContent.startsWith('This is already English.'));
  check(!en.textContent.includes('[EN]'), 'English paragraph skipped');
  const num = [...body.querySelectorAll('p')].find((p) => p.textContent.includes('1234'));
  check(!num.textContent.includes('[EN]'), 'number-only paragraph skipped');

  // segments were batched, not sent one-by-one
  const segs = calls.flat();
  check(calls.length >= 1 && segs.length >= 4, `batched into ${calls.length} request(s), ${segs.length} segments`);

  // re-scan must not duplicate
  await new Promise((r) => msgListener({ type: 'translateNow' }, {}, r));
  await wait(600);
  check(body.querySelectorAll('#p1 .llmt-tr').length === 1, 're-scan does not duplicate translations');

  await new Promise((r) => msgListener({ type: 'restore' }, {}, r));
  await wait(300);
  check(body.querySelectorAll('.llmt-tr').length === 0, 'restore removed all blocks');
  check(body.querySelector('#reply').textContent.trim() === '猫がすごく可愛いと思いませんか？',
    'restore puts single-line text back');
  check(!body.querySelector('#agree').closest('.llmt-orig'), 'restore unwrapped toggle input');
  check(body.querySelector('h1').textContent.trim() === '吾輩は猫である', 'restore brought back original text');
  check(inp.getAttribute('placeholder') === '名前を入力', 'restore brought back placeholder');

  // dynamic content
  await new Promise((r) => msgListener({ type: 'setEnabled', enabled: true }, {}, r));
  await wait(300);
  const p = window.document.createElement('p');
  p.textContent = '新しく追加されたテキストです。';
  body.appendChild(p);
  await wait(1500);
  check(p.querySelectorAll('.llmt-tr').length === 1, 'mutation observer translated new content');

  /* ---------------- replace mode ---------------- */
  const rep = boot({ ...settings, mode: 'replace' });
  await wait(900);
  const rbody = rep.window.document.body;
  const h1 = rbody.querySelector('h1');
  check(h1.querySelector('.llmt-orig') !== null, 'replace mode wraps original in .llmt-orig');
  check(
    h1.querySelector('.llmt-orig').textContent === '吾輩は猫である',
    'replace mode keeps original text intact inside wrapper'
  );
  check(
    [...h1.querySelectorAll('.llmt-tr')].length === 1 &&
      h1.querySelector('.llmt-tr').textContent === '[EN] 吾輩は猫である',
    'replace mode shows translation'
  );
  await new Promise((r) => msgListener({ type: 'restore' }, {}, r));
  await wait(300);
  check(
    rbody.querySelector('h1').textContent.trim() === '吾輩は猫である',
    'replace mode restores the original DOM'
  );

  /* ---------------- default mode is replace ---------------- */
  const def = boot({ enabled: true, target: 'English', maxChars: 1600, maxSegments: 32, disabledSites: [], mode: undefined });
  await wait(900);
  const dbody = def.window.document.body;
  const dh1 = dbody.querySelector('h1');
  const dorig = dh1.querySelector('.llmt-orig');
  check(!!dorig, 'default mode wraps the original (replace)');
  check(dorig && dorig.textContent === '吾輩は猫である', 'original text preserved inside the hidden wrapper');
  check(
    dh1.lastElementChild.classList.contains('llmt-tr') &&
      dh1.lastElementChild.textContent === '[EN] 吾輩は猫である',
    'default mode shows English in place: ' + JSON.stringify(dh1.lastElementChild.textContent)
  );
  check(!dbody.querySelectorAll('.llmt-tr.llmt-block:not(.llmt-replaced)').length, 'no caption blocks in default mode');
  check(!dbody.querySelector('#en-term .llmt-tr') && !dbody.querySelector('#en-term2 .llmt-tr'),
    'default (replace) mode also leaves English prose alone');

  // regression: replace mode used to hide the whole block's children,
  // which swallowed checkboxes, icons and svg inside toggles/buttons
  const agree = dbody.querySelector('#agree');
  check(!!agree && !agree.closest('.llmt-orig'), 'toggle <input> is not hidden by replace mode');
  check(dbody.querySelector('.sw .ic') && !dbody.querySelector('.sw .ic').closest('.llmt-orig'),
    'toggle icon is not hidden by replace mode');
  check(dbody.querySelector('.sw .vis .llmt-orig') !== null,
    'toggle label text is the only thing hidden');
  check(dbody.querySelector('.sw .vis').textContent === '同意する',
    'hidden original text is intact for restore');
  check(dbody.querySelector('.sw .llmt-tr') !== null, 'toggle label still shows the translation');
  check(dbody.querySelector('.btn .ic') && !dbody.querySelector('.btn .ic').closest('.llmt-orig'),
    'button icon survives replace mode');
  check(dbody.querySelector('.llmt-tr').tagName === 'SPAN', 'translation node is a <span> (valid inside button/label/a)');

  /* ---------------- live-updating text must not go stale ----------------
   * Validation messages flip ("does not match" -> "matches"); the injected
   * English has to be dropped and re-derived, not left on screen. */
  const dyn = boot({ enabled: true, mode: 'replace', target: 'English', maxChars: 1600, maxSegments: 32, disabledSites: [] });
  const ddoc = dyn.window.document;
  await wait(800);
  const msg = ddoc.createElement('p');
  msg.id = 'msg';
  msg.textContent = 'パスワードが一致しません。';
  ddoc.body.appendChild(msg);
  await wait(1600);
  check(msg.textContent.includes('[EN] パスワードが一致しません。'), 'dynamic node translated on insert');

  // in-place rewrite of the original text node (characterData)
  const origNode = msg.querySelector('.llmt-orig')?.firstChild;
  check(!!origNode, 'original text node is reachable inside the wrapper');
  origNode.nodeValue = '一致しました。';
  await wait(2200);
  check(!msg.textContent.includes('一致しません'), 'stale translation removed after in-place rewrite');
  check(msg.textContent.includes('[EN] 一致しました。'), 'rewritten text is re-translated: ' + JSON.stringify(msg.innerText));

  // the framework wipes and re-renders the element's children
  msg.textContent = '新しいメッセージです。';
  await wait(2200);
  check(!msg.textContent.includes('一致しました'), 'stale translation removed after re-render');
  check(msg.textContent.includes('[EN] 新しいメッセージです。'), 're-rendered text is translated: ' + JSON.stringify(msg.textContent));

  // and the count still reflects reality (no negative / runaway numbers)
  const st = await new Promise((r) => dyn.msgListener({ type: 'getStats' }, {}, r));
  check(st.translated >= 1 && st.pending >= 0, 'stats stay sane after invalidations: ' + JSON.stringify({ t: st.translated, p: st.pending }));

  console.log(fails.length ? `\n${fails.length} FAILURE(S): ${fails.join(' | ')}` : '\nALL DOM CHECKS PASSED');
  process.exit(fails.length ? 1 : 0);
})();