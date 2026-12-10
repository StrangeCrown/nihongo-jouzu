# Nihongo Jouzu

A Manifest V3 extension for **Chrome / Brave / Edge** that translates Japanese, Chinese and
Korean pages into English using a **language model on your own machine** — page text never
leaves your computer unless you point it at a remote server yourself.

Recommended setup: **Unsloth Desktop** on `http://127.0.0.1:8888/v1`, running
**PLaMo Translate (8B)** or any 8B instruct model. Any OpenAI-compatible server works
(llama.cpp, LM Studio, Ollama, vLLM).

---

## Install (unpacked)

1. Open `brave://extensions` (or `chrome://extensions`, `edge://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.
4. Pin the extension to the toolbar.

On first install the setup page opens automatically (`src/welcome.html`). It probes the usual
local ports, adopts whichever server answers, and runs a real three-language translation test.
You can reopen it any time from the popup — **Setup guide**, or when the popup shows
"No model server is answering".

## Point it at your server

Start your model server first (Unsloth Desktop → load a model → start the server on
port 8888). Then click the extension icon:

- The status dot turns **green** when the endpoint answers.
- **Model** dropdown lists what the server has loaded. Leave on `(auto)` to use the first one.
- **Batch size** (chars per request) and **Timeout** are under *Connection settings*.
- If nothing answers, the popup shows **Find my server** (probes 8888 / 11434 / 1234 / 8080)
  and **Setup guide** instead of a dead end.

### Requirements

- **8 GB VRAM** or more is the comfortable target for an 8B model at Q4. 6 GB works with a
  smaller quant; CPU-only works but is slow (expect a few seconds per batch).
- Unsloth Desktop with a model loaded and its server started on port 8888.
- If you enabled an API key in Unsloth, paste it into *Connection settings → API key*.

Endpoint formats accepted: `http://127.0.0.1:8888/v1` or `http://127.0.0.1:8888`
(`/v1` is added automatically).

| Server | Endpoint |
|---|---|
| Unsloth Desktop | `http://127.0.0.1:8888/v1` |
| llama.cpp (`llama-server`) | `http://127.0.0.1:8080/v1` |
| LM Studio | `http://127.0.0.1:1234/v1` |
| Ollama | `http://127.0.0.1:11434/v1` |
| vLLM | `http://127.0.0.1:8000/v1` |

**Ollama users:** Ollama blocks non-localhost origins by default. Start it with
`OLLAMA_ORIGINS="chrome-extension://*" ollama serve` (or `OLLAMA_ORIGINS=*`).

---

## Using it

| Action | How |
|---|---|
| Translate page | Click the icon → **Translate this page**, or press **Alt+T** |
| Toggle back | Same button → **Stop / restore original** |
| **Keep original text** | Off by default: English **replaces** the page text. Turn it on to keep the original with translations as captions underneath |
| Visible area only | **On by default** — content near the viewport is translated first and the rest follows as you scroll. Turn it off to translate the entire page up front |
| Disable a site | Check **Disabled on this site** in the popup |
| Captions | Check **Keep original text** to keep the source and put translations underneath; leave it off (default) for English only |
| Retry misses | **Translate now** re-scans; finished blocks are skipped |
| Chat first | On by default: live-chat rows are translated before page text, newest line first |
| **Chat composer** | Turn on *Translate my message when I press Enter* — see below |

Pages with JA/ZH/KO content translate automatically on load once enabled. Dynamically
injected content (SPAs, infinite scroll, chat apps) is picked up by a MutationObserver.

Replace mode hides **only the text nodes** it translated — checkboxes, toggle switches, SVG
icons, images and buttons inside the same element are left untouched, and the English block is a
`<span>` so it is valid inside links, buttons and labels. Settings/consent toggles keep working.

**Single-line containers are handled differently.** Discord reply previews, usernames, tags and
table headers are `white-space: nowrap` with ellipsis and a fixed height. Appending a translation
block there squeezed it into one word per line and spilled out of the container, so those get the
English written **into the text node itself** — no wrapper, no block, ellipsis and clipping behave
exactly as before. Captions mode falls back to the same behaviour in those rows, since there is no
room for a second line.

**Language detection is density-based, not presence-based.** A block is only translated when it is
CJK-dominant (≥25% CJK characters, and Latin letters must not outweigh CJK by 1.5×). English prose
that merely quotes Japanese terms — "the concept of 侘寂 …" — is left completely untouched, while a
Japanese sentence quoting an English title ("「The Last of Us」をプレイした") is still translated,
because the Latin/CJK comparison is by character count, not word count. Short standalone labels
(保存 / 東京 / 次へ) are always translated.

**Pages that rewrite their own text do not cause a flip-flop.** YouTube (Polymer), Twitch and
Discord re-render the same node over and over — often with text identical to what is already
there. Every such write reaches the MutationObserver, and treating each one as "the page changed"
produced the classic English → Japanese → English churn, with a fresh model request each time.
Each rewrite is now classified before anything happens:

| What the page did | Action |
|---|---|
| re-rendered the same source text over our translation | put the translation back from the record — no request, no queue, no revert |
| wrote genuinely different text (form error, counter, live timeline) | drop the translation and retranslate |
| our translation is still intact | nothing |

The nodes are re-derived on re-apply, because a framework that assigns `textContent` replaces the
text node — writing to the recorded node is invisible. A brake still exists for elements that
re-render faster than ~6×/s, where we are clearly losing: those are left to the site for five
minutes instead of being fought forever.

**Chat is translated first.** Live-chat rows are recognised by their host markup (Twitch
`chat-line-message-body`, Discord `message-content-*`, YouTube live-chat renderers) or by being
inside a scrolling feed that declares itself one (`role="log"`, `aria-live`, chat/message classes).
Those rows jump the queue — in front of page prose already waiting — and are ordered newest line
first, since an old chat line translated late is worthless. Turn it off with *Chat messages first*
in the popup.

Two more guards: English input that comes back in Japanese/Chinese/Korean is rejected with a
"check the Target setting" error rather than written into the page, and the popup status shows the
active target (`7 segments translated → English`) so a mis-set Target is visible at a glance.

## Chat composer — write English, send Japanese

For chat boxes that send on Enter (Twitch, YouTube comments, Discord web), the extension can
translate **what you type** before it goes out. Enable *Chat composer → Translate my message
when I press Enter* in the popup; a small `EN→JA` chip appears in the corner so you can see it is
live and turn it off with one click.

Type English, press Enter. The extension:

1. intercepts the keypress **in the capture phase**, before the site's own handler, and cancels it;
2. reads the box, translates it through your local model, and writes the result back the way a
   person would — `insertText` through `beforeinput` for rich editors (Slate on Discord, Draft.js
   on Twitch, contenteditable on YouTube), the native `value` setter for plain textareas, so the
   editor's internal model stays in sync and the send button does not post an empty message;
3. re-dispatches Enter so the site sends it, falling back to clicking the site's send button for
   editors that ignore untrusted keys.

**Nothing is ever posted in English.** If the model fails, returns nothing, echoes the text back,
or answers in the wrong script, the send is cancelled, your text stays in the box and a red toast
says why. Shift+Enter (newline) is never intercepted, IME composition is respected, and messages
already in the target language are sent untouched.

*Write in* defaults to **Same as the page** — `document.documentElement.lang`, else whichever
script dominates the page, else Japanese. The chip shows the resolved direction (`EN→JA`,
`EN→ZH`, `EN→KO`). Only twitch.tv, youtube.com and discord.com are enabled by default; *Also on
other sites* removes that restriction.

Two limits worth knowing: translation costs a round trip, so there is a visible pause between
Enter and the message appearing, and the model must be able to write the target language well —
an 8B model that only translates *well* in one direction will show it here.


**Skipped by design:** `<pre>`, `<code>`, `<kbd>`, form fields' values, `contenteditable`,
`translate="no"`, `.notranslate`, iframes' chrome, and anything with fewer than 2 CJK
characters. Input **placeholders/titles/alt text** *are* translated.

**Large pages.** Catalog and infinite-scroll sites (kotobukiya.co.jp, EC listings) put thousands of
tiles in the DOM at once. By default only content within ~600 px of the viewport is requested and the
rest is picked up on scroll. The pipeline additionally holds a hard cap of 140 queued segments and
keeps extras in a backlog, so the queue can never outrun the model; scans are skipped while the
backlog is saturated and resumed once it drains.

**Changing model / target** restores the page and re-translates it from scratch, so the new
setting actually takes effect. Any per-text retry backoff is cleared at the same time — otherwise
text parked after two failures would keep returning empty results without ever hitting the server.

A translation identical to its CJK source is rejected (small models echo short fragments like
`一致しました`). Echoed segments get one strict single-shot retry with the numbered protocol; if
that also fails they are parked rather than written back as if translated.

**Diagnosing a bad response:** open *Connection settings* → **Test model**. It sends three probe
segments (JA/ZH/KO) and prints the model's raw output, `finish_reason`, any `reasoning_content`,
and which segments it could not parse. That is the fastest way to tell a prompt problem from a
server problem. The badge turns red with `!` when translation is failing, and the popup shows the
reason.

**Caching:** translations are cached (per model) in `chrome.storage.local`, capped at
4000 entries. Clear with **Clear cache** in the popup.

---

**Default behaviour:** English replaces the page text in place — the original stays in the DOM
inside a hidden wrapper, so *Stop / restore original* is always lossless. Tick **Keep original
text (show translations as captions)** if you would rather read the source with English beneath it.

## How it works

```
page text ──► content script ──► background worker ──► http://127.0.0.1:8888/v1/chat/completions
                    ▲                                            │
                    └────────── JSON id→translation ◄─────────────┘
```

1. **`src/content.js`** groups text nodes by their nearest block-level ancestor, so a
   paragraph split up by inline links is translated as **one segment** (not fragments).
   Skipped regions, CJK detection, and attribute handling live here too.
2. **`src/background.js`** batches segments (default 1600 chars / 32 segments per
   request), calls the local server with a strict JSON-only prompt, parses tolerantly
   (code fences, arrays, numbered lines), retries by splitting the batch on failure,
   and caches results.
3. **`src/popup.html/js/css`** is the control surface; the service worker owns the badge
   count on the toolbar icon.

The prompt asks for **numbered lines** (`1. <translation>`) — far more reliable with small
models than JSON — and the parser accepts numbered lines, bullets, JSON objects/arrays, code
fences and stray preambles. Partial parses are kept and applied; unparsed lines are retried at
most twice. Requests send `enable_thinking: false` (dropped automatically if a server rejects
the field), and if `content` is empty the parser will salvage `reasoning_content` as a last
resort. Three consecutive failed batches trip a breaker that pauses translation instead of
let the page refill the queue forever.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Switching the model does nothing / "no usable output" | Fixed in 1.2.2: a model/endpoint/target change clears parked-retry state and re-renders the page. Reload the extension, then re-pick the model |
| Queue grows past ~2000 on a catalog / infinite-scroll site, model can't keep up | Fixed in 1.3.0: translation is gated to the visible area, the queue is capped at 140 segments with a backlog, and scans are skipped while saturated |
| A page with a carousel/ticker never translates at all | Fixed in 1.3.0: `scheduleScan()` forces a scan after 1.2 s, so a mutation loop can't starve the debounce forever |
| Elements repeating forever (carousel, clock) get re-requested endlessly | Fixed in 1.3.0: a block invalidated 3 times is parked for 60 s |
| Model replies with `-` or empty, 0 translated, queue grows | **Thinking model burned its token budget.** Leave *Disable model thinking* checked (it sends `enable_thinking: false`, accepted by Unsloth Studio / vLLM) and press **Test model** to see the raw reply |
| Red dot, "Server unreachable" | Server not running, wrong port, or model not loaded |
| Nothing translates, no error | Page has no CJK text, or the site is disabled in the popup |
| Badge shows `!` | Last request failed — open the popup to see the message |
| Very slow on long pages | Lower **Batch size** or use a smaller/quantized model; a 7–9B Q4 is the sweet spot |
| Ollama 403 | Set `OLLAMA_ORIGINS` (see above) |
| Translations look truncated | Raise **Timeout**; the model may be slow on first token |
| Popup says "cannot be translated" | `chrome://`, the Web Store, and PDFs don't allow content scripts |

---

## Packaging for the Chrome Web Store

```bash
node tools/build.js          # -> dist/nihongo-jouzu-<version>.zip (manifest, icons, src only)
```

The build stages only shipping files and refuses to run if a required file is missing, so
`node_modules/`, `tools/`, screenshots, `dist/` staging, `PRIVACY.md` and `privacy.html` never
enter the package. Upload the zip from the developer dashboard.

Store checklist:

- **Privacy policy URL** — publish `privacy.html` anywhere public and paste the URL. The policy
  covers the three things the store asks about: what is read, where it goes, what is stored
  (`chrome.storage.local`).
- **Permission justification** — `<all_urls>` content script: "translates text on the pages the
  user chooses"; `activeTab` + `scripting`: "re-injects the translator into tabs opened before
  the extension was reloaded"; host permissions: "talks to a model server on the user's own
  machine".
- **Single purpose** — translate page text with a locally-hosted model.
- **Screenshots** — 1280×800; the popup and the setup page are the two that matter.
- No remote code: the extension only sends text and receives text, never executes anything
  fetched from the network.

## Development

### Test configuration

The harnesses default to **the same endpoint the extension ships with** —
`http://127.0.0.1:8888/v1` (Unsloth Desktop). Never edit a default to point at a different
local server. A harness default that disagrees with the extension's is how test runs end up
driving a second engine by accident, and on an engine that holds one model per slot every
text↔vision swap costs a full unload/reload.

Override per run instead (`tools/config.js`):

```bash
LLMT_ENDPOINT=http://127.0.0.1:11434/v1 npm run test:pipeline   # any OpenAI-compatible server
LLMT_MODEL=qwen3:8b                      npm run test:pipeline   # default: first from /v1/models
```

No server running? Use the mock, which logs every request it receives so traffic can be
attributed to one endpoint:

```bash
npm run mock                                                   # 127.0.0.1:8877
LLMT_ENDPOINT=http://127.0.0.1:8877/v1 npm run test:pipeline
LLMT_ENDPOINT=http://127.0.0.1:8877/v1 npm run test:browser
```

```bash
npm install                    # only needed for the jsdom tests

# no model running? a mock that logs every request it receives
npm run mock                   # -> http://127.0.0.1:8877/v1

# test pages (Japanese article, one-line containers, dynamic text)
npm run fixtures               # -> http://127.0.0.1:8899

# 1. prompt/JSON pipeline against any OpenAI-compatible server
npm run test:pipeline                     # LLMT_ENDPOINT, else 127.0.0.1:8888

# 2-5. no model needed
npm run test:dom                          # content script (jsdom)
npm run test:protocol                     # response parsing: dash-only, thinking-only, JSON
npm run test:popup                        # popup wiring
npm run test:models                       # model switching resets parked text

# 6. real browser: loads the unpacked extension in headless Chrome/Edge
npm run test:browser                      # LLMT_BROWSER optional, auto-detected

# 7. chat ordering + re-render stability (needs the mock, which records requests)
npm run mock &
LLMT_ENDPOINT=http://127.0.0.1:8877/v1 npm run test:priority

LLMT_ENDPOINT=http://127.0.0.1:8877/v1 npm run test:browser   # against the mock

# screenshots
node tools/shot_page.js src/welcome.html shot.png
node tools/shot.js "https://ja.wikipedia.org/wiki/猫" out.png bilingual
```

`tools/make_icons.py` regenerates the icons (pure stdlib).

## Layout

```
manifest.json
icons/           16 / 48 / 128 px
src/background.js   service worker: LLM calls, batching, cache, badge
src/content.js      DOM scanning, block grouping, bilingual/replace rendering
src/content.css     injected styles for .llmt-block / .llmt-orig
src/popup.*         toolbar UI
tools/              harnesses (config, mock server, fixtures server, screenshots)
test/fixtures/      pages the browser harness runs against
```