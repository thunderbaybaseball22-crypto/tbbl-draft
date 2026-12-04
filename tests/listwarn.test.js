import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { emptyListWarnings, composeListWarning, processListWarn, LEASE_MS, MAX_ATTEMPTS } from '../tools/listwarn.mjs';
import { composeClockEmail, processClockMail } from '../tools/clockmail.mjs';
import { planRestart } from '../public/js/lib/restart.js';
import { derivePlayers } from '../public/js/lib/persist.js';
import { etToUtc } from '../public/js/lib/clock.js';

const NOON = etToUtc(2027, 6, 7, 12);
const SITE = 'https://tbbl-draft-test.web.app';
const TEAMS = ['A', 'B', 'C', 'D', 'E', 'F'];

// picks 1..6 owned A..F; pick 1 made; pick 2 on the clock
function full({ current = 2, queues = [], made = [1] } = {}) {
  const picks = {};
  TEAMS.forEach((t, i) => { const n = i + 1; picks[n] = { overall: n, round: 1, slot: n, origTeam: t, ownerTeam: t, status: made.includes(n) ? 'made' : 'open', playerId: made.includes(n) ? 'p1' : null }; });
  const basePlayers = ['p1', 'p2', 'p3', 'p4'].map((id) => ({ id, name: id, ownerTeam: '' }));
  return { config: { status: 'live', currentPick: current, deadline: NOON + 3600000 }, picks, basePlayers, removed: {}, queues };
}
const q = (team, items, autoDraft = true) => ({ email: `${team.toLowerCase()}@example.com`, teams: [team], autoDraft, items });
const stateOf = (f) => ({ config: f.config, picks: f.picks, players: derivePlayers(f.basePlayers, f.picks, f.removed) });

test('who is warned: Auto-draft ON, nothing usable, pick on the clock or within the next 3', () => {
  const f = full({ queues: [
    q('B', []),            // on the clock (ahead 0), empty
    q('C', ['p1']),        // 1 away, its only player already drafted
    q('D', ['p2']),        // 2 away, has a usable player: no warning
    q('E', [], false),     // 3 away, empty but Auto-draft OFF: no warning
    q('F', ['p9']),        // 4 away, unknown player: beyond the window
  ] });
  const w = emptyListWarnings(stateOf(f), f.queues);
  assert.deepEqual(w.map((x) => [x.team, x.ahead]), [['B', 0], ['C', 1]]);
});

test('the early warning email names the pick and how far away it is; the final notice says Auto-draft could not pick', () => {
  const f = full();
  const st = stateOf(f);
  const early = composeListWarning({ owner: { manager: 'Cal' }, items: [{ pick: f.picks[5], ahead: 3 }], siteUrl: SITE + '/' });
  assert.match(early.subject, /your Auto-draft list is empty \(pick #5 is 3 away\)/);
  assert.match(early.text, /^Hi Cal,/);
  assert.match(early.text, /Pick #5 \(1\.5\) for E is 3 picks away from the clock\./);
  assert.match(early.text, /Queue tab/);
  assert.match(early.text, /Draft site: https:\/\/tbbl-draft-test\.web\.app\n/);
  const fin = composeListWarning({ owner: null, items: [{ pick: f.picks[2], ahead: 0 }], siteUrl: SITE, deadline: NOON + 3600000 });
  assert.match(fin.subject, /on the clock and Auto-draft could not pick \(pick #2\)/);
  assert.match(fin.text, /Make your pick yourself before the deadline: Mon, Jun 7, 1:00 PM ET\./);
  assert.ok(st);
});

function fakeIo({ on = true, clockOn = false, f = full(), owners = {}, sendFails = [] } = {}) {
  const st = { state: null, sent: [] };
  let call = 0;
  const io = {
    async getSwitch() { return { listWarnings: on }; },
    async getClockSwitch() { return { clockEmails: clockOn }; },
    async getConfig() { return st.cfg || f.config; },
    async loadFull() { return { ...f, config: st.cfg || f.config }; },
    async getOwner(e) { return owners[e] || null; },
    async txState(fn) { const out = fn(st.state ? structuredClone(st.state) : null); if (out.write) st.state = JSON.parse(JSON.stringify(out.write)); return out.result; },
    async send(m) { const x = sendFails[call++]; if (x) throw x; st.sent.push(m); },
  };
  return { io, st, f };
}
const run = (io, t = NOON) => processListWarn(io, { siteUrl: SITE, now: () => t, token: (() => { let n = 0; return () => `t${++n}`; })() });

test('OFF (default): nothing is checked or sent', async () => {
  const { io, st } = fakeIo({ on: false, f: full({ queues: [q('C', [])] }) });
  assert.equal((await run(io)).status, 'off');
  assert.equal(st.sent.length, 0);
});

test('one check per pick on the clock: warned once, nothing repeated while the same pick is on the clock', async () => {
  const { io, st } = fakeIo({ f: full({ queues: [q('E', [])] }) }); // E's pick is 3 away
  assert.deepEqual(await run(io), { status: 'sent', sent: 1 });
  assert.equal(st.sent[0].to, 'e@example.com');
  assert.match(st.sent[0].subject, /3 away/);
  assert.equal((await run(io, NOON + 60000)).status, 'done');
  assert.equal(st.sent.length, 1);
  // the clock moves on: E is now 2 away, but was already warned for that pick
  st.cfg = { status: 'live', currentPick: 3, deadline: NOON + 2 * 3600000 };
  assert.equal((await run(io, NOON + 120000)).status, 'done');
  assert.equal(st.sent.length, 1);
});

test('final notice: sent on its own only when the on-the-clock emails are OFF', async () => {
  const off = fakeIo({ f: full({ queues: [q('B', [])] }) });
  await run(off.io);
  assert.equal(off.st.sent.length, 1);
  assert.match(off.st.sent[0].subject, /Auto-draft could not pick/);
  const on = fakeIo({ clockOn: true, f: full({ queues: [q('B', [])] }) });
  await run(on.io);
  assert.equal(on.st.sent.length, 0, 'the on-the-clock email carries it instead');
});

test('an owner with two picks in the window gets one email listing both', async () => {
  const f = full({ queues: [{ email: 'x@example.com', teams: ['C', 'E'], autoDraft: true, items: [] }] });
  const { io, st } = fakeIo({ f });
  await run(io);
  assert.equal(st.sent.length, 1);
  assert.match(st.sent[0].text, /#3 .* is 1 pick away[\s\S]*#5 .* is 3 picks away/);
  assert.equal(st.state.warned.length, 2);
});

test('two runners at once: only one sends; a mail error is retried, then given up after 5 tries', async () => {
  const a = fakeIo({ f: full({ queues: [q('E', [])] }) });
  a.st.state = { warned: [], lease: { token: 'other', until: NOON + LEASE_MS, pick: 2 } };
  assert.equal((await run(a.io)).status, 'busy');
  assert.equal(a.st.sent.length, 0);
  const err = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  const b = fakeIo({ f: full({ queues: [q('E', [])] }), sendFails: Array(MAX_ATTEMPTS).fill(err) });
  let r;
  for (let i = 0; i < MAX_ATTEMPTS; i++) r = await run(b.io, NOON + i * 60000);
  assert.equal(r.status, 'failed');
  assert.equal(b.st.state.lastPick, 2);
  assert.equal(b.st.state.lastError, 'ETIMEDOUT');
});

test('the on-the-clock email includes the warning when the clock step found the list exhausted', async () => {
  const pick = { overall: 2, round: 1, slot: 2, origTeam: 'B', ownerTeam: 'B', status: 'open' };
  assert.match(composeClockEmail({ pick, owner: null, config: { deadline: NOON + 3600000 }, siteUrl: SITE, now: NOON, listEmpty: true }).text, /AUTO-DRAFT COULD NOT PICK/);
  assert.doesNotMatch(composeClockEmail({ pick, owner: null, config: { deadline: NOON + 3600000 }, siteUrl: SITE, now: NOON }).text, /AUTO-DRAFT/);
  const sent = [];
  let state = null;
  const io = {
    async getSwitch() { return { clockEmails: true }; }, async getConfig() { return { status: 'live', currentPick: 2, deadline: NOON + 3600000 }; },
    async getPick() { return pick; }, async ownersOf() { return [{ email: 'b@example.com', teams: ['B'] }]; },
    async noticeFor() { return { type: 'exhausted', overall: 2 }; },
    async txState(fn) { const o = fn(state); if (o.write) state = o.write; return o.result; }, async send(m) { sent.push(m); },
  };
  await processClockMail(io, { siteUrl: SITE, now: () => NOON });
  assert.match(sent[0].text, /AUTO-DRAFT COULD NOT PICK/);
});

test('Restart clears the record; switch and state are commissioner-only; ticker and screen wiring', () => {
  assert.ok(planRestart({ config: {}, picks: {}, by: 'c@example.com', now: 1 }).header.some((o) => o.op === 'delete' && o.path === 'listWarn/state'));
  const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
  const sw = rules.slice(rules.indexOf('match /config/listWarn'), rules.indexOf('match /listWarn/{id}'));
  assert.match(sw, /allow read: if isAdmin\(\);/);
  assert.match(sw, /hasOnly\(\['listWarnings', 'by', 'at'\]\)/);
  const lw = rules.slice(rules.indexOf('match /listWarn/{id}'), rules.indexOf('match /logins/'));
  assert.match(lw, /allow write: if false;/);
  const tk = readFileSync(new URL('../tools/ticker.mjs', import.meta.url), 'utf8');
  assert.ok(tk.indexOf('r.list = await listWarnStep(') > tk.indexOf('r.clock = await clockMailStep('), 'runs after the on-the-clock emails');
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.ok(ui.includes('id="adm-listwarn"') && ui.includes("t.id === 'listwarn'") && ui.includes('S.setListWarnings(on)'));
});
