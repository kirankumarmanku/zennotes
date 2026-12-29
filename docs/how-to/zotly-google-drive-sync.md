# Zotly: set up Google Drive sync

Google Drive sync lets a vault sync with a folder in your Google Drive, on its
own or beside S3 sync. It needs a Google Cloud project of your own, with two
OAuth clients: one for the Mac app and one for the iPhone app. Until the
clients are in the builds, Settings → Google Drive sync says it is not set up
in this build.

## 1. The Google Cloud project

1. Open <https://console.cloud.google.com/> and create a project, e.g. "Zotly".
2. APIs & Services → Library → **Google Drive API** → Enable.
3. Google Auth Platform → Get started (the OAuth consent screen):
   - App name: Zotly. User support email and developer contact: your address.
   - Audience: **External**.
4. Data access → Add or remove scopes → add
   `https://www.googleapis.com/auth/drive` (listed as "See, edit, create and
   delete all of your Google Drive files"). Save.
   Zotly needs full Drive access because you pick an existing folder: the
   narrower `drive.file` scope only reaches folders Google's web Picker hands
   over, and that Picker does not run on phones.
5. Audience → **Publish app** → In production. Leave it unverified.
   - In production, a sign-in lasts until you sign out or revoke it. In
     Testing it would end every 7 days.
   - Because the app is unverified and asks for full Drive access, Google
     shows "Google hasn't verified this app" when you sign in. Press
     Advanced → Go to Zotly (unsafe). That is expected for a personal app,
     and an unverified app can have up to 100 users.

## 2. The two OAuth clients

Google Auth Platform → Clients → Create client:

1. Application type **Desktop app**, name "Zotly Mac". Copy the client ID
   and the client secret. Google treats a desktop client's secret as not
   confidential; it still goes in a GitHub secret rather than in the code.
2. Application type **iOS**, name "Zotly iPhone", bundle ID
   `com.kirankumarmanku.ZotlyiOS`. Copy the client ID. iOS clients have no
   secret.

## 3. GitHub

In **kirankumarmanku/zennotes** → Settings → Secrets and variables → Actions:

- Variables → New repository variable `ZOTLY_GOOGLE_MAC_CLIENT_ID` = the Mac client ID.
- Secrets → New repository secret `ZOTLY_GOOGLE_MAC_CLIENT_SECRET` = the Mac client secret.

In **kirankumarmanku/zennotesios** → Settings → Secrets and variables → Actions:

- Variables → New repository variable `ZOTLY_GOOGLE_IOS_CLIENT_ID` = the iPhone client ID.

The next Zotly Mac build (zotly-mac.yml) and TestFlight build
(testflight.yml) pick them up. The iPhone build also adds the client's
reversed ID (`com.googleusercontent.apps.<id>`) to the app's URL schemes,
which is how Google sends you back to the app after you sign in.

## 4. Using it

Settings → Google Drive sync → Sign in with Google. Google opens in your
browser (Safari on the iPhone). After you allow access, pick a folder and
press Sync with *folder*.

The folder is the vault: every device that picks it syncs the same notes,
whatever each device calls its vault. `.zotly/folder.json` names the one vault
the folder holds. A folder that already held more than one vault (set up by
builds before this record) syncs the one changed most recently, and a device
on another moves to it on its next sync: notes it left unchanged take the
folder's version, notes it changed are sent, and only a note changed on both
sides asks you to pick. The other vault stays in the folder untouched.

### What is in the folder

```
<the folder you picked>/
  Inbox/plan.md       your own folders and notes
  assets/photo.png
  .zotly/             Zotly's sync data: the change log, file bytes and snapshots
```

This is how Obsidian and git lay out a folder too: your files as they are, and
one folder with a dot in front for the app.

After a sync, edits, renames, moves and deletes in Zotly reach the folder
within about a minute; the app's own settings (`.zennotes/`) are left out.

### Adding and editing files in Drive

Files you add or edit in the folder come into Zotly, and from there to every
device. A device with Zotly open looks for changes in the folder about once a
minute and takes them in on its next sync, so allow up to three minutes.

- **Edit a file:** its note takes the new text. If the note also changed in
  Zotly since the file was written, neither side is touched: it shows up under
  "Notes changed in two places", with both versions to compare.
- **Add a file:** it becomes a note or an attachment, in the same folder. New
  folders come along, and so do files that were in the folder before you
  connected it. From then on the file follows its note: rename or delete the
  note in Zotly and the file is renamed, or goes to Drive's trash.
- **Rename or move a file or folder:** its notes move the same way. Links to
  them in other notes are not rewritten. A copy you make in Drive becomes a
  new note.
- **Delete a file:** the note stays, and Zotly puts the file back within a
  day. Delete notes in Zotly.
- **Edit a file whose note was deleted or renamed in Zotly at the same time:**
  your edit comes in as a note under the file's name.

What stays in Drive only, named in Settings where it matters: Google Docs,
Sheets and Slides (they have no file to bring in), names with
`: * ? " < > |` or a slash, files this Google account may not change, files
over 100 MB (over 20 MiB on a phone, which leaves them to a computer), and
system leftovers such as `.DS_Store`. A folder inside that is another vault's
own Drive folder is left alone.

What Zotly removes from the folder goes to Drive's trash for 30 days, and
Drive keeps earlier versions of a file Zotly rewrites (File information →
Version history).

The first copy of a large vault takes a while, because Google takes only a few
new files a second: about half an hour for 4,000 files. It runs in the background while
Zotly is open, sync goes on meanwhile, and it carries on where it stopped. A
phone copies up to a hundred files a minute and leaves files over 20 MiB to a
computer, so open Zotly on the Mac first.

Leave `.zotly` to Zotly: changing files inside it breaks sync.

### If the folder has a folder named `zotly`

Builds before the readable copy kept the sync data in `zotly`. The first
device with a newer build renames it to `.zotly`; nothing is copied or sent
again. A small folder named `zotly` stays in its place, with none of your
notes in it. It makes a device that still has an older build stop with
"Update-Zotly-on-this-device" instead of starting a second vault; notes
written there wait on that device and sync once it is updated. When every
device has the new build, you can delete `zotly`.

With S3 and Drive both on, the device runs one after the other, and each run
carries the other's changes along. A note changed in both places since the
last run shows up under "Notes changed in two places" with the usual choices.
