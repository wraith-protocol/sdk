import { describe, test, expect, vi } from 'vitest';
import {
  finalizeScannerWorkerMatch,
  finalizeScannerWorkerMatches,
  runScannerWorker,
  validateScannerWorkerInput,
} from '../../src/scanner/worker-core';
import { createScannerWorkerHandler } from '../../src/scanner/worker';
import { createWorkerScanner, ScannerWorkerError } from '../../src/scanner/worker-client';
import type { ScannerWorkerEndpoint, WorkerScanner } from '../../src/scanner/worker-client';
import { SCANNER_WORKER_PROTOCOL_VERSION } from '../../src/scanner/worker-protocol';
import type {
  ScannerWorkerCandidate,
  ScannerWorkerInput,
  ScannerWorkerRequest,
  ScannerWorkerResponse,
  ScannerWorkerScope,
  ScannerWorkerSpendInput,
  ScannerWorkerSpendingAuthority,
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
import {
  computeAnnouncementViewTag,
  generateStealthAddress as generateStellarAddress,
} from '../../src/chains/stellar/stealth';
import {
  SCHEME_ID_V1 as STELLAR_SCHEME_ID_V1,
  SCHEME_ID_V2 as STELLAR_SCHEME_ID_V2,
} from '../../src/chains/stellar/constants';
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
const ckbSig = ('0x' + 'cc'.repeat(32) + 'dd'.repeat(32) + '1b') as CkbHexString;
const stellarSig = new Uint8Array(64).fill(0xaa);
const solanaSig = new Uint8Array(64).fill(0xbb);

const evmKeys = deriveEvmKeys(evmSig);
const ckbKeys = deriveCkbKeys(ckbSig);
const stellarKeys = deriveStellarKeys(stellarSig);
const solanaKeys = deriveSolanaKeys(solanaSig);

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

function stellarAnnouncement(seed: number, schemeId = STELLAR_SCHEME_ID_V1): StellarAnnouncement {
  const ephemeralSeed = new Uint8Array(32).fill(seed);
  const stealth = generateStellarAddress(
    stellarKeys.spendingPubKey,
    stellarKeys.viewingPubKey,
    ephemeralSeed,
  );
  const viewTag =
    schemeId === STELLAR_SCHEME_ID_V2
      ? computeAnnouncementViewTag(stealth.ephemeralPubKey, stellarKeys.viewingPubKey)
      : stealth.viewTag;
  return {
    schemeId,
    stealthAddress: stealth.stealthAddress,
    caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
    metadata: viewTag.toString(16).padStart(2, '0'),
    ...(schemeId === STELLAR_SCHEME_ID_V2
      ? {
          ledger: 123456,
          viewTagBucket: viewTag,
          memo: { type: 'text' as const, value: 'invoice-297' },
        }
      : {}),
  };
}

function solanaAnnouncement(seed: number): SolanaAnnouncement {
  const ephemeralSeed = new Uint8Array(32).fill(seed);
  const stealth = generateSolanaAddress(
    solanaKeys.spendingPubKey,
    solanaKeys.viewingPubKey,
    ephemeralSeed,
  );
  return {
    schemeId: SOLANA_SCHEME_ID,
    stealthAddress: stealth.stealthAddress,
    caller: stealth.stealthAddress,
    ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
    metadata: stealth.viewTag.toString(16).padStart(2, '0'),
  };
}

function ckbCell(ephemeralPrivateKey: CkbHexString, index: number): CkbStealthCell {
  const stealth = generateCkbAddress(
    ckbKeys.spendingPubKey,
    ckbKeys.viewingPubKey,
    ephemeralPrivateKey,
  );
  return {
    txHash: ('0x' + (index + 1).toString(16).padStart(2, '0').repeat(32)) as CkbHexString,
    index,
    capacity: 10_000_000_000n,
    lockArgs: stealth.lockArgs,
    ephemeralPubKey: stealth.ephemeralPubKey,
    stealthPubKeyHash: stealth.stealthPubKeyHash,
  };
}

const evmFirst = evmAnnouncement(('0x' + '01'.repeat(32)) as EvmHexString);
const evmSecond = evmAnnouncement(('0x' + '02'.repeat(32)) as EvmHexString);
const evmNoise: EvmAnnouncement = { ...evmFirst, schemeId: 99n };

const stellarFirst = stellarAnnouncement(0x11, STELLAR_SCHEME_ID_V1);
const stellarSecond = stellarAnnouncement(0x22, STELLAR_SCHEME_ID_V2);
const stellarNoise: StellarAnnouncement = { ...stellarFirst, schemeId: 99 };

const solanaFirst = solanaAnnouncement(0x33);
const solanaNoise: SolanaAnnouncement = { ...solanaFirst, schemeId: 99 };

const ckbFirst = ckbCell(('0x' + '03'.repeat(32)) as CkbHexString, 0);
const ckbOtherStealth = generateCkbAddress(
  evmKeys.spendingPubKey,
  evmKeys.viewingPubKey,
  ('0x' + '04'.repeat(32)) as CkbHexString,
);
const ckbNoise: CkbStealthCell = {
  txHash: ('0x' + '02'.repeat(32)) as CkbHexString,
  index: 1,
  capacity: 10_000_000_000n,
  lockArgs: ckbOtherStealth.lockArgs,
  ephemeralPubKey: ckbOtherStealth.ephemeralPubKey,
  stealthPubKeyHash: ckbOtherStealth.stealthPubKeyHash,
};

const evmViewInput = {
  announcements: [evmFirst, evmNoise, evmSecond],
  viewingKey: evmKeys.viewingKey,
  spendingPubKey: evmKeys.spendingPubKey,
};

const stellarViewInput = {
  announcements: [stellarFirst, stellarNoise, stellarSecond],
  viewingKey: stellarKeys.viewingKey,
  spendingPubKey: stellarKeys.spendingPubKey,
};

const solanaViewInput = {
  announcements: [solanaFirst, solanaNoise],
  viewingKey: solanaKeys.viewingKey,
  spendingPubKey: solanaKeys.spendingPubKey,
};

const ckbViewInput = {
  cells: [ckbFirst, ckbNoise],
  viewingKey: ckbKeys.viewingKey,
  spendingPubKey: ckbKeys.spendingPubKey,
};

const allViewInput: ScannerWorkerInput = {
  evm: evmViewInput,
  stellar: stellarViewInput,
  solana: solanaViewInput,
  ckb: ckbViewInput,
};

const allSpendInput: ScannerWorkerSpendInput = {
  evm: { ...evmViewInput, spendingKey: evmKeys.spendingKey },
  stellar: { ...stellarViewInput, spendingScalar: stellarKeys.spendingScalar },
  solana: { ...solanaViewInput, spendingScalar: solanaKeys.spendingScalar },
  ckb: { ...ckbViewInput, spendingKey: ckbKeys.spendingKey },
};

const allFinalizeKeys = {
  evm: {
    viewingKey: evmKeys.viewingKey,
    spendingKey: evmKeys.spendingKey,
    spendingPubKey: evmKeys.spendingPubKey,
  },
  stellar: {
    viewingKey: stellarKeys.viewingKey,
    spendingScalar: stellarKeys.spendingScalar,
    spendingPubKey: stellarKeys.spendingPubKey,
  },
  solana: {
    viewingKey: solanaKeys.viewingKey,
    spendingScalar: solanaKeys.spendingScalar,
    spendingPubKey: solanaKeys.spendingPubKey,
  },
  ckb: {
    viewingKey: ckbKeys.viewingKey,
    spendingKey: ckbKeys.spendingKey,
    spendingPubKey: ckbKeys.spendingPubKey,
  },
};

const SPEND_AUTHORITY: ScannerWorkerSpendingAuthority = {
  transfer: true,
  operation: 'derive-stealth-keys',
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

function createConnectedPair(): {
  client: WorkerScanner;
  sent: ScannerWorkerRequest[];
  received: ScannerWorkerResponse[];
  handler: ReturnType<typeof createScannerWorkerHandler>;
} {
  const { scope, messages: received } = createScope();
  let clientListener: ((event: MessageEvent<unknown>) => void) | undefined;
  const sent: ScannerWorkerRequest[] = [];

  const handler = createScannerWorkerHandler({
    postMessage(message) {
      received.push(message);
      clientListener?.({ data: message } as MessageEvent<unknown>);
    },
    addEventListener: scope.addEventListener,
    removeEventListener: scope.removeEventListener,
  });

  const client = createWorkerScanner({
    postMessage(message) {
      sent.push(message);
      void handler.handleMessage(structuredClone(message));
    },
    addEventListener(type, next) {
      if (type === 'message') clientListener = next;
    },
    removeEventListener(type, next) {
      if (type === 'message' && clientListener === next) clientListener = undefined;
    },
  });

  return { client, sent, received, handler };
}

function lastMessage(messages: ScannerWorkerResponse[]): ScannerWorkerResponse {
  const message = messages[messages.length - 1];
  if (!message) throw new Error('worker produced no messages');
  return message;
}

function collectObjectKeysAndValues(
  value: unknown,
  keys = new Set<string>(),
  scalars = new Set<bigint>(),
  strings = new Set<string>(),
): { keys: Set<string>; scalars: Set<bigint>; strings: Set<string> } {
  if (typeof value === 'bigint') {
    scalars.add(value);
    return { keys, scalars, strings };
  }
  if (typeof value === 'string') {
    strings.add(value.toLowerCase());
    return { keys, scalars, strings };
  }
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeysAndValues(item, keys, scalars, strings);
    return { keys, scalars, strings };
  }
  if (typeof value === 'object' && value !== null && !(value instanceof Uint8Array)) {
    for (const key of Object.keys(value)) {
      keys.add(key);
      collectObjectKeysAndValues((value as Record<string, unknown>)[key], keys, scalars, strings);
    }
  }
  return { keys, scalars, strings };
}

describe('runScannerWorker', () => {
  test('discovers view-only candidates in chain and input order across all 4 chains', async () => {
    const candidates = await runScannerWorker(allViewInput);

    expect(candidates.map((c) => c.chain)).toEqual([
      'evm',
      'evm',
      'stellar',
      'stellar',
      'solana',
      'ckb',
    ]);
    expect(candidates.map((c) => c.seq)).toEqual([0, 1, 0, 1, 0, 0]);
    expect(candidates[0].announcement).toEqual(evmFirst);
    expect(candidates[1].announcement).toEqual(evmSecond);
    expect(candidates[2].announcement).toMatchObject(stellarFirst);
    expect(candidates[3].announcement).toMatchObject(stellarSecond);
    expect(candidates[4].announcement).toMatchObject(solanaFirst);
    expect(candidates[5].announcement).toEqual(ckbFirst);

    for (const candidate of candidates) {
      expect('stealthPrivateKey' in candidate.announcement).toBe(false);
      expect('stealthPrivateScalar' in candidate.announcement).toBe(false);
    }
  });

  test('reports progress from zero to the total for each chain', async () => {
    const progress: Array<{ chain: string; processed: number; total: number }> = [];

    await runScannerWorker(
      { evm: evmViewInput, stellar: stellarViewInput },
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

  test('accepts structured-clone copies of view-only input', async () => {
    const cloned = structuredClone<ScannerWorkerInput>(allViewInput);
    const matches = await runScannerWorker(cloned);

    expect(matches).toHaveLength(6);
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
      runScannerWorker({ evm: evmViewInput }, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('wire-message privacy and explicit opt-in', () => {
  test('view-only and finalizeWith scans send zero spending keys or scalars across postMessage', async () => {
    const { client, sent, received } = createConnectedPair();

    const candidates = await client.scan(allViewInput);
    expect(candidates).toHaveLength(6);

    const finalized = await client.scan(allViewInput, { finalizeWith: allFinalizeKeys });
    expect(finalized).toHaveLength(6);

    expect(sent).toHaveLength(2);
    for (const req of sent) {
      expect(req.type).toBe('start');
      if (req.type !== 'start') throw new Error('expected start');
      expect('spendingAuthority' in req).toBe(false);

      for (const chain of ['evm', 'stellar', 'solana', 'ckb'] as const) {
        const entry = req.input[chain] as unknown as Record<string, unknown>;
        expect(entry).toBeDefined();
        expect('spendingKey' in entry).toBe(false);
        expect('spendingScalar' in entry).toBe(false);
      }

      const inspected = collectObjectKeysAndValues(req);
      expect(inspected.keys.has('spendingKey')).toBe(false);
      expect(inspected.keys.has('spendingScalar')).toBe(false);
      expect(inspected.keys.has('spendingAuthority')).toBe(false);
      expect(inspected.strings.has(evmKeys.spendingKey.toLowerCase())).toBe(false);
      expect(inspected.strings.has(ckbKeys.spendingKey.toLowerCase())).toBe(false);
      expect(inspected.scalars.has(stellarKeys.spendingScalar)).toBe(false);
      expect(inspected.scalars.has(solanaKeys.spendingScalar)).toBe(false);
    }

    for (const res of received) {
      if (res.type === 'result') {
        expect(res.mode).toBe('discover');
        const inspected = collectObjectKeysAndValues(res);
        expect(inspected.keys.has('stealthPrivateKey')).toBe(false);
        expect(inspected.keys.has('stealthPrivateScalar')).toBe(false);
      }
    }

    client.dispose();
  });

  test('rejects spending material without explicit spendingAuthority before postMessage and in worker', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);

    for (const chainInput of [
      { evm: { ...evmViewInput, spendingKey: evmKeys.spendingKey } },
      { evm: { ...evmViewInput, spendingKey: undefined } },
      { stellar: { ...stellarViewInput, spendingScalar: stellarKeys.spendingScalar } },
      { solana: { ...solanaViewInput, spendingScalar: solanaKeys.spendingScalar } },
      { ckb: { ...ckbViewInput, spendingKey: ckbKeys.spendingKey } },
    ]) {
      await expect(client.scan(chainInput as unknown as ScannerWorkerInput)).rejects.toMatchObject({
        code: 'invalid-input',
      });
      expect(validateScannerWorkerInput(chainInput)).toMatchObject({ code: 'invalid-input' });
    }

    expect(fake.sent).toHaveLength(0);

    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);
    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'start',
      requestId: 'job-unopted',
      input: allSpendInput,
    });
    expect(lastMessage(messages)).toMatchObject({
      type: 'failure',
      requestId: 'job-unopted',
      failure: { code: 'invalid-input' },
    });
  });

  test('rejects invalid spendingAuthority and synchronous conflicting options', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);

    expect(() =>
      client.scan(
        allViewInput as unknown as ScannerWorkerSpendInput,
        {
          finalizeWith: allFinalizeKeys,
          spendingAuthority: SPEND_AUTHORITY,
        } as unknown as Parameters<WorkerScanner['scan']>[1],
      ),
    ).toThrowError(ScannerWorkerError);
    expect(fake.sent).toHaveLength(0);

    await expect(
      client.scan(allSpendInput, {
        spendingAuthority: {
          transfer: false,
          operation: 'derive-stealth-keys',
        } as unknown as ScannerWorkerSpendingAuthority,
      }),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(
      client.scan(allSpendInput, {
        spendingAuthority: {
          transfer: true,
          operation: 'unknown-op',
        } as unknown as ScannerWorkerSpendingAuthority,
      }),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    expect(fake.sent).toHaveLength(0);
  });

  test('allows documented explicit opt-in spend derivation across all 4 chains', async () => {
    const { client, sent, received } = createConnectedPair();

    const matches = await client.scan(allSpendInput, {
      spendingAuthority: SPEND_AUTHORITY,
    });

    expect(matches).toHaveLength(6);
    expect(sent[0]).toMatchObject({
      type: 'start',
      spendingAuthority: SPEND_AUTHORITY,
    });
    expect(lastMessage(received)).toMatchObject({
      type: 'result',
      mode: 'derive-stealth-keys',
    });

    client.dispose();
  });
});

describe('caller-side candidate finalization and match identity', () => {
  test('finalized candidates match MultichainScannerPool and opt-in worker results across all 4 chains', async () => {
    const { client } = createConnectedPair();

    const candidates = await client.scan(allViewInput);
    const finalizedViaHelper = finalizeScannerWorkerMatches(candidates, allFinalizeKeys);
    const finalizedViaClient = await client.scan(allViewInput, {
      finalizeWith: allFinalizeKeys,
    });
    const optInWorkerMatches = await client.scan(allSpendInput, {
      spendingAuthority: SPEND_AUTHORITY,
    });

    const poolResults = await new MultichainScannerPool().scanAll({
      evm: allSpendInput.evm,
      stellar: allSpendInput.stellar,
      solana: allSpendInput.solana,
      ckb: allSpendInput.ckb,
    });

    expect(finalizedViaHelper).toEqual(optInWorkerMatches);
    expect(finalizedViaClient).toEqual(optInWorkerMatches);

    const expectedFromPool = [
      ...(poolResults.evm ?? []),
      ...(poolResults.stellar ?? []),
      ...(poolResults.solana ?? []),
      ...(poolResults.ckb ?? []),
    ];
    expect(finalizedViaHelper.map((m) => m.announcement)).toEqual(expectedFromPool);

    // Subset finalization preserves original seq and timestamp
    const subsetCandidate: ScannerWorkerCandidate = {
      ...candidates[3],
      timestamp: 1_700_000_297,
    };
    const singleFinalized = finalizeScannerWorkerMatch(subsetCandidate, allFinalizeKeys);
    expect(singleFinalized.seq).toBe(candidates[3].seq);
    expect(singleFinalized.timestamp).toBe(1_700_000_297);
    expect(singleFinalized.announcement).toEqual(optInWorkerMatches[3].announcement);

    client.dispose();
  });

  test('rejects tampered candidates and zeroizes temporary key buffers without mutating caller buffers', async () => {
    const candidates = await runScannerWorker(allViewInput);
    const evmOriginal = new Uint8Array(stellarKeys.viewingKey);
    const stellarOriginal = new Uint8Array(stellarKeys.viewingKey);

    const tamperedEvm: ScannerWorkerCandidate = {
      ...(candidates[0] as Extract<ScannerWorkerCandidate, { chain: 'evm' }>),
      announcement: {
        ...(candidates[0].announcement as EvmAnnouncement),
        stealthAddress: ('0x' + '00'.repeat(20)) as EvmHexString,
      },
    };
    const tamperedStellar: ScannerWorkerCandidate = {
      ...(candidates[2] as Extract<ScannerWorkerCandidate, { chain: 'stellar' }>),
      announcement: {
        ...(candidates[2].announcement as Extract<
          ScannerWorkerCandidate,
          { chain: 'stellar' }
        >['announcement']),
        stealthPubKeyBytes: new Uint8Array(32).fill(0xff),
      },
    };
    const tamperedCkb: ScannerWorkerCandidate = {
      ...(candidates[5] as Extract<ScannerWorkerCandidate, { chain: 'ckb' }>),
      announcement: {
        ...(candidates[5].announcement as CkbStealthCell),
        stealthPubKeyHash: ('0x' + '00'.repeat(20)) as CkbHexString,
      },
    };

    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    try {
      expect(() => finalizeScannerWorkerMatch(tamperedEvm, allFinalizeKeys)).toThrowError(
        /failed verification/,
      );
      expect(() => finalizeScannerWorkerMatch(tamperedStellar, allFinalizeKeys)).toThrowError(
        /failed verification/,
      );
      expect(() => finalizeScannerWorkerMatch(tamperedCkb, allFinalizeKeys)).toThrowError(
        /failed verification/,
      );
      expect(fillSpy).toHaveBeenCalledWith(0);
    } finally {
      fillSpy.mockRestore();
    }

    expect(stellarKeys.viewingKey).toEqual(evmOriginal);
    expect(stellarKeys.viewingKey).toEqual(stellarOriginal);
  });
});

describe('createScannerWorkerHandler', () => {
  test('posts progress and a discover result for a successful scan', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);

    await handler.handleMessage({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'start',
      requestId: 'job-1',
      input: { evm: evmViewInput, stellar: stellarViewInput },
    });

    expect(handler.activeCount).toBe(0);
    const progress = messages.filter((message) => message.type === 'progress');
    expect(progress.length).toBeGreaterThan(0);

    const terminal = lastMessage(messages);
    expect(terminal.type).toBe('result');
    if (terminal.type === 'result') {
      expect(terminal.mode).toBe('discover');
      expect(terminal.requestId).toBe('job-1');
      expect(terminal.matches).toHaveLength(4);
    }
  });

  test('emits a cancelled failure and wipes internal secret clones without mutating caller buffers', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);
    const callerViewing = new Uint8Array(stellarKeys.viewingKey);
    const callerViewingSnapshot = new Uint8Array(callerViewing);

    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    try {
      const running = handler.handleMessage({
        version: SCANNER_WORKER_PROTOCOL_VERSION,
        type: 'start',
        requestId: 'job-2',
        input: {
          evm: evmViewInput,
          stellar: { ...stellarViewInput, viewingKey: callerViewing },
        },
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
      expect(fillSpy).toHaveBeenCalledWith(0);
    } finally {
      fillSpy.mockRestore();
    }

    // Caller-owned buffer must stay intact
    expect(callerViewing).toEqual(callerViewingSnapshot);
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
      input: { evm: evmViewInput },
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
      input: { evm: evmViewInput },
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

  test('reports a scan failure without leaking the thrown error type and wipes secrets', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);
    const callerViewing = new Uint8Array(stellarKeys.viewingKey);
    const callerViewingSnapshot = new Uint8Array(callerViewing);

    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    try {
      await handler.handleMessage({
        version: SCANNER_WORKER_PROTOCOL_VERSION,
        type: 'start',
        requestId: 'job-5',
        input: {
          stellar: { ...stellarViewInput, viewingKey: callerViewing },
          evm: {
            ...evmViewInput,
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
      expect(fillSpy).toHaveBeenCalledWith(0);
    } finally {
      fillSpy.mockRestore();
    }

    expect(callerViewing).toEqual(callerViewingSnapshot);
  });

  test('dispose aborts active work, wipes secrets, and stops handling messages', async () => {
    const { scope, messages } = createScope();
    const handler = createScannerWorkerHandler(scope);
    const callerViewing = new Uint8Array(stellarKeys.viewingKey);

    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    try {
      const running = handler.handleMessage({
        version: SCANNER_WORKER_PROTOCOL_VERSION,
        type: 'start',
        requestId: 'job-6',
        input: { stellar: { ...stellarViewInput, viewingKey: callerViewing } },
      });
      handler.dispose();
      await running;

      expect(handler.activeCount).toBe(0);
      expect(messages.every((message) => message.type === 'progress')).toBe(true);
      expect(fillSpy).toHaveBeenCalledWith(0);
    } finally {
      fillSpy.mockRestore();
    }

    expect(callerViewing).toEqual(stellarKeys.viewingKey);
  });
});

describe('createWorkerScanner', () => {
  test('sends a start request, forwards progress, and resolves discover results', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);
    const progress: unknown[] = [];

    const promise = client.scan(
      { evm: evmViewInput },
      { onProgress: (event) => progress.push(event) },
    );
    const start = fake.sent[0];
    expect(start).toMatchObject({ version: SCANNER_WORKER_PROTOCOL_VERSION, type: 'start' });

    if (start.type !== 'start') throw new Error('expected start request');
    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'progress',
      requestId: start.requestId,
      progress: { chain: 'evm', processed: 1, total: 3 },
    });
    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'result',
      mode: 'discover',
      requestId: start.requestId,
      matches: [],
    });

    await expect(promise).resolves.toEqual([]);
    expect(progress).toEqual([{ chain: 'evm', processed: 1, total: 3 }]);
    expect(client.pendingCount).toBe(0);
  });

  test('maps a worker failure to ScannerWorkerError', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);

    const promise = client.scan({ evm: evmViewInput });
    const start = fake.sent[0];
    if (start.type !== 'start') throw new Error('expected start request');

    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION,
      type: 'failure',
      requestId: start.requestId,
      failure: { code: 'scan-failed', message: 'boom' },
    });

    await expect(promise).rejects.toBeInstanceOf(ScannerWorkerError);
    await expect(promise).rejects.toMatchObject({ code: 'scan-failed', message: 'boom' });
  });

  test('rejects a response from another protocol version', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);

    const promise = client.scan({ evm: evmViewInput });
    const start = fake.sent[0];
    if (start.type !== 'start') throw new Error('expected start request');

    fake.emit({
      version: SCANNER_WORKER_PROTOCOL_VERSION + 1,
      type: 'result',
      mode: 'discover',
      requestId: start.requestId,
      matches: [],
    });

    await expect(promise).rejects.toMatchObject({ code: 'version-mismatch' });
    expect(client.pendingCount).toBe(0);
  });

  test('aborting sends cancel, wipes client secret clones, and leaves caller buffers intact', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);
    const controller = new AbortController();
    const callerStellarViewing = new Uint8Array(stellarKeys.viewingKey);
    const callerSnapshot = new Uint8Array(callerStellarViewing);

    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    try {
      const promise = client.scan(
        { stellar: { ...stellarViewInput, viewingKey: callerStellarViewing } },
        {
          signal: controller.signal,
          finalizeWith: {
            stellar: {
              viewingKey: callerStellarViewing,
              spendingScalar: stellarKeys.spendingScalar,
              spendingPubKey: stellarKeys.spendingPubKey,
            },
          },
        },
      );
      const start = fake.sent[0];
      if (start.type !== 'start') throw new Error('expected start request');

      controller.abort();

      await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      expect(fake.sent[1]).toEqual({
        version: SCANNER_WORKER_PROTOCOL_VERSION,
        type: 'cancel',
        requestId: start.requestId,
      });
      expect(client.pendingCount).toBe(0);
      expect(fillSpy).toHaveBeenCalledWith(0);
    } finally {
      fillSpy.mockRestore();
    }

    expect(callerStellarViewing).toEqual(callerSnapshot);
  });

  test('cancel(requestId) wipes retained finalizeWith secrets so a late result cannot finalize', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);
    const callerStellarViewing = new Uint8Array(stellarKeys.viewingKey);

    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    try {
      const promise = client.scan(
        { stellar: { ...stellarViewInput, viewingKey: callerStellarViewing } },
        {
          finalizeWith: {
            stellar: {
              viewingKey: callerStellarViewing,
              spendingScalar: stellarKeys.spendingScalar,
              spendingPubKey: stellarKeys.spendingPubKey,
            },
          },
        },
      );
      const start = fake.sent[0];
      if (start.type !== 'start') throw new Error('expected start request');

      client.cancel(start.requestId);
      expect(fillSpy).toHaveBeenCalledWith(0);

      fake.emit({
        version: SCANNER_WORKER_PROTOCOL_VERSION,
        type: 'result',
        mode: 'discover',
        requestId: start.requestId,
        matches: [],
      });

      await expect(promise).rejects.toMatchObject({ code: 'cancelled' });
    } finally {
      fillSpy.mockRestore();
    }

    expect(callerStellarViewing).toEqual(stellarKeys.viewingKey);
  });

  test('dispose rejects pending scans, wipes retained secrets, and removes the message listener', async () => {
    const fake = createFakeEndpoint();
    const client = createWorkerScanner(fake.endpoint);
    const callerStellarViewing = new Uint8Array(stellarKeys.viewingKey);

    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    try {
      const promise = client.scan(
        { stellar: { ...stellarViewInput, viewingKey: callerStellarViewing } },
        { finalizeWith: allFinalizeKeys },
      );
      client.dispose();

      await expect(promise).rejects.toMatchObject({ code: 'disposed' });
      expect(client.pendingCount).toBe(0);
      expect(fake.listenerCount()).toBe(0);
      expect(fillSpy).toHaveBeenCalledWith(0);
    } finally {
      fillSpy.mockRestore();
    }

    expect(callerStellarViewing).toEqual(stellarKeys.viewingKey);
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
