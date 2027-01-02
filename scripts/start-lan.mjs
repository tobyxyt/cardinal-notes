import { createServer } from 'vite'
import { join } from 'node:path'
import { serve } from './sync-server.mjs'
const service = await serve(join(process.env.LOCALAPPDATA, 'CardinalNotes', 'LAN'))
const web = await createServer({
  server: { host: 'localhost', port: 5173, strictPort: true, open: '/#lan=' + service.localCode },
})
await web.listen()
web.printUrls()
