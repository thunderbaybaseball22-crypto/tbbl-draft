// "You're on the clock" emails: when a pick goes on the clock, the ticker emails that team's owner once.
// Commissioner switch config/clockEmail { clockEmails: bool } (default OFF). Sent-state in clockMail/state:
//   { sent: [overall, ...], pending: null | { overall, token, until, attempts }, last, lastError }
// "Once per pick": the pick is claimed in a transaction with a short lease before sending, and recorded as sent
// afterwards, so two runners (PC ticker + GitHub Actions) never both send it. A pick that is undone and comes on
// the clock again is not emailed a second time. Restart clears clockMail/state, so a restarted draft emails again.
//
// io (faked in tests/clockmail.test.js):
//   io.getSwitch() -> config/clockEmail data or null      io.getConfig() -> config/draft data
//   io.getPick(overall) -> picks/{overall} data or null     io.ownersOf(team) -> [owners/{email} data]
//   io.txState(fn) -> one transaction on clockMail/state; fn(state|null) returns { write?, result }
//   io.send({ to, subject, text })
import { randomUUID } from 'node:crypto';
import { pickLabel, overallLabel } from '../public/js/lib/pickno.js';
import { isOpen } from '../public/js/lib/clock.js';

export const LEASE_MS = 2 * 60 * 1000;
export const MAX_ATTEMPTS = 5;

const ET = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';

/** The email to the owner of the pick on the clock. */
export function composeClockEmail({ pick, owner, config, siteUrl, now, listEmpty = false }) {
  const site = String(siteUrl || '').replace(/\/+$/, '');
  const team = pick.ownerTeam;
  const name = owner && owner.teamNames && owner.teamNames[team] ? ` (${owner.teamNames[team]})` : '';
  const via = pick.origTeam && pick.origTeam !== team ? `, via ${pick.origTeam}` : '';
  const open = isOpen(now);
  const lines = [
    owner && owner.manager ? `Hi ${owner.manager},` : 'Hi,',
    '',
    `Your pick is up: #${overallLabel(pick)} (${pickLabel(pick)}) for ${team}${name}${via}.`,
    config.deadline ? `Deadline: ${ET(config.deadline)}` : '',
  ];
  if (listEmpty) lines.push('', 'AUTO-DRAFT COULD NOT PICK: your Auto-draft is on, but nothing on your draft list is still available. Make this pick yourself before the deadline.');
  if (!open) {
    lines.push(config.allowPickWhenClockPaused === false
      ? 'The countdown only runs 11:00 AM to 11:00 PM Eastern, so it is paused right now. You can make the pick once it opens at 11:00 AM ET.'
      : 'The countdown only runs 11:00 AM to 11:00 PM Eastern, so it is paused right now, but you can make the pick now.');
  }
  lines.push('', 'If the deadline passes, the pick is skipped and the next team goes on the clock. You can still make a skipped pick later.', '',
    `Make your pick: ${site}`, '', 'You get this email each time one of your picks comes up.', '', 'TBBL Commissioner');
  return { subject: `TBBL Draft: you're on the clock, pick #${overallLabel(pick)} (${pickLabel(pick)}) for ${team}`, text: lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n') };
}

/** One pass. Returns { status, sent, overall? }. status: off | idle | done | busy | sent | retry | failed | no-owner | moved */
export async function processClockMail(io, { siteUrl = '', now = Date.now, token = () => randomUUID(), log = () => {} } = {}) {
  const sw = await io.getSwitch();
  if (!sw || sw.clockEmails !== true) return { status: 'off', sent: 0 };
  const cfg = await io.getConfig();
  if (!cfg || cfg.status !== 'live' || cfg.currentPick == null) return { status: 'idle', sent: 0 };
  const pick = await io.getPick(cfg.currentPick);
  if (!pick || pick.status !== 'open') return { status: 'idle', sent: 0 };
  const n = pick.overall, me = token();

  const claim = await io.txState((cur) => {
    const st = cur || { sent: [], pending: null };
    const t = now();
    if ((st.sent || []).includes(n)) return { result: { kind: 'done' } };
    const p = st.pending && st.pending.overall === n ? st.pending : null; // a pending claim for an older pick is dropped
    if (p && p.until > t && p.token !== me) return { result: { kind: 'busy' } };
    const attempts = p ? p.attempts || 0 : 0;
    return { write: { ...st, sent: st.sent || [], pending: { overall: n, token: me, until: t + LEASE_MS, attempts } }, result: { kind: 'claimed', attempts } };
  });
  if (claim.kind !== 'claimed') return { status: claim.kind, sent: 0, overall: n };

  const finish = (build) => io.txState((cur) => {
    if (!cur || !cur.pending || cur.pending.token !== me) return { result: false };
    return { write: build(cur), result: true };
  });
  const record = (cur, extra) => ({ ...cur, sent: [...new Set([...(cur.sent || []), n])], pending: null, ...extra });

  const owners = await io.ownersOf(pick.ownerTeam);
  if (!owners.length) {
    await finish((cur) => record(cur, { last: { overall: n, team: pick.ownerTeam, at: now(), note: 'no owner email for this team' } }));
    log(`#${n} ${pick.ownerTeam}: no owner email`); return { status: 'no-owner', sent: 0, overall: n };
  }
  // still on the clock? (an auto-draft or a quick pick may have happened while we were looking)
  const again = await io.getConfig();
  if (!again || again.currentPick !== cfg.currentPick || again.status !== 'live') {
    await finish((cur) => ({ ...cur, pending: null }));
    return { status: 'moved', sent: 0, overall: n };
  }
  let sent = 0;
  try {
    for (const o of owners) {
      const nt = io.noticeFor ? await io.noticeFor(o.email) : null; // written by the clock step when the list ran out
      const msg = composeClockEmail({ pick, owner: o, config: again, siteUrl, now: now(), listEmpty: !!(nt && nt.type === 'exhausted' && nt.overall === n) });
      await io.send({ to: o.email, subject: msg.subject, text: msg.text });
      sent++;
    }
  } catch (e) {
    const attempts = claim.attempts + 1;
    const why = String((e && (e.code || e.responseCode || e.message)) || 'error').replace(/\s+/g, ' ').slice(0, 120);
    if (sent || attempts >= MAX_ATTEMPTS) {
      await finish((cur) => record(cur, { last: { overall: n, team: pick.ownerTeam, at: now(), note: sent ? `sent to ${sent} of ${owners.length} owner(s)` : 'not sent' }, lastError: why, lastErrorAt: now() }));
      log(`#${n} ${pick.ownerTeam}: gave up (${why})`); return { status: 'failed', sent, overall: n };
    }
    await finish((cur) => ({ ...cur, pending: { overall: n, token: null, until: 0, attempts }, lastError: why, lastErrorAt: now() }));
    log(`#${n} ${pick.ownerTeam}: will retry (${why})`); return { status: 'retry', sent: 0, overall: n };
  }
  await finish((cur) => record(cur, { last: { overall: n, team: pick.ownerTeam, at: now(), to: owners.length }, lastError: null }));
  log(`#${n} ${pick.ownerTeam}: sent`);
  return { status: 'sent', sent, overall: n };
}
