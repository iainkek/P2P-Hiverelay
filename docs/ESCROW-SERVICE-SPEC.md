# Escrow service — gated custody of per-street key shares (SEC-2 / DRI-388, "Half B")

Status: proposed standard capability, under live validation on an operator fleet (three regions). Deployment-specific policy examples below are illustrative, not normative.
Implementation: `packages/services/builtin/escrow/index.js` (relay builtin, `HIVERELAY_PLUGINS=...,escrow`),
`packages/client/escrow.js` (player helpers, Bare-safe), `test/unit/escrow-service.test.js`.

**AGENTS.md rule 7: trust-boundary work — BigDestiny review required before merge.**

## Deployment policy decisions (example: reference operator fleet, 2026-08-27)

| Decision | Value |
|---|---|
| Share splitting | **XOR n-of-n accepted** — all relays must independently agree to release; a t-of-n (t<n) split was rejected because a t-subset could release without the rest. Revisit only with a larger, diversified relay set. |
| Escrow relay set | **Operator-chosen n-of-n subset** (reference fleet: two primary regions, n = 2; a third region runs the service but holds no shares). Every share-holding relay must run the `escrow` builtin — recovery is n-of-n. |
| Grace period | Relay `graceMs` default **10 000 ms** per lodge record (service floor stays **5 000 ms**, cap 600 000 ms). Client watchdog guidance: drive release at **~15 s** so the relay's own clock has certainly lapsed before the fetch. |
| Half A (player-guardian PVSS) | **Deferred to real-stakes (v1.5).** Half B alone ships for v1 play-chips; the relay-collusion residual risk is documented below. Half A layers on without changing this service. |
| Presence source | **The service's own signed heartbeats** (`hiverelay-escrow-presence-v1`), self-contained. Bridging from the poker service's presence table was rejected for v1 (couples the services). |

## 1. What it is

Per player, per street s ∈ {flop, turn, river}: the player encrypts their street
decryption-share blob with a fresh 32-byte key `K_s`, posts the **ciphertext** to
the poker signed log, and XOR-splits `K_s` n-of-n across the escrow relay set,
lodging one share per relay with this service.

- **Normal play:** when a street opens, each live player posts their own `K_s`
  to the log. Escrow untouched, zero added latency.
- **Disconnect:** survivors obtain the dropped player's `K_s` from the relays —
  but ONLY when the release policy is met on **every** relay independently:
  - (a) valid signed release requests from **all** non-owner participants, and
  - (b) the relay's **own** observation that the owner's presence lapsed ≥ `graceMs`.

Each relay holds one uniformly-random XOR share; a single malicious relay learns
nothing and cannot release alone. The relay never parses game payloads — policy
evaluation is **signatures + its own presence clock + a participant set**.

Lineage: three existing substrate patterns composed — signature-is-authorization
(v1 custody endpoints), time-conditioned entry validity (non-serving-proof
`timestamp ≥ retainUntil`), and the declared-but-inert `nextAuthority` release-policy
seam on custody commits. Style template: `builtin/shard-store` (opaque blobs,
signed pins, expiry GC), `builtin/poker` (presence tracking, unref'd reaper,
typed `{ok:false, reason}` denials), custody signing (canonical pre-images,
versioned domain strings, fail-fast module guards).

## 2. Wire formats + signing pre-images

All hex is lowercase. All signatures are ed25519 detached
(`crypto_sign_detached`), hex128. Canonical pre-image =
`domain + JSON.stringify(pairs)` where `pairs = fields.map(f => [f, entry[f] ?? null])`
in the **fixed field order** below — byte-identical mirror in service and client,
pinned by the parity test (duplicate-not-shared: the client and relay are
independently-versioned wire peers, per the custody.js precedent). **Signatures
are forever** — these domains and field orders are frozen at `-v1`.

| Capability | Domain | Signable fields (in order) | Signer |
|---|---|---|---|
| `lodge` | `hiverelay-escrow-lodge-v1:` | `v, tableKey, hand, street, owner, participants, shareIndex, share, graceMs, retainUntil, nonce` | owner |
| `announcePresence` | `hiverelay-escrow-presence-v1:` | `tableKey, writer, ts` | writer (self) |
| `releaseRequest` | `hiverelay-escrow-release-v1:` | `tableKey, hand, street, owner, requester` | requester |
| `fetchShare` | `hiverelay-escrow-fetch-v1:` | `tableKey, hand, street, owner, requester` | requester |

Release and fetch share a field set but **distinct domains** — a release
signature replayed at the fetch endpoint fails (tested).

### `lodge { record, signature }`

Record: `{ v:1, tableKey (hex64), hand (int ≥0), street ('flop'|'turn'|'river'),
owner (hex64 ed25519), participants (sorted deduped hex64[], 2..9, includes
owner), shareIndex (int ≥0 — which relay in the escrow set), share (hex64 — the
32-byte XOR share; VALUE opaque, shape enforced), graceMs (int in
[5000, 600000]), retainUntil (ms epoch; > now, ≤ now + maxRetainMs, default 24h),
nonce (hex64) }`.

- Unknown fields rejected (`bad-record`); unsorted/unduplicated participants
  **rejected, not normalized** (`bad-participants`) — the array is inside the
  signed pre-image, so silent re-sorting would break the signature.
- Lodgement key = `(tableKey, hand, street, owner)`. Idempotent: identical
  record → `{ok:true, duplicate:true}`; different record under the same key →
  `{ok:false, reason:'lodgement-conflict'}` — a second lodge can never swap a
  share out.

### `announcePresence { tableKey, writer, ts, signature }`

`ts` within ±60s of relay now (`presence-skew` otherwise). Updates
`lastSeen[tableKey][writer] = max(prior, min(ts, now))` — monotonic and
now-bounded. This is the relay's **own observation clock** — it never trusts a
peer's report of someone else's presence.

### `releaseRequest { tableKey, hand, street, owner, requester, signature }`

Requires: valid sig, lodgement exists, requester ∈ participants, requester ≠
owner, not expired. Stored per-lodgement, idempotent per requester. Returns
`{ok:true, requestCount, requestsNeeded}`.

### `fetchShare { tableKey, hand, street, owner, requester, signature }`

Returns `{ok:true, share, releasedAt}` iff **all** of: valid sig; lodgement
exists and unexpired; requester is a non-owner participant; **every** non-owner
participant (the requester included) has a stored valid release request;
`now − lastSeen(owner) ≥ graceMs`. **Never-announced fallback (documented
semantics):** an owner with no presence record on the table counts as last-seen
at **lodge time**, so lodge-then-vanish becomes releasable after `graceMs`
instead of sealing the hand forever.

Typed deny reasons: `quorum-incomplete`, `owner-present`, `expired`,
`unknown-lodgement`, `bad-signature`, `requester-not-participant`,
`requester-is-owner`, `bad-request`, `bad-*` shape reasons,
`lodgement-conflict`, `retain-too-long`, `presence-skew`, `max-lodgements`.

Every grant is **observable**: appended to `service.releases` (ring-bounded
audit array), fanned out to `subscribeReleases(fn)` listeners, and published
best-effort on pubsub topic `escrow/release/<tableKey>` (mirrors
`PokerApp._emit`). No silent reconstruction.

### `status { tableKey, hand, street, owner }`

Public: `{exists, expired, retainUntil, graceMs, shareIndex, requestCount,
requestsNeeded, releasedCount, ownerLapsedMs}`. **Never the share** (tested).

### Expiry sweep

Interval default 60s, configurable, floored 5s, `unref()`d; `stop()` clears it.
Deletes expired lodgements + their requests; prunes presence tables with no
live lodgements and no heartbeat within `maxRetainMs`. `sweep()` is public and
idempotent; all logic-path time flows through `options.now`.

## 3. Client helpers (`p2p-hiverelay-client/escrow.js`)

Pure functions + injectable rpc (`relay = async (method, params) => result` or a
`{request}` object). Bare-safe: `b4a` + `sodium-universal` only.

- `splitKey(K, n)` / `combineShares(shares)` — XOR n-of-n split and fold; any
  strict subset is uniform noise.
- `buildLodgeRecord(fields)` — normalizes exactly as the service validates.
- Pre-image builders + `signLodge/signPresence/signRelease/signFetch`;
  `makeSign({sign}|{secretKey})` accepts a `sign(preimageBytes)` capability so
  an app's secret key can stay inside its worker.
- `lodgeAll({relays, record, keyShares, sign})` — relay i gets `shareIndex:i`,
  `keyShares[i]`, one shared nonce; per-relay error collection, never throws.
- `recoverKey({relays, tableKey, hand, street, owner, requester, sign})` —
  releaseRequest then fetchShare on every relay; **all-or-nothing** (n-of-n).

## 4. Deployment

1. Relay: enable with `HIVERELAY_PLUGINS=...,escrow`. The builtin is registered
   in `packages/core/core/plugin-loader.js` (`BUILTIN_MAP.escrow`). It is
   deliberately NOT auto-added to the poker bundle: the escrow relay set is a
   per-deployment choice (see deployment policy decisions), so
   operators opt in explicitly.
2. Fleet: enable `escrow` on the operator-chosen share-holding subset (reference fleet: two primary regions, n = 2).
   Every relay in the escrow set must run it — recovery is n-of-n.
3. Presence: apps heartbeat `announcePresence` alongside their existing poker
   presence calls (this service keeps its own signed-heartbeat clock).

## 5. Trust-model delta (Half B only)

| Adversary | Outcome |
|---|---|
| Passive log observer | nothing (ciphertexts only) — closes SEC-2 |
| Single malicious player | nothing early |
| Single malicious relay | one XOR share = uniform noise |
| All relays colluding | `K_s` recoverable only if they also bypass the policy check they themselves enforce — and a forged release still needs all non-owner participants' signatures, which relays cannot mint. Residual risk accepted for play-chips; removed by Half A before real stakes. |
| All-but-owner players + all relays | board early **after** signed, audited release — this is the floor |

Every release is a signed, audited, pubsub-observable event — never a silent
reconstruction.
