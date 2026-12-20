#!/usr/bin/env python3
"""Run each Apple simulator against a fresh, in-memory, loopback-only hub."""
import json
import os
import plistlib
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def destinations():
    xcode = output("xcodebuild", "-version")
    sdk = output("xcrun", "--sdk", "iphoneos", "--show-sdk-version")
    print(xcode, output("swift", "--version"), "iPhoneOS SDK " + sdk,
          output("xcrun", "simctl", "list", "runtimes"), sep="\n", flush=True)
    if not xcode.startswith("Xcode 27.") or sdk.split(".")[0] != "27":
        raise SystemExit("Xcode 27 with the iOS 27 SDK is required")
    devices = json.loads(output("xcrun", "simctl", "list", "devices", "available", "-j"))["devices"]
    result = {}
    for runtime, models in sorted(devices.items(), reverse=True):
        if ".iOS-27-" not in runtime:
            continue
        for family in ("iPhone", "iPad"):
            for model in models:
                if family not in result and model["name"].startswith(family):
                    print(runtime, model["name"], model["udid"], flush=True)
                    result[family] = model["udid"]
                    break
    if len(result) != 2:
        raise SystemExit("Both iPhone and iPad on simulator runtime 27 are required")
    return result


def run_tests(device_id, work):
    # Scope the ATS allowance to this simulator invocation only.
    info = plistlib.loads(Path("ios/Config/TaskDock-Info.plist").read_bytes())
    info["NSAppTransportSecurity"] = {"NSAllowsLocalNetworking": True}
    plist = work / "Simulator.plist"
    plist.write_bytes(plistlib.dumps(info))

    fixture = Path("ios/TaskDockTests/TaskDockHub.json")
    marker = work / "exchange-passed"
    result = work / "Tests.xcresult"
    if fixture.exists():
        raise SystemExit("Refusing to overwrite an existing test fixture")
    hub = subprocess.Popen(["node", "--import", "tsx", "scripts/ios/hub.ts", fixture, marker])
    try:
        for _ in range(150):
            if hub.poll() is not None:
                raise SystemExit("Disposable hub exited during setup")
            if fixture.is_file() and fixture.stat().st_size:
                break
            time.sleep(0.2)
        else:
            raise SystemExit("Disposable hub did not start")
        subprocess.run([
            "xcodebuild", "-project", "ios/TaskDock.xcodeproj", "-scheme", "TaskDock",
            "-configuration", "Debug", "-destination", f"platform=iOS Simulator,id={device_id}",
            "-parallel-testing-enabled", "NO", "-derivedDataPath", work / "DerivedData",
            "-resultBundlePath", result, f"TASKDOCK_APP_PLIST={plist}", "test",
        ], check=True)
        if not marker.exists() or marker.read_text() != "passed\n":
            raise SystemExit("Missing native iOS exchange and revocation evidence")
        summary = json.loads(output("xcrun", "xcresulttool", "get", "test-results",
                                    "summary", "--path", result))
        if summary["skippedTests"] or summary["failedTests"] or not summary["passedTests"]:
            raise SystemExit("A required simulator test did not pass")
    finally:
        hub.terminate()
        hub.wait(timeout=10)
        subprocess.run(["xcrun", "simctl", "shutdown", device_id], check=False)
    if fixture.exists():
        raise SystemExit("The hub did not remove its test fixture")


if __name__ == "__main__":
    devices = destinations()
    if "--preflight" not in sys.argv:
        scratch = Path(os.environ.get("RUNNER_TEMP") or
                       Path(os.environ.get("BUILD_SCRATCH_ROOT", Path.home() / ".build")) / "taskdock/ios")
        scratch.mkdir(parents=True, exist_ok=True)
        for family, udid in devices.items():
            with tempfile.TemporaryDirectory(dir=scratch, prefix=family) as work:
                run_tests(udid, Path(work).resolve())
