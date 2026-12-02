// Stand-in for the Claude Code CLI in tests, resident like the real one:
//   claude -p --input-format stream-json --output-format stream-json ... (--session-id S | --resume S)
// Reads {"type":"user","message":{"content":"..."}} lines; never calls a model.
// Logs: <QQ_BOT_DATA_DIR>/fake-claude-calls.jsonl (one line per message). Known sessions live in
// fake-claude-sessions.json; --resume of an unknown one fails like the real CLI.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dataDir = process.env.FAKE_CLAUDE_DIR || process.env.QQ_BOT_DATA_DIR || path.dirname(process.cwd());
const known = path.join(dataDir, 'fake-claude-sessions.json');
const sessions = fs.existsSync(known) ? JSON.parse(fs.readFileSync(known, 'utf8')) : [];
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const log = (rec) => fs.appendFileSync(path.join(dataDir, 'fake-claude-calls.jsonl'), `${JSON.stringify({ pid: process.pid, ...rec })}\n`);

const promptFile = opt('--system-prompt-file');
if (promptFile && !fs.existsSync(promptFile)) {
  process.stderr.write(`Error: System prompt file not found: ${promptFile}\n`);
  process.exit(1);
}
const resume = opt('--resume');
const sid = resume || opt('--session-id');
if (resume && !sessions.includes(resume)) {
  process.stderr.write(`No conversation found with session ID: ${resume}\n`);
  process.exit(1);
}
if (!sessions.includes(sid)) fs.writeFileSync(known, JSON.stringify([...sessions, sid]));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  chain = chain.then(() => turn(String(msg.message?.content ?? '')));
});
rl.on('close', () => chain.then(() => process.exit(0)));

async function turn(prompt) {
  log({ args, prompt, sid });
  const text = (prompt.split('当前消息:\n')[1] || '').trim();
  out({ type: 'system', subtype: 'init', session_id: sid });
  const answer = `Claude 假装回答：${text}`;
  out({ type: 'stream_event', event: { type: 'message_start' } });
  for (const part of [answer.slice(0, 4), answer.slice(4)]) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: part } } });
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: answer, duration_ms: 5, session_id: sid });
}
