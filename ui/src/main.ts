// The QQ Bot window: header with the bot's state and start / restart / stop, the pages, the gateway
// log and the status bar. Runs inside QQBot.exe (WebView2); see bridge.ts for how it talks to the bot.
import { api, botAction, inHost, onEvent, onHost, post, ready } from './bridge.ts';
import { app, emit, on, refreshChats, refreshOverview, refreshSessions, setPageSwitcher, setSessions, type Page } from './app.ts';
import { initChats, loadModelChoices } from './chats.ts';
import { initClients } from './clients.ts';
import { appendGatewayLines, initGatewayLog, loadGatewayLog } from './gwlog.ts';
import { initLibrary } from './library.ts';
import { initMenu } from './menu.ts';
import { initPersonas } from './personas.ts';
import { exitGuestMode, initLogin, isGuestMode, isLoginOpen, openLogin, signedIn, signOut, switchAccount } from './login.ts';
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

const PAGES: Page[] = ['sessions', 'chats', 'clients', 'settings', 'menu', 'library', 'personas'];

// ---- header ----

function renderHeader(): void {
  const s = app.host;
  const dot = $('botDot');
  const text = $('botText');
  const detail = $('botDetail');
  detail.classList.remove('error');
  detail.textContent = '';
  if (!s) return;
  const guest = isGuestMode();
  $('app').dataset.state = s.state;
  setMark(s.state, guest ? '游客模式' : s.botName || 'QQ Bot');
  $('botName').title = guest ? '点击登录 QQ 机器人账号' : '切换账号';
  const states: Record<string, [string, string]> = {
    online: ['green', '已连接 QQ'],
    listening: ['amber', 'Webhook 已监听，等待 QQ 事件'],
    connecting: ['amber pulse', '正在连接 QQ'],
    error: ['red', '出错了'],
    stopped: ['', '机器人没有运行'],
    busy: ['blue pulse', s.busy === 'stop' ? '正在停止' : s.busy === 'restart' ? '正在重启' : '正在启动'],
  };
  const [cls, label] = states[s.state] ?? ['', s.state];
  dot.className = `dot ${guest && s.state === 'stopped' ? 'blue' : cls}`;
  text.textContent = guest && s.state === 'stopped' ? '游客预览（未登录）' : s.needsCredentials && s.state === 'stopped' ? '待配置 QQ 凭证' : label;
  if (s.state === 'online') detail.textContent = `网关 ${s.version}`;
  else if (guest && s.state === 'stopped') detail.textContent = '可浏览全部功能，登录后启动机器人';
  else if (s.state === 'error' && s.lastError) (detail.textContent = s.lastError), detail.classList.add('error');
  else if (s.state === 'stopped' && s.startError) (detail.textContent = s.startError), detail.classList.add('error');
  detail.title = detail.textContent;
  const running = s.state !== 'stopped';
  const busy = s.state === 'busy';
  $<HTMLButtonElement>('btnStart').disabled = running || busy || !!s.needsCredentials || guest;
  $<HTMLButtonElement>('btnRestart').disabled = !running || busy;
  $<HTMLButtonElement>('btnStop').disabled = !running || busy;
  renderOwnerBanner();
}

let dismissedMissingHint = false;
let dismissedGuestHint = false;
let ownerActionBusy = false;
let lastOwnerBannerKey = '';
let promptedOwnerId = '';
let activePromptOwnerId = '';
let ownerGuideShown = false;

function openOwnerPrompt(openid: string, preview: string): void {
  const guide = $<HTMLDialogElement>('ownerGuide');
  if (guide.open) guide.close();
  const dlg = $<HTMLDialogElement>('ownerPrompt');
  activePromptOwnerId = openid;
  $('ownerPromptId').textContent = openid;
  $('ownerPromptPreview').textContent = preview || '';
  $('ownerPromptPreviewRow').hidden = !preview;
  for (const id of ['ownerPromptCopy', 'ownerPromptReject', 'ownerPromptAccept']) $<HTMLButtonElement>(id).disabled = ownerActionBusy;
  $('ownerPromptAccept').textContent = ownerActionBusy ? '正在保存…' : '设为后续主人';
  if (!dlg.open) dlg.showModal();
}

function syncOwnerPrompt(): void {
  const dlg = $<HTMLDialogElement>('ownerPrompt');
  const guide = $<HTMLDialogElement>('ownerGuide');
  const s = app.host;
  if (!s || !s.signedIn || !s.ownerOpenidMissing) {
    ownerGuideShown = false;
    if (guide.open) guide.close();
  }
  const pending = s?.state === 'online' ? s.pendingOwner ?? null : null;
  if (!pending) {
    promptedOwnerId = '';
    activePromptOwnerId = '';
    if (dlg.open) dlg.close();
    if (s?.state === 'online' && s.signedIn && s.ownerOpenidMissing && !ownerGuideShown && !isLoginOpen() && !isIntroOpen() && !document.querySelector('dialog[open], .whatsnew')) {
      ownerGuideShown = true;
      guide.showModal();
    }
    return;
  }
  if (isLoginOpen() || isIntroOpen()) return;
  if (dlg.open && activePromptOwnerId === pending.openid) {
    openOwnerPrompt(pending.openid, pending.preview);
    return;
  }
  if (promptedOwnerId !== pending.openid) {
    promptedOwnerId = pending.openid;
    openOwnerPrompt(pending.openid, pending.preview);
  }
}

function initOwnerPrompt(): void {
  const guide = $<HTMLDialogElement>('ownerGuide');
  $('ownerGuideOk').onclick = () => guide.close();
  $('ownerGuideSettings').onclick = () => {
    guide.close();
    showPage('settings');
  };
  const dlg = $<HTMLDialogElement>('ownerPrompt');
  dlg.addEventListener('cancel', (e) => {
    if (ownerActionBusy) e.preventDefault();
  });
  $('ownerPromptCopy').onclick = () => {
    if (!activePromptOwnerId) return;
    post({ kind: 'copy', text: activePromptOwnerId });
    toast('已复制发送者 OpenID');
  };
  $('ownerPromptAccept').onclick = () => {
    if (activePromptOwnerId) void approveBlockedOwner(activePromptOwnerId, false);
  };
  $('ownerPromptReject').onclick = () => {
    if (activePromptOwnerId) void rejectPendingOwner(activePromptOwnerId);
  };
}

function renderOwnerBanner(): void {
  const banner = $('ownerBanner');
  const s = app.host;
  const guest = isGuestMode();
  if (!guest) dismissedGuestHint = false;
  if (!s || !s.ownerOpenidMissing) dismissedMissingHint = false;
  syncOwnerPrompt();
  const showGuest = guest && !dismissedGuestHint;
  const pending = !guest && s?.state === 'online' ? s.pendingOwner ?? null : null;
  const blocked = !guest && !pending && s?.state === 'online' ? s.blockedSender ?? null : null;
  const showMissing = !guest && !pending && !blocked && s?.state === 'online' && !!s.ownerOpenidMissing && !dismissedMissingHint;
  const key = showGuest
    ? 'guest'
    : pending
      ? `pending|${pending.openid}|${pending.at}|${ownerActionBusy ? 1 : 0}`
      : blocked
        ? `blocked|${blocked.openid}|${blocked.at}|${blocked.ownerMissing ? 1 : 0}|${ownerActionBusy ? 1 : 0}`
        : showMissing
          ? 'missing'
          : 'none';
  if (key === lastOwnerBannerKey) return;
  lastOwnerBannerKey = key;
  if (key === 'none') {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  banner.hidden = false;
  if (showGuest) {
    banner.className = 'owner-banner info';
    banner.replaceChildren(
      h('span', { class: 'owner-banner-dot', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'owner-banner-text' },
        h('strong', null, '当前为游客模式：可自由浏览全部功能、切换外观和配置本地 AI 后端'),
        h('span', null, '如需启动机器人或收发 QQ 消息，请登录 QQ 机器人账号。'),
      ),
      h(
        'div',
        { class: 'owner-banner-actions' },
        h('button', { type: 'button', class: 'primary small', onclick: () => switchAccount(arrive) }, '登录账号'),
        h(
          'button',
          {
            type: 'button',
            class: 'ghost small',
            onclick: () => {
              dismissedGuestHint = true;
              renderOwnerBanner();
            },
          },
          '收起',
        ),
      ),
    );
  } else if (pending) {
    const preview = pending.preview ? `（消息：${pending.preview}）` : '';
    banner.className = 'owner-banner info';
    banner.replaceChildren(
      h('span', { class: 'owner-banner-dot', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'owner-banner-text' },
        h('strong', null, `临时主人已放行一次私聊，等待确认是否设为后续主人${preview}`),
        h('span', { class: 'selectable' }, `发送者 OpenID：${pending.openid}`),
      ),
      h(
        'div',
        { class: 'owner-banner-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'primary small',
            disabled: ownerActionBusy,
            onclick: () => void approveBlockedOwner(pending.openid, false),
          },
          ownerActionBusy ? '正在保存…' : '设为后续主人',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'small',
            disabled: ownerActionBusy,
            onclick: () => openOwnerPrompt(pending.openid, pending.preview),
          },
          '打开确认',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'ghost small',
            disabled: ownerActionBusy,
            onclick: () => void rejectPendingOwner(pending.openid),
          },
          '不设为',
        ),
      ),
    );
  } else if (blocked) {
    const preview = blocked.preview ? `（消息：${blocked.preview}）` : '';
    const desc = blocked.ownerMissing
      ? `收到私聊但尚未设置主人 OpenID，已拦截${preview}`
      : `收到非主人账号的私聊，已拦截${preview}`;
    banner.className = 'owner-banner warn';
    banner.replaceChildren(
      h('span', { class: 'owner-banner-dot', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'owner-banner-text' },
        h('strong', null, desc),
        h('span', { class: 'selectable' }, `发送者 OpenID：${blocked.openid}`),
      ),
      h(
        'div',
        { class: 'owner-banner-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'primary small',
            disabled: ownerActionBusy,
            onclick: () => void approveBlockedOwner(blocked.openid, true),
          },
          ownerActionBusy ? '正在保存…' : '设为主人并放行',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'small',
            disabled: ownerActionBusy,
            onclick: () => {
              post({ kind: 'copy', text: blocked.openid });
              toast('已复制发送者 OpenID');
            },
          },
          '复制 OpenID',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'ghost small',
            disabled: ownerActionBusy,
            onclick: () => void dismissBlockedOwner(),
          },
          '忽略',
        ),
      ),
    );
  } else {
    banner.className = 'owner-banner info';
    banner.replaceChildren(
      h('span', { class: 'owner-banner-dot', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'owner-banner-text' },
        h('strong', null, '尚未设置主人 OpenID：请用主人 QQ 私聊机器人一次以自动获取并激活完整功能'),
        h('span', null, '首次私聊会作为临时主人回复一次并弹窗确认；未确认前仅限回复一次。'),
      ),
      h(
        'div',
        { class: 'owner-banner-actions' },
        h('button', { type: 'button', class: 'small', onclick: () => showPage('settings') }, '去设置'),
        h(
          'button',
          {
            type: 'button',
            class: 'ghost small',
            onclick: () => {
              dismissedMissingHint = true;
              renderOwnerBanner();
            },
          },
          '知道了',
        ),
      ),
    );
  }
}

async function approveBlockedOwner(openid: string, replay: boolean): Promise<void> {
  if (ownerActionBusy) return;
  ownerActionBusy = true;
  renderOwnerBanner();
  const r = await api<{ ok?: boolean; replayed?: boolean; error?: string }>('/api/credentials/set-owner', {
    ownerOpenid: openid,
    replay,
  });
  ownerActionBusy = false;
  const dlg = $<HTMLDialogElement>('ownerPrompt');
  if (r.status === 200 && r.body?.ok) {
    if (dlg.open) dlg.close();
    emit('credentials');
    toast(r.body.replayed ? '已设为主人，正在处理刚才发来的消息' : '已将该账号设为后续主人 OpenID');
    void refreshChats();
    void refreshSessions();
  } else {
    toast(r.body?.error || '设置主人 OpenID 失败，请重试');
  }
  renderOwnerBanner();
}

async function rejectPendingOwner(openid: string): Promise<void> {
  if (ownerActionBusy) return;
  ownerActionBusy = true;
  renderOwnerBanner();
  await api('/api/credentials/reject-owner', { ownerOpenid: openid });
  ownerActionBusy = false;
  const dlg = $<HTMLDialogElement>('ownerPrompt');
  if (dlg.open) dlg.close();
  toast('已忽略该账号；若下一次有其他账号私聊，仍会作为临时主人回复一次并弹窗确认');
  renderOwnerBanner();
}

async function dismissBlockedOwner(): Promise<void> {
  if (ownerActionBusy) return;
  ownerActionBusy = true;
  renderOwnerBanner();
  await api('/api/credentials/dismiss-blocked', {});
  ownerActionBusy = false;
  renderOwnerBanner();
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
    case 'chats':
      void refreshChats();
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
  initMenu($('page-menu'));
  initLogin();
  initOwnerPrompt();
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
    if (!isHelpOpen() && e.ctrlKey && !e.shiftKey && !e.altKey && /^[1-7]$/.test(e.key)) {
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
  on('guest', renderHeader);
  on('host', renderStatus);
  for (const t of ['sessions', 'overview', 'chats'] as const) {
    on(t, renderBadges);
    on(t, renderStatus);
  }
  onHost((s) => {
    const first = !app.host;
    app.host = s;
    document.documentElement.dataset.signedIn = s.signedIn ? '1' : '';
    if (s.signedIn) exitGuestMode();
    emit('host');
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
      syncOwnerPrompt();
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
