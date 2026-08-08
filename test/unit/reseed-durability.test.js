import test from 'brittle'
import { AppLifecycle } from 'p2p-hiverelay/core/relay-node/app-lifecycle.js'

test('reseedDrives preserves persisted archive and publisher commitments', async (t) => {
  const lifecycle = new AppLifecycle({ appRegistry: { apps: new Map() } })
  const calls = []
  lifecycle.seedApp = async (appKey, opts) => {
    calls.push({ appKey, opts })
  }

  await lifecycle.reseedDrives([{
    appKey: 'c'.repeat(64),
    durability: 1,
    publisherPubkey: 'd'.repeat(64),
    revocable: false,
    unseedFreezeMs: 12345
  }])

  t.is(calls.length, 1, 'drive reseeded once')
  t.is(calls[0].opts.durability, 1, 'archive durability survives restart')
  t.is(calls[0].opts.publisherPubkey, 'd'.repeat(64), 'publisher commitment survives restart')
  t.is(calls[0].opts.revocable, false, 'non-revocable promise survives restart')
  t.is(calls[0].opts.unseedFreezeMs, 12345, 'unseed freeze survives restart')
})
