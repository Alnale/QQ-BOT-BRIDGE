// Compare the C runtime with normalized responses recorded from the previous Node gateway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { Harness, OWNER, ROOT, EXE, baseline, MCP_TOKEN, sleep } from './harness.ts';

const C2C = `c2c:${OWNER}`;

function normalize(v: unknown): unknown {
  const ids = new Map<string, string>();
  const idOf = (s: string) => (ids.has(s) ? ids.get(s)! : (ids.set(s, `<ID${ids.size}>`), ids.get(s)!));
  const walk = (x: unknown, key = ''): unknown => {
    if (typeof x === 'number') {
      if (x > 1.5e12 && x < 2e12) return '<MS>';
      if (['pid', 'memoryMb', 'mb', 'consoleUptimeSec'].includes(key)) return 0;
      return x;
    }
    if (typeof x === 'string') {
      if (key === 'id' && /^[0-9a-f]{8}$/.test(x)) return idOf(x);
      return x.split(ROOT).join('<ROOT>').split(os.tmpdir()).join('<TEMP>')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<ISO>')
        .replace(/fake-conv-[0-9a-f-]+/g, '<CONV>')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>')
        .replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<PORT>')
        .replace(/qqbot-e2e-[A-Za-z0-9]+/g, 'qqbot-e2e-X')
        .replace(/agy\|c2c:/g, 'agy|c2c:');
    }
    if (Array.isArray(x)) return x.map((i) => walk(i, key));
    if (x && typeof x === 'object') {
      const o: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(x)) {
        // the process table: which helper processes show up under a CLI depends on timing
        if (k === 'children') o[k] = Array.isArray(val) ? '<CHILDREN>' : val;
        else if (k === 'pid' && val === process.pid) o[k] = 0;
        else o[k] = walk(val, k);
      }
      return o;
    }
    return x;
  };
  return walk(v);
}

async function api(port: number, p: string, body?: unknown, opts: { token?: string; origin?: string; method?: string; raw?: string } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    method: opts.method || (body !== undefined || opts.raw !== undefined ? 'POST' : 'GET'),
    headers: {
      ...(opts.token !== '' ? { authorization: `Bearer ${opts.token ?? MCP_TOKEN}` } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: opts.raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, type: res.headers.get('content-type'), body: parsed };
}

// Reads /api/events into a list of {event, data}.
function listen(port: number) {
  const events: { event: string; data: unknown }[] = [];
  const ac = new AbortController();
  const done = (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { authorization: `Bearer ${MCP_TOKEN}` }, signal: ac.signal });
      const reader = res.body!.getReader();
      let buf = '';
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        buf += Buffer.from(value).toString('utf8');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
        }
      }
    } catch {
      // aborted
    }
  })();
  return { events, stop: () => (ac.abort(), done) };
}

async function run() {
  const h = new Harness(EXE);
  await h.start();
  await h.ready();
  const port = h.mcpPort;
  const out: { label: string; r: unknown }[] = [];
  const rec = async (label: string, p: Promise<unknown>) => out.push({ label, r: await p });
  try {
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
      } catch {
        await sleep(100);
      }
    }
    await rec('no-token', api(port, '/api/overview', undefined, { token: '' }));
    await rec('wrong-token', api(port, '/api/overview', undefined, { token: 'nope' }));
    await rec('origin', api(port, '/api/overview', undefined, { origin: 'https://evil.example' }));
    await rec('origin-local', api(port, '/api/chats', undefined, { origin: 'http://localhost:5173' }));
    await rec('root', api(port, '/'));
    await rec('unknown', api(port, '/api/nothing'));
    await rec('overview', api(port, '/api/overview'));
    await rec('sessions-empty', api(port, '/api/sessions'));
    await rec('chats-empty', api(port, '/api/chats'));

    const ev = listen(port);
    await sleep(300);
    h.c2c('k1', '你好 <faceType=1,faceId="14",ext="eyJ0ZXh0Ijoi5b6u56yRIn0="> 呀');
    await h.waitFor(() => h.calls.find((c) => c.body?.msg_id === 'k1' && String(c.body?.content).includes('假装')), 8000, 'answer');
    await sleep(600);
    await ev.stop();
    // Which kinds of events arrived. Their interleaving depends on timing (state changes are debounced
    // for 150 ms), so only the opening pair is compared in order.
    const kinds = ev.events.map((e) => e.event);
    out.push({ label: 'event-kinds', r: { first: kinds.slice(0, 2), all: [...new Set(kinds)].sort() } });
    out.push({ label: 'event-logs', r: ev.events.filter((e) => e.event === 'log').map((e) => (e.data as any).entry.kind) });
    out.push({ label: 'event-first', r: ev.events.slice(0, 2) });

    await rec('chats', api(port, '/api/chats'));
    const sessions = (await api(port, '/api/sessions')).body as any[];
    out.push({ label: 'sessions', r: sessions });
    const id = sessions[0].id;
    await rec('log', api(port, `/api/sessions/${id}/log`));
    await rec('log-missing', api(port, '/api/sessions/abcdef12/log'));
    await rec('stop-get', api(port, `/api/sessions/${id}/stop`));
    await rec('restart-missing', api(port, '/api/sessions/abcdef12/restart', {}));
    await rec('bad-id', api(port, '/api/sessions/XYZ/log'));
    await rec('model-missing-chat', api(port, '/api/chats/model', { chatKey: 'c2c:NOBODY', model: 'neon' }));
    await rec('model-bad', api(port, '/api/chats/model', { chatKey: C2C, model: 'zzz' }));
    await rec('model', api(port, '/api/chats/model', { chatKey: C2C, model: 'carbon low' }));
    await rec('model-claude', api(port, '/api/chats/model', { chatKey: C2C, model: 'haiku' }));
    await rec('warm-claude', api(port, '/api/chats/warm', { chatKey: C2C }));
    await rec('model-client', api(port, '/api/chats/model', { chatKey: C2C, model: 'client cursor' }));
    await rec('warm-client', api(port, '/api/chats/warm', { chatKey: C2C }));
    await rec('warm-missing', api(port, '/api/chats/warm', { chatKey: 'c2c:NOBODY' }));
    await rec('model-default', api(port, '/api/chats/model', { chatKey: C2C }));
    await rec('settings', api(port, '/api/settings', { idleMinutes: 2.5, maxResident: 99 }));
    await rec('settings-empty', api(port, '/api/settings', {}));
    await rec('settings-file', Promise.resolve(h.readJson('console-settings.json')));
    await rec('bad-json', api(port, '/api/settings', undefined, { raw: '{oops' }));
    await rec('overview-after', api(port, '/api/overview'));
    await rec('stop', api(port, `/api/sessions/${id}/stop`, {}));
    await sleep(500);
    await rec('stop-again', api(port, `/api/sessions/${id}/stop`, {}));
    await rec('restart', api(port, `/api/sessions/${id}/restart`, {}));
    await sleep(300);
    await rec('sessions-after', api(port, '/api/sessions'));
    return out;
  } finally {
    h.stop();
  }
}

test('management API responses and events match the Node baseline', { timeout: 120_000 }, async () => {
  const expected: {label: string; r: any}[] = baseline('console');
  const c = await run();
  assert.deepEqual(c.map((x) => x.label), expected.map((x) => x.label));
  for (let i = 0; i < expected.length; i++) {
    // The JSON parse error text comes from each runtime's parser.
    if (expected[i].label === 'bad-json') {
      assert.equal((c[i].r as any).status, (expected[i].r as any).status);
      continue;
    }
    assert.deepEqual(normalize(c[i].r), expected[i].r, expected[i].label);
  }
});
