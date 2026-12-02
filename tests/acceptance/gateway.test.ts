// Acceptance suite for the gateway, black box: QQ events in over the fake WebSocket, OpenAPI calls,
// data files, the MCP endpoint and the management API out. Runs against the Node or the C gateway
// (see harness.ts). Run: npm run test:c
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { EXE, Harness, OWNER, GUEST, DM_ONLY, GROUP_ONLY, GROUP, MCP_TOKEN, ROOT, sleep, textOf } from './harness.ts';

const h = new Harness();
const c2c = h.c2c.bind(h);
const ownerReplies = h.ownerReplies.bind(h);
const chatModel = () => h.state().chats?.[`c2c:${OWNER}`]?.model;
const ownerChat = () => h.state().chats?.[`c2c:${OWNER}`] || {};
const agyCalls = () => h.jsonl('fake-agy-calls.jsonl');
const claudeCalls = () => h.jsonl('fake-claude-calls.jsonl');
const callFor = (msgId: string) => agyCalls().filter((c) => c.prompt.includes(`msg_id=${msgId}`));
const buttonsOf = (c: { body: any }): any[] => c.body.keyboard.content.rows.flatMap((r: any) => r.buttons);

before(async () => {
  h.apiResponse = (call) => (call.url === '/token' ? { access_token: 'verified-token', expires_in: 7200 } : undefined);
  await h.start({
    DSH_PROVIDER: 'deepseek-account',
    ALL_PROXY: 'socks5h://127.0.0.1:1080',
    HTTP_PROXY: 'http://127.0.0.1:8888',
    HTTPS_PROXY: 'http://127.0.0.1:8888',
  });
  const identify = await h.ready();
  assert.equal(identify.d.intents, 1 << 25);
});

after(() => h.stop());

test('owner /ping in private chat is answered', async () => {
  c2c('m-ping', '/ping');
  const reply = await h.waitFor(() => ownerReplies('m-ping')[0], 8000, 'ping reply');
  assert.match(textOf(reply), /在线/);
});

test('/model help lists the Gemini, Claude and DeepSeek models as buttons, plus settings actions', async () => {
  c2c('m-model', '/model');
  const reply = await h.waitFor(() => ownerReplies('m-model')[0], 8000, 'model help');
  assert.equal(reply.body.msg_type, 2);
  const labels = buttonsOf(reply).map((b) => b.render_data.label);
  assert.deepEqual(labels, ['4 Carbon', '4 Neon', '4 Hydrogen', '5.5 Opus', '5.5 Sonnet', '5.5 Haiku', 'V4.1 Flash', 'V4 Pro', '推理等级', '默认模型', '新对话']);
  assert.match(textOf(reply), /Gemini\n- 4 Carbon · \/model carbon\n- 4 Neon · \/model neon\n- 4 Hydrogen · \/model hydrogen\nClaude[\s\S]*DeepSeek\n- V4\.1 Flash · \/model deepseek-flash\n- V4 Pro · \/model deepseek-pro/);
  assert.equal(reply.body.keyboard.content.rows[0].buttons[0].action.type, 2);
});

test('whitelisted group guests can switch models, while sensitive commands stay owner-only', async () => {
  const groupReply = (id: string) => h.sentTo(`/v2/groups/${GROUP}`).find((c) => c.body.msg_id === id);
  const guestSays = (id: string, content: string) =>
    h.pushEvent('GROUP_AT_MESSAGE_CREATE', { id, group_openid: GROUP, content, attachments: [], author: { member_openid: GUEST, member_nickname: '路人甲', member_role: 'member' } });

  guestSays('g-model-guest', '/model neon');
  const switched = await h.waitFor(() => groupReply('g-model-guest'), 8000, 'whitelist model switch');
  assert.match(textOf(switched), /Gemini 4 Neon/);

  guestSays('g-model-back', '/model default');
  await h.waitFor(() => groupReply('g-model-back'), 8000, 'model restored');

  guestSays('g-remind-guest', '/提醒 10分钟后 喝水');
  const refused = await h.waitFor(() => groupReply('g-remind-guest'), 8000, 'owner-only reminder');
  assert.match(textOf(refused), /仅对机器人管理员开放/);
});

test('group chatter without @ becomes context; mentions and roles are resolved', async () => {
  h.pushEvent('GROUP_MESSAGE_CREATE', {
    id: 'g-chat', group_openid: GROUP, content: `今晚吃什么 <@${GUEST}>`, attachments: [],
    author: { member_openid: 'SOMEONE', member_nickname: '小明' },
    mentions: [{ member_openid: GUEST, member_nickname: '路人甲' }],
  });
  const stored = await h.waitFor(
    () => {
      const gc = h.state().chats?.[`group:${GROUP}`]?.groupContext;
      return gc?.some((e: any) => e.sender === '小明' && e.text.includes('@路人甲')) ? gc : null;
    },
    8000,
    'group context stored'
  );
  assert.equal(stored[0].sender, '小明');
  // An @bot message routed to Claude takes that context with it (the fake CLI answers it).
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'g-ask', group_openid: GROUP, content: '大家在聊啥', attachments: [],
    author: { member_openid: OWNER, member_nickname: '群主本人', member_role: 'owner' },
  });
  await h.waitFor(
    () => claudeCalls().some((c) => c.prompt.includes('msg_id=g-ask') && c.prompt.includes('@路人甲')),
    8000,
    'context carried to the model'
  );
});

test('quoted content (message_type 103) and forwarded chat records reach the model', async () => {
  c2c('m-quote', '这句话什么意思', {
    message_type: 103,
    message_scene: { ext: ['ref_msg_idx=REFIDX_1', 'msg_idx=IDX_Q'] },
    msg_elements: [{ msg_idx: 'REFIDX_1', content: '被引用的原话', attachments: [] }],
  });
  c2c('m-record', '', {
    message_type: 102,
    msg_elements: [{ content: '第一条记录' }, { content: '第二条记录' }],
  });
  const st = await h.waitFor(() => {
    const s = h.state();
    return s.inbox?.['m-quote'] && s.inbox?.['m-record'] && s;
  }, 8000, 'inbox entries');
  assert.equal(st.inbox['m-quote'].quotedMessage.text, '被引用的原话');
  assert.match(st.inbox['m-record'].content, /转发的聊天记录[\s\S]*第一条记录[\s\S]*第二条记录/);
});

test('button / menu interaction is acknowledged and run as a command', async () => {
  h.pushEvent('INTERACTION_CREATE', {
    id: 'itx-1', type: 11, chat_type: 2, scene: 'c2c', user_openid: OWNER,
    data: { type: 11, resolved: { button_data: '/ping', button_id: 'b0_0' } },
  });
  await h.waitFor(() => h.calls.find((c) => c.method === 'PUT' && c.url === '/interactions/itx-1'), 8000, 'interaction ack');
  const reply = await h.waitFor(
    () => h.sentTo(`/v2/users/${OWNER}`).find((c) => textOf(c).includes('在线') && c.body.msg_id !== 'm-ping'),
    8000,
    'reply to button'
  );
  assert.ok(reply);
});

test("/撤回 recalls the bot's latest message in the chat", async () => {
  c2c('m-recall', '/撤回');
  await h.waitFor(() => h.calls.find((c) => c.method === 'DELETE' && c.url.startsWith(`/v2/users/${OWNER}/messages/sent-`)), 8000, 'recall DELETE');
});

test('due scheduled messages are sent', async () => {
  fs.writeFileSync(h.file('schedule.json'), JSON.stringify([
    { id: 'sch1', chatKey: `c2c:${OWNER}`, text: '提醒：喝水', at: Date.now() - 1000, persona: 'Claude', createdAt: Date.now(), tries: 0 },
  ]));
  await h.waitFor(() => h.sentTo(`/v2/users/${OWNER}`).find((c) => textOf(c) === '提醒：喝水'), 8000, 'scheduled send');
  await h.waitFor(() => h.readJson('schedule.json')?.length === 0, 4000, 'schedule cleared');
});

test('duplicate delivery of the same message is ignored', async () => {
  const before = ownerReplies('m-dup').length;
  c2c('m-dup', '/ping', { message_scene: { ext: ['msg_idx=IDX_DUP'] } });
  c2c('m-dup2', '/ping', { message_scene: { ext: ['msg_idx=IDX_DUP'] } }); // same msg_idx, other id
  await h.waitFor(() => ownerReplies('m-dup').length > 0, 8000, 'first copy answered');
  await sleep(800);
  assert.equal(ownerReplies('m-dup2').length, 0);
  assert.equal(before, 0);
});

test('/model claude-opus low switches to Opus Low; /effort changes only the tier', async () => {
  c2c('m-opus', '/model claude-opus low');
  await h.waitFor(() => chatModel() === 'claude-code-opus-low', 8000, 'opus low selected');
  c2c('m-eff', '/effort medium');
  await h.waitFor(() => chatModel() === 'claude-code-opus-medium', 8000, 'tier changed');
  c2c('m-eff-bad', '/effort ultra');
  const bad = await h.waitFor(() => ownerReplies('m-eff-bad')[0], 8000, 'bad tier reply');
  assert.match(textOf(bad), /low \/ medium \/ high \/ xhigh \/ max/);
  assert.equal(chatModel(), 'claude-code-opus-medium');
  c2c('m-eff-list', '/effort');
  const list = await h.waitFor(() => ownerReplies('m-eff-list')[0], 8000, 'tier list');
  assert.deepEqual(buttonsOf(list).map((b) => b.action.data), ['/effort low', '/effort medium', '/effort high', '/effort xhigh', '/effort max']);
});

test('/model claude-sonnet max and /model haiku select the direct Claude models', async () => {
  c2c('m-sonnet', '/model claude-sonnet max');
  await h.waitFor(() => chatModel() === 'claude-code-sonnet-max', 8000, 'sonnet max');
  c2c('m-haiku', '/model haiku');
  await h.waitFor(() => chatModel() === 'claude-code-haiku-high', 8000, 'haiku');
  c2c('m-back', '/model default');
  await h.waitFor(() => chatModel() === null, 8000, 'back to default');
});

test('Gemini runs on agy the way Claude runs on claude: --model <family> --effort <tier>, one conversation per family', async () => {
  const modelArgs = (call: any) => {
    const i = call.args.indexOf('--model');
    return call.args.slice(i, i + 4);
  };
  c2c('m-neon', '/model neon');
  await h.waitFor(() => chatModel() === 'gemini-4-neon-high', 8000, 'neon selected');
  c2c('m-neon-1', '你好');
  await h.waitFor(() => ownerReplies('m-neon-1').some((r) => textOf(r).includes('假装的回答：你好')), 15000, 'gemini answer');
  const first = callFor('m-neon-1')[0];
  assert.deepEqual(modelArgs(first), ['--model', 'gemini-4-neon', '--effort', 'high']);
  assert.ok(!first.args.includes('--conversation'));
  // A tier change keeps the conversation, like Claude: the process restarts on it with the new effort.
  c2c('m-neon-eff', '/effort xhigh');
  await h.waitFor(() => chatModel() === 'gemini-4-neon-xhigh', 8000, 'neon xhigh');
  c2c('m-neon-2', '再来');
  await h.waitFor(() => ownerReplies('m-neon-2').length > 0, 15000, 'second answer');
  const second = callFor('m-neon-2')[0];
  assert.deepEqual(modelArgs(second), ['--model', 'gemini-4-neon', '--effort', 'xhigh']);
  assert.equal(second.args[second.args.indexOf('--conversation') + 1], first.conv);
  assert.deepEqual(Object.keys(ownerChat().conversationsByModel).filter((k) => k.startsWith('gemini-4-neon')), ['gemini-4-neon']);
  // Tiers agy does not offer are refused before anything runs.
  c2c('m-carbon-bad', '/model carbon xhigh');
  const bad = await h.waitFor(() => ownerReplies('m-carbon-bad')[0], 8000, 'carbon tier refusal');
  assert.match(textOf(bad), /low \/ medium \/ high/);
  c2c('m-hydrogen', '/model gemini 4 hydrogen medium');
  await h.waitFor(() => chatModel() === 'gemini-4-hydrogen-medium', 8000, 'hydrogen medium');
  c2c('m-gem-back', '/model default');
  await h.waitFor(() => chatModel() === null, 8000, 'back to default');
});

test('DeepSeek runs natively on dsh ACP: model, reasoning effort, MCP mount, session resume, /status and /new', async () => {
  const dshCalls = () => h.jsonl('dsh-calls.jsonl');
  c2c('m-ds', '/model deepseek');
  await h.waitFor(() => chatModel() === 'deepseek-flash-high', 8000, 'deepseek flash selected');
  c2c('m-ds-1', '测试深度求索');
  await h.waitFor(() => ownerReplies('m-ds-1').some((r) => textOf(r).includes('DeepSeek假装回答：测试深度求索')), 15000, 'deepseek answer');
  const first = dshCalls()[0];
  assert.equal(first.model, '["deepseek-account","deepseek-flash"]');
  assert.equal(first.effort, 'high');
  assert.equal(first.mcpCount, 1);
  assert.match(first.launchPatch, /id: llm-deepseek\n  disabled: true[\s\S]*provider: deepseek-account/);
  assert.equal(first.allProxy, '');
  assert.equal(first.httpsProxy, 'http://127.0.0.1:8888');
  const sessions: any[] = await getJson('/api/sessions');
  const session = sessions.find((s) => s.backend === 'deepseek' && s.pid === first.pid);
  assert.ok(session);
  const logPath = `/api/sessions/${session.id}/log`;
  let log: any[] = await getJson(logPath);
  const deadline = Date.now() + 8000;
  while (!log.some((e) => e.text === 'Error: example CLI failure') && Date.now() < deadline) {
    await sleep(50);
    log = await getJson(logPath);
  }
  assert.deepEqual(log.filter((e) => e.text.startsWith('[llm-deepseek-account]')).map((e) => [e.kind, e.text]), [
    ['info', '[llm-deepseek-account] model listing from example loaded 2 model(s), skipped 0 row(s)'],
    ['warn', '[llm-deepseek-account] model listing from example failed; using the bundled catalog'],
  ]);
  assert.equal(log.find((e) => e.text === 'Error: example CLI failure')?.kind, 'err');
  // Changing only the tier resumes the same DeepSeek session on the new reasoning effort.
  c2c('m-ds-eff', '/effort low');
  await h.waitFor(() => chatModel() === 'deepseek-flash-low', 8000, 'deepseek low');
  c2c('m-ds-2', '继续聊');
  await h.waitFor(() => ownerReplies('m-ds-2').some((r) => textOf(r).includes('DeepSeek假装回答：继续聊')), 15000, 'deepseek second answer');
  const second = dshCalls()[1];
  assert.equal(second.effort, 'low');
  assert.equal(second.sessionId, first.sessionId);
  c2c('m-ds-status', '/status');
  const st = await h.waitFor(() => ownerReplies('m-ds-status')[0], 8000, 'deepseek status');
  assert.match(textOf(st), /DeepSeek 运行中[\s\S]*DeepSeek V4\.1 Flash \(Low\)/);
  c2c('m-ds-new', '/new');
  const nw = await h.waitFor(() => ownerReplies('m-ds-new')[0], 8000, 'deepseek new');
  assert.match(textOf(nw), /已归档 DeepSeek/);
  c2c('m-ds-back', '/model default');
  await h.waitFor(() => chatModel() === null, 8000, 'back to default');
});

test('group commands: /帮助 lists them, whitelisted /新对话 works, /撤回 stays owner-only', async () => {
  const groupReply = (id: string) => h.sentTo(`/v2/groups/${GROUP}`).find((c) => c.body.msg_id === id);
  const guestSays = (id: string, content: string) =>
    h.pushEvent('GROUP_AT_MESSAGE_CREATE', { id, group_openid: GROUP, content, attachments: [], author: { member_openid: GUEST, member_nickname: '路人甲' } });
  guestSays('g-help', '/帮助');
  const help = await h.waitFor(() => groupReply('g-help'), 8000, 'help');
  assert.match(textOf(help), /\/总结[\s\S]*\/停止/);
  assert.ok(help.body.keyboard);
  guestSays('g-newcn', '/新对话');
  const archived = await h.waitFor(() => groupReply('g-newcn'), 8000, 'whitelist new');
  assert.match(textOf(archived), /归档|新对话/);
  guestSays('g-recall-guest', '/撤回');
  const refused = await h.waitFor(() => groupReply('g-recall-guest'), 8000, 'owner-only recall');
  assert.match(textOf(refused), /仅对机器人管理员开放/);
  guestSays('g-tr', '/翻译');
  const usage = await h.waitFor(() => groupReply('g-tr'), 8000, 'usage');
  assert.match(textOf(usage), /用法/);
});

test('a task command reaches the model as a full request', async () => {
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'g-sum', group_openid: GROUP, content: '/总结', attachments: [],
    author: { member_openid: GUEST, member_nickname: '路人甲' },
  });
  const inbox = await h.waitFor(() => {
    const st = h.state();
    return st.inbox?.['g-sum']?.content?.includes('3 到 6 条要点') && st.inbox['g-sum'];
  }, 8000, 'expanded prompt in inbox');
  assert.ok(inbox);
});

test('/画图 is Gemini only: in Claude mode the gateway answers and Claude is not run', async () => {
  c2c('m-to-claude', '/model claude');
  await h.waitFor(() => chatModel() === 'claude-code-opus-high', 8000, 'claude mode');
  c2c('m-draw', '/画图 一只橘猫');
  const reply = await h.waitFor(() => ownerReplies('m-draw')[0], 8000, 'drawing notice');
  assert.match(textOf(reply), /画图只在 Gemini 模型下能用/);
  assert.equal(reply.body.keyboard, undefined);
  c2c('m-back2', '/model default');
  await h.waitFor(() => chatModel() === null, 8000, 'back to default');
});

// ---- MCP clients through the gateway's MCP endpoint ----
let rpcId = 0;
async function mcp(method: string, params: unknown = {}, { sid, client = 'tester', token = MCP_TOKEN, gateway = h }: { sid?: string; client?: string; token?: string; gateway?: Harness } = {}) {
  const res = await fetch(`http://127.0.0.1:${gateway.mcpPort}/mcp?client=${client}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(sid ? { 'mcp-session-id': sid } : {}),
    },
    // notifications carry no id
    body: JSON.stringify({ jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: ++rpcId }), method, params }),
  });
  const text = await res.text();
  return { status: res.status, sid: res.headers.get('mcp-session-id'), body: text ? JSON.parse(text) : null };
}
const mcpTool = async (sid: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await mcp('tools/call', { name, arguments: args }, { sid });
  return { ...JSON.parse(r.body.result.content[0].text), isError: Boolean(r.body.result.isError) };
};
let clientSid = '';

test('MCP endpoint: the token is required; a session lists the client and QQ tools', async () => {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${h.mcpPort}/health`)).ok) break;
    } catch {
      await sleep(100);
    }
  }
  assert.equal((await mcp('initialize', {}, { token: 'wrong' })).status, 401);
  const init = await mcp('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'E2E Tester' } });
  assert.equal(init.status, 200);
  assert.ok(init.sid);
  assert.equal(init.body.result.serverInfo.name, 'qq-bot-gateway');
  clientSid = init.sid;
  assert.equal((await mcp('notifications/initialized', undefined, { sid: clientSid })).status, 202);
  const names = (await mcp('tools/list', {}, { sid: clientSid })).body.result.tools.map((t: any) => t.name);
  for (const n of ['qq_wait_messages', 'qq_claim_chat', 'qq_release_chat', 'qq_bot_reply', 'qq_bot_send_media']) assert.ok(names.includes(n), n);
});

test('an MCP client takes a chat over, receives its messages and answers them; no CLI is run', async () => {
  const claim = await mcpTool(clientSid, 'qq_claim_chat', { chat_key: `c2c:${OWNER}` });
  assert.equal(claim.ok, true);
  assert.equal(claim.locked, true);
  assert.equal(h.state().chats?.[`c2c:${OWNER}`]?.modelLock?.client, 'tester');
  const waiting = mcpTool(clientSid, 'qq_wait_messages', { timeout_sec: 10 });
  await sleep(200);
  c2c('m-cli-1', '你好客户端');
  const got = await waiting;
  assert.equal(got.count, 1);
  const [m] = got.messages;
  assert.equal(m.msg_id, 'm-cli-1');
  assert.equal(m.text, '你好客户端');
  assert.equal(m.scene, 'private');
  const sent = await mcpTool(clientSid, 'qq_bot_reply', { chat_key: m.chat_key, msg_id: m.msg_id, content: '客户端的回答' });
  assert.equal(sent.isError, false);
  await h.waitFor(() => ownerReplies('m-cli-1').find((c) => textOf(c).includes('客户端的回答')), 4000, 'client reply delivered');
  assert.equal(callFor('m-cli-1').length, 0);
});

test('/stop drops what the client has not fetched; /new tells it to reset; release hands the chat back', async () => {
  c2c('m-cli-2', '排队中的消息');
  await h.waitFor(() => h.state().inbox?.['m-cli-2'], 4000, 'queued');
  await sleep(200);
  c2c('m-cli-stop', '/stop');
  const stop = await h.waitFor(() => ownerReplies('m-cli-stop')[0], 4000, 'stop reply');
  assert.match(textOf(stop), /MCP 客户端还没取走的 1 条/);
  c2c('m-cli-new', '/new');
  await h.waitFor(() => ownerReplies('m-cli-new')[0], 4000, 'new reply');
  const afterNew = await mcpTool(clientSid, 'qq_wait_messages', { timeout_sec: 1 });
  assert.deepEqual(afterNew.messages.map((x: any) => x.type), ['reset']);
  const rel = await mcpTool(clientSid, 'qq_release_chat', { chat_key: `c2c:${OWNER}` });
  assert.equal(rel.ok, true);
  assert.ok(chatModel() == null);
});

test('/model client <name> for a client that is not connected says so, and its messages wait', async () => {
  c2c('m-ghost', '/model client ghost');
  const r = await h.waitFor(() => ownerReplies('m-ghost')[0], 4000, 'switch reply');
  assert.match(textOf(r), /MCP 客户端 ghost.*没有连接/);
  c2c('m-ghost-msg', '有人吗');
  await h.waitFor(() => ownerReplies('m-ghost-msg').find((c) => textOf(c).includes('没有连接')), 4000, 'not-connected notice');
  assert.equal(callFor('m-ghost-msg').length, 0);
  c2c('m-ghost-back', '/model default');
  await h.waitFor(() => chatModel() === null || chatModel() === undefined, 4000, 'back to default');
});

test('a temporary MCP takeover routes messages to the client and restores the chat model on release', async () => {
  const key = `c2c:${OWNER}`;
  c2c('lock-opus', '/model claude-opus');
  await h.waitFor(() => chatModel() === 'claude-code-opus-high', 4000, 'opus');
  const claim = await mcpTool(clientSid, 'qq_claim_chat', { chat_key: key, model: 'Gemini 3 Pro' });
  assert.equal(claim.ok, true);
  assert.equal(claim.locked, true);
  assert.equal(claim.now, 'Gemini 3 Pro');
  assert.equal(chatModel(), 'claude-code-opus-high');   // 临时锁不覆盖聊天自己的模型
  assert.equal(h.state().chats?.[key]?.modelLock?.model, 'Gemini 3 Pro');
  const chats = await (await consoleFetch('/api/chats')).json();
  assert.equal(chats.find((c: any) => c.chatKey === key)?.modelLabel, 'Gemini 3 Pro');
  c2c('lock-status', '/status');
  const st = await h.waitFor(() => ownerReplies('lock-status')[0], 4000, 'status');
  assert.match(textOf(st), /当前模型: Gemini 3 Pro/);
  const waiting = mcpTool(clientSid, 'qq_wait_messages', { timeout_sec: 10 });
  await sleep(200);
  c2c('lock-msg', '临时接管测试');
  const got = await waiting;
  assert.equal(got.messages[0].msg_id, 'lock-msg');
  const rel = await mcpTool(clientSid, 'qq_release_chat', { chat_key: key });
  assert.equal(rel.ok, true);
  assert.equal(chatModel(), 'claude-code-opus-high');   // 解锁后恢复原模型

  // QQ /model default also lifts the lock, keeping the chat's own model.
  assert.equal((await mcpTool(clientSid, 'qq_claim_chat', { chat_key: key })).locked, true);
  c2c('lock-qq-unlock', '/model default');
  const un = await h.waitFor(() => ownerReplies('lock-qq-unlock')[0], 4000, 'qq unlock reply');
  assert.match(textOf(un), /解除 MCP 客户端 tester 的临时接管/);
  assert.equal(chatModel(), 'claude-code-opus-high');

  // The console button does too.
  assert.equal((await mcpTool(clientSid, 'qq_claim_chat', { chat_key: key })).locked, true);
  const unlocked = await (await consoleFetch('/api/chats/unlock', { chatKey: key })).json();
  assert.equal(unlocked.ok, true);
  assert.equal(unlocked.unlockedFrom, 'tester');
  assert.equal(chatModel(), 'claude-code-opus-high');

  c2c('lock-back', '/model default');
  await h.waitFor(() => chatModel() == null, 4000, 'back to default');
});

// ---- Claude on its resident process (fake-claude.mjs) ----

test('interactive agy reads QQ through registered MCP while the gateway retains messages in the inbox', async (t) => {
  const gateway = new Harness();
  t.after(() => gateway.stop());
  await gateway.start({ QQ_AGY_MCP_CLIENT: 'agy' });
  await gateway.ready();
  const chatKey = 'c2c:' + OWNER;
  const client = 'agy';
  const init = await mcp('initialize', { clientInfo: { name: 'Antigravity' } }, { gateway, client });
  assert.ok(init.sid);
  assert.match(init.body.result.instructions, /interactive Antigravity/);
  const opts = { gateway, client, sid: init.sid };
  const list = await mcp('tools/list', {}, opts);
  const names = list.body.result.tools.map((tool: any) => tool.name);
  assert.ok(names.includes('qq_bot_library'));
  assert.ok(!names.includes('qq_wait_messages'));
  const call = async (name: string, args = {}) => {
    const result = await mcp('tools/call', { name, arguments: args }, opts);
    assert.ok(!result.body.result.isError, result.body.result.content[0].text);
    return JSON.parse(result.body.result.content[0].text);
  };
  gateway.c2c('manual-model', '/model agy-sonnet');
  await gateway.waitFor(() => gateway.ownerReplies('manual-model').some((r) => textOf(r).includes('手动查看')));
  gateway.c2c('manual-inbox', '请帮我看这条');
  await gateway.waitFor(() => gateway.state().chats?.[chatKey]?.history?.some((r: any) => r.text === '请帮我看这条'));
  const chats = await call('qq_bot_list_chats');
  const selected = chats.chats.find((c: any) => c.chat_key === chatKey);
  assert.equal(selected.effectiveModel, 'client:agy');
  assert.equal(selected.lastMsgId, 'manual-inbox');
  assert.equal((await call('qq_client_status')).queued, 0);
  assert.deepEqual(gateway.jsonl('fake-agy-calls.jsonl'), []);
  assert.equal(gateway.ownerReplies('manual-inbox').length, 0);
  const { message } = await call('qq_bot_get_message', { msg_id: selected.lastMsgId });
  assert.equal(message.content, '请帮我看这条');
  await call('qq_bot_reply', { chat_key: message.chatKey, msg_id: message.msgId, content: 'agy 中主动回复' });
  await gateway.waitFor(() => gateway.ownerReplies('manual-inbox').some((r) => textOf(r).includes('agy 中主动回复')));
});

test('Claude answers from one resident process across messages; no MCP config is added', async () => {
  c2c('m-cl-switch', '/model haiku');
  await h.waitFor(() => chatModel() === 'claude-code-haiku-high', 4000, 'haiku');
  c2c('m-cl-1', '第一句');
  await h.waitFor(() => ownerReplies('m-cl-1').find((c) => textOf(c).includes('Claude 假装回答：第一句')), 8000, 'first Claude answer');
  c2c('m-cl-2', '第二句');
  await h.waitFor(() => ownerReplies('m-cl-2').find((c) => textOf(c).includes('Claude 假装回答：第二句')), 8000, 'second Claude answer');
  const [a, b] = claudeCalls().filter((c) => /第一句|第二句/.test(c.prompt));
  assert.equal(a.pid, b.pid);
  assert.ok(a.args.includes('--input-format'));
  assert.ok(!a.args.includes('--mcp-config'));
  c2c('m-cl-status', '/status');
  const st = await h.waitFor(() => ownerReplies('m-cl-status')[0], 4000, 'status');
  assert.match(textOf(st), /常驻进程: pid \d+/);
  c2c('m-cl-back', '/model default');
  await h.waitFor(() => chatModel() == null, 4000, 'back to default');
});

// ---- management API (same port as /mcp) ----
test('settings verifies the APPID credentials without changing them', async () => {
  const cred = await getJson('/api/credentials');
  assert.equal(cred.appId, 'e2e-app');
  assert.equal(cred.hasAppSecret, true);
  assert.equal(cred.appSecret, undefined); // the listing never carries the secret
  assert.ok(cred.appSecretMasked.length > 0);
  const revealed = await getJson('/api/credentials/reveal', {});
  assert.equal(revealed.appSecret, 'e2e-secret');
  const verified = await getJson('/api/credentials/verify', {});
  assert.equal(verified.ok, true);
  assert.equal(verified.appId, 'e2e-app');
});

const consoleFetch = (p: string, body?: unknown, { token = MCP_TOKEN, origin }: { token?: string; origin?: string } = {}) =>
  fetch(`http://127.0.0.1:${h.mcpPort}${p}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(origin ? { origin } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const getJson = async (p: string, body?: unknown): Promise<any> => (await consoleFetch(p, body)).json();

test('management API: needs the token, refuses other sites, serves no web page', async () => {
  assert.equal((await consoleFetch('/api/sessions', undefined, { token: '' })).status, 401);
  assert.equal((await consoleFetch('/api/sessions', undefined, { token: 'wrong' })).status, 401);
  assert.equal((await consoleFetch('/api/sessions', undefined, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await consoleFetch('/api/sessions')).status, 200);
  assert.equal((await consoleFetch('/')).status, 404);
});

test('console: lists the resident processes with their output, and stops and restarts them', async () => {
  const list: any[] = await getJson('/api/sessions');
  const claude = list.find((s) => s.backend === 'claude' && s.chatKey === `c2c:${OWNER}` && s.state !== 'exited');
  assert.ok(claude, 'the Claude process from the previous test is still resident');
  assert.ok(claude.pid > 0);
  assert.equal(claude.turns >= 2, true);
  const log: any[] = await getJson(`/api/sessions/${claude.id}/log`);
  assert.ok(log.some((e) => e.kind === 'in' && e.text.includes('第二句')));
  assert.ok(log.some((e) => e.kind === 'out' && e.text.includes('Claude 假装回答')));
  const re = await getJson(`/api/sessions/${claude.id}/restart`, {});
  assert.equal(re.ok, true);
  assert.notEqual(re.session.id, claude.id);
  assert.equal(re.session.convId, claude.convId);
  const stop = await getJson(`/api/sessions/${re.session.id}/stop`, {});
  assert.equal(stop.ok, true);
  let state = null;
  for (let i = 0; i < 50 && state !== 'exited'; i++) {
    state = ((await getJson('/api/sessions')) as any[]).find((s) => s.id === re.session.id)?.state;
    if (state !== 'exited') await sleep(100);
  }
  assert.equal(state, 'exited');
});

test('console: chats, switching a model, starting a CLI ahead, and the idle policy', async () => {
  const chats: any[] = await getJson('/api/chats');
  const mine = chats.find((c) => c.chatKey === `c2c:${OWNER}`);
  assert.equal(mine.backend, 'claude');
  const set = await getJson('/api/chats/model', { chatKey: `c2c:${OWNER}`, model: 'claude-sonnet low' });
  assert.equal(set.ok, true);
  assert.equal(chatModel(), 'claude-code-sonnet-low');
  const warm = await getJson('/api/chats/warm', { chatKey: `c2c:${OWNER}` });
  assert.equal(warm.ok, true);
  assert.equal(warm.session.backend, 'claude');
  assert.equal(warm.session.model, 'claude-code-sonnet-low');
  // The next message uses the process that was started ahead.
  c2c('m-warm', '预热之后');
  await h.waitFor(() => ownerReplies('m-warm').find((c) => textOf(c).includes('Claude 假装回答：预热之后')), 8000, 'answer on the warm process');
  const live = ((await getJson('/api/sessions')) as any[]).find((s) => s.id === warm.session.id);
  assert.equal(live.turns, 1);
  const settings = await getJson('/api/settings', { idleMinutes: 30, maxResident: 3 });
  assert.equal(settings.maxResident, 3);
  assert.equal(h.readJson('console-settings.json').idleMinutes, 30);
  await consoleFetch('/api/chats/model', { chatKey: `c2c:${OWNER}`, model: 'default' });
  assert.equal(chatModel(), undefined);
});

test('group strangers can chat, while advanced commands need the group whitelist', async () => {
  const STRANGER = 'STRANGER000000000000000000000002';
  const groupKey = `group:${GROUP}`;
  const groupReply = (id: string) => h.sentTo(`/v2/groups/${GROUP}`).find((c) => c.body.msg_id === id);

  // Private chat from an unlisted stranger is still blocked.
  h.pushEvent('C2C_MESSAGE_CREATE', {
    id: 'stranger-c2c', content: '私聊测试', attachments: [],
    author: { user_openid: STRANGER },
  });
  await sleep(600);
  assert.equal(h.state().inbox?.['stranger-c2c'], undefined);
  assert.equal(h.sentTo(`/v2/users/${STRANGER}`).length, 0);

  // A group member outside GROUP_ALLOWED_USERS can still chat normally.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'stranger-g-ask', group_openid: GROUP, content: '群友问Claude', attachments: [],
    author: { member_openid: STRANGER, member_nickname: '群友乙' },
  });
  const answer = await h.waitFor(() => groupReply('stranger-g-ask'), 10000, 'stranger chat reply');
  assert.match(textOf(answer), /Claude 假装回答：群友问Claude/);

  // Advanced commands are whitelist-only for group members.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'stranger-g-model', group_openid: GROUP, content: '/model neon', attachments: [],
    author: { member_openid: STRANGER, member_nickname: '群友乙' },
  });
  const refusedModel = await h.waitFor(() => groupReply('stranger-g-model'), 8000, 'stranger model refusal');
  assert.match(textOf(refusedModel), /仅对白名单成员开放/);
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'stranger-g-draw', group_openid: GROUP, content: '/画图 一只猫', attachments: [],
    author: { member_openid: STRANGER, member_nickname: '群友乙' },
  });
  const refusedDraw = await h.waitFor(() => groupReply('stranger-g-draw'), 8000, 'stranger drawing refusal');
  assert.match(textOf(refusedDraw), /仅对白名单成员开放/);

  // The owner still gets Gemini replies after switching the group model.
  await consoleFetch('/api/chats/model', { chatKey: groupKey, model: 'neon' });
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'owner-g-gemini', group_openid: GROUP, content: '群主问Gemini', attachments: [],
    author: { member_openid: OWNER, member_nickname: '群主' },
  });
  const geminiAns = await h.waitFor(() => groupReply('owner-g-gemini'), 15000, 'owner gemini reply');
  assert.match(textOf(geminiAns), /假装的回答：群主问Gemini/);
  assert.equal(callFor('owner-g-gemini')[0]?.managedAgy, '1');

  await consoleFetch('/api/chats/model', { chatKey: groupKey, model: 'default' });
});

test('private and group whitelists are separate lists', async () => {
  const groupReply = (id: string) => h.sentTo(`/v2/groups/${GROUP}`).find((c) => c.body.msg_id === id);

  // The private whitelist opens C2C chats.
  h.pushEvent('C2C_MESSAGE_CREATE', { id: 'dm-only-ok', content: '/ping', attachments: [], author: { user_openid: DM_ONLY } });
  const dm = await h.waitFor(() => h.sentTo(`/v2/users/${DM_ONLY}`).find((c) => c.body.msg_id === 'dm-only-ok'), 8000, 'dm whitelist reply');
  assert.match(textOf(dm), /在线/);

  // In a group it is a normal stranger: chat works, advanced commands do not.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'dm-only-group', group_openid: GROUP, content: '私聊白名单在群里', attachments: [],
    author: { member_openid: DM_ONLY, member_nickname: '私聊甲' },
  });
  const dmChat = await h.waitFor(() => groupReply('dm-only-group'), 10000, 'dm whitelist group chat');
  assert.match(textOf(dmChat), /假装回答/);
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'dm-only-model', group_openid: GROUP, content: '/model neon', attachments: [],
    author: { member_openid: DM_ONLY, member_nickname: '私聊甲' },
  });
  const refused = await h.waitFor(() => groupReply('dm-only-model'), 8000, 'dm whitelist group command refusal');
  assert.match(textOf(refused), /仅对白名单成员开放/);

  // The group whitelist opens advanced group commands.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'group-only-model', group_openid: GROUP, content: '/model neon', attachments: [],
    author: { member_openid: GROUP_ONLY, member_nickname: '群友丙' },
  });
  const switched = await h.waitFor(() => groupReply('group-only-model'), 8000, 'group whitelist model switch');
  assert.match(textOf(switched), /Gemini 4 Neon/);
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'group-only-back', group_openid: GROUP, content: '/model default', attachments: [],
    author: { member_openid: GROUP_ONLY, member_nickname: '群友丙' },
  });
  await h.waitFor(() => groupReply('group-only-back'), 8000, 'group whitelist model restored');

  // It still cannot open a private chat.
  h.pushEvent('C2C_MESSAGE_CREATE', { id: 'group-only-dm', content: '你好', attachments: [], author: { user_openid: GROUP_ONLY } });
  await sleep(600);
  assert.equal(h.state().inbox?.['group-only-dm'], undefined);
  assert.equal(h.sentTo(`/v2/users/${GROUP_ONLY}`).length, 0);
});

test('the owner can add and remove a mentioned member from the group whitelist', async () => {
  const NEWBIE = 'NEWBIE0000000000000000000000000001';
  const groupKey = `group:${GROUP}`;
  const groupReply = (id: string) => h.sentTo(`/v2/groups/${GROUP}`).find((c) => c.body.msg_id === id);

  // The owner @-mentions NEWBIE in the group; the openid is kept with the message.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'wl-add-msg', group_openid: GROUP, content: `<@${NEWBIE}> 把他加入群功能白名单`, attachments: [],
    author: { member_openid: OWNER, member_nickname: '群主' },
    mentions: [{ member_openid: NEWBIE, member_nickname: '新人群友' }],
  });
  await h.waitFor(() => h.state().inbox?.['wl-add-msg']?.mentions?.length === 1, 8000, 'mention stored');

  const added = await mcpTool(clientSid, 'qq_bot_whitelist', {
    action: 'add', scope: 'group', chat_key: groupKey, msg_id: 'wl-add-msg', mention: '新人群友',
  });
  assert.equal(added.isError, false);
  assert.equal(added.added.length, 1);
  assert.equal(added.added[0].openid, NEWBIE);
  const envText = fs.readFileSync(h.file('empty.env'), 'utf8');
  assert.ok(envText.includes('GROUP_ALLOWED_USERS=') && envText.includes(NEWBIE));

  // Effective from the next message: the new whitelist member may switch models.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'wl-newbie-switch', group_openid: GROUP, content: '/model neon', attachments: [],
    author: { member_openid: NEWBIE, member_nickname: '新人群友' },
  });
  const switched = await h.waitFor(() => groupReply('wl-newbie-switch'), 8000, 'newbie model switch');
  assert.match(textOf(switched), /Gemini 4 Neon/);
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'wl-newbie-back', group_openid: GROUP, content: '/model default', attachments: [],
    author: { member_openid: NEWBIE, member_nickname: '新人群友' },
  });
  await h.waitFor(() => groupReply('wl-newbie-back'), 8000, 'newbie model restored');

  // Removing the same mention takes the permission away again.
  const removed = await mcpTool(clientSid, 'qq_bot_whitelist', {
    action: 'remove', scope: 'group', chat_key: groupKey, msg_id: 'wl-add-msg', mention: '新人群友',
  });
  assert.equal(removed.isError, false);
  assert.equal(removed.removed.length, 1);
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'wl-newbie-refused', group_openid: GROUP, content: '/model neon', attachments: [],
    author: { member_openid: NEWBIE, member_nickname: '新人群友' },
  });
  const refused = await h.waitFor(() => groupReply('wl-newbie-refused'), 8000, 'newbie refused after removal');
  assert.match(textOf(refused), /仅对白名单成员开放/);

  // A non-owner cannot manage the whitelist, even with a valid message id.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'wl-stranger-msg', group_openid: GROUP, content: '我也要进白名单', attachments: [],
    author: { member_openid: NEWBIE, member_nickname: '新人群友' },
  });
  await h.waitFor(() => h.state().inbox?.['wl-stranger-msg'], 8000, 'stranger message stored');
  const denied = await mcp('tools/call', {
    name: 'qq_bot_whitelist',
    arguments: { action: 'add', scope: 'group', chat_key: groupKey, msg_id: 'wl-stranger-msg', user_openid: NEWBIE },
  }, { sid: clientSid });
  assert.equal(denied.body.result.isError, true);
  assert.match(denied.body.result.content[0].text, /Only the bot administrator/);
});

function runStdioMcp(env: NodeJS.ProcessEnv, reqs: object[]): Promise<any[]> {
  const child = spawn(EXE, ['mcp-stdio'], { cwd: ROOT, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        assert.equal(code, 0);
        resolve(out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
      } catch (e) { reject(e); }
    });
    child.stdin.end(reqs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  });
}

test('resident Gemini sending via mcp-stdio never locks the chat (managed env + active-turn fallback)', async () => {
  const groupKey = `group:${GROUP}`;
  await consoleFetch('/api/chats/model', { chatKey: groupKey, model: 'neon' });

  // 1) Primary guard: QQ_BOT_MANAGED_AGY=1 keeps mcp-stdio out of mcp-bridges, hides client takeover
  // tools, and never triggers auto-takeover when sending a reply.
  const managedMsgs = await runStdioMcp({ ...h.env, QQ_BOT_MANAGED_AGY: '1' }, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity-client' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'qq_bot_reply', arguments: { chat_key: groupKey, content: '常驻哈基米回复' } } },
  ]);
  const initRes = managedMsgs.find((m) => m.id === 1)?.result;
  assert.ok(!String(initRes?.instructions || '').includes('interactive Antigravity'));
  const listedNames = (managedMsgs.find((m) => m.id === 2)?.result?.tools || []).map((t: any) => t.name);
  assert.ok(!listedNames.includes('qq_claim_chat'));
  assert.ok(listedNames.includes('qq_bot_reply'));
  assert.equal(Boolean(managedMsgs.find((m) => m.id === 3)?.result?.isError), false);
  assert.equal(h.state().chats?.[groupKey]?.modelLock, undefined);

  // 2) Fallback guard: even if an external antigravity-client mcp-stdio sends for a msg_id that has
  // an active resident Gemini turn, it must NOT lock the chat.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'gem-slow-lock-test', group_openid: GROUP, content: 'SLOW 等一下', attachments: [],
    author: { member_openid: OWNER, member_nickname: '群主' },
  });
  await h.waitFor(() => callFor('gem-slow-lock-test').length > 0, 10000, 'slow gemini turn active');
  const fallbackMsgs = await runStdioMcp({ ...h.env, QQ_BOT_MANAGED_AGY: '' }, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity-client' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'qq_bot_reply', arguments: { chat_key: groupKey, msg_id: 'gem-slow-lock-test', content: '活动轮次回复' } } },
  ]);
  assert.equal(Boolean(fallbackMsgs.find((m) => m.id === 2)?.result?.isError), false);
  assert.equal(h.state().chats?.[groupKey]?.modelLock, undefined);

  // Stop the slow turn and confirm the next owner message still routes to Gemini cleanly.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'gem-slow-stop', group_openid: GROUP, content: '/stop', attachments: [],
    author: { member_openid: OWNER, member_nickname: '群主' },
  });
  await h.waitFor(() => h.sentTo(`/v2/groups/${GROUP}`).find((c) => c.body.msg_id === 'gem-slow-stop'), 8000, 'stop reply');
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'gem-after-send', group_openid: GROUP, content: '下一条能收到吗', attachments: [],
    author: { member_openid: OWNER, member_nickname: '群主' },
  });
  const nextAns = await h.waitFor(() => h.sentTo(`/v2/groups/${GROUP}`).find((c) => c.body.msg_id === 'gem-after-send'), 15000, 'next gemini reply');
  assert.match(textOf(nextAns), /假装的回答：下一条能收到吗/);

  await consoleFetch('/api/chats/model', { chatKey: groupKey, model: 'default' });
});

test('library Hakimi stickers carry no borrowed disclaimer for Gemini, but do for other models', async () => {
  const prevApi = h.apiResponse;
  h.apiResponse = (call) => (call.url.endsWith('/files') ? { file_info: 'qq-media', file_uuid: 'file-1' } : prevApi?.(call));
  try {
    const groupKey = `group:${GROUP}`;
    // 1x1 PNG saved into the gateway media library as a Hakimi sticker.
    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
      'hex',
    ).toString('base64');
    const saved = await mcpTool(clientSid, 'qq_bot_library', {
      action: 'save',
      kind: 'image',
      name: '哈基米表情 01 元气招手（开心：打招呼）',
      data_base64: tinyPng,
    });
    assert.equal(saved.isError, false);
    const itemId = saved.id;
    assert.ok(itemId);

    // Gemini (resident managed agy) sends the library sticker: must NOT add borrowed disclaimer.
    const beforeGem = h.sentTo(`/v2/groups/${GROUP}`).length;
    const gemRes = await runStdioMcp({ ...h.env, QQ_BOT_MANAGED_AGY: '1' }, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity-client' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'qq_bot_library', arguments: { action: 'send', id: itemId, chat_key: groupKey } } },
    ]);
    assert.equal(Boolean(gemRes.find((m) => m.id === 2)?.result?.isError), false);
    const gemSent = h.sentTo(`/v2/groups/${GROUP}`).slice(beforeGem);
    assert.ok(gemSent.length > 0);
    assert.ok(!gemSent.some((c) => textOf(c).includes('借哈基米')));

    // Non-Gemini client sends the same library sticker: MUST add borrowed disclaimer.
    const beforeOther = h.sentTo(`/v2/groups/${GROUP}`).length;
    const otherRes = await mcpTool(clientSid, 'qq_bot_library', { action: 'send', id: itemId, chat_key: groupKey });
    assert.equal(otherRes.isError, false);
    const otherSent = h.sentTo(`/v2/groups/${GROUP}`).slice(beforeOther);
    assert.ok(otherSent.some((c) => textOf(c).includes('借哈基米的表情')));
  } finally {
    h.apiResponse = prevApi;
  }
});
