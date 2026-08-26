/**
 * Stateful relay-side authority for relay-absence protocol artifacts.
 *
 * Persistence is fail-closed and restart-safe: every successful mutation is
 * written atomically, the relay boot epoch increments before service, and
 * player lease high-water marks survive restarts. The persisted envelope is
 * signed by the relay identity so corrupt or foreign state cannot silently
 * weaken monotonic checks.
 */

import { chmod, open, readFile, rename, mkdir, unlink, writeFile } from 'fs/promises'
import { basename, dirname, join } from 'path'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import {
  RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS,
  RELAY_ABSENCE_CLOCK_SKEW_MS,
  RELAY_ABSENCE_PROTOCOL_VERSION,
  RelayAbsenceReplayGuard,
  absenceContextFingerprint,
  artifactFingerprint,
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
  verifyAbsenceConfig,
  verifyAbsenceRequest,
  verifyLivenessLease,
  verifyRelayHealth,
  verifyRelayRemovalEvidence,
  verifyRotationCertificate,
  verifyRotationRequest
} from './relay-absence.js'

export const RELAY_ABSENCE_STATE_VERSION = 1
export const RELAY_ABSENCE_STATE_FILE = 'poker-relay-absence-state.json'
export const RELAY_ABSENCE_MAX_RETAINED = 256
export const RELAY_ABSENCE_MAX_LEASE_STREAMS = 4096

const SERIALIZED = Symbol('relay-absence-serialized-operation')

export class RelayAbsenceAuthority {
  constructor (opts = {}) {
    this.keyPair = opts.keyPair || null
    this.persistence = opts.persistence || null
    this.persistencePath = typeof opts.persistencePath === 'string' ? opts.persistencePath : null
    this.maxRetained = Number.isSafeInteger(opts.maxRetained) && opts.maxRetained > 0
      ? opts.maxRetained
      : RELAY_ABSENCE_MAX_RETAINED
    this.maxTables = Number.isSafeInteger(opts.maxTables) && opts.maxTables > 0 ? opts.maxTables : 1024
    this.maxLeaseStreams = Number.isSafeInteger(opts.maxLeaseStreams) && opts.maxLeaseStreams > 0
      ? opts.maxLeaseStreams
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
    const snapshot = await this.persistence.load()
    if (snapshot) this._hydrate(snapshot)
    this.bootEpoch++
    for (const record of this.tables.values()) {
      record.relayHealth.delete(this.relayId)
      record.relayHealthEquivocations.delete(this.relayId)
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
    if (!this.started) return
    const before = this._stateData()
    try {
      this._prune()
      await this._save()
      this.started = false
    } catch (err) {
      try { this._hydrateData(before) } catch {}
      this.started = false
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

  async createHealth (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.createHealth(args, SERIALIZED))
    this._assertStarted()
    if (Object.prototype.hasOwnProperty.call(args, 'healthy') || Object.prototype.hasOwnProperty.call(args, 'discoveryCapable')) {
      return diagnostic('relay-health', 'probe', 'caller-health-override', { paused: true })
    }
    const now = this._time(args.now)
    const record = this._activeTable(args.tableKey, now)
    if (!record.ok) return record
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
    const saved = await this._commitOrRollback(before, 'relay-health')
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
    if (!record.catalogue.relays.some(relay => relay.relayId === health.relayId)) {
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
        const saved = await this._commitOrRollback(before, 'relay-health-equivocation')
        if (!saved.ok) return saved
        return diagnostic('relay-health', 'sequence', 'relay-health-equivocation', { paused: true })
      }
    }
    const before = this._stateData()
    record.relayHealth.set(health.relayId, health)
    record.relayHealthEquivocations.delete(health.relayId)
    const saved = await this._commitOrRollback(before, 'relay-health')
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

  async issueAbsenceAttestation (args = {}, serialized) {
    if (serialized !== SERIALIZED) return this._serialize(() => this.issueAbsenceAttestation(args, SERIALIZED))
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
    const ownAttestation = args.certificate?.attestations?.find(item => item?.relayId === this.relayId)
    if (ownAttestation && ownAttestation.relayBootEpoch !== this.bootEpoch) {
      return diagnostic('absence', 'certificate', 'stale-relay-boot-epoch', { paused: true })
    }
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
    let tupleKey
    let successorFingerprint
    try {
      tupleKey = relayRotationTupleKey(args.request)
      successorFingerprint = relayRotationSuccessorFingerprint(args.request)
    } catch (err) {
      return diagnostic('relay-roster', 'rotation-request', reason(err), { paused: true })
    }
    const existingLock = record.transitionLocks.get(tupleKey)
    if (existingLock && existingLock.successorFingerprint !== successorFingerprint) {
      return diagnostic('relay-roster', 'transition-lock', 'conflicting-successor', { paused: true })
    }
    if (existingLock?.approval?.relayBootEpoch === this.bootEpoch) {
      return {
        ok: true,
        approval: existingLock.approval,
        request: existingLock.request,
        requestFingerprint: existingLock.requestFingerprint,
        idempotent: true
      }
    }
    const relayHealth = [...record.relayHealth.values()]
    const requestCheck = verifyRotationRequest(existingLock?.request || args.request, {
      now,
      roster: record.roster,
      catalogue: record.catalogue,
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
    if (record.issuedRotation.has(requestFingerprint) && !existingLock) {
      return diagnostic('relay-roster', 'rotation-approval', 'request-replay', {
        certificateFingerprint: requestFingerprint,
        paused: true
      })
    }
    for (const item of record.issuedRotation.values()) {
      if (existingLock && item.approval.requestFingerprint === existingLock.requestFingerprint) continue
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
      }, {
        now,
        roster: record.roster,
        catalogue: record.catalogue,
        config: record.config,
        relayHealth,
        removalEvidence: [...record.removalEvidence.values()]
      })
    } catch (err) {
      return diagnostic('relay-roster', 'rotation-approval', reason(err), { paused: true })
    }
    const before = this._stateData()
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
    trimMap(record.issuedRotation, this.maxRetained)
    const saved = await this._commitOrRollback(before, 'rotation-approval')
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
    const selfArtifacts = [
      args.certificate?.removedHealth,
      args.certificate?.replacementHealth,
      ...(Array.isArray(args.certificate?.approvals) ? args.certificate.approvals : [])
    ].filter(item => item?.relayId === this.relayId)
    if (selfArtifacts.some(item => item.relayBootEpoch !== this.bootEpoch)) {
      return diagnostic('relay-roster', 'rotation-certificate', 'stale-relay-boot-epoch', { paused: true })
    }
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
    const requestedNext = args.certificate?.request
    if (existingLock && requestedNext && existingRecord.roster.relayRosterSeq === requestedNext.nextRelayRosterSeq &&
        existingRecord.roster.activeRelayRosterHash === requestedNext.nextActiveRelayRosterHash &&
        existingRecord.roster.relayEpoch === requestedNext.nextRelayEpoch) {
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
    const checked = verifyRotationCertificate(args.certificate, {
      now,
      roster: record.roster,
      catalogue: record.catalogue,
      config: record.config,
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
        { now, catalogue: record.catalogue, config: record.config }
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
    trimMap(record.rotations, this.maxRetained)
    const saved = await this._commitOrRollback(before, 'rotation-apply')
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
    const quorum = evaluateRelayQuorum({
      roster: record.roster,
      relayHealth: [...record.relayHealth.values()],
      catalogue: record.catalogue,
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

  async _commitOrRollback (before, stage) {
    try {
      this._prune()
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
      for (const [key, certificate] of record.certificates) if (certificate.request.expiresAt < now) record.certificates.delete(key)
      record.replayGuard.prune(now)
      trimMap(record.transitionLocks, this.maxRetained)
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
      relayHealthEquivocations: sortedEntries(record.relayHealthEquivocations),
      removalEvidence: sortedEntries(record.removalEvidence),
      healthIssuedAtHighWater: record.healthIssuedAtHighWater,
      issuedAbsence: sortedEntries(record.issuedAbsence),
      issuedRotation: sortedEntries(record.issuedRotation),
      certificates: sortedEntries(record.certificates),
      rotations: sortedEntries(record.rotations),
      transitionLocks: sortedEntries(record.transitionLocks),
      replayGuard: opts.replayOverride?.get(record.tableKey) || record.replayGuard.snapshot()
    }))
    return {
      stateVersion: RELAY_ABSENCE_STATE_VERSION,
      protocolVersion: RELAY_ABSENCE_PROTOCOL_VERSION,
      relayId: this.relayId,
      bootEpoch: this.bootEpoch,
      generation: opts.generation ?? this.generation,
      tables
    }
  }

  _snapshot (generation) {
    const data = this._stateData({ generation })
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
      if (record.leaseHighWater.size > this.maxLeaseStreams || record.leases.size > this.maxLeaseStreams) {
        throw new Error('persisted lease streams exceed configured limit')
      }
      record.relayHealth = mapFromEntries(item.relayHealth, 'relayHealth')
      record.relayHealthEquivocations = mapFromEntries(item.relayHealthEquivocations || [], 'relayHealthEquivocations')
      for (const [relayId, marker] of record.relayHealthEquivocations) {
        if (!/^[0-9a-f]{64}$/i.test(relayId) || !marker ||
            !Number.isSafeInteger(marker.relayBootEpoch) || marker.relayBootEpoch <= 0 ||
            !Number.isSafeInteger(marker.issuedAt) || marker.issuedAt < 0 ||
            (marker.evidence != null && marker.evidence.relayId !== relayId)) {
          throw new Error('bad persisted relay health equivocation')
        }
      }
      record.removalEvidence = mapFromEntries(item.removalEvidence || [], 'removalEvidence')
      for (const [relayId, evidence] of record.removalEvidence) {
        const checkedEvidence = verifyRelayRemovalEvidence(evidence, {
          now: evidence?.expiresAt || 0,
          roster
        })
        if (!/^[0-9a-f]{64}$/i.test(relayId) || !checkedEvidence.ok || checkedEvidence.evidence.relayId !== relayId) {
          throw new Error('bad persisted relay removal evidence')
        }
        record.removalEvidence.set(relayId, checkedEvidence.evidence)
      }
      for (const [relayId, marker] of record.relayHealthEquivocations) {
        if (marker.evidence != null) {
          const retained = record.removalEvidence.get(relayId)
          if (!retained || artifactFingerprint(marker.evidence) !== artifactFingerprint(retained)) {
            throw new Error('persisted equivocation evidence mismatch')
          }
          marker.evidence = retained
        }
      }
      const persistedHealthHighWater = item.healthIssuedAtHighWater ?? -1
      if (!Number.isSafeInteger(persistedHealthHighWater) || persistedHealthHighWater < -1) {
        throw new Error('bad persisted relay health high-water')
      }
      // State version 1 snapshots created before artifact 1.2.0 have no
      // explicit ordering high-water. Derive it from the relay's signed own
      // statement so upgrading under a fixed/backward clock cannot replace a
      // newer durable health artifact with an older one.
      record.healthIssuedAtHighWater = Math.max(
        persistedHealthHighWater,
        record.relayHealth.get(this.relayId)?.issuedAt ?? -1
      )
      record.issuedAbsence = mapFromEntries(item.issuedAbsence, 'issuedAbsence')
      record.issuedRotation = mapFromEntries(item.issuedRotation, 'issuedRotation')
      record.certificates = mapFromEntries(item.certificates, 'certificates')
      record.rotations = mapFromEntries(item.rotations, 'rotations')
      record.transitionLocks = mapFromEntries(item.transitionLocks || [], 'transitionLocks')
      record.replayGuard = new RelayAbsenceReplayGuard(item.replayGuard)
      tables.set(record.tableKey, record)
    }
    this.bootEpoch = data.bootEpoch
    if (!Number.isSafeInteger(data.generation) || data.generation < 0) throw new Error('bad persisted generation')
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
    if (Number.isSafeInteger(maxTables) && maxTables > 0) this.maxTables = maxTables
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
      let handle = null
      try {
        // bare-fs FileHandle intentionally exposes write(), not Node's
        // FileHandle.writeFile(). Use the common top-level API, then reopen the
        // completed file solely to establish the durability barrier.
        await writeFile(tmp, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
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
    replayGuard: new RelayAbsenceReplayGuard()
  }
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
  for (const key of ['tableKey', 'handId', 'membershipEpoch', 'playerId', 'sessionId', 'leaseSeq', 'relayRosterSeq', 'activeRelayRosterHash', 'relayEpoch', 'graceMs']) {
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
