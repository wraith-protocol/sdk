# SDK Error Handling Guide

The Wraith Protocol SDK (`@wraith-protocol/sdk`) provides a highly granular, typed hierarchy of custom error classes. This taxonomy allows developers to programmatically catch and handle specific error conditions without having to parse error message strings.

All custom errors extend a base `WraithError` class, which extends the native JavaScript `Error` class, ensuring complete backwards-compatibility.

---

## The Error Hierarchy

All custom exceptions are organized under six major categories:

```
WraithError (Abstract Base)
├── WraithInputError
│   ├── InvalidMetaAddressError
│   ├── InvalidNameError
│   ├── InvalidSignatureError
│   └── InvalidScalarError
├── WraithCryptoError
│   ├── KeyDerivationFailedError
│   ├── ViewTagMismatchError
│   └── ECDHFailedError
├── WraithNetworkError
│   ├── RPCRequestError
│   ├── RPCResponseError
│   ├── HorizonResponseError
│   ├── AgentResponseError
│   ├── RPCRetryExhaustedError
│   ├── RPCTimeoutError
│   ├── RPCAbortedError
│   ├── RetentionExceededError
│   ├── AnnouncementBudgetExceededError
│   ├── AnnouncementCursorError
│   ├── AnnouncementProviderError
│   └── AnnouncementResponseError
├── WraithContractError
│   ├── NameNotFoundError
│   ├── NameAlreadyRegisteredError
│   ├── InsufficientAuthError
│   └── ContractRevertError
├── WraithBuilderError
│   ├── InsufficientBalanceError
│   └── UnsupportedAssetError
└── WraithWalletError
    ├── WalletNotConnectedError
    ├── WalletUserRejectedError
    ├── WalletWrongNetworkError
    ├── WalletUnavailableError
    └── WalletRequestFailedError
```

---

## Reference & Stable Codes

Each error subclass contains three public properties:

1.  `name`: The name of the error class matching its type.
2.  `code`: A stable, serializable uppercase constant string (e.g. `"WRAITH/CRYPTO/VIEW_TAG_MISMATCH"`) to preserve identity across execution boundaries (e.g. logging servers or frontend-backend API bridges).
3.  `context`: A structured object containing domain-specific context.
4.  `docsLink`: A link pointing directly to the reference explanation.

### 1. Input Validation Errors (`WraithInputError`)

Thrown when parameters supplied to SDK functions fail syntactic, length, or boundary validation checks.

| Error Class               | Stable Code                           | Context Fields                                | Description                                                                                              |
| :------------------------ | :------------------------------------ | :-------------------------------------------- | :------------------------------------------------------------------------------------------------------- |
| `InvalidMetaAddressError` | `"WRAITH/INPUT/INVALID_META_ADDRESS"` | `metaAddress`, `reason`                       | Thrown when a stealth meta-address has an invalid prefix, length, or points.                             |
| `InvalidNameError`        | `"WRAITH/INPUT/INVALID_NAME"`         | `name`, `reason`                              | Thrown when a `.wraith` name is invalid (e.g. incorrect length, bad characters).                         |
| `InvalidSignatureError`   | `"WRAITH/INPUT/INVALID_SIGNATURE"`    | `signature`, `expectedLength`, `actualLength` | Thrown when a cryptographic signature has an incorrect length or invalid format.                         |
| `InvalidScalarError`      | `"WRAITH/INPUT/INVALID_SCALAR"`       | `scalar`, `reason`                            | Thrown when a computed private key scalar is out of valid bounds (e.g. is zero mod n).                   |
| `ScanBudgetExceededError` | `"WRAITH/INPUT/SCAN_BUDGET_EXCEEDED"` | `chain`, `kind`, `limit`, `processed`         | Thrown when a multi-chain scan reaches a per-chain request budget; the scan stops instead of truncating. |

### 2. Cryptographic Errors (`WraithCryptoError`)

Thrown when low-level mathematical operations or elliptic curve calculations fail.

| Error Class                | Stable Code                             | Context Fields             | Description                                                                              |
| :------------------------- | :-------------------------------------- | :------------------------- | :--------------------------------------------------------------------------------------- |
| `KeyDerivationFailedError` | `"WRAITH/CRYPTO/KEY_DERIVATION_FAILED"` | `reason`                   | Thrown when signature-to-stealth key derivations fail valid curve range checks.          |
| `ViewTagMismatchError`     | `"WRAITH/CRYPTO/VIEW_TAG_MISMATCH"`     | `expectedTag`, `actualTag` | Thrown when scanning announcements if view tag filters don't align.                      |
| `ECDHFailedError`          | `"WRAITH/CRYPTO/ECDH_FAILED"`           | `reason`                   | Thrown when elliptic curve Diffie-Hellman operations fail (e.g. public point off curve). |

### 3. Network & Connection Errors (`WraithNetworkError`)

Thrown when HTTP queries to Wraith APIs, Horizon/Soroban endpoints, Solana clusters, or CKB indexers fail.

| Error Class                       | Stable Code                                     | Context Fields                                     | Description                                                                                                                                                   |
| :-------------------------------- | :---------------------------------------------- | :------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RPCRequestError`                 | `"WRAITH/NETWORK/RPC_REQUEST"`                  | `url`, `statusCode`, `responseText`                | Thrown when an HTTP/RPC endpoint returns a non-2xx status code.                                                                                               |
| `RPCResponseError`                | `"WRAITH/NETWORK/RPC_RESPONSE"`                 | `chain`, `operation`, `field`, `reason`            | Thrown when an EVM subgraph, Solana RPC or CKB indexer payload is malformed, oversized or truncated.                                                          |
| `HorizonResponseError`            | `"WRAITH/NETWORK/HORIZON_RESPONSE"`             | `url`, `field`, `reason`                           | Thrown when Horizon answers 2xx but the body is oversized, malformed, or does not match the request.                                                          |
| `AgentResponseError`              | `"WRAITH/NETWORK/AGENT_RESPONSE"`               | `url`, `field`, `reason`                           | Thrown when the Wraith Agent API returns malformed JSON or invalid status/payment payloads.                                                                   |
| `RPCRetryExhaustedError`          | `"WRAITH/NETWORK/RPC_RETRY_EXHAUSTED"`          | `url`, `attempts`, `lastError`                     | Thrown when all query retry strategies have timed out or failed.                                                                                              |
| `RPCTimeoutError`                 | `"WRAITH/NETWORK/RPC_TIMEOUT"`                  | `url`, `endpoint`, `attempt`, `phase`, `timeoutMs` | Thrown when a Horizon/Soroban attempt exceeds its connect or request timeout.                                                                                 |
| `RPCAbortedError`                 | `"WRAITH/NETWORK/RPC_ABORTED"`                  | `url`                                              | Thrown when the caller's `AbortSignal` cancels a Horizon request; the signal's reason is on `cause`.                                                          |
| `RetentionExceededError`          | `"WRAITH/NETWORK/RETENTION_EXCEEDED"`           | `limit`, `actual`                                  | Thrown when querying historical logs beyond maximum retention boundaries.                                                                                     |
| `AnnouncementBudgetExceededError` | `"WRAITH/NETWORK/ANNOUNCEMENT_BUDGET_EXCEEDED"` | `chain`, `budget`, `limit`, `fetched`, `cursor`    | Thrown when an announcement fetch reaches its `maxPages` or `maxItems` bound; `partial` holds the announcements fetched so far and `cursor` resumes the scan. |
| `AnnouncementCursorError`         | `"WRAITH/NETWORK/ANNOUNCEMENT_CURSOR"`          | `chain`, `cursor`, `reason`                        | Thrown when a resume cursor is malformed, repeats forever, or is missing while more pages remain.                                                             |
| `AnnouncementProviderError`       | `"WRAITH/NETWORK/ANNOUNCEMENT_PROVIDER"`        | `chain`, `endpoint`, `reason`, `retryable`         | Thrown when the EVM subgraph, Solana RPC or CKB indexer reports its own failure.                                                                              |
| `AnnouncementResponseError`       | `"WRAITH/NETWORK/ANNOUNCEMENT_RESPONSE"`        | `chain`, `endpoint`, `field`, `reason`             | Thrown when a provider answers successfully but the payload did not match the schema; it is not retried.                                                      |

When the Horizon or Soroban RPC client gives up, `RPCRetryExhaustedError.cause` holds the last attempt's error, such as an `RPCTimeoutError`. See [Stellar Horizon and RPC request timeouts](./chains/stellar-request-timeouts.md).

The EVM, Solana and CKB announcement fetchers share the same bounds and error types even though their pagination models differ:

- `RPCRequestError`, `RPCTimeoutError`, `RPCAbortedError` and `RPCRetryExhaustedError` cover the transport: non-retryable HTTP statuses, per-attempt timeouts, caller cancellation and exhausted retries.
- `AnnouncementProviderError` is a provider-level rejection (GraphQL `errors`, a JSON-RPC `error` object, or a rejected Solana RPC call). Retryable provider failures are retried first; if they persist, the last one is attached as `RPCRetryExhaustedError.cause`.
- `AnnouncementResponseError` means the request succeeded but the payload did not match the schema, so retrying cannot help.
- `RPCResponseError` covers the bounded body and record schemas shared by the EVM, Solana and CKB announcement sources. It reports `chain`, `operation` and the failing `field`; response values are never included in its message.
- `AnnouncementCursorError` guards resumption: `reason` is `"malformed"` for a cursor this SDK did not produce, `"repeated"` when the provider returns the same cursor twice, and `"missing"` when it claims more pages without one.
- `AnnouncementBudgetExceededError.partial` and `.cursor` keep partial progress, so a scan can persist its position and resume instead of restarting.

### 4. Smart Contract Errors (`WraithContractError`)

Thrown when on-chain interactions or blockchain registries return errors.

| Error Class                  | Stable Code                                 | Context Fields       | Description                                                                   |
| :--------------------------- | :------------------------------------------ | :------------------- | :---------------------------------------------------------------------------- |
| `NameNotFoundError`          | `"WRAITH/CONTRACT/NAME_NOT_FOUND"`          | `name`               | Thrown when attempting to resolve a `.wraith` name that is not registered.    |
| `NameAlreadyRegisteredError` | `"WRAITH/CONTRACT/NAME_ALREADY_REGISTERED"` | `name`, `owner`      | Thrown when registering a name that is already owned.                         |
| `InsufficientAuthError`      | `"WRAITH/CONTRACT/INSUFFICIENT_AUTH"`       | `required`, `actual` | Thrown when a name update or release transaction is signed by a non-owner.    |
| `ContractRevertError`        | `"WRAITH/CONTRACT/CONTRACT_REVERT"`         | `reason`, `txHash`   | Thrown when a contract method call or transaction execution reverts on-chain. |

### 5. Transaction Builder Errors (`WraithBuilderError`)

Thrown during local transaction preparation before submission.

| Error Class                | Stable Code                             | Context Fields                | Description                                                                                |
| :------------------------- | :-------------------------------------- | :---------------------------- | :----------------------------------------------------------------------------------------- |
| `InsufficientBalanceError` | `"WRAITH/BUILDER/INSUFFICIENT_BALANCE"` | `required`, `actual`, `asset` | Thrown when the local wallet balance is insufficient to pay for private transfers or fees. |
| `UnsupportedAssetError`    | `"WRAITH/BUILDER/UNSUPPORTED_ASSET"`    | `asset`, `chain`              | Thrown when trying to build transactions for an asset or chain not supported by the SDK.   |

### 6. Wallet Errors (`WraithWalletError`)

Produced by `normalizeWalletError()`, `withNormalizedWalletErrors()`, `assertWalletNetwork()` and the wallet adapters' `getNetwork()`. They give viem, Solana wallet-adapter and Freighter failures one set of classes; the provider's original error is kept on `cause`. See [wallet-adapters.md](./wallet-adapters.md) for how each provider's errors map onto them.

| Error Class                | Stable Code                      | Context Fields                                                        | Description                                                                                         |
| :------------------------- | :------------------------------- | :-------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------- |
| `WalletNotConnectedError`  | `"WRAITH/WALLET/NOT_CONNECTED"`  | `chain`, `reason`, `providerCode`                                     | The wallet is not connected, is locked, has not authorised the site, or disconnected.               |
| `WalletUserRejectedError`  | `"WRAITH/WALLET/USER_REJECTED"`  | `chain`, `reason`, `providerCode`                                     | The user declined the request or closed the wallet window.                                          |
| `WalletWrongNetworkError`  | `"WRAITH/WALLET/WRONG_NETWORK"`  | `chain`, `reason`, `providerCode`, `expectedNetwork`, `actualNetwork` | The wallet is on a different network than the request needs, or does not know the requested chain.  |
| `WalletUnavailableError`   | `"WRAITH/WALLET/UNAVAILABLE"`    | `chain`, `reason`, `providerCode`                                     | No usable wallet: not installed, not ready in this environment, or unable to perform the operation. |
| `WalletRequestFailedError` | `"WRAITH/WALLET/REQUEST_FAILED"` | `chain`, `reason`, `providerCode`                                     | Any other wallet failure. The provider's code and message are kept for inspection.                  |

---

## Developer Code Examples

### 1. Granular Catch Block

```typescript
import { Wraith } from '@wraith-protocol/sdk';
import { NameNotFoundError, RPCRequestError } from '@wraith-protocol/sdk';

const wraith = new Wraith({ apiKey: 'wraith_prod_...' });

try {
  const agent = await wraith.getAgentByName('nonexistent.wraith');
} catch (error) {
  if (error instanceof NameNotFoundError) {
    console.error(`Please register "${error.context.name}" before proceeding.`);
  } else if (error instanceof RPCRequestError) {
    console.error(`API server returned an error: Code ${error.statusCode}`);
  } else {
    console.error('An unexpected error occurred:', error);
  }
}
```

### 2. Category-based Filtering

You can catch broader error classes if you only want to distinguish between validation, cryptographic, or network issues:

```typescript
import { WraithInputError, WraithNetworkError } from '@wraith-protocol/sdk';

try {
  // Key derivation or address validation
} catch (error) {
  if (error instanceof WraithInputError) {
    // Catch-all for InvalidMetaAddress, InvalidSignature, InvalidName, etc.
    alert('Please check your input parameters and try again.');
  } else if (error instanceof WraithNetworkError) {
    alert('Network connection problem. Please verify your connection.');
  }
}
```

### 3. Serialization to JSON

When passing errors between execution layers (e.g. returning an error from a serverless background worker to a web client), all custom fields are fully preserved:

```typescript
const error = new InvalidMetaAddressError('st:eth:invalid', 'wrong length');

console.log(JSON.stringify(error, null, 2));
```

**Output:**

```json
{
  "name": "InvalidMetaAddressError",
  "message": "Invalid stealth meta-address format: \"st:eth:invalid\". wrong length (See https://docs.wraith.dev/sdk/errors#invalid-meta-address)",
  "code": "WRAITH/INPUT/INVALID_META_ADDRESS",
  "docsLink": "https://docs.wraith.dev/sdk/errors#invalid-meta-address",
  "context": {
    "metaAddress": "st:eth:invalid",
    "reason": "wrong length"
  }
}
```

---

## Actionable Fix Hints with `describe()`

Every `WraithError` instance exposes a `describe(): string` method in addition to `message`, `code`, `context`, and `docsLink`. Where `message` is a compact, log-friendly summary, `describe()` returns a longer, human-readable hint — templated from the error's `context` — that suggests one or two concrete next steps, plus a link to the relevant docs anchor. This means console output and error toasts can surface useful guidance without a round-trip to the docs site.

`WraithError` defines a generic fallback `describe()`, and every concrete subclass overrides it with a hint tailored to that specific failure mode.

### Example

```ts
import { InsufficientBalanceError } from '@wraith-protocol/sdk';

try {
  // ... build a transaction
} catch (err) {
  if (err instanceof InsufficientBalanceError) {
    console.error(err.message); // compact summary, e.g. for log lines
    console.error(err.describe());
    // "Not enough balance of XLM to build this transaction — need 100, have 50.
    //  Try: fund the account, reduce the amount, or account for network fees
    //  separately from the transfer amount. See https://docs.wraith.dev/sdk/errors#insufficient-balance."
  }
}
```

This makes `describe()` well suited for error toasts and CLI output, where a developer (or end user) needs to know what to try next without leaving the app.
