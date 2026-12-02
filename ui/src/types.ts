// What the host and the management API send (native\src\host.c, console.c, sessions.c).

export type BotState = 'online' | 'listening' | 'connecting' | 'error' | 'stopped' | 'busy';

export interface BlockedSender {
  openid: string;
  preview: string;
  at: number;
  ownerMissing?: boolean;
}

export interface PendingOwner {
  openid: string;
  preview: string;
  at: number;
  provisional?: boolean;
}

// {type:"host"} messages: the bot's state, for the header and the tray.
export interface HostState {
  state: BotState;
  busy: '' | 'start' | 'stop' | 'restart';
  botName: string;
  lastError: string;
  startError: string; // why the last start failed (another gateway runs, ...)
  version: string;
  dataDir: string;
  needsCredentials?: boolean;
  ownerOpenidMissing?: boolean;
  blockedSender?: BlockedSender | null;
  pendingOwner?: PendingOwner | null;
  autostart?: boolean;
  theme?: string; // the theme preference kept by the host (theme.ts)
  introDone?: boolean; // whether the first-run intro has been completed
  seenVersion?: string;
  signedIn?: boolean; // an account is signed in this run (login.ts) // the last version whose update notes were shown (whatsnew.ts), "" before any
}

export interface ClientInfo {
  name: string;
  online: boolean;
  waiting: boolean;
  queued: number;
  lastSeenAt: string | null;
  transport?: 'stdio'; // agy 插件的 qq-bot_bridge（stdio 进程），其余是 HTTP 客户端
}

export interface BackendProbe {
  available: boolean;
  path: string;
  source: string;
}

export interface DetectedBackends {
  claude: BackendProbe;
  deepseek: BackendProbe;
  agy: BackendProbe;
  defaultModel: string;
  defaultModelLabel: string;
  defaultModelBackend?: string;
  defaultModelCustom?: boolean;
  autoDefaultModel?: string;
  autoDefaultModelLabel?: string;
  scannedAt: number;
}

export interface ModelChoice {
  id: string;
  prefix: string;
  family: string;
  label: string;
  tiers: string[];
  defaultTier: string;
}

export interface Overview {
  version: string;
  gateway: { state?: string; botName?: string; lastError?: string | null };
  mcpUrl: string | null;
  clients: ClientInfo[];
  settings: { idleMinutes: number; maxResident: number };
  backends?: DetectedBackends;
  live: number;
}

export interface Stats {
  memoryMb: number;
  children?: { name: string; mb: number }[];
}

export type SessionState = 'new' | 'starting' | 'idle' | 'busy' | 'exited';

export interface Session {
  id: string;
  key: string;
  chatKey: string;
  label: string;
  backend: string;
  state: SessionState;
  model: string | null;
  pid: number | null;
  convId: string | null;
  startedAt: number | null;
  lastActiveAt: number;
  turns: number;
  busySince?: number | null;
  exit?: unknown;
  stats?: Stats | null;
}

export interface Chat {
  chatKey: string;
  targetId?: string;
  label: string;
  groupName?: string;
  groupMemberNum?: number;
  lastSenderName?: string;
  type: string;
  backend: string;
  model: string;
  modelLabel: string;
  pinned: boolean;
  locked?: boolean;          // 被第三方 MCP 客户端临时接管
  lockedBy?: string | null;
  baseModel?: string;        // 临时接管时，解除后恢复的模型
  baseModelLabel?: string;
  lastPreview: string;
  updatedAt: number | null;
  session: { id: string; state: SessionState } | null;
}

export interface LogEntry {
  ts: number;
  kind: string; // in | out | tool | err | sys
  text: string;
}

export interface GatewayLine {
  ts: number;
  level: string;
  msg: string;
  extra?: string;
}
