import { describe, expect, it } from 'vitest';
import { redactText, redactValue } from '../src/redaction';

// Fake values only.
const secrets = {
  stellarSeed: 'S' + 'A'.repeat(55),
  hexKey: 'ab'.repeat(32),
  signature: '0x' + 'cd'.repeat(65),
  token: 'fake-token-123',
  rpcPassword: 'hunter2',
  rpcPathKey: 'pathkey999',
};

const message = [
  'sendTransaction failed',
  secrets.stellarSeed,
  secrets.hexKey,
  secrets.signature,
  `Bearer ${secrets.token}`,
  `https://user:${secrets.rpcPassword}@rpc.example.com/v1/${secrets.rpcPathKey}`,
].join(' ');

describe('redactText', () => {
  it('removes every secret', () => {
    const out = redactText(message);
    for (const secret of Object.values(secrets)) expect(out).not.toContain(secret);
  });

  it('keeps useful context', () => {
    const out = redactText(message);
    expect(out).toContain('sendTransaction failed');
    expect(out).toContain('https://rpc.example.com');
  });

  it('gives the same result every time', () => {
    expect(redactText(message)).toBe(redactText(message));
    expect(redactText(redactText(message))).toBe(redactText(message));
  });
});

describe('redactValue', () => {
  it('hides sensitive fields and raw bytes, keeps the rest', () => {
    const context: Record<string, unknown> = {
      chain: 'stellar',
      viewingKey: 'fake-viewing-key',
      nested: { memo: 'fake memo', bytes: new Uint8Array([1, 2, 3]) },
    };
    context.self = context;
    expect(redactValue(context)).toEqual({
      chain: 'stellar',
      viewingKey: '[REDACTED]',
      nested: { memo: '[REDACTED]', bytes: '[REDACTED]' },
      self: '[CIRCULAR]',
    });
  });
});
