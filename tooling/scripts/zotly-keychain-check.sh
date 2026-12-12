#!/bin/bash
# Starts signed Zotly Mac builds against a throwaway keychain and checks that
# none of them stops on a keychain password prompt
# (.github/workflows/zotly-keychain-check.yml, GitHub's own Macs only).
#
#   zotly-keychain-check.sh <A.app> <B.app> [<released.app>]
#
# A and B are two builds of this commit with different build numbers, signed
# with the Developer ID, so B starting after A is an update. The keychain
# holds a "ZenNotes Safe Storage" item made by another program (the security
# tool), as on a Mac where upstream ZenNotes or a dev run made it first.
# Prints PASS/FAIL lines and always exits 0; the log is the result.
set -uo pipefail

A="$1"
B="$2"
RELEASED="${3:-}"
T="${RUNNER_TEMP:-/tmp}/zotly-keychain-check"
rm -rf "$T"
mkdir -p "$T"
KC="$T/zotly-test.keychain-db"
KCPW="zotly-test-keychain"
OLDPW="shared-key-$(uuidgen)"
OLD_ITEM="ZenNotes Safe Storage"
NEW_ITEM="Zotly ZenNotes Safe Storage"
TEAM="$(codesign -dv "$A" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
S3_PLAIN="aws-secret-for-the-test"
CAL_PLAIN="https://calendar.example/private-test.ics"
hash12() { printf '%s' "$1" | shasum -a 256 | cut -c1-12; }
S3_HASH="$(hash12 "$S3_PLAIN")"
CAL_HASH="$(hash12 "$CAL_PLAIN")"
RESULTS=()
pass() { RESULTS+=("PASS $*"); echo "PASS $*"; }
fail() { RESULTS+=("FAIL $*"); echo "FAIL $*"; }

echo "Team: $TEAM"
for app in "$A" "$B" ${RELEASED:+"$RELEASED"}; do
  /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' -c 'Print :CFBundleVersion' "$app/Contents/Info.plist"
  codesign -d -r- "$app" 2>&1 | grep designated
done

security create-keychain -p "$KCPW" "$KC"
security set-keychain-settings "$KC"
security unlock-keychain -p "$KCPW" "$KC"
ORIGINAL_LIST="$(security list-keychains -d user | tr -d '"')"
# shellcheck disable=SC2086
security list-keychains -d user -s "$KC" $ORIGINAL_LIST
security default-keychain -d user -s "$KC"
security list-keychains -d user

# The old key, made by another program: only it may read the item.
old_item_closed() {
  security delete-generic-password -s "$OLD_ITEM" "$KC" >/dev/null 2>&1
  security add-generic-password -s "$OLD_ITEM" -a ZenNotes -w "$OLDPW" "$KC"
}
# The old key once the person has typed their password and allowed Zotly.
old_item_allowed() {
  security delete-generic-password -s "$OLD_ITEM" "$KC" >/dev/null 2>&1
  security add-generic-password -A -s "$OLD_ITEM" -a ZenNotes -w "$OLDPW" "$KC"
  security set-generic-password-partition-list -S "apple-tool:,apple:,teamid:$TEAM" \
    -s "$OLD_ITEM" -a ZenNotes -k "$KCPW" "$KC" >/dev/null
}

# A profile whose secrets file was written under the old key, as Chromium
# does on the Mac: "v10" + AES-128-CBC, key PBKDF2(password, "saltysalt", 1003).
old_profile() {
  mkdir -p "$1"
  node -e '
    const c = require("crypto"); const [pw, out, s3, cal] = process.argv.slice(1)
    const key = c.pbkdf2Sync(pw, "saltysalt", 1003, 16, "sha1")
    const enc = (t) => { const x = c.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "))
      return Buffer.concat([Buffer.from("v10"), x.update(t, "utf8"), x.final()]).toString("base64") }
    require("fs").writeFileSync(out, JSON.stringify({ "s3-sync:vault-a": enc(s3), "calendar-feed:work": enc(cal) }))
  ' "$OLDPW" "$1/remote-workspace-secrets.json" "$S3_PLAIN" "$CAL_PLAIN"
}

no_agent() { ! pgrep -x SecurityAgent >/dev/null; }
clear_agent() { killall SecurityAgent >/dev/null 2>&1; sleep 1; }
shot() { screencapture -x "$T/$1.png" 2>/dev/null && sips -Z 1100 "$T/$1.png" >/dev/null 2>&1; }

# launch <app> <label> <profile> [seconds]: start with the test hook, wait for
# its report; a prompt keeps the report from being written.
launch() {
  local app="$1" label="$2" profile="$3" wait="${4:-90}"
  local exe="$app/Contents/MacOS/ZenNotes" report="$T/$label.json"
  rm -f "$report"
  clear_agent
  ZEN_PERF=1 ZENNOTES_USER_DATA_PATH="$profile" ZOTLY_KEYCHAIN_SELFTEST="$report" \
    "$exe" >"$T/$label.log" 2>&1 &
  local pid=$! i
  for i in $(seq 1 "$wait"); do
    [ -s "$report" ] && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  AGENT=no
  pgrep -x SecurityAgent >/dev/null && AGENT=yes
  shot "$label"
  kill "$pid" 2>/dev/null
  pkill -f "$app/Contents/MacOS/" 2>/dev/null
  sleep 2
  pkill -9 -f "$app/Contents/MacOS/" 2>/dev/null
  echo "--- $label: prompt showing=$AGENT, report:"
  cat "$report" 2>/dev/null || echo "(none)"
  echo "--- $label: app log (secrets lines)"
  grep -E '\[secrets\]|safeStorage|Keychain|keychain' "$T/$label.log" | head -20
}

report_ok() { # <label>: both secrets decrypt to what was saved, from Zotly's own file
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    const ok = r.file === "zotly-remote-workspace-secrets.json" &&
      r.entries["s3-sync:vault-a"] === process.argv[2] && r.entries["calendar-feed:work"] === process.argv[3]
    process.exit(ok ? 0 : 1)
  ' "$T/$1.json" "$S3_HASH" "$CAL_HASH" 2>/dev/null
}

item_exists() { security find-generic-password -s "$1" "$KC" >/dev/null 2>&1; }

# 0. The released build, for comparison: it reads the old key at start.
if [ -n "$RELEASED" ]; then
  old_item_closed
  old_profile "$T/profile-released"
  launch "$RELEASED" released "$T/profile-released" 40
  if [ "$AGENT" = yes ]; then
    echo "Released build: stopped on the keychain prompt (the reported problem)."
  else
    echo "Released build: no prompt seen."
  fi
fi

# 1. First start of the fixed build on a profile with old secrets, the old key
#    allowed (as after typing the password once): the secrets move.
old_item_allowed
old_profile "$T/profile"
launch "$A" a-first "$T/profile"
if report_ok a-first && no_agent; then pass "first start moved both secrets to Zotly's own key"; else fail "first start"; fi
if item_exists "$NEW_ITEM"; then pass "Zotly made its own '$NEW_ITEM' item"; else fail "no '$NEW_ITEM' item"; fi
[ -f "$T/profile/zotly-secrets-moved" ] && pass "move marked done" || fail "move not marked done"

# 2-3. Two more starts with the old key closed again: nothing may touch it.
old_item_closed
launch "$A" a-second "$T/profile"
if report_ok a-second && [ "$AGENT" = no ]; then pass "second start, no prompt"; else fail "second start (prompt showing=$AGENT)"; fi
launch "$A" a-third "$T/profile"
if report_ok a-third && [ "$AGENT" = no ]; then pass "third start, no prompt"; else fail "third start (prompt showing=$AGENT)"; fi

# 4. The update: build B over the same profile and keychain.
launch "$B" b-update "$T/profile"
if report_ok b-update && [ "$AGENT" = no ]; then pass "updated build starts with no prompt"; else fail "updated build (prompt showing=$AGENT)"; fi
launch "$B" b-again "$T/profile"
if report_ok b-again && [ "$AGENT" = no ]; then pass "updated build again, no prompt"; else fail "updated build again (prompt showing=$AGENT)"; fi

# 5. A new install with no saved secrets and the old key closed: no prompt.
launch "$A" fresh "$T/profile-fresh"
if [ -s "$T/fresh.json" ] && [ "$AGENT" = no ]; then pass "fresh profile, no prompt"; else fail "fresh profile (prompt showing=$AGENT)"; fi

# 6. What the person sees once: old secrets, old key closed. The export
#    process asks for the old key; the app itself should not be held up.
old_profile "$T/profile-once"
launch "$A" once "$T/profile-once" 30
echo "One-time move with the old key closed: prompt showing=$AGENT"
pgrep -fl "zotly-export-old-secrets" || true
pkill -f "zotly-export-old-secrets" 2>/dev/null

echo "=== Zotly item's access list"
security dump-keychain -a "$KC" 2>/dev/null | awk 'function f(){ if (b ~ /Safe Storage/) print b "----"; b="" } /^keychain: /{f()} {b=b $0 "\n"} END{f()}'

for label in released a-first a-second b-update once; do
  [ -f "$T/$label.png" ] || continue
  echo "SHOT-BEGIN $label"
  base64 -i "$T/$label.png"
  echo "SHOT-END $label"
done

# shellcheck disable=SC2086
security list-keychains -d user -s $ORIGINAL_LIST
security default-keychain -d user -s "$(echo "$ORIGINAL_LIST" | head -1 | tr -d ' ')"
security delete-keychain "$KC" 2>/dev/null

echo "=== Results"
printf '%s\n' "${RESULTS[@]}"
exit 0
