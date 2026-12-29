import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { releasePlan } from './release.mjs';
import { INNO_URL, INNO_VERSION } from './ensure-inno.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const version = JSON.parse(read('package.json')).version;

test('Explorer and taskbar icon frames are distinct for each product at every supported size', () => {
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const pixels = sizes.map(() => new Set());
  for (const name of ['cli', 'luban', 'desktop-dsh', 'creator', 'soul']) {
    const ico = readFileSync(new URL(`../assets/${name}.ico`, import.meta.url));
    assert.equal(ico.readUInt16LE(2), 1);
    assert.equal(ico.readUInt16LE(4), sizes.length);
    for (const [i, size] of sizes.entries()) {
      const entry = 6 + i * 16;
      const start = ico.readUInt32LE(entry + 12);
      const png = PNG.sync.read(ico.subarray(start, start + ico.readUInt32LE(entry + 8)));
      assert.deepEqual([png.width, png.height], [size, size]);
      pixels[i].add(png.data.toString('base64'));
    }
  }
  for (const set of pixels) assert.equal(set.size, 5);
});

test('every Windows variant plans a portable ZIP and a setup installer', () => {
  for (const kind of ['cli', 'desktop', 'desktop-dsh', 'creator', 'soul']) {
    const plan = releasePlan(['--kind', kind], 'win32', 'x64', version);
    assert.ok('artifacts' in plan);
    assert.deepEqual(plan.artifacts, [
      `luban-${kind}-${version}-win-x64.zip`,
      `luban-${kind}-${version}-win-x64-setup.exe`,
    ]);
  }
});

test('the installer script installs the portable payload for the current user', () => {
  const script = read('packaging/windows/installer.iss');
  // Per-user install: no elevation, no Program Files.
  assert.ok(script.includes('PrivilegesRequired=lowest'));
  assert.ok(script.includes('DefaultDirName={localappdata}\\Programs\\{#DirName}'));
  assert.ok(script.includes('Source: "{#Payload}\\*"'));
  // Each product gets its own AppId, directory and launcher.
  for (const key of ['AppId', 'DirName', 'Launcher']) {
    const values = [...script.matchAll(new RegExp(`#define ${key} "([^"]+)"`, 'g'))].map(match => match[1]);
    assert.equal(new Set(values).size, 5, key);
  }
  assert.ok(script.includes('#if Kind == "cli"'));
  assert.ok(script.includes('#elif Kind == "creator"'));
  assert.ok(script.includes('"luban-cli-" + AppVersion + "-win-x64-setup"'));
  assert.ok(script.includes('"luban-desktop-" + AppVersion + "-win-x64-setup"'));
  assert.ok(script.includes('"luban-desktop-dsh-" + AppVersion + "-win-x64-setup"'));
  assert.ok(script.includes('#define Launcher "luban-desktop-dsh.cmd"'));
  assert.ok(read('packaging/windows/create-shortcuts.ps1').includes('"luban Desktop DSH"] = "luban-desktop-dsh.cmd"'));
  assert.ok(script.includes('"luban-creator-" + AppVersion + "-win-x64-setup"'));
  assert.ok(script.includes('"luban-soul-" + AppVersion + "-win-x64-setup"'));
  assert.ok(script.includes('luban-soul.cmd'));
  assert.ok(script.includes('IconFilename: "{app}\\luban-cli.ico"'));
  assert.ok(script.includes('luban-desktop.cmd'));
  assert.ok(script.includes('luban-creator.cmd'));
  // Only the CLI goes on PATH, and uninstall takes it back out.
  assert.ok(script.includes('RegWriteExpandStringValue'));
  assert.ok(script.includes('CurUninstallStepChanged'));
  // A running desktop shell must survive an upgrade of its files.
  assert.ok(script.includes('CloseApplications=no'));
  assert.ok(script.includes('RestartApplications=no'));
});

test('packaging compiles an installer for every variant instead of only zipping', () => {
  const windows = read('scripts/package-windows.mjs');
  assert.ok(windows.includes('packaging", "windows", "installer.iss"'));
  assert.ok(windows.includes('`/DKind=${kind}`'));
  assert.ok(windows.includes('isccPath()'));
  assert.ok(!windows.includes('forge-desktop'));
  assert.ok(!windows.includes('desktop.iss'), 'a desktop-only script must not come back');
  const ensure = read('scripts/ensure-inno.mjs');
  assert.ok(ensure.includes('innosetup-'));
  assert.ok(ensure.includes('ISCC.exe'));
  assert.ok(ensure.includes('LUBAN_ISCC'));
});

test('the Inno Setup download resolves to a real vendor release asset', () => {
  // files.jrsoftware.org stopped serving versioned installers; a stale URL only
  // surfaces as a 404 on a machine that has no compiler yet.
  assert.match(INNO_VERSION, /^6\.\d+\.\d+$/u, 'installer.iss targets Inno Setup 6');
  assert.equal(
    INNO_URL,
    `https://github.com/jrsoftware/issrc/releases/download/is-${INNO_VERSION.replaceAll('.', '_')}/innosetup-${INNO_VERSION}.exe`,
  );
  assert.ok(INNO_URL.startsWith('https://github.com/jrsoftware/issrc/releases/download/'));
});

test('the installed shell resolves the bundled runtime beside desktop/', () => {
  const main = read('apps/desktop/main.cjs');
  assert.ok(main.includes('const bundledRoot = resolve(__dirname, "..");'));
  assert.ok(main.includes('join(bundledRoot, "app", "dist", "cli.js")'));
});

test('CI prepares the compiler before building the Windows installers', () => {
  const ci = read('.github/workflows/release.yml');
  assert.ok(ci.includes('node scripts/ensure-inno.mjs'));
  const prepare = ci.indexOf('node scripts/ensure-inno.mjs');
  const build = ci.indexOf('name: Build Windows packages and installers');
  assert.ok(build > 0, 'the Windows build step must be named');
  assert.ok(prepare < build, 'the compiler must be prepared first');
});
