import { Capacitor, registerPlugin } from '@capacitor/core'
import { connectLocks, receiveLocks } from './textLocks'
import type { Rows } from './merge'

export type Peer = { address: string; pin: string; device: string; token: string }
export type Checkpoint = { cursor: number; rows: Rows }
export const native = Capacitor.getPlatform() === 'ios'
export const loopback = 'http://127.0.0.1:47831'
export type Nearby = { name: string; address: string; pin: string }
export const bridge = registerPlugin<{
  discover(): Promise<{ devices: Nearby[] }>
  open(params: { address: string; pin: string; session: string }): Promise<void>
  send(params: { session: string; body: string }): Promise<void>
  close(params: { session: string }): Promise<void>
  addListener(
    event: 'packet',
    fn: (e: { session: string; body?: string }) => void,
  ): Promise<{ remove(): Promise<void> }>
  post(params: { address: string; pin: string; body: string }): Promise<{ status: number; text: string }>
}>('CardinalLAN')
export async function call<T>(peer: Peer, action: string, params: object = {}): Promise<T> {
  const body = JSON.stringify({ ...params, token: peer.token, action })
  let status: number, text: string
  if (
    channel?.token === peer.token &&
    channel.ready &&
    body.length < 2500000 &&
    action !== 'read' &&
    action !== 'write'
  ) {
    return channel.ask(body) as Promise<T>
  }
  if (native) {
    if (!/^https:\/\/([0-9]{1,3}\.){3}[0-9]{1,3}:47832$/.test(peer.address) || !/^[a-f0-9]{64}$/.test(peer.pin))
      throw new Error('配对地址或证书指纹无效。')
    ;({ status, text } = await bridge.post({ address: peer.address, pin: peer.pin, body }))
  } else {
    const response = await fetch(loopback + '/v1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    })
    status = response.status
    text = await response.text()
  }
  if (status === 423) throw new Error('另一台设备正在编辑文字，结束后自动重试。')
  if (status === 503) throw new Error('请先打开 Windows 上的 Cardinal Notes 并等待连接。')
  if (status === 401) throw new Error('配对码已失效或设备已解除，请重新配对。')
  if (status === 409) throw new Error('同步期间版本发生变化，稍后自动重试。')
  if (status !== 200) throw new Error('同步请求失败 (' + status + ')')
  return JSON.parse(text)
}

export async function pair(input: string): Promise<Peer> {
  const { address, pin, code } = native ? JSON.parse(input) : { address: loopback, pin: '', code: input.trim() }
  const auth = await call<Omit<Peer, 'address'>>({ address, pin, token: '', device: '' }, 'pair', { code })
  if (native && auth.pin !== pin) throw new Error('证书不匹配。')
  return { address, ...auth }
}

let database: Promise<IDBDatabase> | undefined
export async function store<T>(key: string, value?: T | null): Promise<T | undefined> {
  const db = await (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('cardinal-notes:lan', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('state')
    req.onerror = () => {
      database = undefined
      reject(req.error)
    }
    req.onsuccess = () => {
      req.result.onclose = () => {
        database = undefined
      }
      resolve(req.result)
    }
  }))
  return new Promise((resolve, reject) => {
    const tx = db.transaction('state', value === undefined ? 'readonly' : 'readwrite')
    const records = tx.objectStore('state')
    const req =
      value === undefined ? records.get(key) : value === null ? records.delete(key) : records.put(value, key)
    tx.oncomplete = () => resolve(value === undefined ? req.result : undefined)
    tx.onabort = () => reject(tx.error ?? new Error('无法保存同步进度。'))
  })
}

export async function sha(blob: Blob) {
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, '0')).join('')
}
async function encode(blob: Blob) {
  const part = new Uint8Array(await blob.arrayBuffer())
  let raw = ''
  for (let i = 0; i < part.length; i += 8192) raw += String.fromCharCode(...part.subarray(i, i + 8192))
  return btoa(raw)
}

export async function upload(peer: Peer, blobs: Map<string, Blob>) {
  if (!blobs.size) return
  // Small immutable deltas can go straight to the idempotent batch endpoint.
  if (channel?.ready && channel.token === peer.token && blobs.size <= 8 &&
      [...blobs.values()].every(blob => blob.size <= 65536)) {
    const items = await Promise.all([...blobs].map(async ([hash, blob]) => [hash, await encode(blob)]))
    await call(peer, 'batchWrite', { items })
    return
  }
  const missing = await call<[string, number][]>(peer, 'missing', { hashes: [...blobs.keys()] })
  const items: [string, string][] = []
  let size = 0
  async function flush() {
    if (items.length) await call(peer, 'batchWrite', { items })
    items.length = 0
    size = 0
  }
  for (const [hash, start] of missing) {
    const blob = blobs.get(hash)!
    if (!start && blob.size <= 65536) {
      items.push([hash, await encode(blob)])
      size += blob.size
      if (items.length >= 256 || size >= 1048576) await flush()
      continue
    }
    if (start >= blob.size || (await sha(blob)) !== hash) throw new Error('本地文件校验失败。')
    for (let pos = start; pos < blob.size; pos += 524288) {
      const part = blob.slice(pos, pos + 524288)
      const result = await call<{ invalid?: boolean }>(peer, 'write', {
        hash,
        pos,
        data: await encode(part),
        last: pos + part.size === blob.size,
      })
      if (result.invalid) throw new Error('上传内容校验失败。')
    }
  }
  await flush()
}

export async function prefetch(peer: Peer, files: Map<string, Blob>, ids: string[]) {
  const missing = [...new Set(ids.filter((id) => !files.has(id)))]
  for (let i = 0; i < missing.length; i += 256) {
    const hashes = missing.slice(i, i + 256)
    const batch = await call<Record<string, string>>(peer, 'batchRead', { hashes })
    for (const [hash, data] of Object.entries(batch)) {
      const blob = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))])
      if ((await sha(blob)) !== hash) throw new Error('画布对象校验失败。')
      files.set(hash, blob)
    }
  }
}

export async function download(peer: Peer, hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('资源指纹无效。')
  const key = 'partial:' + hash
  const parts: Blob[] = []
  let pos = 0
  while (true) {
    const partKey = key + ':' + parts.length
    const cached = await store<Blob>(partKey)
    if (cached) {
      parts.push(cached)
      pos += cached.size
      continue
    }
    const { size, data } = await call<{ size: number; data: string }>(peer, 'read', { hash, pos })
    if (!data || !Number.isSafeInteger(size)) throw new Error('文件分块无效。')
    const part = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))])
    parts.push(part)
    pos += part.size
    if (pos >= size) break
    await store(partKey, part)
  }
  const blob = new Blob(parts)
  const valid = (await sha(blob)) === hash
  await Promise.all(parts.slice(0, -1).map((_, i) => store(key + ':' + i, null)))
  if (!valid) throw new Error('下载内容校验失败。')
  return blob
}

type Channel = { token: string; ready: boolean; ask: (body: string) => Promise<unknown> }
let channel: Channel | undefined
export function listen(peer: Peer, notify: () => void, offline: () => void) {
  let stopped = false,
    retry = 0,
    stop = () => {}
  function connect() {
    if (stopped || document.hidden) return
    const session = crypto.randomUUID()
    const pending = new Map<
      string,
      { resolve: (value: unknown) => void; reject: (e: Error) => void; timer: number }
    >()
    let socket: WebSocket | undefined,
      ended = false,
      remove: (() => void) | undefined
    let releaseLocks: (() => void) | undefined
    const current: Channel = {
      token: peer.token,
      ready: false,
      ask(body) {
        const requestId = crypto.randomUUID()
        const packet = JSON.stringify({ ...JSON.parse(body), requestId })
        return new Promise((resolve, reject) => {
          const timer = window.setTimeout(fail, 8000)
          pending.set(requestId, { resolve, reject, timer })
          if (native) void bridge.send({ session, body: packet }).catch(fail)
          else socket!.send(packet)
        })
      },
    }
    function packet(raw: string) {
      if (ended) return
      const { id, event, status, data, code, active } = JSON.parse(raw)
      if (event === 'locks') return receiveLocks(active, peer.device)
      if (event === 'changed') return notify()
      if (event === 'request') {
        const allow = confirm('iPad 请求同步全部笔记。请核对两端验证码 ' + code + '，一致才允许。')
        void call(peer, 'approve', { id, allow }).catch(offline)
        return
      }
      const req = pending.get(id)
      if (!req) return
      clearTimeout(req.timer)
      pending.delete(id)
      if (status === 423) req.reject(new Error('另一台设备正在编辑文字，结束后自动重试。'))
      else if (status === 200) req.resolve(data)
      else
        req.reject(
          new Error(
            status === 409
              ? '同步版本变化，正在重试。'
              : status === 401
                ? '设备已撤销，请重新配对。'
                : '同步失败 ' + status,
          ),
        )
    }
    function close() {
      if (ended) return
      ended = true
      if (channel === current) channel = undefined
      releaseLocks?.()
      remove?.()
      socket?.close()
      if (native) void bridge.close({ session }).catch(() => {})
      for (const req of pending.values()) {
        clearTimeout(req.timer)
        req.reject(new Error('连接中断，正在重连。'))
      }
      pending.clear()
    }
    function fail() {
      if (ended) return
      close()
      offline()
      retry = window.setTimeout(connect, 1800)
    }
    stop = close
    async function hello() {
      await current.ask(JSON.stringify({ token: peer.token, action: 'hello' }))
      if (ended) return
      current.ready = true
      channel = current
      releaseLocks = connectLocks((target, release) => {
        void current.ask(JSON.stringify({ token: peer.token, action: 'lease', ...target, release }))
          .catch(() => { /* The versioned sync path also works with older servers. */ })
      })
      notify()
    }
    if (native) {
      void (async () => {
        const handle = await bridge.addListener('packet', (e) => {
          if (e.session === session) e.body ? packet(e.body) : fail()
        })
        if (ended) return handle.remove()
        remove = () => void handle.remove()
        await bridge.open({ session, address: peer.address, pin: peer.pin })
        if (!ended) await hello()
      })().catch(fail)
    } else {
      socket = new WebSocket(loopback.replace('http:', 'ws:') + '/live')
      socket.onmessage = (e) => packet(e.data)
      socket.onclose = fail
      socket.onopen = () => void hello().catch(fail)
    }
  }
  function resume() {
    stop()
    clearTimeout(retry)
    connect()
  }
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('online', resume)
  connect()
  return () => {
    stopped = true
    stop()
    clearTimeout(retry)
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('online', resume)
  }
}
