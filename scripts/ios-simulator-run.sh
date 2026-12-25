#!/usr/bin/env bash
# Install a Release simulator build, launch it, and prove the process is still alive.
# Used by .github/workflows/ios-simulator.yml. macOS bash is 3.2: no bash 4 features.
# Usage: bash scripts/ios-simulator-run.sh <path/to/App.app> <bundle id> <log dir>
set -euo pipefail

APP_PATH=$1
BUNDLE_ID=$2
LOG_DIR=$3
WAIT_SECONDS=30

mkdir -p "$LOG_DIR"

[ -d "$APP_PATH" ] || { echo "error: app not found: $APP_PATH"; exit 1; }

# Release builds must carry the JS bundle: there is no Metro on the runner.
[ -s "$APP_PATH/main.jsbundle" ] || { echo "error: main.jsbundle missing or empty in $APP_PATH"; ls -la "$APP_PATH"; exit 1; }
ls -l "$APP_PATH/main.jsbundle"
if ! LC_ALL=C grep -a -q 'example.invalid' "$APP_PATH/main.jsbundle"; then
  echo "warning: the dummy Supabase URL was not found in main.jsbundle (EXPO_PUBLIC_* may not be inlined)"
fi

EXECUTABLE=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP_PATH/Info.plist")
ACTUAL_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP_PATH/Info.plist")
if [ "$ACTUAL_ID" != "$BUNDLE_ID" ]; then
  echo "error: bundle id is $ACTUAL_ID, expected $BUNDLE_ID"
  exit 1
fi

# Newest available iPhone on an iOS runtime this Xcode can drive (16.4 is the app minimum).
SDK_VERSION=$(xcrun --sdk iphonesimulator --show-sdk-version)
xcrun simctl list devices available --json > "$LOG_DIR/simctl-devices.json"
DEVICE=$(node -e '
  const fs = require("fs");
  const { devices } = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const sdkMajor = Number(process.argv[2].split(".")[0]);
  const found = [];
  for (const [runtime, list] of Object.entries(devices)) {
    const m = runtime.match(/SimRuntime\.iOS-(\d+)-(\d+)/);
    if (!m) continue;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    if (major > sdkMajor || major < 16 || (major === 16 && minor < 4)) continue;
    for (const d of list) {
      if (d.name.startsWith("iPhone")) found.push({ major, minor, udid: d.udid, name: d.name });
    }
  }
  found.sort((a, b) => b.major - a.major || b.minor - a.minor);
  if (!found.length) process.exit(1);
  const d = found[0];
  console.log(d.udid + " " + d.name + " (iOS " + d.major + "." + d.minor + ")");
' "$LOG_DIR/simctl-devices.json" "$SDK_VERSION") || { echo "error: no available iPhone simulator"; exit 1; }
UDID=${DEVICE%% *}
echo "Simulator: $DEVICE"

LAUNCH_PID=""

# Runs on success and on failure, so the logs exist when something breaks.
collect() {
  set +e
  xcrun simctl io "$UDID" screenshot "$LOG_DIR/screenshot.png"
  xcrun simctl spawn "$UDID" log show --last 10m --style compact \
    --predicate "process == \"$EXECUTABLE\"" > "$LOG_DIR/simulator-app.log" 2>&1
  mkdir -p "$LOG_DIR/crash-reports"
  find "$HOME/Library/Logs/DiagnosticReports" -name "$EXECUTABLE*" -exec cp {} "$LOG_DIR/crash-reports/" \;
  echo "Crash reports:"
  ls -1 "$LOG_DIR/crash-reports"
  if [ -n "$LAUNCH_PID" ]; then
    kill "$LAUNCH_PID" 2>/dev/null
    echo "----- app console (last 100 lines) -----"
    tail -n 100 "$LOG_DIR/app-console.log"
  fi
}

xcrun simctl bootstatus "$UDID" -b
# Keep the real exit status (bash 3.2 can lose it in a trap); no screenshot is a failure.
trap 'status=$?; collect; [ -s "$LOG_DIR/screenshot.png" ] || status=1; exit $status' EXIT

xcrun simctl install "$UDID" "$APP_PATH"
xcrun simctl privacy "$UDID" grant microphone "$BUNDLE_ID"

# --console-pty blocks while the app runs, so it goes to the background.
xcrun simctl launch --console-pty "$UDID" "$BUNDLE_ID" > "$LOG_DIR/app-console.log" 2>&1 &
LAUNCH_PID=$!

sleep "$WAIT_SECONDS"

# A running app is listed as "<pid> <status> UIKitApplication:<bundle id>[...]".
xcrun simctl spawn "$UDID" launchctl list > "$LOG_DIR/launchctl-list.txt"
APP_PID=$(grep -F "UIKitApplication:$BUNDLE_ID[" "$LOG_DIR/launchctl-list.txt" | awk '{print $1}' || true)
case "$APP_PID" in
  '' | *[!0-9]*)
    echo "error: $BUNDLE_ID is not running $WAIT_SECONDS s after launch"
    exit 1
    ;;
esac
echo "$BUNDLE_ID is still running after $WAIT_SECONDS s (pid $APP_PID)"
