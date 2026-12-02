import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { EXE } from './harness.ts';

const exec = promisify(execFile);
function isolated() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cli-'));
  const env = { ...process.env, QQ_BOT_DATA_DIR: dir, QQ_BOT_ENV_PATH: path.join(dir, 'empty.env'),
    QQ_APP_ID: 'test-id', QQ_APP_SECRET: '', QQ_MCP_PORT: '0' };
  fs.writeFileSync(env.QQ_BOT_ENV_PATH, '');
  const cli = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    exec(EXE, args, { env: { ...env, ...extra }, windowsHide: true, timeout: 20000, encoding: 'utf8' });
  return { dir, cli };
}

test('background gateway, duplicate start, status, restart, logs and graceful stop with MCP disabled', async () => {
  const { dir, cli } = isolated();
  const lockfile = path.join(dir, 'gateway.lock');
  try {
    await Promise.all([cli(['start', '--background']), cli(['start', '-b'])]);
    const lock = JSON.parse(fs.readFileSync(lockfile, 'utf8'));
    assert.match((await cli(['status'])).stdout, new RegExp('运行中（pid ' + lock.pid + '）'));
    await assert.rejects(cli(['gateway']), { code: 3 });
    // Only kill the child of this test's launcher. Its job must restart it and still accept stop.
    process.kill(lock.pid);
    let recovered = false;
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      try {
        const next = JSON.parse(fs.readFileSync(lockfile, 'utf8'));
        if (next.stopEvent && next.stopEvent !== lock.stopEvent) { recovered = true; break; }
      } catch { /* no owner while the supervisor is in backoff */ }
    }
    assert.ok(recovered, 'supervisor restarted the crashed gateway');
    await cli(['restart']);
    assert.notEqual(JSON.parse(fs.readFileSync(lockfile, 'utf8')).stopEvent, lock.stopEvent);
    await cli(['stop']);
    assert.equal(fs.existsSync(lockfile), false);
    assert.match((await cli(['status'])).stdout, /网关进程：未运行/);
    assert.match((await cli(['stop'])).stdout, /没有在运行/);
    fs.writeFileSync(path.join(dir, 'gateway.log'), '一\r\n二\r\n三\r\n');
    assert.equal((await cli(['logs', '2'])).stdout.trim(), '二\r\n三');
    assert.equal((await cli(['logs', '0'])).stdout, '');
    await assert.rejects(cli(['logs', '-1']), { code: 2 });
    assert.match((await cli(['mcp'])).stdout, /已关闭/);
    await assert.rejects(cli(['mcp'], { QQ_MCP_PORT: '1', QQ_MCP_TOKEN: '' }), { code: 1 });
    const mcp = await cli(['mcp'], { QQ_MCP_PORT: '1', QQ_MCP_TOKEN: 'a+test/token' });
    assert.match(mcp.stdout, /Authorization: Bearer a\+test\/token/);
    assert.match(mcp.stdout, /token=a%2Btest%2Ftoken/);
  } finally {
    await cli(['stop']);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connection diagnostics, menu preview, partial apply, retry and scoped removal', async () => {
  const { dir, cli } = isolated();
  const calls: { method: string; url: string; body: any }[] = [];
  let nextPanel = 0, failGroup = true;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw && JSON.parse(raw);
    calls.push({ url: req.url!, method: req.method!, body });
    let result: unknown = {};
    if (req.url === '/token') result = { access_token: 'test-only-token', expires_in: 7200 };
    else if (req.headers.authorization !== 'QQBot test-only-token') res.statusCode = 401;
    else if (req.url === '/gateway') result = { url: 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/ws' };
    else if (req.method === 'POST' && req.url === '/v2/panels') {
      if (body.scope === 'group' && failGroup) res.statusCode = 500;
      else result = { panel_id: 'panel/' + ++nextPanel };
    }
    res.end(JSON.stringify(result));
  });
  server.on('upgrade', (req, socket) => {
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', () => socket.end());
    socket.on('error', () => socket.destroy());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const env = { QQ_APP_SECRET: 'test-only-secret', QQ_API_BASE: base, QQ_TOKEN_ENDPOINT: base + '/token' };
  const record = () => JSON.parse(fs.readFileSync(path.join(dir, 'menu-setup.json'), 'utf8')).panels;
  try {
    const check = await cli(['test-connection'], env);
    assert.match(check.stdout, /WebSocket 握手成功/);
    assert.doesNotMatch(check.stdout, /test-only-(secret|token)/);
    assert.deepEqual(calls.map(c => c.url), ['/token', '/gateway']);
    calls.length = 0;
    assert.match((await cli(['setup-menu'], env)).stdout, /\/model claude-sonnet/);
    assert.deepEqual(calls.map(c => [c.method, c.url]), [
      ['GET', '/v2/menu'], ['GET', '/v2/panels?scope=c2c'], ['GET', '/v2/panels?scope=group'],
    ]);
    await assert.rejects(cli(['setup-menu', '--apply'], env), { code: 1 });
    assert.deepEqual(record(), ['panel/1']);
    failGroup = false;
    await cli(['setup-menu', '--apply'], env);
    assert.deepEqual(record(), ['panel/2', 'panel/3']);
    const menu = calls.find(c => c.method === 'PUT')!.body.menu;
    assert.equal(menu.items.length, 7); // Gemini, Claude, 推理等级 and four commands
    for (const request of calls.filter(c => c.method === 'POST')) {
      const items = request.body.panel.items;
      assert.equal(items.length, 10);
      assert.ok(items.some((item: any) => item.name === '/画图'));
      assert.equal(items[0].only_admin, request.body.scope === 'group' ? false : undefined);
      if (request.body.scope === 'group') {
        assert.equal(items.find((item: any) => item.name === '/提醒').only_admin, true);
        assert.equal(items.find((item: any) => item.name === '/模型').only_admin, false);
      }
    }
    await cli(['setup-menu', '--remove'], env);
    assert.deepEqual(record(), []);
    assert.deepEqual(calls.filter(c => c.method === 'DELETE').map(c => c.url),
      ['/v2/panels/panel%2F1', '/v2/panels/panel%2F2', '/v2/panels/panel%2F3']);
    assert.deepEqual(calls.filter(c => c.method === 'PUT').at(-1)!.body.menu.items, []);
    await assert.rejects(cli(['test-connection'], { ...env, QQ_APP_SECRET: '' }), { code: 1 });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
