/* Local LLM Translator — content script
 *
 * Strategy: text nodes are grouped by their nearest block-level ancestor (a
 * <p>, <li>, <h2>, <td>, button…), so a paragraph broken up by inline links
 * is translated as ONE segment instead of shredded fragments. The translation
 * is then appended to that block (bilingual) or swapped in by hiding the
 * original children (replace mode) — both fully reversible.
 */
(() => {
  if (window.__llmtLoaded) return;
  window.__llmtLoaded = true;

  const CJK_SRC = '\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uac00-\\ud7af\\uff66-\\uff9f';
  const CJK = new RegExp('[' + CJK_SRC + ']');
  const CJK_ALL = new RegExp('[' + CJK_SRC + ']', 'g');
  const CJK_EDGE = new RegExp('[' + CJK_SRC + ']$');
  const CJK_START = new RegExp('^[' + CJK_SRC + ']');

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE', 'META', 'LINK',
    'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'OPTGROUP', 'CODE', 'PRE', 'KBD',
    'SAMP', 'VAR', 'SVG', 'CANVAS', 'MATH', 'IFRAME', 'OBJECT', 'EMBED',
    'VIDEO', 'AUDIO', 'MAP', 'AREA', 'PROGRESS', 'METER'
  ]);
  const FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
  const ATTRS = ['placeholder', 'title', 'alt', 'aria-label'];

  // Displays whose element can own a translation block
  const ANCHOR_DISPLAY = new Set([
    'block', 'list-item', 'table-cell', 'table-caption', 'flex', 'grid',
    'flow-root', 'inline-block', 'inline-flex', 'inline-grid'
  ]);
  const BAD_ANCHOR_DISPLAY = new Set([
    'inline', 'contents', 'none', 'table', 'table-row', 'table-row-group',
    'table-header-group', 'table-footer-group', 'inline-table'
  ]);

  /** Message rows in the chat feeds we care about. */
  const CHAT_ROW_SELECTORS = [
    '[data-a-target="chat-line-message-body"]',       // Twitch
    '[data-a-target="chat-message-text"]',
    '[id^="message-content-"]',                       // Discord
    'yt-live-chat-text-message-renderer #message',    // YouTube live chat
    'yt-live-chat-paid-message-renderer #message'
  ];

  const MAX_RETRIES = 2;        // per distinct string, before we stop asking
  const MAX_QUEUE_ITEMS = 140;  // hard cap on queued+backlog segments
  const VIEWPORT_MARGIN = 600;  // px of lead time before text scrolls in
  const COOLDOWN_AFTER = 3;     // repeated rewrites of one block -> park it
  const COOLDOWN_MS = 60000;

  const state = {
    settings: null,
    active: false,
    skipped: { offscreen: 0, hidden: 0, cooled: 0, parked: 0, shadow: 0 },
    inflight: new Set(),      // source text currently queued or in flight
    backlog: [],              // items waiting for queue space
    deferredScan: false,      // a scan was skipped because the queue was saturated
    cooldown: new WeakMap(),  // element -> timestamp before which it is skipped
    invalCount: new WeakMap(), // element -> how many times its translation was invalidated
    wobble: new WeakMap(),     // element -> {n, at}: framework re-renders we had to undo
    scrollTimer: null,
    firstScheduleAt: 0,
    nodeOwner: new WeakMap(), // translated text node -> its record
    retries: new Map(),   // source text -> attempts
    failures: 0,          // consecutive failed batches
    seen: new WeakSet(),   // text nodes / attr elements already handled
    units: new Map(),      // element -> { translationEl, wrapper, attrs }
    queue: [],
    timer: null,
    running: false,
    translated: 0,
    error: null,
    observer: null
  };

  const displayCache = new WeakMap();

  /* ---------------------------------------------------------------- */
  /* detection                                                        */
  /* ---------------------------------------------------------------- */

  function shouldSkipElement(el, allowFormFields) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS.has(el.tagName) && !(allowFormFields && FORM_TAGS.has(el.tagName))) return true;
    if (el.isContentEditable) return true;
    if (el.dataset?.llmt) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (cls && /(^|\s)(notranslate|llmt-tr|llmt-orig)(\s|$)/.test(cls)) return true;
    if (el.getAttribute?.('translate') === 'no') return true;
    return false;
  }

  /**
   * Catalog pages (kotobukiya.co.jp and friends) put thousands of product
   * tiles in the DOM, nearly all offscreen. Translating them all floods the
   * queue, so by default only content near the viewport is requested; the rest
   * is picked up when it scrolls in.
   */
  /** jsdom / prerendered documents have no layout: every rect is 0x0. */
  function layoutReady() {
    try {
      return !!(document.body && document.body.getBoundingClientRect().height > 0);
    } catch (e) {
      return false;
    }
  }

  function isNearViewport(el) {
    if (!el || !el.isConnected) return false;
    if (!layoutReady()) return true; // can't judge — translate rather than skip
    // NOTE: aria-hidden is deliberately NOT checked here — it is an
    // accessibility hint, and apps routinely put visible labels inside
    // aria-hidden wrappers (icon + label rows). Checking it skipped real text.
    if (el.closest('[hidden]')) return false;
    let r;
    try {
      r = el.getBoundingClientRect();
    } catch (e) {
      return true;
    }
    if (r.width === 0 && r.height === 0) return false; // display:none / detached
    const vh = window.innerHeight || 800;
    return r.bottom >= -VIEWPORT_MARGIN && r.top <= vh + VIEWPORT_MARGIN;
  }

  function insideSkipped(node) {
    let el = node.parentElement;
    while (el && el !== document.documentElement) {
      if (shouldSkipElement(el)) return true;
      el = el.parentElement;
    }
    return false;
  }

  /** Is this string CJK (Japanese / Chinese / Korean) enough to translate? */
  function isCJKText(str) {
    const s = str.trim();
    if (!s || !CJK.test(s)) return false;

    const visible = s.replace(/\s+/g, '');
    if (!visible) return false;

    const cjkCount = (s.match(CJK_ALL) || []).length;
    const ratio = cjkCount / visible.length;

    // Short labels stand alone: 保存, 東京, 次へ.
    if (visible.length <= 6) return cjkCount >= 2;

    // Prose WRITTEN IN ENGLISH that happens to quote a Japanese term
    // ("the concept of 侘寂 …", "木漏れ日 means sunlight…") is English. Queueing
    // it meant the whole paragraph could come back rendered in Japanese.
    if (ratio < 0.25) return false;

    // Mixed lines: compare Latin letters to CJK characters rather than
    // counting words, so a Japanese sentence quoting an English title
    // ("「The Last of Us」をプレイした") still counts as Japanese while an
    // English paragraph that mentions 侘寂 does not.
    const latin = (s.match(/[A-Za-z]/g) || []).length;
    if (latin > cjkCount * 1.5) return false;

    return true;
  }

  function hasLetter(str) {
    return /[\p{L}\p{N}]/u.test(str);
  }

  function displayOf(el) {
    let d = displayCache.get(el);
    if (d === undefined) {
      try {
        d = getComputedStyle(el).display || 'block';
      } catch (e) {
        d = 'block';
      }
      displayCache.set(el, d);
    }
    return d;
  }

  function isAnchorElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.body || el === document.documentElement) return false;
    const d = displayOf(el);
    if (BAD_ANCHOR_DISPLAY.has(d)) return false;
    if (ANCHOR_DISPLAY.has(d)) return true;
    return !d.startsWith('inline');
  }

  const INTERACTIVE_TAGS = new Set(['BUTTON', 'LABEL', 'A', 'SUMMARY']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'switch', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'link'
  ]);

  /** Is this an element that owns its own text label (button, link, toggle row)? */
  function ownsItsText(el) {
    if (!el || el.nodeType !== 1) return false;
    if (INTERACTIVE_TAGS.has(el.tagName)) return true;
    const role = el.getAttribute?.('role');
    return !!role && INTERACTIVE_ROLES.has(role);
  }

  /** Nearest ancestor that can own a translation block. */
  function nearestAnchor(node) {
    let el = node.parentElement;
    let depth = 0;
    while (el && el !== document.body && depth++ < 14) {
      // Buttons, links, labels and role=switch rows are inline by default but
      // still own their text — never climb past them into a shared container,
      // or one label's translation ends up in another control's row.
      if (ownsItsText(el) || isAnchorElement(el)) return el;
      el = el.parentElement;
    }
    return el && el !== document.documentElement ? el : null;
  }

  /* ---------------------------------------------------------------- */
  /* collection                                                       */
  /* ---------------------------------------------------------------- */

  /** Join inline fragments; add a space only where two Latin runs meet. */
  function joinFragments(parts) {
    let out = '';
    for (const raw of parts) {
      const p = raw.replace(/\s+/g, ' ').trim();
      if (!p) continue;
      if (out) {
        const needsSpace = !CJK_EDGE.test(out) && !CJK_START.test(p);
        out += needsSpace ? ' ' : '';
      }
      out += p;
    }
    return out;
  }

  /** Stylesheet for shadow roots — document CSS does not reach inside them. */
  const SHADOW_CSS = `
    .llmt-tr.llmt-block{display:block;margin:.25em 0 .5em;padding:.1em 0 .1em .65em;
      border-left:2px solid rgba(64,158,120,.55);font-size:.95em;line-height:1.5;
      text-align:inherit;white-space:normal;word-break:break-word;direction:ltr}
    .llmt-tr.llmt-block.llmt-replaced{border-left:0;padding-left:0;margin-top:0}
    .llmt-orig{display:none!important}
  `;
  const shadowStyled = new WeakSet();

  function ensureShadowStyles(node) {
    const root = node?.getRootNode?.();
    if (!root || root.nodeType !== 11 || !root.host) return; // not a shadow root
    if (shadowStyled.has(root)) return;
    try {
      const style = document.createElement('style');
      style.textContent = SHADOW_CSS;
      style.dataset.llmt = '1';
      root.appendChild(style);
      shadowStyled.add(root);
    } catch (e) {
      /* closed root or CSP — the block still renders, just unstyled */
    }
  }

  function collectUnits(root) {
    const groups = new Map();
    const seenShadowRoots = new Set();

    const walkScope = (scope) => {
      if (!scope) return;
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const t = node.nodeValue;
          if (!t || t.trim().length < 1) return NodeFilter.FILTER_REJECT;
          if (state.seen.has(node)) return NodeFilter.FILTER_REJECT;
          if (!hasLetter(t)) return NodeFilter.FILTER_REJECT;
          if (!isCJKText(t)) return NodeFilter.FILTER_REJECT;
          if (insideSkipped(node)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });

      let n;
      while ((n = walker.nextNode())) {
        const anchor = nearestAnchor(n);
        if (!anchor) continue;
        let g = groups.get(anchor);
        if (!g) {
          g = { el: anchor, nodes: [], parts: [] };
          groups.set(anchor, g);
        }
        g.nodes.push(n);
        g.parts.push(n.nodeValue);
      }

      // Web-component apps render their UI in shadow roots, which a plain
      // TreeWalker cannot cross. Descend into every open root we can reach.
      let hosts;
      try {
        hosts = scope.querySelectorAll('*');
      } catch (e) {
        return;
      }
      if (!hosts.length || hosts.length > 20000) return;
      for (const host of hosts) {
        const sr = host.shadowRoot;
        if (!sr || seenShadowRoots.has(sr)) continue;
        seenShadowRoots.add(sr);
        walkScope(sr);
      }
    };

    walkScope(root || document.body);

    const units = [];
    let pos = 0;
    for (const g of groups.values()) {
      // block already carries a translation (e.g. a stray new text node)
      if (state.units.has(g.el)) continue;
      if (g.el.querySelector(':scope > .llmt-tr, :scope > .llmt-orig')) continue;
      const cool = state.cooldown.get(g.el);
      if (cool && Date.now() < cool) {
        state.skipped.cooled++;
        continue;
      }
      if (state.settings?.visibleOnly !== false && !isNearViewport(g.el)) {
        state.skipped.offscreen++;
        continue;
      }
      const text = joinFragments(g.parts);
      if (!text || !isCJKText(text)) continue;
      units.push({ kind: 'unit', el: g.el, nodes: g.nodes, text, pos, chat: isChatRow(g.el) });
      pos++;
    }
    return units;
  }

  function collectAttrs(root) {
    const scope = root && root.querySelectorAll ? root : document.body;
    if (!scope) return [];
    const out = [];
    for (const el of scope.querySelectorAll('[placeholder],[title],[alt],[aria-label]')) {
      if (shouldSkipElement(el, true) || !el.isConnected) continue;
      if (insideSkipped(el)) continue;
      if (state.seen.has(el) || state.units.has(el)) continue;
      const cool = state.cooldown.get(el);
      if (cool && Date.now() < cool) continue;
      if (state.settings?.visibleOnly !== false && !isNearViewport(el)) continue;
      for (const attr of ATTRS) {
        if (!el.hasAttribute(attr)) continue;
        const v = el.getAttribute(attr);
        if (v && isCJKText(v)) out.push({ kind: 'attr', el, attr, text: v.trim(), raw: v });
      }
    }
    return out;
  }

  /* ---------------------------------------------------------------- */
  /* applying                                                         */
  /* ---------------------------------------------------------------- */

  function makeBlock(text, replaced) {
    // <span>, not <div>: this is appended INSIDE links, buttons and labels,
    // where a <div> is invalid markup and can break layout / hit-testing.
    const div = document.createElement('span');
    div.className = 'llmt-tr llmt-block' + (replaced ? ' llmt-replaced' : '');
    div.dataset.llmt = '1';
    div.setAttribute('translate', 'no');
    div.textContent = text;
    return div;
  }

  /**
   * Single-line containers (Discord reply previews, usernames, tags, table
   * headers) use white-space:nowrap and/or ellipsis with a fixed height.
   * Appending a block there squeezes the text into one word per line and
   * spills it out of the container, so those get a text swap instead.
   */
  function isSingleLine(el) {
    let cs;
    try {
      cs = getComputedStyle(el);
    } catch (e) {
      return false;
    }
    // An explicit one-line constraint is what matters. Height alone is not
    // enough: a heading or list item is one line tall too, and those should
    // keep getting normal blocks (and captions, in bilingual mode).
    if (cs.whiteSpace === 'nowrap' || cs.whiteSpace === 'pre') return true;
    if (cs.textOverflow && cs.textOverflow !== 'clip') return true;

    // Clipped single-line rows (fixed height + overflow hidden) count too, but
    // only when they actually clip.
    const clipped = /hidden|clip/.test(cs.overflow || '') || /hidden|clip/.test(cs.overflowY || '');
    if (!clipped) return false;
    const lh = parseFloat(cs.lineHeight);
    let h = 0;
    try {
      h = el.getBoundingClientRect().height;
    } catch (e) {
      return false;
    }
    return !!(lh && h && h <= lh * 1.6);
  }

  /**
   * Is this block a line of live chat? Chat scrolls fast and is read in the
   * present tense, so it gets translated before the rest of the page, newest
   * line first.
   */
  function isChatRow(el) {
    for (const sel of CHAT_ROW_SELECTORS) {
      try {
        if (el.closest(sel)) return true;
      } catch (e) {
        /* selector not supported */
      }
    }

    // Generic fallback: inside a scrolling feed that announces itself as one.
    let node = el;
    for (let depth = 0; node && node !== document.body && depth < 8; depth++) {
      const cls = typeof node.className === 'string' ? node.className : '';
      const hinted =
        node.getAttribute?.('role') === 'log' ||
        !!node.getAttribute?.('aria-live') ||
        /chat|message|scroller/i.test(cls);
      if (hinted) {
        const cs = getComputedStyle(node);
        const scrolls =
          /auto|scroll/.test(cs.overflowY || '') && node.scrollHeight > node.clientHeight + 4;
        if (scrolls && node.children.length >= 3) return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function applyUnit(item, translated) {
    const el = item.el;
    if (!el.isConnected || !translated) return;
    ensureShadowStyles(el);
    const record = { el, translationEl: null, wrappers: [], attrs: null, nodes: item.nodes || [] };

    record.source = item.text || '';
    record.applied = translated;
    record.item = item;

    // Tight, single-line rows get an in-place text swap: no wrapper, no block,
    // so ellipsis/nowrap behave exactly as before and nothing reflows.
    if (isSingleLine(el) && item.nodes?.length) {
      record.inline = item.nodes.map((n) => [n, n.nodeValue]);
      item.nodes[0].nodeValue = translated;
      for (const n of item.nodes.slice(1)) n.nodeValue = '';
      state.units.set(el, record);
      for (const node of record.nodes) state.nodeOwner.set(node, record);
      state.translated++;
      return;
    }

    if (state.settings.mode === 'replace') {
      // Hide only the text nodes we translated. Wrapping ALL children would
      // hide <input type="checkbox">, icons and buttons too — that is what
      // turned toggles into invisible, unclickable holes.
      for (const node of item.nodes || []) {
        if (!node.isConnected || !node.nodeValue || !node.nodeValue.trim()) continue;
        if (!node.parentNode || shouldSkipElement(node.parentNode, true)) continue;
        const wrapper = document.createElement('span');
        wrapper.className = 'llmt-orig';
        wrapper.dataset.llmt = '1';
        wrapper.setAttribute('translate', 'no');
        node.parentNode.insertBefore(wrapper, node);
        wrapper.appendChild(node);
        record.wrappers.push(wrapper);
      }
    }

    const block = makeBlock(translated, state.settings.mode === 'replace');
    el.appendChild(block);
    record.translationEl = block;
    state.units.set(el, record);
    for (const node of record.nodes) state.nodeOwner.set(node, record);
    state.translated++;
  }

  function applyAttr(item, translated) {
    const el = item.el;
    if (!el.isConnected || !translated) return;
    if (el.getAttribute(item.attr) !== item.raw) return;
    let rec = state.units.get(el);
    if (!rec) {
      rec = { el, translationEl: null, wrappers: [], attrs: {} };
      state.units.set(el, rec);
    }
    if (!rec.attrs) rec.attrs = {};
    rec.attrs[item.attr] = item.raw;
    el.setAttribute(item.attr, translated);
    state.nodeOwner.set(el, rec);
    state.translated++;
  }

  /**
   * The page rewrote content we had already translated (validation messages,
   * counters, live timelines). Drop our block and un-hide the original so the
   * next scan translates the *new* text instead of leaving stale English.
   */
  function invalidateEl(el) {
    const rec = state.units.get(el);
    if (!rec) return;
    try {
      rec.translationEl?.remove();
      for (const wrapper of rec.wrappers || []) {
        if (!wrapper.isConnected) continue;
        while (wrapper.firstChild) wrapper.parentNode.insertBefore(wrapper.firstChild, wrapper);
        wrapper.remove();
      }
      if (rec.attrs && rec.el.isConnected) {
        for (const [attr, val] of Object.entries(rec.attrs)) rec.el.setAttribute(attr, val);
      }
      for (const [node, value] of rec.inline || []) {
        if (node.isConnected) node.nodeValue = value;
      }
    } catch (e) {
      /* the page may have detached the element */
    }
    for (const node of rec.nodes || []) {
      state.seen.delete(node);
      state.retries.delete((node.nodeValue || '').trim());
      state.nodeOwner.delete(node);
    }
    state.units.delete(el);
    state.translated = Math.max(0, state.translated - 1);

    // Carousels and tickers rewrite the same node forever. After a few
    // invalidations, leave that element alone for a while instead of
    // re-requesting it in a loop.
    const n = (state.invalCount.get(el) || 0) + 1;
    state.invalCount.set(el, n);
    if (n >= COOLDOWN_AFTER) {
      state.cooldown.set(el, Date.now() + COOLDOWN_MS);
      state.invalCount.delete(el);
    }
    report();
  }

  /* ---------------------------------------------------------------- */
  /* the page re-rendering text we already translated                  */
  /* ---------------------------------------------------------------- */

  const REWRITE_WINDOW_MS = 10000;
  // Re-applying costs nothing (no request, no queue), so the brake only fires
  // when the framework re-renders faster than ~6x/s and we are clearly losing.
  const REWRITE_LIMIT = 60;
  const FIGHT_COOLDOWN_MS = 5 * 60 * 1000;

  function nodesText(rec) {
    return (rec.nodes || []).map((n) => n.nodeValue || '').join('');
  }

  /**
   * The page's own text under an element right now, ignoring our translation
   * block. The recorded nodes cannot be used for this: a re-render replaces
   * them, so their values describe text that is no longer on screen.
   */
  function pageTextUnder(el) {
    try {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (node.parentElement?.closest?.('.llmt-tr')) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      let out = '';
      let n;
      while ((n = walker.nextNode())) out += n.nodeValue;
      return out.replace(/\s+/g, ' ').trim();
    } catch (e) {
      return '';
    }
  }

  /**
   * What did the page just do to a block we translated?
   *
   *  'ok'       our translation is still in place — nothing to do
   *  'reapply'  the framework re-rendered the ORIGINAL text over our swap
   *             (Polymer/React re-render). Put the translation back from the
   *             record: no request, no visible revert, no queue churn.
   *  'changed'  the text really is different — retranslate it.
   */
  function classifyRewrite(rec) {
    if (!rec.el.isConnected) return 'changed';
    const applied = (rec.applied || '').trim();
    const source = (rec.source || '').trim();
    const now = pageTextUnder(rec.el);

    if (rec.inline && rec.inline.length) {
      if (now === applied) return 'ok';
      if (now === source) return 'reapply';
      return 'changed';
    }

    const domOk =
      !!rec.translationEl?.isConnected && (rec.wrappers || []).every((w) => w.isConnected);
    if (now === source) return domOk ? 'ok' : 'reapply';
    return 'changed';
  }

  /** Live text nodes of an anchor right now (ours excluded). */
  function currentTextNodes(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (state.nodeOwner.has(node)) return NodeFilter.FILTER_ACCEPT;
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (node.parentElement?.closest?.('.llmt-tr, .llmt-orig')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) nodes.push(n);
    return nodes;
  }

  /**
   * Put our translation back without asking the model again.
   *
   * The nodes must be re-derived: a framework that re-renders by assigning
   * textContent replaces the text node entirely, so the nodes we recorded are
   * detached and writing to them is invisible.
   */
  function reapplyRecord(rec) {
    if (!rec.applied) return;
    withObserverPaused(() => {
      try {
        // undo whatever is left of the previous rendering
        rec.translationEl?.remove();
        for (const wrapper of rec.wrappers || []) {
          if (!wrapper.isConnected) continue;
          while (wrapper.firstChild) wrapper.parentNode.insertBefore(wrapper.firstChild, wrapper);
          wrapper.remove();
        }
        rec.wrappers = [];

        const nodes = currentTextNodes(rec.el);
        if (!nodes.length) return;

        if (isSingleLine(rec.el)) {
          // capture the originals before overwriting them
          const inline = nodes.map((n) => [n, n.nodeValue]);
          nodes[0].nodeValue = rec.applied;
          for (const n of nodes.slice(1)) n.nodeValue = '';
          const fresh = {
            el: rec.el,
            translationEl: null,
            wrappers: [],
            attrs: null,
            nodes,
            inline,
            source: rec.source,
            applied: rec.applied,
            item: rec.item
          };
          state.units.set(rec.el, fresh);
          for (const n of nodes) state.nodeOwner.set(n, fresh);
          return;
        }

        state.units.delete(rec.el);
        state.translated = Math.max(0, state.translated - 1);
        applyUnit(
          {
            kind: 'unit',
            el: rec.el,
            nodes,
            text: rec.source,
            pos: rec.item?.pos,
            chat: rec.item?.chat
          },
          rec.applied
        );
      } catch (e) {
        /* the element went away mid-write */
      }
    });
  }

  /**
   * Returns 'ok' | 'reapply' | 'changed'. Only 'changed' needs a rescan.
   */
  function handleRewrite(el) {
    const rec = state.units.get(el);
    if (!rec) return 'ok';

    const kind = classifyRewrite(rec);
    if (kind === 'ok') return 'ok';

    if (kind === 'reapply') {
      // Sites like YouTube re-render the same node over and over. Re-applying
      // costs nothing, but if it keeps happening we are fighting the framework
      // for the element: leave its own text alone for a while.
      const w = state.wobble.get(el) || { n: 0, at: 0 };
      const now = Date.now();
      w.n = now - w.at < REWRITE_WINDOW_MS ? w.n + 1 : 1;
      w.at = now;
      state.wobble.set(el, w);

      if (w.n > REWRITE_LIMIT) {
        state.wobble.delete(el);
        state.cooldown.set(el, Date.now() + FIGHT_COOLDOWN_MS);
        invalidateEl(el);
        return 'changed';
      }
      reapplyRecord(rec);
      return 'reapply';
    }

    invalidateEl(el);
    return 'changed';
  }

  function restoreAll() {
    pauseObserver();
    for (const rec of state.units.values()) {
      try {
        if (rec.translationEl) rec.translationEl.remove();
        for (const wrapper of rec.wrappers || []) {
          while (wrapper.firstChild) wrapper.parentNode.insertBefore(wrapper.firstChild, wrapper);
          wrapper.remove();
        }
        if (rec.attrs && rec.el.isConnected) {
          for (const [attr, val] of Object.entries(rec.attrs)) rec.el.setAttribute(attr, val);
        }
        for (const [node, value] of rec.inline || []) {
          if (node.isConnected) node.nodeValue = value;
        }
      } catch (e) {
        /* the page may have detached the element */
      }
    }
    state.units.clear();
    state.seen = new WeakSet();
    state.nodeOwner = new WeakMap();
    state.queue.length = 0;
    state.translated = 0;
    state.retries.clear();
    state.failures = 0;
    resumeObserver();
  }

  /* ---------------------------------------------------------------- */
  /* pipeline                                                         */
  /* ---------------------------------------------------------------- */

  function report() {
    if (window.top !== window) return; // only the top frame owns the badge
    try {
      const stats = {
        translated: state.translated,
        active: state.active,
        error: state.error,
        pending: liveQueued() + state.backlog.length,
        skipped: { ...state.skipped }
      };
      // One attribute on <html>: lets the popup and the test harness read the
      // pipeline state without a round-trip. No page content is exposed.
      document.documentElement.dataset.llmtStats = JSON.stringify(stats);
      chrome.runtime.sendMessage({ type: 'stats', stats });
    } catch (e) {}
  }

  function chunkItems(items, maxChars, maxSegments) {
    const chunks = [];
    let cur = [];
    let chars = 0;
    for (const it of items) {
      const len = it.text.length;
      if (cur.length && (chars + len > maxChars || cur.length >= maxSegments)) {
        chunks.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(it);
      chars += len;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  async function processQueue() {
    if (state.running || !state.active) return;
    state.running = true;
    try {
      while (state.queue.length && state.active) {
        const batch = state.queue.shift();
        if (!batch.items.length) continue;

        const texts = [...new Set(batch.items.map((i) => i.text).filter(Boolean))];
        if (!texts.length) continue;

        let res;
        try {
          res = await Promise.race([
            chrome.runtime.sendMessage({ type: 'translate', texts }),
            new Promise((_, rej) =>
              setTimeout(() => rej(new Error('worker did not answer in time')), 180000)
            )
          ]);
        } catch (e) {
          state.error = 'Background worker unreachable — reload the extension';
          report();
          break;
        }

        if (!res?.ok) {
          state.failures++;
          state.error = res?.error || 'translation failed';
          for (const item of batch.items) {
            state.retries.set(item.text, (state.retries.get(item.text) || 0) + 1);
            for (const node of item.nodes || []) state.seen.delete(node);
          }
          report();
          if (state.failures >= 3) {
            // Every request is failing: stop, or the observer keeps refilling the queue.
            state.error = (res?.error || 'translation failed') + ' — paused after 3 failed batches';
            state.queue.length = 0;
            break;
          }
          batch.tries = (batch.tries || 0) + 1;
          if (batch.tries <= 1) {
            state.queue.unshift(batch); // one retry, then move on
            await new Promise((r) => setTimeout(r, 1500));
          }
          continue;
        }

        const gotAny = (res.translations || []).some((v) => v);
        if (!gotAny) {
          state.failures++;
          state.error = res.error || 'the model returned no usable output';
          for (const item of batch.items) {
            state.inflight.delete(item.text);
            state.retries.set(item.text, (state.retries.get(item.text) || 0) + 1);
            for (const node of item.nodes || []) state.seen.delete(node);
            if (item.el) state.seen.delete(item.el);
          }
          report();
          if (state.failures >= 3) {
            state.error = (res.error || 'the model returned no usable output') + ' — paused after 3 failed batches';
            state.queue.length = 0;
            break;
          }
          continue;
        }

        state.failures = 0;
        state.error = null;
        const map = new Map();
        texts.forEach((t, i) => {
          const tr = res.translations?.[i];
          if (tr) map.set(t, tr);
        });

        // Our own DOM writes must not be mistaken for page changes.
        withObserverPaused(() => {
          for (const item of batch.items) {
            if (!state.active) break;
            state.inflight.delete(item.text);
            const tr = map.get(item.text);
            if (!tr) {
              // retry this one on a later scan, but only MAX_RETRIES times
              state.retries.set(item.text, (state.retries.get(item.text) || 0) + 1);
              for (const node of item.nodes || []) state.seen.delete(node);
              if (item.el) state.seen.delete(item.el);
              continue;
            }
            if (item.kind === 'unit') applyUnit(item, tr);
            else applyAttr(item, tr);
          }
        });
        report();
        pump();
        await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      state.running = false;
      report();
    }
  }

  function liveQueued() {
    let n = 0;
    for (const c of state.queue) n += c.items.length;
    return n;
  }

  function enqueue(units, attrs) {
    const s = state.settings;
    const items = [...units, ...attrs].filter(
      (it) => (state.retries.get(it.text) || 0) < MAX_RETRIES && !state.inflight.has(it.text)
    );
    if (!items.length) return;

    for (const it of items) {
      for (const node of it.nodes || []) state.seen.add(node);
      if (it.el) state.seen.add(it.el);
      state.inflight.add(it.text);
    }

    // Chat first, newest first; everything else in document order. Chat is
    // short, arrives continuously and is read in the present tense, so waiting
    // behind a page of prose makes it useless by the time it is translated.
    if (s.priorityChat !== false) {
      items.sort((a, b) => {
        const ac = a.chat ? 1 : 0;
        const bc = b.chat ? 1 : 0;
        if (ac !== bc) return bc - ac;
        const ap = Number.isFinite(a.pos) ? a.pos : Number.MAX_SAFE_INTEGER;
        const bp = Number.isFinite(b.pos) ? b.pos : Number.MAX_SAFE_INTEGER;
        // newest chat line is last in the DOM, so it sorts first
        return ac ? bp - ap : ap - bp;
      });
    }

    const chunks = chunkItems(items, s.maxChars, s.maxSegments);
    const chatChunks = chunks.filter((c) => c[0]?.chat);
    const pageChunks = chunks.filter((c) => !c[0]?.chat);

    // Chat jumps the queue: a line posted now should not wait behind the page.
    if (chatChunks.length) {
      state.queue.unshift(...chatChunks.map((c) => ({ items: c, tries: 0 })));
    }

    let live = liveQueued();
    for (const chunk of pageChunks) {
      if (live + chunk.length > MAX_QUEUE_ITEMS) {
        state.backlog.push(...chunk); // hold instead of dropping; pumped as space frees
      } else {
        state.queue.push({ items: chunk, tries: 0 });
        live += chunk.length;
      }
    }
    processQueue();
  }

  /** Move held-back items into the live queue as it drains. */
  function pump() {
    if (!state.active) return;
    const s = state.settings;
    let live = liveQueued();
    while (state.backlog.length && live < MAX_QUEUE_ITEMS) {
      const take = state.backlog.splice(0, s.maxSegments);
      state.queue.push({ items: take, tries: 0 });
      live += take.length;
    }
    if (state.deferredScan && state.backlog.length < MAX_QUEUE_ITEMS / 2) {
      state.deferredScan = false;
      scheduleScan(document.body);
    }
  }

  function scan(root) {
    if (!state.active) return;
    // Backpressure: while the backlog is saturated, don't walk the DOM again.
    // pump() schedules the deferred scan once there is room.
    if (state.backlog.length > MAX_QUEUE_ITEMS) {
      state.deferredScan = true;
      return;
    }
    state.skipped = { offscreen: 0, hidden: 0, cooled: 0, parked: 0, shadow: 0 };
    try {
      enqueue(collectUnits(root), collectAttrs(root));
    } catch (e) {
      // A single throw here used to kill the whole pipeline silently.
      state.error = 'scan failed: ' + (e?.message || e);
      report();
    }
  }

  function scheduleScan(root) {
    const now = Date.now();
    // Debounce, but never starve: a ticker/carousel mutating faster than the
    // debounce window would otherwise reset this timer forever and the page
    // would never translate at all.
    if (!state.firstScheduleAt) state.firstScheduleAt = now;
    clearTimeout(state.timer);
    if (now - state.firstScheduleAt > 1200) {
      state.firstScheduleAt = 0;
      scan(root);
      return;
    }
    state.timer = setTimeout(() => {
      state.firstScheduleAt = 0;
      scan(root);
    }, 450);
  }

  /* ---------------------------------------------------------------- */
  /* activation                                                       */
  /* ---------------------------------------------------------------- */

  function originAllowed(settings) {
    return !(settings.disabledSites || []).includes(location.origin);
  }

  const OBSERVE_OPTS = { childList: true, subtree: true, characterData: true };
  let paused = false;

  function pauseObserver() {
    if (state.observer && !paused) {
      state.observer.disconnect(); // disconnect() also drops queued records for our writes
      paused = true;
    }
  }

  function resumeObserver() {
    if (state.observer && paused) {
      state.observer.observe(document.body, OBSERVE_OPTS);
      paused = false;
    }
  }

  function withObserverPaused(fn) {
    pauseObserver();
    try {
      return fn();
    } finally {
      resumeObserver();
    }
  }

  /** Our own injected output — never treat as page changes. */
  function isOurNode(node) {
    if (!node) return false;
    if (node.nodeType === 1) {
      if (node.dataset?.llmt) return true;
      return !!(node.closest && node.closest('.llmt-tr'));
    }
    if (node.nodeType === 3) return !!(node.parentElement && node.parentElement.closest('.llmt-tr'));
    return false;
  }

  /** Nearest ancestor that is the anchor of a translation we injected. */
  function translatedAncestor(node) {
    let el = node.nodeType === 1 ? node : node.parentElement;
    while (el && el !== document.documentElement) {
      if (state.units.has(el)) return el;
      el = el.parentElement;
    }
    return null;
  }

  function startObserver() {
    stopObserver();
    paused = false;
    state.observer = new MutationObserver((mutations) => {
      if (!state.active) return;
      let dirty = false;
      for (const m of mutations) {
        if (m.type === 'characterData') {
          if (isOurNode(m.target)) continue;
        } else {
          if (isOurNode(m.target)) continue;
          const changed = [...m.addedNodes, ...m.removedNodes];
          if (changed.length && changed.every(isOurNode)) continue;
        }

        // The page touched a block we translated. That is either a genuine
        // change (validation text flipping from "does not match" to "matches",
        // counters, live timelines) or a framework re-rendering the original
        // text over our translation — which must not become a request loop.
        const owner =
          translatedAncestor(m.target) ||
          (m.type === 'characterData' && state.nodeOwner.has(m.target)
            ? state.nodeOwner.get(m.target)?.el || null
            : null);

        if (owner) {
          if (handleRewrite(owner) === 'changed') dirty = true;
        } else {
          dirty = true;
        }
      }
      if (dirty) scheduleScan(document.body);
    });
    state.observer.observe(document.body, OBSERVE_OPTS);
  }

  function stopObserver() {
    state.observer?.disconnect();
    state.observer = null;
  }

  // A model/target/mode change can arrive twice (explicit message + storage
  // event). Collapse them so we don't restore and re-request twice.
  let lastResetAt = 0;
  function requestReset() {
    if (Date.now() - lastResetAt < 1200) return;
    lastResetAt = Date.now();
    deactivate();
    activate();
  }

  function onScroll() {
    clearTimeout(state.scrollTimer);
    state.scrollTimer = setTimeout(() => {
      if (state.active) scheduleScan(document.body);
    }, 350);
  }

  function activate() {
    if (state.active) return;
    state.active = true;
    window.addEventListener('scroll', onScroll, { passive: true });
    state.error = null;
    state.failures = 0;
    state.retries.clear();
    state.translated = 0;
    startObserver();
    report();
    scheduleScan(document.body);
  }

  function deactivate() {
    state.active = false;
    stopObserver();
    window.removeEventListener('scroll', onScroll);
    clearTimeout(state.timer);
    clearTimeout(state.scrollTimer);
    state.queue.length = 0;
    state.backlog.length = 0;
    state.inflight.clear();
    restoreAll();
    report();
  }

  async function refreshSettings() {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'getSettings' });
      state.settings = r?.settings || r;
    } catch (e) {
      state.settings = null;
    }
    if (state.settings && state.settings.mode !== 'bilingual') state.settings.mode = 'replace';
    return state.settings;
  }

  /* ---------------------------------------------------------------- */
  /* messages                                                         */
  /* ---------------------------------------------------------------- */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    (async () => {
      switch (msg.type) {
        case 'getStats':
          sendResponse({
            ok: true,
            origin: location.origin,
            active: state.active,
            translated: state.translated,
            pending: state.queue.reduce((a, b) => a + b.items.length, 0),
            error: state.error,
            mode: state.settings?.mode
          });
          break;
        case 'setEnabled':
          await refreshSettings();
          if (msg.enabled) activate();
          else deactivate();
          sendResponse({ ok: true, active: state.active });
          break;
        case 'toggle':
          if (state.active) deactivate();
          else {
            await refreshSettings();
            activate();
          }
          sendResponse({ ok: true, active: state.active });
          break;
        case 'setMode': {
          const wasActive = state.active;
          if (wasActive) deactivate();
          await refreshSettings();
          if (wasActive) activate();
          sendResponse({ ok: true, mode: state.settings?.mode });
          break;
        }
        case 'translateNow':
          await refreshSettings();
          if (msg.reset) {
            // New model / target / endpoint: restore the page and re-render it,
            // so the switch actually takes effect instead of leaving the old
            // translations (and their parked retry state) in place.
            requestReset();
          } else if (!state.active) activate();
          else scan(document.body); // picks up anything not yet translated
          sendResponse({ ok: true });
          break;
        case 'restore':
          deactivate();
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: 'unknown message' });
      }
    })();
    return true;
  });


  /* ---------------------------------------------------------------- */
  /* outgoing chat messages                                           */
  /* ---------------------------------------------------------------- */

  /** Chat hosts where Enter-to-send is the expected behaviour. */
  const COMPOSE_SITES = [
    { host: /(^|\.)twitch\.tv$/, send: '[data-a-target="chat-send-button"]' },
    { host: /(^|\.)youtube\.com$/, send: '#submit-button button, ytd-commentbox #submit-button' },
    { host: /(^|\.)discord\.com$/, send: null }
  ];

  const compose = {
    busy: false,
    passthroughUntil: 0,
    chip: null,
    label: '',
    resolved: '' // last target the background actually used
  };

  function siteRule() {
    return COMPOSE_SITES.find((s) => s.host.test(location.hostname)) || null;
  }

  function composeAllowed(settings) {
    if (!settings?.composeEnabled) return false;
    if (settings.disabledSites?.includes(location.origin)) return false;
    return !!(siteRule() || settings.composeAllSites);
  }

  /** Focus can live inside a shadow root; document.activeElement stops at the host. */
  function deepActiveElement(root = document) {
    let active = root.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  function editableOf(el) {
    let node = el;
    while (node && node !== document.body) {
      if (node.isContentEditable) return node;
      const tag = node.tagName;
      if (tag === 'TEXTAREA') return node;
      if (tag === 'INPUT' && /^(text|search|url)$/i.test(node.type)) return node;
      node = node.parentElement;
    }
    return null;
  }

  function readEditable(el) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value || '';
    return (el.innerText || el.textContent || '').replace(/\u200b/g, '');
  }

  /**
   * Write into an editor the way a human would. Rich composers (Slate on
   * Discord, Draft.js on Twitch, ContentEditable on YouTube) keep their own
   * model: setting textContent leaves the editor believing it is empty, and the
   * send handler then posts nothing. insertText goes through beforeinput, which
   * every one of them listens to.
   */
  function setEditableText(el, text) {
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }

    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      if (document.execCommand('insertText', false, text)) return true;
    } catch (e) {
      /* fall through */
    }

    el.textContent = text;
    el.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })
    );
    return true;
  }

  /** Best guess at the language of the page the composer lives on. */
  function pageLanguageHint() {
    const lang = (document.documentElement.lang || '').toLowerCase();
    if (lang.startsWith('ja')) return 'Japanese';
    if (lang.startsWith('ko')) return 'Korean';
    if (lang.startsWith('zh')) return 'Chinese';

    const sample = (document.body?.innerText || '').slice(0, 4000);
    const counts = {
      Japanese: (sample.match(/[\u3040-\u30ff]/g) || []).length,
      Korean: (sample.match(/[\uac00-\ud7af]/g) || []).length,
      Chinese: (sample.match(/[\u4e00-\u9fff]/g) || []).length
    };
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    return best && best[1] > 0 ? best[0] : '';
  }

  async function translateOutgoing(text, settings) {
    const target = settings.composeTarget === 'auto' ? '' : settings.composeTarget;
    const res = await chrome.runtime.sendMessage({
      type: 'translateCompose',
      text,
      target: target || 'auto',
      pageHint: pageLanguageHint()
    });
    if (!res?.ok) throw new Error(res?.error || 'translation failed');
    return res;
  }

  function showToast(text, isError) {
    const existing = document.getElementById('llmt-toast');
    existing?.remove();
    const el = document.createElement('div');
    el.id = 'llmt-toast';
    el.textContent = text;
    el.style.cssText = [
      'position:fixed', 'right:20px', 'bottom:64px', 'z-index:2147483647',
      'max-width:min(420px,80vw)', 'padding:10px 14px', 'border-radius:10px',
      'font:13px/1.45 system-ui,sans-serif', 'box-shadow:0 6px 24px rgba(0,0,0,.35)',
      'background:' + (isError ? '#7f1d1d' : '#14532d'),
      'color:#fff', 'pointer-events:none', 'opacity:0', 'transition:opacity .18s ease',
      'direction:ltr', 'text-align:left'
    ].join(';');
    document.body.appendChild(el);
    requestAnimationFrame(() => (el.style.opacity = '1'));
    setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 250);
    }, isError ? 5000 : 1600);
  }

  function renderChip() {
    const allowed = composeAllowed(state.settings);
    if (!allowed) {
      compose.chip?.remove();
      compose.chip = null;
      return;
    }

    // 'auto' resolves to the page's language, and to Japanese when the page has
    // no CJK text at all (English site, Japanese audience). Show whichever one
    // the next Enter will actually use.
    const target =
      state.settings.composeTarget === 'auto'
        ? compose.resolved || pageLanguageHint() || 'Japanese'
        : state.settings.composeTarget;

    const label =
      'EN\u2192' +
      ({ Japanese: 'JA', Chinese: 'ZH', Korean: 'KO' }[target] || target) +
      (compose.busy ? ' \u22ef' : '');

    if (!compose.chip) {
      const chip = document.createElement('button');
      chip.id = 'llmt-compose-chip';
      chip.type = 'button';
      chip.addEventListener('click', async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const s = await chrome.runtime.sendMessage({ type: 'getSettings' });
        await chrome.runtime.sendMessage({
          type: 'saveSettings',
          settings: { composeEnabled: !s.settings.composeEnabled }
        });
      });
      chip.style.cssText = [
        'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
        'font:600 11px/1 system-ui,sans-serif', 'letter-spacing:.02em',
        'padding:7px 10px', 'border-radius:999px', 'cursor:pointer',
        'border:1px solid rgba(255,255,255,.18)', 'color:#fff',
        'background:rgba(17,24,39,.86)', 'backdrop-filter:blur(6px)',
        'box-shadow:0 4px 14px rgba(0,0,0,.28)', 'opacity:.55',
        'transition:opacity .15s ease', 'direction:ltr'
      ].join(';');
      chip.addEventListener('mouseenter', () => (chip.style.opacity = '1'));
      chip.addEventListener('mouseleave', () => (chip.style.opacity = '0.55'));
      document.body.appendChild(chip);
      compose.chip = chip;
    }

    if (compose.label !== label) {
      compose.chip.textContent = label;
      compose.label = label;
    }
  }

  async function runCompose(el, original, settings, rule) {
    compose.busy = true;
    renderChip();
    try {
      const res = await translateOutgoing(original, settings);
      if (res.target) compose.resolved = res.target;
      if (!res.text || res.unchanged) {
        // already in the target language — sending as typed is correct
        if (res.unchanged) {
          compose.busy = false;
          renderChip();
          return;
        }
        throw new Error('empty translation');
      }

      setEditableText(el, res.text);
      if (!settings.composeSend) {
        showToast('Translated — press Enter again to send');
        return;
      }

      // Give the editor a frame to accept the text before we ask it to send.
      await new Promise((r) => setTimeout(r, 60));
      compose.passthroughUntil = Date.now() + 1200;
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
          bubbles: true, cancelable: true
        })
      );

      // Editors that ignore untrusted keys still expose a send button.
      if (rule.send) {
        setTimeout(() => {
          const stillThere = readEditable(el).trim() === res.text.trim();
          if (!stillThere) return;
          const btn = document.querySelector(rule.send);
          if (btn) btn.click();
        }, 350);
      }
    } catch (err) {
      // Never post the untranslated message: say why and leave it in the box.
      showToast('Not sent — ' + err.message, true);
    } finally {
      compose.busy = false;
      renderChip();
    }
  }

  function onComposeKey(e) {
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (Date.now() < compose.passthroughUntil) return;
    if (!composeAllowed(state.settings)) return;

    const el = editableOf(deepActiveElement());
    if (!el) return;

    const text = readEditable(el).trim();
    if (!text) return;
    // Nothing Latin to translate, or already in the target language.
    if (!/[A-Za-z]/.test(text)) return;

    e.preventDefault();
    e.stopImmediatePropagation();

    if (compose.busy) return;
    runCompose(el, text, state.settings, siteRule() || { send: null });
  }

  function initCompose() {
    // The content script also runs in sub-frames; one chip and one listener is
    // enough, and the composers we target live in the top document.
    if (window.top !== window.self) return;
    window.addEventListener('keydown', onComposeKey, true);
    renderChip();
    setInterval(() => {
      if (state.settings) renderChip();
    }, 4000);
  }

  /* ---------------------------------------------------------------- */
  /* boot                                                             */
  /* ---------------------------------------------------------------- */

  const DEFAULT_FALLBACK = {
    enabled: true, mode: 'replace', target: 'English', visibleOnly: true, priorityChat: true,
    maxChars: 1600, maxSegments: 32, disabledSites: [],
    composeEnabled: false, composeTarget: 'auto', composeSend: true, composeAllSites: false
  };

  (async () => {
    const settings = await refreshSettings();
    if (!settings) return;

    // The composer feature is independent of page translation: it works with
    // page translation off, and on sites the translator leaves alone.
    const startCompose = () => initCompose();
    if (document.body) startCompose();
    else window.addEventListener('DOMContentLoaded', startCompose, { once: true });

    if (!settings.enabled || !originAllowed(settings)) return;
    if (document.body) activate();
    else window.addEventListener('DOMContentLoaded', activate, { once: true });
  })();

  chrome.storage.onChanged?.addListener(async (changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const next = { ...DEFAULT_FALLBACK, ...changes.settings.newValue };
    if (next.mode !== 'bilingual') next.mode = 'replace';
    const prev = state.settings;
    const prevMode = prev?.mode;
    state.settings = next;
    const allowed = next.enabled && originAllowed(next);
    const upstreamChanged =
      !!prev &&
      (prev.model !== next.model || prev.endpoint !== next.endpoint || prev.target !== next.target);
    renderChip();
    if (!allowed && state.active) deactivate();
    else if (allowed && !state.active) activate();
    else if (state.active && (prevMode !== next.mode || upstreamChanged)) {
      requestReset();
    }
  });
})();