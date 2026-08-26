# P2Poker relay absence protocol v1

This document is the release and downstream-vendoring contract for DRI-395.
The protocol gives P2Poker a cryptographic liveness fact; it does not give a
relay, or a relay quorum, authority over poker actions, cards, chips,
coordinator selection, or settlement.

## Authority model

- The table Ed25519 key signs the approved relay catalogue and table/service
  configuration. Catalogue `operatorId` and `failureDomainId` values are
  table-authority trusted assertions; this protocol does not independently
  prove an operator's legal identity or physical failure domain.
- The active roster contains exactly three approved relay identity keys with
  three distinct operator IDs and three distinct failure-domain IDs.
- A player signs one short-lived lease per target relay. Every lease binds the
  protocol version, table, hand, membership epoch, player, raw session ID,
  monotonic sequence, current roster tuple, target relay identity and boot
  epoch, signed grace, issuance/expiry boundary, and nonce.
- A relay allocates lease state only after the Poker service confirms the
  signing player is in that table's current authoritative writer roster. When
  the RPC transport exposes an authenticated remote key, it must equal the
  lease player key. Unknown members and caller/key mismatches are rejected
  before the bounded lease-stream map is inspected or mutated.
- A certificate contains exactly two distinct current-roster relay signatures
  over the same normalized absence request. Each signature also binds that
  relay's current boot epoch and the fingerprint of its last player lease.
- A valid certificate remains only a certified-absence input. The P2Poker app
  separately maps it to a legal terminal action and separately runs any
  survivor WAIT/CONTINUE vote.

RPC failure, peer ballots, local timestamps, transport partitions, and silence
are never absence proof. If fewer than two fresh, discovery-capable roster
relays are available, `relay-quorum-unavailable` is returned with `paused: true`.
Health input is reduced per relay by newest `(relayBootEpoch, issuedAt)` before
`healthy` or `discoveryCapable` is inspected. A newer negative statement always
overrides an older positive one. Different valid statements at the same newest
position are equivocation and remove that relay from authority until a strictly
newer statement arrives; input order cannot change the result.

## Current roster and rotation

The public current-roster tuple is:

```text
(relayRosterSeq, activeRelayRosterHash, relayEpoch)
```

The tuple is always accompanied by the three sorted relay IDs. The signed
configuration commits policy `expired-health-priority-v1` and a rotation grace;
each catalogue entry commits a non-negative `rotationPriority`. A caller cannot
name either side of a rotation. The request builder deterministically removes
the current member whose latest verified self-signed health expired plus the
committed grace (oldest health first, then relay ID), and chooses the highest-
priority eligible approved standby (then relay ID). The standby must publish a
fresh signed `healthy` and `discoveryCapable` statement and preserve distinct
operator and failure-domain assertions against the surviving roster.

Only the two survivors may approve. Each independently verifies and durably
retains the exact fingerprint of the authoritative signed removal evidence.
Ordinary expiry evidence contains the relay's last signed health. Equal-
position equivocation evidence contains both conflicting signed health
statements and uses the protocol maximum health TTL as its conservative expiry.
For each exact current tuple, every relay durably locks one successor. The
successor choice survives independently of the short-lived request and
approval: expired request material is pruned, but the tuple/successor lock is
not. After expiry or restart, a relay may sign a fresh request only when current
authoritative health still selects that exact successor. A stale replacement-
health fingerprint, a competing successor, or delayed delivery while a renewed
request is live fails closed. Applying both survivor approvals updates the
tuple atomically, clears old-tuple health, and creates a non-recursive signed
activation proof for the successor. Each successor member receives a durable
baseline backed by either its replacement health or its survivor approval.
Therefore a newly added relay that stops before its first new-tuple health can
later be removed after that signed baseline and the configured grace expire.
Silence alone is never evidence. No original table host or player must be
online to complete the transition. Old-epoch leases, attestations, and rotation
material then fail closed.

## Restart and replay contract

`RelayAbsenceAuthority` writes an atomic relay-signed, monotonically generated
state envelope at `<relay storage>/poker-relay-absence-state.json`. A write uses
an owner-only random temporary file, synchronizes it, atomically renames it, and
synchronizes the containing directory where the runtime supports directory
handles. Because a filesystem error may occur either before or after atomic
rename, a failed write rolls the in-memory mutation back **and stops the
authority**. It cannot write again until a fresh start reloads the signed
durable generation; this prevents an old rollback snapshot from overwriting a
newer renamed transition or lease high-water. Temporary files are removed when
possible. A successful start increments the persisted boot epoch and
invalidates this relay's persisted self-health before serving requests. The
relay must publish a new internally probed health statement before its new boot
can participate. Per-table/player/session lease high-water marks and tuple
transition locks survive the increment. Relay-health issuance also persists a
per-table `issuedAt` high-water: repeated calls at one clock tick serialize to
strictly increasing positions, and restart cannot rewind that boundary. A
clock rollback beyond the protocol skew fails closed rather than equivocating
or deleting the relay's own health. A corrupt, foreign-identity, invalidly
signed, or non-generated state file aborts authority startup. Persisted state
schema v2 is strict: the envelope, each table, each transition lock, and replay-
guard snapshot have exact fields and explicit versions; malformed, duplicate,
partial, or unknown data is not partially hydrated. State v1 is deliberately
not guessed or silently migrated, because inventing missing replay/high-water
state could weaken safety. An operator with a v1 state file must keep the prior
binary until a separately reviewed lossless migration is available.

All authority operations, including reads, are globally serialized from state
inspection through mutation, persistence, and rollback. A read therefore never
observes an in-memory transition which has not committed. Per table, lease
streams and their non-evicting high-water marks have a hard configured bound
(default and hard maximum 128). At capacity, existing streams may advance but a
new stream fails closed with `max-lease-streams`; an active context is never
silently evicted to admit another one.

Resource limits are exported protocol/service constants and are checked before
large Maps are allocated or state is rewritten:

| Hard bound | Value | Purpose |
| --- | ---: | --- |
| catalogue relays | `8` | Preserves a three-relay roster plus five approved standbys while bounding every policy scan. |
| artifact bytes | `32768` | Caps any canonical signed object before hashing or verification. |
| artifact depth | `12` | Prevents adversarial recursive canonicalization. |
| retained entries per artifact map | `8` | Bounds each of the five certificate/approval/rotation retention maps. |
| consumed absence contexts | `256` | Retains terminal replay facts for the table lifetime; capacity fails closed and wire expiry never silently re-authorizes one. |
| lease streams per table | `128` | Bounds both active leases and non-evicting sequence high-water entries. |
| persisted bytes per table | `2097152` | Caps each complete serialized table before hydration or save. |
| persisted bytes per relay | `16777216` | Caps the signed state envelope and the filesystem read before JSON parsing. |

The caps were checked against max-shaped eight-relay artifacts generated by the
public builders: the largest observed rotation baseline was 9,397 bytes
(activation proof 8,823; rotation certificate 7,214). The 32 KiB artifact cap
therefore leaves more than 3.4x structural headroom. Even the conservative
configured maximum for retained artifacts is
`6 × 8 × 32768 = 1572864` bytes: four maps retain one artifact per slot, while
each transition-lock slot is conservatively charged for both its request and
approval. A maximum-field fixed-schema lease is 962 bytes; all 128 lease and
sequence-high-water pairs add less than 182 KiB, leaving over 330 KiB for the
strictly shaped roster, health, removal-evidence, catalogue, and replay
metadata. The independent 2 MiB check remains authoritative for aggregate
state, and the 16 MiB relay-wide check prevents many tables from multiplying
rewrite cost without bound.

Certificate consumers must persist `RelayAbsenceReplayGuard.snapshot()` with
their own deterministic table state and call `verifyAbsenceCertificate` with
`consume: true` at the terminal transition. A pure signature inspection may
omit consumption, but it must still supply the signed catalogue, authoritative
current roster tuple, and fresh signed relay-health statements. Stale boot
epochs fail closed.

For deterministic replay of an already accepted signed fact, consumers pass
`allowExpired: true` together with the archived roster, catalogue, and config.
That mode verifies the historical signatures and exact context without
consulting mutable latest-boot health. Live admission omits `allowExpired` and
continues to require fresh healthy discovery-capable signer boots. Replay-guard
entries are not expired by the certificate TTL; reaching the bounded capacity
fails closed until the owning deterministic table history is retired.

## Exact wire kinds

All objects use domain `hiverelay.p2poker.relay-absence.v1`, integer version
`1`, strict field allowlists, lowercase fixed-size hex identifiers/signatures,
and stable recursive key ordering for Ed25519 payloads.

| Kind | Signer / purpose |
| --- | --- |
| `relay-catalogue` | Table authority approves relay identity/operator/domain/priority tuples. |
| `absence-config` | Table authority fixes absence and rotation grace/policy, TTLs, catalogue hash, and initial roster tuple. |
| `liveness-lease` | Player signs one relay/boot-targeted monotonic lease. |
| `absence-request` | Deterministic common context and exact grace boundary. |
| `absence-attestation` | Current relay signs its request and last-lease fingerprints. |
| `absence-certificate` | Exactly two distinct, context-identical attestations. |
| `relay-health` | Relay signs short-lived health/discovery and boot epoch. |
| `relay-activation-proof` | Prior request, signed policy inputs, replacement health, and exactly both survivor approvals establish successor activation. |
| `relay-removal-evidence` | Current-tuple signed health expiry, two-statement equivocation, or activation-backed successor baseline. |
| `relay-rotation-request` | Exact current/next tuples, policy/config, authoritative removal-evidence, and replacement-health fingerprints. |
| `relay-rotation-approval` | One surviving current relay signs the rotation request. |
| `relay-rotation-certificate` | Exactly both survivor approvals plus removal evidence and replacement health. |

Unknown fields are rejected rather than ignored. This prevents a newer or
ambiguous schema from being partially accepted as v1.

## Runtime and service surface

Clients import the verifier and builders from:

```js
import {
  RELAY_ABSENCE_VERSION_MANIFEST,
  RelayAbsenceReplayGuard,
  verifyAbsenceCertificate
} from 'p2p-hiverelay-client/relay-absence.js'
```

The `poker` service advertises:

```text
configureRelayAbsence        getRelayAbsenceHealth
publishRelayHealth           publishCurrentRelayHealth
getCurrentRelayHealth
observeRelayHealth           announceLivenessLease
requestAbsenceAttestation    getAbsenceAttestation
retainAbsenceCertificate     getAbsenceCertificate
getRelayRoster               getRelayAbsenceDiagnostics
approveRelayRotation         applyRelayRotation
```

`getRelayAbsenceHealth` is the canonical Node/Bare signing API.
`publishRelayHealth` and `publishCurrentRelayHealth` are retained as
compatibility names, but reject caller-supplied `healthy` or
`discoveryCapable` values. A positive statement is signed only when the relay
runtime is running, its swarm is live, a server-side discovery announcement is
joined and has passed a fresh bounded flush probe, and (on Node, where
available) HealthMonitor is running with a fresh healthy sample. Discovery
flush success expires after ten seconds and must be re-probed; a historical
startup flush cannot remain latched positive after discovery stops. Missing,
stopped, stale, malformed, or throwing probes can produce only a negative
statement. `getCurrentRelayHealth` reads the current unexpired statement.
The RPC adapter also strips caller-supplied test clocks. Production issuance
always uses the relay authority clock. Authority requires signed current health
for every boot decision; there is no untracked-boot downgrade. Configurations
are capped and reaped with the Poker service table lifecycle. Diagnostics
contain only `route`, `stage`, `reason`, optional `paused`/available count, and
an optional certificate fingerprint; they never include table keys, sessions,
cards, private keys, or custody material.

Downstream terminal consumers should supply `expectedContext` to
`verifyAbsenceCertificate`. It is an exact five-field object containing
`tableKey`, `handId`, `membershipEpoch`, `playerId`, and `sessionId`; partial,
extra, or mismatched context fails with `wrong-gameplay-context`. This check is
optional for generic signature inspection, but required when applying a
certificate to a specific gameplay transition.

On Bare, the registry owns service start/stop state just as it does on Node and
starts providers with exactly `{ node, store, config }`. A selected Poker
service must reach `running` before ServiceProtocol dispatch is installed; any
selected-service import/start failure stops partial providers and aborts relay
startup unless an operator explicitly opts into `servicesFailOpen`. The P2P
service attachment receives only the normalized lowercase remote public-key
hex string. Hyperswarm connection metadata remains confined to protocol APIs
whose signatures require it. The Bare Poker entry supplies the UTF-8 encoder
needed by its optional Noble VRF exports through `b4a`, without changing the
Node entry or moving signing/card authority into a renderer.

## Downstream vendoring procedure

1. Obtain the other-human security/relay review required by DRI-395.
2. Pin the reviewed feature commit descended from baseline
   `53a4ceb2941e677ba1195b7f264f20b20a655dc3`; do not consume a moving branch.
3. Record `RELAY_ABSENCE_VERSION_MANIFEST` and the exact package tarball digest
   in P2Poker's vendored HiveRelay manifest.
4. Consume the public client subpath above. Do not copy or fork canonicalization
   code into the renderer.
5. Run the exact gates below on the pinned source, then run P2Poker's own
   downstream DRI-371/DRI-388 integration and three-player UAT.
6. Do not deploy the relay fleet from this procedure. Fleet rollout remains a
   separately approved operation.

## Acceptance evidence commands

Focused Node protocol/rotation suite:

```powershell
npm run test:relay-absence
```

Real Bare runtime parity (this focused script is cross-platform even though
the repository-wide `test:bare` script uses POSIX `PATH=...` syntax):

```powershell
npm run test:relay-absence:bare
```

Real OS-process lifecycle/chaos scenarios cover outage/partition, persisted
restart/stale self boot, survivor rotation/convergence, malicious health status
injection, simultaneous competing replacements, and durable transition locks:

```powershell
npm run test:relay-absence:lifecycle-chaos
```

Repository gates before review:

```powershell
npm run lint
npm run test:unit
npm run test:integration
npm run audit:public-artifacts
npm run release:check-npm-packages
```

No release package, fleet deployment, or remote mutation is performed by these
commands.
