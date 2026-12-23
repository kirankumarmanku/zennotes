// End-to-end check of the Quick capture shortcut on a real Mac, the way Kiran
// uses it: Settings > Quick capture, Record, press Option+Space, Save, close
// Settings and open it again, then press Option+Space in another app and see
// whether Quick capture opens. Then quit, start again, and check the shortcut
// is still saved, still bound and still opens Quick capture.
//
//   node tooling/scripts/quick-capture-hotkey-e2e.mjs <executable> [-- <app args>]
//
// <executable> is a packaged ZenNotes binary (Contents/MacOS/ZenNotes) or the
// Electron binary with the app folder after `--`. Both stores are isolated,
// so it never touches anyone's real vault or settings. Pressing the shortcut
// "in another app" goes through System Events, which needs Accessibility for
// the process running this script; where that is refused the report says so.
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const allOutput = []
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const report = { steps: [] }
const step = (name, value) => {
  report.steps.push({ name, value })
  console.log(`[e2e] ${name}: ${JSON.stringify(value)}`)
}

let shots = 0
/** The whole screen, to see what the app shows when its page stops answering. */
function screenshot(why) {
  const dir = process.env.ZN_E2E_SHOTS
  if (!dir || shots >= 3 || process.platform !== 'darwin') return
  shots += 1
  const file = join(dir, `shot-${shots}.png`)
  try {
    execFileSync('screencapture', ['-x', file])
    console.log(`[e2e] screenshot ${file} (${why})`)
  } catch (err) {
    console.log(`[e2e] screenshot failed: ${err.message}`)
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let id = 0
    const pending = new Map()
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.method && /javascriptDialogOpening|targetCrashed|exceptionThrown|Inspector\.detached/.test(message.method)) {
        const p = message.params ?? {}
        step(`page event ${message.method}`, p.message ?? p.exceptionDetails?.exception?.description ?? p.reason ?? p)
      }
      const answer = typeof message.id === 'number' ? pending.get(message.id) : undefined
      if (typeof answer !== 'function') return
      pending.delete(message.id)
      answer(message)
    })
    // Every call gives up after 20 seconds, so a stuck page fails the check
    // instead of holding the runner until the job times out.
    const send = (method, params) =>
      new Promise((done) => {
        const call = ++id
        const timer = setTimeout(() => {
          pending.delete(call)
          screenshot(`${method} timed out`)
          done({ result: { exceptionDetails: { exception: { description: `${method} timed out` } } } })
        }, 20_000)
        pending.set(call, (message) => {
          clearTimeout(timer)
          done(message)
        })
        ws.send(JSON.stringify({ id: call, method, params }))
      })
    ws.addEventListener('open', () =>
      resolve({
        send,
        evaluate: async (expression) => {
          const message = await send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true
          })
          if (message.result?.exceptionDetails) {
            return { error: message.result.exceptionDetails.exception?.description ?? 'exception' }
          }
          return message.result?.result?.value
        },
        close: () => ws.close()
      })
    )
    ws.addEventListener('error', () => reject(new Error(`could not connect to ${url}`)))
  })
}

async function targets(port) {
  try {
    return await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json()
  } catch {
    return []
  }
}

async function launch(executable, appArgs, env, label) {
  const port = await freePort()
  const child = spawn(executable, [...appArgs, `--remote-debugging-port=${port}`], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const logs = []
  const keep = (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim()) allOutput.push(`[${label}] ${line.trim()}`)
      if (/quick-capture|hotkey|shortcut/i.test(line)) {
        logs.push(line.trim())
        console.log(`[app ${label}] ${line.trim()}`)
      }
    }
  }
  child.stdout.on('data', keep)
  child.stderr.on('data', keep)
  const started = Date.now()
  // The app may also keep hidden helper pages; pick the window a person sees.
  let page = null
  let seen = []
  while (!page && Date.now() - started < 120_000) {
    if (child.exitCode !== null) throw new Error(`app exited early (${child.exitCode})`)
    seen = (await targets(port)).filter(
      (t) => t.type === 'page' && t.webSocketDebuggerUrl && !t.url.includes('quickCapture=1') && !t.url.startsWith('devtools:')
    )
    for (const candidate of seen) {
      const probe = await connect(candidate.webSocketDebuggerUrl).catch(() => null)
      if (!probe) continue
      const visible = await probe.evaluate(`document.visibilityState === 'visible' && !!document.querySelector('#root, body > div')`)
      probe.close()
      if (visible === true) {
        page = candidate
        break
      }
    }
    if (!page) await sleep(500)
  }
  step(`${label}: app pages`, seen.map((t) => `${t.url}${t === page ? ' (picked)' : ''}`))
  if (!page) {
    step(`${label}: pages the app showed`, (await targets(port)).map((t) => `${t.type} ${t.url}`))
    try {
      child.kill('SIGKILL')
    } catch {}
    throw new Error('no app window')
  }
  const cdp = await connect(page.webSocketDebuggerUrl)
  await cdp.send('Page.enable', {})
  await cdp.send('Runtime.enable', {})
  const drawn = `!!document.querySelector('.zn-sidebar-scroll') || [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Skip setup')`
  while (Date.now() - started < 180_000) {
    if ((await cdp.evaluate(drawn)) === true) break
    await sleep(250)
  }
  const stop = async () => {
    cdp.close()
    try {
      child.kill('SIGTERM')
    } catch {}
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(8000)])
    try {
      child.kill('SIGKILL')
    } catch {}
    await sleep(1000)
  }
  return { port, cdp, logs, stop }
}

const key = (cdp, params) =>
  cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params }).then(() =>
    cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params, text: undefined })
  )

/** Settings > Quick capture: the row's text, chord button and any error. */
const ROW = `document.querySelector('[data-settings-search-id="quick-capture-hotkey"]')`
const readRow = `(() => { const row = ${ROW}; if (!row) return null; const b = row.querySelector('button'); const err = row.querySelector('.text-red-500'); const ok = row.querySelector('[data-quick-capture-saved]'); return { chord: b?.textContent?.trim() ?? null, error: err?.textContent?.trim() ?? null, notice: ok?.textContent?.trim() ?? null } })()`

const DIALOG = `document.querySelector('[role="dialog"][aria-label="Settings"]')`

async function waitFor(cdp, expression, ms = 10_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if ((await cdp.evaluate(expression)) === true) return true
    await sleep(250)
  }
  return false
}

async function openQuickCaptureSettings(cdp) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if ((await cdp.evaluate(`!!${ROW}`)) === true) return true
    if (!((await cdp.evaluate(`!!${DIALOG}`)) === true)) {
      // A real key first: on a fresh launch the page ignored Mod+, until it
      // had seen one (the reopen, after Escape, always worked).
      await key(cdp, { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await sleep(400)
      step(
        'dialogs showing before Settings',
        await cdp.evaluate(`[...document.querySelectorAll('[role="dialog"]')].map((d) => d.getAttribute('aria-label') ?? d.textContent.trim().slice(0, 60))`)
      )
      // Mod+, opens Settings (on the Mac the app menu takes it first, and a
      // synthetic key doesn't reach the menu, so send it to the page itself).
      const mod = process.platform === 'darwin' ? 'metaKey' : 'ctrlKey'
      await cdp.evaluate(
        `window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', ${mod}: true, bubbles: true, cancelable: true }))`
      )
      step('Settings dialog showing', await waitFor(cdp, `!!${DIALOG}`))
    }
    const button = (label) =>
      `[...(${DIALOG}?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === '${label}')`
    // Settings > Quick Notes (ZenNotes 2.101 and later).
    if ((await cdp.evaluate(`!!(${button('Quick Notes')})`)) === true) {
      await cdp.evaluate(`(${button('Quick Notes')}).click()`)
      if (await waitFor(cdp, `!!${ROW}`, 5000)) return true
    }
    // Settings > Editor > Quick capture (before 2.101).
    const findCategory = button('Quick capture')
    if (await waitFor(cdp, `!!(${button('Editor')})`)) await cdp.evaluate(`(${button('Editor')}).click()`)
    if (await waitFor(cdp, `!!(${findCategory})`)) {
      await cdp.evaluate(`(${findCategory}).click()`)
      if (await waitFor(cdp, `!!${ROW}`, 5000)) return true
    } else {
      step(
        'Settings buttons',
        await cdp.evaluate(`[...(${DIALOG}?.querySelectorAll('button') ?? [])].map((b) => b.textContent.trim()).filter(Boolean).slice(0, 60)`)
      )
    }
  }
  return false
}

async function closeSettings(cdp) {
  await key(cdp, { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await sleep(800)
  if ((await cdp.evaluate(`!!${ROW}`)) === true) {
    await cdp.evaluate(
      `(() => { const d = document.querySelector('[role="dialog"][aria-label="Settings"]'); const b = d && [...d.querySelectorAll('button')].find((x) => /close/i.test(x.getAttribute('aria-label') ?? x.title ?? '')); b?.click(); return !!b })()`
    )
    await sleep(800)
  }
  return !((await cdp.evaluate(`!!${ROW}`)) === true)
}

/** Press Option+Space from outside the app, the way a person would. */
function pressOptionSpaceSystemWide() {
  try {
    execFileSync('osascript', ['-e', 'tell application "System Events" to key code 49 using {option down}'], {
      stdio: 'pipe'
    })
    return { sent: true }
  } catch (err) {
    return { sent: false, error: String(err.stderr ?? err.message).trim() }
  }
}

async function quickCaptureVisible(port) {
  const target = (await targets(port)).find((t) => t.type === 'page' && t.url.includes('quickCapture=1'))
  if (!target) return { window: false }
  const cdp = await connect(target.webSocketDebuggerUrl)
  const visible = await cdp.evaluate('document.visibilityState')
  cdp.close()
  return { window: true, visibility: visible }
}

async function fireAndCheck(app, label) {
  // Focus another app first, so the shortcut has to come through the system.
  try {
    execFileSync('osascript', ['-e', 'tell application "Finder" to activate'], { stdio: 'pipe' })
  } catch {}
  await sleep(800)
  const before = await quickCaptureVisible(app.port)
  const press = pressOptionSpaceSystemWide()
  await sleep(2000)
  const after = await quickCaptureVisible(app.port)
  const pressedLogged = app.logs.some((l) => l.includes('hotkey pressed'))
  step(`${label}: Option+Space pressed in Finder`, { press, before, after, pressedLogged })
  return { press, opened: after.window && after.visibility === 'visible' && !(before.visibility === 'visible'), pressedLogged }
}

async function main() {
  // The whole check takes about a minute; never hold a runner longer.
  setTimeout(() => {
    console.log('[e2e] gave up after 6 minutes; the app said:')
    for (const line of allOutput.slice(-120)) console.log(`  ${line}`)
    console.log(JSON.stringify(report, null, 2))
    process.exit(1)
  }, 6 * 60_000).unref()
  const separator = process.argv.indexOf('--', 2)
  const executable = process.argv[2]
  const appArgs = separator === -1 ? [] : process.argv.slice(separator + 1)
  if (!executable) {
    console.error('usage: quick-capture-hotkey-e2e.mjs <executable> [-- <app args>]')
    process.exit(2)
  }
  try {
    step('macOS', execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim())
  } catch {}

  const root = await mkdtemp(join(tmpdir(), 'zn-hotkey-e2e-'))
  const vault = join(root, 'vault')
  const userData = join(root, 'user-data')
  const config = join(root, 'config')
  await mkdir(join(vault, 'inbox'), { recursive: true })
  await writeFile(join(vault, 'inbox', 'Hello.md'), '# Hello\n')
  await mkdir(userData, { recursive: true })
  await mkdir(config, { recursive: true })
  const configFile = join(userData, 'zennotes.config.json')
  // A copy that had another shortcut picked in Settings, like Kiran's.
  await writeFile(
    configFile,
    JSON.stringify({
      workspaceMode: 'local',
      vaultRoot: vault,
      localVaults: [],
      remoteWorkspace: null,
      remoteWorkspaceProfileId: null,
      remoteWorkspaceProfiles: [],
      windowState: { x: 60, y: 60, width: 1200, height: 760, isMaximized: false },
      zoomFactor: 1,
      quickCaptureHotkey: 'CommandOrControl+Shift+Space',
      quickCaptureHotkeyChosen: true
    })
  )
  const env = { ...process.env, ZEN_PERF: '1', ZENNOTES_USER_DATA_PATH: userData, ZENNOTES_CONFIG_DIR: config }
  const savedConfig = async () => {
    const cfg = JSON.parse(await readFile(configFile, 'utf8'))
    return { quickCaptureHotkey: cfg.quickCaptureHotkey, quickCaptureHotkeyChosen: cfg.quickCaptureHotkeyChosen }
  }

  const results = {}
  let app = await launch(executable, appArgs, env, 'first')
  try {
    step('first launch: bound shortcut', await app.cdp.evaluate(`window.zen.getQuickCaptureHotkey()`))
    // Let the first launch settle (What's New, onboarding) the way a person
    // would before opening Settings.
    await sleep(3000)
    results.settingsOpened = await openQuickCaptureSettings(app.cdp)
    step('Settings > Quick capture opened', results.settingsOpened)
    screenshot('Settings > Quick capture')
    step('row before', await app.cdp.evaluate(readRow))
    // Record, then Option+Space as a Mac keyboard sends it: a non-breaking space.
    await app.cdp.evaluate(`${ROW}.querySelector('button').click()`)
    await sleep(500)
    await key(app.cdp, { modifiers: 1, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' })
    await sleep(500)
    const recorded = await app.cdp.evaluate(readRow)
    step('row after pressing Option+Space while recording', recorded)
    const saved = await app.cdp.evaluate(
      `(() => { const b = [...${ROW}.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Save'); if (!b) return 'no Save button'; if (b.disabled) return 'Save disabled'; b.click(); return 'clicked' })()`
    )
    step('Save', saved)
    await sleep(1200)
    results.rowAfterSave = await app.cdp.evaluate(readRow)
    step('row after Save', results.rowAfterSave)
    results.configAfterSave = await savedConfig()
    step('config file after Save', results.configAfterSave)
    step('bound now', await app.cdp.evaluate(`window.zen.getQuickCaptureHotkey()`))
    step('problem now', await app.cdp.evaluate(`window.zen.getQuickCaptureHotkeyProblem?.() ?? 'n/a'`))
    step('Settings closed', await closeSettings(app.cdp))
    await openQuickCaptureSettings(app.cdp)
    // The row can show "Disabled" for a moment while Settings reads the saved
    // shortcut back (run 51329713521); give it up to 3 seconds to settle.
    const firstReopen = await app.cdp.evaluate(readRow)
    results.rowAfterReopen = firstReopen
    for (let i = 0; i < 15 && !/⌥\s*Space|Alt\+Space/.test(results.rowAfterReopen?.chord ?? ''); i++) {
      await sleep(200)
      results.rowAfterReopen = await app.cdp.evaluate(readRow)
    }
    if (firstReopen?.chord !== results.rowAfterReopen?.chord) {
      step('row right after reopening (before it settled)', firstReopen)
    }
    step('row after closing and reopening Settings', results.rowAfterReopen)
    await closeSettings(app.cdp)
    results.firstFire = await fireAndCheck(app, 'first launch')
  } finally {
    await app.stop()
  }

  app = await launch(executable, appArgs, env, 'second')
  try {
    results.secondBound = await app.cdp.evaluate(`window.zen.getQuickCaptureHotkey()`)
    step('after restart: saved shortcut', results.secondBound)
    results.secondProblem = await app.cdp.evaluate(`window.zen.getQuickCaptureHotkeyProblem?.() ?? 'n/a'`)
    step('after restart: problem', results.secondProblem)
    results.secondFire = await fireAndCheck(app, 'after restart')
  } finally {
    await app.stop()
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }

  const savedOk =
    results.configAfterSave?.quickCaptureHotkey === 'Alt+Space' &&
    /⌥\s*Space|Alt\+Space/.test(results.rowAfterReopen?.chord ?? '') &&
    results.secondBound === 'Alt+Space'
  const fires = results.firstFire?.pressedLogged || results.firstFire?.opened
  const fireUntested = !results.firstFire?.press?.sent
  if (fireUntested) {
    // Kiran's runner hasn't allowed the runner to control System Events
    // (osascript error 1002), so the keypress part can't run. Skip it with a
    // note rather than fail: the save, reopen and restart parts still count.
    console.log(
      '::notice::Skipped the Option+Space keypress: the runner needs Automation permission for System Events (System Settings > Privacy & Security > Automation).'
    )
  }
  console.log(JSON.stringify({ savedOk, fires, fireUntested, results }, null, 2))
  process.exit(savedOk && (fires || fireUntested) ? 0 : 1)
}

await main().catch((err) => {
  console.log(`[e2e] failed: ${err?.stack ?? err}`)
  process.exit(1)
})
