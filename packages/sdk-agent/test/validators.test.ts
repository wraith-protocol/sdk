import { describe, test, expect } from 'vitest';
import {
  AgentResponseError,
  validateAgentInfo,
  validateAgentInfoList,
  validateExportedKey,
  validateConversationList,
  validateMessageList,
  validateNotificationList,
} from '../src/client';
import { Chain } from '../src/types';

const URL_BASE = 'https://agent.test';

/** A value that must never be echoed back inside an error message. */
const SENTINEL = 'payload-leak-sentinel';

const validAgent = {
  id: 'agent-001',
  name: 'alice',
  chains: [Chain.Horizen],
  addresses: { [Chain.Horizen]: '0xabc123' },
  metaAddresses: { [Chain.Horizen]: 'st:eth:0xdef456' },
};

const validConversation = {
  id: 'conv-001',
  title: 'First chat',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

const validNotification = {
  id: 7,
  type: 'payment',
  title: 'Payment received',
  body: 'You received 1 USDC',
  read: false,
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('validateAgentInfo', () => {
  test('accepts a valid agent record', () => {
    const info = validateAgentInfo(validAgent, URL_BASE);
    expect(info.id).toBe('agent-001');
    expect(info.chains).toEqual([Chain.Horizen]);
    expect(info.addresses[Chain.Horizen]).toBe('0xabc123');
  });

  test('rejects a non-object body', () => {
    expect(() => validateAgentInfo('nope', URL_BASE)).toThrow(AgentResponseError);
    expect(() => validateAgentInfo(null, URL_BASE)).toThrow(AgentResponseError);
  });

  test('rejects a wrong-typed id', () => {
    expect(() => validateAgentInfo({ ...validAgent, id: 42 }, URL_BASE)).toThrow(
      /id: must be a string/,
    );
  });

  test('rejects a missing name', () => {
    const { name: _name, ...rest } = validAgent;
    expect(() => validateAgentInfo(rest, URL_BASE)).toThrow(/name: must be a string/);
  });

  test('rejects an oversized id', () => {
    const payload = { ...validAgent, id: 'x'.repeat(257) };
    expect(() => validateAgentInfo(payload, URL_BASE)).toThrow(/at most 256 characters/);
  });

  test('rejects an unsupported chain label', () => {
    const payload = {
      ...validAgent,
      chains: ['not-a-chain'],
      addresses: { 'not-a-chain': '0xabc' },
      metaAddresses: { 'not-a-chain': 'st:0xdef' },
    };
    expect(() => validateAgentInfo(payload, URL_BASE)).toThrow(/is not a supported chain/);
  });

  test('rejects an address table missing a declared chain', () => {
    const payload = { ...validAgent, addresses: {} };
    expect(() => validateAgentInfo(payload, URL_BASE)).toThrow(/missing an entry for "horizen"/);
  });

  test('rejects a meta address table with a non-string value', () => {
    const payload = { ...validAgent, metaAddresses: { [Chain.Horizen]: 12 } };
    expect(() => validateAgentInfo(payload, URL_BASE)).toThrow(AgentResponseError);
  });

  test('does not echo payload values in the error text', () => {
    let error: unknown;
    try {
      validateAgentInfo({ ...validAgent, name: SENTINEL, chains: [SENTINEL] }, URL_BASE);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(AgentResponseError);
    expect((error as Error).message).not.toContain(SENTINEL);
  });
});

describe('validateAgentInfoList', () => {
  test('accepts a list of valid agents', () => {
    expect(validateAgentInfoList([validAgent, validAgent], URL_BASE)).toHaveLength(2);
  });

  test('rejects a non-array payload', () => {
    expect(() => validateAgentInfoList(validAgent, URL_BASE)).toThrow(/agents: must be an array/);
  });

  test('reports the failing index for a malformed nested record', () => {
    expect(() => validateAgentInfoList([validAgent, { ...validAgent, id: 5 }], URL_BASE)).toThrow(
      /agents\[1\]\.id/,
    );
  });
});

describe('validateExportedKey', () => {
  test('accepts a valid secret', () => {
    expect(validateExportedKey({ secret: 'key-material' }, URL_BASE).secret).toBe('key-material');
  });

  test('rejects a missing secret', () => {
    expect(() => validateExportedKey({}, URL_BASE)).toThrow(/must be a string/);
  });

  test('rejects an oversized secret', () => {
    expect(() => validateExportedKey({ secret: 'k'.repeat(16_385) }, URL_BASE)).toThrow(
      /at most 16384 characters/,
    );
  });
});

describe('validateConversationList', () => {
  test('accepts a valid conversation list', () => {
    expect(validateConversationList([validConversation], URL_BASE)).toHaveLength(1);
  });

  test('rejects a nested record that is not an object', () => {
    expect(() => validateConversationList(['nope'], URL_BASE)).toThrow(
      /conversation record must be an object/,
    );
  });

  test('rejects a missing updatedAt', () => {
    const { updatedAt: _updatedAt, ...rest } = validConversation;
    expect(() => validateConversationList([rest], URL_BASE)).toThrow(/updatedAt: must be a string/);
  });
});

describe('validateMessageList', () => {
  test('accepts a valid message list, including empty text', () => {
    const messages = validateMessageList(
      [
        { role: 'user', text: 'hi' },
        { role: 'assistant', text: '' },
      ],
      URL_BASE,
    );
    expect(messages).toHaveLength(2);
    expect(messages[1].text).toBe('');
  });

  test('rejects a non-array payload', () => {
    expect(() => validateMessageList({ role: 'user' }, URL_BASE)).toThrow(
      /messages: must be an array/,
    );
  });

  test('rejects a wrong-typed role', () => {
    expect(() => validateMessageList([{ role: 1, text: 'hi' }], URL_BASE)).toThrow(
      /messages\[0\]\.role: must be a string/,
    );
  });
});

describe('validateNotificationList', () => {
  test('accepts a valid notification list', () => {
    const list = validateNotificationList(
      { notifications: [validNotification], unreadCount: 1 },
      URL_BASE,
    );
    expect(list.notifications).toHaveLength(1);
    expect(list.unreadCount).toBe(1);
  });

  test('rejects a non-object payload', () => {
    expect(() => validateNotificationList([validNotification], URL_BASE)).toThrow(
      /expected a JSON object/,
    );
  });

  test('rejects a non-integer notification id', () => {
    expect(() =>
      validateNotificationList(
        { notifications: [{ ...validNotification, id: 1.5 }], unreadCount: 0 },
        URL_BASE,
      ),
    ).toThrow(/must be a non-negative integer/);
  });

  test('accepts Number.MAX_SAFE_INTEGER as a notification id', () => {
    const list = validateNotificationList(
      { notifications: [{ ...validNotification, id: Number.MAX_SAFE_INTEGER }], unreadCount: 0 },
      URL_BASE,
    );
    expect(list.notifications[0].id).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('rejects the first integer beyond Number.MAX_SAFE_INTEGER', () => {
    let error: unknown;
    try {
      validateNotificationList(
        {
          notifications: [{ ...validNotification, id: Number.MAX_SAFE_INTEGER + 1 }],
          unreadCount: 0,
        },
        URL_BASE,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AgentResponseError);
    expect((error as AgentResponseError).field).toBe('notifications[0].id');
    expect((error as Error).message).toMatch(/must be a non-negative integer/);
  });

  test('rejects an oversized numeric notification id', () => {
    let error: unknown;
    try {
      validateNotificationList(
        { notifications: [{ ...validNotification, id: 1e30 }], unreadCount: 0 },
        URL_BASE,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AgentResponseError);
    expect((error as AgentResponseError).field).toBe('notifications[0].id');
  });

  test('rejects a non-boolean read flag', () => {
    expect(() =>
      validateNotificationList(
        { notifications: [{ ...validNotification, read: 'no' }], unreadCount: 0 },
        URL_BASE,
      ),
    ).toThrow(/read: must be a boolean/);
  });

  test('rejects a wrong-typed unreadCount', () => {
    expect(() =>
      validateNotificationList({ notifications: [], unreadCount: '3' }, URL_BASE),
    ).toThrow(/unreadCount: must be a non-negative integer/);
  });
});
