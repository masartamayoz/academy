/**
 * Zero-destructive Firestore Export Script (Run manually by Admin with Service Account before Deploy)
 * Usage:
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/sa.json node scripts/export-firestore-backup.mjs
 *
 * Security Warning:
 * - Output contains sensitive user data (PII). Never commit backups to Git or share publicly.
 * - Never prints passwords or secrets to stdout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const admin = require('../functions/node_modules/firebase-admin');

const COLLECTIONS = [
  'users',
  'parentChildren',
  'groups',
  'teacherSessions',
  'attendance',
  'videos',
  'wallets',
  'receipts',
  'payoutRequests',
  'messages',
  'contentAccessRules',
  'freeOfferRules',
  'contacts',
  'transactions',
];

async function runExport() {
  if (!admin.apps.length) {
    admin.initializeApp();
  }
  const db = admin.firestore();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(process.cwd(), 'backups', `firestore-export-${timestamp}`);
  fs.mkdirSync(outDir, { recursive: true });

  const summary = {};
  for (const coll of COLLECTIONS) {
    const snap = await db.collection(coll).get();
    const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    fs.writeFileSync(path.join(outDir, `${coll}.json`), JSON.stringify(docs, null, 2), 'utf8');
    summary[coll] = docs.length;
  }

  // Also export Firebase Auth metadata (UID, email, phoneNumber, customClaims - NO password hashes)
  const authUsers = [];
  let nextPageToken;
  do {
    const res = await admin.auth().listUsers(1000, nextPageToken);
    for (const u of res.users) {
      authUsers.push({
        uid: u.uid,
        email: u.email || null,
        emailVerified: u.emailVerified,
        phoneNumber: u.phoneNumber || null,
        disabled: u.disabled,
        customClaims: u.customClaims || null,
        providerData: u.providerData.map((p) => p.providerId),
      });
    }
    nextPageToken = res.pageToken;
  } while (nextPageToken);

  fs.writeFileSync(path.join(outDir, `_auth_users_metadata.json`), JSON.stringify(authUsers, null, 2), 'utf8');
  console.log('Export completed successfully (no secrets printed):', {
    outputDirectory: outDir,
    collections: summary,
    authUsersCount: authUsers.length,
  });
}

runExport().catch((err) => {
  console.error('Export failed:', err.message);
  process.exit(1);
});
