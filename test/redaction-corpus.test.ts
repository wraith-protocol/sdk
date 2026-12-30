import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  RPCRequestError,
  RPCTimeoutError,
  InvalidScalarError,
  InvalidSignatureError,
} from '../src/errors';
import { redactValue } from '../src/redaction';
import { setTracer, withSpan } from '../src/telemetry';

// Fake values only. One entry per category in the acceptance criteria.
const secrets = {
  viewingKey: 'ab'.repeat(32),
  seed: 'S' + 'A'.repeat(55),
  mnemonic: 'abandon ability able about above absent',
  signature: '0x' + 'cd'.repeat(65),
  token: 'fake-bearer-123',
  rpcPassword: 'hunter2',
  rpcPathKey: 'pathkey999',
  envelope: 'fake-ciphertext-payload',
  metadata: 'fake-decrypted-note',
};

const url = `https://user:${secrets.rpcPassword}@rpc.example.com/v1/${secrets.rpcPathKey}`;
const body = `${secrets.viewingKey} ${secrets.seed} ${secrets.signature} Bearer ${secrets.token}`;
const context = {
  operation: 'scan',
  viewingKey: secrets.viewingKey,
  mnemonic: secrets.mnemonic,
  envelope: { ciphertext: secrets.envelope },
  metadata: secrets.metadata,
};

function expectClean(output: string) {
  for (const secret of Object.values(secrets)) expect(output).not.toContain(secret);
}

describe('secret corpus', () => {
  const errors = () => [
    new RPCRequestError(url, 500, body),
    new RPCTimeoutError({ url, endpoint: url, attempt: 1, phase: 'request', timeoutMs: 5 }),
  ];

  it('is absent from every error surface', () => {
    for (const error of errors()) {
      expectClean(
        [
          error.message,
          error.stack,
          error.describe(),
          JSON.stringify(error),
          JSON.stringify(error.context),
          JSON.stringify({ ...error }),
          inspect(error, { depth: 10 }),
        ].join('\n'),
      );
      expect(error.message).toContain('https://rpc.example.com');
    }
  });

  it('is absent from structured context, and public keys survive', () => {
    const safe = redactValue({ ...context, spendingPubKey: 'GPUBLIC' });
    expectClean(JSON.stringify(safe));
    expect(safe).toMatchObject({ operation: 'scan', spendingPubKey: 'GPUBLIC' });
  });

  it('does not echo rejected scalars or signatures', () => {
    expect(new InvalidScalarError(123456789n).message).not.toContain('123456789');
    expect(new InvalidSignatureError(secrets.token).message).not.toContain(secrets.token);
  });

  it('never reaches a telemetry hook', () => {
    const seen: unknown[] = [];
    setTracer({
      startSpan: (name, attributes) => {
        seen.push(name, attributes);
        return {
          setAttribute: (key, value) => seen.push(key, value),
          recordException: (error) => seen.push(inspect(error, { depth: 10 })),
          end() {},
        };
      },
    });
    const failure = Object.assign(new Error(`${body} ${url}`), { raw: context });
    try {
      expect(() =>
        withSpan('op', { url, token: secrets.token }, (span) => {
          span.setAttribute('wraith.rpc.endpoint', url);
          throw failure;
        }),
      ).toThrow(failure);
    } finally {
      setTracer(null);
    }
    expectClean(inspect(seen, { depth: 10 }));
  });

  it('keeps raw provider bodies out of serialized errors and tracer output', () => {
    const responseText = JSON.stringify({
      metadata: secrets.metadata,
      envelope: { ciphertext: secrets.envelope },
    });
    const error = new RPCRequestError(url, 502, responseText);
    const seen: Error[] = [];
    const tracer = {
      startSpan: () => ({
        setAttribute() {},
        recordException: (recorded: unknown) => seen.push(recorded as Error),
        end() {},
      }),
    };

    expect(() =>
      withSpan(
        'op',
        undefined,
        () => {
          throw error;
        },
        tracer,
      ),
    ).toThrow(error);

    const [recorded] = seen;
    expectClean(
      [
        JSON.stringify(error),
        JSON.stringify({ ...error }),
        inspect(error, { depth: 10 }),
        inspect(recorded, { depth: 10, showHidden: true }),
      ].join('\n'),
    );
    expect(error.responseText).toBe(responseText);
    expect(recorded!.message).toContain('https://rpc.example.com');
    expect(recorded!.message).toContain('status 502');
  });

  it('drops provider-supplied error names and codes that are not identifiers', () => {
    const seen: unknown[] = [];
    const failure = Object.assign(new Error('request failed'), {
      name: `Bearer ${secrets.token}`,
      code: `Bearer ${secrets.rpcPassword}`,
    });
    const tracer = {
      startSpan: () => ({
        setAttribute() {},
        recordException: (recorded: unknown) => seen.push(recorded),
        end() {},
      }),
    };

    expect(() =>
      withSpan(
        'op',
        undefined,
        () => {
          throw failure;
        },
        tracer,
      ),
    ).toThrow(failure);

    expectClean(inspect(seen, { depth: 10, showHidden: true }));
    expect(seen[0]).toMatchObject({ name: 'Error', message: 'request failed' });
    expect(seen[0]).not.toHaveProperty('code');
  });

  it('is deterministic', () => {
    expect(redactValue(context)).toEqual(redactValue(context));
  });
});
