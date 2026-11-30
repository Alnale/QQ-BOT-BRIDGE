import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXE, Harness, MCP_TOKEN } from './harness.ts';

test('persona cards are managed through the gateway API and the active one is mirrored to the prompt file', async t => {
  // A private copy of the executable gives the test its own project folder, so the prompt mirror
  // never lands next to the real QQBot.exe.
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-persona-'));
  fs.copyFileSync(EXE, path.join(project, 'QQBot.exe'));
  const prompt = path.join(project, 'claude-system-prompt.md');
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const h = new Harness(path.join(project, 'QQBot.exe'));
  t.after(() => h.stop());

  await h.start();
  await h.ready();
  const api = async (body: object, status = 200) => {
    const res = await fetch('http://127.0.0.1:' + h.mcpPort + '/api/personas', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + MCP_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, status);
    return (await res.json()) as any;
  };

  assert.deepEqual((await api({ action: 'list' })).items, []);

  const first = await api({ action: 'save', name: '测试人设', text: '你是测试助手。' });
  assert.equal(first.revision, 1);
  assert.equal(first.active, false);
  assert.equal((await api({ action: 'get', id: first.id })).text, '你是测试助手。');
  assert.deepEqual((await api({ action: 'list', query: '测试人' })).items.map((x: any) => x.id), [first.id]);
  await api({ action: 'update', id: first.id, text: '被改掉了', if_revision: 0 }, 409);

  const edited = await api({ action: 'update', id: first.id, name: '测试人设 2', if_revision: 1 });
  assert.equal(edited.revision, 2);
  assert.equal(fs.existsSync(prompt), false); // editing alone does not publish anything
  const enabled = await api({ action: 'activate', id: first.id });
  assert.equal(enabled.restartRequired, true);
  assert.equal(fs.readFileSync(prompt, 'utf8'), '你是测试助手。');
  await api({ action: 'delete', id: first.id }, 400); // the active card stays

  const second = await api({ action: 'save', name: '第二张', text: '你是另一个助手。' });
  await api({ action: 'activate', id: second.id });
  assert.equal(fs.readFileSync(prompt, 'utf8'), '你是另一个助手。');
  await api({ action: 'delete', id: first.id, if_revision: 2 });

  await h.restartGateway();
  const rows = (await api({ action: 'list' })).items as any[];
  assert.deepEqual(rows.map((row) => row.id), [second.id]);
  assert.equal(rows[0].active, true);
  assert.equal((await api({ action: 'get', id: first.id }, 404)).error.length > 0, true);
});
