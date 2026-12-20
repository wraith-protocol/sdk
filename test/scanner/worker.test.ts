import { describe, test, expect } from 'vitest';
import {
  discoverScannerWorker,
  finalizeDiscoveredMatches,
  runScannerWorker,
} from '../../src/scanner/worker-core';
import { createScannerWorkerHandler } from '../../src/scanner/worker';
import { createWorkerScanner, ScannerWorkerError } from '../../src/scanner/worker-client';
import type { ScannerWorkerEndpoint, WorkerScanner } from '../../src/scanner/worker-client';
import {
  hasSpendingKeysInWorkerInput,
  SCANNER_WORKER_PROTOCOL_VERSION,
} from '../../src/scanner/worker-protocol';
import type {
  ScannerWorkerDiscoveryInput,
  ScannerWorkerInput,
  ScannerWorkerRequest,
  ScannerWorkerResponse,
  ScannerWorkerScope,
} from '../../src/scanner/worker-protocol';
import { MultichainScannerPool } from '../../src/scanner-pool';
import { deriveStealthKeys as deriveEvmKeys } from '../../src/chains/evm/keys';
import { generateStealthAddress as generateEvmAddress } from '../../src/chains/evm/stealth';
import { SCHEME_ID as EVM_SCHEME_ID } from '../../src/chains/evm/constants';
import type {
  Announcement as EvmAnnouncement,
  HexString as EvmHexString,
} from '../../src/chains/evm/types';
import { deriveStealthKeys as deriveStellarKeys } from '../../src/chains/stellar/keys';
import { generateStealthAddress as generateStellarAddress } from '../../src/chains/stellar/stealth';
import { SCHEME_ID as STELLAR_SCHEME_ID } from '../../src/chains/stellar/constants';
import { bytesToHex } from '../../src/chains/stellar/utils';
import type { Announcement as StellarAnnouncement } from '../../src/chains/stellar/types';
import { deriveStealthKeys as deriveSolanaKeys } from '../../src/chains/solana/keys';
import { generateStealthAddress as generateSolanaAddress } from '../../src/chains/solana/stealth';
import { SCHEME_ID as SOLANA_SCHEME_ID } from '../../src/chains/solana/constants';
import type { Announcement as SolanaAnnouncement } from '../../src/chains/solana/types';
import { deriveStealthKeys as deriveCkbKeys } from '../../src/chains/ckb/keys';
import { generateStealthAddress as generateCkbAddress } from '../../src/chains/ckb/stealth';
import type {
  StealthCell as CkbStealthCell,
  HexString as CkbHexString,
} from '../../src/chains/ckb/types';

const evmSig = ('0x' + 'aa'.repeat(32) + 'bb'.repeat(32) + '1b') as EvmHexString;
const stellarSig = new Uint8Array(64).fill(0xaa);

const evmKeys = deriveEvmKeys(evmSig);
const stellarKeys = deriveStellarKeys(stellarSig);

function evmAnnouncement(ephemeralPrivateKey: EvmHexString): EvmAnnouncement {
  const stealth = generateEvmAddress(
    evmKeys.spendingPubKey,
    evmKeys.viewingPubKey,
    ephemeralPrivateKey,
  );
  return {
    schemeId: EVM_SCHEME_ID,
    stealthAddress: stealth.stealthAddress,
    caller: ('0x' + '11'.repeat(20)) as EvmHexString,
    ephemeralPubKey: stealth.ephemeralPubKey,
    metadata: ('0x' + stealth.viewTag.toString(16).padStart(2, '0')) as EvmHexString,
  };
}

function stellarAnnouncement(seed: number): StellarAnnouncement {
  const ephemeralSeed = new Uint8Array(32).fill(seed);
  const stealth = generateStellarAddress(
    stellarKeys.spendingPubKey,
    stellarKeys.viewingPubKey,
    ephemeralSeed,
  );
  return {
    schemeId: STELLAR_SCHEME_ID,
    stealthAddress: stealth.stealthAddress,
    caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
    metadata: stealth.viewTag.toString(16).padStart(2, '0'),
  };
}

const evmFirst = evmAnnouncement(('0x' + '01'.repeat(32)) as EvmHexString);
const evmSecond = evmAnnouncement(('0x' + '02'.repeat(32)) as EvmHexString);
const evmNoise: EvmAnnouncement = { ...evmFirst, schemeId: 99n };

const stellarFirst = stellarAnnouncement(0x11);
const stellarSecond = stellarAnnouncement(0x22);
const stellarNoise: StellarAnnouncement = { ...stellarFirst, schemeId: 99 };

const evmInput = {
  announcements: [evmFirst, evmNoise, evmSecond],
  viewingKey: evmKeys.viewingKey,
  spendingPubKey: evmKeys.spendingPubKey,
  spendingKey: evmKeys.spendingKey,
};

const stellarInput = {
  announcements: [stellarFirst, stellarNoise, stellarSecond],
  viewingKey: stellarKeys.viewingKey,
  spendingPubKey: stellarKeys.spendingPubKey,
  spendingScalar: stellarKeys.spendingScalar,
};

function createScope(): {
  scope: ScannerWorkerScope;
  messages: ScannerWorkerResponse[];
} {
  let listener: ((event: MessageEvent<unknown>) => void) | undefined;
  const messages: ScannerWorkerResponse[] = [];
  return {
    scope: {
      postMessage(message) {
        messages.push(message);
      },
      addEventListener(type, next) {
        if (type === 'message') listener = next;
      },
      removeEventListener(type, next) {
        if (type === 'message' && listener === next) listener = undefined;
      },
    },
    messages,
  };
}

interface FakeEndpoint {
  endpoint: ScannerWorkerEndpoint;
  sent: ScannerWorkerRequest[];
  emit(response: ScannerWorkerResponse): void;
  listenerCount(): number;
}

function createFakeEndpoint(): FakeEndpoint {
  let listener: ((event: MessageEvent<unknown>) => void) | undefined;
  const sent: ScannerWorkerRequest[] = [];
  return {
    endpoint: {
      postMessage(message) {
        sent.push(message);
      },
      addEventListener(type, next) {
        if (type === 'message') listener = next;
      },
      removeEventListener(type, next) {
        if (type === 'message' && listener === next) listener = undefined;
      },
    },
    sent,
    emit(response) {
      listener?.({ data: response } as MessageEvent<unknown>);
    },
    listenerCount() {
      return listener ? 1 : 0;
    },
  };
}

function lastMessage(messages: ScannerWorkerResponse[]): ScannerWorkerResponse {
  const message = messages[messages.length - 1];
  if (!message) throw new Error('worker produced no messages');
  return message;
}

describe('runScannerWorker', () => {
  test('returns matches in chain and input order', async () => {
    const matches = await runScannerWorker({ evm: evmInput, stellar: stellarInput });

    expect(matches.map((match) => match.chain)).toEqual(['evm', 'evm', 'stellar', 'stellar']);
    expect(
      matches.map((match) =>
        match.chain === 'evm' || match.chain === 'stellar'
          ? match.announcement.stealthAddress
          : undefined,
      ),
    ).toEqual([
      evmFirst.stealthAddress,
      evmSecond.stealthAddress,
      stellarFirst.stealthAddress,
      stellarSecond.stealthAddress,
    ]);
  });

  test('matches the main-thread scanner for the same vectors', async () => {
    const workerMatches = await runScannerWorker({ evm: evmInput, stellar: stellarInput });
    const mainThread = await new MultichainScannerPool().scanAll({
      evm: evmInput,
      stellar: stellarInput,
    });

    const mainAddresses = [
      ...(mainThread.evm ?? []).map((match) => match.stealthAddress),
      ...(mainThread.stellar ?? []).map((match) => match.stealthAddress),
    ];
    const workerAddresses = workerMatches.map((match) =>
      match.chain === 'evm' || match.chain === 'stellar'
        ? match.announcement.stealthAddress
        : undefined,
    );

    expect(workerAddresses).toEqual(mainAddresses);
  });

  test('reports progress from zero to the total for each chain', async () => {
    const progress: Array<{ chain: string; processed: number; total: number }> = [];

    await runScannerWorker(
      { evm: evmInput, stellar: stellarInput },
      {
        progressInterval: 1,
        onProgress: (event) => progress.push(event),
      },
    );

    expect(progress[0]).toEqual({ chain: 'evm', processed: 0, total: 3 });
    expect(progress.filter((event) => event.chain === 'evm').at(-1)).toEqual({
      chain: 'evm',
      processed: 3,
      total: 3,
    });
    expect(progress.filter((event) => event.chain === 'stellar')[0]).toEqual({
      chain: 'stellar',
      processed: 0,
      total: 3,
    });
    expect(progress.at(-1)).toEqual({ chain: 'stellar', processed: 3, total: 3 });
  });

  test('accepts structured-clone copies of the input', async () => {
    const cloned = structuredClone<ScannerWorkerInput>({ evm: evmInput, stellar: stellarInput });
    const matches = await runScannerWorker(cloned);

    expect(matches).toHaveLength(4);
  });

  test('rejects invalid input with a typed error', async () => {
    await expect(
      runScannerWorker({ evm: { announcements: 'not-an-array' } } as unknown as ScannerWorkerInput),
    ).rejects.toMatchObject({ name: 'ScannerWorkerInputError' });
  });

  test('throws AbortError when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      runScannerWorker({ evm: evmInput }, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('createScannerWorkerHandler', () => {
  test('posts progress and a result for a successful scan', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'start',
      requestId: 'job-1',
      input: { evm: evmInput, stellar: stellarInput },
      allowSpendingKeyTransfer: true,
    });

    expect(handler.activeCount).toBe(0);
    const progress = messages.filter((message) => message.type === 'progress');
    expect(progress.length).toBeGreaterThan(0);

    const terminal = lastMessage(messages);
    expect(terminal.type).toBe('result');
    if (terminal.type === 'result') {
      expect(terminal.requestId).toBe('job-1');
      expect(terminal.matches).toHaveLength(4);
    }
  });

  test('emits a cancelled failure and releases the active scan', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    const running = handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'start',
      requestId: 'job-2',
      input: { evm: evmInput, stellar: stellarInput },
      allowSpendingKeyTransfer: true,
    });
    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'cancel',
      requestId: 'job-2',
    });
    await running;

    expect(handler.activeCount).toBe(0);
    expect(lastMessage(messages)).toMatchObject({
      type: 'failure',
      requestId: 'job-2',
      failure: { code: 'cancelled' },
    });
  });

  test('rejects a malformed message with the invalid-message code', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'unknown',
      requestId: 'job-3',
    });

    expect(lastMessage(messages)).toMatchObject({
      type: 'failure',
      requestId: 'job-3',
      failure: { code: 'invalid-message' },
    });
  });

  test('rejects a request from another protocol version', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION + 1,
      type: 'start',
      requestId: 'job-version',
      input: { evm: evmInput },
    });

    expect(lastMessage(messages)).toMatchObject({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'failure',
      requestId: 'job-version',
      failure: { code: 'version-mismatch' },
    });
    expect(handler.activeCount).toBe(0);
  });

  test('treats a missing protocol version as a mismatch', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    await handler.handleMessage({
      type: 'start',
      requestId: 'job-no-version',
      input: { evm: evmInput },
    });

    expect(lastMessage(messages)).toMatchObject({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'failure',
      requestId: 'job-no-version',
      failure: { code: 'version-mismatch' },
    });
  });

  test('rejects malformed input with the invalid-input code', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'start',
      requestId: 'job-4',
      input: { evm: { announcements: [] } },
    });

    expect(lastMessage(messages)).toMatchObject({
      type: 'failure',
      requestId: 'job-4',
      failure: { code: 'invalid-input' },
    });
  });

  test('reports a scan failure without leaking the thrown error type', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'start',
      requestId: 'job-5',
      allowSpendingKeyTransfer: true,
      input: {
        evm: {
          ...evmInput,
          announcements: [
            {
              ...evmFirst,
              ephemeralPubKey: ('0x' + 'zz'.repeat(33)) as EvmHexString,
            },
          ],
        },
      },
    });

    expect(lastMessage(messages)).toMatchObject({
      type: 'failure',
      requestId: 'job-5',
      failure: { code: 'scan-failed' },
    });
  });

  test('dispose aborts active work and stops handling messages', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    const running = handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'start',
      requestId: 'job-6',
      input: { evm: evmInput },
      allowSpendingKeyTransfer: true,
    });
    handler.dispose();
    await running;

    expect(handler.activeCount).toBe(0);
    expect(messages.every((message) => message.type === 'progress')).toBe(true);
  });
});

describe('createWorkerScanner', () => {
  test('sends a view-only discover request by default, forwards progress, and resolves results', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);
    const progress: unknown[] = [];

    const promise = client.scan({ evm: evmInput }, { onProgress: (event) => progress.push(event) });
    const start = fake.sent[0];
    expect(start).toMatchObject({ version: SCANNER_WORKER_PROTOCOL_VERSION, type: 'discover' });

    if (start.type !== 'discover') throw new Error('expected discover request');
    expect(hasSpendingKeysInWorkerInput(start.input)).toBe(false);
    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'progress',
      requestId: start.requestId,
      progress: { chain: 'evm', processed: 1, total: 3 },
    });
    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'discovered',
      requestId: start.requestId,
      candidates: [],
    });

    await expect(promise).resolves.toEqual([]);
    expect(progress).toEqual([{ chain: 'evm', processed: 1, total: 3 }]);
    expect(client.pendingCount).toBe(0);
    expect(client.retainedSecretCount).toBe(0);
  });

  test('maps a worker failure to ScannerWorkerError', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);

    const promise = client.scan({ evm: evmInput });
    const start = fake.sent[0];
    if (start.type !== 'discover') throw new Error('expected discover request');

    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'failure',
      requestId: start.requestId,
      failure: { code: 'scan-failed', message: 'boom' },
    });

    await expect(promise).rejects.toBeInstanceOf(ScannerWorkerError);
    await expect(promise).rejects.toMatchObject({ code: 'scan-failed', message: 'boom' });
    expect(client.retainedSecretCount).toBe(0);
  });

  test('rejects a response from another protocol version', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);

    const promise = client.scan({ evm: evmInput });
    const start = fake.sent[0];
    if (start.type !== 'discover') throw new Error('expected discover request');

    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION + 1,
      type: 'result',
      requestId: start.requestId,
      matches: [],
    });

    await expect(promise).rejects.toMatchObject({ code: 'version-mismatch' });
    expect(client.pendingCount).toBe(0);
    expect(client.retainedSecretCount).toBe(0);
  });

  test('aborting sends cancel, clears retained secrets, and rejects with AbortError', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);
    const controller = new AbortController();

    const promise = client.scan({ evm: evmInput }, { signal: controller.signal });
    const start = fake.sent[0];
    if (start.type !== 'discover') throw new Error('expected discover request');
    expect(client.retainedSecretCount).toBe(1);

    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.sent[1]).toEqual({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'cancel',
      requestId: start.requestId,
    });
    expect(client.pendingCount).toBe(0);
    expect(client.retainedSecretCount).toBe(0);

    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'failure',
      requestId: start.requestId,
      failure: { code: 'cancelled', message: 'Scan cancelled' },
    });
  });

  test('dispose rejects pending scans, clears retained secrets, and removes the message listener', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);

    const promise = client.scan({ evm: evmInput });
    expect(client.retainedSecretCount).toBe(1);
    client.dispose();

    await expect(promise).rejects.toMatchObject({ code: 'disposed' });
    expect(client.pendingCount).toBe(0);
    expect(client.retainedSecretCount).toBe(0);
    expect(fake.listenerCount()).toBe(0);
  });

  test('terminates the worker when configured', () => {
    const fake = createFakeEndpoint();
    let terminated = false;
    const client: WorkerScanner = createWorkerScanner(
      { ...fake.endpoint, terminate: () => (terminated = true) },
      { terminateOnDispose: true },
    );

    client.dispose();

    expect(terminated).toBe(true);
  });
});

describe('view-only discovery boundary & caller-side finalization (#297)', () => {
  const solanaSig = new Uint8Array(64).fill(0xbb);
  const solanaKeys = deriveSolanaKeys(solanaSig);
  const solanaStealth = generateSolanaAddress(solanaKeys.spendingPubKey, solanaKeys.viewingPubKey);
  const solanaFirst: SolanaAnnouncement = {
    schemeId: SOLANA_SCHEME_ID,
    stealthAddress: solanaStealth.stealthAddress,
    caller: solanaStealth.stealthAddress,
    ephemeralPubKey: bytesToHex(solanaStealth.ephemeralPubKey),
    metadata: solanaStealth.viewTag.toString(16).padStart(2, '0'),
  };
  const solanaInput = {
    announcements: [solanaFirst],
    viewingKey: solanaKeys.viewingKey,
    spendingPubKey: solanaKeys.spendingPubKey,
    spendingScalar: solanaKeys.spendingScalar,
  };

  const ckbKeys = deriveCkbKeys(evmSig as CkbHexString);
  const ckbStealth = generateCkbAddress(ckbKeys.spendingPubKey, ckbKeys.viewingPubKey);
  const ckbFirst: CkbStealthCell = {
    txHash: ('0x' + '33'.repeat(32)) as CkbHexString,
    index: 0,
    capacity: 10000000000n,
    lockArgs: ckbStealth.lockArgs,
    ephemeralPubKey: ('0x' + ckbStealth.lockArgs.slice(2, 68)) as CkbHexString,
    stealthPubKeyHash: ('0x' + ckbStealth.lockArgs.slice(68)) as CkbHexString,
  };
  const ckbInput = {
    cells: [ckbFirst],
    viewingKey: ckbKeys.viewingKey,
    spendingPubKey: ckbKeys.spendingPubKey,
    spendingKey: ckbKeys.spendingKey,
  };

  function collectDeepKeysAndValues(
    root: unknown,
    keys: Set<string> = new Set(),
    values: Set<unknown> = new Set(),
  ): { keys: Set<string>; values: Set<unknown> } {
    if (root === null || typeof root !== 'object') {
      values.add(root);
      return { keys, values };
    }
    if (ArrayBuffer.isView(root)) {
      values.add(root);
      return { keys, values };
    }
    for (const [k, v] of Object.entries(root)) {
      keys.add(k);
      collectDeepKeysAndValues(v, keys, values);
    }
    return { keys, values };
  }

  function createWiredBridge(): {
    client: WorkerScanner;
    handler: ReturnType<typeof createScannerWorkerHandler>;
    sentToWorker: ScannerWorkerRequest[];
    sentToHost: ScannerWorkerResponse[];
  } {
    const sentToWorker: ScannerWorkerRequest[] = [];
    const sentToHost: ScannerWorkerResponse[] = [];
    let hostListener: ((event: MessageEvent<unknown>) => void) | undefined;

    const workerScope: ScannerWorkerScope = {
      postMessage(message) {
        sentToHost.push(message);
        queueMicrotask(() => {
          hostListener?.({ data: message } as MessageEvent<unknown>);
        });
      },
      addEventListener() {},
      removeEventListener() {},
    };

    const handler = createScannerWorkerHandler(workerScope);

    const endpoint: ScannerWorkerEndpoint = {
      postMessage(message) {
        sentToWorker.push(message);
        void handler.handleMessage(message);
      },
      addEventListener(type, next) {
        if (type === 'message') hostListener = next;
      },
      removeEventListener(type, next) {
        if (type === 'message' && hostListener === next) hostListener = undefined;
      },
    };

    const client = createWorkerScanner(endpoint);
    return { client, handler, sentToWorker, sentToHost };
  }

  test('view-only discover() sends zero spending keys/scalars across the worker boundary and finalizes identically across all 4 chains', async () => {
    const { client, sentToWorker, sentToHost } = createWiredBridge();

    const discoveryInput: ScannerWorkerDiscoveryInput = {
      evm: {
        announcements: evmInput.announcements,
        viewingKey: evmInput.viewingKey,
        spendingPubKey: evmInput.spendingPubKey,
      },
      stellar: {
        announcements: stellarInput.announcements,
        viewingKey: stellarInput.viewingKey,
        spendingPubKey: stellarInput.spendingPubKey,
      },
      solana: {
        announcements: solanaInput.announcements,
        viewingKey: solanaInput.viewingKey,
        spendingPubKey: solanaInput.spendingPubKey,
      },
      ckb: {
        cells: ckbInput.cells,
        viewingKey: ckbInput.viewingKey,
        spendingPubKey: ckbInput.spendingPubKey,
      },
    };

    const candidates = await client.discover(discoveryInput);
    expect(candidates).toHaveLength(6);
    expect(client.retainedSecretCount).toBe(0);

    // Inspect wire messages sent to worker: zero spendingKey/spendingScalar properties or values.
    expect(sentToWorker).toHaveLength(1);
    expect(sentToWorker[0].type).toBe('discover');
    const wire = collectDeepKeysAndValues(sentToWorker[0]);
    expect(wire.keys.has('spendingKey')).toBe(false);
    expect(wire.keys.has('spendingScalar')).toBe(false);
    expect(wire.values.has(evmKeys.spendingKey)).toBe(false);
    expect(wire.values.has(stellarKeys.spendingScalar)).toBe(false);
    expect(wire.values.has(solanaKeys.spendingScalar)).toBe(false);
    expect(wire.values.has(ckbKeys.spendingKey)).toBe(false);

    // Inspect wire messages returned by worker: zero stealthPrivateKey/stealthPrivateScalar.
    const hostWire = collectDeepKeysAndValues(sentToHost);
    expect(hostWire.keys.has('stealthPrivateKey')).toBe(false);
    expect(hostWire.keys.has('stealthPrivateScalar')).toBe(false);

    // Finalize candidates on the caller side and compare against full runScannerWorker output.
    const finalized = finalizeDiscoveredMatches(candidates, {
      evm: { viewingKey: evmKeys.viewingKey, spendingKey: evmKeys.spendingKey },
      stellar: { viewingKey: stellarKeys.viewingKey, spendingScalar: stellarKeys.spendingScalar },
      solana: { viewingKey: solanaKeys.viewingKey, spendingScalar: solanaKeys.spendingScalar },
      ckb: { viewingKey: ckbKeys.viewingKey, spendingKey: ckbKeys.spendingKey },
    });

    const directFull = await runScannerWorker({
      evm: evmInput,
      stellar: stellarInput,
      solana: solanaInput,
      ckb: ckbInput,
    });

    expect(finalized).toEqual(directFull);
    client.dispose();
  });

  test('default client.scan() keeps spending keys off the wire and finalizes matches locally without changing identity', async () => {
    const { client, sentToWorker } = createWiredBridge();

    const matches = await client.scan({
      evm: evmInput,
      stellar: stellarInput,
      solana: solanaInput,
      ckb: ckbInput,
    });

    expect(sentToWorker).toHaveLength(1);
    expect(sentToWorker[0].type).toBe('discover');
    const wire = collectDeepKeysAndValues(sentToWorker[0]);
    expect(wire.keys.has('spendingKey')).toBe(false);
    expect(wire.keys.has('spendingScalar')).toBe(false);
    expect(wire.values.has(evmKeys.spendingKey)).toBe(false);
    expect(wire.values.has(stellarKeys.spendingScalar)).toBe(false);
    expect(wire.values.has(solanaKeys.spendingScalar)).toBe(false);
    expect(wire.values.has(ckbKeys.spendingKey)).toBe(false);

    const expected = await runScannerWorker({
      evm: evmInput,
      stellar: stellarInput,
      solana: solanaInput,
      ckb: ckbInput,
    });
    expect(matches).toEqual(expected);
    expect(client.retainedSecretCount).toBe(0);
    client.dispose();
  });

  test('worker rejects spending material on discover() and on start() without explicit allowSpendingKeyTransfer opt-in', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    // 1. start() carrying spending keys without explicit opt-in is rejected.
    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'start',
      requestId: 'reject-start-no-optin',
      input: { evm: evmInput },
    });
    expect(lastMessage(messages)).toMatchObject({
      type: 'failure',
      requestId: 'reject-start-no-optin',
      failure: { code: 'invalid-input' },
    });

    // 2. discover() carrying spending keys is rejected.
    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'discover',
      requestId: 'reject-discover-spend',
      input: { stellar: stellarInput } as unknown as ScannerWorkerDiscoveryInput,
    });
    expect(lastMessage(messages)).toMatchObject({
      type: 'failure',
      requestId: 'reject-discover-spend',
      failure: { code: 'invalid-input', chain: 'stellar' },
    });

    // 3. client.discover() also refuses spending keys locally before posting anything.
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);
    await expect(
      client.discover({ evm: evmInput } as unknown as ScannerWorkerDiscoveryInput),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    expect(fake.sent).toHaveLength(0);

    // 4. Explicit opt-in allowSpendingKeyTransfer: true sends start request with flag.
    const optedPromise = client.scan({ evm: evmInput }, { allowSpendingKeyTransfer: true });
    expect(fake.sent[0]).toMatchObject({
      type: 'start',
      allowSpendingKeyTransfer: true,
    });
    expect(client.retainedSecretCount).toBe(0);
    const req = fake.sent[0];
    if (req.type !== 'start') throw new Error('expected start');
    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'result',
      requestId: req.requestId,
      matches: [],
    });
    await expect(optedPromise).resolves.toEqual([]);
    client.dispose();
  });

  test('explicit cancel(requestId) and worker cancellation clear all retained secret references', async () => {
    // Client-side explicit cancel(requestId) clears retained secrets immediately.
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);
    const stellarViewingOriginal = new Uint8Array(stellarKeys.viewingKey);
    const scanPromise = client.scan({
      evm: evmInput,
      stellar: { ...stellarInput, viewingKey: stellarViewingOriginal },
    });
    expect(client.retainedSecretCount).toBe(1);

    const sent = fake.sent[0];
    if (sent.type !== 'discover') throw new Error('expected discover');
    client.cancel(sent.requestId);
    expect(client.retainedSecretCount).toBe(0);
    // Zeroing client working copies must not corrupt the caller's own Uint8Array.
    expect(stellarViewingOriginal).toEqual(stellarKeys.viewingKey);

    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'failure',
      requestId: sent.requestId,
      failure: { code: 'cancelled', message: 'Scan cancelled' },
    });
    await expect(scanPromise).rejects.toMatchObject({ code: 'cancelled' });
    client.dispose();

    // Worker-side cancellation of opted-in start clears retained secret count immediately.
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);
    const running = handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'start',
      requestId: 'worker-cancel-secret',
      input: { evm: evmInput, stellar: stellarInput },
      allowSpendingKeyTransfer: true,
    });
    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'cancel',
      requestId: 'worker-cancel-secret',
    });
    await running;

    expect(handler.activeCount).toBe(0);
    expect(handler.retainedSecretCount).toBe(0);
    expect(lastMessage(messages)).toMatchObject({
      type: 'failure',
      requestId: 'worker-cancel-secret',
      failure: { code: 'cancelled' },
    });
  });

  test('discoverScannerWorker directly rejects spending keys and respects AbortSignal', async () => {
    await expect(
      discoverScannerWorker({ evm: evmInput } as unknown as ScannerWorkerDiscoveryInput),
    ).rejects.toMatchObject({ name: 'ScannerWorkerInputError' });

    const controller = new AbortController();
    controller.abort();
    await expect(
      discoverScannerWorker(
        {
          evm: {
            announcements: evmInput.announcements,
            viewingKey: evmInput.viewingKey,
            spendingPubKey: evmInput.spendingPubKey,
          },
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
