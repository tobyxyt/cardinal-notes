// The last acknowledged snapshot is the common ancestor. Missing rows have
// never been seen, whereas a row with null data is a durable deletion.
export type Entry = {
  name: string
  parent: string | null
  hash?: string
  paper?: string
  objects?: [string, string][]
}
export type Clock = Record<string, number>
export type Row = { v: Clock; data: Entry | null }
export type Rows = Record<string, Row>
export type Catalog = Record<string, Entry>
export type Choice = 'local' | 'remote' | 'both'
export type Conflict = { key: string; local: Entry | null; remote: Entry | null; signature: string }

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((k) => [k, item[k]]),
        )
      : item,
  )
}
export const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b)
export function dominates(a: Clock, b: Clock) {
  return Object.entries(b).every(([device, n]) => (a[device] ?? 0) >= n)
}

function combine(base: Entry, a: Entry, b: Entry): Entry | undefined {
  let failed = false
  function pick<T>(before: T, left: T, right: T): T {
    if (equal(left, right) || equal(before, right)) return left
    if (!equal(before, left)) failed = true
    return right
  }
  const result: Entry = { name: pick(base.name, a.name, b.name), parent: pick(base.parent, a.parent, b.parent) }
  if (base.hash) result.hash = pick(base.hash, a.hash, b.hash)
  if (base.objects && a.objects && b.objects) {
    result.paper = pick(base.paper, a.paper, b.paper)
    const old = new Map(base.objects),
      left = new Map(a.objects),
      right = new Map(b.objects)
    const merged = new Map<string, string>()
    for (const id of new Set([...old.keys(), ...left.keys(), ...right.keys()])) {
      const hash = pick(old.get(id), left.get(id), right.get(id))
      if (hash) merged.set(id, hash)
    }
    const ids = (map: Map<string, string>) => [...map.keys()].filter((id) => merged.has(id))
    const original = ids(old),
      l = ids(left),
      r = ids(right)
    // Only append independent additions. Ambiguous z-order requires a decision.
    const append = (order: string[]) => equal(original, order.slice(0, original.length))
    const order = append(l) && append(r) ? [...new Set([...r, ...l])] : pick(original, l, r)
    if (order.length !== merged.size) failed = true
    result.objects = order.map((id) => [id, merged.get(id)!])
  }
  return failed ? undefined : result
}

export function reconcile(
  base: Rows,
  local: Catalog,
  remote: Rows,
  device: string,
  choices = new Map<string, Choice>(),
  deletions?: Set<string>,
) {
  const changes: Rows = {}
  const conflicts: Conflict[] = []
  const output: Catalog = {}
  for (const key of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
    const before = base[key],
      head = remote[key]
    if (before && (!head || !dominates(head.v, before.v))) throw new Error('同步历史已回退，已停止写入。')
    const a = local[key] ?? null,
      b = head?.data ?? null
    let next: Entry | null | undefined
    if (equal(a, before?.data ?? null) || equal(a, b)) next = b
    else if (!head || (equal(before, head) && (a || !deletions || deletions.has(key) || key.startsWith('edge:'))))
      next = a
    else {
      if (before?.data && a && b) next = combine(before.data, a, b)
      if (next === undefined) {
        const signature = canonical([key, a, head])
        const choice = choices.get(signature)
        if (!choice) {
          conflicts.push({ key, local: a, remote: b, signature })
          continue
        }
        next = choice === 'remote' ? b : a
        if (choice === 'both' && a && b) {
          const copy = key.split(':')[0] + ':' + crypto.randomUUID()
          output[copy] = { ...b, name: b.name + ' (副本)' }
          changes[copy] = { data: output[copy], v: { [device]: 1 } }
        }
      }
    }
    if (next) output[key] = next
    if (!equal(next, b)) {
      const v = { ...head?.v }
      v[device] = (v[device] ?? 0) + 1
      changes[key] = { data: next, v }
    }
  }
  return { changes, conflicts, output }
}
