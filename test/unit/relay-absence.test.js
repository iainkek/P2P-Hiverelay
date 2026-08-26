import test from 'brittle'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import { readFileSync } from 'node:fs'
import {
  RELAY_ABSENCE_MAX_ARTIFACT_BYTES,
  RELAY_ABSENCE_MAX_ARTIFACT_DEPTH,
  RELAY_ABSENCE_MAX_CATALOGUE_RELAYS,
  RELAY_ABSENCE_REPLAY_GUARD_VERSION,
  RELAY_ABSENCE_VERSION_MANIFEST,
  RelayAbsenceReplayGuard,
  assertRelayAbsenceArtifactBounds,
  artifactFingerprint,
  createAbsenceAttestation,
  createAbsenceCertificate,
  createAbsenceRequest,
  createLivenessLease,
  createRelayHealth,
  createRotationCertificate,
  createRotationRequest,
  createSignedAbsenceConfig,
  createSignedRelayCatalogue,
  evaluateRelayQuorum,
  hashRelayAbsenceValue,
  relayRotationSuccessorFingerprint,
  reduceRelayHealth,
  verifyAbsenceCertificate,
  verifyRotationCertificate,
  verifyRotationRequest
} from 'p2p-hiverelay-client/relay-absence.js'
import {
  RELAY_ABSENCE_MAX_LEASE_STREAMS,
  RELAY_ABSENCE_MAX_POLICY_HISTORY,
  RELAY_ABSENCE_MAX_RETAINED,
  RELAY_ABSENCE_MAX_STATE_BYTES,
  RELAY_ABSENCE_MAX_TABLE_STATE_BYTES,
  RELAY_ABSENCE_STATE_VERSION,
  RelayAbsenceAuthority,
  createMemoryRelayAbsencePersistence
} from 'p2p-hiverelay/core/relay-absence-authority.js'
import { RelayNode } from 'p2p-hiverelay/core/relay-node/index.js'
import { BareRelay } from 'p2p-hiverelay/core/relay-node/bare-relay.js'
import { PokerApp } from 'p2p-hiveservices/builtin/poker/index.js'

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
  const expectedContext = {
    tableKey: request.tableKey,
    handId: request.handId,
    membershipEpoch: request.membershipEpoch,
    playerId: request.playerId,
    sessionId: request.sessionId
  }
  t.ok(verifyAbsenceCertificate(certificate, { ...verifyOpts(f, health), expectedContext }).ok, 'an exact gameplay context is accepted')
  for (const [field, value] of [
    ['tableKey', keyHex(keyPair(93))],
    ['handId', request.handId + 1],
    ['membershipEpoch', request.membershipEpoch + 1],
    ['playerId', keyHex(keyPair(94))],
    ['sessionId', 'fe'.repeat(32)]
  ]) {
    t.is(
      verifyAbsenceCertificate(certificate, {
        ...verifyOpts(f, health),
        expectedContext: { ...expectedContext, [field]: value }
      }).reason,
      'wrong-gameplay-context',
      `expected ${field} is exact`
    )
  }
  const incompleteContext = { ...expectedContext }
  delete incompleteContext.handId
  t.is(
    verifyAbsenceCertificate(certificate, { ...verifyOpts(f, health), expectedContext: incompleteContext }).reason,
    'wrong-gameplay-context',
    'partial downstream context cannot silently weaken binding'
  )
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
  const historicalNow = Math.max(request.expiresAt, f.catalogue.expiresAt, f.config.expiresAt) + 1
  const laterBootHealth = health.map((statement, index) => createRelayHealth({
    ...f.roster,
    relayBootEpoch: f.authorities[index].bootEpoch + 1,
    issuedAt: historicalNow,
    expiresAt: historicalNow + 30_000,
    nonce: `${80 + index}`.repeat(32)
  }, f.relays[index], { now: historicalNow }))
  const historicalGuard = new RelayAbsenceReplayGuard()
  const historicalOpts = {
    ...verifyOpts(f, laterBootHealth),
    now: historicalNow,
    allowExpired: true,
    replayGuard: historicalGuard,
    consume: true
  }
  t.ok(verifyAbsenceCertificate(certificate, historicalOpts).ok, 'archived signed history survives catalogue expiry and later relay boots')
  t.is(verifyAbsenceCertificate(certificate, historicalOpts).reason, 'replay', 'expired terminal history remains consumed and cannot replay')
  t.is(RELAY_ABSENCE_VERSION_MANIFEST.reviewedBaseCommit.slice(0, 7), '53a4ceb')
  t.is(RELAY_ABSENCE_VERSION_MANIFEST.artifactVersion, '2.0.0', 'public manifest identifies the exact-policy protocol revision')
  t.is(new PokerApp().manifest().version, RELAY_ABSENCE_VERSION_MANIFEST.pokerServiceManifestVersion, 'public manifest matches the Poker service revision')
  t.ok(RELAY_ABSENCE_VERSION_MANIFEST.wireKinds.includes('relay-activation-proof'))
  t.ok(RELAY_ABSENCE_VERSION_MANIFEST.wireKinds.includes('relay-removal-evidence'))
  await stopAll(f)
})

test('absence certificates bind the exact signed config grace and certificate TTL', async t => {
  const f = await fixture()
  const shortGraceLeases = [0, 1].map(index => createLeaseFor(f, index, {
    graceMs: 1,
    leaseSeq: 40,
    nonce: `${40 + index}`.repeat(32)
  }))
  const shortGraceBoundary = shortGraceLeases[0].expiresAt + 1
  const shortGraceRequest = createAbsenceRequest(shortGraceLeases[0], {
    now: shortGraceBoundary,
    roster: f.roster,
    certificateTtlMs: f.config.certificateTtlMs,
    nonce: '42'.repeat(32)
  })
  const shortGraceAttestations = shortGraceLeases.map((lease, index) => createAbsenceAttestation(
    shortGraceRequest,
    lease,
    f.relays[index],
    { relayBootEpoch: f.authorities[index].bootEpoch, issuedAt: shortGraceBoundary, expiresAt: shortGraceRequest.expiresAt },
    { now: shortGraceBoundary, roster: f.roster, certificateTtlMs: f.config.certificateTtlMs, allowExpired: true }
  ))
  const shortGraceCertificate = uncheckedAbsenceCertificate(shortGraceRequest, shortGraceAttestations)
  t.is(
    verifyAbsenceCertificate(shortGraceCertificate, {
      now: shortGraceBoundary,
      allowExpired: true,
      roster: f.roster,
      catalogue: f.catalogue,
      config: f.config
    }).reason,
    'grace-mismatch',
    'a fully signed 1ms request cannot verify against the exact 60s policy'
  )

  const oneMsTtlConfig = createSignedAbsenceConfig({
    configSeq: 1,
    relayIds: f.roster.relayIds,
    certificateTtlMs: 1,
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: '43'.repeat(32)
  }, f.table, f.catalogue, { now: f.clock.now })
  const longTtlLeases = [0, 1].map(index => createLivenessLease({
    ...f.roster,
    handId: 41,
    membershipEpoch: 3,
    sessionId: '44'.repeat(32),
    leaseSeq: 41,
    configFingerprint: artifactFingerprint(oneMsTtlConfig),
    relayId: f.relayIds[index],
    relayBootEpoch: f.authorities[index].bootEpoch,
    graceMs: oneMsTtlConfig.graceMs,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 10_000,
    nonce: `${45 + index}`.repeat(32)
  }, f.player, { now: f.clock.now, config: oneMsTtlConfig }))
  const ttlBoundary = longTtlLeases[0].expiresAt + oneMsTtlConfig.graceMs
  const longTtlRequest = createAbsenceRequest(longTtlLeases[0], {
    now: ttlBoundary,
    roster: f.roster,
    certificateTtlMs: 60_000,
    expiresAt: ttlBoundary + 60_000,
    nonce: '47'.repeat(32)
  })
  const longTtlAttestations = longTtlLeases.map((lease, index) => createAbsenceAttestation(
    longTtlRequest,
    lease,
    f.relays[index],
    { relayBootEpoch: f.authorities[index].bootEpoch, issuedAt: ttlBoundary, expiresAt: longTtlRequest.expiresAt },
    { now: ttlBoundary, roster: f.roster, certificateTtlMs: 60_000, allowExpired: true }
  ))
  const longTtlCertificate = uncheckedAbsenceCertificate(longTtlRequest, longTtlAttestations)
  t.is(
    verifyAbsenceCertificate(longTtlCertificate, {
      now: ttlBoundary,
      allowExpired: true,
      roster: f.roster,
      catalogue: f.catalogue,
      config: oneMsTtlConfig
    }).reason,
    'request-validity-too-long',
    'a fully signed 60s certificate window cannot verify against the exact 1ms policy'
  )
  t.is(
    verifyAbsenceCertificate(longTtlCertificate, {
      now: ttlBoundary,
      allowExpired: true,
      roster: f.roster,
      catalogue: f.catalogue,
      config: createSignedAbsenceConfig({
        configSeq: 2,
        relayIds: f.roster.relayIds,
        certificateTtlMs: 60_000,
        issuedAt: f.clock.now,
        expiresAt: f.config.expiresAt,
        nonce: '48'.repeat(32)
      }, f.table, f.catalogue, { now: f.clock.now })
    }).reason,
    'fingerprint-mismatch',
    'a newer or different valid config cannot be substituted for the artifact-bound config'
  )
  await stopAll(f)
})

test('relay absence replay hydration is strict, versioned, duplicate-safe, and fail-closed', async t => {
  const fingerprint = 'a1'.repeat(32)
  const guard = new RelayAbsenceReplayGuard()
  t.ok(guard.consume(fingerprint, START + 10_000, START))
  const valid = guard.snapshot()
  t.is(valid.version, RELAY_ABSENCE_REPLAY_GUARD_VERSION, 'snapshot carries an explicit replay schema version')
  t.ok(new RelayAbsenceReplayGuard(valid).has(fingerprint, START), 'valid replay state hydrates exactly')
  guard.prune(START + 20_000)
  t.ok(guard.has(fingerprint, START + 20_000), 'wire expiry cannot silently retire a consumed terminal fact')

  for (const [name, snapshot, pattern] of [
    ['partial', { version: RELAY_ABSENCE_REPLAY_GUARD_VERSION }, /fields/],
    ['unknown field', { ...valid, extra: true }, /fields/],
    ['unknown version', { ...valid, version: 99 }, /version/],
    ['malformed entry', { version: RELAY_ABSENCE_REPLAY_GUARD_VERSION, used: [['bad', START + 1]] }, /fingerprint/],
    ['partial entry', { version: RELAY_ABSENCE_REPLAY_GUARD_VERSION, used: [[fingerprint]] }, /entry/],
    ['duplicate entry', { version: RELAY_ABSENCE_REPLAY_GUARD_VERSION, used: [[fingerprint, START + 1], [fingerprint, START + 2]] }, /duplicate/]
  ]) {
    t.exception(() => new RelayAbsenceReplayGuard(snapshot), pattern, `${name} replay state is rejected`)
  }

  const f = await fixture({ authorityCount: 1 })
  await f.authorities[0].stop()
  const base = f.persistences[0].snapshot()
  const persistedVariants = [
    ['partial', { version: RELAY_ABSENCE_REPLAY_GUARD_VERSION }],
    ['unknown', { ...valid, extra: true }],
    ['malformed', { version: RELAY_ABSENCE_REPLAY_GUARD_VERSION, used: [['bad', START + 1]] }],
    ['duplicate', { version: RELAY_ABSENCE_REPLAY_GUARD_VERSION, used: [[fingerprint, START + 1], [fingerprint, START + 2]] }]
  ]
  for (const [name, replayGuard] of persistedVariants) {
    const snapshot = clone(base)
    snapshot.tables[0].replayGuard = replayGuard
    resignState(snapshot, f.relays[0])
    const authority = new RelayAbsenceAuthority({
      keyPair: f.relays[0],
      persistence: createMemoryRelayAbsencePersistence(snapshot),
      now: () => f.clock.now
    })
    await t.exception(authority.start(), /replay guard|fingerprint/, `${name} signed replay state cannot partially hydrate`)
  }

  const legacy = clone(base)
  legacy.stateVersion = RELAY_ABSENCE_STATE_VERSION - 1
  resignState(legacy, f.relays[0])
  const legacyAuthority = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(legacy),
    now: () => f.clock.now
  })
  await t.exception(legacyAuthority.start(), /unsupported relay absence state version/, 'the previous state schema is rejected instead of guessing a replay migration')
})

test('outer-signed poisoned table state is semantically rejected as one atomic snapshot', async t => {
  const f = await fixture({ authorityCount: 4 })
  const absence = await certifiedContext(f)
  const absenceCertificate = createAbsenceCertificate(absence.request, absence.attestations.slice(0, 2), verifyOpts(f, absence.health))
  t.ok((await f.authorities[0].retainAbsenceCertificate({ certificate: absenceCertificate })).ok)
  const absenceBase = f.persistences[0].snapshot()
  f.clock.now++
  const newerLease = createLeaseFor(f, 0, {
    leaseSeq: 1,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 10_000,
    nonce: 'f0'.repeat(32)
  })
  t.ok((await f.authorities[0].acceptLease({ lease: newerLease })).ok)
  const prepared = await prepareRotation(f, 'f1'.repeat(32))
  const approvals = []
  for (const authority of f.authorities) {
    if (!f.roster.relayIds.includes(authority.relayId) || authority.relayId === prepared.request.removeRelayId) continue
    const approved = await authority.approveRotation({ request: prepared.request })
    if (authority === f.authorities[0] || approvals.length < 2) approvals.push(approved.approval)
  }
  const rotationCertificate = createRotationCertificate(
    prepared.request,
    prepared.removedHealth,
    prepared.replacementHealth,
    approvals.slice(0, 2),
    { now: f.clock.now, roster: f.roster, catalogue: f.catalogue, config: f.config, relayHealth: prepared.health }
  )
  t.ok((await f.authorities[0].applyRotation({ certificate: rotationCertificate })).ok)
  await f.authorities[0].stop()
  const base = f.persistences[0].snapshot()

  const control = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(base),
    now: () => f.clock.now
  })
  await control.start()
  t.ok(control.started, 'the rich unmodified snapshot hydrates')
  await control.stop()

  const orphanCatalogue = createSignedRelayCatalogue({
    catalogueSeq: 99,
    relays: f.catalogue.relays,
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: '0e'.repeat(32)
  }, f.table, { now: f.clock.now })
  const poisoners = [
    ['config history fingerprint', snapshot => { snapshot.tables[0].configHistory[0][0] = '01'.repeat(32) }],
    ['catalogue history fingerprint', snapshot => { snapshot.tables[0].catalogueHistory[0][0] = '02'.repeat(32) }],
    ['unreferenced catalogue history', snapshot => { snapshot.tables[0].catalogueHistory.push([artifactFingerprint(orphanCatalogue), orphanCatalogue]) }],
    ['current config outside history', snapshot => { snapshot.tables[0].config.nonce = '03'.repeat(32) }],
    ['current catalogue outside history', snapshot => { snapshot.tables[0].catalogue.nonce = '04'.repeat(32) }],
    ['roster hash', snapshot => { snapshot.tables[0].roster.activeRelayRosterHash = '05'.repeat(32) }],
    ['current roster rollback', snapshot => { snapshot.tables[0].roster = f.roster }],
    ['lease stream key', snapshot => { snapshot.tables[0].leases[0][0] = snapshot.tables[0].leases[0][0].replace(/.$/, 'f') }],
    ['lease high-water relation', snapshot => { snapshot.tables[0].leaseHighWater[0][1] = 0 }],
    ['orphan lease high-water', snapshot => { snapshot.tables[0].leaseHighWater.push([`${f.config.tableKey}:99:${keyHex(f.player)}:${'0c'.repeat(32)}`, 0]) }],
    ['issued rotation key', snapshot => { snapshot.tables[0].issuedRotation[0][0] = '07'.repeat(32) }],
    ['absence certificate key', snapshot => { snapshot.tables[0].certificates[0][0] = '08'.repeat(32) }],
    ['rotation certificate key', snapshot => { snapshot.tables[0].rotations[0][0] = '09'.repeat(32) }],
    ['transition terminal reference', snapshot => { snapshot.tables[0].transitionLocks[0][1].certificateFingerprint = '0a'.repeat(32) }],
    ['certificate replay relation', snapshot => { snapshot.tables[0].replayGuard.used = [] }],
    ['orphan replay terminal', snapshot => { snapshot.tables[0].replayGuard.used.push(['0d'.repeat(32), f.clock.now]) }]
  ]
  for (const [name, poison] of poisoners) {
    const snapshot = clone(base)
    poison(snapshot)
    resignState(snapshot, f.relays[0])
    const authority = new RelayAbsenceAuthority({
      keyPair: f.relays[0],
      persistence: createMemoryRelayAbsencePersistence(snapshot),
      now: () => f.clock.now
    })
    await t.exception(authority.start(), /persisted|bad/, `${name} poison is rejected despite a valid outer signature`)
    t.is(authority.tables.size, 0, `${name} cannot partially assign a table`)
  }
  for (const [name, poison] of [
    ['issued absence key', snapshot => { snapshot.tables[0].issuedAbsence[0][0] = '06'.repeat(32) }],
    ['seq-zero issued absence without a backing lease stream', snapshot => {
      snapshot.tables[0].leases = []
      snapshot.tables[0].leaseHighWater = []
    }],
    ['relay health key', snapshot => { snapshot.tables[0].relayHealth[0][0] = '0b'.repeat(32) }]
  ]) {
    const snapshot = clone(absenceBase)
    poison(snapshot)
    resignState(snapshot, f.relays[0])
    const authority = new RelayAbsenceAuthority({
      keyPair: f.relays[0],
      persistence: createMemoryRelayAbsencePersistence(snapshot),
      now: () => f.clock.now
    })
    await t.exception(authority.start(), /persisted|bad/, `${name} poison is rejected despite a valid outer signature`)
    t.is(authority.tables.size, 0, `${name} cannot partially assign a table`)
  }
  const scalarPoison = clone(base)
  scalarPoison.generation = -1
  resignState(scalarPoison, f.relays[0])
  const scalarAuthority = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(scalarPoison),
    now: () => f.clock.now
  })
  await t.exception(scalarAuthority.start(), /persisted generation/, 'signed scalar poison rejects the whole snapshot')
  t.is(scalarAuthority.bootEpoch, 0, 'scalar poison cannot partially assign the boot epoch')
  t.is(scalarAuthority.generation, 0, 'scalar poison cannot partially assign the generation')
  t.is(scalarAuthority.tables.size, 0, 'scalar poison cannot partially assign tables')
  await stopAll(f)
})

test('falsy persisted JSON is corrupt state, not an empty store', async t => {
  const relay = keyPair(97)
  for (const persisted of [0, false, '']) {
    const persistence = createMemoryRelayAbsencePersistence(persisted)
    const authority = new RelayAbsenceAuthority({ keyPair: relay, persistence })
    await t.exception(authority.start(), /state must be an object/, `${JSON.stringify(persisted)} fails startup`)
    t.is(persistence.snapshot(), persisted, 'startup does not overwrite corrupt falsy state')
    t.absent(authority.started, 'service remains stopped')
    t.is(authority.bootEpoch, 0, 'boot epoch is not partially advanced')
    t.is(authority.tables.size, 0, 'no state is partially published')
  }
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
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[1],
    persistence: persisted,
    now: () => f.clock.now,
    tableMember: tableMemberFor(f)
  })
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
  const staleRequestCheck = verifyRotationRequest(staleRequest, {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health
  })
  t.is(staleRequestCheck.reason, 'fingerprint-mismatch', 'request verification uses the authoritative current replacement health')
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

  const historicalNow = Math.max(request.expiresAt, f.catalogue.expiresAt, f.config.expiresAt) + 1
  const laterBootHealth = health.map((statement, index) => {
    const relayIndex = f.relayIds.indexOf(statement.relayId)
    return createRelayHealth({
      ...f.roster,
      relayBootEpoch: statement.relayBootEpoch + 1,
      issuedAt: historicalNow,
      expiresAt: historicalNow + 30_000,
      nonce: `${90 + index}`.repeat(32)
    }, f.relays[relayIndex], { now: historicalNow })
  })
  t.ok(verifyRotationCertificate(certificate, {
    now: historicalNow,
    allowExpired: true,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: laterBootHealth
  }).ok, 'archived rotation remains valid after expiry and newer relay boots')

  const restartIndex = f.authorities.findIndex(authority => approvals.some(approval => approval.relayId === authority.relayId))
  const oldBoot = f.authorities[restartIndex].bootEpoch
  await f.authorities[restartIndex].stop()
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[restartIndex],
    persistence: f.persistences[restartIndex],
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[restartIndex] = restarted
  t.is(restarted.bootEpoch, oldBoot + 1, 'survivor restart advances its local boot before applying the signed rotation')

  const staleLease = makeLeases(f, { leaseSeq: 0 })[0]
  for (const authority of f.authorities) {
    const applied = await authority.applyRotation({ certificate })
    t.ok(applied.ok, 'each relay converges on rotation')
    t.alike(applied.roster, verified.roster)
  }
  t.is((await f.authorities[0].acceptLease({ lease: staleLease })).reason, 'stale-roster-epoch')
  const forgedIdempotent = clone(certificate)
  forgedIdempotent.approvals[0].signature = '00'.repeat(64)
  t.is(
    (await f.authorities[0].applyRotation({ certificate: forgedIdempotent })).reason,
    'invalid-idempotent-certificate',
    'matching successor fields cannot bypass exact retained-certificate verification'
  )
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
    const status = await authority.rosterStatus({ tableKey: f.config.tableKey })
    t.ok(status.ok, 'rotated roster has healthy quorum')
    t.alike(status.roster, verified.roster, 'all processes converge')
  }
  await stopAll(f)
})

test('policy history survives config refresh and restart for delayed certificate and rotation convergence', async t => {
  const f = await fixture({ authorityCount: 4 })
  const absence = await certifiedContext(f)
  const absenceCertificate = createAbsenceCertificate(
    absence.request,
    absence.attestations.slice(0, 2),
    verifyOpts(f, absence.health)
  )
  const prepared = await prepareRotation(f, 'd1'.repeat(32))
  const approvals = []
  for (const authority of f.authorities) {
    if (!f.roster.relayIds.includes(authority.relayId) || authority.relayId === prepared.request.removeRelayId) continue
    const approved = await authority.approveRotation({ request: prepared.request })
    t.ok(approved.ok, 'survivor signs the old-config rotation')
    approvals.push(approved.approval)
  }
  const rotationCertificate = createRotationCertificate(
    prepared.request,
    prepared.removedHealth,
    prepared.replacementHealth,
    approvals,
    {
      now: f.clock.now,
      roster: f.roster,
      catalogue: f.catalogue,
      config: f.config,
      relayHealth: prepared.health
    }
  )
  const nextConfig = createSignedAbsenceConfig({
    configSeq: f.config.configSeq + 1,
    relayIds: f.roster.relayIds,
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'd2'.repeat(32)
  }, f.table, f.catalogue, { now: f.clock.now })
  const laggingIndex = f.authorities.findIndex(authority => authority.relayId !== prepared.request.removeRelayId)
  const lagging = f.authorities[laggingIndex]
  t.ok((await lagging.configure({ config: nextConfig, catalogue: f.catalogue })).ok, 'newest config becomes live without replacing history')
  await lagging.stop()
  f.clock.now = Math.max(absence.request.expiresAt, prepared.request.expiresAt) + 1
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[laggingIndex],
    persistence: f.persistences[laggingIndex],
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[laggingIndex] = restarted
  const persistedRecord = restarted.tables.get(f.config.tableKey)
  t.is(artifactFingerprint(persistedRecord.config), artifactFingerprint(nextConfig), 'restart keeps the newest config live')
  t.is(persistedRecord.configHistory.size, 2, 'restart preserves both exact signed configs')
  t.is(persistedRecord.catalogueHistory.size, 1, 'shared catalogue is fingerprint-deduplicated')
  t.ok(
    (await restarted.retainAbsenceCertificate({ certificate: absenceCertificate })).ok,
    'expired delayed absence certificate resolves its old config after refresh and restart'
  )
  const delayedApply = await restarted.applyRotation({ certificate: rotationCertificate })
  t.ok(delayedApply.ok, 'expired delayed rotation resolves its old config after refresh and restart')

  const peerIndex = f.authorities.findIndex((authority, index) => index !== laggingIndex &&
    authority.relayId !== prepared.request.removeRelayId)
  const peerApply = await f.authorities[peerIndex].applyRotation({ certificate: rotationCertificate })
  t.ok(peerApply.ok, 'a peer applies the same terminal rotation')
  t.alike(delayedApply.roster, peerApply.roster, 'refreshed/restarted and unrefreshed peers converge exactly')
  await stopAll(f)
})

test('delayed historical rotation retains its exact roster catalogue across a newer catalogue and restart', async t => {
  const f = await fixture({ authorityCount: 4 })
  const prepared = await prepareRotation(f, 'd3'.repeat(32))
  const approvals = []
  for (const authority of f.authorities) {
    if (!f.roster.relayIds.includes(authority.relayId) || authority.relayId === prepared.request.removeRelayId) continue
    approvals.push((await authority.approveRotation({ request: prepared.request })).approval)
  }
  const certificate = createRotationCertificate(
    prepared.request,
    prepared.removedHealth,
    prepared.replacementHealth,
    approvals,
    { now: f.clock.now, roster: f.roster, catalogue: f.catalogue, config: f.config, relayHealth: prepared.health }
  )
  const unrelatedStandby = keyPair(98)
  const newerCatalogue = createSignedRelayCatalogue({
    catalogueSeq: f.catalogue.catalogueSeq + 1,
    relays: [
      ...f.catalogue.relays.filter(relay => relay.relayId !== prepared.request.replacementRelayId),
      {
        relayId: keyHex(unrelatedStandby),
        operatorId: 'operator-new',
        failureDomainId: 'domain-new',
        rotationPriority: 1
      }
    ],
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'd4'.repeat(32)
  }, f.table, { now: f.clock.now })
  const newerConfig = createSignedAbsenceConfig({
    configSeq: f.config.configSeq + 1,
    relayIds: f.roster.relayIds,
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'd5'.repeat(32)
  }, f.table, newerCatalogue, { now: f.clock.now })
  const laggingIndex = f.authorities.findIndex(authority =>
    authority.relayId !== prepared.request.removeRelayId && authority.relayId !== prepared.request.replacementRelayId)
  let lagging = f.authorities[laggingIndex]
  t.ok((await lagging.configure({ config: newerConfig, catalogue: newerCatalogue })).ok, 'newest policy removes the future successor standby')
  t.absent(newerCatalogue.relays.some(relay => relay.relayId === prepared.request.replacementRelayId), 'newest catalogue really excludes the successor')

  f.clock.now = prepared.request.expiresAt + 1
  const applied = await lagging.applyRotation({ certificate })
  t.ok(applied.ok, 'old terminal certificate still deterministically installs its successor')
  const successorRoster = applied.roster
  const successorStatements = []
  for (const relayId of successorRoster.relayIds) {
    const relayIndex = f.relayIds.indexOf(relayId)
    if (relayIndex === laggingIndex) {
      successorStatements.push((await lagging.createHealth({ tableKey: f.config.tableKey })).health)
    } else {
      successorStatements.push(createRelayHealth({
        ...successorRoster,
        relayId,
        relayBootEpoch: f.authorities[relayIndex].bootEpoch,
        healthy: true,
        discoveryCapable: true,
        issuedAt: f.clock.now,
        expiresAt: f.clock.now + 30_000,
        nonce: (70 + relayIndex).toString(16).padStart(2, '0').repeat(32)
      }, f.relays[relayIndex], { now: f.clock.now }))
    }
  }
  for (const statement of successorStatements) {
    if (statement.relayId !== lagging.relayId) t.ok((await lagging.observeHealth({ health: statement })).ok)
  }
  t.ok((await lagging.rosterStatus({ tableKey: f.config.tableKey })).ok, 'health/status uses the exact historical catalogue lineage')
  const unusableLiveLease = createLeaseFor({ ...f, roster: successorRoster }, laggingIndex, {
    relayBootEpoch: lagging.bootEpoch,
    nonce: 'd6'.repeat(32)
  })
  t.is(
    (await lagging.acceptLease({ lease: unusableLiveLease })).reason,
    'live-policy-roster-mismatch',
    'live issuance never falls back from the newest policy to historical policy A'
  )

  await lagging.stop()
  lagging = new RelayAbsenceAuthority({
    keyPair: f.relays[laggingIndex],
    persistence: f.persistences[laggingIndex],
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await lagging.start()
  f.authorities[laggingIndex] = lagging
  t.alike(lagging.tables.get(f.config.tableKey).roster, successorRoster, 'restart hydrates the terminal roster against retained catalogue A')
  t.ok((await lagging.rosterStatus({ tableKey: f.config.tableKey })).ok, 'persisted peer health remains usable after own-health restart pruning')
  t.is(artifactFingerprint(lagging.tables.get(f.config.tableKey).config), artifactFingerprint(newerConfig), 'newest policy B remains the live policy')

  const peerIndex = f.authorities.findIndex((authority, index) => index !== laggingIndex &&
    authority.relayId !== prepared.request.removeRelayId)
  const peerApply = await f.authorities[peerIndex].applyRotation({ certificate })
  t.ok(peerApply.ok)
  t.alike(peerApply.roster, successorRoster, 'refreshed and unrefreshed peers converge on the same terminal roster')
  await stopAll(f)
})

test('health issuance rejects unlisted relays before probing and remains restart-safe across catalogue removal', async t => {
  const f = await fixture({ authorityCount: 4 })
  const unlistedRelay = keyPair(99)
  const unlistedPersistence = createMemoryRelayAbsencePersistence()
  let unlistedProbes = 0
  let unlisted = new RelayAbsenceAuthority({
    keyPair: unlistedRelay,
    persistence: unlistedPersistence,
    now: () => f.clock.now,
    healthProbe: () => {
      unlistedProbes++
      return healthyProbe()
    }
  })
  await unlisted.start()
  t.ok((await unlisted.configure({ config: f.config, catalogue: f.catalogue })).ok)
  const unlistedBefore = unlistedPersistence.snapshot()
  const unlistedHealth = await unlisted.createHealth({ tableKey: f.config.tableKey })
  t.is(unlistedHealth.reason, 'unknown-relay', 'an authority outside the active catalogue cannot sign table health')
  t.is(unlistedProbes, 0, 'catalogue membership is checked before invoking the runtime probe')
  t.absent(unlisted.tables.get(f.config.tableKey).relayHealth.has(unlisted.relayId), 'rejection does not publish unlisted health in memory')
  t.alike(unlistedPersistence.snapshot(), unlistedBefore, 'rejection does not advance or rewrite durable state')
  await unlisted.stop()
  unlisted = new RelayAbsenceAuthority({
    keyPair: unlistedRelay,
    persistence: unlistedPersistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe
  })
  await unlisted.start()
  t.ok(unlisted.started, 'rejected initial self-health leaves a snapshot that hydrates on restart')
  await unlisted.stop()

  const removedIndex = 3
  const removed = f.authorities[removedIndex]
  t.ok((await removed.createHealth({ tableKey: f.config.tableKey })).ok, 'approved standby initially publishes health')
  const replacementCatalogue = createSignedRelayCatalogue({
    catalogueSeq: f.catalogue.catalogueSeq + 1,
    relays: f.catalogue.relays.filter(relay => relay.relayId !== removed.relayId),
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'd7'.repeat(32)
  }, f.table, { now: f.clock.now })
  const replacementConfig = createSignedAbsenceConfig({
    configSeq: f.config.configSeq + 1,
    relayIds: f.roster.relayIds,
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'd8'.repeat(32)
  }, f.table, replacementCatalogue, { now: f.clock.now })
  t.ok((await removed.configure({ config: replacementConfig, catalogue: replacementCatalogue })).ok)
  t.absent(removed.tables.get(f.config.tableKey).relayHealth.has(removed.relayId), 'catalogue refresh prunes the removed standby self-health')
  const removedBefore = f.persistences[removedIndex].snapshot()
  let removedProbes = 0
  removed.healthProbe = () => {
    removedProbes++
    return healthyProbe()
  }
  const removedHealth = await removed.createHealth({ tableKey: f.config.tableKey })
  t.is(removedHealth.reason, 'unknown-relay', 'a removed standby cannot reinsert self-health after refresh')
  t.is(removedProbes, 0, 'removed membership is rejected before probing')
  t.absent(removed.tables.get(f.config.tableKey).relayHealth.has(removed.relayId), 'refresh rejection leaves the pruned in-memory state unchanged')
  t.alike(f.persistences[removedIndex].snapshot(), removedBefore, 'refresh rejection leaves the pruned snapshot unchanged')

  await removed.stop()
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[removedIndex],
    persistence: f.persistences[removedIndex],
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[removedIndex] = restarted
  t.absent(restarted.tables.get(f.config.tableKey).relayHealth.has(restarted.relayId), 'removed self-health cannot poison restart hydration')
  await stopAll(f)
})

test('relay rotation: unapproved, same-operator, same-domain, removed-signer, and sub-quorum paths fail closed', async t => {
  const f = await fixture({ authorityCount: 4 })
  const { health, removedHealth, replacementHealth, request } = await prepareRotation(f, '61'.repeat(32))
  const removed = f.authorities.find(authority => authority.relayId === request.removeRelayId)
  t.is((await removed.approveRotation({ request })).reason, 'not-surviving-relay')

  const oneSurvivor = f.authorities.find(authority => authority.relayId !== request.removeRelayId && f.roster.relayIds.includes(authority.relayId))
  const malformed = await oneSurvivor.approveRotation({ request: { tableKey: f.config.tableKey } })
  t.is(malformed.stage, 'rotation-request', 'malformed RPC requests return a diagnostic instead of throwing')
  t.absent(malformed.ok, 'malformed rotation input cannot reach dispatch')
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
      operatorId: duplicateField === 'operatorId' && index === 3 ? 'operator-0' : `operator-${index}`,
      failureDomainId: duplicateField === 'failureDomainId' && index === 3 ? 'domain-0' : `domain-${index}`,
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

  const removedDomainCatalogue = createSignedRelayCatalogue({
    catalogueSeq: 1,
    relays: f.relays.map((relay, index) => ({
      relayId: keyHex(relay),
      operatorId: index === 3 ? 'operator-2' : `operator-${index}`,
      failureDomainId: index === 3 ? 'domain-2' : `domain-${index}`,
      rotationPriority: 100 - index
    })),
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 1_000_000,
    nonce: '69'.repeat(32)
  }, f.table, { now: f.clock.now })
  const removedDomainConfig = createSignedAbsenceConfig({
    configSeq: 1,
    relayIds: f.roster.relayIds,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 1_000_000,
    nonce: '6a'.repeat(32)
  }, f.table, removedDomainCatalogue, { now: f.clock.now })
  const removedDomainRequest = createRotationRequest({
    roster: f.roster,
    catalogue: removedDomainCatalogue,
    config: removedDomainConfig,
    relayHealth: health,
    nonce: '6b'.repeat(32)
  }, { now: f.clock.now })
  t.is(removedDomainRequest.replacementRelayId, f.relayIds[3], 'replacement may share asserted identity only with the relay being removed')

  const quorum = evaluateRelayQuorum({ roster: f.roster, relayHealth: [health[0]], catalogue: f.catalogue, now: f.clock.now })
  t.is(quorum.reason, 'relay-quorum-unavailable')
  t.is(quorum.paused, true, 'threshold never weakens below two')
  const wrongHash = { ...f.roster, activeRelayRosterHash: 'ff'.repeat(32) }
  const wrongTuple = evaluateRelayQuorum({ roster: wrongHash, relayHealth: health, catalogue: f.catalogue, now: f.clock.now })
  t.absent(wrongTuple.ok, 'quorum health cannot bless an unapproved roster hash')
  await stopAll(f)
})

test('relay rotation: priority is applied only across current healthy independent standbys with verifier parity', t => {
  const table = keyPair(101)
  const relays = [102, 103, 104, 105, 106].map(keyPair)
  const relayIds = relays.map(keyHex)
  const catalogue = createSignedRelayCatalogue({
    catalogueSeq: 0,
    relays: relays.map((relay, index) => ({
      relayId: keyHex(relay),
      operatorId: `priority-operator-${index}`,
      failureDomainId: `priority-domain-${index}`,
      rotationPriority: index === 3 ? 1000 : index === 4 ? 900 : 100 - index
    })),
    issuedAt: START,
    expiresAt: START + 1_000_000,
    nonce: 'b1'.repeat(32)
  }, table, { now: START })
  const config = createSignedAbsenceConfig({
    relayIds: relayIds.slice(0, 3),
    issuedAt: START,
    expiresAt: START + 1_000_000,
    nonce: 'b2'.repeat(32)
  }, table, catalogue, { now: START })
  const roster = relayRoster(config)
  const removed = createRelayHealth({
    ...roster,
    relayBootEpoch: 1,
    issuedAt: START,
    expiresAt: START + 30_000,
    nonce: 'b3'.repeat(32)
  }, relays[2], { now: START })
  const now = removed.expiresAt + config.rotationGraceMs
  const health = (index, fields, nonce) => createRelayHealth({
    ...roster,
    relayBootEpoch: 1,
    issuedAt: fields.issuedAt ?? now,
    expiresAt: fields.expiresAt ?? (now + 30_000),
    healthy: fields.healthy,
    discoveryCapable: fields.discoveryCapable,
    nonce
  }, relays[index], { now: fields.issuedAt ?? now })
  const active = [
    health(0, { healthy: true, discoveryCapable: true }, 'b4'.repeat(32)),
    health(1, { healthy: true, discoveryCapable: true }, 'b5'.repeat(32))
  ]
  const deadHighest = health(3, { healthy: false, discoveryCapable: false }, 'b6'.repeat(32))
  const healthyLower = health(4, { healthy: true, discoveryCapable: true }, 'b7'.repeat(32))
  const deadHighestSet = [removed, ...active, deadHighest, healthyLower]
  const selected = createRotationRequest({
    roster,
    catalogue,
    config,
    relayHealth: deadHighestSet,
    nonce: 'b8'.repeat(32)
  }, { now })
  t.is(selected.replacementRelayId, relayIds[4], 'a dead higher-priority standby cannot block a healthy lower-priority standby')
  t.ok(verifyRotationRequest(selected, {
    now,
    roster,
    catalogue,
    config,
    relayHealth: deadHighestSet.slice().reverse()
  }).ok, 'verification independently reproduces health filtering and priority')

  const expiredHighest = health(3, {
    healthy: true,
    discoveryCapable: true,
    issuedAt: now - 30_001,
    expiresAt: now - 1
  }, 'b9'.repeat(32))
  const expiredSelected = createRotationRequest({
    roster,
    catalogue,
    config,
    relayHealth: [removed, ...active, expiredHighest, healthyLower],
    nonce: 'ba'.repeat(32)
  }, { now })
  t.is(expiredSelected.replacementRelayId, relayIds[4], 'an expired higher-priority standby is not a candidate')

  const healthyHighest = health(3, { healthy: true, discoveryCapable: true }, 'bb'.repeat(32))
  const priorView = [removed, ...active, healthyHighest, healthyLower]
  const priorRequest = createRotationRequest({
    roster,
    catalogue,
    config,
    relayHealth: priorView,
    nonce: 'bc'.repeat(32)
  }, { now })
  t.is(priorRequest.replacementRelayId, relayIds[3], 'highest priority wins when it is current and healthy')
  t.is(verifyRotationRequest(priorRequest, {
    now,
    roster,
    catalogue,
    config,
    relayHealth: deadHighestSet
  }).reason, 'non-deterministic-replacement', 'a verifier rejects a request derived from a stale healthy view')
})

test('relay rotation: durable successor lock renews only same-successor current evidence after request TTL and restart', async t => {
  const f = await fixture({ authorityCount: 4 })
  const prepared = await prepareRotation(f, 'bd'.repeat(32))
  const survivorIndex = f.relayIds.findIndex(relayId =>
    f.roster.relayIds.includes(relayId) && relayId !== prepared.request.removeRelayId
  )
  const initial = await f.authorities[survivorIndex].approveRotation({ request: prepared.request })
  t.ok(initial.ok, 'survivor durably chooses the deterministic successor')
  const persistence = f.persistences[survivorIndex]
  const firstBoot = f.authorities[survivorIndex].bootEpoch
  await f.authorities[survivorIndex].stop()

  f.clock.now = prepared.request.expiresAt + 1
  let restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[survivorIndex],
    persistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  t.is(restarted.bootEpoch, firstBoot + 1, 'lock survives a restart after the request TTL')
  const prunedLock = persistence.snapshot().tables[0].transitionLocks[0][1]
  t.is(prunedLock.successorFingerprint, relayRotationSuccessorFingerprint(prepared.request), 'stable successor choice remains durable')
  t.is(prunedLock.request, null, 'restart prunes expired request material independently of the successor lock')
  t.is(prunedLock.approval, null, 'restart cannot reuse an expired approval')
  await restarted.stop()

  restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[survivorIndex],
    persistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[survivorIndex] = restarted
  const refreshed = await refreshSelectedHealth(f, [0, 1, 3])
  const currentHealth = [prepared.removedHealth, ...refreshed]
  const freshRequest = createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: currentHealth,
    nonce: 'be'.repeat(32)
  }, { now: f.clock.now })
  t.is(freshRequest.replacementRelayId, prepared.request.replacementRelayId, 'fresh evidence resolves to the locked successor')

  const staleEvidenceRequest = {
    ...freshRequest,
    replacementHealthFingerprint: prepared.request.replacementHealthFingerprint,
    nonce: 'bf'.repeat(32)
  }
  t.is(
    (await restarted.approveRotation({ request: staleEvidenceRequest })).reason,
    'fingerprint-mismatch',
    'same successor cannot renew against stale replacement evidence'
  )
  const renewed = await restarted.approveRotation({ request: freshRequest })
  t.ok(renewed.ok, 'same successor renews against current authoritative evidence')
  t.is(renewed.approval.relayBootEpoch, restarted.bootEpoch, 'renewed approval binds the current boot')
  t.is(
    (await restarted.approveRotation({ request: prepared.request })).reason,
    'active-request-conflict',
    'a delayed expired request cannot replace the live renewed request'
  )
  const durable = persistence.snapshot().tables[0].transitionLocks[0][1]
  t.is(durable.requestFingerprint, artifactFingerprint(freshRequest), 'delayed delivery cannot roll the durable request backward')
  await stopAll(f)
})

test('expired locked-successor approval renews atomically at a one-entry cap across save failure and restart', async t => {
  const f = await fixture({ authorityCount: 4, maxRetained: 1 })
  const prepared = await prepareRotation(f, 'c0'.repeat(32))
  const survivorIndex = f.relayIds.findIndex(relayId =>
    f.roster.relayIds.includes(relayId) && relayId !== prepared.request.removeRelayId
  )
  let authority = f.authorities[survivorIndex]
  const firstRequest = createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: prepared.health,
    expiresAt: f.clock.now + 1,
    nonce: 'c1'.repeat(32)
  }, { now: f.clock.now })
  const first = await authority.approveRotation({ request: firstRequest })
  t.ok(first.ok, 'the first locked-successor approval occupies the exact cap')
  const durable = f.persistences[survivorIndex]
  const liveSnapshot = durable.snapshot()
  const liveConflict = createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: prepared.health,
    expiresAt: f.clock.now + 1,
    nonce: 'c2'.repeat(32)
  }, { now: f.clock.now })
  t.is((await authority.approveRotation({ request: liveConflict })).reason, 'active-request-conflict', 'a live approval cannot be replaced at capacity')
  t.alike(durable.snapshot(), liveSnapshot, 'live-cap rejection has no durable mutation')

  f.clock.now += 2
  const renewal = createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: prepared.health,
    expiresAt: f.clock.now + 1,
    nonce: 'c3'.repeat(32)
  }, { now: f.clock.now })
  const issuedBefore = clone([...authority.tables.get(f.config.tableKey).issuedRotation])
  const lockBefore = clone([...authority.tables.get(f.config.tableKey).transitionLocks])
  const durableBefore = durable.snapshot()
  let failNext = true
  authority.persistence = {
    load: () => durable.load(),
    async save (snapshot) {
      if (failNext) {
        failNext = false
        throw new Error('injected renewal persistence failure')
      }
      await durable.save(snapshot)
    }
  }
  const failed = await authority.approveRotation({ request: renewal })
  t.is(failed.reason, 'persistence-failed', 'renewal fails closed when its atomic save fails')
  t.absent(authority.started, 'ambiguous save failure stops the authority')
  t.alike([...authority.tables.get(f.config.tableKey).issuedRotation], issuedBefore, 'failed save restores the exact expired issuance map')
  t.alike([...authority.tables.get(f.config.tableKey).transitionLocks], lockBefore, 'failed save restores the exact prior lock material')
  t.alike(durable.snapshot(), durableBefore, 'failed save does not prune or replace durable issuance state')

  authority = new RelayAbsenceAuthority({
    keyPair: f.relays[survivorIndex],
    persistence: durable,
    maxRetained: 1,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await authority.start()
  f.authorities[survivorIndex] = authority
  t.is(authority.tables.get(f.config.tableKey).issuedRotation.size, 1, 'restart retains the expired issuance until a valid replacement commits')
  const renewed = await authority.approveRotation({ request: renewal })
  t.ok(renewed.ok, 'the exact locked successor renews after expiry at the configured cap')
  const issuedAfter = authority.tables.get(f.config.tableKey).issuedRotation
  t.is(issuedAfter.size, 1, 'successful commit atomically replaces the expired approval')
  t.absent(issuedAfter.has(artifactFingerprint(firstRequest)), 'expired approval is pruned only by the successful renewal')
  t.ok(issuedAfter.has(artifactFingerprint(renewal)), 'renewed approval occupies the retained slot')
  await stopAll(f)
})

test('default approval cap renews the eighth locked successor after only that approval expires', async t => {
  const f = await fixture({ authorityCount: 4, rotationGraceMs: 1 })
  const anchor = f.authorities[0]
  for (let cycle = 0; cycle < RELAY_ABSENCE_MAX_RETAINED - 1; cycle++) {
    const removeRelayId = f.roster.relayIds.find(relayId => relayId !== anchor.relayId)
    const prepared = await prepareFastRotation(f, removeRelayId, 130 + cycle * 5, 30_000)
    await activatePreparedRotation(f, prepared)
  }
  const record = anchor.tables.get(f.config.tableKey)
  t.is(record.issuedRotation.size, RELAY_ABSENCE_MAX_RETAINED - 1, 'seven still-live historical approvals occupy seven default slots')
  t.is(record.transitionLocks.size, RELAY_ABSENCE_MAX_RETAINED - 1, 'seven terminal locks retain deterministic history')

  const removeRelayId = f.roster.relayIds.find(relayId => relayId !== anchor.relayId)
  const eighth = await prepareFastRotation(f, removeRelayId, 200, 1)
  const firstEighth = await anchor.approveRotation({ request: eighth.request })
  t.ok(firstEighth.ok, 'short-lived eighth approval fills the default issuance cap')
  t.is(record.issuedRotation.size, RELAY_ABSENCE_MAX_RETAINED)
  t.is(record.transitionLocks.size, RELAY_ABSENCE_MAX_RETAINED)

  f.clock.now += 2
  const renewal = createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: eighth.health,
    expiresAt: f.clock.now + 1,
    nonce: 'ef'.repeat(32)
  }, { now: f.clock.now })
  const renewed = await anchor.approveRotation({ request: renewal })
  t.ok(renewed.ok, 'seven live facts plus one expired fact leave one slot for the exact successor renewal')
  t.is(record.issuedRotation.size, RELAY_ABSENCE_MAX_RETAINED, 'successful renewal prunes only the expired eighth approval')
  t.absent(record.issuedRotation.has(artifactFingerprint(eighth.request)))
  t.ok(record.issuedRotation.has(artifactFingerprint(renewal)))
  t.is(record.transitionLocks.size, RELAY_ABSENCE_MAX_RETAINED, 'renewal updates rather than allocating the terminal lock')
  await stopAll(f)
})

test('relay rotation: a newly activated relay that crashes before first successor health remains removable', async t => {
  const f = await fixture({ authorityCount: 4 })
  const first = await activatePreparedRotation(f, await prepareRotation(f, '71'.repeat(32)))
  const crashedRelayId = first.request.replacementRelayId
  const crashedIndex = f.relayIds.indexOf(crashedRelayId)
  const survivingIndexes = f.roster.relayIds
    .filter(relayId => relayId !== crashedRelayId)
    .map(relayId => f.relayIds.indexOf(relayId))
  const restartIndex = survivingIndexes[0]
  const persistence = f.persistences[restartIndex]
  await f.authorities[restartIndex].stop()
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[restartIndex],
    persistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[restartIndex] = restarted

  const afterRestart = await restarted.rosterStatus({ tableKey: f.config.tableKey })
  const baseline = afterRestart.removalEvidence.find(item => item.relayId === crashedRelayId)
  t.is(baseline?.evidenceType, 'rotation-baseline', 'signed successor activation evidence survives restart')
  t.is(baseline?.artifacts?.[0]?.kind, 'relay-activation-proof', 'silence is anchored to the prior 2-of-3 transition, not asserted locally')

  f.clock.now = baseline.expiresAt + f.config.rotationGraceMs
  const replacementIndex = f.relayIds.findIndex(relayId => !f.roster.relayIds.includes(relayId))
  const health = await refreshSelectedHealth(f, [...survivingIndexes, replacementIndex])
  t.absent(health.some(item => item.relayId === crashedRelayId), 'crashed relay never emits successor-roster health')
  const request = createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health,
    removalEvidence: afterRestart.removalEvidence,
    nonce: '72'.repeat(32)
  }, { now: f.clock.now })
  t.is(request.removeRelayId, crashedRelayId, 'deterministic rotation selects the expired activation baseline')
  t.is(request.replacementRelayId, f.relayIds[replacementIndex], 'the independent former member is the deterministic replacement')
  const approvals = []
  for (const index of survivingIndexes) {
    const approved = await f.authorities[index].approveRotation({ request })
    t.ok(approved.ok, 'each surviving relay validates the durable signed baseline')
    approvals.push(approved.approval)
  }
  const replacementHealth = health.find(item => item.relayId === request.replacementRelayId)
  const certificate = createRotationCertificate(request, baseline, replacementHealth, approvals, {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health,
    removalEvidence: afterRestart.removalEvidence
  })
  t.ok(verifyRotationCertificate(certificate, {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health,
    removalEvidence: afterRestart.removalEvidence
  }).ok, 'later 2-of-3 certificate verifies without unsigned silence')
  for (const index of survivingIndexes) {
    t.ok((await f.authorities[index].applyRotation({ certificate })).ok, 'surviving authority applies the later rotation')
  }
  t.ok(crashedIndex >= 0)
  await stopAll(f)
})

test('relay rotation: conflicting same-position health remains durable evidence after the relay stops', async t => {
  const f = await fixture({ authorityCount: 4 })
  const failedIndex = 2
  const failedRelayId = f.relayIds[failedIndex]
  const positive = makeHealth(f, failedIndex, { nonce: '73'.repeat(32) })
  const negative = makeHealth(f, failedIndex, {
    healthy: false,
    discoveryCapable: false,
    nonce: '74'.repeat(32)
  })
  const survivorIndexes = [0, 1]
  for (const index of survivorIndexes) {
    t.ok((await f.authorities[index].observeHealth({ health: positive })).ok)
    t.is((await f.authorities[index].observeHealth({ health: negative })).reason, 'relay-health-equivocation')
  }
  const persistence = f.persistences[0]
  await f.authorities[0].stop()
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[0] = restarted
  const retained = await restarted.rosterStatus({ tableKey: f.config.tableKey })
  const evidence = retained.removalEvidence.find(item => item.relayId === failedRelayId)
  t.is(evidence?.evidenceType, 'health-equivocation', 'both signed conflicting statements survive restart')
  t.is(evidence?.artifacts?.length, 2, 'equivocation evidence cannot collapse to an unsigned marker')

  f.clock.now = evidence.expiresAt + f.config.rotationGraceMs
  const health = await refreshSelectedHealth(f, [0, 1, 3])
  const request = createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: [positive, ...health],
    removalEvidence: retained.removalEvidence,
    nonce: '75'.repeat(32)
  }, { now: f.clock.now })
  t.is(request.removeRelayId, failedRelayId, 'equivocation plus elapsed policy grace selects the stopped relay')
  t.is(
    request.removedHealthFingerprint,
    artifactFingerprint(evidence),
    'a replayed one-sided statement cannot replace durable equivocation evidence at the same position'
  )
  const approvals = []
  for (const index of survivorIndexes) {
    const approved = await f.authorities[index].approveRotation({ request })
    t.ok(approved.ok)
    approvals.push(approved.approval)
  }
  const replacementHealth = health.find(item => item.relayId === request.replacementRelayId)
  const certificate = createRotationCertificate(request, evidence, replacementHealth, approvals, {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: [positive, ...health],
    removalEvidence: retained.removalEvidence
  })
  const verified = verifyRotationCertificate(certificate, {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: [positive, ...health],
    removalEvidence: retained.removalEvidence
  })
  t.ok(verified.ok, 'a later valid 2-of-3 rotation can remove an equivocating relay that stopped')
  for (const index of survivorIndexes) t.ok((await f.authorities[index].applyRotation({ certificate })).ok)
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
  let authority = new RelayAbsenceAuthority({
    keyPair: relayKeys[0],
    persistence,
    maxTables: 1,
    now: () => clock.now,
    healthProbe: healthyProbe
  })
  await authority.start()
  t.ok((await authority.configure(firstTable)).ok)
  t.is((await authority.configure(secondTable)).reason, 'max-tables', 'configuration state is capped')

  const beforeGeneration = authority.generation
  failNext = true
  const failedHealth = await authority.createHealth({ tableKey: firstTable.config.tableKey })
  t.is(failedHealth.reason, 'persistence-failed')
  t.is(authority.generation, beforeGeneration, 'a failed write cannot advance the durable generation')
  t.is(authority.started, false, 'uncertain persistence failure stops the authority')
  const failStoppedCalls = [
    ['configure', () => authority.configure(firstTable)],
    ['createHealth', () => authority.createHealth({ tableKey: firstTable.config.tableKey })],
    ['getCurrentHealth', () => authority.getCurrentHealth({ tableKey: firstTable.config.tableKey })],
    ['observeHealth', () => authority.observeHealth({})],
    ['acceptLease', () => authority.acceptLease({})],
    ['issueAbsenceAttestation', () => authority.issueAbsenceAttestation({})],
    ['getAbsenceAttestation', () => authority.getAbsenceAttestation({ tableKey: firstTable.config.tableKey })],
    ['retainAbsenceCertificate', () => authority.retainAbsenceCertificate({})],
    ['getAbsenceCertificate', () => authority.getAbsenceCertificate({ tableKey: firstTable.config.tableKey })],
    ['approveRotation', () => authority.approveRotation({})],
    ['applyRotation', () => authority.applyRotation({})],
    ['rosterStatus', () => authority.rosterStatus({ tableKey: firstTable.config.tableKey })],
    ['diagnostics', () => authority.diagnostics({ tableKey: firstTable.config.tableKey })]
  ]
  for (const [name, call] of failStoppedCalls) {
    await t.exception(call(), /persistence recovery required/, `${name} cannot run against rolled-back memory`)
  }
  t.is(await authority.stop(), undefined, 'stop remains an idempotent no-op after fail-stop')

  authority = new RelayAbsenceAuthority({
    keyPair: relayKeys[0],
    persistence,
    maxTables: 1,
    now: () => clock.now,
    healthProbe: healthyProbe
  })
  await authority.start()
  t.is((await authority.getCurrentHealth({ tableKey: firstTable.config.tableKey })).reason, 'current-health-unavailable', 'restart reconciles the durable snapshot before writes resume')
  t.ok((await authority.createHealth({ tableKey: firstTable.config.tableKey })).ok, 'the same mutation succeeds after a durable reload')
  t.ok(authority.generation > beforeGeneration, 'successful durable mutation advances generation')

  const active = new Set([firstTable.config.tableKey])
  authority.bindTableLifecycle({ tableActive: tableKey => active.has(tableKey) })
  active.clear()
  t.is((await authority.rosterStatus({ tableKey: firstTable.config.tableKey })).reason, 'poker-table-inactive')
  await authority.stop()
  t.is(backing.snapshot().tables.length, 0, 'stopped Poker table state is reaped before persistence')
})

test('relay authority rejects a mutation when the table expires during an asynchronous probe', async t => {
  const f = await fixture()
  const authority = f.authorities[0]
  const persistence = f.persistences[0]
  const durableBefore = persistence.snapshot()

  f.clock.now = f.config.expiresAt - 1
  authority.healthProbe = async () => {
    f.clock.now = f.config.expiresAt + 1
    return { healthy: true, discoveryCapable: true }
  }

  const result = await authority.createHealth({ tableKey: f.config.tableKey })
  t.is(result.reason, 'table-expired-during-commit', 'expiry crossing cannot report a successful mutation')
  t.ok(authority.tables.has(f.config.tableKey), 'the rejected mutation restores the exact pre-mutation table state')
  t.alike(persistence.snapshot(), durableBefore, 'the rejected mutation never advances durable state')
  await stopAll(f)
})

test('relay absence diagnostics are intentionally redacted', async t => {
  const f = await fixture()
  const result = await f.authorities[0].diagnostics({ tableKey: f.config.tableKey })
  const json = JSON.stringify(result)
  t.is(result.route, 'relay-roster')
  t.is(result.stage, 'quorum')
  t.is(result.reason, 'relay-quorum-unavailable')
  t.absent(json.includes(f.config.tableKey), 'no table key')
  t.absent(json.includes('session'), 'no raw session')
  t.absent(json.includes('secret'), 'no secret or private-key material')
  await stopAll(f)
})

test('relay authority globally serializes health, lease, config, approval, apply, reads, and durable restart', async t => {
  const controls = []
  const f = await fixture({
    authorityCount: 4,
    persistenceFactory: index => {
      const persistence = controlledPersistence()
      controls[index] = persistence
      return persistence
    }
  })
  const prepared = await prepareRotation(f, 'bd'.repeat(32))
  const lease = createLeaseFor(f, 0, {
    leaseSeq: 0,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 10_000,
    nonce: 'be'.repeat(32)
  })

  const firstHold = controls[0].holdNext()
  const leaseWrite = f.authorities[0].acceptLease({ lease })
  await firstHold.started
  let approvalSettled = false
  let readSettled = false
  const approvalWrite = f.authorities[0].approveRotation({ request: prepared.request }).then(result => {
    approvalSettled = true
    return result
  })
  const configRead = f.authorities[0].configure({ config: f.config, catalogue: f.catalogue })
  const statusRead = f.authorities[0].rosterStatus({ tableKey: f.config.tableKey }).then(result => {
    readSettled = true
    return result
  })
  await Promise.resolve()
  t.absent(approvalSettled, 'approval cannot read or mutate through an in-flight lease snapshot')
  t.absent(readSettled, 'read API cannot expose uncommitted in-memory state')
  firstHold.release()
  t.ok((await leaseWrite).ok, 'lease commits first')
  const firstApproval = await approvalWrite
  t.ok(firstApproval.ok, 'approval commits after the lease')
  t.is((await configRead).configured, false, 'idempotent configuration observes the committed state')
  t.ok((await statusRead).ok, 'queued read observes the committed state')

  const secondApproval = await f.authorities[1].approveRotation({ request: prepared.request })
  t.ok(secondApproval.ok)
  const certificate = createRotationCertificate(
    prepared.request,
    prepared.removedHealth,
    prepared.replacementHealth,
    [firstApproval.approval, secondApproval.approval],
    { ...verifyOpts(f, prepared.health), config: f.config }
  )
  if (!certificate.kind) throw new Error('rotation fixture certificate failed: ' + JSON.stringify(certificate))
  t.is(certificate.kind, 'relay-rotation-certificate')

  const secondHold = controls[0].holdNext()
  const applyWrite = f.authorities[0].applyRotation({ certificate })
  await secondHold.started
  let staleLeaseSettled = false
  const oldTupleLease = createLeaseFor(f, 0, {
    leaseSeq: 1,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 10_000,
    nonce: 'bf'.repeat(32)
  })
  const staleLease = f.authorities[0].acceptLease({ lease: oldTupleLease }).then(result => {
    staleLeaseSettled = true
    return result
  })
  const staleConfig = f.authorities[0].configure({ config: f.config, catalogue: f.catalogue })
  await Promise.resolve()
  t.absent(staleLeaseSettled, 'old-tuple lease cannot race an in-flight roster apply')
  secondHold.release()
  const applied = await applyWrite
  t.ok(applied.ok, 'rotation applies durably')
  t.is((await staleLease).reason, 'stale-roster-epoch', 'queued old-tuple lease sees the new roster')
  const idempotentConfig = await staleConfig
  t.is(idempotentConfig.configured, false, 'queued old configuration cannot overwrite the new roster')
  t.is(idempotentConfig.roster.relayEpoch, prepared.request.nextRelayEpoch, 'idempotent config returns the committed successor tuple')

  const persisted = controls[0].snapshot()
  t.is(persisted.tables[0].roster.relayEpoch, prepared.request.nextRelayEpoch, 'newest roster is the durable snapshot')
  t.is(persisted.tables[0].transitionLocks.length, 1, 'successor lock is durable with the roster')
  await f.authorities[0].stop()
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: controls[0],
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[0] = restarted
  t.is((await restarted.rosterStatus({ tableKey: f.config.tableKey })).roster.relayEpoch, prepared.request.nextRelayEpoch, 'restart cannot land an older pre-lock snapshot')
  await stopAll(f)
})

test('uncertain post-rename failure reloads durable lease high-water before resuming', async t => {
  const f = await fixture()
  await f.authorities[0].stop()
  const backing = f.persistences[0]
  let throwAfterSave = false
  const persistence = {
    load: () => backing.load(),
    async save (snapshot) {
      await backing.save(snapshot)
      if (throwAfterSave) {
        throwAfterSave = false
        throw new Error('simulated directory-sync failure after rename')
      }
    }
  }
  let authority = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await authority.start()
  f.authorities[0] = authority
  const lease0 = createLeaseFor(f, 0, { leaseSeq: 0, nonce: 'ca'.repeat(32) })
  throwAfterSave = true
  t.is((await authority.acceptLease({ lease: lease0 })).reason, 'persistence-failed')
  t.absent(authority.started, 'uncertain commit stops service instead of rolling durable state backward')

  authority = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await authority.start()
  f.authorities[0] = authority
  const sameSequence = createLeaseFor(f, 0, {
    leaseSeq: 0,
    relayBootEpoch: authority.bootEpoch,
    nonce: 'cb'.repeat(32)
  })
  t.is((await authority.acceptLease({ lease: sameSequence })).reason, 'stale-lease-sequence', 'durable high-water survives an after-rename error')
  const nextSequence = createLeaseFor(f, 0, {
    leaseSeq: 1,
    relayBootEpoch: authority.bootEpoch,
    nonce: 'cc'.repeat(32)
  })
  t.ok((await authority.acceptLease({ lease: nextSequence })).ok, 'only a monotonic successor resumes')
  await stopAll(f)
})

test('lease streams and high-waters are bounded without evicting active contexts', async t => {
  const f = await fixture({ maxLeaseStreams: 2 })
  const sessionA = 'da'.repeat(32)
  const sessionB = 'db'.repeat(32)
  const sessionC = 'dc'.repeat(32)
  t.ok((await f.authorities[0].acceptLease({ lease: createLeaseFor(f, 0, { sessionId: sessionA, nonce: 'dd'.repeat(32) }) })).ok)
  t.ok((await f.authorities[0].acceptLease({ lease: createLeaseFor(f, 0, { sessionId: sessionB, nonce: 'de'.repeat(32) }) })).ok)
  t.is((await f.authorities[0].acceptLease({ lease: createLeaseFor(f, 0, { sessionId: sessionC, nonce: 'df'.repeat(32) }) })).reason, 'max-lease-streams', 'new context fails closed at the hard cap')
  t.ok((await f.authorities[0].acceptLease({ lease: createLeaseFor(f, 0, { sessionId: sessionA, leaseSeq: 1, nonce: 'e1'.repeat(32) }) })).ok, 'existing active context can advance at capacity')

  const persistence = f.persistences[0]
  await f.authorities[0].stop()
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    maxLeaseStreams: 2,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[0] = restarted
  const rejectedNewStream = createLeaseFor(f, 0, {
    sessionId: sessionC,
    relayBootEpoch: restarted.bootEpoch,
    nonce: 'e2'.repeat(32)
  })
  t.is((await restarted.acceptLease({ lease: rejectedNewStream })).reason, 'max-lease-streams', 'restart preserves the bound and all high-waters')
  const advancingActiveStream = createLeaseFor(f, 0, {
    sessionId: sessionA,
    leaseSeq: 2,
    relayBootEpoch: restarted.bootEpoch,
    nonce: 'e3'.repeat(32)
  })
  t.ok((await restarted.acceptLease({ lease: advancingActiveStream })).ok, 'restart does not evict an active stream')
  await stopAll(f)
})

test('expired issued absence entries free capacity atomically before a ninth issuance', async t => {
  const f = await fixture({ authorityCount: 1 })
  const leases = []
  const requests = []
  for (let index = 0; index < RELAY_ABSENCE_MAX_RETAINED + 1; index++) {
    const lease = createLeaseFor(f, 0, {
      sessionId: (160 + index).toString(16).padStart(2, '0').repeat(32),
      expiresAt: f.clock.now + (index < RELAY_ABSENCE_MAX_RETAINED ? 1 : 10_000),
      nonce: (180 + index).toString(16).padStart(2, '0').repeat(32)
    })
    leases.push(lease)
    t.ok((await f.authorities[0].acceptLease({ lease })).ok)
    requests.push(createAbsenceRequest(lease, {
      now: f.clock.now,
      roster: f.roster,
      certificateTtlMs: f.config.certificateTtlMs,
      nonce: (200 + index).toString(16).padStart(2, '0').repeat(32)
    }))
  }
  f.clock.now = requests[0].issuedAtBoundary
  for (const request of requests.slice(0, RELAY_ABSENCE_MAX_RETAINED)) {
    t.ok((await f.authorities[0].issueAbsenceAttestation({ request })).ok)
  }
  const record = f.authorities[0].tables.get(f.config.tableKey)
  t.is(record.issuedAbsence.size, RELAY_ABSENCE_MAX_RETAINED, 'all eight live entries occupy the exact cap')
  f.clock.now = requests[RELAY_ABSENCE_MAX_RETAINED].issuedAtBoundary
  t.is(
    (await f.authorities[0].issueAbsenceAttestation({ request: requests[RELAY_ABSENCE_MAX_RETAINED] })).reason,
    'issuance-capacity',
    'a ninth issuance fails closed while all eight entries are live'
  )
  t.is(record.issuedAbsence.size, RELAY_ABSENCE_MAX_RETAINED, 'capacity rejection has no partial mutation')

  f.clock.now = requests[0].expiresAt + 1
  const ninth = await f.authorities[0].issueAbsenceAttestation({ request: requests[RELAY_ABSENCE_MAX_RETAINED] })
  t.ok(ninth.ok, 'the valid ninth request succeeds after the prior eight expire')
  t.is(record.issuedAbsence.size, 1, 'expired issuance facts are pruned only in the successful commit')
  t.ok(record.issuedAbsence.has(ninth.requestFingerprint), 'the new live issuance is retained')
  await stopAll(f)
})

test('signed policy history is bounded, durable, and fails closed without eviction', async t => {
  const f = await fixture({ authorityCount: 1 })
  let newest = f.config
  for (let seq = 1; seq < RELAY_ABSENCE_MAX_POLICY_HISTORY; seq++) {
    newest = createSignedAbsenceConfig({
      configSeq: seq,
      relayIds: f.roster.relayIds,
      issuedAt: f.clock.now,
      expiresAt: f.config.expiresAt,
      nonce: seq.toString(16).padStart(2, '0').repeat(32)
    }, f.table, f.catalogue, { now: f.clock.now })
    t.ok((await f.authorities[0].configure({ config: newest, catalogue: f.catalogue })).ok, `config ${seq} is archived`)
  }
  const record = f.authorities[0].tables.get(f.config.tableKey)
  t.is(record.configHistory.size, RELAY_ABSENCE_MAX_POLICY_HISTORY, 'exact history cap is retained')
  const overflow = createSignedAbsenceConfig({
    configSeq: RELAY_ABSENCE_MAX_POLICY_HISTORY,
    relayIds: f.roster.relayIds,
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'fe'.repeat(32)
  }, f.table, f.catalogue, { now: f.clock.now })
  t.is(
    (await f.authorities[0].configure({ config: overflow, catalogue: f.catalogue })).reason,
    'policy-history-capacity',
    'a ninth policy fails closed'
  )
  t.is(artifactFingerprint(record.config), artifactFingerprint(newest), 'capacity never replaces the newest live config')
  t.ok(record.configHistory.has(artifactFingerprint(f.config)), 'capacity never evicts the oldest replay policy')
  await f.authorities[0].stop()
  const rollbackSnapshot = f.persistences[0].snapshot()
  const oldestConfig = rollbackSnapshot.tables[0].configHistory
    .map(([, config]) => config)
    .sort((a, b) => a.configSeq - b.configSeq)[0]
  rollbackSnapshot.tables[0].config = oldestConfig
  resignState(rollbackSnapshot, f.relays[0])
  const rolledBack = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(rollbackSnapshot),
    now: () => f.clock.now
  })
  await t.exception(rolledBack.start(), /current config is not newest/, 'outer signing cannot roll current policy back within valid history')
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: f.persistences[0],
    now: () => f.clock.now
  })
  await restarted.start()
  f.authorities[0] = restarted
  t.is(restarted.tables.get(f.config.tableKey).configHistory.size, RELAY_ABSENCE_MAX_POLICY_HISTORY, 'restart preserves the exact bound')
  await stopAll(f)
})

test('catalogue refresh atomically prunes removed relay state at capacity and restart validates membership', async t => {
  const f = await fixture({ authorityCount: 1 })
  const extras = [keyPair(60), keyPair(61), keyPair(62), keyPair(63), keyPair(64)]
  const initialRelays = [...f.relays, ...extras.slice(0, 4)]
  const expandedCatalogue = createSignedRelayCatalogue({
    catalogueSeq: 1,
    relays: initialRelays.map((relay, index) => index < f.catalogue.relays.length
      ? f.catalogue.relays[index]
      : {
          relayId: keyHex(relay),
          operatorId: `expanded-operator-${index}`,
          failureDomainId: `expanded-domain-${index}`,
          rotationPriority: 200 - index
        }),
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'e4'.repeat(32)
  }, f.table, { now: f.clock.now })
  const expandedConfig = createSignedAbsenceConfig({
    configSeq: 1,
    relayIds: f.roster.relayIds,
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'e5'.repeat(32)
  }, f.table, expandedCatalogue, { now: f.clock.now })
  t.ok((await f.authorities[0].configure({ config: expandedConfig, catalogue: expandedCatalogue })).ok)
  f.config = expandedConfig
  f.catalogue = expandedCatalogue
  const own = await f.authorities[0].createHealth({ tableKey: f.config.tableKey })
  t.ok(own.ok)
  const healthByRelay = new Map([[own.health.relayId, own.health]])
  for (let index = 1; index < initialRelays.length; index++) {
    const health = createRelayHealth({
      ...f.roster,
      relayId: keyHex(initialRelays[index]),
      relayBootEpoch: 1,
      healthy: true,
      discoveryCapable: true,
      issuedAt: f.clock.now,
      expiresAt: f.clock.now + 30_000,
      nonce: (110 + index).toString(16).padStart(2, '0').repeat(32)
    }, initialRelays[index], { now: f.clock.now })
    healthByRelay.set(health.relayId, health)
    t.ok((await f.authorities[0].observeHealth({ health })).ok)
  }
  const removedRelayId = expandedCatalogue.relays[7].relayId
  const replacement = extras[4]
  const replacementRelayId = keyHex(replacement)
  const replacementCatalogue = createSignedRelayCatalogue({
    catalogueSeq: 2,
    relays: [
      ...expandedCatalogue.relays.slice(0, 7),
      {
        relayId: replacementRelayId,
        operatorId: 'expanded-operator-8',
        failureDomainId: 'expanded-domain-8',
        rotationPriority: 1
      }
    ],
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'e6'.repeat(32)
  }, f.table, { now: f.clock.now })
  const replacementConfig = createSignedAbsenceConfig({
    configSeq: 2,
    relayIds: f.roster.relayIds,
    issuedAt: f.clock.now,
    expiresAt: f.config.expiresAt,
    nonce: 'e7'.repeat(32)
  }, f.table, replacementCatalogue, { now: f.clock.now })
  t.ok((await f.authorities[0].configure({ config: replacementConfig, catalogue: replacementCatalogue })).ok)
  f.config = replacementConfig
  f.catalogue = replacementCatalogue
  const record = f.authorities[0].tables.get(f.config.tableKey)
  t.is(record.relayHealth.size, RELAY_ABSENCE_MAX_CATALOGUE_RELAYS - 1, 'refresh prunes the removed relay before persistence')
  t.absent(record.relayHealth.has(removedRelayId))

  const afterRefresh = f.persistences[0].snapshot()
  afterRefresh.tables[0].relayHealth.push([removedRelayId, healthByRelay.get(removedRelayId)])
  afterRefresh.tables[0].relayHealth.sort((a, b) => a[0].localeCompare(b[0]))
  resignState(afterRefresh, f.relays[0])
  const poisoned = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(afterRefresh),
    now: () => f.clock.now
  })
  await t.exception(poisoned.start(), /bad persisted relay health/, 'signed stale health outside the current catalogue rejects atomically')
  t.is(poisoned.tables.size, 0)

  const replacementHealth = createRelayHealth({
    ...f.roster,
    relayId: replacementRelayId,
    relayBootEpoch: 1,
    healthy: true,
    discoveryCapable: true,
    issuedAt: f.clock.now,
    expiresAt: f.clock.now + 30_000,
    nonce: 'e8'.repeat(32)
  }, replacement, { now: f.clock.now })
  t.ok((await f.authorities[0].observeHealth({ health: replacementHealth })).ok, 'replacement occupies the atomically freed slot')
  t.is(record.relayHealth.size, RELAY_ABSENCE_MAX_CATALOGUE_RELAYS)

  await f.authorities[0].stop()
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: f.persistences[0],
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[0] = restarted
  const restartedHealth = restarted.tables.get(f.config.tableKey).relayHealth
  t.absent(restartedHealth.has(removedRelayId), 'removed health cannot return after restart')
  t.ok(restartedHealth.has(replacementRelayId), 'replacement health survives restart')
  await stopAll(f)
})

test('unknown table members and mismatched transport identities cannot consume lease capacity', async t => {
  const f = await fixture({ authorityCount: 1, maxLeaseStreams: 1 })
  const authority = f.authorities[0]
  const outsider = keyPair(78)
  for (let i = 0; i < 3; i++) {
    const lease = createLeaseFor(f, 0, {
      playerKeyPair: outsider,
      sessionId: (80 + i).toString(16).padStart(2, '0').repeat(32),
      nonce: (90 + i).toString(16).padStart(2, '0').repeat(32)
    })
    t.is((await authority.acceptLease({ lease })).reason, 'unknown-table-member', 'a signed outsider lease is rejected before allocation')
  }
  const record = authority.tables.get(f.config.tableKey)
  t.is(record.leaseHighWater.size, 0, 'outsiders cannot fill the bounded stream map')
  const valid = createLeaseFor(f, 0, { nonce: 'f1'.repeat(32) })
  t.is(
    (await authority.acceptLease({ lease: valid, callerPubkey: keyHex(outsider) })).reason,
    'lease-caller-mismatch',
    'authenticated transport identity must match the signed player'
  )
  t.is(record.leaseHighWater.size, 0, 'identity mismatch is rejected before allocation')
  t.ok((await authority.acceptLease({ lease: valid, callerPubkey: f.player.publicKey })).ok, 'the current writer with matching transport identity is accepted')
  t.is(record.leaseHighWater.size, 1, 'only the authorized writer consumes capacity')
  const outsiderAtCap = createLeaseFor(f, 0, {
    playerKeyPair: outsider,
    sessionId: 'f2'.repeat(32),
    nonce: 'f3'.repeat(32)
  })
  t.is((await authority.acceptLease({ lease: outsiderAtCap })).reason, 'unknown-table-member', 'membership rejection remains authoritative at capacity')

  const captured = []
  const service = new PokerApp({
    absenceAuthority: {
      started: true,
      async acceptLease (args) { captured.push(args); return { ok: true } }
    }
  })
  await service.announceLivenessLease(
    { lease: valid, now: 1, callerPubkey: keyHex(outsider) },
    { remotePubkey: keyHex(f.player) }
  )
  t.is(captured[0].callerPubkey, keyHex(f.player), 'service replaces caller claims with authenticated RPC identity')
  t.absent(Object.prototype.hasOwnProperty.call(captured[0], 'now'), 'service strips caller-controlled clock input')
  await stopAll(f)
})

test('default bounded stream cap fails closed while the active stream can advance', async t => {
  const f = await fixture({ authorityCount: 1 })
  const authority = f.authorities[0]
  const sessionId = 'e4'.repeat(32)
  const active = createLeaseFor(f, 0, { sessionId, nonce: 'e5'.repeat(32) })
  t.ok((await authority.acceptLease({ lease: active })).ok)
  const record = authority.tables.get(f.config.tableKey)
  for (let i = 1; i < RELAY_ABSENCE_MAX_LEASE_STREAMS; i++) {
    record.leaseHighWater.set(`capacity-fixture:${i}`, 0)
  }
  t.is(record.leaseHighWater.size, RELAY_ABSENCE_MAX_LEASE_STREAMS, 'default cap is explicit and small')
  const rejected = createLeaseFor(f, 0, {
    sessionId: 'e6'.repeat(32),
    nonce: 'e7'.repeat(32)
  })
  t.is((await authority.acceptLease({ lease: rejected })).reason, 'max-lease-streams', 'the first stream beyond the cap is rejected')
  const advanced = createLeaseFor(f, 0, {
    sessionId,
    leaseSeq: 1,
    nonce: 'e8'.repeat(32)
  })
  t.ok((await authority.acceptLease({ lease: advanced })).ok, 'an existing stream advances at the exact default cap')
  for (const key of record.leaseHighWater.keys()) {
    if (key.startsWith('capacity-fixture:')) record.leaseHighWater.delete(key)
  }
  await stopAll(f)
})

test('relay absence resource bounds accept 3-plus-standby operation and reject exact overflows', async t => {
  const table = keyPair(120)
  const relays = Array.from({ length: RELAY_ABSENCE_MAX_CATALOGUE_RELAYS }, (_, index) => keyPair(121 + index))
  const fields = relays.map((relay, index) => ({
    relayId: keyHex(relay),
    operatorId: `bound-operator-${index}`,
    failureDomainId: `bound-domain-${index}`,
    rotationPriority: RELAY_ABSENCE_MAX_CATALOGUE_RELAYS - index
  }))
  const catalogue = createSignedRelayCatalogue({
    catalogueSeq: 0,
    relays: fields,
    issuedAt: START,
    expiresAt: START + 1_000_000,
    nonce: 'c3'.repeat(32)
  }, table, { now: START })
  t.is(catalogue.relays.length, RELAY_ABSENCE_MAX_CATALOGUE_RELAYS, 'catalogue accepts the exact hard cap')
  const config = createSignedAbsenceConfig({
    relayIds: relays.slice(0, 3).map(keyHex),
    issuedAt: START,
    expiresAt: START + 1_000_000,
    nonce: 'c4'.repeat(32)
  }, table, catalogue, { now: START })
  t.is(config.relayIds.length, 3, 'the bound preserves a three-relay roster with multiple standbys')
  const overflowRelay = keyPair(140)
  t.exception(() => createSignedRelayCatalogue({
    catalogueSeq: 1,
    relays: fields.concat({
      relayId: keyHex(overflowRelay),
      operatorId: 'bound-operator-overflow',
      failureDomainId: 'bound-domain-overflow',
      rotationPriority: 0
    }),
    issuedAt: START,
    expiresAt: START + 1_000_000,
    nonce: 'c5'.repeat(32)
  }, table, { now: START }), /maximum count/, 'catalogue cap plus one fails closed')

  t.ok(assertRelayAbsenceArtifactBounds('x'.repeat(RELAY_ABSENCE_MAX_ARTIFACT_BYTES - 2)), 'exact artifact byte cap is accepted')
  t.exception(
    () => assertRelayAbsenceArtifactBounds('x'.repeat(RELAY_ABSENCE_MAX_ARTIFACT_BYTES - 1)),
    /maximum bytes/,
    'one byte beyond the artifact cap is rejected'
  )
  let atDepth = 'leaf'
  for (let i = 1; i < RELAY_ABSENCE_MAX_ARTIFACT_DEPTH; i++) atDepth = [atDepth]
  t.ok(assertRelayAbsenceArtifactBounds(atDepth), 'exact artifact depth cap is accepted')
  t.exception(() => assertRelayAbsenceArtifactBounds([atDepth]), /maximum depth/, 'one level beyond the artifact depth cap is rejected')
  t.is(RELAY_ABSENCE_MAX_RETAINED, 8, 'per-table retained maps have a small explicit entry cap')
  const retainedArtifactBudget = RELAY_ABSENCE_MAX_RETAINED * RELAY_ABSENCE_MAX_ARTIFACT_BYTES * 6
  // Four maps retain one bounded artifact per entry. A transition lock retains
  // both a request and an approval (which embeds its normalized request), so
  // count two artifact-sized payloads for that fifth map.
  t.ok(
    retainedArtifactBudget < RELAY_ABSENCE_MAX_TABLE_STATE_BYTES,
    'all retained-artifact maps, including transition-lock duplication, fit under the per-table byte cap'
  )
  const max = Number.MAX_SAFE_INTEGER
  const maxSession = 'ff'.repeat(32)
  const maxLease = createLivenessLease({
    tableKey: keyHex(table),
    handId: max,
    membershipEpoch: max,
    sessionId: maxSession,
    leaseSeq: max,
    relayRosterSeq: max,
    activeRelayRosterHash: maxSession,
    relayEpoch: max,
    configFingerprint: maxSession,
    relayId: keyHex(relays[0]),
    relayBootEpoch: max,
    graceMs: max,
    issuedAt: max,
    expiresAt: max,
    nonce: maxSession
  }, relays[1], { now: max })
  const maxStreamKey = [maxLease.tableKey, maxLease.membershipEpoch, maxLease.playerId, maxLease.sessionId].join(':')
  const maxStreamBytes = b4a.byteLength(JSON.stringify([maxStreamKey, maxLease])) +
    b4a.byteLength(JSON.stringify([maxStreamKey, maxLease.leaseSeq])) + 2
  t.ok(b4a.byteLength(JSON.stringify(maxLease)) <= 1280, 'a max-shaped fixed-schema lease remains below 1.25 KiB')
  t.ok(
    retainedArtifactBudget + (RELAY_ABSENCE_MAX_LEASE_STREAMS * maxStreamBytes) < RELAY_ABSENCE_MAX_TABLE_STATE_BYTES,
    'the complete configured lease/high-water capacity fits alongside worst-case retained artifacts'
  )
  t.ok(RELAY_ABSENCE_MAX_TABLE_STATE_BYTES <= 2 * 1024 * 1024, 'per-table serialized state is capped at two MiB')

  const f = await fixture({ authorityCount: 1 })
  const exactLeases = Array.from({ length: RELAY_ABSENCE_MAX_LEASE_STREAMS }, (_, index) => createLeaseFor(f, 0, {
    sessionId: (index + 1).toString(16).padStart(64, '0'),
    leaseSeq: index,
    nonce: (index + RELAY_ABSENCE_MAX_LEASE_STREAMS + 1).toString(16).padStart(64, '0')
  }))
  await f.authorities[0].stop()
  const base = f.persistences[0].snapshot()
  const exact = clone(base)
  exact.tables[0].leaseHighWater = exactLeases.map(lease => [
    [lease.tableKey, lease.membershipEpoch, lease.playerId, lease.sessionId].join(':'),
    lease.leaseSeq
  ])
  exact.tables[0].leases = exactLeases.map(lease => [
    [lease.tableKey, lease.membershipEpoch, lease.playerId, lease.sessionId].join(':'),
    lease
  ])
  resignState(exact, f.relays[0])
  const exactAuthority = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(exact),
    now: () => f.clock.now
  })
  await exactAuthority.start()
  t.is(exactAuthority.tables.get(f.config.tableKey).leaseHighWater.size, RELAY_ABSENCE_MAX_LEASE_STREAMS, 'exact persisted stream cap hydrates')
  await exactAuthority.stop()

  const overflow = clone(base)
  overflow.tables[0].leaseHighWater = Array.from({ length: RELAY_ABSENCE_MAX_LEASE_STREAMS + 1 }, (_, index) => [`overflow-stream:${index}`, index])
  resignState(overflow, f.relays[0])
  const overflowAuthority = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(overflow),
    now: () => f.clock.now
  })
  await t.exception(overflowAuthority.start(), /leaseHighWater exceeds configured limit/, 'persisted stream cap plus one fails before Map allocation')

  const oversized = clone(base)
  oversized.tables[0].leaseHighWater = [['x'.repeat(RELAY_ABSENCE_MAX_TABLE_STATE_BYTES), 0]]
  resignState(oversized, f.relays[0])
  const oversizedAuthority = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(oversized),
    now: () => f.clock.now
  })
  await t.exception(oversizedAuthority.start(), /table exceeds maximum bytes/, 'oversized per-table state fails closed before hydration')
})

test('relay absence resource-bound documentation stays in code parity', t => {
  const contract = readFileSync(new URL('../../docs/P2POKER-RELAY-ABSENCE-V1.md', import.meta.url), 'utf8')
  const expected = [
    ['catalogue relays', RELAY_ABSENCE_MAX_CATALOGUE_RELAYS],
    ['artifact bytes', RELAY_ABSENCE_MAX_ARTIFACT_BYTES],
    ['artifact depth', RELAY_ABSENCE_MAX_ARTIFACT_DEPTH],
    ['retained entries per artifact map', RELAY_ABSENCE_MAX_RETAINED],
    ['signed configs per table', RELAY_ABSENCE_MAX_POLICY_HISTORY],
    ['signed catalogues per table', RELAY_ABSENCE_MAX_POLICY_HISTORY],
    ['lease streams per table', RELAY_ABSENCE_MAX_LEASE_STREAMS],
    ['persisted bytes per table', RELAY_ABSENCE_MAX_TABLE_STATE_BYTES],
    ['persisted bytes per relay', RELAY_ABSENCE_MAX_STATE_BYTES]
  ]
  for (const [label, value] of expected) {
    t.ok(contract.includes(`| ${label} | \`${value}\` |`), `${label} documentation matches the exported bound`)
  }
})

test('relay health equivocation is durable and only a strictly newer statement clears it', async t => {
  const f = await fixture()
  const positive = makeHealth(f, 0, { nonce: 'ea'.repeat(32) })
  const negative = makeHealth(f, 0, { healthy: false, discoveryCapable: false, nonce: 'eb'.repeat(32) })
  const peer = makeHealth(f, 1, { nonce: 'ec'.repeat(32) })
  t.ok((await f.authorities[2].observeHealth({ health: positive })).ok)
  t.is((await f.authorities[2].observeHealth({ health: negative })).reason, 'relay-health-equivocation')
  t.ok((await f.authorities[2].observeHealth({ health: peer })).ok)
  t.is((await f.authorities[2].rosterStatus({ tableKey: f.config.tableKey })).reason, 'relay-quorum-unavailable')

  const persistence = f.persistences[2]
  await f.authorities[2].stop()
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[2],
    persistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[2] = restarted
  t.is((await restarted.rosterStatus({ tableKey: f.config.tableKey })).reason, 'relay-quorum-unavailable', 'equivocation remains fail-closed after restart')
  f.clock.now++
  const newer = makeHealth(f, 0, { issuedAt: f.clock.now, nonce: 'ed'.repeat(32) })
  t.ok((await restarted.observeHealth({ health: newer })).ok)
  t.ok((await restarted.rosterStatus({ tableKey: f.config.tableKey })).ok, 'strictly newer signed health clears the marker')
  await stopAll(f)
})

test('fixed-clock health creation is monotonic, durable, and retains the relay own statement', async t => {
  const f = await fixture({ authorityCount: 1 })
  const authority = f.authorities[0]
  const issued = await Promise.all([
    authority.createHealth({ tableKey: f.config.tableKey }),
    authority.createHealth({ tableKey: f.config.tableKey }),
    authority.createHealth({ tableKey: f.config.tableKey })
  ])
  t.ok(issued.every(item => item.ok), 'concurrent fixed-clock calls all produce valid signed statements')
  t.alike(issued.map(item => item.health.issuedAt), [f.clock.now, f.clock.now + 1, f.clock.now + 2], 'authority serializes a strict issuedAt order')
  const current = await authority.getCurrentHealth({ tableKey: f.config.tableKey, now: f.clock.now })
  t.is(artifactFingerprint(current.health), artifactFingerprint(issued[2].health), 'the newest own health remains authoritative')
  const persistence = f.persistences[0]
  t.is(persistence.snapshot().tables[0].healthIssuedAtHighWater, f.clock.now + 2, 'health order is committed with the statement')
  await authority.stop()
  const restarted = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence,
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await restarted.start()
  f.authorities[0] = restarted
  const afterRestart = await restarted.createHealth({ tableKey: f.config.tableKey })
  t.ok(afterRestart.ok)
  t.is(afterRestart.health.issuedAt, f.clock.now + 3, 'restart cannot rewind a fixed-clock health position')
  t.is((await restarted.getCurrentHealth({ tableKey: f.config.tableKey, now: f.clock.now })).health.issuedAt, f.clock.now + 3, 'restart publishes rather than erases its own health')

  const legacy = persistence.snapshot()
  delete legacy.tables[0].healthIssuedAtHighWater
  delete legacy.signature
  const legacySignature = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(
    legacySignature,
    b4a.from(hashRelayAbsenceValue(legacy), 'hex'),
    f.relays[0].secretKey
  )
  legacy.signature = b4a.toString(legacySignature, 'hex')
  await restarted.stop()
  const upgraded = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(legacy),
    now: () => f.clock.now,
    healthProbe: healthyProbe,
    tableMember: tableMemberFor(f)
  })
  await t.exception(upgraded.start(), /unknown or missing field/, 'state v3 rejects a partial high-water snapshot instead of guessing')
  await stopAll(f)
})

test('relay health reduction is order-independent and newest status wins before filtering', async t => {
  const f = await fixture()
  const base = await refreshSelectedHealth(f, [0, 1])
  const oldPositive = base[0]
  const otherPositive = base[1]
  const newerNegative = makeHealth(f, 0, {
    issuedAt: f.clock.now + 1,
    healthy: false,
    discoveryCapable: false,
    nonce: 'c1'.repeat(32)
  })
  const newestPositive = makeHealth(f, 0, {
    issuedAt: f.clock.now + 2,
    healthy: true,
    discoveryCapable: true,
    nonce: 'c2'.repeat(32)
  })
  f.clock.now += 2

  for (const statements of [
    [oldPositive, newerNegative, otherPositive],
    [otherPositive, newerNegative, oldPositive]
  ]) {
    const reduced = reduceRelayHealth(statements, { now: f.clock.now, roster: f.roster })
    t.is(reduced.get(oldPositive.relayId).healthy, false, 'newer negative overrides an old positive regardless of order')
    t.is(evaluateRelayQuorum({ roster: f.roster, relayHealth: statements, catalogue: f.catalogue, now: f.clock.now }).reason, 'relay-quorum-unavailable')
  }

  const expiredNewerNegative = makeHealth(f, 0, {
    issuedAt: f.clock.now - 1,
    expiresAt: f.clock.now - 1,
    healthy: false,
    discoveryCapable: false,
    nonce: 'c5'.repeat(32)
  })
  for (const statements of [
    [oldPositive, expiredNewerNegative, otherPositive],
    [otherPositive, expiredNewerNegative, oldPositive]
  ]) {
    t.is(reduceRelayHealth(statements, { now: f.clock.now, roster: f.roster }).get(oldPositive.relayId).healthy, false, 'expired newest statement still prevents older-health rollback')
    t.is(evaluateRelayQuorum({ roster: f.roster, relayHealth: statements, catalogue: f.catalogue, now: f.clock.now }).reason, 'relay-quorum-unavailable')
  }

  for (const statements of [
    [oldPositive, newerNegative, newestPositive, otherPositive],
    [otherPositive, newestPositive, newerNegative, oldPositive]
  ]) {
    const reduced = reduceRelayHealth(statements, { now: f.clock.now, roster: f.roster })
    t.is(reduced.get(oldPositive.relayId).issuedAt, newestPositive.issuedAt, 'strictly newest positive restores the relay')
    t.ok(evaluateRelayQuorum({ roster: f.roster, relayHealth: statements, catalogue: f.catalogue, now: f.clock.now }).ok)
  }

  const equivocatedPositive = makeHealth(f, 0, {
    issuedAt: f.clock.now + 1,
    healthy: true,
    discoveryCapable: true,
    nonce: 'c3'.repeat(32)
  })
  const equivocatedNegative = makeHealth(f, 0, {
    issuedAt: f.clock.now + 1,
    healthy: false,
    discoveryCapable: false,
    nonce: 'c4'.repeat(32)
  })
  f.clock.now += 1
  for (const statements of [
    [equivocatedPositive, equivocatedNegative, otherPositive],
    [otherPositive, equivocatedNegative, equivocatedPositive]
  ]) {
    t.absent(reduceRelayHealth(statements, { now: f.clock.now, roster: f.roster }).get(oldPositive.relayId), 'equal-position equivocation removes authority')
    t.is(evaluateRelayQuorum({ roster: f.roster, relayHealth: statements, catalogue: f.catalogue, now: f.clock.now }).reason, 'relay-quorum-unavailable')
  }
  await stopAll(f)
})

test('absence and rotation public verification use the same newest-health reduction', async t => {
  const f = await fixture({ authorityCount: 4 })
  const certified = await certifiedContext(f)
  const certificate = createAbsenceCertificate(certified.request, certified.attestations.slice(0, 2), verifyOpts(f, certified.health))
  const signer = certified.attestations[0].relayId
  const signerIndex = f.relayIds.indexOf(signer)
  const newerNegative = makeHealth(f, signerIndex, {
    issuedAt: f.clock.now + 1,
    healthy: false,
    discoveryCapable: false,
    nonce: 'd1'.repeat(32)
  })
  const newerPositive = makeHealth(f, signerIndex, {
    issuedAt: f.clock.now + 2,
    healthy: true,
    discoveryCapable: true,
    nonce: 'd2'.repeat(32)
  })
  f.clock.now += 2
  for (const health of [
    [...certified.health, newerNegative],
    [newerNegative, ...certified.health].reverse()
  ]) {
    t.is(verifyAbsenceCertificate(certificate, verifyOpts(f, health)).reason, 'relay-health-required', 'newest negative invalidates an older positive signer')
  }
  for (const health of [
    [...certified.health, newerNegative, newerPositive],
    [newerPositive, newerNegative, ...certified.health].reverse()
  ]) {
    t.ok(verifyAbsenceCertificate(certificate, verifyOpts(f, health)).ok, 'newest positive restores certificate verification')
  }

  const samePositionPositive = makeHealth(f, signerIndex, {
    issuedAt: f.clock.now + 1,
    healthy: true,
    discoveryCapable: true,
    nonce: 'd3'.repeat(32)
  })
  const samePositionNegative = makeHealth(f, signerIndex, {
    issuedAt: f.clock.now + 1,
    healthy: false,
    discoveryCapable: false,
    nonce: 'd4'.repeat(32)
  })
  f.clock.now += 1
  for (const health of [
    [...certified.health, samePositionPositive, samePositionNegative],
    [samePositionNegative, ...certified.health, samePositionPositive].reverse()
  ]) {
    t.is(verifyAbsenceCertificate(certificate, verifyOpts(f, health)).reason, 'relay-health-required', 'equal-position equivocation cannot authorize absence')
  }

  const prepared = await prepareRotation(f, 'd5'.repeat(32))
  const replacementIndex = f.relayIds.indexOf(prepared.request.replacementRelayId)
  const replacementNegative = makeHealth(f, replacementIndex, {
    issuedAt: f.clock.now + 1,
    healthy: false,
    discoveryCapable: false,
    nonce: 'd6'.repeat(32)
  })
  const replacementPositive = makeHealth(f, replacementIndex, {
    issuedAt: f.clock.now + 2,
    healthy: true,
    discoveryCapable: true,
    nonce: 'd7'.repeat(32)
  })
  f.clock.now += 2
  for (const health of [
    [...prepared.health, replacementNegative],
    [replacementNegative, ...prepared.health].reverse()
  ]) {
    t.exception(() => createRotationRequest({
      roster: f.roster,
      catalogue: f.catalogue,
      config: f.config,
      relayHealth: health,
      nonce: 'd8'.repeat(32)
    }, { now: f.clock.now }), /not healthy and discovery-capable/, 'newest negative cannot be selected as replacement')
  }
  for (const health of [
    [...prepared.health, replacementNegative, replacementPositive],
    [replacementPositive, replacementNegative, ...prepared.health].reverse()
  ]) {
    t.is(createRotationRequest({
      roster: f.roster,
      catalogue: f.catalogue,
      config: f.config,
      relayHealth: health,
      nonce: 'd9'.repeat(32)
    }, { now: f.clock.now }).replacementHealthFingerprint, artifactFingerprint(replacementPositive), 'newest positive is the authoritative replacement')
  }
  const replacementEquivocation = makeHealth(f, replacementIndex, {
    issuedAt: f.clock.now + 1,
    healthy: false,
    discoveryCapable: false,
    nonce: 'da'.repeat(32)
  })
  const replacementEquivocationPeer = makeHealth(f, replacementIndex, {
    issuedAt: f.clock.now + 1,
    healthy: true,
    discoveryCapable: true,
    nonce: 'db'.repeat(32)
  })
  f.clock.now += 1
  for (const health of [
    [...prepared.health, replacementEquivocation, replacementEquivocationPeer],
    [replacementEquivocationPeer, ...prepared.health, replacementEquivocation].reverse()
  ]) {
    t.exception(() => createRotationRequest({
      roster: f.roster,
      catalogue: f.catalogue,
      config: f.config,
      relayHealth: health,
      nonce: 'dc'.repeat(32)
    }, { now: f.clock.now }), /not healthy and discovery-capable/, 'equivocating replacement fails closed')
  }
  await stopAll(f)
})

test('Node and Bare relay absence health probes require runtime-owned discovery readiness', async t => {
  const now = Date.now()
  const healthyMonitor = {
    opts: { checkInterval: 30_000 },
    isRunning: () => true,
    getStatus: () => ({ healthy: true, lastCheck: now, checks: { swarm: { ok: true } } })
  }
  const node = {
    running: true,
    _relayAbsenceStopping: false,
    swarm: { destroyed: false },
    _relayDiscoveryFlushed: true,
    _relayDiscoveryFlushedAt: now,
    _hasRelayServerAnnouncement: () => true,
    _flushDhtForStartup: async () => true,
    healthMonitor: healthyMonitor
  }
  t.ok((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'Node signs positive only from a fresh runtime-owned monitor sample')
  node.healthMonitor = null
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'missing Node monitor fails closed')
  node.healthMonitor = { ...healthyMonitor, isRunning: () => false }
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'stopped Node monitor fails closed')
  node.healthMonitor = { ...healthyMonitor, getStatus: () => ({ healthy: false, lastCheck: now, checks: { swarm: { ok: true } } }) }
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'unhealthy Node monitor fails closed')
  node.healthMonitor = { ...healthyMonitor, getStatus: () => ({ healthy: true, lastCheck: 'now', checks: {} }) }
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'malformed Node monitor result fails closed')
  node.healthMonitor = { ...healthyMonitor, getStatus: () => ({ healthy: true, lastCheck: now - 120_000, checks: { swarm: { ok: true } } }) }
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'stale Node monitor sample fails closed')
  node.healthMonitor = { ...healthyMonitor, getStatus: () => { throw new Error('probe failed') } }
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'throwing Node monitor fails closed')
  node.healthMonitor = healthyMonitor
  node._relayDiscoveryFlushed = false
  node._relayDiscoveryFlushedAt = 0
  node._flushDhtForStartup = async () => false
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'unflushed Node announcement fails closed')
  let nodeReprobes = 0
  node._relayDiscoveryFlushed = true
  node._relayDiscoveryFlushedAt = now - 10_001
  node._flushDhtForStartup = async () => { nodeReprobes++; return false }
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'expired Node discovery readiness is re-probed and fails closed')
  t.is(nodeReprobes, 1, 'Node does not latch a historical successful discovery flush')
  let nodeJoined = true
  node._relayDiscoveryFlushed = false
  node._relayDiscoveryFlushedAt = 0
  node._hasRelayServerAnnouncement = () => nodeJoined
  node._flushDhtForStartup = async () => { nodeJoined = false; return true }
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'Node rechecks announcement ownership after an in-flight flush')
  node._hasRelayServerAnnouncement = () => true
  node._relayDiscoveryFlushed = true
  node._relayDiscoveryFlushedAt = now
  node.running = false
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'stopped Node fails closed')
  node.running = true
  node.swarm.destroyed = true
  t.absent((await RelayNode.prototype.getRelayAbsenceHealth.call(node)).healthy, 'destroyed Node swarm fails closed')

  const bare = {
    running: true,
    _relayAbsenceStopping: false,
    swarm: { destroyed: false },
    _relayDiscoveryFlushed: true,
    _relayDiscoveryFlushedAt: now,
    _hasRelayServerAnnouncement: () => true,
    _flushRelayDiscovery: async () => true
  }
  t.ok((await BareRelay.prototype.getRelayAbsenceHealth.call(bare)).healthy, 'Bare positive requires its server announcement')
  let bareReprobes = 0
  bare._relayDiscoveryFlushedAt = now - 10_001
  bare._flushRelayDiscovery = async () => { bareReprobes++; return false }
  t.absent((await BareRelay.prototype.getRelayAbsenceHealth.call(bare)).healthy, 'expired Bare discovery readiness is re-probed and fails closed')
  t.is(bareReprobes, 1, 'Bare does not latch a historical successful discovery flush')
  let bareJoined = true
  bare._relayDiscoveryFlushed = false
  bare._relayDiscoveryFlushedAt = 0
  bare._hasRelayServerAnnouncement = () => bareJoined
  bare._flushRelayDiscovery = async () => { bareJoined = false; return true }
  t.absent((await BareRelay.prototype.getRelayAbsenceHealth.call(bare)).healthy, 'Bare rechecks announcement ownership after an in-flight flush')
  bare._hasRelayServerAnnouncement = () => true
  bare._relayDiscoveryFlushed = true
  bare._relayDiscoveryFlushedAt = now
  bare._hasRelayServerAnnouncement = () => false
  t.absent((await BareRelay.prototype.getRelayAbsenceHealth.call(bare)).healthy, 'missing Bare announcement fails closed')
  bare._hasRelayServerAnnouncement = () => true
  bare.swarm.destroyed = true
  t.absent((await BareRelay.prototype.getRelayAbsenceHealth.call(bare)).healthy, 'destroyed Bare swarm fails closed')
})

test('relay health signing never turns missing, throwing, malformed, or negative probes positive', async t => {
  const f = await fixture()
  const node = {}
  const authority = new RelayAbsenceAuthority({
    keyPair: f.relays[0],
    persistence: createMemoryRelayAbsencePersistence(),
    now: () => f.clock.now
  })
  await authority.start({ node })
  const service = new PokerApp({ absenceAuthority: authority })
  t.ok(service.manifest().capabilities.includes('getRelayAbsenceHealth'), 'dedicated service API is advertised on Node and Bare service transports')
  t.ok((await authority.configure({ config: f.config, catalogue: f.catalogue })).ok)

  const missing = await authority.createHealth({ tableKey: f.config.tableKey })
  t.ok(missing.ok)
  t.absent(missing.health.healthy, 'missing server probe signs only a negative statement')

  f.clock.now++
  node.getRelayAbsenceHealth = async () => { throw new Error('probe failure') }
  const throwing = await authority.createHealth({ tableKey: f.config.tableKey })
  t.ok(throwing.ok)
  t.absent(throwing.health.healthy, 'throwing server probe signs only a negative statement')

  f.clock.now++
  node.getRelayAbsenceHealth = async () => ({ healthy: 'yes', discoveryCapable: true })
  const malformed = await authority.createHealth({ tableKey: f.config.tableKey })
  t.ok(malformed.ok)
  t.absent(malformed.health.healthy, 'malformed server probe signs only a negative statement')

  f.clock.now++
  node.getRelayAbsenceHealth = async () => ({ healthy: false, discoveryCapable: false })
  const stopped = await authority.createHealth({ tableKey: f.config.tableKey })
  t.ok(stopped.ok)
  t.absent(stopped.health.discoveryCapable, 'negative runtime readiness cannot advertise discovery')

  f.clock.now++
  node.getRelayAbsenceHealth = async () => ({ healthy: true, discoveryCapable: true })
  const positive = await authority.createHealth({ tableKey: f.config.tableKey })
  t.ok(positive.ok)
  t.ok(positive.health.healthy, 'only a validated positive server result signs positive')
  t.is((await authority.createHealth({ tableKey: f.config.tableKey, healthy: true })).reason, 'caller-health-override', 'caller cannot inject health status')
  await authority.stop()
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
    rotationGraceMs: opts.rotationGraceMs,
    issuedAt: clock.now,
    expiresAt: clock.now + 6 * 60 * 60 * 1000,
    nonce: '11'.repeat(32)
  }, table, catalogue, { now: clock.now })
  const roster = relayRoster(config)
  const persistences = []
  const authorities = []
  const count = opts.authorityCount || 3
  for (let i = 0; i < count; i++) {
    const persistence = typeof opts.persistenceFactory === 'function'
      ? opts.persistenceFactory(i)
      : createMemoryRelayAbsencePersistence()
    const authority = new RelayAbsenceAuthority({
      keyPair: relays[i],
      persistence,
      now: () => clock.now,
      healthProbe: healthyProbe,
      tableMember: (_tableKey, playerId) => playerId === keyHex(player),
      maxLeaseStreams: opts.maxLeaseStreams,
      maxRetained: opts.maxRetained
    })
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

async function prepareFastRotation (f, removeRelayId, nonceByte, requestTtlMs) {
  const removeIndex = f.relayIds.indexOf(removeRelayId)
  if (removeIndex === -1) throw new Error('fixture removal relay is unknown')
  const health = f.relays.map((_, index) => makeHealth(f, index, {
    expiresAt: f.clock.now + (index === removeIndex ? 1 : 30_000),
    nonce: (nonceByte + index).toString(16).padStart(2, '0').repeat(32)
  }))
  for (const authority of f.authorities) {
    for (const statement of health) {
      const observed = await authority.observeHealth({ health: statement })
      if (!observed.ok) throw new Error('fixture observe failed: ' + observed.reason)
    }
  }
  f.clock.now += 2
  const request = createRotationRequest({
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: health,
    expiresAt: f.clock.now + requestTtlMs,
    nonce: (nonceByte + 4).toString(16).padStart(2, '0').repeat(32)
  }, { now: f.clock.now })
  return {
    health,
    removedHealth: health.find(item => item.relayId === removeRelayId),
    replacementHealth: health.find(item => item.relayId === request.replacementRelayId),
    request
  }
}

async function activatePreparedRotation (f, prepared) {
  const approvals = []
  for (const authority of f.authorities) {
    if (!f.roster.relayIds.includes(authority.relayId) || authority.relayId === prepared.request.removeRelayId) continue
    const approved = await authority.approveRotation({ request: prepared.request })
    if (!approved.ok) throw new Error('fixture rotation approval failed: ' + approved.reason)
    approvals.push(approved.approval)
  }
  const certificate = createRotationCertificate(
    prepared.request,
    prepared.removedHealth,
    prepared.replacementHealth,
    approvals,
    {
      now: f.clock.now,
      roster: f.roster,
      catalogue: f.catalogue,
      config: f.config,
      relayHealth: prepared.health
    }
  )
  if (certificate?.ok === false) throw new Error('fixture rotation certificate failed: ' + certificate.reason)
  const verified = verifyRotationCertificate(certificate, {
    now: f.clock.now,
    roster: f.roster,
    catalogue: f.catalogue,
    config: f.config,
    relayHealth: prepared.health
  })
  if (!verified.ok) throw new Error('fixture rotation verification failed: ' + verified.reason)
  for (const authority of f.authorities) {
    const applied = await authority.applyRotation({ certificate })
    if (!applied.ok) throw new Error('fixture rotation apply failed: ' + applied.reason)
  }
  f.roster = verified.roster
  return { ...prepared, approvals, certificate, roster: verified.roster }
}

function makeHealth (f, index, fields = {}) {
  const issuedAt = fields.issuedAt ?? f.clock.now
  return createRelayHealth({
    ...f.roster,
    relayBootEpoch: fields.relayBootEpoch ?? f.authorities[index].bootEpoch,
    healthy: fields.healthy ?? true,
    discoveryCapable: fields.discoveryCapable ?? true,
    issuedAt,
    expiresAt: fields.expiresAt ?? (issuedAt + 30_000),
    nonce: fields.nonce
  }, f.relays[index], { now: issuedAt })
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
    configFingerprint: artifactFingerprint(f.config),
    relayId: f.relayIds[index],
    relayBootEpoch: fields.relayBootEpoch ?? f.authorities[index].bootEpoch,
    graceMs: fields.graceMs ?? f.config.graceMs,
    issuedAt,
    expiresAt: fields.expiresAt ?? (issuedAt + 10_000),
    nonce: fields.nonce ?? '22'.repeat(32)
  }, fields.playerKeyPair || f.player, { now: issuedAt, config: f.config })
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
    config: f.config,
    relayHealth,
    certificateTtlMs: f.config.certificateTtlMs
  }
}

function uncheckedAbsenceCertificate (request, attestations) {
  const artifact = {
    domain: 'hiverelay.p2poker.relay-absence.v2',
    version: 2,
    kind: 'absence-certificate',
    request,
    attestations: attestations.slice().sort((a, b) => a.relayId.localeCompare(b.relayId)),
    fingerprint: ''
  }
  artifact.fingerprint = artifactFingerprint({ ...artifact, fingerprint: undefined })
  return artifact
}

function tableMemberFor (f) {
  return (_tableKey, playerId) => playerId === keyHex(f.player)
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

function resignState (snapshot, relayKeyPair) {
  delete snapshot.signature
  const signature = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(
    signature,
    b4a.from(hashRelayAbsenceValue(snapshot), 'hex'),
    relayKeyPair.secretKey
  )
  snapshot.signature = b4a.toString(signature, 'hex')
  return snapshot
}

function healthyProbe () {
  return { healthy: true, discoveryCapable: true }
}

function controlledPersistence () {
  const backing = createMemoryRelayAbsencePersistence()
  let held = null
  return {
    load: () => backing.load(),
    async save (snapshot) {
      if (held) {
        const current = held
        held = null
        current.started()
        await current.release
      }
      await backing.save(snapshot)
    },
    holdNext () {
      let started
      let release
      const startedPromise = new Promise(resolve => { started = resolve })
      const releasePromise = new Promise(resolve => { release = resolve })
      held = { started, release: releasePromise }
      return { started: startedPromise, release }
    },
    snapshot: () => backing.snapshot()
  }
}
