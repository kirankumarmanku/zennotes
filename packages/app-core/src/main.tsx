import React, { lazy, Suspense } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { installHomeGuard } from './navigation'
import './styles/index.css'

export { requestCloudAutoSync } from './lib/cloud-auto-sync'

const FloatingNoteApp = lazy(async () => {
  const module = await import('./components/FloatingNoteApp')
  return { default: module.FloatingNoteApp }
})

const QuickCaptureApp = lazy(async () => {
  const module = await import('./components/QuickCaptureApp')
  return { default: module.QuickCaptureApp }
})

const ExternalFileApp = lazy(async () => {
  const module = await import('./components/ExternalFileApp')
  return { default: module.ExternalFileApp }
})

export function renderZenNotesApp(root: HTMLElement): void {
  const params = new URLSearchParams(window.location.search)
  const isFloating = params.get('floating') === '1'
  const isQuickCapture = params.get('quickCapture') === '1'
  const isExternalFile = params.get('externalFile') !== null
  const floatingNotePath = params.get('note')
  const isMainWindow = !isQuickCapture && !isExternalFile && !(isFloating && floatingNotePath)
  // Before React mounts, so no other subscriber acts on a tab the pane only
  // landed on because Home was up when a note save or file change rewrote it.
  if (isMainWindow) installHomeGuard({ homeOnly: true })

  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <Suspense fallback={null}>
        {isQuickCapture ? (
          <QuickCaptureApp />
        ) : isExternalFile ? (
          <ExternalFileApp />
        ) : isFloating && floatingNotePath ? (
          <FloatingNoteApp notePath={floatingNotePath} />
        ) : (
          <App />
        )}
      </Suspense>
    </React.StrictMode>
  )
}
