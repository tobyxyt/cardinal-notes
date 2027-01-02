export type TextLock = { card: string; object: string; platform: string; device: string }
type Target = Pick<TextLock, 'card' | 'object'>
let remote: TextLock[] = []
const local = new Set<Target>()
// Release only after a sync started after blur has committed the final text.
// A failed or offline sync must never keep another device locked indefinitely.
const finishing = new Set<Target>()
function release(target: Target) {
  if (!finishing.delete(target)) return
  if (![...local].some(t => t.card === target.card && t.object === target.object))
    send?.(target, true)
}
export function pendingReleases() {
  const targets = [...finishing]
  return () => targets.forEach(release)
}
const observers = new Set<() => void>()
let send: ((target: Target, release: boolean) => void) | undefined

export function watchLocks(update: () => void) {
  observers.add(update)
  update()
  return () => { observers.delete(update) }
}

export function receiveLocks(active: TextLock[], device: string) {
  remote = active.filter(l => l.device !== device)
  for (const update of observers) update()
}

export const locksFor = (card: string) => remote.filter(l => l.card === card)
export const editingCard = (card: string) => [...local].some(l => l.card === card)

export function claimText(card: string, object: string) {
  const target = { card, object }
  local.add(target)
  send?.(target, false)
  return () => {
    local.delete(target)
    if (send) {
      finishing.add(target)
      window.setTimeout(() => release(target), 2000)
    }
    window.dispatchEvent(new Event('text-edit-ended'))
  }
}

export function connectLocks(transmit: NonNullable<typeof send>) {
  send = transmit
  function renew() {
    for (const target of local) transmit(target, false)
  }
  renew()
  const timer = window.setInterval(renew, 2000)
  return () => {
    clearInterval(timer)
    if (send === transmit) {
      finishing.clear()
      send = undefined
      receiveLocks([], '')
    }
  }
}
