#!/usr/bin/env node

/**
 * Standalone DHT-over-WebSocket transport companion.
 *
 * This process intentionally owns a fresh HyperDHT rather than borrowing a
 * RelayNode's swarm DHT. That identity split lets a relayed client connect to
 * any HiveRelay peer, including one co-located with this companion, without
 * turning the request into a self-dial. The process has no Corestore, relay
 * seed, service registry, application config, or persistent state.
 */

import { EventEmitter } from 'events'
import { pathToFileURL } from 'url'
import DHT from 'hyperdht'
import b4a from 'b4a'
import minimist from 'minimist'
import { DHTRelayWS } from './index.js'

const DEFAULT_READY_TIMEOUT_MS = 30_000
const DEFAULT_STOP_TIMEOUT_MS = 10_000

export class DHTRelayWSCompanion extends EventEmitter {
  constructor (opts = {}) {
    super()
    this.host = opts.host || '127.0.0.1'
    this.port = positiveInteger(opts.port, 8766)
    this.maxConnections = positiveInteger(opts.maxConnections, 256)
    this.connectionsPerMinutePerIp = positiveInteger(opts.connectionsPerMinutePerIp, 10)
    this.maxConcurrentPerIp = positiveInteger(opts.maxConcurrentPerIp, 5)
    this.trustProxy = opts.trustProxy === true
    this.readyTimeoutMs = positiveInteger(opts.readyTimeoutMs, DEFAULT_READY_TIMEOUT_MS)
    this.stopTimeoutMs = positiveInteger(opts.stopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS)
    this._ownsDht = !opts.dht
    this.dht = opts.dht || new DHT(opts.dhtOptions)
    this._transportFactory = opts.transportFactory || ((transportOpts) => new DHTRelayWS(transportOpts))
    this.transport = null
    this.running = false
    this.startedAt = null
  }

  async start () {
    if (this.running) return this.getStatus()
    try {
      await withTimeout(this.dht.ready(), this.readyTimeoutMs, 'DHT_READY_TIMEOUT')
      this.transport = this._transportFactory({
        dht: this.dht,
        host: this.host,
        port: this.port,
        maxConnections: this.maxConnections,
        trustProxy: this.trustProxy,
        rateLimit: {
          connectionsPerMinutePerIp: this.connectionsPerMinutePerIp,
          maxConcurrentPerIp: this.maxConcurrentPerIp
        }
      })
      this.transport.on?.('relay-error', info => this.emit('relay-error', info))
      this.transport.on?.('rate-limited', info => this.emit('rate-limited', info))
      await withTimeout(this.transport.start(), this.readyTimeoutMs, 'DHT_RELAY_WS_LISTEN_TIMEOUT')
      this.running = true
      this.startedAt = Date.now()
      const status = this.getStatus()
      this.emit('started', status)
      return status
    } catch (error) {
      await this._stopPartial()
      throw error
    }
  }

  async stop () {
    if (!this.transport && !this._ownsDht) return
    this.running = false
    const transport = this.transport
    this.transport = null
    if (transport) {
      await withTimeout(Promise.resolve(transport.stop()), this.stopTimeoutMs, 'DHT_RELAY_WS_STOP_TIMEOUT')
    }
    if (this._ownsDht && this.dht) {
      await withTimeout(Promise.resolve(this.dht.destroy()), this.stopTimeoutMs, 'DHT_STOP_TIMEOUT')
    }
    this.emit('stopped')
  }

  getStatus () {
    const publicKey = this.dht?.defaultKeyPair?.publicKey || this.dht?.keyPair?.publicKey || null
    return {
      ok: this.running,
      role: 'dht-relay-ws-companion',
      experimental: true,
      identity: publicKey && publicKey.length === 32 ? b4a.toString(publicKey, 'hex') : null,
      host: this.host,
      port: this.port,
      uptimeMs: this.startedAt ? Math.max(0, Date.now() - this.startedAt) : 0,
      transport: this.transport?.getStats?.() || null
    }
  }

  async _stopPartial () {
    const transport = this.transport
    this.transport = null
    this.running = false
    if (transport) {
      try { await withTimeout(Promise.resolve(transport.stop()), this.stopTimeoutMs, 'DHT_RELAY_WS_STOP_TIMEOUT') } catch {}
    }
    if (this._ownsDht && this.dht) {
      try { await withTimeout(Promise.resolve(this.dht.destroy()), this.stopTimeoutMs, 'DHT_STOP_TIMEOUT') } catch {}
    }
  }
}

export function companionOptionsFrom (argv = process.argv.slice(2), env = process.env) {
  const args = minimist(argv)
  return {
    host: stringValue(args.host, env.HIVERELAY_DHT_RELAY_WS_HOST, '127.0.0.1'),
    port: positiveInteger(args.port || env.HIVERELAY_DHT_RELAY_WS_PORT, 8766),
    maxConnections: positiveInteger(args['max-connections'] || env.HIVERELAY_DHT_RELAY_WS_MAX_CONNECTIONS, 256),
    connectionsPerMinutePerIp: positiveInteger(args['connections-per-minute-per-ip'] || env.HIVERELAY_DHT_RELAY_WS_CONNECTIONS_PER_MINUTE_PER_IP, 10),
    maxConcurrentPerIp: positiveInteger(args['max-concurrent-per-ip'] || env.HIVERELAY_DHT_RELAY_WS_MAX_CONCURRENT_PER_IP, 5),
    trustProxy: booleanValue(args['trust-proxy'], env.HIVERELAY_DHT_RELAY_WS_TRUST_PROXY),
    readyTimeoutMs: positiveInteger(args['ready-timeout-ms'] || env.HIVERELAY_DHT_RELAY_WS_READY_TIMEOUT_MS, DEFAULT_READY_TIMEOUT_MS),
    stopTimeoutMs: positiveInteger(args['stop-timeout-ms'] || env.HIVERELAY_DHT_RELAY_WS_STOP_TIMEOUT_MS, DEFAULT_STOP_TIMEOUT_MS)
  }
}

async function main () {
  const companion = new DHTRelayWSCompanion(companionOptionsFrom())
  let stopping = false
  const stop = async (signal) => {
    if (stopping) return
    stopping = true
    writeEvent('stopping', { signal })
    try {
      await companion.stop()
      writeEvent('stopped', { signal })
    } catch (error) {
      writeEvent('stop-error', safeError(error))
      process.exitCode = 1
    }
  }
  process.once('SIGINT', () => { stop('SIGINT') })
  process.once('SIGTERM', () => { stop('SIGTERM') })
  companion.on('relay-error', info => writeEvent('relay-error', info))
  companion.on('rate-limited', info => writeEvent('rate-limited', info))

  try {
    const status = await companion.start()
    writeEvent('ready', status)
  } catch (error) {
    writeEvent('startup-error', safeError(error))
    process.exitCode = 1
  }
}

function positiveInteger (value, fallback) {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function booleanValue (...values) {
  for (const value of values) {
    if (value === true || value === '1' || value === 'true') return true
    if (value === false || value === '0' || value === 'false') return false
  }
  return false
}

function stringValue (...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function withTimeout (promise, timeoutMs, code) {
  let timer = null
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(code)
        error.code = code
        reject(error)
      }, timeoutMs)
      if (timer.unref) timer.unref()
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function safeError (error) {
  return {
    name: error?.name || 'Error',
    code: error?.code || null,
    message: String(error?.message || error || 'unknown').slice(0, 256)
  }
}

function writeEvent (event, payload) {
  process.stdout.write(JSON.stringify({ event, ...payload }) + '\n')
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : null
if (invokedPath === import.meta.url) main()
