import assert from 'node:assert/strict';
import test from 'node:test';
import { GUEST, Harness, MCP_TOKEN, sleep, textOf } from './harness.ts';

function reply(h: Harness, id: string, text: string) {
  return h.waitFor(() => h.ownerReplies(id).find(item => textOf(item).includes(text)), 8000, `reply for ${id}: ${text}`);
}

function sessionList(h: Harness) {
  return fetch(`http://127.0.0.1:${h.mcpPort}/api/sessions`, { headers: { authorization: `Bearer ${MCP_TOKEN}` } }).then(async r => {
    assert.equal(r.status, 200);
    return await r.json() as { pid: number; state: string }[];
  });
}

async function waitForBusy(h: Harness, count: number) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if ((await sessionList(h)).filter(s => s.state === 'busy' && s.pid).length === count) return;
    await sleep(50);
  }
  assert.fail(`expected ${count} running CLI turns`);
}

test('a chat drains prepared turns in FIFO order while the first reply is pending', async t => {
  const h = new Harness();
  t.after(() => h.stop());
  let release!: () => void;
  const firstReply = new Promise<void>(resolve => { release = resolve; });
  h.apiStatus = call => call.body?.msg_id === 'fifo-first' && textOf(call).includes('假装的回答')
    ? firstReply.then(() => 0) : undefined;
  await h.start({ AGY_MODEL: 'neon' });
  await h.ready();
  try {
    h.c2c('fifo-first', 'first in line');
    await reply(h, 'fifo-first', '假装的回答');
    for (const id of ['fifo-second', 'fifo-third']) {
      h.c2c(id, `text for ${id}`);
      await reply(h, id, '排上队');
    }
    assert.equal(h.ownerReplies('fifo-second').some(r => textOf(r).includes('假装的回答')), false);
  } finally {
    release();
  }
  await reply(h, 'fifo-third', '假装的回答');
  assert.deepEqual(h.sentTo('/v2/users/').filter(r => textOf(r).includes('假装的回答')).map(r => r.body.msg_id),
    ['fifo-first', 'fifo-second', 'fifo-third']);
});

test('a full chat queue stays bounded, /stop clears it, and another chat can start a CLI', async t => {
  const h = new Harness();
  t.after(() => h.stop());
  let releaseNotice!: () => void;
  const pendingNotice = new Promise<void>(resolve => { releaseNotice = resolve; });
  t.after(() => releaseNotice());
  h.apiStatus = call => call.body?.msg_id === 'capped-30' && textOf(call).includes('排上队')
    ? pendingNotice.then(() => 0) : undefined;
  await h.start({ AGY_MODEL: 'neon', CLI_MAX_RESIDENT: '1', QQ_GEMINI_TIMEOUT_MS: '60000' });
  await h.ready();
  h.c2c('capped-running', 'SLOW from owner');
  await waitForBusy(h, 1);
  for (let i = 0; i < 32; i++) {
    const id = `capped-${i}`;
    h.c2c(id, `queued message ${i}`);
    await reply(h, id, i < 31 ? '排上队' : '待处理消息已满');
  }
  h.pushEvent('C2C_MESSAGE_CREATE', {
    id: 'capped-other', content: 'SLOW from guest', author: { user_openid: GUEST, username: 'guest' }, attachments: [],
  });
  const countBusy = async () => (await sessionList(h)).filter(s => s.state === 'busy' && s.pid).length;
  await waitForBusy(h, 2);
  h.c2c('capped-stop', '/stop');
  await reply(h, 'capped-stop', '31 条');
  releaseNotice();
  h.c2c('capped-after', 'fresh turn after stop');
  await reply(h, 'capped-after', '假装的回答：fresh turn after stop');
  assert.equal(h.sentTo('/v2/users/').some(r => textOf(r).includes('假装的回答：queued message')), false);
  assert.equal(await countBusy(), 1);
});

function subscribe(port: number) {
  const events: { name: string; data: Record<string, unknown> }[] = [];
  const stop = new AbortController();
  const done = (async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { authorization: `Bearer ${MCP_TOKEN}` }, signal: stop.signal });
      assert.equal(r.status, 200);
      let pending = '';
      for await (const chunk of r.body!.pipeThrough(new TextDecoderStream())) {
        pending += chunk;
        let end: number;
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const block = pending.slice(0, end);
          pending = pending.slice(end + 2);
          const name = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (name && data) events.push({ name, data: JSON.parse(data) });
        }
      }
    } catch (e) {
      if (!stop.signal.aborted) throw e;
    }
  })();
  return { events, stop: () => { stop.abort(); return done; } };
}

test('two event subscribers get the same complete delta text and can disconnect independently', async t => {
  const h = new Harness();
  t.after(() => h.stop());
  await h.start({ AGY_MODEL: 'claude-sonnet-high' });
  await h.ready();
  const a = subscribe(h.mcpPort), b = subscribe(h.mcpPort);
  t.after(() => Promise.all([a.stop(), b.stop()]));
  await h.waitFor(() => a.events.length >= 2 && b.events.length >= 2, 8000, 'both initial snapshots');
  for (const sub of [a, b]) assert.deepEqual(sub.events.slice(0, 2).map(e => e.name), ['overview', 'sessions']);
  const deltas = (sub: ReturnType<typeof subscribe>) => sub.events.filter(e => e.name === 'delta').map(e => e.data.text).join('');
  const first = 'Claude 假装回答：一段中文和🐈';
  h.c2c('events-first', '一段中文和🐈');
  await h.waitFor(() => deltas(a) === first && deltas(b) === first, 8000, 'first delta on both subscribers');
  await a.stop();
  h.c2c('events-second', '第二段文字');
  await h.waitFor(() => deltas(b) === first + 'Claude 假装回答：第二段文字', 8000, 'second delta on remaining subscriber');
  assert.equal(deltas(a), first);
});
