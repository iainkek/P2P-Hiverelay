// Bare/Node-compatible client surface for P2Poker relay absence artifacts.
// Stateful relay persistence remains in Core; clients only need the exact
// schemas, signing helpers, quorum/rotation builders, and fail-closed verifier.
export * from 'p2p-hiverelay/core/relay-absence.js'
