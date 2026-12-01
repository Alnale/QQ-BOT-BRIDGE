// Stand-in for the Antigravity CLI in tests, resident like the real one:
//   agy --input-format stream-json --output-format stream-json [--model M] [--conversation C] -p ""
// It reads {"event":"user","message":{"content":"..."}} lines and never calls a model.
// Logs: <QQ_BOT_DATA_DIR>/fake-agy-calls.jsonl (one line per message: pid, args, conv, prompt).
// Words in the message pick the behaviour:
//   SLOW     waits a minute before answering (for /stop and the time limit)
//   SILENT   ends without any text
//   REPLIED  answers "through qq_bot_reply" (marks the message answered in text in the reply ledger)
//   FORGET   answers, then exits; from then on this conversation is "not found" (like an app conversation)
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dataDir = process.env.QQ_BOT_DATA_DIR;
if (process.env.QQBOT_TEST_CHILD) {
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {stdio:'ignore', windowsHide:true});
  helper.unref();
  fs.writeFileSync(process.env.QQBOT_TEST_CHILD, JSON.stringify([process.pid, helper.pid]));
}
const forgottenFile = path.join(dataDir, 'fake-agy-forgotten.json');
const forgotten = () => (fs.existsSync(forgottenFile) ? JSON.parse(fs.readFileSync(forgottenFile, 'utf8')) : []);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const log = (rec) => fs.appendFileSync(path.join(dataDir, 'fake-agy-calls.jsonl'), `${JSON.stringify({ pid: process.pid, managedAgy: process.env.QQ_BOT_MANAGED_AGY || null, ...rec })}\n`);

// reply-ledger.json under the gateway's cross-process lock (<file>.lock created exclusively).
function editLedger(ref, fn) {
  const file = path.join(dataDir, 'reply-ledger.json');
  const lock = `${file}.lock`;
  let fd;
  for (let i = 0; i < 500 && fd === undefined; i++) {
    try {
      fd = fs.openSync(lock, 'wx');
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // no ledger yet
    }
    const now = Date.now();
    const e = (data[ref] ??= { seq: 0, sent: 0, at: now, touched: now });
    fn(e);
    e.touched = now;
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
      fs.rmSync(lock, { force: true });
    }
  }
}

const convArg = opt('--conversation');
if (convArg && forgotten().includes(convArg)) {
  log({ args, prompt: '', conv: convArg, error: 'not found' });
  process.stderr.write(`Error: conversation "${convArg}" not found\n`);
  out({ event: 'result', result: { conversation_id: convArg, status: 'ERROR', response: '', error: `conversation "${convArg}" not found` } });
  process.exit(1);
}
const conv = convArg || `fake-conv-${crypto.randomUUID()}`;
out({ event: 'init', conversation_id: conv, init: { model: opt('--model') || null } });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const queue = [];
let busy = false;
rl.on('line', (line) => {
  if (!line.trim()) return;
  queue.push(JSON.parse(line));
  if (!busy) next();
});
rl.on('close', () => {
  if (!busy) process.exit(0);
  queue.push(null);
});

async function next() {
  const msg = queue.shift();
  if (msg === undefined) return;
  if (msg === null) process.exit(0);
  busy = true;
  await turn(String(msg.message?.content ?? ''));
  busy = false;
  if (queue.length) next();
}

async function turn(prompt) {
  log({ args, prompt, conv });
  const msgId = /msg_id=(\S+)/.exec(prompt)?.[1];
  // Only the current message picks the behaviour; earlier turns come along as history.
  const text = (prompt.split('当前消息:\n')[1] || '').trim();
  if (text.includes('SLOW')) await new Promise((r) => setTimeout(r, 60_000));
  let response = `假装的回答：${text}`;
  if (text.includes('SILENT')) response = '';
  if (text.includes('REPLIED')) {
    // What qq_bot_reply in the separate stdio MCP process leaves behind: the shared ledger entry.
    editLedger(msgId, (e) => {
      e.sent += 1;
      e.replied = true;
      e.textReplied = true;
    });
    response = '已经用 qq_bot_reply 回复过了';
  }
  out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: response } });
  out({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response, duration_seconds: 0.01, num_turns: 1 } });
  if (text.includes('FORGET')) {
    fs.writeFileSync(forgottenFile, JSON.stringify([...forgotten(), conv]));
    process.exit(0);
  }
}
