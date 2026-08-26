/**
 * Bare-runtime test suite — runs under the ACTUAL Bare runtime (not Node).
 *
 * Run with:  npm run test:bare   (→ adds ./node_modules/bare/bin, then brittle-bare)
 *
 * Unlike test/unit/bare-relay-surface.test.js — which runs under Node and so
 * exercises the `default` condition of the imports map (Node built-ins) — this
 * suite is executed by `bare`, so the `bare` condition resolves to the REAL
 * bare-events / bare-fs / bare-http1 / bare-path / bare-crypto implementations.
 *
 * It is the verification gate for any storage-stack upgrade (corestore 7 /
 * hypercore 11): nothing else in CI actually loads the Bare module graph at
 * runtime. If the Bare relay can construct and resolve policy here, the wire
 * surface is sound under Bare.
 */

import test from 'brittle'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import { isBare, runtime } from 'which-runtime'

test('bare: suite is genuinely executing under the Bare runtime', (t) => {
  t.ok(isBare, 'which-runtime reports isBare === true (not the Node fallback)')
  t.is(runtime, 'bare', 'runtime string is "bare"')
})

test('bare: BareRelay imports via the bare condition of the imports map', async (t) => {
  const { BareRelay } = await import('p2p-hiverelay/core/relay-node/bare-relay.js')
  t.ok(BareRelay, 'BareRelay class is exported under Bare')
  t.is(typeof BareRelay, 'function', 'is a constructor')
})

test('bare: BareRelay constructs with real bare-* modules loaded', async (t) => {
  const { BareRelay } = await import('p2p-hiverelay/core/relay-node/bare-relay.js')
  const relay = new BareRelay({ storage: '/tmp/bare-rt-smoke-' + Date.now() })
  t.ok(relay, 'instance constructed under Bare')
  t.is(relay.running, false, 'not running before start()')
  t.is(typeof relay.start, 'function', 'has start()')
  t.is(typeof relay.stop, 'function', 'has stop()')
  t.is(relay.config.acceptMode, 'open', 'Bare default accept mode is open')
  t.is(relay.config.enableSeeding, true, 'seeding enabled by default')
  t.is(relay.config.catalogSync, true, 'catalog sync enabled by default')
})

test('bare: capability doc detects the Bare runtime via which-runtime', async (t) => {
  const { buildCapabilityDoc } = await import('p2p-hiverelay/core/capability-doc.js')
  const doc = buildCapabilityDoc({})
  t.is(doc.runtime, 'bare', 'capability doc reports runtime:"bare" when executed under Bare')
  t.is(doc.schemaVersion, 1, 'capability schema version present')
})

test('bare: accept-mode resolver is deterministic under Bare', async (t) => {
  const { BareRelay } = await import('p2p-hiverelay/core/relay-node/bare-relay.js')
  const relay = new BareRelay({ storage: '/tmp/bare-rt-mode-' + Date.now() })
  const cases = [
    { acceptMode: 'open', expect: 'open' },
    { acceptMode: 'review', expect: 'review' },
    { acceptMode: 'allowlist', expect: 'allowlist' },
    { acceptMode: 'closed', expect: 'closed' }
  ]
  for (const { acceptMode, expect } of cases) {
    relay.config.acceptMode = acceptMode
    t.is(relay._resolveAcceptMode(), expect, `acceptMode ${acceptMode} resolves to ${expect}`)
  }
})

test('bare: relay absence client verifier and restart-safe authority share the Node wire schema', async (t) => {
  const {
    createLivenessLease,
    createSignedAbsenceConfig,
    createSignedRelayCatalogue,
    verifyLivenessLease
  } = await import('p2p-hiverelay-client/relay-absence.js')
  const {
    RelayAbsenceAuthority,
    createMemoryRelayAbsencePersistence
  } = await import('p2p-hiverelay/core/relay-absence-authority.js')
  const table = bareKeyPair(80)
  const player = bareKeyPair(81)
  const relays = [bareKeyPair(82), bareKeyPair(83), bareKeyPair(84)]
  const now = Date.now()
  const catalogue = createSignedRelayCatalogue({
    catalogueSeq: 0,
    relays: relays.map((relay, index) => ({
      relayId: bareKeyHex(relay),
      operatorId: 'bare-operator-' + index,
      failureDomainId: 'bare-domain-' + index
    })),
    issuedAt: now,
    expiresAt: now + 120_000,
    nonce: '81'.repeat(32)
  }, table, { now })
  const config = createSignedAbsenceConfig({
    relayIds: relays.map(bareKeyHex),
    issuedAt: now,
    expiresAt: now + 120_000,
    nonce: '82'.repeat(32)
  }, table, catalogue, { now })
  const persistence = createMemoryRelayAbsencePersistence()
  const authority = new RelayAbsenceAuthority({ keyPair: relays[0], persistence, now: () => now })
  await authority.start()
  t.ok((await authority.configure({ config, catalogue })).ok, 'signed table configuration verifies under Bare')
  const lease = createLivenessLease({
    tableKey: config.tableKey,
    handId: 1,
    membershipEpoch: 1,
    playerId: bareKeyHex(player),
    sessionId: '83'.repeat(32),
    leaseSeq: 0,
    relayRosterSeq: config.relayRosterSeq,
    activeRelayRosterHash: config.activeRelayRosterHash,
    relayEpoch: config.relayEpoch,
    relayId: bareKeyHex(relays[0]),
    relayBootEpoch: authority.bootEpoch,
    graceMs: config.graceMs,
    issuedAt: now,
    expiresAt: now + 10_000,
    nonce: '84'.repeat(32)
  }, player, { now })
  t.ok(verifyLivenessLease(lease, { now }).ok, 'client verifier accepts the exact signed lease under Bare')
  t.ok((await authority.acceptLease({ lease })).ok, 'relay authority persists the same lease under Bare')
  await authority.stop()
})

function bareKeyPair (byte) {
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, b4a.alloc(sodium.crypto_sign_SEEDBYTES, byte))
  return { publicKey, secretKey }
}

function bareKeyHex (keyPair) {
  return b4a.toString(keyPair.publicKey, 'hex')
}
