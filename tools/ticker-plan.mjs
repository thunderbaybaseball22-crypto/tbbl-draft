// Which of the ticker's side steps run this minute (to keep Firestore reads down). The clock step itself always
// runs every minute. Pure: the ticker keeps `st` in %USERPROFILE%\.tbbl\ticker-state.json between runs.
//
//   - Every SLOW_MS (5 min): re-read the commissioner's email switches, and look for Set password requests and
//     invites. So switching an email ON/OFF, or a Set password, takes effect within about 5 minutes.
//   - Group pick emails: when the pick on the clock changed, every GROUP_MS anyway (a late pick does not move the
//     clock), and every minute while a batch is being sent or retried.
//   - "You're on the clock" emails and Auto-draft list warnings: once per pick on the clock (or per change of draft
//     status), and again every minute only while the last try was not finished (busy, retry, moved).
//   - Password requests and invites: on the 5-minute check, then every minute while one is still being worked on.
// Without a saved state (first run, or the GitHub Actions ticker, which keeps no files) everything runs.
export const SLOW_MS = 5 * 60000;
export const GROUP_MS = 5 * 60000;
const FINISHED = new Set(['off', 'idle', 'done', 'sent', 'no-owner', 'failed']);

/** sig = `${status}:${currentPick}` of config/draft after the clock step. sw = switches to use (fresh on slow runs). */
export function planRun(st, { now, sig }) {
  const s = st || {};
  const slow = !s.slowAt || now - s.slowAt >= SLOW_MS || now < s.slowAt;
  return {
    slow,
    due(sw) {
      const w = sw || {};
      return {
        group: !!w.groupEmails && (slow || s.sig !== sig || now - (s.groupAt || 0) >= GROUP_MS || !['idle', 'off'].includes(s.groupStatus)),
        clock: !!w.clockEmails && !(s.clockKey === sig && FINISHED.has(s.clockStatus)),
        list: !!w.listWarnings && !(s.listKey === sig && FINISHED.has(s.listStatus)),
        password: slow || !!s.pwActive,
        invites: slow || !!s.invActive,
      };
    },
  };
}

/** The state to save after the run. r = what each step did this run ({ group, clock, list, pw, inv } statuses; undefined = not run). */
export function nextState(st, { now, sig, slow, switches, r }) {
  const s = { ...(st || {}) };
  if (slow) { s.slowAt = now; s.switches = switches; }
  s.sig = sig;
  if (r.group !== undefined) { s.groupAt = now; s.groupStatus = r.group; }
  if (r.clock !== undefined) { s.clockKey = sig; s.clockStatus = r.clock; }
  if (r.list !== undefined) { s.listKey = sig; s.listStatus = r.list; }
  if (r.pw !== undefined) s.pwActive = r.pw;
  if (r.inv !== undefined) s.invActive = r.inv;
  return s;
}
