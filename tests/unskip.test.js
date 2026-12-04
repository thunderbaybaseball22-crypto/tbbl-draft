import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as D from '../public/js/lib/draft.js';
import { etToUtc, addOpenTime } from '../public/js/lib/clock.js';

const MIN = 60000, H = 60 * MIN;
const T0 = etToUtc(2027, 6, 7, 11); // Monday 11:00 ET
const admin = { email: 'comm@example.com', isAdmin: true, teams: [] };
const own = (t) => ({ email: `${t.toLowerCase()}@example.com`, isAdmin: false, teams: [t] });

function fresh() {
  const order = ['A', 'B', 'C', 'A', 'B', 'C'];
  const picks = order.map((t, i) => ({ overall: i + 1, round: Math.floor(i / 3) + 1, slot: (i % 3) + 1, origTeam: t, ownerTeam: t }));
  const players = Array.from({ length: 8 }, (_, i) => ({ id: `p${i + 1}`, name: `Player ${i + 1}`, ownerTeam: '' }));
  return D.createState({ picks, players, clockMinutes: 60 });
}
// pick 1 is skipped, pick 2 is on the clock
function afterSkip() {
  let s = D.startDraft(fresh(), admin, T0).state;
  s = D.expireIfDue(s, T0 + H + 1000).state;
  assert.equal(s.picks[1].status, 'skipped');
  assert.equal(s.config.currentPick, 2);
  return s;
}

test('un-skip puts an earlier skipped pick back on the clock with a full clock; the current pick waits', () => {
  const s = afterSkip();
  const at = T0 + 90 * MIN;
  const r = D.unskipPick(s, admin, 1, at);
  const p = r.state.picks[1];
  assert.deepEqual([p.status, p.wasSkipped, p.skippedAt], ['open', false, null]);
  assert.equal(r.state.config.currentPick, 1);
  assert.equal(r.state.config.deadline, addOpenTime(at, H));
  assert.equal(r.state.picks[2].status, 'open');
  assert.deepEqual(r.audit.map((a) => [a.type, a.overall, a.team, a.onClock, a.previousOnClock]), [['unskip', 1, 'A', true, 2]]);
  // the owner can now make it as a normal on-the-clock pick, and the clock then moves to pick 2
  const made = D.makePick(r.state, own('A'), 1, 'p1', at + MIN).state;
  assert.equal(made.picks[1].wasSkipped, false, 'not a late pick');
  assert.equal(made.config.currentPick, 2);
});

test('while paused, the un-skipped pick gets a full paused clock', () => {
  const s = D.pause(afterSkip(), admin, T0 + 70 * MIN).state;
  const r = D.unskipPick(s, admin, 1, T0 + 80 * MIN);
  assert.equal(r.state.config.status, 'paused');
  assert.equal(r.state.config.currentPick, 1);
  assert.equal(r.state.config.remainingMs, H);
  assert.equal(r.state.config.deadline, null);
});

test('a skipped pick that comes after the pick on the clock just waits its turn (the clock is not touched)', () => {
  let s = D.startDraft(fresh(), admin, T0).state;
  s = D.expireIfDue(s, T0 + H + 1000).state;        // 1 skipped, 2 on the clock
  s = D.expireIfDue(s, s.config.deadline + 1000).state; // 2 skipped, 3 on the clock
  s = D.unskipPick(s, admin, 1, s.config.deadline - 10 * MIN).state; // 1 goes back on the clock, 3 waits
  assert.equal(s.config.currentPick, 1);
  const dl = s.config.deadline;
  const r = D.unskipPick(s, admin, 2, dl - MIN);   // 2 comes after 1: it waits
  assert.equal(r.state.picks[2].status, 'open');
  assert.equal(r.state.config.currentPick, 1);
  assert.equal(r.state.config.deadline, dl);
  assert.equal(r.audit[0].onClock, false);
});

test('only the commissioner, only a skipped pick, only while live or paused', () => {
  const s = afterSkip();
  assert.throws(() => D.unskipPick(s, own('A'), 1, T0 + 2 * H), /Only the commissioner/);
  assert.throws(() => D.unskipPick(s, admin, 2, T0 + 2 * H), /not skipped/);
  assert.throws(() => D.unskipPick(D.startDraft(fresh(), admin, T0).state, admin, 1, T0), /not skipped/);
  assert.throws(() => D.unskipPick(fresh(), admin, 1, T0), /live or paused/);
  const before = JSON.stringify(s);
  D.unskipPick(s, admin, 1, T0 + 2 * H);
  assert.equal(JSON.stringify(s), before, 'input state is not changed');
});

test('the Commissioner tab has the Un-skip control in section 5b', () => {
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.ok(ui.includes('<select id="us-pick">') && ui.includes('data-act="unskippick"'));
  assert.ok(ui.includes('S.commit((s, now, a) => D.unskipPick(s, a, n, now))'));
});
