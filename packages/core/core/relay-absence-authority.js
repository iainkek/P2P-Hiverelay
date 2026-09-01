/**
 * Stateful relay-side authority for relay-absence protocol artifacts.
 *
 * Persistence is fail-closed and restart-safe: every successful mutation is
 * written atomically, the relay boot epoch increments before service, and
 * player lease high-water marks survive restarts. The persisted envelope is
 * signed by the relay identity so corrupt or foreign state cannot silently
 * weaken monotonic checks.
 */

import { chmod, open, readFile, rename, mkdir, stat, unlink, writeFile } from 'fs/promises'
import { basename, dirname, join } from 'path'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import {
  RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS,
  RELAY_ABSENCE_CLOCK_SKEW_MS,
  RELAY_ABSENCE_MAX_CATALOGUE_RELAYS,
  RELAY_ABSENCE_MAX_REPLAY_ENTRIES,
  RELAY_ABSENCE_PROTOCOL_VERSION,
  RelayAbsenceReplayGuard,
  absenceContextFingerprint,
  artifactFingerprint,
  computeActiveRelayRosterHash,
  createAbsenceAttestation,
  createHealthEquivocationEvidence,
  createRelayHealth,
  createRelayActivationProof,
  createRotationBaselineEvidence,
  createRotationApproval,
  evaluateRelayQuorum,
  hashRelayAbsenceValue,
  redactRelayAbsenceResult,
  relayRotationSuccessorFingerprint,
  relayRotationTupleKey,
  relayRosterTuple,
  selectExpiredRelayEvidence,
  verifyAbsenceCertificate,
  verifyAbsenceAttestation,
  verifyAbsenceConfig,
  verifyAbsenceRequest,
  verifyLivenessLease,
  verifyRelayCatalogue,
  verifyRelayHealth,
  verifyRelayRemovalEvidence,
  verifyRotationCertificate,
  verifyRotationApproval,
  verifyRotationRequest
} from './relay-absence.js'

export const RELAY_ABSENCE_STATE_VERSION = 3
export const RELAY_ABSENCE_STATE_FILE = 'poker-relay-absence-state.json'
export const RELAY_ABSENCE_MAX_RETAINED = 8
export const RELAY_ABSENCE_MAX_POLICY_HISTORY = 8
export const RELAY_ABSENCE_MAX_LEASE_STREAMS = 128
export const RELAY_ABSENCE_MAX_TABLES = 1024
export const RELAY_ABSENCE_MAX_TABLE_STATE_BYTES = 2 * 1024 * 1024
export const RELAY_ABSENCE_MAX_STATE_BYTES = 16 * 1024 * 1024

const STATE_DATA_KEYS = ['stateVersion', 'protocolVersion', 'relayId', 'bootEpoch', 'generation', 'tables']
const STATE_SNAPSHOT_KEYS = [...STATE_DATA_KEYS, 'signature']
const TABLE_STATE_KEYS = [
  'tableKey',
  'config',
  'catalogue',
  'configHistory',
  'catalogueHistory',
  'roster',
  'leaseHighWater',
  'leases',
  'relayHealth',
  'relayHealthEquivocations',
  'removalEvidence',
  'healthIssuedAtHighWater',
  'issuedAbsence',
  'issuedRotation',
  'certificates',
  'rotations',
  'transitionLocks',
  'replayGuard'
]

const SERIALIZED = Symbol('relay-absence-serialized-operation')

export class RelayAbsenceAuthority {
  constructor (opts = {}) {
    this.keyPair = opts.keyPair || null
    this.persistence = opts.persistence || null
    this.persistencePath = typeof opts.persistencePath === 'string' ? opts.persistencePath : null
    this.maxRetained = Number.isSafeInteger(opts.maxRetained) && opts.maxRetained > 0
      ? Math.min(opts.maxRetained, RELAY_ABSENCE_MAX_RETAINED)
      : RELAY_ABSENCE_MAX_RETAINED
    this.maxTables = Number.isSafeInteger(opts.maxTables) && opts.maxTables > 0
      ? Math.min(opts.maxTables, RELAY_ABSENCE_MAX_TABLES)
      : RELAY_ABSENCE_MAX_TABLES
    this.maxLeaseStreams = Number.isSafeInteger(opts.maxLeaseStreams) && opts.maxLeaseStreams > 0
      ? Math.min(opts.maxLeaseStreams, RELAY_ABSENCE_MAX_LEASE_STREAMS)
      : RELAY_ABSENCE_MAX_LEASE_STREAMS
    this.healthProbe = typeof opts.healthProbe === 'function' ? opts.healthProbe : null
    this.tableActive = typeof opts.tableActive === 'function' ? opts.tableActive : null
    this.tableMember = typeof opts.tableMember === 'function' ? opts.tableMember : null
    this._now = typeof opts.now === 'function' ? opts.now : Date.now
    this._log = typeof opts.log === 'function' ? opts.log : () => {}
    this.relayId = null
    this.bootEpoch = 0
    this.generation = 0
    this.started = false
    this.tables = new Map()
    this._context = null
    this._operationTail = Promise.resolve()
    this.persistenceFaulted = false
  }

  async start (context = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.start(context, SERIALIZED))
    if (this.started) throw new Error('RelayAbsenceAuthority already started')
    this.keyPair = this.keyPair || context.node?.keyPair || context.node?.swarm?.keyPair || null
    requireKeyPair(this.keyPair)
    this.relayId = b4a.toString(this.keyPair.publicKey, 'hex').toLowerCase()
    this._context = context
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
    let snapshot
    try {
      snapshot = await this.persistence.load()
      // A persistence implementation may return any JSON value. Only the
      // explicit no-snapshot sentinels are absence; falsy JSON is corrupt
      // state and must fail closed without being overwritten.
      if (snapshot !== null && snapshot !== undefined) this._hydrate(snapshot)
    } catch (err) {
      this._context = null
      throw err
    }
    this.bootEpoch++
    const now = this._time()
    for (const record of this.tables.values()) {
      record.relayHealth.delete(this.relayId)
      record.relayHealthEquivocations.delete(this.relayId)
      pruneExpiredTransitionRequests(record, now)
    }
    this.started = true
    try {
      await this._save()
      this.persistenceFaulted = false
    } catch (err) {
      this.started = false
      this.persistenceFaulted = true
      throw new Error('RelayAbsenceAuthority startup persistence failed: ' + message(err))
    }
    return Object.freeze({ ok: true, relayId: this.relayId, relayBootEpoch: this.bootEpoch })
  }

  async stop (serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.stop(SERIALIZED))
    if (!this.started) {
      this._context = null
      return
    }
    const before = this._stateData()
    try {
      this._prune()
      await this._save()
      this.started = false
      this._context = null
    } catch (err) {
      try { this._hydrateData(before) } catch {}
      this.started = false
      this._context = null
      this.persistenceFaulted = true
      throw err
    }
  }

  async configure (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.configure(args, SERIALIZED))
    this._assertStarted()
    const now = this._time(args.now)
    const checked = verifyAbsenceConfig(args.config, { catalogue: args.catalogue, now })
    if (!checked.ok) return diagnostic('configure', 'verify', checked.reason, { paused: true })
    const next = checked.config
    const existing = this.tables.get(next.tableKey)
    const activeTables = [...this.tables.values()].filter(record =>
      record.config.expiresAt >= now && (!this.tableActive || this.tableActive(record.tableKey))
    ).length
    if (!existing && activeTables >= this.maxTables) return diagnostic('configure', 'capacity', 'max-tables', { paused: true })
    if (!existing && this.tableActive && !this.tableActive(next.tableKey)) {
      return diagnostic('configure', 'table', 'poker-table-required', { paused: true })
    }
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
    const configFingerprint = artifactFingerprint(next)
    const catalogueFingerprint = artifactFingerprint(checked.catalogue)
    if (existing && !existing.configHistory.has(configFingerprint) &&
        existing.configHistory.size >= RELAY_ABSENCE_MAX_POLICY_HISTORY) {
      return diagnostic('configure', 'capacity', 'policy-history-capacity', { paused: true })
    }
    if (existing && !existing.catalogueHistory.has(catalogueFingerprint) &&
        existing.catalogueHistory.size >= RELAY_ABSENCE_MAX_POLICY_HISTORY) {
      return diagnostic('configure', 'capacity', 'catalogue-history-capacity', { paused: true })
    }
    const before = this._stateData()
    const record = existing || newTableRecord(next.tableKey)
    record.config = next
    record.catalogue = checked.catalogue
    record.configHistory.set(configFingerprint, next)
    record.catalogueHistory.set(catalogueFingerprint, checked.catalogue)
    record.roster = existing ? existing.roster : checked.roster
    reconcileCatalogueScopedState(record, checked.catalogue)
    this.tables.set(next.tableKey, record)
    const saved = await this._commitOrRollback(before, 'configure', next.tableKey)
    if (!saved.ok) return saved
    return { ok: true, configured: true, roster: record.roster, relayBootEpoch: this.bootEpoch }
  }

  async createHealth (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.createHealth(args, SERIALIZED))
    this._assertStarted()
    if (Object.prototype.hasOwnProperty.call(args, 'healthy') || Object.prototype.hasOwnProperty.call(args, 'discoveryCapable')) {
      return diagnostic('relay-health', 'probe', 'caller-health-override', { paused: true })
    }
    const now = this._time(args.now)
    const record = this._activeTable(args.tableKey, now)
    if (!record.ok) return record
    const activeCatalogue = catalogueForRoster(record.record)
    if (!activeCatalogue) return diagnostic('relay-health', 'catalogue', 'unknown-roster-history', { paused: true })
    if (!activeCatalogue.relays.some(relay => relay.relayId === this.relayId)) {
      return diagnostic('relay-health', 'catalogue', 'unknown-relay', { paused: true })
    }
    const probe = await this._probeHealth()
    if (!probe || typeof probe.healthy !== 'boolean' || typeof probe.discoveryCapable !== 'boolean') {
      return diagnostic('relay-health', 'probe', 'internal-probe-invalid', { paused: true })
    }
    const issuedAt = Math.max(now, record.record.healthIssuedAtHighWater + 1)
    if (issuedAt > now + RELAY_ABSENCE_CLOCK_SKEW_MS) {
      return diagnostic('relay-health', 'sequence', 'health-clock-capacity', { paused: true })
    }
    const health = createRelayHealth({
      ...record.record.roster,
      relayId: this.relayId,
      relayBootEpoch: this.bootEpoch,
      healthy: probe.healthy,
      discoveryCapable: probe.discoveryCapable,
      issuedAt,
      expiresAt: issuedAt + RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS
    }, this.keyPair, { now })
    const before = this._stateData()
    // Commit the ordering high-water and signed statement in one snapshot.
    // Going through observeHealth() would take its rollback snapshot after
    // advancing the high-water, making an ambiguous failed rename capable of
    // forgetting the old durable ordering boundary.
    record.record.healthIssuedAtHighWater = issuedAt
    record.record.relayHealth.set(this.relayId, health)
    record.record.relayHealthEquivocations.delete(this.relayId)
    const saved = await this._commitOrRollback(before, 'relay-health', health.tableKey)
    if (!saved.ok) return saved
    return { ok: true, health }
  }

  async getCurrentHealth (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.getCurrentHealth(args, SERIALIZED))
    this._assertStarted()
    const record = this.tables.get(String(args.tableKey || '').toLowerCase())
    if (!record) return diagnostic('relay-health', 'lookup', 'no-such-table', { paused: true })
    const health = record.relayHealth.get(this.relayId)
    if (!health || health.relayBootEpoch !== this.bootEpoch) {
      return diagnostic('relay-health', 'lookup', 'current-health-unavailable', { paused: true })
    }
    const checked = verifyRelayHealth(health, { now: this._time(args.now), roster: record.roster })
    if (!checked.ok) return diagnostic('relay-health', 'lookup', checked.reason, { paused: true })
    return { ok: true, health: checked.artifact }
  }

  async observeHealth (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.observeHealth(args, SERIALIZED))
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.health?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    const checked = verifyRelayHealth(args.health, { now, roster: record.roster })
    if (!checked.ok) return diagnostic('relay-health', 'verify', checked.reason, { paused: true })
    const health = checked.artifact
    const activeCatalogue = catalogueForRoster(record)
    if (!activeCatalogue) return diagnostic('relay-health', 'catalogue', 'unknown-roster-history', { paused: true })
    if (!activeCatalogue.relays.some(relay => relay.relayId === health.relayId)) {
      return diagnostic('relay-health', 'catalogue', 'unknown-relay', { paused: true })
    }
    const prior = record.relayHealth.get(health.relayId)
    const equivocation = record.relayHealthEquivocations.get(health.relayId)
    const priorPosition = prior || equivocation
    if (priorPosition) {
      const position = compareHealthPosition(health, priorPosition)
      if (position < 0) return diagnostic('relay-health', 'sequence', 'stale-relay-health', { paused: true })
      if (position === 0) {
        if (prior && artifactFingerprint(prior) === artifactFingerprint(health)) {
          return { ok: true, relayId: health.relayId, relayBootEpoch: health.relayBootEpoch, observed: false }
        }
        if (equivocation) return diagnostic('relay-health', 'sequence', 'relay-health-equivocation', { paused: true })
        let evidence
        try {
          evidence = createHealthEquivocationEvidence([prior, health], {
            now,
            roster: record.roster
          })
        } catch (err) {
          return diagnostic('relay-health', 'sequence', reason(err), { paused: true })
        }
        const before = this._stateData()
        record.relayHealth.delete(health.relayId)
        record.relayHealthEquivocations.set(health.relayId, {
          relayBootEpoch: health.relayBootEpoch,
          issuedAt: health.issuedAt,
          evidence
        })
        record.removalEvidence.set(health.relayId, evidence)
        const saved = await this._commitOrRollback(before, 'relay-health-equivocation', tableKey)
        if (!saved.ok) return saved
        return diagnostic('relay-health', 'sequence', 'relay-health-equivocation', { paused: true })
      }
    }
    const before = this._stateData()
    record.relayHealth.set(health.relayId, health)
    record.relayHealthEquivocations.delete(health.relayId)
    const saved = await this._commitOrRollback(before, 'relay-health', tableKey)
    if (!saved.ok) return saved
    return { ok: true, relayId: health.relayId, relayBootEpoch: health.relayBootEpoch }
  }

  async acceptLease (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.acceptLease(args, SERIALIZED))
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.lease?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    if (!livePolicySupportsRoster(record)) {
      return diagnostic('liveness-lease', 'policy', 'live-policy-roster-mismatch', { paused: true })
    }
    if (!record.roster.relayIds.includes(this.relayId)) return diagnostic('liveness-lease', 'roster', 'relay-not-active', { paused: true })
    const checked = verifyLivenessLease(args.lease, {
      now,
      roster: record.roster,
      relayId: this.relayId,
      relayBootEpoch: this.bootEpoch,
      configFingerprint: artifactFingerprint(record.config),
      graceMs: record.config.graceMs,
      maxLeaseTtlMs: record.config.maxLeaseTtlMs
    })
    if (!checked.ok) return diagnostic('liveness-lease', 'verify', checked.reason, { paused: true })
    const lease = checked.artifact
    if (!this.tableMember) {
      return diagnostic('liveness-lease', 'membership', 'membership-validator-unavailable', { paused: true })
    }
    let currentMember = false
    try { currentMember = (await this.tableMember(lease.tableKey, lease.playerId)) === true } catch {}
    if (!currentMember) return diagnostic('liveness-lease', 'membership', 'unknown-table-member', { paused: true })
    const callerPubkey = normalizedOptionalKey(args.callerPubkey)
    if (args.callerPubkey != null && !callerPubkey) {
      return diagnostic('liveness-lease', 'membership', 'bad-caller-identity', { paused: true })
    }
    if (callerPubkey && callerPubkey !== lease.playerId) {
      return diagnostic('liveness-lease', 'membership', 'lease-caller-mismatch', { paused: true })
    }
    const key = leaseStreamKey(lease)
    const highWater = record.leaseHighWater.get(key)
    if (highWater != null && lease.leaseSeq <= highWater) {
      return diagnostic('liveness-lease', 'sequence', 'stale-lease-sequence', { paused: true })
    }
    if (highWater == null && record.leaseHighWater.size >= this.maxLeaseStreams) {
      return diagnostic('liveness-lease', 'capacity', 'max-lease-streams', { paused: true })
    }
    const before = this._stateData()
    record.leaseHighWater.set(key, lease.leaseSeq)
    record.leases.set(key, lease)
    const saved = await this._commitOrRollback(before, 'liveness-lease', tableKey)
    if (!saved.ok) return saved
    return {
      ok: true,
      leaseFingerprint: artifactFingerprint(lease),
      leaseSeq: lease.leaseSeq,
      expiresAt: lease.expiresAt,
      relayBootEpoch: this.bootEpoch
    }
  }

  async issueAbsenceAttestation (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.issueAbsenceAttestation(args, SERIALIZED))
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.request?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    if (!livePolicySupportsRoster(record)) {
      return diagnostic('absence', 'policy', 'live-policy-roster-mismatch', { paused: true })
    }
    if (!record.roster.relayIds.includes(this.relayId)) return diagnostic('absence', 'roster', 'relay-not-active', { paused: true })
    const checkedRequest = verifyAbsenceRequest(args.request, {
      now,
      roster: record.roster,
      configFingerprint: artifactFingerprint(record.config),
      graceMs: record.config.graceMs,
      maxLeaseTtlMs: record.config.maxLeaseTtlMs,
      certificateTtlMs: record.config.certificateTtlMs
    })
    if (!checkedRequest.ok) return checkedRequest
    const request = checkedRequest.request
    const requestFingerprint = artifactFingerprint(request)
    const liveIssued = liveRetainedEntries(record.issuedAbsence, now)
    const retained = liveIssued.get(requestFingerprint)
    if (retained) {
      return diagnostic('absence', 'issuance', 'request-replay', {
        certificateFingerprint: requestFingerprint,
        paused: true
      })
    }
    const semanticContext = absenceContextFingerprint(request)
    for (const item of liveIssued.values()) {
      if (absenceContextFingerprint(item.attestation.request) === semanticContext) {
        return diagnostic('absence', 'issuance', 'absence-context-replay', {
          certificateFingerprint: item.attestation.requestFingerprint,
          paused: true
        })
      }
    }
    if (liveIssued.size >= this.maxRetained) {
      return diagnostic('absence', 'issuance', 'issuance-capacity', { paused: true })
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
        configFingerprint: artifactFingerprint(record.config),
        graceMs: record.config.graceMs,
        maxLeaseTtlMs: record.config.maxLeaseTtlMs,
        certificateTtlMs: record.config.certificateTtlMs,
        allowExpired: true
      })
    } catch (err) {
      return diagnostic('absence', 'issuance', reason(err), { paused: true })
    }
    const before = this._stateData()
    pruneExpiredEntries(record.issuedAbsence, now)
    record.issuedAbsence.set(requestFingerprint, { expiresAt: request.expiresAt, attestation })
    const saved = await this._commitOrRollback(before, 'absence-issuance', tableKey)
    if (!saved.ok) return saved
    return { ok: true, attestation, requestFingerprint }
  }

  async getAbsenceAttestation (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.getAbsenceAttestation(args, SERIALIZED))
    this._assertStarted()
    const record = this.tables.get(String(args.tableKey || '').toLowerCase())
    if (!record) return diagnostic('absence', 'lookup', 'no-such-table')
    const item = record.issuedAbsence.get(String(args.requestFingerprint || '').toLowerCase())
    if (!item) return diagnostic('absence', 'lookup', 'no-such-attestation')
    return { ok: true, attestation: item.attestation }
  }

  async retainAbsenceCertificate (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.retainAbsenceCertificate(args, SERIALIZED))
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.certificate?.request?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    const policy = policyForFingerprint(record, args.certificate?.request?.configFingerprint)
    if (!policy) return diagnostic('absence', 'certificate', 'unknown-policy-history', { paused: true })
    const certificateRoster = rosterForContext(record, args.certificate?.request)
    if (!certificateRoster) return diagnostic('absence', 'certificate', 'unknown-roster-history', { paused: true })
    if (record.certificates.size >= this.maxRetained) {
      return diagnostic('absence', 'capacity', 'certificate-capacity', { paused: true })
    }
    const beforeGuard = record.replayGuard.snapshot()
    const checked = verifyAbsenceCertificate(args.certificate, {
      now,
      allowExpired: true,
      roster: certificateRoster,
      catalogue: policy.catalogue,
      config: policy.config,
      replayGuard: record.replayGuard,
      consume: true
    })
    if (!checked.ok) return checked
    const before = this._stateData({ replayOverride: new Map([[tableKey, beforeGuard]]) })
    record.certificates.set(checked.fingerprint, checked.certificate)
    const saved = await this._commitOrRollback(before, 'absence-certificate', tableKey)
    if (!saved.ok) return saved
    return { ok: true, certificateFingerprint: checked.fingerprint }
  }

  async getAbsenceCertificate (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.getAbsenceCertificate(args, SERIALIZED))
    this._assertStarted()
    const record = this.tables.get(String(args.tableKey || '').toLowerCase())
    if (!record) return diagnostic('absence', 'lookup', 'no-such-table')
    const certificate = record.certificates.get(String(args.certificateFingerprint || '').toLowerCase())
    if (!certificate) return diagnostic('absence', 'lookup', 'no-such-certificate')
    return { ok: true, certificate }
  }

  async approveRotation (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.approveRotation(args, SERIALIZED))
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.request?.tableKey || '').toLowerCase()
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    if (!livePolicySupportsRoster(record)) {
      return diagnostic('relay-roster', 'policy', 'live-policy-roster-mismatch', { paused: true })
    }
    let tupleKey
    let successorFingerprint
    let suppliedRequestFingerprint
    try {
      tupleKey = relayRotationTupleKey(args.request)
      successorFingerprint = relayRotationSuccessorFingerprint(args.request)
      suppliedRequestFingerprint = artifactFingerprint(args.request)
    } catch (err) {
      return diagnostic('relay-roster', 'rotation-request', reason(err), { paused: true })
    }
    const existingLock = record.transitionLocks.get(tupleKey)
    if (existingLock && existingLock.successorFingerprint !== successorFingerprint) {
      return diagnostic('relay-roster', 'transition-lock', 'conflicting-successor', { paused: true })
    }
    if (!existingLock && record.transitionLocks.size >= this.maxRetained) {
      return diagnostic('relay-roster', 'capacity', 'transition-lock-capacity', { paused: true })
    }
    if (existingLock?.approval?.relayBootEpoch === this.bootEpoch &&
        existingLock.requestFingerprint === suppliedRequestFingerprint) {
      return {
        ok: true,
        approval: existingLock.approval,
        request: existingLock.request,
        requestFingerprint: existingLock.requestFingerprint,
        idempotent: true
      }
    }
    // The durable lock chooses a successor for the current tuple; the signed
    // request and approval are short-lived material carried by that lock. Do
    // not sign a second live request, but after expiry (including across a
    // restart) permit a fresh request for the exact locked successor.
    if (existingLock?.request && existingLock.request.expiresAt >= now &&
        existingLock.requestFingerprint !== suppliedRequestFingerprint) {
      return diagnostic('relay-roster', 'transition-lock', 'active-request-conflict', { paused: true })
    }
    const activeCatalogue = catalogueForRoster(record)
    if (!activeCatalogue) return diagnostic('relay-roster', 'catalogue', 'unknown-roster-history', { paused: true })
    const relayHealth = [...record.relayHealth.values()]
    const requestCheck = verifyRotationRequest(args.request, {
      now,
      roster: record.roster,
      catalogue: activeCatalogue,
      config: record.config,
      relayHealth,
      removalEvidence: [...record.removalEvidence.values()]
    })
    if (!requestCheck.ok) return requestCheck
    const request = requestCheck.request
    if (!record.roster.relayIds.includes(this.relayId) || request.removeRelayId === this.relayId) {
      return diagnostic('relay-roster', 'rotation-approval', 'not-surviving-relay', { paused: true })
    }
    const removedEvidence = selectExpiredRelayEvidence(record.roster, relayHealth, {
      now,
      rotationGraceMs: record.config.rotationGraceMs,
      removalEvidence: [...record.removalEvidence.values()]
    })
    if (!removedEvidence || removedEvidence.relayId !== request.removeRelayId ||
        artifactFingerprint(removedEvidence) !== request.removedHealthFingerprint ||
        removedEvidence.expiresAt !== request.removedHealthExpiresAt) {
      return diagnostic('relay-roster', 'removed-health', 'removed-health-not-authoritative', { paused: true })
    }
    if (now < removedEvidence.expiresAt + request.rotationGraceMs) {
      return diagnostic('relay-roster', 'removed-health', 'rotation-grace-not-elapsed', { paused: true })
    }
    const replacementHealth = record.relayHealth.get(request.replacementRelayId)
    if (!replacementHealth || artifactFingerprint(replacementHealth) !== request.replacementHealthFingerprint) {
      return diagnostic('relay-roster', 'replacement-health', 'mixed-context', { paused: true })
    }
    if (!replacementHealth.healthy || !replacementHealth.discoveryCapable) {
      return diagnostic('relay-roster', 'replacement-health', 'replacement-unhealthy', { paused: true })
    }
    const requestFingerprint = artifactFingerprint(request)
    const liveIssued = liveRetainedEntries(record.issuedRotation, now)
    if (liveIssued.has(requestFingerprint) &&
        existingLock?.requestFingerprint !== requestFingerprint) {
      return diagnostic('relay-roster', 'rotation-approval', 'request-replay', {
        certificateFingerprint: requestFingerprint,
        paused: true
      })
    }
    for (const item of liveIssued.values()) {
      if (existingLock && lockedSuccessorMatches(item.approval.request, existingLock)) continue
      if (sameRotationContext(item.approval.request, request)) {
        return diagnostic('relay-roster', 'rotation-approval', 'rotation-context-replay', {
          certificateFingerprint: item.approval.requestFingerprint,
          paused: true
        })
      }
    }
    if (!liveIssued.has(requestFingerprint) && liveIssued.size >= this.maxRetained) {
      return diagnostic('relay-roster', 'capacity', 'issuance-capacity', { paused: true })
    }
    let approval
    try {
      approval = createRotationApproval(request, this.keyPair, {
        relayBootEpoch: this.bootEpoch,
        issuedAt: now,
        expiresAt: request.expiresAt
      }, {
        now,
        roster: record.roster,
        catalogue: activeCatalogue,
        config: record.config,
        relayHealth,
        removalEvidence: [...record.removalEvidence.values()]
      })
    } catch (err) {
      return diagnostic('relay-roster', 'rotation-approval', reason(err), { paused: true })
    }
    const before = this._stateData()
    pruneExpiredEntries(record.issuedRotation, now)
    record.issuedRotation.set(requestFingerprint, { expiresAt: request.expiresAt, approval })
    record.transitionLocks.set(tupleKey, {
      tupleKey,
      successorFingerprint,
      requestFingerprint,
      request,
      approval,
      certificateFingerprint: null,
      lockedAt: now
    })
    const saved = await this._commitOrRollback(before, 'rotation-approval', tableKey)
    if (!saved.ok) return saved
    return { ok: true, approval, request, requestFingerprint }
  }

  async applyRotation (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.applyRotation(args, SERIALIZED))
    this._assertStarted()
    const now = this._time(args.now)
    const tableKey = String(args.certificate?.request?.tableKey || '').toLowerCase()
    const existingRecord = this.tables.get(tableKey)
    if (!existingRecord) return diagnostic('relay-roster', 'rotation-apply', 'no-such-table', { paused: true })
    let tupleKey
    let successorFingerprint
    try {
      tupleKey = relayRotationTupleKey(args.certificate?.request)
      successorFingerprint = relayRotationSuccessorFingerprint(args.certificate?.request)
    } catch (err) {
      return diagnostic('relay-roster', 'rotation-certificate', reason(err), { paused: true })
    }
    const existingLock = existingRecord.transitionLocks.get(tupleKey)
    if (existingLock && existingLock.successorFingerprint !== successorFingerprint) {
      return diagnostic('relay-roster', 'transition-lock', 'conflicting-successor', { paused: true })
    }
    if (!existingLock && existingRecord.transitionLocks.size >= this.maxRetained) {
      return diagnostic('relay-roster', 'capacity', 'transition-lock-capacity', { paused: true })
    }
    const requestedNext = args.certificate?.request
    if (existingLock && requestedNext && existingRecord.roster.relayRosterSeq === requestedNext.nextRelayRosterSeq &&
        existingRecord.roster.activeRelayRosterHash === requestedNext.nextActiveRelayRosterHash &&
        existingRecord.roster.relayEpoch === requestedNext.nextRelayEpoch) {
      const retained = existingLock.certificateFingerprint
        ? existingRecord.rotations.get(existingLock.certificateFingerprint)
        : null
      let exactReplay = false
      try {
        exactReplay = !!retained && artifactFingerprint(args.certificate) === artifactFingerprint(retained)
      } catch {}
      if (!exactReplay) {
        return diagnostic('relay-roster', 'rotation-apply', 'invalid-idempotent-certificate', { paused: true })
      }
      return {
        ok: true,
        roster: existingRecord.roster,
        certificateFingerprint: existingLock.certificateFingerprint,
        idempotent: true
      }
    }
    const recordResult = this._activeTable(tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    const policy = policyForFingerprint(record, args.certificate?.request?.configFingerprint)
    if (!policy) return diagnostic('relay-roster', 'rotation-policy', 'unknown-policy-history', { paused: true })
    const priorRoster = record.roster
    if (record.rotations.size >= this.maxRetained) {
      return diagnostic('relay-roster', 'capacity', 'rotation-capacity', { paused: true })
    }
    const checked = verifyRotationCertificate(args.certificate, {
      now,
      // Applying an already quorum-signed rotation is deterministic historical
      // replay. A survivor restart must not strand it on the prior roster.
      allowExpired: true,
      roster: priorRoster,
      catalogue: policy.catalogue,
      config: policy.config,
      relayHealth: [...record.relayHealth.values()],
      removalEvidence: [...record.removalEvidence.values()],
      requireRelayHealth: true
    })
    if (!checked.ok) return checked
    if (record.rotations.has(checked.fingerprint)) {
      return diagnostic('relay-roster', 'rotation-apply', 'certificate-replay', {
        certificateFingerprint: checked.fingerprint,
        paused: true
      })
    }
    let activationProof
    let successorEvidence
    try {
      activationProof = createRelayActivationProof(
        checked.certificate.request,
        checked.certificate.replacementHealth,
        checked.certificate.approvals,
        { now, catalogue: policy.catalogue, config: policy.config }
      )
      if (!activationProof || activationProof.ok === false) {
        throw new Error(activationProof?.reason || 'invalid relay activation proof')
      }
      successorEvidence = new Map(checked.roster.relayIds.map(relayId => [
        relayId,
        createRotationBaselineEvidence(activationProof, relayId, {
          now,
          roster: checked.roster
        })
      ]))
    } catch (err) {
      return diagnostic('relay-roster', 'rotation-evidence', reason(err), { paused: true })
    }
    const before = this._stateData()
    record.roster = checked.roster
    record.rotations.set(checked.fingerprint, checked.certificate)
    const ownApproval = checked.certificate.approvals.find(item => item.relayId === this.relayId) || existingLock?.approval || null
    record.transitionLocks.set(tupleKey, {
      tupleKey,
      successorFingerprint,
      requestFingerprint: artifactFingerprint(checked.certificate.request),
      request: checked.certificate.request,
      approval: ownApproval,
      certificateFingerprint: checked.fingerprint,
      lockedAt: existingLock?.lockedAt ?? now
    })
    // Every prior statement names the old tuple, including the replacement's
    // pre-rotation health proof. Clear them atomically so the new epoch pauses
    // until active relays publish health bound to the new tuple.
    record.relayHealth = new Map()
    record.relayHealthEquivocations = new Map()
    record.removalEvidence = successorEvidence
    const saved = await this._commitOrRollback(before, 'rotation-apply', tableKey)
    if (!saved.ok) return saved
    return { ok: true, roster: checked.roster, certificateFingerprint: checked.fingerprint }
  }

  async rosterStatus (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.rosterStatus(args, SERIALIZED))
    this._assertStarted()
    const now = this._time(args.now)
    const recordResult = this._activeTable(args.tableKey, now)
    if (!recordResult.ok) return recordResult
    const record = recordResult.record
    const activeCatalogue = catalogueForRoster(record)
    if (!activeCatalogue) return diagnostic('relay-roster', 'catalogue', 'unknown-roster-history', { paused: true })
    const quorum = evaluateRelayQuorum({
      roster: record.roster,
      relayHealth: [...record.relayHealth.values()],
      catalogue: activeCatalogue,
      now
    })
    return {
      ...quorum,
      roster: record.roster,
      relayBootEpoch: this.bootEpoch,
      removalEvidence: [...record.removalEvidence.values()]
    }
  }

  async diagnostics (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.diagnostics(args, SERIALIZED))
    const status = await this.rosterStatus(args, SERIALIZED)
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
    if (this.tableActive && !this.tableActive(tableKey)) {
      return diagnostic('relay-absence', 'table', 'poker-table-inactive', { paused: true })
    }
    const checked = verifyAbsenceConfig(record.config, { catalogue: record.catalogue, now })
    if (!checked.ok) return diagnostic('relay-absence', 'config', checked.reason, { paused: true })
    return { ok: true, record }
  }

  async _commitOrRollback (before, stage, tableKey = null) {
    try {
      this._prune()
      if (tableKey && !this.tables.has(String(tableKey).toLowerCase())) {
        this._hydrateData(before)
        return diagnostic('relay-absence', stage, 'table-expired-during-commit', { paused: true })
      }
      await this._save()
      return { ok: true }
    } catch (err) {
      try { this._hydrateData(before) } catch (restoreErr) {
        this._log('relay-absence-rollback-error', { stage, error: message(restoreErr) })
      }
      // The save may have failed before or after atomic rename. Do not let an
      // older in-memory rollback overwrite a possibly newer durable snapshot.
      // A fresh start must reload and advance the signed durable generation.
      this.started = false
      this.persistenceFaulted = true
      this._log('relay-absence-persist-error', { stage, error: message(err) })
      return diagnostic('relay-absence', stage, 'persistence-failed', { paused: true })
    }
  }

  async _serialize (operation) {
    const prior = this._operationTail
    let release
    this._operationTail = new Promise(resolve => { release = resolve })
    await prior
    try {
      return await operation()
    } finally {
      release()
    }
  }

  _prune () {
    const now = this._time()
    for (const [tableKey, record] of this.tables) {
      if (record.config.expiresAt < now || (this.tableActive && !this.tableActive(tableKey))) {
        this.tables.delete(tableKey)
        continue
      }
      for (const [key, item] of record.issuedAbsence) if (item.expiresAt < now) record.issuedAbsence.delete(key)
      for (const [key, item] of record.issuedRotation) if (item.expiresAt < now) record.issuedRotation.delete(key)
      pruneExpiredTransitionRequests(record, now)
    }
  }

  _stateData (opts = {}) {
    if (this.tables.size > this.maxTables) throw new Error('persisted tables exceed configured limit')
    const tables = [...this.tables.values()].sort((a, b) => a.tableKey.localeCompare(b.tableKey)).map(record => {
      const item = {
        tableKey: record.tableKey,
        config: record.config,
        catalogue: record.catalogue,
        configHistory: sortedEntries(record.configHistory),
        catalogueHistory: sortedEntries(record.catalogueHistory),
        roster: record.roster,
        leaseHighWater: sortedEntries(record.leaseHighWater),
        leases: sortedEntries(record.leases),
        relayHealth: sortedEntries(record.relayHealth),
        relayHealthEquivocations: sortedEntries(record.relayHealthEquivocations),
        removalEvidence: sortedEntries(record.removalEvidence),
        healthIssuedAtHighWater: record.healthIssuedAtHighWater,
        issuedAbsence: sortedEntries(record.issuedAbsence),
        issuedRotation: sortedEntries(record.issuedRotation),
        certificates: sortedEntries(record.certificates),
        rotations: sortedEntries(record.rotations),
        transitionLocks: sortedEntries(record.transitionLocks),
        replayGuard: opts.replayOverride?.get(record.tableKey) || record.replayGuard.snapshot()
      }
      assertPersistedTableBounds(item, this)
      return item
    })
    const data = {
      stateVersion: RELAY_ABSENCE_STATE_VERSION,
      protocolVersion: RELAY_ABSENCE_PROTOCOL_VERSION,
      relayId: this.relayId,
      bootEpoch: this.bootEpoch,
      generation: opts.generation ?? this.generation,
      tables
    }
    if (jsonBytes(data) > RELAY_ABSENCE_MAX_STATE_BYTES) throw new Error('relay absence state exceeds maximum bytes')
    return data
  }

  _snapshot (generation) {
    const data = this._stateData({ generation })
    const digest = b4a.from(hashRelayAbsenceValue(data), 'hex')
    const signature = b4a.alloc(sodium.crypto_sign_BYTES)
    sodium.crypto_sign_detached(signature, digest, this.keyPair.secretKey)
    const snapshot = { ...data, signature: b4a.toString(signature, 'hex') }
    if (jsonBytes(snapshot) > RELAY_ABSENCE_MAX_STATE_BYTES) throw new Error('relay absence state exceeds maximum bytes')
    return snapshot
  }

  _hydrate (snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('relay absence state must be an object')
    assertExactFields(snapshot, STATE_SNAPSHOT_KEYS, 'relay absence state')
    if (jsonBytes(snapshot) > RELAY_ABSENCE_MAX_STATE_BYTES) throw new Error('relay absence state exceeds maximum bytes')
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
    assertExactFields(data, STATE_DATA_KEYS, 'relay absence state data')
    if (!Number.isSafeInteger(data.bootEpoch) || data.bootEpoch < 0) throw new Error('bad persisted boot epoch')
    if (!Number.isSafeInteger(data.generation) || data.generation < 0) throw new Error('bad persisted generation')
    if (!Array.isArray(data.tables)) throw new Error('bad persisted tables')
    if (data.tables.length > this.maxTables) throw new Error('persisted tables exceed configured limit')
    const tables = new Map()
    for (const item of data.tables) {
      const record = hydrateTableRecord(item, this, data.bootEpoch)
      if (tables.has(record.tableKey)) throw new Error('duplicate persisted table')
      tables.set(record.tableKey, record)
    }
    // Publish the hydrated snapshot only after every scalar and every table
    // has passed validation. A signed-but-poisoned snapshot must not leave a
    // partially advanced epoch, generation, or table map behind.
    this.bootEpoch = data.bootEpoch
    this.generation = data.generation
    this.tables = tables
  }

  async _save () {
    const generation = this.generation + 1
    await this.persistence.save(this._snapshot(generation))
    this.generation = generation
  }

  _assertStarted () {
    if (!this.started) {
      const suffix = this.persistenceFaulted ? ' (persistence recovery required)' : ''
      throw new Error('RelayAbsenceAuthority not started' + suffix)
    }
  }

  _time (value) {
    if (Number.isSafeInteger(value) && value >= 0) return value
    const now = this._now()
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('invalid clock')
    return now
  }

  bindTableLifecycle ({ maxTables, tableActive, tableMember } = {}) {
    if (Number.isSafeInteger(maxTables) && maxTables > 0) {
      this.maxTables = Math.min(maxTables, RELAY_ABSENCE_MAX_TABLES)
    }
    if (typeof tableActive === 'function') {
      this.tableActive = tableActive
    }
    if (typeof tableMember === 'function') {
      this.tableMember = tableMember
    }
  }

  async _probeHealth () {
    if (this.healthProbe) {
      try {
        return await this.healthProbe({
          relayId: this.relayId,
          relayBootEpoch: this.bootEpoch,
          context: this._context
        })
      } catch {
        return { healthy: false, discoveryCapable: false }
      }
    }
    const node = this._context?.node
    if (!node || typeof node.getRelayAbsenceHealth !== 'function') {
      return { healthy: false, discoveryCapable: false }
    }
    try {
      const health = await node.getRelayAbsenceHealth()
      if (!health || typeof health.healthy !== 'boolean' || typeof health.discoveryCapable !== 'boolean') {
        return { healthy: false, discoveryCapable: false }
      }
      return health
    } catch {
      return { healthy: false, discoveryCapable: false }
    }
  }
}

export function createJsonRelayAbsencePersistence (storagePath) {
  if (typeof storagePath !== 'string' || !storagePath) throw new Error('relay absence persistence path required')
  return {
    async load () {
      try {
        const info = await stat(storagePath)
        if (!Number.isSafeInteger(info.size) || info.size > RELAY_ABSENCE_MAX_STATE_BYTES) {
          throw new Error('relay absence state exceeds maximum bytes')
        }
        const encoded = await readFile(storagePath, 'utf8')
        if (b4a.byteLength(encoded) > RELAY_ABSENCE_MAX_STATE_BYTES) {
          throw new Error('relay absence state exceeds maximum bytes')
        }
        return JSON.parse(encoded)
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
      let handle = null
      try {
        const encoded = JSON.stringify(snapshot, null, 2)
        if (b4a.byteLength(encoded) > RELAY_ABSENCE_MAX_STATE_BYTES) {
          throw new Error('relay absence state exceeds maximum bytes')
        }
        // bare-fs FileHandle intentionally exposes write(), not Node's
        // FileHandle.writeFile(). Use the common top-level API, then reopen the
        // completed file solely to establish the durability barrier.
        await writeFile(tmp, encoded, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        handle = await open(tmp, 'r+')
        await handle.sync()
        await handle.close()
        handle = null
        try { await chmod(tmp, 0o600) } catch {}
        await rename(tmp, storagePath)
        await syncDirectory(dir)
      } catch (err) {
        if (handle) try { await handle.close() } catch {}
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

async function syncDirectory (directory) {
  let handle = null
  try {
    handle = await open(directory, 'r')
    await handle.sync()
  } catch (err) {
    // Windows and some Bare backends cannot open directory handles. The state
    // file itself is still synced before atomic rename; POSIX additionally
    // receives the directory durability barrier here.
    if (!['EACCES', 'EISDIR', 'ENOSYS', 'EPERM'].includes(err?.code)) throw err
  } finally {
    if (handle) {
      await handle.close()
    }
  }
}

function newTableRecord (tableKey) {
  return {
    tableKey,
    config: null,
    catalogue: null,
    configHistory: new Map(),
    catalogueHistory: new Map(),
    roster: null,
    leaseHighWater: new Map(),
    leases: new Map(),
    relayHealth: new Map(),
    relayHealthEquivocations: new Map(),
    removalEvidence: new Map(),
    healthIssuedAtHighWater: -1,
    issuedAbsence: new Map(),
    issuedRotation: new Map(),
    certificates: new Map(),
    rotations: new Map(),
    transitionLocks: new Map(),
    replayGuard: new RelayAbsenceReplayGuard(undefined, { maxEntries: RELAY_ABSENCE_MAX_REPLAY_ENTRIES })
  }
}

function hydrateTableRecord (item, authority, persistedBootEpoch) {
  assertPersistedTableBounds(item, authority)
  if (typeof item.tableKey !== 'string' || !/^[0-9a-f]{64}$/.test(item.tableKey)) {
    throw new Error('bad persisted table key')
  }

  const catalogueHistory = mapFromEntries(item.catalogueHistory, 'catalogueHistory')
  for (const [fingerprint, value] of catalogueHistory) {
    assertFingerprintKey(fingerprint, 'catalogue history')
    const checked = verifyRelayCatalogue(value, {
      now: Math.max(value?.issuedAt || 0, 0),
      allowExpired: true
    })
    if (!checked.ok || artifactFingerprint(checked.catalogue) !== fingerprint || checked.catalogue.tableKey !== item.tableKey) {
      throw new Error('bad persisted relay catalogue history')
    }
    catalogueHistory.set(fingerprint, checked.catalogue)
  }

  const configHistory = mapFromEntries(item.configHistory, 'configHistory')
  const referencedCatalogues = new Set()
  for (const [fingerprint, value] of configHistory) {
    assertFingerprintKey(fingerprint, 'config history')
    const catalogue = catalogueHistory.get(String(value?.catalogueHash || '').toLowerCase())
    if (!catalogue) throw new Error('persisted config catalogue missing')
    const checked = verifyAbsenceConfig(value, {
      catalogue,
      now: Math.max(value?.issuedAt || 0, catalogue.issuedAt),
      allowExpired: true
    })
    if (!checked.ok || artifactFingerprint(checked.config) !== fingerprint || checked.config.tableKey !== item.tableKey) {
      throw new Error('bad persisted absence config history')
    }
    referencedCatalogues.add(checked.config.catalogueHash)
    configHistory.set(fingerprint, checked.config)
  }
  if (referencedCatalogues.size !== catalogueHistory.size ||
      [...catalogueHistory.keys()].some(fingerprint => !referencedCatalogues.has(fingerprint))) {
    throw new Error('persisted catalogue history is not referenced by config history')
  }

  const currentConfigFingerprint = safeArtifactFingerprint(item.config)
  const currentCatalogueFingerprint = safeArtifactFingerprint(item.catalogue)
  const config = configHistory.get(currentConfigFingerprint)
  const catalogue = catalogueHistory.get(currentCatalogueFingerprint)
  if (!config || !catalogue || config.catalogueHash !== currentCatalogueFingerprint ||
      artifactFingerprint(config) !== artifactFingerprint(item.config) ||
      artifactFingerprint(catalogue) !== artifactFingerprint(item.catalogue)) {
    throw new Error('persisted current policy is not in history')
  }

  const roster = relayRosterTuple(item.roster)
  if (roster.tableKey !== item.tableKey) throw new Error('bad persisted roster table')
  const record = newTableRecord(item.tableKey)
  record.config = config
  record.catalogue = catalogue
  record.configHistory = configHistory
  record.catalogueHistory = catalogueHistory
  record.roster = roster

  const orderedConfigs = [...configHistory.values()].sort((a, b) => a.configSeq - b.configSeq)
  if (orderedConfigs.length === 0) throw new Error('persisted config history is empty')
  const configSequences = new Set()
  const configRosters = orderedConfigs.map(historicalConfig => {
    if (configSequences.has(historicalConfig.configSeq)) throw new Error('persisted config sequence equivocation')
    configSequences.add(historicalConfig.configSeq)
    return validatePersistedRoster(historicalConfig, item.tableKey,
      catalogueHistory.get(historicalConfig.catalogueHash))
  })
  if (config.configSeq !== orderedConfigs[orderedConfigs.length - 1].configSeq) {
    throw new Error('persisted current config is not newest')
  }
  const rosterHistory = [configRosters[0]]

  const rawRotations = mapFromEntries(item.rotations, 'rotations')
  const rotations = new Map()
  const rotationTuples = new Set()
  const orderedRotations = [...rawRotations.entries()].sort((a, b) =>
    Number(a[1]?.request?.currentRelayRosterSeq || 0) - Number(b[1]?.request?.currentRelayRosterSeq || 0))
  for (const [fingerprint, value] of orderedRotations) {
    assertFingerprintKey(fingerprint, 'rotation')
    const policy = policyFromMaps(configHistory, catalogueHistory, value?.request?.configFingerprint)
    const priorRoster = findRosterForContext(rosterHistory, value?.request, 'current')
    const terminalRoster = rosterHistory[rosterHistory.length - 1]
    if (!policy || !priorRoster || !sameRoster(priorRoster, terminalRoster)) {
      throw new Error('persisted rotation history is incomplete or non-linear')
    }
    const tupleKey = relayRotationTupleKey(value.request)
    if (rotationTuples.has(tupleKey)) throw new Error('duplicate persisted rotation tuple')
    rotationTuples.add(tupleKey)
    const checked = verifyRotationCertificate(value, {
      now: Math.max(value?.request?.issuedAt || 0, 0),
      allowExpired: true,
      roster: priorRoster,
      catalogue: policy.catalogue,
      config: policy.config
    })
    if (!checked.ok || checked.fingerprint !== fingerprint) throw new Error('bad persisted rotation certificate')
    rotations.set(fingerprint, checked.certificate)
    rosterHistory.push(validatePersistedRoster(checked.roster, item.tableKey, policy.catalogue))
  }
  record.rotations = rotations
  for (const configRoster of configRosters) {
    if (!findRosterForContext(rosterHistory, configRoster)) throw new Error('persisted config roster is not derivable')
  }
  if (!sameRoster(rosterHistory[rosterHistory.length - 1], roster)) {
    throw new Error('persisted current roster is not the terminal rotation roster')
  }
  const activeCatalogue = catalogueForRoster(record, roster)
  if (!activeCatalogue) throw new Error('persisted current roster catalogue missing')
  validatePersistedRoster(roster, item.tableKey, activeCatalogue)

  const leaseHighWater = mapFromEntries(item.leaseHighWater, 'leaseHighWater')
  for (const [key, value] of leaseHighWater) {
    if (!/^[0-9a-f]{64}:[0-9]+:[0-9a-f]{64}:[0-9a-f]{64}$/.test(key) ||
        !Number.isSafeInteger(value) || value < 0) throw new Error('bad persisted lease high-water')
  }
  const leases = mapFromEntries(item.leases, 'leases')
  if (leases.size !== leaseHighWater.size) throw new Error('persisted lease stream relation mismatch')
  for (const [key, value] of leases) {
    const policy = policyFromMaps(configHistory, catalogueHistory, value?.configFingerprint)
    const leaseRoster = findRosterForContext(rosterHistory, value)
    if (!policy || !leaseRoster) throw new Error('persisted lease policy or roster missing')
    const checked = verifyLivenessLease(value, {
      now: Math.max(value?.issuedAt || 0, 0),
      allowExpired: true,
      roster: leaseRoster,
      relayId: authority.relayId,
      configFingerprint: artifactFingerprint(policy.config),
      graceMs: policy.config.graceMs,
      maxLeaseTtlMs: policy.config.maxLeaseTtlMs
    })
    if (!checked.ok || leaseStreamKey(checked.artifact) !== key ||
        leaseHighWater.get(key) !== checked.artifact.leaseSeq) {
      throw new Error('bad persisted liveness lease')
    }
    leases.set(key, checked.artifact)
  }
  record.leaseHighWater = leaseHighWater
  record.leases = leases

  const relayHealth = mapFromEntries(item.relayHealth, 'relayHealth')
  for (const [relayId, value] of relayHealth) {
    assertFingerprintKey(relayId, 'relay health')
    const checked = verifyRelayHealth(value, {
      now: Math.max(value?.issuedAt || 0, 0),
      allowExpired: true,
      roster
    })
    if (!checked.ok || checked.artifact.relayId !== relayId ||
        !activeCatalogue.relays.some(relay => relay.relayId === relayId)) {
      throw new Error('bad persisted relay health')
    }
    relayHealth.set(relayId, checked.artifact)
  }
  record.relayHealth = relayHealth

  const removalEvidence = mapFromEntries(item.removalEvidence, 'removalEvidence')
  for (const [relayId, value] of removalEvidence) {
    assertFingerprintKey(relayId, 'relay removal evidence')
    const checked = verifyRelayRemovalEvidence(value, {
      now: Math.max(value?.expiresAt || 0, 0),
      allowExpired: true,
      roster
    })
    if (!checked.ok || checked.evidence.relayId !== relayId ||
        !activeCatalogue.relays.some(relay => relay.relayId === relayId)) {
      throw new Error('bad persisted relay removal evidence')
    }
    removalEvidence.set(relayId, checked.evidence)
  }
  record.removalEvidence = removalEvidence

  const equivocations = mapFromEntries(item.relayHealthEquivocations, 'relayHealthEquivocations')
  for (const [relayId, marker] of equivocations) {
    assertFingerprintKey(relayId, 'relay health equivocation')
    assertExactFields(marker, ['relayBootEpoch', 'issuedAt', 'evidence'], 'persisted relay health equivocation')
    if (!Number.isSafeInteger(marker.relayBootEpoch) || marker.relayBootEpoch <= 0 ||
        !Number.isSafeInteger(marker.issuedAt) || marker.issuedAt < 0 || marker.evidence == null) {
      throw new Error('bad persisted relay health equivocation')
    }
    if (!activeCatalogue.relays.some(relay => relay.relayId === relayId)) {
      throw new Error('bad persisted relay health equivocation')
    }
    const retained = removalEvidence.get(relayId)
    if (!retained || retained.evidenceType !== 'health-equivocation' ||
        retained.relayBootEpoch !== marker.relayBootEpoch || retained.observedAt !== marker.issuedAt ||
        artifactFingerprint(retained) !== artifactFingerprint(marker.evidence)) {
      throw new Error('persisted equivocation evidence mismatch')
    }
    equivocations.set(relayId, { ...marker, evidence: retained })
  }
  record.relayHealthEquivocations = equivocations

  if (!Number.isSafeInteger(item.healthIssuedAtHighWater) || item.healthIssuedAtHighWater < -1 ||
      item.healthIssuedAtHighWater < (relayHealth.get(authority.relayId)?.issuedAt ?? -1)) {
    throw new Error('bad persisted relay health high-water')
  }
  record.healthIssuedAtHighWater = item.healthIssuedAtHighWater

  const issuedAbsence = mapFromEntries(item.issuedAbsence, 'issuedAbsence')
  for (const [fingerprint, value] of issuedAbsence) {
    assertFingerprintKey(fingerprint, 'issued absence')
    assertExactFields(value, ['expiresAt', 'attestation'], 'persisted issued absence')
    const policy = policyFromMaps(configHistory, catalogueHistory, value?.attestation?.request?.configFingerprint)
    const requestRoster = findRosterForContext(rosterHistory, value?.attestation?.request)
    if (!policy || !requestRoster) throw new Error('persisted absence policy or roster missing')
    const checked = verifyAbsenceAttestation(value.attestation, {
      now: Math.max(value?.attestation?.issuedAt || 0, 0),
      allowExpired: true,
      roster: requestRoster,
      configFingerprint: artifactFingerprint(policy.config),
      graceMs: policy.config.graceMs,
      maxLeaseTtlMs: policy.config.maxLeaseTtlMs,
      certificateTtlMs: policy.config.certificateTtlMs
    })
    const request = checked.artifact?.request
    const streamKey = request ? leaseStreamKey(request) : ''
    const highWater = leaseHighWater.get(streamKey)
    const backingLease = leases.get(streamKey)
    if (!checked.ok || checked.artifact.requestFingerprint !== fingerprint ||
        value.expiresAt !== checked.artifact.expiresAt ||
        checked.artifact.relayId !== authority.relayId ||
        checked.artifact.relayBootEpoch > persistedBootEpoch ||
        !Number.isSafeInteger(highWater) || !backingLease || highWater < request.leaseSeq ||
        (backingLease.leaseSeq === request.leaseSeq &&
          (!leaseMatchesRequest(backingLease, request) ||
            checked.artifact.lastLeaseFingerprint !== artifactFingerprint(backingLease)))) {
      throw new Error('bad persisted absence attestation')
    }
    issuedAbsence.set(fingerprint, { expiresAt: checked.artifact.expiresAt, attestation: checked.artifact })
  }
  record.issuedAbsence = issuedAbsence

  const issuedRotation = mapFromEntries(item.issuedRotation, 'issuedRotation')
  for (const [fingerprint, value] of issuedRotation) {
    assertFingerprintKey(fingerprint, 'issued rotation')
    assertExactFields(value, ['expiresAt', 'approval'], 'persisted issued rotation')
    const policy = policyFromMaps(configHistory, catalogueHistory, value?.approval?.request?.configFingerprint)
    const requestRoster = findRosterForContext(rosterHistory, value?.approval?.request, 'current')
    if (!policy || !requestRoster) throw new Error('persisted rotation policy or roster missing')
    const checked = verifyRotationApproval(value.approval, {
      now: Math.max(value?.approval?.issuedAt || 0, 0),
      allowExpired: true,
      roster: requestRoster,
      catalogue: policy.catalogue,
      config: policy.config
    })
    if (!checked.ok || checked.artifact.requestFingerprint !== fingerprint ||
        checked.artifact.relayId !== authority.relayId ||
        checked.artifact.relayBootEpoch > persistedBootEpoch ||
        value.expiresAt !== checked.artifact.expiresAt) {
      throw new Error('bad persisted rotation approval')
    }
    issuedRotation.set(fingerprint, { expiresAt: checked.artifact.expiresAt, approval: checked.artifact })
  }
  record.issuedRotation = issuedRotation

  const replayGuard = new RelayAbsenceReplayGuard(item.replayGuard, { maxEntries: RELAY_ABSENCE_MAX_REPLAY_ENTRIES })
  const replayEntries = new Map(replayGuard.snapshot().used)
  const certificates = mapFromEntries(item.certificates, 'certificates')
  const certificateContexts = new Set()
  for (const [fingerprint, value] of certificates) {
    assertFingerprintKey(fingerprint, 'absence certificate')
    const policy = policyFromMaps(configHistory, catalogueHistory, value?.request?.configFingerprint)
    const requestRoster = findRosterForContext(rosterHistory, value?.request)
    if (!policy || !requestRoster) throw new Error('persisted certificate policy or roster missing')
    const checked = verifyAbsenceCertificate(value, {
      now: Math.max(
        value?.request?.issuedAt || 0,
        ...(Array.isArray(value?.attestations) ? value.attestations.map(item => item?.issuedAt || 0) : [0])
      ),
      allowExpired: true,
      roster: requestRoster,
      catalogue: policy.catalogue,
      config: policy.config
    })
    if (!checked.ok) throw new Error('bad persisted absence certificate: ' + checked.reason)
    if (checked.fingerprint !== fingerprint) throw new Error('bad persisted absence certificate key')
    const contextFingerprint = absenceContextFingerprint(checked.certificate.request)
    if (replayEntries.get(contextFingerprint) !== checked.certificate.request.expiresAt) {
      throw new Error('bad persisted absence certificate replay relation')
    }
    certificateContexts.add(contextFingerprint)
    certificates.set(fingerprint, checked.certificate)
  }
  if (replayEntries.size !== certificateContexts.size ||
      [...replayEntries.keys()].some(fingerprint => !certificateContexts.has(fingerprint))) {
    throw new Error('bad persisted replay guard terminal relation')
  }
  record.certificates = certificates
  record.replayGuard = replayGuard

  const transitionLocks = mapFromEntries(item.transitionLocks, 'transitionLocks')
  for (const [tupleKey, lock] of transitionLocks) {
    validateTransitionLock(tupleKey, lock)
    validateTransitionLockSemantics(lock, record, rosterHistory)
  }
  for (const [fingerprint, certificate] of rotations) {
    const lock = transitionLocks.get(relayRotationTupleKey(certificate.request))
    if (!lock || lock.certificateFingerprint !== fingerprint) {
      throw new Error('persisted rotation terminal lock missing')
    }
  }
  record.transitionLocks = transitionLocks
  return record
}

function validatePersistedRoster (value, tableKey, catalogue) {
  if (!catalogue) throw new Error('persisted roster catalogue missing')
  const roster = relayRosterTuple(value)
  if (roster.tableKey !== tableKey) throw new Error('bad persisted roster table')
  const entries = roster.relayIds.map(relayId => catalogue.relays.find(relay => relay.relayId === relayId))
  if (entries.some(entry => !entry) || new Set(entries.map(entry => entry.operatorId)).size !== 3 ||
      new Set(entries.map(entry => entry.failureDomainId)).size !== 3) {
    throw new Error('bad persisted roster independence')
  }
  if (computeActiveRelayRosterHash(tableKey, roster.relayIds, catalogue) !== roster.activeRelayRosterHash) {
    throw new Error('bad persisted roster hash')
  }
  return roster
}

function policyFromMaps (configHistory, catalogueHistory, fingerprint) {
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) return null
  const config = configHistory.get(fingerprint)
  const catalogue = config ? catalogueHistory.get(config.catalogueHash) : null
  return config && catalogue ? { config, catalogue } : null
}

function findRosterForContext (rosters, value, prefix) {
  if (!value) return null
  const field = name => prefix === 'current' ? (prefix + name) : name.charAt(0).toLowerCase() + name.slice(1)
  const tableKey = value.tableKey
  const relayRosterSeq = value[field('RelayRosterSeq')]
  const activeRelayRosterHash = value[field('ActiveRelayRosterHash')]
  const relayEpoch = value[field('RelayEpoch')]
  return rosters.find(roster => roster.tableKey === tableKey && roster.relayRosterSeq === relayRosterSeq &&
    roster.activeRelayRosterHash === activeRelayRosterHash && roster.relayEpoch === relayEpoch) || null
}

function validateTransitionLockSemantics (lock, record, rosterHistory) {
  const certificate = lock.certificateFingerprint == null ? null : record.rotations.get(lock.certificateFingerprint)
  if (lock.certificateFingerprint != null && !certificate) throw new Error('persisted transition certificate missing')
  if (certificate && (relayRotationTupleKey(certificate.request) !== lock.tupleKey ||
      relayRotationSuccessorFingerprint(certificate.request) !== lock.successorFingerprint)) {
    throw new Error('persisted transition certificate mismatch')
  }
  if (lock.request == null) return
  const policy = policyForFingerprint(record, lock.request.configFingerprint)
  const requestRoster = findRosterForContext(rosterHistory, lock.request, 'current')
  if (!policy || !requestRoster) throw new Error('persisted transition policy or roster missing')
  const requestCheck = verifyRotationRequest(lock.request, {
    now: Math.max(lock.request.issuedAt || 0, 0),
    allowExpired: true,
    roster: requestRoster,
    catalogue: policy.catalogue,
    config: policy.config
  })
  if (!requestCheck.ok || artifactFingerprint(requestCheck.request) !== lock.requestFingerprint) {
    throw new Error('bad persisted transition request')
  }
  if (lock.approval != null) {
    const approvalCheck = verifyRotationApproval(lock.approval, {
      now: Math.max(lock.approval.issuedAt || 0, 0),
      allowExpired: true,
      roster: requestRoster,
      catalogue: policy.catalogue,
      config: policy.config
    })
    if (!approvalCheck.ok || approvalCheck.artifact.requestFingerprint !== lock.requestFingerprint) {
      throw new Error('bad persisted transition approval')
    }
  }
  if (certificate && artifactFingerprint(certificate.request) !== lock.requestFingerprint) {
    throw new Error('persisted transition terminal fact mismatch')
  }
}

function assertFingerprintKey (value, name) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error('bad persisted ' + name + ' key')
}

function safeArtifactFingerprint (value) {
  try { return artifactFingerprint(value) } catch { return '' }
}

function leaseStreamKey (value) {
  return [value.tableKey, value.membershipEpoch, value.playerId, value.sessionId].join(':')
}

function normalizedOptionalKey (value) {
  if (value == null) return null
  if (typeof value === 'string') return /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null
  if (b4a.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = b4a.from(value)
    return bytes.byteLength === 32 ? b4a.toString(bytes, 'hex').toLowerCase() : null
  }
  return null
}

function leaseMatchesRequest (lease, request) {
  for (const key of ['tableKey', 'handId', 'membershipEpoch', 'playerId', 'sessionId', 'leaseSeq', 'relayRosterSeq', 'activeRelayRosterHash', 'relayEpoch', 'configFingerprint', 'graceMs']) {
    if (lease[key] !== request[key]) return false
  }
  return lease.issuedAt === request.leaseIssuedAt && lease.expiresAt === request.leaseExpiresAt
}

function compareHealthPosition (a, b) {
  if (a.relayBootEpoch !== b.relayBootEpoch) return a.relayBootEpoch - b.relayBootEpoch
  return a.issuedAt - b.issuedAt
}

function sameRoster (a, b) {
  return a.tableKey === b.tableKey && a.relayRosterSeq === b.relayRosterSeq &&
    a.activeRelayRosterHash === b.activeRelayRosterHash && a.relayEpoch === b.relayEpoch &&
    JSON.stringify(a.relayIds) === JSON.stringify(b.relayIds)
}

function catalogueSupportsRoster (catalogue, roster) {
  if (!catalogue || !roster) return false
  try {
    validatePersistedRoster(roster, roster.tableKey, catalogue)
    return true
  } catch {
    return false
  }
}

function catalogueForRoster (record, roster = record.roster) {
  // Prefer the newest policy catalogue when it represents the active tuple.
  // A delayed terminal rotation may instead require the exact older
  // catalogue fingerprint bound by the certificate which installed it.
  if (catalogueSupportsRoster(record.catalogue, roster)) return record.catalogue
  const rotations = [...record.rotations.values()].sort((a, b) =>
    a.request.currentRelayRosterSeq - b.request.currentRelayRosterSeq ||
    artifactFingerprint(a).localeCompare(artifactFingerprint(b)))
  for (const certificate of rotations) {
    const request = certificate.request
    const nextRoster = relayRosterTuple({
      tableKey: request.tableKey,
      relayRosterSeq: request.nextRelayRosterSeq,
      activeRelayRosterHash: request.nextActiveRelayRosterHash,
      relayEpoch: request.nextRelayEpoch,
      relayIds: request.nextRelayIds
    })
    if (!sameRoster(nextRoster, roster)) continue
    const policy = policyForFingerprint(record, request.configFingerprint)
    if (policy && catalogueSupportsRoster(policy.catalogue, roster)) return policy.catalogue
  }
  return null
}

function livePolicySupportsRoster (record) {
  return catalogueSupportsRoster(record.catalogue, record.roster)
}

function reconcileCatalogueScopedState (record, catalogue) {
  const retainedRelayIds = new Set(catalogue.relays.map(relay => relay.relayId))
  for (const map of [record.relayHealth, record.relayHealthEquivocations, record.removalEvidence]) {
    for (const relayId of map.keys()) {
      if (!retainedRelayIds.has(relayId)) map.delete(relayId)
    }
  }
}

function liveRetainedEntries (map, now) {
  return new Map([...map].filter(([, item]) => item.expiresAt >= now))
}

function pruneExpiredEntries (map, now) {
  for (const [key, item] of map) {
    if (item.expiresAt < now) map.delete(key)
  }
}

function policyForFingerprint (record, fingerprint) {
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/i.test(fingerprint)) return null
  const config = record.configHistory.get(fingerprint.toLowerCase())
  if (!config) return null
  const catalogue = record.catalogueHistory.get(config.catalogueHash)
  return catalogue ? { config, catalogue } : null
}

function rosterForContext (record, value) {
  if (!value) return null
  const candidates = [record.roster]
  for (const config of record.configHistory.values()) candidates.push(relayRosterTuple(config))
  for (const certificate of record.rotations.values()) {
    const request = certificate?.request
    if (!request) continue
    candidates.push(relayRosterTuple({
      tableKey: request.tableKey,
      relayRosterSeq: request.nextRelayRosterSeq,
      activeRelayRosterHash: request.nextActiveRelayRosterHash,
      relayEpoch: request.nextRelayEpoch,
      relayIds: request.nextRelayIds
    }))
  }
  return candidates.find(roster => roster && roster.tableKey === value.tableKey &&
    roster.relayRosterSeq === value.relayRosterSeq &&
    roster.activeRelayRosterHash === value.activeRelayRosterHash &&
    roster.relayEpoch === value.relayEpoch) || null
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

function lockedSuccessorMatches (request, lock) {
  try {
    return relayRotationTupleKey(request) === lock.tupleKey &&
      relayRotationSuccessorFingerprint(request) === lock.successorFingerprint
  } catch {
    return false
  }
}

function pruneExpiredTransitionRequests (record, now) {
  for (const [tupleKey, lock] of record.transitionLocks) {
    if (lock.request && lock.request.expiresAt < now) {
      record.transitionLocks.set(tupleKey, {
        ...lock,
        requestFingerprint: null,
        request: null,
        approval: null
      })
    }
  }
}

function assertPersistedTableBounds (item, authority) {
  assertExactFields(item, TABLE_STATE_KEYS, 'persisted relay absence table')
  if (jsonBytes(item) > RELAY_ABSENCE_MAX_TABLE_STATE_BYTES) {
    throw new Error('persisted relay absence table exceeds maximum bytes')
  }
  assertArrayLimit(item.leaseHighWater, authority.maxLeaseStreams, 'leaseHighWater')
  assertArrayLimit(item.leases, authority.maxLeaseStreams, 'leases')
  assertArrayLimit(item.configHistory, RELAY_ABSENCE_MAX_POLICY_HISTORY, 'configHistory')
  assertArrayLimit(item.catalogueHistory, RELAY_ABSENCE_MAX_POLICY_HISTORY, 'catalogueHistory')
  assertArrayLimit(item.relayHealth, RELAY_ABSENCE_MAX_CATALOGUE_RELAYS, 'relayHealth')
  assertArrayLimit(item.relayHealthEquivocations, RELAY_ABSENCE_MAX_CATALOGUE_RELAYS, 'relayHealthEquivocations')
  assertArrayLimit(item.removalEvidence, RELAY_ABSENCE_MAX_CATALOGUE_RELAYS, 'removalEvidence')
  assertArrayLimit(item.issuedAbsence, authority.maxRetained, 'issuedAbsence')
  assertArrayLimit(item.issuedRotation, authority.maxRetained, 'issuedRotation')
  assertArrayLimit(item.certificates, authority.maxRetained, 'certificates')
  assertArrayLimit(item.rotations, authority.maxRetained, 'rotations')
  assertArrayLimit(item.transitionLocks, authority.maxRetained, 'transitionLocks')
}

function assertArrayLimit (value, max, name) {
  if (!Array.isArray(value)) throw new Error('bad persisted ' + name)
  if (value.length > max) throw new Error('persisted ' + name + ' exceeds configured limit')
}

function assertExactFields (value, fields, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(name + ' must be an object')
  const keys = Object.keys(value)
  const expected = new Set(fields)
  if (keys.length !== fields.length || keys.some(key => !expected.has(key))) {
    throw new Error(name + ' has unknown or missing field')
  }
}

function validateTransitionLock (tupleKey, lock) {
  if (!/^[0-9a-f]{64}$/i.test(tupleKey)) throw new Error('bad persisted transition lock key')
  const fields = [
    'tupleKey',
    'successorFingerprint',
    'requestFingerprint',
    'request',
    'approval',
    'certificateFingerprint',
    'lockedAt'
  ]
  assertExactFields(lock, fields, 'persisted transition lock')
  if (lock.tupleKey !== tupleKey || !/^[0-9a-f]{64}$/i.test(lock.successorFingerprint) ||
      !Number.isSafeInteger(lock.lockedAt) || lock.lockedAt < 0) {
    throw new Error('bad persisted transition lock')
  }
  if (lock.certificateFingerprint != null && !/^[0-9a-f]{64}$/i.test(lock.certificateFingerprint)) {
    throw new Error('bad persisted transition certificate fingerprint')
  }
  if (lock.request == null) {
    if (lock.requestFingerprint != null || lock.approval != null) throw new Error('partial persisted transition request')
    return
  }
  if (!/^[0-9a-f]{64}$/i.test(lock.requestFingerprint) ||
      artifactFingerprint(lock.request) !== lock.requestFingerprint ||
      relayRotationTupleKey(lock.request) !== tupleKey ||
      relayRotationSuccessorFingerprint(lock.request) !== lock.successorFingerprint) {
    throw new Error('bad persisted transition request')
  }
  if (lock.approval != null) {
    if (!lock.approval || typeof lock.approval !== 'object' ||
        lock.approval.requestFingerprint !== lock.requestFingerprint ||
        artifactFingerprint(lock.approval.request) !== lock.requestFingerprint) {
      throw new Error('bad persisted transition approval')
    }
  }
}

function jsonBytes (value) {
  let encoded
  try { encoded = JSON.stringify(value) } catch { throw new Error('relay absence state must be JSON-compatible') }
  if (encoded === undefined) throw new Error('relay absence state must be JSON-compatible')
  return b4a.byteLength(encoded)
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
