import { AgentResponseError, RPCRequestError } from '@wraith-protocol/sdk';
import type {
  WraithConfig,
  AgentConfig,
  AgentInfo,
  AgentStatus,
  ChatResponse,
  ToolCall,
  Balance,
  Payment,
  Message,
  Notification,
  NotificationList,
  Conversation,
  RequestOptions,
} from './types';
import { Chain } from './types';

export { AgentResponseError, RPCRequestError };

const DEFAULT_BASE_URL = 'https://api.wraith.dev';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Maximum characters accepted for identifiers, names and chain labels. */
const MAX_ID_CHARS = 256;
/** Maximum characters accepted for titles and short body fields. */
const MAX_SHORT_TEXT_CHARS = 1_024;
/** Maximum characters accepted for long text fields (messages, keys, notification bodies). */
const MAX_LONG_TEXT_CHARS = 16_384;
/** Maximum entries accepted in any single response collection. */
const MAX_COLLECTION_ENTRIES = 1_000;
/** Maximum chains accepted on a single agent record. */
const MAX_AGENT_CHAINS = 32;
/** Maximum characters accepted for a balance amount string. */
const MAX_BALANCE_CHARS = 128;
/** Maximum entries accepted in a token balance table. */
const MAX_TOKEN_ENTRIES = 128;

const KNOWN_CHAINS: ReadonlySet<string> = new Set<string>(Object.values(Chain));

async function readResponseText(response: Response, url: string): Promise<string> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new AgentResponseError(url, 'body', 'exceeds maximum size');
  }

  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new AgentResponseError(url, 'body', 'exceeds maximum size');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Joins a dotted field path without leaving a leading or trailing dot. */
function fieldPath(prefix: string, key: string): string {
  return prefix ? `${prefix}.${key}` : key;
}

interface StringRules {
  allowEmpty?: boolean;
  maxChars?: number;
}

interface StringRecordRules {
  maxEntries?: number;
  maxValueChars?: number;
  description?: string;
}

/**
 * Validates a scalar string field, including its maximum length.
 *
 * @param value Candidate value.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @param rules Emptiness and length limits.
 * @returns The validated string.
 * @throws {AgentResponseError} If the value is not a string, is empty when required, or is oversized.
 */
function requireString(
  value: unknown,
  url: string,
  field: string,
  rules: StringRules = {},
): string {
  const { allowEmpty = false, maxChars = MAX_SHORT_TEXT_CHARS } = rules;

  if (typeof value !== 'string') {
    throw new AgentResponseError(url, field, 'must be a string');
  }

  if (!allowEmpty && value.trim().length === 0) {
    throw new AgentResponseError(url, field, 'must be a non-empty string');
  }

  if (value.length > maxChars) {
    throw new AgentResponseError(url, field, `must be at most ${maxChars} characters`);
  }

  return value;
}

/**
 * Validates a nested scalar string field of a record.
 *
 * @param payload Parent record.
 * @param key Property name.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @param rules Emptiness and length limits.
 * @returns The validated string.
 * @throws {AgentResponseError} If the value is missing, not a string, empty when required, or oversized.
 */
function requireStringField(
  payload: Record<string, unknown>,
  key: string,
  url: string,
  field: string,
  rules: StringRules = {},
): string {
  return requireString(payload[key], url, field, rules);
}

/**
 * Validates a response collection, including its maximum entry count.
 *
 * @param value Candidate value.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @param maxEntries Maximum accepted entries.
 * @returns The validated array.
 * @throws {AgentResponseError} If the value is not an array or has too many entries.
 */
function requireArray(
  value: unknown,
  url: string,
  field: string,
  maxEntries: number = MAX_COLLECTION_ENTRIES,
): unknown[] {
  if (!Array.isArray(value)) {
    throw new AgentResponseError(url, field, 'must be an array');
  }

  if (value.length > maxEntries) {
    throw new AgentResponseError(url, field, `must have at most ${maxEntries} entries`);
  }

  return value;
}

/**
 * Validates a `{ [key]: string }` mapping such as an agent's address table.
 *
 * Entry problems are always reported by position (`field[index]`), never by the
 * provider-supplied key, so response keys cannot leak into error messages.
 *
 * @param value Candidate value.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @param rules Entry-count, value-length and description overrides.
 * @returns A copy of the validated mapping.
 * @throws {AgentResponseError} If the value is not an object of non-empty strings.
 */
function requireStringRecord(
  value: unknown,
  url: string,
  field: string,
  rules: StringRecordRules = {},
): Record<string, string> {
  const {
    maxEntries = MAX_COLLECTION_ENTRIES,
    maxValueChars = MAX_ID_CHARS,
    description = 'an object mapping keys to strings',
  } = rules;

  if (!isRecord(value)) {
    throw new AgentResponseError(url, field, `must be ${description}`);
  }

  const entries = Object.entries(value);
  if (entries.length > maxEntries) {
    throw new AgentResponseError(url, field, `must have at most ${maxEntries} entries`);
  }

  const record: Record<string, string> = {};
  for (const [index, [key, entry]] of entries.entries()) {
    const entryField = `${field}[${index}]`;
    if (!isNonEmptyString(key)) {
      throw new AgentResponseError(url, entryField, 'key must be a non-empty string');
    }
    if (key.length > MAX_ID_CHARS) {
      throw new AgentResponseError(
        url,
        entryField,
        `key must be at most ${MAX_ID_CHARS} characters`,
      );
    }
    record[key] = requireString(entry, url, entryField, { maxChars: maxValueChars });
  }

  return record;
}

/**
 * Validates a raw single-agent response payload at runtime.
 *
 * @param payload Parsed JSON value from the server.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @returns Validated {@link AgentInfo}.
 * @throws {AgentResponseError} If the payload is not an object or any field is missing, wrong-typed or oversized.
 */
export function validateAgentInfo(payload: unknown, url: string, field = ''): AgentInfo {
  if (!isRecord(payload)) {
    throw new AgentResponseError(url, fieldPath(field, 'body') || 'body', 'expected a JSON object');
  }

  const id = requireStringField(payload, 'id', url, fieldPath(field, 'id'), {
    maxChars: MAX_ID_CHARS,
  });
  const name = requireStringField(payload, 'name', url, fieldPath(field, 'name'), {
    maxChars: MAX_ID_CHARS,
  });

  const rawChains = requireArray(payload.chains, url, fieldPath(field, 'chains'), MAX_AGENT_CHAINS);
  const chains: Chain[] = rawChains.map((entry, index) => {
    const chainField = `${fieldPath(field, 'chains')}[${index}]`;
    const chain = requireString(entry, url, chainField, { maxChars: MAX_ID_CHARS });
    if (!KNOWN_CHAINS.has(chain)) {
      throw new AgentResponseError(url, chainField, 'is not a supported chain');
    }
    return chain as Chain;
  });

  const addresses = requireStringRecord(payload.addresses, url, fieldPath(field, 'addresses'), {
    maxEntries: MAX_AGENT_CHAINS,
  });
  const metaAddresses = requireStringRecord(
    payload.metaAddresses,
    url,
    fieldPath(field, 'metaAddresses'),
    { maxEntries: MAX_AGENT_CHAINS },
  );

  for (const chain of chains) {
    if (chain === Chain.All) continue;
    if (!(chain in addresses)) {
      throw new AgentResponseError(
        url,
        fieldPath(field, 'addresses'),
        `is missing an entry for "${chain}"`,
      );
    }
    if (!(chain in metaAddresses)) {
      throw new AgentResponseError(
        url,
        fieldPath(field, 'metaAddresses'),
        `is missing an entry for "${chain}"`,
      );
    }
  }

  return {
    id,
    name,
    chains,
    addresses: addresses as Record<Chain, string>,
    metaAddresses: metaAddresses as Record<Chain, string>,
  };
}

/**
 * Validates a raw agent-list response payload at runtime.
 *
 * @param payload Parsed JSON value from the server.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @returns Validated {@link AgentInfo} records.
 * @throws {AgentResponseError} If the payload is not an array of valid agent records.
 */
export function validateAgentInfoList(
  payload: unknown,
  url: string,
  field = 'agents',
): AgentInfo[] {
  const entries = requireArray(payload, url, field);
  return entries.map((entry, index) => validateAgentInfo(entry, url, `${field}[${index}]`));
}

/**
 * Validates a raw `POST /agent/:id/export` response payload at runtime.
 *
 * @param payload Parsed JSON value from the server.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @returns Validated `{ secret }` object.
 * @throws {AgentResponseError} If the payload is not an object with a non-empty `secret` string.
 */
export function validateExportedKey(
  payload: unknown,
  url: string,
  field = 'body',
): { secret: string } {
  if (!isRecord(payload)) {
    throw new AgentResponseError(url, field, 'expected a JSON object');
  }

  return {
    secret: requireStringField(payload, 'secret', url, 'secret', {
      maxChars: MAX_LONG_TEXT_CHARS,
    }),
  };
}

/**
 * Validates a raw conversation-list response payload at runtime.
 *
 * @param payload Parsed JSON value from the server.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @returns Validated {@link Conversation} records.
 * @throws {AgentResponseError} If the payload is not an array of conversation records.
 */
export function validateConversationList(
  payload: unknown,
  url: string,
  field = 'conversations',
): Conversation[] {
  const entries = requireArray(payload, url, field);
  return entries.map((entry, index) => {
    const recordField = `${field}[${index}]`;
    if (!isRecord(entry)) {
      throw new AgentResponseError(url, recordField, 'conversation record must be an object');
    }
    return {
      id: requireStringField(entry, 'id', url, fieldPath(recordField, 'id'), {
        maxChars: MAX_ID_CHARS,
      }),
      title: requireStringField(entry, 'title', url, fieldPath(recordField, 'title'), {
        allowEmpty: true,
        maxChars: MAX_SHORT_TEXT_CHARS,
      }),
      createdAt: requireStringField(entry, 'createdAt', url, fieldPath(recordField, 'createdAt'), {
        maxChars: MAX_ID_CHARS,
      }),
      updatedAt: requireStringField(entry, 'updatedAt', url, fieldPath(recordField, 'updatedAt'), {
        maxChars: MAX_ID_CHARS,
      }),
    };
  });
}

/**
 * Validates a raw conversation-messages response payload at runtime.
 *
 * @param payload Parsed JSON value from the server.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @returns Validated {@link Message} records.
 * @throws {AgentResponseError} If the payload is not an array of `{ role, text }` records.
 */
export function validateMessageList(payload: unknown, url: string, field = 'messages'): Message[] {
  const entries = requireArray(payload, url, field);
  return entries.map((entry, index) => {
    const recordField = `${field}[${index}]`;
    if (!isRecord(entry)) {
      throw new AgentResponseError(url, recordField, 'message record must be an object');
    }
    return {
      role: requireStringField(entry, 'role', url, fieldPath(recordField, 'role'), {
        maxChars: MAX_ID_CHARS,
      }),
      text: requireStringField(entry, 'text', url, fieldPath(recordField, 'text'), {
        allowEmpty: true,
        maxChars: MAX_LONG_TEXT_CHARS,
      }),
    };
  });
}

/**
 * Validates a raw notifications response payload at runtime.
 *
 * @param payload Parsed JSON value from the server.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @returns Validated {@link NotificationList}.
 * @throws {AgentResponseError} If the payload is not an object with a valid notifications array and unread count.
 */
export function validateNotificationList(
  payload: unknown,
  url: string,
  field = '',
): NotificationList {
  if (!isRecord(payload)) {
    throw new AgentResponseError(url, fieldPath(field, 'body') || 'body', 'expected a JSON object');
  }

  const notificationsField = fieldPath(field, 'notifications') || 'notifications';
  const entries = requireArray(payload.notifications, url, notificationsField);

  const notifications: Notification[] = entries.map((entry, index) => {
    const recordField = `${notificationsField}[${index}]`;
    if (!isRecord(entry)) {
      throw new AgentResponseError(url, recordField, 'notification record must be an object');
    }

    if (!Number.isSafeInteger(entry.id) || (entry.id as number) < 0) {
      throw new AgentResponseError(
        url,
        fieldPath(recordField, 'id'),
        'must be a non-negative integer',
      );
    }

    if (typeof entry.read !== 'boolean') {
      throw new AgentResponseError(url, fieldPath(recordField, 'read'), 'must be a boolean');
    }

    return {
      id: entry.id as number,
      type: requireStringField(entry, 'type', url, fieldPath(recordField, 'type'), {
        maxChars: MAX_ID_CHARS,
      }),
      title: requireStringField(entry, 'title', url, fieldPath(recordField, 'title'), {
        allowEmpty: true,
        maxChars: MAX_SHORT_TEXT_CHARS,
      }),
      body: requireStringField(entry, 'body', url, fieldPath(recordField, 'body'), {
        allowEmpty: true,
        maxChars: MAX_LONG_TEXT_CHARS,
      }),
      read: entry.read,
      createdAt: requireStringField(entry, 'createdAt', url, fieldPath(recordField, 'createdAt'), {
        maxChars: MAX_ID_CHARS,
      }),
    };
  });

  if (!Number.isSafeInteger(payload.unreadCount) || (payload.unreadCount as number) < 0) {
    throw new AgentResponseError(url, 'unreadCount', 'must be a non-negative integer');
  }

  return {
    notifications,
    unreadCount: payload.unreadCount as number,
  };
}

/**
 * Validates a raw `/agent/:id/status` response payload at runtime.
 *
 * @param payload Parsed JSON value from the server.
 * @param url Endpoint URL for error diagnostics.
 * @returns Validated {@link AgentStatus}.
 * @throws {AgentResponseError} If the payload is not an object or has invalid `balance` or `tokens`.
 */
export function validateAgentStatus(payload: unknown, url: string): AgentStatus {
  if (!isRecord(payload)) {
    throw new AgentResponseError(url, 'body', 'expected a JSON object');
  }

  const balance = requireString(payload.balance, url, 'balance', { maxChars: MAX_BALANCE_CHARS });
  const tokens = requireStringRecord(payload.tokens, url, 'tokens', {
    maxEntries: MAX_TOKEN_ENTRIES,
    maxValueChars: MAX_BALANCE_CHARS,
    description: 'an object mapping token symbols to balance strings',
  });

  return { balance, tokens };
}

/**
 * Validates a single stealth payment record at runtime.
 *
 * @param payload Candidate payment record.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path within the response.
 * @returns Validated {@link Payment}.
 * @throws {AgentResponseError} If any required field is missing or not a non-empty string.
 */
export function validatePayment(payload: unknown, url: string, field = 'payment'): Payment {
  if (!isRecord(payload)) {
    throw new AgentResponseError(url, field, 'payment record must be an object');
  }

  if (!isNonEmptyString(payload.stealthAddress)) {
    throw new AgentResponseError(url, `${field}.stealthAddress`, 'must be a non-empty string');
  }

  if (!isNonEmptyString(payload.balance)) {
    throw new AgentResponseError(url, `${field}.balance`, 'must be a non-empty string');
  }

  if (!isNonEmptyString(payload.ephemeralPubKey)) {
    throw new AgentResponseError(url, `${field}.ephemeralPubKey`, 'must be a non-empty string');
  }

  return {
    stealthAddress: payload.stealthAddress,
    balance: payload.balance,
    ephemeralPubKey: payload.ephemeralPubKey,
  };
}

/**
 * Parses and validates a `scan_payments` tool-call `detail` JSON payload into {@link Payment} records.
 *
 * @param detail Raw `detail` field from a `scan_payments` tool call.
 * @param url Endpoint URL for error diagnostics.
 * @param field Field path for the tool call's `detail` property.
 * @returns Validated array of {@link Payment} records.
 * @throws {AgentResponseError} If `detail` is missing, invalid JSON, not an array, or contains invalid records.
 */
export function parseToolCallPayments(detail: unknown, url: string, field = 'detail'): Payment[] {
  if (!isNonEmptyString(detail)) {
    throw new AgentResponseError(url, field, 'must be a non-empty JSON string');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    throw new AgentResponseError(url, field, 'not valid JSON');
  }

  if (!Array.isArray(parsed)) {
    throw new AgentResponseError(url, field, 'expected a JSON array of payment records');
  }

  return parsed.map((entry, index) => validatePayment(entry, url, `${field}[${index}]`));
}

function validateToolCall(payload: unknown, url: string, field: string): ToolCall {
  if (!isRecord(payload)) {
    throw new AgentResponseError(url, field, 'tool call must be an object');
  }

  if (!isNonEmptyString(payload.name)) {
    throw new AgentResponseError(url, `${field}.name`, 'must be a non-empty string');
  }

  if (!isNonEmptyString(payload.status)) {
    throw new AgentResponseError(url, `${field}.status`, 'must be a non-empty string');
  }

  if (payload.detail !== undefined && typeof payload.detail !== 'string') {
    throw new AgentResponseError(url, `${field}.detail`, 'must be a string when present');
  }

  return {
    name: payload.name,
    status: payload.status,
    ...(payload.detail !== undefined ? { detail: payload.detail } : {}),
  };
}

function validateChatResponse(payload: unknown, url: string): ChatResponse {
  if (!isRecord(payload)) {
    throw new AgentResponseError(url, 'body', 'expected a JSON object');
  }

  if (typeof payload.response !== 'string') {
    throw new AgentResponseError(url, 'response', 'must be a string');
  }

  if (!isNonEmptyString(payload.conversationId)) {
    throw new AgentResponseError(url, 'conversationId', 'must be a non-empty string');
  }

  let toolCalls: ToolCall[] | undefined;
  if (payload.toolCalls !== undefined) {
    if (!Array.isArray(payload.toolCalls)) {
      throw new AgentResponseError(url, 'toolCalls', 'must be an array');
    }
    toolCalls = payload.toolCalls.map((tc, index) =>
      validateToolCall(tc, url, `toolCalls[${index}]`),
    );
  }

  return {
    response: payload.response,
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    conversationId: payload.conversationId,
  };
}

export class Wraith {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly aiConfig?: { provider: string; apiKey: string };

  constructor(config: WraithConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (
      !Number.isFinite(this.timeoutMs) ||
      this.timeoutMs <= 0 ||
      this.timeoutMs > MAX_TIMEOUT_MS
    ) {
      throw new RangeError(`timeoutMs must be between 0 and ${MAX_TIMEOUT_MS}`);
    }
    this.aiConfig = config.ai;
  }

  /**
   * Performs a request and parses the response body as unvalidated JSON.
   *
   * Callers must run the parsed value through an endpoint validator before exposing it;
   * the transport never casts the payload to a caller-supplied type.
   */
  private async request(
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    let timedOut = false;
    const abortFromCaller = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) {
      abortFromCaller();
    } else {
      options.signal?.addEventListener('abort', abortFromCaller, { once: true });
    }
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          ...(this.aiConfig
            ? { 'X-AI-Provider': this.aiConfig.provider, 'X-AI-Key': this.aiConfig.apiKey }
            : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!res.ok) {
        await res.body?.cancel();
        throw new RPCRequestError(url, res.status);
      }

      const text = await readResponseText(res, url);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new AgentResponseError(url, 'body', 'not valid JSON');
      }
    } catch (error) {
      if (timedOut) throw new Error(`Request timed out after ${this.timeoutMs}ms`);
      throw error;
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abortFromCaller);
    }
  }

  /** Builds the absolute URL for a request path, used for error diagnostics. */
  private endpointUrl(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  /**
   * Creates a new stealth address AI agent.
   *
   * @param config Configuration for the agent name, chains, signature, and wallet.
   * @returns A WraithAgent instance to control the new agent.
   * @throws {RPCRequestError} If the server returns a non-2xx status code.
   * @throws {AgentResponseError} If the response body is not a valid agent record.
   */
  async createAgent(config: AgentConfig, options?: RequestOptions): Promise<WraithAgent> {
    const path = '/agent/create';
    const data = await this.request('POST', path, config, options);
    return new WraithAgent(this, validateAgentInfo(data, this.endpointUrl(path)));
  }

  agent(agentId: string): WraithAgent {
    return new WraithAgent(this, {
      id: agentId,
      name: '',
      chains: [],
      addresses: {} as Record<Chain, string>,
      metaAddresses: {} as Record<Chain, string>,
    });
  }

  /**
   * Retrieves a WraithAgent instance by their associated wallet address.
   *
   * @param walletAddress The base wallet address of the agent owner.
   * @returns A WraithAgent instance.
   * @throws {RPCRequestError} If the server returns a non-2xx status code.
   * @throws {AgentResponseError} If the response body is not a valid agent record.
   */
  async getAgentByWallet(walletAddress: string, options?: RequestOptions): Promise<WraithAgent> {
    const path = `/agent/wallet/${walletAddress}`;
    const data = await this.request('GET', path, undefined, options);
    return new WraithAgent(this, validateAgentInfo(data, this.endpointUrl(path)));
  }

  /**
   * Retrieves a WraithAgent instance by their registered name (e.g. alice.wraith).
   *
   * @param name The agent name.
   * @returns A WraithAgent instance.
   * @throws {RPCRequestError} If the server returns a non-2xx status code.
   * @throws {AgentResponseError} If the response body is not a valid agent record.
   */
  async getAgentByName(name: string, options?: RequestOptions): Promise<WraithAgent> {
    const path = `/agent/info/${name}`;
    const data = await this.request('GET', path, undefined, options);
    return new WraithAgent(this, validateAgentInfo(data, this.endpointUrl(path)));
  }

  /**
   * Lists all stealth address AI agents associated with the user's API key.
   *
   * @returns List of AgentInfo objects.
   * @throws {RPCRequestError} If the server returns a non-2xx status code.
   * @throws {AgentResponseError} If the response body is not an array of valid agent records.
   */
  async listAgents(options?: RequestOptions): Promise<AgentInfo[]> {
    const path = '/agents';
    const data = await this.request('GET', path, undefined, options);
    return validateAgentInfoList(data, this.endpointUrl(path));
  }

  /**
   * @internal Transport used by {@link WraithAgent}. Returns the unvalidated JSON payload so
   * every public method can validate it before exposing it.
   */
  _request(
    method: string,
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<unknown> {
    return this.request(method, path, body, options);
  }

  /** @internal Returns the normalized base URL for error reporting. */
  _getBaseUrl(): string {
    return this.baseUrl;
  }
}

export class WraithAgent {
  readonly info: AgentInfo;
  private readonly wraith: Wraith;

  constructor(wraith: Wraith, info: AgentInfo) {
    this.wraith = wraith;
    this.info = info;
  }

  /** Transport for this agent; returns the unvalidated JSON payload. */
  private req(
    method: string,
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<unknown> {
    return this.wraith._request(method, `/agent/${this.info.id}${path}`, body, options);
  }

  private endpointUrl(path: string): string {
    return `${this.wraith._getBaseUrl()}/agent/${this.info.id}${path}`;
  }

  async chat(
    message: string,
    conversationId?: string,
    options?: RequestOptions,
  ): Promise<ChatResponse> {
    const path = '/chat';
    const data = await this.req('POST', path, { message, conversationId }, options);
    return validateChatResponse(data, this.endpointUrl(path));
  }

  async getStatus(options?: RequestOptions): Promise<AgentStatus> {
    const path = '/status';
    const data = await this.req('GET', path, undefined, options);
    return validateAgentStatus(data, this.endpointUrl(path));
  }

  async getBalance(options?: RequestOptions): Promise<Balance> {
    const status = await this.getStatus(options);
    return { native: status.balance, tokens: status.tokens };
  }

  async scanPayments(options?: RequestOptions): Promise<Payment[]> {
    const url = this.endpointUrl('/chat');
    const res = await this.chat('Scan for incoming stealth payments', undefined, options);
    const payments: Payment[] = [];

    for (const [index, tc] of (res.toolCalls ?? []).entries()) {
      if (tc.name !== 'scan_payments') continue;
      payments.push(...parseToolCallPayments(tc.detail, url, `toolCalls[${index}].detail`));
    }

    return payments;
  }

  async exportKey(
    signature: string,
    message: string,
    options?: RequestOptions,
  ): Promise<{ secret: string }> {
    const path = '/export';
    const data = await this.req('POST', path, { signature, message }, options);
    return validateExportedKey(data, this.endpointUrl(path));
  }

  async getConversations(options?: RequestOptions): Promise<Conversation[]> {
    const path = '/conversations';
    const data = await this.req('GET', path, undefined, options);
    return validateConversationList(data, this.endpointUrl(path));
  }

  async getMessages(conversationId: string, options?: RequestOptions): Promise<Message[]> {
    const path = `/conversations/${conversationId}/messages`;
    const data = await this.req('GET', path, undefined, options);
    return validateMessageList(data, this.endpointUrl(path));
  }

  async deleteConversation(conversationId: string, options?: RequestOptions): Promise<void> {
    await this.req('DELETE', `/conversations/${conversationId}`, undefined, options);
  }

  async getNotifications(options?: RequestOptions): Promise<NotificationList> {
    const path = '/notifications';
    const data = await this.req('GET', path, undefined, options);
    return validateNotificationList(data, this.endpointUrl(path));
  }

  async markNotificationsRead(options?: RequestOptions): Promise<void> {
    await this.req('POST', '/notifications/read', {}, options);
  }

  async clearNotifications(options?: RequestOptions): Promise<void> {
    await this.req('DELETE', '/notifications', undefined, options);
  }
}
