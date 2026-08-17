import { EventEmitter } from 'events'
import test from 'brittle'
import b4a from 'b4a'
import { DHTRelayWSCompanion, companionOptionsFrom } from '../../packages/core/transports/dht-relay-ws/standalone.js'

function fakeDht (byte = 1) {
  return {
    defaultKeyPair: { publicKey: b4a.alloc(32, byte) },
    readyCalls: 0,
    destroyCalls: 0,
    async ready () { this.readyCalls++ },
    async destroy () { this.destroyCalls++ }
  }
}

function fakeTransportFactory (events) {
  return (opts) => {
    const transport = new EventEmitter()
    transport.start = async () => { events.push(['start', opts]) }
    transport.stop = async () => { events.push(['stop']) }
    transport.getStats = () => ({ running: true, activeConnections: 0 })
    return transport
  }
}

test('DHTRelayWSCompanion: owns only transport plumbing and reports its independent identity', async (t) => {
  const dht = fakeDht(0x22)
  const relayIdentity = b4a.alloc(32, 0x11)
  const events = []
  const companion = new DHTRelayWSCompanion({
    dht,
    host: '127.0.0.1',
    port: 48766,
    maxConnections: 12,
    connectionsPerMinutePerIp: 40,
    maxConcurrentPerIp: 8,
    trustProxy: true,
    transportFactory: fakeTransportFactory(events)
  })

  const status = await companion.start()
  t.is(dht.readyCalls, 1, 'the companion waits for its dedicated DHT')
  t.is(status.role, 'dht-relay-ws-companion', 'status describes a transport role, not an app service')
  t.is(status.experimental, true, 'experimental status remains explicit')
  t.is(status.identity, b4a.toString(dht.defaultKeyPair.publicKey, 'hex'), 'status binds the companion DHT identity')
  t.absent(b4a.equals(dht.defaultKeyPair.publicKey, relayIdentity), 'companion and full relay identities are distinct')
  t.is(events[0][1].dht, dht, 'the byte pipe receives only the companion DHT')
  t.is(events[0][1].maxConnections, 12, 'generic connection policy is forwarded')
  t.is(events[0][1].trustProxy, true, 'generic proxy-boundary policy is forwarded')
  t.alike(events[0][1].rateLimit, {
    connectionsPerMinutePerIp: 40,
    maxConcurrentPerIp: 8
  }, 'bounded generic per-IP policy is forwarded')

  await companion.stop()
  t.alike(events.map(event => event[0]), ['start', 'stop'], 'shutdown stops the byte pipe')
  t.is(dht.destroyCalls, 0, 'an injected DHT remains owned by its caller')
})

test('DHTRelayWSCompanion: startup failure tears down the partially opened transport', async (t) => {
  const dht = fakeDht()
  let stopped = 0
  const companion = new DHTRelayWSCompanion({
    dht,
    readyTimeoutMs: 25,
    transportFactory: () => ({
      on () {},
      async start () { throw new Error('listen failed') },
      async stop () { stopped++ }
    })
  })
  try {
    await companion.start()
    t.fail('startup should fail')
  } catch (error) {
    t.is(error.message, 'listen failed', 'the bounded startup error is preserved')
  }
  t.is(stopped, 1, 'partially opened transport is stopped')
  t.is(companion.running, false, 'failed companion never advertises ready')
})

test('DHTRelayWSCompanion: CLI/env parser exposes only generic bounded transport settings', (t) => {
  const opts = companionOptionsFrom(
    ['--port=49000', '--max-connections=42', '--connections-per-minute-per-ip=60', '--max-concurrent-per-ip=20', '--trust-proxy=true'],
    {
      HIVERELAY_DHT_RELAY_WS_HOST: '0.0.0.0',
      HIVERELAY_DHT_RELAY_WS_READY_TIMEOUT_MS: '1234',
      HIVERELAY_SEED: 'must-not-be-read',
      HIVERELAY_POKER: '1'
    }
  )
  t.alike(opts, {
    host: '0.0.0.0',
    port: 49000,
    maxConnections: 42,
    connectionsPerMinutePerIp: 60,
    maxConcurrentPerIp: 20,
    trustProxy: true,
    readyTimeoutMs: 1234,
    stopTimeoutMs: 10_000
  }, 'only generic companion settings cross the config boundary')
})
