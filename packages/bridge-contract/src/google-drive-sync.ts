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

import type {
  S3SyncConflictChoice,
  S3SyncConflictPreview,
  S3SyncConflictSummary,
  S3SyncProgress,
  S3SyncRunResult,
  SyncCopyStatus
} from './s3-sync.js'

export type GoogleDriveSyncConflictChoice = S3SyncConflictChoice
export type GoogleDriveSyncConflictPreview = S3SyncConflictPreview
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
  /** The readable copy of the vault's files in the picked folder. */
  copy?: SyncCopyStatus | null
  conflicts: S3SyncConflictSummary[]
}

/** A vault already in a Drive folder, which another device made. */
export interface GoogleDriveSyncVault {
  id: string
  name: string
  createdAt: string | null
}

export interface GoogleDriveSyncConnectInput {
  folderId: string
  /** Names the vault only when this device is the first to sync the folder;
   *  a folder that already syncs keeps its own vault, whatever this is. */
  vaultName?: string
}
