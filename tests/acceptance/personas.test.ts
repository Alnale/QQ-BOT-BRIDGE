import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXE, Harness, MCP_TOKEN } from './harness.ts';

test('persona cards support unified backend binding, single-card-per-backend replacement, unbind, and clean unbound runs', async t => {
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
  const instructions = async (client: string) => {
    const res = await fetch(`http://127.0.0.1:${h.mcpPort}/mcp?client=${client}`, {
      method: 'POST', headers: { authorization: `Bearer ${MCP_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result.instructions as string;
  };

  const initial = await api({ action: 'list' });
  assert.deepEqual(initial.items, []);
  assert.deepEqual(initial.bindings, { claude: '', gemini: '', deepseek: '', 'third-party': '' });

  // Fresh install without claude-system-prompt.md or any bound persona must invoke Claude cleanly.
  h.c2c('persona-claude-default', '无预设人设测试');
  const bareCall = await h.waitFor(() => h.jsonl('fake-claude-calls.jsonl').find(row => row.prompt.includes('无预设人设测试')));
  assert.equal(bareCall.args.includes('--system-prompt-file'), false);
  await h.waitFor(() => h.ownerReplies('persona-claude-default').some(c => c.body.content.includes('Claude 假装回答：无预设人设测试')));

  // Create cards (unbound by default), edit, search, optimistic lock.
  const first = await api({ action: 'save', name: '测试人设', text: '你是测试助手。' });
  assert.equal(first.revision, 1);
  assert.equal(first.active, false);
  assert.deepEqual(first.targets, []);
  assert.equal((await api({ action: 'get', id: first.id })).text, '你是测试助手。');
  assert.deepEqual((await api({ action: 'list', query: '测试人' })).items.map((x: any) => x.id), [first.id]);
  await api({ action: 'update', id: first.id, text: '被改掉了', if_revision: 0 }, 409);

  const edited = await api({ action: 'update', id: first.id, name: '测试人设 2', if_revision: 1 });
  assert.equal(edited.revision, 2);
  assert.equal(fs.existsSync(prompt), false); // editing an unbound card does not create the prompt mirror

  // Bind to Claude via legacy 'activate' action.
  const boundClaude = await api({ action: 'activate', id: first.id });
  assert.equal(boundClaude.restartRequired, true);
  assert.equal(boundClaude.bindings.claude, first.id);
  assert.equal(fs.readFileSync(prompt, 'utf8'), '你是测试助手。');
  await api({ action: 'delete', id: first.id }, 400); // bound card cannot be deleted

  // Save a second card directly bound to Gemini, and a third card for third-party MCP.
  const geminiText = '只供 Gemini 使用的角色卡。';
  const thirdText = '只供第三方 MCP 使用的角色卡。';
  const geminiCard = await api({ action: 'save', name: 'Gemini 专属', text: geminiText, targets: ['gemini'] });
  assert.deepEqual(geminiCard.targets, ['gemini']);
  assert.equal(geminiCard.restartRequired, false);

  const thirdCard = await api({ action: 'save', name: '第三方专属', text: thirdText });
  const boundThird = await api({ action: 'bind', target: 'third-party', id: thirdCard.id });
  assert.equal(boundThird.restartRequired, false);
  assert.equal(boundThird.bindings['third-party'], thirdCard.id);
  assert.equal(fs.readFileSync(prompt, 'utf8'), '你是测试助手。');
  await api({ action: 'list', target: 'unknown' }, 400);

  const geminiInstructions = await instructions('agy');
  const thirdInstructions = await instructions('other-client');
  assert.ok(geminiInstructions.includes(geminiText) && !geminiInstructions.includes(thirdText));
  assert.ok(thirdInstructions.includes(thirdText) && !thirdInstructions.includes(geminiText));

  h.c2c('persona-model-switch', '/model neon');
  await h.waitFor(() => h.ownerReplies('persona-model-switch')[0]);
  h.c2c('persona-gemini-turn', '检查独立人设');
  const turn = await h.waitFor(() => h.jsonl('fake-agy-calls.jsonl').find(row => row.prompt.includes('检查独立人设')));
  assert.ok(turn.prompt.includes(geminiText) && !turn.prompt.includes(thirdText) && !turn.prompt.includes('你是测试助手。'));

  // Unbind Gemini -> next turn and MCP instructions no longer receive Gemini persona and do not error.
  const unboundGemini = await api({ action: 'unbind', target: 'gemini', id: geminiCard.id });
  assert.equal(unboundGemini.bindings.gemini, '');
  assert.deepEqual(unboundGemini.unboundTargets, ['gemini']);
  assert.equal(unboundGemini.restartRequired, false);
  assert.equal((await instructions('agy')).includes(geminiText), false);
  h.c2c('persona-gemini-unbound', '解绑后消息');
  const unboundTurn = await h.waitFor(() => h.jsonl('fake-agy-calls.jsonl').find(row => row.prompt.includes('解绑后消息')));
  assert.equal(unboundTurn.prompt.includes(geminiText), false);

  // Each backend binds at most one card: binding 'second' to Claude replaces 'first'.
  const second = await api({ action: 'save', name: '第二张', text: '你是另一个助手。' });
  const replaced = await api({ action: 'bind', target: 'claude', id: second.id });
  assert.equal(replaced.previousId, first.id);
  assert.equal(replaced.bindings.claude, second.id);
  assert.equal(fs.readFileSync(prompt, 'utf8'), '你是另一个助手。');
  // Now 'first' has no bindings and can be deleted cleanly.
  await api({ action: 'delete', id: first.id, if_revision: 2 });

  // Unbind Claude -> removes claude-system-prompt.md mirror and Claude starts without --system-prompt-file.
  const unboundClaude = await api({ action: 'unbind', target: 'claude' });
  assert.equal(unboundClaude.restartRequired, true);
  assert.equal(unboundClaude.bindings.claude, '');
  assert.equal(fs.existsSync(prompt), false);

  // Even if a stale legacy app/claude-system-prompt.md exists on disk, explicit unbind wins.
  fs.mkdirSync(path.join(project, 'app'), { recursive: true });
  fs.writeFileSync(path.join(project, 'app', 'claude-system-prompt.md'), '旧版残留提示词');

  await h.restartGateway();
  h.c2c('persona-claude-switch-1', '/model sonnet');
  await h.waitFor(() => h.ownerReplies('persona-claude-switch-1')[0]);
  h.c2c('persona-claude-unbound-turn', 'Claude解绑后对话');
  const claudeAfterUnbind = await h.waitFor(() => h.jsonl('fake-claude-calls.jsonl').find(row => row.prompt.includes('Claude解绑后对话')));
  assert.equal(claudeAfterUnbind.args.includes('--system-prompt-file'), false);

  // Re-bind 'second' to Claude, delete the mirrored file, restart gateway -> auto-restored when spawning Claude.
  await api({ action: 'bind', target: 'claude', id: second.id });
  assert.equal(fs.readFileSync(prompt, 'utf8'), '你是另一个助手。');
  fs.rmSync(prompt);

  await h.restartGateway();
  const rows = (await api({ action: 'list' })).items as any[];
  assert.equal(rows.find(r => r.id === second.id)?.targets.includes('claude'), true);
  assert.equal((await api({ action: 'get', id: first.id }, 404)).error.length > 0, true);

  h.c2c('persona-claude-restored', '恢复人设文件测试');
  const restoredCall = await h.waitFor(() => h.jsonl('fake-claude-calls.jsonl').find(row => row.prompt.includes('恢复人设文件测试')));
  const flagIdx = restoredCall.args.indexOf('--system-prompt-file');
  assert.ok(flagIdx >= 0);
  assert.equal(restoredCall.args[flagIdx + 1], prompt);
  assert.equal(fs.readFileSync(prompt, 'utf8'), '你是另一个助手。');
});

test('legacy per-backend persona books migrate into the unified book with bindings preserved', async t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-persona-migrate-'));
  fs.copyFileSync(EXE, path.join(project, 'QQBot.exe'));
  const h = new Harness(path.join(project, 'QQBot.exe'));
  t.after(async () => {
    h.stop();
    await fs.promises.rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const cid = '1700000000001-aaaaaaaaaaaaaaaaaaaaaaaa';
  const gid = '1700000000002-bbbbbbbbbbbbbbbbbbbbbbbb';
  fs.writeFileSync(path.join(h.tmp, 'personas.json'), JSON.stringify({
    active: cid,
    items: [{ id: cid, name: '旧 Claude 卡', text: '旧 Claude 内容', revision: 1, updated_at: 100 }],
  }));
  fs.writeFileSync(path.join(h.tmp, 'personas-gemini.json'), JSON.stringify({
    active: gid,
    items: [{ id: gid, name: '旧 Gemini 卡', text: '旧 Gemini 内容', revision: 1, updated_at: 200 }],
  }));

  await h.start();
  await h.ready();
  const res = await fetch('http://127.0.0.1:' + h.mcpPort + '/api/personas', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + MCP_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.bindings.claude, cid);
  assert.equal(body.bindings.gemini, gid);
  assert.equal(body.bindings.deepseek, '');
  assert.equal(body.bindings['third-party'], '');
  assert.deepEqual(body.items.map((x: any) => x.id).sort(), [cid, gid].sort());
});
