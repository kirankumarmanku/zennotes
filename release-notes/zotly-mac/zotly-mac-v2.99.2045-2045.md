## Fixes

- **Home tasks:** Home no longer stays on "Loading tasks…" when the vault's name changes while tasks are loading, for example when the phone syncs its vault settings in.
- **Big or cloud-drive vaults:** loading tasks now reads a few notes at a time instead of the whole vault at once, so opening the vault, saving notes and new notes don't wait behind it. This matters most for a vault inside OneDrive or another cloud drive that fetches files on demand.
- **Paused new notes:** when a file operation hasn't finished after 15 seconds, the message now says new notes are paused and offers Quit. Reopening clears it, where reloading the window could leave it blank.
