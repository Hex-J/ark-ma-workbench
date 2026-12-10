const { app, BrowserWindow, dialog, ipcMain, nativeTheme } = require('electron')
const { spawn } = require('node:child_process')
const { writeFile } = require('node:fs/promises')
const path = require('node:path')
const readline = require('node:readline')

const root = path.resolve(__dirname, '../../..')
let child, window, bootstrap, origin
let stopping = false

function launchBridge() {
  child = spawn('uv', ['run', 'python', '-m', 'bridge.server'], {
    cwd: root, detached: true, shell: false, stdio: ['ignore', 'pipe', 'inherit']
  })
  const lines = readline.createInterface({ input: child.stdout })
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('Bridge startup timed out')), 90000)
    child.once('error', error => { clearTimeout(deadline); reject(error) })
    child.once('exit', () => {
      clearTimeout(deadline)
      reject(new Error('Bridge exited'))
      if (!stopping) app.quit()
    })
    lines.once('line', line => {
      clearTimeout(deadline)
      lines.close()
      try {
        const { ready, host, port, token } = JSON.parse(line)
        if (ready !== true || host !== '127.0.0.1' || !Number.isInteger(port) ||
            port <= 0 || port > 65535 || typeof token !== 'string' || !token) {
          throw new Error('Invalid bridge handshake')
        }
        resolve({ apiBase: `http://127.0.0.1:${port}`, token })
      } catch (error) { reject(error) }
    })
  })
}

function trusted(event) {
  const frame = event.senderFrame
  if (!window || event.sender !== window.webContents || frame !== window.webContents.mainFrame ||
      new URL(frame.url).origin !== origin) throw new Error('Invalid IPC sender')
}

ipcMain.handle('ark:bootstrap', event => { trusted(event); return bootstrap })
ipcMain.handle('ark:save', async (event, filename, content) => {
  trusted(event)
  if (typeof filename !== 'string' || typeof content !== 'string') throw new TypeError('Expected strings')
  const { canceled, filePath } = await dialog.showSaveDialog(window, { defaultPath: path.basename(filename) })
  if (!canceled) await writeFile(filePath, content, 'utf8')
  return { saved: !canceled }
})

app.whenReady().then(async () => {
  bootstrap = await launchBridge()
  if (stopping) return
  const url = new URL(process.env.VITE_DEV_SERVER_URL || bootstrap.apiBase)
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Expected a loopback renderer URL')
  }
  origin = url.origin
  const themeBg = () => (nativeTheme?.shouldUseDarkColors === false ? '#FFFFFF' : '#0A0B0D')
  window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1180,
    minHeight: 760,
    backgroundColor: themeBg(),
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 15 } }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  nativeTheme?.on?.('updated', () => {
    if (window && !window.isDestroyed?.()) window.setBackgroundColor?.(themeBg())
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, target) => {
    if (new URL(target).origin !== origin) event.preventDefault()
  })
  await window.loadURL(url.href)
}).catch(error => {
  console.error(error.message)
  app.quit()
})

function signalGroup(signal) {
  try { process.kill(-child.pid, signal); return true }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false }
}

app.on('window-all-closed', () => app.quit())
app.on('before-quit', event => {
  if (stopping || !child?.pid) return
  event.preventDefault()
  stopping = true
  signalGroup('SIGTERM')
  const deadline = Date.now() + 3000
  const timer = setInterval(() => {
    if (signalGroup(0) && Date.now() < deadline) return
    clearInterval(timer)
    signalGroup('SIGKILL')
    app.quit()
  }, 50)
})
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.quit())
