// COMMISSIONER ONLY. Email every owner their sign-in email and a temporary password you chose.
// Usage (from tools\send-temp-passwords.cmd):
//   --template   make the blank sheet %USERPROFILE%\.tbbl\temp-passwords.csv from the owners list (never overwrites)
//   (no option)  check the sheet and show who would get an email; nothing is changed or sent
//   --send       set each password, mark it "must change on first sign-in", and email it (asks you to type SEND)
//   --resend     with --send: also owners who were already sent one and have not changed it yet
// Owners who have already signed in are always skipped, and so are rows with a blank password.
// Passwords are never printed or logged. See docs/COMMISSIONER-GUIDE.md, "Temporary passwords for every owner".
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { openFirestore, failFast } from './firestore-rest.mjs';
import { loadMailConfig, createTransport } from './mail-config.mjs';
import { sheetTemplate, readSheet, runTempPasswords, realSignIn } from './temp-passwords.mjs';

const SHEET = process.env.TBBL_TEMP_PW_FILE || join(homedir(), '.tbbl', 'temp-passwords.csv');
const LOG = join(homedir(), '.tbbl', 'temp-passwords.log');
const has = (f) => process.argv.includes(f);
const fail = (m) => { console.error('send-temp-passwords: ' + m); process.exit(1); };
const stamp = () => new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' ET';

function loadKey() {
  if (process.env.TBBL_SERVICE_ACCOUNT_JSON) return JSON.parse(process.env.TBBL_SERVICE_ACCOUNT_JSON);
  const file = process.env.TBBL_SERVICE_ACCOUNT_FILE || join(homedir(), '.tbbl', 'serviceAccount.json');
  if (!existsSync(file)) throw new Error(`No service-account key found at ${file}. See docs/TICKER.md.`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

try {
  const key = loadKey();
  const app = initializeApp({ credential: cert(key) });
  const db = openFirestore(app), auth = getAuth(app);
  const owners = (await failFast(db.collection('owners').get())).docs.map((d) => d.data());
  if (!owners.length) fail('No owners in the project. Import the owners file first.');
  console.log(`Project: ${key.project_id}. ${owners.length} owners.`);

  if (has('--template')) {
    if (existsSync(SHEET)) fail(`${SHEET} already exists, so it was left alone (it may hold the passwords you typed). Rename or delete it first to start over.`);
    writeFileSync(SHEET, sheetTemplate(owners));
    console.log(`Made ${SHEET}`);
    console.log('Open it in Excel or Notepad, type a temporary password for each team in the Password column, save it as CSV,');
    console.log('then run tools\\send-temp-passwords.cmd again (without --template) to check it.');
    process.exit(0);
  }

  if (!existsSync(SHEET)) fail(`No sheet at ${SHEET}. Run: tools\\send-temp-passwords.cmd --template`);
  const sheet = readSheet(readFileSync(SHEET, 'utf8'), owners);
  if (sheet.errors.length) fail(`Fix the sheet first; nothing was sent:\n  ${sheet.errors.join('\n  ')}`);
  const missing = owners.filter((o) => !sheet.rows.some((r) => r.email === o.email) && !sheet.blank.includes(o.email));

  const io = {
    async getUser(email) {
      let u;
      try { u = await auth.getUserByEmail(email); } catch (e) {
        if (e && e.code === 'auth/user-not-found') return null; throw e;
      }
      const site = (await db.doc(`logins/${email}`).get()).exists; // the site records each real sign-in
      return { uid: u.uid, signedIn: site || realSignIn(u.metadata) };
    },
    async createUser(email, password) { return { uid: (await auth.createUser({ email, password })).uid }; },
    async setPassword(uid, password) { await auth.updateUser(uid, { password }); },
    async markMustChange(email) { await db.doc(`mustChange/${email}`).set({ at: Date.now(), by: 'send-temp-passwords' }); },
    async hasMustChange(email) { return (await db.doc(`mustChange/${email}`).get()).exists; },
    async clearMustChange(email) { await db.doc(`mustChange/${email}`).delete(); },
    send: null,
  };

  const send = has('--send');
  let cfg = null;
  if (send) {
    cfg = loadMailConfig();
    const plan = await failFast(runTempPasswords(io, sheet.rows, { send: false, resend: has('--resend') }), 120000, 'The check');
    const n = plan.results.filter((x) => x.outcome === 'would send').length;
    if (!n) { console.log('Nobody to email (everyone is skipped). Nothing was changed.'); process.exit(0); }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ans = await rl.question(`This sets the password and emails ${n} owner(s) from ${cfg.from}. Type SEND to go ahead: `);
    rl.close();
    if (ans.trim() !== 'SEND') fail('Cancelled. Nothing was changed.');
    const transport = await createTransport(cfg);
    io.send = (m) => transport.sendMail({ from: cfg.from, ...m });
  }

  const { results } = await failFast(runTempPasswords(io, sheet.rows, {
    send, resend: has('--resend'), siteUrl: cfg ? cfg.siteUrl : '',
    log: (m) => { try { writeFileSync(LOG, `[${stamp()}] ${m}\n`, { flag: 'a' }); } catch { /* the console still shows it */ } },
  }), 600000, 'The run');
  console.log('');
  for (const r of results) console.log(`${(r.teams.join(' ') || '-').padEnd(9)} ${r.email.padEnd(34)} ${r.outcome}`);
  for (const e of sheet.blank) console.log(`${''.padEnd(9)} ${e.padEnd(34)} skipped: no password on the sheet`);
  for (const o of missing) console.log(`${(o.teams || []).join(' ').padEnd(9)} ${o.email.padEnd(34)} skipped: not on the sheet`);
  const count = (k) => results.filter((r) => r.outcome.startsWith(k)).length;
  console.log('');
  console.log(send
    ? `Done: ${count('sent')} sent, ${count('skipped')} skipped, ${count('failed')} failed. (Log: ${LOG}, without passwords.)`
    : `Check only, nothing was changed: ${count('would send')} would be emailed. Run with --send to do it.`);
  if (count('failed')) console.log('Run the same command again to retry the failed ones.');
  process.exit(count('failed') ? 1 : 0);
} catch (e) {
  fail('FAILED: ' + String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 300));
}
