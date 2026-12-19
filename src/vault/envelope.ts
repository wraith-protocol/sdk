export const LEGACY_ENVELOPE_VERSION = 1 as const;
export const VAULT_ENVELOPE_VERSION = 2 as const;
export const DEFAULT_PBKDF2_ITERATIONS = 210_000;
export const DEFAULT_KDF_HASH: VaultKdfHash = 'SHA-256';
export const DEFAULT_SALT_LENGTH_BYTES = 16;
export const AES_GCM_IV_LENGTH_BYTES = 12;
export const AES_GCM_TAG_LENGTH_BITS = 128;
export const AES_KEY_LENGTH_BITS = 256;
export const VAULT_SERIALIZATION_FORMAT = 'json-v1' as const;

export type VaultEnvelopeVersion = 1 | 2;
export type VaultKdfHash = 'SHA-256' | 'SHA-512';
export type VaultSerializationFormat = 'json-v1';

export interface VaultKdfParams {
  algorithm: 'PBKDF2';
  hash: VaultKdfHash;
  iterations: number;
  salt: string;
  saltEncoding: 'base64';
  keyLengthBits: 256;
}

export interface VaultCipherParams {
  algorithm: 'AES-GCM';
  ivLengthBytes: 12;
  tagLengthBits: 128;
}

export interface VaultMetadata {
  version: VaultEnvelopeVersion;
  kdf: VaultKdfParams;
  cipher: VaultCipherParams;
  serialization: VaultSerializationFormat;
  authenticatedMetadata: boolean;
}

export interface VaultMetaRecordV1 {
  key: 'vault';
  version?: 1;
  salt: string;
  checkIv: string;
  checkCiphertext: string;
  iterations: number;
}

export interface VaultMetaRecordV2 {
  key: 'vault';
  version: 2;
  kdf: VaultKdfParams;
  cipher: VaultCipherParams;
  serialization: VaultSerializationFormat;
  checkIv: string;
  checkCiphertext: string;
}

export type VaultMetaRecord = VaultMetaRecordV1 | VaultMetaRecordV2;

export interface VaultEntryRecordV1 {
  key: string;
  version?: 1;
  iv: string;
  ciphertext: string;
}

export interface VaultEntryRecordV2 {
  key: string;
  version: 2;
  cipher: VaultCipherParams;
  serialization: VaultSerializationFormat;
  iv: string;
  ciphertext: string;
}

export type VaultEntryRecord = VaultEntryRecordV1 | VaultEntryRecordV2;

export interface ParsedVaultMeta extends VaultMetadata {
  checkIv: string;
  checkCiphertext: string;
}

export interface ParsedVaultEntry {
  key: string;
  version: VaultEnvelopeVersion;
  cipher: VaultCipherParams;
  serialization: VaultSerializationFormat;
  iv: string;
  ciphertext: string;
}

const DEFAULT_CIPHER: VaultCipherParams = {
  algorithm: 'AES-GCM',
  ivLengthBytes: AES_GCM_IV_LENGTH_BYTES,
  tagLengthBits: AES_GCM_TAG_LENGTH_BITS,
};

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Overwrites a byte buffer in place with zeroes where the runtime permits.
 */
export function zeroize(buffer: Uint8Array | ArrayBuffer | null | undefined): void {
  if (!buffer) {
    return;
  }
  if (buffer instanceof Uint8Array) {
    buffer.fill(0);
    return;
  }
  if (buffer instanceof ArrayBuffer) {
    new Uint8Array(buffer).fill(0);
  }
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string, fieldName = 'base64'): Uint8Array {
  if (typeof base64 !== 'string' || base64.length === 0 || !BASE64_PATTERN.test(base64)) {
    throw new Error(`Invalid ${fieldName} encoding in vault envelope.`);
  }
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new Error(`Invalid ${fieldName} encoding in vault envelope.`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { __vaultType: 'Uint8Array', data: bytesToBase64(value) };
  }

  if (value instanceof ArrayBuffer) {
    return { __vaultType: 'ArrayBuffer', data: bytesToBase64(new Uint8Array(value)) };
  }

  if (value instanceof Date) {
    return { __vaultType: 'Date', data: value.toISOString() };
  }

  if (typeof value === 'bigint') {
    return { __vaultType: 'bigint', data: value.toString() };
  }

  if (Array.isArray(value)) {
    return value.map((item) => encodeValue(item));
  }

  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = encodeValue(item);
    }
    return out;
  }

  return value;
}

export function decodeValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => decodeValue(item));
  }

  const record = value as Record<string, unknown>;
  if (record.__vaultType === 'Uint8Array') {
    return base64ToBytes(String(record.data), 'Uint8Array');
  }

  if (record.__vaultType === 'ArrayBuffer') {
    return base64ToBytes(String(record.data), 'ArrayBuffer').buffer;
  }

  if (record.__vaultType === 'Date') {
    return new Date(String(record.data));
  }

  if (record.__vaultType === 'bigint') {
    return BigInt(String(record.data));
  }

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (key === '__vaultType') continue;
    out[key] = decodeValue(item);
  }
  return out;
}

export function toBytes(input: string): Uint8Array {
  return textEncoder.encode(input);
}

export function isValidIterations(iterations: unknown): iterations is number {
  return typeof iterations === 'number' && Number.isSafeInteger(iterations) && iterations >= 1;
}

export function isValidKdfHash(hash: unknown): hash is VaultKdfHash {
  return hash === 'SHA-256' || hash === 'SHA-512';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateCipherParams(raw: unknown): VaultCipherParams {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid vault cipher metadata.');
  }
  if (
    raw.algorithm !== 'AES-GCM' ||
    raw.ivLengthBytes !== AES_GCM_IV_LENGTH_BYTES ||
    raw.tagLengthBits !== AES_GCM_TAG_LENGTH_BITS
  ) {
    throw new Error('Unsupported vault cipher parameters.');
  }
  return {
    algorithm: 'AES-GCM',
    ivLengthBytes: AES_GCM_IV_LENGTH_BYTES,
    tagLengthBits: AES_GCM_TAG_LENGTH_BITS,
  };
}

function validateKdfParams(raw: unknown): VaultKdfParams {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid vault KDF metadata.');
  }
  if (
    raw.algorithm !== 'PBKDF2' ||
    !isValidKdfHash(raw.hash) ||
    !isValidIterations(raw.iterations) ||
    raw.saltEncoding !== 'base64' ||
    raw.keyLengthBits !== AES_KEY_LENGTH_BITS ||
    typeof raw.salt !== 'string'
  ) {
    throw new Error('Unsupported or invalid vault KDF parameters.');
  }
  const saltBytes = base64ToBytes(raw.salt, 'salt');
  if (saltBytes.length < DEFAULT_SALT_LENGTH_BYTES) {
    throw new Error('Invalid vault salt length.');
  }
  return {
    algorithm: 'PBKDF2',
    hash: raw.hash,
    iterations: raw.iterations,
    salt: raw.salt,
    saltEncoding: 'base64',
    keyLengthBits: AES_KEY_LENGTH_BITS,
  };
}

function validateIvAndCiphertext(
  iv: unknown,
  ciphertext: unknown,
  cipher: VaultCipherParams,
): { iv: string; ciphertext: string } {
  if (typeof iv !== 'string' || typeof ciphertext !== 'string') {
    throw new Error('Invalid vault ciphertext envelope.');
  }
  const ivBytes = base64ToBytes(iv, 'iv');
  if (ivBytes.length !== cipher.ivLengthBytes) {
    throw new Error(`Invalid vault IV length: expected ${cipher.ivLengthBytes} bytes.`);
  }
  const ctBytes = base64ToBytes(ciphertext, 'ciphertext');
  const minCiphertextBytes = cipher.tagLengthBits / 8 + 1;
  if (ctBytes.length < minCiphertextBytes) {
    throw new Error('Vault ciphertext is truncated or malformed.');
  }
  return { iv, ciphertext };
}

export function buildMetaAad(meta: {
  version: 2;
  kdf: VaultKdfParams;
  cipher: VaultCipherParams;
  serialization: VaultSerializationFormat;
}): Uint8Array {
  return toBytes(
    JSON.stringify([
      'wraith-vault:v2:meta',
      meta.version,
      meta.kdf.algorithm,
      meta.kdf.hash,
      meta.kdf.iterations,
      meta.kdf.saltEncoding,
      meta.kdf.salt,
      meta.kdf.keyLengthBits,
      meta.cipher.algorithm,
      meta.cipher.ivLengthBytes,
      meta.cipher.tagLengthBits,
      meta.serialization,
    ]),
  );
}

export function buildEntryAad(
  entryKey: string,
  entry: {
    version: 2;
    cipher: VaultCipherParams;
    serialization: VaultSerializationFormat;
  },
  kdf: VaultKdfParams,
): Uint8Array {
  return toBytes(
    JSON.stringify([
      'wraith-vault:v2:entry',
      entryKey,
      entry.version,
      kdf.algorithm,
      kdf.hash,
      kdf.iterations,
      kdf.saltEncoding,
      kdf.salt,
      kdf.keyLengthBits,
      entry.cipher.algorithm,
      entry.cipher.ivLengthBytes,
      entry.cipher.tagLengthBits,
      entry.serialization,
    ]),
  );
}

export function parseVaultMeta(raw: unknown): ParsedVaultMeta {
  if (!isPlainRecord(raw) || raw.key !== 'vault') {
    throw new Error('Corrupt vault metadata record.');
  }

  const version = raw.version;
  if (version === undefined || version === LEGACY_ENVELOPE_VERSION) {
    if (!isValidIterations(raw.iterations) || typeof raw.salt !== 'string') {
      throw new Error('Invalid legacy vault metadata.');
    }
    const saltBytes = base64ToBytes(raw.salt, 'salt');
    if (saltBytes.length === 0) {
      throw new Error('Invalid legacy vault salt.');
    }
    const { iv: checkIv, ciphertext: checkCiphertext } = validateIvAndCiphertext(
      raw.checkIv,
      raw.checkCiphertext,
      DEFAULT_CIPHER,
    );
    return {
      version: LEGACY_ENVELOPE_VERSION,
      kdf: {
        algorithm: 'PBKDF2',
        hash: DEFAULT_KDF_HASH,
        iterations: raw.iterations,
        salt: raw.salt,
        saltEncoding: 'base64',
        keyLengthBits: AES_KEY_LENGTH_BITS,
      },
      cipher: { ...DEFAULT_CIPHER },
      serialization: VAULT_SERIALIZATION_FORMAT,
      authenticatedMetadata: false,
      checkIv,
      checkCiphertext,
    };
  }

  if (version !== VAULT_ENVELOPE_VERSION) {
    throw new Error(`Unsupported vault envelope version: ${String(version)}.`);
  }

  const kdf = validateKdfParams(raw.kdf);
  const cipher = validateCipherParams(raw.cipher);
  if (raw.serialization !== VAULT_SERIALIZATION_FORMAT) {
    throw new Error(`Unsupported vault serialization format: ${String(raw.serialization)}.`);
  }
  const { iv: checkIv, ciphertext: checkCiphertext } = validateIvAndCiphertext(
    raw.checkIv,
    raw.checkCiphertext,
    cipher,
  );

  return {
    version: VAULT_ENVELOPE_VERSION,
    kdf,
    cipher,
    serialization: VAULT_SERIALIZATION_FORMAT,
    authenticatedMetadata: true,
    checkIv,
    checkCiphertext,
  };
}

export function parseVaultEntry(
  raw: unknown,
  expectedVersion: VaultEnvelopeVersion,
): ParsedVaultEntry {
  if (!isPlainRecord(raw) || typeof raw.key !== 'string') {
    throw new Error('Corrupt vault entry record.');
  }

  const version = raw.version;
  if (
    version !== undefined &&
    version !== LEGACY_ENVELOPE_VERSION &&
    version !== VAULT_ENVELOPE_VERSION
  ) {
    throw new Error(`Unsupported vault envelope version: ${String(version)}.`);
  }

  if (expectedVersion === VAULT_ENVELOPE_VERSION) {
    if (version !== VAULT_ENVELOPE_VERSION) {
      throw new Error('Vault entry envelope version mismatch.');
    }
    const cipher = validateCipherParams(raw.cipher);
    if (raw.serialization !== VAULT_SERIALIZATION_FORMAT) {
      throw new Error(`Unsupported vault serialization format: ${String(raw.serialization)}.`);
    }
    const { iv, ciphertext } = validateIvAndCiphertext(raw.iv, raw.ciphertext, cipher);
    return {
      key: raw.key,
      version: VAULT_ENVELOPE_VERSION,
      cipher,
      serialization: VAULT_SERIALIZATION_FORMAT,
      iv,
      ciphertext,
    };
  }

  if (version !== undefined && version !== LEGACY_ENVELOPE_VERSION) {
    throw new Error('Vault entry envelope version mismatch.');
  }
  const { iv, ciphertext } = validateIvAndCiphertext(raw.iv, raw.ciphertext, DEFAULT_CIPHER);
  return {
    key: raw.key,
    version: LEGACY_ENVELOPE_VERSION,
    cipher: { ...DEFAULT_CIPHER },
    serialization: VAULT_SERIALIZATION_FORMAT,
    iv,
    ciphertext,
  };
}

export async function deriveAesKey(passphrase: string, kdf: VaultKdfParams): Promise<CryptoKey> {
  const passphraseBytes = toBytes(passphrase);
  const saltBytes = base64ToBytes(kdf.salt, 'salt');
  try {
    const passphraseKey = await crypto.subtle.importKey(
      'raw',
      passphraseBytes as BufferSource,
      'PBKDF2',
      false,
      ['deriveKey'],
    );

    return await crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes as BufferSource,
        iterations: kdf.iterations,
        hash: kdf.hash,
      },
      passphraseKey,
      { name: 'AES-GCM', length: kdf.keyLengthBits },
      false,
      ['encrypt', 'decrypt'],
    );
  } finally {
    zeroize(passphraseBytes);
  }
}

export async function encryptBytes(
  key: CryptoKey,
  plaintext: Uint8Array,
  cipher: VaultCipherParams,
  aad?: Uint8Array,
  ivOverride?: Uint8Array,
): Promise<{ iv: string; ciphertext: string }> {
  const iv = ivOverride ?? crypto.getRandomValues(new Uint8Array(cipher.ivLengthBytes));
  const algorithm: AesGcmParams = {
    name: cipher.algorithm,
    iv: iv as BufferSource,
    tagLength: cipher.tagLengthBits,
    ...(aad ? { additionalData: aad as BufferSource } : {}),
  };
  const ciphertext = await crypto.subtle.encrypt(algorithm, key, plaintext as BufferSource);
  return {
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };
}

export async function decryptBytes(
  key: CryptoKey,
  iv: string,
  ciphertext: string,
  cipher: VaultCipherParams,
  aad?: Uint8Array,
): Promise<Uint8Array> {
  const ivBytes = base64ToBytes(iv, 'iv');
  if (ivBytes.length !== cipher.ivLengthBytes) {
    throw new Error(`Invalid vault IV length: expected ${cipher.ivLengthBytes} bytes.`);
  }
  const ctBytes = base64ToBytes(ciphertext, 'ciphertext');
  if (ctBytes.length < cipher.tagLengthBits / 8 + 1) {
    throw new Error('Vault ciphertext is truncated or malformed.');
  }
  const algorithm: AesGcmParams = {
    name: cipher.algorithm,
    iv: ivBytes as BufferSource,
    tagLength: cipher.tagLengthBits,
    ...(aad ? { additionalData: aad as BufferSource } : {}),
  };
  const plaintext = await crypto.subtle.decrypt(algorithm, key, ctBytes as BufferSource);
  return new Uint8Array(plaintext);
}

export async function encryptJson(
  key: CryptoKey,
  payload: unknown,
  cipher: VaultCipherParams = DEFAULT_CIPHER,
  aad?: Uint8Array,
): Promise<{ iv: string; ciphertext: string }> {
  const plaintext = toBytes(JSON.stringify(encodeValue(payload)));
  try {
    return await encryptBytes(key, plaintext, cipher, aad);
  } finally {
    zeroize(plaintext);
  }
}

export async function decryptJson<T>(
  key: CryptoKey,
  iv: string,
  ciphertext: string,
  cipher: VaultCipherParams = DEFAULT_CIPHER,
  aad?: Uint8Array,
): Promise<T> {
  const plaintext = await decryptBytes(key, iv, ciphertext, cipher, aad);
  try {
    return decodeValue(JSON.parse(textDecoder.decode(plaintext))) as T;
  } finally {
    zeroize(plaintext);
  }
}

export function createV2MetaParams(
  iterations: number,
  kdfHash: VaultKdfHash,
  saltBytes?: Uint8Array,
): Omit<VaultMetaRecordV2, 'checkIv' | 'checkCiphertext'> {
  const salt = saltBytes ?? crypto.getRandomValues(new Uint8Array(DEFAULT_SALT_LENGTH_BYTES));
  return {
    key: 'vault',
    version: VAULT_ENVELOPE_VERSION,
    kdf: {
      algorithm: 'PBKDF2',
      hash: kdfHash,
      iterations,
      salt: bytesToBase64(salt),
      saltEncoding: 'base64',
      keyLengthBits: AES_KEY_LENGTH_BITS,
    },
    cipher: { ...DEFAULT_CIPHER },
    serialization: VAULT_SERIALIZATION_FORMAT,
  };
}

export function needsRotation(
  meta: ParsedVaultMeta,
  target: { iterations: number; kdfHash: VaultKdfHash },
): boolean {
  return (
    meta.version < VAULT_ENVELOPE_VERSION ||
    meta.kdf.iterations < target.iterations ||
    meta.kdf.hash !== target.kdfHash
  );
}

export function toPublicMetadata(meta: ParsedVaultMeta): VaultMetadata {
  return {
    version: meta.version,
    kdf: { ...meta.kdf },
    cipher: { ...meta.cipher },
    serialization: meta.serialization,
    authenticatedMetadata: meta.authenticatedMetadata,
  };
}
