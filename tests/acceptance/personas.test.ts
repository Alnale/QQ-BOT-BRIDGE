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
  const h = new Harness(path.join(project, 'QQBot.exe'));
  t.after(async () => {
    h.stop();
    await fs.promises.rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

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

  const geminiText = '只供 Gemini 使用的角色卡。';
  const thirdText = '只供第三方 MCP 使用的角色卡。';
  for (const [target, text] of [['gemini', geminiText], ['third-party', thirdText]]) {
    assert.deepEqual((await api({ action: 'list', target })).items, []);
    const card = await api({ action: 'save', target, name: '同名人设', text });
    assert.equal((await api({ action: 'activate', target, id: card.id })).restartRequired, false);
    assert.equal((await api({ action: 'list', target })).active, card.id);
    await api({ action: 'get', target, id: first.id }, 404);
    await api({ action: 'get', target: 'claude', id: card.id }, 404);
    assert.equal(fs.readFileSync(prompt, 'utf8'), '你是测试助手。');
  }
  await api({ action: 'list', target: 'unknown' }, 400);

  const instructions = async (client: string) => {
    const res = await fetch(`http://127.0.0.1:${h.mcpPort}/mcp?client=${client}`, {
      method: 'POST', headers: { authorization: `Bearer ${MCP_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result.instructions as string;
  };
  const geminiInstructions = await instructions('agy');
  const thirdInstructions = await instructions('other-client');
  assert.ok(geminiInstructions.includes(geminiText) && !geminiInstructions.includes(thirdText));
  assert.ok(thirdInstructions.includes(thirdText) && !thirdInstructions.includes(geminiText));
  h.c2c('persona-model-switch', '/model neon');
  await h.waitFor(() => h.ownerReplies('persona-model-switch')[0]);
  h.c2c('persona-gemini-turn', '检查独立人设');
  const turn = await h.waitFor(() => h.jsonl('fake-agy-calls.jsonl').find(row => row.prompt.includes('检查独立人设')));
  assert.ok(turn.prompt.includes(geminiText) && !turn.prompt.includes(thirdText) && !turn.prompt.includes('你是测试助手。'));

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
