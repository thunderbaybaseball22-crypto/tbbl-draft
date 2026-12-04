import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { retryDelayMs, makeBackoff, MAX_MS } from '../public/js/lib/backoff.js';

test('a failing clock step is retried quickly at first, then more slowly, at most every 5 minutes', () => {
  assert.equal(retryDelayMs(0), 0);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(retryDelayMs), [2000, 5000, 15000, 30000, 60000, 120000]);
  assert.equal(retryDelayMs(7), MAX_MS);
  assert.equal(retryDelayMs(500), MAX_MS);
  // a page stuck for an hour now tries about 25 times instead of about 3,600
  let t = 0, tries = 0; const b = makeBackoff();
  for (let now = 0; now < 3600000; now += 1000) if (b.ready('skip:5', now)) { tries++; b.failed('skip:5', now); t = now; }
  assert.ok(tries < 30, `tries in an hour: ${tries}`);
});

test('a new step or a success starts the count again', () => {
  const b = makeBackoff();
  b.ready('skip:5', 0); b.failed('skip:5', 0); b.failed('skip:5', 2000);
  assert.equal(b.ready('skip:5', 3000), false);
  assert.equal(b.ready('autopick:6', 3000), true, 'the next pick is tried at once');
  b.failed('autopick:6', 3000);
  assert.equal(b.state().failures, 1);
  b.succeeded();
  assert.equal(b.ready('autopick:6', 3001), true);
});

test('the page uses the backoff for its clock step', () => {
  const st = readFileSync(new URL('../public/js/store.js', import.meta.url), 'utf8');
  const fn = st.slice(st.indexOf('export async function autoAdvance'), st.indexOf('// ---------- bulk writes'));
  assert.match(fn, /if \(!clockBackoff\.ready\(key, now\)\) return;/);
  assert.match(fn, /clockBackoff\.succeeded\(\);/);
  assert.match(fn, /catch \{ clockBackoff\.failed\(key, serverNow\(\)\);/);
});

test('owners\' pages do not load the audit log (only the commissioner screens show it)', () => {
  const st = readFileSync(new URL('../public/js/store.js', import.meta.url), 'utf8');
  const audit = st.indexOf("sub(query(collection(db, 'audit')");
  const admin = st.indexOf('if (store.isAdmin) {');
  assert.ok(audit > 0 && admin > 0 && audit > admin, 'audit listener is inside the commissioner-only block');
  assert.equal(st.split("sub(query(collection(db, 'audit')").length - 1, 1);
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  // every use of r.audit in ui.js is on a commissioner screen (Owners table, Audit log section)
  const uses = [...ui.matchAll(/r\.audit\b/g)];
  assert.ok(uses.length > 0);
  for (const m of uses) {
    const fns = [...ui.slice(0, m.index).matchAll(/\nfunction (\w+)/g)];
    const inside = fns.length ? fns[fns.length - 1][1] : '';
    assert.ok(['ownersHtml', 'fillAdmin'].includes(inside), `r.audit used in ${inside}, which owners also see`);
  }
});
