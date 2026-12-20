# KeyVault Envelope Versioning & Atomic Rotation

`@wraith-protocol/sdk/vault` persists encrypted stealth key material in browser IndexedDB using self-describing, versioned envelopes with authenticated metadata (AES-GCM AAD) and atomic rotate-on-unlock upgrades.

## Envelope Versions

| Version                        | Format                                                     | KDF Parameters                                                                                                                        | Cipher Parameters                                                                    | Metadata Authentication                       | Status                                     |
| ------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------- | ------------------------------------------ |
| `1` (legacy / unversioned)     | Implicit `VaultMetaRecordV1` / `VaultEntryRecordV1`        | Implicit `PBKDF2`, `SHA-256`, `256`-bit key, base64 salt, explicit `iterations`                                                       | Implicit `AES-GCM`, 12-byte IV, 128-bit tag                                          | None (no AAD)                                 | Decryptable; auto-rotates to `2` on unlock |
| `2` (`VAULT_ENVELOPE_VERSION`) | Self-describing `VaultMetaRecordV2` / `VaultEntryRecordV2` | Explicit `kdf`: `{ algorithm: 'PBKDF2', hash: 'SHA-256' \| 'SHA-512', iterations, salt, saltEncoding: 'base64', keyLengthBits: 256 }` | Explicit `cipher`: `{ algorithm: 'AES-GCM', ivLengthBytes: 12, tagLengthBits: 128 }` | Canonical JSON-array AAD bound to AES-GCM tag | Active default                             |

Unrecognized envelope versions (anything other than `1`, `2`, or legacy `undefined`) fail immediately before decryption.

## Authenticated Metadata (AAD)

In envelope version `2`, every AES-GCM ciphertext binds its envelope parameters as Additional Authenticated Data (AAD), encoded as UTF-8 bytes of a canonical JSON array:

- **Vault check record (`meta`)**:
  ```json
  ["wraith-vault:v2:meta", 2, "<kdf.algorithm>", "<kdf.hash>", <kdf.iterations>, "<kdf.saltEncoding>", "<kdf.salt>", <kdf.keyLengthBits>, "<cipher.algorithm>", <cipher.ivLengthBytes>, <cipher.tagLengthBits>, "<serialization>"]
  ```
- **Vault entry record (`entries`)**:
  ```json
  ["wraith-vault:v2:entry", "<entry.key>", 2, "<kdf.algorithm>", "<kdf.hash>", <kdf.iterations>, "<kdf.saltEncoding>", "<kdf.salt>", <kdf.keyLengthBits>, "<cipher.algorithm>", <cipher.ivLengthBytes>, <cipher.tagLengthBits>, "<serialization>"]
  ```

Altering any KDF, cipher, version, or serialization parameter, stripping `version: 2` to attempt a v2-to-v1 downgrade, or swapping an entry's ciphertext to another label causes AES-GCM authentication to fail.

## Atomic Rotate-on-Unlock & Explicit Rotation

By default (`rotateOnUnlock: true`), `vault.unlock(passphrase)` automatically upgrades the vault when:

1. The stored envelope version is older than `VAULT_ENVELOPE_VERSION` (`2`),
2. The stored PBKDF2 `iterations` count is lower than the configured target `iterations`, or
3. The stored `kdf.hash` differs from the configured `kdfHash`.

Callers can also trigger explicit passphrase or parameter rotation via `vault.rotate(currentPassphrase, { newPassphrase?, iterations?, kdfHash? })` and inspect non-secret envelope parameters via `vault.getMetadata()`.

### Crash & Interruption Safety

Rotation follows a strict authenticate-before-commit protocol:

1. Read and decrypt all existing entries with the current key. If any entry fails validation or decryption, abort immediately without modifying IndexedDB.
2. Generate a fresh 16-byte random salt, derive the replacement key, and encrypt the new `meta` check record and every entry with fresh 12-byte random IVs and v2 AAD.
3. Decrypt and verify the replacement `meta` check and every replacement entry in memory (comparing decrypted bytes in constant time).
4. Commit the replacement `meta` and all replacement `entries` in a single multi-store IndexedDB `readwrite` transaction (`['meta', 'entries']`) that first re-reads and verifies the live `meta` and `entries` snapshot inside the same transaction. If a concurrent `put()` or rotation mutated the vault while derivation/encryption was in flight, the transaction aborts and retries on the fresh snapshot so no entry is ever stranded under an old key. Existing valid records are never deleted before the replacement authenticates, and any abort or crash before transaction completion rolls back atomically, leaving the last valid copy intact.
5. Guard pending `unlock()` and `rotate()` calls with a monotonic lock epoch so any concurrent `lock()`, window `blur`, or `visibilitychange` event cancels the in-flight operation and prevents it from restoring an unlocked session afterward.

## Secret Buffer Clearing

Where the JavaScript runtime permits direct buffer mutation, `KeyVault` zeroes temporary secret `Uint8Array` / `ArrayBuffer` buffers in `finally` blocks using `zeroize()`:

- UTF-8 passphrase byte buffers after `crypto.subtle.importKey(...)` (on both success and failure),
- Serialized plaintext byte buffers after `crypto.subtle.encrypt(...)`,
- Decrypted plaintext buffers after `crypto.subtle.decrypt(...)` during `get()`, unlock verification, and rotation.

WebCrypto `CryptoKey` handles are non-extractable (`extractable: false`) and dereferenced on `lock()`.

## Golden Test Vectors

Deterministic golden vectors for legacy `v1`, `v2` (`SHA-256`), and `v2` (`SHA-512`) envelopes live in [`test/vault/golden-vectors.json`](../../test/vault/golden-vectors.json) and are verified on every run by [`test/vault/key-vault.test.ts`](../../test/vault/key-vault.test.ts).
