// firebase-admin side of the "you're on the clock" emails (logic and tests: clockmail.mjs).
const clean = (o) => JSON.parse(JSON.stringify(o)); // drops undefined, which Firestore rejects
const data = (s) => (s.exists ? s.data() : null);

export function makeClockMailIo(db, { sendMail, from }) {
  return {
    async getSwitch() { return data(await db.doc('config/clockEmail').get()); },
    async getConfig() { return data(await db.doc('config/draft').get()); },
    async getPick(n) { return data(await db.doc(`picks/${n}`).get()); },
    async ownersOf(team) { return (await db.collection('owners').where('teams', 'array-contains', team).get()).docs.map((d) => d.data()); },
    txState(fn) {
      const ref = db.doc('clockMail/state');
      return db.runTransaction(async (tx) => {
        const out = fn(data(await tx.get(ref)));
        if (out.write) tx.set(ref, clean(out.write));
        return out.result;
      });
    },
    async noticeFor(email) { return data(await db.doc(`notices/${email}`).get()); },
    send({ to, subject, text }) { return sendMail({ from, to, subject, text }); },
  };
}
