import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, getApps, applicationDefault } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
const DATA_PATH = path.join(__dirname, 'data', 'ib-postings.json');

let firebaseConfig = null;
const cfgPath = path.join(__dirname, 'firebase-applet-config.json');
if (fs.existsSync(cfgPath)) {
  firebaseConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
}

let db = null;
let firestoreReady = false;

if (firebaseConfig?.projectId && firebaseConfig?.firestoreDatabaseId) {
  try {
    const adminApp = getApps().length
      ? getApps()[0]
      : initializeApp({
          credential: applicationDefault(),
          projectId: firebaseConfig.projectId
        });
    db = getFirestore(adminApp, firebaseConfig.firestoreDatabaseId);
    firestoreReady = true;
    console.log(`[init] Firebase Admin ready for ${firebaseConfig.projectId} / ${firebaseConfig.firestoreDatabaseId}`);
  } catch (err) {
    console.warn(`[init] Firebase Admin unavailable locally (${err.message}); using local JSON catalog.`);
  }
}

let memoryPostings = [];
let memoryMeta = {
  lastUpdatedAt: new Date().toISOString(),
  totalPostings: 0,
  openCount: 0
};

async function syncSeedToFirestore(postings, meta) {
  if (!firestoreReady || !db) return;
  try {
    const CHUNK = 400;
    for (let i = 0; i < postings.length; i += CHUNK) {
      const batch = db.batch();
      for (const p of postings.slice(i, i + CHUNK)) {
        batch.set(db.collection('postings').doc(p.id), p, { merge: true });
      }
      await batch.commit();
    }
    await db.collection('catalogMeta').doc('latest').set(meta, { merge: true });
    console.log(`[catalog] Synced ${postings.length} IB postings to Firestore.`);
  } catch (err) {
    console.error(`[catalog] Firestore sync failed: ${err.message}`);
  }
}

async function bootstrapCatalog() {
  const raw = fs.readFileSync(DATA_PATH, 'utf-8');
  memoryPostings = JSON.parse(raw);
  memoryMeta = {
    lastUpdatedAt: new Date().toISOString(),
    totalPostings: memoryPostings.length,
    openCount: memoryPostings.filter((p) => p.windowStatus === 'Open Now' || p.windowStatus === 'Rolling').length
  };
  syncSeedToFirestore(memoryPostings, memoryMeta).catch((err) => console.error('[catalog] bg error:', err.message));
}

const app = express();
app.use(express.json({ limit: '64kb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    totalPostings: memoryPostings.length,
    lastUpdatedAt: memoryMeta.lastUpdatedAt,
    firestoreReady
  });
});

app.get('/api/config', (_req, res) => {
  if (!firebaseConfig) {
    return res.status(503).json({ error: 'App configuration missing' });
  }
  res.json({
    apiKey: firebaseConfig.apiKey,
    authDomain: firebaseConfig.authDomain,
    projectId: firebaseConfig.projectId,
    storageBucket: firebaseConfig.storageBucket,
    messagingSenderId: firebaseConfig.messagingSenderId,
    appId: firebaseConfig.appId,
    firestoreDatabaseId: firebaseConfig.firestoreDatabaseId
  });
});

app.get('/api/postings', (_req, res) => {
  res.json({
    postings: memoryPostings,
    meta: memoryMeta
  });
});

app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

bootstrapCatalog().finally(() => {
  app.listen(PORT, HOST, () => {
    console.log(`IB Internship Tracker running at http://localhost:${PORT}`);
  });
});
