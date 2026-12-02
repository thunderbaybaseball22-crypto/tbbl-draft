import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sheetTemplate, readSheet, composeTempEmail, runTempPasswords, realSignIn } from '../tools/temp-passwords.mjs';

const OWNERS = [
  { email: 'jeff@example.com', teams: ['SCA'], teamNames: { SCA: 'San Carlos Aces' }, manager: 'Jeff Thomas' },
  { email: 'rob@example.com', teams: ['JER', 'GOT'], manager: 'Rob' },
  { email: 'casey@example.com', teams: ['COL'], manager: 'Casey' },
];
const SITE = 'https://tbbl-draft-test.web.app';

function fakeIo({ users = {}, mustChange = [], sendFails = [] } = {}) {
  const st = { users: structuredClone(users), must: new Set(mustChange), sent: [], pw: {} };
  let n = 0, call = 0;
  const io = {
    async getUser(e) { return st.users[e] ? { ...st.users[e] } : null; },
    async createUser(e, p) { st.users[e] = { uid: 'u' + ++n, signedIn: false }; st.pw[e] = p; return { uid: st.users[e].uid }; },
    async setPassword(uid, p) { const e = Object.keys(st.users).find((k) => st.users[k].uid === uid); st.pw[e] = p; },
    async markMustChange(e) { st.must.add(e); },
    async hasMustChange(e) { return st.must.has(e); },
    async clearMustChange(e) { st.must.delete(e); },
    async send(m) { const f = sendFails[call++]; if (f) throw f; st.sent.push(m); },
  };
  return { io, st };
}
const sheet = (rows) => 'Team,Manager,Email,Password\r\n' + rows.map((r) => r.join(',')).join('\r\n') + '\r\n';

test('the blank sheet lists every owner by team, with an empty Password column', () => {
  const t = sheetTemplate(OWNERS);
  assert.equal(t.split('\r\n')[0], 'Team,Manager,Email,Password');
  assert.deepEqual(t.trim().split('\r\n').slice(1), ['COL,Casey,casey@example.com,', 'JER GOT,Rob,rob@example.com,', 'SCA,Jeff Thomas,jeff@example.com,']);
  assert.deepEqual(readSheet(t, OWNERS).blank.length, 3); // a blank sheet sends nothing
});

test('reading the sheet: good rows, blank passwords skipped, mistakes reported (never the password)', () => {
  const r = readSheet(sheet([
    ['SCA', 'Jeff', 'Jeff@Example.com', 'Cobra-Maple-48'],
    ['COL', 'Casey', 'casey@example.com', ''],
    ['JER GOT', 'Rob', 'rob@example.com', 'short'],
    ['ZZZ', 'X', 'nobody@example.com', 'Fine-Pass-123'],
    ['SCA', 'Jeff', 'jeff@example.com', 'Again-Pass-99'],
  ]), OWNERS);
  assert.deepEqual(r.rows.map((x) => [x.email, x.teams]), [['jeff@example.com', ['SCA']]]);
  assert.deepEqual(r.blank, ['casey@example.com']);
  assert.equal(r.errors.length, 3);
  assert.match(r.errors.join('|'), /Line 4 \(JER GOT\): password not accepted: Too short/);
  assert.match(r.errors.join('|'), /nobody@example.com is not an owner/);
  assert.match(r.errors.join('|'), /on the sheet twice/);
  assert.ok(!r.errors.join('|').includes('short'.toUpperCase()) && !r.errors.join('|').includes('Again-Pass-99'));
  assert.match(readSheet('Team,Email\r\nSCA,jeff@example.com\r\n', OWNERS).errors[0], /needs an Email column and a Password column/);
});

test('the email gives the site, the sign-in email and the temporary password, and says it must be changed', () => {
  const m = composeTempEmail({ email: 'jeff@example.com', password: 'Cobra-Maple-48', owner: OWNERS[0], siteUrl: SITE + '/' });
  assert.match(m.subject, /your login and temporary password/);
  assert.match(m.text, /^Hi Jeff Thomas,/);
  assert.match(m.text, /SCA \(San Carlos Aces\)/);
  assert.match(m.text, /Site: +https:\/\/tbbl-draft-test\.web\.app\n/);
  assert.match(m.text, /Sign-in email: +jeff@example\.com/);
  assert.match(m.text, /Temporary password: Cobra-Maple-48/);
  assert.match(m.text, /choose your own new password/);
});

const rows = () => readSheet(sheet([
  ['SCA', 'Jeff', 'jeff@example.com', 'Cobra-Maple-48'],
  ['JER GOT', 'Rob', 'rob@example.com', 'Tiger-Lake-77'],
  ['COL', 'Casey', 'casey@example.com', 'Pine-River-31'],
]), OWNERS).rows;

test('a "sign-in" at the moment the login was created (old Create owner logins button) does not count', () => {
  const made = 'Thu, 12 Nov 2026 17:08:44 GMT';
  assert.equal(realSignIn({ creationTime: made, lastSignInTime: made }), false);
  assert.equal(realSignIn({ creationTime: made, lastSignInTime: 'Thu, 12 Nov 2026 17:09:30 GMT' }), false);
  assert.equal(realSignIn({ creationTime: made, lastSignInTime: 'Tue, 01 Dec 2026 02:41:00 GMT' }), true);
  assert.equal(realSignIn({ creationTime: made, lastSignInTime: null }), false);
  assert.equal(realSignIn({}), false);
});

test('check mode changes nothing and shows who would be emailed; owners who signed in are skipped', async () => {
  const { io, st } = fakeIo({ users: { 'jeff@example.com': { uid: 'a', signedIn: true }, 'rob@example.com': { uid: 'b', signedIn: false } } });
  const { results } = await runTempPasswords(io, rows(), { send: false });
  assert.deepEqual(results.map((r) => r.outcome), ['skipped: already signed in', 'would send', 'would send']);
  assert.deepEqual([st.sent.length, st.must.size, Object.keys(st.pw).length], [0, 0, 0]);
});

test('send: password set (login created if missing), marked must-change, emailed; signed-in owners untouched', async () => {
  const { io, st } = fakeIo({ users: { 'jeff@example.com': { uid: 'a', signedIn: true }, 'rob@example.com': { uid: 'b', signedIn: false } } });
  const { results } = await runTempPasswords(io, rows(), { send: true, siteUrl: SITE });
  assert.deepEqual(results.map((r) => r.outcome), ['skipped: already signed in', 'sent', 'sent']);
  assert.deepEqual(st.pw, { 'rob@example.com': 'Tiger-Lake-77', 'casey@example.com': 'Pine-River-31' });
  assert.deepEqual([...st.must].sort(), ['casey@example.com', 'rob@example.com']);
  assert.deepEqual(st.sent.map((m) => m.to), ['rob@example.com', 'casey@example.com']);
  assert.ok(st.sent[0].text.includes('Tiger-Lake-77') && !st.sent[0].text.includes('Pine-River-31'), 'each owner gets only their own password');
});

test('running it again does not email twice (unless resend); a failed email is retried next time', async () => {
  const err = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  const { io, st } = fakeIo({ sendFails: [null, err] });
  let { results } = await runTempPasswords(io, rows(), { send: true });
  assert.deepEqual(results.map((r) => r.outcome), ['sent', 'failed: ETIMEDOUT', 'sent']);
  assert.equal(st.must.has('rob@example.com'), false, 'not emailed, so not marked');
  ({ results } = await runTempPasswords(io, rows(), { send: true }));
  assert.deepEqual(results.map((r) => r.outcome), ['skipped: already sent, not changed yet', 'sent', 'skipped: already sent, not changed yet']);
  assert.equal(st.sent.length, 3);
  ({ results } = await runTempPasswords(io, rows(), { send: true, resend: true }));
  assert.deepEqual(results.map((r) => r.outcome), ['sent', 'sent', 'sent']);
});

test('rules: only the owner (or commissioner) can read or clear the mark; nobody can create it from a browser', () => {
  const r = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
  const b = r.slice(r.indexOf('match /mustChange/{key}'), r.indexOf('match /invites/{key}'));
  assert.match(b, /allow read, delete: if signedIn\(\) && \(key == email\(\) \|\| isAdmin\(\)\);/);
  assert.match(b, /allow create, update: if false;/);
});

test('the site shows the choose-a-new-password screen first, and the sheet stays out of the repository', () => {
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.ok(ui.includes('if (r.mustChange) { ui.built = null; ui.adminBuilt = false; return renderMustChange(shell); }'));
  assert.ok(ui.indexOf('return renderMustChange(shell)') < ui.indexOf("if (!$('#main'))"), 'checked before the main screen is built');
  // after saving, the site is drawn once by the store's update; clearing the shell again broke the Board tab
  const mc = ui.slice(ui.indexOf('function renderMustChange'), ui.indexOf('function setupEmail'));
  assert.ok(!mc.includes("$('#shell').innerHTML = ''"), 'no second rebuild after saving the new password');
  const cli = readFileSync(new URL('../tools/send-temp-passwords.mjs', import.meta.url), 'utf8');
  assert.match(cli, /join\(homedir\(\), '\.tbbl', 'temp-passwords\.csv'\)/);
  // no password value is ever printed or logged (only help text mentions the word)
  assert.ok(!/(console\.(log|error)|log|fail)\([^;\n]*\.password/.test(cli), 'no password value printed');
  const lib = readFileSync(new URL('../tools/temp-passwords.mjs', import.meta.url), 'utf8');
  assert.ok(!/log\([^;\n]*password/i.test(lib), 'the run log never includes a password');
});
