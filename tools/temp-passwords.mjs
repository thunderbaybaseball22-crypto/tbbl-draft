// Temporary passwords for every owner, chosen by the commissioner in a sheet, then emailed to each owner.
// The owner must choose a new password the first time they sign in (mustChange/{email}, see the site).
// CLI: tools/send-temp-passwords.mjs. This file is the logic, tested in tests/temppasswords.test.js.
//
// SECURITY: the sheet lives in %USERPROFILE%\.tbbl\ (outside the repository). Passwords are never logged,
// never written to Firestore and never put in an error message; they appear only in the email to that owner.
//
// io (faked in the tests):
//   io.getUser(email)               -> { uid, signedIn: bool } or null when there is no login
//   io.createUser(email, password)  -> { uid }
//   io.setPassword(uid, password)
//   io.markMustChange(email)        -> writes mustChange/{email} (no password in it)
//   io.hasMustChange(email)         -> bool (a temporary password was already sent and not yet changed)
//   io.clearMustChange(email)       -> removes it again (used when the email could not be sent)
//   io.send({ to, subject, text })
import { parseRecords } from '../public/js/lib/csv.js';
import { checkEmail, checkPassword } from '../public/js/lib/password-check.js';

export const SHEET_HEADER = ['Team', 'Manager', 'Email', 'Password'];

const cell = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

/** The blank sheet: one row per owner, sorted by team, Password empty. owners = owners/{email} records. */
export function sheetTemplate(owners) {
  const rows = [...owners].sort((a, b) => (a.teams[0] || '').localeCompare(b.teams[0] || ''))
    .map((o) => [(o.teams || []).join(' '), o.manager || '', o.email, '']);
  return [SHEET_HEADER, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** Parses and checks the filled-in sheet. Returns { rows: [{line, email, password, teams}], blank: [email], errors: [text] }. */
export function readSheet(text, owners) {
  const { headers, records } = parseRecords(text);
  const errors = [], rows = [], blank = [];
  if (!headers.includes('email') || !headers.includes('password')) return { rows, blank, errors: ['The sheet needs an Email column and a Password column (make a fresh one with --template).'] };
  const byEmail = new Map(owners.map((o) => [o.email, o]));
  const seen = new Set();
  for (const r of records) {
    const em = checkEmail(r.email);
    if (!em.ok) { errors.push(`Line ${r._line}: "${r.email}" is not an email address.`); continue; }
    if (seen.has(em.email)) { errors.push(`Line ${r._line}: ${em.email} is on the sheet twice.`); continue; }
    seen.add(em.email);
    const o = byEmail.get(em.email);
    if (!o) { errors.push(`Line ${r._line}: ${em.email} is not an owner (check the Owners screen).`); continue; }
    const pw = r.password ?? '';
    if (!pw) { blank.push(em.email); continue; }
    const chk = checkPassword(pw, em.email);
    if (!chk.ok) { errors.push(`Line ${r._line} (${(o.teams || []).join(' ')}): password not accepted: ${chk.error}`); continue; }
    rows.push({ line: r._line, email: em.email, password: pw, teams: o.teams || [], owner: o });
  }
  return { rows, blank, errors };
}

/**
 * Has this login really been used? Firebase records a "last sign-in" at the moment a login is made with the
 * site's old "Create owner logins" button (it signs in once while creating it), so a sign-in within a minute of
 * creation does not count. metadata = Firebase Auth user.metadata (creationTime, lastSignInTime as date strings).
 */
export function realSignIn(metadata) {
  const last = Date.parse((metadata && metadata.lastSignInTime) || ''), made = Date.parse((metadata && metadata.creationTime) || '');
  if (!Number.isFinite(last)) return false;
  return !Number.isFinite(made) || last - made > 60000;
}

/** The email to one owner. */
export function composeTempEmail({ email, password, owner, siteUrl }) {
  const site = String(siteUrl || '').replace(/\/+$/, '');
  const teams = (owner && owner.teams) || [];
  const names = teams.map((t) => ((owner.teamNames || {})[t] ? `${t} (${owner.teamNames[t]})` : t));
  const text = [
    owner && owner.manager ? `Hi ${owner.manager},` : 'Hi,',
    '',
    `Here is your login for the TBBL draft site. You draft for ${names.length ? names.join(' and ') : 'your team'}.`,
    '',
    `Site:               ${site}`,
    `Sign-in email:      ${email}`,
    `Temporary password: ${password}`,
    '',
    'The first time you sign in, the site asks you to choose your own new password. After that the temporary password no longer works.',
    '',
    'Please keep this email private.',
    '',
    'TBBL Commissioner',
  ].join('\n');
  return { subject: 'TBBL Draft: your login and temporary password', text };
}

/**
 * Plans (send=false) or carries out (send=true) the run. Owners who have already signed in are skipped, and so are
 * owners who were already sent a temporary password they have not changed yet (unless resend=true).
 * Returns { results: [{ email, teams, outcome }] } with outcome one of
 * 'would send' | 'sent' | 'skipped: already signed in' | 'skipped: already sent, not changed yet' | 'failed: <reason>'.
 */
export async function runTempPasswords(io, rows, { send = false, resend = false, siteUrl = '', log = () => {} } = {}) {
  const results = [];
  for (const r of rows) {
    const res = { email: r.email, teams: r.teams };
    try {
      const user = await io.getUser(r.email);
      if (user && user.signedIn) { res.outcome = 'skipped: already signed in'; results.push(res); continue; }
      if (!resend && await io.hasMustChange(r.email)) { res.outcome = 'skipped: already sent, not changed yet'; results.push(res); continue; }
      if (!send) { res.outcome = 'would send'; results.push(res); continue; }
      if (user) await io.setPassword(user.uid, r.password); else await io.createUser(r.email, r.password);
      await io.markMustChange(r.email);
      const msg = composeTempEmail({ email: r.email, password: r.password, owner: r.owner, siteUrl });
      try { await io.send({ to: r.email, subject: msg.subject, text: msg.text }); } catch (e) {
        // not emailed: clear the "already sent" mark so the next run tries this owner again
        await io.clearMustChange(r.email).catch(() => {});
        throw e;
      }
      res.outcome = 'sent';
    } catch (e) {
      res.outcome = 'failed: ' + String((e && (e.code || e.responseCode)) || 'error').replace(/[^\w/.-]/g, '').slice(0, 60);
    }
    log(`${res.email}: ${res.outcome}`);
    results.push(res);
  }
  return { results };
}
