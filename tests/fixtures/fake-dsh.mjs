// Stand-in for `dsh --profile acp` used by acceptance tests. Speaks ACP JSON-RPC NDJSON over stdio.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const dataDir = path.dirname(process.cwd());
const logFile = path.join(dataDir, 'dsh-calls.jsonl');

let sessionId = '';
let selectedModel = '["deepseek-account","deepseek-flash"]';
let selectedEffort = 'high';
let mcpCount = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function configOptions() {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: selectedModel,
      options: [
        {
          group: 'deepseek-account',
          name: 'DeepSeek Account',
          options: [
            { value: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
            { value: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
          ],
        },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: selectedEffort,
      options: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    },
  ];
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-dsh-acp', version: '0.0.1' },
        agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {}, list: {}, resume: {} } },
        authMethods: [],
      },
    });
  } else if (msg.method === 'session/new') {
    sessionId = `fake-dsh-${process.pid}-${Date.now()}`;
    mcpCount = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers.length : 0;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: configOptions() } });
  } else if (msg.method === 'session/resume') {
    sessionId = msg.params?.sessionId || `fake-dsh-${process.pid}`;
    mcpCount = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers.length : 0;
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } });
  } else if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model') selectedModel = String(msg.params.value);
    if (msg.params?.configId === 'reasoning_effort') selectedEffort = String(msg.params.value);
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } });
  } else if (msg.method === 'session/prompt') {
    const text = (msg.params?.prompt || []).map((b) => b.text || '').join('');
    const current = text.split('当前消息:\n').pop() || text;
    fs.appendFileSync(logFile, JSON.stringify({
      pid: process.pid,
      sessionId,
      model: selectedModel,
      effort: selectedEffort,
      mcpCount,
      text: current,
    }) + '\n');
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: `m-${msg.id}`,
          content: { type: 'text', text: `DeepSeek假装回答：${current}` },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
