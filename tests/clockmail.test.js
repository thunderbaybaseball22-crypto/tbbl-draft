import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { processClockMail, composeClockEmail, LEASE_MS, MAX_ATTEMPTS } from '../tools/clockmail.mjs';
import { planRestart } from '../public/js/lib/restart.js';
import { etToUtc } from '../public/js/lib/clock.js';

const NOON = etToUtc(2027, 6, 7, 12);          // inside the 11 AM - 11 PM ET window
const NIGHT = etToUtc(2027, 6, 7, 23, 30);     // outside it
const SITE = 'https://tbbl-draft-test.web.app';
const OWNER = { email: 'jeff@example.com', teams: ['RAV'], teamNames: { RAV: 'Rock River Ravens' }, manager: 'Jeff' };

function fake({ on = true, config, picks, owners = [OWNER], sendFails = [], configAfter } = {}) {
  const st = { state: null, sent: [], configReads: 0 };
  let call = 0;
  const cfg = config || { status: 'live', currentPick: 14, deadline: NOON + 3600000, clockMinutes: 60 };
  const io = {
    async getSwitch() { return on === null ? null : { clockEmails: on }; },
    async getConfig() { st.configReads++; return st.configReads > 1 && configAfter ? configAfter : cfg; },
    async getPick(n) { return (picks || { 14: { overall: 14, round: 2, slot: 2, origTeam: 'COL', ownerTeam: 'RAV', status: 'open' } })[n] || null; },
    async ownersOf(team) { return owners.filter((o) => o.teams.includes(team)); },
    async txState(fn) { const out = fn(st.state ? structuredClone(st.state) : null); if (out.write) st.state = JSON.parse(JSON.stringify(out.write)); return out.result; },
    async send(m) { const f = sendFails[call++]; if (f) throw f; st.sent.push(m); },
  };
  return { io, st };
}
const run = (io, t = NOON) => processClockMail(io, { siteUrl: SITE, now: () => t, token: (() => { let n = 0; return () => `t${++n}`; })() });

test('the email: pick, team, deadline, site link', () => {
  const m = composeClockEmail({ pick: { overall: 14, round: 2, slot: 2, origTeam: 'COL', ownerTeam: 'RAV' }, owner: OWNER, config: { deadline: NOON + 3600000 }, siteUrl: SITE + '/', now: NOON });
  assert.match(m.subject, /^TBBL Draft: you're on the clock, pick #14 \(2\.2\) for RAV$/);
  assert.match(m.text, /^Hi Jeff,/);
  assert.match(m.text, /Your pick is up: #14 \(2\.2\) for RAV \(Rock River Ravens\), via COL\./);
  assert.match(m.text, /Deadline: Mon, Jun 7, 1:00 PM ET/);
  assert.match(m.text, /Make your pick: https:\/\/tbbl-draft-test\.web\.app\n/);
  assert.doesNotMatch(m.text, /paused right now/);
  assert.doesNotMatch(m.text, /\n\n\n/);
});

test('at night the email says the countdown is paused, and whether they can pick now', () => {
  const base = { pick: { overall: 1, round: 1, slot: 1, origTeam: 'RAV', ownerTeam: 'RAV' }, owner: OWNER, siteUrl: SITE, now: NIGHT };
  assert.match(composeClockEmail({ ...base, config: { deadline: NIGHT + 13 * 3600000 } }).text, /paused right now, but you can make the pick now/);
  assert.match(composeClockEmail({ ...base, config: { deadline: NIGHT + 13 * 3600000, allowPickWhenClockPaused: false } }).text, /once it opens at 11:00 AM ET/);
});

test('switch OFF (or never set), draft not live, or nothing on the clock: nothing is sent', async () => {
  for (const f of [fake({ on: false }), fake({ on: null }), fake({ config: { status: 'paused', currentPick: 14 } }), fake({ config: { status: 'live', currentPick: null } }),
    fake({ picks: { 14: { overall: 14, ownerTeam: 'RAV', status: 'made' } } })]) {
    await run(f.io);
    assert.equal(f.st.sent.length, 0);
  }
});

test('the owner of the pick on the clock is emailed once; later runs send nothing more', async () => {
  const { io, st } = fake();
  assert.deepEqual(await run(io), { status: 'sent', sent: 1, overall: 14 });
  assert.equal(st.sent[0].to, 'jeff@example.com');
  assert.deepEqual(st.state.sent, [14]);
  assert.equal(st.state.pending, null);
  assert.equal((await run(io, NOON + 60000)).status, 'done');
  assert.equal(st.sent.length, 1);
});

test('two runners at once: the second sees the claim and does not send', async () => {
  const { io, st } = fake();
  st.state = { sent: [], pending: { overall: 14, token: 'other', until: NOON + LEASE_MS, attempts: 0 } };
  assert.equal((await run(io)).status, 'busy');
  assert.equal(st.sent.length, 0);
  assert.equal((await run(io, NOON + LEASE_MS + 1)).status, 'sent', 'a dead runner\'s claim runs out');
});

test('a pick filled while we were looking (auto-draft, quick pick) is not emailed', async () => {
  const { io, st } = fake({ configAfter: { status: 'live', currentPick: 15, deadline: NOON + 3600000 } });
  assert.equal((await run(io)).status, 'moved');
  assert.equal(st.sent.length, 0);
  assert.equal(st.state.pending, null);
  assert.deepEqual(st.state.sent, []);
});

test('a team with no owner email is recorded and not retried', async () => {
  const { io, st } = fake({ owners: [] });
  assert.equal((await run(io)).status, 'no-owner');
  assert.deepEqual(st.state.sent, [14]);
  assert.match(st.state.last.note, /no owner email/);
});

test('a mail error is retried next run; after 5 tries it gives up and records the problem', async () => {
  const err = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  const { io, st } = fake({ sendFails: Array(MAX_ATTEMPTS).fill(err) });
  let r;
  for (let i = 0; i < MAX_ATTEMPTS; i++) r = await run(io, NOON + i * 60000);
  assert.equal(r.status, 'failed');
  assert.equal(st.sent.length, 0);
  assert.deepEqual(st.state.sent, [14]);
  assert.equal(st.state.lastError, 'ETIMEDOUT');
});

test('a new pick on the clock is emailed even if an older pick\'s claim was left behind', async () => {
  const { io, st } = fake();
  st.state = { sent: [13], pending: { overall: 13, token: 'old', until: NOON + LEASE_MS, attempts: 2 } };
  assert.equal((await run(io)).status, 'sent');
  assert.deepEqual(st.state.sent, [13, 14]);
});

test('Restart clears the sent list so a restarted draft emails again; rules: switch and state are commissioner-only', () => {
  const plan = planRestart({ config: {}, picks: {}, by: 'c@example.com', now: 1 });
  assert.ok(plan.header.some((o) => o.op === 'delete' && o.path === 'clockMail/state'));
  const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
  const sw = rules.slice(rules.indexOf('match /config/clockEmail'), rules.indexOf('match /clockMail/{id}'));
  assert.match(sw, /allow read: if isAdmin\(\);/);
  assert.match(sw, /hasOnly\(\['clockEmails', 'by', 'at'\]\)/);
  const cm = rules.slice(rules.indexOf('match /clockMail/{id}'), rules.indexOf('match /logins/'));
  assert.match(cm, /allow write: if false;/);
  assert.match(cm, /allow delete: if isAdmin\(\) && !locked\(\);/);
});

test('the ticker runs the step after the clock step, and the Commissioner tab has the switch', () => {
  const tk = readFileSync(new URL('../tools/ticker.mjs', import.meta.url), 'utf8');
  assert.ok(tk.indexOf('try { await sideSteps(); }') > tk.indexOf('runTicker(io)'), 'email steps run after the clock step');
  assert.ok(tk.includes('r.clock = await clockMailStep('));
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.ok(ui.includes('id="adm-clockmail"') && ui.includes("t.id === 'clockmail'") && ui.includes('S.setClockEmails(on)'));
});
