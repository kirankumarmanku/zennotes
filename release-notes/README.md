# Release notes

The notes on each Zotly Mac release.

- A release lists what changed since the last zotly-mac-v* release, one line per commit on main, so a commit's first line should say what changed in plain words.
- To write a release's notes by hand, add `zotly-mac/<tag>.md` (for example `zotly-mac/zotly-mac-v2.98.2008-2008.md`). A build whose tag has a file uses it. Pushing a file for a release that is already published rewrites that release's notes (.github/workflows/zotly-release-notes.yml) without starting a new build.
- The line about signing is added to every release, so leave it out of the file.
