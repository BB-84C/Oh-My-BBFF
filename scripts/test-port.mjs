import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants, setPriority } from 'node:os';

const repo = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const artifacts = join(dirname(repo), '.dsh', 'artifacts', 'dsh-030-port');
const envDir = join(artifacts, 'env');
const countKeys = ['tests', 'pass', 'fail', 'skipped', 'cancelled', 'todo'];
const physicalDirectory = (dir) => {
  const st = lstatSync(dir);
  assert(st.isDirectory() && !st.isSymbolicLink() && realpathSync(dir) === dir, `Expected a physical directory: ${dir}`);
  return dir;
};
const under = (root, file) => {
  const tail = relative(root, file);
  return tail && tail !== '..' && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
};
const json = file => JSON.parse(readFileSync(file, 'utf8'));

function portableRuntime() {
  physicalDirectory(artifacts);
  physicalDirectory(envDir);
  const suffix = process.platform === 'win32'
    ? `win-${process.arch}` : `${process.platform}-${process.arch}`;
  const names = readdirSync(envDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('node-v24.') && entry.name.endsWith(`-${suffix}`));
  assert.equal(names.length, 1, `Expected exactly one portable Node 24 (${suffix}) under ${envDir}`);
  const nodeHome = physicalDirectory(join(envDir, names[0].name));
  const node = join(nodeHome, process.platform === 'win32' ? 'node.exe' : 'bin/node');
  assert(lstatSync(node).isFile() && under(nodeHome, realpathSync(node)), 'Portable Node executable escaped its install');
  const version = spawnSync(node, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(version.status, 0, version.error?.message ?? version.stderr);
  const match = /^v24\.(\d+)\.(\d+)$/.exec(version.stdout.trim());
  assert(match && (+match[1] > 22 || +match[1] === 22 && +match[2] >= 3), `Unsupported portable Node: ${version.stdout}`);
  const modules = physicalDirectory(join(envDir, 'dsh', 'node_modules'));
  const scope = physicalDirectory(join(modules, '@deepseek-ai'));
  const runtime = physicalDirectory(join(scope, 'dsh'));
  const manifest = json(join(runtime, 'package.json'));
  assert.equal(manifest.name, '@deepseek-ai/dsh');
  assert.equal(manifest.version, '0.3.0-rc.1');
  return { node, version: version.stdout.trim(), modules, scope, runtime, entry: join(runtime, manifest.bin.dsh) };
}

function git(args, env) {
  const run = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  return run.stdout;
}

// Some existing tests create fixtures relative to their source's parent workspace.
// Snapshot the working sources, not node_modules or other ignored local state.
function snapshot(source, env) {
  const files = new Set(git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], env).split('\0').filter(Boolean));
  for (const rel of files) {
    const from = join(repo, rel), to = join(source, rel);
    assert(under(repo, from) && under(source, to), `Invalid checkout path: ${rel}`);
    if (!existsSync(from)) continue; // A locally deleted tracked file stays deleted.
    const st = lstatSync(from);
    assert(st.isFile() && !st.isSymbolicLink() && realpathSync(from) === from, `Not a regular checkout file: ${rel}`);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

function testFiles(folder) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)).flatMap(item => {
    const target = join(folder, item.name);
    return item.isDirectory() ? testFiles(target) : item.isFile() && /\.test\.[cm]?js$/.test(item.name) ? [target] : [];
  });
}

function runSuite(node, name, cwd, files, env, logs) {
  const spec = name === 'oh-my-bbff-superpowers' ? ['--import', './scripts/dsh-runtime.mjs'] : [];
  const command = [...spec, '--test', '--test-reporter=tap', '--test-concurrency=1', ...files];
  const log = join(logs, `${name}.tap`);
  let result;
  if (files.length) {
    const fd = openSync(log, 'wx');
    try { result = spawnSync(node, command, { cwd, env, stdio: ['ignore', fd, fd], windowsHide: true, timeout: 600_000 }); }
    finally { closeSync(fd); }
  }
  const text = files.length ? readFileSync(log, 'utf8') : '';
  const counts = Object.fromEntries(countKeys.map(key => [key, files.length ? Number(new RegExp(`^# ${key} (\\d+)\\r?$`, 'm').exec(text)?.[1]) : 0]));
  const ok = !files.length || result.status === 0 && countKeys.every(k => Number.isInteger(counts[k])) && !counts.fail && !counts.cancelled;
  const row = { name, files: files.map(file => relative(cwd, file)), ...counts, status: result?.status ?? null, signal: result?.signal ?? null, ...(result?.error ? { error: result.error.message } : {}), ...(files.length ? { log } : {}), ok };
  if (files.length && !ok) console.error(`FAIL ${name}: ${row.error ?? `exit ${row.status}`} — ${log}`);
  return row;
}

function main() {
  setPriority(process.pid, constants.priority.PRIORITY_BELOW_NORMAL);
  const { node, version, modules, scope, runtime, entry } = portableRuntime();
  const area = join(artifacts, 'test-runtime');
  mkdirSync(area, { recursive: true });
  physicalDirectory(area);
  const run = mkdtempSync(join(area, 'run-'));
  const scratch = join(run, 'scratch');
  const source = join(scratch, 'src');
  const logs = join(run, 'logs');
  const home = join(scratch, 'home');
  const temp = join(scratch, 'tmp');
  const user = join(scratch, 'user');
  const hubScratch = join(scratch, 'hub');
  for (const path of [source, logs, home, temp, user, hubScratch]) mkdirSync(path, { recursive: true });
  // Supply only OS essentials; never inherit DSH launch flags, hooks, package config or credentials.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|SYSTEMDRIVE|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|USERNAME|USERDOMAIN|NUMBER_OF_PROCESSORS|SYSTEMTYPE|OS|PROCESSOR_ARCHITECTURE|PSMODULEPATH)$/i.test(key)));
  const pathKey = Object.keys(clean).find(key => key.toLowerCase() === 'path');
  clean[pathKey ?? 'PATH'] = [dirname(node), join(envDir, 'tools', 'node_modules', '.bin'), clean[pathKey]].filter(Boolean).join(delimiter);
  const env = {
    ...clean, GIT_OPTIONAL_LOCKS: '0', HOME: user, USERPROFILE: user, APPDATA: user, LOCALAPPDATA: user,
    TEMP: temp, TMP: temp, TMPDIR: temp, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_COLOR: '1',
    npm_config_cache: join(scratch, 'npm-cache'), npm_config_store_dir: join(scratch, 'pnpm-store'),
    npm_config_userconfig: join(user, 'user.npmrc'), npm_config_globalconfig: join(user, 'global.npmrc'),
    BBFF_NATIVE_RC1: scope, DSH_RUNTIME_ROOT: runtime,
    BBFF_TEST_DSH_ENTRY: entry, DSH_HUB_NATIVE_TEST_SCRATCH: hubScratch,
  };
  // Native-gate activation is deliberately NOT enabled here: those opt-in
  // native tests require their separate Hub custody setup. Node still discovers
  // every .test file and reports those native cases as skips.
  const head = git(['rev-parse', 'HEAD'], env).trim();
  const sourceStatus = git(['status', '--porcelain=v1', '--untracked-files=normal'], env);
  console.log(`DSH 0.3.0-rc.1 / Node ${version}\nSource HEAD ${head}\nEvidence ${run}`);
  snapshot(source, env);
  mkdirSync(join(scratch, '.dsh', 'artifacts'), { recursive: true });
  const packages = join(source, 'packages');
  // Hub's Door fixture copies a pinned dependency from its package-local path;
  // normal imports elsewhere only require the ancestor node_modules directory.
  const links = [join(source, 'node_modules'), join(packages, 'oh-my-bbff-hub', 'node_modules')];
  const linked = [];
  try {
    for (const link of links) {
      symlinkSync(modules, link, process.platform === 'win32' ? 'junction' : 'dir');
      linked.push(link);
    }
    const rows = readdirSync(packages, { withFileTypes: true }).filter(item => item.isDirectory())
      .sort((a,b) => a.name.localeCompare(b.name)).map(item => {
        const cwd = join(packages, item.name);
        const files = testFiles(join(cwd, 'test'));
        if (item.name === 'oh-my-bbff') files.push(join(cwd, 'scripts', 'check-package.mjs'));
        return runSuite(node, item.name, cwd, files, env, logs);
      });
    // Root bundle consistency and repo-level code-only Hub runner self-test.
    // The pinned npm/git pack reproducibility gate is separate (release:pack).
    rows.push(runSuite(node, 'root', source, [
      ...testFiles(join(source, 'test')), join(source, 'scripts', 'check-root-bundle.mjs'), join(source, 'scripts', 'test-hub-run.mjs'),
    ], env, logs));
    console.table(rows.map(({name, files, tests, pass, fail, skipped, cancelled, todo, ok}) => ({name, files:files.length, tests, pass, fail, skip:skipped, cancelled, todo, ok})));
    writeFileSync(join(run, 'summary.json'), JSON.stringify({ head, sourceStatus, node, version, runtime, rows }, null, 2) + '\n');
    if (rows.some(row => !row.ok)) process.exitCode = 1;
  } finally {
    // Remove only this newly created directory link. Never recurse into the
    // verified durable rc.1 node_modules target, even if a test changed the path.
    for (const link of linked.reverse()) {
      assert(lstatSync(link).isSymbolicLink() && realpathSync(link) === modules, `Refusing to remove unowned path ${link}`);
      if (process.platform === 'win32') rmdirSync(link);
      else unlinkSync(link);
    }
  }
}

try { main(); } catch (error) { console.error(error); process.exitCode = 1; }
