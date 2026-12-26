/**
 * Zotly's own folder inside the Google Drive folder a vault syncs with:
 * `.zotly`, beside the readable notes, the way Obsidian keeps `.obsidian`
 * and git keeps `.git`.
 *
 * It was called `zotly` before the readable copy came. The first device with
 * this build renames it. Drive renames a folder in place: its id and all it
 * holds stay as they are, so a device in the middle of a sync carries on
 * writing to the same files.
 *
 * What a rename could break is a device still on an older build. It looks
 * for a folder named `zotly`, and finding none it would start a second,
 * separate vault there (and the oldest builds would read the empty vault as
 * every note deleted). So a stand-in takes the old name before the real
 * folder gives it up: a small folder `zotly` with the same `folder.json` and
 * `vault.json`, and a snapshot file older builds cannot read. They stop with
 * an error that asks for the update, change nothing on either side, and go
 * on from where they were once updated. For a moment both folders are named
 * `zotly`; older builds go by the one created first, the real one.
 *
 * The folder is known by a mark (a Drive file property) before its name, so
 * it is still found if the person renames it.
 */

import {
  byCreation,
  GOOGLE_DRIVE_FOLDER_MIME,
  GOOGLE_DRIVE_MARKED_FIELDS,
  googleDriveQueryLiteral,
  type GoogleDriveClient,
  type GoogleDriveFile
} from './google-drive-object-store'

/** The folder's name on Drive. */
export const GOOGLE_DRIVE_DATA_FOLDER = '.zotly'
/** What older builds call it, and what it is called in every store key. */
export const GOOGLE_DRIVE_DATA_FOLDER_KEY = 'zotly'

const ROLE = 'zotlyRole'
const ROLE_DATA = 'data'
/** A stand-in being filled, and one that is ready. */
const ROLE_FILLING = 'moving'
const ROLE_STAND_IN = 'moved'
/** An unfinished stand-in this old was left by a device that stopped. */
const FILLING_STALE_MS = 10 * 60_000
/** Its name ends up in the older build's error message. */
const STOP_SNAPSHOT = 'Update-Zotly-on-this-device.json'
const EXPLANATION = 'Safe-to-delete-once-every-device-has-the-new-Zotly.txt'

function foldersIn(client: GoogleDriveClient, parent: string): Promise<GoogleDriveFile[]> {
  return client.listAll(
    [`${googleDriveQueryLiteral(parent)} in parents`, 'trashed = false', `mimeType = '${GOOGLE_DRIVE_FOLDER_MIME}'`].join(' and '),
    undefined,
    GOOGLE_DRIVE_MARKED_FIELDS
  )
}

function childrenNamed(client: GoogleDriveClient, parent: string, name: string): Promise<GoogleDriveFile[]> {
  return client
    .listAll([`${googleDriveQueryLiteral(parent)} in parents`, `name = ${googleDriveQueryLiteral(name)}`, 'trashed = false'].join(' and '))
    // Drive compares names without case.
    .then((found) => found.filter((file) => file.name === name).sort(byCreation))
}

/** Zotly's folder among a picked folder's own, or null when it has none. */
async function pick(client: GoogleDriveClient, folders: GoogleDriveFile[]): Promise<GoogleDriveFile | null> {
  const sorted = [...folders].sort(byCreation)
  const role = (file: GoogleDriveFile) => file.properties?.[ROLE]
  const current = sorted.find((file) => role(file) === ROLE_DATA) ?? sorted.find((file) => file.name === GOOGLE_DRIVE_DATA_FOLDER)
  if (current) return current
  for (const file of sorted) {
    if (file.name !== GOOGLE_DRIVE_DATA_FOLDER_KEY || role(file)) continue
    // A folder of the person's own can be called "zotly" too.
    if ((await childrenNamed(client, file.id, 'vaults')).length || (await childrenNamed(client, file.id, 'folder.json')).length) return file
  }
  return null
}

export async function findGoogleDriveDataFolder(client: GoogleDriveClient, picked: string): Promise<GoogleDriveFile | null> {
  return pick(client, await foldersIn(client, picked))
}

/** Zotly's folder in a picked one, made when there is none yet. */
export async function ensureGoogleDriveDataFolder(client: GoogleDriveClient, picked: string): Promise<string> {
  const existing = await findGoogleDriveDataFolder(client, picked)
  if (existing) return existing.id
  const made = await client.createFolder(GOOGLE_DRIVE_DATA_FOLDER, picked, { [ROLE]: ROLE_DATA })
  // Two devices can make it at the same moment: both use the earlier one,
  // and the later, still empty one goes.
  const winner = (await findGoogleDriveDataFolder(client, picked)) ?? made
  if (winner.id !== made.id) await client.delete(made.id).catch(() => undefined)
  return winner.id
}

/** Whether this picked folder is itself part of some vault's sync data. */
export async function isGoogleDriveSyncDataFolder(client: GoogleDriveClient, picked: string): Promise<boolean> {
  const [vault, log] = await Promise.all([childrenNamed(client, picked, 'vault.json'), childrenNamed(client, picked, 'log')])
  if (vault.length && log.some((file) => file.mimeType === GOOGLE_DRIVE_FOLDER_MIME)) return true
  return (await childrenNamed(client, picked, 'folder.json')).length > 0 && (await childrenNamed(client, picked, 'vaults')).length > 0
}

/**
 * Give Zotly's folder its new name, if it still has the old one. Returns the
 * folder, or null when the picked folder has none yet. A rename Drive refuses
 * leaves everything as it was: the folder works under either name.
 */
export async function settleGoogleDriveDataFolder(
  client: GoogleDriveClient,
  picked: string,
  now: () => number = Date.now
): Promise<GoogleDriveFile | null> {
  const folders = await foldersIn(client, picked)
  const current = await pick(client, folders)
  if (!current || current.name !== GOOGLE_DRIVE_DATA_FOLDER_KEY || current.properties?.[ROLE] === ROLE_DATA) return current
  const vaultsFolder = (await childrenNamed(client, current.id, 'vaults')).find((file) => file.mimeType === GOOGLE_DRIVE_FOLDER_MIME)
  const record = (await childrenNamed(client, current.id, 'folder.json'))[0] ?? null

  for (const folder of folders) {
    if (folder.properties?.[ROLE] === ROLE_FILLING && Date.parse(folder.createdTime) < now() - FILLING_STALE_MS) {
      await trash(client, folder.id)
    }
  }
  let standIn: string | null = null
  try {
    standIn =
      folders.filter((folder) => folder.properties?.[ROLE] === ROLE_STAND_IN).sort(byCreation)[0]?.id ??
      (await makeStandIn(client, picked, record, vaultsFolder ?? null))
    await client.updateFile(current.id, { name: GOOGLE_DRIVE_DATA_FOLDER, properties: { [ROLE]: ROLE_DATA } })
  } catch (error) {
    // The answer can be lost after Drive did it: go by what is there.
    const after = await findGoogleDriveDataFolder(client, picked).catch(() => null)
    if (after?.id === current.id && after.properties?.[ROLE] === ROLE_DATA) return after
    if (standIn) await trash(client, standIn)
    throw error
  }
  // Two devices renaming at once each made a stand-in: one is enough.
  const extra = (await foldersIn(client, picked)).filter((folder) => folder.properties?.[ROLE] === ROLE_STAND_IN).sort(byCreation).slice(1)
  for (const folder of extra) await trash(client, folder.id)
  return { ...current, name: GOOGLE_DRIVE_DATA_FOLDER, properties: { ...current.properties, [ROLE]: ROLE_DATA } }
}

async function trash(client: GoogleDriveClient, id: string): Promise<void> {
  await client.updateFile(id, { trashed: true }).catch(() => undefined)
}

async function makeStandIn(
  client: GoogleDriveClient,
  picked: string,
  record: GoogleDriveFile | null,
  vaultsFolder: GoogleDriveFile | null
): Promise<string> {
  const text = (value: string) => new TextEncoder().encode(value)
  const standIn = await client.createFolder(GOOGLE_DRIVE_DATA_FOLDER_KEY, picked, { [ROLE]: ROLE_FILLING })
  try {
    const vaults = await client.createFolder('vaults', standIn.id)
    for (const vault of vaultsFolder ? await foldersIn(client, vaultsFolder.id) : []) {
      const info = (await childrenNamed(client, vault.id, 'vault.json'))[0]
      const body = info ? await client.download(info.id) : null
      if (!body) continue
      const folder = await client.createFolder(vault.name, vaults.id)
      const snapshots = await client.createFolder('snapshots', folder.id)
      await client.createFile(
        STOP_SNAPSHOT,
        snapshots.id,
        text('Zotly keeps this vault in the folder .zotly now. Update Zotly on this device to go on syncing.\n'),
        'application/json'
      )
      // The same file, so an updated device finds the vault it knows.
      await client.createFile('vault.json', folder.id, body, 'application/json')
    }
    const recordBody = record ? await client.download(record.id) : null
    if (recordBody) await client.createFile('folder.json', standIn.id, recordBody, 'application/json')
    await client.createFile(
      EXPLANATION,
      standIn.id,
      text(
        'Zotly now keeps its sync data in the folder .zotly beside this one.\n\n' +
          'This folder only tells a device with an older Zotly to update. None of your notes are in it.\n' +
          'Once every device has the new Zotly, you can delete it.\n'
      ),
      'text/plain'
    )
    await client.updateFile(standIn.id, { properties: { [ROLE]: ROLE_STAND_IN } })
    return standIn.id
  } catch (error) {
    await trash(client, standIn.id)
    throw error
  }
}
