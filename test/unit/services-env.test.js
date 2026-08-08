import test from 'brittle'
import { applyServicesEnv } from '../../packages/core/config/loader.js'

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
