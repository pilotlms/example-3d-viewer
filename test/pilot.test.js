// What the app must refuse from anyone but Pilot.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'

process.env.PILOT_SIGNING_SECRET = 'pss_test_secret'
process.env.PILOT_CLIENT_ID = 'papp_test'
const { verifySignature, verifyPageToken } = await import('../src/pilot.js')

const sign = (body, t = Math.floor(Date.now() / 1000), secret = 'pss_test_secret') =>
    `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function jwt(claims, { alg = 'HS256', secret = 'pss_test_secret' } = {}) {
    const head = b64({ alg, typ: 'JWT' })
    const body = b64(claims)
    const sig = alg === 'none' ? '' : crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')
    return `${head}.${body}.${sig}`
}
const now = () => Math.floor(Date.now() / 1000)
const good = () => ({ iss: 'pilotlms', aud: 'papp_test', iat: now(), exp: now() + 300, installation_id: 'i1', organization_id: 'o1', portal: 'https://lab.pilotlms.com', record: { type: 'case', id: 'c1' } })

test('a request Pilot signed is accepted', () => assert.equal(verifySignature(sign('{"a":1}'), '{"a":1}'), true))
test('a changed body is refused', () => assert.equal(verifySignature(sign('{"a":1}'), '{"a":2}'), false))
test('another secret is refused', () => assert.equal(verifySignature(sign('{}', undefined, 'other'), '{}'), false))
test('an old request (replay) is refused', () => assert.equal(verifySignature(sign('{}', now() - 3600), '{}'), false))
test('no or malformed signature is refused', () => {
    assert.equal(verifySignature(undefined, '{}'), false)
    assert.equal(verifySignature('t=1,v1=zz', '{}'), false)
    assert.equal(verifySignature('v1=' + 'a'.repeat(64), '{}'), false)
})
test('a page token from Pilot is accepted', () => assert.equal(verifyPageToken(jwt(good())).installation_id, 'i1'))
test('alg none is refused', () => assert.equal(verifyPageToken(jwt(good(), { alg: 'none' })), null))
test('a token signed with another secret is refused', () => assert.equal(verifyPageToken(jwt(good(), { secret: 'x' })), null))
test("another app's token is refused", () => assert.equal(verifyPageToken(jwt({ ...good(), aud: 'papp_other' })), null))
test('an expired token is refused', () => assert.equal(verifyPageToken(jwt({ ...good(), exp: now() - 120 })), null))
test('a token not from Pilot is refused', () => assert.equal(verifyPageToken(jwt({ ...good(), iss: 'someone' })), null))
test('a changed token is refused', () => {
    const [h, , s] = jwt(good()).split('.')
    assert.equal(verifyPageToken(`${h}.${b64({ ...good(), installation_id: 'i2' })}.${s}`), null)
})
test('garbage is refused', () => {
    for (const t of [undefined, '', 'a.b', 'a.b.c', '...', 123]) assert.equal(verifyPageToken(t), null)
})
