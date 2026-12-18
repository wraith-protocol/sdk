import { describe, test, expect, afterEach } from 'vitest';
import { deriveStealthKeys } from '../../../src/chains/stellar/keys';
import { setTracer, type Tracer, type Span } from '../../../src/telemetry';
import {
  computeAnnouncementViewTag,
  computeSharedSecret,
  computeViewTag,
  generateStealthAddress,
} from '../../../src/chains/stellar/stealth';
import {
  checkStealthAddress,
  scanAnnouncements,
  scanAnnouncementsStream,
  scanAnnouncementsLegacySharedSecretTag,
} from '../../../src/chains/stellar/scan';
import { SCHEME_ID, SCHEME_ID_V1, SCHEME_ID_V2 } from '../../../src/chains/stellar/constants';
import { buildAnnouncementData } from '../../../src/chains/stellar/tx-builder';
import { bytesToHex } from '../../../src/chains/stellar/utils';
import type { Announcement, MatchedAnnouncement } from '../../../src/chains/stellar/types';

const testSig = new Uint8Array(64).fill(0xaa);

async function* announcementsFrom(items: Announcement[]): AsyncGenerator<Announcement> {
  for (const item of items) yield item;
}

async function collectStream(
  stream: AsyncGenerator<MatchedAnnouncement>,
): Promise<MatchedAnnouncement[]> {
  const results: MatchedAnnouncement[] = [];
  for await (const item of stream) results.push(item);
  return results;
}

describe('checkStealthAddress', () => {
  test('matches own announcement', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const result = checkStealthAddress(
      stealth.ephemeralPubKey,
      keys.viewingKey,
      keys.spendingPubKey,
      stealth.viewTag,
    );

    expect(result.isMatch).toBe(true);
    expect(result.stealthAddress).toBe(stealth.stealthAddress);
  });

  test('rejects wrong view tag', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const wrongTag = (stealth.viewTag + 1) % 256;
    const result = checkStealthAddress(
      stealth.ephemeralPubKey,
      keys.viewingKey,
      keys.spendingPubKey,
      wrongTag,
    );

    expect(result.isMatch).toBe(false);
    expect(result.stealthAddress).toBeNull();
  });

  test('rejects wrong viewing key', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const otherSig = new Uint8Array(64).fill(0xbb);
    const otherKeys = deriveStealthKeys(otherSig);

    const result = checkStealthAddress(
      stealth.ephemeralPubKey,
      otherKeys.viewingKey,
      keys.spendingPubKey,
      stealth.viewTag,
    );

    if (result.isMatch) {
      expect(result.stealthAddress).not.toBe(stealth.stealthAddress);
    }
  });
});

describe('scanAnnouncements', () => {
  test('finds matching payments', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: stealth.viewTag.toString(16).padStart(2, '0'),
      },
    ];

    const matched = scanAnnouncements(
      announcements,
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );
    expect(matched).toHaveLength(1);
    expect(matched[0].stealthAddress).toBe(stealth.stealthAddress);
    expect(typeof matched[0].stealthPrivateScalar).toBe('bigint');
    expect(matched[0].stealthPubKeyBytes).toBeInstanceOf(Uint8Array);
  });

  test('accepts v2 scheme ID announcements', () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const announcements: Announcement[] = [
      {
        schemeId: 2,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: stealth.viewTag.toString(16).padStart(2, '0'),
        viewTagBucket: stealth.viewTag,
      },
    ];

    const matched = scanAnnouncements(
      announcements,
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );
    expect(matched).toHaveLength(1);
  });

  test('skips wrong scheme ID', () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const announcements: Announcement[] = [
      {
        schemeId: 99,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: stealth.viewTag.toString(16).padStart(2, '0'),
      },
    ];

    const matched = scanAnnouncements(
      announcements,
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );
    expect(matched).toHaveLength(0);
  });

  test('skips invalid ephemeral keys even when the public view tag matches', () => {
    const keys = deriveStealthKeys(testSig);
    const invalidEphemeralPubKey = new Uint8Array(32);
    const matchingPublicTag = computeAnnouncementViewTag(
      invalidEphemeralPubKey,
      keys.viewingPubKey,
    );

    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(invalidEphemeralPubKey),
        metadata: matchingPublicTag.toString(16).padStart(2, '0'),
      },
    ];

    const matched = scanAnnouncements(
      announcements,
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );

    expect(matched).toHaveLength(0);
  });

  test('skips invalid ephemeral keys even when the public view tag matches', () => {
    const keys = deriveStealthKeys(testSig);
    const invalidEphemeralPubKey = new Uint8Array(32);
    const matchingPublicTag = computeAnnouncementViewTag(
      invalidEphemeralPubKey,
      keys.viewingPubKey,
    );

    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(invalidEphemeralPubKey),
        metadata: matchingPublicTag.toString(16).padStart(2, '0'),
      },
    ];

    const matched = scanAnnouncements(
      announcements,
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );

    expect(matched).toHaveLength(0);
  });

  test('keeps legacy shared-secret view tags on the legacy scanner path', () => {
    const keys = deriveStealthKeys(testSig);
    let ephemeralSeed = new Uint8Array(32).fill(0x11);
    let stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey, ephemeralSeed);
    let sharedSecret = computeSharedSecret(ephemeralSeed, keys.viewingPubKey);
    let legacyTag = computeViewTag(sharedSecret);

    // Use a deterministic seed whose legacy shared-secret tag differs from the
    // optimized public-announcement tag so the migration boundary is explicit.
    for (let i = 0; legacyTag === stealth.viewTag && i < 255; i++) {
      ephemeralSeed = new Uint8Array(32).fill(0x12 + i);
      stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey, ephemeralSeed);
      sharedSecret = computeSharedSecret(ephemeralSeed, keys.viewingPubKey);
      legacyTag = computeViewTag(sharedSecret);
    }

    expect(legacyTag).not.toBe(stealth.viewTag);

    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: legacyTag.toString(16).padStart(2, '0'),
      },
    ];

    expect(
      scanAnnouncements(announcements, keys.viewingKey, keys.spendingPubKey, keys.spendingScalar),
    ).toHaveLength(0);

    const legacyMatched = scanAnnouncementsLegacySharedSecretTag(
      announcements,
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );

    expect(legacyMatched).toHaveLength(1);
    expect(legacyMatched[0].stealthAddress).toBe(stealth.stealthAddress);
  });

  test('filters mix of own and foreign announcements', () => {
    const keys = deriveStealthKeys(testSig);
    const invalidEphemeralPubKey = new Uint8Array(32);
    const matchingPublicTag = computeAnnouncementViewTag(
      invalidEphemeralPubKey,
      keys.viewingPubKey,
    );

    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(invalidEphemeralPubKey),
        metadata: matchingPublicTag.toString(16).padStart(2, '0'),
      },
    ];

    const matched = scanAnnouncements(
      announcements,
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );

    expect(matched).toHaveLength(0);
  });

  test('keeps legacy shared-secret view tags on the legacy scanner path', async () => {
    const keys = deriveStealthKeys(testSig);
    let ephemeralSeed = new Uint8Array(32).fill(0x11);
    let stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey, ephemeralSeed);
    let sharedSecret = computeSharedSecret(ephemeralSeed, keys.viewingPubKey);
    let legacyTag = computeViewTag(sharedSecret);

    // Use a deterministic seed whose legacy shared-secret tag differs from the
    // optimized public-announcement tag so the migration boundary is explicit.
    for (let i = 0; legacyTag === stealth.viewTag && i < 255; i++) {
      ephemeralSeed = new Uint8Array(32).fill(0x12 + i);
      stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey, ephemeralSeed);
      sharedSecret = computeSharedSecret(ephemeralSeed, keys.viewingPubKey);
      legacyTag = computeViewTag(sharedSecret);
    }

    expect(legacyTag).not.toBe(stealth.viewTag);

    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: legacyTag.toString(16).padStart(2, '0'),
      },
    ];

    expect(
      scanAnnouncements(announcements, keys.viewingKey, keys.spendingPubKey, keys.spendingScalar),
    ).toHaveLength(0);

    const legacyMatched = await scanAnnouncementsLegacySharedSecretTag(
      announcements,
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );

    expect(legacyMatched).toHaveLength(1);
    expect(legacyMatched[0].stealthAddress).toBe(stealth.stealthAddress);
  });

  test('filters mix of own and foreign announcements', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const otherSig = new Uint8Array(64).fill(0xbb);
    const otherKeys = deriveStealthKeys(otherSig);
    const otherStealth = generateStealthAddress(otherKeys.spendingPubKey, otherKeys.viewingPubKey);

    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: stealth.viewTag.toString(16).padStart(2, '0'),
      },
      {
        schemeId: SCHEME_ID,
        stealthAddress: otherStealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(otherStealth.ephemeralPubKey),
        metadata: otherStealth.viewTag.toString(16).padStart(2, '0'),
      },
    ];

    const matched = scanAnnouncements(
      announcements,
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );
    expect(matched).toHaveLength(1);
    expect(matched[0].stealthAddress).toBe(stealth.stealthAddress);
  });
});

describe('scanAnnouncementsStream', () => {
  test('finds matching payment', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: stealth.viewTag.toString(16).padStart(2, '0'),
      },
    ];

    const matched = await collectStream(
      scanAnnouncementsStream(
        announcementsFrom(announcements),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
      ),
    );

    expect(matched).toHaveLength(1);
    expect(matched[0].stealthAddress).toBe(stealth.stealthAddress);
    expect(typeof matched[0].stealthPrivateScalar).toBe('bigint');
    expect(matched[0].stealthPubKeyBytes).toBeInstanceOf(Uint8Array);
  });

  test('skips wrong scheme ID', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const announcements: Announcement[] = [
      {
        schemeId: 99,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: stealth.viewTag.toString(16).padStart(2, '0'),
      },
    ];

    const matched = await collectStream(
      scanAnnouncementsStream(
        announcementsFrom(announcements),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
      ),
    );

    expect(matched).toHaveLength(0);
  });

  test('filters mix of own and foreign announcements', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const otherSig = new Uint8Array(64).fill(0xbb);
    const otherKeys = deriveStealthKeys(otherSig);
    const otherStealth = generateStealthAddress(otherKeys.spendingPubKey, otherKeys.viewingPubKey);

    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: stealth.viewTag.toString(16).padStart(2, '0'),
      },
      {
        schemeId: SCHEME_ID,
        stealthAddress: otherStealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(otherStealth.ephemeralPubKey),
        metadata: otherStealth.viewTag.toString(16).padStart(2, '0'),
      },
    ];

    const matched = await collectStream(
      scanAnnouncementsStream(
        announcementsFrom(announcements),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
      ),
    );

    expect(matched).toHaveLength(1);
    expect(matched[0].stealthAddress).toBe(stealth.stealthAddress);
  });

  test('cancellation: stops cleanly after first match and signals source', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const ann: Announcement = {
      schemeId: SCHEME_ID,
      stealthAddress: stealth.stealthAddress,
      caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
      metadata: stealth.viewTag.toString(16).padStart(2, '0'),
    };

    let sourceStopped = false;
    async function* infiniteAnnouncements(): AsyncGenerator<Announcement> {
      try {
        while (true) yield ann;
      } finally {
        sourceStopped = true;
      }
    }

    const results: MatchedAnnouncement[] = [];
    for await (const match of scanAnnouncementsStream(
      infiniteAnnouncements(),
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    )) {
      results.push(match);
      break;
    }

    expect(results).toHaveLength(1);
    expect(sourceStopped).toBe(true);
  });

  test('custom window: processes all announcements with window=1', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const announcements: Announcement[] = Array.from({ length: 10 }, () => ({
      schemeId: SCHEME_ID,
      stealthAddress: stealth.stealthAddress,
      caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
      metadata: stealth.viewTag.toString(16).padStart(2, '0'),
    }));

    const matched = await collectStream(
      scanAnnouncementsStream(
        announcementsFrom(announcements),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
        { window: 1 },
      ),
    );

    expect(matched).toHaveLength(10);
  });

  test('custom window: processes all announcements with window=200', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);

    const announcements: Announcement[] = Array.from({ length: 150 }, () => ({
      schemeId: SCHEME_ID,
      stealthAddress: stealth.stealthAddress,
      caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
      metadata: stealth.viewTag.toString(16).padStart(2, '0'),
    }));

    const matched = await collectStream(
      scanAnnouncementsStream(
        announcementsFrom(announcements),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
        { window: 200 },
      ),
    );

    expect(matched).toHaveLength(150);
  });

  test('memory bounded: 100k announcements use < 10x memory of 1k', async () => {
    const keys = deriveStealthKeys(testSig);

    async function* makeStream(count: number): AsyncGenerator<Announcement> {
      for (let i = 0; i < count; i++) {
        yield {
          schemeId: 99,
          stealthAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
          caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
          ephemeralPubKey: '00'.repeat(32),
          metadata: '00',
        };
      }
    }

    const hasGc = typeof (global as { gc?: () => void }).gc === 'function';

    async function measureHeapDelta(count: number): Promise<number> {
      if (hasGc) {
        (global as { gc?: () => void }).gc!();
      }
      const before = process.memoryUsage().heapUsed;
      // window=64 (default) — peak memory O(64) regardless of total count
      for await (const _ of scanAnnouncementsStream(
        makeStream(count),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
      )) {
        // no matches expected — schemeId=99 filtered immediately
      }
      if (hasGc) {
        (global as { gc?: () => void }).gc!();
      }
      return Math.max(process.memoryUsage().heapUsed - before, 1);
    }

    // Warm up JIT/async-generator machinery before measuring heap deltas.
    await measureHeapDelta(1_000);

    const mem1k = await measureHeapDelta(1_000);
    // Without --expose-gc, V8's young-generation nursery can defer collection
    // across a single pass, so take the minimum of two passes and allow young-gen
    // headroom (16 MB vs 5 MB with --expose-gc) while still catching O(N) retention.
    const mem100k = Math.min(await measureHeapDelta(100_000), await measureHeapDelta(100_000));
    const floorBytes = (hasGc ? 5 : 16) * 1024 * 1024;

    expect(mem100k).toBeLessThan(Math.max(mem1k * 10, floorBytes));
  }, 30_000);
});

function makeRecordingTracer() {
  const spanNames: string[] = [];
  const tracer: Tracer = {
    startSpan(name) {
      spanNames.push(name);
      const span: Span = { setAttribute() {}, recordException() {}, end() {} };
      return span;
    },
  };
  return { tracer, spanNames };
}

describe('scheme 2 announcements', () => {
  const caller = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

  /** A stealth payment whose legacy shared-secret tag differs from its public view tag. */
  function paymentWithDistinctTags(keys: ReturnType<typeof deriveStealthKeys>) {
    for (let i = 0; i < 256; i++) {
      const ephemeralSeed = new Uint8Array(32).fill(0x21 + i);
      const stealth = generateStealthAddress(
        keys.spendingPubKey,
        keys.viewingPubKey,
        ephemeralSeed,
      );
      const legacyTag = computeViewTag(computeSharedSecret(ephemeralSeed, keys.viewingPubKey));
      if (legacyTag !== stealth.viewTag) return { stealth, legacyTag };
    }
    throw new Error('no seed with distinct tags');
  }

  test('a generated v2 announcement matches in scanAnnouncements and scanAnnouncementsStream', async () => {
    const keys = deriveStealthKeys(testSig);
    const { stealth } = paymentWithDistinctTags(keys);
    const [announcement] = buildAnnouncementData([stealth], caller);
    expect(announcement.schemeId).toBe(SCHEME_ID_V2);

    const matched = scanAnnouncements(
      [announcement],
      keys.viewingKey,
      keys.spendingPubKey,
      keys.spendingScalar,
    );
    expect(matched).toHaveLength(1);
    expect(matched[0].stealthAddress).toBe(stealth.stealthAddress);
    expect(matched[0].schemeId).toBe(SCHEME_ID_V2);

    const streamed = await collectStream(
      scanAnnouncementsStream(
        announcementsFrom([announcement]),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
      ),
    );
    expect(streamed.map((m) => m.stealthAddress)).toEqual([stealth.stealthAddress]);
    expect(streamed[0].stealthPrivateScalar).toBe(matched[0].stealthPrivateScalar);
  });

  test('scanAnnouncementsLegacySharedSecretTag reads v1 only and never claims a scheme 2 announcement', () => {
    const keys = deriveStealthKeys(testSig);
    const { stealth, legacyTag } = paymentWithDistinctTags(keys);
    const legacyV1: Announcement = {
      schemeId: SCHEME_ID_V1,
      stealthAddress: stealth.stealthAddress,
      caller,
      ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
      metadata: legacyTag.toString(16).padStart(2, '0'),
    };
    const scan = (announcements: Announcement[]) =>
      scanAnnouncementsLegacySharedSecretTag(
        announcements,
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
      );

    // A v1 announcement with the legacy tag still matches on the legacy path.
    expect(scan([legacyV1]).map((m) => m.stealthAddress)).toEqual([stealth.stealthAddress]);
    // The same bytes under scheme 2 are not a valid v2 announcement, and the
    // legacy path must not accept them through the v1 tag algorithm.
    expect(scan([{ ...legacyV1, schemeId: SCHEME_ID_V2 }])).toHaveLength(0);
    // A real v2 announcement is skipped here; scanAnnouncements() is the scanner for it.
    const [v2] = buildAnnouncementData([stealth], caller);
    expect(scan([v2])).toHaveLength(0);
    expect(
      scanAnnouncements([v2], keys.viewingKey, keys.spendingPubKey, keys.spendingScalar),
    ).toHaveLength(1);
  });
});

describe('scanAnnouncementsStream telemetry', () => {
  afterEach(() => {
    setTracer(null);
  });

  test('emits a scan span and a match span per hit', async () => {
    const keys = deriveStealthKeys(testSig);
    const stealth = generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);
    const announcements: Announcement[] = [
      {
        schemeId: SCHEME_ID,
        stealthAddress: stealth.stealthAddress,
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: bytesToHex(stealth.ephemeralPubKey),
        metadata: stealth.viewTag.toString(16).padStart(2, '0'),
      },
    ];

    const { tracer, spanNames } = makeRecordingTracer();

    const matched = await collectStream(
      scanAnnouncementsStream(
        announcementsFrom(announcements),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
        { tracer },
      ),
    );

    expect(matched).toHaveLength(1);
    expect(spanNames).toEqual(['stellar.scan', 'stellar.scan.match']);
  });

  test('a scan with no matches only emits the scan span', async () => {
    const keys = deriveStealthKeys(testSig);
    const announcements: Announcement[] = [
      {
        schemeId: 99,
        stealthAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: '00'.repeat(32),
        metadata: '00',
      },
    ];

    const { tracer, spanNames } = makeRecordingTracer();

    await collectStream(
      scanAnnouncementsStream(
        announcementsFrom(announcements),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
        { tracer },
      ),
    );

    expect(spanNames).toEqual(['stellar.scan']);
  });

  test('global setTracer is used when no per-call tracer is given', async () => {
    const keys = deriveStealthKeys(testSig);
    const announcements: Announcement[] = [
      {
        schemeId: 99,
        stealthAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        caller: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ephemeralPubKey: '00'.repeat(32),
        metadata: '00',
      },
    ];

    const { tracer, spanNames } = makeRecordingTracer();
    setTracer(tracer);

    await collectStream(
      scanAnnouncementsStream(
        announcementsFrom(announcements),
        keys.viewingKey,
        keys.spendingPubKey,
        keys.spendingScalar,
      ),
    );

    expect(spanNames).toEqual(['stellar.scan']);
  });
});
