// Black-box harness: a fake QQ server (OpenAPI over HTTP + a tiny WebSocket gateway) and a gateway
// process under test, in a temp data dir. Nothing reaches the real QQ bot or the real data.
//
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FIXTURES = path.join(ROOT, 'tests', 'fixtures');
export const OWNER = 'D46A24819925CA0DF842F572358C8120';
export const GUEST = 'GUEST0000000000000000000000000001';
export const DM_ONLY = 'DMONLY0000000000000000000000000001';
export const GROUP_ONLY = 'GROUPONLY00000000000000000000000001';
export const GROUP = 'GROUP000000000000000000000000AAAA';
export const MCP_TOKEN = 'e2e-mcp-token';

export interface ApiCall {
  method: string;
  url: string;
  // Recorded request bodies are whatever the gateway sent; tests poke into them freely.
  body: any;
}

// ---- minimal WebSocket server framing ----
function frame(text: string): Buffer {
  const payload = Buffer.from(text);
  const len = payload.length;
  let head: Buffer;
  if (len < 126) head = Buffer.from([0x81, len]);
  else if (len < 65536) head = Buffer.from([0x81, 126, len >> 8, len & 255]);
  else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

function parseFrames(buf: Buffer, onText: (text: string) => void): Buffer {
  let off = 0;
  while (buf.length - off >= 2) {
    const b1 = buf[off + 1]!;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    const masked = (b1 & 0x80) !== 0;
    const maskEnd = p + (masked ? 4 : 0);
    if (buf.length < maskEnd + len) break;
    const data = Buffer.from(buf.subarray(maskEnd, maskEnd + len));
    if (masked) for (let i = 0; i < data.length; i++) data[i]! ^= buf[p + (i % 4)]!;
    if ((buf[off]! & 0x0f) === 1) onText(data.toString('utf8'));
    off = maskEnd + len;
  }
  return buf.subarray(off);
}

export const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

export const EXE = path.resolve(ROOT, process.env.QQBOT_GATEWAY === 'c' ? 'QQBot.exe' : process.env.QQBOT_GATEWAY || 'native/out/QQBot.exe');

export class Harness {
  readonly which: string;
  constructor(which = EXE) {
    this.which = which;
  }
  readonly tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-e2e-'));
  readonly calls: ApiCall[] = [];
  readonly wsMessages: any[] = [];
  private readonly sockets = new Set<net.Socket>();
  private readonly shards = new Map<number, net.Socket>();
  readonly identifyTimes: number[] = [];
  shardConcurrency = 2;
  heartbeatMs = 30000;
  apiStatus?: (call: ApiCall) => number | Promise<number> | undefined;
  apiResponse?: (call: ApiCall) => unknown;
  mcpPort = 0;
  // The environment the gateway runs with (for other processes of the same bot, e.g. mcp-stdio).
  env: Record<string, string | undefined> = {};
  private port = 0;
  private seq = 0;
  private server: http.Server | null = null;
  private wsSocket: net.Socket | null = null;
  private gateway: ChildProcess | null = null;
  private output = '';

  async start(extraEnv: Record<string, string> = {}): Promise<void> {
    // A valid cached token so the gateway never calls the real token endpoint.
    fs.writeFileSync(path.join(this.tmp, 'token-cache.json'), JSON.stringify({ appId: extraEnv.QQ_APP_ID || 'e2e-app', accessToken: 'tok', expiresAt: Date.now() + 3600_000 }));
    const envFile = path.join(this.tmp, 'empty.env');
    // The group whitelist lives in the .env file so the owner-facing tool can edit it; process
    // environment values would take precedence and make it read-only.
    fs.writeFileSync(envFile, `GROUP_ALLOWED_USERS=${GUEST},${GROUP_ONLY}\n`);

    this.server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      const call = { method: req.method!, url: req.url!, body: req.method === 'PUT' && !req.headers['content-type']?.includes('json') ? body : body.length ? JSON.parse(body.toString()) : null };
      this.calls.push(call);
      res.setHeader('content-type', 'application/json');
      const status = await this.apiStatus?.(call);
      if (status) {
        res.statusCode = status;
        return res.end(JSON.stringify({ message: 'injected QQ API failure' }));
      }
      const custom = this.apiResponse?.(call);
      if (custom !== undefined) return res.end(Buffer.isBuffer(custom) ? custom : JSON.stringify(custom));
      if (req.url === '/gateway/bot') return res.end(JSON.stringify({
        url: `ws://127.0.0.1:${this.port}/ws`, shards: 2,
        session_start_limit: { remaining: 10, reset_after: 60000, max_concurrency: this.shardConcurrency },
      }));
      if (req.url === '/gateway') return res.end(JSON.stringify({ url: `ws://127.0.0.1:${this.port}/ws` }));
      if (req.url!.startsWith('/interactions/')) return res.end('{}');
      if (req.method === 'DELETE') return res.end('');
      res.end(JSON.stringify({ id: `sent-${this.calls.length}`, ext_info: {} }));
    });
    this.server.on('upgrade', (req, socket: net.Socket) => {
      const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.wsSocket = socket;
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      let pending: Buffer = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        pending = parseFrames(Buffer.concat([pending, chunk]), (text) => {
          const m = JSON.parse(text);
          this.wsMessages.push(m);
          if (m.op === 2) {
            this.shards.set(m.d.shard[0], socket);
            this.identifyTimes.push(Date.now());
          }
          if (m.op === 1) socket.write(frame(JSON.stringify({ op: 11 })));
        });
      });
      socket.on('error', () => {});
      socket.write(frame(JSON.stringify({ op: 10, d: { heartbeat_interval: this.heartbeatMs } })));
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as net.AddressInfo).port;
    this.mcpPort = await freePort();


    this.env = {
      ...process.env,
      // Gemini and Claude run through stand-ins for their CLIs, never a real model.
      AGY_BIN: path.join(FIXTURES, 'fake-agy.mjs'),
      CLAUDE_BIN: path.join(FIXTURES, 'fake-claude.mjs'),
      DSH_BIN: path.join(FIXTURES, 'fake-dsh.mjs'),
      QQ_STREAM_C2C: 'false',
      QQ_GEMINI_TIMEOUT_MS: '6000',
      QQ_MCP_PORT: String(this.mcpPort),
      QQ_MCP_TOKEN: MCP_TOKEN,
      QQ_BOT_DATA_DIR: this.tmp,
      QQ_BOT_ENV_PATH: envFile,
      QQ_APP_ID: 'e2e-app',
      QQ_APP_SECRET: 'e2e-secret',
      QQ_OWNER_OPENID: OWNER,
      QQ_API_BASE: `http://127.0.0.1:${this.port}`,
      QQ_TOKEN_ENDPOINT: `http://127.0.0.1:${this.port}/token`,
      ALLOWED_USERS: `${GUEST},${DM_ONLY}`,
      QQ_TYPING_NOTIFY: 'false',
      QQ_SCHEDULE_INTERVAL_MS: '300',
      AGY_MODEL: 'claude-sonnet-high',
      ...extraEnv,
    };
    this.launchGateway();
  }

  private launchGateway() {
    this.gateway = spawn(this.which, ['gateway'], {
      cwd: ROOT,
      env: this.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const keep = (d: Buffer) => {
      this.output = (this.output + d.toString()).slice(-20_000);
    };
    this.gateway.stdout!.on('data', keep);
    this.gateway.stderr!.on('data', keep);
  }

  async restartGateway() {
    const old = this.gateway!;
    if (old.exitCode === null && old.signalCode === null) {
      const exited = new Promise<void>(resolve => old.once('exit', () => resolve()));
      old.kill();
      await exited;
    }
    this.wsMessages.length = 0;
    this.launchGateway();
    await this.ready();
  }

  // The gateway identifies itself on the WebSocket; the test then answers READY.
  async ready(): Promise<any> {
    const identify = await this.waitFor(() => this.wsMessages.find((m) => m.op === 2), 10000, 'identify');
    this.wsSocket!.write(frame(JSON.stringify({ op: 0, s: ++this.seq, t: 'READY', d: { session_id: 's1', user: { username: 'bot', id: 'b' } } })));
    return identify;
  }

  stop(): void {
    this.gateway?.kill();
    for (const socket of this.sockets) socket.destroy();
    this.server?.close();
  }

  shardPacket(id: number, packet: unknown): void {
    this.shards.get(id)!.write(frame(JSON.stringify(packet)));
  }

  pushEvent(t: string, d: unknown): void {
    this.wsSocket!.write(frame(JSON.stringify({ op: 0, s: ++this.seq, t, id: `${t}:${this.seq}`, d })));
  }

  c2c(id: string, content: string, extra: Record<string, unknown> = {}): void {
    this.pushEvent('C2C_MESSAGE_CREATE', { id, content, author: { user_openid: OWNER, username: '主人大人' }, attachments: [], ...extra });
  }

  async waitFor<T>(pred: () => T | null | undefined | false, ms = 8000, label = 'condition'): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = pred();
      if (hit) return hit;
      await sleep(50);
    }
    const calls = this.calls.map((c) => `${c.method} ${c.url} ${JSON.stringify(c.body).slice(0, 160)}`).join('\n');
    throw new Error(`timed out waiting for ${label}\ncalls so far:\n${calls}\ngateway output (tail):\n${this.output.slice(-3000)}`);
  }

  sentTo(urlPart: string): ApiCall[] {
    return this.calls.filter((c) => c.method === 'POST' && c.url.includes(urlPart) && c.url.endsWith('/messages'));
  }

  ownerReplies(msgId: string): ApiCall[] {
    return this.sentTo(`/v2/users/${OWNER}`).filter((c) => c.body.msg_id === msgId);
  }

  file(name: string): string {
    return path.join(this.tmp, name);
  }

  readJson(name: string): any {
    try {
      return JSON.parse(fs.readFileSync(this.file(name), 'utf8'));
    } catch {
      return null;
    }
  }

  state(): any {
    return this.readJson('state.json') ?? {};
  }

  jsonl(name: string): any[] {
    try {
      return fs.readFileSync(this.file(name), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const textOf = (c: ApiCall): string => c.body?.content || c.body?.markdown?.content || '';
