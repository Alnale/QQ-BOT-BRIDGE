// The QQ Bot window: header with the bot's state and start / restart / stop, the pages, the gateway
// log and the status bar. Runs inside QQBot.exe (WebView2); see bridge.ts for how it talks to the bot.
import { botAction, inHost, onEvent, onHost, ready } from './bridge.ts';
import { app, emit, on, refreshChats, refreshOverview, refreshSessions, setPageSwitcher, setSessions, type Page } from './app.ts';
import { initChats, loadModelChoices } from './chats.ts';
import { initClients } from './clients.ts';
import { appendGatewayLines, initGatewayLog, loadGatewayLog } from './gwlog.ts';
import { initLibrary } from './library.ts';
import { initPersonas } from './personas.ts';
import { initSessions, onDelta, onLog } from './sessions.ts';
import { initSettings } from './settings.ts';
import type { GatewayLine, LogEntry, Overview, Session } from './types.ts';
import { $, confirmDialog, h, load, save, toast } from './util.ts';
import { initCaret } from './caret.ts';
import { cut, initMotion, movePlayhead, setIris } from './motion.ts';

const PAGES: Page[] = ['sessions', 'chats', 'clients', 'settings', 'library', 'personas'];

// ---- header ----

function renderHeader(): void {
  const s = app.host;
  const dot = $('botDot');
  const text = $('botText');
  const detail = $('botDetail');
  detail.classList.remove('error');
  detail.textContent = '';
  if (!s) return;
  $('app').dataset.state = s.state;
  setIris(s.state);
  const states: Record<string, [string, string]> = {
    online: ['green', '已连接 QQ'],
    listening: ['amber', 'Webhook 已监听，等待 QQ 事件'],
    connecting: ['amber pulse', '正在连接 QQ'],
    error: ['red', '出错了'],
    stopped: ['', '机器人没有运行'],
    busy: ['blue pulse', s.busy === 'stop' ? '正在停止' : s.busy === 'restart' ? '正在重启' : '正在启动'],
  };
  const [cls, label] = states[s.state] ?? ['', s.state];
  dot.className = `dot ${cls}`;
  text.textContent = label;
  if (s.state === 'online') detail.textContent = `${s.botName ? `${s.botName} · ` : ''}网关 ${s.version}`;
  else if (s.state === 'error' && s.lastError) (detail.textContent = s.lastError), detail.classList.add('error');
  else if (s.state === 'stopped' && s.startError) (detail.textContent = s.startError), detail.classList.add('error');
  detail.title = detail.textContent;
  const running = s.state !== 'stopped';
  const busy = s.state === 'busy';
  $<HTMLButtonElement>('btnStart').disabled = running || busy;
  $<HTMLButtonElement>('btnRestart').disabled = !running || busy;
  $<HTMLButtonElement>('btnStop').disabled = !running || busy;
}

async function runBot(action: 'start' | 'stop' | 'restart'): Promise<void> {
  if (action === 'stop' && !(await confirmDialog('停止后机器人不再回复 QQ 消息，常驻的 CLI 进程也会一起关闭。确定停止吗？', '停止'))) return;
  for (const id of ['btnStart', 'btnRestart', 'btnStop']) $<HTMLButtonElement>(id).disabled = true;
  const r = await botAction(action);
  if (r.body && !r.body.ok && r.body.error) toast(r.body.error);
  await Promise.all([refreshOverview(), refreshSessions()]);
}

// ---- pages ----

let shown: Page | null = null;

function showPage(p: Page): void {
  const from = shown;
  shown = p;
  app.page = p;
  save('page', p);
  // Clicking the page already shown only refreshes it; anything else is a cut.
  if (from !== p) {
    cut($('pages'), from ? $(`page-${from}`) : null, $(`page-${p}`), from ? PAGES.indexOf(p) - PAGES.indexOf(from) : 1);
    for (const b of $('nav').querySelectorAll<HTMLButtonElement>('button')) {
      b.classList.toggle('active', b.dataset.page === p);
      if (b.dataset.page === p) movePlayhead($('nav'), b, !from);
    }
  }
  if (p === 'sessions') void refreshSessions();
  if (p === 'chats') void refreshChats();
  if (p === 'clients' || p === 'settings') void refreshOverview();
  emit('page');
}

function renderBadges(): void {
  const alive = app.sessions.filter((s) => s.state !== 'exited').length;
  $('badge-sessions').textContent = alive ? String(alive) : '';
  $('badge-chats').textContent = app.chats.length ? String(app.chats.length) : '';
  const online = (app.overview?.clients ?? []).filter((c) => c.online).length;
  $('badge-clients').textContent = online ? String(online) : '';
}

// ---- status bar ----

function renderStatus(): void {
  const settings = app.overview?.settings;
  const alive = app.sessions.filter((s) => s.state !== 'exited').length;
  const busy = app.sessions.some((s) => s.state === 'busy');
  const online = (app.overview?.clients ?? []).filter((c) => c.online).length;
  const parts = inHost
    ? [
        `常驻进程 ${alive} / ${settings?.maxResident ?? '—'}${busy ? '，有进程在运行' : ''}`,
        `空闲 ${settings?.idleMinutes ?? '—'} 分钟后回收`,
        `MCP 客户端在线 ${online}`,
        app.host ? `网关 ${app.host.version}` : '正在连接网关…',
      ]
    : ['这个页面要在 QQBot.exe 里打开'];
  $('statusbar').replaceChildren(...parts.map((p) => h('span', null, p)));
}

// ---- live data ----

let chatsTimer = 0;
const gwBuffer: GatewayLine[] = [];
let gwLoaded = false;

function onLiveEvent(event: string, data: unknown): void {
  switch (event) {
    case 'overview':
      app.overview = data as Overview;
      emit('overview');
      break;
    case 'sessions':
      setSessions(data as Session[]);
      // the chats' "process" column follows the sessions
      if (app.page === 'chats') {
        clearTimeout(chatsTimer);
        chatsTimer = window.setTimeout(refreshChats, 400);
      }
      break;
    case 'log': {
      const d = data as { id: string; entry: LogEntry };
      onLog(d.id, d.entry);
      break;
    }
    case 'delta': {
      const d = data as { id: string; text: string };
      onDelta(d.id, d.text);
      break;
    }
    case 'gwlog':
      if (gwLoaded) appendGatewayLines([data as GatewayLine]);
      else gwBuffer.push(data as GatewayLine);
      break;
  }
}

function main(): void {
  initMotion();
  initCaret();
  setIris('busy');
  setPageSwitcher(showPage);
  initSessions($('page-sessions'));
  initChats($('page-chats'));
  initClients($('page-clients'));
  initSettings($('page-settings'));
  initLibrary($('page-library'));
  initPersonas($('page-personas'));
  initGatewayLog();

  $('btnStart').onclick = () => runBot('start');
  $('btnRestart').onclick = () => runBot('restart');
  $('btnStop').onclick = () => runBot('stop');
  for (const b of $('nav').querySelectorAll<HTMLButtonElement>('button')) b.onclick = () => showPage(b.dataset.page as Page);
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && !e.shiftKey && !e.altKey && /^[1-6]$/.test(e.key)) {
      e.preventDefault();
      showPage(PAGES[Number(e.key) - 1]);
    }
  });
  // no browser behaviour in an app window
  document.addEventListener('contextmenu', (e) => {
    if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
  });
  window.addEventListener('resize', () => {
    const active = $('nav').querySelector<HTMLButtonElement>('button.active');
    if (active) movePlayhead($('nav'), active, true);
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  on('host', renderHeader);
  on('host', renderStatus);
  for (const t of ['sessions', 'overview', 'chats'] as const) {
    on(t, renderBadges);
    on(t, renderStatus);
  }
  onHost((s) => {
    app.host = s;
    emit('host');
  });
  onEvent(onLiveEvent);

  const saved = load('page') as Page | null;
  if (inHost) ready(); // First: the host numbers this page from here on.
  showPage(saved && PAGES.includes(saved) ? saved : 'sessions');
  renderStatus();
  if (!inHost) return;

  void loadModelChoices();
  // Lines logged while /api/logs was on its way arrive as events too; skip the ones it already had.
  void loadGatewayLog().then((loaded) => {
    const key = (l: GatewayLine) => `${l.ts}|${l.msg}`;
    const seen = new Set(loaded.map(key));
    gwLoaded = true;
    appendGatewayLines(gwBuffer.filter((l) => !seen.has(key(l))));
    gwBuffer.length = 0;
  });
  void refreshChats();

  // Memory figures and client status are not part of the live events: poll them while they are shown.
  setInterval(() => {
    if (document.hidden) return;
    void refreshOverview();
    if (app.page === 'sessions') void refreshSessions();
  }, 4000);
  setInterval(() => {
    if (!document.hidden && app.page === 'chats') void refreshChats();
  }, 10000);
}

main();
