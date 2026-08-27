/**
 * EscrowService tests — gated custody escrow (P2Poker SEC-2 / DRI-388).
 *
 * Two simulated relay instances share nothing but the protocol: the happy path
 * lodges an XOR-split key on both, drives the release policy on both
 * independently, and recombines. Fake time is injected via `options.now`.
 * The service copy and the client copy (p2p-hiverelay-client/escrow.js) are
 * independently-versioned wire peers — the pre-image parity test pins them.
 */

import test from 'brittle'
import b4a from 'b4a'
import sodium from 'sodium-universal'

import { PluginLoader } from '../../packages/core/core/plugin-loader.js'
import { EscrowService, escrowPreimage as servicePreimage, LODGE_FIELDS as SERVICE_LODGE_FIELDS, ESCROW_LODGE_DOMAIN as SERVICE_LODGE_DOMAIN } from '../../packages/services/builtin/escrow/index.js'
import {
  splitKey, combineShares, buildLodgeRecord, signLodge, signPresence, signRelease, signFetch,
  lodgeAll, recoverKey, lodgePreimage, presencePreimage, releasePreimage, fetchPreimage,
  ESCROW_PRESENCE_DOMAIN, ESCROW_RELEASE_DOMAIN, ESCROW_FETCH_DOMAIN,
  PRESENCE_FIELDS, RELEASE_FIELDS
} from '../../packages/client/escrow.js'

// ─── Fixtures ───────────────────────────────────────────────────────────────

function keypair () {
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_keypair(publicKey, secretKey)
  return { publicKey, secretKey, hex: b4a.toString(publicKey, 'hex') }
}

function randomHex32 () {
  const buf = b4a.alloc(32)
  sodium.randombytes_buf(buf)
  return b4a.toString(buf, 'hex')
}

const T0 = 1_750_000_000_000
const GRACE_MS = 10_000
const RETAIN_MS = 60 * 60 * 1000

/** A two-relay world with a shared fake clock and a full set of keys. */
function makeWorld ({ players = 2 } = {}) {
  const clock = { now: T0 }
  const now = () => clock.now
  const relayServices = [new EscrowService({ now }), new EscrowService({ now })]
  const relays = relayServices.map(service => (method, params) => service[method](params))
  const keys = Array.from({ length: players }, () => keypair())
  const participants = keys.map(k => k.hex).sort()
  const byHex = new Map(keys.map(k => [k.hex, k]))
  const owner = byHex.get(participants[0])
  const others = participants.slice(1).map(hex => byHex.get(hex))
  const tableKey = randomHex32()
  const base = {
    tableKey,
    hand: 7,
    street: 'flop',
    owner: owner.hex,
    participants,
    graceMs: GRACE_MS,
    retainUntil: T0 + RETAIN_MS
  }
  return { clock, relayServices, relays, owner, others, participants, tableKey, base }
}

async function lodgeBoth (world, key, overrides = {}) {
  const shares = splitKey(key, world.relays.length)
  const record = { ...world.base, ...overrides }
  const result = await lodgeAll({
    relays: world.relays,
    record,
    keyShares: shares,
    sign: { secretKey: world.owner.secretKey }
  })
  return { result, shares, record }
}

async function heartbeat (world, who, ts) {
  const params = await signPresence(
    { tableKey: world.tableKey, writer: who.hex, ts },
    { secretKey: who.secretKey }
  )
  return world.relays.map(relay => relay('announcePresence', params))
}

// ─── Pre-image parity (client mirror ↔ service) ─────────────────────────────

test('client pre-image builders are byte-identical to the service copy', async t => {
  const world = makeWorld()
  const record = buildLodgeRecord({ ...world.base, shareIndex: 0, share: randomHex32() })
  t.alike(
    lodgePreimage(record),
    servicePreimage(SERVICE_LODGE_DOMAIN, SERVICE_LODGE_FIELDS, record),
    'lodge pre-image parity'
  )
  const presence = { tableKey: world.tableKey, writer: world.owner.hex, ts: T0 }
  t.alike(presencePreimage(presence), servicePreimage(ESCROW_PRESENCE_DOMAIN, PRESENCE_FIELDS, presence))
  const gate = { tableKey: world.tableKey, hand: 7, street: 'flop', owner: world.owner.hex, requester: world.others[0].hex }
  t.alike(releasePreimage(gate), servicePreimage(ESCROW_RELEASE_DOMAIN, RELEASE_FIELDS, gate))
  t.unlike(
    b4a.toString(fetchPreimage(gate)),
    b4a.toString(releasePreimage(gate)),
    'fetch and release domains are distinct (a release sig cannot be replayed as a fetch)'
  )
  t.ok(b4a.toString(fetchPreimage(gate)).startsWith(ESCROW_FETCH_DOMAIN))
})

// ─── splitKey / combineShares ───────────────────────────────────────────────

test('splitKey → combineShares round-trips; any strict subset is not the key', t => {
  const key = b4a.alloc(32)
  sodium.randombytes_buf(key)
  const shares = splitKey(key, 2)
  t.is(shares.length, 2)
  t.alike(combineShares(shares), key, 'both shares recombine to K')
  t.unlike(combineShares([shares[0]]), key, 'one share alone is not K')
  t.unlike(combineShares([shares[1]]), key, 'the other share alone is not K')
  const three = splitKey(key, 3)
  t.alike(combineShares(three), key, 'n=3 round-trips')
  t.unlike(combineShares(three.slice(0, 2)), key, 'n−1 of n shares is not K')
})

// ─── Happy path ─────────────────────────────────────────────────────────────

test('happy path: lodge → owner absent past grace → all-participants request → fetch on BOTH relays → XOR combine recovers K', async t => {
  const world = makeWorld()
  const K = b4a.alloc(32)
  sodium.randombytes_buf(K)

  const { result } = await lodgeBoth(world, K)
  t.ok(result.ok, 'lodged on both relays')
  t.is(result.errors.length, 0)

  // Owner heartbeats once, then vanishes.
  for (const r of await heartbeat(world, world.owner, world.clock.now)) t.ok(r.ok)

  // Release events must be observable.
  const observed = []
  world.relayServices[0].subscribeReleases(event => observed.push(event))

  world.clock.now = T0 + GRACE_MS + 1

  const survivor = world.others[0]
  const recovered = await recoverKey({
    relays: world.relays,
    tableKey: world.tableKey,
    hand: 7,
    street: 'flop',
    owner: world.owner.hex,
    requester: survivor.hex,
    sign: { secretKey: survivor.secretKey }
  })
  t.ok(recovered.ok, 'recovery succeeded on both relays')
  t.alike(recovered.key, K, 'XOR combine recovers K')

  t.is(observed.length, 1, 'release event emitted')
  t.is(observed[0].owner, world.owner.hex)
  t.is(observed[0].requester, survivor.hex)
  t.is(world.relayServices[0].releases.length, 1, 'release recorded in audit log')
  t.is(world.relayServices[1].releases.length, 1, 'on both relays')
})

test('lodge-then-vanish: an owner who NEVER announced presence is releasable after graceMs from lodge time', async t => {
  const world = makeWorld()
  const K = b4a.alloc(32)
  sodium.randombytes_buf(K)
  await lodgeBoth(world, K)

  const survivor = world.others[0]
  const args = {
    relays: world.relays,
    tableKey: world.tableKey,
    hand: 7,
    street: 'flop',
    owner: world.owner.hex,
    requester: survivor.hex,
    sign: { secretKey: survivor.secretKey }
  }

  // Before grace elapses from LODGE time: denied as present.
  world.clock.now = T0 + GRACE_MS - 1
  const early = await recoverKey(args)
  t.absent(early.ok)
  t.ok(early.errors.every(e => e.reason === 'owner-present'), 'denied owner-present before grace')

  world.clock.now = T0 + GRACE_MS + 1
  const late = await recoverKey(args)
  t.ok(late.ok, 'releasable after graceMs from lodge time')
  t.alike(late.key, K)
})

// ─── Denials ────────────────────────────────────────────────────────────────

test('deny: owner still present — a fresh heartbeat resets the presence clock', async t => {
  const world = makeWorld()
  const K = b4a.alloc(32)
  sodium.randombytes_buf(K)
  await lodgeBoth(world, K)
  const survivor = world.others[0]
  const args = {
    relays: world.relays,
    tableKey: world.tableKey,
    hand: 7,
    street: 'flop',
    owner: world.owner.hex,
    requester: survivor.hex,
    sign: { secretKey: survivor.secretKey }
  }

  // Owner heartbeats at T0; grace nearly elapses; owner heartbeats AGAIN.
  await heartbeat(world, world.owner, world.clock.now)
  world.clock.now = T0 + GRACE_MS - 1000
  await heartbeat(world, world.owner, world.clock.now)

  // Past the ORIGINAL deadline — but the fresh heartbeat reset the clock.
  world.clock.now = T0 + GRACE_MS + 1
  const denied = await recoverKey(args)
  t.absent(denied.ok)
  t.ok(denied.errors.every(e => e.reason === 'owner-present'), 'fresh heartbeat blocks release')

  // Once the RESET clock lapses, release opens.
  world.clock.now = T0 + GRACE_MS - 1000 + GRACE_MS + 1
  const granted = await recoverKey(args)
  t.ok(granted.ok, 'release opens after the reset clock lapses')
})

test('deny: partial quorum at N=3 — one honest live player blocks release', async t => {
  const world = makeWorld({ players: 3 })
  const K = b4a.alloc(32)
  sodium.randombytes_buf(K)
  await lodgeBoth(world, K)
  world.clock.now = T0 + GRACE_MS + 1

  const [survivorA] = world.others
  // Only survivorA requests (recoverKey posts A's releaseRequest then fetches).
  const partial = await recoverKey({
    relays: world.relays,
    tableKey: world.tableKey,
    hand: 7,
    street: 'flop',
    owner: world.owner.hex,
    requester: survivorA.hex,
    sign: { secretKey: survivorA.secretKey }
  })
  t.absent(partial.ok, 'one of two non-owner requests is not enough')
  t.ok(partial.errors.every(e => e.reason === 'quorum-incomplete'), 'typed quorum-incomplete')

  // Second survivor signs their request on both relays → quorum completes.
  const survivorB = world.others[1]
  const releaseB = await signRelease(
    { tableKey: world.tableKey, hand: 7, street: 'flop', owner: world.owner.hex, requester: survivorB.hex },
    { secretKey: survivorB.secretKey }
  )
  for (const relay of world.relays) t.ok((await relay('releaseRequest', releaseB)).ok)

  const complete = await recoverKey({
    relays: world.relays,
    tableKey: world.tableKey,
    hand: 7,
    street: 'flop',
    owner: world.owner.hex,
    requester: survivorA.hex,
    sign: { secretKey: survivorA.secretKey }
  })
  t.ok(complete.ok, 'full non-owner quorum releases')
  t.alike(complete.key, K)
})

test('deny: non-participant requester and owner-as-requester', async t => {
  const world = makeWorld()
  const K = b4a.alloc(32)
  sodium.randombytes_buf(K)
  await lodgeBoth(world, K)
  world.clock.now = T0 + GRACE_MS + 1

  const stranger = keypair()
  const strangerFetch = await signFetch(
    { tableKey: world.tableKey, hand: 7, street: 'flop', owner: world.owner.hex, requester: stranger.hex },
    { secretKey: stranger.secretKey }
  )
  const deniedStranger = world.relays[0]('fetchShare', strangerFetch)
  t.absent(deniedStranger.ok)
  t.is(deniedStranger.reason, 'requester-not-participant')

  const ownerFetch = await signFetch(
    { tableKey: world.tableKey, hand: 7, street: 'flop', owner: world.owner.hex, requester: world.owner.hex },
    { secretKey: world.owner.secretKey }
  )
  const deniedOwner = world.relays[0]('fetchShare', ownerFetch)
  t.absent(deniedOwner.ok)
  t.is(deniedOwner.reason, 'requester-is-owner')
})

test('deny: forged signatures on lodge, presence, release, and fetch', async t => {
  const world = makeWorld()
  const service = world.relayServices[0]
  const forger = keypair() // signs with the WRONG key

  // Forged lodge: record claims owner, signed by forger.
  const record = buildLodgeRecord({ ...world.base, shareIndex: 0, share: randomHex32() })
  const forgedLodge = await signLodge(record, { secretKey: forger.secretKey })
  const lodgeDenied = service.lodge(forgedLodge)
  t.absent(lodgeDenied.ok)
  t.is(lodgeDenied.reason, 'bad-signature')

  // Real lodge so the gate checks can be exercised.
  const real = await signLodge(record, { secretKey: world.owner.secretKey })
  t.ok(service.lodge(real).ok)

  // Forged presence for the owner.
  const forgedPresence = await signPresence(
    { tableKey: world.tableKey, writer: world.owner.hex, ts: world.clock.now },
    { secretKey: forger.secretKey }
  )
  t.is(service.announcePresence(forgedPresence).reason, 'bad-signature')

  world.clock.now = T0 + GRACE_MS + 1
  const survivor = world.others[0]
  const gate = { tableKey: world.tableKey, hand: 7, street: 'flop', owner: world.owner.hex, requester: survivor.hex }

  const forgedRelease = await signRelease(gate, { secretKey: forger.secretKey })
  t.is(service.releaseRequest(forgedRelease).reason, 'bad-signature')

  // A RELEASE signature replayed at the FETCH endpoint must fail (domain split).
  const realRelease = await signRelease(gate, { secretKey: survivor.secretKey })
  t.ok(service.releaseRequest(realRelease).ok)
  const replayed = service.fetchShare(realRelease)
  t.is(replayed.reason, 'bad-signature', 'release sig is not a fetch sig')

  const realFetch = await signFetch(gate, { secretKey: survivor.secretKey })
  t.ok(service.fetchShare(realFetch).ok, 'properly-signed fetch succeeds')
})

test('deny: expired lodgement, then swept to unknown-lodgement', async t => {
  const world = makeWorld()
  const K = b4a.alloc(32)
  sodium.randombytes_buf(K)
  await lodgeBoth(world, K)
  const service = world.relayServices[0]
  const survivor = world.others[0]
  const gate = { tableKey: world.tableKey, hand: 7, street: 'flop', owner: world.owner.hex, requester: survivor.hex }

  world.clock.now = T0 + RETAIN_MS + 1
  const fetchParams = await signFetch(gate, { secretKey: survivor.secretKey })
  t.is(service.fetchShare(fetchParams).reason, 'expired', 'past retainUntil denies expired')
  t.is(service.releaseRequest(await signRelease(gate, { secretKey: survivor.secretKey })).reason, 'expired')

  const swept = service.sweep()
  t.is(swept.sweptLodgements, 1, 'sweep deletes the expired lodgement')
  t.is(service.fetchShare(fetchParams).reason, 'unknown-lodgement', 'after sweep the lodgement is gone')
  t.is(service.status({ tableKey: world.tableKey, hand: 7, street: 'flop', owner: world.owner.hex }).exists, false)
})

test('duplicate lodge: identical record is idempotent ok, different record under the same key conflicts', async t => {
  const world = makeWorld()
  const service = world.relayServices[0]
  const record = buildLodgeRecord({ ...world.base, shareIndex: 0, share: randomHex32() })
  const params = await signLodge(record, { secretKey: world.owner.secretKey })

  const first = service.lodge(params)
  t.ok(first.ok)
  const again = service.lodge(params)
  t.ok(again.ok, 'identical re-lodge is ok')
  t.ok(again.duplicate, 'flagged duplicate')

  // Same (tableKey, hand, street, owner) key, different share → conflict.
  const different = buildLodgeRecord({ ...world.base, shareIndex: 0, share: randomHex32() })
  const conflicting = await signLodge(different, { secretKey: world.owner.secretKey })
  const denied = service.lodge(conflicting)
  t.absent(denied.ok)
  t.is(denied.reason, 'lodgement-conflict', 'a second lodge can never swap the share out')
})

test('lodge validation: malformed records are rejected with typed reasons', async t => {
  const world = makeWorld()
  const service = world.relayServices[0]
  const sign = async (fields) => signLodge(fields, { secretKey: world.owner.secretKey })
  const mk = (overrides) => buildLodgeRecord({ ...world.base, shareIndex: 0, share: randomHex32(), ...overrides })

  const cases = [
    [{ street: 'preflop' }, 'bad-street'],
    [{ graceMs: 4_999 }, 'bad-grace'],
    [{ graceMs: 600_001 }, 'bad-grace'],
    [{ retainUntil: T0 - 1 }, 'expired'],
    [{ retainUntil: T0 + 48 * 60 * 60 * 1000 }, 'retain-too-long'],
    [{ hand: -1 }, 'bad-hand']
  ]
  for (const [overrides, reason] of cases) {
    let record
    try {
      record = mk(overrides)
    } catch {
      t.fail('buildLodgeRecord threw for ' + JSON.stringify(overrides))
      continue
    }
    const result = service.lodge(await sign(record))
    t.is(result.reason, reason, JSON.stringify(overrides) + ' → ' + reason)
  }

  // Truncated share (not 32 bytes) — bypass buildLodgeRecord's own guard.
  const shortShare = { ...mk({}), share: 'abcd' }
  t.is(service.lodge(await sign(shortShare)).reason, 'bad-share')

  // Participants missing the owner.
  const strangers = [keypair().hex, keypair().hex].sort()
  const noOwner = { ...mk({}), participants: strangers }
  t.is(service.lodge(await sign(noOwner)).reason, 'bad-participants')

  // Unsorted participants are rejected, not silently re-sorted.
  const unsorted = { ...mk({}), participants: [...world.participants].reverse() }
  t.is(service.lodge(await sign(unsorted)).reason, 'bad-participants')
})

test('presence: skewed heartbeats rejected; future ts is now-bounded; stale replay cannot rewind', async t => {
  const world = makeWorld()
  const service = world.relayServices[0]
  const owner = world.owner

  const skewed = await signPresence(
    { tableKey: world.tableKey, writer: owner.hex, ts: world.clock.now + 61_000 },
    { secretKey: owner.secretKey }
  )
  t.is(service.announcePresence(skewed).reason, 'presence-skew')

  // Slightly future ts inside skew: accepted but bounded to the relay clock.
  const future = await signPresence(
    { tableKey: world.tableKey, writer: owner.hex, ts: world.clock.now + 30_000 },
    { secretKey: owner.secretKey }
  )
  const bounded = service.announcePresence(future)
  t.ok(bounded.ok)
  t.is(bounded.lastSeen, world.clock.now, 'future ts cannot push lastSeen past relay now')

  // Old replay cannot rewind lastSeen.
  world.clock.now += 20_000
  const old = await signPresence(
    { tableKey: world.tableKey, writer: owner.hex, ts: world.clock.now - 55_000 },
    { secretKey: owner.secretKey }
  )
  const replayed = service.announcePresence(old)
  t.ok(replayed.ok)
  t.is(replayed.lastSeen, T0, 'monotonic lastSeen')
})

test('status is public, reports quorum progress, and NEVER contains the share', async t => {
  const world = makeWorld()
  const K = b4a.alloc(32)
  sodium.randombytes_buf(K)
  const { shares } = await lodgeBoth(world, K)
  const service = world.relayServices[0]
  const statusArgs = { tableKey: world.tableKey, hand: 7, street: 'flop', owner: world.owner.hex }

  let status = service.status(statusArgs)
  t.ok(status.ok)
  t.ok(status.exists)
  t.is(status.requestCount, 0)
  t.is(status.requestsNeeded, 1)
  t.is(status.retainUntil, world.base.retainUntil)

  const survivor = world.others[0]
  world.clock.now = T0 + GRACE_MS + 1
  const release = await signRelease(
    { tableKey: world.tableKey, hand: 7, street: 'flop', owner: world.owner.hex, requester: survivor.hex },
    { secretKey: survivor.secretKey }
  )
  t.ok(service.releaseRequest(release).ok)
  status = service.status(statusArgs)
  t.is(status.requestCount, 1, 'request count advances')

  const shareHexes = shares.map(s => b4a.toString(s, 'hex'))
  const serialized = JSON.stringify(status)
  for (const hex of shareHexes) t.absent(serialized.includes(hex), 'status output never contains a share')
  t.absent('share' in status, 'no share field at all')
})

test('service lifecycle: manifest contract, sweep timer floor, stop clears state', async t => {
  const service = new EscrowService({ sweepIntervalMs: 1 })
  t.is(service.sweepIntervalMs, 5_000, 'sweep interval floored to 5s')
  const manifest = service.manifest()
  t.is(manifest.name, 'escrow')
  t.alike(manifest.capabilities, ['lodge', 'announcePresence', 'releaseRequest', 'fetchShare', 'status'])
  await service.start()
  t.ok(service._sweeper, 'sweeper armed')
  await service.stop()
  t.is(service._sweeper, null, 'stop clears the timer')
  t.is(service._lodgements.size, 0)
})

test('plugin loader resolves escrow as a builtin service provider (manifest exposes the capabilities)', async t => {
  const loader = new PluginLoader()
  const providers = await loader.load(['escrow'])
  t.is(providers.length, 1, 'HIVERELAY_PLUGINS=...,escrow loads exactly the escrow builtin')
  const manifest = providers[0].manifest()
  t.is(manifest.name, 'escrow')
  t.alike(manifest.capabilities, ['lodge', 'announcePresence', 'releaseRequest', 'fetchShare', 'status'])
  t.ok(providers[0] instanceof EscrowService, 'the loader instantiated the real EscrowService class')
  await loader.stopAll()
})
