// firebase-admin side of the Auto-draft list warnings (logic and tests: listwarn.mjs).
const clean = (o) => JSON.parse(JSON.stringify(o));
const data = (s) => (s.exists ? s.data() : null);

/** loadFull: the ticker's own full loader (config, picks, players, removed, queues). */
export function makeListWarnIo(db, { sendMail, from, loadFull }) {
  return {
    async getSwitch() { return data(await db.doc('config/listWarn').get()); },
    async getClockSwitch() { return data(await db.doc('config/clockEmail').get()); },
    async getConfig() { return data(await db.doc('config/draft').get()); },
    loadFull,
    async getOwner(email) { return data(await db.doc(`owners/${email}`).get()); },
    txState(fn) {
      const ref = db.doc('listWarn/state');
      return db.runTransaction(async (tx) => {
        const out = fn(data(await tx.get(ref)));
        if (out.write) tx.set(ref, clean(out.write));
        return out.result;
      });
    },
    send({ to, subject, text }) { return sendMail({ from, to, subject, text }); },
  };
}
