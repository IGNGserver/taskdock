/* global process, console */
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

// docs/MOBILE_SYNC_ACCEPTANCE.md sets the mobile development baseline.
// Keep the real prerelease identity for the hub's minimum-client check.
const version = process.env.TASKDOCK_IOS_VERSION ?? '2.1.0';
const build = process.env.TASKDOCK_IOS_BUILD ?? process.env.GITHUB_RUN_NUMBER ?? '1';
const match =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
    version,
  );
if (!match || match[4]?.split('.').some((part) => /^0\d+$/.test(part))) {
  throw new Error('Invalid TaskDock SemVer');
}
if (!/^[1-9]\d*$/.test(build)) throw new Error('Invalid build number');
await writeFile(
  'ios/Config/Version.xcconfig',
  [
    'TASKDOCK_VERSION = ' + version,
    'MARKETING_VERSION = ' + match.slice(1, 4).join('.'),
    'CURRENT_PROJECT_VERSION = ' + build,
    '',
  ].join('\n'),
);

const master = 'assets/branding/taskdock-icon.png';
const catalog = 'ios/TaskDock/Assets.xcassets';
const appIcon = catalog + '/AppIcon.appiconset';
const icon = appIcon + '/icon.png';
await mkdir(appIcon, { recursive: true });
if (process.platform === 'darwin') {
  execFileSync('/usr/bin/sips', ['--resampleHeightWidth', '1024', '1024', master, '--out', icon]);
} else {
  // Permit the same preparation and project checks on a Linux checkout with Pillow.
  execFileSync('python3', [
    '-c',
    'from PIL import Image; import sys; Image.open(sys.argv[1]).resize((1024, 1024)).save(sys.argv[2])',
    master,
    icon,
  ]);
}
const png = await readFile(icon);
if (png.readUInt32BE(16) !== 1024 || png.readUInt32BE(20) !== 1024 || png[25] !== 2) {
  throw new Error('Expected an opaque 1024px RGB icon');
}
const info = { author: 'xcode', version: 1 };
const images = [{ filename: 'icon.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }];
await writeFile(catalog + '/Contents.json', JSON.stringify({ info }));
await writeFile(appIcon + '/Contents.json', JSON.stringify({ info, images }));
console.log(`Prepared TaskDock iOS ${version} (${build})`);
