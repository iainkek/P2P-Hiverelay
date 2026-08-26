import test from 'brittle'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import {
  RELAY_ABSENCE_DEFAULT_GRACE_MS,
  RELAY_ABSENCE_VERSION_MANIFEST,
  RelayAbsenceReplayGuard,
  artifactFingerprint,
  createAbsenceCertificate,
  createAbsenceRequest,
  createLivenessLease,
  createRelayHealth,
  createRotationApproval,
  createRotationCertificate,
  createRotationRequest,
  createSignedAbsenceConfig,
  createSignedRelayCatalogue,
  evaluateRelayQuorum,
  verifyAbsenceCertificate,
  verifyRotationCertificate
} from 'p2p-hiverelay-client/relay-absence.js'
import {
  RelayAbsenceAuthority,
  createMemoryRelayAbsencePersistence
} from 'p2p-hiverelay/core/relay-absence-authority.js'

const START = 1_900_000_000_000

test('relay absence: every 2-of-3 combination verifies and terminal replay fails closed', async t => {
  const f = await fixture()
  const { request, attestations, health } = await certifiedContext(f)
  const pairs = [[0, 1], [0, 2], [1, 2]]
  for (const [a, b] of pairs) {
    const certificate = createAbsenceCertificate(request, [attestations[b], attestations[a]], verifyOpts(f, health))
    t.is(certificate.kind, 'absence-certificate', `pair ${a}/${b} assembles`)
    const checked = verifyAbsenceCertificate(certificate, verifyOpts(f, health))
    t.ok(checked.ok, `pair ${a}/${b} verifies`)
  }

  const certificate = createAbsenceCertificate(request, attestations.slice(0, 2), verifyOpts(f, health))
  const replayGuard = new RelayAbsenceReplayGuard()
  const first = verifyAbsenceCertificate(certificate, { ...verifyOpts(f, health), replayGuard, consume: true })
  const replay = verifyAbsenceCertificate(certificate, { ...verifyOpts(f, health), replayGuard, consume: true })
  t.ok(first.ok, 'first terminal consumption succeeds')
  t.is(replay.reason, 'replay', 'second terminal consumption is a replay')
  const alternatePair = createAbsenceCertificate(request, [attestations[0], attestations[2]], verifyOpts(f, health))
  t.is(
    verifyAbsenceCertificate(alternatePair, { ...verifyOpts(f, health), replayGuard, consume: true }).reason,
    'replay',
    'another valid signer pair cannot replay the same semantic absence context'
  )
  t.is(RELAY_ABSENCE_VERSION_MANIFEST.reviewedBaseCommit.slice(0, 7), '53a4ceb')
  await stopAll(f)
})

test('relay absence: one signer, duplicates, mixed contexts, substitutions, expiry, and early issuance are rejected', async t => {
  const f = await fixture()
  const leases = makeLeases(f, { leaseSeq: 0 })
  for (let i = 0; i < 3; i++) t.ok((await f.authorities[i].acceptLease({ lease: leases[i] })).ok)
  const request = createAbsenceRequest(leases[0], {
    now: f.clock.now + 1,
    roster: f.roster,
    certificateTtlMs: f.config.certificateTtlMs,
    nonce: '31'.repeat(32)
  })
  const early = await f.authorities[0].issueAbsenceAttestation({ request })
  t.is(early.reason, 'early-issuance')

  f.clock.now = request.issuedAtBoundary
  const health = await refreshHealth(f)
  const attestations = []
  for (const authority of f.authorities.slice(0, 3)) {
    const issued = await authority.issueAbsenceAttestation({ request })
    t.ok(issued.ok)
    attestations.push(issued.attestation)
  }
  t.is(createAbsenceCertificate(request, [attestations[0]], verifyOpts(f, health)).reason, 'relay-quorum-unavailable')
  t.is(createAbsenceCertificate(request, [attestations[0], attestations[0]], verifyOpts(f, health)).reason, 'duplicate-relay')

  const valid = createAbsenceCertificate(request, attestations.slice(0, 2), verifyOpts(f, health))
  const unhealthy = createRelayHealth({
    ...f.roster,
    relayBootEpoch: f.authorities[0].bootEpoch,
    healthy: false,
    discoveryCapable: true,
    nonce: '33'.repeat(32)
  }, f.relays[0], { now: f.clock.now })
  const unhealthySigners = [unhealthy, ...health.slice(1)]
  t.is(
    verifyAbsenceCertificate(valid, verifyOpts(f, unhealthySigners)).reason,
    'relay-health-required',
    'an unhealthy signer is not counted as fresh relay authority'
  )
  const substitutions = [
    { tableKey: keyHex(keyPair(91)) },
    { handId: request.handId + 1 },
    { membershipEpoch: request.membershipEpoch + 1 },
    { playerId: keyHex(keyPair(92)) },
    { sessionId: 'ff'.repeat(32) },
    { relayEpoch: request.relayEpoch + 1 }
  ]
  for (const change of substitutions) {
    const tampered = clone(valid)
    Object.assign(tampered.request, change)
    t.absent(verifyAbsenceCertificate(tampered, verifyOpts(f, health)).ok, `substitution ${Object.keys(change)[0]} rejected`)
  }
  t.is(verifyAbsenceCertificate(valid, { ...verifyOpts(f, health), now: request.expiresAt + 1 }).reason, 'expired')

  const replayIssue = await f.authorities[0].issueAbsenceAttestation({ request })
  t.is(replayIssue.reason, 'request-replay', 'relay issuance nonce/context replay rejected')
  const nonceVariant = createAbsenceRequest(leases[0], {
    now: f.clock.now,
    roster: f.roster,
    certificateTtlMs: f.config.certificateTtlMs,
    nonce: '32'.repeat(32)
  })
  t.is((await f.authorities[0].issueAbsenceAttestation({ request: nonceVariant })).reason, 'absence-context-replay', 'changing only the nonce cannot mint a second absence fact')
  await stopAll(f)
})

test('relay absence: a newer lease blocks an old request and persisted restart raises boot epoch without losing high-water safety', async t => {
  const f = await fixture()
  const leases0 = makeLeases(f, { leaseSeq: 0 })
  for (let i = 0; i < 3; i++) t.ok((await f.authorities[i].acceptLease({ lease: leases0[i] })).ok)
  const oldRequest = createAbsenceRequest(leases0[0], {
    now: f.clock.now + 1,
    roster: f.roster,
    certificateTtlMs: f.config.certificateTtlMs,
    nonce: '41'.repeat(32)
  })

  f.clock.now += 20_000
  const leases1 = makeLeases(f, { leaseSeq: 1, issuedAt: f.clock.now, expiresAt: f.clock.now + 10_000, nonce: '42'.repeat(32) })
  t.ok((await f.authorities[0].acceptLease({ lease: leases1[0] })).ok)
  f.clock.now = oldRequest.issuedAtBoundary
  t.is((await f.authorities[0].issueAbsenceAttestation({ request: oldRequest })).reason, 'newer-valid-lease')

  const persisted = f.persistences[1]
  const freshOldBootLease = createLeaseFor(f, 1, {
    leaseSeq: 1,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 10_000,
    nonce: '45'.repeat(32)
  })
  t.ok((await f.authorities[1].acceptLease({ lease: freshOldBootLease })).ok)
  const oldBoot = f.authorities[1].bootEpoch
  await f.authorities[1].stop()
  const restarted = new RelayAbsenceAuthority({ keyPair: f.relays[1], persistence: persisted, now: () => f.clock.now })
  await restarted.start()
  f.authorities[1] = restarted
  t.is(restarted.bootEpoch, oldBoot + 1, 'restart advances the signed boot epoch')
  t.is((await restarted.acceptLease({ lease: freshOldBootLease })).reason, 'stale-relay-boot-epoch', 'old-boot lease is unsafe')

  const sameSeq = createLeaseFor(f, 1, {
    leaseSeq: 1,
    relayBootEpoch: restarted.bootEpoch,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 10_000,
    nonce: '43'.repeat(32)
  })
  t.is((await restarted.acceptLease({ lease: sameSeq })).reason, 'stale-lease-sequence', 'restart cannot rewind monotonic lease sequence')
  const nextSeq = createLeaseFor(f, 1, {
    leaseSeq: 2,
    relayBootEpoch: restarted.bootEpoch,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 10_000,
    nonce: '44'.repeat(32)
  })
  t.ok((await restarted.acceptLease({ lease: nextSeq })).ok, 'higher sequence on new boot is accepted')

  const corrupt = persisted.snapshot()
  corrupt.bootEpoch = 0
  const rejected = new RelayAbsenceAuthority({
    keyPair: f.relays[1],
    persistence: createMemoryRelayAbsencePersistence(corrupt),
    now: () => f.clock.now
  })
  await t.exception(rejected.start(), /state signature invalid/, 'tampered persistence does not start')
  await stopAll(f)
})

test('relay rotation: surviving 2-of-3 atomically activates an approved independent replacement and stale epoch material fails', async t => {
  const f = await fixture({ authorityCount: 4 })
  const prepared = await prepareRotation(f, '51'.repeat(32))
  const { health, removedHealth, replacementHealth, request } = prepared
  const removeRelayId = request.removeRelayId

  const staleReplacementHealth = createRelayHealth({
    ...f.roster,
    relayEpoch: f.roster.relayEpoch + 1,
    relayId: f.relayIds[3],
    relayBootEpoch: f.authorities[3].bootEpoch,
    nonce: '65'.repeat(32)
  }, f.relays[3], { now: f.clock.now })
  const staleRequest = {
    ...request,
    replacementHealthFingerprint: artifactFingerprint(staleReplacementHealth),
    nonce: '66'.repeat(32)
  }
  const staleApprovals = [0, 1].map(index => createRotationApproval(staleRequest, f.relays[index], {
    relayBootEpoch: f.authorities[index].bootEpoch
  }, {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health
  }))
  const staleCertificate = createRotationCertificate(staleRequest, removedHealth, staleReplacementHealth, staleApprovals, {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health
  })
  t.is(staleCertificate.reason, 'stale-roster-epoch', 'replacement health must bind the exact current roster tuple')
  const survivors = f.authorities.filter(authority => f.roster.relayIds.includes(authority.relayId) && authority.relayId !== removeRelayId)
  const approvals = []
  for (const authority of survivors) {
    const out = await authority.approveRotation({ request, replacementHealth })
    t.ok(out.ok)
    approvals.push(out.approval)
  }
  const certificate = createRotationCertificate(request, removedHealth, replacementHealth, approvals.reverse(), {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health
  })
  const verified = verifyRotationCertificate(certificate, {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health
  })
  t.ok(verified.ok)
  t.is(verified.roster.tableKey, f.roster.tableKey, 'table identity is unchanged')
  t.is(verified.roster.relayRosterSeq, f.roster.relayRosterSeq + 1)
  t.is(verified.roster.relayEpoch, f.roster.relayEpoch + 1)

  const staleLease = makeLeases(f, { leaseSeq: 0 })[0]
  for (const authority of f.authorities) {
    const applied = await authority.applyRotation({ certificate })
    t.ok(applied.ok, 'each relay converges on rotation')
    t.alike(applied.roster, verified.roster)
  }
  t.is((await f.authorities[0].acceptLease({ lease: staleLease })).reason, 'stale-roster-epoch')
  t.is((await f.authorities[0].applyRotation({ certificate })).idempotent, true, 'the locked successor is idempotent after activation')

  f.roster = verified.roster
  const activeAuthorities = f.authorities.filter(authority => f.roster.relayIds.includes(authority.relayId))
  const convergedHealth = []
  for (const authority of activeAuthorities) convergedHealth.push((await authority.createHealth({ tableKey: f.config.tableKey })).health)
  for (const authority of f.authorities) {
    for (const statement of convergedHealth) {
      if (statement.relayId !== authority.relayId) await authority.observeHealth({ health: statement })
    }
  }
  for (const authority of f.authorities) {
    const status = authority.rosterStatus({ tableKey: f.config.tableKey })
    t.ok(status.ok, 'rotated roster has healthy quorum')
    t.alike(status.roster, verified.roster, 'all processes converge')
  }
  await stopAll(f)
})

test('relay rotation: unapproved, same-operator, same-domain, removed-signer, and sub-quorum paths fail closed', async t => {
  const f = await fixture({ authorityCount: 4 })
  const { health, removedHealth, replacementHealth, request } = await prepareRotation(f, '61'.repeat(32))
  const removed = f.authorities.find(authority => authority.relayId === request.removeRelayId)
  t.is((await removed.approveRotation({ request })).reason, 'not-surviving-relay')

  const oneSurvivor = f.authorities.find(authority => authority.relayId !== request.removeRelayId && f.roster.relayIds.includes(authority.relayId))
  const oneApproval = (await oneSurvivor.approveRotation({ request })).approval
  const otherSurvivor = f.authorities.find(authority => authority !== oneSurvivor && authority.relayId !== request.removeRelayId && f.roster.relayIds.includes(authority.relayId))
  const removedIndex = f.relayIds.indexOf(request.removeRelayId)
  const newerRemovedHealth = createRelayHealth({
    ...f.roster,
    relayBootEpoch: f.authorities[removedIndex].bootEpoch,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 30_000,
    nonce: '69'.repeat(32)
  }, f.relays[removedIndex], { now: f.clock.now })
  t.ok((await otherSurvivor.observeHealth({ health: newerRemovedHealth })).ok)
  t.is((await otherSurvivor.approveRotation({ request })).reason, 'removed-health-not-authoritative', 'each survivor uses its own persisted latest removed-relay health')
  const underQuorum = createRotationCertificate(request, removedHealth, replacementHealth, [oneApproval], {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health
  })
  t.is(underQuorum.reason, 'relay-quorum-unavailable')

  t.exception(() => createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health,
    removeRelayId: f.relayIds[2],
    replacementRelayId: f.relayIds[3]
  }, { now: f.clock.now }), /caller-selected rotation/, 'callers cannot choose either side of a rotation')

  for (const duplicateField of ['operatorId', 'failureDomainId']) {
    const relays = f.relays.map((relay, index) => ({
      relayId: keyHex(relay),
      operatorId: duplicateField === 'operatorId' && index === 3 ? 'operator-2' : `operator-${index}`,
      failureDomainId: duplicateField === 'failureDomainId' && index === 3 ? 'domain-2' : `domain-${index}`,
      rotationPriority: 100 - index
    }))
    const catalogue = createSignedRelayCatalogue({
      catalogueSeq: 1,
      relays,
      issuedAt: f.clock.now,
      expiresAt: f.clock.now + 1_000_000,
      nonce: duplicateField === 'operatorId' ? '63'.repeat(32) : '64'.repeat(32)
    }, f.table, { now: f.clock.now })
    const config = createSignedAbsenceConfig({
      configSeq: 1,
      relayIds: f.roster.relayIds,
      issuedAt: f.clock.now,
      expiresAt: f.clock.now + 1_000_000,
      nonce: duplicateField === 'operatorId' ? '67'.repeat(32) : '68'.repeat(32)
    }, f.table, catalogue, { now: f.clock.now })
    t.exception(() => createRotationRequest({
      roster: f.roster,
      catalogue,
      config,
      relayHealth: health
    }, { now: f.clock.now }), /no deterministic approved replacement/)
  }

  const quorum = evaluateRelayQuorum({ roster: f.roster, relayHealth: [health[0]], catalogue: f.catalogue, now: f.clock.now })
  t.is(quorum.reason, 'relay-quorum-unavailable')
  t.is(quorum.paused, true, 'threshold never weakens below two')
  const wrongHash = { ...f.roster, activeRelayRosterHash: 'ff'.repeat(32) }
  const wrongTuple = evaluateRelayQuorum({ roster: wrongHash, relayHealth: health, catalogue: f.catalogue, now: f.clock.now })
  t.absent(wrongTuple.ok, 'quorum health cannot bless an unapproved roster hash')
  await stopAll(f)
})

test('relay authority: failed durable writes roll back, generations stay monotonic, and table state is bounded by lifecycle', async t => {
  const clock = { now: START }
  const relayKeys = [keyPair(70), keyPair(71), keyPair(72), keyPair(73)]
  const tableA = keyPair(74)
  const tableB = keyPair(75)
  const buildTable = (table, nonce) => {
    const catalogue = createSignedRelayCatalogue({
      catalogueSeq: 0,
      relays: relayKeys.map((relay, index) => ({
        relayId: keyHex(relay),
        operatorId: `bounded-operator-${index}`,
        failureDomainId: `bounded-domain-${index}`,
        rotationPriority: 100 - index
      })),
      issuedAt: clock.now,
      expiresAt: clock.now + 1_000_000,
      nonce
    }, table, { now: clock.now })
    const config = createSignedAbsenceConfig({
      relayIds: relayKeys.slice(0, 3).map(keyHex),
      issuedAt: clock.now,
      expiresAt: clock.now + 1_000_000,
      nonce: nonce === 'a1'.repeat(32) ? 'a2'.repeat(32) : 'b2'.repeat(32)
    }, table, catalogue, { now: clock.now })
    return { catalogue, config }
  }
  const firstTable = buildTable(tableA, 'a1'.repeat(32))
  const secondTable = buildTable(tableB, 'b1'.repeat(32))
  const backing = createMemoryRelayAbsencePersistence()
  let failNext = false
  const persistence = {
    load: () => backing.load(),
    async save (snapshot) {
      if (failNext) {
        failNext = false
        throw new Error('simulated power loss')
      }
      await backing.save(snapshot)
    }
  }
  const authority = new RelayAbsenceAuthority({
    keyPair: relayKeys[0],
    persistence,
    maxTables: 1,
    now: () => clock.now
  })
  await authority.start()
  t.ok((await authority.configure(firstTable)).ok)
  t.is((await authority.configure(secondTable)).reason, 'max-tables', 'configuration state is capped')

  const beforeGeneration = authority.generation
  failNext = true
  const failedHealth = await authority.createHealth({ tableKey: firstTable.config.tableKey })
  t.is(failedHealth.reason, 'persistence-failed')
  t.is(authority.generation, beforeGeneration, 'a failed write cannot advance the durable generation')
  t.is(authority.getCurrentHealth({ tableKey: firstTable.config.tableKey }).reason, 'current-health-unavailable', 'failed health mutation is rolled back')
  t.ok((await authority.createHealth({ tableKey: firstTable.config.tableKey })).ok, 'the same mutation succeeds after storage recovers')
  t.ok(authority.generation > beforeGeneration, 'successful durable mutation advances generation')

  const active = new Set([firstTable.config.tableKey])
  authority.bindTableLifecycle({ tableActive: tableKey => active.has(tableKey) })
  active.clear()
  t.is(authority.rosterStatus({ tableKey: firstTable.config.tableKey }).reason, 'poker-table-inactive')
  await authority.stop()
  t.is(backing.snapshot().tables.length, 0, 'stopped Poker table state is reaped before persistence')
})

test('relay absence diagnostics are intentionally redacted', async t => {
  const f = await fixture()
  const result = f.authorities[0].diagnostics({ tableKey: f.config.tableKey })
  const json = JSON.stringify(result)
  t.is(result.route, 'relay-roster')
  t.is(result.stage, 'quorum')
  t.is(result.reason, 'relay-quorum-unavailable')
  t.absent(json.includes(f.config.tableKey), 'no table key')
  t.absent(json.includes('session'), 'no raw session')
  t.absent(json.includes('secret'), 'no secret or private-key material')
  await stopAll(f)
})

async function fixture (opts = {}) {
  const clock = { now: START }
  const table = keyPair(1)
  const player = keyPair(20)
  const relays = [keyPair(2), keyPair(3), keyPair(4), keyPair(5)]
  const relayIds = relays.map(keyHex)
  const catalogue = createSignedRelayCatalogue({
    catalogueSeq: 0,
    relays: relays.map((relay, index) => ({
      relayId: keyHex(relay),
      operatorId: `operator-${index}`,
      failureDomainId: `domain-${index}`,
      rotationPriority: 100 - index
    })),
    issuedAt: clock.now,
    expiresAt: clock.now + 6 * 60 * 60 * 1000,
    nonce: '10'.repeat(32)
  }, table, { now: clock.now })
  const config = createSignedAbsenceConfig({
    relayIds: relayIds.slice(0, 3),
    issuedAt: clock.now,
    expiresAt: clock.now + 6 * 60 * 60 * 1000,
    nonce: '11'.repeat(32)
  }, table, catalogue, { now: clock.now })
  const roster = relayRoster(config)
  const persistences = []
  const authorities = []
  const count = opts.authorityCount || 3
  for (let i = 0; i < count; i++) {
    const persistence = createMemoryRelayAbsencePersistence()
    const authority = new RelayAbsenceAuthority({ keyPair: relays[i], persistence, now: () => clock.now })
    await authority.start()
    const configured = await authority.configure({ config, catalogue })
    if (!configured.ok) throw new Error('fixture configure failed: ' + configured.reason)
    persistences.push(persistence)
    authorities.push(authority)
  }
  return { clock, table, player, relays, relayIds, catalogue, config, roster, persistences, authorities }
}

async function certifiedContext (f) {
  const leases = makeLeases(f, { leaseSeq: 0 })
  for (let i = 0; i < 3; i++) {
    const accepted = await f.authorities[i].acceptLease({ lease: leases[i] })
    if (!accepted.ok) throw new Error('fixture lease failed: ' + accepted.reason)
  }
  const request = createAbsenceRequest(leases[0], {
    now: f.clock.now + 1,
    roster: f.roster,
    certificateTtlMs: f.config.certificateTtlMs,
    nonce: '21'.repeat(32)
  })
  f.clock.now = request.issuedAtBoundary
  const health = await refreshHealth(f)
  const attestations = []
  for (const authority of f.authorities.slice(0, 3)) {
    const issued = await authority.issueAbsenceAttestation({ request })
    if (!issued.ok) throw new Error('fixture issuance failed: ' + issued.reason)
    attestations.push(issued.attestation)
  }
  return { leases, request, attestations, health }
}

async function prepareRotation (f, nonce) {
  const initial = await refreshHealth(f, 4)
  const removedRelayId = f.relayIds[2]
  const removedHealth = initial.find(item => item.relayId === removedRelayId)
  f.clock.now += 31_000
  await refreshSelectedHealth(f, [0, 1, 3])
  f.clock.now += f.config.rotationGraceMs
  const fresh = await refreshSelectedHealth(f, [0, 1, 3])
  const health = [removedHealth, ...fresh]
  const request = createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health,
    nonce
  }, { now: f.clock.now })
  const replacementHealth = health.find(item => item.relayId === request.replacementRelayId)
  return { health, removedHealth, replacementHealth, request }
}

function makeLeases (f, fields = {}) {
  return [0, 1, 2].map(index => createLeaseFor(f, index, fields))
}

function createLeaseFor (f, index, fields = {}) {
  const issuedAt = fields.issuedAt ?? f.clock.now
  return createLivenessLease({
    tableKey: f.config.tableKey,
    handId: fields.handId ?? 7,
    membershipEpoch: fields.membershipEpoch ?? 3,
    sessionId: fields.sessionId ?? '20'.repeat(32),
    leaseSeq: fields.leaseSeq ?? 0,
    relayRosterSeq: f.roster.relayRosterSeq,
    activeRelayRosterHash: f.roster.activeRelayRosterHash,
    relayEpoch: f.roster.relayEpoch,
    relayId: f.relayIds[index],
    relayBootEpoch: fields.relayBootEpoch ?? f.authorities[index].bootEpoch,
    graceMs: RELAY_ABSENCE_DEFAULT_GRACE_MS,
    issuedAt,
    expiresAt: fields.expiresAt ?? (issuedAt + 10_000),
    nonce: fields.nonce ?? '22'.repeat(32)
  }, f.player, { now: issuedAt })
}

async function refreshHealth (f, count = 3) {
  return refreshSelectedHealth(f, f.authorities.slice(0, count).map((_, index) => index))
}

async function refreshSelectedHealth (f, indexes) {
  const health = []
  for (const index of indexes) {
    const authority = f.authorities[index]
    const made = await authority.createHealth({ tableKey: f.config.tableKey })
    if (!made.ok) throw new Error('fixture health failed: ' + made.reason)
    health.push(made.health)
  }
  for (const authority of f.authorities) {
    for (const statement of health) {
      if (statement.relayId === authority.relayId) continue
      const observed = await authority.observeHealth({ health: statement })
      if (!observed.ok) throw new Error('fixture observe failed: ' + observed.reason)
    }
  }
  return health
}

function relayRoster (config) {
  return {
    tableKey: config.tableKey,
    relayRosterSeq: config.relayRosterSeq,
    activeRelayRosterHash: config.activeRelayRosterHash,
    relayEpoch: config.relayEpoch,
    relayIds: config.relayIds
  }
}

function verifyOpts (f, relayHealth) {
  return {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    relayHealth,
    certificateTtlMs: f.config.certificateTtlMs
  }
}

async function stopAll (f) {
  for (const authority of f.authorities) if (authority.started) await authority.stop()
}

function keyPair (byte) {
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, b4a.alloc(sodium.crypto_sign_SEEDBYTES, byte))
  return { publicKey, secretKey }
}

function keyHex (keyPair) {
  return b4a.toString(keyPair.publicKey, 'hex')
}

function clone (value) {
  return JSON.parse(JSON.stringify(value))
}
