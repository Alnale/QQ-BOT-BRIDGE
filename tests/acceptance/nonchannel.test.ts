import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrivateKey, sign } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { freePort, GROUP, GUEST, Harness, MCP_TOKEN, OWNER, ROOT } from './harness.ts';

test('Webhook matches the official Ed25519 challenge, checks signed bytes and delivers once', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  const port = await freePort();
  // Public test vector from QQ's callback validation documentation.
  const app = '11111111', secret = 'DG5g3B4j9X2KOErG';
  await h.start({ QQ_EVENT_TRANSPORT: 'webhook', QQ_APP_ID: app, QQ_APP_SECRET: secret,
    QQ_MCP_PORT: '0', QQ_WEBHOOK_PORT: String(port) });
  await h.waitFor(() => h.state().gateway?.state === 'listening');
  const base = 'http://127.0.0.1:' + port;
  const post = (raw: string, headers = {}) => fetch(base + '/qq/webhook', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bot-appid': app, ...headers }, body: raw });
  assert.equal((await fetch(base + '/api')).status, 404);
  assert.equal((await fetch(base + '/mcp')).status, 404);
  const challenge = await post(JSON.stringify({ op: 13, d: { event_ts: '1725442341', plain_token: 'Arq0D5A61EgUu4OxUvOp' } }));
  assert.deepEqual(await challenge.json(), { plain_token: 'Arq0D5A61EgUu4OxUvOp',
    signature: '87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706' });
  const raw = JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', id: 'event-1', d: {
    id: 'msg-hook', author: { user_openid: OWNER }, content: '/ping', attachments: [],
  } }, null, 2);
  const seed = Buffer.from(secret.repeat(32)).subarray(0, 32);
  const key = createPrivateKey({key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8'});
  const headers = (ts: string) => ({ 'x-signature-ed25519': sign(null, Buffer.from(ts + raw), key).toString('hex'), 'x-signature-timestamp': ts });
  const current = headers(String(Math.floor(Date.now() / 1000)));
  assert.equal((await post(raw + ' ', current)).status, 401);
  assert.equal((await post(raw, headers('1725442341'))).status, 401);
  assert.equal((await post(raw, { ...current, 'x-bot-appid': 'other' })).status, 403);
  assert.equal(h.state().gateway.state, 'listening');
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await post(raw, current)).json(), { op: 12, d: 0 });
  await h.waitFor(() => h.ownerReplies('msg-hook')[0]);
  assert.equal(h.state().gateway.state, 'online');
  assert.equal(h.ownerReplies('msg-hook').length, 1);
  assert.ok(!h.calls.some(c => c.url.startsWith('/gateway')));
});

test('both WSS shards identify within the concurrency budget and resume independently', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  h.shardConcurrency = 1;
  h.heartbeatMs = 250;
  await h.start({ QQ_WS_SHARDS: 'auto' });
  await h.waitFor(() => h.wsMessages.filter(m => m.op === 2).length === 2, 15000);
  assert.deepEqual(h.wsMessages.filter(m => m.op === 2).map(m => m.d.shard).sort(), [[0,2],[1,2]]);
  assert.ok(h.identifyTimes[1]! - h.identifyTimes[0]! >= 4800);
  for (const id of [0,1]) h.shardPacket(id, { op: 0, s: 21 + id, t: 'READY', d: { session_id: 's-' + id, user: { id: 'bot' } } });
  await h.waitFor(() => h.state().gateway?.state === 'online');
  h.shardPacket(1, { op: 7 });
  const resume = await h.waitFor(() => h.wsMessages.find(m => m.op === 6));
  assert.deepEqual([resume.d.session_id, resume.d.seq], ['s-1',22]);
  assert.equal(h.wsMessages.filter(m => m.op === 2).length, 2);
});

test('owner platform operations, native replies and subscription changes through the public entry points', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  await h.start({ QQ_ENABLE_INTERACTION: 'true', QQ_ENABLE_GROUP_MEMBER_EVENT: 'true' });
  await h.ready();
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', { id: 'm-group', group_openid: GROUP, author: { member_openid: OWNER }, content: '/ping' });
  h.c2c('m-guest', '/ping', {author: { user_openid: GUEST }});
  await h.waitFor(() => h.state().inbox?.['m-group'] && h.state().inbox?.['m-guest']);
  const endpoint = 'http://127.0.0.1:' + h.mcpPort + '/mcp?client=qa';
  let session = '';
  const rpc = (method: string, params: unknown) => fetch(endpoint, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + MCP_TOKEN, ...(session ? {'mcp-session-id': session} : {}) },
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}) });
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'qa', version: '1' } });
  session = init.headers.get('mcp-session-id')!;
  const call = async (name: string, args: object) => (await (await rpc('tools/call', { name, arguments: args })).json()).result;
  const owner = {chat_key: 'group:' + GROUP, msg_id: 'm-group'};
  const platform = (op: string, args: object = {}) => call('qq_bot_platform', { ...owner, operation: op, ...args });
  assert.equal((await platform('image-delete', { id: 'x', chat_key: 'c2c:' + GUEST, msg_id: 'm-guest' })).isError, true);
  assert.equal(h.calls.filter(c => c.method === 'DELETE').length, 0);
  const cases = [
    ['share-link', {body:{callback_data:'invite'}}, 'POST', '/v2/generate_url_link'],
    ['group-bot-state', {id: GROUP}, 'GET', '/v2/groups/' + GROUP + '/bot_state'],
    ['menu-set', {body:{buttons:[]}}, 'PUT', '/v2/menu'],
    ['panel-list', {query:{scope:'group',cursor:'a b'}}, 'GET', '/v2/panels?scope=group&cursor=a%20b'],
    ['panel-target', {id:'p1',body:{op:'add',group_openids:[GROUP]}}, 'PUT', '/v2/panels/p1/target'],
    ['strategy-update', {id:'s1',body:{enable:true}}, 'PATCH', '/v2/groups/join_approval_strategy/s1'],
    ['strategy-execute', {id:'s1',body:{}}, 'POST', '/v2/groups/join_approval_strategy/s1/execute'],
    ['image-delete', {id:'i1'}, 'DELETE', '/v2/media-images/i1/delete'],
  ] as const;
  for (const [op, args, method, url] of cases) {
    const result = await platform(op, args);
    assert.ok(!result.isError, JSON.stringify(result));
    const request = h.calls.find(c => c.method === method && c.url === url);
    assert.ok(request, op + ' ' + url);
    if ('body' in args) assert.deepEqual(request.body, args.body);
  }
  const keyboard = { content: { rows: [{ buttons: [{id:'jump', render_data:{label:'打开'}, action:{type:0, data:'https://qq.com', permission:{type:2}}}] }] } };
  const reply = await call('qq_bot_reply', { ...owner, content:'一张图', mention_user:GUEST, reference_id:'idx1', keyboard, force_verify_image_resource:true });
  assert.ok(!reply.isError, JSON.stringify(reply));
  const payload = h.calls.find(c => c.body?.message_reference)?.body;
  assert.deepEqual(payload.message_reference, {message_id:'idx1'});
  assert.equal(payload.markdown.content, '<qqbot-at-user id="' + GUEST + '" /> 一张图');
  assert.equal(payload.markdown.force_verify_image_resource, true);
  assert.deepEqual(payload.keyboard, keyboard);
  const template = {template_id: 12, params: [{key: 'title', values: ['模板标题']}]};
  const templated = await call('qq_bot_reply', {...owner, content:'模板预览', markdown_template:template});
  assert.ok(!templated.isError, JSON.stringify(templated));
  assert.deepEqual(h.calls.find(c => c.body?.markdown?.template_id === 12)?.body.markdown, template);
  const change = (ts: number, op: number) => h.pushEvent('SUBSCRIBE_MESSAGE_STATUS', {openid:OWNER, result:[{template_id:12, custom_template_id:'x', op, update_ts:ts}]});
  change(12,2); change(3,1);
  h.pushEvent('GROUP_MEMBER_ADD', {group_openid:GROUP,member_openid:GUEST});
  h.pushEvent('INTERACTION_CREATE', {id:'feedback',type:13,scene:'c2c',user_openid:OWNER,data:{resolved:{button_data:'good'}}});
  await h.waitFor(() => h.state().qqEvents?.length >= 4);
  assert.equal(h.calls.filter(c => c.url === '/interactions/feedback').length,0);
  const status = await platform('subscription-status', {id:'c2c:' + OWNER});
  assert.equal(JSON.parse(status.content[0].text)['12:x'].op,2);
  const {stdout} = await promisify(execFile)(h.which, ['platform','event-list'], {env:h.env, cwd:ROOT, windowsHide:true});
  assert.ok(JSON.parse(stdout).some((e: any) => e.t === 'GROUP_MEMBER_ADD'));
});

test('a dsh-only installation defaults to DeepSeek without needing .env AGY_MODEL', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  await h.start({ CLAUDE_BIN: '', AGY_BIN: '', AGY_MODEL: '', DSH_PROVIDER: 'deepseek-account' });
  await h.ready();
  h.c2c('dsh-default-1', '测试默认DeepSeek');
  const reply = await h.waitFor(
    () => h.ownerReplies('dsh-default-1').find((c) => String(c.body?.content ?? '').includes('DeepSeek假装回答')),
    12000,
    'dsh default reply',
  );
  assert.match(String(reply.body?.content ?? ''), /测试默认DeepSeek/);
  const calls = h.jsonl('dsh-calls.jsonl');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, '["deepseek-account","deepseek-flash"]');

  // Silent scan status is exposed on /api/overview and refreshable via /api/backends/rescan.
  const headers = { authorization: `Bearer ${MCP_TOKEN}`, 'content-type': 'application/json' };
  const ov = await (await fetch(`http://127.0.0.1:${h.mcpPort}/api/overview`, { headers })).json();
  assert.equal(ov.backends?.deepseek?.available, true);
  assert.equal(ov.backends?.defaultModel, 'deepseek-flash-high');
  const rescanned = await (await fetch(`http://127.0.0.1:${h.mcpPort}/api/backends/rescan`, { method: 'POST', headers, body: '{}' })).json();
  assert.equal(rescanned.deepseek?.available, true);
  assert.ok(rescanned.scannedAt >= ov.backends.scannedAt);

  // Global default model can be overridden and restored to automatic detection.
  const updated = await (await fetch(`http://127.0.0.1:${h.mcpPort}/api/backends/default-model`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'deepseek-v4-pro-max' }),
  })).json();
  assert.equal(updated.ok, true);
  assert.equal(updated.defaultModel, 'deepseek-v4-pro-max');
  assert.equal(updated.defaultModelCustom, true);
  assert.equal(h.state().defaultModel, 'deepseek-v4-pro-max');

  const restored = await (await fetch(`http://127.0.0.1:${h.mcpPort}/api/backends/default-model`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: '' }),
  })).json();
  assert.equal(restored.ok, true);
  assert.equal(restored.defaultModel, 'deepseek-flash-high');
  assert.equal(restored.defaultModelCustom, false);
  assert.equal(h.state().defaultModel, null);
});


