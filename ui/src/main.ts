// The QQ Bot window: header with the bot's state and start / restart / stop, the pages, the gateway
// log and the status bar. Runs inside QQBot.exe (WebView2); see bridge.ts for how it talks to the bot.
import { botAction, inHost, onEvent, onHost, ready } from './bridge.ts';
import { app, emit, on, refreshChats, refreshOverview, refreshSessions, setPageSwitcher, setSessions, type Page } from './app.ts';
import { initChats, loadModelChoices } from './chats.ts';
import { initClients } from './clients.ts';
import { appendGatewayLines, initGatewayLog, loadGatewayLog } from './gwlog.ts';
import { initLibrary } from './library.ts';
import { initPersonas } from './personas.ts';
import { initLogin, isLoginOpen, openLogin, signedIn, signOut, switchAccount } from './login.ts';
import { initSessions, onDelta, onLog } from './sessions.ts';
import { initSettings, setAccountActions } from './settings.ts';
import { closeHelp, initHelp, isHelpOpen, openHelp } from './help.ts';
import type { GatewayLine, LogEntry, Overview, Session } from './types.ts';
import { $, confirmDialog, h, load, save, toast } from './util.ts';
import { initCaret } from './caret.ts';
import { cut, initMotion, lensArrive, moveLens, setMark, settleIn } from './motion.ts';
import { initGlassLight, liquid } from './glass.ts';
import { auroraPage, initAurora } from './aurora.ts';
import { initTheme, syncThemePref } from './theme.ts';
import { initThemeMorph } from './theme-morph.ts';
import { initIntro, isIntroOpen } from './intro.ts';
import { checkWhatsNew } from './whatsnew.ts';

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
  setMark(s.state, s.botName || 'QQ Bot');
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
  text.textContent = s.needsCredentials && s.state === 'stopped' ? '待配置 QQ 凭证' : label;
  if (s.state === 'online') detail.textContent = `网关 ${s.version}`;
  else if (s.state === 'error' && s.lastError) (detail.textContent = s.lastError), detail.classList.add('error');
  else if (s.state === 'stopped' && s.startError) (detail.textContent = s.startError), detail.classList.add('error');
  detail.title = detail.textContent;
  const running = s.state !== 'stopped';
  const busy = s.state === 'busy';
  $<HTMLButtonElement>('btnStart').disabled = running || busy || !!s.needsCredentials;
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
  const intro = isIntroOpen();
  $('app').dataset.page = p; // the light behind the glass moves with the page
  if (!intro) auroraPage(p);
  save('page', p);
  // Clicking the page already shown only refreshes it; anything else is a cut.
  if (from !== p) {
    cut($('pages'), from ? $(`page-${from}`) : null, $(`page-${p}`), from ? PAGES.indexOf(p) - PAGES.indexOf(from) : 1, !intro);
    for (const b of $('nav').querySelectorAll<HTMLButtonElement>('button')) {
      b.classList.toggle('active', b.dataset.page === p);
      if (b.dataset.page === p) moveLens($('nav'), b, !from || intro);
    }
  }
  if (p === 'sessions') void refreshSessions();
  if (p === 'chats') void refreshChats();
  if (p === 'clients' || p === 'settings') void refreshOverview();
  emit('page');
}

// The window coming out of the intro (intro.ts): the page opens as on a first start, the bar comes
// down from above with its lens bursting onto the tab, the log and the status bar rise from below.
function arrive(): void {
  const p = shown ?? 'sessions';
  auroraPage(p);
  cut($('pages'), null, $(`page-${p}`), 1, true);
  settleIn(document.querySelector('.top'), -26, 60);
  lensArrive($('nav'), 380);
  settleIn($('gwlog'), 22, 200);
  settleIn($('statusbar'), 14, 280);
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
  // Printed along the edge like the markings on a film strip: a figure, then what it counts.
  const parts: [string, string][] = inHost
    ? [
        [`${alive}/${settings?.maxResident ?? '—'}`, busy ? '常驻进程，有进程在运行' : '常驻进程'],
        [String(settings?.idleMinutes ?? '—'), '分钟空闲后回收'],
        [String(online), 'MCP 客户端在线'],
        app.host ? [app.host.version, '网关版本'] : ['', '正在连接网关…'],
      ]
    : [['', '这个页面要在 QQBot.exe 里打开']];
  $('statusbar').replaceChildren(...parts.map(([figure, label]) => h('span', { class: busy && label.includes('运行') ? 'live' : '' }, figure ? h('b', null, figure) : null, label)));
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
  initTheme(); // first: the CSS and the aurora both read the theme
  initMotion();
  initCaret();
  initGlassLight();
  initAurora(document.querySelector<HTMLElement>('.aurora')!);
  initThemeMorph();
  liquid(document.querySelector<HTMLElement>('.top')!, { bevel: 26, scale: 58 });
  liquid($('toast'), { bevel: 18, scale: 40 });
  setMark('busy', 'QQ Bot');
  setPageSwitcher(showPage);
  initSessions($('page-sessions'));
  initChats($('page-chats'));
  initClients($('page-clients'));
  initSettings($('page-settings'));
  initLibrary($('page-library'));
  initPersonas($('page-personas'));
  initLogin();
  initHelp($('help-screen'));
  initGatewayLog();

  $('btnHelp').onclick = () => void openHelp($('btnHelp').getBoundingClientRect());
  $('btnStart').onclick = () => runBot('start');
  $('btnRestart').onclick = () => runBot('restart');
  $('btnStop').onclick = () => runBot('stop');
  for (const b of $('nav').querySelectorAll<HTMLButtonElement>('button')) b.onclick = () => showPage(b.dataset.page as Page);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'F1') {
      e.preventDefault();
      if (isHelpOpen()) void closeHelp();
      else void openHelp($('btnHelp').getBoundingClientRect());
      return;
    }
    if (e.key === 'Escape' && isHelpOpen() && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      void closeHelp();
      return;
    }
    if (!isHelpOpen() && e.ctrlKey && !e.shiftKey && !e.altKey && /^[1-6]$/.test(e.key)) {
      e.preventDefault();
      showPage(PAGES[Number(e.key) - 1]);
    }
  });
  // no browser behaviour in an app window
  document.addEventListener('contextmenu', (e) => {
    if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
  });
  // the lens follows the tab when the bar re-flows (narrow windows put the tabs on their own row)
  new ResizeObserver(() => {
    const active = $('nav').querySelector<HTMLButtonElement>('button.active');
    if (active) moveLens($('nav'), active, true);
  }).observe($('nav'));
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  on('host', () => syncThemePref(app.host?.theme));
  on('host', renderHeader);
  on('host', renderStatus);
  for (const t of ['sessions', 'overview', 'chats'] as const) {
    on(t, renderBadges);
    on(t, renderStatus);
  }
  onHost((s) => {
    const first = !app.host;
    app.host = s;
    emit('host');
    document.documentElement.dataset.signedIn = s.signedIn ? '1' : '';
    // the update notes wait for the app itself, past the intro and the login screen
    if (!isLoginOpen()) checkWhatsNew(s, isIntroOpen());
    if (first && s.needsCredentials && app.page !== 'settings') showPage('settings');
  });
  onEvent(onLiveEvent);

  const saved = load('page') as Page | null;
  if (inHost) ready(); // First: the host numbers this page from here on.
  // the way in: the intro on a first run, then the login screen until an account is signed in
  const enter = () => {
    if (signedIn()) return arrive();
    openLogin('start', () => {
      arrive();
      if (app.host) checkWhatsNew(app.host, false);
    });
  };
  initIntro(enter);
  if (!isIntroOpen() && !signedIn()) enter();
  // the desktop tests skip the way in altogether
  const w = window as unknown as { qqbotSkipIntro: () => void; qqbotSkipLogin: () => void };
  const skipIntro = w.qqbotSkipIntro;
  w.qqbotSkipIntro = () => {
    skipIntro();
    w.qqbotSkipLogin();
  };
  $('botName').onclick = () => switchAccount(arrive);
  $('botName').title = '切换账号';
  setAccountActions({ switchAccount: () => switchAccount(arrive), signOut: () => signOut(arrive) });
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
