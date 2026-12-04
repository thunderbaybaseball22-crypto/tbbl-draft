// Firebase initialisation (Firebase JS SDK 10.12.2 from the Google CDN, no build step).
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, memoryLocalCache } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

export const SDK = '10.12.2';

export async function initFirebase() {
  let cfg;
  try {
    cfg = (await import('./firebase-config.js')).default;
  } catch (e) {
    throw new Error('Missing public/js/firebase-config.js. Copy firebase-config.example.js to firebase-config.js and paste your Firebase web-app settings (see docs/SETUP-DEPLOY.md).');
  }
  if (!cfg || String(cfg.apiKey).startsWith('PASTE')) {
    throw new Error('firebase-config.js still contains the PASTE_ placeholders. See docs/SETUP-DEPLOY.md.');
  }
  const app = initializeApp(cfg);
  // Keep a copy of the data in this browser (IndexedDB), shared by its tabs. Reopening or refreshing the site then
  // reads only what changed instead of every pick and player again (Firestore bills unchanged documents only when a
  // listener has been away for more than 30 minutes). If the browser cannot store it (some private windows), the
  // copy is kept in memory only, as before.
  let db;
  try { db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); }
  catch { db = initializeFirestore(app, { localCache: memoryLocalCache() }); }
  return { app, cfg, auth: getAuth(app), db };
}
