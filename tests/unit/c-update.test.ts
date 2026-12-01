import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../..', import.meta.url));
const exe = process.env.QQBOT_GATEWAY || path.join(root, 'native', 'out', 'QQBot.exe');
const skip = !fs.existsSync(exe) && 'Native test build is missing';
const installed = /"(\d+\.\d+\.\d+)"/.exec(fs.readFileSync(path.join(root, 'native/src/version.h'), 'utf8'))![1];
const [major, minor, patch] = installed.split('.').map(Number);
const newer = `v${major}.${minor}.${patch + 1}`;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('release selection requires a newer stable tag and a verified repository asset', { skip }, () => {
  const tag_name = newer;
  const name = 'QQBot.exe';
  const sha256 = 'a'.repeat(64);
  const asset = { name, state: 'uploaded', digest: 'sha256:' + sha256, size: 50000,
    browser_download_url: `https://github.com/Alnale/QQ-BOT-BRIDGE/releases/download/${tag_name}/${name}` };
  const select = (release: object) => {
    const proc = spawnSync(exe, ['dev', 'update-release'], { input: JSON.stringify(release), encoding: 'utf8', windowsHide: true });
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout);
  };
  assert.deepEqual(select({ tag_name, assets: [asset] }), { status: 'available', manifest: { version: tag_name, sha256, size: asset.size } });
  assert.equal(select({ tag_name: 'v' + installed, assets: [asset] }).status, 'current');
  assert.equal(select({ tag_name: 'v0.0.0', assets: [asset] }).status, 'current');
  assert.equal(select({ tag_name, assets: [asset], prerelease: true }).status, 'unpublished');
  assert.equal(select({ tag_name, assets: [asset], draft: true }).status, 'unpublished');
  assert.equal(select({ tag_name: `${tag_name}-beta`, assets: [asset] }).status, 'unsupported');
  for (const changed of [{ digest: '' }, { browser_download_url: 'https://example.com/QQBot.exe' }, { size: 1e9 }, { name: 'Source.zip' }]) {
    assert.equal(select({ tag_name, assets: [{ ...asset, ...changed }] }).status, 'missing-asset');
  }
});

test('exit helper replaces a verified executable even while a companion exe runs, and preserves the old file if corrupt or hard-locked', { skip }, async t => {
  const original = fs.readFileSync(exe);
  const next = Buffer.concat([original, Buffer.from('verified test overlay')]);
  for (const scenario of ['verified', 'companion', 'corrupt', 'locked']) {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-update-test-'));
    t.after(() => fs.promises.rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const installedPath = path.join(project, 'QQBot.exe');
    const updateDir = path.join(project, '.qqbot-update');
    fs.mkdirSync(updateDir);
    fs.writeFileSync(installedPath, original);
    fs.writeFileSync(path.join(updateDir, 'release.exe'), next);
    const pending = path.join(updateDir, 'pending.json');
    const failure = path.join(updateDir, 'install-failed.txt');
    fs.writeFileSync(pending, JSON.stringify({ version: newer, size: next.length, sha256: scenario === 'corrupt' ? '0'.repeat(64) : hash(next) }));
    const lock = scenario === 'locked' ? spawn('powershell.exe', ['-NoProfile', '-Command',
      '$ErrorActionPreference="Stop"; $stream=[IO.File]::OpenRead($env:QQBOT_TEST_UPDATE_EXE); [Console]::WriteLine("ready"); [void][Console]::ReadLine(); $stream.Dispose()'],
    { windowsHide: true, env: { ...process.env, QQBOT_TEST_UPDATE_EXE: installedPath }, stdio: ['pipe', 'pipe', 'inherit'] }) : undefined;
    const companion = scenario === 'companion' ? spawn(installedPath, ['mcp-stdio'],
      { windowsHide: true, env: { ...process.env, QQ_BOT_DATA_DIR: path.join(project, 'data') }, stdio: ['pipe', 'pipe', 'pipe'] }) : undefined;
    const closed = lock ? once(lock, 'close') : undefined;
    const companionClosed = companion ? once(companion, 'close') : undefined;
    try {
      if (lock) await Promise.race([
        once(lock.stdout, 'data').then(([chunk]) => assert.match(String(chunk), /ready/)),
        closed!.then(() => assert.fail('could not hold the executable open')),
      ]);
      if (companion) await new Promise(resolve => setTimeout(resolve, 150));
      await promisify(execFile)(installedPath, ['dev', 'update-exit'], { windowsHide: true, timeout: 10000,
        env: { ...process.env, QQ_BOT_DATA_DIR: path.join(project, 'data') } });
      const deadline = Date.now() + 8000;
      while (fs.existsSync(pending) && !fs.existsSync(failure) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 30));
      const installedNext = scenario === 'verified' || scenario === 'companion';
      assert.equal(fs.existsSync(pending), !installedNext);
      assert.equal(fs.existsSync(failure), !installedNext);
      assert.equal(hash(fs.readFileSync(installedPath)), hash(installedNext ? next : original));
      if (installedNext) assert.equal(hash(fs.readFileSync(path.join(updateDir, 'QQBot.previous.exe'))), hash(original));
    } finally {
      if (lock) {
        lock.stdin.end();
        await closed;
      }
      if (companion) {
        companion.kill();
        await companionClosed;
      }
    }
  }
});
