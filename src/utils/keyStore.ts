import { generateNodeIdentity, type NodeCryptoIdentity } from '../shared/p2pCrypto.ts';

const DB_NAME = 'pocketgrid-identity';
const STORE_NAME = 'keys';
const IDENTITY_KEY = 'device-identity-v1';

interface StoredIdentityRecord {
  version: 2;
  signingPublicJwk: JsonWebKey;
  signingPrivateKey: CryptoKey;
  ecdhPublicJwk: JsonWebKey;
  ecdhPrivateKey: CryptoKey;
  fingerprint: string;
}

export interface LoadedNodeIdentity {
  identity: NodeCryptoIdentity | null;
  persisted: boolean;
  notice: string | null;
}

function openIdentityDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

async function readRecord(db: IDBDatabase): Promise<StoredIdentityRecord | null> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(IDENTITY_KEY);
    req.onsuccess = () => {
      const val = req.result as StoredIdentityRecord | undefined;
      if (
        val &&
        val.version === 2 &&
        val.signingPrivateKey instanceof CryptoKey &&
        val.ecdhPrivateKey instanceof CryptoKey &&
        val.signingPublicJwk &&
        val.ecdhPublicJwk &&
        typeof val.fingerprint === 'string' &&
        val.fingerprint.length === 64
      ) {
        resolve(val);
      } else {
        resolve(null);
      }
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to read identity'));
  });
}

async function writeRecord(db: IDBDatabase, record: StoredIdentityRecord): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(record, IDENTITY_KEY);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('Failed to persist identity'));
  });
}

export async function loadOrCreateNodeIdentity(): Promise<LoadedNodeIdentity> {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    return {
      identity: null,
      persisted: false,
      notice:
        'Web Crypto SubtleCrypto is unavailable in this insecure context; cryptographic peer pairing is disabled.',
    };
  }

  let db: IDBDatabase | null = null;
  try {
    db = await openIdentityDb();
    const existing = await readRecord(db);
    if (existing) {
      return {
        identity: {
          signingPublicJwk: existing.signingPublicJwk,
          signingPrivateKey: existing.signingPrivateKey,
          ecdhPublicJwk: existing.ecdhPublicJwk,
          ecdhPrivateKey: existing.ecdhPrivateKey,
          fingerprint: existing.fingerprint,
        },
        persisted: true,
        notice: null,
      };
    }
  } catch {
    db = null;
  }

  try {
    // Non-extractable private keys stored cleanly via IndexedDB structured cloning
    const generated = await generateNodeIdentity({ extractable: false });
    if (db) {
      try {
        await writeRecord(db, {
          version: 2,
          signingPublicJwk: generated.signingPublicJwk,
          signingPrivateKey: generated.signingPrivateKey,
          ecdhPublicJwk: generated.ecdhPublicJwk,
          ecdhPrivateKey: generated.ecdhPrivateKey,
          fingerprint: generated.fingerprint,
        });
        return { identity: generated, persisted: true, notice: null };
      } catch {
        // Fall through to ephemeral notice
      } finally {
        db.close();
      }
    }

    return {
      identity: generated,
      persisted: false,
      notice: 'IndexedDB storage is unavailable; pairing key fingerprint is ephemeral for this tab.',
    };
  } catch {
    return {
      identity: null,
      persisted: false,
      notice: 'Failed to initialize cryptographic pairing keys in this browser context.',
    };
  }
}
