/**
 * Relay absence protocol for P2Poker.
 *
 * Relays attest only to liveness facts. They never inspect poker state or
 * select a gameplay result. A valid absence certificate is two signatures
 * from distinct members of the current three-relay roster over one exact,
 * table/hand/member/session-bound request.
 *
 * This module is deliberately runtime-neutral: b4a + sodium-universal only.
 * It is shared by relay services and the Bare/Node client verifier.
 */

import b4a from 'b4a'
import sodium from 'sodium-universal'

export const RELAY_ABSENCE_DOMAIN = 'hiverelay.p2poker.relay-absence.v2'
export const RELAY_ABSENCE_PROTOCOL_VERSION = 2
export const RELAY_ABSENCE_ROSTER_SIZE = 3
export const RELAY_ABSENCE_QUORUM = 2
export const RELAY_ABSENCE_DEFAULT_GRACE_MS = 60_000
export const RELAY_ABSENCE_DEFAULT_MAX_LEASE_TTL_MS = 15_000
export const RELAY_ABSENCE_DEFAULT_CERTIFICATE_TTL_MS = 30_000
export const RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS = 30_000
export const RELAY_ABSENCE_DEFAULT_ROTATION_GRACE_MS = 60_000
export const RELAY_ABSENCE_ROTATION_POLICY = 'expired-health-priority-v1'
export const RELAY_ABSENCE_CLOCK_SKEW_MS = 5_000
export const RELAY_ABSENCE_MAX_CONFIG_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const RELAY_ABSENCE_MAX_CATALOGUE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const RELAY_ABSENCE_MAX_CATALOGUE_RELAYS = 8
export const RELAY_ABSENCE_MAX_ARTIFACT_BYTES = 32 * 1024
export const RELAY_ABSENCE_MAX_ARTIFACT_DEPTH = 12
export const RELAY_ABSENCE_REPLAY_GUARD_VERSION = 1
export const RELAY_ABSENCE_MAX_REPLAY_ENTRIES = 256

const RELAY_ABSENCE_MAX_ARTIFACT_NODES = 4096

// Machine-readable downstream vendoring contract. The source commit recorded
// here is the reviewed v0.24.4-compatible baseline this protocol extends; a
// downstream consumer must additionally pin the reviewed feature commit.
export const RELAY_ABSENCE_VERSION_MANIFEST = Object.freeze({
  artifact: 'p2poker-relay-absence',
  artifactVersion: '2.0.0',
  protocolDomain: RELAY_ABSENCE_DOMAIN,
  protocolVersion: RELAY_ABSENCE_PROTOCOL_VERSION,
  hiveRelayPackageVersion: '0.24.4',
  pokerServiceManifestVersion: '0.5.0',
  reviewedBaseCommit: '53a4ceb2941e677ba1195b7f264f20b20a655dc3',
  clientEntry: 'p2p-hiverelay-client/relay-absence.js',
  relayEntry: 'p2p-hiverelay/core/relay-absence-authority.js',
  wireKinds: Object.freeze([
    'relay-catalogue',
    'absence-config',
    'liveness-lease',
    'absence-request',
    'absence-attestation',
    'absence-certificate',
    'relay-health',
    'relay-activation-proof',
    'relay-removal-evidence',
    'relay-rotation-request',
    'relay-rotation-approval',
    'relay-rotation-certificate'
  ]),
  reviewRequired: true
})

export const RELAY_ABSENCE_KINDS = Object.freeze({
  CATALOGUE: 'relay-catalogue',
  CONFIG: 'absence-config',
  LEASE: 'liveness-lease',
  REQUEST: 'absence-request',
  ATTESTATION: 'absence-attestation',
  CERTIFICATE: 'absence-certificate',
  HEALTH: 'relay-health',
  ACTIVATION_PROOF: 'relay-activation-proof',
  REMOVAL_EVIDENCE: 'relay-removal-evidence',
  ROTATION_REQUEST: 'relay-rotation-request',
  ROTATION_APPROVAL: 'relay-rotation-approval',
  ROTATION_CERTIFICATE: 'relay-rotation-certificate'
})

const HEX_KEY = /^[0-9a-f]{64}$/i
const HEX_SIG = /^[0-9a-f]{128}$/i
const IDENTIFIER = /^[a-z0-9][a-z0-9._:-]{0,63}$/i

const COMMON_KEYS = ['domain', 'version', 'kind']
const CATALOGUE_KEYS = [...COMMON_KEYS, 'tableKey', 'authority', 'catalogueSeq', 'relays', 'issuedAt', 'expiresAt', 'nonce', 'signature']
const CONFIG_KEYS = [...COMMON_KEYS, 'tableKey', 'authority', 'configSeq', 'graceMs', 'maxLeaseTtlMs', 'certificateTtlMs', 'rotationPolicy', 'rotationGraceMs', 'catalogueHash', 'relayRosterSeq', 'activeRelayRosterHash', 'relayEpoch', 'relayIds', 'issuedAt', 'expiresAt', 'nonce', 'signature']
const LEASE_KEYS = [...COMMON_KEYS, 'tableKey', 'handId', 'membershipEpoch', 'playerId', 'sessionId', 'leaseSeq', 'relayRosterSeq', 'activeRelayRosterHash', 'relayEpoch', 'configFingerprint', 'relayId', 'relayBootEpoch', 'graceMs', 'issuedAt', 'expiresAt', 'nonce', 'signature']
const REQUEST_KEYS = [...COMMON_KEYS, 'tableKey', 'handId', 'membershipEpoch', 'playerId', 'sessionId', 'leaseSeq', 'relayRosterSeq', 'activeRelayRosterHash', 'relayEpoch', 'configFingerprint', 'graceMs', 'leaseIssuedAt', 'leaseExpiresAt', 'issuedAtBoundary', 'issuedAt', 'expiresAt', 'nonce']
const ATTESTATION_KEYS = [...COMMON_KEYS, 'request', 'requestFingerprint', 'relayId', 'relayBootEpoch', 'lastLeaseFingerprint', 'issuedAt', 'expiresAt', 'signature']
const CERTIFICATE_KEYS = [...COMMON_KEYS, 'request', 'attestations', 'fingerprint']
const HEALTH_KEYS = [...COMMON_KEYS, 'tableKey', 'relayRosterSeq', 'activeRelayRosterHash', 'relayEpoch', 'relayId', 'relayBootEpoch', 'healthy', 'discoveryCapable', 'issuedAt', 'expiresAt', 'nonce', 'signature']
const ACTIVATION_PROOF_KEYS = [...COMMON_KEYS, 'request', 'catalogue', 'config', 'replacementHealth', 'approvals', 'fingerprint']
const REMOVAL_EVIDENCE_KEYS = [...COMMON_KEYS, 'evidenceType', 'tableKey', 'relayRosterSeq', 'activeRelayRosterHash', 'relayEpoch', 'relayId', 'relayBootEpoch', 'observedAt', 'expiresAt', 'artifacts', 'fingerprint']
const ROTATION_REQUEST_KEYS = [...COMMON_KEYS, 'tableKey', 'currentRelayRosterSeq', 'currentActiveRelayRosterHash', 'currentRelayEpoch', 'removeRelayId', 'replacementRelayId', 'nextRelayRosterSeq', 'nextActiveRelayRosterHash', 'nextRelayEpoch', 'nextRelayIds', 'configFingerprint', 'rotationPolicy', 'rotationGraceMs', 'removedHealthFingerprint', 'removedHealthExpiresAt', 'replacementHealthFingerprint', 'issuedAt', 'expiresAt', 'nonce']
const ROTATION_APPROVAL_KEYS = [...COMMON_KEYS, 'request', 'requestFingerprint', 'relayId', 'relayBootEpoch', 'issuedAt', 'expiresAt', 'signature']
const ROTATION_CERTIFICATE_KEYS = [...COMMON_KEYS, 'request', 'removedHealth', 'replacementHealth', 'approvals', 'fingerprint']

/** Create a table-authority-signed catalogue of approved independent relays. */
export function createSignedRelayCatalogue (fields, tableKeyPair, opts = {}) {
  requireKeyPair(tableKeyPair, 'tableKeyPair')
  const now = integerOption(opts.now, Date.now())
  const tableKey = publicKeyHex(tableKeyPair)
  const raw = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.CATALOGUE,
    tableKey,
    authority: tableKey,
    catalogueSeq: fields?.catalogueSeq,
    relays: fields?.relays,
    issuedAt: fields?.issuedAt ?? now,
    expiresAt: fields?.expiresAt ?? (now + RELAY_ABSENCE_MAX_CONFIG_TTL_MS),
    nonce: fields?.nonce ?? randomHex(32)
  }
  return signArtifact(normalizeRelayCatalogue(raw, { signature: false, now }), tableKeyPair)
}

export function verifyRelayCatalogue (catalogue, opts = {}) {
  const checked = verifySignedArtifact(catalogue, normalizeRelayCatalogue, 'authority', opts)
  if (!checked.ok) return checked
  return { ok: true, artifact: checked.artifact, catalogue: checked.artifact }
}

export function normalizeRelayCatalogue (catalogue, opts = {}) {
  exactObject(catalogue, CATALOGUE_KEYS, opts.signature !== false ? CATALOGUE_KEYS : CATALOGUE_KEYS.filter(key => key !== 'signature'), 'relay catalogue')
  common(catalogue, RELAY_ABSENCE_KINDS.CATALOGUE)
  const tableKey = keyHex(catalogue.tableKey, 'tableKey')
  const authority = keyHex(catalogue.authority, 'authority')
  if (authority !== tableKey) throw new Error('catalogue authority must equal tableKey')
  const catalogueSeq = uint(catalogue.catalogueSeq, 'catalogueSeq')
  const relays = normalizeCatalogueRelays(catalogue.relays)
  const { issuedAt, expiresAt } = validity(catalogue, {
    now: opts.now,
    maxTtlMs: RELAY_ABSENCE_MAX_CATALOGUE_TTL_MS,
    allowExpired: opts.allowExpired
  })
  const out = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.CATALOGUE,
    tableKey,
    authority,
    catalogueSeq,
    relays,
    issuedAt,
    expiresAt,
    nonce: hexBytes(catalogue.nonce, 32, 'nonce')
  }
  if (opts.signature !== false) out.signature = signatureHex(catalogue.signature)
  return Object.freeze(out)
}

/**
 * Create the signed table/service configuration that establishes the initial
 * current-roster tuple. The default grace is exactly 60 seconds.
 */
export function createSignedAbsenceConfig (fields, tableKeyPair, catalogue, opts = {}) {
  requireKeyPair(tableKeyPair, 'tableKeyPair')
  const now = integerOption(opts.now, Date.now())
  const checkedCatalogue = verifyRelayCatalogue(catalogue, { now })
  if (!checkedCatalogue.ok) throw new Error('invalid relay catalogue: ' + checkedCatalogue.reason)
  const tableKey = publicKeyHex(tableKeyPair)
  if (checkedCatalogue.catalogue.tableKey !== tableKey) throw new Error('catalogue table mismatch')
  const relayIds = normalizeRelayIds(fields?.relayIds)
  const activeRelayRosterHash = computeActiveRelayRosterHash(tableKey, relayIds, checkedCatalogue.catalogue)
  const raw = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.CONFIG,
    tableKey,
    authority: tableKey,
    configSeq: fields?.configSeq ?? 0,
    graceMs: fields?.graceMs ?? RELAY_ABSENCE_DEFAULT_GRACE_MS,
    maxLeaseTtlMs: fields?.maxLeaseTtlMs ?? RELAY_ABSENCE_DEFAULT_MAX_LEASE_TTL_MS,
    certificateTtlMs: fields?.certificateTtlMs ?? RELAY_ABSENCE_DEFAULT_CERTIFICATE_TTL_MS,
    rotationPolicy: fields?.rotationPolicy ?? RELAY_ABSENCE_ROTATION_POLICY,
    rotationGraceMs: fields?.rotationGraceMs ?? RELAY_ABSENCE_DEFAULT_ROTATION_GRACE_MS,
    catalogueHash: artifactFingerprint(checkedCatalogue.catalogue),
    relayRosterSeq: fields?.relayRosterSeq ?? 0,
    activeRelayRosterHash,
    relayEpoch: fields?.relayEpoch ?? 0,
    relayIds,
    issuedAt: fields?.issuedAt ?? now,
    expiresAt: fields?.expiresAt ?? (now + RELAY_ABSENCE_MAX_CONFIG_TTL_MS),
    nonce: fields?.nonce ?? randomHex(32)
  }
  return signArtifact(normalizeAbsenceConfig(raw, { signature: false, now, catalogue: checkedCatalogue.catalogue }), tableKeyPair)
}

export function verifyAbsenceConfig (config, opts = {}) {
  const checkedCatalogue = verifyRelayCatalogue(opts.catalogue, opts)
  if (!checkedCatalogue.ok) return checkedCatalogue
  const catalogue = checkedCatalogue.catalogue
  const checked = verifySignedArtifact(config, normalizeAbsenceConfig, 'authority', { ...opts, catalogue })
  if (!checked.ok) return checked
  return {
    ok: true,
    config: checked.artifact,
    catalogue,
    roster: relayRosterTuple(checked.artifact)
  }
}

export function normalizeAbsenceConfig (config, opts = {}) {
  exactObject(config, CONFIG_KEYS, opts.signature !== false ? CONFIG_KEYS : CONFIG_KEYS.filter(key => key !== 'signature'), 'absence config')
  common(config, RELAY_ABSENCE_KINDS.CONFIG)
  const tableKey = keyHex(config.tableKey, 'tableKey')
  const authority = keyHex(config.authority, 'authority')
  if (authority !== tableKey) throw new Error('config authority must equal tableKey')
  const relayIds = normalizeRelayIds(config.relayIds)
  const catalogue = opts.catalogue ? normalizeRelayCatalogue(opts.catalogue, { now: opts.now, allowExpired: opts.allowExpired }) : null
  if (!catalogue) throw new Error('relay catalogue required')
  if (catalogue.tableKey !== tableKey) throw new Error('catalogue table mismatch')
  if (artifactFingerprint(catalogue) !== hexBytes(config.catalogueHash, 32, 'catalogueHash')) throw new Error('catalogue hash mismatch')
  validateRosterIndependence(relayIds, catalogue)
  const expectedHash = computeActiveRelayRosterHash(tableKey, relayIds, catalogue)
  if (expectedHash !== hexBytes(config.activeRelayRosterHash, 32, 'activeRelayRosterHash')) throw new Error('active relay roster hash mismatch')
  const graceMs = positiveMs(config.graceMs, 'graceMs')
  const maxLeaseTtlMs = positiveMs(config.maxLeaseTtlMs, 'maxLeaseTtlMs')
  const certificateTtlMs = positiveMs(config.certificateTtlMs, 'certificateTtlMs')
  const rotationPolicy = identifier(config.rotationPolicy, 'rotationPolicy')
  if (rotationPolicy !== RELAY_ABSENCE_ROTATION_POLICY) throw new Error('unsupported rotation policy')
  const rotationGraceMs = positiveMs(config.rotationGraceMs, 'rotationGraceMs')
  if (graceMs < RELAY_ABSENCE_DEFAULT_GRACE_MS) throw new Error('graceMs below protocol minimum')
  if (maxLeaseTtlMs > graceMs) throw new Error('maxLeaseTtlMs exceeds graceMs')
  if (certificateTtlMs > graceMs) throw new Error('certificateTtlMs exceeds graceMs')
  const { issuedAt, expiresAt } = validity(config, {
    now: opts.now,
    maxTtlMs: RELAY_ABSENCE_MAX_CONFIG_TTL_MS,
    allowExpired: opts.allowExpired
  })
  const out = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.CONFIG,
    tableKey,
    authority,
    configSeq: uint(config.configSeq, 'configSeq'),
    graceMs,
    maxLeaseTtlMs,
    certificateTtlMs,
    rotationPolicy,
    rotationGraceMs,
    catalogueHash: hexBytes(config.catalogueHash, 32, 'catalogueHash'),
    relayRosterSeq: uint(config.relayRosterSeq, 'relayRosterSeq'),
    activeRelayRosterHash: expectedHash,
    relayEpoch: uint(config.relayEpoch, 'relayEpoch'),
    relayIds,
    issuedAt,
    expiresAt,
    nonce: hexBytes(config.nonce, 32, 'nonce')
  }
  if (opts.signature !== false) out.signature = signatureHex(config.signature)
  return Object.freeze(out)
}

export function relayRosterTuple (value) {
  return Object.freeze({
    tableKey: keyHex(value.tableKey, 'tableKey'),
    relayRosterSeq: uint(value.relayRosterSeq, 'relayRosterSeq'),
    activeRelayRosterHash: hexBytes(value.activeRelayRosterHash, 32, 'activeRelayRosterHash'),
    relayEpoch: uint(value.relayEpoch, 'relayEpoch'),
    relayIds: normalizeRelayIds(value.relayIds)
  })
}

export function computeActiveRelayRosterHash (tableKey, relayIds, catalogue) {
  tableKey = keyHex(tableKey, 'tableKey')
  relayIds = normalizeRelayIds(relayIds)
  catalogue = normalizeRelayCatalogue(catalogue, { allowExpired: true, now: catalogue?.issuedAt })
  if (catalogue.tableKey !== tableKey) throw new Error('catalogue table mismatch')
  const entries = relayIds.map(relayId => {
    const entry = catalogue.relays.find(relay => relay.relayId === relayId)
    if (!entry) throw new Error('relay is not approved: ' + relayId)
    return entry
  })
  return hashRelayAbsenceValue({
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: 'active-relay-roster',
    tableKey,
    relays: entries
  })
}

/** Create a relay-targeted player-signed short-lived liveness lease. */
export function createLivenessLease (fields, playerKeyPair, opts = {}) {
  requireKeyPair(playerKeyPair, 'playerKeyPair')
  const now = integerOption(opts.now, Date.now())
  const raw = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.LEASE,
    tableKey: fields?.tableKey,
    handId: fields?.handId,
    membershipEpoch: fields?.membershipEpoch,
    playerId: publicKeyHex(playerKeyPair),
    sessionId: fields?.sessionId,
    leaseSeq: fields?.leaseSeq,
    relayRosterSeq: fields?.relayRosterSeq,
    activeRelayRosterHash: fields?.activeRelayRosterHash,
    relayEpoch: fields?.relayEpoch,
    configFingerprint: fields?.configFingerprint ?? (opts.config ? artifactFingerprint(opts.config) : undefined),
    relayId: fields?.relayId,
    relayBootEpoch: fields?.relayBootEpoch,
    graceMs: fields?.graceMs,
    issuedAt: fields?.issuedAt ?? now,
    expiresAt: fields?.expiresAt,
    nonce: fields?.nonce ?? randomHex(32)
  }
  if (raw.expiresAt == null) raw.expiresAt = raw.issuedAt + (opts.ttlMs ?? RELAY_ABSENCE_DEFAULT_MAX_LEASE_TTL_MS)
  return signArtifact(normalizeLivenessLease(raw, { signature: false, now, ...opts }), playerKeyPair)
}

export function verifyLivenessLease (lease, opts = {}) {
  return verifySignedArtifact(lease, normalizeLivenessLease, 'playerId', opts)
}

export function normalizeLivenessLease (lease, opts = {}) {
  exactObject(lease, LEASE_KEYS, opts.signature !== false ? LEASE_KEYS : LEASE_KEYS.filter(key => key !== 'signature'), 'liveness lease')
  common(lease, RELAY_ABSENCE_KINDS.LEASE)
  const { issuedAt, expiresAt } = validity(lease, {
    now: opts.now,
    maxTtlMs: opts.maxLeaseTtlMs ?? RELAY_ABSENCE_DEFAULT_MAX_LEASE_TTL_MS,
    allowExpired: opts.allowExpired
  })
  const out = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.LEASE,
    tableKey: keyHex(lease.tableKey, 'tableKey'),
    handId: uint(lease.handId, 'handId'),
    membershipEpoch: uint(lease.membershipEpoch, 'membershipEpoch'),
    playerId: keyHex(lease.playerId, 'playerId'),
    sessionId: hexBytes(lease.sessionId, 32, 'sessionId'),
    leaseSeq: uint(lease.leaseSeq, 'leaseSeq'),
    relayRosterSeq: uint(lease.relayRosterSeq, 'relayRosterSeq'),
    activeRelayRosterHash: hexBytes(lease.activeRelayRosterHash, 32, 'activeRelayRosterHash'),
    relayEpoch: uint(lease.relayEpoch, 'relayEpoch'),
    configFingerprint: hexBytes(lease.configFingerprint, 32, 'configFingerprint'),
    relayId: keyHex(lease.relayId, 'relayId'),
    relayBootEpoch: positiveUint(lease.relayBootEpoch, 'relayBootEpoch'),
    graceMs: positiveMs(lease.graceMs, 'graceMs'),
    issuedAt,
    expiresAt,
    nonce: hexBytes(lease.nonce, 32, 'nonce')
  }
  if (opts.roster) assertRosterContext(out, opts.roster)
  if (opts.relayId && out.relayId !== keyHex(opts.relayId, 'expected relayId')) throw new Error('wrong relay')
  if (opts.relayBootEpoch != null && out.relayBootEpoch !== positiveUint(opts.relayBootEpoch, 'expected relayBootEpoch')) throw new Error('stale relay boot epoch')
  if (opts.configFingerprint != null && out.configFingerprint !== hexBytes(opts.configFingerprint, 32, 'expected configFingerprint')) throw new Error('config fingerprint mismatch')
  if (opts.graceMs != null && out.graceMs !== positiveMs(opts.graceMs, 'expected graceMs')) throw new Error('grace mismatch')
  if (opts.signature !== false) out.signature = signatureHex(lease.signature)
  return Object.freeze(out)
}

/** Derive the exact common absence request from one accepted lease. */
export function createAbsenceRequest (lease, opts = {}) {
  const checked = verifyLivenessLease(lease, { ...opts, allowExpired: true })
  if (!checked.ok) throw new Error('invalid liveness lease: ' + checked.reason)
  const item = checked.artifact
  const now = integerOption(opts.now, Date.now())
  const issuedAtBoundary = item.expiresAt + item.graceMs
  return normalizeAbsenceRequest({
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.REQUEST,
    tableKey: item.tableKey,
    handId: item.handId,
    membershipEpoch: item.membershipEpoch,
    playerId: item.playerId,
    sessionId: item.sessionId,
    leaseSeq: item.leaseSeq,
    relayRosterSeq: item.relayRosterSeq,
    activeRelayRosterHash: item.activeRelayRosterHash,
    relayEpoch: item.relayEpoch,
    configFingerprint: item.configFingerprint,
    graceMs: item.graceMs,
    leaseIssuedAt: item.issuedAt,
    leaseExpiresAt: item.expiresAt,
    issuedAtBoundary,
    issuedAt: opts.issuedAt ?? now,
    expiresAt: opts.expiresAt ?? (Math.max(now, issuedAtBoundary) + (opts.certificateTtlMs ?? RELAY_ABSENCE_DEFAULT_CERTIFICATE_TTL_MS)),
    nonce: opts.nonce ?? randomHex(32)
  }, opts)
}

export function verifyAbsenceRequest (request, opts = {}) {
  try {
    return { ok: true, request: normalizeAbsenceRequest(request, opts) }
  } catch (err) {
    return failResult('absence', 'request', reasonFromError(err))
  }
}

export function normalizeAbsenceRequest (request, opts = {}) {
  exactObject(request, REQUEST_KEYS, REQUEST_KEYS, 'absence request')
  common(request, RELAY_ABSENCE_KINDS.REQUEST)
  const leaseIssuedAt = uint(request.leaseIssuedAt, 'leaseIssuedAt')
  const leaseExpiresAt = uint(request.leaseExpiresAt, 'leaseExpiresAt')
  if (leaseExpiresAt < leaseIssuedAt) throw new Error('lease expiry before issue')
  const graceMs = positiveMs(request.graceMs, 'graceMs')
  const issuedAtBoundary = uint(request.issuedAtBoundary, 'issuedAtBoundary')
  if (issuedAtBoundary !== leaseExpiresAt + graceMs) throw new Error('issued-at boundary mismatch')
  const issuedAt = uint(request.issuedAt, 'issuedAt')
  const expiresAt = uint(request.expiresAt, 'expiresAt')
  if (issuedAt < leaseIssuedAt) throw new Error('request issued before lease')
  if (expiresAt < issuedAt) throw new Error('request expiry before issue')
  const certificateTtlMs = opts.certificateTtlMs ?? RELAY_ABSENCE_DEFAULT_CERTIFICATE_TTL_MS
  if (issuedAt > issuedAtBoundary + certificateTtlMs) throw new Error('request issued too late')
  if (expiresAt < issuedAtBoundary || expiresAt > issuedAtBoundary + certificateTtlMs) throw new Error('request validity too long')
  const now = integerOption(opts.now, Date.now())
  if (!opts.allowExpired && expiresAt < now) throw new Error('request expired')
  if (issuedAt > now + RELAY_ABSENCE_CLOCK_SKEW_MS) throw new Error('request not yet valid')
  const out = Object.freeze({
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.REQUEST,
    tableKey: keyHex(request.tableKey, 'tableKey'),
    handId: uint(request.handId, 'handId'),
    membershipEpoch: uint(request.membershipEpoch, 'membershipEpoch'),
    playerId: keyHex(request.playerId, 'playerId'),
    sessionId: hexBytes(request.sessionId, 32, 'sessionId'),
    leaseSeq: uint(request.leaseSeq, 'leaseSeq'),
    relayRosterSeq: uint(request.relayRosterSeq, 'relayRosterSeq'),
    activeRelayRosterHash: hexBytes(request.activeRelayRosterHash, 32, 'activeRelayRosterHash'),
    relayEpoch: uint(request.relayEpoch, 'relayEpoch'),
    configFingerprint: hexBytes(request.configFingerprint, 32, 'configFingerprint'),
    graceMs,
    leaseIssuedAt,
    leaseExpiresAt,
    issuedAtBoundary,
    issuedAt,
    expiresAt,
    nonce: hexBytes(request.nonce, 32, 'nonce')
  })
  if (opts.roster) assertRosterContext(out, opts.roster)
  if (opts.configFingerprint != null && out.configFingerprint !== hexBytes(opts.configFingerprint, 32, 'expected configFingerprint')) throw new Error('config fingerprint mismatch')
  if (opts.graceMs != null && out.graceMs !== positiveMs(opts.graceMs, 'expected graceMs')) throw new Error('grace mismatch')
  if (opts.maxLeaseTtlMs != null && leaseExpiresAt - leaseIssuedAt > positiveMs(opts.maxLeaseTtlMs, 'expected maxLeaseTtlMs')) throw new Error('lease validity too long')
  return out
}

export function createAbsenceAttestation (request, lease, relayKeyPair, fields = {}, opts = {}) {
  requireKeyPair(relayKeyPair, 'relayKeyPair')
  const now = integerOption(opts.now, Date.now())
  const normalizedRequest = normalizeAbsenceRequest(request, { ...opts, now })
  const checkedLease = verifyLivenessLease(lease, { ...opts, now, allowExpired: true })
  if (!checkedLease.ok) throw new Error('invalid liveness lease: ' + checkedLease.reason)
  assertLeaseMatchesRequest(checkedLease.artifact, normalizedRequest)
  const relayId = publicKeyHex(relayKeyPair)
  if (checkedLease.artifact.relayId !== relayId) throw new Error('lease targets another relay')
  if (now < normalizedRequest.issuedAtBoundary) throw new Error('early absence issuance')
  if (fields.relayBootEpoch != null && fields.relayBootEpoch !== checkedLease.artifact.relayBootEpoch) throw new Error('lease/attestation boot epoch mismatch')
  const raw = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.ATTESTATION,
    request: normalizedRequest,
    requestFingerprint: artifactFingerprint(normalizedRequest),
    relayId,
    relayBootEpoch: fields.relayBootEpoch ?? checkedLease.artifact.relayBootEpoch,
    lastLeaseFingerprint: artifactFingerprint(checkedLease.artifact),
    issuedAt: fields.issuedAt ?? now,
    expiresAt: fields.expiresAt ?? normalizedRequest.expiresAt
  }
  return signArtifact(normalizeAbsenceAttestation(raw, { signature: false, now, ...opts }), relayKeyPair)
}

export function verifyAbsenceAttestation (attestation, opts = {}) {
  return verifySignedArtifact(attestation, normalizeAbsenceAttestation, 'relayId', opts)
}

export function normalizeAbsenceAttestation (attestation, opts = {}) {
  exactObject(attestation, ATTESTATION_KEYS, opts.signature !== false ? ATTESTATION_KEYS : ATTESTATION_KEYS.filter(key => key !== 'signature'), 'absence attestation')
  common(attestation, RELAY_ABSENCE_KINDS.ATTESTATION)
  const request = normalizeAbsenceRequest(attestation.request, opts)
  const requestFingerprint = hexBytes(attestation.requestFingerprint, 32, 'requestFingerprint')
  if (requestFingerprint !== artifactFingerprint(request)) throw new Error('request fingerprint mismatch')
  const issuedAt = uint(attestation.issuedAt, 'issuedAt')
  const expiresAt = uint(attestation.expiresAt, 'expiresAt')
  if (issuedAt < request.issuedAtBoundary) throw new Error('early absence issuance')
  if (issuedAt > expiresAt) throw new Error('attestation issued after expiry')
  if (issuedAt > integerOption(opts.now, Date.now()) + RELAY_ABSENCE_CLOCK_SKEW_MS) throw new Error('attestation not yet valid')
  if (expiresAt !== request.expiresAt) throw new Error('attestation expiry mismatch')
  if (!opts.allowExpired && expiresAt < integerOption(opts.now, Date.now())) throw new Error('attestation expired')
  const out = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.ATTESTATION,
    request,
    requestFingerprint,
    relayId: keyHex(attestation.relayId, 'relayId'),
    relayBootEpoch: positiveUint(attestation.relayBootEpoch, 'relayBootEpoch'),
    lastLeaseFingerprint: hexBytes(attestation.lastLeaseFingerprint, 32, 'lastLeaseFingerprint'),
    issuedAt,
    expiresAt
  }
  if (opts.roster) {
    assertRosterContext(request, opts.roster)
    if (!opts.roster.relayIds.includes(out.relayId)) throw new Error('unknown relay')
  }
  const expectedBoot = bootEpochFor(opts.relayHealth, out.relayId, opts)
  if (expectedBoot != null && expectedBoot !== out.relayBootEpoch) throw new Error('stale relay boot epoch')
  if (opts.requireRelayHealth && expectedBoot == null) throw new Error('relay health required')
  if (opts.signature !== false) out.signature = signatureHex(attestation.signature)
  return Object.freeze(out)
}

export function createAbsenceCertificate (request, attestations, opts = {}) {
  const normalizedRequest = normalizeAbsenceRequest(request, opts)
  if (!Array.isArray(attestations) || attestations.length < RELAY_ABSENCE_QUORUM) {
    return failResult('absence', 'quorum', 'relay-quorum-unavailable', { paused: true })
  }
  const sortedAttestations = attestations.slice().sort((a, b) => String(a?.relayId || '').localeCompare(String(b?.relayId || '')))
  const artifact = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.CERTIFICATE,
    request: normalizedRequest,
    attestations: sortedAttestations,
    fingerprint: ''
  }
  artifact.fingerprint = artifactFingerprint({ ...artifact, fingerprint: undefined })
  const checked = verifyAbsenceCertificate(artifact, { ...opts, consume: false })
  return checked.ok ? checked.certificate : checked
}

export function verifyAbsenceCertificate (certificate, opts = {}) {
  try {
    const roster = relayRosterTuple(opts.roster)
    const historicalReplay = opts.allowExpired === true
    const catalogueCheck = verifyRelayCatalogue(opts.catalogue, { now: opts.now, allowExpired: historicalReplay })
    if (!catalogueCheck.ok) throw new Error(catalogueCheck.reason)
    const catalogue = catalogueCheck.catalogue
    if (catalogue.tableKey !== roster.tableKey) throw new Error('catalogue table mismatch')
    validateRosterIndependence(roster.relayIds, catalogue)
    if (computeActiveRelayRosterHash(roster.tableKey, roster.relayIds, catalogue) !== roster.activeRelayRosterHash) {
      throw new Error('active relay roster hash mismatch')
    }
    const configCheck = verifyAbsenceConfig(opts.config, {
      catalogue,
      now: opts.now,
      allowExpired: historicalReplay
    })
    if (!configCheck.ok) throw new Error('signed absence policy config required: ' + configCheck.reason)
    const config = configCheck.config
    if (config.tableKey !== roster.tableKey) throw new Error('config table mismatch')
    const configFingerprint = artifactFingerprint(config)
    const verifyOpts = {
      ...opts,
      roster,
      catalogue,
      config,
      configFingerprint,
      graceMs: config.graceMs,
      maxLeaseTtlMs: config.maxLeaseTtlMs,
      certificateTtlMs: config.certificateTtlMs,
      // Live acceptance is bound to the newest fresh healthy boot. Historical
      // replay instead verifies the already-signed fact against its archived
      // roster/catalogue and must not change when a relay later restarts.
      relayHealth: historicalReplay ? undefined : opts.relayHealth,
      requireRelayHealth: !historicalReplay
    }
    exactObject(certificate, CERTIFICATE_KEYS, CERTIFICATE_KEYS, 'absence certificate')
    common(certificate, RELAY_ABSENCE_KINDS.CERTIFICATE)
    const request = normalizeAbsenceRequest(certificate.request, verifyOpts)
    if (opts.expectedContext != null) assertExpectedAbsenceContext(request, opts.expectedContext)
    if (!Array.isArray(certificate.attestations)) throw new Error('attestations must be an array')
    if (certificate.attestations.length !== RELAY_ABSENCE_QUORUM) throw new Error('certificate requires exactly two attestations')
    const attestations = certificate.attestations.map(item => {
      const checked = verifyAbsenceAttestation(item, verifyOpts)
      if (!checked.ok) throw new Error(checked.reason)
      if (checked.artifact.requestFingerprint !== artifactFingerprint(request)) throw new Error('mixed absence contexts')
      return checked.artifact
    }).sort((a, b) => a.relayId.localeCompare(b.relayId))
    if (new Set(attestations.map(item => item.relayId)).size !== RELAY_ABSENCE_QUORUM) throw new Error('duplicate relay identity')
    const normalized = {
      domain: RELAY_ABSENCE_DOMAIN,
      version: RELAY_ABSENCE_PROTOCOL_VERSION,
      kind: RELAY_ABSENCE_KINDS.CERTIFICATE,
      request,
      attestations,
      fingerprint: hexBytes(certificate.fingerprint, 32, 'fingerprint')
    }
    const expectedFingerprint = artifactFingerprint({ ...normalized, fingerprint: undefined })
    if (normalized.fingerprint !== expectedFingerprint) throw new Error('certificate fingerprint mismatch')
    const replayGuard = opts.replayGuard
    if (opts.consume === true) {
      if (!replayGuard || typeof replayGuard.consume !== 'function') throw new Error('replay guard required')
      if (!replayGuard.consume(absenceContextFingerprint(request), request.expiresAt, integerOption(opts.now, Date.now()))) throw new Error('certificate replay')
    }
    return { ok: true, certificate: deepFreeze(normalized), fingerprint: normalized.fingerprint }
  } catch (err) {
    return failResult('absence', 'certificate', reasonFromError(err), {
      certificateFingerprint: safeFingerprint(certificate)
    })
  }
}

export function createRelayHealth (fields, relayKeyPair, opts = {}) {
  requireKeyPair(relayKeyPair, 'relayKeyPair')
  const now = integerOption(opts.now, Date.now())
  const raw = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.HEALTH,
    tableKey: fields?.tableKey,
    relayRosterSeq: fields?.relayRosterSeq,
    activeRelayRosterHash: fields?.activeRelayRosterHash,
    relayEpoch: fields?.relayEpoch,
    relayId: publicKeyHex(relayKeyPair),
    relayBootEpoch: fields?.relayBootEpoch,
    healthy: fields?.healthy !== false,
    discoveryCapable: fields?.discoveryCapable !== false,
    issuedAt: fields?.issuedAt ?? now,
    expiresAt: fields?.expiresAt ?? (now + RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS),
    nonce: fields?.nonce ?? randomHex(32)
  }
  return signArtifact(normalizeRelayHealth(raw, { signature: false, now, ...opts }), relayKeyPair)
}

export function verifyRelayHealth (health, opts = {}) {
  return verifySignedArtifact(health, normalizeRelayHealth, 'relayId', opts)
}

export function normalizeRelayHealth (health, opts = {}) {
  exactObject(health, HEALTH_KEYS, opts.signature !== false ? HEALTH_KEYS : HEALTH_KEYS.filter(key => key !== 'signature'), 'relay health')
  common(health, RELAY_ABSENCE_KINDS.HEALTH)
  const { issuedAt, expiresAt } = validity(health, {
    now: opts.now,
    maxTtlMs: RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS,
    allowExpired: opts.allowExpired
  })
  if (typeof health.healthy !== 'boolean') throw new Error('healthy must be boolean')
  if (typeof health.discoveryCapable !== 'boolean') throw new Error('discoveryCapable must be boolean')
  const out = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.HEALTH,
    tableKey: keyHex(health.tableKey, 'tableKey'),
    relayRosterSeq: uint(health.relayRosterSeq, 'relayRosterSeq'),
    activeRelayRosterHash: hexBytes(health.activeRelayRosterHash, 32, 'activeRelayRosterHash'),
    relayEpoch: uint(health.relayEpoch, 'relayEpoch'),
    relayId: keyHex(health.relayId, 'relayId'),
    relayBootEpoch: positiveUint(health.relayBootEpoch, 'relayBootEpoch'),
    healthy: health.healthy,
    discoveryCapable: health.discoveryCapable,
    issuedAt,
    expiresAt,
    nonce: hexBytes(health.nonce, 32, 'nonce')
  }
  if (opts.roster) assertRosterContext(out, opts.roster)
  if (opts.signature !== false) out.signature = signatureHex(health.signature)
  return Object.freeze(out)
}

/**
 * Reduce an unordered set of signed health statements to one authoritative
 * statement per relay. Ordering is exclusively `(relayBootEpoch, issuedAt)`;
 * health flags are deliberately considered only after the newest position is
 * selected. Two different, valid statements at the same newest position are
 * equivocation and remove that relay from the result until a strictly newer
 * statement is observed. This makes the reduction deterministic regardless
 * of transport or replay order.
 */
export function reduceRelayHealth (relayHealth, opts = {}) {
  const positions = new Map()
  for (const statement of Array.isArray(relayHealth) ? relayHealth : []) {
    const checked = verifyRelayHealth(statement, {
      now: opts.now,
      roster: opts.roster,
      // Freshness is evaluated only after newest-position reduction. If an
      // expired newer negative were dropped here, an older positive with a
      // longer TTL could incorrectly resurrect the relay.
      allowExpired: true
    })
    if (!checked.ok) continue
    const value = checked.artifact
    const fingerprint = artifactFingerprint(value)
    const prior = positions.get(value.relayId)
    if (!prior || healthPositionCompare(value, prior.value) > 0) {
      positions.set(value.relayId, { value, fingerprint, equivocated: false })
      continue
    }
    const order = healthPositionCompare(value, prior.value)
    if (order < 0 || fingerprint === prior.fingerprint) continue
    positions.set(value.relayId, { value: prior.value, fingerprint: prior.fingerprint, equivocated: true })
  }
  const reduced = new Map()
  for (const [relayId, position] of positions) {
    if (!position.equivocated) reduced.set(relayId, position.value)
  }
  return reduced
}

export function evaluateRelayQuorum ({ roster, relayHealth, catalogue, now = Date.now() } = {}) {
  try {
    roster = relayRosterTuple(roster)
    const catalogueCheck = verifyRelayCatalogue(catalogue, { now })
    if (!catalogueCheck.ok) throw new Error(catalogueCheck.reason)
    catalogue = catalogueCheck.catalogue
    validateRosterIndependence(roster.relayIds, catalogue)
    if (computeActiveRelayRosterHash(roster.tableKey, roster.relayIds, catalogue) !== roster.activeRelayRosterHash) {
      throw new Error('active relay roster hash mismatch')
    }
    const reduced = reduceRelayHealth(relayHealth, { now, roster })
    const healthy = new Set()
    for (const value of reduced.values()) {
      if (roster.relayIds.includes(value.relayId) && value.expiresAt >= now && value.healthy && value.discoveryCapable) healthy.add(value.relayId)
    }
    if (healthy.size < RELAY_ABSENCE_QUORUM) {
      return failResult('relay-roster', 'quorum', 'relay-quorum-unavailable', { paused: true, availableRelays: healthy.size })
    }
    return { ok: true, paused: false, availableRelays: healthy.size }
  } catch (err) {
    return failResult('relay-roster', 'quorum', reasonFromError(err), { paused: true, availableRelays: 0 })
  }
}

/**
 * Compact, non-recursive proof that both surviving relays authorized a roster
 * transition and that every member of the successor roster produced a signed
 * artifact during that transition. It deliberately omits the prior removal
 * evidence: this proof establishes successor activation, not a second route
 * for re-authorizing the prior removal.
 */
export function createRelayActivationProof (request, replacementHealth, approvals, opts = {}) {
  const artifact = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.ACTIVATION_PROOF,
    request,
    catalogue: opts.catalogue,
    config: opts.config,
    replacementHealth,
    approvals: Array.isArray(approvals)
      ? approvals.slice().sort((a, b) => String(a?.relayId || '').localeCompare(String(b?.relayId || '')))
      : approvals,
    fingerprint: ''
  }
  artifact.fingerprint = artifactFingerprint({ ...artifact, fingerprint: undefined })
  const checked = verifyRelayActivationProof(artifact, opts)
  return checked.ok ? checked.proof : checked
}

export function verifyRelayActivationProof (proof, opts = {}) {
  try {
    return { ok: true, ...normalizeRelayActivationProof(proof, opts) }
  } catch (err) {
    return failResult('relay-roster', 'activation-proof', reasonFromError(err), {
      certificateFingerprint: safeFingerprint(proof),
      paused: true
    })
  }
}

export function normalizeRelayActivationProof (proof, opts = {}) {
  exactObject(proof, ACTIVATION_PROOF_KEYS, ACTIVATION_PROOF_KEYS, 'relay activation proof')
  common(proof, RELAY_ABSENCE_KINDS.ACTIVATION_PROOF)
  const now = integerOption(opts.now, Date.now())
  const catalogueCheck = verifyRelayCatalogue(proof.catalogue, { now, allowExpired: true })
  if (!catalogueCheck.ok) throw new Error(catalogueCheck.reason)
  const catalogue = catalogueCheck.catalogue
  const configCheck = verifyAbsenceConfig(proof.config, { catalogue, now, allowExpired: true })
  if (!configCheck.ok) throw new Error(configCheck.reason)
  const config = configCheck.config
  const priorRoster = priorRosterForRotation(proof.request, catalogue)
  const request = normalizeRotationRequest(proof.request, {
    now,
    allowExpired: true,
    roster: priorRoster,
    catalogue,
    config
  })
  const replacementCheck = verifyRelayHealth(proof.replacementHealth, {
    now,
    allowExpired: true,
    roster: priorRoster
  })
  if (!replacementCheck.ok) throw new Error(replacementCheck.reason)
  const replacementHealth = replacementCheck.artifact
  if (replacementHealth.relayId !== request.replacementRelayId ||
      artifactFingerprint(replacementHealth) !== request.replacementHealthFingerprint ||
      !replacementHealth.healthy || !replacementHealth.discoveryCapable) {
    throw new Error('activation replacement health mismatch')
  }
  if (!Array.isArray(proof.approvals) || proof.approvals.length !== RELAY_ABSENCE_QUORUM) {
    throw new Error('activation proof requires exactly two approvals')
  }
  const approvals = proof.approvals.map(item => {
    const checked = verifyRotationApproval(item, {
      now,
      allowExpired: true,
      roster: priorRoster,
      catalogue,
      config,
      requireRelayHealth: false
    })
    if (!checked.ok) throw new Error(checked.reason)
    if (checked.artifact.requestFingerprint !== artifactFingerprint(request)) throw new Error('mixed rotation contexts')
    return checked.artifact
  }).sort((a, b) => a.relayId.localeCompare(b.relayId))
  const survivors = priorRoster.relayIds.filter(id => id !== request.removeRelayId).sort()
  if (stable(approvals.map(item => item.relayId)) !== stable(survivors)) throw new Error('activation proof requires surviving relay quorum')
  const normalized = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.ACTIVATION_PROOF,
    request,
    catalogue,
    config,
    replacementHealth,
    approvals,
    fingerprint: hexBytes(proof.fingerprint, 32, 'fingerprint')
  }
  const expectedFingerprint = artifactFingerprint({ ...normalized, fingerprint: undefined })
  if (normalized.fingerprint !== expectedFingerprint) throw new Error('activation proof fingerprint mismatch')
  const roster = relayRosterTuple({
    tableKey: request.tableKey,
    relayRosterSeq: request.nextRelayRosterSeq,
    activeRelayRosterHash: request.nextActiveRelayRosterHash,
    relayEpoch: request.nextRelayEpoch,
    relayIds: request.nextRelayIds
  })
  return { proof: deepFreeze(normalized), roster }
}

export function createHealthRemovalEvidence (health, opts = {}) {
  const checked = verifyRelayHealth(health, { ...opts, allowExpired: true })
  if (!checked.ok) throw new Error('invalid removal health: ' + checked.reason)
  const item = checked.artifact
  return buildRelayRemovalEvidence('health-expiry', opts.roster, item.relayId, item.relayBootEpoch, item.issuedAt, item.expiresAt, [item], opts)
}

export function createHealthEquivocationEvidence (statements, opts = {}) {
  if (!Array.isArray(statements) || statements.length !== 2) throw new Error('health equivocation requires exactly two statements')
  const checked = statements.map(statement => {
    const result = verifyRelayHealth(statement, { ...opts, allowExpired: true })
    if (!result.ok) throw new Error('invalid equivocation health: ' + result.reason)
    return result.artifact
  }).sort((a, b) => artifactFingerprint(a).localeCompare(artifactFingerprint(b)))
  const [a, b] = checked
  if (a.relayId !== b.relayId || a.relayBootEpoch !== b.relayBootEpoch || a.issuedAt !== b.issuedAt ||
      artifactFingerprint(a) === artifactFingerprint(b)) {
    throw new Error('health statements are not an equivocation')
  }
  // A relay can produce arbitrarily many statements at one position. Waiting
  // through the protocol maximum TTL is conservative even if a third, unseen
  // conflicting statement used a later expiry than these two.
  const expiresAt = a.issuedAt + RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS
  return buildRelayRemovalEvidence('health-equivocation', opts.roster, a.relayId, a.relayBootEpoch, a.issuedAt, expiresAt, checked, opts)
}

export function createRotationBaselineEvidence (activationProof, relayId, opts = {}) {
  const checked = verifyRelayActivationProof(activationProof, opts)
  if (!checked.ok) throw new Error('invalid relay activation proof: ' + checked.reason)
  const roster = relayRosterTuple(opts.roster || checked.roster)
  if (!sameRosterTuple(roster, checked.roster)) throw new Error('activation proof roster mismatch')
  relayId = keyHex(relayId, 'relayId')
  if (!roster.relayIds.includes(relayId)) throw new Error('activation relay is not current')
  const artifact = activationMemberArtifact(checked.proof, relayId)
  return buildRelayRemovalEvidence(
    'rotation-baseline',
    roster,
    relayId,
    artifact.relayBootEpoch,
    artifact.issuedAt,
    artifact.expiresAt,
    [checked.proof],
    opts
  )
}

export function verifyRelayRemovalEvidence (evidence, opts = {}) {
  try {
    return { ok: true, evidence: normalizeRelayRemovalEvidence(evidence, opts) }
  } catch (err) {
    return failResult('relay-roster', 'removal-evidence', reasonFromError(err), {
      certificateFingerprint: safeFingerprint(evidence),
      paused: true
    })
  }
}

export function normalizeRelayRemovalEvidence (evidence, opts = {}) {
  exactObject(evidence, REMOVAL_EVIDENCE_KEYS, REMOVAL_EVIDENCE_KEYS, 'relay removal evidence')
  common(evidence, RELAY_ABSENCE_KINDS.REMOVAL_EVIDENCE)
  const roster = relayRosterTuple(opts.roster)
  const evidenceType = identifier(evidence.evidenceType, 'evidenceType')
  if (!['health-expiry', 'health-equivocation', 'rotation-baseline'].includes(evidenceType)) {
    throw new Error('unsupported removal evidence type')
  }
  if (!Array.isArray(evidence.artifacts)) throw new Error('removal evidence artifacts must be an array')
  let relayId
  let relayBootEpoch
  let observedAt
  let expiresAt
  let artifacts
  if (evidenceType === 'health-expiry') {
    if (evidence.artifacts.length !== 1) throw new Error('health removal evidence requires one artifact')
    const checked = verifyRelayHealth(evidence.artifacts[0], { ...opts, roster, allowExpired: true })
    if (!checked.ok) throw new Error(checked.reason)
    artifacts = [checked.artifact]
    relayId = checked.artifact.relayId
    relayBootEpoch = checked.artifact.relayBootEpoch
    observedAt = checked.artifact.issuedAt
    expiresAt = checked.artifact.expiresAt
  } else if (evidenceType === 'health-equivocation') {
    if (evidence.artifacts.length !== 2) throw new Error('health equivocation evidence requires two artifacts')
    artifacts = evidence.artifacts.map(item => {
      const checked = verifyRelayHealth(item, { ...opts, roster, allowExpired: true })
      if (!checked.ok) throw new Error(checked.reason)
      return checked.artifact
    }).sort((a, b) => artifactFingerprint(a).localeCompare(artifactFingerprint(b)))
    const [a, b] = artifacts
    if (a.relayId !== b.relayId || a.relayBootEpoch !== b.relayBootEpoch || a.issuedAt !== b.issuedAt ||
        artifactFingerprint(a) === artifactFingerprint(b)) {
      throw new Error('health statements are not an equivocation')
    }
    relayId = a.relayId
    relayBootEpoch = a.relayBootEpoch
    observedAt = a.issuedAt
    expiresAt = a.issuedAt + RELAY_ABSENCE_DEFAULT_HEALTH_TTL_MS
  } else {
    if (evidence.artifacts.length !== 1) throw new Error('rotation baseline evidence requires one activation proof')
    const checked = verifyRelayActivationProof(evidence.artifacts[0], opts)
    if (!checked.ok) throw new Error(checked.reason)
    if (!sameRosterTuple(roster, checked.roster)) throw new Error('activation proof roster mismatch')
    relayId = keyHex(evidence.relayId, 'relayId')
    if (!roster.relayIds.includes(relayId)) throw new Error('activation relay is not current')
    const memberArtifact = activationMemberArtifact(checked.proof, relayId)
    relayBootEpoch = memberArtifact.relayBootEpoch
    observedAt = memberArtifact.issuedAt
    expiresAt = memberArtifact.expiresAt
    artifacts = [checked.proof]
  }
  const normalized = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.REMOVAL_EVIDENCE,
    evidenceType,
    tableKey: keyHex(evidence.tableKey, 'tableKey'),
    relayRosterSeq: uint(evidence.relayRosterSeq, 'relayRosterSeq'),
    activeRelayRosterHash: hexBytes(evidence.activeRelayRosterHash, 32, 'activeRelayRosterHash'),
    relayEpoch: uint(evidence.relayEpoch, 'relayEpoch'),
    relayId,
    relayBootEpoch,
    observedAt,
    expiresAt,
    artifacts,
    fingerprint: hexBytes(evidence.fingerprint, 32, 'fingerprint')
  }
  assertRosterContext(normalized, roster)
  if (normalized.relayId !== keyHex(evidence.relayId, 'relayId') ||
      normalized.relayBootEpoch !== positiveUint(evidence.relayBootEpoch, 'relayBootEpoch') ||
      normalized.observedAt !== uint(evidence.observedAt, 'observedAt') ||
      normalized.expiresAt !== uint(evidence.expiresAt, 'expiresAt')) {
    throw new Error('removal evidence boundary mismatch')
  }
  const expectedFingerprint = artifactFingerprint({ ...normalized, fingerprint: undefined })
  if (normalized.fingerprint !== expectedFingerprint) throw new Error('removal evidence fingerprint mismatch')
  return deepFreeze(normalized)
}

export function createRotationRequest (fields, opts = {}) {
  const now = integerOption(opts.now, Date.now())
  const roster = relayRosterTuple(fields?.roster)
  const catalogueCheck = verifyRelayCatalogue(fields?.catalogue, { now })
  if (!catalogueCheck.ok) throw new Error('invalid relay catalogue: ' + catalogueCheck.reason)
  const catalogue = catalogueCheck.catalogue
  const configCheck = verifyAbsenceConfig(fields?.config, { catalogue, now })
  if (!configCheck.ok) throw new Error('invalid absence config: ' + configCheck.reason)
  const config = configCheck.config
  if (config.tableKey !== roster.tableKey) throw new Error('config table mismatch')
  validateRosterIndependence(roster.relayIds, catalogue)
  if (computeActiveRelayRosterHash(roster.tableKey, roster.relayIds, catalogue) !== roster.activeRelayRosterHash) {
    throw new Error('active relay roster hash mismatch')
  }
  if (Object.prototype.hasOwnProperty.call(fields || {}, 'removeRelayId') ||
      Object.prototype.hasOwnProperty.call(fields || {}, 'replacementRelayId')) {
    throw new Error('caller-selected rotation is forbidden')
  }
  const relayHealth = Array.isArray(fields?.relayHealth) ? fields.relayHealth : []
  const removedEvidence = selectExpiredRelayEvidence(roster, relayHealth, {
    now,
    rotationGraceMs: config.rotationGraceMs,
    removalEvidence: fields?.removalEvidence
  })
  if (!removedEvidence) throw new Error('expired removed-relay health evidence required')
  const removeRelayId = removedEvidence.relayId
  const replacement = deterministicReplacement(roster, catalogue, removeRelayId, relayHealth, { now })
  const replacementRelayId = replacement.relayId
  const replacementHealth = replacement.health
  const nextRelayIds = normalizeRelayIds(roster.relayIds.filter(id => id !== removeRelayId).concat(replacementRelayId))
  validateRosterIndependence(nextRelayIds, catalogue)
  validateReplacementIndependence(replacementRelayId, roster.relayIds.filter(id => id !== removeRelayId), catalogue)
  const request = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.ROTATION_REQUEST,
    tableKey: roster.tableKey,
    currentRelayRosterSeq: roster.relayRosterSeq,
    currentActiveRelayRosterHash: roster.activeRelayRosterHash,
    currentRelayEpoch: roster.relayEpoch,
    removeRelayId,
    replacementRelayId,
    nextRelayRosterSeq: roster.relayRosterSeq + 1,
    nextActiveRelayRosterHash: computeActiveRelayRosterHash(roster.tableKey, nextRelayIds, catalogue),
    nextRelayEpoch: roster.relayEpoch + 1,
    nextRelayIds,
    configFingerprint: artifactFingerprint(config),
    rotationPolicy: config.rotationPolicy,
    rotationGraceMs: config.rotationGraceMs,
    removedHealthFingerprint: artifactFingerprint(removedEvidence),
    removedHealthExpiresAt: removedEvidence.expiresAt,
    replacementHealthFingerprint: artifactFingerprint(replacementHealth),
    issuedAt: fields?.issuedAt ?? now,
    expiresAt: fields?.expiresAt ?? (now + RELAY_ABSENCE_DEFAULT_CERTIFICATE_TTL_MS),
    nonce: fields?.nonce ?? randomHex(32)
  }
  return normalizeRotationRequest(request, {
    now,
    roster,
    catalogue,
    config,
    relayHealth,
    removalEvidence: fields?.removalEvidence
  })
}

export function verifyRotationRequest (request, opts = {}) {
  try {
    return { ok: true, request: normalizeRotationRequest(request, opts) }
  } catch (err) {
    return failResult('relay-roster', 'rotation-request', reasonFromError(err))
  }
}

export function normalizeRotationRequest (request, opts = {}) {
  exactObject(request, ROTATION_REQUEST_KEYS, ROTATION_REQUEST_KEYS, 'rotation request')
  common(request, RELAY_ABSENCE_KINDS.ROTATION_REQUEST)
  const now = integerOption(opts.now, Date.now())
  const issuedAt = uint(request.issuedAt, 'issuedAt')
  const expiresAt = uint(request.expiresAt, 'expiresAt')
  if (issuedAt > now + RELAY_ABSENCE_CLOCK_SKEW_MS) throw new Error('rotation request not yet valid')
  if (!opts.allowExpired && expiresAt < now) throw new Error('rotation request expired')
  if (expiresAt < issuedAt || expiresAt - issuedAt > RELAY_ABSENCE_DEFAULT_CERTIFICATE_TTL_MS) throw new Error('rotation request validity too long')
  const nextRelayIds = normalizeRelayIds(request.nextRelayIds)
  const out = Object.freeze({
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.ROTATION_REQUEST,
    tableKey: keyHex(request.tableKey, 'tableKey'),
    currentRelayRosterSeq: uint(request.currentRelayRosterSeq, 'currentRelayRosterSeq'),
    currentActiveRelayRosterHash: hexBytes(request.currentActiveRelayRosterHash, 32, 'currentActiveRelayRosterHash'),
    currentRelayEpoch: uint(request.currentRelayEpoch, 'currentRelayEpoch'),
    removeRelayId: keyHex(request.removeRelayId, 'removeRelayId'),
    replacementRelayId: keyHex(request.replacementRelayId, 'replacementRelayId'),
    nextRelayRosterSeq: uint(request.nextRelayRosterSeq, 'nextRelayRosterSeq'),
    nextActiveRelayRosterHash: hexBytes(request.nextActiveRelayRosterHash, 32, 'nextActiveRelayRosterHash'),
    nextRelayEpoch: uint(request.nextRelayEpoch, 'nextRelayEpoch'),
    nextRelayIds,
    configFingerprint: hexBytes(request.configFingerprint, 32, 'configFingerprint'),
    rotationPolicy: identifier(request.rotationPolicy, 'rotationPolicy'),
    rotationGraceMs: positiveMs(request.rotationGraceMs, 'rotationGraceMs'),
    removedHealthFingerprint: hexBytes(request.removedHealthFingerprint, 32, 'removedHealthFingerprint'),
    removedHealthExpiresAt: uint(request.removedHealthExpiresAt, 'removedHealthExpiresAt'),
    replacementHealthFingerprint: hexBytes(request.replacementHealthFingerprint, 32, 'replacementHealthFingerprint'),
    issuedAt,
    expiresAt,
    nonce: hexBytes(request.nonce, 32, 'nonce')
  })
  if (out.nextRelayRosterSeq !== out.currentRelayRosterSeq + 1) throw new Error('rotation roster sequence must increment once')
  if (out.nextRelayEpoch !== out.currentRelayEpoch + 1) throw new Error('rotation epoch must increment once')
  if (!out.nextRelayIds.includes(out.replacementRelayId) || out.nextRelayIds.includes(out.removeRelayId)) throw new Error('rotation membership mismatch')
  if (out.issuedAt < out.removedHealthExpiresAt + out.rotationGraceMs) throw new Error('rotation grace not elapsed')
  if (opts.roster) {
    const roster = relayRosterTuple(opts.roster)
    if (out.tableKey !== roster.tableKey || out.currentRelayRosterSeq !== roster.relayRosterSeq ||
        out.currentActiveRelayRosterHash !== roster.activeRelayRosterHash || out.currentRelayEpoch !== roster.relayEpoch) {
      throw new Error('stale relay roster epoch')
    }
    if (!roster.relayIds.includes(out.removeRelayId)) throw new Error('removed relay is not current')
    const expected = normalizeRelayIds(roster.relayIds.filter(id => id !== out.removeRelayId).concat(out.replacementRelayId))
    if (stable(expected) !== stable(out.nextRelayIds)) throw new Error('next relay roster mismatch')
  }
  if (opts.catalogue) {
    const catalogueCheck = verifyRelayCatalogue(opts.catalogue, { now, allowExpired: opts.allowExpired })
    if (!catalogueCheck.ok) throw new Error(catalogueCheck.reason)
    const catalogue = catalogueCheck.catalogue
    if (opts.roster) {
      const roster = relayRosterTuple(opts.roster)
      validateRosterIndependence(roster.relayIds, catalogue)
      if (computeActiveRelayRosterHash(roster.tableKey, roster.relayIds, catalogue) !== roster.activeRelayRosterHash) {
        throw new Error('active relay roster hash mismatch')
      }
      if (Array.isArray(opts.relayHealth)) {
        const replacement = deterministicReplacement(
          roster,
          catalogue,
          out.removeRelayId,
          opts.relayHealth,
          { now, allowExpired: opts.allowExpired }
        )
        if (replacement.relayId !== out.replacementRelayId) throw new Error('non-deterministic replacement')
        if (artifactFingerprint(replacement.health) !== out.replacementHealthFingerprint) {
          throw new Error('replacement health fingerprint mismatch')
        }
      }
    }
    validateRosterIndependence(out.nextRelayIds, catalogue)
    if (opts.roster) {
      const current = relayRosterTuple(opts.roster)
      validateReplacementIndependence(out.replacementRelayId, current.relayIds.filter(id => id !== out.removeRelayId), catalogue)
    }
    const expectedHash = computeActiveRelayRosterHash(out.tableKey, out.nextRelayIds, catalogue)
    if (expectedHash !== out.nextActiveRelayRosterHash) throw new Error('next relay roster hash mismatch')
  }
  if (!opts.config) throw new Error('signed rotation policy config required')
  const configCheck = verifyAbsenceConfig(opts.config, {
    catalogue: opts.catalogue,
    now,
    allowExpired: opts.allowExpired
  })
  if (!configCheck.ok) throw new Error(configCheck.reason)
  const config = configCheck.config
  if (config.tableKey !== out.tableKey) throw new Error('config table mismatch')
  if (artifactFingerprint(config) !== out.configFingerprint || config.rotationPolicy !== out.rotationPolicy ||
      config.rotationGraceMs !== out.rotationGraceMs) throw new Error('rotation policy mismatch')
  if (opts.roster && Array.isArray(opts.relayHealth)) {
    const removedEvidence = selectExpiredRelayEvidence(relayRosterTuple(opts.roster), opts.relayHealth, {
      now,
      rotationGraceMs: config.rotationGraceMs,
      removalEvidence: opts.removalEvidence
    })
    if (!removedEvidence || removedEvidence.relayId !== out.removeRelayId ||
        removedEvidence.expiresAt !== out.removedHealthExpiresAt ||
        artifactFingerprint(removedEvidence) !== out.removedHealthFingerprint) {
      throw new Error('removed health evidence is not authoritative')
    }
  }
  return out
}

export function createRotationApproval (request, relayKeyPair, fields = {}, opts = {}) {
  requireKeyPair(relayKeyPair, 'relayKeyPair')
  const now = integerOption(opts.now, Date.now())
  const normalizedRequest = normalizeRotationRequest(request, { ...opts, now })
  const relayId = publicKeyHex(relayKeyPair)
  if (relayId === normalizedRequest.removeRelayId) throw new Error('failed relay cannot approve its replacement')
  if (opts.roster && !opts.roster.relayIds.includes(relayId)) throw new Error('approval signer is not current')
  const raw = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.ROTATION_APPROVAL,
    request: normalizedRequest,
    requestFingerprint: artifactFingerprint(normalizedRequest),
    relayId,
    relayBootEpoch: fields.relayBootEpoch,
    issuedAt: fields.issuedAt ?? now,
    expiresAt: fields.expiresAt ?? normalizedRequest.expiresAt
  }
  return signArtifact(normalizeRotationApproval(raw, { signature: false, now, ...opts }), relayKeyPair)
}

export function verifyRotationApproval (approval, opts = {}) {
  return verifySignedArtifact(approval, normalizeRotationApproval, 'relayId', opts)
}

export function normalizeRotationApproval (approval, opts = {}) {
  exactObject(approval, ROTATION_APPROVAL_KEYS, opts.signature !== false ? ROTATION_APPROVAL_KEYS : ROTATION_APPROVAL_KEYS.filter(key => key !== 'signature'), 'rotation approval')
  common(approval, RELAY_ABSENCE_KINDS.ROTATION_APPROVAL)
  const request = normalizeRotationRequest(approval.request, opts)
  const requestFingerprint = hexBytes(approval.requestFingerprint, 32, 'requestFingerprint')
  if (requestFingerprint !== artifactFingerprint(request)) throw new Error('rotation request fingerprint mismatch')
  const issuedAt = uint(approval.issuedAt, 'issuedAt')
  const expiresAt = uint(approval.expiresAt, 'expiresAt')
  if (expiresAt !== request.expiresAt) throw new Error('rotation approval expiry mismatch')
  if (issuedAt > expiresAt) throw new Error('rotation approval issued after expiry')
  if (issuedAt > integerOption(opts.now, Date.now()) + RELAY_ABSENCE_CLOCK_SKEW_MS) throw new Error('rotation approval not yet valid')
  const out = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.ROTATION_APPROVAL,
    request,
    requestFingerprint,
    relayId: keyHex(approval.relayId, 'relayId'),
    relayBootEpoch: positiveUint(approval.relayBootEpoch, 'relayBootEpoch'),
    issuedAt,
    expiresAt
  }
  if (out.relayId === request.removeRelayId) throw new Error('failed relay cannot approve its replacement')
  if (opts.roster && !opts.roster.relayIds.includes(out.relayId)) throw new Error('approval signer is not current')
  const expectedBoot = bootEpochFor(opts.relayHealth, out.relayId, opts)
  if (expectedBoot != null && expectedBoot !== out.relayBootEpoch) throw new Error('stale relay boot epoch')
  if (opts.requireRelayHealth && expectedBoot == null) throw new Error('relay health required')
  if (opts.signature !== false) out.signature = signatureHex(approval.signature)
  return Object.freeze(out)
}

export function createRotationCertificate (request, removedHealth, replacementHealth, approvals, opts = {}) {
  const removedEvidence = removedHealth?.kind === RELAY_ABSENCE_KINDS.REMOVAL_EVIDENCE
    ? normalizeRelayRemovalEvidence(removedHealth, opts)
    : createHealthRemovalEvidence(removedHealth, opts)
  const sortedApprovals = Array.isArray(approvals)
    ? approvals.slice().sort((a, b) => String(a?.relayId || '').localeCompare(String(b?.relayId || '')))
    : approvals
  const artifact = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.ROTATION_CERTIFICATE,
    request,
    removedHealth: removedEvidence,
    replacementHealth,
    approvals: sortedApprovals,
    fingerprint: ''
  }
  artifact.fingerprint = artifactFingerprint({ ...artifact, fingerprint: undefined })
  const checked = verifyRotationCertificate(artifact, opts)
  return checked.ok ? checked.certificate : checked
}

export function verifyRotationCertificate (certificate, opts = {}) {
  try {
    exactObject(certificate, ROTATION_CERTIFICATE_KEYS, ROTATION_CERTIFICATE_KEYS, 'rotation certificate')
    common(certificate, RELAY_ABSENCE_KINDS.ROTATION_CERTIFICATE)
    const roster = relayRosterTuple(opts.roster)
    const historicalReplay = opts.allowExpired === true
    const catalogueCheck = verifyRelayCatalogue(opts.catalogue, { now: opts.now, allowExpired: historicalReplay })
    if (!catalogueCheck.ok) throw new Error(catalogueCheck.reason)
    const catalogue = catalogueCheck.catalogue
    validateRosterIndependence(roster.relayIds, catalogue)
    if (computeActiveRelayRosterHash(roster.tableKey, roster.relayIds, catalogue) !== roster.activeRelayRosterHash) {
      throw new Error('active relay roster hash mismatch')
    }
    const verifyOpts = {
      ...opts,
      roster,
      catalogue,
      relayHealth: historicalReplay ? undefined : opts.relayHealth,
      removalEvidence: historicalReplay ? undefined : opts.removalEvidence,
      requireRelayHealth: !historicalReplay
    }
    const request = normalizeRotationRequest(certificate.request, verifyOpts)
    const removedHealthCheck = verifyRelayRemovalEvidence(certificate.removedHealth, {
      now: opts.now,
      roster,
      allowExpired: historicalReplay
    })
    if (!removedHealthCheck.ok) throw new Error(removedHealthCheck.reason)
    const removedHealth = removedHealthCheck.evidence
    if (removedHealth.relayId !== request.removeRelayId || removedHealth.tableKey !== request.tableKey ||
        removedHealth.expiresAt !== request.removedHealthExpiresAt ||
        artifactFingerprint(removedHealth) !== request.removedHealthFingerprint) {
      throw new Error('removed health evidence mismatch')
    }
    if (integerOption(opts.now, Date.now()) < removedHealth.expiresAt + request.rotationGraceMs) {
      throw new Error('rotation grace not elapsed')
    }
    if (!historicalReplay) {
      const authoritativeRemoved = selectExpiredRelayEvidence(roster, opts.relayHealth, {
        now: integerOption(opts.now, Date.now()),
        rotationGraceMs: request.rotationGraceMs,
        removalEvidence: opts.removalEvidence
      })
      if (!authoritativeRemoved || artifactFingerprint(authoritativeRemoved) !== artifactFingerprint(removedHealth)) {
        throw new Error('removed health evidence is not authoritative')
      }
    }
    const replacementHealthCheck = verifyRelayHealth(certificate.replacementHealth, {
      now: opts.now,
      roster,
      allowExpired: historicalReplay
    })
    if (!replacementHealthCheck.ok) throw new Error(replacementHealthCheck.reason)
    const replacementHealth = replacementHealthCheck.artifact
    if (replacementHealth.relayId !== request.replacementRelayId || replacementHealth.tableKey !== request.tableKey) throw new Error('replacement health context mismatch')
    if (!replacementHealth.healthy || !replacementHealth.discoveryCapable) throw new Error('replacement is not healthy and discovery-capable')
    if (artifactFingerprint(replacementHealth) !== request.replacementHealthFingerprint) throw new Error('replacement health fingerprint mismatch')
    if (!historicalReplay) {
      const replacementBoot = bootEpochFor(opts.relayHealth, replacementHealth.relayId, verifyOpts)
      if (replacementBoot == null) throw new Error('relay health required')
      if (replacementHealth.relayBootEpoch !== replacementBoot) throw new Error('stale relay boot epoch')
    }
    if (!Array.isArray(certificate.approvals) || certificate.approvals.length !== RELAY_ABSENCE_QUORUM) throw new Error('rotation requires exactly two approvals')
    const approvals = certificate.approvals.map(item => {
      const checked = verifyRotationApproval(item, verifyOpts)
      if (!checked.ok) throw new Error(checked.reason)
      if (checked.artifact.requestFingerprint !== artifactFingerprint(request)) throw new Error('mixed rotation contexts')
      return checked.artifact
    }).sort((a, b) => a.relayId.localeCompare(b.relayId))
    if (new Set(approvals.map(item => item.relayId)).size !== RELAY_ABSENCE_QUORUM) throw new Error('duplicate relay identity')
    const survivors = roster.relayIds.filter(id => id !== request.removeRelayId).sort()
    if (stable(approvals.map(item => item.relayId)) !== stable(survivors)) throw new Error('rotation requires surviving relay quorum')
    const normalized = {
      domain: RELAY_ABSENCE_DOMAIN,
      version: RELAY_ABSENCE_PROTOCOL_VERSION,
      kind: RELAY_ABSENCE_KINDS.ROTATION_CERTIFICATE,
      request,
      removedHealth,
      replacementHealth,
      approvals,
      fingerprint: hexBytes(certificate.fingerprint, 32, 'fingerprint')
    }
    const expectedFingerprint = artifactFingerprint({ ...normalized, fingerprint: undefined })
    if (normalized.fingerprint !== expectedFingerprint) throw new Error('rotation certificate fingerprint mismatch')
    return {
      ok: true,
      certificate: deepFreeze(normalized),
      roster: relayRosterTuple({
        tableKey: request.tableKey,
        relayRosterSeq: request.nextRelayRosterSeq,
        activeRelayRosterHash: request.nextActiveRelayRosterHash,
        relayEpoch: request.nextRelayEpoch,
        relayIds: request.nextRelayIds
      }),
      fingerprint: normalized.fingerprint
    }
  } catch (err) {
    return failResult('relay-roster', 'rotation-certificate', reasonFromError(err), {
      certificateFingerprint: safeFingerprint(certificate),
      paused: true
    })
  }
}

/** Bounded, snapshot-able replay guard for terminal certificate consumption. */
export class RelayAbsenceReplayGuard {
  constructor (snapshot, opts = {}) {
    this.maxEntries = Number.isSafeInteger(opts.maxEntries) && opts.maxEntries > 0
      ? Math.min(opts.maxEntries, RELAY_ABSENCE_MAX_REPLAY_ENTRIES)
      : RELAY_ABSENCE_MAX_REPLAY_ENTRIES
    this._used = new Map()
    if (snapshot === undefined) return
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('bad replay guard snapshot')
    const keys = Object.keys(snapshot)
    if (keys.length !== 2 || !keys.includes('version') || !keys.includes('used')) {
      throw new Error('bad replay guard fields')
    }
    if (snapshot.version !== RELAY_ABSENCE_REPLAY_GUARD_VERSION) throw new Error('bad replay guard version')
    if (!Array.isArray(snapshot.used)) throw new Error('bad replay guard entries')
    if (snapshot.used.length > this.maxEntries) throw new Error('replay guard capacity exceeded')
    for (const entry of snapshot.used) {
      if (!Array.isArray(entry) || entry.length !== 2) throw new Error('bad replay guard entry')
      const fingerprint = hexBytes(entry[0], 32, 'fingerprint')
      const expiresAt = uint(entry[1], 'expiresAt')
      if (this._used.has(fingerprint)) throw new Error('duplicate replay guard entry')
      this._used.set(fingerprint, expiresAt)
    }
  }

  consume (fingerprint, expiresAt, now = Date.now()) {
    fingerprint = hexBytes(fingerprint, 32, 'fingerprint')
    expiresAt = uint(expiresAt, 'expiresAt')
    if (this._used.has(fingerprint)) return false
    // Terminal facts are deterministic history, not short-lived network
    // credentials. Never silently evict them merely because their wire TTL
    // elapsed; bounded capacity fails closed until the owning table state
    // deliberately retires a context.
    if (this._used.size >= this.maxEntries) throw new Error('replay guard capacity exceeded')
    this._used.set(fingerprint, expiresAt)
    return true
  }

  has (fingerprint, now = Date.now()) {
    return this._used.has(String(fingerprint).toLowerCase())
  }

  prune (now = Date.now()) {
    // Kept as a compatibility no-op. Wire expiry is not authorization to
    // forget a deterministic terminal fact. The owning table retires the
    // whole guard when its signed history is no longer addressable.
    return 0
  }

  snapshot () {
    return {
      version: RELAY_ABSENCE_REPLAY_GUARD_VERSION,
      used: [...this._used.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    }
  }
}

export function artifactFingerprint (artifact) {
  assertRelayAbsenceArtifactBounds(artifact)
  return hashRelayAbsenceValue(stripUndefined(artifact))
}

export function absenceContextFingerprint (request) {
  const normalized = normalizeAbsenceRequest(request, {
    now: request?.issuedAt,
    allowExpired: true,
    certificateTtlMs: Math.max(
      RELAY_ABSENCE_DEFAULT_CERTIFICATE_TTL_MS,
      Number(request?.expiresAt || 0) - Number(request?.issuedAtBoundary || 0)
    )
  })
  return hashRelayAbsenceValue({
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: 'absence-context',
    tableKey: normalized.tableKey,
    handId: normalized.handId,
    membershipEpoch: normalized.membershipEpoch,
    playerId: normalized.playerId,
    sessionId: normalized.sessionId,
    leaseSeq: normalized.leaseSeq,
    relayRosterSeq: normalized.relayRosterSeq,
    activeRelayRosterHash: normalized.activeRelayRosterHash,
    relayEpoch: normalized.relayEpoch,
    configFingerprint: normalized.configFingerprint,
    graceMs: normalized.graceMs,
    leaseIssuedAt: normalized.leaseIssuedAt,
    leaseExpiresAt: normalized.leaseExpiresAt,
    issuedAtBoundary: normalized.issuedAtBoundary
  })
}

export function relayRotationTupleKey (request) {
  return hashRelayAbsenceValue({
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: 'relay-rotation-current-tuple',
    tableKey: keyHex(request?.tableKey, 'tableKey'),
    relayRosterSeq: uint(request?.currentRelayRosterSeq, 'currentRelayRosterSeq'),
    activeRelayRosterHash: hexBytes(request?.currentActiveRelayRosterHash, 32, 'currentActiveRelayRosterHash'),
    relayEpoch: uint(request?.currentRelayEpoch, 'currentRelayEpoch')
  })
}

export function relayRotationSuccessorFingerprint (request) {
  return hashRelayAbsenceValue({
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: 'relay-rotation-successor',
    tupleKey: relayRotationTupleKey(request),
    removeRelayId: keyHex(request?.removeRelayId, 'removeRelayId'),
    replacementRelayId: keyHex(request?.replacementRelayId, 'replacementRelayId'),
    nextRelayRosterSeq: uint(request?.nextRelayRosterSeq, 'nextRelayRosterSeq'),
    nextActiveRelayRosterHash: hexBytes(request?.nextActiveRelayRosterHash, 32, 'nextActiveRelayRosterHash'),
    nextRelayEpoch: uint(request?.nextRelayEpoch, 'nextRelayEpoch'),
    nextRelayIds: normalizeRelayIds(request?.nextRelayIds)
  })
}

export function hashRelayAbsenceValue (value) {
  const digest = b4a.alloc(32)
  sodium.crypto_generichash(digest, b4a.from(stable(value), 'utf8'))
  return b4a.toString(digest, 'hex')
}

export function canonicalRelayAbsenceBytes (artifact) {
  assertRelayAbsenceArtifactBounds(artifact)
  const unsigned = { ...artifact }
  delete unsigned.signature
  delete unsigned.fingerprint
  return b4a.from(stable(unsigned), 'utf8')
}

export function redactRelayAbsenceResult (result = {}) {
  const out = {
    ok: result.ok === true,
    route: safeLabel(result.route || 'relay-absence'),
    stage: safeLabel(result.stage || (result.ok ? 'complete' : 'unknown')),
    reason: safeLabel(result.reason || (result.ok ? 'ok' : 'failed'))
  }
  if (result.paused === true) out.paused = true
  const fingerprint = result.certificateFingerprint || result.fingerprint
  if (typeof fingerprint === 'string' && HEX_KEY.test(fingerprint)) out.certificateFingerprint = fingerprint.toLowerCase()
  if (Number.isSafeInteger(result.availableRelays)) out.availableRelays = result.availableRelays
  return Object.freeze(out)
}

function verifySignedArtifact (value, normalizer, signerField, opts) {
  try {
    const artifact = normalizer(value, opts)
    const signature = b4a.from(artifact.signature, 'hex')
    const signer = b4a.from(artifact[signerField], 'hex')
    if (!sodium.crypto_sign_verify_detached(signature, canonicalRelayAbsenceBytes(artifact), signer)) throw new Error('bad signature')
    return { ok: true, artifact }
  } catch (err) {
    return failResult('relay-absence', 'verify', reasonFromError(err))
  }
}

function signArtifact (artifact, keyPair) {
  const signature = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(signature, canonicalRelayAbsenceBytes(artifact), keyPair.secretKey)
  return deepFreeze({ ...artifact, signature: b4a.toString(signature, 'hex') })
}

function assertLeaseMatchesRequest (lease, request) {
  for (const key of ['tableKey', 'handId', 'membershipEpoch', 'playerId', 'sessionId', 'leaseSeq', 'relayRosterSeq', 'activeRelayRosterHash', 'relayEpoch', 'configFingerprint', 'graceMs']) {
    if (lease[key] !== request[key]) throw new Error('lease/request context mismatch')
  }
  if (lease.issuedAt !== request.leaseIssuedAt || lease.expiresAt !== request.leaseExpiresAt) throw new Error('lease/request boundary mismatch')
}

function assertExpectedAbsenceContext (request, expected) {
  exactObject(
    expected,
    ['tableKey', 'handId', 'membershipEpoch', 'playerId', 'sessionId'],
    ['tableKey', 'handId', 'membershipEpoch', 'playerId', 'sessionId'],
    'expected gameplay context'
  )
  const normalized = {
    tableKey: keyHex(expected.tableKey, 'expected tableKey'),
    handId: uint(expected.handId, 'expected handId'),
    membershipEpoch: uint(expected.membershipEpoch, 'expected membershipEpoch'),
    playerId: keyHex(expected.playerId, 'expected playerId'),
    sessionId: hexBytes(expected.sessionId, 32, 'expected sessionId')
  }
  for (const key of Object.keys(normalized)) {
    if (request[key] !== normalized[key]) throw new Error('expected gameplay context mismatch')
  }
}

function assertRosterContext (value, rosterValue) {
  const roster = relayRosterTuple(rosterValue)
  if (value.tableKey !== roster.tableKey) throw new Error('wrong table')
  if (value.relayRosterSeq !== roster.relayRosterSeq || value.activeRelayRosterHash !== roster.activeRelayRosterHash || value.relayEpoch !== roster.relayEpoch) {
    throw new Error('stale relay roster epoch')
  }
}

function bootEpochFor (relayHealth, relayId, opts = {}) {
  const newest = reduceRelayHealth(relayHealth, opts).get(relayId)
  const now = integerOption(opts.now, Date.now())
  const fresh = newest && (opts.allowExpired || newest.expiresAt >= now)
  return fresh && newest.healthy && newest.discoveryCapable ? newest.relayBootEpoch : null
}

function normalizeCatalogueRelays (relays) {
  if (!Array.isArray(relays) || relays.length < RELAY_ABSENCE_ROSTER_SIZE) throw new Error('catalogue requires at least three relays')
  if (relays.length > RELAY_ABSENCE_MAX_CATALOGUE_RELAYS) throw new Error('relay catalogue exceeds maximum count')
  const normalized = relays.map((entry, index) => {
    exactObject(entry, ['relayId', 'operatorId', 'failureDomainId', 'rotationPriority'], ['relayId', 'operatorId', 'failureDomainId', 'rotationPriority'], 'catalogue relay ' + index)
    return Object.freeze({
      relayId: keyHex(entry.relayId, 'relayId'),
      operatorId: identifier(entry.operatorId, 'operatorId'),
      failureDomainId: identifier(entry.failureDomainId, 'failureDomainId'),
      rotationPriority: uint(entry.rotationPriority, 'rotationPriority')
    })
  }).sort((a, b) => a.relayId.localeCompare(b.relayId))
  if (new Set(normalized.map(entry => entry.relayId)).size !== normalized.length) throw new Error('duplicate catalogue relay identity')
  return Object.freeze(normalized)
}

function normalizeRelayIds (relayIds) {
  if (!Array.isArray(relayIds) || relayIds.length !== RELAY_ABSENCE_ROSTER_SIZE) throw new Error('relay roster must contain exactly three relays')
  const normalized = relayIds.map(value => keyHex(value, 'relayId')).sort()
  if (new Set(normalized).size !== RELAY_ABSENCE_ROSTER_SIZE) throw new Error('duplicate relay identity')
  return Object.freeze(normalized)
}

function validateRosterIndependence (relayIds, catalogue) {
  relayIds = normalizeRelayIds(relayIds)
  const entries = relayIds.map(relayId => {
    const entry = catalogue.relays.find(relay => relay.relayId === relayId)
    if (!entry) throw new Error('unknown relay')
    return entry
  })
  if (new Set(entries.map(entry => entry.operatorId)).size !== RELAY_ABSENCE_ROSTER_SIZE) throw new Error('relay operators must be independent')
  if (new Set(entries.map(entry => entry.failureDomainId)).size !== RELAY_ABSENCE_ROSTER_SIZE) throw new Error('relay failure domains must be independent')
}

function validateReplacementIndependence (replacementRelayId, survivorRelayIds, catalogue) {
  const replacement = catalogue.relays.find(relay => relay.relayId === replacementRelayId)
  if (!replacement) throw new Error('unknown relay')
  const survivors = survivorRelayIds.map(relayId => catalogue.relays.find(relay => relay.relayId === relayId))
  if (survivors.some(relay => relay.operatorId === replacement.operatorId)) throw new Error('replacement operator matches surviving roster')
  if (survivors.some(relay => relay.failureDomainId === replacement.failureDomainId)) throw new Error('replacement failure domain matches surviving roster')
}

function deterministicReplacement (roster, catalogue, removeRelayId, relayHealth, opts = {}) {
  roster = relayRosterTuple(roster)
  removeRelayId = keyHex(removeRelayId, 'removeRelayId')
  if (!roster.relayIds.includes(removeRelayId)) throw new Error('removed relay is not current')
  const survivors = roster.relayIds.filter(relayId => relayId !== removeRelayId)
  const independent = catalogue.relays.filter(candidate => {
    if (roster.relayIds.includes(candidate.relayId)) return false
    try {
      validateReplacementIndependence(candidate.relayId, survivors, catalogue)
      return true
    } catch {
      return false
    }
  })
  if (independent.length === 0) throw new Error('no deterministic approved replacement')

  const now = integerOption(opts.now, Date.now())
  const reduced = reduceRelayHealth(relayHealth, { now, roster })
  const candidates = independent.map(candidate => ({
    candidate,
    health: reduced.get(candidate.relayId) || null
  })).filter(({ health }) => {
    return health && health.expiresAt >= now && health.healthy && health.discoveryCapable
  }).sort((a, b) => {
    return b.candidate.rotationPriority - a.candidate.rotationPriority ||
      a.candidate.relayId.localeCompare(b.candidate.relayId)
  })
  if (candidates.length === 0) throw new Error('deterministic replacement is not healthy and discovery-capable')
  return { relayId: candidates[0].candidate.relayId, health: candidates[0].health }
}

function priorRosterForRotation (request, catalogue) {
  const tableKey = keyHex(request?.tableKey, 'tableKey')
  const removeRelayId = keyHex(request?.removeRelayId, 'removeRelayId')
  const replacementRelayId = keyHex(request?.replacementRelayId, 'replacementRelayId')
  const nextRelayIds = normalizeRelayIds(request?.nextRelayIds)
  if (!nextRelayIds.includes(replacementRelayId) || nextRelayIds.includes(removeRelayId)) {
    throw new Error('rotation membership mismatch')
  }
  const relayIds = normalizeRelayIds(nextRelayIds.filter(id => id !== replacementRelayId).concat(removeRelayId))
  const roster = relayRosterTuple({
    tableKey,
    relayRosterSeq: request?.currentRelayRosterSeq,
    activeRelayRosterHash: request?.currentActiveRelayRosterHash,
    relayEpoch: request?.currentRelayEpoch,
    relayIds
  })
  if (computeActiveRelayRosterHash(tableKey, relayIds, catalogue) !== roster.activeRelayRosterHash) {
    throw new Error('active relay roster hash mismatch')
  }
  return roster
}

function activationMemberArtifact (proof, relayId) {
  relayId = keyHex(relayId, 'relayId')
  if (relayId === proof.request.replacementRelayId) return proof.replacementHealth
  const approval = proof.approvals.find(item => item.relayId === relayId)
  if (!approval) throw new Error('activation member artifact missing')
  return approval
}

function buildRelayRemovalEvidence (evidenceType, rosterValue, relayId, relayBootEpoch, observedAt, expiresAt, artifacts, opts = {}) {
  const roster = relayRosterTuple(rosterValue)
  const artifact = {
    domain: RELAY_ABSENCE_DOMAIN,
    version: RELAY_ABSENCE_PROTOCOL_VERSION,
    kind: RELAY_ABSENCE_KINDS.REMOVAL_EVIDENCE,
    evidenceType,
    tableKey: roster.tableKey,
    relayRosterSeq: roster.relayRosterSeq,
    activeRelayRosterHash: roster.activeRelayRosterHash,
    relayEpoch: roster.relayEpoch,
    relayId,
    relayBootEpoch,
    observedAt,
    expiresAt,
    artifacts,
    fingerprint: ''
  }
  artifact.fingerprint = artifactFingerprint({ ...artifact, fingerprint: undefined })
  return normalizeRelayRemovalEvidence(artifact, { ...opts, roster })
}

function sameRosterTuple (a, b) {
  a = relayRosterTuple(a)
  b = relayRosterTuple(b)
  return a.tableKey === b.tableKey && a.relayRosterSeq === b.relayRosterSeq &&
    a.activeRelayRosterHash === b.activeRelayRosterHash && a.relayEpoch === b.relayEpoch &&
    stable(a.relayIds) === stable(b.relayIds)
}

function removalEvidencePositionCompare (a, b) {
  if (a.relayBootEpoch !== b.relayBootEpoch) return a.relayBootEpoch - b.relayBootEpoch
  return a.observedAt - b.observedAt
}

function removalEvidenceStrength (evidence) {
  if (evidence.evidenceType === 'health-equivocation') return 2
  if (evidence.evidenceType === 'health-expiry') return 1
  return 0
}

function healthPositionCompare (a, b) {
  if (a.relayBootEpoch !== b.relayBootEpoch) return a.relayBootEpoch - b.relayBootEpoch
  return a.issuedAt - b.issuedAt
}

export function selectExpiredRelayEvidence (roster, relayHealth, opts = {}) {
  roster = relayRosterTuple(roster)
  const now = integerOption(opts.now, Date.now())
  const graceMs = positiveMs(opts.rotationGraceMs, 'rotationGraceMs')
  const reduced = reduceRelayHealth(relayHealth, { now, roster, allowExpired: true })
  const retained = new Map()
  for (const item of Array.isArray(opts.removalEvidence) ? opts.removalEvidence : []) {
    const checked = verifyRelayRemovalEvidence(item, { now, roster })
    if (!checked.ok) continue
    const evidence = checked.evidence
    const prior = retained.get(evidence.relayId)
    const position = prior ? removalEvidencePositionCompare(evidence, prior) : 1
    const samePositionPreference = prior && position === 0
      ? evidence.expiresAt - prior.expiresAt ||
        removalEvidenceStrength(evidence) - removalEvidenceStrength(prior) ||
        prior.fingerprint.localeCompare(evidence.fingerprint)
      : 0
    if (!prior || position > 0 || (position === 0 && samePositionPreference > 0)) {
      retained.set(evidence.relayId, evidence)
    }
  }
  const eligible = []
  for (const relayId of roster.relayIds) {
    const health = reduced.get(relayId)
    const healthEvidence = health
      ? createHealthRemovalEvidence(health, { now, roster })
      : null
    const retainedEvidence = retained.get(relayId)
    const position = healthEvidence && retainedEvidence
      ? removalEvidencePositionCompare(healthEvidence, retainedEvidence)
      : null
    // A caller may still have one side of a durable equivocation in its live
    // health cache. Never let that partial view overwrite the stronger signed
    // evidence at the same relay position. A genuinely newer signed health does
    // supersede retained evidence, including an activation baseline.
    const evidence = !healthEvidence
      ? retainedEvidence
      : !retainedEvidence || position > 0 || (position === 0 && retainedEvidence.evidenceType !== 'health-equivocation')
          ? healthEvidence
          : retainedEvidence
    if (evidence && now >= evidence.expiresAt + graceMs) eligible.push(evidence)
  }
  eligible.sort((a, b) => a.expiresAt - b.expiresAt || a.relayId.localeCompare(b.relayId))
  return eligible[0] || null
}

function validity (artifact, opts = {}) {
  const issuedAt = uint(artifact.issuedAt, 'issuedAt')
  const expiresAt = uint(artifact.expiresAt, 'expiresAt')
  if (expiresAt < issuedAt) throw new Error('expiry before issue')
  if (opts.maxTtlMs != null && expiresAt - issuedAt > opts.maxTtlMs) throw new Error('validity too long')
  const now = integerOption(opts.now, Date.now())
  if (issuedAt > now + RELAY_ABSENCE_CLOCK_SKEW_MS) throw new Error('not yet valid')
  if (!opts.allowExpired && expiresAt < now) throw new Error('expired')
  return { issuedAt, expiresAt }
}

function common (artifact, kind) {
  if (artifact.domain !== RELAY_ABSENCE_DOMAIN) throw new Error('bad protocol domain')
  if (artifact.version !== RELAY_ABSENCE_PROTOCOL_VERSION) throw new Error('bad protocol version')
  if (artifact.kind !== kind) throw new Error('bad artifact kind')
}

function exactObject (value, allowed, required, name) {
  assertRelayAbsenceArtifactBounds(value)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(name + ' must be an object')
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key) || value[key] === undefined) throw new Error(name + ' has unknown field')
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error(name + ' missing field')
  }
}

/**
 * Reject oversized or recursively deep protocol values before normalizers
 * walk attacker-controlled nested arrays. The service message envelope has a
 * larger transport cap because it carries RPC metadata; each relay-absence
 * artifact is intentionally much smaller.
 */
export function assertRelayAbsenceArtifactBounds (value, opts = {}) {
  const maxBytes = Number.isSafeInteger(opts.maxBytes) && opts.maxBytes > 0
    ? Math.min(opts.maxBytes, RELAY_ABSENCE_MAX_ARTIFACT_BYTES)
    : RELAY_ABSENCE_MAX_ARTIFACT_BYTES
  const maxDepth = Number.isSafeInteger(opts.maxDepth) && opts.maxDepth > 0
    ? Math.min(opts.maxDepth, RELAY_ABSENCE_MAX_ARTIFACT_DEPTH)
    : RELAY_ABSENCE_MAX_ARTIFACT_DEPTH
  const stack = [{ value, depth: 1 }]
  let nodes = 0
  while (stack.length > 0) {
    const current = stack.pop()
    if (current.depth > maxDepth) throw new Error('relay absence artifact exceeds maximum depth')
    const item = current.value
    if (!item || typeof item !== 'object') continue
    nodes++
    if (nodes > RELAY_ABSENCE_MAX_ARTIFACT_NODES) throw new Error('relay absence artifact exceeds maximum nodes')
    const values = Array.isArray(item) ? item : Object.values(item)
    for (const child of values) stack.push({ value: child, depth: current.depth + 1 })
  }
  let encoded
  try { encoded = JSON.stringify(value) } catch { throw new Error('relay absence artifact must be JSON-compatible') }
  if (encoded === undefined) throw new Error('relay absence artifact must be JSON-compatible')
  if (b4a.byteLength(encoded) > maxBytes) throw new Error('relay absence artifact exceeds maximum bytes')
  return true
}

function keyHex (value, name) {
  if (typeof value !== 'string' || !HEX_KEY.test(value)) throw new Error('bad ' + name)
  return value.toLowerCase()
}

function signatureHex (value) {
  if (typeof value !== 'string' || !HEX_SIG.test(value)) throw new Error('bad signature')
  return value.toLowerCase()
}

function hexBytes (value, bytes, name) {
  const re = new RegExp('^[0-9a-f]{' + (bytes * 2) + '}$', 'i')
  if (typeof value !== 'string' || !re.test(value)) throw new Error('bad ' + name)
  return value.toLowerCase()
}

function uint (value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('bad ' + name)
  return value
}

function positiveUint (value, name) {
  value = uint(value, name)
  if (value === 0) throw new Error('bad ' + name)
  return value
}

function positiveMs (value, name) {
  return positiveUint(value, name)
}

function identifier (value, name) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Error('bad ' + name)
  return value.toLowerCase()
}

function integerOption (value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function requireKeyPair (keyPair, name) {
  if (!keyPair || !keyPair.publicKey || !keyPair.secretKey || keyPair.publicKey.byteLength !== sodium.crypto_sign_PUBLICKEYBYTES || keyPair.secretKey.byteLength !== sodium.crypto_sign_SECRETKEYBYTES) {
    throw new Error(name + ' must be an Ed25519 key pair')
  }
}

function publicKeyHex (keyPair) {
  return b4a.toString(keyPair.publicKey, 'hex').toLowerCase()
}

function randomHex (bytes) {
  const out = b4a.alloc(bytes)
  sodium.randombytes_buf(out)
  return b4a.toString(out, 'hex')
}

function stable (value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

function stripUndefined (value) {
  if (Array.isArray(value)) return value.map(stripUndefined)
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) out[key] = stripUndefined(item)
  }
  return out
}

function deepFreeze (value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const item of Object.values(value)) deepFreeze(item)
  return value
}

function safeLabel (value) {
  const normalized = String(value).toLowerCase().replace(/[^a-z0-9._:-]/g, '-').slice(0, 64)
  return normalized || 'unknown'
}

function safeFingerprint (artifact) {
  if (!artifact || typeof artifact !== 'object') return undefined
  if (typeof artifact.fingerprint === 'string' && HEX_KEY.test(artifact.fingerprint)) return artifact.fingerprint.toLowerCase()
  try { return artifactFingerprint(artifact) } catch { return undefined }
}

function reasonFromError (err) {
  const message = String(err?.message || err || 'failed').toLowerCase()
  const mappings = [
    ['duplicate relay', 'duplicate-relay'],
    ['mixed absence', 'mixed-context'],
    ['mixed rotation', 'mixed-context'],
    ['wrong table', 'wrong-table'],
    ['table mismatch', 'wrong-table'],
    ['expected gameplay context', 'wrong-gameplay-context'],
    ['context mismatch', 'mixed-context'],
    ['boundary mismatch', 'mixed-context'],
    ['stale relay roster', 'stale-roster-epoch'],
    ['stale relay boot', 'stale-relay-boot-epoch'],
    ['early absence', 'early-issuance'],
    ['not yet valid', 'not-yet-valid'],
    ['expired', 'expired'],
    ['replay guard capacity', 'replay-guard-capacity'],
    ['replay', 'replay'],
    ['unknown relay', 'unknown-relay'],
    ['not approved', 'unknown-relay'],
    ['operators must be independent', 'same-operator'],
    ['operator matches surviving roster', 'same-operator'],
    ['failure domains must be independent', 'same-failure-domain'],
    ['failure domain matches surviving roster', 'same-failure-domain'],
    ['bad signature', 'bad-signature'],
    ['fingerprint mismatch', 'fingerprint-mismatch'],
    ['relay health required', 'relay-health-required'],
    ['not healthy and discovery-capable', 'replacement-unhealthy'],
    ['surviving relay quorum', 'invalid-rotation-quorum'],
    ['conflicting successor', 'conflicting-successor'],
    ['caller-selected rotation', 'caller-selected-rotation-forbidden'],
    ['non-deterministic replacement', 'non-deterministic-replacement'],
    ['rotation grace not elapsed', 'rotation-grace-not-elapsed'],
    ['removed health evidence is not authoritative', 'removed-health-not-authoritative'],
    ['expired removed-relay health evidence required', 'removed-health-required'],
    ['exactly two', 'relay-quorum-unavailable'],
    ['replay guard required', 'replay-guard-required']
  ]
  for (const [needle, reason] of mappings) {
    if (message.includes(needle)) return reason
  }
  return safeLabel(message)
}

function failResult (route, stage, reason, extra = {}) {
  return redactRelayAbsenceResult({ ok: false, route, stage, reason, ...extra })
}
