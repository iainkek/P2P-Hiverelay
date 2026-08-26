import test from 'brittle'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import { fork } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  RELAY_ABSENCE_DEFAULT_GRACE_MS,
  artifactFingerprint,
  computeActiveRelayRosterHash,
  createAbsenceCertificate,
  createAbsenceRequest,
  createLivenessLease,
  createRotationCertificate,
  createRotationRequest,
  createSignedAbsenceConfig,
  createSignedRelayCatalogue,
  verifyAbsenceCertificate
} from 'p2p-hiverelay-client/relay-absence.js'

const WORKER = fileURLToPath(new URL('../fixtures/relay-absence-process.js', import.meta.url))
const START = 1_910_000_000_000

test('three relay processes: one partition/outage still certifies while fewer than two pauses', async t => {
  const cluster = await createCluster(3)
  try {
    const injected = await cluster.processes[0].call('publishRelayHealth', {
      tableKey: cluster.config.tableKey,
      healthy: false,
      discoveryCapable: false
    })
    t.is(injected.reason, 'caller-health-override', 'RPC callers cannot inject relay health state')
    const published = await cluster.processes[0].call('publishCurrentRelayHealth', {
      tableKey: cluster.config.tableKey
    })
    t.ok(published.ok, 'relay publishes only its internal probe result')
    const current = await cluster.processes[0].call('getCurrentRelayHealth', {
      tableKey: cluster.config.tableKey
    })
    t.is(current.health.healthy, true)
    t.is(current.health.discoveryCapable, true)
    const leases = makeLeases(cluster, 0)
    for (let i = 0; i < 3; i++) t.ok((await cluster.processes[i].call('announceLivenessLease', { lease: leases[i] })).ok)
    const request = createAbsenceRequest(leases[0], {
      now: cluster.now + 1,
      roster: cluster.roster,
      certificateTtlMs: cluster.config.certificateTtlMs,
      nonce: '71'.repeat(32)
    })
    await setClusterNow(cluster, request.issuedAtBoundary)

    // Relay 2 is partitioned: only relay 0/1 exchange fresh health. The two
    // connected relays still meet the fixed threshold; no peer ballot exists.
    const health01 = await refreshHealth(cluster, [0, 1], [0, 1])
    const attestations = []
    for (const index of [0, 1]) {
      const out = await cluster.processes[index].call('requestAbsenceAttestation', { request })
      t.ok(out.ok, `connected relay ${index} attests`)
      attestations.push(out.attestation)
    }
    const certificate = createAbsenceCertificate(request, attestations, verifyOpts(cluster, health01))
    t.ok(verifyAbsenceCertificate(certificate, verifyOpts(cluster, health01)).ok, '2-of-3 survives one partition')

    await cluster.processes[2].crash()
    await cluster.processes[1].crash()
    cluster.now += 31_000
    await cluster.processes[0].setNow(cluster.now)
    await cluster.processes[0].call('publishRelayHealth', { tableKey: cluster.config.tableKey })
    const status = await cluster.processes[0].call('getRelayRoster', { tableKey: cluster.config.tableKey })
    t.is(status.reason, 'relay-quorum-unavailable')
    t.is(status.paused, true, 'one remaining relay never weakens threshold')
  } finally {
    await destroyCluster(cluster)
  }
})

test('three relay processes: persisted restart rejects stale boot/sequence and stale certificates', async t => {
  const cluster = await createCluster(3)
  try {
    const leases0 = makeLeases(cluster, 0)
    for (let i = 0; i < 3; i++) t.ok((await cluster.processes[i].call('announceLivenessLease', { lease: leases0[i] })).ok)
    const preRestartRequest = createAbsenceRequest(leases0[0], {
      now: cluster.now + 1,
      roster: cluster.roster,
      certificateTtlMs: cluster.config.certificateTtlMs,
      nonce: '75'.repeat(32)
    })
    await setClusterNow(cluster, preRestartRequest.issuedAtBoundary)
    const preRestartHealth = await refreshHealth(cluster, [0, 1, 2], [0, 1, 2])
    const preRestartAttestations = []
    for (const index of [0, 1]) {
      preRestartAttestations.push((await cluster.processes[index].call('requestAbsenceAttestation', {
        request: preRestartRequest
      })).attestation)
    }
    const preRestartCertificate = createAbsenceCertificate(
      preRestartRequest,
      preRestartAttestations,
      verifyOpts(cluster, preRestartHealth)
    )
    const oldBoot = cluster.processes[1].bootEpoch
    await cluster.processes[1].crash()
    cluster.processes[1] = await spawnRelay(3, cluster.storagePaths[1], cluster.now + 1_000)
    cluster.now += 1_000
    await createPokerTable(cluster.processes[1], cluster)
    t.is(cluster.processes[1].bootEpoch, oldBoot + 1, 'relay boot epoch advances across a real process restart')
    t.is(
      (await cluster.processes[1].call('retainAbsenceCertificate', { certificate: preRestartCertificate })).reason,
      'stale-relay-boot-epoch',
      'boot 2 rejects its own boot 1 absence signature before publishing replacement health'
    )
    t.is((await cluster.processes[1].call('announceLivenessLease', { lease: leases0[1] })).reason, 'expired')

    const sameSeq = createLease(cluster, 1, 0, cluster.now, cluster.processes[1].bootEpoch, '72'.repeat(32))
    t.is((await cluster.processes[1].call('announceLivenessLease', { lease: sameSeq })).reason, 'stale-lease-sequence')
    const leases1 = [0, 1, 2].map(index => createLease(
      cluster,
      index,
      1,
      cluster.now,
      cluster.processes[index].bootEpoch,
      '73'.repeat(32)
    ))
    for (let i = 0; i < 3; i++) t.ok((await cluster.processes[i].call('announceLivenessLease', { lease: leases1[i] })).ok)
    const request = createAbsenceRequest(leases1[0], {
      now: cluster.now + 1,
      roster: cluster.roster,
      certificateTtlMs: cluster.config.certificateTtlMs,
      nonce: '74'.repeat(32)
    })
    await setClusterNow(cluster, request.issuedAtBoundary)
    let health = await refreshHealth(cluster, [0, 1, 2], [0, 1, 2])
    const attestations = []
    for (const index of [0, 1]) attestations.push((await cluster.processes[index].call('requestAbsenceAttestation', { request })).attestation)
    const certificate = createAbsenceCertificate(request, attestations, verifyOpts(cluster, health))
    t.ok(verifyAbsenceCertificate(certificate, verifyOpts(cluster, health)).ok, 'restarted relay rejoins with new boot-bound evidence')

    await cluster.processes[1].crash()
    cluster.processes[1] = await spawnRelay(3, cluster.storagePaths[1], cluster.now + 1)
    cluster.now += 1
    await createPokerTable(cluster.processes[1], cluster)
    const newestHealth = (await cluster.processes[1].call('publishRelayHealth', { tableKey: cluster.config.tableKey })).health
    health = health.filter(item => item.relayId !== newestHealth.relayId).concat(newestHealth)
    t.is(verifyAbsenceCertificate(certificate, verifyOpts(cluster, health)).reason, 'stale-relay-boot-epoch', 'pre-restart certificate cannot cross the new boot epoch')
  } finally {
    await destroyCluster(cluster)
  }
})

test('three relay processes: surviving quorum rotates outage to approved replacement and converges atomically', async t => {
  const cluster = await createCluster(3)
  try {
    const removedId = cluster.relayIds[2]
    const initialHealth = await refreshHealth(cluster, [0, 1, 2], [0, 1, 2])
    const removedHealth = initialHealth.find(item => item.relayId === removedId)
    await cluster.processes[2].crash()
    cluster.processes[2] = await spawnRelay(5, cluster.storagePaths[3], cluster.now)
    t.is(cluster.processes[2].relayId, cluster.relayIds[3], 'approved replacement process starts')
    await createPokerTable(cluster.processes[2], cluster)
    t.ok((await cluster.processes[2].call('configureRelayAbsence', {
      config: cluster.config,
      catalogue: cluster.catalogue
    })).ok)
    t.ok((await cluster.processes[2].call('observeRelayHealth', { health: removedHealth })).ok)
    cluster.now += 31_000
    await setClusterNow(cluster, cluster.now)
    await refreshHealth(cluster, [0, 1, 2], [0, 1, 2])
    cluster.now += cluster.config.rotationGraceMs
    await setClusterNow(cluster, cluster.now)
    const freshHealth = await refreshHealth(cluster, [0, 1, 2], [0, 1, 2])
    const health = [removedHealth, ...freshHealth]
    const request = createRotationRequest({
      roster: cluster.roster,
      catalogue: cluster.catalogue,
      config: cluster.config,
      relayHealth: health,
      nonce: '81'.repeat(32)
    }, { now: cluster.now })
    const replacementHealth = health.find(item => item.relayId === request.replacementRelayId)
    const approvals = []
    for (const index of [0, 1]) {
      const out = await cluster.processes[index].call('approveRelayRotation', { request })
      t.ok(out.ok, `survivor ${index} approves`)
      approvals.push(out.approval)
    }
    const certificate = createRotationCertificate(request, removedHealth, replacementHealth, approvals, {
      now: cluster.now,
      roster: cluster.roster,
      catalogue: cluster.catalogue,
      config: cluster.config,
      relayHealth: health
    })
    t.is(certificate.request.tableKey, cluster.config.tableKey, 'rotation preserves table identity')
    for (const relay of cluster.processes) t.ok((await relay.call('applyRelayRotation', { certificate })).ok)
    cluster.roster = {
      tableKey: request.tableKey,
      relayRosterSeq: request.nextRelayRosterSeq,
      activeRelayRosterHash: request.nextActiveRelayRosterHash,
      relayEpoch: request.nextRelayEpoch,
      relayIds: request.nextRelayIds
    }

    // Old-epoch material is rejected immediately, before any new health is
    // accepted. Fresh health for the new tuple then converges all three.
    const oldLease = makeLeases({ ...cluster, roster: relayRoster(cluster.config) }, 0)[0]
    t.is((await cluster.processes[0].call('announceLivenessLease', { lease: oldLease })).reason, 'stale-roster-epoch')
    cluster.now += 1
    await setClusterNow(cluster, cluster.now)
    await refreshHealth(cluster, [0, 1, 2], [0, 1, 2])
    for (const relay of cluster.processes) {
      const status = await relay.call('getRelayRoster', { tableKey: cluster.config.tableKey })
      t.ok(status.ok, 'rotated three-process roster has quorum')
      t.alike(status.roster, cluster.roster, 'relay converged to the same tuple')
    }
  } finally {
    await destroyCluster(cluster)
  }
})

test('five relay processes: simultaneous competing replacements lock one successor across restart', async t => {
  const cluster = await createCluster(5)
  try {
    const removedId = cluster.relayIds[2]
    const initial = await refreshHealth(cluster, [0, 1, 2, 3, 4], [0, 1, 2, 3, 4])
    const removedHealth = initial.find(item => item.relayId === removedId)
    cluster.now += 31_000
    await setClusterNow(cluster, cluster.now)
    await refreshHealth(cluster, [0, 1, 3, 4], [0, 1, 2, 3, 4])
    cluster.now += cluster.config.rotationGraceMs
    await setClusterNow(cluster, cluster.now)
    const fresh = await refreshHealth(cluster, [0, 1, 3, 4], [0, 1, 2, 3, 4])
    const health = [removedHealth, ...fresh]
    const request = createRotationRequest({
      roster: cluster.roster,
      catalogue: cluster.catalogue,
      config: cluster.config,
      relayHealth: health,
      nonce: '82'.repeat(32)
    }, { now: cluster.now })
    t.is(request.replacementRelayId, cluster.relayIds[3], 'signed priority policy selects the highest-priority standby')

    const competingReplacementId = cluster.relayIds[4]
    const competingIds = cluster.roster.relayIds
      .filter(id => id !== request.removeRelayId)
      .concat(competingReplacementId)
      .sort()
    const competing = {
      ...request,
      replacementRelayId: competingReplacementId,
      nextRelayIds: competingIds,
      nextActiveRelayRosterHash: computeActiveRelayRosterHash(cluster.config.tableKey, competingIds, cluster.catalogue),
      replacementHealthFingerprint: artifactFingerprint(health.find(item => item.relayId === competingReplacementId)),
      nonce: '83'.repeat(32)
    }

    const approvals = []
    for (const index of [0, 1]) {
      const [chosen, rejected] = await Promise.all([
        cluster.processes[index].call('approveRelayRotation', { request }),
        cluster.processes[index].call('approveRelayRotation', { request: competing })
      ])
      t.ok(chosen.ok, `survivor ${index} locks the deterministic successor`)
      t.is(rejected.reason, 'conflicting-successor', `survivor ${index} rejects the competing replacement`)
      approvals.push(chosen.approval)
    }

    const oldBoot = cluster.processes[0].bootEpoch
    await cluster.processes[0].crash()
    cluster.processes[0] = await spawnRelay(2, cluster.storagePaths[0], cluster.now + 1)
    cluster.now += 1
    await createPokerTable(cluster.processes[0], cluster)
    t.is(cluster.processes[0].bootEpoch, oldBoot + 1, 'locked survivor restarts at a new boot')
    t.is(
      (await cluster.processes[0].call('approveRelayRotation', { request: competing })).reason,
      'conflicting-successor',
      'the exact current-tuple lock rejects the competing successor after restart'
    )

    const staleCertificate = createRotationCertificate(
      request,
      removedHealth,
      health.find(item => item.relayId === request.replacementRelayId),
      approvals,
      {
        now: cluster.now,
        roster: cluster.roster,
        catalogue: cluster.catalogue,
        config: cluster.config,
        relayHealth: health
      }
    )
    t.is(
      (await cluster.processes[0].call('applyRelayRotation', { certificate: staleCertificate })).reason,
      'stale-relay-boot-epoch',
      'boot 2 rejects its own boot 1 rotation vote before health refresh'
    )

    // Let the original signed request expire before recovering. The durable
    // lock must retain only its chosen successor, not make the expired request
    // immortal. Both survivors refresh current health and sign a fresh request
    // for that same deterministic successor.
    cluster.now = request.expiresAt + 1
    await setClusterNow(cluster, cluster.now)
    const refreshed = await refreshHealth(cluster, [0, 1, 3, 4], [0, 1, 2, 3, 4])
    const currentHealth = [removedHealth, ...refreshed]
    const staleEvidenceRequest = {
      ...request,
      issuedAt: cluster.now,
      expiresAt: cluster.now + 30_000,
      nonce: '84'.repeat(32)
    }
    t.is(
      (await cluster.processes[0].call('approveRelayRotation', { request: staleEvidenceRequest })).reason,
      'fingerprint-mismatch',
      'locked successor cannot renew against expired replacement health'
    )
    const renewedRequest = createRotationRequest({
      roster: cluster.roster,
      catalogue: cluster.catalogue,
      config: cluster.config,
      relayHealth: currentHealth,
      nonce: '85'.repeat(32)
    }, { now: cluster.now })
    t.is(renewedRequest.replacementRelayId, request.replacementRelayId, 'fresh evidence resolves to the durable successor lock')
    const refreshedApproval = await cluster.processes[0].call('approveRelayRotation', { request: renewedRequest })
    t.ok(refreshedApproval.ok, 'restarted survivor signs current same-successor evidence after request TTL')
    const idempotentApproval = await cluster.processes[1].call('approveRelayRotation', { request: renewedRequest })
    t.ok(idempotentApproval.ok, 'other survivor renews the same locked successor after request TTL')
    t.is(
      (await cluster.processes[0].call('approveRelayRotation', { request })).reason,
      'active-request-conflict',
      'delayed expired delivery cannot replace the live renewed request'
    )
    const certificate = createRotationCertificate(
      renewedRequest,
      removedHealth,
      currentHealth.find(item => item.relayId === renewedRequest.replacementRelayId),
      [refreshedApproval.approval, idempotentApproval.approval],
      {
        now: cluster.now,
        roster: cluster.roster,
        catalogue: cluster.catalogue,
        config: cluster.config,
        relayHealth: currentHealth
      }
    )
    for (const relay of cluster.processes) {
      const applied = await relay.call('applyRelayRotation', { certificate })
      t.ok(applied.ok, 'all processes apply only the locked successor')
      t.is(applied.roster.activeRelayRosterHash, renewedRequest.nextActiveRelayRosterHash)
    }
  } finally {
    await destroyCluster(cluster)
  }
})

async function createCluster (processCount) {
  const root = await mkdtemp(join(tmpdir(), 'hiverelay-absence-process-'))
  const table = keyPair(1)
  const player = keyPair(30)
  const relays = [keyPair(2), keyPair(3), keyPair(4), keyPair(5), keyPair(6)]
  const relayIds = relays.map(keyHex)
  const catalogue = createSignedRelayCatalogue({
    catalogueSeq: 0,
    relays: relays.map((relay, index) => ({
      relayId: keyHex(relay),
      operatorId: `process-operator-${index}`,
      failureDomainId: `process-domain-${index}`,
      rotationPriority: 100 - index
    })),
    issuedAt: START,
    expiresAt: START + 6 * 60 * 60 * 1000,
    nonce: '90'.repeat(32)
  }, table, { now: START })
  const config = createSignedAbsenceConfig({
    relayIds: relayIds.slice(0, 3),
    issuedAt: START,
    expiresAt: START + 6 * 60 * 60 * 1000,
    nonce: '91'.repeat(32)
  }, table, catalogue, { now: START })
  const storagePaths = [0, 1, 2, 3, 4].map(index => join(root, `relay-${index}-state.json`))
  const processes = []
  for (let i = 0; i < processCount; i++) processes.push(await spawnRelay(i + 2, storagePaths[i], START))
  const cluster = {
    root,
    now: START,
    table,
    player,
    relays,
    relayIds,
    catalogue,
    config,
    roster: relayRoster(config),
    storagePaths,
    processes
  }
  for (const relay of processes) {
    await createPokerTable(relay, cluster)
    const configured = await relay.call('configureRelayAbsence', { config, catalogue })
    if (!configured.ok) throw new Error('process configure failed: ' + configured.reason)
  }
  return cluster
}

async function createPokerTable (relay, cluster) {
  await relay.call('createTable', {
    tableKey: cluster.config.tableKey,
    writers: [keyHex(cluster.player)]
  })
}

async function refreshHealth (cluster, producerIndexes, consumerIndexes) {
  const health = []
  for (const index of producerIndexes) {
    const result = await cluster.processes[index].call('publishRelayHealth', { tableKey: cluster.config.tableKey })
    if (!result.ok) throw new Error('process health failed: ' + result.reason)
    health.push(result.health)
  }
  for (const consumerIndex of consumerIndexes) {
    const consumer = cluster.processes[consumerIndex]
    for (const statement of health) {
      if (statement.relayId === consumer.relayId) continue
      const observed = await consumer.call('observeRelayHealth', { health: statement })
      if (!observed.ok) throw new Error('process observe failed: ' + observed.reason)
    }
  }
  return health
}

function makeLeases (cluster, leaseSeq) {
  return [0, 1, 2].map(index => createLease(
    cluster,
    index,
    leaseSeq,
    cluster.now,
    cluster.processes[index].bootEpoch,
    '92'.repeat(32)
  ))
}

function createLease (cluster, index, leaseSeq, issuedAt, relayBootEpoch, nonce) {
  return createLivenessLease({
    tableKey: cluster.config.tableKey,
    handId: 9,
    membershipEpoch: 4,
    sessionId: '93'.repeat(32),
    leaseSeq,
    relayRosterSeq: cluster.roster.relayRosterSeq,
    activeRelayRosterHash: cluster.roster.activeRelayRosterHash,
    relayEpoch: cluster.roster.relayEpoch,
    relayId: cluster.relayIds[index],
    relayBootEpoch,
    graceMs: RELAY_ABSENCE_DEFAULT_GRACE_MS,
    issuedAt,
    expiresAt: issuedAt + 10_000,
    nonce
  }, cluster.player, { now: issuedAt })
}

function verifyOpts (cluster, relayHealth) {
  return {
    now: cluster.now,
    roster: cluster.roster,
    catalogue: cluster.catalogue,
    relayHealth,
    certificateTtlMs: cluster.config.certificateTtlMs
  }
}

async function setClusterNow (cluster, now) {
  cluster.now = now
  await Promise.all(cluster.processes.filter(relay => relay.alive).map(relay => relay.setNow(now)))
}

async function spawnRelay (seedByte, persistencePath, now) {
  const child = fork(WORKER, [String(seedByte), persistencePath, String(now)], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  })
  let seq = 0
  const pending = new Map()
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('relay process ready timeout: ' + stderr)), 15_000)
    child.once('error', reject)
    child.on('message', message => {
      if (message?.type === 'ready') {
        clearTimeout(timer)
        resolve(message)
        return
      }
      if (message?.type !== 'response') return
      const waiter = pending.get(message.id)
      if (!waiter) return
      pending.delete(message.id)
      if (message.error) waiter.reject(new Error(message.error))
      else waiter.resolve(message.result)
    })
    child.once('exit', code => {
      clearTimeout(timer)
      for (const waiter of pending.values()) waiter.reject(new Error(`relay process exited ${code}: ${stderr}`))
      pending.clear()
    })
  })
  return {
    child,
    relayId: ready.relayId,
    bootEpoch: ready.relayBootEpoch,
    capabilities: ready.capabilities,
    alive: true,
    call (method, params = {}) {
      if (!this.alive) return Promise.reject(new Error('relay process is down'))
      const id = ++seq
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        child.send({ id, method, params })
      })
    },
    setNow (value) { return this.call('$setNow', { now: value }) },
    async stop () {
      if (!this.alive) return
      try { await this.call('$shutdown') } finally {
        this.alive = false
        await waitForExit(child)
      }
    },
    async crash () {
      if (!this.alive) return
      this.alive = false
      child.kill()
      await waitForExit(child)
    }
  }
}

async function destroyCluster (cluster) {
  if (!cluster) return
  await Promise.all(cluster.processes.map(relay => relay.stop().catch(() => {})))
  await rm(cluster.root, { recursive: true, force: true })
}

function waitForExit (child) {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve()
  return new Promise(resolve => child.once('exit', resolve))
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

function keyPair (byte) {
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, b4a.alloc(sodium.crypto_sign_SEEDBYTES, byte))
  return { publicKey, secretKey }
}

function keyHex (keyPair) {
  return b4a.toString(keyPair.publicKey, 'hex')
}
