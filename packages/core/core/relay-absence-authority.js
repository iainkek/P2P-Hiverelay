/**
 * Stateful relay-side authority for relay-absence protocol artifacts.
 *
 * Persistence is fail-closed and restart-safe: every successful mutation is
 * written atomically, the relay boot epoch increments before service, and
 * player lease high-water marks survive restarts. The persisted envelope is
 * signed by the relay identity so corrupt or foreign state cannot silently
 * weaken monotonic checks.
 */

import { chmod, readFile, writeFile, rename, mkdir, unlink } from 'fs/promises'
import { basename, dirname, join } from 'path'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import {
  RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS,
  RELAY_ABSENCE_PROTOCOL_VERSION,
  RelayAbsenceReplayGuard,
  absenceContextFingerprint,
  artifactFingerprint,
  createAbsenceAttestation,
  createRelayHealth,
  createRotationApproval,
  evaluateRelayQuorum,
  hashRelayAbsenceValue,
  redactRelayAbsenceResult,
  relayRosterTuple,
  verifyAbsenceCertificate,
  verifyAbsenceConfig,
  verifyAbsenceRequest,
  verifyLivenessLease,
  verifyRelayHealth,
  verifyRotationCertificate,
  verifyRotationRequest
} from './relay-absence.js'

export const RELAY_ABSENCE_STATE_VERSION = 1
export const RELAY_ABSENCE_STATE_FILE = 'poker-relay-absence-state.json'
export const RELAY_ABSENCE_MAX_RETAINED = 256

export class RelayAbsenceAuthority {
  constructor (opts = {}) {
    this.keyPair = opts.keyPair || null
    this.persistence = opts.persistence || null
    this.persistencePath = typeof opts.persistencePath === 'string' ? opts.persistencePath : null
    this.maxRetained = Number.isSafeInteger(opts.maxRetained) && opts.maxRetained > 0
      ? opts.maxRetained
      : RELAY_ABSENCE_MAX_RETAINED
    this._now = typeof opts.now === 'function' ? opts.now : Date.now
    this._log = typeof opts.log === 'function' ? opts.log : () => {}
    this.relayId = null
    this.bootEpoch = 0
    this.started = false
    this.tables = new Map()
  }

  async start (context = {}) {
    if (this.started) throw new Error('RelayAbsenceAuthority already started')
    this.keyPair = this.keyPair || context.node?.keyPair || context.node?.swarm?.keyPair || null
    requireKeyPair(this.keyPair)
    this.relayId = b4a.toString(this.keyPair.publicKey, 'hex').toLowerCase()
    if (!this.persistence) {
      const config = context.config && typeof context.config === 'object' ? context.config : {}
      const absence = config.relayAbsence && typeof config.relayAbsence === 'object' ? config.relayAbsence : {}
      const storagePath = typeof absence.storagePath === 'string'
        ? absence.storagePath
        : (typeof config.storage === 'string' ? config.storage : null)
      const persistencePath = this.persistencePath ||
        (typeof absence.persistencePath === 'string' ? absence.persistencePath : null) ||
        (storagePath ? join(storagePath, RELAY_ABSENCE_STATE_FILE) : null)
      this.persistence = persistencePath
        ? createJsonRelayAbsencePersistence(persistencePath)
        : createMemoryRelayAbsencePersistence()
    }
    const snapshot = await this.persistence.load()
    if (snapshot) this._hydrate(snapshot)
    this.bootEpoch++
    this.started = true
    try {
      await this._save()
    } catch (err) {
      this.started = false
      throw new Error('RelayAbsenceAuthority startup persistence failed: ' + message(err))
    }
    return Object.freeze({ ok: true, relayId: this.relayId, relayBootEpoch: this.bootEpoch })
  }

  async stop () {
    if (!this.started) return
    await this._save()
    this.started = false
  }

  async configure (args = {}) {
    this._assertStarted()
    const now = this._time(args.now)
    const checked = verifyAbsenceConfig(args.config, { catalogue: args.catalogue, now })
    if (!checked.ok) return diagnostic('configure', 'verify', checked.reason, { paused: true })
    const next = checked.config
    const existing = this.tables.get(next.tableKey)
    if (existing) {
      if (next.configSeq < existing.config.configSeq) return diagnostic('configure', 'sequence', 'stale-config', { paused: true })
      if (next.configSeq === existing.config.configSeq) {
        if (artifactFingerprint(next) === artifactFingerprint(existing.config)) {
          return { ok: true, configured: false, roster: existing.roster, relayBootEpoch: this.bootEpoch }
        }
        return diagnostic('configure', 'sequence', 'config-equivocation', { paused: true })
      }
      // A table-authority config update may refresh policy/catalogue but may
      // not bypass quorum rotation by changing the active roster tuple.
      if (!sameRoster(existing.roster, checked.roster)) return diagnostic('configure', 'roster', 'rotation-certificate-required', { paused: true })
    }
    const before = this._stateData()
    const record = existing || newTableRecord(next.tableKey)
    record.config = next
    record.catalogue = checked.catalogue
    record.roster = existing ? existing.roster : checked.roster
    this.tables.set(next.tableKey, record)
    const saved = await this._commitOrRollback(before, 'configure')
    if (!saved.ok) return saved
    return { ok: true, configured: true, roster: record.roster, relayBootEpoch: this.bootEpoch }
  }

  async createHealth (args = {}) {
    this._assertStarted()
    const now = this._time(args.now)
    const record = this._activeTable(args.tableKey, now)
    if (!record.ok) return record
    const health = createRelayHealth({
      ...record.record.roster,
      relayId: this.relayId,
      relayBootEpoch: this.bootEpoch,
      healthy: args.healthy !== false,
      discoveryCapable: args.discoveryCapable !== false,
      issuedAt: now,
      expiresAt: args.expiresAt ?? (now + RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS),
      nonce: args.nonce
    }, this.keyPair, { now })
    const observed = await this.observeHealth({ health, now })
    if (!observed.ok) return observed
    return { ok: true, health }
  }

  async observeHealth (args = {}) {
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.health?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    const checked = verifyRelayHealth(args.health, { now, roster: record.roster })
    if (!checked.ok) return diagnostic('relay-health', 'verify', checked.reason, { paused: true })
    const health = checked.artifact
    if (!record.catalogue.relays.some(relay => relay.relayId === health.relayId)) {
      return diagnostic('relay-health', 'catalogue', 'unknown-relay', { paused: true })
    }
    const prior = record.relayHealth.get(health.relayId)
    if (prior && (health.relayBootEpoch < prior.relayBootEpoch ||
        (health.relayBootEpoch === prior.relayBootEpoch && health.issuedAt <= prior.issuedAt))) {
      return diagnostic('relay-health', 'sequence', 'stale-relay-health', { paused: true })
    }
    const before = this._stateData()
    record.relayHealth.set(health.relayId, health)
    const saved = await this._commitOrRollback(before, 'relay-health')
    if (!saved.ok) return saved
    return { ok: true, relayId: health.relayId, relayBootEpoch: health.relayBootEpoch }
  }

  async acceptLease (args = {}) {
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.lease?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    if (!record.roster.relayIds.includes(this.relayId)) return diagnostic('liveness-lease', 'roster', 'relay-not-active', { paused: true })
    const checked = verifyLivenessLease(args.lease, {
      now,
      roster: record.roster,
      relayId: this.relayId,
      relayBootEpoch: this.bootEpoch,
      graceMs: record.config.graceMs,
      maxLeaseTtlMs: record.config.maxLeaseTtlMs
    })
    if (!checked.ok) return diagnostic('liveness-lease', 'verify', checked.reason, { paused: true })
    const lease = checked.artifact
    const key = leaseStreamKey(lease)
    const highWater = record.leaseHighWater.get(key)
    if (highWater != null && lease.leaseSeq <= highWater) {
      return diagnostic('liveness-lease', 'sequence', 'stale-lease-sequence', { paused: true })
    }
    const before = this._stateData()
    record.leaseHighWater.set(key, lease.leaseSeq)
    record.leases.set(key, lease)
    const saved = await this._commitOrRollback(before, 'liveness-lease')
    if (!saved.ok) return saved
    return {
      ok: true,
      leaseFingerprint: artifactFingerprint(lease),
      leaseSeq: lease.leaseSeq,
      expiresAt: lease.expiresAt,
      relayBootEpoch: this.bootEpoch
    }
  }

  async issueAbsenceAttestation (args = {}) {
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.request?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    if (!record.roster.relayIds.includes(this.relayId)) return diagnostic('absence', 'roster', 'relay-not-active', { paused: true })
    const checkedRequest = verifyAbsenceRequest(args.request, {
      now,
      roster: record.roster,
      graceMs: record.config.graceMs,
      certificateTtlMs: record.config.certificateTtlMs
    })
    if (!checkedRequest.ok) return checkedRequest
    const request = checkedRequest.request
    const requestFingerprint = artifactFingerprint(request)
    const retained = record.issuedAbsence.get(requestFingerprint)
    if (retained) {
      return diagnostic('absence', 'issuance', 'request-replay', {
        certificateFingerprint: requestFingerprint,
        paused: true
      })
    }
    const semanticContext = absenceContextFingerprint(request)
    for (const item of record.issuedAbsence.values()) {
      if (absenceContextFingerprint(item.attestation.request) === semanticContext) {
        return diagnostic('absence', 'issuance', 'absence-context-replay', {
          certificateFingerprint: item.attestation.requestFingerprint,
          paused: true
        })
      }
    }
    const key = leaseStreamKey(request)
    const lease = record.leases.get(key)
    if (!lease) return diagnostic('absence', 'lease', 'current-boot-lease-required', { paused: true })
    if (lease.relayBootEpoch !== this.bootEpoch) return diagnostic('absence', 'lease', 'stale-relay-boot-epoch', { paused: true })
    if (lease.leaseSeq !== request.leaseSeq || !leaseMatchesRequest(lease, request)) {
      return diagnostic('absence', 'lease', lease.leaseSeq > request.leaseSeq ? 'newer-valid-lease' : 'mixed-context', { paused: true })
    }
    if (now < request.issuedAtBoundary) return diagnostic('absence', 'boundary', 'early-issuance', { paused: true })
    let attestation
    try {
      attestation = createAbsenceAttestation(request, lease, this.keyPair, {
        relayBootEpoch: this.bootEpoch,
        issuedAt: now,
        expiresAt: request.expiresAt
      }, {
        now,
        roster: record.roster,
        graceMs: record.config.graceMs,
        maxLeaseTtlMs: record.config.maxLeaseTtlMs,
        certificateTtlMs: record.config.certificateTtlMs,
        allowExpired: true
      })
    } catch (err) {
      return diagnostic('absence', 'issuance', reason(err), { paused: true })
    }
    const before = this._stateData()
    record.issuedAbsence.set(requestFingerprint, { expiresAt: request.expiresAt, attestation })
    trimMap(record.issuedAbsence, this.maxRetained)
    const saved = await this._commitOrRollback(before, 'absence-issuance')
    if (!saved.ok) return saved
    return { ok: true, attestation, requestFingerprint }
  }

  getAbsenceAttestation (args = {}) {
    this._assertStarted()
    const record = this.tables.get(String(args.tableKey || '').toLowerCase())
    if (!record) return diagnostic('absence', 'lookup', 'no-such-table')
    const item = record.issuedAbsence.get(String(args.requestFingerprint || '').toLowerCase())
    if (!item) return diagnostic('absence', 'lookup', 'no-such-attestation')
    return { ok: true, attestation: item.attestation }
  }

  async retainAbsenceCertificate (args = {}) {
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.certificate?.request?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    const beforeGuard = record.replayGuard.snapshot()
    const checked = verifyAbsenceCertificate(args.certificate, {
      now,
      roster: record.roster,
      catalogue: record.catalogue,
      relayHealth: [...record.relayHealth.values()],
      requireRelayHealth: true,
      certificateTtlMs: record.config.certificateTtlMs,
      replayGuard: record.replayGuard,
      consume: true
    })
    if (!checked.ok) return checked
    const before = this._stateData({ replayOverride: new Map([[tableKey, beforeGuard]]) })
    record.certificates.set(checked.fingerprint, checked.certificate)
    trimMap(record.certificates, this.maxRetained)
    const saved = await this._commitOrRollback(before, 'absence-certificate')
    if (!saved.ok) return saved
    return { ok: true, certificateFingerprint: checked.fingerprint }
  }

  getAbsenceCertificate (args = {}) {
    this._assertStarted()
    const record = this.tables.get(String(args.tableKey || '').toLowerCase())
    if (!record) return diagnostic('absence', 'lookup', 'no-such-table')
    const certificate = record.certificates.get(String(args.certificateFingerprint || '').toLowerCase())
    if (!certificate) return diagnostic('absence', 'lookup', 'no-such-certificate')
    return { ok: true, certificate }
  }

  async approveRotation (args = {}) {
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.request?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    const requestCheck = verifyRotationRequest(args.request, {
      now,
      roster: record.roster,
      catalogue: record.catalogue
    })
    if (!requestCheck.ok) return requestCheck
    const request = requestCheck.request
    if (!record.roster.relayIds.includes(this.relayId) || request.removeRelayId === this.relayId) {
      return diagnostic('relay-roster', 'rotation-approval', 'not-surviving-relay', { paused: true })
    }
    const replacementCheck = verifyRelayHealth(args.replacementHealth, { now, roster: record.roster })
    if (!replacementCheck.ok) return diagnostic('relay-roster', 'replacement-health', replacementCheck.reason, { paused: true })
    const replacementHealth = replacementCheck.artifact
    if (replacementHealth.relayId !== request.replacementRelayId || artifactFingerprint(replacementHealth) !== request.replacementHealthFingerprint) {
      return diagnostic('relay-roster', 'replacement-health', 'mixed-context', { paused: true })
    }
    if (!replacementHealth.healthy || !replacementHealth.discoveryCapable) {
      return diagnostic('relay-roster', 'replacement-health', 'replacement-unhealthy', { paused: true })
    }
    const requestFingerprint = artifactFingerprint(request)
    if (record.issuedRotation.has(requestFingerprint)) {
      return diagnostic('relay-roster', 'rotation-approval', 'request-replay', {
        certificateFingerprint: requestFingerprint,
        paused: true
      })
    }
    for (const item of record.issuedRotation.values()) {
      if (sameRotationContext(item.approval.request, request)) {
        return diagnostic('relay-roster', 'rotation-approval', 'rotation-context-replay', {
          certificateFingerprint: item.approval.requestFingerprint,
          paused: true
        })
      }
    }
    let approval
    try {
      approval = createRotationApproval(request, this.keyPair, {
        relayBootEpoch: this.bootEpoch,
        issuedAt: now,
        expiresAt: request.expiresAt
      }, { now, roster: record.roster, catalogue: record.catalogue })
    } catch (err) {
      return diagnostic('relay-roster', 'rotation-approval', reason(err), { paused: true })
    }
    const before = this._stateData()
    record.issuedRotation.set(requestFingerprint, { expiresAt: request.expiresAt, approval })
    record.relayHealth.set(replacementHealth.relayId, replacementHealth)
    trimMap(record.issuedRotation, this.maxRetained)
    const saved = await this._commitOrRollback(before, 'rotation-approval')
    if (!saved.ok) return saved
    return { ok: true, approval, requestFingerprint }
  }

  async applyRotation (args = {}) {
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.certificate?.request?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    const checked = verifyRotationCertificate(args.certificate, {
      now,
      roster: record.roster,
      catalogue: record.catalogue,
      relayHealth: [...record.relayHealth.values()],
      requireRelayHealth: true
    })
    if (!checked.ok) return checked
    if (record.rotations.has(checked.fingerprint)) {
      return diagnostic('relay-roster', 'rotation-apply', 'certificate-replay', {
        certificateFingerprint: checked.fingerprint,
        paused: true
      })
    }
    const before = this._stateData()
    record.roster = checked.roster
    record.rotations.set(checked.fingerprint, checked.certificate)
    // Every prior statement names the old tuple, including the replacement's
    // pre-rotation health proof. Clear them atomically so the new epoch pauses
    // until active relays publish health bound to the new tuple.
    record.relayHealth = new Map()
    trimMap(record.rotations, this.maxRetained)
    const saved = await this._commitOrRollback(before, 'rotation-apply')
    if (!saved.ok) return saved
    return { ok: true, roster: checked.roster, certificateFingerprint: checked.fingerprint }
  }

  rosterStatus (args = {}) {
    this._assertStarted()
    const now = this._time(args.now)
    const recordResult = this._activeTable(args.tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    const quorum = evaluateRelayQuorum({
      roster: record.roster,
      relayHealth: [...record.relayHealth.values()],
      catalogue: record.catalogue,
      now
    })
    return {
      ...quorum,
      roster: record.roster,
      relayBootEpoch: this.bootEpoch
    }
  }

  diagnostics (args = {}) {
    const status = this.rosterStatus(args)
    return redactRelayAbsenceResult({
      ok: status.ok,
      paused: status.paused,
      route: 'relay-roster',
      stage: status.ok ? 'ready' : 'quorum',
      reason: status.ok ? 'ok' : status.reason,
      availableRelays: status.availableRelays
    })
  }

  _activeTable (tableKey, now) {
    tableKey = String(tableKey || '').toLowerCase()
    const record = this.tables.get(tableKey)
    if (!record) return diagnostic('relay-absence', 'table', 'no-such-table', { paused: true })
    const checked = verifyAbsenceConfig(record.config, { catalogue: record.catalogue, now })
    if (!checked.ok) return diagnostic('relay-absence', 'config', checked.reason, { paused: true })
    return { ok: true, record }
  }

  async _commitOrRollback (before, stage) {
    try {
      this._prune()
      await this._save()
      return { ok: true }
    } catch (err) {
      try { this._hydrateData(before) } catch (restoreErr) {
        this._log('relay-absence-rollback-error', { stage, error: message(restoreErr) })
      }
      this._log('relay-absence-persist-error', { stage, error: message(err) })
      return diagnostic('relay-absence', stage, 'persistence-failed', { paused: true })
    }
  }

  _prune () {
    const now = this._time()
    for (const record of this.tables.values()) {
      for (const [key, item] of record.issuedAbsence) if (item.expiresAt < now) record.issuedAbsence.delete(key)
      for (const [key, item] of record.issuedRotation) if (item.expiresAt < now) record.issuedRotation.delete(key)
      for (const [key, certificate] of record.certificates) if (certificate.request.expiresAt < now) record.certificates.delete(key)
      record.replayGuard.prune(now)
    }
  }

  _stateData (opts = {}) {
    const tables = [...this.tables.values()].sort((a, b) => a.tableKey.localeCompare(b.tableKey)).map(record => ({
      tableKey: record.tableKey,
      config: record.config,
      catalogue: record.catalogue,
      roster: record.roster,
      leaseHighWater: sortedEntries(record.leaseHighWater),
      leases: sortedEntries(record.leases),
      relayHealth: sortedEntries(record.relayHealth),
      issuedAbsence: sortedEntries(record.issuedAbsence),
      issuedRotation: sortedEntries(record.issuedRotation),
      certificates: sortedEntries(record.certificates),
      rotations: sortedEntries(record.rotations),
      replayGuard: opts.replayOverride?.get(record.tableKey) || record.replayGuard.snapshot()
    }))
    return {
      stateVersion: RELAY_ABSENCE_STATE_VERSION,
      protocolVersion: RELAY_ABSENCE_PROTOCOL_VERSION,
      relayId: this.relayId,
      bootEpoch: this.bootEpoch,
      tables
    }
  }

  _snapshot () {
    const data = this._stateData()
    const digest = b4a.from(hashRelayAbsenceValue(data), 'hex')
    const signature = b4a.alloc(sodium.crypto_sign_BYTES)
    sodium.crypto_sign_detached(signature, digest, this.keyPair.secretKey)
    return { ...data, signature: b4a.toString(signature, 'hex') }
  }

  _hydrate (snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('relay absence state must be an object')
    const { signature, ...data } = snapshot
    if (data.stateVersion !== RELAY_ABSENCE_STATE_VERSION || data.protocolVersion !== RELAY_ABSENCE_PROTOCOL_VERSION) throw new Error('unsupported relay absence state version')
    if (data.relayId !== this.relayId) throw new Error('relay absence state identity mismatch')
    if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/i.test(signature)) throw new Error('relay absence state signature missing')
    const ok = sodium.crypto_sign_verify_detached(
      b4a.from(signature, 'hex'),
      b4a.from(hashRelayAbsenceValue(data), 'hex'),
      this.keyPair.publicKey
    )
    if (!ok) throw new Error('relay absence state signature invalid')
    this._hydrateData(data)
  }

  _hydrateData (data) {
    if (!Number.isSafeInteger(data.bootEpoch) || data.bootEpoch < 0) throw new Error('bad persisted boot epoch')
    if (!Array.isArray(data.tables)) throw new Error('bad persisted tables')
    const tables = new Map()
    for (const item of data.tables) {
      const checked = verifyAbsenceConfig(item.config, {
        catalogue: item.catalogue,
        now: Math.min(item.config?.expiresAt || 0, item.catalogue?.expiresAt || 0),
        allowExpired: true
      })
      if (!checked.ok) throw new Error('bad persisted absence config: ' + checked.reason)
      const roster = relayRosterTuple(item.roster)
      if (roster.tableKey !== checked.config.tableKey) throw new Error('bad persisted roster table')
      const record = newTableRecord(checked.config.tableKey)
      record.config = checked.config
      record.catalogue = checked.catalogue
      record.roster = roster
      record.leaseHighWater = mapFromEntries(item.leaseHighWater, 'leaseHighWater')
      record.leases = mapFromEntries(item.leases, 'leases')
      record.relayHealth = mapFromEntries(item.relayHealth, 'relayHealth')
      record.issuedAbsence = mapFromEntries(item.issuedAbsence, 'issuedAbsence')
      record.issuedRotation = mapFromEntries(item.issuedRotation, 'issuedRotation')
      record.certificates = mapFromEntries(item.certificates, 'certificates')
      record.rotations = mapFromEntries(item.rotations, 'rotations')
      record.replayGuard = new RelayAbsenceReplayGuard(item.replayGuard)
      tables.set(record.tableKey, record)
    }
    this.bootEpoch = data.bootEpoch
    this.tables = tables
  }

  async _save () {
    await this.persistence.save(this._snapshot())
  }

  _assertStarted () {
    if (!this.started) throw new Error('RelayAbsenceAuthority not started')
  }

  _time (value) {
    if (Number.isSafeInteger(value) && value >= 0) return value
    const now = this._now()
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('invalid clock')
    return now
  }
}

export function createJsonRelayAbsencePersistence (storagePath) {
  if (typeof storagePath !== 'string' || !storagePath) throw new Error('relay absence persistence path required')
  return {
    async load () {
      try {
        return JSON.parse(await readFile(storagePath, 'utf8'))
      } catch (err) {
        if (err?.code === 'ENOENT') return null
        throw err
      }
    },
    async save (snapshot) {
      const dir = dirname(storagePath)
      await mkdir(dir, { recursive: true })
      const suffix = b4a.alloc(8)
      sodium.randombytes_buf(suffix)
      const tmp = join(dir, basename(storagePath) + '.tmp-' + b4a.toString(suffix, 'hex'))
      try {
        await writeFile(tmp, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 })
        try { await chmod(tmp, 0o600) } catch {}
        await rename(tmp, storagePath)
      } catch (err) {
        try { await unlink(tmp) } catch {}
        throw err
      }
    }
  }
}

export function createMemoryRelayAbsencePersistence (initial = null) {
  let snapshot = clone(initial)
  return {
    async load () { return clone(snapshot) },
    async save (next) { snapshot = clone(next) },
    snapshot () { return clone(snapshot) }
  }
}

function newTableRecord (tableKey) {
  return {
    tableKey,
    config: null,
    catalogue: null,
    roster: null,
    leaseHighWater: new Map(),
    leases: new Map(),
    relayHealth: new Map(),
    issuedAbsence: new Map(),
    issuedRotation: new Map(),
    certificates: new Map(),
    rotations: new Map(),
    replayGuard: new RelayAbsenceReplayGuard()
  }
}

function leaseStreamKey (value) {
  return [value.tableKey, value.membershipEpoch, value.playerId, value.sessionId].join(':')
}

function leaseMatchesRequest (lease, request) {
  for (const key of ['tableKey', 'handId', 'membershipEpoch', 'playerId', 'sessionId', 'leaseSeq', 'relayRosterSeq', 'activeRelayRosterHash', 'relayEpoch', 'graceMs']) {
    if (lease[key] !== request[key]) return false
  }
  return lease.issuedAt === request.leaseIssuedAt && lease.expiresAt === request.leaseExpiresAt
}

function sameRoster (a, b) {
  return a.tableKey === b.tableKey && a.relayRosterSeq === b.relayRosterSeq &&
    a.activeRelayRosterHash === b.activeRelayRosterHash && a.relayEpoch === b.relayEpoch &&
    JSON.stringify(a.relayIds) === JSON.stringify(b.relayIds)
}

function sameRotationContext (a, b) {
  for (const key of [
    'tableKey',
    'currentRelayRosterSeq',
    'currentActiveRelayRosterHash',
    'currentRelayEpoch',
    'removeRelayId',
    'replacementRelayId',
    'nextRelayRosterSeq',
    'nextActiveRelayRosterHash',
    'nextRelayEpoch',
    'replacementHealthFingerprint'
  ]) {
    if (a[key] !== b[key]) return false
  }
  return JSON.stringify(a.nextRelayIds) === JSON.stringify(b.nextRelayIds)
}

function sortedEntries (map) {
  return [...map.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
}

function mapFromEntries (entries, name) {
  if (!Array.isArray(entries)) throw new Error('bad persisted ' + name)
  const map = new Map()
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') throw new Error('bad persisted ' + name + ' entry')
    if (map.has(entry[0])) throw new Error('duplicate persisted ' + name + ' entry')
    map.set(entry[0], entry[1])
  }
  return map
}

function trimMap (map, max) {
  while (map.size > max) map.delete(map.keys().next().value)
}

function requireKeyPair (keyPair) {
  if (!keyPair || !keyPair.publicKey || !keyPair.secretKey ||
      keyPair.publicKey.byteLength !== sodium.crypto_sign_PUBLICKEYBYTES ||
      keyPair.secretKey.byteLength !== sodium.crypto_sign_SECRETKEYBYTES) {
    throw new Error('relay Ed25519 key pair required')
  }
}

function diagnostic (route, stage, value, extra = {}) {
  return redactRelayAbsenceResult({ ok: false, route, stage, reason: value, ...extra })
}

function reason (err) {
  return String(err?.message || err || 'failed').toLowerCase().replace(/[^a-z0-9._:-]/g, '-').slice(0, 64)
}

function message (err) {
  return String(err?.message || err || 'failed')
}

function clone (value) {
  return value == null ? value : JSON.parse(JSON.stringify(value))
}
