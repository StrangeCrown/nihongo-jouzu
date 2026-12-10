/* Shared test configuration for the dev harnesses.
 *
 * These defaults deliberately mirror the extension's own defaults (localhost
 * 8888). Never edit them to point at a different machine or port: a harness
 * that defaults somewhere else than the extension does is how test runs start
 * driving a second local engine by accident, and swapping models in and out of
 * that engine costs a full unload/reload each time.
 *
 * Override per run instead of editing this file:
 *   LLMT_ENDPOINT=http://127.0.0.1:11434/v1 npm run test:pipeline
 *   LLMT_MODEL=<model-id>             npm run test:pipeline
 *   LLMT_MODEL=                       # empty = auto-pick from /v1/models
 *   LLMT_BROWSER=<chrome/edge path>   # default: first browser found on this OS
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_ENDPOINT = 'http://127.0.0.1:8888/v1';

const endpoint = process.env.LLMT_ENDPOINT || DEFAULT_ENDPOINT;
const model = process.env.LLMT_MODEL || ''; // '' = resolve from /v1/models

/**
 * Chromium binary for the headless harnesses. Order: explicit env var, then the
 * usual install locations, then PATH lookup via the browser's own name.
 */
function resolveBrowser() {
  if (process.env.LLMT_BROWSER) return process.env.LLMT_BROWSER;

  const candidates =
    process.platform === 'win32'
      ? [
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
          'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium'
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'chrome';
}

/**
 * Split argv into (browser exe, remaining args). A browser path can be omitted
 * entirely; a first arg that looks like a binary is taken as the browser.
 */
function browserArgs(argv) {
  const looksLikeBrowser = (s) => {
    if (!s) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return false; // that's a URL, not a binary
    if (/\.(exe|app)$/i.test(s)) return true;
    if (/^(chrome|chromium|msedge|edge|google-chrome)$/i.test(s)) return true;
    return /^([a-z]:[\\/]|\/)/i.test(s) && /(chrome|edge|chromium|browser)/i.test(s);
  };
  // flat: [exe, ...remainingArgs] so callers can destructure directly
  if (argv.length && looksLikeBrowser(argv[0])) return [argv[0], ...argv.slice(1)];
  return [resolveBrowser(), ...argv];
}

module.exports = { DEFAULT_ENDPOINT, endpoint, model, resolveBrowser, browserArgs };
