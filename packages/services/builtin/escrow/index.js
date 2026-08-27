/**
 * EscrowService — the `escrow` builtin service (ServiceProvider).
 *
 * Gated key-share custody for the poker deal pipeline (P2Poker SEC-2 /
 * DRI-388, "Half B" of the gated-custody composition — see
 * docs/ESCROW-SERVICE-SPEC.md). Ported from the P2Poker app repo draft
 * (substrate/escrow/escrow-service.js) where it was written against this
 * exact ServiceProvider contract — manifest()/start(context)/stop() with
 * capabilities exposed as RPC methods.
 *
 * Role: each player, per street, encrypts their street decryption-share blob
 * with a fresh 32-byte key K_s and posts the ciphertext to the poker log.
 * K_s is XOR-split n-of-n across the relay set; each relay lodges ONE share
 * here. The relay serves its share only when the release policy is met:
 *
 *   (a) valid signed release requests from ALL non-owner participants, and
 *   (b) the relay's OWN observation that the owner's presence lapsed >= graceMs.
 *
 * A single relay share is information-theoretically useless (uniform random),
 * so a lone malicious relay learns nothing and cannot release alone — all
 * relays must independently agree. The share value is fully opaque: the relay
 * never parses game payloads. Policy evaluation is signatures + the relay's
 * own presence clock + a participant set (which the relay already knows — it
 * is the table's writer allowlist). This composes three existing substrate
 * patterns: signature-is-authorization (v1 custody endpoints), time-conditioned
 * entry validity (non-serving-proof timestamp >= retainUntil), and the declared
 * nextAuthority seam (custody-signing) — see docs/ESCROW-SERVICE-SPEC.md.
 *
 * Presence fallback (documented semantics): if the owner has NEVER announced
 * presence on this table, lastSeen is treated as the lodge time — so a
 * lodge-then-vanish still becomes releasable after graceMs instead of sealing
 * the hand forever.
 *
 * Testability: all time reads in logic paths go through `options.now`
 * (default () => Date.now()); only the sweep interval itself uses wall-clock
 * scheduling (and is unref'd).
 */

import { ServiceProvider } from 'p2p-hiverelay/core/services/provider.js'
import b4a from 'b4a'
import sodium from 'sodium-universal'

// Fail fast if the runtime's sodium build lacks the primitives this module
// depends on — a partial build must never silently no-op signature checks.
for (const fn of ['crypto_sign_verify_detached', 'crypto_generichash']) {
  if (typeof sodium[fn] !== 'function') {
    throw new Error('escrow-service: sodium-universal missing ' + fn)
  }
}

export const ESCROW_VERSION = '0.1.0'

// Version-pinned signing domains. Mirrors the custody-signing convention
// ('hiverelay-<type>-v1:' + JSON.stringify(field pairs)). The '-v1' tag is a
// fixed protocol label — changing it breaks every existing signature.
export const ESCROW_LODGE_DOMAIN = 'hiverelay-escrow-lodge-v1:'
export const ESCROW_PRESENCE_DOMAIN = 'hiverelay-escrow-presence-v1:'
export const ESCROW_RELEASE_DOMAIN = 'hiverelay-escrow-release-v1:'
export const ESCROW_FETCH_DOMAIN = 'hiverelay-escrow-fetch-v1:'

// Deterministic signable field orders. PARITY WARNING: the client copy
// (p2p-hiverelay-client/escrow.js) carries a byte-identical mirror of these
// lists and of escrowPreimage() (client and relay are independently-versioned
// wire peers, per the custody-signing duplicate-not-shared precedent). Any
// edit here MUST be mirrored there — pinned by the preimage-parity test in
// test/unit/escrow-service.test.js.
export const LODGE_FIELDS = [
  'v', 'tableKey', 'hand', 'street', 'owner', 'participants',
  'shareIndex', 'share', 'graceMs', 'retainUntil', 'nonce'
]
export const PRESENCE_FIELDS = ['tableKey', 'writer', 'ts']
export const RELEASE_FIELDS = ['tableKey', 'hand', 'street', 'owner', 'requester']
export const FETCH_FIELDS = RELEASE_FIELDS

export const GRACE_MS_MIN = 5_000
export const GRACE_MS_MAX = 600_000
export const STREETS = new Set(['flop', 'turn', 'river'])

const DEFAULT_SWEEP_INTERVAL_MS = 60_000
const MIN_SWEEP_INTERVAL_MS = 5_000
const DEFAULT_MAX_RETAIN_MS = 24 * 60 * 60 * 1000 // matches poker table TTL
const DEFAULT_PRESENCE_SKEW_MS = 60_000
const DEFAULT_MAX_LODGEMENTS = 4096
const DEFAULT_MAX_RELEASE_AUDIT = 1000

const HEX_64 = /^[0-9a-f]{64}$/
const HEX_SIG = /^[0-9a-f]{128}$/

/**
 * Canonical signing pre-image: domain + JSON of [field, value] pairs in the
 * fixed field order. Values must already be normalized (lowercase hex,
 * integers) — the builders/validators below guarantee that.
 *
 * @param {string} domain one of the ESCROW_*_DOMAIN constants
 * @param {string[]} fields fixed field order
 * @param {object} entry normalized entry
 * @returns {Uint8Array}
 */
export function escrowPreimage (domain, fields, entry) {
  const pairs = fields.map(field => [field, entry[field] ?? null])
  return b4a.from(domain + JSON.stringify(pairs))
}

/**
 * Gated custody escrow for per-street key shares.
 *
 * @param {object} [options]
 * @param {() => number} [options.now]            Injectable clock (tests).
 * @param {number} [options.sweepIntervalMs]      Expiry sweep cadence (floored to 5s).
 * @param {number} [options.maxRetainMs]          Cap on retainUntil - now at lodge time.
 * @param {number} [options.presenceSkewMs]       Accepted heartbeat ts skew (± ms).
 * @param {number} [options.maxLodgements]        Soft cap on live lodgements.
 * @param {number} [options.maxReleaseAudit]      Release audit ring size.
 * @param {(label: string, info: object) => void} [options.log]
 */
export class EscrowService extends ServiceProvider {
  constructor (options = {}) {
    super()
    this._now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.sweepIntervalMs = Math.max(
      MIN_SWEEP_INTERVAL_MS,
      Number.isFinite(options.sweepIntervalMs) ? options.sweepIntervalMs : DEFAULT_SWEEP_INTERVAL_MS
    )
    this.maxRetainMs = Number.isFinite(options.maxRetainMs) ? options.maxRetainMs : DEFAULT_MAX_RETAIN_MS
    this.presenceSkewMs = Number.isFinite(options.presenceSkewMs) ? options.presenceSkewMs : DEFAULT_PRESENCE_SKEW_MS
    this.maxLodgements = Number.isFinite(options.maxLodgements) ? options.maxLodgements : DEFAULT_MAX_LODGEMENTS
    this.maxReleaseAudit = Number.isFinite(options.maxReleaseAudit) ? options.maxReleaseAudit : DEFAULT_MAX_RELEASE_AUDIT
    this._log = options.log || (() => {})

    /**
     * Lodgement key `${tableKey}|${hand}|${street}|${owner}` →
     * { record, lodgedAt, requests: Map(requester → { entry, receivedAt }), releasedCount }
     * @type {Map<string, object>}
     */
    this._lodgements = new Map()
    /** tableKey → Map(writer → lastSeen ms). Relay's OWN presence clock. */
    this._presence = new Map()
    /** Append-only (ring-bounded) audit log of every successful release. */
    this.releases = []
    /** @type {Set<(event: object) => void>} */
    this._releaseListeners = new Set()
    /** @type {?ReturnType<typeof setInterval>} */
    this._sweeper = null
    this.node = null
  }

  // ─── ServiceProvider interface ────────────────────────────────────────────

  manifest () {
    return {
      name: 'escrow',
      version: ESCROW_VERSION,
      description: 'Gated custody of per-street key shares (signatures + relay presence clock; share values opaque)',
      capabilities: ['lodge', 'announcePresence', 'releaseRequest', 'fetchShare', 'status'],
      domains: {
        lodge: ESCROW_LODGE_DOMAIN,
        presence: ESCROW_PRESENCE_DOMAIN,
        release: ESCROW_RELEASE_DOMAIN,
        fetch: ESCROW_FETCH_DOMAIN
      },
      limits: { graceMsMin: GRACE_MS_MIN, graceMsMax: GRACE_MS_MAX, maxRetainMs: this.maxRetainMs }
    }
  }

  async start (context = {}) {
    this.node = context.node || null
    this._sweeper = setInterval(() => this.sweep(), this.sweepIntervalMs)
    if (this._sweeper.unref) this._sweeper.unref()
  }

  async stop () {
    if (this._sweeper) {
      clearInterval(this._sweeper)
      this._sweeper = null
    }
    this._lodgements.clear()
    this._presence.clear()
    this._releaseListeners.clear()
    this.node = null
  }

  // ─── Capabilities ─────────────────────────────────────────────────────────

  /**
   * Lodge one XOR key-share, bound to (tableKey, hand, street, owner).
   * Signature = owner's ed25519 detached sig over the lodge pre-image.
   * Idempotent: re-lodging an identical record is ok; a DIFFERENT record under
   * the same key is a conflict (a second lodge can never swap the share out).
   *
   * @param {{ record: object, signature: string }} params
   * @returns {{ ok: true, key: string, duplicate?: boolean } | { ok: false, reason: string, detail?: string }}
   */
  lodge (params) {
    if (!params || typeof params !== 'object') return deny('bad-request')
    const checked = this._validateLodgeRecord(params.record)
    if (!checked.ok) return checked
    const record = checked.record

    const signature = lowerHex(params.signature)
    if (!HEX_SIG.test(signature)) return deny('bad-signature', 'signature must be 128 hex chars')
    if (!verifySig(signature, escrowPreimage(ESCROW_LODGE_DOMAIN, LODGE_FIELDS, record), record.owner)) {
      return deny('bad-signature')
    }

    const now = this._now()
    if (record.retainUntil <= now) return deny('expired', 'retainUntil not in the future')
    if (record.retainUntil - now > this.maxRetainMs) return deny('retain-too-long')

    const key = lodgementKey(record)
    const existing = this._lodgements.get(key)
    if (existing) {
      if (canonicalRecord(existing.record) === canonicalRecord(record)) {
        return { ok: true, key, duplicate: true }
      }
      return deny('lodgement-conflict', 'a different record is already lodged under this key')
    }
    if (this._lodgements.size >= this.maxLodgements) return deny('max-lodgements')

    this._lodgements.set(key, {
      record,
      lodgedAt: now,
      requests: new Map(),
      releasedCount: 0
    })
    this._log('escrow-lodge', { key, street: record.street, graceMs: record.graceMs })
    return { ok: true, key }
  }

  /**
   * Signature-verified presence heartbeat. This is the relay's OWN observation
   * clock for the owner-absence gate — it never trusts a peer's report of
   * someone ELSE's presence (the writer signs their own heartbeat).
   *
   * @param {{ tableKey: string, writer: string, ts: number, signature: string }} params
   * @returns {{ ok: true, lastSeen: number } | { ok: false, reason: string }}
   */
  announcePresence (params) {
    if (!params || typeof params !== 'object') return deny('bad-request')
    const tableKey = lowerHex(params.tableKey)
    const writer = lowerHex(params.writer)
    if (!HEX_64.test(tableKey)) return deny('bad-table-key')
    if (!HEX_64.test(writer)) return deny('bad-writer')
    if (!Number.isSafeInteger(params.ts) || params.ts < 0) return deny('bad-ts')
    const signature = lowerHex(params.signature)
    if (!HEX_SIG.test(signature)) return deny('bad-signature', 'signature must be 128 hex chars')

    const now = this._now()
    if (Math.abs(params.ts - now) > this.presenceSkewMs) return deny('presence-skew')

    const entry = { tableKey, writer, ts: params.ts }
    if (!verifySig(signature, escrowPreimage(ESCROW_PRESENCE_DOMAIN, PRESENCE_FIELDS, entry), writer)) {
      return deny('bad-signature')
    }

    // Monotonic, now-bounded: a future-skewed ts can never push lastSeen past
    // the relay's own clock, and a replayed old heartbeat can never rewind it.
    let table = this._presence.get(tableKey)
    if (!table) {
      table = new Map()
      this._presence.set(tableKey, table)
    }
    const effective = Math.min(params.ts, now)
    const lastSeen = Math.max(table.get(writer) || 0, effective)
    table.set(writer, lastSeen)
    return { ok: true, lastSeen }
  }

  /**
   * Record one participant's signed request to release the owner's share.
   * Stored per-lodgement; idempotent per requester.
   *
   * @param {{ tableKey: string, hand: number, street: string, owner: string, requester: string, signature: string }} params
   * @returns {{ ok: true, requestCount: number, requestsNeeded: number } | { ok: false, reason: string }}
   */
  releaseRequest (params) {
    const checked = this._validateGateRequest(params, ESCROW_RELEASE_DOMAIN)
    if (!checked.ok) return checked
    const { entry, lodgement } = checked

    if (lodgement.record.retainUntil <= this._now()) return deny('expired')

    if (!lodgement.requests.has(entry.requester)) {
      lodgement.requests.set(entry.requester, { entry, receivedAt: this._now() })
    }
    return {
      ok: true,
      requestCount: lodgement.requests.size,
      requestsNeeded: lodgement.record.participants.length - 1
    }
  }

  /**
   * Serve this relay's key-share iff the release policy is met:
   *   - lodgement exists and is unexpired,
   *   - requester is a non-owner participant with a valid signature,
   *   - ALL non-owner participants have stored release requests (the caller's
   *     own releaseRequest must already have landed),
   *   - (now − lastSeen(owner)) >= graceMs by the relay's own clock, where a
   *     never-seen owner falls back to lastSeen = lodge time.
   * Every deny carries a typed reason. Every grant is recorded in the audit
   * log and emitted to release listeners — releases must be observable.
   *
   * @param {{ tableKey: string, hand: number, street: string, owner: string, requester: string, signature: string }} params
   * @returns {{ ok: true, share: string, releasedAt: number } | { ok: false, reason: string, detail?: string }}
   */
  fetchShare (params) {
    const checked = this._validateGateRequest(params, ESCROW_FETCH_DOMAIN)
    if (!checked.ok) return checked
    const { entry, lodgement } = checked
    const record = lodgement.record
    const now = this._now()

    if (record.retainUntil <= now) return deny('expired')

    const needed = record.participants.filter(p => p !== record.owner)
    const missing = needed.filter(p => !lodgement.requests.has(p))
    if (missing.length > 0) {
      return deny('quorum-incomplete', `${needed.length - missing.length}/${needed.length} release requests`)
    }

    const lastSeen = this._ownerLastSeen(record, lodgement)
    const lapsedMs = now - lastSeen
    if (lapsedMs < record.graceMs) {
      return deny('owner-present', `owner seen ${lapsedMs}ms ago; graceMs=${record.graceMs}`)
    }

    lodgement.releasedCount++
    const event = {
      type: 'escrow-release',
      tableKey: record.tableKey,
      hand: record.hand,
      street: record.street,
      owner: record.owner,
      requester: entry.requester,
      shareIndex: record.shareIndex,
      ownerLapsedMs: lapsedMs,
      releasedAt: now
    }
    this.releases.push(event)
    if (this.releases.length > this.maxReleaseAudit) this.releases.shift()
    this._log('escrow-release', event)
    for (const fn of this._releaseListeners) {
      try { fn(event) } catch { /* listener errors never affect the release */ }
    }
    this._emitRelease(event)

    return { ok: true, share: record.share, releasedAt: now }
  }

  /**
   * Public lodgement status — existence, expiry, and quorum progress.
   * NEVER includes the share value.
   *
   * @param {{ tableKey: string, hand: number, street: string, owner: string }} params
   * @returns {object}
   */
  status (params) {
    if (!params || typeof params !== 'object') return deny('bad-request')
    const key = lodgementKeyFromParams(params)
    if (!key) return deny('bad-request')
    const lodgement = this._lodgements.get(key)
    if (!lodgement) return { ok: true, exists: false }
    const record = lodgement.record
    const now = this._now()
    return {
      ok: true,
      exists: true,
      expired: record.retainUntil <= now,
      retainUntil: record.retainUntil,
      graceMs: record.graceMs,
      shareIndex: record.shareIndex,
      requestCount: lodgement.requests.size,
      requestsNeeded: record.participants.length - 1,
      releasedCount: lodgement.releasedCount,
      ownerLapsedMs: now - this._ownerLastSeen(record, lodgement)
    }
  }

  // ─── Maintenance ──────────────────────────────────────────────────────────

  /**
   * Delete expired lodgements (and their stored requests). Also prunes
   * presence tables with no live lodgements and no recent heartbeat, so the
   * presence map cannot grow without bound. Idempotent; callable directly
   * from tests (the interval merely schedules it).
   *
   * @returns {{ sweptLodgements: number, sweptPresenceTables: number }}
   */
  sweep () {
    const now = this._now()
    let sweptLodgements = 0
    const liveTables = new Set()
    for (const [key, lodgement] of this._lodgements) {
      if (lodgement.record.retainUntil <= now) {
        this._lodgements.delete(key)
        sweptLodgements++
      } else {
        liveTables.add(lodgement.record.tableKey)
      }
    }
    let sweptPresenceTables = 0
    for (const [tableKey, table] of this._presence) {
      if (liveTables.has(tableKey)) continue
      let newest = 0
      for (const lastSeen of table.values()) newest = Math.max(newest, lastSeen)
      if (now - newest > this.maxRetainMs) {
        this._presence.delete(tableKey)
        sweptPresenceTables++
      }
    }
    if (sweptLodgements > 0) this._log('escrow-sweep', { sweptLodgements, sweptPresenceTables })
    return { sweptLodgements, sweptPresenceTables }
  }

  /**
   * Subscribe to release events (audit fan-out). Returns an unsubscribe.
   * @param {(event: object) => void} fn
   * @returns {() => void}
   */
  subscribeReleases (fn) {
    if (typeof fn !== 'function') throw new Error('subscribeReleases: fn required')
    this._releaseListeners.add(fn)
    return () => this._releaseListeners.delete(fn)
  }

  // ─── Internal ─────────────────────────────────────────────────────────────

  _ownerLastSeen (record, lodgement) {
    const table = this._presence.get(record.tableKey)
    const seen = table ? table.get(record.owner) : undefined
    // Documented fallback: an owner who has NEVER announced presence on this
    // table counts as last-seen at lodge time, so lodge-then-vanish becomes
    // releasable after graceMs rather than sealing the hand forever.
    return typeof seen === 'number' ? seen : lodgement.lodgedAt
  }

  /** Shared validation for releaseRequest / fetchShare (domain differs). */
  _validateGateRequest (params, domain) {
    if (!params || typeof params !== 'object') return deny('bad-request')
    const entry = {
      tableKey: lowerHex(params.tableKey),
      hand: params.hand,
      street: params.street,
      owner: lowerHex(params.owner),
      requester: lowerHex(params.requester)
    }
    if (!HEX_64.test(entry.tableKey)) return deny('bad-table-key')
    if (!Number.isSafeInteger(entry.hand) || entry.hand < 0) return deny('bad-hand')
    if (!STREETS.has(entry.street)) return deny('bad-street')
    if (!HEX_64.test(entry.owner)) return deny('bad-owner')
    if (!HEX_64.test(entry.requester)) return deny('bad-requester')

    const signature = lowerHex(params.signature)
    if (!HEX_SIG.test(signature)) return deny('bad-signature', 'signature must be 128 hex chars')
    const fields = domain === ESCROW_RELEASE_DOMAIN ? RELEASE_FIELDS : FETCH_FIELDS
    if (!verifySig(signature, escrowPreimage(domain, fields, entry), entry.requester)) {
      return deny('bad-signature')
    }

    const lodgement = this._lodgements.get(lodgementKeyFromParams(entry))
    if (!lodgement) return deny('unknown-lodgement')
    if (!lodgement.record.participants.includes(entry.requester)) {
      return deny('requester-not-participant')
    }
    if (entry.requester === lodgement.record.owner) {
      return deny('requester-is-owner', 'the owner posts K_s to the log directly; escrow release is for survivors')
    }
    return { ok: true, entry, lodgement }
  }

  /** Validate + normalize a lodge record. Returns { ok, record } or a deny. */
  _validateLodgeRecord (record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return deny('bad-record')
    if (record.v !== 1) return deny('bad-version')
    const tableKey = lowerHex(record.tableKey)
    const owner = lowerHex(record.owner)
    const share = lowerHex(record.share)
    const nonce = lowerHex(record.nonce)
    if (!HEX_64.test(tableKey)) return deny('bad-table-key')
    if (!Number.isSafeInteger(record.hand) || record.hand < 0) return deny('bad-hand')
    if (!STREETS.has(record.street)) return deny('bad-street')
    if (!HEX_64.test(owner)) return deny('bad-owner')
    // The share VALUE is opaque to the relay, but its shape is not: exactly
    // one 32-byte XOR share (64 lowercase hex chars).
    if (!HEX_64.test(share)) return deny('bad-share', 'share must be exactly 32 bytes of hex')
    if (!HEX_64.test(nonce)) return deny('bad-nonce')
    if (!Number.isSafeInteger(record.shareIndex) || record.shareIndex < 0) return deny('bad-share-index')
    if (!Number.isSafeInteger(record.graceMs) ||
        record.graceMs < GRACE_MS_MIN || record.graceMs > GRACE_MS_MAX) {
      return deny('bad-grace', `graceMs must be an integer in [${GRACE_MS_MIN}, ${GRACE_MS_MAX}]`)
    }
    if (!Number.isSafeInteger(record.retainUntil) || record.retainUntil <= 0) return deny('bad-retain-until')

    if (!Array.isArray(record.participants)) return deny('bad-participants')
    if (record.participants.length < 2 || record.participants.length > 9) {
      return deny('bad-participants', 'participants must list 2..9 writers')
    }
    const participants = record.participants.map(lowerHex)
    for (let i = 0; i < participants.length; i++) {
      if (!HEX_64.test(participants[i])) return deny('bad-participants', 'each participant must be a hex64 pubkey')
      // Sorted + deduped is REJECTED (not normalized): the array is part of the
      // signed pre-image, so silently re-sorting would break the signature.
      if (i > 0 && participants[i] <= participants[i - 1]) {
        return deny('bad-participants', 'participants must be sorted ascending and deduped')
      }
    }
    if (!participants.includes(owner)) return deny('bad-participants', 'participants must include the owner')

    const unknown = Object.keys(record).filter(key => !LODGE_FIELDS.includes(key))
    if (unknown.length > 0) return deny('bad-record', 'unknown field: ' + unknown[0])

    return {
      ok: true,
      record: {
        v: 1,
        tableKey,
        hand: record.hand,
        street: record.street,
        owner,
        participants,
        shareIndex: record.shareIndex,
        share,
        graceMs: record.graceMs,
        retainUntil: record.retainUntil,
        nonce
      }
    }
  }

  /** Best-effort pubsub fan-out of a release event (mirrors PokerApp._emit). */
  _emitRelease (event) {
    if (!this.node || !this.node.router || !this.node.router.pubsub) return
    try {
      this.node.router.pubsub.publish('escrow/release/' + event.tableKey, event)
    } catch (err) {
      this._log('escrow-release-emit-error', { error: err && err.message })
    }
  }
}

// ─── Module helpers ─────────────────────────────────────────────────────────

function deny (reason, detail) {
  return detail ? { ok: false, reason, detail } : { ok: false, reason }
}

function lowerHex (value) {
  return typeof value === 'string' ? value.toLowerCase() : ''
}

function verifySig (signatureHex, preimage, signerHex) {
  try {
    return sodium.crypto_sign_verify_detached(
      b4a.from(signatureHex, 'hex'),
      preimage,
      b4a.from(signerHex, 'hex')
    )
  } catch {
    return false
  }
}

function lodgementKey (record) {
  return `${record.tableKey}|${record.hand}|${record.street}|${record.owner}`
}

function lodgementKeyFromParams (params) {
  const tableKey = lowerHex(params.tableKey)
  const owner = lowerHex(params.owner)
  if (!HEX_64.test(tableKey) || !HEX_64.test(owner)) return null
  if (!Number.isSafeInteger(params.hand) || params.hand < 0) return null
  if (!STREETS.has(params.street)) return null
  return `${tableKey}|${params.hand}|${params.street}|${owner}`
}

function canonicalRecord (record) {
  return JSON.stringify(LODGE_FIELDS.map(field => [field, record[field] ?? null]))
}
