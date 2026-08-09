import test from 'brittle'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import {
  PokerApp,
  canonicalSignedLogControl,
  hashControlOptions
} from 'p2p-hiveservices/builtin/poker/index.js'

function keypair () {
  const pk = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const sk = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_keypair(pk, sk)
  return { sk, hex: b4a.toString(pk, 'hex') }
}

function signedControl ({ signer, action, tableKey, revision = 0, writers, writer, options = {} }) {
  const now = Date.now()
  const control = {
    domain: 'hiverelay.signed-log-control.v1',
    version: 1,
    action,
    tableKey,
    authority: signer.hex,
    revision,
    issuedAt: now,
    expiresAt: now + 60_000,
    ...(action === 'create' ? { writers, optionsHash: hashControlOptions(options) } : {}),
    ...(['request', 'grant', 'revoke'].includes(action) ? { writer } : {})
  }
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, canonicalSignedLogControl(control), signer.sk)
  control.signature = b4a.toString(sig, 'hex')
  return control
}

function relayClaim ({ tableKey, guest, writerCoreKey = 'c'.repeat(64), nickname = 'StageA Bob' }) {
  return {
    v: 4,
    tableKey,
    guestPubkey: guest.hex,
    writerCoreKey,
    nickname,
    claimProof: 'd'.repeat(64),
    sig: 'e'.repeat(128)
  }
}

function pubsubNode () {
  const published = []
  return {
    node: { router: { pubsub: { publish: (topic, data) => published.push({ topic, data }) } } },
    published
  }
}

test('signed redacted writer claim is fanned out and retained for host recovery', async t => {
  const host = keypair()
  const guest = keypair()
  const options = { purpose: 'p2poker-admission-v1' }
  const create = signedControl({
    signer: host,
    action: 'create',
    tableKey: host.hex,
    writers: [host.hex],
    options
  })
  const request = signedControl({
    signer: guest,
    action: 'request',
    tableKey: host.hex,
    writer: guest.hex
  })
  const claim = relayClaim({ tableKey: host.hex, guest })
  const { node, published } = pubsubNode()
  const app = new PokerApp()
  await app.start({ node })

  t.ok(app.createAuthorized({ tableKey: host.hex, writers: [host.hex], options, control: create }).ok)
  const accepted = app.requestWriterClaim({ tableKey: host.hex, control: request, claim })
  t.ok(accepted.ok, 'relay accepts a bounded public envelope')
  t.is(published[0].topic, 'poker/control-request/' + host.hex)
  t.is(published[0].data.type, 'writer-claim')
  t.absent(published[0].data.claim.claimSecret, 'invite secret is never relayed')

  const recovered = app.getWriterClaims({ tableKey: host.hex, control: create })
  t.ok(recovered.ok, 'table authority can recover a missed live event')
  t.is(recovered.claims.length, 1)
  t.alike(recovered.claims[0].claim, claim)
  await app.stop()
})

test('mailbox binds claim identity to request capability and clears after grant', async t => {
  const host = keypair()
  const guest = keypair()
  const stranger = keypair()
  const options = { purpose: 'p2poker-admission-v1' }
  const create = signedControl({ signer: host, action: 'create', tableKey: host.hex, writers: [host.hex], options })
  const request = signedControl({ signer: guest, action: 'request', tableKey: host.hex, writer: guest.hex })
  const app = new PokerApp()
  await app.start()
  t.ok(app.createAuthorized({ tableKey: host.hex, writers: [host.hex], options, control: create }).ok)

  const mismatch = app.requestWriterClaim({
    tableKey: host.hex,
    control: request,
    claim: relayClaim({ tableKey: host.hex, guest: stranger })
  })
  t.alike(mismatch, { ok: false, reason: 'claim-writer-mismatch' })
  t.ok(app.requestWriterClaim({ tableKey: host.hex, control: request, claim: relayClaim({ tableKey: host.hex, guest }) }).ok)

  const grant = signedControl({
    signer: host,
    action: 'grant',
    tableKey: host.hex,
    revision: 1,
    writer: guest.hex
  })
  t.ok(app.grantWriter({ tableKey: host.hex, control: grant }).ok)
  t.is(app.getWriterClaims({ tableKey: host.hex, control: create }).claims.length, 0, 'granted claim is consumed')
  await app.stop()
})

test('claim mailbox is bounded and authority-only', async t => {
  const host = keypair()
  const guest = keypair()
  const secondGuest = keypair()
  const options = { purpose: 'p2poker-admission-v1' }
  const create = signedControl({ signer: host, action: 'create', tableKey: host.hex, writers: [host.hex], options })
  const app = new PokerApp({ maxPendingWriterClaims: 1 })
  await app.start()
  t.ok(app.createAuthorized({ tableKey: host.hex, writers: [host.hex], options, control: create }).ok)

  for (const guestKey of [guest, secondGuest]) {
    const request = signedControl({ signer: guestKey, action: 'request', tableKey: host.hex, writer: guestKey.hex })
    const result = app.requestWriterClaim({ tableKey: host.hex, control: request, claim: relayClaim({ tableKey: host.hex, guest: guestKey }) })
    if (guestKey === guest) t.ok(result.ok)
    else t.alike(result, { ok: false, reason: 'claim-mailbox-full' })
  }

  const guestRead = signedControl({ signer: guest, action: 'request', tableKey: host.hex, writer: guest.hex })
  t.is(app.getWriterClaims({ tableKey: host.hex, control: guestRead }).reason, 'wrong-control-action')
  await app.stop()
})
