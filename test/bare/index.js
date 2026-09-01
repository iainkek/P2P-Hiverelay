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
  t.is(typeof relay.getRelayAbsenceHealth, 'function', 'has runtime-owned relay absence health probe')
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

test('bare: relay absence health probe requires running, live, flushed server discovery', async (t) => {
  const { BareRelay } = await import('p2p-hiverelay/core/relay-node/bare-relay.js')
  const relay = new BareRelay({ storage: '/tmp/bare-rt-health-' + Date.now() })
  t.absent((await relay.getRelayAbsenceHealth()).healthy, 'not running is negative')
  relay.running = true
  relay.swarm = { destroyed: false, flush: async () => {} }
  relay._discovery = { destroyed: false }
  relay._relayDiscoveryFlushed = true
  t.ok((await relay.getRelayAbsenceHealth()).healthy, 'live flushed server announce is positive')
  relay._relayDiscoveryFlushed = false
  relay.swarm.flush = async () => { throw new Error('flush failed') }
  t.absent((await relay.getRelayAbsenceHealth()).healthy, 'failed discovery flush is negative')
  relay._relayDiscoveryFlushed = true
  relay.swarm.destroyed = true
  t.absent((await relay.getRelayAbsenceHealth()).healthy, 'destroyed swarm is negative')
  relay._relayAbsenceStopping = true
  relay.swarm.destroyed = false
  t.absent((await relay.getRelayAbsenceHealth()).healthy, 'stopping is negative')
})

test('bare: connection path gives ServiceProtocol only the normalized remote hex identity', async (t) => {
  const { BareRelay } = await import('p2p-hiverelay/core/relay-node/bare-relay.js')
  const relay = new BareRelay({ storage: '/tmp/bare-remote-id-' + Date.now() })
  const remote = bareKeyPair(79).publicKey
  const info = { publicKey: remote, client: true }
  const calls = {}
  const conn = { on () {} }
  relay.store = { replicate () {} }
  relay._seedProtocol = { attach: (_conn, value) => { calls.seed = value } }
  relay._serviceProtocol = { attach: (_conn, value) => { calls.service = value } }
  relay._onConnection(conn, info)
  t.is(calls.service, b4a.toString(remote, 'hex'), 'service channel key is stable lowercase hex')
  t.is(calls.seed, info, 'protocols whose API expects Hyperswarm metadata keep the info object')
})

test('bare: relay absence client verifier and restart-safe authority share the Node wire schema', async (t) => {
  const {
    RELAY_ABSENCE_VERSION_MANIFEST,
    artifactFingerprint,
    createLivenessLease,
    createSignedAbsenceConfig,
    createSignedRelayCatalogue,
    verifyLivenessLease
  } = await import('p2p-hiverelay-client/relay-absence.js')
  t.is(RELAY_ABSENCE_VERSION_MANIFEST.artifactVersion, '2.0.0', 'Bare public client sees the exact-policy protocol manifest')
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
      failureDomainId: 'bare-domain-' + index,
      rotationPriority: 100 - index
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
  const authority = new RelayAbsenceAuthority({
    keyPair: relays[0],
    persistence,
    now: () => now,
    tableMember: (_tableKey, playerId) => playerId === bareKeyHex(player)
  })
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
    configFingerprint: artifactFingerprint(config),
    relayId: bareKeyHex(relays[0]),
    relayBootEpoch: authority.bootEpoch,
    graceMs: config.graceMs,
    issuedAt: now,
    expiresAt: now + 10_000,
    nonce: '84'.repeat(32)
  }, player, { now, config })
  t.ok(verifyLivenessLease(lease, { now }).ok, 'client verifier accepts the exact signed lease under Bare')
  t.ok((await authority.acceptLease({ lease })).ok, 'relay authority persists the same lease under Bare')
  await authority.stop()
})

test('bare: relay absence filesystem persistence syncs generations and invalidates self-health on restart', async (t) => {
  const fs = await import('bare-fs/promises')
  const os = await import('bare-os')
  const path = await import('bare-path')
  const {
    createSignedAbsenceConfig,
    createSignedRelayCatalogue
  } = await import('p2p-hiverelay-client/relay-absence.js')
  const { RelayAbsenceAuthority } = await import('p2p-hiverelay/core/relay-absence-authority.js')
  const table = bareKeyPair(90)
  const relays = [bareKeyPair(91), bareKeyPair(92), bareKeyPair(93), bareKeyPair(94)]
  const now = Date.now()
  const root = path.join(os.cwd(), `.relay-absence-bare-${now}-${Math.floor(Math.random() * 1e9)}`)
  const persistencePath = path.join(root, 'state.json')
  await fs.mkdir(root, { recursive: true })
  try {
    const catalogue = createSignedRelayCatalogue({
      catalogueSeq: 0,
      relays: relays.map((relay, index) => ({
        relayId: bareKeyHex(relay),
        operatorId: 'bare-fs-operator-' + index,
        failureDomainId: 'bare-fs-domain-' + index,
        rotationPriority: 100 - index
      })),
      issuedAt: now,
      expiresAt: now + 120_000,
      nonce: '91'.repeat(32)
    }, table, { now })
    const config = createSignedAbsenceConfig({
      relayIds: relays.slice(0, 3).map(bareKeyHex),
      issuedAt: now,
      expiresAt: now + 120_000,
      nonce: '92'.repeat(32)
    }, table, catalogue, { now })
    const first = new RelayAbsenceAuthority({
      keyPair: relays[0],
      persistencePath,
      now: () => now,
      healthProbe: () => ({ healthy: true, discoveryCapable: true })
    })
    await first.start()
    await first.configure({ config, catalogue })
    await first.createHealth({ tableKey: config.tableKey })
    const firstBoot = first.bootEpoch
    const firstGeneration = first.generation
    await first.stop()
    const persisted = JSON.parse(await fs.readFile(persistencePath, 'utf8'))
    t.ok(persisted.generation > firstGeneration, 'synced state records a monotonic generation')

    const second = new RelayAbsenceAuthority({ keyPair: relays[0], persistencePath, now: () => now + 1 })
    await second.start()
    t.is(second.bootEpoch, firstBoot + 1, 'filesystem restart increments the Bare boot epoch')
    t.is((await second.getCurrentHealth({ tableKey: config.tableKey })).reason, 'current-health-unavailable', 'boot increment invalidates persisted self-health')
    await second.stop()
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('bare: selected-service startup errors fail closed and clean partial lifecycle state', async (t) => {
  const fs = await import('bare-fs/promises')
  const os = await import('bare-os')
  const path = await import('bare-path')
  const { BareRelay } = await import('p2p-hiverelay/core/relay-node/bare-relay.js')
  const { ServiceRegistry } = await import('p2p-hiverelay/core/services/registry.js')
  const root = path.join(os.cwd(), `.relay-absence-bare-start-failure-${Date.now()}-${Math.floor(Math.random() * 1e9)}`)
  const originalStartAll = ServiceRegistry.prototype.startAll
  let relay = null
  try {
    ServiceRegistry.prototype.startAll = async function (context) {
      const result = await originalStartAll.call(this, context)
      return { ...result, failed: result.failed.concat({ name: 'injected-selected-service', error: 'injected failure' }) }
    }
    relay = new BareRelay({
      storage: path.join(root, 'relay'),
      services: ['poker'],
      enableHttp: false,
      enableRelay: false,
      enableSeeding: false,
      catalogSync: false,
      federation: { enabled: false }
    })
    await t.exception(relay.start(), /SERVICE_START_FAILED: injected-selected-service/, 'selected-service failure aborts Bare relay startup')
    t.is(relay.running, false, 'failed startup never advertises a running relay')
    t.is(relay.serviceRegistry, null, 'registry-owned providers are stopped and cleared')
    t.is(relay._serviceProtocol, null, 'dispatch protocol is never left reachable')
    t.is(relay.swarm, null, 'partially started swarm is destroyed')
    t.is(relay.store, null, 'partially started store is closed')
  } finally {
    ServiceRegistry.prototype.startAll = originalStartAll
    if (relay) await relay.stop()
    t.ok(
      await removeBareTestRoot(fs, path, root, '.relay-absence-bare-start-failure-'),
      'verified startup-failure store is removed without residue'
    )
  }
})

test('bare: a post-service startup failure fully rolls back and the same relay restarts', async (t) => {
  const fs = await import('bare-fs/promises')
  const os = await import('bare-os')
  const path = await import('bare-path')
  const { BareRelay } = await import('p2p-hiverelay/core/relay-node/bare-relay.js')
  const root = path.join(os.cwd(), `.relay-absence-bare-late-failure-${Date.now()}-${Math.floor(Math.random() * 1e9)}`)
  const relay = new BareRelay({
    storage: path.join(root, 'relay'),
    services: ['poker'],
    enableHttp: false,
    enableRelay: true,
    enableSeeding: false,
    catalogSync: false,
    privacy: { rotateDiscoveryTopic: 'additive' },
    federation: { enabled: false }
  })
  const originalJoin = relay._joinEpochDiscoveryTopics
  let captured = null
  try {
    relay._joinEpochDiscoveryTopics = function () {
      const entry = this.serviceRegistry.services.get('poker')
      captured = {
        registry: this.serviceRegistry,
        poker: entry.provider,
        authority: entry.provider.absenceAuthority,
        swarm: this.swarm
      }
      throw new Error('injected post-service discovery failure')
    }
    await t.exception(relay.start(), /injected post-service discovery failure/, 'late startup failure rejects start')
    t.ok(captured?.authority?.started === false, 'Poker absence authority is stopped')
    t.is(captured.authority._context, null, 'absence authority releases its runtime context')
    t.is(captured.poker._reaper, null, 'Poker reaper is cleared')
    t.is(captured.poker.absenceAuthority, null, 'Poker releases its authority reference')
    t.is(captured.poker.node, null, 'Poker releases its node reference')
    t.is(captured.registry.services.size, 0, 'registry clears every provider')
    t.is(relay.serviceRegistry, null, 'relay releases the registry')
    t.is(relay._serviceProtocol, null, 'relay releases service dispatch')
    t.is(relay._seedProtocol, null, 'seed protocol timer and channels are destroyed')
    t.is(relay._circuitRelay, null, 'circuit protocol is destroyed')
    t.is(relay._proofOfRelay, null, 'proof protocol is destroyed')
    t.is(relay._discovery, null, 'static discovery is destroyed')
    t.is(relay._epochDiscoveryTopics.size, 0, 'epoch discovery is empty')
    t.is(relay._epochDiscoveryTimer, null, 'epoch discovery timer is cleared')
    t.is(relay.relay, null, 'relay server is stopped and released')
    t.is(relay.seeder, null, 'seeder is stopped and released')
    t.is(relay.swarm, null, 'swarm is destroyed and released')
    t.ok(captured.swarm.destroyed, 'the allocated swarm is actually destroyed')
    t.is(relay.swarmFirewall, null, 'firewall is destroyed and released')
    t.is(relay.appRegistry, null, 'app registry is saved and released')
    t.is(relay.appLifecycle, null, 'app lifecycle releases the failed node')
    t.is(relay.store, null, 'corestore is closed and released')
    t.is(relay.running, false, 'failed relay is not running')
    t.is(relay.startedAt, null, 'failed relay has no start timestamp')

    relay._joinEpochDiscoveryTopics = originalJoin
    await relay.start()
    t.ok(relay.running, 'the same instance successfully restarts after rollback')
    t.ok(relay.serviceRegistry.services.get('poker'), 'Poker is freshly registered after restart')
    await relay.stop()
    t.is(relay.running, false, 'successful restart also stops cleanly')
  } finally {
    relay._joinEpochDiscoveryTopics = originalJoin
    await relay.stop().catch(() => {})
    t.ok(
      await removeBareTestRoot(fs, path, root, '.relay-absence-bare-late-failure-'),
      'verified late-failure store is removed without residue'
    )
  }
})

test('bare: selected Poker runs through production registry/RPC and default persistence across restart', async (t) => {
  const fs = await import('bare-fs/promises')
  const os = await import('bare-os')
  const path = await import('bare-path')
  const { BareRelay } = await import('p2p-hiverelay/core/relay-node/bare-relay.js')
  const {
    artifactFingerprint,
    createAbsenceAttestation,
    createAbsenceCertificate,
    createAbsenceRequest,
    createLivenessLease,
    createRelayHealth,
    createSignedAbsenceConfig,
    createSignedRelayCatalogue,
    relayRosterTuple
  } = await import('p2p-hiverelay-client/relay-absence.js')
  const { RELAY_ABSENCE_STATE_FILE } = await import('p2p-hiverelay/core/relay-absence-authority.js')
  const root = path.join(os.cwd(), `.relay-absence-bare-production-${Date.now()}-${Math.floor(Math.random() * 1e9)}`)
  const storage = path.join(root, 'relay')
  const relayOpts = {
    storage,
    services: ['poker'],
    enableHttp: false,
    enableRelay: false,
    enableSeeding: false,
    catalogSync: false,
    federation: { enabled: false }
  }
  const table = bareKeyPair(150)
  const player = bareKeyPair(151)
  const peerA = bareKeyPair(152)
  const peerB = bareKeyPair(153)
  const standby = bareKeyPair(154)
  const playerId = bareKeyHex(player)
  const sessionId = 'a5'.repeat(32)
  let relay = null
  try {
    relay = new BareRelay(relayOpts)
    await relay.start()
    let poker = relay.serviceRegistry.services.get('poker')
    t.ok(poker, 'operator-selected Poker is registered on the production Bare path')
    t.is(poker.status, 'running', 'registry marks Poker running before dispatch')
    t.is(poker.context.node, relay, 'registry context contains the Bare node')
    t.is(poker.context.store, relay.store, 'registry context contains the production Corestore')
    t.is(poker.context.config, relay.config, 'registry context contains configured storage and policy')

    let rpcId = 1
    const rpc = (method, params, remote = playerId) => barePokerRpc(relay, remote, rpcId++, method, params)
    const created = await rpc('createTable', {
      tableKey: bareKeyHex(table),
      writers: [playerId],
      options: { mode: 'practice' }
    })
    t.is(created.tableKey, bareKeyHex(table), 'Poker createTable dispatches over ServiceProtocol')

    const now = Date.now()
    const relayKeyPair = relay.keyPair
    const rosterKeys = [relayKeyPair, peerA, peerB]
    const catalogue = createSignedRelayCatalogue({
      catalogueSeq: 0,
      relays: [...rosterKeys, standby].map((keyPair, index) => ({
        relayId: bareKeyHex(keyPair),
        operatorId: `bare-production-operator-${index}`,
        failureDomainId: `bare-production-domain-${index}`,
        rotationPriority: 100 - index
      })),
      issuedAt: now,
      expiresAt: now + 5 * 60_000,
      nonce: 'a6'.repeat(32)
    }, table, { now })
    const config = createSignedAbsenceConfig({
      relayIds: rosterKeys.map(bareKeyHex),
      issuedAt: now,
      expiresAt: now + 5 * 60_000,
      nonce: 'a7'.repeat(32)
    }, table, catalogue, { now })
    const roster = relayRosterTuple(config)
    t.ok((await rpc('configureRelayAbsence', { config, catalogue })).ok, 'configuration dispatch persists through the selected service')
    const statePath = path.join(storage, RELAY_ABSENCE_STATE_FILE)
    const firstState = JSON.parse(await fs.readFile(statePath, 'utf8'))
    t.is(firstState.relayId, bareKeyHex(relayKeyPair), 'default persistence lives under configured Bare storage')
    const firstBoot = poker.provider.absenceAuthority.bootEpoch

    const lease0 = createLivenessLease({
      ...roster,
      handId: 1,
      membershipEpoch: 1,
      sessionId,
      leaseSeq: 0,
      configFingerprint: artifactFingerprint(config),
      relayId: bareKeyHex(relayKeyPair),
      relayBootEpoch: firstBoot,
      graceMs: config.graceMs,
      issuedAt: now,
      expiresAt: now + 10_000,
      nonce: 'a8'.repeat(32)
    }, player, { now, config })
    t.is(
      (await rpc('announceLivenessLease', { lease: lease0 }, bareKeyHex(standby))).reason,
      'lease-caller-mismatch',
      'RPC transport identity, not caller params, authenticates the lease'
    )
    t.ok((await rpc('announceLivenessLease', { lease: lease0 })).ok, 'matching authenticated peer commits the lease high-water')

    const healthA = createRelayHealth({
      ...roster,
      relayBootEpoch: 1,
      issuedAt: now,
      expiresAt: now + 30_000,
      nonce: 'a9'.repeat(32)
    }, peerA, { now })
    const healthB = createRelayHealth({
      ...roster,
      relayBootEpoch: 1,
      issuedAt: now,
      expiresAt: now + 30_000,
      nonce: 'aa'.repeat(32)
    }, peerB, { now })
    t.ok((await rpc('observeRelayHealth', { health: healthA })).ok)
    t.ok((await rpc('observeRelayHealth', { health: healthB })).ok)

    const historicalIssuedAt = now - 70_000
    const historicalExpiresAt = now - 61_000
    const historicalLease = (relayKeyPair, nonce) => createLivenessLease({
      ...roster,
      handId: 2,
      membershipEpoch: 1,
      sessionId: 'ab'.repeat(32),
      leaseSeq: 0,
      configFingerprint: artifactFingerprint(config),
      relayId: bareKeyHex(relayKeyPair),
      relayBootEpoch: 1,
      graceMs: config.graceMs,
      issuedAt: historicalIssuedAt,
      expiresAt: historicalExpiresAt,
      nonce
    }, player, { now: historicalIssuedAt, config })
    const leaseA = historicalLease(peerA, 'ac'.repeat(32))
    const leaseB = historicalLease(peerB, 'ad'.repeat(32))
    const boundary = historicalExpiresAt + config.graceMs
    const request = createAbsenceRequest(leaseA, {
      now,
      issuedAt: boundary,
      expiresAt: boundary + config.certificateTtlMs,
      roster,
      certificateTtlMs: config.certificateTtlMs,
      nonce: 'ae'.repeat(32)
    })
    const attest = (lease, keyPair) => createAbsenceAttestation(request, lease, keyPair, {
      relayBootEpoch: 1,
      issuedAt: now,
      expiresAt: request.expiresAt
    }, {
      now,
      roster,
      certificateTtlMs: config.certificateTtlMs,
      allowExpired: true
    })
    const certificate = createAbsenceCertificate(request, [attest(leaseA, peerA), attest(leaseB, peerB)], {
      now,
      roster,
      catalogue,
      config,
      relayHealth: [healthA, healthB],
      certificateTtlMs: config.certificateTtlMs
    })
    t.ok((await rpc('retainAbsenceCertificate', { certificate })).ok, 'terminal replay guard commits through RPC')
    const certificateFingerprint = artifactFingerprint(certificate)

    await relay.stop()
    relay = new BareRelay(relayOpts)
    await relay.start()
    poker = relay.serviceRegistry.services.get('poker')
    t.is(poker.status, 'running', 'Poker is running after a real Bare stop/restart')
    t.is(poker.provider.absenceAuthority.bootEpoch, firstBoot + 1, 'default filesystem state advances the boot epoch')
    rpcId = 100
    await barePokerRpc(relay, playerId, rpcId++, 'createTable', {
      tableKey: bareKeyHex(table),
      writers: [playerId],
      options: { mode: 'practice' }
    })
    t.ok((await barePokerRpc(relay, playerId, rpcId++, 'configureRelayAbsence', { config, catalogue })).ok)
    t.is(
      (await barePokerRpc(relay, playerId, rpcId++, 'retainAbsenceCertificate', { certificate })).reason,
      'replay',
      'terminal replay consumption survives production restart'
    )
    const secondBoot = poker.provider.absenceAuthority.bootEpoch
    const now2 = Date.now()
    const sameSequence = createLivenessLease({
      ...roster,
      handId: 1,
      membershipEpoch: 1,
      sessionId,
      leaseSeq: 0,
      configFingerprint: artifactFingerprint(config),
      relayId: bareKeyHex(relay.keyPair),
      relayBootEpoch: secondBoot,
      graceMs: config.graceMs,
      issuedAt: now2,
      expiresAt: now2 + 10_000,
      nonce: 'af'.repeat(32)
    }, player, { now: now2, config })
    t.is(
      (await barePokerRpc(relay, playerId, rpcId++, 'announceLivenessLease', { lease: sameSequence })).reason,
      'stale-lease-sequence',
      'lease high-water survives production restart'
    )
    const nextSequence = createLivenessLease({ ...sameSequence, leaseSeq: 1, nonce: 'b0'.repeat(32), signature: undefined }, player, { now: now2, config })
    t.ok((await barePokerRpc(relay, playerId, rpcId++, 'announceLivenessLease', { lease: nextSequence })).ok, 'higher sequence resumes on the new boot')
    t.is(artifactFingerprint(certificate), certificateFingerprint, 'wire artifact remains stable across the lifecycle')
  } finally {
    if (relay) await relay.stop().catch(() => {})
    t.ok(
      await removeBareTestRoot(fs, path, root, '.relay-absence-bare-production-'),
      'verified production lifecycle store is removed without residue'
    )
  }
})

async function removeBareTestRoot (fs, path, root, expectedPrefix) {
  const resolved = path.resolve(root)
  const cwd = path.resolve('.')
  if (path.dirname(resolved) !== cwd || !path.basename(resolved).startsWith(expectedPrefix)) {
    throw new Error('refusing unsafe Bare test cleanup path: ' + resolved)
  }
  const rootInfo = await fs.lstat(resolved)
  if (!rootInfo.isDirectory() || isLink(rootInfo)) {
    throw new Error('refusing linked or non-directory Bare test root: ' + resolved)
  }
  await assertBareTreeHasNoLinks(fs, path, resolved)
  await fs.rm(resolved, { recursive: true, force: false })
  try {
    await fs.lstat(resolved)
  } catch (err) {
    if (err?.code === 'ENOENT') return true
    throw err
  }
  throw new Error('Bare test root remains after cleanup: ' + resolved)
}

async function assertBareTreeHasNoLinks (fs, path, directory) {
  for (const name of await fs.readdir(directory)) {
    const child = path.join(directory, name)
    const info = await fs.lstat(child)
    if (isLink(info)) throw new Error('refusing linked Bare test entry: ' + child)
    if (info.isDirectory()) await assertBareTreeHasNoLinks(fs, path, child)
  }
}

function isLink (info) {
  return typeof info.isSymbolicLink === 'function' && info.isSymbolicLink()
}

async function barePokerRpc (relay, remotePubkey, id, method, params) {
  const sent = []
  const protocol = relay._serviceProtocol
  protocol.channels.set(remotePubkey, {
    channel: { opened: true, close () {} },
    msgHandler: { send: message => sent.push(message) }
  })
  protocol.setPeerRole(remotePubkey, 'authenticated-user')
  try {
    await protocol._handleRequest(remotePubkey, { id, service: 'poker', method, params })
  } finally {
    protocol.channels.delete(remotePubkey)
  }
  const response = sent.find(message => message.id === id)
  if (!response) throw new Error('missing Poker RPC response')
  if (response.error) throw new Error(response.error)
  return response.result
}

function bareKeyPair (byte) {
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, b4a.alloc(sodium.crypto_sign_SEEDBYTES, byte))
  return { publicKey, secretKey }
}

function bareKeyHex (keyPair) {
  return b4a.toString(keyPair.publicKey, 'hex')
}
