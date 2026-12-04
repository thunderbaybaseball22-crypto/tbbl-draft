// Slows down a browser's clock step that keeps failing (the rules refuse it, or another browser keeps winning).
// Without this each open page retried about once a second, and every try costs Firestore reads.
// The first retries stay quick (a skip may be refused for a second or two because of clock differences).
const STEPS_MS = [2000, 5000, 15000, 30000, 60000, 120000];
export const MAX_MS = 5 * 60000;

/** Wait before try number `failures + 1` of the same step (failures = how many tries already failed). */
export function retryDelayMs(failures) {
  if (!failures || failures < 1) return 0;
  return failures <= STEPS_MS.length ? STEPS_MS[failures - 1] : MAX_MS;
}

/** Tracks one step (same kind on the same pick). A different step, or a success, starts again from zero. */
export function makeBackoff() {
  let key = null, failures = 0, until = 0;
  return {
    /** true if the step with this key may be tried now */
    ready(k, now) { if (k !== key) { key = k; failures = 0; until = 0; } return now >= until; },
    failed(k, now) { if (k !== key) { key = k; failures = 0; } failures += 1; until = now + retryDelayMs(failures); },
    succeeded() { key = null; failures = 0; until = 0; },
    state() { return { key, failures, until }; },
  };
}
