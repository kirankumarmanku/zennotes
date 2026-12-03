#!/usr/bin/env node
// The version a Zotly Mac build carries: package.json's major.minor with the
// build number (the commit count) as the patch, so every build is higher
// than the one before and the in-app updater offers each push to main.
// An upstream merge that raises major or minor still moves the version up.
//
//   node tooling/scripts/zotly-mac-version.mjs <package version> <build number>
//
// ZOTLY_VERSION, when set, is used as it is.

export function zotlyMacVersion(packageVersion, buildNumber) {
  const match = /^(\d+)\.(\d+)\./.exec(String(packageVersion))
  if (!match) throw new Error(`Not a version: ${packageVersion}`)
  const build = String(buildNumber)
  if (!/^\d+$/.test(build)) throw new Error(`Not a build number: ${buildNumber}`)
  return `${match[1]}.${match[2]}.${Number(build)}`
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [packageVersion, buildNumber] = process.argv.slice(2)
  try {
    process.stdout.write(`${process.env.ZOTLY_VERSION || zotlyMacVersion(packageVersion, buildNumber)}\n`)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}
