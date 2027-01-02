import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { serve } from '../scripts/sync-server.mjs'
import https from 'node:https'
import WebSocket from 'ws'
import { once } from 'node:events'

test('pairing, TLS, interruption, replay, invalid blobs and stale writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'notes-sync-'))
  let server = await serve(dir, 0, 0)
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let token
  async function rpc(action, params = {}, status = 200) {
    const res = await fetch('http://127.0.0.1:' + server.loop.address().port + '/v1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, token, ...params }),
    })
    assert.equal(res.status, status, action)
    return res.json()
  }
  await rpc('pull', { cursor: 0 }, 401)
  const auth = await rpc('pair', { code: server.localCode })
  token = auth.token
  await rpc('pair', { code: server.localCode }, 401)
  const [invite] = await rpc('invite')
  const { pin, code } = JSON.parse(invite.text)
  const lan = (action, params, status) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port: server.lan.address().port,
          path: '/v1',
          method: 'POST',
          ca: server.cert,
          checkServerIdentity: (_, cert) => {
            if (cert.fingerprint256.replaceAll(':', '').toLowerCase() !== pin) return new Error('pin')
          },
          headers: { 'Content-Type': 'application/json' },
        },
        async (res) => {
          let raw = ''
          for await (const chunk of res) raw += chunk
          if (res.statusCode !== status) reject(new Error('HTTPS ' + res.statusCode))
          else resolve(JSON.parse(raw))
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify({ action, ...params }))
    })
  const desktop = new WebSocket('ws://127.0.0.1:' + server.loop.address().port + '/live', {
    origin: 'http://localhost:5173',
  })
  await once(desktop, 'open')
  desktop.send(JSON.stringify({ action: 'hello', token, requestId: '1' }))
  assert.equal(JSON.parse((await once(desktop, 'message'))[0]).status, 200)
  const prompt = once(desktop, 'message')
  const ticket = await lan('request', {}, 200)
  const request = JSON.parse((await prompt)[0])
  assert.equal(request.code, ticket.code)
  assert.deepEqual(await lan('claim', ticket, 200), {})
  await rpc('approve', { id: request.id, allow: true })
  const paired = await lan('claim', ticket, 200)
  assert.equal(paired.pin, pin)
  await lan('claim', ticket, 401)
  const secure = new WebSocket('wss://127.0.0.1:' + server.lan.address().port + '/live', {
    ca: server.cert,
    checkServerIdentity: (_, cert) =>
      cert.fingerprint256.replaceAll(':', '').toLowerCase() === pin ? undefined : new Error('pin'),
  })
  await once(secure, 'open')
  secure.send(JSON.stringify({ action: 'hello', token: paired.token, requestId: '2' }))
  assert.equal(JSON.parse((await once(secure, 'message'))[0]).data.device, paired.device)
  const card = randomUUID(), object = randomUUID()
  const lease = (socket, credential, release = false, target = object) =>
    new Promise((resolve) => {
      const requestId = randomUUID()
      const receive = (raw) => {
        const reply = JSON.parse(raw)
        if (reply.id !== requestId) return
        socket.off('message', receive)
        resolve(reply.data.granted)
      }
      socket.on('message', receive)
      socket.send(JSON.stringify({ action: 'lease', token: credential, requestId, card, object: target, release }))
    })
  assert.equal(await lease(desktop, token), true)
  assert.equal(await lease(desktop, token), true)
  assert.equal(await lease(secure, paired.token), false)
  assert.equal(await lease(secure, paired.token, true), false)
  assert.equal(await lease(secure, paired.token, false, randomUUID()), true)
  await lan('publish', { token: paired.token, operation: randomUUID(), cursor: 0,
    changes: { ['card:' + card]: { v: { [paired.device]: 1 }, data: null } } }, 423)
  assert.equal(await lease(desktop, token, true), true)
  assert.equal(await lease(secure, paired.token), true)
  // A socket can remain half-open when an iPad is suspended.
  await new Promise(resolve => setTimeout(resolve, 7100))
  assert.equal(await lease(desktop, token), true)
  assert.equal(await lease(desktop, token, true), true)
  assert.equal(await lease(secure, paired.token), true)
  const revoked = once(secure, 'close')
  const pad = await lan('pair', { code }, 200)
  await lan('pair', { code }, 401)
  await lan('pull', { token: pad.token, cursor: 0 }, 200)
  await rpc('revoke')
  await revoked
  assert.equal(await lease(desktop, token), true)
  desktop.close()
  await lan('pull', { token: pad.token, cursor: 0 }, 401)
  const hash = createHash('sha256').update('abcdef').digest('hex')
  const part = { hash, data: btoa('abc'), pos: 0 }
  assert.ok((await rpc('write', { ...part, last: true })).invalid)
  await rpc('write', part)
  server.close()
  server = await serve(dir, 0, 0)
  assert.deepEqual(await rpc('missing', { hashes: [hash] }), [[hash, 3]])
  await rpc('write', { pos: 3, hash, data: btoa('def'), last: true })
  const key = 'pdf:' + randomUUID()
  const msg = {
    cursor: 0,
    operation: randomUUID(),
    changes: { [key]: { v: { [auth.device]: 1 }, data: { name: 'notes', parent: null, hash } } },
  }
  assert.equal((await rpc('publish', msg)).cursor, 1)
  assert.equal((await rpc('publish', msg)).cursor, 1)
  await rpc('publish', { ...msg, operation: randomUUID() }, 409)
  assert.deepEqual((await rpc('pull', { cursor: 1 })).rows, {})
  assert.deepEqual((await rpc('pull', { cursor: 0 })).rows, msg.changes)
})
