import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { Harness, MCP_TOKEN, OWNER, textOf } from './harness.ts';

const chatKey = 'c2c:' + OWNER;

async function context(h: Harness, backend: 'agy' | 'claude', args: object = {}) {
  const res = await fetch('http://127.0.0.1:' + h.mcpPort + '/api/context', {
    method: 'POST',
    headers: {'content-type': 'application/json', authorization: 'Bearer ' + MCP_TOKEN},
    body: JSON.stringify({chatKey, backend, ...args}),
  });
  assert.equal(res.status, 200);
  return await res.json() as any;
}

async function say(h: Harness, id: string, text: string) {
  h.c2c(id, text);
  return textOf(await h.waitFor(() => h.ownerReplies(id)[0]));
}

test('Gemini archives a paginated full transcript and starts fresh after /new', {timeout:25000}, async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  await h.start();
  await h.ready();
  await say(h, 'to-agy', '/model agy-sonnet');
  const long = '原文开头 ' + '长'.repeat(1000) + ' 完整的原文末尾';
  await say(h, 'first', long);
  for (let i = 0; i < 27; i++) await say(h, 'line-'+i, '第 '+i+' 条旧对话');
  h.c2c('cancelled', 'SLOW 等待中的旧问题');
  await h.waitFor(() => h.jsonl('fake-agy-calls.jsonl').find(row => row.prompt.includes('等待中的旧问题')));
  const old = await context(h, 'agy');
  assert.equal(old.messages.length, 50);
  assert.ok(old.nextBefore);
  const first = await context(h, 'agy', {before:old.nextBefore});
  assert.equal(first.messages[0].text, long);
  assert.equal(first.messages.length + old.messages.length, 57);
  assert.equal(h.state().chats[chatKey].history.length, 24);

  assert.match(await say(h, 'archive', '/new'), /已归档/);
  const active = await context(h, 'agy');
  assert.deepEqual(active.messages, []);
  assert.equal(active.currentEpoch, 1);
  assert.deepEqual(active.archives.map((row: any) => [row.epoch,row.count]), [[0,57]]);

  await say(h, 'fresh', '归档后的新问题');
  const fresh = await h.waitFor(() => h.jsonl('fake-agy-calls.jsonl').find(row => row.prompt.includes('归档后的新问题')));
  assert.doesNotMatch(fresh.prompt, /旧对话|等待中的旧问题|完整的原文末尾/);
  assert.equal(h.ownerReplies('cancelled').length, 0);
  await h.waitFor(() => h.state().chats?.[chatKey]?.history?.some((row: {role: string}) => row.role === 'assistant'), 8000, 'saved fresh reply');
  await h.restartGateway();
  const archived = await context(h, 'agy', {epoch:0, before:old.nextBefore});
  assert.equal(archived.messages[0].text, long);
  assert.deepEqual((await context(h, 'agy')).messages.map((row: any) => row.role), ['user','assistant']);
});

test('Claude imports existing history once and archives its own context independently', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  fs.mkdirSync(h.file('media'));
  const legacy = h.file('media/legacy.png').replaceAll('\\', '/');
  fs.writeFileSync(legacy, '');
  fs.writeFileSync(h.file('claude-state.json'), JSON.stringify({chats:{[chatKey]:{
    epoch:0, seq:1, sessions:{}, history:[{seq:1,role:'user',sender:'旧用户',text:'旧版保留的 Claude 记录',ts:1,media:[legacy]}],
  }}}));
  await h.start();
  await h.ready();
  await say(h, 'to-agy', '/model agy-sonnet');
  await say(h, 'agy', 'Gemini 当前仍有这段');
  await say(h, 'switch', '/model claude-opus');
  await say(h, 'claude', '一条 Claude 消息');
  const old = await context(h, 'claude');
  assert.deepEqual(old.messages.map((row: any) => row.role), ['user','user','assistant']);
  assert.equal(old.messages[0].text, '旧版保留的 Claude 记录');
  assert.deepEqual(old.messages[0].attachments, [
    {name:'legacy.png',kind:'image',src:'https://qqbot-attachments.invalid/legacy.png'},
  ]);

  assert.match(await say(h, 'archive', '/new'), /已归档 Claude/);
  assert.equal((await context(h, 'claude')).messages.length, 0);
  assert.deepEqual((await context(h, 'claude', {epoch:0})).messages, old.messages);
  assert.equal((await context(h, 'agy')).messages[0].text, 'Gemini 当前仍有这段');

  await say(h, 'fresh', 'Claude 新会话');
  const calls = h.jsonl('fake-claude-calls.jsonl');
  assert.doesNotMatch(calls.at(-1).prompt, /旧版保留|一条 Claude 消息/);
});

test('a failed archive leaves the active context intact', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  await h.start();
  await h.ready();
  await say(h, 'to-agy', '/model agy-sonnet');
  await say(h, 'original', '需要保留的消息');
  const db = h.file('context.sqlite3');
  fs.renameSync(db, db + '.saved');
  fs.mkdirSync(db);
  const error = await say(h, 'reset-error', '/new');
  assert.match(error, /本地状态保存失败/);
  assert.equal(h.state().chats[chatKey].contextEpoch, undefined);
  assert.equal(h.state().chats[chatKey].history[0].text, '需要保留的消息');
});


test('an archived context can be deleted; the current one cannot', {timeout:25000}, async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  await h.start();
  await h.ready();
  await say(h, 'to-agy', '/model agy-sonnet');
  await say(h, 'old', '要删掉的旧对话');
  assert.match(await say(h, 'archive', '/new'), /已归档/);
  await say(h, 'kept', '留下的新对话');
  assert.deepEqual((await context(h, 'agy')).archives.map((row: any) => row.epoch), [0]);

  const post = (args: object) => fetch('http://127.0.0.1:' + h.mcpPort + '/api/context', {
    method: 'POST',
    headers: {'content-type': 'application/json', authorization: 'Bearer ' + MCP_TOKEN},
    body: JSON.stringify({chatKey, backend: 'agy', action: 'delete', ...args}),
  });
  const current = await post({epoch: 1});
  assert.equal(current.status, 400, 'the live context is archived with /new, not deleted');
  const deleted = await post({epoch: 0});
  assert.equal(deleted.status, 200);
  assert.ok((await deleted.json() as any).deleted >= 2);
  assert.equal((await post({epoch: 0})).status, 404);

  const after = await context(h, 'agy');
  assert.deepEqual(after.archives, []);
  assert.ok(after.messages.some((row: any) => row.text.includes('留下的新对话')), 'the current context is untouched');
  assert.deepEqual((await context(h, 'agy', {epoch: 0})).messages, []);
});
