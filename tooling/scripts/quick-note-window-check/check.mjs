// Checks the Quick Note window in the running app on a real Mac (GitHub's,
// never anyone's own): coming back to it puts the cursor back, ⌘C, ⌘V and
// right click work, its Add a task button starts a task, it has no title
// bar buttons (close, minimize, zoom),
// it still moves when its header is dragged, Esc closes it and the shortcut
// path opens it again, and the pin, vault picker and calendar and tasks
// side view still work.
//
//   node tooling/scripts/quick-note-window-check/check.mjs <window-probe> <executable> [-- <app args>]
//
// <executable> is the Electron binary with the app folder after `--`, or a
// packaged binary. Its stores are isolated, so it never touches a real vault.
// Screenshots go to $ZN_E2E_SHOTS. It prints a JSON summary at the end and
// always exits 0 unless it could not run at all: the summary is the result.
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const results = {}
const note = (name, value) => {
  results[name] = value
  console.log(`[check] ${name}: ${JSON.stringify(value)}`)
}

const [probe, executable] = process.argv.slice(2)
const separator = process.argv.indexOf('--', 2)
const appArgs = separator === -1 ? [] : process.argv.slice(separator + 1)

function run(cmd, args) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() }
  } catch (err) {
    return { ok: false, out: String(err.stdout ?? '').trim(), error: String(err.stderr ?? err.message).trim() }
  }
}
const probeJson = (...args) => {
  const r = run(probe, args)
  try {
    return JSON.parse(r.out)
  } catch {
    return { error: r.error || r.out }
  }
}

let shotCount = 0
function shot(name, windowId) {
  const dir = process.env.ZN_E2E_SHOTS
  if (!dir) return
  shotCount += 1
  const file = join(dir, `${String(shotCount).padStart(2, '0')}-${name}.png`)
  const args = windowId ? ['-x', '-o', '-l', String(windowId), file] : ['-x', file]
  const r = run('screencapture', args)
  console.log(`[check] screenshot ${file} ${r.ok ? '' : r.error}`)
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
      const answer = typeof message.id === 'number' ? pending.get(message.id) : undefined
      if (!answer) return
      pending.delete(message.id)
      answer(message)
    })
    const send = (method, params) =>
      new Promise((done) => {
        const call = ++id
        const timer = setTimeout(() => {
          pending.delete(call)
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
          const message = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
          if (message.result?.exceptionDetails) return { error: message.result.exceptionDetails.exception?.description ?? 'exception' }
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

async function waitFor(cdp, expression, ms = 10_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if ((await cdp.evaluate(expression)) === true) return true
    await sleep(250)
  }
  return false
}

async function quickPage(port, ms = 20_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const target = (await targets(port)).find((t) => t.type === 'page' && t.url.includes('quickCapture=1'))
    if (target) {
      const cdp = await connect(target.webSocketDebuggerUrl).catch(() => null)
      if (cdp) return cdp
    }
    await sleep(500)
  }
  return null
}

/** The Quick Note window as macOS lists it: id and bounds. */
function quickWindow(pid) {
  const info = probeJson('info', String(pid))
  const windows = info.windows ?? []
  const pick =
    windows.find((w) => /quick/i.test(w.name ?? '')) ??
    windows.find((w) => (w.layer ?? 0) > 0 && w.bounds?.Width >= 400 && w.bounds?.Width < 1300)
  return { pick: pick ?? null, all: windows, trusted: info.trusted }
}

async function main() {
  setTimeout(() => {
    console.log('[check] gave up after 6 minutes')
    console.log(JSON.stringify(results, null, 2))
    process.exit(0)
  }, 6 * 60_000).unref()
  note('macOS', run('sw_vers', ['-productVersion']).out)

  const root = await mkdtemp(join(tmpdir(), 'zn-quick-note-'))
  const home = join(root, 'Home')
  const work = join(root, 'Work')
  for (const vault of [home, work]) {
    await mkdir(join(vault, 'inbox'), { recursive: true })
  }
  await writeFile(join(home, 'inbox', 'Hello.md'), '# Hello\n')
  const userData = join(root, 'user-data')
  const config = join(root, 'config')
  await mkdir(userData, { recursive: true })
  await mkdir(config, { recursive: true })
  await writeFile(
    join(userData, 'zennotes.config.json'),
    JSON.stringify({
      workspaceMode: 'local',
      vaultRoot: home,
      localVaults: [
        { root: home, name: 'Home', lastOpenedAt: Date.now() },
        { root: work, name: 'Work', lastOpenedAt: Date.now() - 1000 }
      ],
      remoteWorkspace: null,
      remoteWorkspaceProfileId: null,
      remoteWorkspaceProfiles: [],
      windowState: { x: 40, y: 40, width: 1100, height: 720, isMaximized: false },
      zoomFactor: 1
    })
  )
  const env = { ...process.env, ZENNOTES_USER_DATA_PATH: userData, ZENNOTES_CONFIG_DIR: config }
  const port = await freePort()
  const child = spawn(executable, [...appArgs, `--remote-debugging-port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const tail = []
  const keep = (chunk) => {
    for (const line of String(chunk).split('\n')) if (line.trim()) tail.push(line.trim())
    if (tail.length > 200) tail.splice(0, tail.length - 200)
  }
  child.stdout.on('data', keep)
  child.stderr.on('data', keep)

  try {
    // The main window: its page has window.zen, which opens Quick Note the
    // way the shortcut does.
    let main = null
    const started = Date.now()
    while (!main && Date.now() - started < 120_000) {
      if (child.exitCode !== null) throw new Error(`app exited early (${child.exitCode})`)
      for (const t of (await targets(port)).filter((t) => t.type === 'page' && !t.url.includes('quickCapture=1') && t.webSocketDebuggerUrl)) {
        const cdp = await connect(t.webSocketDebuggerUrl).catch(() => null)
        if (cdp && (await cdp.evaluate(`typeof window.zen?.toggleQuickCapture === 'function' && document.visibilityState === 'visible'`)) === true) {
          main = cdp
          break
        }
        cdp?.close()
      }
      if (!main) await sleep(500)
    }
    if (!main) throw new Error('no main window')
    await sleep(3000)

    note('open: toggleQuickCapture', await main.evaluate(`window.zen.toggleQuickCapture().then(() => 'ok')`))
    const quick = await quickPage(port)
    if (!quick) throw new Error('Quick Note page never appeared')
    note('header drawn', await waitFor(quick, `!!document.querySelector('[data-quick-header]')`, 15_000))
    note('visible after open', await quick.evaluate('document.visibilityState'))
    await sleep(1200)

    let win = quickWindow(child.pid)
    note('windows macOS lists', win.all)
    note('accessibility trusted', win.trusted)
    shot('open', win.pick?.id)
    shot('open-whole-screen')
    note('window buttons (open)', probeJson('buttons', String(child.pid)))
    note('header drag region', await quick.evaluate(`getComputedStyle(document.querySelector('[data-quick-header]')).webkitAppRegion ?? getComputedStyle(document.querySelector('[data-quick-header]')).getPropertyValue('-webkit-app-region')`))
    note('header left padding', await quick.evaluate(`getComputedStyle(document.querySelector('[data-quick-header]')).paddingLeft`))

    // Add a task: type a line, press the button, type the task.
    // The runner's window is not the key window, so typed text has nowhere to
    // go unless the page is told it has focus.
    await quick.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
    await quick.evaluate(`document.querySelector('.cm-content')?.focus()`)
    await quick.send('Input.insertText', { text: 'Groceries' })
    await sleep(300)
    note('note text before add task', await quick.evaluate(`[...document.querySelectorAll('.cm-line')].map((l) => l.textContent)`))
    await sleep(300)
    note('add-task button', await quick.evaluate(`(() => { const b = document.querySelector('[data-quick-add-task]'); if (!b) return 'missing'; b.click(); return 'clicked' })()`))
    await sleep(300)
    await quick.send('Input.insertText', { text: 'Call the plumber' })
    await sleep(500)
    note('note text after add task', await quick.evaluate(`[...document.querySelectorAll('.cm-line')].map((l) => l.textContent)`))
    note('header title after add task', await quick.evaluate(`document.querySelector('[data-quick-header]')?.textContent?.trim().slice(0, 60)`))
    note('task checkbox drawn', await quick.evaluate(`!!document.querySelector('.cm-content input[type="checkbox"], .cm-content [class*="task"], .cm-content [class*="checkbox"]')`))
    shot('add-task', quickWindow(child.pid).pick?.id)

    // Drag the header with the real mouse and see whether the window moved.
    if (win.pick) {
      const b = win.pick.bounds
      const before = { x: b.X, y: b.Y }
      note('drag', probeJson('drag', String(b.X + 90), String(b.Y + 18), '160', '110'))
      await sleep(800)
      const after = quickWindow(child.pid).pick?.bounds
      note('window moved by header drag', { before, after: after ? { x: after.X, y: after.Y } : null, moved: !!after && (after.X !== before.x || after.Y !== before.y) })
      note('visible after drag', await quick.evaluate('document.visibilityState'))
    }

    // Pin: on, then the buttons must still be hidden (moving a window onto
    // every desktop can bring them back).
    const pinBtn = `document.querySelector('button[aria-label="Pin quick capture on top"], button[aria-label="Unpin quick capture"]')`
    const pinnedBefore = await main.evaluate('window.zen.getQuickCapturePinned()')
    await quick.evaluate(`${pinBtn}.click()`)
    await sleep(900)
    note('pin', {
      before: pinnedBefore,
      after: await main.evaluate('window.zen.getQuickCapturePinned()'),
      button: await quick.evaluate(`${pinBtn}?.getAttribute('aria-pressed')`)
    })
    win = quickWindow(child.pid)
    shot('pinned', win.pick?.id)
    note('window buttons (pinned)', probeJson('buttons', String(child.pid)))

    // Vault picker: Home to Work.
    note('vault button before', await quick.evaluate(`document.querySelector('[data-quick-vault-button]')?.textContent?.trim() ?? null`))
    await quick.evaluate(`document.querySelector('[data-quick-vault-button]')?.click()`)
    await sleep(500)
    note('vault menu choices', await quick.evaluate(`[...document.querySelectorAll('[data-quick-vault-choice]')].map((b) => b.textContent.trim())`))
    shot('vault-menu', quickWindow(child.pid).pick?.id)
    note('vault pick Work', await quick.evaluate(`(() => { const b = [...document.querySelectorAll('[data-quick-vault-choice]')].find((x) => x.textContent.includes('Work')); if (!b) return 'no Work row'; b.click(); return 'clicked' })()`))
    await sleep(2000)
    note('vault after pick', {
      button: await quick.evaluate(`document.querySelector('[data-quick-vault-button]')?.textContent?.trim() ?? null`),
      saved: await main.evaluate('window.zen.getQuickCaptureOptions().then((o) => o.vaultRoot ?? null)'),
      wantedRoot: work
    })

    // Calendar and tasks side view.
    const calBtn = `document.querySelector('button[aria-label="Show calendar and tasks"], button[aria-label="Hide calendar and tasks"]')`
    const widthBefore = quickWindow(child.pid).pick?.bounds?.Width
    await quick.evaluate(`${calBtn}.click()`)
    await sleep(1500)
    note('side view', {
      shown: await quick.evaluate(`!!document.querySelector('[data-quick-side-panel]')`),
      widthBefore,
      widthAfter: quickWindow(child.pid).pick?.bounds?.Width
    })
    shot('side-view', quickWindow(child.pid).pick?.id)

    // Leave for another app and come back with a real click, as a person does
    // with a pinned panel: the cursor should be back in the note, and real
    // typing, ⌘C, ⌘V and right click should all work (Kiran, 2026-12-16).
    await quick.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {})
    const focusState = `(() => { const c = document.querySelector('.cm-content'); const cur = document.querySelector('.cm-cursor'); return { pageFocused: document.hasFocus(), editorFocused: document.activeElement === c, cmFocused: !!document.querySelector('.cm-editor.cm-focused'), cursorShown: !!cur && getComputedStyle(cur).display !== 'none' } })()`
    const lines = `[...document.querySelectorAll('.cm-line')].map((l) => l.textContent).join('\\n')`
    run('open', ['-a', 'Finder'])
    await sleep(1200)
    note('front app after leaving', probeJson('front'))
    note('focus after leaving', await quick.evaluate(focusState))
    let qb = quickWindow(child.pid).pick?.bounds
    if (qb) {
      note('click back in', probeJson('click', String(qb.X + 160), String(qb.Y + 140)))
      await sleep(900)
      note('front app after clicking back', probeJson('front'))
      note('focus after clicking back', await quick.evaluate(focusState))
      shot('clicked-back', quickWindow(child.pid).pick?.id)
      probeJson('key', '0', 'cmd') // ⌘A selects the note
      probeJson('type', 'Pack the charger')
      await sleep(400)
      note('real typing after clicking back', await quick.evaluate(lines))
      run('sh', ['-c', 'printf before | pbcopy'])
      probeJson('key', '0', 'cmd') // ⌘A
      probeJson('key', '8', 'cmd') // ⌘C
      await sleep(400)
      note('clipboard after cmd-C', run('pbpaste', []).out)
      probeJson('key', '124') // right arrow: to the end
      probeJson('key', '9', 'cmd') // ⌘V
      await sleep(500)
      note('note after cmd-V', await quick.evaluate(lines))
      note('overlay open', await quick.evaluate(`!!document.querySelector('[role="dialog"], [data-quick-overlay]')`))

      // Leave again and come back by clicking the header, not the note.
      run('open', ['-a', 'Finder'])
      await sleep(1200)
      note('click back on header', probeJson('click', String(qb.X + 260), String(qb.Y + 18)))
      await sleep(900)
      note('focus after clicking header', await quick.evaluate(focusState))
      probeJson('type', ' now')
      await sleep(400)
      note('real typing after clicking header', await quick.evaluate(lines))
      shot('clicked-header', quickWindow(child.pid).pick?.id)

      probeJson('rightclick', String(qb.X + 120), String(qb.Y + 70))
      await sleep(1000)
      const menus = probeJson('menus', String(child.pid))
      note('menus after right click', menus)
      shot('right-click-whole-screen')
      if ((menus.menus ?? []).length > 0) probeJson('key', '53') // Escape closes the menu
      await sleep(500)
    }

    // Unpin, so Esc and focus behave as they do for most people.
    await quick.evaluate(`${pinBtn}.click()`)
    await sleep(600)

    // Esc closes it.
    await quick.evaluate(`document.querySelector('.cm-content')?.focus()`)
    await quick.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await quick.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await sleep(1200)
    note('after Esc', { visibility: await quick.evaluate('document.visibilityState'), onScreen: !!quickWindow(child.pid).pick })

    // And it opens again, still without buttons, from another app.
    run('open', ['-a', 'Finder'])
    await sleep(1000)
    note('reopen', await main.evaluate(`window.zen.toggleQuickCapture().then(() => 'ok')`))
    await sleep(1500)
    note('after reopen', { visibility: await quick.evaluate('document.visibilityState'), onScreen: !!quickWindow(child.pid).pick })
    note('focus after reopen', await quick.evaluate(focusState))
    probeJson('type', ' ok')
    await sleep(400)
    note('real typing after reopen', await quick.evaluate(lines))
    shot('reopened', quickWindow(child.pid).pick?.id)
    note('window buttons (reopened)', probeJson('buttons', String(child.pid)))
    quick.close()
    main.close()
  } catch (err) {
    note('failed', String(err?.stack ?? err))
    console.log('[check] the app said:')
    for (const line of tail.slice(-80)) console.log(`  ${line}`)
  } finally {
    try {
      child.kill('SIGTERM')
    } catch {}
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(8000)])
    try {
      child.kill('SIGKILL')
    } catch {}
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
  console.log('[check] SUMMARY ' + JSON.stringify(results))
  process.exit(0)
}

await main()
