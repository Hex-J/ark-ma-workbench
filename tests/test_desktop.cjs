// Exercise the actual main/preload modules with Electron's native dialog and IPC replaced.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const dir = path.resolve(__dirname, '../apps/desktop/main')

test('preload exposes only bootstrap and save', async () => {
  let api
  const calls = []
  const electron = {
    contextBridge: { exposeInMainWorld(name, methods) { assert.equal(name, 'arkBridge'); api = methods } },
    ipcRenderer: { invoke(...args) { calls.push(args) } }
  }
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'preload.cjs'), 'utf8'), { require: () => electron })
  assert.deepEqual(Object.keys(api).sort(), ['getBootstrap', 'saveExportFile'])
  await api.getBootstrap()
  await api.saveExportFile('a.json', '{}')
  assert.deepEqual(calls, [['ark:bootstrap'], ['ark:save', 'a.json', '{}']])
})

test('main checks the calling frame, honors cancel, and saves UTF-8', async () => {
  const handlers = new Map()
  const writes = []
  const app = new EventEmitter()
  app.whenReady = () => Promise.resolve()
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() })
  let window, canceled = false
  const electron = {
    app,
    BrowserWindow: class {
      constructor(options) {
        window = this
        assert.equal(options.webPreferences.nodeIntegration, false)
        assert.equal(options.webPreferences.contextIsolation, true)
        this.webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler() {} })
      }
      async loadURL(url) { this.webContents.mainFrame.url = url }
    },
    ipcMain: { handle: (key, fn) => handlers.set(key, fn) },
    dialog: { showSaveDialog: async (_, options) => {
      assert.equal(options.defaultPath, 'out.json')
      return { canceled, filePath: '/chosen/out.json' }
    } }
  }
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'main.cjs'), 'utf8'), {
    __dirname: dir, process: Object.assign(new EventEmitter(), { env: {} }), URL, console,
    setTimeout, clearTimeout,
    require(name) {
      if (name === 'electron') return electron
      if (name === 'node:fs/promises') return { writeFile: (...args) => writes.push(args) }
      if (name === 'node:child_process') return { spawn: () => child }
      return require(name)
    }
  })
  await new Promise(setImmediate)
  child.stdout.write('{"ready":true,"host":"127.0.0.1","port":12345,"token":"secret"}\n')
  await new Promise(setImmediate)
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
  assert.equal(handlers.get('ark:bootstrap')(event).apiBase, 'http://127.0.0.1:12345')
  assert.throws(() => handlers.get('ark:bootstrap')({ ...event, senderFrame: {} }), /Invalid IPC sender/)
  assert.equal((await handlers.get('ark:save')(event, '../out.json', '销售')).saved, true)
  canceled = true
  assert.equal((await handlers.get('ark:save')(event, 'out.json', 'other')).saved, false)
  assert.deepEqual(writes, [['/chosen/out.json', '销售', 'utf8']])
})
