// node demo/rec.mjs OUTDIR  -> frames as PNG at FPS, then ffmpeg makes the GIF
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const out = process.argv[2]; const FPS = Number(process.env.FPS || 15)
fs.mkdirSync(out, { recursive: true })
const prof = fs.mkdtempSync(path.join(out, 'prof-'))
const html = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'video.html')).href
const b = spawn('brave-browser', ['--headless=new', '--remote-debugging-port=9337', `--user-data-dir=${prof}`, '--hide-scrollbars', '--window-size=1920,1080', html])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let ws
for (let i = 0; i < 80; i++) { try { const l = await (await fetch('http://127.0.0.1:9337/json')).json(); const p = l.find((x) => x.type === 'page'); if (p) { ws = new WebSocket(p.webSocketDebuggerUrl); break } } catch {} await sleep(250) }
await new Promise((r) => ws.addEventListener('open', r))
let n = 0; const pend = new Map()
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (pend.has(m.id)) { pend.get(m.id)(m.result ?? m.error); pend.delete(m.id) } })
const send = (method, params = {}) => new Promise((r) => { const id = ++n; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })) })
const ev = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value
await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false })
for (let i = 0; i < 40 && !(await ev('typeof window.render === "function"')); i++) await sleep(100)
await ev('document.fonts.ready.then(() => true)')
const D = await ev('window.DURATION'); const total = Math.ceil(D * FPS)
for (let i = 0; i < total; i++) {
  await ev(`window.render(${i / FPS})`)
  const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1920, height: 1080, scale: 1 } })
  fs.writeFileSync(path.join(out, `f${String(i).padStart(4, '0')}.png`), Buffer.from(shot.data, 'base64'))
}
console.log(`${total} frames, ${D.toFixed(1)} s`)
b.kill('SIGKILL'); fs.rmSync(prof, { recursive: true, force: true }); process.exit(0)
