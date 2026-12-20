// Shared behavioral conformance probe executed inside an installed packed
// fixture directory for one companion package (`agent`, `react`, `vue`,
// `svelte`, or `solid`).
//
// Usage:
//   node [--conditions=browser] framework-behavior-probe.mjs <companion-id> <contract-json> <repo-root>
//
// Emits a single JSON report line prefixed with `RESULT_PREFIX` containing
// per-behavior pass/fail outcomes across all 6 required behaviors:
//   clean-import, scanner-creation, cancellation, activity-identity,
//   chain-discrimination, error-propagation.

import assert from 'node:assert/strict';
import { createRequire, register } from 'node:module';
import { join } from 'node:path';

const RESULT_PREFIX = 'wraith-conformance-result ';

const [companionId, contractJson, repoRoot] = process.argv.slice(2);
const contract = JSON.parse(contractJson);

// Solid's `exports["."]` selects `dist/server.js` under Node's default `node`
// condition, while passing `--conditions=browser` globally breaks CJS-only
// browser bundles in third-party peers like `@stellar/stellar-sdk`. Redirect
// only `solid-js` to its client reactive entry (`solid-js/dist/solid.js`).
if (companionId === 'solid') {
  register(
    'data:text/javascript,' +
      encodeURIComponent(
        `export async function resolve(specifier, context, nextResolve) {
          if (specifier === 'solid-js') {
            return nextResolve('solid-js/dist/solid.js', context);
          }
          return nextResolve(specifier, context);
        }`,
      ),
  );
}

const results = [];

async function runCheck(behavior, fn) {
  try {
    await fn();
    results.push({ behavior, ok: true });
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    results.push({ behavior, ok: false, error: detail });
  }
}

function makeAbortError() {
  return new DOMException('This operation was aborted', 'AbortError');
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function abortableHang(signal, onSeen) {
  if (onSeen) onSeen(signal);
  return new Promise((_, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    signal?.addEventListener('abort', () => reject(makeAbortError()), { once: true });
  });
}

async function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init ?? {});
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

/**
 * Builds a cryptographically valid Stellar stealth keypair, announcement, and
 * real Soroban V1 XDR event using the installed packed `@wraith-protocol/sdk`
 * and `@stellar/stellar-sdk`.
 */
async function buildStellarFixture(stellarSdkMod, stellarCoreMod) {
  const { xdr, Address, Keypair } = stellarSdkMod;
  const sig = new Uint8Array(64).fill(0x2a);
  const keys = stellarCoreMod.deriveStealthKeys(sig);
  const generated = stellarCoreMod.generateStealthAddress(keys.spendingPubKey, keys.viewingPubKey);
  const caller = Keypair.random().publicKey();

  const ephBytes = Buffer.from(generated.ephemeralPubKey);
  const metaBytes = Buffer.from([generated.viewTag]);

  const sorobanEvent = {
    id: '0000000050-0000000001',
    ledger: 50,
    topic: [
      xdr.ScVal.scvSymbol('announce').toXDR('base64'),
      xdr.ScVal.scvU32(1).toXDR('base64'),
      Address.fromString(generated.stealthAddress).toScVal().toXDR('base64'),
    ],
    value: xdr.ScVal.scvVec([
      Address.fromString(caller).toScVal(),
      xdr.ScVal.scvBytes(ephBytes),
      xdr.ScVal.scvBytes(metaBytes),
    ]).toXDR('base64'),
  };

  return { keys, generated, caller, sorobanEvent };
}

function makeSorobanFetchHandler(mode, sorobanEvent, seenSignals = []) {
  return async (_url, init) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    const method = body.method;

    if (mode === 'hang') {
      return abortableHang(init.signal, (sig) => {
        if (sig) seenSignals.push(sig);
      });
    }

    if (mode === 'error') {
      return jsonResponse({ error: 'soroban rpc failure' }, 500);
    }

    if (method === 'getLatestLedger') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id ?? 1, result: { sequence: 100 } });
    }

    if (method === 'getEvents') {
      // Probe call uses limit: 1 to determine ledger window; return empty so
      // oldest/latest fallback cleanly to getLatestLedger.
      const limit = body.params?.pagination?.limit;
      if (limit === 1) {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id ?? 0,
          result: { events: [], latestLedger: 100 },
        });
      }
      return jsonResponse({
        jsonrpc: '2.0',
        id: body.id ?? 2,
        result: { events: [sorobanEvent], latestLedger: 100 },
      });
    }

    return jsonResponse({ error: `unexpected soroban method: ${method}` }, 400);
  };
}

function makeAgentFetchHandler(mode, seenSignals = []) {
  const agentInfo = {
    id: 'agent-conformance-1',
    name: 'conformance.wraith',
    chains: ['stellar', 'ethereum'],
    addresses: {
      stellar: 'GCONFORMANCEADDRESS',
      ethereum: '0x1111111111111111111111111111111111111111',
    },
    metaAddresses: {
      stellar: 'st:xlm:conformance',
      ethereum: 'st:eth:0xconformance',
    },
  };

  const payments = [
    {
      stealthAddress: 'GSTEALTHCONFORMANCE0001',
      balance: '12.5',
      ephemeralPubKey: 'ab'.repeat(32),
    },
  ];

  return async (url, init) => {
    if (mode === 'hang') {
      return abortableHang(init.signal, (sig) => {
        if (sig) seenSignals.push(sig);
      });
    }
    if (mode === 'http-error') {
      return jsonResponse({ error: 'service unavailable' }, 503);
    }
    if (mode === 'bad-payload') {
      return jsonResponse({ balance: 12345, tokens: 'not-an-object' }, 200);
    }

    if (url.endsWith('/agent/create')) {
      const reqBody = typeof init.body === 'string' ? JSON.parse(init.body) : {};
      const requestedChains = Array.isArray(reqBody.chain)
        ? reqBody.chain
        : reqBody.chain
          ? [reqBody.chain]
          : agentInfo.chains;
      return jsonResponse({ ...agentInfo, chains: requestedChains }, 200);
    }
    if (url.endsWith('/agents')) {
      return jsonResponse([agentInfo], 200);
    }
    if (url.endsWith('/status')) {
      return jsonResponse({ balance: '42.0', tokens: { USDC: '100.0' } }, 200);
    }
    if (url.endsWith('/chat')) {
      return jsonResponse(
        {
          response: 'Found 1 payment',
          conversationId: 'conv-conformance-1',
          toolCalls: [
            {
              name: 'scan_payments',
              status: 'completed',
              detail: JSON.stringify(payments),
            },
          ],
        },
        200,
      );
    }
    return jsonResponse({ error: `unhandled route ${url}` }, 404);
  };
}

/**
 * Loads `jsdom` from the workspace (not the fixture) so React's DOM mount
 * works regardless of which React peer version is installed in the fixture.
 */
function setupJsdom() {
  const req = createRequire(join(repoRoot, 'packages', 'sdk-react', 'package.json'));
  const { JSDOM } = req('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  });
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return () => {
    dom.window.close();
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.HTMLElement = saved.HTMLElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT;
  };
}

async function flushMicrotasks(count = 6) {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// 1. Clean import + core export contract check (identical for all 5 packages)
// ---------------------------------------------------------------------------

let companionMod = null;
const loadedCoreModules = {};

await runCheck('clean-import', async () => {
  for (const specifier of Object.keys(contract.coreImports)) {
    loadedCoreModules[specifier] = await import(specifier);
  }
  for (const [specifier, symbols] of Object.entries(contract.coreImports)) {
    const mod = loadedCoreModules[specifier];
    for (const symbol of symbols) {
      assert.ok(
        symbol in mod && mod[symbol] !== undefined,
        `missing core export "${symbol}" from "${specifier}"`,
      );
    }
  }
  companionMod = await import(contract.name);
  for (const exported of contract.expectedExports) {
    assert.ok(
      exported in companionMod && companionMod[exported] !== undefined,
      `missing companion export "${exported}" from "${contract.name}"`,
    );
  }
});

if (!companionMod) {
  for (const behavior of [
    'scanner-creation',
    'cancellation',
    'activity-identity',
    'chain-discrimination',
    'error-propagation',
  ]) {
    results.push({
      behavior,
      ok: false,
      error: 'skipped because clean-import failed',
    });
  }
  console.log(`${RESULT_PREFIX}${JSON.stringify({ id: companionId, results })}`);
  process.exit(0);
}

const coreRoot =
  loadedCoreModules['@wraith-protocol/sdk'] ?? (await import('@wraith-protocol/sdk'));
const coreStellar =
  loadedCoreModules['@wraith-protocol/sdk/chains/stellar'] ??
  (await import('@wraith-protocol/sdk/chains/stellar'));
const stellarSdkMod = await import('@stellar/stellar-sdk');
const stellarFixture = await buildStellarFixture(stellarSdkMod, coreStellar);

const SOROBAN_URL = 'https://soroban-conformance.local';
const AGENT_URL = 'https://agent-conformance.local';

// ---------------------------------------------------------------------------
// Per-companion behavioral suites (all 5 remaining required behaviors)
// ---------------------------------------------------------------------------

async function runAgentSuite() {
  const { Wraith, WraithAgent, Chain, RPCRequestError, AgentResponseError } = companionMod;

  await runCheck('scanner-creation', async () => {
    const client = new Wraith({ apiKey: 'wraith_test_key', baseUrl: AGENT_URL });
    const agent = client.agent('agent-conformance-1');
    assert.ok(agent instanceof WraithAgent, 'client.agent() must return a WraithAgent');

    await withMockFetch(makeAgentFetchHandler('ok'), async () => {
      const payments = await agent.scanPayments();
      assert.equal(payments.length, 1);
      assert.equal(payments[0].stealthAddress, 'GSTEALTHCONFORMANCE0001');
      assert.equal(payments[0].balance, '12.5');
    });
  });

  await runCheck('cancellation', async () => {
    const client = new Wraith({ apiKey: 'wraith_test_key', baseUrl: AGENT_URL });
    const agent = client.agent('agent-conformance-1');
    const seenSignals = [];

    await withMockFetch(makeAgentFetchHandler('hang', seenSignals), async () => {
      const controller = new AbortController();
      const pending = agent.scanPayments({ signal: controller.signal }).catch((err) => err);
      await flushMicrotasks();
      controller.abort();
      const outcome = await pending;
      assert.ok(coreRoot.isAbortError(outcome), `expected AbortError, got ${String(outcome)}`);
      assert.equal(seenSignals.length, 1);
      assert.equal(seenSignals[0].aborted, true);
    });

    await withMockFetch(makeAgentFetchHandler('hang'), async () => {
      const preAborted = new AbortController();
      preAborted.abort();
      const outcome = await client.listAgents({ signal: preAborted.signal }).catch((err) => err);
      assert.ok(coreRoot.isAbortError(outcome), 'pre-aborted signal must reject with AbortError');
    });
  });

  await runCheck('activity-identity', async () => {
    const client = new Wraith({ apiKey: 'wraith_test_key', baseUrl: AGENT_URL });
    await withMockFetch(makeAgentFetchHandler('ok'), async () => {
      const created = await client.createAgent({
        name: 'conformance.wraith',
        chain: Chain.Stellar,
        wallet: 'GWALLET',
        signature: 'sig',
      });
      assert.equal(created.info.id, 'agent-conformance-1');
      assert.equal(created.info.name, 'conformance.wraith');

      const direct = client.agent('agent-direct-42');
      assert.equal(direct.info.id, 'agent-direct-42');

      const payments = await created.scanPayments();
      assert.equal(payments[0].stealthAddress, 'GSTEALTHCONFORMANCE0001');
      assert.equal(payments[0].ephemeralPubKey, 'ab'.repeat(32));
    });
  });

  await runCheck('chain-discrimination', async () => {
    assert.equal(Chain.Stellar, 'stellar');
    assert.equal(Chain.Ethereum, 'ethereum');
    assert.equal(Chain.Solana, 'solana');
    assert.equal(Chain.All, 'all');
    assert.notEqual(Chain.Stellar, Chain.Ethereum);
    assert.notEqual(Chain.Stellar, Chain.Solana);

    const client = new Wraith({ apiKey: 'wraith_test_key', baseUrl: AGENT_URL });
    await withMockFetch(makeAgentFetchHandler('ok'), async () => {
      const single = await client.createAgent({
        name: 'single.wraith',
        chain: Chain.Stellar,
        wallet: 'GWALLET',
        signature: 'sig',
      });
      assert.deepEqual(single.info.chains, [Chain.Stellar]);

      const multi = await client.createAgent({
        name: 'multi.wraith',
        chain: [Chain.Ethereum, Chain.Stellar],
        wallet: '0xWALLET',
        signature: 'sig',
      });
      assert.deepEqual(multi.info.chains, [Chain.Ethereum, Chain.Stellar]);
    });
  });

  await runCheck('error-propagation', async () => {
    const client = new Wraith({ apiKey: 'wraith_test_key', baseUrl: AGENT_URL });
    const agent = client.agent('agent-conformance-1');

    await withMockFetch(makeAgentFetchHandler('http-error'), async () => {
      const err = await client.listAgents().catch((e) => e);
      assert.ok(err instanceof RPCRequestError, 'must throw sdk-agent RPCRequestError');
      assert.ok(
        err instanceof coreRoot.RPCRequestError,
        'must share core RPCRequestError prototype',
      );
      assert.equal(err.statusCode, 503);
    });

    await withMockFetch(makeAgentFetchHandler('bad-payload'), async () => {
      const err = await agent.getStatus().catch((e) => e);
      assert.ok(err instanceof AgentResponseError, 'must throw sdk-agent AgentResponseError');
      assert.ok(
        err instanceof coreRoot.AgentResponseError,
        'must share core AgentResponseError prototype',
      );
    });
  });
}

async function runReactSuite() {
  const teardownDom = setupJsdom();
  try {
    const React = (await import('react')).default;
    const { createRoot } = await import('react-dom/client');
    const { act } = await import('react-dom/test-utils');

    async function mountHook(useHookFn, initialProps) {
      let current;
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      function Harness({ props }) {
        current = useHookFn(props);
        return null;
      }

      await act(async () => {
        root.render(React.createElement(Harness, { props: initialProps }));
      });

      return {
        get current() {
          return current;
        },
        async rerender(nextProps) {
          await act(async () => {
            root.render(React.createElement(Harness, { props: nextProps }));
          });
        },
        async unmount() {
          await act(async () => {
            root.unmount();
          });
          container.remove();
        },
      };
    }

    await runCheck('scanner-creation', async () => {
      const h = await mountHook((opts) => companionMod.useScanner(opts), { chain: 'stellar' });
      try {
        assert.deepEqual(h.current.announcements, []);
        assert.equal(h.current.scanning, false);
        assert.equal(h.current.error, null);

        await withMockFetch(
          makeSorobanFetchHandler('ok', stellarFixture.sorobanEvent),
          async () => {
            let scanned;
            await act(async () => {
              scanned = await h.current.scan({ sorobanUrl: SOROBAN_URL });
            });
            assert.equal(scanned.length, 1);
            assert.equal(scanned[0].stealthAddress, stellarFixture.generated.stealthAddress);
            assert.equal(h.current.announcements.length, 1);
            assert.equal(h.current.scanning, false);
            assert.equal(h.current.error, null);
          },
        );
      } finally {
        await h.unmount();
      }
    });

    await runCheck('cancellation', async () => {
      // 1) Caller signal abort
      const seenCaller = [];
      const h1 = await mountHook((opts) => companionMod.useScanner(opts), { chain: 'stellar' });
      try {
        await withMockFetch(
          makeSorobanFetchHandler('hang', stellarFixture.sorobanEvent, seenCaller),
          async () => {
            const controller = new AbortController();
            let pending;
            await act(async () => {
              pending = h1.current
                .scan({ sorobanUrl: SOROBAN_URL, signal: controller.signal })
                .catch((err) => err);
              await flushMicrotasks();
            });
            let outcome;
            await act(async () => {
              controller.abort();
              outcome = await pending;
            });
            assert.ok(
              coreRoot.isAbortError(outcome),
              `expected AbortError, got ${String(outcome)}`,
            );
            assert.equal(seenCaller.length, 1);
            assert.equal(seenCaller[0].aborted, true);
            assert.deepEqual(h1.current.announcements, []);
            assert.equal(h1.current.scanning, false);
            assert.equal(h1.current.error, null);
          },
        );
      } finally {
        await h1.unmount();
      }

      // 2) Unmount aborts in-flight scan
      const seenUnmount = [];
      const h2 = await mountHook((opts) => companionMod.useScanner(opts), { chain: 'stellar' });
      await withMockFetch(
        makeSorobanFetchHandler('hang', stellarFixture.sorobanEvent, seenUnmount),
        async () => {
          let pending;
          await act(async () => {
            pending = h2.current.scan({ sorobanUrl: SOROBAN_URL }).catch((err) => err);
            await flushMicrotasks();
          });
          assert.equal(seenUnmount.length, 1);
          await h2.unmount();
          assert.equal(seenUnmount[0].aborted, true);
          const outcome = await pending;
          assert.ok(coreRoot.isAbortError(outcome), 'unmount must abort in-flight scan');
        },
      );
    });

    await runCheck('activity-identity', async () => {
      const hKeys = await mountHook(() => companionMod.useStellarStealthKeys(), undefined);
      try {
        const sig = new Uint8Array(64).fill(0x2a);
        let k1;
        let k2;
        await act(async () => {
          k1 = hKeys.current.generate(sig);
          k2 = hKeys.current.generate(sig);
        });
        assert.deepEqual(k1.spendingPubKey, stellarFixture.keys.spendingPubKey);
        assert.deepEqual(k1.spendingPubKey, k2.spendingPubKey);
        assert.deepEqual(hKeys.current.keys.viewingPubKey, stellarFixture.keys.viewingPubKey);
      } finally {
        await hKeys.unmount();
      }
    });

    await runCheck('chain-discrimination', async () => {
      // Rerendering with a different wallet context aborts the in-flight scan
      // so results never cross wallet/chain boundaries.
      const seen = [];
      const h = await mountHook((opts) => companionMod.useScanner(opts), {
        chain: 'stellar',
        wallet: 'WALLET_A',
      });
      try {
        await withMockFetch(
          makeSorobanFetchHandler('hang', stellarFixture.sorobanEvent, seen),
          async () => {
            let pending;
            await act(async () => {
              pending = h.current.scan({ sorobanUrl: SOROBAN_URL }).catch((err) => err);
              await flushMicrotasks();
            });
            assert.equal(seen.length, 1);
            await h.rerender({ chain: 'stellar', wallet: 'WALLET_B' });
            assert.equal(seen[0].aborted, true);
            const outcome = await pending;
            assert.ok(coreRoot.isAbortError(outcome), 'context change must abort stale scan');
          },
        );
      } finally {
        await h.unmount();
      }
    });

    await runCheck('error-propagation', async () => {
      const h = await mountHook((opts) => companionMod.useScanner(opts), { chain: 'stellar' });
      try {
        await withMockFetch(
          makeSorobanFetchHandler('error', stellarFixture.sorobanEvent),
          async () => {
            let caught;
            await act(async () => {
              caught = await h.current
                .scan({ sorobanUrl: SOROBAN_URL, retry: { maxRetries: 0 } })
                .catch((err) => err);
            });
            assert.ok(caught instanceof Error, 'scan failure must reject with Error');
            assert.ok(h.current.error instanceof Error, 'error state must be set to Error');
            assert.equal(h.current.scanning, false);
          },
        );
      } finally {
        await h.unmount();
      }
    });
  } finally {
    teardownDom();
  }
}

async function runVueSuite() {
  const { effectScope } = await import('vue');

  await runCheck('scanner-creation', async () => {
    const scope = effectScope();
    const scanner = scope.run(() => companionMod.useScanner('stellar'));
    try {
      assert.equal(scanner.chain.value, 'stellar');
      assert.deepEqual(scanner.announcements.value, []);
      assert.deepEqual(scanner.matched.value, []);
      assert.equal(scanner.scanning.value, false);
      assert.equal(scanner.error.value, null);

      await withMockFetch(makeSorobanFetchHandler('ok', stellarFixture.sorobanEvent), async () => {
        const list = await scanner.fetchAnnouncements({ chain: 'stellar', url: SOROBAN_URL });
        assert.equal(list.length, 1);
        assert.equal(list[0].stealthAddress, stellarFixture.generated.stealthAddress);
        assert.equal(scanner.announcements.value.length, 1);
        assert.equal(scanner.scanning.value, false);
        assert.equal(scanner.error.value, null);

        const matched = scanner.scanAnnouncements({
          chain: 'stellar',
          announcements: list,
          keys: stellarFixture.keys,
        });
        assert.equal(matched.length, 1);
        assert.equal(matched[0].stealthAddress, stellarFixture.generated.stealthAddress);
      });
    } finally {
      scope.stop();
    }
  });

  await runCheck('cancellation', async () => {
    // 1) Caller signal abort
    const seenCaller = [];
    const scope1 = effectScope();
    const scanner1 = scope1.run(() => companionMod.useScanner('stellar'));
    try {
      await withMockFetch(
        makeSorobanFetchHandler('hang', stellarFixture.sorobanEvent, seenCaller),
        async () => {
          const controller = new AbortController();
          const pending = scanner1
            .fetchAnnouncements({ chain: 'stellar', url: SOROBAN_URL, signal: controller.signal })
            .catch((err) => err);
          await flushMicrotasks();
          controller.abort();
          const outcome = await pending;
          assert.ok(coreRoot.isAbortError(outcome), `expected AbortError, got ${String(outcome)}`);
          assert.equal(seenCaller.length, 1);
          assert.equal(seenCaller[0].aborted, true);
          assert.deepEqual(scanner1.announcements.value, []);
          assert.equal(scanner1.scanning.value, false);
          assert.equal(scanner1.error.value, null);
        },
      );
    } finally {
      scope1.stop();
    }

    // 2) Effect scope disposal aborts in-flight scan
    const seenDispose = [];
    const scope2 = effectScope();
    const scanner2 = scope2.run(() => companionMod.useScanner('stellar'));
    await withMockFetch(
      makeSorobanFetchHandler('hang', stellarFixture.sorobanEvent, seenDispose),
      async () => {
        const pending = scanner2
          .fetchAnnouncements({ chain: 'stellar', url: SOROBAN_URL })
          .catch((err) => err);
        await flushMicrotasks();
        assert.equal(seenDispose.length, 1);
        scope2.stop();
        assert.equal(seenDispose[0].aborted, true);
        const outcome = await pending;
        assert.ok(coreRoot.isAbortError(outcome), 'scope disposal must abort in-flight scan');
      },
    );
  });

  await runCheck('activity-identity', async () => {
    const activity = companionMod.useActivity();
    const announcement = {
      schemeId: 1,
      stealthAddress: stellarFixture.generated.stealthAddress,
      caller: stellarFixture.caller,
      ephemeralPubKey: Buffer.from(stellarFixture.generated.ephemeralPubKey).toString('hex'),
      metadata: Buffer.from([stellarFixture.generated.viewTag]).toString('hex'),
    };
    const first = await activity.scanAnnouncements([
      { chain: 'stellar', announcements: [announcement], keys: stellarFixture.keys },
    ]);
    const second = await activity.scanAnnouncements([
      { chain: 'stellar', announcements: [announcement], keys: stellarFixture.keys },
    ]);
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    assert.equal(first[0].stealthAddress, stellarFixture.generated.stealthAddress);
    assert.notEqual(
      first[0].id,
      second[0].id,
      'back-to-back activity events must have distinct IDs',
    );
    assert.equal(activity.totalMatched.value, 2);

    const wraith = companionMod.useWraith({ apiKey: 'wraith_test', baseUrl: AGENT_URL });
    await wraith.getAgent('agent-vue-7');
    assert.equal(wraith.agentInfo.value?.id, 'agent-vue-7');
  });

  await runCheck('chain-discrimination', async () => {
    const scanner = companionMod.useScanner('stellar');
    scanner.setChain('evm');
    assert.equal(scanner.chain.value, 'evm');
    scanner.setChain('solana');
    assert.equal(scanner.chain.value, 'solana');
    assert.throws(() => scanner.setChain('invalid'), TypeError);
    assert.throws(
      () =>
        scanner.scanAnnouncements({
          chain: 'evm',
          announcements: [],
          keys: stellarFixture.keys,
        }),
      TypeError,
    );

    const meta = companionMod.useStealthMetaAddress();
    const encoded = meta.encode(
      stellarFixture.keys.spendingPubKey,
      stellarFixture.keys.viewingPubKey,
      'stellar',
    );
    assert.equal(meta.detectChain(encoded), 'stellar');
    assert.throws(() => meta.detectChain('st:unknown:abc'), /Unknown meta address prefix/);
  });

  await runCheck('error-propagation', async () => {
    const scanner = companionMod.useScanner('stellar');
    await withMockFetch(makeSorobanFetchHandler('error', stellarFixture.sorobanEvent), async () => {
      const err = await scanner
        .fetchAnnouncements({ chain: 'stellar', url: SOROBAN_URL, retry: { maxRetries: 0 } })
        .catch((e) => e);
      assert.ok(err instanceof Error);
      assert.equal(typeof scanner.error.value, 'string');
      assert.ok(scanner.error.value.length > 0);
      assert.equal(scanner.scanning.value, false);
    });

    const wraith = companionMod.useWraith({ apiKey: 'wraith_test', baseUrl: AGENT_URL });
    await withMockFetch(makeAgentFetchHandler('http-error'), async () => {
      const err = await wraith.listAgents().catch((e) => e);
      assert.ok(err instanceof coreRoot.RPCRequestError);
      assert.equal(typeof wraith.error.value, 'string');
      assert.equal(wraith.loading.value, false);
    });
  });
}

async function runSvelteSuite() {
  const { get } = await import('svelte/store');

  await runCheck('scanner-creation', async () => {
    const scanner = companionMod.useStellarAnnouncementScan();
    assert.deepEqual(get(scanner.announcements), []);
    assert.equal(get(scanner.scanning), false);
    assert.equal(get(scanner.error), null);

    await withMockFetch(makeSorobanFetchHandler('ok', stellarFixture.sorobanEvent), async () => {
      const list = await scanner.scan({ sorobanUrl: SOROBAN_URL });
      assert.equal(list.length, 1);
      assert.equal(list[0].stealthAddress, stellarFixture.generated.stealthAddress);
      assert.equal(get(scanner.announcements).length, 1);
      assert.equal(get(scanner.scanning), false);
      assert.equal(get(scanner.error), null);
    });
    scanner.dispose();
  });

  await runCheck('cancellation', async () => {
    // 1) Caller signal abort
    const seenCaller = [];
    const scanner1 = companionMod.useStellarAnnouncementScan();
    await withMockFetch(
      makeSorobanFetchHandler('hang', stellarFixture.sorobanEvent, seenCaller),
      async () => {
        const controller = new AbortController();
        const pending = scanner1
          .scan({ sorobanUrl: SOROBAN_URL, signal: controller.signal })
          .catch((err) => err);
        await flushMicrotasks();
        controller.abort();
        const outcome = await pending;
        assert.ok(coreRoot.isAbortError(outcome), `expected AbortError, got ${String(outcome)}`);
        assert.equal(seenCaller.length, 1);
        assert.equal(seenCaller[0].aborted, true);
        assert.deepEqual(get(scanner1.announcements), []);
        assert.equal(get(scanner1.scanning), false);
        assert.equal(get(scanner1.error), null);
      },
    );
    scanner1.dispose();

    // 2) Lifecycle signal / dispose aborts in-flight scan
    const seenDispose = [];
    const lifecycle = new AbortController();
    const scanner2 = companionMod.useStellarAnnouncementScan({ signal: lifecycle.signal });
    await withMockFetch(
      makeSorobanFetchHandler('hang', stellarFixture.sorobanEvent, seenDispose),
      async () => {
        const pending = scanner2.scan({ sorobanUrl: SOROBAN_URL }).catch((err) => err);
        await flushMicrotasks();
        assert.equal(seenDispose.length, 1);
        lifecycle.abort();
        assert.equal(seenDispose[0].aborted, true);
        const outcome = await pending;
        assert.ok(coreRoot.isAbortError(outcome), 'lifecycle abort must cancel in-flight scan');
      },
    );
  });

  await runCheck('activity-identity', async () => {
    const wraith = companionMod.useWraith({ apiKey: 'wraith_test', baseUrl: AGENT_URL });
    await wraith.getAgent('agent-svelte-9');
    assert.equal(get(wraith.agentInfo)?.id, 'agent-svelte-9');

    const keysStore = companionMod.useStellarStealthKeys();
    const sig = new Uint8Array(64).fill(0x2a);
    const derived = keysStore.generate(sig);
    assert.deepEqual(derived.spendingPubKey, stellarFixture.keys.spendingPubKey);
    assert.deepEqual(get(keysStore.keys)?.viewingPubKey, stellarFixture.keys.viewingPubKey);
  });

  await runCheck('chain-discrimination', async () => {
    const meta = companionMod.useStealthMetaAddress();
    const encoded = meta.encode(
      stellarFixture.keys.spendingPubKey,
      stellarFixture.keys.viewingPubKey,
      'stellar',
    );
    assert.equal(meta.detectChain(encoded), 'stellar');
    assert.equal(get(meta.chain), 'stellar');
    assert.throws(() => meta.detectChain('st:unknown:abc'), /Unknown meta address prefix/);

    const wraith = companionMod.useWraith();
    assert.equal(wraith.Chain.Stellar, 'stellar');
    assert.equal(wraith.Chain.Ethereum, 'ethereum');
    assert.notEqual(wraith.Chain.Stellar, wraith.Chain.Solana);
  });

  await runCheck('error-propagation', async () => {
    const scanner = companionMod.useStellarAnnouncementScan();
    await withMockFetch(makeSorobanFetchHandler('error', stellarFixture.sorobanEvent), async () => {
      const err = await scanner
        .scan({ sorobanUrl: SOROBAN_URL, retry: { maxRetries: 0 } })
        .catch((e) => e);
      assert.ok(err instanceof Error);
      assert.ok(get(scanner.error) instanceof Error);
      assert.equal(get(scanner.scanning), false);
    });
    scanner.dispose();

    const wraith = companionMod.useWraith({ apiKey: 'wraith_test', baseUrl: AGENT_URL });
    await withMockFetch(makeAgentFetchHandler('http-error'), async () => {
      const err = await wraith.listAgents().catch((e) => e);
      assert.ok(err instanceof coreRoot.RPCRequestError);
      assert.equal(typeof get(wraith.error), 'string');
      assert.equal(get(wraith.loading), false);
    });
  });
}

async function runSolidSuite() {
  const { createRoot } = await import('solid-js');

  await runCheck('scanner-creation', async () => {
    let scanner;
    const disposeRoot = createRoot((dispose) => {
      scanner = companionMod.createScanner();
      return dispose;
    });
    try {
      assert.deepEqual(scanner.announcements(), []);
      assert.deepEqual(scanner.matched(), []);
      assert.equal(scanner.scanning(), false);
      assert.equal(scanner.error(), null);

      await withMockFetch(makeSorobanFetchHandler('ok', stellarFixture.sorobanEvent), async () => {
        const list = await scanner.scan('stellar', { sorobanUrl: SOROBAN_URL });
        assert.equal(list.length, 1);
        assert.equal(list[0].stealthAddress, stellarFixture.generated.stealthAddress);
        assert.equal(scanner.announcements().length, 1);
        assert.equal(scanner.scanning(), false);
        assert.equal(scanner.error(), null);

        const matched = scanner.match(
          list,
          stellarFixture.keys.viewingKey,
          stellarFixture.keys.spendingPubKey,
          stellarFixture.keys.spendingScalar,
        );
        assert.equal(matched.length, 1);
        assert.equal(matched[0].stealthAddress, stellarFixture.generated.stealthAddress);
      });
    } finally {
      disposeRoot();
    }
  });

  await runCheck('cancellation', async () => {
    // 1) Caller signal abort
    const seenCaller = [];
    let scanner1;
    const dispose1 = createRoot((dispose) => {
      scanner1 = companionMod.createScanner();
      return dispose;
    });
    try {
      await withMockFetch(
        makeSorobanFetchHandler('hang', stellarFixture.sorobanEvent, seenCaller),
        async () => {
          const controller = new AbortController();
          const pending = scanner1
            .scan('stellar', { sorobanUrl: SOROBAN_URL, signal: controller.signal })
            .catch((err) => err);
          await flushMicrotasks();
          controller.abort();
          const outcome = await pending;
          assert.ok(coreRoot.isAbortError(outcome), `expected AbortError, got ${String(outcome)}`);
          assert.equal(seenCaller.length, 1);
          assert.equal(seenCaller[0].aborted, true);
          assert.deepEqual(scanner1.announcements(), []);
          assert.equal(scanner1.scanning(), false);
          assert.equal(scanner1.error(), null);
        },
      );
    } finally {
      dispose1();
    }

    // 2) Owning root disposal aborts in-flight scan
    const seenDispose = [];
    let scanner2;
    const dispose2 = createRoot((dispose) => {
      scanner2 = companionMod.createScanner();
      return dispose;
    });
    await withMockFetch(
      makeSorobanFetchHandler('hang', stellarFixture.sorobanEvent, seenDispose),
      async () => {
        const pending = scanner2.scan('stellar', { sorobanUrl: SOROBAN_URL }).catch((err) => err);
        await flushMicrotasks();
        assert.equal(seenDispose.length, 1);
        dispose2();
        assert.equal(seenDispose[0].aborted, true);
        const outcome = await pending;
        assert.ok(coreRoot.isAbortError(outcome), 'root disposal must abort in-flight scan');
      },
    );
  });

  await runCheck('activity-identity', async () => {
    const activity = companionMod.createActivity({ apiKey: 'wraith_test', baseUrl: AGENT_URL });
    await activity.getAgent('agent-solid-11');
    assert.equal(activity.agentInfo()?.id, 'agent-solid-11');

    const keys = companionMod.createStealthKeys();
    const sig = new Uint8Array(64).fill(0x2a);
    const derived = keys.deriveKeys(sig);
    assert.deepEqual(derived.spendingPubKey, stellarFixture.keys.spendingPubKey);
    assert.deepEqual(keys.keys()?.viewingPubKey, stellarFixture.keys.viewingPubKey);
  });

  await runCheck('chain-discrimination', async () => {
    const meta = companionMod.createMetaAddress();
    const encoded = meta.encode(
      stellarFixture.keys.spendingPubKey,
      stellarFixture.keys.viewingPubKey,
      'stellar',
    );
    assert.equal(meta.detectChain(encoded), 'stellar');
    assert.equal(meta.chain(), 'stellar');
    assert.throws(() => meta.detectChain('st:unknown:abc'), /Unknown meta address prefix/);

    const activity = companionMod.createActivity();
    assert.equal(activity.Chain.Stellar, 'stellar');
    assert.equal(activity.Chain.Ethereum, 'ethereum');
    assert.notEqual(activity.Chain.Stellar, activity.Chain.Solana);
  });

  await runCheck('error-propagation', async () => {
    let scanner;
    const disposeRoot = createRoot((dispose) => {
      scanner = companionMod.createScanner();
      return dispose;
    });
    try {
      await withMockFetch(
        makeSorobanFetchHandler('error', stellarFixture.sorobanEvent),
        async () => {
          const err = await scanner
            .scan('stellar', { sorobanUrl: SOROBAN_URL, retry: { maxRetries: 0 } })
            .catch((e) => e);
          assert.ok(err instanceof Error);
          assert.ok(scanner.error() instanceof Error);
          assert.equal(scanner.scanning(), false);
        },
      );
    } finally {
      disposeRoot();
    }

    const activity = companionMod.createActivity({ apiKey: 'wraith_test', baseUrl: AGENT_URL });
    await withMockFetch(makeAgentFetchHandler('http-error'), async () => {
      const err = await activity.listAgents().catch((e) => e);
      assert.ok(err instanceof coreRoot.RPCRequestError);
      assert.equal(typeof activity.error(), 'string');
      assert.equal(activity.loading(), false);
    });
  });
}

const SUITES = {
  agent: runAgentSuite,
  react: runReactSuite,
  vue: runVueSuite,
  svelte: runSvelteSuite,
  solid: runSolidSuite,
};

if (!SUITES[companionId]) {
  throw new Error(`Unknown companion id: ${companionId}`);
}

await SUITES[companionId]();
console.log(`${RESULT_PREFIX}${JSON.stringify({ id: companionId, results })}`);
process.exit(0);
