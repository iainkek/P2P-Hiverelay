import b4a from 'b4a'
import sodium from 'sodium-universal'
import { ServiceRegistry } from 'p2p-hiverelay/core/services/registry.js'
import {
  RelayAbsenceAuthority,
  createJsonRelayAbsencePersistence
} from 'p2p-hiverelay/core/relay-absence-authority.js'
import { PokerApp } from 'p2p-hiveservices/builtin/poker/index.js'

const seedByte = Number(process.argv[2])
const persistencePath = process.argv[3]
let clock = Number(process.argv[4])

if (!Number.isInteger(seedByte) || !persistencePath || !Number.isSafeInteger(clock)) {
  throw new Error('relay absence fixture requires seed byte, persistence path, and clock')
}

const keyPair = deterministicKeyPair(seedByte)
const authority = new RelayAbsenceAuthority({
  keyPair,
  persistence: createJsonRelayAbsencePersistence(persistencePath),
  now: () => clock,
  healthProbe: () => ({ healthy: true, discoveryCapable: true })
})
const poker = new PokerApp({ absenceAuthority: authority, reaperIntervalMs: 60 * 60 * 1000 })
const registry = new ServiceRegistry()
registry.register(poker)
const started = await registry.startAll({
  node: { keyPair },
  config: { storage: null }
})
if (started.failed.length) throw new Error('poker fixture failed to start')

send({
  type: 'ready',
  relayId: authority.relayId,
  relayBootEpoch: authority.bootEpoch,
  capabilities: poker.manifest().capabilities
})

process.on('message', async message => {
  if (!message || typeof message !== 'object') return
  const id = message.id
  try {
    if (message.method === '$setNow') {
      if (!Number.isSafeInteger(message.params?.now)) throw new Error('bad fixture clock')
      clock = message.params.now
      send({ type: 'response', id, result: { ok: true, now: clock } })
      return
    }
    if (message.method === '$shutdown') {
      await registry.stopAll()
      send({ type: 'response', id, result: { ok: true } })
      process.disconnect()
      return
    }
    const result = await registry.handleRequest('poker', message.method, message.params || {}, {
      role: 'authenticated-user',
      authenticated: true
    })
    send({ type: 'response', id, result })
  } catch (err) {
    send({ type: 'response', id, error: String(err?.message || err) })
  }
})

function send (message) {
  if (process.connected) process.send(message)
}

function deterministicKeyPair (byte) {
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, b4a.alloc(sodium.crypto_sign_SEEDBYTES, byte))
  return { publicKey, secretKey }
}
