# P2Poker relay absence protocol v1

This document is the release and downstream-vendoring contract for DRI-395.
The protocol gives P2Poker a cryptographic liveness fact; it does not give a
relay, or a relay quorum, authority over poker actions, cards, chips,
coordinator selection, or settlement.

## Authority model

- The table Ed25519 key signs the approved relay catalogue and table/service
  configuration.
- The active roster contains exactly three approved relay identity keys with
  three distinct operator IDs and three distinct failure-domain IDs.
- A player signs one short-lived lease per target relay. Every lease binds the
  protocol version, table, hand, membership epoch, player, raw session ID,
  monotonic sequence, current roster tuple, target relay identity and boot
  epoch, signed grace, issuance/expiry boundary, and nonce.
- A certificate contains exactly two distinct current-roster relay signatures
  over the same normalized absence request. Each signature also binds that
  relay's current boot epoch and the fingerprint of its last player lease.
- A valid certificate remains only a certified-absence input. The P2Poker app
  separately maps it to a legal terminal action and separately runs any
  survivor WAIT/CONTINUE vote.

RPC failure, peer ballots, local timestamps, transport partitions, and silence
are never absence proof. If fewer than two fresh, discovery-capable roster
relays are available, `relay-quorum-unavailable` is returned with `paused: true`.

## Current roster and rotation

The public current-roster tuple is:

```text
(relayRosterSeq, activeRelayRosterHash, relayEpoch)
```

The tuple is always accompanied by the three sorted relay IDs. Rotation
requests name the exact old and new tuples. Only the two surviving current
members may approve; the relay being removed cannot sign its own replacement.
The replacement must be present in the signed catalogue, must publish a fresh
signed health statement with `healthy: true` and `discoveryCapable: true`, and
must preserve operator/failure-domain independence. Applying a valid rotation
updates the tuple atomically and clears old-tuple health. Leases, attestations,
and rotation material from the old epoch then fail closed.

## Restart and replay contract

`RelayAbsenceAuthority` writes an atomic relay-signed state envelope at
`<relay storage>/poker-relay-absence-state.json`. A successful start increments
the persisted boot epoch before serving requests. Temporary state files are
randomly named, owner-only, and removed on failed writes. Per-table/player/session
lease high-water marks survive the increment, so a player must use both the new
boot epoch and a higher sequence. A corrupt, foreign-identity, or invalidly
signed state file aborts authority startup.

Certificate consumers must persist `RelayAbsenceReplayGuard.snapshot()` with
their own deterministic table state and call `verifyAbsenceCertificate` with
`consume: true` at the terminal transition. A pure signature inspection may
omit consumption, but it must still supply the signed catalogue, authoritative
current roster tuple, and fresh signed relay-health statements. Stale boot
epochs fail closed.

## Exact wire kinds

All objects use domain `hiverelay.p2poker.relay-absence.v1`, integer version
`1`, strict field allowlists, lowercase fixed-size hex identifiers/signatures,
and stable recursive key ordering for Ed25519 payloads.

| Kind | Signer / purpose |
| --- | --- |
| `relay-catalogue` | Table authority approves relay identity/operator/domain tuples. |
| `absence-config` | Table authority fixes grace, TTLs, catalogue hash, and initial roster tuple. |
| `liveness-lease` | Player signs one relay/boot-targeted monotonic lease. |
| `absence-request` | Deterministic common context and exact grace boundary. |
| `absence-attestation` | Current relay signs its request and last-lease fingerprints. |
| `absence-certificate` | Exactly two distinct, context-identical attestations. |
| `relay-health` | Relay signs short-lived health/discovery and boot epoch. |
| `relay-rotation-request` | Exact current/next tuples and replacement-health fingerprint. |
| `relay-rotation-approval` | One surviving current relay signs the rotation request. |
| `relay-rotation-certificate` | Exactly both survivor approvals plus replacement health. |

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
configureRelayAbsence        publishRelayHealth
observeRelayHealth           announceLivenessLease
requestAbsenceAttestation    getAbsenceAttestation
retainAbsenceCertificate     getAbsenceCertificate
getRelayRoster               getRelayAbsenceDiagnostics
approveRelayRotation         applyRelayRotation
```

The RPC adapter strips caller-supplied test clocks. Production issuance always
uses the relay authority clock. Diagnostics contain only `route`, `stage`,
`reason`, optional `paused`/available count, and an optional certificate
fingerprint; they never include table keys, sessions, cards, private keys, or
custody material.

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

Three real OS-process lifecycle/chaos scenarios (outage/partition, persisted
restart/stale boot, survivor rotation/convergence):

```powershell
npm run test:relay-absence:lifecycle-chaos
```

Repository gates before review:

```powershell
npm run lint
npm run test:unit
npm run test:integration
```

No release package, fleet deployment, or remote mutation is performed by these
commands.
