// Compare the C runtime with normalized responses recorded from the previous Node gateway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, OWNER, GUEST, GROUP, EXE, baseline, sleep, type ApiCall } from './harness.ts';


type Step = { id: string; text: string; who?: 'owner' | 'guest-group' | 'owner-group' };

const STEPS: Step[] = [
  { id: 'd-ping', text: '/ping' },
  { id: 'd-help', text: '/help' },
  { id: 'd-help-cn', text: '/帮助' },
  { id: 'd-model', text: '/model' },
  { id: 'd-model-list', text: '/model list' },
  { id: 'd-carbon', text: '/model carbon low' },
  { id: 'd-effort', text: '/effort' },
  { id: 'd-effort-med', text: '/effort medium' },
  { id: 'd-effort-bad', text: '/effort xhigh' },
  { id: 'd-effort-cn', text: '/推理 低' },
  { id: 'd-status', text: '/status' },
  { id: 'd-nick', text: '/nick' },
  { id: 'd-nick-set', text: '/nick 小王' },
  { id: 'd-status2', text: '/状态' },
  { id: 'd-neon', text: '/model neon-xhigh' },
  { id: 'd-hydrogen', text: '/model gemini 4 hydrogen medium' },
  { id: 'd-unknown', text: '/model zzz 不认识的东西' },
  { id: 'd-badtier', text: '/model carbon xhigh' },
  { id: 'd-global', text: '/model global neon' },
  { id: 'd-global-bad', text: '/model global 啥' },
  { id: 'd-sonnet', text: '/model sonnet low' },
  { id: 'd-cl-ping', text: '/ping' },
  { id: 'd-cl-status', text: '/status' },
  { id: 'd-cl-effort', text: '/effort max' },
  { id: 'd-cl-draw', text: '/画图 一只猫' },
  { id: 'd-cl-tr', text: '/翻译' },
  { id: 'd-cl-new', text: '/new' },
  { id: 'd-cl-nick', text: '/nick 王' },
  { id: 'd-default', text: '/model default' },
  { id: 'd-search', text: '/搜索' },
  { id: 'd-draw', text: '/画图' },
  { id: 'd-new', text: '/新对话' },
  { id: 'd-stop', text: '/stop' },
  { id: 'd-recall', text: '/撤回' },
  { id: 'd-recall2', text: '/recall' },
  { id: 'd-global-def', text: '/model global default' },
  { id: 'd-bare', text: 'status' },
  { id: 'g-ping', text: '/在吗', who: 'guest-group' },
  { id: 'g-help', text: '/帮助', who: 'guest-group' },
  { id: 'g-new', text: '/new', who: 'guest-group' },
  { id: 'g-model', text: '/模型 neon', who: 'guest-group' },
  { id: 'g-stop', text: '/停止', who: 'guest-group' },
  { id: 'g-own-status', text: '/status', who: 'owner-group' },
  { id: 'g-own-help', text: '帮助', who: 'owner-group' },
];

// Everything the gateway asked of QQ while one step was handled, in order.
async function run(which: string, steps: Step[] = STEPS, env: Record<string, string> = {}): Promise<Map<string, ApiCall[]>> {
  const h = new Harness(which);
  await h.start(env);
  await h.ready();
  const byStep = new Map<string, ApiCall[]>();
  try {
    for (const step of steps) {
      const before = h.calls.length;
      if (!step.who || step.who === 'owner') h.c2c(step.id, step.text);
      else {
        const owner = step.who === 'owner-group';
        h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
          id: step.id, group_openid: GROUP, content: step.text, attachments: [],
          author: owner ? { member_openid: OWNER, member_nickname: '群主本人', member_role: 'owner' } : { member_openid: GUEST, member_nickname: '路人甲' },
        });
      }
      await h.waitFor(() => h.calls.slice(before).some((c) => c.body?.msg_id === step.id), 6000, `reply to ${step.id} (${which})`);
      await sleep(250); // anything else the step sends (a second chunk, a recall)
      byStep.set(step.id, h.calls.slice(before).map(({ method, url, body }) => ({ method, url, body })));
    }
  } finally {
    h.stop();
  }
  return byStep;
}

test('built-in command requests match the Node baseline', { timeout: 120_000 }, async () => {
  const expected = baseline('commands');
  const c = await run(EXE);
  for (const step of STEPS) {
    assert.deepEqual(c.get(step.id), expected[step.id], `step ${step.id} "${step.text}"`);
  }
});

// Turns answered by the (fake) CLIs, with Claude's private replies streamed (stream_messages).
const TURNS: Step[] = [
  { id: 't-sonnet', text: '/model sonnet' },
  { id: 't-claude-1', text: '你好呀' },
  { id: 't-claude-2', text: '再来一句，长一点的回答也要完整地流式发出去' },
  { id: 't-default', text: '/model default' },
  { id: 't-gemini', text: '在吗' },
  { id: 't-status', text: '/status' },
];

test('Claude streaming and CLI turns match the Node baseline', { timeout: 120_000 }, async () => {
  const env = { QQ_STREAM_C2C: 'true' };
  const expected = baseline('turns');
  const c = await run(EXE, TURNS, env);
  for (const step of TURNS) {
    // pids and conversation ids differ between runs; the rest must not
    const norm = (calls: ApiCall[] | undefined) => JSON.parse(JSON.stringify(calls ?? []).replace(/pid \d+/g, 'pid N').replace(/fake-conv-[0-9a-f-]+/g, 'fake-conv-X'));
    assert.deepEqual(norm(c.get(step.id)), expected[step.id], `step ${step.id} "${step.text}"`);
  }
  assert.ok(c.get('t-claude-1')!.some((x) => x.url.endsWith('/stream_messages')), 'the Claude answer was streamed');
});
