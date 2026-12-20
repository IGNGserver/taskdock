# TaskDock on iPhone and iPad

TaskDock targets iOS and iPadOS 17 or later. Build with Xcode 27. The SwiftUI app uses native controls, with the SDK 27 widget completion intent restricted to the main app process. Older systems open tasks for editing in the app. Use a trusted HTTPS hub. The simulator harness enables local networking for a disposable HTTP fixture only.

## Verify the PR artifact

The [iOS workflow](../.github/workflows/ios.yml) runs on the [GitHub-hosted Xcode 27 image](https://github.com/actions/runner-images/blob/main/images/macos/xcode-27-arm64-Readme.md). It checks the SDK, runs iPhone and iPad unit and UI tests separately and requires a complete native login, authenticated status or capability check, logout and rejected refresh on each. Only the test bundle receives temporary loopback credentials.

Download `taskdock-ios-unsigned` from a successful PR or manual workflow run within seven days. Extract it in a new directory and run `shasum -a 256 -c TaskDock-*-ios-unsigned.ipa.sha256`. The accompanying JSON lists the expected identities. The IPA contains one host and one widget extension. It cannot run until both are provisioned and signed. CI uses no Apple signing credentials and publishes no release.

## Build from source

Use an isolated checkout on a Mac with Xcode 27 and Node 24. From the repository root run the following commands.

```sh
node scripts/ios/prepare-version.mjs
python3 scripts/ios/verify.py
open ios/TaskDock.xcodeproj
```

Preparation scales the [approved icon](../assets/branding/README.md) and generates a local xcconfig from the [development baseline](MOBILE_SYNC_ACCEPTANCE.md). To package a specific revision supply its actual SemVer in `TASKDOCK_IOS_VERSION` and a positive integer in `TASKDOCK_IOS_BUILD`. The hub sees the full version including any prerelease. Both Apple bundles use the numeric marketing version.

To reproduce CI, use pnpm 11.18.0 and the default identifiers in a separate checkout. Run the simulator script on a disposable simulator host. It selects and shuts down one iPhone and one iPad.

```sh
pnpm install --frozen-lockfile
pnpm --filter '@devtodo/api^...' build
python3 scripts/ios/simulator.py
bash scripts/ios/build-ios.sh
```

The unsigned packager checks the production archive against the default bundle IDs. Keep generated resources and `dist-ios/` in the build checkout.

## Install with a free Personal Team

1. Sign into Xcode with your Apple Account. Enable [Developer Mode](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device) on your own test device. Check [free provisioning limits](https://developer.apple.com/help/account/basics/about-your-developer-account/) before registering IDs. Budget for two App IDs plus any installer or test runners. Refresh free profiles before their seven-day expiry.
2. Create the ignored `ios/Config/Local.xcconfig` with your actual team identifier and unique reverse-DNS host identifier. Keep the group dedicated to these two targets.

   ```xcconfig
   DEVELOPMENT_TEAM = YOUR_TEAM_ID
   TASKDOCK_BUNDLE = com.example.yourname.taskdock
   TASKDOCK_GROUP = group.$(TASKDOCK_BUNDLE)
   ```

3. Use automatic signing on the same team for TaskDock and TaskDockWidgets. The extension appends `.widgets`. Check [App Groups](https://developer.apple.com/documentation/xcode/configuring-app-groups) on both targets. Run the TaskDock scheme on the device. Approval depends on the actual profiles and granted [capabilities](https://developer.apple.com/help/account/reference/supported-capabilities-ios/).
4. A third-party signer must keep the nested extension, App Intents metadata, URL scheme, matching group, and bundle-derived background refresh ID. Leave extension removal disabled. If it rewrites identifiers, prefer a source build with the intended IDs. Never share profiles, device IDs, private signing keys or credentials.

## Verify the final signed output

Inspect a local copy of the signed application on the Mac. Keep the output private.

```sh
app=/path/to/TaskDock.app
for target in "$app" "$app/PlugIns/TaskDockWidgets.appex"; do
  codesign --verify --strict "$target"
  codesign -d --entitlements - "$target"
  security cms -D -i "$target/embedded.mobileprovision" | plutil -p -
  plutil -p "$target/Info.plist"
done
```

Compare the team, application identifier, device eligibility and expiry in each profile with its signature. The signed group must match the profile grant and `TaskDockAppGroup` in both plists. The host refresh identifier must equal its final bundle ID plus `.refresh`.

Launch once, connect to an isolated test hub, then add List and Glance widgets. Start with counts. Opt into names and actions only after testing with synthetic tasks. Check that the Lock Screen never reveals titles. With the app closed, exercise links and an offline completion on 27, reopen and confirm one queued change, then reconnect. Repeat after reboot and unlock, after profile renewal, and after disabling sharing. Simulator results cannot verify a signer or establish hardware support.

## If signing or sharing fails

- If actions fail, keep widgets read-only and finish tasks in the app.
- If the group is unavailable, set both `TASKDOCK_ENTITLEMENTS =` and `TASKDOCK_GROUP =` to empty in the local xcconfig. Rebuild without the claim. Widgets open TaskDock with no shared counts, titles or controls.
- If the extension cannot be provisioned, in a disposable project copy remove the TaskDockWidgets target dependency and Embed App Extensions phase from the host as well. Run only the host. A fallback installation cannot prove interactive widget support.

Sync or export unsent work before changing signing identity, replacing the installation or removing a group member. Reconnect if Keychain access changes. Local reminders require device authorization. There is no APNs, Live Activity, paid-team or production deployment dependency.
