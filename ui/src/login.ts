// The login screen: the way into the app. Until an account is signed in (on this screen, or by itself
// at start-up when 自动登录 is on), the window shows only this. It lists the QQ bot accounts this
// computer has signed in with, each with its own AppID, AppSecret and 主人 OpenID (kept encrypted by
// the host, accounts.c), signs in with one of them or a new one, and remembers the AppSecret and the
// choice of automatic sign-in. Signing in puts that account to work: the host saves it as the
// credentials in use and restarts the bot. The app comes back here through 切换账号 and 退出登录.
//
// It is one card in the update card's glass (whatsnew.ts) with the three themes inside it as three
// territories (marble.ts, erode): at first they keep to themselves behind clean borders. Choosing the
// AppID field sets the borders burning and the themes eat into each other; choosing the AppSecret
// does it again, deeper, until each is pitted with the others. Nothing sways or springs back: the
// erosion only ever advances. Signing in finishes it: the borders flare up, a burn spreads off the
// card over the whole window with the three wholly fused behind it, and a hole burns open through
// it onto the app. No clip-paths and no opacity on the glass (WebView2 156): the corrosion fades in its shader.

import { app, emit } from './app.ts';
import { api, inHost, transferCredentials } from './bridge.ts';
import { decode } from './glitch.ts';
import { marble, marbleLook, type Marble, type MarbleLook } from './marble.ts';
import { EASE_OUT, reduced } from './motion.ts';
import type { Overview } from './types.ts';
import { confirmDialog, h } from './util.ts';

interface Account {
  id: string;
  appId: string;
  ownerOpenid: string;
  botName: string;
  addedAt: string;
  usedAt: string;
  remembered: boolean;
  active: boolean;
}
interface Accounts {
  accounts: Account[];
  autoLogin: boolean;
  lastId: string;
  needsCredentials: boolean;
  signedIn?: boolean;
  ok?: boolean;
  error?: string;
  connectError?: string;
  rejected?: boolean;
  needSecret?: boolean;
}

// How far the themes have eaten into each other: kept apart, once the AppID has been chosen, once the
// AppSecret has; and how wild it runs as a sign-in breaks it loose.
const LEVELS = [0, 0.9, 1.75];
const WILD = 2.1;
const EDGES = 5;

const inId = h('input', { id: 'login-app-id', type: 'text', placeholder: 'QQ 开放平台的 AppID', maxlength: 256, spellcheck: 'false', autocomplete: 'off' });
const inSecret = h('input', { id: 'login-secret', type: 'password', placeholder: 'QQ 开放平台的 AppSecret', maxlength: 512, spellcheck: 'false', autocomplete: 'new-password' });
const inOwner = h('input', { id: 'login-owner', type: 'text', placeholder: '可选（非 QQ 号）：留空登录，首次私聊默认放行并弹窗确认', maxlength: 256, spellcheck: 'false', autocomplete: 'off' });
const cbRemember = h('input', { type: 'checkbox', checked: true });
const cbAuto = h('input', { type: 'checkbox' });
const btnLogin = h('button', { class: 'primary', type: 'submit' }, '登录');
const btnImport = h('button', { type: 'button', title: '用设置里导出的加密凭证备份登录', onclick: () => openImport() }, '导入凭证');
const btnGuest = h(
  'button',
  { id: 'btnGuestLogin', type: 'button', title: '无需配置 QQ 凭证，先进入界面预览各项功能', onclick: () => enterAsGuest() },
  '游客登录',
);

// 导入凭证: an encrypted backup (导出凭证 in 设置) signs in as a typed-in account would
const importPassword = h('input', { type: 'password', id: 'login-import-password', maxlength: 128, required: true, autocomplete: 'off' });
const importStatus = h('p', { class: 'msg', role: 'status' });
const importCancel = h('button', { type: 'button', onclick: () => importDialog.close() }, '取消');
const importSubmit = h('button', { class: 'primary', type: 'submit' }, '选择备份文件');
const importDialog = h(
  'dialog',
  {
    class: 'credential-transfer',
    'aria-labelledby': 'login-import-title',
    oncancel: (e: Event) => {
      if (busy) e.preventDefault();
    },
    onclose: () => {
      importPassword.value = '';
    },
  },
  h(
    'form',
    { autocomplete: 'off', onsubmit: (e: SubmitEvent) => (e.preventDefault(), void submitImport()) },
    h('h2', { id: 'login-import-title' }, '导入凭证登录'),
    h('p', { class: 'note' }, '输入导出备份时设置的密码，再选择备份文件（.qqbot-credentials）。导入的账号会先经 QQ 验证，然后保存到账号列表并登录。'),
    h('label', null, '备份密码', importPassword),
    importStatus,
    h('div', { class: 'dialog-buttons' }, importCancel, importSubmit),
  ),
);
const msg = h('p', { class: 'login-msg', role: 'status' });
const title = h('div', { class: 'login-title' }, '登录 QQ 机器人');
const sub = h('div', { class: 'login-sub' }, '正在读取账号…');
const count = h('span', { class: 'login-count' });
const listEl = h('div', { class: 'login-list' });
const btnBack = h('button', { class: 'small', type: 'button', onclick: () => leave() }, '返回');
const btnCancel = h('button', { class: 'small', type: 'button', onclick: () => void cancelAuto() }, '取消自动登录');
const corner = h('div', { class: 'login-corner' });

const canvas = h('canvas', { 'aria-hidden': 'true' });
const flash = h('div', { class: 'login-flash', 'aria-hidden': 'true' });
const hero = h(
  'header',
  { class: 'login-hero' },
  h('div', { class: 'whatsnew-chip' }, h('span', { class: 'whatsnew-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), 'QQ Bot'),
  title,
  sub,
  corner,
);
const form = h(
  'form',
  { class: 'login-panel login-form', autocomplete: 'off', onsubmit: (e: SubmitEvent) => (e.preventDefault(), void login()) },
  h('h3', null, '账号登录'),
  h('div', { class: 'login-field' }, h('label', { for: inId.id }, 'AppID'), inId),
  h('div', { class: 'login-field' }, h('label', { for: inSecret.id }, 'AppSecret'), inSecret),
  h('div', { class: 'login-field' }, h('label', { for: inOwner.id }, '主人 OpenID'), inOwner),
  h('div', { class: 'login-checks' }, h('label', { class: 'check' }, cbRemember, '记住密码'), h('label', { class: 'check' }, cbAuto, '自动登录')),
  msg,
  h('div', { class: 'login-buttons' }, btnGuest, h('span', { class: 'spacer' }), btnImport, btnLogin),
);
const saved = h(
  'section',
  { class: 'login-panel login-saved' },
  h('h3', null, '已保存的账号', count),
  listEl,
  h('p', { class: 'login-note' }, '每个账号的 AppID、AppSecret 和主人 OpenID 分开加密保存在这台电脑上，只有当前 Windows 用户能读取。'),
  h('p', { class: 'login-backends', id: 'login-backends' }, '正在静默检测本机 AI 后端…'),
);
const card = h('div', { class: 'whatsnew-card login-card' }, canvas, h('div', { class: 'whatsnew-glare', 'aria-hidden': 'true' }), flash, hero, h('div', { class: 'login-body' }, saved, form));
const edges = Array.from({ length: EDGES }, (_, i) => h('div', { class: 'whatsnew-edge', 'aria-hidden': 'true', style: `--i:${(i + 1) / EDGES}` }));
const tilt = h('div', { class: 'whatsnew-tilt login-tilt' }, ...edges.reverse(), card);
const stage = h('div', { class: 'login-stage' }, tilt);
const root = h('div', { class: 'login', id: 'login', role: 'dialog', 'aria-modal': 'true', 'aria-label': '登录 QQ 机器人' }, h('div', { class: 'login-scrim' }), stage);

let accounts: Account[] = [];
let selected: Account | null = null;
let busy = false;
let opened = false;
let guest = false;
let mode: 'start' | 'switch' = 'start';
let onEnter: (() => void) | null = null;
let autoTimer = 0;

const look: MarbleLook = { ...marbleLook(), mode: 'erode' };
let field: Marble | null = null;
let level = 0;
// the erosion advancing from one level to the next: where from, where to, since when, for how long
let advance: { from: number; to: number; t0: number; ms: number } | null = null;
let raf = 0;
let last = 0;
let melt: Melt | null = null;
const loginAnims: Animation[] = [];

function clearLoginAnims(): void {
  for (const a of loginAnims.splice(0)) a.cancel();
  for (const el of [root, stage, card, hero, form, saved]) {
    for (const a of el.getAnimations()) a.cancel();
    el.style.filter = '';
    el.style.transform = '';
  }
}

export function isLoginOpen(): boolean {
  return opened;
}

export function isGuestMode(): boolean {
  return guest && !signedIn();
}

export function exitGuestMode(): void {
  if (!guest) return;
  guest = false;
  emit('guest');
}

// Signed in, as the host last said (its page tag at load, then every host state).
export function signedIn(): boolean {
  return app.host ? !!app.host.signedIn : document.documentElement.dataset.signedIn === '1';
}

// ---- the erosion ----

const easeIn = (u: number) => u * u * u; // the runaway: slow to start, then nothing holds it
const easeOutCubic = (u: number) => 1 - (1 - u) ** 3;

function frame(now: number): void {
  raf = 0;
  const dt = Math.min(0.05, (now - (last || now)) / 1000);
  last = now;
  const still = reduced.matches;
  look.t += still ? 0 : dt;
  if (advance) {
    const u = still ? 1 : Math.min(1, (now - advance.t0) / advance.ms);
    look.erode = advance.from + (advance.to - advance.from) * (advance.to > LEVELS[2] ? easeIn(u) : easeOutCubic(u));
    if (u >= 1) advance = null;
  }
  // the eaten borders flare as the erosion advances, and smoulder on while QQ checks the account
  const smoulder = busy ? 0.55 : 0;
  look.burn += (smoulder - look.burn) * (1 - Math.exp(-(look.burn > smoulder ? 1.6 : 6) * dt));
  if (opened) field?.draw(look);
  if (melt) meltFrame(melt, now, dt);
  if (!still && (opened || melt) && !document.hidden) raf = requestAnimationFrame(frame);
}

function wake(): void {
  if (!raf && (opened || melt) && !document.hidden) {
    last = 0;
    raf = requestAnimationFrame(frame);
  }
}

// The erosion advances to `to` (never back), its borders flaring as it goes.
function erodeTo(to: number, ms: number, flare: number): void {
  advance = { from: look.erode, to: Math.max(to, look.erode), t0: performance.now(), ms };
  look.burn = Math.max(look.burn, flare);
  wake();
}

// Choosing a field: once for the AppID and once for the AppSecret, the erosion takes one marked step
// deeper (the borders flare up and burn their way in) and stays there.
function choose(el: HTMLInputElement): void {
  if (busy || melt) return;
  const step = el === inSecret ? 2 : el === inId ? 1 : 0;
  if (step <= level) return;
  level = step;
  erodeTo(LEVELS[step], step === 2 ? 1300 : 1100, step === 2 ? 1.6 : 1.25);
  if (!reduced.matches) glow(el, step === 2 ? 0.7 : 0.5, step === 2 ? 1300 : 1100);
}

// A glow of embers behind a field (chosen, or turned away by QQ)
function glow(el: HTMLElement, strength: number, ms: number): void {
  const c = card.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (!c.width) return;
  flash.style.setProperty('--fx', `${r.left + r.width / 2 - c.left}px`);
  flash.style.setProperty('--fy', `${r.top + r.height / 2 - c.top}px`);
  flash.animate([{ opacity: 0 }, { opacity: strength, offset: 0.2 }, { opacity: 0 }], { duration: ms, easing: 'cubic-bezier(.3,.6,.3,1)' });
}

// ---- the corrosion that carries the window from the login screen into the app ----

interface Melt {
  look: MarbleLook;
  field: Marble;
  canvas: HTMLCanvasElement;
  t0: number;
  swapped: boolean;
  swap: () => void;
}

const RUNAWAY = 420; // the card's borders flaring up before the burn spills over the window
const SPREAD = 760; // the burn spreading over the window
const HOLD = 120; // the window wholly fused, the app swapped in beneath
const EAT = 950; // the hole burning open onto the app

function startMelt(swap: () => void): void {
  const mc = h('canvas', { class: 'login-melt', 'aria-hidden': 'true' });
  document.body.append(mc);
  const f = reduced.matches ? null : marble(mc, document.documentElement, { clear: true, scale: 0.6 });
  if (!f) {
    mc.remove();
    swap();
    return;
  }
  const L: MarbleLook = { ...marbleLook(look.t), mode: 'dissolve', erode: WILD };
  // from the card's middle, out to the window's farthest corner
  const r = card.getBoundingClientRect();
  const cx = r.width ? (r.left + r.width / 2) / innerWidth : 0.5;
  const cy = r.width ? 1 - (r.top + r.height / 2) / innerHeight : 0.5;
  L.at = [cx, cy];
  const aspect = innerWidth / innerHeight;
  L.far = Math.max(...[0, 1].flatMap((x) => [0, 1].map((y) => Math.hypot((x - cx) * aspect, y - cy))));
  melt = { look: L, field: f, canvas: mc, t0: performance.now(), swapped: false, swap };
  wake();
}

function meltFrame(m: Melt, now: number, dt: number): void {
  const ms = now - m.t0;
  const L = m.look;
  // the fused paint flows quickest while it has the window to itself
  L.t += dt * (ms > SPREAD * 0.6 && ms < SPREAD + HOLD + EAT * 0.3 ? 2.2 : 1.2);
  const c = Math.min(1, ms / SPREAD);
  L.cover = c < 1 ? 1 - (1 - c) ** 2.2 : 1;
  // under a wholly corroded window, the login screen gives way to the app
  if (!m.swapped && ms >= SPREAD) {
    m.swapped = true;
    m.swap();
  }
  // the hole: slow to catch, then it runs
  const u = Math.max(0, Math.min(1, (ms - SPREAD - HOLD) / EAT));
  L.reveal = u < 1 ? u ** 1.4 : 1;
  m.field.draw(L);
  if (u >= 1) endMelt(m);
}

function endMelt(m: Melt): void {
  if (!m.swapped) {
    m.swapped = true;
    m.swap();
  }
  m.field.stop();
  m.canvas.remove();
  if (melt === m) melt = null;
}

// Signed in: the card's borders flare up as its words blur away, the burn spills over the window with
// the themes wholly fused behind it, and a hole burns open through it onto the app.
function enterApp(): void {
  const go = onEnter;
  onEnter = null;
  const swap = () => {
    close();
    go?.();
  };
  if (reduced.matches) return swap();
  erodeTo(WILD, RUNAWAY, 2.2);
  for (const el of [hero, form, saved])
    loginAnims.push(el.animate([{ filter: 'blur(0)' }, { filter: 'blur(12px)' }], { duration: RUNAWAY, easing: 'cubic-bezier(.5,0,.75,0)', fill: 'forwards' }));
  setTimeout(() => startMelt(swap), RUNAWAY);
}

// ---- opening and closing ----

// The login screen, over the window: at start-up (`then` brings the app in once signed in), or from
// the app to change accounts.
export function openLogin(how: 'start' | 'switch', then: (() => void) | null = null, cover = false): void {
  if (opened) return;
  if (melt) endMelt(melt);
  opened = true;
  mode = how;
  onEnter = then;
  level = 0;
  advance = null;
  look.erode = LEVELS[0];
  look.burn = 0;
  busy = false;
  setBusy(false);
  say('');
  inSecret.value = '';
  btnGuest.hidden = how === 'switch' && signedIn();
  corner.replaceChildren(...(how === 'switch' ? [btnBack] : []));
  setTitle(how === 'switch' ? '切换账号' : '登录 QQ 机器人');
  coverApp(cover);
  document.body.append(root);
  // Cancel after re-attaching so detached fill:forwards animations from the previous sign-in are cleared too.
  clearLoginAnims();
  if (!field) field = marble(canvas, card);
  wake();
  arrive();
  void refresh(how === 'start');
}

// The card comes up out of a blur and settles, without a bounce; the three themes, still apart,
// burn their borders in.
function arrive(): void {
  if (reduced.matches) return;
  look.burn = 0.9;
  loginAnims.push(stage.animate([{ filter: 'blur(18px)', transform: 'translateY(18px)' }, { filter: 'blur(0)', transform: 'none' }], { duration: 700, easing: EASE_OUT }));
  for (const [el, delay] of [
    [hero, 200],
    [saved, 300],
    [form, 380],
  ] as const)
    loginAnims.push(el.animate([{ filter: 'blur(8px)', transform: 'translateY(10px)' }, { filter: 'blur(0)', transform: 'none' }], { duration: 560, delay, easing: EASE_OUT, fill: 'backwards' }));
  decode(title, 720, 300);
}

const COVER_MS = 320; // the app's content sinking away under the login screen
let coverTimer = 0;
let revealTimer = 0;
let dismissing = false;

// The app's content bows out while the login card comes up over it (切换账号 / 退出登录). At
// start-up there is nothing to bow out, so the screen simply covers the window.
function coverApp(animate: boolean): void {
  const shell = document.getElementById('app');
  if (!shell) return;
  if (!animate || reduced.matches) {
    shell.classList.add('login-open');
    return;
  }
  shell.classList.add('login-covering');
  clearTimeout(coverTimer);
  coverTimer = window.setTimeout(() => {
    coverTimer = 0;
    shell.classList.remove('login-covering');
    shell.classList.add('login-open');
  }, COVER_MS);
}

// The app's content settles back in once the login screen has gone.
function revealApp(): void {
  const shell = document.getElementById('app');
  if (!shell || reduced.matches) return;
  clearTimeout(revealTimer);
  shell.classList.add('login-returning');
  revealTimer = window.setTimeout(() => {
    revealTimer = 0;
    shell.classList.remove('login-returning');
  }, 520);
}

function close(): void {
  clearTimeout(autoTimer);
  clearTimeout(coverTimer);
  clearTimeout(revealTimer);
  coverTimer = 0;
  revealTimer = 0;
  dismissing = false;
  const shell = document.getElementById('app');
  shell?.classList.remove('login-covering', 'login-returning');
  clearLoginAnims();
  opened = false;
  root.remove();
  shell?.classList.remove('login-open');
}

// Back to the app without changing anything (opened from the app).
function leave(): void {
  if (!opened || dismissing || busy || melt || mode !== 'switch') return;
  dismiss();
}

// The card sinks away and the app's own content comes back up out of a blur.
function dismiss(): void {
  if (reduced.matches) {
    close();
    revealApp();
    return;
  }
  dismissing = true;
  const out = root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: 'cubic-bezier(.55,0,.8,.2)', fill: 'forwards' });
  stage.animate(
    [
      { transform: 'none', filter: 'blur(0)' },
      { transform: 'translateY(16px) scale(.985)', filter: 'blur(10px)' },
    ],
    { duration: 280, easing: 'cubic-bezier(.55,0,.8,.2)', fill: 'forwards' },
  );
  out.onfinish = () => {
    close();
    revealApp();
  };
}

// ---- the accounts ----

function shortId(s: string): string {
  return s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

const nameOf = (a: Account) => a.botName || `AppID ${a.appId}`;

function render(d: Accounts): void {
  accounts = d.accounts ?? [];
  cbAuto.checked = !!d.autoLogin;
  count.textContent = accounts.length ? String(accounts.length) : '';
  listEl.replaceChildren(
    ...(accounts.length
      ? accounts.map((a) =>
          h(
            'div',
            {
              class: `login-row${a.active ? ' active' : ''}${selected?.id === a.id ? ' selected' : ''}`,
              role: 'button',
              tabindex: '0',
              title: '选中这个账号',
              onclick: (e: MouseEvent) => {
                if (!(e.target as HTMLElement).closest('button')) pick(a);
              },
              onkeydown: (e: KeyboardEvent) => {
                if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) (e.preventDefault(), pick(a));
              },
            },
            h('span', { class: 'login-avatar', 'aria-hidden': 'true' }, Array.from(a.botName || 'Q')[0]),
            h(
              'div',
              { class: 'login-who' },
              h('b', null, a.botName || '未命名的机器人'),
              h('span', null, `AppID ${a.appId}`),
              h('span', null, [a.ownerOpenid ? `主人 ${shortId(a.ownerOpenid)}` : '未设置主人', a.remembered ? '已记住密码' : '未记住密码'].join(' · ')),
            ),
            h(
              'div',
              { class: 'login-actions' },
              a.active && signedIn() ? h('span', { class: 'login-badge' }, '使用中') : null,
              h('button', { type: 'button', class: 'small primary', disabled: busy, onclick: () => void quick(a) }, a.remembered ? '登录' : '填写密码'),
              a.active && signedIn() ? null : h('button', { type: 'button', class: 'small danger', disabled: busy, title: '从这台电脑上删除这个账号', onclick: () => void remove(a) }, '删除'),
            ),
          ),
        )
      : [h('p', { class: 'login-empty' }, '还没有登录过的账号。在右边填写 QQ 开放平台的 AppID 和 AppSecret 登录，之后就能在这里一键登录。')]),
  );
}

// An account chosen in the list fills the form (its AppSecret stays in the host).
function pick(a: Account): void {
  if (busy || melt) return;
  selected = a;
  inId.value = a.appId;
  inOwner.value = a.ownerOpenid;
  inSecret.value = '';
  cbRemember.checked = a.remembered;
  secretHint();
  for (const row of listEl.querySelectorAll('.login-row')) row.classList.toggle('selected', row === listEl.children[accounts.indexOf(a)]);
  say(a.remembered ? `已选中「${nameOf(a)}」，可以直接登录。` : `已选中「${nameOf(a)}」，请输入 AppSecret。`);
}

function secretHint(): void {
  const known = accounts.find((a) => a.appId === inId.value.trim());
  inSecret.placeholder = known?.remembered ? '已记住，留空直接登录' : 'QQ 开放平台的 AppSecret';
  cbAuto.disabled = busy || !cbRemember.checked;
  if (!cbRemember.checked) cbAuto.checked = false;
}

// The title, stopping any decode still running on it (that would write its old text back).
function setTitle(text: string): void {
  delete title.dataset.decoding;
  title.textContent = text;
  title.dataset.text = text;
}

function say(text: string, tone: '' | 'ok' | 'error' = ''): void {
  msg.textContent = text;
  msg.className = `login-msg${tone ? ` ${tone}` : ''}`;
}

function setBusy(on: boolean): void {
  busy = on;
  for (const el of [inId, inSecret, inOwner, cbRemember, btnLogin, btnImport, btnGuest, btnBack]) el.disabled = on;
  for (const b of listEl.querySelectorAll('button')) b.disabled = on;
  btnLogin.textContent = on ? '正在登录…' : '登录';
  secretHint();
  wake();
}

async function refreshBackendsHint(): Promise<void> {
  const el = saved.querySelector<HTMLElement>('#login-backends');
  if (!el || !inHost) return;
  const r = await api<Overview>('/api/overview');
  const b = r.status === 200 ? r.body?.backends : undefined;
  if (!b) return;
  const found: string[] = [];
  if (b.claude?.available) found.push('Claude Code');
  if (b.deepseek?.available) found.push('DeepSeek (dsh)');
  if (b.agy?.available) found.push('Antigravity (agy)');
  el.className = `login-backends${found.length ? ' ok' : ''}`;
  el.textContent = found.length
    ? `本机已就绪：${found.join(' · ')}（默认 ${b.defaultModelLabel}）`
    : '未检测到本地 claude / dsh / agy（仍可登录并通过 MCP 客户端接入）';
}

async function refresh(start: boolean): Promise<void> {
  if (!inHost) return say('这个页面要在 QQBot.exe 里打开。', 'error');
  void refreshBackendsHint();
  sub.textContent = '正在读取账号…';
  const r = await api<Accounts>('/api/accounts');
  if (!opened || !r.body || r.status !== 200) return;
  render(r.body);
  const lastOne = accounts.find((a) => a.id === r.body.lastId) ?? accounts.find((a) => a.active) ?? null;
  if (lastOne) pick(lastOne);
  else say('');
  // signed in by itself at start-up: show it, with a moment to stop it
  if (start && r.body.signedIn) {
    const a = accounts.find((x) => x.active);
    setTitle('正在自动登录');
    sub.textContent = a ? `${nameOf(a)} · AppID ${a.appId}` : '上次登录的账号';
    corner.replaceChildren(btnCancel);
    say('已开启自动登录。', 'ok');
    autoTimer = window.setTimeout(() => {
      corner.replaceChildren();
      enterApp();
    }, 1500);
    return;
  }
  if (title.textContent !== (mode === 'switch' ? '切换账号' : '登录 QQ 机器人')) setTitle(mode === 'switch' ? '切换账号' : '登录 QQ 机器人');
  sub.textContent =
    mode === 'switch'
      ? '登录另一个账号后，机器人会用它重新连接 QQ。'
      : accounts.length
        ? '选择一个已保存的账号，或者登录新账号。'
        : '填写 QQ 开放平台的 AppID 和 AppSecret，登录后机器人就会用这个账号上线。';
}

async function cancelAuto(): Promise<void> {
  clearTimeout(autoTimer);
  corner.replaceChildren();
  const r = await api<{ ok?: boolean; error?: string }>('/api/accounts/logout', {});
  setTitle('登录 QQ 机器人');
  sub.textContent = '自动登录已取消，机器人已停止。';
  say(r.body?.ok ? '' : r.body?.error || '没能停止机器人。', r.body?.ok ? '' : 'error');
}

function signedInWith(d: Accounts): void {
  if (guest) {
    guest = false;
    emit('guest');
  }
  render(d);
  emit('credentials');
  say(d.connectError ? `已登录，但机器人没能启动：${d.connectError}` : '登录成功', d.connectError ? 'error' : 'ok');
  // the app is there already when the screen was opened from it: it arrives again all the same
  if (!onEnter) onEnter = enterAgain;
  enterApp();
}

function enterAsGuest(): void {
  if (busy || melt) return;
  clearTimeout(autoTimer);
  guest = true;
  emit('guest');
  if (!onEnter) onEnter = enterAgain;
  enterApp();
}

let enterAgain: (() => void) | null = null;

async function login(): Promise<void> {
  if (busy || melt) return;
  const appId = inId.value.trim();
  const known = accounts.find((a) => a.appId === appId);
  if (!appId) {
    say('请填写 AppID。', 'error');
    inId.focus();
    return;
  }
  if (!inSecret.value.trim() && !known?.remembered) {
    say('请填写 AppSecret。', 'error');
    inSecret.focus();
    return;
  }
  setBusy(true);
  say('正在向 QQ 验证这个账号…');
  const r = await api<Accounts>('/api/accounts/login', {
    appId,
    appSecret: inSecret.value.trim(),
    ownerOpenid: inOwner.value.trim(),
    remember: cbRemember.checked,
    autoLogin: cbRemember.checked && cbAuto.checked,
  });
  inSecret.value = ''; // never kept in the page
  setBusy(false);
  if (r.status === 200 && r.body?.ok) return signedInWith(r.body);
  say(r.body?.error || (r.status ? '登录失败。' : '没有收到回复，请重试。'), 'error');
  const back = r.body?.rejected ? inSecret : inId;
  glow(back, 0.6, 900);
  back.focus();
}

function openImport(): void {
  if (busy || melt) return;
  importStatus.textContent = '';
  importStatus.className = 'msg';
  if (!importDialog.isConnected) document.body.append(importDialog);
  importDialog.showModal();
  importPassword.focus();
}

async function submitImport(): Promise<void> {
  if (busy) return;
  const password = importPassword.value;
  if ([...password].length < 12) {
    importStatus.className = 'msg bad';
    importStatus.textContent = '备份密码至少有 12 个字符。';
    return;
  }
  setBusy(true);
  importPassword.disabled = importSubmit.disabled = importCancel.disabled = true;
  importStatus.className = 'msg';
  importStatus.textContent = '等待选择备份文件…';
  const r = await transferCredentials<Accounts & { cancelled?: boolean }>('import', password, {
    signIn: true,
    remember: cbRemember.checked,
    autoLogin: cbRemember.checked && cbAuto.checked,
  });
  importPassword.disabled = importSubmit.disabled = importCancel.disabled = false;
  setBusy(false);
  if (r.body?.cancelled) {
    importStatus.textContent = '';
    return;
  }
  if (r.status === 200 && r.body?.ok) {
    importDialog.close();
    return signedInWith(r.body);
  }
  importStatus.className = 'msg bad';
  importStatus.textContent = r.body?.error || '导入失败，请重试。';
}

// One click on a remembered account signs in with it; otherwise it asks for the AppSecret.
async function quick(a: Account): Promise<void> {
  if (busy || melt) return;
  pick(a);
  if (!a.remembered) {
    inSecret.focus();
    return;
  }
  setBusy(true);
  say(`正在登录「${nameOf(a)}」…`);
  const r = await api<Accounts>('/api/accounts/switch', { id: a.id, autoLogin: cbAuto.checked });
  setBusy(false);
  if (r.status === 200 && r.body?.ok) return signedInWith(r.body);
  say(r.body?.error || '登录失败。', 'error');
  if (r.body?.needSecret) inSecret.focus();
}

async function remove(a: Account): Promise<void> {
  if (busy) return;
  if (!(await confirmDialog(`从这台电脑上删除「${nameOf(a)}」？它保存的 AppSecret 也会一起删除。`, '删除'))) return;
  const r = await api<Accounts>('/api/accounts/remove', { id: a.id });
  if (r.status === 200 && r.body) {
    if (selected?.id === a.id) selected = null;
    render(r.body);
    say('已删除。');
  } else {
    say(r.body?.error || '删除失败。', 'error');
  }
}

// ---- from the app ----

// 切换账号: the login screen over the app; signing in brings the app back with the new account.
export function switchAccount(arriveAgain: () => void): void {
  enterAgain = arriveAgain;
  openLogin('switch', null, true);
}

// 退出登录: the bot stops and the login screen comes back.
export async function signOut(arriveAgain: () => void): Promise<boolean> {
  if (isGuestMode()) {
    guest = false;
    emit('guest');
    enterAgain = arriveAgain;
    openLogin('start', arriveAgain, true);
    return true;
  }
  if (!(await confirmDialog('退出登录后机器人会停止，常驻的 CLI 进程也会关闭。确定退出吗？', '退出登录'))) return false;
  const r = await api<{ ok?: boolean; error?: string }>('/api/accounts/logout', {});
  if (!r.body?.ok) return false;
  enterAgain = arriveAgain;
  openLogin('start', arriveAgain, true);
  return true;
}

export function initLogin(): void {
  for (const el of [inId, inSecret, inOwner]) el.addEventListener('focus', () => choose(el));
  inId.addEventListener('input', () => {
    if (selected && inId.value.trim() !== selected.appId) {
      selected = null;
      for (const row of listEl.querySelectorAll('.login-row.selected')) row.classList.remove('selected');
    }
    secretHint();
  });
  cbRemember.addEventListener('change', secretHint);
  cbAuto.addEventListener('change', () => void api('/api/accounts/prefs', { autoLogin: cbAuto.checked }));
  document.addEventListener(
    'keydown',
    (e) => {
      if (!opened) return;
      if (e.key === 'Escape' && mode === 'switch' && !document.querySelector('dialog[open]')) {
        e.preventDefault();
        leave();
      }
      // the app's shortcuts wait
      if (e.key === 'F1' || (e.ctrlKey && /^[1-9]$/.test(e.key))) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
  document.addEventListener('visibilitychange', wake);
  // the real exe tests and previews: the corrosion without a sign-in; the desktop tests go straight in
  const w = window as unknown as { qqbotLoginTide: () => void; qqbotSkipLogin: () => void };
  w.qqbotLoginTide = () => {
    if (!onEnter) onEnter = enterAgain;
    enterApp();
  };
  w.qqbotSkipLogin = () => {
    if (!opened) return;
    const go = onEnter;
    onEnter = null;
    close();
    go?.();
  };
}
