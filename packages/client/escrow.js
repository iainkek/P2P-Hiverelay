/**
 * Escrow client helpers — player-side half of the gated custody escrow
 * (P2Poker SEC-2 / DRI-388 "Half B"; see docs/ESCROW-SERVICE-SPEC.md).
 *
 * Pure functions + injectable-rpc orchestration; no network code lives here.
 * A "relay" is any `async (method, params) => result` callable (or an object
 * with a `.request(method, params)`), so the same helpers drive the WS RPC in
 * an app and in-process EscrowService instances in tests.
 *
 * Bare-safe: imports only `b4a` + `sodium-universal`. Never `Buffer`.
 *
 * PARITY WARNING: the domain constants, field orders, and preimage builder
 * below are byte-identical mirrors of the relay's
 * p2p-hiveservices/builtin/escrow/index.js (client and relay are
 * independently-versioned wire peers — the custody.js duplicate-not-shared
 * precedent). Any edit here MUST be mirrored there; pinned by the
 * preimage-parity test in test/unit/escrow-service.test.js.
 */

import b4a from 'b4a'
import sodium from 'sodium-universal'

for (const fn of ['crypto_sign_detached', 'randombytes_buf']) {
  if (typeof sodium[fn] !== 'function') {
    throw new Error('escrow-client: sodium-universal missing ' + fn)
  }
}

export const ESCROW_LODGE_DOMAIN = 'hiverelay-escrow-lodge-v1:'
export const ESCROW_PRESENCE_DOMAIN = 'hiverelay-escrow-presence-v1:'
export const ESCROW_RELEASE_DOMAIN = 'hiverelay-escrow-release-v1:'
export const ESCROW_FETCH_DOMAIN = 'hiverelay-escrow-fetch-v1:'

export const LODGE_FIELDS = [
  'v', 'tableKey', 'hand', 'street', 'owner', 'participants',
  'shareIndex', 'share', 'graceMs', 'retainUntil', 'nonce'
]
export const PRESENCE_FIELDS = ['tableKey', 'writer', 'ts']
export const RELEASE_FIELDS = ['tableKey', 'hand', 'street', 'owner', 'requester']
export const FETCH_FIELDS = RELEASE_FIELDS

const KEY_BYTES = 32
const HEX_64 = /^[0-9a-f]{64}$/

// ─── XOR secret splitting (n-of-n) ──────────────────────────────────────────

/**
 * Split a 32-byte key into n XOR shares: n−1 uniformly random shares plus the
 * XOR remainder. Any n−1 shares are uniformly random noise — recovery needs
 * EVERY share, which is exactly the all-relays-must-agree property the escrow
 * release policy relies on.
 *
 * @param {Uint8Array|string} key 32 bytes (or 64 hex chars)
 * @param {number} n number of shares (>= 1)
 * @returns {Uint8Array[]} n shares of 32 bytes each
 */
export function splitKey (key, n) {
  const k = toKeyBytes(key, 'key')
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('splitKey: n must be a positive integer')
  const shares = []
  const last = b4a.alloc(KEY_BYTES)
  b4a.copy(k, last)
  for (let i = 0; i < n - 1; i++) {
    const share = b4a.alloc(KEY_BYTES)
    sodium.randombytes_buf(share)
    for (let j = 0; j < KEY_BYTES; j++) last[j] ^= share[j]
    shares.push(share)
  }
  shares.push(last)
  return shares
}

/**
 * XOR-combine shares back into the key. Inverse of splitKey for the full set.
 * @param {Array<Uint8Array|string>} shares
 * @returns {Uint8Array} the 32-byte key
 */
export function combineShares (shares) {
  if (!Array.isArray(shares) || shares.length === 0) throw new Error('combineShares: shares required')
  const out = b4a.alloc(KEY_BYTES)
  for (const share of shares) {
    const s = toKeyBytes(share, 'share')
    for (let j = 0; j < KEY_BYTES; j++) out[j] ^= s[j]
  }
  return out
}

// ─── Canonical pre-images ───────────────────────────────────────────────────

/**
 * Canonical signing pre-image (byte-identical mirror of the service's).
 * @param {string} domain
 * @param {string[]} fields
 * @param {object} entry normalized entry
 * @returns {Uint8Array}
 */
export function escrowPreimage (domain, fields, entry) {
  const pairs = fields.map(field => [field, entry[field] ?? null])
  return b4a.from(domain + JSON.stringify(pairs))
}

/** @returns {Uint8Array} lodge pre-image for a normalized record */
export function lodgePreimage (record) {
  return escrowPreimage(ESCROW_LODGE_DOMAIN, LODGE_FIELDS, record)
}

/** @returns {Uint8Array} presence pre-image for { tableKey, writer, ts } */
export function presencePreimage (entry) {
  return escrowPreimage(ESCROW_PRESENCE_DOMAIN, PRESENCE_FIELDS, normalizeGate(entry, PRESENCE_FIELDS))
}

/** @returns {Uint8Array} release pre-image for { tableKey, hand, street, owner, requester } */
export function releasePreimage (entry) {
  return escrowPreimage(ESCROW_RELEASE_DOMAIN, RELEASE_FIELDS, normalizeGate(entry, RELEASE_FIELDS))
}

/** @returns {Uint8Array} fetch pre-image (same fields as release, distinct domain) */
export function fetchPreimage (entry) {
  return escrowPreimage(ESCROW_FETCH_DOMAIN, FETCH_FIELDS, normalizeGate(entry, FETCH_FIELDS))
}

// ─── Record construction + signing ──────────────────────────────────────────

/**
 * Build a normalized, unsigned lodge record: lowercases hex, sorts + dedupes
 * participants, and generates a fresh 32-byte nonce when absent. The SAME
 * normalization the service validates against, so signing this record's
 * pre-image always verifies relay-side.
 *
 * @param {object} fields { tableKey, hand, street, owner, participants, shareIndex, share, graceMs, retainUntil, [nonce] }
 * @returns {object} normalized record (v: 1)
 */
export function buildLodgeRecord (fields) {
  if (!fields || typeof fields !== 'object') throw new Error('buildLodgeRecord: fields required')
  const participants = [...new Set((fields.participants || []).map(lowerHexStrict))].sort()
  const share = fields.share instanceof Uint8Array
    ? b4a.toString(fields.share, 'hex')
    : lowerHexStrict(fields.share)
  return {
    v: 1,
    tableKey: lowerHexStrict(fields.tableKey),
    hand: fields.hand,
    street: fields.street,
    owner: lowerHexStrict(fields.owner),
    participants,
    shareIndex: fields.shareIndex,
    share,
    graceMs: fields.graceMs,
    retainUntil: fields.retainUntil,
    nonce: fields.nonce ? lowerHexStrict(fields.nonce) : randomHex32()
  }
}

/**
 * Turn `{ sign }` or `{ secretKey }` into a canonical sign(preimage) → hex128.
 * A supplied `sign` callback receives the detached pre-image bytes and may
 * return a 64-byte Uint8Array or a 128-hex string (lets the app keep its
 * secret key inside the worker and only export a signing capability).
 *
 * @param {{ sign?: (preimage: Uint8Array) => (Uint8Array|string|Promise<Uint8Array|string>), secretKey?: Uint8Array }} signer
 * @returns {(preimage: Uint8Array) => Promise<string>}
 */
export function makeSign (signer = {}) {
  if (typeof signer === 'function') return async (preimage) => toSigHex(await signer(preimage))
  if (typeof signer.sign === 'function') return async (preimage) => toSigHex(await signer.sign(preimage))
  if (signer.secretKey) {
    const secretKey = signer.secretKey
    return async (preimage) => {
      const signature = b4a.alloc(sodium.crypto_sign_BYTES)
      sodium.crypto_sign_detached(signature, preimage, secretKey)
      return b4a.toString(signature, 'hex')
    }
  }
  throw new Error('makeSign: a sign(preimage) callback or secretKey is required')
}

/** Sign a lodge record. @returns {Promise<{ record, signature }>} lodge params */
export async function signLodge (record, signer) {
  const sign = makeSign(signer)
  return { record, signature: await sign(lodgePreimage(record)) }
}

/** Sign a presence heartbeat. @returns {Promise<object>} announcePresence params */
export async function signPresence (entry, signer) {
  const sign = makeSign(signer)
  const normalized = normalizeGate(entry, PRESENCE_FIELDS)
  return { ...normalized, signature: await sign(presencePreimage(normalized)) }
}

/** Sign a release request. @returns {Promise<object>} releaseRequest params */
export async function signRelease (entry, signer) {
  const sign = makeSign(signer)
  const normalized = normalizeGate(entry, RELEASE_FIELDS)
  return { ...normalized, signature: await sign(releasePreimage(normalized)) }
}

/** Sign a fetch request. @returns {Promise<object>} fetchShare params */
export async function signFetch (entry, signer) {
  const sign = makeSign(signer)
  const normalized = normalizeGate(entry, FETCH_FIELDS)
  return { ...normalized, signature: await sign(fetchPreimage(normalized)) }
}

// ─── Orchestration (injectable rpc) ─────────────────────────────────────────

/**
 * Lodge one XOR share of K_s with each relay: relay i receives shareIndex i
 * and keyShares[i]. Per-relay errors are collected, never thrown — the caller
 * decides whether a partial lodge is fatal (for poker it is: the deal driver
 * treats anything short of every relay acking as burst-incomplete and retries
 * or fail-closed-aborts, mirroring the existing burst semantics).
 *
 * @param {object} args
 * @param {Array<Function|{request: Function}>} args.relays one rpc per relay, index-aligned with keyShares
 * @param {object} args.record lodge fields WITHOUT shareIndex/share (see buildLodgeRecord)
 * @param {Array<Uint8Array|string>} args.keyShares one 32-byte share per relay
 * @param {object|Function} args.sign signer for makeSign (the OWNER's key)
 * @returns {Promise<{ ok: boolean, results: object[], errors: Array<{ relay: number, reason: string }> }>}
 */
export async function lodgeAll ({ relays, record, keyShares, sign }) {
  requireRelays(relays)
  if (!Array.isArray(keyShares) || keyShares.length !== relays.length) {
    throw new Error('lodgeAll: keyShares must be index-aligned with relays')
  }
  const results = []
  const errors = []
  // One nonce for the whole street lodge — the per-relay records already
  // differ by shareIndex/share, and a shared nonce ties the set together.
  const nonce = record.nonce || randomHex32()
  await Promise.all(relays.map(async (relay, i) => {
    try {
      const full = buildLodgeRecord({ ...record, nonce, shareIndex: i, share: keyShares[i] })
      const params = await signLodge(full, sign)
      const result = await callRelay(relay, 'lodge', params)
      results[i] = result
      if (!result || result.ok !== true) {
        errors.push({ relay: i, reason: (result && result.reason) || 'lodge-failed' })
      }
    } catch (err) {
      results[i] = null
      errors.push({ relay: i, reason: err && err.message ? err.message : String(err) })
    }
  }))
  return { ok: errors.length === 0, results, errors }
}

/**
 * Recover a dropped owner's K_s: post this requester's releaseRequest to every
 * relay, then fetch every relay's share and XOR-combine. ALL-OR-NOTHING by
 * construction — the split is n-of-n, so a single missing/denied share means
 * no key (result.ok false, per-relay reasons collected). At N>2 the OTHER
 * non-owner participants must have driven their own releaseRequest round
 * first; this helper only speaks for `requester`.
 *
 * @param {object} args
 * @param {Array<Function|{request: Function}>} args.relays every relay holding a share
 * @param {string} args.tableKey @param {number} args.hand @param {string} args.street
 * @param {string} args.owner the dropped player @param {string} args.requester this player
 * @param {object|Function} args.sign signer for makeSign (the REQUESTER's key)
 * @returns {Promise<{ ok: true, key: Uint8Array, releases: object[] } | { ok: false, errors: Array<{ relay: number, reason: string }> }>}
 */
export async function recoverKey ({ relays, tableKey, hand, street, owner, requester, sign }) {
  requireRelays(relays)
  const entry = { tableKey, hand, street, owner, requester }
  const releaseParams = await signRelease(entry, sign)
  const fetchParams = await signFetch(entry, sign)
  const shares = []
  const releases = []
  const errors = []
  await Promise.all(relays.map(async (relay, i) => {
    try {
      const released = await callRelay(relay, 'releaseRequest', releaseParams)
      releases[i] = released
      if (!released || released.ok !== true) {
        errors.push({ relay: i, reason: (released && released.reason) || 'release-request-failed' })
        return
      }
      const fetched = await callRelay(relay, 'fetchShare', fetchParams)
      if (!fetched || fetched.ok !== true) {
        errors.push({ relay: i, reason: (fetched && fetched.reason) || 'fetch-failed' })
        return
      }
      shares[i] = fetched.share
    } catch (err) {
      errors.push({ relay: i, reason: err && err.message ? err.message : String(err) })
    }
  }))
  if (errors.length > 0 || shares.filter(Boolean).length !== relays.length) {
    return { ok: false, errors }
  }
  return { ok: true, key: combineShares(shares), releases }
}

// ─── Internal ───────────────────────────────────────────────────────────────

function callRelay (relay, method, params) {
  if (typeof relay === 'function') return relay(method, params)
  if (relay && typeof relay.request === 'function') return relay.request(method, params)
  throw new Error('relay must be callable or expose request(method, params)')
}

function requireRelays (relays) {
  if (!Array.isArray(relays) || relays.length === 0) throw new Error('relays required')
}

function normalizeGate (entry, fields) {
  if (!entry || typeof entry !== 'object') throw new Error('entry required')
  const out = {}
  for (const field of fields) {
    const value = entry[field]
    out[field] = typeof value === 'string' && field !== 'street' ? value.toLowerCase() : value
  }
  return out
}

function toKeyBytes (value, name) {
  const bytes = typeof value === 'string' ? b4a.from(lowerHexStrict(value), 'hex') : b4a.from(value)
  if (bytes.length !== KEY_BYTES) throw new Error(`${name} must be exactly ${KEY_BYTES} bytes`)
  return bytes
}

function toSigHex (signature) {
  if (typeof signature === 'string') {
    const hex = signature.toLowerCase()
    if (!/^[0-9a-f]{128}$/.test(hex)) throw new Error('sign callback returned a bad signature')
    return hex
  }
  const bytes = b4a.from(signature)
  if (bytes.length !== sodium.crypto_sign_BYTES) throw new Error('sign callback returned a bad signature')
  return b4a.toString(bytes, 'hex')
}

function lowerHexStrict (value) {
  if (typeof value !== 'string') throw new Error('hex string required')
  const hex = value.toLowerCase()
  if (!HEX_64.test(hex)) throw new Error('value must be 64 hex characters')
  return hex
}

function randomHex32 () {
  const nonce = b4a.alloc(KEY_BYTES)
  sodium.randombytes_buf(nonce)
  return b4a.toString(nonce, 'hex')
}
