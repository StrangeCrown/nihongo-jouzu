# Privacy policy

**Nihongo Jouzu** translates Japanese, Chinese and Korean pages into English using a language model
that runs on your own computer. No account, no telemetry, no server operated by the author.

### 1. What is read

Visible page text, plus the `placeholder`, `title`, `alt` and `aria-label` attributes of elements, on
pages where translation is active. Scripts, styles, code blocks, form field values, editable regions
and anything marked `translate="no"` / `.notranslate` are skipped. No passwords, cookies or browsing
history.

**One exception — the chat composer.** If you turn on *Translate my message when I press Enter*, the
text in the chat box you are typing in is read at the moment you press Enter (nothing while typing,
no other fields, no other tabs) and translated through the same endpoint. Off by default.

### 2. Where it goes

Only to the OpenAI-compatible endpoint in your settings — by default `http://127.0.0.1:8888/v1`, a
server on your own machine. If you configure a remote endpoint, page text goes to that server under
its terms; the extension has no other destination.

### 3. What is stored

In `chrome.storage.local` only: the **translation cache** (source → translation pairs, capped at 4,000
entries, clearable from the popup) and your **settings** (endpoint, model, optional API key, display
mode, target language, batch size, timeout, disabled sites). Nothing is synced or uploaded. No
analytics, crash reporting or advertising code.

*Full policy: `privacy.html` (publish this at a public URL for the store listing).*