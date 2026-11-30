// Compare the C runtime with normalized responses recorded from the previous Node gateway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Harness, OWNER, GROUP, EXE, baseline, MCP_TOKEN, sleep } from './harness.ts';

const C2C = `c2c:${OWNER}`;
const GRP = `group:${GROUP}`;

// [label, method, params] — tools/call params are {name, arguments}.
type Call = [string, string, unknown];
const tool = (label: string, name: string, args: Record<string, unknown> = {}): Call => [label, 'tools/call', { name, arguments: args }];

function calls(png: string): Call[] {
  return [
    ['ping', 'ping', {}],
    ['list', 'tools/list', {}],
    ['bad-method', 'resources/list', {}],
    tool('status', 'qq_bot_status'),
    tool('chats', 'qq_bot_list_chats', { limit: 5 }),
    tool('get', 'qq_bot_get_message', { msg_id: 'x1' }),
    tool('get-missing', 'qq_bot_get_message', { msg_id: 'nope' }),
    tool('get-none', 'qq_bot_get_message'),
    tool('model-chat', 'qq_bot_set_model', { model: 'carbon low', chat_key: C2C }),
    tool('model-bad', 'qq_bot_set_model', { model: 'zzz' }),
    tool('model-tier', 'qq_bot_set_model', { model: 'carbon xhigh' }),
    tool('model-new-chat', 'qq_bot_set_model', { model: 'neon', chat_key: 'c2c:SOMEONE' }),
    tool('model-global', 'qq_bot_set_model', { model: 'neon' }),
    tool('model-default', 'qq_bot_set_model', { model: 'default', chat_key: C2C }),
    tool('reply', 'qq_bot_reply', { chat_key: C2C, msg_id: 'x1', content: '你好，**世界**', buttons: [{ label: '帮助', command: '/help' }] }),
    tool('reply-plain', 'qq_bot_reply', { chat_key: C2C, msg_id: 'x1', content: 'plain', use_markdown: false }),
    tool('reply-everyone', 'qq_bot_reply', { chat_key: GRP, msg_id: 'g-guest', content: 'hi', at_everyone: true }),
    tool('reply-private-c2c', 'qq_bot_reply', { chat_key: C2C, msg_id: 'x1', content: 'p', private_to_sender: true }),
    tool('reply-private', 'qq_bot_reply', { chat_key: GRP, msg_id: 'g1', content: '私下说', private_to_sender: true }),
    tool('reply-badkey', 'qq_bot_reply', { chat_key: 'nope', content: 'x' }),
    tool('card', 'qq_bot_send_card', { chat_key: C2C, msg_id: 'x1', title: '标题', description: '描述', url: 'https://example.com/a' }),
    tool('card-bad-title', 'qq_bot_send_card', { chat_key: C2C, msg_id: 'x1', title: '', description: 'd', url: 'https://example.com' }),
    tool('card-http', 'qq_bot_send_card', { chat_key: C2C, msg_id: 'x1', title: 't', description: 'd', url: 'http://example.com' }),
    tool('card-nokey', 'qq_bot_send_card', { title: 't' }),
    tool('card-private-c2c', 'qq_bot_send_card', { chat_key: C2C, msg_id: 'x1', title: 't', description: 'd', url: 'https://e.com', private: true }),
    tool('media-url', 'qq_bot_send_media', { chat_key: C2C, msg_id: 'x1', url: 'https://example.com/a.png', content: '图' }),
    tool('media-file', 'qq_bot_send_media', { chat_key: C2C, msg_id: 'x1', file_path: png, file_type: 1 }),
    tool('media-missing', 'qq_bot_send_media', { chat_key: C2C, file_path: path.join(path.dirname(png), 'missing.png') }),
    tool('media-none', 'qq_bot_send_media', { chat_key: C2C }),
    tool('image', 'qq_bot_upload_markdown_image', { chat_key: C2C, file_path: png, alt: 'pic', width: 300 }),
    tool('image-type', 'qq_bot_upload_markdown_image', { chat_key: C2C, file_path: path.join(path.dirname(png), 'state.json') }),
    tool('sched-add', 'qq_bot_schedule', { chat_key: C2C, msg_id: 'x1', action: 'add', text: '提醒一下', in_minutes: 90 }),
    tool('sched-add-at', 'qq_bot_schedule', { chat_key: C2C, msg_id: 'x1', action: 'add', text: '定时', at: '2099-01-01T08:00:00+08:00' }),
    tool('sched-add-soon', 'qq_bot_schedule', { chat_key: C2C, msg_id: 'x1', action: 'add', text: 't', in_minutes: 0.2 }),
    tool('sched-add-badat', 'qq_bot_schedule', { chat_key: C2C, msg_id: 'x1', action: 'add', text: 't', at: 'tomorrow' }),
    tool('sched-list', 'qq_bot_schedule', { chat_key: C2C, msg_id: 'x1', action: 'list' }),
    tool('sched-cancel', 'qq_bot_schedule', { chat_key: C2C, msg_id: 'x1', action: 'cancel', id: 'none' }),
    tool('sched-bad', 'qq_bot_schedule', { chat_key: C2C, msg_id: 'x1', action: 'zap' }),
    tool('sched-guest', 'qq_bot_schedule', { chat_key: GRP, msg_id: 'g-guest', action: 'list' }),
    tool('user', 'qq_bot_user_info', { chat_key: C2C, msg_id: 'x1' }),
    tool('user-group', 'qq_bot_user_info', { chat_key: GRP, msg_id: 'g1' }),
    tool('admin-c2c', 'qq_bot_group_admin', { chat_key: C2C, msg_id: 'x1', action: 'members' }),
    tool('admin-members', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'members', cursor: 'a b' }),
    tool('admin-remove', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'remove', member_openids: ['A', ' B ', ''] }),
    tool('admin-bl-add', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'blacklist_add', member_openid: 'X,Y' }),
    tool('admin-unmute', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'unmute', member_openid: 'M1' }),
    tool('admin-mute-none', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'mute' }),
    tool('admin-decline', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'join_decline', member_openid: 'M2', join_request_id: 7, reason: '不行', blacklist: true }),
    tool('admin-strategy', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'join_strategy_create', enable: false, reason: '备注' }),
    tool('admin-white', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'join_strategy_whitelist', strategy_id: 's/1', qq_numbers: '12345, 1, 123456789012, abcde' }),
    tool('admin-list', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'join_strategy_list', limit: 5 }),
    tool('admin-bad', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g1', action: 'explode' }),
    tool('admin-guest', 'qq_bot_group_admin', { chat_key: GRP, msg_id: 'g-guest', action: 'members' }),
    tool('recall-mine', 'qq_bot_recall', { chat_key: C2C, msg_id: 'x1' }),
    tool('recall-other', 'qq_bot_recall', { chat_key: GRP, msg_id: 'g-guest', message_id: 'someone-else' }),
    tool('reset', 'qq_bot_reset_session', { chat_key: C2C }),
    tool('reset-missing', 'qq_bot_reset_session', { chat_key: 'c2c:NOBODY' }),
    tool('unknown', 'qq_bot_nothing'),
  ];
}

// Only on the HTTP endpoint.
const CLIENT_CALLS: Call[] = [
  tool('claim-list', 'qq_claim_chat'),
  tool('claim-unknown', 'qq_claim_chat', { chat_key: 'c2c:NOBODY' }),
  tool('claim', 'qq_claim_chat', { chat_key: C2C }),
  tool('client-status', 'qq_client_status'),
  tool('wait-empty', 'qq_wait_messages', { timeout_sec: 1 }),
  tool('release-bad-model', 'qq_release_chat', { chat_key: C2C, model: 'zzz' }),
  tool('release', 'qq_release_chat', { chat_key: C2C, model: 'neon' }),
  tool('release-again', 'qq_release_chat', { chat_key: C2C }),
];

// Values that differ on every run.
// Every string is cleaned as text, so the same values inside tool results (JSON text in a string,
// escaped once more) are caught too.
function normalize(v: unknown, tmp: string): unknown {
  const esc = (x: string) => JSON.stringify(x).slice(1, -1);
  const clean = (s: string) => {
    for (const p of [esc(esc(tmp)), esc(tmp), tmp]) s = s.split(p).join('<TMP>');
    return s
      .replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<PORT>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<ISO>')
      .replace(/(?<![\d.])1[5-9]\d{11}(?![\d.])/g, '<MS>')
      .replace(/("id\\?":\s*\\?")[0-9a-f]{6}(\\?")/g, '$1<ID>$2')
      .replace(/("pid\\?":\s*)\d+/g, '$10');
  };
  const walk = (x: unknown): unknown => {
    // Node's per-chunk send result says markdown: <the keyboard object> when buttons were sent
    // ((withKeyboard && keyboard) || ...); C says true, as intended. See docs\REWRITE.md.
    if (typeof x === 'string' && x.includes('"markdown": {\n')) {
      try {
        const o = JSON.parse(x);
        for (const r of o.results || []) if (r.markdown && typeof r.markdown === 'object') r.markdown = true;
        x = JSON.stringify(o, null, 2);
      } catch {
        // not a send result
      }
    }
    if (typeof x === 'string') return clean(x);
    if (typeof x === 'number' && x > 1.5e12 && x < 2e12) return '<MS>';
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, walk(val)]));
    return x;
  };
  return walk(v);
}

async function rpc(port: number, method: string, params: unknown, id: number, sid: string | null) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp?client=tester`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${MCP_TOKEN}`, ...(sid ? { 'mcp-session-id': sid } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  return { status: res.status, sid: res.headers.get('mcp-session-id'), body: text ? JSON.parse(text) : null };
}

// Runs the stdio server of one implementation over the same calls; the answers in order.
async function stdio(env: Record<string, string | undefined>, list: Call[]): Promise<unknown[]> {
  const child = spawn(EXE, ['mcp-stdio'], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const lines = readline.createInterface({ input: child.stdout! });
  const answers: unknown[] = [];
  const waiting: ((v: unknown) => void)[] = [];
  lines.on('line', (l) => {
    const v = JSON.parse(l);
    const w = waiting.shift();
    if (w) w(v);
    else answers.push(v);
  });
  const next = () => new Promise((r) => (answers.length ? r(answers.shift()) : waiting.push(r)));
  const out: unknown[] = [];
  let id = 0;
  for (const [label, method, params] of [['init', 'initialize', { protocolVersion: '2025-06-18' }] as Call, ...list]) {
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    out.push({ label, answer: await next() });
  }
  child.stdin!.write('not json\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  child.stdin!.end();
  await new Promise((r) => child.on('exit', r));
  return out;
}

type Record_ = { label: string; answer: unknown; qq: unknown[] };

async function run(): Promise<{ http: Record_[]; stdio: unknown[]; tmp: string }> {
  const h = new Harness(EXE);
  await h.start({ ALLOW_GROUPS: 'true' });
  await h.ready();
  // A private message and two group messages (owner and a guest) for the tools to refer to.
  h.c2c('x1', '/ping');
  await h.waitFor(() => h.calls.find((c) => c.body?.msg_id === 'x1'));
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', { id: 'g1', group_openid: GROUP, content: '/ping', attachments: [], author: { member_openid: OWNER } });
  await h.waitFor(() => h.calls.find((c) => c.body?.msg_id === 'g1'));
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', { id: 'g-guest', group_openid: GROUP, content: '/ping', attachments: [], author: { member_openid: 'GUEST0000000000000000000000000001' } });
  await h.waitFor(() => h.calls.find((c) => c.body?.msg_id === 'g-guest'));
  const png = path.join(h.tmp, 'pic.png');
  fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  await sleep(300);

  const http: Record_[] = [];
  try {
    const init = await rpc(h.mcpPort, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'Diff Tester' } }, 1, null);
    http.push({ label: 'init', answer: init.body, qq: [] });
    let id = 1;
    for (const [label, method, params] of [...calls(png), ...CLIENT_CALLS]) {
      const before = h.calls.length;
      const r = await rpc(h.mcpPort, method, params, ++id, init.sid);
      await sleep(30);
      http.push({ label, answer: { status: r.status, body: r.body }, qq: h.calls.slice(before).map(({ method: m, url, body }) => ({ m, url, body })) });
    }
    const stdioAnswers = await stdio({ ...h.env }, calls(png));
    return { http, stdio: stdioAnswers, tmp: h.tmp };
  } finally {
    h.stop();
  }
}

test('HTTP and stdio MCP answers and QQ requests match the Node baseline', { timeout: 180_000 }, async () => {
  const expected = baseline('mcp');
  const c = await run();
  for (const transport of ['http', 'stdio'] as const) {
    // The library's extended tool schema and operations are covered in library.test.ts.
    for (const entries of [c[transport], expected[transport]]) {
      const list = entries.find((entry: any) => entry.label === 'list').answer;
      const result = (list.body ?? list).result;
      result.tools = result.tools.filter((tool: any) => tool.name !== 'qq_bot_library');
    }
    assert.equal(c[transport].length, expected[transport].length);
    for (const [i, entry] of c[transport].entries()) {
      assert.deepEqual(normalize(entry, c.tmp), expected[transport][i], transport + ': ' + expected[transport][i].label);
    }
  }
});
