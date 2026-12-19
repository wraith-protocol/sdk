import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { KeyVault, VAULT_ENVELOPE_VERSION, zeroize } from '../../src/vault';
import { buildEntryAad, buildMetaAad } from '../../src/vault/envelope';
import goldenVectors from './golden-vectors.json';

type Listener = (...args: any[]) => void;

function createEventTarget() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    addEventListener(type: string, listener: Listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: Listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: { type: string }) {
      for (const listener of listeners.get(event.type) ?? []) {
        listener(event);
      }
    },
    clear() {
      listeners.clear();
    },
  };
}

async function openRawDb(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = (evt) => {
      const db = (evt.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('entries')) {
        db.createObjectStore('entries', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function seedRawVault(dbName: string, meta: unknown, entries: unknown[] = []): Promise<void> {
  const db = await openRawDb(dbName);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['meta', 'entries'], 'readwrite');
      if (meta !== null) {
        tx.objectStore('meta').put(meta);
      }
      for (const entry of entries) {
        tx.objectStore('entries').put(entry);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function readRawVault(dbName: string): Promise<{ meta: any; entries: Record<string, any> }> {
  const db = await openRawDb(dbName);
  try {
    const meta = await new Promise<any>((resolve, reject) => {
      const tx = db.transaction('meta', 'readonly');
      const req = tx.objectStore('meta').get('vault');
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
    const allEntries = await new Promise<any[]>((resolve, reject) => {
      const tx = db.transaction('entries', 'readonly');
      const req = tx.objectStore('entries').getAll();
      req.onsuccess = () => resolve(req.result ?? []);
      req.onerror = () => reject(req.error);
    });
    const entries: Record<string, any> = {};
    for (const entry of allEntries) {
      entries[entry.key] = entry;
    }
    return { meta, entries };
  } finally {
    db.close();
  }
}

function expectedGoldenPayload() {
  return {
    spendingKey: goldenVectors.expectedPayload.spendingKey,
    viewingKey: new Uint8Array([1, 2, 3, 4]),
    spendingScalar: BigInt(goldenVectors.expectedPayload.spendingScalar),
    createdAt: new Date(goldenVectors.expectedPayload.createdAt),
    nested: { label: goldenVectors.expectedPayload.nested.label },
  };
}

describe('KeyVault', () => {
  const originalIndexedDB = globalThis.indexedDB;
  const originalIDBKeyRange = globalThis.IDBKeyRange;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;

  let windowTarget: ReturnType<typeof createEventTarget> & Record<string, any>;
  let documentTarget: ReturnType<typeof createEventTarget> & Record<string, any>;

  beforeEach(() => {
    windowTarget = createEventTarget() as ReturnType<typeof createEventTarget> &
      Record<string, any>;
    documentTarget = createEventTarget() as ReturnType<typeof createEventTarget> &
      Record<string, any>;
    documentTarget.visibilityState = 'visible';

    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
    globalThis.window = windowTarget as any;
    globalThis.document = documentTarget as any;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    windowTarget?.clear?.();
    documentTarget?.clear?.();
    globalThis.indexedDB = originalIndexedDB;
    globalThis.IDBKeyRange = originalIDBKeyRange;
    globalThis.window = originalWindow as any;
    globalThis.document = originalDocument as any;
  });

  it('unlocks, stores, and retrieves structured key material', async () => {
    const vault = new KeyVault({
      dbName: 'wraith-vault-test',
      iterations: 1000,
      idleTimeoutMs: null,
    });

    const payload = {
      spendingKey: '0x1234',
      viewingKey: new Uint8Array([1, 2, 3, 4]),
      spendingScalar: 42n,
      nested: { label: 'primary' },
    };

    await vault.unlock('correct horse battery staple');
    await vault.put('alice', payload);

    const stored = await vault.get<typeof payload>('alice');
    expect(stored).toEqual(payload);
    expect(stored?.viewingKey).toBeInstanceOf(Uint8Array);
    expect(stored?.spendingScalar).toBe(42n);

    const metadata = await vault.getMetadata();
    expect(metadata).toMatchObject({
      version: VAULT_ENVELOPE_VERSION,
      authenticatedMetadata: true,
      serialization: 'json-v1',
      kdf: {
        algorithm: 'PBKDF2',
        hash: 'SHA-256',
        iterations: 1000,
        saltEncoding: 'base64',
        keyLengthBits: 256,
      },
      cipher: {
        algorithm: 'AES-GCM',
        ivLengthBytes: 12,
        tagLengthBits: 128,
      },
    });
    await vault.lock();
  });

  it('keeps ciphertext unreadable at rest with explicit v2 envelope metadata', async () => {
    const vault = new KeyVault({
      dbName: 'wraith-vault-test',
      iterations: 1000,
      idleTimeoutMs: null,
    });

    await vault.unlock('correct horse battery staple');
    await vault.put('alice', { hello: 'world' });

    const { meta, entries } = await readRawVault('wraith-vault-test');
    const raw = entries.alice;

    expect(meta.version).toBe(2);
    expect(meta.kdf).toMatchObject({
      algorithm: 'PBKDF2',
      hash: 'SHA-256',
      iterations: 1000,
      saltEncoding: 'base64',
      keyLengthBits: 256,
    });
    expect(meta.cipher).toEqual({
      algorithm: 'AES-GCM',
      ivLengthBytes: 12,
      tagLengthBits: 128,
    });
    expect(meta.serialization).toBe('json-v1');

    expect(raw.version).toBe(2);
    expect(raw.cipher).toEqual(meta.cipher);
    expect(raw.serialization).toBe('json-v1');
    expect(raw.ciphertext).not.toContain('world');
    expect(raw.ciphertext).not.toContain('hello');
    expect(raw.iv).toMatch(/^[A-Za-z0-9+/=]+$/);
    await vault.lock();
  });

  it('locks on blur and hides locked state from get/put', async () => {
    const vault = new KeyVault({
      dbName: 'wraith-vault-test',
      iterations: 1000,
      idleTimeoutMs: null,
    });

    await vault.unlock('correct horse battery staple');
    windowTarget.dispatchEvent({ type: 'blur' });
    await Promise.resolve();

    await expect(vault.get('alice')).rejects.toThrow('KeyVault is locked');
    await expect(vault.put('alice', { hello: 'world' })).rejects.toThrow('KeyVault is locked');
  });

  it('auto-locks after inactivity when configured', async () => {
    const vault = new KeyVault({
      dbName: 'wraith-vault-test',
      iterations: 1000,
      idleTimeoutMs: 10,
      lockOnBlur: false,
      lockOnVisibilityChange: false,
    });

    await vault.unlock('correct horse battery staple');
    await new Promise((resolve) => setTimeout(resolve, 25));

    await expect(vault.get('alice')).rejects.toThrow('KeyVault is locked');
    await vault.lock();
  });

  it('rejects wrong passphrases without mutating stored data', async () => {
    const vault = new KeyVault({
      dbName: 'wraith-vault-test',
      iterations: 1000,
      idleTimeoutMs: null,
    });

    await vault.unlock('correct horse battery staple');
    await vault.put('alice', { secret: 'keep-me' });
    await vault.lock();

    const before = await readRawVault('wraith-vault-test');

    const secondVault = new KeyVault({
      dbName: 'wraith-vault-test',
      iterations: 1000,
      idleTimeoutMs: null,
    });

    await expect(secondVault.unlock('wrong passphrase')).rejects.toThrow(
      'Unable to unlock KeyVault',
    );
    await expect(secondVault.get('alice')).rejects.toThrow('KeyVault is locked');
    await secondVault.lock();

    const after = await readRawVault('wraith-vault-test');
    expect(after).toEqual(before);
  });

  it('rejects non-browser environments at construction time', () => {
    const savedWindow = globalThis.window;
    const savedDocument = globalThis.document;
    const savedIndexedDB = globalThis.indexedDB;

    delete (globalThis as any).window;
    delete (globalThis as any).document;
    delete (globalThis as any).indexedDB;

    expect(() => new KeyVault()).toThrow('KeyVault is browser-only');

    globalThis.window = savedWindow as any;
    globalThis.document = savedDocument as any;
    globalThis.indexedDB = savedIndexedDB;
  });

  describe('golden vectors', () => {
    it('decrypts legacy v1 golden vector without rotation when rotateOnUnlock is false', async () => {
      const dbName = 'golden-v1-readonly';
      await seedRawVault(dbName, goldenVectors.legacyV1.meta, goldenVectors.legacyV1.entries);

      const vault = new KeyVault({
        dbName,
        iterations: 1000,
        rotateOnUnlock: false,
        idleTimeoutMs: null,
      });

      const metaBefore = await vault.getMetadata();
      expect(metaBefore?.version).toBe(1);
      expect(metaBefore?.authenticatedMetadata).toBe(false);

      await vault.unlock(goldenVectors.legacyV1.passphrase);
      const decrypted = await vault.get('alice');
      expect(decrypted).toEqual(expectedGoldenPayload());

      const rawAfter = await readRawVault(dbName);
      expect(rawAfter.meta).toEqual(goldenVectors.legacyV1.meta);
      await vault.lock();
    });

    it('decrypts and atomically rotates legacy v1 golden vector to v2 on unlock', async () => {
      const dbName = 'golden-v1-rotate';
      await seedRawVault(dbName, goldenVectors.legacyV1.meta, goldenVectors.legacyV1.entries);

      const vault = new KeyVault({
        dbName,
        iterations: 1500,
        idleTimeoutMs: null,
      });

      await vault.unlock(goldenVectors.legacyV1.passphrase);
      const decrypted = await vault.get('alice');
      expect(decrypted).toEqual(expectedGoldenPayload());

      const rawAfter = await readRawVault(dbName);
      expect(rawAfter.meta.version).toBe(2);
      expect(rawAfter.meta.kdf.iterations).toBe(1500);
      expect(rawAfter.meta.kdf.salt).not.toBe(goldenVectors.legacyV1.meta.salt);
      expect(rawAfter.entries.alice.version).toBe(2);
      expect(rawAfter.entries.alice.iv).not.toBe(goldenVectors.legacyV1.entries[0].iv);
      await vault.lock();

      // Re-open with a fresh KeyVault instance to confirm persistence.
      const reopened = new KeyVault({
        dbName,
        iterations: 1500,
        idleTimeoutMs: null,
      });
      await reopened.unlock(goldenVectors.legacyV1.passphrase);
      expect(await reopened.get('alice')).toEqual(expectedGoldenPayload());
      await reopened.lock();
    });

    it('decrypts v2 SHA-256 golden vector and matches canonical AAD bytes', async () => {
      const dbName = 'golden-v2-sha256';
      const vec = goldenVectors.envelopeV2Sha256;
      await seedRawVault(dbName, vec.meta, vec.entries);

      const metaAadText = new TextDecoder().decode(
        buildMetaAad({
          version: 2,
          kdf: vec.meta.kdf as any,
          cipher: vec.meta.cipher as any,
          serialization: 'json-v1',
        }),
      );
      expect(metaAadText).toBe(vec.metaAad);

      const entryAadText = new TextDecoder().decode(
        buildEntryAad(
          'alice',
          { version: 2, cipher: vec.meta.cipher as any, serialization: 'json-v1' },
          vec.meta.kdf as any,
        ),
      );
      expect(entryAadText).toBe(vec.entryAads.alice);

      const vault = new KeyVault({
        dbName,
        iterations: 1000,
        kdfHash: 'SHA-256',
        idleTimeoutMs: null,
      });

      await vault.unlock(vec.passphrase);
      expect(await vault.get('alice')).toEqual(expectedGoldenPayload());

      // No rotation should have occurred since parameters already match.
      const rawAfter = await readRawVault(dbName);
      expect(rawAfter.meta).toEqual(vec.meta);
      await vault.lock();
    });

    it('decrypts v2 SHA-512 golden vector with explicit KDF hash', async () => {
      const dbName = 'golden-v2-sha512';
      const vec = goldenVectors.envelopeV2Sha512;
      await seedRawVault(dbName, vec.meta, vec.entries);

      const vault = new KeyVault({
        dbName,
        iterations: 1500,
        kdfHash: 'SHA-512',
        idleTimeoutMs: null,
      });

      await vault.unlock(vec.passphrase);
      expect(await vault.get('alice')).toEqual(expectedGoldenPayload());
      await vault.lock();
    });
  });

  describe('authenticated metadata and failure modes', () => {
    it('fails safely when v2 metadata KDF parameters are altered', async () => {
      const base = goldenVectors.envelopeV2Sha256;

      // Altered iterations (valid integer, different from authenticated value)
      const tamperedIter = structuredClone(base.meta);
      tamperedIter.kdf.iterations = 1001;
      await seedRawVault('tamper-iter', tamperedIter, base.entries);
      const v1 = new KeyVault({ dbName: 'tamper-iter', iterations: 1001, idleTimeoutMs: null });
      await expect(v1.unlock(base.passphrase)).rejects.toThrow('Unable to unlock KeyVault');

      // Altered KDF hash
      const tamperedHash = structuredClone(base.meta);
      tamperedHash.kdf.hash = 'SHA-512';
      await seedRawVault('tamper-hash', tamperedHash, base.entries);
      const v2 = new KeyVault({
        dbName: 'tamper-hash',
        iterations: 1000,
        kdfHash: 'SHA-512',
        idleTimeoutMs: null,
      });
      await expect(v2.unlock(base.passphrase)).rejects.toThrow('Unable to unlock KeyVault');

      // Altered salt
      const tamperedSalt = structuredClone(base.meta);
      tamperedSalt.kdf.salt = goldenVectors.envelopeV2Sha512.meta.kdf.salt;
      await seedRawVault('tamper-salt', tamperedSalt, base.entries);
      const v3 = new KeyVault({ dbName: 'tamper-salt', iterations: 1000, idleTimeoutMs: null });
      await expect(v3.unlock(base.passphrase)).rejects.toThrow('Unable to unlock KeyVault');

      // Altered serialization
      const tamperedSer = structuredClone(base.meta) as any;
      tamperedSer.serialization = 'cbor-v1';
      await seedRawVault('tamper-ser', tamperedSer, base.entries);
      const v4 = new KeyVault({ dbName: 'tamper-ser', iterations: 1000, idleTimeoutMs: null });
      await expect(v4.unlock(base.passphrase)).rejects.toThrow(
        'Unsupported vault serialization format',
      );
    });

    it('rejects v2-to-v1 downgrade attempts on metadata and entries', async () => {
      const base = goldenVectors.envelopeV2Sha256;

      // Strip version & v2 fields to mimic legacy v1 (AAD mismatch defeats downgrade)
      const downgradedMeta = {
        key: 'vault',
        salt: base.meta.kdf.salt,
        iterations: base.meta.kdf.iterations,
        checkIv: base.meta.checkIv,
        checkCiphertext: base.meta.checkCiphertext,
      };
      await seedRawVault('downgrade-meta', downgradedMeta, base.entries);
      const v1 = new KeyVault({
        dbName: 'downgrade-meta',
        iterations: 1000,
        rotateOnUnlock: false,
        idleTimeoutMs: null,
      });
      await expect(v1.unlock(base.passphrase)).rejects.toThrow('Unable to unlock KeyVault');

      // Downgrade an entry inside a valid v2 vault
      const downgradedEntry = {
        key: 'alice',
        iv: base.entries[0].iv,
        ciphertext: base.entries[0].ciphertext,
      };
      await seedRawVault('downgrade-entry', base.meta, [downgradedEntry]);
      const v2 = new KeyVault({
        dbName: 'downgrade-entry',
        iterations: 1000,
        idleTimeoutMs: null,
      });
      await v2.unlock(base.passphrase);
      await expect(v2.get('alice')).rejects.toThrow('Vault entry envelope version mismatch');
      await v2.lock();
    });

    it('rejects entry ciphertext swapped under a different key label (AAD binding)', async () => {
      const base = goldenVectors.envelopeV2Sha256;
      const swappedEntry = { ...base.entries[0], key: 'bob' };
      await seedRawVault('swap-entry', base.meta, [swappedEntry]);

      const vault = new KeyVault({
        dbName: 'swap-entry',
        iterations: 1000,
        idleTimeoutMs: null,
      });
      await vault.unlock(base.passphrase);
      await expect(vault.get('bob')).rejects.toThrow();
      await vault.lock();
    });

    it('rejects truncated ciphertext and invalid IVs safely', async () => {
      const base = goldenVectors.envelopeV2Sha256;

      // Truncated checkCiphertext below GCM tag minimum (< 17 bytes)
      const shortCheck = structuredClone(base.meta);
      shortCheck.checkCiphertext = 'AAAA';
      await seedRawVault('trunc-check-short', shortCheck, base.entries);
      const v1 = new KeyVault({
        dbName: 'trunc-check-short',
        iterations: 1000,
        idleTimeoutMs: null,
      });
      await expect(v1.unlock(base.passphrase)).rejects.toThrow('truncated or malformed');

      // Truncated entry ciphertext (both below minimum and mid-payload)
      const shortEntry = { ...base.entries[0], ciphertext: 'AAAA' };
      const midTruncatedEntry = {
        ...base.entries[0],
        key: 'mid',
        ciphertext: base.entries[0].ciphertext.slice(0, 40),
      };
      await seedRawVault('trunc-entry', base.meta, [shortEntry, midTruncatedEntry]);
      const v2 = new KeyVault({ dbName: 'trunc-entry', iterations: 1000, idleTimeoutMs: null });
      await v2.unlock(base.passphrase);
      await expect(v2.get('alice')).rejects.toThrow('truncated or malformed');
      await expect(v2.get('mid')).rejects.toThrow();
      await v2.lock();

      // Truncated IV
      const shortIv = structuredClone(base.meta);
      shortIv.checkIv = 'AAAA';
      await seedRawVault('trunc-iv', shortIv, base.entries);
      const v3 = new KeyVault({ dbName: 'trunc-iv', iterations: 1000, idleTimeoutMs: null });
      await expect(v3.unlock(base.passphrase)).rejects.toThrow('Invalid vault IV length');
    });

    it('rejects unsupported envelope versions cleanly', async () => {
      const base = goldenVectors.envelopeV2Sha256;

      for (const badVersion of [0, 3, 99, '2']) {
        const dbName = `unsupported-ver-${String(badVersion)}`;
        const badMeta = { ...structuredClone(base.meta), version: badVersion };
        await seedRawVault(dbName, badMeta, base.entries);
        const vault = new KeyVault({ dbName, iterations: 1000, idleTimeoutMs: null });
        await expect(vault.unlock(base.passphrase)).rejects.toThrow(
          'Unsupported vault envelope version',
        );
      }

      const badEntry = { ...base.entries[0], version: 3 };
      await seedRawVault('unsupported-entry-ver', base.meta, [badEntry]);
      const vault = new KeyVault({
        dbName: 'unsupported-entry-ver',
        iterations: 1000,
        idleTimeoutMs: null,
      });
      await vault.unlock(base.passphrase);
      await expect(vault.get('alice')).rejects.toThrow('Unsupported vault envelope version');
      await vault.lock();
    });
  });

  describe('atomic rotation and interrupted rotation safety', () => {
    it('rotates on unlock when KDF iterations or hash upgrade', async () => {
      const dbName = 'rotate-kdf-upgrade';
      const vault1 = new KeyVault({
        dbName,
        iterations: 1000,
        kdfHash: 'SHA-256',
        idleTimeoutMs: null,
      });
      await vault1.unlock('passphrase-1');
      await vault1.put('alice', { k: 'v1' });
      await vault1.put('bob', { k: 'v2' });
      await vault1.lock();

      const before = await readRawVault(dbName);

      const vault2 = new KeyVault({
        dbName,
        iterations: 2000,
        kdfHash: 'SHA-512',
        idleTimeoutMs: null,
      });
      await vault2.unlock('passphrase-1');

      expect(await vault2.get('alice')).toEqual({ k: 'v1' });
      expect(await vault2.get('bob')).toEqual({ k: 'v2' });
      await vault2.lock();

      const after = await readRawVault(dbName);
      expect(after.meta.kdf.iterations).toBe(2000);
      expect(after.meta.kdf.hash).toBe('SHA-512');
      expect(after.meta.kdf.salt).not.toBe(before.meta.kdf.salt);
      expect(after.entries.alice.iv).not.toBe(before.entries.alice.iv);
      expect(after.entries.bob.iv).not.toBe(before.entries.bob.iv);
    });

    it('supports explicit passphrase and parameter rotation via rotate()', async () => {
      const dbName = 'explicit-rotate';
      const vault = new KeyVault({
        dbName,
        iterations: 1000,
        idleTimeoutMs: null,
      });
      await vault.unlock('old-passphrase');
      await vault.put('alice', { spendingKey: new Uint8Array([9, 8, 7]) });

      await vault.rotate('old-passphrase', {
        newPassphrase: 'new-passphrase',
        iterations: 1500,
        kdfHash: 'SHA-512',
      });

      // Still unlocked with the rotated key
      expect(await vault.get('alice')).toEqual({ spendingKey: new Uint8Array([9, 8, 7]) });
      await vault.lock();

      const reopened = new KeyVault({
        dbName,
        iterations: 1500,
        kdfHash: 'SHA-512',
        idleTimeoutMs: null,
      });
      await expect(reopened.unlock('old-passphrase')).rejects.toThrow('Unable to unlock KeyVault');
      await reopened.unlock('new-passphrase');
      expect(await reopened.get('alice')).toEqual({ spendingKey: new Uint8Array([9, 8, 7]) });
      await reopened.lock();
    });

    it('preserves the last valid copy when rotation is interrupted mid-transaction', async () => {
      const dbName = 'interrupted-rotation';
      await seedRawVault(dbName, goldenVectors.legacyV1.meta, goldenVectors.legacyV1.entries);
      const before = await readRawVault(dbName);

      // Intercept the multi-store readwrite transaction and abort it after meta.put()
      const origOpen = indexedDB.open.bind(indexedDB);
      vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
        const req = origOpen(name, version);
        const origAddListener = req.addEventListener.bind(req);
        let hooked = false;
        const hookDb = () => {
          if (hooked || !req.result) return;
          hooked = true;
          const db = req.result;
          const origTx = db.transaction.bind(db);
          db.transaction = ((storeNames: any, mode?: IDBTransactionMode, options?: any) => {
            const tx = origTx(storeNames, mode, options);
            if (Array.isArray(storeNames) && mode === 'readwrite') {
              const origObjectStore = tx.objectStore.bind(tx);
              tx.objectStore = (storeName: string) => {
                const store = origObjectStore(storeName);
                if (storeName === 'meta') {
                  const origPut = store.put.bind(store);
                  store.put = ((val: any, key?: any) => {
                    const putReq = origPut(val, key);
                    // Simulate crash / interruption right after meta write, before commit
                    tx.abort();
                    return putReq;
                  }) as any;
                }
                return store;
              };
            }
            return tx;
          }) as any;
        };
        origAddListener('success', hookDb);
        return req;
      });

      const vault = new KeyVault({
        dbName,
        iterations: 2000,
        idleTimeoutMs: null,
      });

      await expect(vault.unlock(goldenVectors.legacyV1.passphrase)).rejects.toThrow();
      await expect(vault.get('alice')).rejects.toThrow('KeyVault is locked');
      await vault.lock();

      vi.restoreAllMocks();

      // The last valid copy must be completely intact!
      const afterAbort = await readRawVault(dbName);
      expect(afterAbort).toEqual(before);

      // Subsequent unlock succeeds cleanly using the preserved copy.
      const recoveryVault = new KeyVault({
        dbName,
        iterations: 2000,
        idleTimeoutMs: null,
      });
      await recoveryVault.unlock(goldenVectors.legacyV1.passphrase);
      expect(await recoveryVault.get('alice')).toEqual(expectedGoldenPayload());
      await recoveryVault.lock();
    });

    it('never modifies stored data if replacement authentication fails or an entry is corrupt', async () => {
      const dbName = 'corrupt-entry-rotation';
      const base = goldenVectors.envelopeV2Sha256;
      const corruptEntry = {
        ...base.entries[0],
        key: 'corrupt',
        ciphertext: base.entries[0].ciphertext.slice(0, 40),
      };
      await seedRawVault(dbName, base.meta, [base.entries[0], corruptEntry]);
      const before = await readRawVault(dbName);

      const vault = new KeyVault({
        dbName,
        iterations: 2000,
        idleTimeoutMs: null,
      });

      await expect(vault.unlock(base.passphrase)).rejects.toThrow();
      await vault.lock();

      const after = await readRawVault(dbName);
      expect(after).toEqual(before);
    });

    it('retries rotation when a concurrent put() runs after getAll() so every entry remains readable', async () => {
      const dbName = 'concurrent-put-during-rotation';
      const vault = new KeyVault({
        dbName,
        iterations: 1000,
        idleTimeoutMs: null,
      });

      await vault.unlock('passphrase-1');
      await vault.put('alice', { label: 'original-alice', bytes: new Uint8Array([1, 2, 3]) });

      let releaseRotation!: () => void;
      const rotationPaused = new Promise<void>((resolve) => {
        const origDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
        let pausedOnce = false;
        let deriveCalls = 0;

        vi.spyOn(crypto.subtle, 'deriveKey').mockImplementation((async (...args: any[]) => {
          deriveCalls += 1;
          // Call 1: authenticate currentPassphrase; Call 2: derive nextKey AFTER getAll()
          if (!pausedOnce && deriveCalls === 2) {
            pausedOnce = true;
            resolve();
            await new Promise<void>((resume) => {
              releaseRotation = resume;
            });
          }
          return (origDeriveKey as any)(...args);
        }) as any);
      });

      const rotatePromise = vault.rotate('passphrase-1', {
        newPassphrase: 'passphrase-2',
        iterations: 1500,
        kdfHash: 'SHA-512',
      });

      await rotationPaused;

      // Concurrent put() while rotation is paused after getAll()
      await vault.put('bob', { label: 'concurrent-bob', bytes: new Uint8Array([7, 8, 9]) });

      releaseRotation();
      await rotatePromise;
      vi.restoreAllMocks();

      // Both entries must be readable under the rotated session
      expect(await vault.get('alice')).toEqual({
        label: 'original-alice',
        bytes: new Uint8Array([1, 2, 3]),
      });
      expect(await vault.get('bob')).toEqual({
        label: 'concurrent-bob',
        bytes: new Uint8Array([7, 8, 9]),
      });
      await vault.lock();

      // Fresh instance must unlock with the rotated passphrase and decrypt every entry
      const reopened = new KeyVault({
        dbName,
        iterations: 1500,
        kdfHash: 'SHA-512',
        idleTimeoutMs: null,
      });
      await reopened.unlock('passphrase-2');
      expect(await reopened.get('alice')).toEqual({
        label: 'original-alice',
        bytes: new Uint8Array([1, 2, 3]),
      });
      expect(await reopened.get('bob')).toEqual({
        label: 'concurrent-bob',
        bytes: new Uint8Array([7, 8, 9]),
      });
      await reopened.lock();
    });

    it('prevents a pending unlock() from restoring an unlocked session when lock() or blur occurs mid-flight', async () => {
      const dbName = 'unlock-lock-race';
      const setupVault = new KeyVault({
        dbName,
        iterations: 1000,
        idleTimeoutMs: null,
      });
      await setupVault.unlock('passphrase-1');
      await setupVault.put('alice', { secret: 'value' });
      await setupVault.lock();

      for (const trigger of ['lock', 'blur'] as const) {
        let releaseDerive!: () => void;
        let deriveStarted!: () => void;
        const derivePaused = new Promise<void>((resolve) => {
          deriveStarted = resolve;
        });

        const origDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
        vi.spyOn(crypto.subtle, 'deriveKey').mockImplementation((async (...args: any[]) => {
          deriveStarted();
          await new Promise<void>((resume) => {
            releaseDerive = resume;
          });
          return (origDeriveKey as any)(...args);
        }) as any);

        const vault = new KeyVault({
          dbName,
          iterations: 1000,
          idleTimeoutMs: null,
        });

        const unlockPromise = vault.unlock('passphrase-1');
        await derivePaused;

        if (trigger === 'lock') {
          await vault.lock();
        } else {
          windowTarget.dispatchEvent({ type: 'blur' });
          await Promise.resolve();
        }

        releaseDerive();
        await expect(unlockPromise).rejects.toThrow(
          'KeyVault was locked while unlock was in progress',
        );
        await expect(vault.get('alice')).rejects.toThrow('KeyVault is locked');
        await expect(vault.put('alice', { secret: 'overwrite' })).rejects.toThrow(
          'KeyVault is locked',
        );

        vi.restoreAllMocks();
      }
    });

    it('prevents a pending rotate() from restoring an unlocked session when blur or lock() occurs mid-flight', async () => {
      const dbName = 'rotate-blur-race';
      const vault = new KeyVault({
        dbName,
        iterations: 1000,
        idleTimeoutMs: null,
      });
      await vault.unlock('passphrase-1');
      await vault.put('alice', { secret: 'keep-intact' });

      let releaseDerive!: () => void;
      let deriveStarted!: () => void;
      const derivePaused = new Promise<void>((resolve) => {
        deriveStarted = resolve;
      });

      const origDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
      let deriveCalls = 0;
      vi.spyOn(crypto.subtle, 'deriveKey').mockImplementation((async (...args: any[]) => {
        deriveCalls += 1;
        if (deriveCalls === 2) {
          deriveStarted();
          await new Promise<void>((resume) => {
            releaseDerive = resume;
          });
        }
        return (origDeriveKey as any)(...args);
      }) as any);

      const rotatePromise = vault.rotate('passphrase-1', {
        newPassphrase: 'passphrase-2',
        iterations: 1500,
      });

      await derivePaused;
      windowTarget.dispatchEvent({ type: 'blur' });
      await Promise.resolve();
      releaseDerive();

      await expect(rotatePromise).rejects.toThrow(
        'KeyVault was locked while rotation was in progress',
      );
      await expect(vault.get('alice')).rejects.toThrow('KeyVault is locked');
      vi.restoreAllMocks();

      // Original vault copy remains intact and unlockable with the original passphrase.
      const verifyVault = new KeyVault({
        dbName,
        iterations: 1000,
        idleTimeoutMs: null,
      });
      await verifyVault.unlock('passphrase-1');
      expect(await verifyVault.get('alice')).toEqual({ secret: 'keep-intact' });
      await verifyVault.lock();
    });
  });

  describe('secret buffer clearing', () => {
    it('zeroizes Uint8Array and ArrayBuffer in place', () => {
      const u8 = new Uint8Array([1, 2, 3, 4, 5]);
      zeroize(u8);
      expect(Array.from(u8)).toEqual([0, 0, 0, 0, 0]);

      const ab = new ArrayBuffer(4);
      new Uint8Array(ab).set([9, 8, 7, 6]);
      zeroize(ab);
      expect(Array.from(new Uint8Array(ab))).toEqual([0, 0, 0, 0]);
    });

    it('clears passphrase, plaintext, and decrypted secret buffers after crypto operations', async () => {
      const observedPassphraseBuffers: Uint8Array[] = [];
      const observedEncryptPlaintexts: Uint8Array[] = [];
      const observedDecryptOutputs: ArrayBuffer[] = [];

      const origImportKey = crypto.subtle.importKey.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, 'importKey').mockImplementation((async (
        format: any,
        keyData: any,
        ...rest: any[]
      ) => {
        if (format === 'raw' && keyData instanceof Uint8Array) {
          observedPassphraseBuffers.push(keyData);
        }
        return (origImportKey as any)(format, keyData, ...rest);
      }) as any);

      const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, 'encrypt').mockImplementation((async (
        alg: any,
        key: any,
        data: any,
      ) => {
        if (data instanceof Uint8Array) {
          observedEncryptPlaintexts.push(data);
        }
        return origEncrypt(alg, key, data);
      }) as any);

      const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, 'decrypt').mockImplementation((async (
        alg: any,
        key: any,
        data: any,
      ) => {
        const result = await origDecrypt(alg, key, data);
        observedDecryptOutputs.push(result);
        return result;
      }) as any);

      const vault = new KeyVault({
        dbName: 'zeroize-test',
        iterations: 1000,
        idleTimeoutMs: null,
      });

      await vault.unlock('super secret passphrase');
      await vault.put('alice', { secret: 'top-secret-key-material' });
      const fetched = await vault.get<{ secret: string }>('alice');
      expect(fetched).toEqual({ secret: 'top-secret-key-material' });
      await vault.lock();

      // Also verify passphrase buffer is cleared on failed unlock
      const wrongVault = new KeyVault({
        dbName: 'zeroize-test',
        iterations: 1000,
        idleTimeoutMs: null,
      });
      await expect(wrongVault.unlock('wrong secret passphrase')).rejects.toThrow(
        'Unable to unlock KeyVault',
      );

      expect(observedPassphraseBuffers.length).toBeGreaterThanOrEqual(2);
      for (const buf of observedPassphraseBuffers) {
        expect(buf.every((b) => b === 0)).toBe(true);
      }

      expect(observedEncryptPlaintexts.length).toBeGreaterThanOrEqual(2);
      for (const buf of observedEncryptPlaintexts) {
        expect(buf.every((b) => b === 0)).toBe(true);
      }

      expect(observedDecryptOutputs.length).toBeGreaterThanOrEqual(2);
      for (const ab of observedDecryptOutputs) {
        expect(new Uint8Array(ab).every((b) => b === 0)).toBe(true);
      }
    });
  });
});
