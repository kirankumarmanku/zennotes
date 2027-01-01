/**
 * The readable copy in a Google Drive folder: the vault's folders and files
 * right in the folder the person picked, beside `.zotly` (Zotly's own data).
 *
 * Every file Zotly writes here carries three custom properties: the picked
 * folder it belongs to, the path it is for (as a hash; a property holds 124
 * bytes) and its bytes' SHA-256. One search by the first finds the whole
 * copy, a thousand files a request, so there is no list to keep in step.
 * Drive's own SHA-256 of a file against the one in its property tells
 * whether anyone has edited it since. What people add or edit here comes
 * back into the vault: see google-drive-incoming.ts.
 *
 * Folders are shared with the person: a folder of the right name is used
 * whoever made it, and only one Zotly made is ever removed, once empty.
 * Whatever goes is moved to Drive's trash, where it stays for 30 days.
 */

import { belongsInReadableCopy, ReadableCopyBusyError, readableCopyKey, type ReadableCopyEntry, type ReadableCopyRecord, type ReadableCopyStore } from './readable-copy'
import { contentTypeFor } from './readable-copy-s3'
import { syncTargetSkipsPath } from './cloud-sync'
import { sha256Hex } from './s3-object-store'
import type { S3SyncIndexFile } from './s3-sync-remote'
import {
  byCreation,
  GOOGLE_DRIVE_FOLDER_MIME,
  GOOGLE_DRIVE_MARKED_FIELDS,
  googleDriveQueryLiteral,
  GoogleDriveRequestError,
  type GoogleDriveClient,
  type GoogleDriveFile
} from './google-drive-object-store'
import {
  findGoogleDriveDataFolder,
  GOOGLE_DRIVE_DATA_FOLDER,
  GOOGLE_DRIVE_DATA_FOLDER_KEY,
  isGoogleDriveSyncDataFolder
} from './google-drive-data-folder'
import { COPY, createGoogleDriveIncoming, HASH, PATH, PLACE } from './google-drive-incoming'

/** Google asks for no more than about 3 writes a second per account, and
 *  the sync itself comes first. */
export const GOOGLE_DRIVE_COPY_WRITES = 2
const CONCURRENCY = 4
/** Two devices claiming at once: wait this long, then see whose claim stayed. */
const CLAIM_SETTLE_MS = 1_500

/** Said in Settings when the picked folder is one of Zotly's own. */
export const GOOGLE_DRIVE_COPY_INSIDE_DATA =
  'The folder picked here is inside Zotly’s own sync data, so no readable copy is kept in it. Disconnect and pick the folder above it to get one.'

/** The bare type: Drive keeps it as the file's `mimeType`. A Google type would
 *  have Drive convert the file instead of keeping it. */
function driveType(file: S3SyncIndexFile): string {
  const type = contentTypeFor(file).split(';')[0]
  return type.startsWith('application/vnd.google-apps') ? 'application/octet-stream' : type
}

export class GoogleDriveCopyUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GoogleDriveCopyUnavailableError'
  }
}

export function createGoogleDriveReadableCopyStore(options: {
  client: GoogleDriveClient
  pickedFolderId: string
  folderName: string | null
  vaultId: string
  /** Stands for the sign-in; with it, files people add or edit in the folder
   *  come back into the vault (google-drive-incoming.ts). */
  source?: string
  sleep?: (ms: number) => Promise<void>
}): ReadableCopyStore {
  const { client, pickedFolderId: root, vaultId } = options
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  /** Folder path ('' for the picked one) -> id, as last seen. */
  const folders = new Map<string, Promise<string | null>>()
  /** Folders something was taken out of since the last tidy. */
  const left = new Set<string>()
  let recordFolder: string | null = null
  let checked = false

  const literal = googleDriveQueryLiteral
  const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
  const folderOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
  const placeOf = async (parent: string, name: string): Promise<string> => `${parent}:${(await sha256Hex(name)).slice(0, 16)}`

  async function childFolder(parent: string, name: string): Promise<GoogleDriveFile | null> {
    const isFolder = `mimeType = '${GOOGLE_DRIVE_FOLDER_MIME}'`
    const found = await client.listAll([`${literal(parent)} in parents`, `name = ${literal(name)}`, 'trashed = false', isFolder].join(' and '))
    // Drive compares names without case; a vault's folders are told apart by
    // it, but one that only differs in case is the same folder on most disks.
    const exact = found.filter((folder) => folder.name === name).sort(byCreation)[0]
    if (exact) return exact
    // The same name can be spelled in two ways in Unicode: a folder made on a
    // Mac has its accents as separate characters.
    const spelled = /[^\x00-\x7f]/.test(name) ? await client.listAll([`${literal(parent)} in parents`, 'trashed = false', isFolder].join(' and ')) : []
    return (
      spelled.filter((folder) => folder.name.normalize('NFC') === name).sort(byCreation)[0] ??
      found.filter((folder) => folder.name.toLowerCase() === name.toLowerCase()).sort(byCreation)[0] ??
      null
    )
  }

  function folder(path: string, create: boolean): Promise<string | null> {
    if (!path) return Promise.resolve(root)
    const known = folders.get(path)
    if (known) return known.then((id) => id ?? (create ? make() : null))
    return create ? make() : remember(look())

    function remember(lookup: Promise<string | null>): Promise<string | null> {
      folders.set(path, lookup)
      lookup.catch(() => folders.delete(path))
      return lookup
    }
    async function look(): Promise<string | null> {
      const parent = await folder(folderOf(path), false)
      return parent ? (await childFolder(parent, nameOf(path)))?.id ?? null : null
    }
    function make(): Promise<string | null> {
      return remember(
        (async () => {
          const parent = (await folder(folderOf(path), true))!
          const found = await childFolder(parent, nameOf(path))
          if (found) return found.id
          const made = await client.createFolder(nameOf(path), parent, { [COPY]: root })
          const winner = (await childFolder(parent, nameOf(path))) ?? made
          if (winner.id !== made.id) await client.updateFile(made.id, { trashed: true }).catch(() => undefined)
          return winner.id
        })()
      )
    }
  }

  async function entryOf(file: GoogleDriveFile): Promise<ReadableCopyEntry | null> {
    const marks = file.properties ?? {}
    if (file.mimeType === GOOGLE_DRIVE_FOLDER_MIME || file.trashed || marks[COPY] !== root || !marks[PATH] || !marks[HASH]) return null
    const parent = file.parents?.[0] ?? ''
    if (marks[PLACE] !== (await placeOf(parent, file.name))) return null
    return {
      key: marks[PATH],
      path: null,
      sha256: marks[HASH],
      edited: !!file.sha256Checksum && file.sha256Checksum !== marks[HASH],
      ref: file
    }
  }

  /** The file as it is now, when it still is what `entry` says. */
  async function still(entry: ReadableCopyEntry): Promise<GoogleDriveFile | null> {
    const file = await client.file((entry.ref as GoogleDriveFile).id, GOOGLE_DRIVE_MARKED_FIELDS)
    const now = file ? await entryOf(file) : null
    if (!file || !now || now.key !== entry.key || now.sha256 !== entry.sha256 || now.edited) return null
    if (!file.sha256Checksum) {
      // Drive has not said what the file holds: see for ourselves, rather
      // than write over someone's edit.
      const bytes = await client.download(file.id)
      if (!bytes || (await sha256Hex(bytes)) !== now.sha256) return null
    }
    return file
  }

  async function made(file: GoogleDriveFile): Promise<ReadableCopyEntry> {
    return (await entryOf(file))!
  }

  /** `.zotly/vaults/<id>`, where the vault's log is. */
  async function vaultFolder(): Promise<string> {
    if (recordFolder) return recordFolder
    const data = await findGoogleDriveDataFolder(client, root)
    const vaults = data ? await childFolder(data.id, 'vaults') : null
    const own = vaults ? await childFolder(vaults.id, vaultId) : null
    if (!own) throw new Error('Zotly’s sync data is not in this Drive folder any more.')
    recordFolder = own.id
    return own.id
  }

  async function recordFiles(): Promise<GoogleDriveFile[]> {
    return (
      await client.listAll([`${literal(await vaultFolder())} in parents`, `name = 'copy.json'`, 'trashed = false'].join(' and '))
    ).sort(byCreation)
  }

  async function check(): Promise<void> {
    if (checked) return
    if (await isGoogleDriveSyncDataFolder(client, root)) throw new GoogleDriveCopyUnavailableError(GOOGLE_DRIVE_COPY_INSIDE_DATA)
    checked = true
  }

  function refuses(path: string): string | null {
    const top = path.split('/')[0].toLowerCase()
    return top === GOOGLE_DRIVE_DATA_FOLDER || top === GOOGLE_DRIVE_DATA_FOLDER_KEY
      ? 'Zotly keeps its own data under that name in the Drive folder.'
      : null
  }

  return {
    ...(options.source
      ? {
          incoming: createGoogleDriveIncoming({
            client,
            root,
            source: options.source,
            keyOf: readableCopyKey,
            // A layout file each device keeps for itself never comes back in.
            belongs: (path) => belongsInReadableCopy(path) && !syncTargetSkipsPath(path),
            refuses,
            folder,
            placeOf,
            check,
            foldersChanged: () => folders.clear(),
            contentType: driveType
          })
        }
      : {}),

    location: options.folderName ? `the folder ${options.folderName}` : 'your Drive folder',
    concurrency: CONCURRENCY,
    listsEverything: true,

    async entries(_paths, wanted) {
      const files = await client.listAll(
        [`properties has { key='${COPY}' and value=${literal(root)} }`, 'trashed = false', `mimeType != '${GOOGLE_DRIVE_FOLDER_MIME}'`].join(' and '),
        undefined,
        GOOGLE_DRIVE_MARKED_FIELDS
      )
      const pathOf = new Map<string, string>()
      for (const path of wanted.keys()) pathOf.set(await readableCopyKey(path), path)
      const out: ReadableCopyEntry[] = []
      for (const file of files.sort(byCreation)) {
        const entry = await entryOf(file)
        if (!entry) continue
        const path = pathOf.get(entry.key)
        if (path !== undefined) {
          // In a folder that was since renamed or moved by hand: that one is
          // theirs now, and the note gets a file in its right place again.
          if ((await folder(folderOf(path), false)) !== file.parents?.[0]) continue
          entry.path = path
        }
        out.push(entry)
      }
      return out
    },

    async create(file, key, bytes) {
      const parent = (await folder(folderOf(file.path), true))!
      const name = nameOf(file.path)
      // Drive lets two files share a name, so one already there that Zotly
      // did not write stays as it is, beside this one.
      return await made(
        await client.createFile(name, parent, bytes, driveType(file), {
          [COPY]: root,
          [PATH]: key,
          [HASH]: file.sha256,
          [PLACE]: await placeOf(parent, name)
        })
      )
    },

    async replace(entry, file: S3SyncIndexFile, bytes) {
      const current = await still(entry)
      if (!current) return 'changed'
      return await made(await client.replaceFile(current.id, bytes, driveType(file), { properties: { [HASH]: file.sha256 } }))
    },

    async move(entry, file, key) {
      const current = await still(entry)
      if (!current) return 'changed'
      const from = current.parents![0]
      const to = (await folder(folderOf(file.path), true))!
      const name = nameOf(file.path)
      const moved = await client.updateFile(
        current.id,
        { name, properties: { [PATH]: key, [PLACE]: await placeOf(to, name) } },
        { from, to }
      )
      if (from !== to) left.add(from)
      return await made(moved)
    },

    async remove(entry) {
      const current = await still(entry)
      if (!current) return 'changed'
      await client.updateFile(current.id, { trashed: true })
      left.add(current.parents![0])
      return 'removed'
    },

    async tidy() {
      const looking = [...left]
      left.clear()
      while (looking.length) {
        const id = looking.pop()!
        if (id === root) continue
        const found = await client.file(id, GOOGLE_DRIVE_MARKED_FIELDS)
        if (!found || found.trashed || found.properties?.[COPY] !== root) continue
        if (await client.first(`${literal(id)} in parents and trashed = false`, 'name')) continue
        await client.updateFile(id, { trashed: true })
        for (const [path, known] of [...folders]) if ((await known.catch(() => null)) === id) folders.delete(path)
        if (found.parents?.[0]) looking.push(found.parents[0])
      }
    },

    forget() {
      folders.clear()
      left.clear()
      recordFolder = null
    },

    refuses,

    isRefusal(error) {
      return error instanceof GoogleDriveRequestError && error.status === 400
    },

    async readRecord() {
      await check()
      const file = (await recordFiles())[0]
      const body = file ? await client.download(file.id) : null
      if (!file || !body) return null
      let value: unknown = null
      try {
        value = JSON.parse(new TextDecoder().decode(body))
      } catch {
        // Unreadable: write a new one over it.
      }
      return { value, tag: file.id }
    },

    async writeRecord(value: ReadableCopyRecord, tag) {
      const body = new TextEncoder().encode(JSON.stringify(value))
      let id = tag
      if (id) await client.replaceFile(id, body, 'application/json')
      else id = (await client.createFile('copy.json', await vaultFolder(), body, 'application/json')).id
      // Drive has no "only if unchanged": after a claim, see whose stayed.
      if (value.lease) {
        await sleep(CLAIM_SETTLE_MS)
        const first = (await recordFiles())[0]
        const there = first ? await client.download(first.id) : null
        let nonce: unknown = null
        try {
          nonce = there ? (JSON.parse(new TextDecoder().decode(there)) as { nonce?: unknown }).nonce : null
        } catch {
          // Someone else is writing it.
        }
        if (nonce !== value.nonce) {
          if (!tag && first?.id !== id) await client.updateFile(id, { trashed: true }).catch(() => undefined)
          throw new ReadableCopyBusyError()
        }
      }
      return id
    }
  }
}
