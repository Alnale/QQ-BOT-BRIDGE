import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import test from 'node:test';
import { EXE, Harness, OWNER, ROOT, textOf } from './harness.ts';

function tool(env: NodeJS.ProcessEnv, name: string, args: object): Promise<any> {
  const child = spawn(EXE, ['mcp-stdio'], {
    cwd: ROOT, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => {
      try {
        assert.equal(code, 0);
        const result = output.trim().split('\n').map(line => JSON.parse(line)).find(row => row.id === 2)?.result;
        assert.ok(result, output);
        resolve(result);
      } catch (error) { reject(error); }
    });
    child.stdin.end([
      {jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:'2025-06-18'}},
      {jsonrpc:'2.0', id:2, method:'tools/call', params:{name, arguments:args}},
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
  });
}

async function holdFile(path: string, share: 'None' | 'Read') {
  const owner = spawn('powershell.exe', ['-NoProfile', '-Command',
    '$ErrorActionPreference = "Stop"; '
    + '$file = [IO.File]::Open($env:QQ_TEST_LOCK_PATH, "OpenOrCreate", "ReadWrite", $env:QQ_TEST_FILE_SHARE); '
    + '[Console]::WriteLine("locked"); [Console]::ReadLine() | Out-Null; $file.Dispose()'], {
    windowsHide:true, env:{...process.env, QQ_TEST_LOCK_PATH:path, QQ_TEST_FILE_SHARE:share},
    stdio:['pipe','pipe','inherit'],
  });
  const closed = once(owner, 'close');
  await Promise.race([
    once(owner.stdout, 'data').then(([s]) => assert.match(s.toString(), /locked/)),
    closed.then(([code]) => assert.fail('lock holder exited ' + code)),
  ]);
  return async () => { owner.stdin.end(); await closed; };
}

test('state change reports lock timeout and failed replace without corrupting data', {timeout:20000}, async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  await h.start();
  await h.ready();
  await h.waitFor(() => h.state().gateway?.state === 'online');
  const statePath = h.file('state.json');
  const before = fs.readFileSync(statePath, 'utf8');
  const set = (model: string, chat_key?: string) => tool(h.env, 'qq_bot_set_model', {model, chat_key});
  for (const [name, share] of [['state.json.lock', 'None'], ['state.json', 'Read']] as const) {
    const release = await holdFile(h.file(name), share);
    try {
      const failed = await set('carbon');
      assert.equal(failed.isError, true);
      assert.match(failed.content[0].text, /本地状态保存失败/);
      assert.equal(fs.readFileSync(statePath, 'utf8'), before);
    } finally { await release(); }
  }
  const key = 'c2c:' + OWNER;
  const changes = await Promise.all([set('carbon'), set('neon', key)]);
  assert.ok(changes.every(r => !r.isError));
  assert.match(h.state().defaultModel, /carbon/);
  assert.match(h.state().chats[key].model, /neon/);
});

test('reminders recover pending work and hold ambiguous deliveries for inspection', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  const chat_key = 'c2c:' + OWNER;
  const old = Date.now() - 60000;
  const schedule = (id: string, data = {}) => ({id, text:id, chatKey:chat_key, at:old, ...data});
  h.apiStatus = call => call.url.endsWith('/messages') && textOf(call).includes('ambiguous') ? 503 : undefined;
  await h.start({QQ_SCHEDULE_INTERVAL_MS:'200'});
  await h.ready();
  h.c2c('schedule-owner', '/ping');
  await h.waitFor(() => h.ownerReplies('schedule-owner')[0]);
  fs.writeFileSync(h.file('schedule.json'), JSON.stringify([
    schedule('legacy', {inFlight:true}),
    schedule('interrupted', {delivery:'sending', attemptId:'old-process'}),
    schedule('pending'),
    schedule('**ambiguous**'),
  ]));
  const unknown = await h.waitFor(() => {
    const entries = h.readJson('schedule.json');
    return entries?.length === 3 && entries.every((e: any) => e.delivery === 'unknown') && entries;
  });
  assert.deepEqual(unknown.map((e: any) => e.id), ['legacy','interrupted','**ambiguous**']);
  assert.deepEqual(h.sentTo('/v2/users/').map(textOf).filter(text => /legacy|interrupted|pending|ambiguous/.test(text)), ['pending','**ambiguous**']);
  const scheduleTool = (action: string, args = {}) => tool(h.env, 'qq_bot_schedule', {chat_key, msg_id:'schedule-owner', action, ...args});
  const list = await scheduleTool('list');
  assert.equal(JSON.parse(list.content[0].text).scheduled[0].delivery, 'unknown');
  assert.equal(JSON.parse((await scheduleTool('cancel', {id:'legacy'})).content[0].text).cancelled, 1);
  const corrupt = 'unreadable schedule';
  fs.writeFileSync(h.file('schedule.json'), corrupt);
  assert.equal((await scheduleTool('add', {text:'should not overwrite', in_minutes:2})).isError, true);
  assert.equal(fs.readFileSync(h.file('schedule.json'), 'utf8'), corrupt);
});


test('a gateway restart during a reminder preserves the next job and avoids replaying the interrupted job', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());
  const chatKey = 'c2c:' + OWNER;
  const old = Date.now() - 60000;
  let release!: (status: number) => void;
  const delayedReply = new Promise<number>(resolve => { release = resolve; });
  h.apiStatus = call => textOf(call) === 'slow reminder' ? delayedReply : undefined;
  await h.start({QQ_SCHEDULE_INTERVAL_MS:'150'});
  await h.ready();
  fs.writeFileSync(h.file('schedule.json'), JSON.stringify([
    {id:'interrupted', text:'slow reminder', chatKey, at:old},
    {id:'next', text:'next reminder', chatKey, at:old},
  ]));
  try {
    await h.waitFor(() => h.sentTo('/v2/users/').find(c => textOf(c) === 'slow reminder'));
    const before = h.readJson('schedule.json');
    assert.equal(before[0].delivery, 'sending');
    assert.equal(before[1].delivery, undefined);
    await h.restartGateway();
  } finally { release(503); }
  await h.waitFor(() => h.readJson('schedule.json')?.length === 1);
  assert.equal(h.readJson('schedule.json')[0].delivery, 'unknown');
  assert.deepEqual(h.sentTo('/v2/users/').map(textOf), ['slow reminder', 'next reminder']);
});
