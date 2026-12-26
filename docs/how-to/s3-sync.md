# Sync a vault through your own S3 bucket

Zotly can sync a vault through an S3 bucket you own, with no server in between.
Each device runs the same sync engine as ZenNotes Cloud; the bucket holds an
append-only change log, the file bytes and periodic snapshots
(`packages/shared-domain/src/s3-sync-remote.ts` describes the layout).

## What is in the bucket

Inside the folder you name in Settings (`zotly/` by default):

```
zotly/
  notes/<vault>/      your folders and notes, to read: Inbox/plan.md, assets/photo.png, ...
  vaults/<vault>/     Zotly's sync data: the change log, file bytes and snapshots
```

`<vault>` is the vault name from Settings in lower case with hyphens, so
"Personal 2" is `personal-2`.

`notes/` is a one-way copy. After a sync, renames, edits and deletes in Zotly
reach it within about a minute; the app's own settings (`.zennotes/`) are left out. Edits
made in the bucket don't come back into Zotly. Zotly only ever replaces or
removes files there that it wrote itself: each carries the metadata
`x-amz-meta-zotly-copy`, and a file without it is left alone, whatever its
name. A copy that fails never stops a sync; Settings, S3 sync says how far it
is, and names the files it could not copy or remove.

In Google Drive the sync data sits in a folder called `.zotly`. In a bucket it
stays in `vaults/`: S3 cannot rename a folder, only copy every object and
delete the old ones, and a device still using the old name would split off.

## What the bucket needs

- **Conditional writes.** Sync claims each log entry with `If-None-Match: *`.
  Amazon S3 supports this; check any S3-compatible service before using it.
- **Versioning is not required.** Log entries and blobs are never overwritten.
- **Keep the log.** Don't add a lifecycle rule that expires `log/` or `blobs/`
  objects yet; pruning is not implemented.

## Least-privilege IAM policy for one device

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::YOUR-BUCKET/zotly/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::YOUR-BUCKET",
      "Condition": { "StringLike": { "s3:prefix": "zotly/*" } }
    },
    {
      "Effect": "Allow",
      "Action": "s3:DeleteObject",
      "Resource": "arn:aws:s3:::YOUR-BUCKET/zotly/notes/*"
    }
  ]
}
```

`s3:DeleteObject` is only for the readable copy, and only under `notes/`:
sync itself never deletes objects. Without it everything still syncs and new
and edited notes still reach the copy, but the old file of a renamed or
deleted note stays there. Settings lists those files, and Zotly clears them
within an hour of the permission being added.

## Turning it on in the desktop app

Open Settings, then Vault, then S3 sync. Fill in the bucket, region, folder
in the bucket (`zotly/` by default) and a vault name, then the access key ID
and secret, and press Connect and sync. Leave the endpoint empty for Amazon
S3; for Cloudflare R2 or MinIO put the service address there.

On a second computer, open the vault folder you want to fill and use the
same bucket, folder and vault name. A note already on both computers with
different text is held until you pick a version on that page: keep this
computer's, use the bucket's, or keep both.

The secret key is kept in the system keychain (or Electron's safeStorage
where there is no keychain), never in `settings.json`. A vault syncs with
either ZenNotes Cloud or S3, not both.

## Large files

Files of any size sync, including attachments over 5 MiB such as PDFs. For the
readable copy, a phone leaves files over 20 MiB to a computer.

The desktop app does not hold a file over 5 MiB in memory while it scans the
vault: the scan records only the file's length and SHA-256 and remembers, on
this computer only, which file they came from. Just before an upload, S3 sync
reads that file again and checks that its length and SHA-256 still match the
scan. Only the verified bytes are uploaded, to `blobs/<sha256>`, and only after
that blob is written is the log entry that names it written. The file's path
on this computer is never part of what goes to the bucket or to other devices.

If the file changed between the scan and the upload (it was saved again,
replaced or removed), the run stops before it writes any blob or log entry
and says:

> This file changed while ZenNotes was preparing it for S3 sync. Sync again
> to use the latest version.

Syncing again scans the file as it is now and uploads that version. Nothing
is skipped silently and the hash check is never turned off.

Each unique SHA-256 in a sync request is read and checked once. If another
device claims the next log entry first and the request is retried, the same
verified bytes are reused instead of reading the file again. The phones send
every file inline, so they use the default decoding and nothing changes for
them.

Tests: `packages/shared-domain/src/s3-sync-remote.test.ts` (resolved bytes
stored under their hash, one read per hash, nothing written on a mismatch,
bytes reused after a lost log race, small UTF-8 and base64 uploads without a
resolver) and `apps/desktop/src/main/s3-sync/service.test.ts` (a generated
6 MiB binary file uploads and a second computer downloads the same bytes, a
file changed after the scan is refused with nothing written, and the desktop
resolver's length, hash and missing-file checks).

## Status

Done: the S3 sync remote and its client (`packages/shared-domain`), the
desktop service (`apps/desktop/src/main/s3-sync/`), keychain storage and the
settings page, with tests for two computers syncing, for both kinds of
conflict and for files over 5 MiB. Not done yet: syncing on a timer or on save (it runs on Connect and
Sync now), end-to-end encryption of the bucket, and the iOS shell.
