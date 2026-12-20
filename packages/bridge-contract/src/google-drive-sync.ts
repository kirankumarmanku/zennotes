/**
 * Sync a local vault with a folder in the person's Google Drive, beside (or
 * instead of) S3 sync. The folder holds the same change log a bucket holds
 * (shared-domain google-drive-object-store.ts), so a vault can sync with a
 * bucket and a Drive folder at once: each run brings the other target's
 * changes along through the vault on this device.
 *
 * The refresh token goes to the host once and stays in the system's secure
 * storage; the renderer hears only which account is signed in.
 */

import type { S3SyncConflictChoice, S3SyncConflictSummary, S3SyncProgress, S3SyncRunResult } from './s3-sync.js'

export type GoogleDriveSyncConflictChoice = S3SyncConflictChoice
export type GoogleDriveSyncRunResult = S3SyncRunResult

export interface GoogleDriveFolder {
  id: string
  name: string
}

export interface GoogleDriveSyncStatus {
  /** False when this window or build cannot use Drive sync, with the reason. */
  available: boolean
  unavailableReason: string | null
  /** Signed in to Google for this vault. */
  signedIn: boolean
  account: string | null
  /** A folder is chosen and the vault syncs with it. */
  configured: boolean
  folderId: string | null
  folderName: string | null
  vaultName: string | null
  /** A sign-in page is open, waiting for Google to send the person back. */
  signInPending: boolean
  canStoreSecurely: boolean
  device?: string
  lastSyncedAt: number | null
  lastError: string | null
  syncing: boolean
  progress?: S3SyncProgress | null
  syncingSince?: number | null
  conflicts: S3SyncConflictSummary[]
  /** Other vaults in the same Drive folder. Notes pass only between devices
   *  that sync the same vault, so Settings warns when this is not empty. */
  otherVaults?: string[]
}

/** A vault already in a Drive folder, which another device made. */
export interface GoogleDriveSyncVault {
  id: string
  name: string
  createdAt: string | null
}

export interface GoogleDriveSyncConnectInput {
  folderId: string
  /** The vault's name inside the folder. Devices that use the same name share it. */
  vaultName: string
}
