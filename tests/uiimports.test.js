import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ui.js cannot run under node (it loads Firebase from the web), so a missing import only fails in the browser,
// and only on the screen that uses it. This checks that every helper ui.js calls from lib/ is imported.
const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
const imported = new Set();
for (const m of ui.matchAll(/^import \{([^}]+)\} from/gm)) for (const n of m[1].split(',')) imported.add(n.trim().split(/\s+as\s+/).pop());

test('every lib helper used by ui.js is imported (6b broke when normName was not)', async () => {
  const libs = ['writein', 'queue', 'csv', 'password-check', 'restart', 'pickno', 'owners', 'presence', 'clock'];
  const missing = [];
  for (const lib of libs) {
    const mod = await import(`../public/js/lib/${lib}.js`);
    for (const name of Object.keys(mod)) {
      const used = new RegExp(`(?<![.\\w$])${name}\\s*\\(`).test(ui) || new RegExp(`(?<![.\\w$'"])${name}(?![\\w$'"])`).test(ui.replace(/^import .*$/gm, ''));
      const definedHere = new RegExp(`(function|const|let)\\s+${name}\\b`).test(ui);
      if (used && !definedHere && !imported.has(name)) missing.push(`${name} (lib/${lib}.js)`);
    }
  }
  assert.deepEqual(missing, []);
});
