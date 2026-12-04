// Auto-draft list warnings: email an owner whose Auto-draft is ON but whose draft list has nothing usable left
// (empty, or every player on it already drafted/removed), while there is still time to fix it.
//   - early warning: one of their picks is 1 to AHEAD picks away from the clock (usually sent at 3 away)
//   - final notice: the pick is ON the clock. Only sent here when the "you're on the clock" emails are OFF;
//     when they are ON, that email carries the warning instead (tools/clockmail.mjs), so owners never get two.
// Commissioner switch config/listWarn { listWarnings: bool } (default OFF). State in listWarn/state:
//   { lastPick, warned: ['warn:<overall>:<email>' | 'final:<overall>:<email>'], lease, last, lastError }
// The check runs once each time the pick on the clock changes (one full load), never every minute.
// At most one email per owner per pick; refilling the list means nothing more is sent.
//
// io (faked in tests/listwarn.test.js):
//   io.getSwitch() -> config/listWarn data      io.getClockSwitch() -> config/clockEmail data
//   io.getConfig() -> config/draft data          io.loadFull() -> { config, picks, basePlayers, removed, queues:[{email,teams,autoDraft,items}] }
//   io.getOwner(email) -> owners/{email} data    io.txState(fn) -> transaction on listWarn/state
//   io.send({ to, subject, text })
import { randomUUID } from 'node:crypto';
import { visibleQueue } from '../public/js/lib/queue.js';
import { derivePlayers } from '../public/js/lib/persist.js';
import { pickLabel, overallLabel } from '../public/js/lib/pickno.js';

export const AHEAD = 3;
export const LEASE_MS = 2 * 60 * 1000;
export const MAX_ATTEMPTS = 5;

const ET = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';

/**
 * Owners with Auto-draft ON and nothing usable on their list, for the pick on the clock (ahead 0) and the next
 * `ahead` open picks. Returns [{ email, team, pick, ahead }].
 */
export function emptyListWarnings(state, queues, ahead = AHEAD) {
  const c = state.config;
  if (c.status !== 'live' || c.currentPick == null) return [];
  const open = Object.values(state.picks).filter((p) => p.status === 'open').sort((a, b) => a.overall - b.overall);
  const i = Math.max(0, open.findIndex((p) => p.overall === c.currentPick));
  const out = [];
  open.slice(i, i + ahead + 1).forEach((p, k) => {
    for (const q of queues || []) {
      if (!q.autoDraft || !(q.teams || []).includes(p.ownerTeam)) continue;
      if (visibleQueue(q.items || [], state.players, state).length) continue;
      out.push({ email: q.email, team: p.ownerTeam, pick: p, ahead: k });
    }
  });
  return out;
}

const pickText = (p) => `#${overallLabel(p)} (${pickLabel(p)}) for ${p.ownerTeam}`;

/** The email to one owner. items = that owner's warnings from emptyListWarnings (one or more picks). */
export function composeListWarning({ owner, items, siteUrl, deadline }) {
  const site = String(siteUrl || '').replace(/\/+$/, '');
  const final = items.some((x) => x.ahead === 0);
  const hello = owner && owner.manager ? `Hi ${owner.manager},` : 'Hi,';
  const lines = [hello, ''];
  if (final) {
    const p = items.find((x) => x.ahead === 0).pick;
    lines.push(`You're on the clock with pick ${pickText(p)}, and Auto-draft could not pick: nothing on your draft list is still available.`,
      deadline ? `Make your pick yourself before the deadline: ${ET(deadline)}.` : 'Make your pick yourself before the deadline.',
      'If the deadline passes, the pick is skipped (you can still make a skipped pick later).');
  } else {
    lines.push('Your Auto-draft is ON, but nothing on your draft list is still available (it is empty, or everyone on it has been drafted).');
    for (const x of items) lines.push(`Pick ${pickText(x.pick)} is ${x.ahead} pick${x.ahead === 1 ? '' : 's'} away from the clock.`);
    lines.push('', 'Add players to your list on the Queue tab before your pick comes up, or make the pick yourself when it does.',
      'If nothing is on your list when your pick comes up, nothing is picked for you and your normal clock runs.');
  }
  lines.push('', `Draft site: ${site}`, '', 'You get this at most once per pick.', '', 'TBBL Commissioner');
  const first = items[0].pick;
  return {
    subject: final ? `TBBL Draft: you're on the clock and Auto-draft could not pick (pick #${overallLabel(first)})`
      : `TBBL Draft: your Auto-draft list is empty (pick #${overallLabel(first)} is ${items[0].ahead} away)`,
    text: lines.join('\n'),
  };
}

/** One pass. Returns { status, sent }. status: off | idle | done | busy | moved | sent | retry | failed */
export async function processListWarn(io, { siteUrl = '', now = Date.now, token = () => randomUUID(), log = () => {} } = {}) {
  const sw = await io.getSwitch();
  if (!sw || sw.listWarnings !== true) return { status: 'off', sent: 0 };
  const cfg = await io.getConfig();
  if (!cfg || cfg.status !== 'live' || cfg.currentPick == null) return { status: 'idle', sent: 0 };
  const cur = cfg.currentPick, me = token();

  const claim = await io.txState((st0) => {
    const st = st0 || { warned: [] };
    const t = now();
    if (st.lastPick === cur) return { result: { kind: 'done' } };
    if (st.lease && st.lease.until > t && st.lease.token !== me) return { result: { kind: 'busy' } };
    const attempts = st.lease && st.lease.pick === cur ? st.lease.attempts || 0 : 0;
    return { write: { ...st, warned: st.warned || [], lease: { token: me, until: t + LEASE_MS, pick: cur, attempts } }, result: { kind: 'claimed', attempts } };
  });
  if (claim.kind !== 'claimed') return { status: claim.kind, sent: 0 };
  const finish = (build) => io.txState((st) => (st && st.lease && st.lease.token === me ? { write: build(st), result: true } : { result: false }));

  const full = await io.loadFull();
  if (!full.config || full.config.currentPick !== cur || full.config.status !== 'live') {
    await finish((st) => ({ ...st, lease: null }));
    return { status: 'moved', sent: 0 };
  }
  const state = { config: full.config, picks: full.picks, players: derivePlayers(full.basePlayers, full.picks, full.removed || {}) };
  const clock = await io.getClockSwitch();
  const clockOn = !!(clock && clock.clockEmails === true); // then the on-the-clock email carries the final notice
  const keyOf = (x) => `${x.ahead === 0 ? 'final' : 'warn'}:${x.pick.overall}:${x.email}`;
  const st0 = (await io.txState((st) => ({ result: st }))) || {};
  const done = new Set(st0.warned || []);
  const due = emptyListWarnings(state, full.queues).filter((x) => !(x.ahead === 0 && clockOn) && !done.has(keyOf(x)));
  const byOwner = new Map();
  for (const x of due) { if (!byOwner.has(x.email)) byOwner.set(x.email, []); byOwner.get(x.email).push(x); }

  const sentKeys = [];
  let sent = 0;
  try {
    for (const [email, items] of byOwner) {
      // the final notice replaces an early warning for the same owner in the same run
      const use = items.some((x) => x.ahead === 0) ? items.filter((x) => x.ahead === 0) : items;
      const msg = composeListWarning({ owner: await io.getOwner(email), items: use, siteUrl, deadline: full.config.deadline });
      await io.send({ to: email, subject: msg.subject, text: msg.text });
      sent++; sentKeys.push(...items.map(keyOf));
      log(`${email}: ${use[0].ahead === 0 ? 'final notice' : 'early warning'} for #${use[0].pick.overall}`);
    }
  } catch (e) {
    const attempts = claim.attempts + 1;
    const why = String((e && (e.code || e.responseCode || e.message)) || 'error').replace(/\s+/g, ' ').slice(0, 120);
    const giveUp = attempts >= MAX_ATTEMPTS;
    await finish((st) => ({
      ...st, warned: [...new Set([...(st.warned || []), ...sentKeys])], lastError: why, lastErrorAt: now(),
      ...(giveUp ? { lastPick: cur, lease: null } : { lease: { token: null, until: 0, pick: cur, attempts } }),
    }));
    log(`${giveUp ? 'gave up' : 'will retry'} (${why})`);
    return { status: giveUp ? 'failed' : 'retry', sent };
  }
  await finish((st) => ({
    ...st, lastPick: cur, lease: null, lastError: null, warned: [...new Set([...(st.warned || []), ...sentKeys])],
    ...(sent ? { last: { at: now(), pick: cur, owners: [...byOwner.keys()].length } } : {}),
  }));
  return { status: sent ? 'sent' : 'done', sent };
}
