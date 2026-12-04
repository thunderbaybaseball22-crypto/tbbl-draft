import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planRun, nextState, SLOW_MS, GROUP_MS } from '../tools/ticker-plan.mjs';

const T = 1_800_000_000_000, MIN = 60000;
const ALL = { groupEmails: true, clockEmails: true, listWarnings: true };

test('first run (or GitHub Actions, which keeps no state): everything runs', () => {
  const p = planRun(null, { now: T, sig: 'live:5' });
  assert.equal(p.slow, true);
  assert.deepEqual(p.due(ALL), { group: true, clock: true, list: true, password: true, invites: true });
  assert.deepEqual(p.due({}), { group: false, clock: false, list: false, password: true, invites: true }, 'switches OFF: those steps never run');
});

// one quiet minute after a normal run on pick 5
const after = (extra = {}) => nextState(null, { now: T, sig: 'live:5', slow: true, switches: {}, r: { group: 'idle', clock: 'sent', list: 'done', pw: false, inv: false, ...extra } });

test('a quiet minute on the same pick: only the clock step (in runTicker) runs, none of these', () => {
  const p = planRun(after(), { now: T + MIN, sig: 'live:5' });
  assert.equal(p.slow, false);
  assert.deepEqual(p.due(ALL), { group: false, clock: false, list: false, password: false, invites: false });
});

test('the pick on the clock changes: the three email steps run', () => {
  assert.deepEqual(planRun(after(), { now: T + MIN, sig: 'live:6' }).due(ALL), { group: true, clock: true, list: true, password: false, invites: false });
  // pausing or resuming also counts as a change
  assert.equal(planRun(after(), { now: T + MIN, sig: 'paused:5' }).due(ALL).clock, true);
});

test('every 5 minutes: switches re-read, passwords and invites looked at, group mail checked (late picks do not move the clock)', () => {
  const p = planRun(after(), { now: T + SLOW_MS, sig: 'live:5' });
  assert.equal(p.slow, true);
  const d = p.due(ALL);
  assert.equal(d.password, true); assert.equal(d.invites, true); assert.equal(d.group, true);
  assert.equal(planRun(after(), { now: T + GROUP_MS - 1, sig: 'live:5' }).due(ALL).group, false);
});

test('a step that was not finished is tried again the next minute', () => {
  const m = { now: T + MIN, sig: 'live:5' };
  assert.equal(planRun(after({ clock: 'retry' }), m).due(ALL).clock, true);
  assert.equal(planRun(after({ clock: 'busy' }), m).due(ALL).clock, true);
  assert.equal(planRun(after({ list: 'moved' }), m).due(ALL).list, true);
  assert.equal(planRun(after({ group: 'sent' }), m).due(ALL).group, true, 'more batches may be waiting');
  assert.equal(planRun(after({ group: 'retry' }), m).due(ALL).group, true);
  assert.equal(planRun(after({ pw: true }), m).due(ALL).password, true);
  assert.equal(planRun(after({ inv: true }), m).due(ALL).invites, true);
});

test('a PC clock that jumped backwards counts as due', () => {
  assert.equal(planRun(after(), { now: T - MIN, sig: 'live:5' }).slow, true);
});

test('saved state: switches only replaced on the 5-minute run; steps not run keep their last result', () => {
  const s1 = nextState(null, { now: T, sig: 'live:5', slow: true, switches: { group: { groupEmails: true } }, r: { group: 'idle' } });
  const s2 = nextState(s1, { now: T + MIN, sig: 'live:5', slow: false, switches: { other: 1 }, r: {} });
  assert.deepEqual(s2.switches, { group: { groupEmails: true } });
  assert.equal(s2.slowAt, T);
  assert.equal(s2.groupStatus, 'idle');
});

test('the ticker uses the planner, shares one draft read, and keeps its state outside the project', () => {
  const tk = readFileSync(new URL('../tools/ticker.mjs', import.meta.url), 'utf8');
  assert.match(tk, /join\(homedir\(\), '\.tbbl', 'ticker-state\.json'\)/);
  assert.ok(tk.includes('planRun(st, { now, sig })') && tk.includes('saveState(nextState('));
  assert.equal((tk.match(/db\.doc\('config\/(clockEmail|listWarn)'\)\.get\(\)/g) || []).length, 0, 'switches are read only in the 5-minute batch');
  const rn = readFileSync(new URL('../public/js/lib/runner.js', import.meta.url), 'utf8');
  assert.match(rn, /nowFn\(\) - light\.tickAt >= 4 \* 60000/);
});

test('the browser keeps a local copy of the data (refreshes only read what changed)', () => {
  const fb = readFileSync(new URL('../public/js/firebase.js', import.meta.url), 'utf8');
  assert.match(fb, /initializeFirestore\(app, \{ localCache: persistentLocalCache\(\{ tabManager: persistentMultipleTabManager\(\) \}\) \}\)/);
  assert.match(fb, /catch \{ db = initializeFirestore\(app, \{ localCache: memoryLocalCache\(\) \}\); \}/);
});
