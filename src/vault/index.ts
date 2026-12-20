import { UnsupportedCapabilityError, type UnsupportedCapabilityDetails } from '../base-error';
import {
  DEFAULT_KDF_HASH,
  DEFAULT_PBKDF2_ITERATIONS,
  VAULT_ENVELOPE_VERSION,
  buildEntryAad,
  buildMetaAad,
  constantTimeEqual,
  createV2MetaParams,
  decryptBytes,
  decryptJson,
  deriveAesKey,
  encryptBytes,
  encryptJson,
  isValidIterations,
  isValidKdfHash,
  needsRotation,
  parseVaultEntry,
  parseVaultMeta,
  toPublicMetadata,
  zeroize,
  type ParsedVaultMeta,
  type VaultCipherParams,
  type VaultEntryRecord,
  type VaultEntryRecordV1,
  type VaultEntryRecordV2,
  type VaultEnvelopeVersion,
  type VaultKdfHash,
  type VaultKdfParams,
  type VaultMetaRecordV2,
  type VaultMetadata,
  type VaultSerializationFormat,
} from './envelope';

export {
  UnsupportedCapabilityError,
  VAULT_ENVELOPE_VERSION,
  zeroize,
  type UnsupportedCapabilityDetails,
  type VaultCipherParams,
  type VaultEnvelopeVersion,
  type VaultKdfHash,
  type VaultKdfParams,
  type VaultMetadata,
  type VaultSerializationFormat,
};

const DB_NAME = 'wraith-vault';
const DB_VERSION = 1;
const STORE_META = 'meta';
const STORE_ENTRIES = 'entries';
const VAULT_META_KEY = 'vault';
const DEFAULT_IDLE_LOCK_MS = 5 * 60 * 1000;
const MAX_ROTATION_ATTEMPTS = 5;
const MAX_PUT_ATTEMPTS = 3;

class SnapshotDriftError extends Error {
  constructor() {
    super('Vault state changed concurrently.');
  }
}

function metaMatchesSnapshot(liveRaw: unknown, snapshotRaw: unknown): boolean {
  return JSON.stringify(liveRaw ?? null) === JSON.stringify(snapshotRaw ?? null);
}

function entriesMatchSnapshot(liveEntries: unknown[], snapshotEntries: unknown[]): boolean {
  if (liveEntries.length !== snapshotEntries.length) {
    return false;
  }
  const snapshotMap = new Map<string, string>();
  for (const entry of snapshotEntries) {
    const key = entry && typeof entry === 'object' ? (entry as { key?: unknown }).key : undefined;
    if (typeof key !== 'string') {
      return false;
    }
    snapshotMap.set(key, JSON.stringify(entry));
  }
  if (snapshotMap.size !== liveEntries.length) {
    return false;
  }
  for (const entry of liveEntries) {
    const key = entry && typeof entry === 'object' ? (entry as { key?: unknown }).key : undefined;
    if (typeof key !== 'string' || snapshotMap.get(key) !== JSON.stringify(entry)) {
      return false;
    }
  }
  return true;
}

export interface KeyVaultOptions {
  dbName?: string;
  iterations?: number;
  kdfHash?: VaultKdfHash;
  rotateOnUnlock?: boolean;
  idleTimeoutMs?: number | null;
  lockOnBlur?: boolean;
  lockOnVisibilityChange?: boolean;
}

export interface VaultRotationOptions {
  newPassphrase?: string;
  iterations?: number;
  kdfHash?: VaultKdfHash;
}

interface ResolvedOptions {
  dbName: string;
  iterations: number;
  kdfHash: VaultKdfHash;
  rotateOnUnlock: boolean;
  idleTimeoutMs: number | null;
  lockOnBlur: boolean;
  lockOnVisibilityChange: boolean;
}

function resolveOptions(options: KeyVaultOptions = {}): ResolvedOptions {
  const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
  if (!isValidIterations(iterations)) {
    throw new Error('KeyVault iterations must be a positive safe integer.');
  }
  const kdfHash = options.kdfHash ?? DEFAULT_KDF_HASH;
  if (!isValidKdfHash(kdfHash)) {
    throw new Error(`Unsupported KeyVault KDF hash: ${String(kdfHash)}.`);
  }
  return {
    dbName: options.dbName ?? DB_NAME,
    iterations,
    kdfHash,
    rotateOnUnlock: options.rotateOnUnlock ?? true,
    idleTimeoutMs:
      options.idleTimeoutMs === undefined ? DEFAULT_IDLE_LOCK_MS : options.idleTimeoutMs,
    lockOnBlur: options.lockOnBlur ?? true,
    lockOnVisibilityChange: options.lockOnVisibilityChange ?? true,
  };
}

function assertBrowserSupport(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new UnsupportedCapabilityError(
      'KeyVault is browser-only and requires window and document.',
      {
        capability: 'window',
        remedy:
          'run KeyVault on the browser main thread, or persist encrypted stealth keys in an edge KV / Durable Object store instead.',
      },
    );
  }
  if (typeof indexedDB === 'undefined') {
    throw new UnsupportedCapabilityError(
      'KeyVault is browser-only and requires IndexedDB. Use the browser runtime or bundle.',
      {
        capability: 'indexedDB',
        remedy: 'run KeyVault in a browser context where globalThis.indexedDB is available.',
      },
    );
  }
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new UnsupportedCapabilityError('KeyVault requires WebCrypto (crypto.subtle).', {
      capability: 'crypto.subtle',
      remedy:
        'serve the application over HTTPS/localhost or run in an environment that provides globalThis.crypto.subtle.',
    });
  }
}

function assertUnlocked(
  key: CryptoKey | null,
  meta: ParsedVaultMeta | null,
): asserts key is CryptoKey {
  if (!key || !meta) {
    throw new Error('KeyVault is locked. Call vault.unlock(passphrase) first.');
  }
}

async function authenticateMeta(key: CryptoKey, meta: ParsedVaultMeta): Promise<void> {
  const aad =
    meta.version === VAULT_ENVELOPE_VERSION
      ? buildMetaAad({
          version: VAULT_ENVELOPE_VERSION,
          kdf: meta.kdf,
          cipher: meta.cipher,
          serialization: meta.serialization,
        })
      : undefined;

  let check: unknown;
  try {
    check = await decryptJson<unknown>(key, meta.checkIv, meta.checkCiphertext, meta.cipher, aad);
  } catch {
    throw new Error(
      'Unable to unlock KeyVault. The passphrase is incorrect or the vault is corrupt.',
    );
  }

  if (!check || typeof check !== 'object' || (check as { ok?: unknown }).ok !== true) {
    throw new Error(
      'Unable to unlock KeyVault. The passphrase is incorrect or the vault is corrupt.',
    );
  }
}

export class KeyVault {
  private readonly options: ResolvedOptions;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private db: IDBDatabase | null = null;
  private cryptoKey: CryptoKey | null = null;
  private activeMeta: ParsedVaultMeta | null = null;
  private activeRawMeta: unknown = null;
  private lockEpoch = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onActivity = () => this.resetIdleTimer();
  private readonly onBlur = () => {
    void this.lock();
  };
  private readonly onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      void this.lock();
    }
  };

  constructor(options: KeyVaultOptions = {}) {
    assertBrowserSupport();
    this.options = resolveOptions(options);
  }

  async unlock(passphrase: string): Promise<void> {
    const epoch = this.lockEpoch;
    const wasUnlocked = this.cryptoKey !== null;
    this.installAutoLockHooks();

    try {
      const db = await this.openDB();
      this.assertLockEpoch(epoch, 'unlock');
      const rawMeta = await this.getRawMeta(db);
      this.assertLockEpoch(epoch, 'unlock');

      if (!rawMeta) {
        const {
          meta,
          rawMeta: createdRawMeta,
          key,
        } = await this.createMeta(
          db,
          passphrase,
          this.options.iterations,
          this.options.kdfHash,
          epoch,
        );
        this.assertLockEpoch(epoch, 'unlock');
        this.cryptoKey = key;
        this.activeMeta = meta;
        this.activeRawMeta = createdRawMeta;
        this.resetIdleTimer();
        return;
      }

      const parsedMeta = parseVaultMeta(rawMeta);
      const currentKey = await deriveAesKey(passphrase, parsedMeta.kdf);
      this.assertLockEpoch(epoch, 'unlock');
      await authenticateMeta(currentKey, parsedMeta);
      this.assertLockEpoch(epoch, 'unlock');

      let activeKey = currentKey;
      let activeMeta = parsedMeta;
      let activeRawMeta: unknown = rawMeta;

      if (
        this.options.rotateOnUnlock &&
        needsRotation(parsedMeta, {
          iterations: this.options.iterations,
          kdfHash: this.options.kdfHash,
        })
      ) {
        const rotated = await this.rotateInternal(
          db,
          passphrase,
          currentKey,
          parsedMeta,
          rawMeta,
          passphrase,
          this.options.iterations,
          this.options.kdfHash,
          epoch,
        );
        activeKey = rotated.key;
        activeMeta = rotated.meta;
        activeRawMeta = rotated.rawMeta;
      }

      this.assertLockEpoch(epoch, 'unlock');
      this.cryptoKey = activeKey;
      this.activeMeta = activeMeta;
      this.activeRawMeta = activeRawMeta;
      this.resetIdleTimer();
    } catch (err) {
      if (!wasUnlocked && this.cryptoKey === null) {
        this.removeAutoLockHooks();
      }
      throw err;
    }
  }

  async rotate(currentPassphrase: string, options: VaultRotationOptions = {}): Promise<void> {
    const targetIterations = options.iterations ?? this.options.iterations;
    if (!isValidIterations(targetIterations)) {
      throw new Error('KeyVault iterations must be a positive safe integer.');
    }
    const targetKdfHash = options.kdfHash ?? this.options.kdfHash;
    if (!isValidKdfHash(targetKdfHash)) {
      throw new Error(`Unsupported KeyVault KDF hash: ${String(targetKdfHash)}.`);
    }

    const epoch = this.lockEpoch;
    const wasUnlocked = this.cryptoKey !== null;
    const db = await this.openDB();
    this.assertLockEpoch(epoch, 'rotation');
    const rawMeta = await this.getRawMeta(db);
    this.assertLockEpoch(epoch, 'rotation');
    if (!rawMeta) {
      throw new Error('KeyVault is not initialized. Call vault.unlock(passphrase) first.');
    }

    const parsedMeta = parseVaultMeta(rawMeta);
    const currentKey = await deriveAesKey(currentPassphrase, parsedMeta.kdf);
    this.assertLockEpoch(epoch, 'rotation');
    await authenticateMeta(currentKey, parsedMeta);
    this.assertLockEpoch(epoch, 'rotation');

    const nextPassphrase = options.newPassphrase ?? currentPassphrase;
    const rotated = await this.rotateInternal(
      db,
      currentPassphrase,
      currentKey,
      parsedMeta,
      rawMeta,
      nextPassphrase,
      targetIterations,
      targetKdfHash,
      epoch,
    );

    this.assertLockEpoch(epoch, 'rotation');
    if (wasUnlocked) {
      this.cryptoKey = rotated.key;
      this.activeMeta = rotated.meta;
      this.activeRawMeta = rotated.rawMeta;
      this.resetIdleTimer();
    } else if (this.db) {
      this.db.close();
      this.db = null;
      this.dbPromise = null;
    }
  }

  async getMetadata(): Promise<VaultMetadata | null> {
    const db = await this.openDB();
    const rawMeta = await this.getRawMeta(db);
    if (!rawMeta) {
      return null;
    }
    return toPublicMetadata(parseVaultMeta(rawMeta));
  }

  async lock(): Promise<void> {
    this.lockEpoch += 1;
    this.cryptoKey = null;
    this.activeMeta = null;
    this.activeRawMeta = null;
    this.clearIdleTimer();
    this.removeAutoLockHooks();
    if (this.db) {
      this.db.close();
      this.db = null;
      this.dbPromise = null;
    }
  }

  async put<T>(label: string, keys: T): Promise<void> {
    const epoch = this.lockEpoch;

    for (let attempt = 0; attempt < MAX_PUT_ATTEMPTS; attempt += 1) {
      const key = this.cryptoKey;
      const meta = this.activeMeta;
      const expectedRawMeta = this.activeRawMeta;
      assertUnlocked(key, meta);
      const db = await this.openDB();

      let entryRecord: VaultEntryRecord;
      if (meta!.version === VAULT_ENVELOPE_VERSION) {
        const aad = buildEntryAad(
          label,
          {
            version: VAULT_ENVELOPE_VERSION,
            cipher: meta!.cipher,
            serialization: meta!.serialization,
          },
          meta!.kdf,
        );
        const encrypted = await encryptJson(key, keys, meta!.cipher, aad);
        entryRecord = {
          key: label,
          version: VAULT_ENVELOPE_VERSION,
          cipher: { ...meta!.cipher },
          serialization: meta!.serialization,
          iv: encrypted.iv,
          ciphertext: encrypted.ciphertext,
        } satisfies VaultEntryRecordV2;
      } else {
        const encrypted = await encryptJson(key, keys, meta!.cipher);
        entryRecord = {
          key: label,
          iv: encrypted.iv,
          ciphertext: encrypted.ciphertext,
        } satisfies VaultEntryRecordV1;
      }

      if (this.lockEpoch !== epoch || !this.cryptoKey || !this.activeMeta) {
        throw new Error('KeyVault is locked. Call vault.unlock(passphrase) first.');
      }

      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction([STORE_META, STORE_ENTRIES], 'readwrite');
          let drifted = false;
          let lockedDuringTx = false;

          const metaStore = tx.objectStore(STORE_META);
          const entriesStore = tx.objectStore(STORE_ENTRIES);
          const metaReq = metaStore.get(VAULT_META_KEY);

          metaReq.onsuccess = () => {
            if (this.lockEpoch !== epoch) {
              lockedDuringTx = true;
              tx.abort();
              return;
            }
            if (expectedRawMeta !== null && !metaMatchesSnapshot(metaReq.result, expectedRawMeta)) {
              drifted = true;
              tx.abort();
              return;
            }
            entriesStore.put(entryRecord);
          };

          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('Failed to write vault entry.'));
          tx.onabort = () => {
            if (lockedDuringTx) {
              reject(new Error('KeyVault is locked. Call vault.unlock(passphrase) first.'));
            } else if (drifted) {
              reject(new SnapshotDriftError());
            } else {
              reject(tx.error ?? new Error('Vault write transaction aborted.'));
            }
          };
        });

        this.resetIdleTimer();
        return;
      } catch (err) {
        if (err instanceof SnapshotDriftError) {
          if (this.activeRawMeta !== expectedRawMeta && this.cryptoKey && this.activeMeta) {
            continue;
          }
          throw new Error('Vault metadata changed concurrently; unlock again before writing.');
        }
        throw err;
      }
    }

    throw new Error('Vault write aborted after repeated concurrent modifications.');
  }

  async get<T>(label: string): Promise<T | null> {
    const key = this.cryptoKey;
    const meta = this.activeMeta;
    assertUnlocked(key, meta);
    const db = await this.openDB();
    const rawRecord = await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(STORE_ENTRIES, 'readonly');
      const req = tx.objectStore(STORE_ENTRIES).get(label);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });

    if (!rawRecord) {
      return null;
    }

    const record = parseVaultEntry(rawRecord, meta!.version);
    const aad =
      record.version === VAULT_ENVELOPE_VERSION
        ? buildEntryAad(
            record.key,
            {
              version: VAULT_ENVELOPE_VERSION,
              cipher: record.cipher,
              serialization: record.serialization,
            },
            meta!.kdf,
          )
        : undefined;

    const value = await decryptJson<T>(key, record.iv, record.ciphertext, record.cipher, aad);
    this.resetIdleTimer();
    return value;
  }

  private assertLockEpoch(epoch: number, operation: 'unlock' | 'rotation'): void {
    if (this.lockEpoch !== epoch) {
      throw new Error(`KeyVault was locked while ${operation} was in progress.`);
    }
  }

  private async rotateInternal(
    db: IDBDatabase,
    currentPassphrase: string,
    currentKey: CryptoKey,
    currentMeta: ParsedVaultMeta,
    currentRawMeta: unknown,
    nextPassphrase: string,
    targetIterations: number,
    targetKdfHash: VaultKdfHash,
    epoch: number,
  ): Promise<{ meta: ParsedVaultMeta; rawMeta: VaultMetaRecordV2; key: CryptoKey }> {
    let workingKey = currentKey;
    let workingMeta = currentMeta;
    let workingRawMeta = currentRawMeta;

    for (let attempt = 0; attempt < MAX_ROTATION_ATTEMPTS; attempt += 1) {
      this.assertLockEpoch(epoch, 'rotation');

      if (attempt > 0) {
        const freshRawMeta = await this.getRawMeta(db);
        this.assertLockEpoch(epoch, 'rotation');
        if (!freshRawMeta) {
          throw new Error('KeyVault is not initialized. Call vault.unlock(passphrase) first.');
        }
        if (!metaMatchesSnapshot(freshRawMeta, workingRawMeta)) {
          const freshMeta = parseVaultMeta(freshRawMeta);
          const freshKey = await deriveAesKey(currentPassphrase, freshMeta.kdf);
          this.assertLockEpoch(epoch, 'rotation');
          await authenticateMeta(freshKey, freshMeta);
          this.assertLockEpoch(epoch, 'rotation');
          workingKey = freshKey;
          workingMeta = freshMeta;
          workingRawMeta = freshRawMeta;
        }
      }

      const rawEntries = await this.getAllRawEntries(db);
      this.assertLockEpoch(epoch, 'rotation');
      const decryptedEntries: Array<{ key: string; plaintext: Uint8Array }> = [];

      try {
        for (const rawEntry of rawEntries) {
          const entry = parseVaultEntry(rawEntry, workingMeta.version);
          const aad =
            entry.version === VAULT_ENVELOPE_VERSION
              ? buildEntryAad(
                  entry.key,
                  {
                    version: VAULT_ENVELOPE_VERSION,
                    cipher: entry.cipher,
                    serialization: entry.serialization,
                  },
                  workingMeta.kdf,
                )
              : undefined;
          const plaintext = await decryptBytes(
            workingKey,
            entry.iv,
            entry.ciphertext,
            entry.cipher,
            aad,
          );
          decryptedEntries.push({ key: entry.key, plaintext });
        }

        this.assertLockEpoch(epoch, 'rotation');

        const nextMetaBase = createV2MetaParams(targetIterations, targetKdfHash);
        const nextKey = await deriveAesKey(nextPassphrase, nextMetaBase.kdf);
        this.assertLockEpoch(epoch, 'rotation');
        const nextMetaAad = buildMetaAad(nextMetaBase);
        const nextCheck = await encryptJson(
          nextKey,
          { ok: true },
          nextMetaBase.cipher,
          nextMetaAad,
        );

        const nextMetaRecord: VaultMetaRecordV2 = {
          ...nextMetaBase,
          checkIv: nextCheck.iv,
          checkCiphertext: nextCheck.ciphertext,
        };
        const nextParsedMeta = parseVaultMeta(nextMetaRecord);

        const nextEntries: VaultEntryRecordV2[] = [];
        for (const { key: entryKey, plaintext } of decryptedEntries) {
          const entryAad = buildEntryAad(
            entryKey,
            {
              version: VAULT_ENVELOPE_VERSION,
              cipher: nextMetaRecord.cipher,
              serialization: nextMetaRecord.serialization,
            },
            nextMetaRecord.kdf,
          );
          const encrypted = await encryptBytes(nextKey, plaintext, nextMetaRecord.cipher, entryAad);
          nextEntries.push({
            key: entryKey,
            version: VAULT_ENVELOPE_VERSION,
            cipher: { ...nextMetaRecord.cipher },
            serialization: nextMetaRecord.serialization,
            iv: encrypted.iv,
            ciphertext: encrypted.ciphertext,
          });
        }

        // Authenticate the entire replacement envelope in memory before committing.
        await authenticateMeta(nextKey, nextParsedMeta);
        for (let i = 0; i < nextEntries.length; i += 1) {
          const candidate = nextEntries[i];
          const expected = decryptedEntries[i].plaintext;
          const entryAad = buildEntryAad(
            candidate.key,
            {
              version: VAULT_ENVELOPE_VERSION,
              cipher: candidate.cipher,
              serialization: candidate.serialization,
            },
            nextMetaRecord.kdf,
          );
          const verified = await decryptBytes(
            nextKey,
            candidate.iv,
            candidate.ciphertext,
            candidate.cipher,
            entryAad,
          );
          try {
            if (!constantTimeEqual(verified, expected)) {
              throw new Error('Vault rotation verification failed: decrypted payload mismatch.');
            }
          } finally {
            zeroize(verified);
          }
        }

        this.assertLockEpoch(epoch, 'rotation');

        // Verify the metadata and entry snapshot inside the same readwrite commit
        // transaction so any concurrent put() or rotation triggers an atomic abort and retry.
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction([STORE_META, STORE_ENTRIES], 'readwrite');
          let drifted = false;
          let lockedDuringTx = false;

          const metaStore = tx.objectStore(STORE_META);
          const entriesStore = tx.objectStore(STORE_ENTRIES);
          const liveMetaReq = metaStore.get(VAULT_META_KEY);
          const liveEntriesReq = entriesStore.getAll();

          let metaDone = false;
          let entriesDone = false;
          let liveMeta: unknown = null;
          let liveEntries: unknown[] = [];

          const maybeCommit = () => {
            if (!metaDone || !entriesDone) {
              return;
            }
            if (this.lockEpoch !== epoch) {
              lockedDuringTx = true;
              tx.abort();
              return;
            }
            if (
              !metaMatchesSnapshot(liveMeta, workingRawMeta) ||
              !entriesMatchSnapshot(liveEntries, rawEntries)
            ) {
              drifted = true;
              tx.abort();
              return;
            }
            metaStore.put(nextMetaRecord);
            for (const entry of nextEntries) {
              entriesStore.put(entry);
            }
          };

          liveMetaReq.onsuccess = () => {
            liveMeta = liveMetaReq.result ?? null;
            metaDone = true;
            maybeCommit();
          };
          liveEntriesReq.onsuccess = () => {
            liveEntries = (liveEntriesReq.result as unknown[]) ?? [];
            entriesDone = true;
            maybeCommit();
          };

          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('Vault rotation transaction failed.'));
          tx.onabort = () => {
            if (lockedDuringTx) {
              reject(new Error('KeyVault was locked while rotation was in progress.'));
            } else if (drifted) {
              reject(new SnapshotDriftError());
            } else {
              reject(tx.error ?? new Error('Vault rotation transaction aborted.'));
            }
          };
        });

        return { meta: nextParsedMeta, rawMeta: nextMetaRecord, key: nextKey };
      } catch (err) {
        if (err instanceof SnapshotDriftError) {
          continue;
        }
        throw err;
      } finally {
        for (const item of decryptedEntries) {
          zeroize(item.plaintext);
        }
      }
    }

    throw new Error('Vault rotation aborted after repeated concurrent modifications.');
  }

  private openDB(): Promise<IDBDatabase> {
    if (this.dbPromise) {
      return this.dbPromise;
    }

    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(this.options.dbName, DB_VERSION);

      req.onupgradeneeded = (evt) => {
        const db = (evt.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
          db.createObjectStore(STORE_ENTRIES, { keyPath: 'key' });
        }
      };

      req.onsuccess = () => {
        this.db = req.result;
        this.db.onclose = () => {
          if (this.db === req.result) {
            this.db = null;
            this.dbPromise = null;
          }
        };
        resolve(req.result);
      };
      req.onerror = () => reject(req.error);
    });

    return this.dbPromise;
  }

  private async getRawMeta(db: IDBDatabase): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(VAULT_META_KEY);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  private async getAllRawEntries(db: IDBDatabase): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_ENTRIES, 'readonly');
      const req = tx.objectStore(STORE_ENTRIES).getAll();
      req.onsuccess = () => resolve((req.result as unknown[]) ?? []);
      req.onerror = () => reject(req.error);
    });
  }

  private async createMeta(
    db: IDBDatabase,
    passphrase: string,
    iterations: number,
    kdfHash: VaultKdfHash,
    epoch: number,
  ): Promise<{ meta: ParsedVaultMeta; rawMeta: VaultMetaRecordV2; key: CryptoKey }> {
    const metaBase = createV2MetaParams(iterations, kdfHash);
    const key = await deriveAesKey(passphrase, metaBase.kdf);
    this.assertLockEpoch(epoch, 'unlock');
    const metaAad = buildMetaAad(metaBase);
    const check = await encryptJson(key, { ok: true }, metaBase.cipher, metaAad);
    const metaRecord: VaultMetaRecordV2 = {
      ...metaBase,
      checkIv: check.iv,
      checkCiphertext: check.ciphertext,
    };
    const parsedMeta = parseVaultMeta(metaRecord);
    await authenticateMeta(key, parsedMeta);
    this.assertLockEpoch(epoch, 'unlock');

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put(metaRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to initialize vault metadata.'));
      tx.onabort = () => reject(tx.error ?? new Error('Vault initialization aborted.'));
    });

    return { meta: parsedMeta, rawMeta: metaRecord, key };
  }

  private installAutoLockHooks(): void {
    if (typeof window === 'undefined') {
      return;
    }

    window.removeEventListener('pointerdown', this.onActivity);
    window.removeEventListener('keydown', this.onActivity);
    window.removeEventListener('scroll', this.onActivity);
    window.removeEventListener('touchstart', this.onActivity);
    window.removeEventListener('mousemove', this.onActivity);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);

    if (this.options.idleTimeoutMs !== null) {
      window.addEventListener('pointerdown', this.onActivity, { passive: true });
      window.addEventListener('keydown', this.onActivity, { passive: true });
      window.addEventListener('scroll', this.onActivity, { passive: true });
      window.addEventListener('touchstart', this.onActivity, { passive: true });
      window.addEventListener('mousemove', this.onActivity, { passive: true });
    }

    if (this.options.lockOnBlur) {
      window.addEventListener('blur', this.onBlur);
    }

    if (this.options.lockOnVisibilityChange) {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  private removeAutoLockHooks(): void {
    if (typeof window === 'undefined') {
      return;
    }

    window.removeEventListener('pointerdown', this.onActivity);
    window.removeEventListener('keydown', this.onActivity);
    window.removeEventListener('scroll', this.onActivity);
    window.removeEventListener('touchstart', this.onActivity);
    window.removeEventListener('mousemove', this.onActivity);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (this.options.idleTimeoutMs === null || typeof window === 'undefined') {
      return;
    }

    this.idleTimer = setTimeout(() => {
      void this.lock();
    }, this.options.idleTimeoutMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
