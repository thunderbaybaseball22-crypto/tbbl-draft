# Going live: the real draft site

The real draft runs in a **new, separate Firebase project**. Nothing from the test project (`tbbl-draft-test`) carries over: no test picks, logins, passwords, lists or audit log. Work through the parts in order and tick each box.

## A. Decisions first

- [ ] **Project ID** for the real site (becomes the address, e.g. `tbbl-draft` gives `https://tbbl-draft.web.app`; it cannot be changed later).
- [ ] **Owner emails** in `OwnerEmails.csv` are final. Check COL and NHH: the CSV has `casejud@yahoo.com` and `silberfein@yahoo.com`, the test site had the `@gmail.com` versions.
- [ ] **Real draft order file** (the current one is `2027TBBLDraftSchedule-TESTING.csv`), and the **hitters / pitchers rating files** are final.
- [ ] **Start date and time** (Eastern) and **clock length** (default 60 minutes).
- [ ] **Test site**: after the switch it stays online but is no longer looked after (no ticker, no new code). Tell the testers it is retired.

## B. Create the project (you, Firebase and Google Cloud consoles)

1. [ ] Firebase console > **Add project** with the chosen ID. Google Analytics off.
2. [ ] **Upgrade to Blaze** (bottom-left) and add a **budget alert** (Google Cloud console > Billing > Budgets & alerts, e.g. $5 with email alerts).
3. [ ] **Authentication** > Get started > **Email/Password** on (first toggle only).
4. [ ] **Firestore Database** > Create database > **production mode**, a US location.
5. [ ] **Authentication > Users > Add user**: thunderbaybaseball22@gmail.com with a password you choose (the commissioner login).
6. [ ] **Firestore > Start collection** `config`, document `admin`, field `email` (string) = `thunderbaybaseball22@gmail.com`.
7. [ ] **Project settings > General > Your apps > Web (`</>`)**: register an app (no Hosting checkbox). Copy the four values `apiKey`, `authDomain`, `projectId`, `appId` and send them to me.
8. [ ] **Project settings > Service accounts > Generate new private key**: save it in `Downloads` as `real-ticker-key.json` (for the ticker and tools on the PC). Do not email it or put it anywhere else.
9. [ ] Google Cloud console > IAM > **Service accounts** (the new project) > create `github-deploy` with roles **Firebase Admin** and **Service Usage Consumer** > Keys > Add key > JSON: save as `real-deploy-key.json` in `Downloads`.

## C. Switch the PC (me)

- [ ] Keep the test project's files outside the website folder: `.tbbl\test-project\` gets the test service-account key, the test `firebase-config.js`, the test password sheet and its log.
- [ ] `public/js/firebase-config.js` gets the real values (the ticker and the password tool also take the site link from it).
- [ ] `.tbbl\serviceAccount.json` becomes the real ticker key (`real-ticker-key.json`, then deleted from Downloads).
- [ ] `.tbbl\ticker-state.json` is deleted (it remembers the test project's switches).
- [ ] Check: the ticker log and `tools\send-temp-passwords.cmd` both report the real project ID.

## D. GitHub (you)

1. [ ] Repository > Settings > Secrets and variables > Actions: replace the secret **`FIREBASE_DEPLOY_KEY`** with the whole contents of `real-deploy-key.json`, then delete that file.
2. [ ] Replace the variable **`FIREBASE_WEB_CONFIG`** with the real values (I give you the exact line).
3. [ ] Run `git push` (or Actions > Deploy to Firebase > Run workflow). The run must say `Deploying to <real project ID>` and end green.
4. [ ] Open the real address, Ctrl+F5, sign in as commissioner: you see the Commissioner tab.

## E. Load the league (Commissioner tab, section 1)

1. [ ] **Draft order** CSV: Check, then Import.
2. [ ] **Owners** `OwnerEmails.csv`: Check (no warnings: every team has an owner), then Import.
3. [ ] **Temporary passwords**: `tools\send-temp-passwords.cmd --template` (a new sheet for the real owners), fill in a different password per team, `tools\send-temp-passwords.cmd` (check), then `--send`. Tell the owners first that it comes from thunderbaybaseball22@gmail.com and may land in spam, and that this is the real site address.
4. [ ] **Players**: the hitters and pitchers files, Check, then Import (once the first pick is made the pool is locked).
5. [ ] Firebase console > Authentication > Settings > User actions: **untick Enable create (sign-up)**. Authentication > Users shows 25 logins (24 owners and you).
6. [ ] Section 2: **start time** and **clock length**.

## F. Before the first pick

- [ ] Ticker running on the PC (Task Scheduler), sleep set to Never, Windows Update active hours cover 11 AM to 11 PM.
- [ ] Section 3b: decide on **group pick emails**, **"you're on the clock" emails** and **Auto-draft list warnings** (all start OFF).
- [ ] Section 3: **Real-draft lock ON** (blocks Restart and the re-imports that reset picks).
- [ ] GitHub variable **`DEPLOY_FROZEN` = `true`** (no code change can reach the site mid-draft; delete it to allow a fix).
- [ ] Delete `temp-passwords.csv` once every owner has chosen their own password (the Owners screen shows who still has a temporary one).
