#!/usr/bin/env python3
"""Validate the checked-in target graph, then optionally inspect the actual unsigned IPA."""
import hashlib
import json
import plistlib
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

IOS = Path(__file__).resolve().parents[2] / "ios"
CONFIG = IOS / "Config"
BUNDLE = "com.igng.taskdock.ios"
GROUP = "group." + BUNDLE
WIDGET_POINT = "com.apple.widgetkit-extension"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def verify_project():
    project = IOS / "TaskDock.xcodeproj"
    pbx = json.loads(subprocess.check_output([
        "plutil", "-convert", "json", "-o", "-", "--", project / "project.pbxproj"
    ]))
    objects = pbx["objects"]
    root = objects[pbx["rootObject"]]
    targets = {objects[key]["name"]: key for key in root["targets"]}
    expected = {"TaskDock", "TaskDockWidgets", "TaskDockTests", "TaskDockUITests"}
    require(set(targets) == expected, "Incorrect native targets")
    for name, key in targets.items():
        target = objects[key]
        groups = {objects[item]["path"] for item in target["fileSystemSynchronizedGroups"]}
        dependencies = {objects[ref]["target"] for ref in target["dependencies"]}
        if name in ("TaskDock", "TaskDockWidgets"):
            require(groups == {name, "TaskDockShared"}, f"Incorrect {name} source membership")
            require(dependencies == ({targets["TaskDockWidgets"]} if name == "TaskDock" else set()),
                    f"Invalid {name} dependencies")
            info = plistlib.loads((CONFIG / f"{name}-Info.plist").read_bytes())
            require(info.get("TaskDockAppGroup") == "$(TASKDOCK_GROUP)"
                    and info.get("TaskDockVersion") == "$(TASKDOCK_VERSION)", "Unbound metadata")
            entitlements = plistlib.loads((CONFIG / f"{name}.entitlements").read_bytes())
            require(entitlements == {"com.apple.security.application-groups": ["$(TASKDOCK_GROUP)"]},
                    f"Unexpected {name} entitlements")
        else:
            require(groups == {name} and dependencies == {targets["TaskDock"]},
                    f"Invalid {name} host or resources")
    scheme = ET.parse(project / "xcshareddata/xcschemes/TaskDock.xcscheme")
    tests = {ref.get("BlueprintIdentifier") for ref in scheme.findall(
        ".//TestableReference[@skipped='NO']/BuildableReference")}
    require(tests == {targets["TaskDockTests"], targets["TaskDockUITests"]}, "Missing test target")
    widget_settings = (CONFIG / "TaskDockWidgets.xcconfig").read_text()
    require("APPLICATION_EXTENSION_API_ONLY = YES" in widget_settings and
            "SKIP_INSTALL = YES" in widget_settings, "Widget must use extension-safe APIs")
    for folder in (IOS / "TaskDock", IOS / "TaskDockShared", IOS / "TaskDockWidgets"):
        for path in folder.rglob("*"):
            if path.is_file():
                reject_sensitive(path.name)
            if path.suffix == ".strings" and path.parent.name == "en.lproj":
                other = path.parent.parent / "zh-Hans.lproj" / path.name
                keys = lambda file: re.findall(r'^"([^"]+)"\s*=', file.read_text(), re.MULTILINE)
                english = keys(path)
                require(english and len(english) == len(set(english))
                        and sorted(english) == sorted(keys(other)), f"Unpaired keys in {path.name}")
    require(not (IOS / "TaskDockTests/TaskDockHub.json").exists(), "Test fixture left behind")
    print("Verified TaskDock targets, signing templates, localizations and test scheme")


def reject_sensitive(name):
    deny = ("taskdockhub.json", "embedded.mobileprovision", "_codesignature", ".xctest",
            ".xcconfig", ".p12", ".p8", ".pem", ".key", ".env", ".entitlements")
    require(not any(item in name.lower() for item in deny), "Unexpected private or test files")


def verify_archive(ipa):
    version_file = (CONFIG / "Version.xcconfig").read_text()
    settings = dict(line.split(" = ", 1) for line in version_file.splitlines())
    version = settings["TASKDOCK_VERSION"]
    require(ipa.name == f"TaskDock-{version}-ios-unsigned.ipa", "Incorrect IPA name")
    host = "Payload/TaskDock.app/"
    widget = host + "PlugIns/TaskDockWidgets.appex/"
    with zipfile.ZipFile(ipa) as archive:
        require(archive.testzip() is None, "Corrupt IPA")
        names = set(archive.namelist())
        require(len(names) == len(archive.namelist()), "Duplicate ZIP entries")
        for name in names:
            require((name == "Payload/" or name.startswith(host)) and ".." not in name.split("/"),
                    "Unexpected ZIP path")
            if ".appex/" in name:
                require(name.startswith(widget), "Unexpected extension")
            reject_sensitive(name)
        for prefix, executable, bundle in [
            (host, "TaskDock", BUNDLE), (widget, "TaskDockWidgets", BUNDLE + ".widgets")
        ]:
            info = plistlib.loads(archive.read(prefix + "Info.plist"))
            expected = {
                "CFBundleExecutable": executable, "CFBundleIdentifier": bundle,
                "CFBundleShortVersionString": settings["MARKETING_VERSION"],
                "CFBundleVersion": settings["CURRENT_PROJECT_VERSION"],
                "TaskDockVersion": version, "TaskDockAppGroup": GROUP,
            }
            for key, value in expected.items():
                require(info.get(key) == value, f"Invalid {key} in {executable}")
            binary = archive.getinfo(prefix + executable)
            require(binary.file_size > 0 and (binary.external_attr >> 16) & 0o111,
                    f"Missing executable bit on {executable}")
            require(prefix + "PrivacyInfo.xcprivacy" in names, "Missing privacy manifest")
            require(any(name.startswith(prefix + "Metadata.appintents/") and not name.endswith("/")
                        for name in names), f"Missing App Intents metadata for {executable}")
            for locale in ("en", "zh-Hans"):
                tables = ["Widgets"] if prefix == widget else ["Widgets", "InfoPlist", "Hub"]
                for table in tables:
                    require(prefix + f"{locale}.lproj/{table}.strings" in names,
                            f"Missing {locale} {table} strings in {executable}")
            if prefix == host:
                require("UILaunchScreen" in info and "NSAppTransportSecurity" not in info
                        and info.get("BGTaskSchedulerPermittedIdentifiers") == [BUNDLE + ".refresh"]
                        and prefix + "Assets.car" in names, "Invalid launch, icon, ATS or refresh settings")
            else:
                require(info.get("NSExtension", {}).get("NSExtensionPointIdentifier") == WIDGET_POINT,
                        "Invalid widget extension point")

    digest = hashlib.sha256(ipa.read_bytes()).hexdigest()
    manifest = {
        "signed": False, "sha256": digest, "version": version,
        "build": settings["CURRENT_PROJECT_VERSION"], "expectedAppGroup": GROUP,
        "host": {"bundle": BUNDLE, "scheme": "taskdock", "backgroundRefresh": BUNDLE + ".refresh"},
        "widget": {"bundle": BUNDLE + ".widgets", "extensionPoint": WIDGET_POINT},
    }
    Path(str(ipa) + ".sha256").write_text(f"{digest}  {ipa.name}\n")
    Path(str(ipa) + ".json").write_text(json.dumps(manifest, indent=2) + "\n")
    print("Verified", ipa.name, digest)


if __name__ == "__main__":
    verify_project()
    if len(sys.argv) == 2:
        verify_archive(Path(sys.argv[1]))
