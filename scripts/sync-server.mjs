import { WebSocketServer } from 'ws'
import { Bonjour } from 'bonjour-service'
import { hostname } from 'node:os'
import http from 'node:http'
import https from 'node:https'
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { networkInterfaces, homedir } from 'node:os'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { generate } from 'selfsigned'
import QRCode from 'qrcode'
import { canonical, dominates } from '../src/sync/merge.ts'

const secret = () => randomBytes(24).toString('base64url')
const digest = (value) => createHash('sha256').update(value).digest('hex')
const validHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function check(ok, code = 400) {
  if (!ok) throw Object.assign(new Error('Invalid request'), { code })
}

export async function serve(dir, localPort = 47831, lanPort = 47832) {
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'sync.sqlite'))
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS clients(token TEXT PRIMARY KEY, id TEXT);
    CREATE TABLE IF NOT EXISTS log(seq INTEGER PRIMARY KEY, operation TEXT UNIQUE, body TEXT);
    CREATE TABLE IF NOT EXISTS records(k TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS files(hash TEXT PRIMARY KEY, size INTEGER, complete INTEGER);
    CREATE TABLE IF NOT EXISTS parts(hash TEXT, pos INTEGER, data BLOB, PRIMARY KEY(hash,pos));`)
  const sql = (query) => db.prepare(query)
  const get = (k) => sql('SELECT value FROM settings WHERE k=?').get(k)?.value
  if (!get('tls')) {
    const { cert, private: key } = await generate([{ name: 'commonName', value: 'Cardinal Notes' }], {
      keySize: 2048,
      algorithm: 'sha256',
      notAfterDate: new Date(Date.now() + 3650 * 86400000),
    })
    sql('INSERT INTO settings VALUES(?,?)').run('tls', JSON.stringify({ cert, key }))
  }
  const tls = JSON.parse(get('tls'))
  const pin = digest(new X509Certificate(tls.cert).raw)
  const localCode = secret()
  let desktop = localCode,
    invite,
    expires
  const head = () => sql('SELECT coalesce(max(seq),0) AS n FROM log').get().n
  const info = (hash) => sql('SELECT size,complete FROM files WHERE hash=?').get(hash)
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function publish({ cursor, changes, operation }, device) {
    check(typeof operation === 'string' && operation.length === 36)
    const body = canonical(changes)
    const previous = sql('SELECT seq,body FROM log WHERE operation=?').get(operation)
    if (previous) {
      check(previous.body === body, 409)
      return { cursor: previous.seq }
    }
    check(cursor === head(), 409)
    const rows = Object.entries(changes)
    check(rows.length)
    for (const [k, { data, v }] of rows) {
      check(/^(card|pdf|folder|edge):[a-f0-9-]{36}(:[a-f0-9-]{36})?$/i.test(k))
      const old = JSON.parse(sql('SELECT value FROM records WHERE k=?').get(k)?.value ?? 'null')
      for (const lock of locks.values()) {
        if (lock.until <= Date.now() || lock.device === device || k !== 'card:' + lock.card) continue
        const hash = (entry) => entry?.objects?.find(([id]) => id === lock.object)?.[1]
        check(data && hash(data) === hash(old?.data), 423)
      }
      const expected = { ...old?.v, [device]: (old?.v[device] ?? 0) + 1 }
      check(dominates(v, expected) && canonical(v) === canonical(expected), 409)
      if (data) {
        check(typeof data.name === 'string' && data.name.trim())
        if (k.startsWith('card:')) check(Array.isArray(data.objects) && typeof data.paper === 'string')
        if (k.startsWith('pdf:')) check(validHash(data.hash))
        for (const hash of data.hash ? [data.hash] : (data.objects ?? []).map((pair) => pair[1])) {
          check(validHash(hash) && info(hash)?.complete)
        }
      } else check(old?.data && data === null)
      sql('INSERT OR REPLACE INTO records VALUES(?,?)').run(k, canonical({ data, v }))
    }
    sql('INSERT INTO log(operation,body) VALUES(?,?)').run(operation, body)
    return { cursor: head() }
  }

  const sockets = new Map()
  // Leases are ephemeral and scoped to the authenticated socket. The durable
  // version checks above still apply after disconnects or concurrent offline edits.
  const locks = new Map()
  function announceLocks() {
    const active = [...locks.values()].map(({ card, object, device, platform }) => ({ card, object, device, platform }))
    broadcast({ event: 'locks', active }, () => true)
  }
  function expireLocks(socket) {
    let changed = false
    for (const [key, lease] of locks)
      if (lease.socket === socket || lease.until <= Date.now()) {
        locks.delete(key)
        changed = true
      }
    if (changed) announceLocks()
  }
  const expiry = setInterval(expireLocks, 1000)
  expiry.unref()
  const requests = new Map()
  function broadcast(message, filter) {
    for (const [socket, info] of sockets)
      if (socket.readyState === 1 && filter(info)) socket.send(JSON.stringify(message))
  }
  async function rpc(p, local, socket) {
    if (!local && p.action === 'probe') return { pin }
    if (!local && (p.action === 'request' || p.action === 'claim')) {
      for (const [k, r] of requests) if (r.until < Date.now()) requests.delete(k)
      if (p.action === 'request') {
        check(
          [...sockets.values()].some((s) => s.local),
          503,
        )
        check(requests.size < 12, 429)
        const ticket = secret(),
          id = randomUUID(),
          code = digest(ticket).slice(0, 6).toUpperCase()
        requests.set(ticket, { id, until: Date.now() + 60000 })
        broadcast({ event: 'request', id, code }, (s) => s.local)
        return { ticket, code }
      }
      const r = requests.get(p.ticket)
      check(r, 401)
      if (!r.approved) return {}
      requests.delete(p.ticket)
      const token = secret(),
        device = randomUUID()
      sql('INSERT INTO clients VALUES(?,?)').run(digest(token), device)
      return { token, device, pin }
    }
    if (p.action === 'pair') {
      check(
        typeof p.code === 'string' &&
          p.code.length > 20 &&
          (local ? p.code === desktop : p.code === invite && expires > Date.now()),
        401,
      )
      if (local) desktop = undefined
      else invite = undefined
      const token = secret(),
        device = randomUUID()
      sql('INSERT INTO clients VALUES(?,?)').run(digest(token), device)
      return { token, device, pin }
    }
    const client = sql('SELECT id FROM clients WHERE token=?').get(digest(p.token ?? ''))
    check(client, 401)
    const { hash, pos } = p
    switch (p.action) {
      case 'lease': {
        const { card, object, release } = p
        check(socket && sockets.get(socket)?.device === client.id, 401)
        check(typeof card === 'string' && /^[a-f0-9-]{36}$/i.test(card))
        check(typeof object === 'string' && object.length > 0 && object.length <= 256)
        const key = card + ':' + object
        expireLocks()
        const previous = locks.get(key)
        if (previous && previous.socket !== socket) return { granted: false }
        if (release) locks.delete(key)
        else {
          check(previous || locks.size < 256)
          locks.set(key, { card, object, device: client.id, platform: local ? 'Windows' : 'iPad',
            socket, until: Date.now() + 7000 })
        }
        if (!previous || release) announceLocks()
        return { granted: true }
      }
      case 'hello':
        return { device: client.id, cursor: head() }
      case 'approve': {
        check(local, 403)
        const entry = [...requests].find(([, r]) => r.id === p.id && r.until > Date.now())
        check(entry, 401)
        if (p.allow) entry[1].approved = true
        else requests.delete(entry[0])
        return {}
      }
      case 'invite': {
        check(local, 403)
        invite = secret()
        expires = Date.now() + 300000
        const ips = Object.values(networkInterfaces())
          .flat()
          .filter((i) => !i.internal && i.family === 'IPv4')
        return Promise.all(
          ips.map(async (i) => {
            const address = 'https://' + i.address + ':' + lan.address().port
            const text = JSON.stringify({ address, pin, code: invite })
            return { address, text, qr: await QRCode.toDataURL(text, { margin: 2, width: 256 }) }
          }),
        )
      }
      case 'revoke':
        check(local, 403)
        invite = undefined
        requests.clear()
        for (const [socket, info] of sockets) if (info.device !== client.id) socket.close()
        sql('DELETE FROM clients WHERE id<>?').run(client.id)
        return {}
      case 'receipt': {
        const row = sql('SELECT seq FROM log WHERE operation=?').get(p.operation)
        return { cursor: row?.seq ?? null }
      }
      case 'batchWrite':
        check(Array.isArray(p.items) && p.items.length <= 256)
        return transaction(() => {
          for (const [id, raw] of p.items) {
            const bytes = Buffer.from(raw, 'base64')
            check(bytes.length && bytes.length <= 65536 && digest(bytes) === id)
            if (info(id)?.complete) continue
            sql('DELETE FROM parts WHERE hash=?').run(id)
            sql('INSERT INTO parts VALUES(?,?,?)').run(id, 0, bytes)
            sql('INSERT OR REPLACE INTO files VALUES(?,?,1)').run(id, bytes.length)
          }
          return {}
        })
      case 'batchRead': {
        check(Array.isArray(p.hashes) && p.hashes.length <= 256)
        let total = 0
        const result = {}
        for (const id of p.hashes) {
          check(validHash(id))
          const file = info(id)
          check(file?.complete)
          if (file.size > 65536 || total + file.size > 1048576) continue
          total += file.size
          const bytes = sql('SELECT data FROM parts WHERE hash=? AND pos=0').get(id).data
          if (bytes.length === file.size) result[id] = Buffer.from(bytes).toString('base64')
        }
        return result
      }
      case 'pull': {
        check(Number.isSafeInteger(p.cursor) && p.cursor >= 0 && p.cursor <= head(), 409)
        const rows = {}
        if (!p.cursor) {
          for (const { k, value } of sql('SELECT * FROM records').iterate()) rows[k] = JSON.parse(value)
        } else {
          for (const { body } of sql('SELECT body FROM log WHERE seq>? ORDER BY seq').iterate(p.cursor))
            Object.assign(rows, JSON.parse(body))
        }
        return { cursor: head(), rows }
      }
      case 'publish': {
        const result = transaction(() => publish(p, client.id))
        broadcast({ event: 'changed', cursor: result.cursor }, (s) => s.device !== client.id)
        return result
      }
      case 'missing':
        check(Array.isArray(p.hashes) && p.hashes.every(validHash))
        return p.hashes.filter((h) => !info(h)?.complete).map((h) => [h, info(h)?.size ?? 0])
      case 'read': {
        check(validHash(hash) && info(hash)?.complete)
        const part = sql('SELECT data FROM parts WHERE hash=? AND pos=?').get(hash, pos)
        check(part)
        return { data: Buffer.from(part.data).toString('base64'), size: info(hash).size }
      }
      case 'write': {
        check(validHash(hash))
        const data = Buffer.from(p.data, 'base64')
        check(data.length && data.length <= 524288)
        return transaction(() => {
          const f = info(hash)
          check(!f?.complete && (f?.size ?? 0) === pos, 409)
          sql('INSERT INTO parts VALUES(?,?,?)').run(hash, pos, data)
          if (p.last) {
            const sha = createHash('sha256')
            for (const row of sql('SELECT data FROM parts WHERE hash=? ORDER BY pos').iterate(hash))
              sha.update(row.data)
            if (sha.digest('hex') !== hash) {
              sql('DELETE FROM parts WHERE hash=?').run(hash)
              sql('DELETE FROM files WHERE hash=?').run(hash)
              return { invalid: true }
            }
          }
          sql('INSERT OR REPLACE INTO files VALUES(?,?,?)').run(hash, pos + data.length, p.last ? 1 : 0)
          return {}
        })
      }
      default:
        check(false)
    }
  }
  const handle = (local) => async (req, res) => {
    try {
      const origin = req.headers.origin
      if (local) {
        check(req.headers.host === '127.0.0.1:' + loop.address().port, 403)
        if (origin) {
          check(/^http:\/\/(localhost|127\.0\.0\.1):(5173|4173)$/.test(origin), 403)
          res.setHeader('Access-Control-Allow-Origin', origin)
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
          res.setHeader('Access-Control-Allow-Methods', 'POST')
          if (req.method === 'OPTIONS') return res.end()
        }
      } else check(!origin, 403)
      check(req.method === 'POST' && req.url === '/v1' && req.headers['content-type'] === 'application/json')
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        check((size += chunk.length) <= 32 * 1024 * 1024, 413)
        chunks.push(chunk)
      }
      const result = await rpc(JSON.parse(Buffer.concat(chunks).toString()), local)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(result))
    } catch (error) {
      res.writeHead(typeof error.code === 'number' ? error.code : 400)
      res.end('{}')
    }
  }
  const loop = http.createServer(handle(true)),
    lan = https.createServer(tls, handle(false))
  const streams = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 })
  for (const server of [loop, lan])
    server.on('upgrade', (req, socket, head) => {
      const local = server === loop
      if (
        req.url !== '/live' ||
        (local ? !/^http:\/\/(localhost|127\.0\.0\.1):(5173|4173)$/.test(req.headers.origin) : !!req.headers.origin)
      )
        return socket.destroy()
      streams.handleUpgrade(req, socket, head, (ws) => {
        const timeout = setTimeout(() => ws.terminate(), 8000)
        ws.on('error', () => ws.terminate())
        ws.on('close', () => {
          clearTimeout(timeout)
          sockets.delete(ws)
          expireLocks(ws)
        })
        ws.on('message', async (bytes) => {
          let id
          try {
            const p = JSON.parse(bytes.toString())
            id = p.requestId
            if (!sockets.has(ws)) check(p.action === 'hello', 401)
            const data = await rpc(p, local, ws)
            if (p.action === 'hello') {
              clearTimeout(timeout)
              sockets.set(ws, { local, device: data.device })
            }
            ws.send(JSON.stringify({ id, status: 200, data }))
            if (p.action === 'hello' && locks.size) announceLocks()
          } catch (e) {
            ws.send(JSON.stringify({ id, status: typeof e.code === 'number' ? e.code : 400 }))
          }
        })
      })
    })
  const listen = (server, port, host) =>
    new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, resolve)
    })
  try {
    await listen(loop, localPort, '127.0.0.1')
    await listen(lan, lanPort, '0.0.0.0')
  } catch (e) {
    clearInterval(expiry)
    loop.close()
    db.close()
    throw e
  }
  let bonjour
  if (lanPort === 47832) {
    bonjour = new Bonjour({}, (e) => console.warn(e.message))
    const ad = bonjour.publish({
      name: hostname() + ' ' + pin.slice(0, 6),
      type: 'cardinalnotes',
      port: lanPort,
      txt: { pin },
    })
    ad.on('error', (e) => console.warn(e.message))
  }
  return {
    localCode,
    loop,
    lan,
    cert: tls.cert,
    close() {
      clearInterval(expiry)
      bonjour?.destroy()
      for (const ws of streams.clients) ws.terminate()
      loop.close()
      lan.close()
      db.close()
    },
  }
}
if (import.meta.main) {
  const dir = join(process.env.LOCALAPPDATA || homedir(), 'CardinalNotes', 'LAN')
  const service = await serve(dir)
  console.log('Cardinal Notes · Windows 一次性配对码', service.localCode)
  console.log('服务运行中，按 Ctrl+C 停止。数据目录', dir)
}
