// node shot.mjs  -> peerlist-1..4.png (1270x760) from slides.html
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const dir = path.dirname(fileURLToPath(import.meta.url))
const prof = fs.mkdtempSync('/tmp/claude-1000/s/129408686219/scratchpad/shot-')
const b = spawn('brave-browser', ['--headless=new', '--remote-debugging-port=9336', `--user-data-dir=${prof}`, '--hide-scrollbars', '--window-size=1270,760', pathToFileURL(path.join(dir, 'slides.html')).href])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let ws
for (let i = 0; i < 80; i++) { try { const l = await (await fetch('http://127.0.0.1:9336/json')).json(); const p = l.find((x) => x.type === 'page'); if (p) { ws = new WebSocket(p.webSocketDebuggerUrl); break } } catch {} await sleep(250) }
await new Promise((r) => ws.addEventListener('open', r))
let n = 0; const pend = new Map()
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (pend.has(m.id)) { pend.get(m.id)(m.result ?? m.error); pend.delete(m.id) } })
const send = (method, params = {}) => new Promise((r) => { const id = ++n; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })) })
const ev = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value
await send('Emulation.setDeviceMetricsOverride', { width: 1270, height: 760, deviceScaleFactor: 2, mobile: false })
for (let i = 0; i < 40 && !(await ev('typeof window.show === "function"')); i++) await sleep(150)
await ev('document.fonts.ready.then(() => true)'); await sleep(800)
for (const k of [1, 2, 3, 4]) {
  await ev(`window.show(${k})`); await sleep(200)
  const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1270, height: 760, scale: 1 } })
  fs.writeFileSync(path.join(dir, `peerlist-${k}.png`), Buffer.from(shot.data, 'base64'))
}
b.kill('SIGKILL'); fs.rmSync(prof, { recursive: true, force: true }); console.log('ok'); process.exit(0)
