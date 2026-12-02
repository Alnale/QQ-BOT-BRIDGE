// A managed agy (Gemini) session can only send pictures and use the other QQ tools when the gateway
// registers its own MCP server in agy's global mcp_config.json before the process starts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Harness } from './harness.ts';

const h = new Harness();
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-agy-home-'));
const configDir = path.join(home, '.gemini', 'config');
const configFile = path.join(configDir, 'mcp_config.json');

after(() => {
  h.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test('a managed agy session mounts the gateway MCP server in mcp_config.json', async () => {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ mcpServers: { keep: { command: 'keep.exe' } } }, null, 2));
  const whoami = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
  // Any real .exe stands in for agy: the point is that it is not a test script, which the gateway skips.
  await h.start({ USERPROFILE: home, AGY_BIN: whoami, AGY_MODEL: 'hydrogen-high' });
  await h.ready();
  h.c2c('m-agy-mcp', '你好');
  const entry = await h.waitFor(
    () => {
      try {
        return JSON.parse(fs.readFileSync(configFile, 'utf8')).mcpServers?.['qq-bot'];
      } catch {
        return null;
      }
    },
    8000,
    'qq-bot entry in agy mcp_config.json',
  );
  assert.match(String(entry.command).toLowerCase(), /qqbot\.exe$/);
  assert.deepEqual(entry.args, ['mcp-stdio']);
  const servers = JSON.parse(fs.readFileSync(configFile, 'utf8')).mcpServers;
  assert.equal(servers.keep.command, 'keep.exe');
});
