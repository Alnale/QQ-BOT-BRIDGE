// Smoke test of the C runtime: the headless gateway starts, serves /health, logs, and answers
// many concurrent connections (each on its own task under the GIL).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXE = path.join(ROOT, 'native', 'out', 'QQBot.exe');
const skip = !fs.existsSync(EXE) && 'native\\out\\QQBot.exe is not built';

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

test('gateway serves /health, 404 elsewhere, and logs to the data dir', { skip }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-c-'));
  const port = await freePort();
  const child = spawn(EXE, ['gateway'], { env: { ...process.env, QQ_BOT_ENV_PATH: path.join(tmp, 'empty.env'), QQ_APP_ID: '', QQ_APP_SECRET: '', QQ_BOT_DATA_DIR: tmp, QQ_MCP_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let ok = false;
    for (let i = 0; i < 50 && !ok; i++) {
      try {
        ok = (await fetch(`http://127.0.0.1:${port}/health`)).ok;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(ok, '/health answered');
    const body: any = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(body.ok, true);
    assert.equal(body.pid, child.pid);
    assert.equal((await fetch(`http://127.0.0.1:${port}/nope`)).status, 404);
    const many = await Promise.all(Array.from({ length: 40 }, () => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.status)));
    assert.deepEqual(new Set(many), new Set([200]));
    const log = fs.readFileSync(path.join(tmp, 'gateway.log'), 'utf8');
    assert.match(log, /^\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\] \[INFO\] MCP endpoint for clients: http:\/\/127\.0\.0\.1:\d+\/mcp$/m);
  } finally {
    child.kill();
  }
});
