import { chromium, expect } from '@playwright/test'
import { createServer } from 'vite'

const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
await server.listen()
let browser
try {
  browser = await chromium.launch({ channel: process.argv.includes('--chromium') ? undefined : 'chrome' })
  const page = await browser.newPage({ viewport: { width: 900, height: 960 } })
  await page.goto(server.resolvedUrls.local[0] + 'src/editor/ink/engine.ts')
  const comparison = await page.evaluate(async () => {
    const { cardinalInk, paintPencil } = await import('/src/editor/ink/adapter.ts')
    const samples = Array.from({length: 150}, (_, i) => ({
      x:i*1.6, y:18*Math.sin(i/8), pressure:0.5+0.42*Math.cos(i/6), time:i*4,
    }))
    const { CardinalInkEngine } = await import('/src/editor/ink/engine.ts')
    const { FOUNTAIN_CONFIG } = await import('/src/editor/ink/constants.ts')
    return [1,3.65,8].map(zoom => {
      const style = {mode:'pen',nib:'fountain',size:3.5,zoom,color:'#111111'}
      const data = {...cardinalInk.build(samples,style,true), color:style.color, algorithm:cardinalInk.id}
      const saved = JSON.stringify(data)
      const o = {...FOUNTAIN_CONFIG,size:style.size*zoom,color:style.color}
      const raw = data.pencil.map(([x,y,pressure,time])=>({x,y,pressure,time}))
      const up = raw.pop()
      const engine = new CardinalInkEngine()
      engine.begin(raw[0],o)
      engine.append(raw.slice(1),o)
      const coords = () => JSON.stringify(engine.controls.map(({x,y,time})=>[x,y,time]))
      const original = coords()
      function record(draw) {
        const ops = []
        const ctx = new Proxy({}, {
          get:(_,key) => (...args) => {if(key!=='scale' && key!=='save' && key!=='restore') ops.push([key,...args])},
          set:(_,key,value) => {if(key==='lineWidth') ops.push([key,value]); return true},
        })
        draw(ctx)
        return JSON.stringify(ops)
      }
      const baseline = record(ctx=>engine.paint(ctx,o,up))
      engine.smoothWidths(o.size)
      const smoothed = record(ctx=>engine.paint(ctx,o,up))
      for (const algorithm of [cardinalInk.id,'cardinal-ink-1']) {
        const node = {set(){}}
        paintPencil(node,{...data,algorithm})
        if(record(ctx=>node.__draw({context:ctx}))!==smoothed) throw Error('Wrong width profile')
      }
      return coords()===original && baseline!==smoothed && JSON.stringify(data)===saved
    })
  })
  expect(comparison).toEqual([true,true,true])
  console.log('Default fountain smoothing verified at 100%, 365% and 800%.')
} finally {
  await browser?.close()
  await server.close()
}
