import test from 'brittle'
import { applyPokerArbitrationEnv, applyServicesEnv } from '../../packages/core/config/loader.js'

test('applyServicesEnv: comma list and service flags enable a deduplicated plugin set', (t) => {
  const cliOverrides = { plugins: ['storage-proof'] }
  applyServicesEnv(cliOverrides, {
    HIVERELAY_PLUGINS: ' poker, storage-proof, outboxlog, opaque-core-availability ',
    HIVERELAY_POKER: '1',
    HIVERELAY_NOTIFY: 'true'
  })

  t.is(cliOverrides.enableServices, true)
  t.alike(cliOverrides.plugins, [
    'storage-proof',
    'poker',
    'outboxlog',
    'opaque-core-availability',
    'notify'
  ])
})

test('applyServicesEnv: no selected service is a no-op', (t) => {
  const cliOverrides = {}
  applyServicesEnv(cliOverrides, {
    HIVERELAY_PLUGINS: ' , ',
    HIVERELAY_POKER: '0'
  })

  t.alike(cliOverrides, {})
})

test('applyPokerArbitrationEnv: operator pins the game-entry protocol version', (t) => {
  const cliOverrides = {}
  applyPokerArbitrationEnv(cliOverrides, {
    HIVERELAY_POKER_INVALID_SHARE_GAME_PROTOCOL_VERSION: ' 4 '
  })
  t.alike(cliOverrides, {
    arbitration: { pokerInvalidShareGameProtocolVersion: 4 }
  })
})

test('applyPokerArbitrationEnv: absent is a no-op and malformed values fail closed', (t) => {
  const cliOverrides = {}
  applyPokerArbitrationEnv(cliOverrides, {})
  t.alike(cliOverrides, {})
  for (const value of ['0', '-1', '1.5', 'v4', '9007199254740992']) {
    t.exception(() => applyPokerArbitrationEnv({}, {
      HIVERELAY_POKER_INVALID_SHARE_GAME_PROTOCOL_VERSION: value
    }), /expected a positive safe integer/)
  }
})
