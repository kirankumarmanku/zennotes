/**
 * Files people add or edit by hand in the Google Drive folder a vault syncs
 * with, on their way into the vault (the rules are in
 * readable-copy-incoming.ts).
 *
 * Drive keeps a list of what changed for each account. One small request a
 * minute reads it from where this device last stopped; Zotly's own writes
 * are in it too and are told by their marks. The first time, once a day, and
 * whenever Drive no longer knows the place, the whole folder is looked at
 * instead, folder by folder.
 *
 * A file is placed by the folders it is really in, not by its marks, so a
 * file or folder someone renamed or moved is known for what it is:
 *
 * - a file without Zotly's marks is new: it becomes a note, and gets the
 *   marks, so from then on it follows the note as Zotly's own files do;
 * - a marked file that is no longer where Zotly put it was moved or renamed,
 *   and its note moves along; unless the original is still there too, which
 *   makes it a copy, and so a new note.
 *
 * Left alone: Zotly's own folder, any folder inside that is another vault's,
 * files no vault keeps (`.DS_Store`, half-saved files), Google's own
 * documents (they have no bytes), names a phone or computer could not store,
 * and files this account may not change.
 */

import { cloudSyncFreePath, cloudSyncPathFitsCloud, cloudSyncPathKey, normalizeCloudSyncPath, shouldSyncVaultPath, shouldTraverseCloudSyncDirectory } from './cloud-sync'
import { describeCloudSyncFile } from './cloud-sync-portable-filesystem'
import type { CloudSyncMutation } from '@zennotes/bridge-contract/cloud-sync'
import { randomUUID } from './random-uuid'
import {
  IncomingChoiceError,
  type IncomingLook,
  type IncomingOpen,
  type IncomingVault,
  type ReadableCopyIncoming
} from './readable-copy-incoming'
import { sha256Hex } from './s3-object-store'
import type { S3SyncIndexFile } from './s3-sync-remote'
import {
  GOOGLE_DRIVE_FOLDER_MIME,
  GOOGLE_DRIVE_INCOMING_FIELDS,
  googleDriveQueryLiteral as literal,
  GoogleDriveRequestError,
  type GoogleDriveClient,
  type GoogleDriveFile
} from './google-drive-object-store'
import { GOOGLE_DRIVE_DATA_FOLDER } from './google-drive-data-folder'

/** The picked folder's id, on every file and folder Zotly makes in the copy. */
export const COPY = 'zotlyCopy'
export const PATH = 'zotlyPath'
export const HASH = 'zotlySha256'
/** Where Zotly put it: the parent's id and a hash of the name. */
export const PLACE = 'zotlyPlace'

const GOOGLE_TYPE = 'application/vnd.google-apps.'
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut'
/** Look at the whole folder again this often, in case a change was missed. */
const WALK_MS = 24 * 60 * 60_000
/** A file written this recently may still be being saved. */
const SETTLE_MS = 10_000
/** Files that were refused are tried again this often. */
const RETRY_MS = 60 * 60_000
/** Parents named in one search. */
const PARENTS_PER_QUERY = 30
const LOOKS_AT_ONCE = 8
/** Files sent to the vault in one batch. */
const BATCH_COUNT = 25
const BATCH_BYTES = 8 * 1024 * 1024
/** Larger files stay in Drive: they would have to fit in memory. */
const MAX_BYTES = 100 * 1024 * 1024
const PREVIEW_BYTES = 1024 * 1024
/** The longest one name can be on the file systems vaults live on, in bytes. */
const MAX_NAME_BYTES = 255

/** Files an editor or a system leaves behind, which are nobody's notes. */
const LEFTOVER = /^(?:~\$|\._|\.~|\.#|Icon\r$)|^desktop\.ini$|\.(?:swp|swx|part|partial|crdownload|download)$|\.sb-[0-9a-f]+-\w+$/i

interface Folder {
  name: string
  parent: string | null
  /** Zotly's own sync data, or the root of another vault. */
  closed: boolean
}

type Place = { kind: 'in'; path: string } | { kind: 'out' } | { kind: 'bad'; id: string; path: string }

interface Found {
  file: GoogleDriveFile
  place: Place
  /** From a look at everything, where a missing checksum is no reason to
   *  download every file. */
  walked: boolean
}

type Action =
  | { kind: 'mark'; file: GoogleDriveFile; path: string; sha256: string }
  | { kind: 'bring'; file: GoogleDriveFile; path: string; sha256: string; note: S3SyncIndexFile | null }
  | { kind: 'move'; file: GoogleDriveFile; path: string; sha256: string; note: S3SyncIndexFile }

type Verdict = { open: IncomingOpen } | { action: Action } | null

/** The vault's files by path, and what a new file's path must fit in with. */
class Notes {
  readonly byPath = new Map<string, S3SyncIndexFile>()
  /** Folder paths, lower case -> as the vault spells them. */
  readonly folders = new Map<string, string>()

  constructor(readonly files: S3SyncIndexFile[]) {
    for (const file of files) this.add(file.path, file)
  }

  add(path: string, file: S3SyncIndexFile): void {
    this.byPath.set(cloudSyncPathKey(path), file)
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
      const folder = path.slice(0, at)
      if (this.folders.has(folder.toLowerCase())) break
      this.folders.set(folder.toLowerCase(), folder)
    }
  }

  /** The path as the vault spells it: an existing note's own, or a new name
   *  in the vault's own folders. */
  spelled(path: string): string {
    const existing = this.byPath.get(cloudSyncPathKey(path))
    if (existing) return existing.path
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
      const known = this.folders.get(path.slice(0, at).toLowerCase())
      if (known !== undefined) return known + path.slice(at)
    }
    return path
  }

  /** A file cannot be where a folder is, nor inside another file. */
  clashes(path: string): boolean {
    const key = cloudSyncPathKey(path)
    if (this.folders.has(key)) return true
    for (let at = key.lastIndexOf('/'); at > 0; at = key.lastIndexOf('/', at - 1)) if (this.byPath.has(key.slice(0, at))) return true
    return false
  }
}

export interface GoogleDriveIncomingOptions {
  client: GoogleDriveClient
  root: string
  /** Stands for the sign-in: a change-list token is one account's own. */
  source: string
  /** The mark for a path (readableCopyKey). */
  keyOf(path: string): Promise<string>
  belongs(path: string): boolean
  /** Why a path has no place in the picked folder, or null. */
  refuses(path: string): string | null
  /** The folder a path's files belong in, made when missing. */
  folder(path: string, create: boolean): Promise<string | null>
  placeOf(parent: string, name: string): Promise<string>
  /** Throws when the picked folder can hold no copy. */
  check(): Promise<void>
  /** Folders may not be where they were: forget what is known of them. */
  foldersChanged(): void
  contentType(file: S3SyncIndexFile): string
}

export function createGoogleDriveIncoming(options: GoogleDriveIncomingOptions): ReadableCopyIncoming {
  const { client, root, keyOf, placeOf } = options
  /** Folders by id, as last seen. Drive's changes say when one moved. */
  const known = new Map<string, Promise<Folder | null>>()
  const keys = new Map<string, string>()

  const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
  const folderOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
  const isFolder = (file: GoogleDriveFile): boolean => file.mimeType === GOOGLE_DRIVE_FOLDER_MIME
  const isMarked = (file: GoogleDriveFile): boolean =>
    file.properties?.[COPY] === root && !!file.properties[PATH] && !!file.properties[HASH]
  const get = (id: string) => client.file(id, GOOGLE_DRIVE_INCOMING_FIELDS)

  async function markOf(path: string): Promise<string> {
    let key = keys.get(path)
    if (key === undefined) keys.set(path, (key = await keyOf(path)))
    return key
  }

  // --- Where a file is -------------------------------------------------------

  function ownFolder(file: GoogleDriveFile): boolean {
    return file.name === GOOGLE_DRIVE_DATA_FOLDER || !!file.properties?.zotlyRole
  }

  async function describe(file: GoogleDriveFile, holdsData?: boolean): Promise<Folder> {
    const closed =
      ownFolder(file) ||
      // Another vault's folder has its own `.zotly`. One Zotly made for this
      // copy does not.
      (holdsData ??
        (file.properties?.[COPY] !== root &&
          (await client.first(`${literal(file.id)} in parents and name = '${GOOGLE_DRIVE_DATA_FOLDER}' and trashed = false`, 'name')) !== null))
    return { name: file.name, parent: file.parents?.[0] ?? null, closed }
  }

  function folderById(id: string): Promise<Folder | null> {
    let folder = known.get(id)
    if (!folder) {
      folder = get(id).then((file) => (file && !file.trashed && isFolder(file) ? describe(file) : null))
      known.set(id, folder)
      folder.catch(() => known.delete(id))
    }
    return folder
  }

  /** One name further down from `parent`. */
  function step(parent: Place, id: string, rawName: string, asFolder: boolean): Place {
    if (parent.kind !== 'in') return parent
    const name = rawName.normalize('NFC')
    if (LEFTOVER.test(rawName)) return { kind: 'out' }
    const path = parent.path ? `${parent.path}/${name}` : name
    if (!parent.path && options.refuses(name)) return { kind: 'out' }
    const bad: Place = { kind: 'bad', id, path }
    if (/[/\\]/.test(name) || new TextEncoder().encode(name).byteLength > MAX_NAME_BYTES || !cloudSyncPathFitsCloud(path)) return bad
    try {
      normalizeCloudSyncPath(path)
    } catch {
      return bad
    }
    if (asFolder) return shouldTraverseCloudSyncDirectory(path) && path.toLowerCase() !== '.zennotes' ? { kind: 'in', path } : { kind: 'out' }
    return shouldSyncVaultPath(path) && options.belongs(path) ? { kind: 'in', path } : { kind: 'out' }
  }

  async function placeOfFolder(id: string | null, depth = 0): Promise<Place> {
    if (id === root) return { kind: 'in', path: '' }
    if (!id || depth > 100) return { kind: 'out' }
    const folder = await folderById(id)
    if (!folder || folder.closed || !folder.parent) return { kind: 'out' }
    return step(await placeOfFolder(folder.parent, depth + 1), id, folder.name, true)
  }

  async function placeOfFile(file: GoogleDriveFile): Promise<Place> {
    return step(await placeOfFolder(file.parents?.[0] ?? null), file.id, file.name, false)
  }

  /** Every file below a folder, and the folders whose name is no use. */
  async function walk(id: string, place: Place): Promise<Found[]> {
    const out: Found[] = []
    let level = new Map<string, Place>([[id, place]])
    while (level.size) {
      const ids = [...level.keys()]
      const children: GoogleDriveFile[] = []
      const queries: string[] = []
      for (let at = 0; at < ids.length; at += PARENTS_PER_QUERY) {
        queries.push(`(${ids.slice(at, at + PARENTS_PER_QUERY).map((parent) => `${literal(parent)} in parents`).join(' or ')}) and trashed = false`)
      }
      await each(queries, async (query) => {
        children.push(...(await client.listAll(query, undefined, GOOGLE_DRIVE_INCOMING_FIELDS)))
      })
      const others = new Set(
        children.filter((file) => isFolder(file) && file.name === GOOGLE_DRIVE_DATA_FOLDER && file.parents?.[0] !== root).map((file) => file.parents?.[0])
      )
      const next = new Map<string, Place>()
      for (const file of children) {
        const parent = file.parents?.[0] ?? ''
        const above = level.get(parent)
        if (!above || others.has(parent)) continue
        const at = step(above, file.id, file.name, isFolder(file))
        if (!isFolder(file)) out.push({ file, place: at, walked: true })
        else {
          known.set(file.id, describe(file, false))
          if (ownFolder(file) || at.kind === 'out') continue
          if (at.kind === 'bad') out.push({ file, place: at, walked: true })
          else next.set(file.id, at)
        }
      }
      for (const other of others) if (other) known.set(other, Promise.resolve({ name: '', parent: null, closed: true }))
      level = next
    }
    return out
  }

  // --- What to do with it ------------------------------------------------------

  /** A file's bytes, checked against `sha256` when that is known. */
  async function bytesOf(file: GoogleDriveFile, sha256: string | null): Promise<{ bytes: Uint8Array; sha256: string } | null> {
    const bytes = await client.download(file.id, { trustFlagged: isMarked(file) && file.sha256Checksum === file.properties![HASH] })
    if (!bytes) return null
    const actual = await sha256Hex(bytes)
    return sha256 === null || actual === sha256 ? { bytes, sha256: actual } : null
  }

  /** Another marked file for the same path that is where it should be. */
  async function hasTwin(file: GoogleDriveFile, mark: string): Promise<boolean> {
    const others = await client.listAll(
      [`properties has { key='${PATH}' and value=${literal(mark)} }`, 'trashed = false'].join(' and '),
      undefined,
      GOOGLE_DRIVE_INCOMING_FIELDS
    )
    for (const other of others) {
      if (other.id === file.id || other.properties?.[COPY] !== root) continue
      const place = await placeOfFile(other)
      if (place.kind === 'in' && (await markOf(place.path)) === mark) return true
    }
    return false
  }

  /** Whether the file Zotly had here, holding the note as it is now, was
   *  thrown away: some editors save by writing a new file in its place. */
  async function replacedCurrent(file: GoogleDriveFile, mark: string, note: string): Promise<boolean> {
    if (await hasTwin(file, mark)) return false
    const gone = await client.listAll(
      [`properties has { key='${PATH}' and value=${literal(mark)} }`, 'trashed = true'].join(' and '),
      undefined,
      GOOGLE_DRIVE_INCOMING_FIELDS
    )
    return gone.some((other) => other.properties?.[COPY] === root && other.properties[HASH] === note)
  }

  async function judge(found: Found, notes: Notes, byMark: () => Promise<Map<string, S3SyncIndexFile>>, now: number, maxBytes: number): Promise<Verdict> {
    const { file, place } = found
    if (place.kind === 'out') return null
    const open = (why: IncomingOpen['why'], path: string, sha256: string | null = null): Verdict => ({
      open: { id: file.id, path, why, sha256, note: notes.byPath.get(safeKey(path))?.sha256 ?? null, at: now }
    })
    if (place.kind === 'bad') return place.id === file.id || isFolder(file) ? open('refused', place.path) : null
    if (file.mimeType === SHORTCUT_MIME || isFolder(file)) return null
    const path = notes.spelled(place.path)
    if (file.mimeType.startsWith(GOOGLE_TYPE)) return open('native', place.path)
    const size = Number(file.size ?? 0)
    const marks = isMarked(file) ? file.properties! : null
    const mark = await markOf(path)
    const inPlace = marks !== null && marks[PLACE] === (await placeOf(file.parents?.[0] ?? '', file.name))
    const note = notes.byPath.get(cloudSyncPathKey(path)) ?? null

    let sha256 = file.sha256Checksum ?? null
    if (sha256 === null) {
      if (found.walked && marks) return null
      if (size > maxBytes) return open('large', path)
      sha256 = (await bytesOf(file, null))?.sha256 ?? null
      if (sha256 === null) return null
    }
    const untouched = marks !== null && sha256 === marks[HASH]
    if (untouched && marks[PATH] === mark) {
      // Zotly's own, as Zotly left it. Put back in the vault's own folder of
      // that name if it was moved out and back.
      return inPlace || !note ? null : { action: { kind: 'mark', file, path, sha256 } }
    }
    // Someone wrote it, put it here or moved it here.
    if (file.capabilities?.canEdit === false) return open('refused', path, sha256)
    if (!untouched && isFresh(file, now)) return open('wait', path, sha256)
    const bring = (to: S3SyncIndexFile | null): Verdict => {
      if (size > maxBytes) return open('large', path, sha256)
      return { action: { kind: 'bring', file, path, sha256: sha256!, note: to } }
    }

    if (marks && marks[PATH] === mark) {
      // The note is gone from Zotly, but not these words.
      if (!note) return notes.clashes(path) ? open('refused', path, sha256) : bring(null)
      if (note.sha256 === sha256) return { action: { kind: 'mark', file, path, sha256 } }
      // A note emptied there may be a save cut short: ask.
      if (note.sha256 === marks[HASH] && !(size === 0 && note.byteLength > 0)) return bring(note)
      return open('conflict', path, sha256)
    }
    if (marks && !note) {
      const origin = (await byMark()).get(marks[PATH])
      if (notes.clashes(path)) return open('refused', path, sha256)
      if (!origin || (await hasTwin(file, marks[PATH]))) return bring(null)
      // Moved or renamed there; an edit made along with it goes along too,
      // unless the note changed as well, which the next look then asks about.
      if (!untouched && origin.sha256 === marks[HASH] && size > 0) return bring(origin)
      return { action: { kind: 'move', file, path, sha256: marks[HASH], note: origin } }
    }
    if (!note) return notes.clashes(path) ? open('refused', path, sha256) : bring(null)
    if (note.sha256 === sha256) return { action: { kind: 'mark', file, path, sha256 } }
    if (!(size === 0 && note.byteLength > 0) && (await replacedCurrent(file, mark, note.sha256))) return bring(note)
    return open('conflict', path, sha256)
  }

  function safeKey(path: string): string {
    try {
      return cloudSyncPathKey(path)
    } catch {
      return path
    }
  }

  function isFresh(file: GoogleDriveFile, now: number): boolean {
    const at = file.modifiedTime ? Date.parse(file.modifiedTime) : NaN
    return Number.isFinite(at) && Math.abs(now - at) < SETTLE_MS
  }

  /** Give a file Zotly's marks for `path`, in the vault's own place for it. */
  async function adopt(file: GoogleDriveFile, path: string, sha256: string): Promise<void> {
    const from = file.parents?.[0] ?? ''
    const to = (await options.folder(folderOf(path), true))!
    const name = nameOf(path)
    await client.updateFile(
      file.id,
      {
        ...(file.name === name ? {} : { name }),
        properties: { [COPY]: root, [PATH]: await markOf(path), [HASH]: sha256, [PLACE]: await placeOf(to, name) }
      },
      { from, to }
    )
  }

  function upsert(path: string, sha256: string, bytes: Uint8Array, note: S3SyncIndexFile | null): CloudSyncMutation {
    const { kind, encoding, media_type } = describeCloudSyncFile(path, bytes)
    return {
      type: 'upsert',
      operation_id: randomUUID(),
      item_id: note?.itemId ?? randomUUID(),
      base_revision: note?.revision ?? null,
      path,
      kind,
      content: { encoding, data: '', sha256, byte_length: bytes.byteLength, media_type }
    }
  }

  /** "You may not do that" about one file, not trouble with every request. */
  function isRefusal(error: unknown): boolean {
    return (
      error instanceof GoogleDriveRequestError &&
      (error.status === 400 || error.status === 404 || (error.status === 403 && error.reason !== 'storageQuotaExceeded'))
    )
  }

  return {
    async look({ state: saved, vault, now, maxBytes: limit }): Promise<IncomingLook> {
      await options.check()
      const maxBytes = Math.min(limit ?? MAX_BYTES, MAX_BYTES)
      const at = now()
      const state = saved?.source === options.source ? saved : null
      // Built only when something changed: most looks find nothing.
      let built: Notes | null = null
      const notes = (): Notes => (built ??= new Notes(vault.files()))
      let found: Found[] = []
      const seen = new Map<string, IncomingOpen | null>()
      let token: string | null = null
      let whole = false

      if (state && at - state.walkedAt < WALK_MS && state.walkedAt <= at) {
        const answer = await client.changes(state.token).catch((error: unknown) => {
          // Drive no longer knows the place in its list.
          if (error instanceof GoogleDriveRequestError && [400, 403, 404, 410].includes(error.status)) return null
          throw error
        })
        if (answer) {
          token = answer.token
          const files = new Map<string, GoogleDriveFile>()
          const folders: GoogleDriveFile[] = []
          for (const { fileId, removed, file } of answer.changes) {
            if (known.has(fileId) || (file && isFolder(file))) options.foldersChanged()
            known.delete(fileId)
            if (removed || !file || file.trashed) seen.set(fileId, null)
            else if (isFolder(file)) folders.push(file)
            else files.set(fileId, file)
          }
          // What was left open, where something may have changed since.
          await each(state.open, async (open) => {
            if (seen.has(open.id) || files.has(open.id)) return
            const due =
              open.why === 'work' ||
              open.why === 'wait' ||
              (open.why === 'refused' && at - open.at >= RETRY_MS) ||
              (open.why !== 'native' && (notes().byPath.get(safeKey(open.path))?.sha256 ?? null) !== open.note)
            if (!due) return
            const file = await get(open.id)
            if (!file || file.trashed) seen.set(open.id, null)
            else if (isFolder(file)) folders.push(file)
            else files.set(open.id, file)
          })
          for (const folder of folders) {
            const place = await placeOfFolder(folder.id)
            seen.set(folder.id, null)
            if (place.kind === 'in') found.push(...(await walk(folder.id, place)))
            else if (place.kind === 'bad' && place.id === folder.id) found.push({ file: folder, place, walked: false })
          }
          // One that is in the list itself changed itself.
          for (const one of found) if (files.has(one.file.id)) one.walked = false
          const placed = new Set(found.map((one) => one.file.id))
          await each([...files.values()], async (file) => {
            if (placed.has(file.id)) return
            const marks = isMarked(file) ? file.properties! : null
            // Zotly's own writes, the usual case, need no further look: if
            // its folder moved, the folder is in the list itself.
            if (marks && file.sha256Checksum === marks[HASH] && marks[PLACE] === (await placeOf(file.parents?.[0] ?? '', file.name))) {
              seen.set(file.id, null)
              return
            }
            found.push({ file, place: await placeOfFile(file), walked: false })
          })
        }
      }
      if (token === null) {
        // Asked first, so a change made during the walk is seen next time.
        token = await client.changesToken()
        whole = true
        known.clear()
        seen.clear()
        options.foldersChanged()
        found = await walk(root, { kind: 'in', path: '' })
      }

      const judgeAll = async (all: Found[]): Promise<Action[]> => {
        let marked: Promise<Map<string, S3SyncIndexFile>> | null = null
        const current = notes()
        const byMark = () =>
          (marked ??= Promise.all(current.files.map(async (file) => [await markOf(file.path), file] as const)).then((pairs) => new Map(pairs)))
        const verdicts = new Map<string, Verdict>()
        await each(all, async (one) => {
          try {
            verdicts.set(one.file.id, await judge(one, current, byMark, at, maxBytes))
          } catch (error) {
            if (!isRefusal(error)) throw error
            verdicts.set(one.file.id, { open: { id: one.file.id, path: one.place.kind === 'out' ? one.file.name : one.place.path, why: 'refused', sha256: null, note: null, at } })
          }
        })
        const actions: Action[] = []
        for (const { file } of all) {
          const verdict = verdicts.get(file.id) ?? null
          seen.set(file.id, verdict && 'open' in verdict ? verdict.open : null)
          if (verdict && 'action' in verdict) actions.push(verdict.action)
        }
        return actions
      }
      let actions = await judgeAll(found)
      const before = new Set((state?.open ?? []).filter((open) => open.why === 'conflict').map((open) => `${open.id} ${open.sha256} ${open.note}`))
      const doubtful = found.filter(({ file }) => {
        const open = seen.get(file.id)
        return open?.why === 'conflict' && !before.has(`${open.id} ${open.sha256} ${open.note}`)
      })
      if (doubtful.length) {
        // Another device may have sent the note's newest text a moment ago:
        // ask no one about a difference that is only this device being behind.
        await vault.refresh()
        built = null
        actions = [...actions, ...(await judgeAll(doubtful))]
      }

      // Two files after the same place: the first now, the other next time,
      // when it is seen beside the first one's note.
      const claimed = new Notes([])
      const later: Action[] = []
      actions = actions.filter((action) => {
        if (action.kind === 'mark' || (action.kind === 'bring' && action.note && cloudSyncPathKey(action.note.path) === cloudSyncPathKey(action.path))) return true
        if (claimed.byPath.has(cloudSyncPathKey(action.path)) || claimed.clashes(action.path)) {
          later.push(action)
          return false
        }
        claimed.add(action.path, { path: action.path } as S3SyncIndexFile)
        return true
      })
      const working = (action: Action): IncomingOpen => ({
        id: action.file.id,
        path: action.path,
        why: 'work',
        sha256: action.sha256,
        note: notes().byPath.get(cloudSyncPathKey(action.path))?.sha256 ?? null,
        at
      })
      for (const action of [...actions, ...later]) seen.set(action.file.id, working(action))

      return {
        update: { source: options.source, token, walkedAt: whole ? at : state!.walkedAt, whole, seen },
        work: actions.length,
        async act({ ready, limit: most, onProgress }) {
          const settled = new Map<string, IncomingOpen | null>()
          const todo = actions.slice(0, most)
          let brought = 0
          let done = 0
          const refused = (action: Action): void => {
            settled.set(action.file.id, { ...working(action), why: 'refused' })
          }
          const finish = async (action: Action): Promise<void> => {
            await ready()
            try {
              await adopt(action.file, action.path, action.sha256)
              settled.set(action.file.id, null)
            } catch (error) {
              if (!isRefusal(error)) throw error
              refused(action)
            }
            onProgress?.((done += 1), todo.length)
          }
          await each(todo.filter((action) => action.kind === 'mark'), finish, 4)

          const changes = todo.filter((action): action is Exclude<Action, { kind: 'mark' }> => action.kind !== 'mark')
          for (let next = 0; next < changes.length; ) {
            const batch: typeof changes = []
            let size = 0
            while (next < changes.length && batch.length < BATCH_COUNT) {
              const bytes = changes[next].kind === 'bring' ? Number(changes[next].file.size ?? 0) : 0
              if (batch.length && size + bytes > BATCH_BYTES) break
              size += bytes
              batch.push(changes[next++])
            }
            await ready()
            const bytes = new Map<string, Uint8Array>()
            const mutations = new Map<Action, CloudSyncMutation>()
            await each(batch, async (action) => {
              if (action.kind === 'move') {
                mutations.set(action, { type: 'move', operation_id: randomUUID(), item_id: action.note.itemId, base_revision: action.note.revision, path: action.path })
                return
              }
              try {
                // Null: it changed again while it was read. Next time.
                const read = await bytesOf(action.file, action.sha256)
                if (!read) return
                bytes.set(read.sha256, read.bytes)
                mutations.set(action, upsert(action.path, read.sha256, read.bytes, action.note))
              } catch (error) {
                if (!isRefusal(error)) throw error
                refused(action)
              }
            }, 4)
            if (!mutations.size) continue
            await ready()
            const answer = await vault.append({ mutations: [...mutations.values()] }, bytes)
            // One that was not taken met a newer change in the vault: the
            // next look weighs it against that.
            const taken = new Set(answer.acknowledged.map((ack) => ack.operation_id))
            const landed = [...mutations].filter(([, mutation]) => taken.has(mutation.operation_id)).map(([action]) => action)
            brought += landed.length
            await each(landed, finish, 4)
          }
          return { seen: settled, brought, left: actions.length - todo.length + later.length }
        }
      }
    },

    async preview(open) {
      const file = await get(open.id)
      if (!file || file.trashed) throw new IncomingChoiceError('That conflict was already settled.')
      const size = Number(file.size ?? 0)
      if (size > PREVIEW_BYTES) return { text: null, byteLength: size }
      const read = await bytesOf(file, null)
      if (!read) throw new IncomingChoiceError('That conflict was already settled.')
      const text = describeCloudSyncFile(open.path, read.bytes).encoding === 'utf8' ? new TextDecoder().decode(read.bytes) : null
      return { text, byteLength: read.bytes.byteLength }
    },

    async settle({ open, choice, vault, besidePath, maxBytes }) {
      options.foldersChanged()
      const again = () => new IncomingChoiceError('It changed again since you looked. Wait a minute, then look at both versions once more.')
      const file = await get(open.id)
      if (!file || file.trashed) throw new IncomingChoiceError('That conflict was already settled.')
      await vault.refresh()
      const files = vault.files()
      const note = files.find((one) => cloudSyncPathKey(one.path) === cloudSyncPathKey(open.path))
      if (!note) throw new IncomingChoiceError('That conflict was already settled.')
      const size = Number(file.size ?? 0)
      if (size > (maxBytes ?? MAX_BYTES)) throw new IncomingChoiceError('That file is too large for this phone. Pick on your computer.')
      const there = await bytesOf(file, null)
      if (!there) throw again()
      if (there.sha256 === note.sha256) {
        await adopt(file, note.path, note.sha256)
        return
      }
      if (there.sha256 !== open.sha256 || note.sha256 !== open.note) throw again()

      const send = async (mutation: CloudSyncMutation, bytes: Uint8Array, sha256: string): Promise<void> => {
        const answer = await vault.append({ mutations: [mutation] }, new Map([[sha256, bytes]]))
        if (!answer.acknowledged.length) throw again()
      }
      if (choice === 'local') {
        // Drive keeps the version it replaces for 30 days (File > Version history).
        await client.replaceFile(file.id, await vault.read(note.sha256), options.contentType(note))
        await adopt(file, note.path, note.sha256)
        return
      }
      if (choice === 'both') {
        const own = await vault.read(note.sha256)
        const taken = new Notes(files)
        const free = (path: string) => !taken.byPath.has(cloudSyncPathKey(path)) && !taken.clashes(path)
        const beside = besidePath(note.path)
        const path = free(beside) ? beside : await cloudSyncFreePath(beside, async (candidate) => !free(candidate))
        // First, so the note's own words are safe before the others replace them.
        await send(upsert(path, note.sha256, own, null), own, note.sha256)
      }
      await send(upsert(note.path, there.sha256, there.bytes, note), there.bytes, there.sha256)
      await adopt(file, note.path, there.sha256)
    }
  }
}

async function each<T>(items: readonly T[], work: (item: T) => Promise<void>, limit = LOOKS_AT_ONCE): Promise<void> {
  let next = 0
  let failure: { error: unknown } | null = null
  const runner = async (): Promise<void> => {
    while (!failure && next < items.length) {
      try {
        await work(items[next++])
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner))
  if (failure) throw (failure as { error: unknown }).error
}
