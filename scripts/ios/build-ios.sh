#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

python3 scripts/ios/verify.py
version=$(sed -n 's/^TASKDOCK_VERSION = //p' ios/Config/Version.xcconfig)
scratch=${RUNNER_TEMP:-${BUILD_SCRATCH_ROOT:-$HOME/.build}/taskdock/ios}
mkdir -p "$scratch" dist-ios
work=$(mktemp -d "$scratch/unsigned.XXXXXXXX")
xcodebuild -project ios/TaskDock.xcodeproj -scheme TaskDock -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$work/TaskDock.xcarchive" \
  -derivedDataPath "$work/DerivedData" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO archive

app="$work/Payload/TaskDock.app"
mkdir "$work/Payload"
ditto "$work/TaskDock.xcarchive/Products/Applications/TaskDock.app" "$app"
test -x "$app/TaskDock"
test -x "$app/PlugIns/TaskDockWidgets.appex/TaskDockWidgets"
ipa="$PWD/dist-ios/TaskDock-${version}-ios-unsigned.ipa"
(cd "$work" && ditto -c -k --norsrc --keepParent Payload "$ipa")
python3 scripts/ios/verify.py "$ipa"
(cd dist-ios && shasum -a 256 -c "$(basename "$ipa").sha256")
