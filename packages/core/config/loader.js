/**
 * Configuration Loader
 *
 * Priority (highest first):
 *   1. CLI flags (passed as overrides)
 *   2. ~/.hiverelay/config.json (user config file)
 *   3. config/default.js (built-in defaults)
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { createHmac } from 'crypto'
import defaults from './default.js'

const HIVERELAY_DIR = join(homedir(), '.hiverelay')
const CONFIG_PATH = join(HIVERELAY_DIR, 'config.json')
const STORAGE_DIR = join(HIVERELAY_DIR, 'storage')

export { HIVERELAY_DIR, CONFIG_PATH, STORAGE_DIR }

/**
 * Derive a stable management token from a host-provided seed (e.g. the
 * `$APP_SEED` env var that self-hosting platforms like Umbrel inject —
 * deterministic per app-id, so it survives reinstalls). Domain-separated
 * from the wizard's identity/encryption key (`hiverelay/wizard/v1`) so the
 * two derivations can never collide. Returns a 64-char hex string, or null
 * if the seed is missing/too short to be useful.
 */
export function deriveTokenFromSeed (seed) {
  if (!seed || typeof seed !== 'string' || seed.length < 32) return null
  return createHmac('sha256', 'hiverelay/ui-token/v1')
    .update(Buffer.from(seed, 'utf8'))
    .digest('hex')
}

/**
 * Apply the HIVERELAY_OUTBOXLOG_NAMESPACE env var to CLI overrides.
 *
 * The app-neutral outboxlog rejects records signed under an unregistered
 * namespace (`unknown namespace`, 400). An ENV-driven operator (fleet/bern box
 * with HIVERELAY_OUTBOXLOG=1) needs a way to register the namespace their app
 * signs under (e.g. Peerit signs 'peerit'); this maps the env value to
 * config.outboxlog.namespace, which OutboxLogApp.start() feeds to the engine's
 * namespace registry.
 *
 * Precedence — env is a DEFAULT, not a permanent override, mirroring
 * HIVERELAY_ACCEPT_MODE / HIVERELAY_MAX_STORAGE. Because loadConfig()'s deep
 * merge is `defaults < config.json < cliOverrides`, applying the env
 * unconditionally would clobber a persisted config.json outboxlog.namespace.
 * So the env is only applied when the operator has NOT persisted an explicit
 * outboxlog.namespace (hasPersistedNamespace === false) and has not already set
 * one on cliOverrides. Mutates and returns cliOverrides.
 *
 * @param {object} cliOverrides - the mutable CLI-override object
 * @param {string|undefined} rawEnvValue - process.env.HIVERELAY_OUTBOXLOG_NAMESPACE
 * @param {boolean} hasPersistedNamespace - true if config.json already has outboxlog.namespace
 */
export function applyOutboxlogNamespaceEnv (cliOverrides = {}, rawEnvValue, hasPersistedNamespace = false) {
  if (!rawEnvValue || hasPersistedNamespace) return cliOverrides
  const namespace = String(rawEnvValue).trim()
  if (!namespace) return cliOverrides
  if (!cliOverrides.outboxlog || typeof cliOverrides.outboxlog !== 'object') {
    cliOverrides.outboxlog = {}
  }
  if (typeof cliOverrides.outboxlog.namespace !== 'string') {
    cliOverrides.outboxlog.namespace = namespace
  }
  return cliOverrides
}

/**
 * Apply container-friendly service selection to CLI overrides.
 *
 * The Bare/Pear entrypoint has long supported HIVERELAY_POKER and the other
 * one-service flags. The Node/Docker entrypoint also accepts the more useful
 * comma-separated HIVERELAY_PLUGINS list. Keeping this translation here makes
 * the two launch paths converge on the same config.plugins contract instead
 * of teaching RelayNode about process.env.
 *
 * An explicitly configured environment is authoritative for that process,
 * just like --storage or --dht-relay-ws. With no selected services this is a
 * no-op, preserving Core-only as the default.
 */
export function applyServicesEnv (cliOverrides = {}, env = {}) {
  const selected = []
  const rawPlugins = typeof env.HIVERELAY_PLUGINS === 'string'
    ? env.HIVERELAY_PLUGINS.split(',')
    : []

  for (const raw of rawPlugins) {
    const name = String(raw).trim()
    if (name) selected.push(name)
  }

  const serviceFlags = {
    HIVERELAY_POKER: 'poker',
    HIVERELAY_OUTBOXLOG: 'outboxlog',
    HIVERELAY_NOTIFY: 'notify',
    HIVERELAY_STORAGE_PROOF: 'storage-proof',
    HIVERELAY_OPAQUE_CORE_AVAILABILITY: 'opaque-core-availability'
  }
  for (const [flag, name] of Object.entries(serviceFlags)) {
    const value = String(env[flag] || '').trim().toLowerCase()
    if (value === '1' || value === 'true') selected.push(name)
  }

  if (selected.length === 0) return cliOverrides

  const configured = Array.isArray(cliOverrides.plugins) ? cliOverrides.plugins : []
  cliOverrides.plugins = [...new Set([...configured, ...selected])]
  cliOverrides.enableServices = true
  return cliOverrides
}

/**
 * Pin the application wire version accepted by the poker invalid-share
 * arbitration verifier. This is deliberately operator configuration rather
 * than evidence input: a claimant must never choose which historical wire
 * protocol the relay adjudicates.
 */
export function applyPokerArbitrationEnv (cliOverrides = {}, env = {}) {
  const raw = env.HIVERELAY_POKER_INVALID_SHARE_GAME_PROTOCOL_VERSION
  if (raw == null || String(raw).trim() === '') return cliOverrides
  const normalized = String(raw).trim()
  if (!/^[1-9][0-9]*$/.test(normalized)) {
    throw new Error('Invalid HIVERELAY_POKER_INVALID_SHARE_GAME_PROTOCOL_VERSION: expected a positive safe integer')
  }
  const version = Number(normalized)
  if (!Number.isSafeInteger(version)) {
    throw new Error('Invalid HIVERELAY_POKER_INVALID_SHARE_GAME_PROTOCOL_VERSION: expected a positive safe integer')
  }
  if (!cliOverrides.arbitration || typeof cliOverrides.arbitration !== 'object') {
    cliOverrides.arbitration = {}
  }
  cliOverrides.arbitration.pokerInvalidShareGameProtocolVersion = version
  return cliOverrides
}

/**
 * Load config: defaults < config.json < CLI overrides
 */
export function loadConfig (cliOverrides = {}) {
  let fileConfig = {}

  if (existsSync(CONFIG_PATH)) {
    try {
      fileConfig = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    } catch {
      // Ignore malformed config file
    }
  }

  // Deep merge: defaults < file < CLI (preserves nested object keys)
  const config = deepMerge(deepMerge(defaults, fileConfig), cliOverrides)

  // Always resolve storage to absolute path
  if (config.storage === defaults.storage && fileConfig.storage == null && cliOverrides.storage == null) {
    config.storage = STORAGE_DIR
  }

  return config
}

/**
 * Write config to ~/.hiverelay/config.json
 */
export function saveConfig (config) {
  mkdirSync(HIVERELAY_DIR, { recursive: true })
  mkdirSync(STORAGE_DIR, { recursive: true })

  // Only persist non-default values
  const toSave = {}
  for (const [key, val] of Object.entries(config)) {
    if (JSON.stringify(val) !== JSON.stringify(defaults[key])) {
      toSave[key] = val
    }
  }

  writeFileSync(CONFIG_PATH, JSON.stringify(toSave, null, 2) + '\n')
  return CONFIG_PATH
}

/**
 * Ensure ~/.hiverelay directory structure exists
 */
export function ensureDirs () {
  mkdirSync(HIVERELAY_DIR, { recursive: true })
  mkdirSync(STORAGE_DIR, { recursive: true })
}

/**
 * Recursively merge source into target, preserving sibling keys in nested objects.
 */
function deepMerge (target, source) {
  const result = cloneConfigValue(target)
  for (const key of Object.keys(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (
      source[key] && typeof source[key] === 'object' && !Array.isArray(source[key]) &&
      result[key] && typeof result[key] === 'object' && !Array.isArray(result[key])
    ) {
      result[key] = deepMerge(result[key], source[key])
    } else {
      result[key] = cloneConfigValue(source[key])
    }
  }
  return result
}

function cloneConfigValue (value) {
  if (Array.isArray(value)) return value.map(cloneConfigValue)
  if (!value || typeof value !== 'object') return value

  const out = {}
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    out[key] = cloneConfigValue(value[key])
  }
  return out
}
