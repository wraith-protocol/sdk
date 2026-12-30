# Redaction policy

The SDK redacts diagnostic data in `src/redaction.ts`.

| Surface                                                           | What it contains                                     |
| ----------------------------------------------------------------- | ---------------------------------------------------- |
| `WraithError` message, stack, `context`, `toJSON()`, Node inspect | Redacted                                             |
| `url` and `endpoint` on SDK errors                                | Redacted                                             |
| Tracer span attributes                                            | Redacted                                             |
| Tracer `recordException`                                          | A new `Error` with only `name`, `message` and `code` |
| `sdk-agent` `scan` matches                                        | `stealthAddress`, `ephemeralPubKey`                  |

URLs keep their scheme, host and recognised path segments. Logins, queries,
fragments and other path segments are removed.

Set `includeSensitiveFields: true` on `createClaudeAgentTools` to also get
`stealthPrivateScalar` and `metadata`. Never send those to a model or a log.

Provider response bodies are not part of any diagnostic. Code that needs one, for
example to read Horizon result codes, can use `RPCRequestError.responseText`.
It is raw, so do not log it. Tracer `name` and `code` are passed on only when they
look like identifiers.

## Limits

- Messages from non-SDK errors are pattern-scrubbed only, so a JSON body inside one can pass through.
- `error.cause` keeps the original provider error. Do not log it directly.
- A secret in a URL subdomain, or an unlabelled seed phrase in free text, is not detected.
- `send` and `withdraw` results still carry the caller's `memo`, which is needed to sign.
