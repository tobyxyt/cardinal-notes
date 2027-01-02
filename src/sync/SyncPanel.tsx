import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { verifySavedCanvas, waitForCanvasSaves, type LiveCanvas } from '../cards/canvasPersistence'
import { WORKSPACE_LOCK } from '../dataset'
import type { Choice, Conflict, Entry } from './merge'
import { bridge, listen, call, native, pair, type Peer, type Nearby } from './transport'
import { pendingReleases } from './textLocks'
import './sync.css'

const key = 'cardinal-notes:peer'
type Invite = { address: string; text: string; qr: string }
type Props = {
  disabled: boolean
  capture: () => LiveCanvas[] | undefined
  setBusy: (v: boolean) => void
  setPaused: (v: boolean) => void
}
function readPeer(): Peer | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}
function summary(item: Entry | null) {
  return item
    ? item.name +
        (item.objects ? ' · ' + item.objects.length + ' 个对象' : '') +
        (item.parent ? ' · 目录 ' + item.parent.slice(0, 8) : ' · 根目录')
    : '已删除'
}
async function scan(file: File) {
  const { default: decode } = await import('jsqr')
  const image = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 1800 / Math.max(image.width, image.height))
  canvas.width = image.width * scale
  canvas.height = image.height * scale
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  image.close()
  const code = decode(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)
  if (!code) throw new Error('未识别二维码，请重新拍摄。')
  return code.data
}

export default function SyncPanel(props: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [peer, setPeer] = useState(readPeer)
  const [nearby, setNearby] = useState<Nearby[]>([])
  const [input, setInput] = useState('')
  const [invites, setInvites] = useState<Invite[]>([])
  const [index, setIndex] = useState(0)
  const [message, setMessage] = useState('')
  const [dirty, setDirty] = useState(false)
  const [working, setWorking] = useState(false)
  const [conflicts, setConflicts] = useState<Conflict[]>([])
  const [choices, setChoices] = useState(new Map<string, Choice>())
  const queued = useRef(false)
  const running = useRef(false)
  const latest = useRef(props)
  latest.current = props
  const writes = useRef(0)
  const lastInput = useRef(0)
  const pointers = useRef(new Set<number>())

  async function run(task: () => Promise<void>) {
    if (running.current || latest.current.disabled) return
    running.current = true
    setWorking(true)
    setMessage('')
    try {
      await task()
    } catch (e) {
      if (e instanceof Error && /重试|等待本机/.test(e.message))
        window.setTimeout(() => schedule.current(false), 300)
      setMessage(
        e instanceof Error && e.name !== 'TypeError' ? e.message : '连接失败，请检查 Windows 服务和局域网。',
      )
    } finally {
      running.current = false
      if (queued.current) {
        queued.current = false
        window.setTimeout(() => schedule.current(false), 8)
      }
      setWorking(false)
    }
  }
  function connect(code: Promise<string>) {
    void run(async () => {
      const next = await pair(await code)
      localStorage.setItem(key, JSON.stringify(next))
      setPeer(next)
      setInput('')
      setMessage('配对成功，准备合并两端的笔记。')
      dialog.current?.close()
    })
  }
  const booted = useRef(false)
  useEffect(() => {
    if (booted.current || native || !location.hash.startsWith('#lan=')) return
    booted.current = true
    const code = location.hash.slice(5)
    history.replaceState(null, '', location.pathname + location.search)
    if (!peer) connect(Promise.resolve(code))
  }, [])
  async function discover() {
    if (!native) return
    const { devices } = await bridge.discover()
    const candidates = devices.filter((d) => !peer || peer.pin === d.pin)
    const seen = new Set<string>()
    setNearby([])
    await Promise.all(
      candidates.map(async (d) => {
        try {
          const result = await call<{ pin: string }>({ ...d, token: '', device: '' }, 'probe')
          if (result.pin !== d.pin || seen.has(d.pin)) return
          seen.add(d.pin)
          if (!peer) setNearby((list) => [...list, d])
          else if (peer.address !== d.address && readPeer()?.token === peer.token) {
            const next = { ...peer, address: d.address }
            localStorage.setItem(key, JSON.stringify(next))
            setPeer(next)
          }
        } catch {
          /* An advertised adapter may be on a different network. */
        }
      }),
    )
  }
  function request(device: Nearby) {
    void run(async () => {
      const target = { ...device, token: '', device: '' }
      const { ticket, code } = await call<{ ticket: string; code: string }>(target, 'request')
      setMessage('请在 Windows 上核对 ' + code + ' 并允许连接。')
      for (let i = 0; i < 60; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        const auth = await call<Peer>(target, 'claim', { ticket })
        if (!auth.token) continue
        if (auth.pin !== device.pin || !confirm('确认 Windows 上显示的验证码也是 ' + code + '，并同步双方的笔记？'))
          return
        const next = { ...auth, address: device.address }
        localStorage.setItem(key, JSON.stringify(next))
        setPeer(next)
        dialog.current?.close()
        return
      }
      throw new Error('连接请求已过期。')
    })
  }
  function idle(canvas = false) {
    // The native text field owns its caret. Only unrelated canvas changes may
    // enter while it is focused. Workspace replacement still requires full idle.
    if (canvas && document.activeElement?.classList.contains('card-text-input'))
      return !document.hidden && !pointers.current.size
    return (
      !document.hidden &&
      !pointers.current.size &&
      Date.now() - lastInput.current > 35 &&
      !document.querySelector(
        'input:focus,textarea:focus,[contenteditable]:focus,dialog[open]:not(.lan-dialog),:popover-open',
      )
    )
  }
  function start(manual: boolean) {
    if (!peer || (!manual && document.hidden)) return
    if (running.current || latest.current.disabled) {
      queued.current = true
      return
    }
    void run(async () => {
      await navigator.locks.request('cardinal-notes:sync', { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error('另一标签页正在同步。')
        const { sync } = await import('./workspace')
        const release = pendingReleases()
        const version = writes.current
        const result = await sync(
          peer,
          manual ? choices : new Map(),
          async (task) => {
            const { disabled, capture, setBusy, setPaused } = latest.current
            if (disabled || (!manual && !idle())) throw new Error('等待空闲后应用更新。')
            flushSync(() => setBusy(true))
            let done = false
            try {
              const live = capture()
              if (!live) throw new Error('等待画布就绪。')
              await Promise.all(live.map(verifySavedCanvas))
              flushSync(() => setPaused(true))
              await waitForCanvasSaves()
              await navigator.locks.request(WORKSPACE_LOCK, { ifAvailable: true }, async (lease) => {
                if (!lease) throw new Error('请关闭其他标签页后同步。')
                await task()
                done = true
              })
            } finally {
              if (!done) {
                setPaused(false)
                setBusy(false)
              }
            }
          },
          manual,
          (canvas) => manual || idle(canvas),
        )
        setConflicts(result)
        if (!result.length) {
          release()
          if (version === writes.current) setDirty(false)
          setChoices(new Map())
          setMessage('已同步 · ' + new Date().toLocaleTimeString())
        }
      })
    })
  }
  const schedule = useRef(start)
  schedule.current = start
  useEffect(() => {
    function changed(e: StorageEvent) {
      if (e.key === key || e.key === null) {
        setPeer(readPeer())
        setConflicts([])
        setChoices(new Map())
        setInvites([])
        setMessage('')
      }
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [])
  useEffect(() => {
    if (!peer) return
    let timer = 0
    function soon(event?: Event) {
      if (event?.type === 'notes-changed') {
        writes.current++
        setDirty(true)
      }
      if (event?.type === 'visibilitychange') pointers.current.clear()
      if (!timer)
        timer = window.setTimeout(() => {
          timer = 0
          schedule.current(false)
        }, 4)
    }
    function activity(e: Event) {
      lastInput.current = Date.now()
      if (e.type === 'pointerup' || e.type === 'pointercancel') lastInput.current = 0
      if (e instanceof PointerEvent) {
        if (e.type === 'pointerdown') pointers.current.add(e.pointerId)
        else pointers.current.delete(e.pointerId)
      }
    }
    const events = ['pointerdown', 'pointerup', 'pointercancel', 'keydown', 'wheel', 'input', 'scroll']
    const wake = ['online', 'focus', 'notes-changed', 'text-edit-ended', 'visibilitychange']
    events.forEach((e) => window.addEventListener(e, activity, true))
    wake.forEach((e) => window.addEventListener(e, soon, true))
    let discovery = 0
    const disconnect = listen(peer, soon, () => {
      setMessage('正在重连…')
      if (native && Date.now() - discovery > 8000) {
        discovery = Date.now()
        void discover().catch(() => {})
      }
    })
    const interval = window.setInterval(() => schedule.current(false), 5000)
    soon()
    return () => {
      events.forEach((e) => window.removeEventListener(e, activity, true))
      wake.forEach((e) => window.removeEventListener(e, soon, true))
      window.clearTimeout(timer)
      disconnect()
      window.clearInterval(interval)
    }
  }, [peer])

  const invite = invites[index]
  return (
    <>
      <button
        className="tool-button lan-trigger"
        title={message || '局域网同步'}
        aria-label="局域网同步"
        disabled={props.disabled}
        onClick={() => {
          dialog.current?.showModal()
          if (!peer) void discover().catch(() => setMessage('搜索失败，可使用二维码。'))
        }}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 10a8 8 0 0 1 14-3l2 3m0-6v6h-6M20 14a8 8 0 0 1-14 3l-2-3m0 6v-6h6" />
        </svg>
        {peer && (
          <i
            data-state={
              conflicts.length
                ? 'conflict'
                : working
                  ? 'busy'
                  : dirty
                    ? 'pending'
                    : message.startsWith('已同步')
                      ? 'ok'
                      : message
                        ? 'error'
                        : 'offline'
            }
          />
        )}
      </button>
      <dialog
        ref={dialog}
        className="lan-dialog"
        onClose={() => {
          setInvites([])
          setInput('')
        }}
      >
        <header>
          <strong>局域网同步</strong>
          <button onClick={() => dialog.current?.close()}>关闭</button>
        </header>
        <p role="status">
          {message || (working ? '同步处理中…' : '') || (peer ? '已配对' : '两台设备需连接同一局域网。')}
        </p>
        {!peer ? (
          <>
            {native && (
              <section>
                附近的 Windows{' '}
                <button disabled={working} onClick={() => void run(discover)}>
                  重新搜索
                </button>
                {nearby.map((d) => (
                  <div key={d.address}>
                    <button disabled={working} onClick={() => request(d)}>
                      连接 {d.name} · {new URL(d.address).hostname}
                    </button>
                  </div>
                ))}
              </section>
            )}
            <p>
              {native
                ? '拍摄 Windows 生成的二维码，或粘贴完整配对信息。'
                : '双击 Start Cardinal Notes.bat 可自动连接。也可以输入 npm run sync 显示的一次性配对码。'}
            </p>
            {native && (
              <label>
                拍摄二维码
                <input
                  type="file"
                  capture="environment"
                  accept="image/*"
                  disabled={working}
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) connect(scan(file))
                    e.target.value = ''
                  }}
                />
              </label>
            )}
            <input
              aria-label="配对码"
              autoComplete="off"
              placeholder={native ? '完整配对信息' : 'Windows 配对码'}
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
            <button
              className="primary"
              disabled={!input || working}
              onClick={() => connect(Promise.resolve(input))}
            >
              配对并同步
            </button>
          </>
        ) : (
          <>
            {dirty && <p>有本地更改待同步</p>}
            <p>
              {native ? peer.address : 'Windows · 本机服务'} · 抬笔自动同步。首次合并或解决冲突时会重新打开工作区。
            </p>
            {native && (
              <button
                disabled={working}
                onClick={() => {
                  const ip = prompt(
                    '输入 Windows 当前的 IPv4 地址。仍将核对配对时的证书。',
                    new URL(peer.address).hostname,
                  )
                  if (!ip) return
                  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip) || ip.split('.').some((s) => Number(s) > 255)) {
                    setMessage('IPv4 地址无效。')
                    return
                  }
                  const next = { ...peer, address: 'https://' + ip + ':47832' }
                  localStorage.setItem(key, JSON.stringify(next))
                  setPeer(next)
                  setMessage('地址已更新。')
                }}
              >
                更改 Windows 地址
              </button>
            )}
            {!!conflicts.length && <h4>有 {conflicts.length} 项冲突，双方版本均已保留</h4>}
            {conflicts.map((c) => (
              <section key={c.key}>
                <div>
                  {c.key.split(':')[0]} · {c.key.slice(-8)}
                </div>
                <div>本机　{summary(c.local)}</div>
                <div>对端　{summary(c.remote)}</div>
                <select
                  aria-label="处理冲突"
                  value={choices.get(c.signature) ?? ''}
                  onChange={(e) => {
                    const next = new Map(choices)
                    if (e.target.value) next.set(c.signature, e.target.value as Choice)
                    else next.delete(c.signature)
                    setChoices(next)
                  }}
                >
                  <option value="">选择要保留的内容</option>
                  <option value="local">保留本机版本</option>
                  <option value="remote">保留对端版本</option>
                  {c.local && c.remote && <option value="both">两者都保留（复制对端资源）</option>}
                </select>
              </section>
            ))}
            <button
              className="primary"
              disabled={working}
              onClick={() => {
                if (
                  !conflicts.some((c) => choices.has(c.signature)) ||
                  confirm('按选择处理冲突？未保留的版本将从当前笔记库移除。')
                )
                  start(true)
              }}
            >
              {conflicts.length ? '应用选择并同步' : '立即同步'}
            </button>
            {!native && (
              <>
                <button
                  disabled={working}
                  onClick={() =>
                    void run(async () => {
                      setIndex(0)
                      setInvites(await call<Invite[]>(peer, 'invite'))
                      setMessage('选择同一网络的地址，配对码 5 分钟内有效。')
                    })
                  }
                >
                  配对 iPad
                </button>
                {invite && (
                  <section>
                    <select
                      aria-label="局域网地址"
                      value={index}
                      onChange={(e) => setIndex(Number(e.target.value))}
                    >
                      {invites.map((v, i) => (
                        <option value={i} key={v.address}>
                          {v.address}
                        </option>
                      ))}
                    </select>
                    <img src={invite.qr} alt="iPad 配对二维码" />
                    <details>
                      <summary>手动配对信息</summary>
                      <textarea readOnly value={invite.text} />
                    </details>
                  </section>
                )}
                <button
                  disabled={working}
                  onClick={() =>
                    void run(async () => {
                      if (!confirm('撤销其他设备的连接权限？')) return
                      await call(peer, 'revoke')
                      setInvites([])
                      setMessage('已撤销其他设备。')
                    })
                  }
                >
                  撤销其他设备
                </button>
              </>
            )}
            <button
              disabled={working}
              onClick={() => {
                if (!confirm('停止本机同步并清除本机配对凭证？本地笔记将保留。')) return
                localStorage.removeItem(key)
                setPeer(null)
                setConflicts([])
                setChoices(new Map())
                setMessage('')
                setInvites([])
              }}
            >
              断开本机
            </button>
          </>
        )}
      </dialog>
    </>
  )
}
