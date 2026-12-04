// Unattended ticker: runs ONE pass of the shared clock logic (start, auto-draft, skip, complete) and exits.
// Run it every minute (Windows Task Scheduler) or every ~5 minutes (GitHub Actions). See docs/TICKER.md.
//
// SECURITY: the service-account key lets this script bypass the Firestore security rules and read every
// private draft list. Keep the key outside the repo, never commit or share it, use it only as the commissioner.
// Business rules are enforced by public/js/lib/{tick,draft,runner}.js, not by the rules.
//
// Key location (first found): env TBBL_SERVICE_ACCOUNT_JSON (the JSON text, e.g. a GitHub secret),
// env TBBL_SERVICE_ACCOUNT_FILE, "--key <path>", or %USERPROFILE%\.tbbl\serviceAccount.json
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { initializeApp, cert } from 'firebase-admin/app';
import { openFirestore, failFast } from './firestore-rest.mjs';
import { runTicker, ConflictError } from '../public/js/lib/runner.js';
import { planStillValid } from '../public/js/lib/persist.js';
import { runGroupMail } from '../public/js/lib/groupmail.js';
import { makeGroupMailIo } from './groupmail-io.mjs';
import { loadMailConfig, createTransport } from './mail-config.mjs';
import { getAuth } from 'firebase-admin/auth';
import { processPasswordRequests } from './pwrequests.mjs';
import { makePasswordIo } from './pwrequests-io.mjs';
import { processInvites } from './invites.mjs';
import { makeInviteIo } from './invites-io.mjs';
import { processClockMail } from './clockmail.mjs';
import { makeClockMailIo } from './clockmail-io.mjs';
import { processListWarn } from './listwarn.mjs';
import { makeListWarnIo } from './listwarn-io.mjs';
import { planRun, nextState } from './ticker-plan.mjs';

let transport = null;
const transportOnce = async (cfg) => (transport ||= await createTransport(cfg));

function loadKey() {
  if (process.env.TBBL_SERVICE_ACCOUNT_JSON) return JSON.parse(process.env.TBBL_SERVICE_ACCOUNT_JSON);
  const i = process.argv.indexOf('--key');
  const file = (i > 0 && process.argv[i + 1]) || process.env.TBBL_SERVICE_ACCOUNT_FILE || join(homedir(), '.tbbl', 'serviceAccount.json');
  if (!existsSync(file)) throw new Error(`No service-account key found at ${file}. See docs/TICKER.md.`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

const app = initializeApp({ credential: cert(loadKey()) });
const db = openFirestore(app);
const data = (s) => (s.exists ? s.data() : null);

async function queuesFor(ownerDocs) {
  const out = [];
  for (const o of ownerDocs) {
    const email = String(o.data().email || o.id).toLowerCase();
    const q = await db.doc(`queues/${email}`).get();
    if (q.exists) out.push({ email, teams: o.data().teams || [], autoDraft: !!q.data().autoDraft, items: q.data().items || [] });
  }
  return out;
}

const io = {
  async loadLight() {
    // A commissioner Restart is running (or was interrupted): leave the clock alone until it is finished.
    const config = (await db.doc('config/restart').get()).exists ? null : data(await db.doc('config/draft').get());
    const tick = data(await db.doc('ticks/last').get());
    const light = { config, tickAt: tick ? tick.at : null, pick: null, unfilled: null, queues: [], notices: {} };
    if (!config) return light;
    if (config.currentPick != null) {
      light.pick = data(await db.doc(`picks/${config.currentPick}`).get());
      if (light.pick) {
        const owners = await db.collection('owners').where('teams', 'array-contains', light.pick.ownerTeam).get();
        light.queues = await queuesFor(owners.docs);
        for (const q of light.queues) {
          const n = data(await db.doc(`notices/${q.email}`).get());
          if (n) light.notices[q.email] = n;
        }
      }
    } else if (config.status === 'live') {
      light.unfilled = (await db.collection('picks').where('status', 'in', ['open', 'skipped']).count().get()).data().count; // voided picks do not count
    }
    return light;
  },
  async loadFull() {
    const [cfg, picks, chunks, owners, checks, removed] = await Promise.all([
      db.doc('config/draft').get(), db.collection('picks').get(), db.collection('playerchunks').get(),
      db.collection('owners').get(), db.collection('writeinChecks').get(), db.collection('removed').get(),
    ]);
    const p = {}; picks.forEach((d) => { p[d.id] = d.data(); });
    const ch = chunks.docs.map((d) => d.data()).sort((a, b) => a.i - b.i);
    const rm = {}; removed.forEach((d) => { rm[d.id] = true; });
    return {
      config: cfg.data(), picks: p, basePlayers: ch.flatMap((c) => c.players), removed: rm,
      queues: await queuesFor(owners.docs), verifiedKeys: checks.docs.map((d) => d.id),
    };
  },
  /** One transaction: re-check everything the step was based on, then write it all or nothing. */
  async commit(plan) {
    await db.runTransaction(async (tx) => {
      const cs = await tx.get(db.doc('config/draft'));
      const keys = Object.keys(plan.expect.picks);
      const pdocs = keys.length ? await tx.getAll(...keys.map((k) => db.doc(`picks/${k}`))) : [];
      const tdocs = plan.takenSet.length ? await tx.getAll(...plan.takenSet.map((t) => db.doc(`taken/${t.id}`))) : [];
      const stored = {}; pdocs.forEach((d, i) => { if (d.exists) stored[keys[i]] = d.data(); });
      if (!cs.exists || !planStillValid(plan, cs.data(), stored)) throw new ConflictError();
      if (tdocs.some((d) => d.exists)) throw new ConflictError('player already taken');
      for (const id of plan.takenDelete) tx.delete(db.doc(`taken/${id}`));
      for (const p of plan.picks) tx.set(db.doc(`picks/${p.key}`), p.data);
      for (const t of plan.takenSet) tx.set(db.doc(`taken/${t.id}`), t.data);
      if (plan.config) tx.set(db.doc('config/draft'), plan.config);
      for (const e of plan.audit) tx.set(db.collection('audit').doc(), e);
    });
  },
  async heartbeat(at) { await db.doc('ticks/last').set({ at, by: 'ticker' }); },
  async putNotice(email, n) {
    const ref = db.doc(`notices/${email}`);
    const o = data(await ref.get());
    if (!o || o.overall !== n.overall || o.sig !== n.sig) await ref.set(n);
  },
};

const stamp = () => new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' ET';

// Commissioner "Set password" requests from the Owners screen. Own step: a problem here is logged and retried
// next run, it never fails the clock (and a clock problem does not stop this). Only emails and outcomes are
// logged, never a password. Returns true while a request is still being worked on (look again next minute).
async function passwordStep() {
  try {
    const r = await failFast(processPasswordRequests(makePasswordIo(db, getAuth(app)), { log: (m) => console.log(`[${stamp()}] set-password ${m}`) }), 60000, 'The set-password step');
    if (r.done + r.failed + r.expired + r.busy + r.retry > 0) console.log(`[${stamp()}] set-password requests: done=${r.done} failed=${r.failed} expired=${r.expired} busy=${r.busy} retry=${r.retry}`);
    return r.busy + r.retry > 0;
  } catch (e) {
    console.error(`[${stamp()}] set-password step FAILED (will retry next run): ${String((e && e.code) || 'error')}`);
    return true;
  }
}

const why = (e) => String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 300);
const mailer = () => { const cfg = loadMailConfig(); return { cfg, sendMail: async (msg) => (await transportOnce(cfg)).sendMail(msg) }; };

// Group pick emails. sw = config/email (cached up to 5 min), cfg0 = config/draft read once this run.
async function groupMailStep(sw, cfg0) {
  try {
    const { cfg, sendMail } = mailer();
    const gio = { ...makeGroupMailIo(db), getSwitch: async () => sw, getConfig: async () => cfg0 };
    const m = await runGroupMail(gio, { sendMail }, { from: cfg.from, to: cfg.to, siteUrl: cfg.siteUrl });
    if (m.status !== 'idle') console.log(`[${stamp()}] group mail: ${m.status}; emails sent=${m.sent}${m.error ? '; error=' + m.error : ''}`);
    return m.status;
  } catch (e) {
    console.error(`[${stamp()}] group mail FAILED (will retry next run): ${why(e)}`);
    return 'retry';
  }
}

// "You're on the clock" emails. Runs after the clock step, so a pick auto-drafted in the same run is not emailed.
async function clockMailStep(sw, cfg0) {
  try {
    const { cfg, sendMail } = mailer();
    const base = makeClockMailIo(db, { from: cfg.from, sendMail });
    let first = true; // the step reads the draft twice: the first is this run's shared read, the second is a fresh re-check
    const cm = { ...base, getSwitch: async () => sw, getConfig: async () => (first ? ((first = false), cfg0) : base.getConfig()) };
    const r = await failFast(processClockMail(cm, { siteUrl: cfg.siteUrl, log: (m) => console.log(`[${stamp()}] clock mail ${m}`) }), 60000, 'The on-the-clock email step');
    if (!['off', 'idle', 'done'].includes(r.status)) console.log(`[${stamp()}] clock mail: ${r.status}; emails sent=${r.sent}`);
    return r.status;
  } catch (e) {
    console.error(`[${stamp()}] clock mail FAILED (will retry next run): ${why(e)}`);
    return 'retry';
  }
}

// Auto-draft list warnings (one full load only when the pick on the clock changes). See tools/listwarn.mjs.
async function listWarnStep(sw, clockSw, cfg0) {
  try {
    const { cfg, sendMail } = mailer();
    const lw = { ...makeListWarnIo(db, { from: cfg.from, sendMail, loadFull: () => io.loadFull() }), getSwitch: async () => sw, getClockSwitch: async () => clockSw, getConfig: async () => cfg0 };
    const r = await failFast(processListWarn(lw, { siteUrl: cfg.siteUrl, log: (m) => console.log(`[${stamp()}] list warning ${m}`) }), 60000, 'The list warning step');
    if (!['off', 'idle', 'done'].includes(r.status)) console.log(`[${stamp()}] list warnings: ${r.status}; emails sent=${r.sent}`);
    return r.status;
  } catch (e) {
    console.error(`[${stamp()}] list warning FAILED (will retry next run): ${why(e)}`);
    return 'retry';
  }
}

// Owner invites from the Owners screen (alternative to temporary passwords). Mail settings are only loaded when an
// invite is waiting. Returns true while one is still being worked on.
async function inviteStep() {
  try {
    const pending = await db.collection('invites').where('state', 'in', ['pending', 'sending']).limit(1).get();
    if (pending.empty) return false;
    const { cfg, sendMail } = mailer();
    const inv = makeInviteIo(db, getAuth(app), { from: cfg.from, sendMail });
    const r = await failFast(processInvites(inv, { siteUrl: cfg.siteUrl, log: (m) => console.log(`[${stamp()}] invite ${m}`) }), 60000, 'The invite step');
    console.log(`[${stamp()}] invites: sent=${r.sent} failed=${r.failed} retry=${r.retry} busy=${r.busy}`);
    return r.retry + r.busy > 0;
  } catch (e) {
    console.error(`[${stamp()}] invite step FAILED (will retry next run): ${why(e)}`);
    return true;
  }
}

// Which side steps run this minute is decided by tools/ticker-plan.mjs, remembered in a small file on this PC.
// The GitHub Actions ticker keeps no files, so there every step runs on every run (it only runs every ~5 minutes).
const STATE_FILE = join(homedir(), '.tbbl', 'ticker-state.json');
const loadState = () => { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return null; } };
const saveState = (st) => { try { writeFileSync(STATE_FILE, JSON.stringify(st)); } catch { /* next run just does more */ } };

async function sideSteps() {
  const now = Date.now();
  const cfg0 = data(await db.doc('config/draft').get());
  const sig = cfg0 ? `${cfg0.status}:${cfg0.currentPick}` : 'none';
  const st = loadState();
  const plan = planRun(st, { now, sig });
  let sw = st && st.switches;
  const slow = plan.slow || !sw;
  if (slow) {
    const [e, c, l] = await Promise.all(['config/email', 'config/clockEmail', 'config/listWarn'].map((p) => db.doc(p).get()));
    sw = { group: data(e), clock: data(c), list: data(l) };
  }
  const due = (slow ? planRun(null, { now, sig }) : plan).due({
    groupEmails: !!(sw.group && sw.group.groupEmails === true),
    clockEmails: !!(sw.clock && sw.clock.clockEmails === true),
    listWarnings: !!(sw.list && sw.list.listWarnings === true),
  });
  const r = {};
  if (due.group) r.group = await groupMailStep(sw.group, cfg0);
  if (due.clock) r.clock = await clockMailStep(sw.clock, cfg0);
  if (due.list) r.list = await listWarnStep(sw.list, sw.clock, cfg0);
  if (due.password) r.pw = await passwordStep();
  if (due.invites) r.inv = await inviteStep();
  saveState(nextState(st, { now, sig, slow, switches: sw, r }));
}

let failed = false;
try {
  const r = await failFast(runTicker(io), 60000, 'The ticker');
  console.log(`[${stamp()}] ticker ok: ${r.ran ? 'worked' : 'nothing due'}; steps=${r.steps.join(',') || 'none'}; conflicts=${r.conflicts}; notices=${r.notices.length}`);
} catch (e) {
  failed = true;
  console.error(`[${stamp()}] ticker FAILED: ${e && e.message ? e.message : e}`);
}
// The email, password and invite steps run either way (a clock problem does not stop them, and the reverse).
try { await sideSteps(); } catch (e) { console.error(`[${stamp()}] side steps FAILED (will retry next run): ${why(e)}`); }
process.exit(failed ? 1 : 0);
