// Asks macOS, through Electron's globalShortcut, which Quick capture chords it
// will bind, with nothing else of ZenNotes running. Prints one JSON line.
const { app, globalShortcut } = require('electron')
const chords = [
  'Alt+Space',
  'Alt+Shift+Space',
  'Control+Alt+Space',
  'CommandOrControl+Alt+Space',
  'CommandOrControl+Shift+Space',
  'Control+Space',
  // Spotlight's own shortcut: does macOS refuse a chord the system holds?
  'Command+Space'
]
// `--hold <chord>`: keep one chord bound for a while, standing in for another
// app that already uses it, so a second probe shows what Zotly then gets.
const hold = process.argv.indexOf('--hold')
app.whenReady().then(() => {
  if (hold !== -1) {
    const chord = process.argv[hold + 1]
    console.log(`[holder] ${chord}: ${globalShortcut.register(chord, () => console.log('[holder] pressed'))}`)
    setTimeout(() => app.quit(), 30_000)
    return
  }
  const result = {}
  for (const chord of chords) {
    let ok = false
    try {
      ok = globalShortcut.register(chord, () => {})
    } catch (err) {
      ok = `threw ${err.message}`
    }
    result[chord] = { register: ok, isRegistered: globalShortcut.isRegistered(chord) }
    globalShortcut.unregister(chord)
  }
  console.log(`[probe] ${JSON.stringify({ electron: process.versions.electron, result })}`)
  app.quit()
})
