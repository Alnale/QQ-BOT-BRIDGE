// 设置: how long resident processes stay, how many at once, starting with Windows, the data folder.
import { api, inHost, post, transferCredentials } from './bridge.ts';
import { app, on, refreshChats, refreshOverview } from './app.ts';
import { isGuestMode } from './login.ts';
import type { BackendProbe, DetectedBackends, ModelChoice } from './types.ts';
import { confirmDialog, h } from './util.ts';
import { blurIn, EASE_OUT, reduced, SPRING_SOFT } from './motion.ts';
import { setThemePref, themePref, THEME_PREFS, type ThemePref } from './theme.ts';
import { openIntro } from './intro.ts';
import { showWhatsNew } from './whatsnew.ts';

// 外观: the four themes as tiles, each with a little picture of itself.
const THEME_TEXT: Record<ThemePref, [string, string]> = {
  system: ['跟随系统', '随 Windows 的浅色或深色'],
  light: ['浅色', '液态玻璃，紫色极光'],
  dark: ['深色', '暗色玻璃，紫色极光'],
  molten: ['熔流', '黑曜玻璃，熔融的赤红金属'],
};
const themeTiles = THEME_PREFS.map((pref) =>
  h(
    'button',
    { class: 'theme-pick', type: 'button', role: 'radio', 'data-pick': pref, onclick: (e: MouseEvent) => pickTheme(pref, e.currentTarget as HTMLElement) },
    h('span', { class: 'theme-swatch', 'data-swatch': pref, 'aria-hidden': 'true' }, h('i'), h('i')),
    h('span', { class: 'theme-name' }, THEME_TEXT[pref][0]),
    h('span', { class: 'theme-note' }, THEME_TEXT[pref][1]),
  ),
);

// The new theme bursts out of the tile's little picture (theme-morph.ts), and the picture bounces (only
// the picture: scaling the tile's words would make them re-render when it ends).
// 切换账号 and 退出登录 lead to the login screen (login.ts, wired by main.ts)
let accountActions: { switchAccount(): void; signOut(): Promise<boolean> } | null = null;
export function setAccountActions(a: typeof accountActions): void {
  accountActions = a;
}
const btnSwitchAccount = h('button', { class: 'small', type: 'button', onclick: () => accountActions?.switchAccount() }, '切换账号');
const btnSignOut = h('button', { class: 'small danger', type: 'button', onclick: () => void accountActions?.signOut() }, '退出登录');

function pickTheme(pref: ThemePref, tile?: HTMLElement): void {
  const swatch = tile?.querySelector('.theme-swatch')?.getBoundingClientRect();
  const from = swatch && { x: swatch.left + swatch.width / 2, y: swatch.top + swatch.height / 2 };
  const changes = pref !== themePref();
  // mark the pick first: the theme wave holds every text colour it finds when it starts (theme-morph.ts),
  // so the picked tile's own look must already be in place
  showThemePick(pref);
  setThemePref(pref, (p) => post({ kind: 'theme', theme: p }), from);
  const pic = tile?.querySelector<HTMLElement>('.theme-swatch');
  if (changes && pic && !reduced.matches)
    pic.animate([{ transform: 'scale(0.9)' }, { transform: 'scale(1.045)', offset: 0.45 }, { transform: 'none' }], { duration: 620, easing: SPRING_SOFT, composite: 'add' });
}

function showThemePick(now: ThemePref = themePref()): void {
  for (const tile of themeTiles) tile.setAttribute('aria-checked', String(tile.dataset.pick === now));
}

const idle = h('input', { type: 'number', min: 1, max: 1440, step: 1 });
const max = h('input', { type: 'number', min: 1, max: 32, step: 1 });
const btnSave = h('button', { class: 'primary', onclick: () => saveSettings() }, '保存');
const saveMsg = h('span', { class: 'msg' });
const autostart = h('input', { type: 'checkbox', onchange: () => post({ kind: 'autostart', on: autostart.checked }) });
const dataPath = h('div', { class: 'path' });
let edited = false; // the fields hold what someone typed and has not saved yet
const idleStep = stepper(idle, '分钟');
const maxStep = stepper(max, '个');

type BackendKey = 'claude' | 'deepseek' | 'agy';

const TIER_INFO: Record<string, { zh: string; en: string }> = {
  off: { zh: '关', en: 'Off' },
  low: { zh: '低', en: 'Low' },
  medium: { zh: '中', en: 'Medium' },
  high: { zh: '高', en: 'High' },
  xhigh: { zh: '超高', en: 'XHigh' },
  max: { zh: '最高', en: 'Max' },
};

const FALLBACK_MODELS: ModelChoice[] = [
  { id: 'gemini-4-carbon-high', prefix: 'gemini-4-carbon', family: 'Gemini', label: '4 Carbon', tiers: ['low', 'medium', 'high'], defaultTier: 'medium' },
  { id: 'gemini-4-neon-high', prefix: 'gemini-4-neon', family: 'Gemini', label: '4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'], defaultTier: 'medium' },
  { id: 'gemini-4-hydrogen-high', prefix: 'gemini-4-hydrogen', family: 'Gemini', label: '4 Hydrogen', tiers: ['low', 'medium', 'high', 'xhigh'], defaultTier: 'medium' },
  { id: 'claude-code-opus-high', prefix: 'claude-code-opus', family: 'Claude', label: '5.5 Opus', tiers: ['low', 'medium', 'high', 'xhigh', 'max'], defaultTier: 'medium' },
  { id: 'claude-code-sonnet-high', prefix: 'claude-code-sonnet', family: 'Claude', label: '5.5 Sonnet', tiers: ['low', 'medium', 'high', 'xhigh', 'max'], defaultTier: 'medium' },
  { id: 'claude-code-haiku-high', prefix: 'claude-code-haiku', family: 'Claude', label: '5.5 Haiku', tiers: ['low', 'medium', 'high', 'xhigh', 'max'], defaultTier: 'medium' },
  { id: 'deepseek-flash-high', prefix: 'deepseek-flash', family: 'DeepSeek', label: 'V4.1 Flash', tiers: ['off', 'low', 'high', 'max'], defaultTier: 'high' },
  { id: 'deepseek-v4-pro-high', prefix: 'deepseek-v4-pro', family: 'DeepSeek', label: 'V4 Pro', tiers: ['off', 'low', 'high', 'max'], defaultTier: 'high' },
];

const backendsSection = h('section', { id: 'settings-backends', class: 'settings-backends' });
const backendMsg = h('span', { class: 'msg', role: 'status' });
let backendsBusy = false;
let backendsCache: DetectedBackends | undefined;
let backendModels: ModelChoice[] = [];
let activeBackend: BackendKey | null = null;
let draftPrefix = '';
let draftTier = '';
let lastBackendsRenderKey = '';

type UpdateState = { version: string; state: string; automatic: boolean; pendingVersion?: string; error?: string };
const updateText = h('span', { class: 'msg', role: 'status' });
const updateVersion = h('span', { class: 'note' });
const updateCheck = h('button', { disabled: true, onclick: () => updateAction({ action: 'check' }) }, '检查并下载更新');
const updateNotes = h('button', { class: 'ghost', type: 'button', onclick: () => app.host && showWhatsNew(app.host.version, null) }, '本版更新内容');
const updateAutomatic = h('input', { type: 'checkbox', disabled: true, onchange: () => updateAction({ action: 'settings', automatic: updateAutomatic.checked }) });
let updatePoll = 0;
let updateRequest = 0;

interface Credentials {
  appId: string;
  ownerOpenid: string;
  hasAppSecret: boolean;
  savedLocally: boolean;
  unreadable: boolean;
}

const credAppId = h('input', { id: 'qq-app-id', type: 'text', placeholder: 'QQ 开放平台的 AppID', maxlength: 256, spellcheck: 'false', disabled: true });
const credSecret = h('input', { id: 'qq-app-secret', type: 'password', placeholder: 'QQ 开放平台的 AppSecret', maxlength: 512, spellcheck: 'false', disabled: true });
const credOwner = h('input', { id: 'qq-owner-openid', type: 'text', placeholder: '可稍后填写', maxlength: 256, spellcheck: 'false', disabled: true, 'aria-describedby': 'qq-owner-help' });
const credSource = h('span', { class: 'note' });
const credMsg = h('p', { class: 'msg', role: 'status' });
const btnCopy = h('button', { type: 'button', disabled: true, onclick: () => copyAppId() }, '复制');
const btnReveal = h('button', { type: 'button', disabled: true, 'aria-controls': credSecret.id, 'aria-pressed': 'false', onclick: () => showSecret(credSecret.type === 'password') }, '显示');
const btnVerify = h('button', { type: 'button', disabled: true, onclick: () => submitCredentials('verify') }, '验证凭证');
const btnSaveCredentials = h('button', { type: 'submit', class: 'primary', disabled: true }, '保存并连接');
const btnExport = h('button', { type: 'button', disabled: true, onclick: () => openTransfer('export') }, '导出凭证');
const btnImport = h('button', { type: 'button', disabled: true, onclick: () => openTransfer('import') }, '导入凭证');
let credentials: Credentials | undefined;
let credentialsLoading = false;
let credentialsBusy = false;
let credentialsDirty = false;
let lastHostAuthKey = '';

type Transfer = 'export' | 'import';
type CredentialReply = Credentials & { ok?: boolean; error?: string; connectError?: string; cancelled?: boolean };
let transfer: Transfer = 'export';
const transferTitle = h('h2', { id: 'credential-transfer-title' });
const transferHint = h('p', { class: 'note', id: 'credential-transfer-hint' });
const transferPassword = h('input', { type: 'password', id: 'credential-transfer-password', maxlength: 128, required: true, autocomplete: 'off' });
const transferRepeat = h('input', { type: 'password', id: 'credential-transfer-repeat', maxlength: 128, autocomplete: 'off' });
const transferRepeatField = h('label', null, '确认备份密码', transferRepeat);
const transferStatus = h('p', { class: 'msg', role: 'status' });
const transferCancel = h('button', { type: 'button', onclick: () => transferDialog.close() }, '取消');
const transferSubmit = h('button', { class: 'primary', type: 'submit' });
const transferDialog = h('dialog', {
  class: 'credential-transfer',
  'aria-labelledby': transferTitle.id,
  'aria-describedby': transferHint.id,
  oncancel: (e: Event) => { if (credentialsBusy) e.preventDefault(); },
  onclose: () => { transferPassword.value = transferRepeat.value = ''; },
},
h('form', { autocomplete: 'off', onsubmit: (e: SubmitEvent) => { e.preventDefault(); void submitTransfer(); } },
  transferTitle, transferHint,
  h('label', null, '备份密码', transferPassword),
  transferRepeatField, transferStatus,
  h('div', { class: 'dialog-buttons' }, transferCancel, transferSubmit),
));

export function initSettings(root: HTMLElement): void {
  if (inHost) document.body.append(transferDialog);
  root.append(
    h('div', { class: 'page-head' }, h('h1', null, '设置')),
    h(
      'div',
      { class: 'scroll' },
      h(
        'div',
        { class: 'settings' },
        h(
          'section',
          { class: 'settings-cred' },
          h('div', { class: 'sheet-head' }, h('h2', null, 'QQ 机器人接入'), credSource, h('span', { class: 'sheet-actions' }, btnSwitchAccount, btnSignOut)),
          h(
            'form',
            { class: 'credentials-form', autocomplete: 'off', onsubmit: (e: SubmitEvent) => { e.preventDefault(); void submitCredentials('save'); } },
            h('div', { class: 'field' }, h('label', { for: credAppId.id }, 'AppID'), credAppId, btnCopy),
            h('div', { class: 'field' }, h('label', { for: credSecret.id }, 'AppSecret'), credSecret, btnReveal),
            h('div', { class: 'field' }, h('label', { for: credOwner.id }, '主人 OpenID'), credOwner),
            h('p', { id: 'qq-owner-help', class: 'note' }, '主人 OpenID 用于私聊和管理权限。可先接入，再给机器人发一条私聊消息，到网关日志查看该账号的 OpenID。'),
            h('div', { class: 'row-buttons' }, btnSaveCredentials, btnVerify, inHost && btnExport, inHost && btnImport),
            credMsg,
          ),
        ),
        h(
          'section',
          { class: 'settings-resident' },
          h('h2', null, '常驻进程'),
          h('div', { class: 'field' }, h('label', null, '空闲多少分钟后关闭常驻进程'), idleStep.el),
          h('div', { class: 'field' }, h('label', null, '最多同时常驻几个进程'), maxStep.el),
          h('div', { class: 'row-buttons' }, btnSave, saveMsg),
          h(
            'p',
            { class: 'note foot' },
            '常驻进程不调用模型就不消耗额度，占用的是本机内存：一个 Claude 进程连同它自己的 MCP 服务大约 300–400 MB。超过上限时，先关闭最久没用的空闲进程。',
          ),
        ),
        backendsSection,
        h(
          'section',
          { class: 'settings-launch' },
          h('h2', null, '启动与数据'),
          h('label', { class: 'check' }, autostart, '登录 Windows 时自动启动 QQ Bot（托盘运行，并启动机器人）'),
          h('p', { class: 'note' }, '关闭窗口时 QQ Bot 留在托盘里继续运行。退出程序时机器人也会停止。'),
          h('div', { class: 'settings-divider', 'aria-hidden': 'true' }),
          h(
            'div',
            { class: 'row-buttons' },
            h('button', { type: 'button', onclick: () => post({ kind: 'open', what: 'data' }) }, '打开数据文件夹'),
            h('button', { type: 'button', onclick: () => post({ kind: 'open', what: 'log' }) }, '用记事本查看网关日志'),
            h('span', { class: 'spacer' }),
            h('button', { type: 'button', class: 'danger', onclick: () => exitApp() }, '退出 QQ Bot'),
          ),
          dataPath,
        ),
        h(
          'section',
          { class: 'settings-update' },
          h('div', { class: 'sheet-head' }, h('h2', null, '软件更新'), updateVersion),
          h('label', { class: 'check' }, updateAutomatic, '自动检查并下载 GitHub 正式版'),
          h('div', { class: 'row-buttons' }, updateCheck, updateNotes, updateText),
          h('p', { class: 'note foot' }, '下载完成后，会在正常退出 QQ Bot 时安装。下次打开即使用新版本。'),
        ),
        h(
          'section',
          { class: 'look' },
          h('h2', null, '外观'),
          h('div', { class: 'theme-picks', role: 'radiogroup', 'aria-label': '主题' }, ...themeTiles),
          h(
            'p',
            { class: 'note foot' },
            '主题只改变这台电脑上的窗口外观，会话上下文窗口也跟着变。',
            h('button', { class: 'ghost small intro-replay', type: 'button', onclick: () => openIntro() }, '重看开场引导'),
          ),
        ),
      ),
    ),
  );
  for (const input of [idle, max]) {
    input.addEventListener('keydown', (e) => e.key === 'Enter' && saveSettings());
    input.addEventListener('input', () => (edited = true));
  }
  on('overview', fill);
  on('page', () => {
    clearTimeout(updatePoll);
    if (app.page === 'settings' && inHost) {
      void updateAction();
      if (!backendModels.length) void loadBackendModels();
      if (app.host && !credentialsDirty && !credentialsBusy) void loadCredentials();
    } else {
      showSecret(false);
      if (activeBackend) {
        activeBackend = null;
        lastBackendsRenderKey = '';
        renderBackends();
      }
    }
  });
  on('credentials', () => {
    credentialsDirty = false;
    void loadCredentials();
  });
  on('guest', syncAccountButtons);
  on('host', () => {
    showThemePick();
    syncAccountButtons();
    autostart.checked = !!app.host?.autostart;
    dataPath.textContent = app.host?.dataDir ? `数据文件夹：${app.host.dataDir}` : '';
    const authKey = `${app.host?.signedIn ? 1 : 0}|${app.host?.needsCredentials ? 1 : 0}|${app.host?.ownerOpenidMissing ? 1 : 0}`;
    if (!credentials || (authKey !== lastHostAuthKey && !credentialsDirty && !credentialsBusy)) {
      lastHostAuthKey = authKey;
      void loadCredentials();
    } else {
      lastHostAuthKey = authKey;
    }
  });
  for (const input of [credAppId, credSecret, credOwner]) input.addEventListener('input', () => {
    credentialsDirty = true;
    credMsg.textContent = '';
    syncCredentialForm();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && app.page === 'settings' && activeBackend && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      closeBackendPicker();
    }
  });
  if (inHost) void loadBackendModels();
  syncAccountButtons();
  showThemePick();
  fill();
  renderBackends();
}

function syncAccountButtons(): void {
  const guest = isGuestMode();
  btnSwitchAccount.textContent = guest ? '登录账号' : '切换账号';
  btnSignOut.textContent = guest ? '返回登录页' : '退出登录';
  btnSignOut.className = guest ? 'small' : 'small danger';
}

const BACKEND_ROWS: Array<{ key: BackendKey; name: string; cmd: string; family: string }> = [
  { key: 'claude', name: 'Claude Code', cmd: 'claude', family: 'Claude' },
  { key: 'deepseek', name: 'DeepSeek Harness', cmd: 'dsh', family: 'DeepSeek' },
  { key: 'agy', name: 'Antigravity', cmd: 'agy', family: 'Gemini' },
];

async function loadBackendModels(): Promise<void> {
  if (!inHost) return;
  const r = await api<ModelChoice[]>('/api/models');
  if (r.status === 200 && Array.isArray(r.body) && r.body.length) {
    backendModels = r.body;
    if (activeBackend) {
      picker?.resize.disconnect();
      picker = null;
      renderBackends(undefined, true);
    }
  }
}

function catalogModels(): ModelChoice[] {
  return backendModels.length ? backendModels : FALLBACK_MODELS;
}

function modelsForBackend(key: BackendKey): ModelChoice[] {
  const fam = BACKEND_ROWS.find((r) => r.key === key)?.family;
  return catalogModels().filter((m) => m.family === fam);
}

function parseModelChoice(modelId: string): { choice?: ModelChoice; tier?: string } {
  if (!modelId) return {};
  const lower = modelId.toLowerCase();
  for (const choice of catalogModels()) {
    if (lower === choice.prefix) return { choice, tier: choice.tiers.includes('high') ? 'high' : choice.defaultTier };
    if (lower.startsWith(choice.prefix + '-')) {
      const tier = lower.slice(choice.prefix.length + 1);
      if (choice.tiers.includes(tier)) return { choice, tier };
    }
  }
  return {};
}

function formatShortModel(modelId: string, fallback = ''): string {
  const { choice, tier } = parseModelChoice(modelId);
  if (!choice) return fallback;
  const tz = tier ? TIER_INFO[tier]?.zh ?? tier : '';
  return tz ? `${choice.label} · ${tz}` : choice.label;
}

function sourceText(p: BackendProbe): string {
  if (!p.available) return '未检测到';
  if (p.source === 'config') return '配置指定';
  if (p.source === 'registry-path') return '用户 PATH 发现';
  if (p.source === 'detected') return '自动发现';
  return '已就绪';
}

function openBackendPicker(key: BackendKey): void {
  const b = backendsCache ?? app.overview?.backends;
  if (!b || !b[key]?.available || backendsBusy) return;
  const choices = modelsForBackend(key);
  if (!choices.length) return;
  const current = parseModelChoice(b.defaultModel);
  const matching = current.choice && choices.some((c) => c.prefix === current.choice!.prefix) ? current : null;
  const initialChoice = matching?.choice ?? choices[0];
  draftPrefix = initialChoice.prefix;
  draftTier = matching?.tier ?? (initialChoice.tiers.includes('high') ? 'high' : initialChoice.defaultTier);
  activeBackend = key;
  backendMsg.textContent = '';
  backendMsg.className = 'msg';
  renderBackends(b, true, 'open');
}

function closeBackendPicker(): void {
  if (backendsBusy) return;
  const from = activeBackend;
  activeBackend = null;
  backendMsg.textContent = '';
  backendMsg.className = 'msg';
  renderBackends(undefined, true, 'close', from);
}

// ---- the picker's motion ----
//   - Opening: the card you clicked unfolds into the picker. A plate grows from the card to the two
//     panes while the section's height glides to its new size; the other cards sink away and the
//     picker's rows develop in one after another.
//   - Choosing: the picker is not rebuilt. A lens of tinted glass glides to the chosen row, its
//     leading edge running ahead and the trailing edge catching up, like a drop of liquid.
//   - Closing (or saving): the panes fold back into their card, which takes the plate and, after a
//     save, rings once.

type BackendTransition = 'none' | 'open' | 'close' | 'saved';
type Box = { x: number; y: number; w: number; h: number };

type Picker = {
  backend: BackendKey;
  saved: string;
  custom: boolean;
  root: HTMLElement;
  models: Map<string, HTMLButtonElement>;
  modelGlass: HTMLElement;
  tierGrid: HTMLElement;
  tiers: Map<string, HTMLButtonElement>;
  tierGlass: HTMLElement;
  tierPrefix: string;
  note: HTMLElement;
  sub: HTMLElement;
  save: HTMLButtonElement;
  locks: HTMLButtonElement[];
  shown: { prefix: string; tier: string };
  resize: ResizeObserver;
};
let picker: Picker | null = null;
let morphing: Animation[] = [];
let sectionGrow: Animation | null = null;

const glassBoxes = new WeakMap<HTMLElement, Box>();
const glassMoves = new WeakMap<HTMLElement, Animation>();
const offsetBox = (el: HTMLElement): Box => ({ x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight });
const boxFrame = (b: Box): Keyframe => ({ transform: `translate(${b.x}px, ${b.y}px)`, width: `${b.w}px`, height: `${b.h}px` });
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

// Moves a glass lens onto a row. The edge facing the way it travels gets there first and the other
// catches up, so the lens stretches mid-flight and settles with a little give.
function glide(glass: HTMLElement, target: HTMLElement | undefined, instant: boolean): void {
  glassMoves.get(glass)?.cancel();
  if (!target) {
    glass.style.opacity = '0';
    glassBoxes.delete(glass);
    return;
  }
  const to = offsetBox(target);
  const from = glassBoxes.get(glass);
  glassBoxes.set(glass, to);
  Object.assign(glass.style, boxFrame(to), { opacity: '1' });
  if (instant || !from || reduced.matches) return;
  if (from.x === to.x && from.y === to.y && from.w === to.w && from.h === to.h) return;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lead = 0.8;
  const trail = 0.18;
  const left = lerp(from.x, to.x, dx < 0 ? lead : trail);
  const right = lerp(from.x + from.w, to.x + to.w, dx > 0 ? lead : trail);
  const top = lerp(from.y, to.y, dy < 0 ? lead : trail);
  const bottom = lerp(from.y + from.h, to.y + to.h, dy > 0 ? lead : trail);
  glassMoves.set(glass, glass.animate(
    [
      { ...boxFrame(from), easing: 'cubic-bezier(.45,0,.55,1)' },
      { ...boxFrame({ x: left, y: top, w: right - left, h: bottom - top }), offset: 0.42, easing: SPRING_SOFT },
      boxFrame(to),
    ],
    { duration: 520 },
  ));
}

// The dot of a newly chosen row lights up with a small pop.
function popDot(row: HTMLElement | undefined): void {
  const dot = row?.querySelector('.backend-pick-dot');
  if (!dot || reduced.matches) return;
  dot.animate([{ transform: 'scale(0.3)' }, { transform: 'scale(1.7)', offset: 0.45 }, { transform: 'none' }], { duration: 460, easing: SPRING_SOFT });
}

function setDeveloped(el: HTMLElement, text: string, animate: boolean): void {
  if (el.textContent === text) return;
  el.textContent = text;
  if (animate && text) blurIn(el, 6, 260);
}

function sectionBox(el: Element): Box {
  const s = backendsSection.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  return { x: r.left - s.left, y: r.top - s.top, w: r.width, h: r.height };
}

// A plain plate of glass laid over the section for the morph; it never holds text, so stretching it
// costs nothing and nothing re-renders when it ends.
function plate(from: Box, to: Box, kind: string, duration: number, fade: Keyframe[] = []): void {
  const el = h('span', { class: `backend-plate ${kind}`, 'aria-hidden': 'true' });
  backendsSection.append(el);
  const frame = (b: Box): Keyframe => ({ left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` });
  const opacity = fade.length ? fade : [{ opacity: 1 }, { opacity: 0.85, offset: 0.55 }, { opacity: 0 }];
  const move = el.animate([frame(from), frame(to)], { duration, easing: EASE_OUT, fill: 'forwards' });
  const fadeAnim = el.animate(opacity, { duration, easing: 'linear', fill: 'forwards' });
  morphing.push(move, fadeAnim);
  void move.finished.catch(() => undefined).finally(() => el.remove());
}

function rise(el: Element | null | undefined, delay: number, dy = 8, duration = 460): void {
  if (!el) return;
  morphing.push(
    el.animate(
      [
        { opacity: 0, transform: `translateY(${dy}px)`, filter: 'blur(3px)' },
        { opacity: 1, transform: 'none', filter: 'blur(0)' },
      ],
      { duration, delay, easing: EASE_OUT, fill: 'backwards' },
    ),
  );
}

type Snapshot = { height: number; cards: Array<{ key: string; box: Box }>; area: Box | null };

function snapshot(): Snapshot {
  const height = backendsSection.getBoundingClientRect().height;
  for (const a of morphing) a.cancel();
  morphing = [];
  for (const el of backendsSection.querySelectorAll('.backend-plate')) el.remove();
  const cards = [...backendsSection.querySelectorAll<HTMLElement>('.backend-row')].map((el) => ({ key: el.dataset.backend ?? '', box: sectionBox(el) }));
  const pickerEl = backendsSection.querySelector('.backend-picker');
  return { height, cards, area: pickerEl ? sectionBox(pickerEl) : null };
}

function playMorph(before: Snapshot, transition: BackendTransition, key: BackendKey | null): void {
  const height = backendsSection.getBoundingClientRect().height;
  if (Math.abs(height - before.height) > 1) {
    backendsSection.classList.add('morphing');
    const grow = backendsSection.animate([{ height: `${before.height}px` }, { height: `${height}px` }], { duration: 480, easing: EASE_OUT });
    sectionGrow = grow;
    morphing.push(grow);
    void grow.finished.catch(() => undefined).finally(() => {
      if (sectionGrow === grow) backendsSection.classList.remove('morphing');
    });
  }

  if (transition === 'open') {
    const area = backendsSection.querySelector('.backend-picker');
    const origin = before.cards.find((c) => c.key === key);
    if (origin && area) plate(origin.box, sectionBox(area), 'lift', 460);
    for (const card of before.cards) {
      if (card.key === key) continue;
      const shrunk = { x: card.box.x + card.box.w * 0.04, y: card.box.y + 6, w: card.box.w * 0.92, h: card.box.h * 0.92 };
      plate(card.box, shrunk, 'sink', 240, [{ opacity: 0.9 }, { opacity: 0 }]);
    }
    const head = backendsSection.querySelector('.backend-picker-head');
    if (head) [...head.children].forEach((el, i) => rise(el, 40 + i * 36, 6));
    const panes = [...backendsSection.querySelectorAll('.backend-picker-pane')];
    panes.forEach((pane, i) => rise(pane, 90 + i * 60, 10, 520));
    [...backendsSection.querySelectorAll('.backend-pick-item')].forEach((el, i) => rise(el, 170 + i * 34, 6, 420));
    [...backendsSection.querySelectorAll('.backend-tier-item')].forEach((el, i) => rise(el, 230 + i * 30, 6, 420));
    for (const glass of backendsSection.querySelectorAll('.backend-glass'))
      morphing.push(glass.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 320, delay: 360, easing: EASE_OUT, fill: 'backwards' }));
    [...backendsSection.querySelectorAll('.backend-picker ~ :not(.backend-plate)')].forEach((el, i) => rise(el, 300 + i * 40, 6));
    return;
  }

  // close / saved: the panes fold back into their card
  const card = key ? backendsSection.querySelector<HTMLElement>(`.backend-row[data-backend="${key}"]`) : null;
  if (before.area && card) plate(before.area, sectionBox(card), 'fold', 440, [{ opacity: 0.9 }, { opacity: 0.7, offset: 0.7 }, { opacity: 0 }]);
  [...backendsSection.querySelectorAll('.backend-row')].forEach((el, i) => {
    if (el === card) rise(el, 300, 0, 380);
    else rise(el, 60 + i * 50, 10);
  });
  [...backendsSection.querySelectorAll('.backend-list ~ :not(.backend-plate)')].forEach((el, i) => rise(el, 160 + i * 40, 6));
  if (transition === 'saved' && card) {
    card.classList.add('just-set');
    card.addEventListener('animationend', () => card.classList.remove('just-set'), { once: true });
    const pill = card.querySelector('.backend-current-pill');
    if (pill) morphing.push(pill.animate([{ opacity: 0, filter: 'blur(6px)' }, { opacity: 1, filter: 'blur(0)' }], { duration: 420, delay: 380, easing: EASE_OUT, fill: 'backwards' }));
  }
}

function buildTiers(p: Picker, chosen: ModelChoice, animate: boolean): void {
  const old = p.tiers;
  const before = new Map<string, Box>();
  for (const [tier, el] of old) before.set(tier, offsetBox(el));
  const next = new Map<string, HTMLButtonElement>();
  const fresh: HTMLButtonElement[] = [];
  for (const tier of chosen.tiers) {
    let el = old.get(tier);
    if (!el) {
      const info = TIER_INFO[tier] ?? { zh: tier, en: tier };
      el = h(
        'button',
        {
          type: 'button',
          class: 'backend-tier-item',
          role: 'radio',
          'data-tier': tier,
          onclick: () => {
            draftTier = tier;
            backendMsg.textContent = '';
            renderBackends(backendsCache, true);
          },
        },
        h('span', { class: 'backend-pick-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'backend-tier-zh' }, info.zh),
        h('span', { class: 'backend-tier-en' }, info.en),
      );
      fresh.push(el);
    }
    const mark = el.querySelector('.tier-item-default');
    if (tier === chosen.defaultTier && !mark) el.append(h('span', { class: 'tier-item-default' }, '推荐'));
    else if (tier !== chosen.defaultTier && mark) mark.remove();
    next.set(tier, el);
  }
  p.tierGrid.replaceChildren(p.tierGlass, ...next.values());
  p.tiers = next;
  p.tierPrefix = chosen.prefix;
  if (!animate || reduced.matches) return;
  for (const [tier, el] of next) {
    const was = before.get(tier);
    if (!was) continue;
    const now = offsetBox(el);
    if (was.x !== now.x || was.y !== now.y)
      el.animate([{ transform: `translate(${was.x - now.x}px, ${was.y - now.y}px)` }, { transform: 'none' }], { duration: 420, easing: SPRING_SOFT });
  }
  fresh.forEach((el, i) =>
    el.animate(
      [
        { opacity: 0, transform: 'scale(0.92)', filter: 'blur(3px)' },
        { opacity: 1, transform: 'none', filter: 'blur(0)' },
      ],
      { duration: 380, delay: i * 30, easing: EASE_OUT, fill: 'backwards' },
    ),
  );
}

// Brings the picker in line with the draft without rebuilding it.
function updatePicker(b: DetectedBackends, instant: boolean): void {
  const p = picker!;
  const choices = modelsForBackend(p.backend);
  const chosen = choices.find((c) => c.prefix === draftPrefix) ?? choices[0];
  if (chosen && chosen.prefix !== draftPrefix) draftPrefix = chosen.prefix;
  if (chosen && !chosen.tiers.includes(draftTier)) draftTier = chosen.tiers.includes('high') ? 'high' : chosen.defaultTier;
  const draftId = chosen ? `${chosen.prefix}-${draftTier}` : '';
  const isSameAsSaved = draftId === b.defaultModel && !!b.defaultModelCustom;
  const draftText = chosen ? `${chosen.family} ${chosen.label} · ${TIER_INFO[draftTier]?.zh ?? draftTier}` : '';

  if (chosen && chosen.prefix !== p.tierPrefix) buildTiers(p, chosen, !instant);
  for (const [prefix, el] of p.models) {
    const on = prefix === draftPrefix;
    el.classList.toggle('selected', on);
    el.setAttribute('aria-selected', String(on));
    el.disabled = backendsBusy;
  }
  for (const [tier, el] of p.tiers) {
    const on = tier === draftTier;
    el.classList.toggle('selected', on);
    el.setAttribute('aria-checked', String(on));
    el.disabled = backendsBusy;
  }
  glide(p.modelGlass, p.models.get(draftPrefix), instant);
  glide(p.tierGlass, p.tiers.get(draftTier), instant);
  if (!instant) {
    if (p.shown.prefix !== draftPrefix) popDot(p.models.get(draftPrefix));
    if (p.shown.tier !== draftTier || p.shown.prefix !== draftPrefix) popDot(p.tiers.get(draftTier));
  }
  p.shown = { prefix: draftPrefix, tier: draftTier };
  setDeveloped(p.note, draftText ? `已选：${draftText}` : '', !instant);
  setDeveloped(p.sub, chosen ? `${chosen.family} ${chosen.label}` : '', !instant);
  p.save.disabled = backendsBusy || !draftId || isSameAsSaved;
  p.save.textContent = backendsBusy ? '正在保存…' : isSameAsSaved ? '已是当前默认' : '设为默认模型';
  p.save.onclick = () => void saveDefaultModel(draftId);
  for (const el of p.locks) el.disabled = backendsBusy;
}

function buildPicker(b: DetectedBackends, key: BackendKey): void {
  const row = BACKEND_ROWS.find((r) => r.key === key)!;
  const choices = modelsForBackend(key);
  const savedParsed = parseModelChoice(b.defaultModel);
  const models = new Map<string, HTMLButtonElement>();
  for (const c of choices) {
    const isSaved = savedParsed.choice?.prefix === c.prefix;
    models.set(
      c.prefix,
      h(
        'button',
        {
          type: 'button',
          class: 'backend-pick-item',
          role: 'option',
          'data-prefix': c.prefix,
          onclick: () => {
            draftPrefix = c.prefix;
            if (!c.tiers.includes(draftTier)) {
              draftTier = isSaved && savedParsed.tier && c.tiers.includes(savedParsed.tier) ? savedParsed.tier : c.tiers.includes('high') ? 'high' : c.defaultTier;
            }
            backendMsg.textContent = '';
            renderBackends(backendsCache, true);
          },
        },
        h('span', { class: 'backend-pick-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'backend-pick-name' }, `${c.family} ${c.label}`),
        isSaved ? h('span', { class: 'backend-pick-badge' }, `当前默认 · ${TIER_INFO[savedParsed.tier ?? '']?.zh ?? savedParsed.tier ?? ''}`) : null,
      ),
    );
  }
  const modelGlass = h('span', { class: 'backend-glass', 'aria-hidden': 'true' });
  const tierGlass = h('span', { class: 'backend-glass', 'aria-hidden': 'true' });
  const tierGrid = h('div', { class: 'backend-tier-grid' });
  const sub = h('span', { class: 'backend-picker-sub' });
  const note = h('span', { class: 'note' });
  const back = h('button', { type: 'button', class: 'ghost small backend-back', onclick: () => closeBackendPicker() }, '← 返回后端列表');
  const save = h('button', { id: 'btnSaveDefaultModel', type: 'button', class: 'primary' }, '设为默认模型');
  const restore = b.defaultModelCustom ? h('button', { type: 'button', class: 'ghost', onclick: () => void saveDefaultModel('') }, '恢复自动默认') : null;
  const cancel = h('button', { type: 'button', class: 'ghost', onclick: () => closeBackendPicker() }, '取消');
  const pickerEl = h(
    'div',
    { class: 'backend-picker' },
    h(
      'div',
      { class: 'backend-picker-pane backend-picker-models', role: 'listbox', 'aria-label': `${row.name} 模型列表` },
      h('div', { class: 'backend-picker-label' }, '模型列表'),
      h('div', { class: 'backend-picker-list' }, modelGlass, ...models.values()),
    ),
    h(
      'div',
      { class: 'backend-picker-pane backend-picker-tiers', role: 'radiogroup', 'aria-label': '推理挡位' },
      h('div', { class: 'backend-picker-label' }, '推理挡位', sub),
      tierGrid,
    ),
  );

  backendsSection.dataset.mode = 'picker';
  backendsSection.replaceChildren(
    h('div', { class: 'sheet-head backend-picker-head' }, back, h('h2', null, row.name), h('code', { class: 'backend-cmd-pill' }, row.cmd), note),
    pickerEl,
    h('div', { class: 'row-buttons' }, save, restore, cancel, backendMsg),
    h('p', { class: 'note foot' }, '修改全局默认模型后立即生效，未单独指定模型的私聊与群聊将在下条消息自动使用所选模型与推理挡位。'),
  );

  picker?.resize.disconnect();
  const p: Picker = {
    backend: key,
    saved: b.defaultModel,
    custom: !!b.defaultModelCustom,
    root: pickerEl,
    models,
    modelGlass,
    tierGrid,
    tiers: new Map(),
    tierGlass,
    tierPrefix: '',
    note,
    sub,
    save,
    locks: [back, cancel, ...(restore ? [restore] : [])],
    shown: { prefix: '', tier: '' },
    // the lenses sit in pixels: when the panes change width they jump to where their rows went
    resize: new ResizeObserver(() => {
      if (picker !== p) return;
      glide(p.modelGlass, p.models.get(draftPrefix), true);
      glide(p.tierGlass, p.tiers.get(draftTier), true);
    }),
  };
  picker = p;
  updatePicker(b, true);
  p.resize.observe(pickerEl);
}

function renderBackends(override?: DetectedBackends, force = false, transition: BackendTransition = 'none', from: BackendKey | null = null): void {
  if (override) backendsCache = override;
  const b = override ?? app.overview?.backends ?? backendsCache;
  if (!b) {
    backendsSection.dataset.mode = 'list';
    backendsSection.replaceChildren(
      h('div', { class: 'sheet-head' }, h('h2', null, '本地 AI 后端'), h('span', { class: 'note' }, '扫描中…')),
    );
    return;
  }
  backendsCache = b;
  if (activeBackend && !b[activeBackend]?.available) activeBackend = null;

  const renderKey = activeBackend
    ? `pick|${activeBackend}|${draftPrefix}|${draftTier}|${b.defaultModel}|${b.defaultModelCustom ? 1 : 0}|${backendsBusy ? 1 : 0}`
    : `list|${b.claude.available ? b.claude.path : 0}|${b.deepseek.available ? b.deepseek.path : 0}|${b.agy.available ? b.agy.path : 0}|${b.defaultModel}|${b.defaultModelCustom ? 1 : 0}|${backendsBusy ? 1 : 0}`;
  if (!force && renderKey === lastBackendsRenderKey) return;
  lastBackendsRenderKey = renderKey;

  // a change of draft or of the busy state inside an open picker moves the lenses instead of rebuilding
  if (
    activeBackend &&
    transition === 'none' &&
    picker?.backend === activeBackend &&
    picker.saved === b.defaultModel &&
    picker.custom === !!b.defaultModelCustom &&
    picker.root.isConnected
  ) {
    updatePicker(b, false);
    return;
  }

  const animate = transition !== 'none' && !reduced.matches && backendsSection.isConnected;
  const before = animate ? snapshot() : null;

  if (activeBackend) {
    buildPicker(b, activeBackend);
  } else {
    picker?.resize.disconnect();
    picker = null;
    const ready = BACKEND_ROWS.filter((r) => b[r.key]?.available).length;
    const defaultCaption = ready
      ? `${b.defaultModelCustom ? '当前默认' : '自动默认'}：${b.defaultModelLabel}`
      : '未检测到本地 CLI';

    backendsSection.dataset.mode = 'list';
    backendsSection.replaceChildren(
      h('div', { class: 'sheet-head' }, h('h2', null, '本地 AI 后端'), h('span', { class: 'note' }, defaultCaption)),
      h(
        'div',
        { class: 'backend-list' },
        ...BACKEND_ROWS.map((row) => {
          const p = b[row.key];
          const ok = !!p?.available;
          const isCurrent = ok && (b.defaultModelBackend === row.key || parseModelChoice(b.defaultModel).choice?.family === row.family);
          const content = [
            h(
              'div',
              { class: 'backend-top' },
              h('span', { class: `backend-dot${ok ? ' ok' : ''}`, 'aria-hidden': 'true' }),
              h('strong', null, row.name),
              h('code', null, row.cmd),
              h('span', { class: 'backend-state' }, sourceText(p)),
            ),
            h('div', { class: 'backend-path selectable', title: p?.path || '' }, ok ? p.path : '未在 PATH 或常见安装位置找到'),
            ok
              ? h(
                  'div',
                  { class: 'backend-foot' },
                  isCurrent
                    ? h('span', { class: 'backend-current-pill' }, `${b.defaultModelCustom ? '手动默认' : '自动默认'} · ${formatShortModel(b.defaultModel, b.defaultModelLabel)}`)
                    : h('span', { class: 'backend-idle-hint' }, '可用作默认后端'),
                  h('span', { class: 'backend-chevron', 'aria-hidden': 'true' }, '选择模型 ›'),
                )
              : null,
          ];
          return ok
            ? h(
                'button',
                {
                  type: 'button',
                  class: `backend-row ok${isCurrent ? ' current' : ''}`,
                  'data-backend': row.key,
                  title: `点击配置 ${row.name} 的默认模型与推理挡位`,
                  onclick: () => openBackendPicker(row.key),
                },
                ...content,
              )
            : h('div', { class: 'backend-row', 'data-backend': row.key }, ...content);
        }),
      ),
      h(
        'div',
        { class: 'row-buttons' },
        h('button', { type: 'button', disabled: backendsBusy, onclick: () => void rescanBackends() }, '重新扫描'),
        b.defaultModelCustom
          ? h('button', { type: 'button', class: 'ghost', disabled: backendsBusy, onclick: () => void saveDefaultModel('') }, '恢复自动默认')
          : null,
        backendMsg,
      ),
      h(
        'p',
        { class: 'note foot' },
        '启动时自动静默扫描本机的 Claude Code（claude）、DeepSeek Harness（dsh）与 Antigravity（agy）。点击已就绪的后端卡片即可选择默认模型与推理挡位。',
      ),
    );
  }

  if (before) playMorph(before, transition, activeBackend ?? from);
}

async function saveDefaultModel(modelId: string): Promise<void> {
  if (backendsBusy) return;
  backendsBusy = true;
  backendMsg.className = 'msg';
  backendMsg.textContent = modelId ? '正在保存默认模型…' : '正在恢复自动默认…';
  renderBackends(undefined, true);
  const r = await api<DetectedBackends & { ok?: boolean; error?: string }>('/api/backends/default-model', { model: modelId });
  backendsBusy = false;
  if (r.status === 200 && r.body?.ok) {
    const from = activeBackend;
    activeBackend = null;
    backendMsg.className = 'msg ok';
    backendMsg.textContent = modelId ? `已将默认模型设为 ${r.body.defaultModelLabel}` : `已恢复自动默认：${r.body.defaultModelLabel}`;
    renderBackends(r.body, true, from ? 'saved' : 'none', from);
    void refreshOverview();
    void refreshChats();
  } else {
    backendMsg.className = 'msg bad';
    backendMsg.textContent = r.body?.error || '保存默认模型失败，请重试。';
    renderBackends(undefined, true);
  }
}

async function rescanBackends(): Promise<void> {
  if (backendsBusy) return;
  backendsBusy = true;
  backendMsg.className = 'msg';
  backendMsg.textContent = '正在静默扫描本机 CLI…';
  renderBackends(undefined, true);
  const r = await api<DetectedBackends>('/api/backends/rescan', {});
  backendsBusy = false;
  if (r.status === 200 && r.body) {
    const names = BACKEND_ROWS.filter((row) => r.body![row.key]?.available).map((row) => row.cmd);
    backendMsg.className = names.length ? 'msg ok' : 'msg';
    backendMsg.textContent = names.length ? `已检测到：${names.join(' / ')}` : '暂未检测到 claude / dsh / agy。';
    renderBackends(r.body, true);
    void refreshOverview();
  } else {
    backendMsg.className = 'msg bad';
    backendMsg.textContent = '扫描失败，请重试。';
    renderBackends(undefined, true);
  }
}

async function updateAction(body?: { action: string; automatic?: boolean }): Promise<void> {
  clearTimeout(updatePoll);
  const request = ++updateRequest;
  if (body) updateCheck.disabled = updateAutomatic.disabled = true;
  const response = await api<UpdateState>('/api/update', body);
  if (request !== updateRequest) return;
  const state = response.body;
  if (response.status !== 200 || !state) {
    updateText.textContent = state?.error ?? '无法读取更新状态';
    updateCheck.disabled = updateAutomatic.disabled = false;
    return;
  }
  updateVersion.textContent = `当前版本 ${state.version}`;
  const messages: Record<string, string> = {
    idle: '等待检查', checking: '正在检查 GitHub Releases…', downloading: '正在下载并校验…', current: '已是最新正式版',
    unpublished: '仓库还没有发布正式版', unsupported: '该发布的版本标签不符合 v主版本.次版本.修订号',
    'missing-asset': '最新发布缺少带 SHA-256 的 Windows x64 程序', unavailable: '暂时无法读取 GitHub Releases',
    'rate-limited': 'GitHub 暂时限制了请求频率，请稍后再检查',
    'download-failed': '下载或校验失败，可重新检查', 'install-failed': '上次未能替换程序，正常退出时会再试',
    'unsupported-location': '当前构建位置不支持自更新', ready: `${state.pendingVersion ?? '新版本'} 已准备好，退出时安装`,
  };
  updateText.textContent = messages[state.state] ?? '等待检查';
  const busy = state.state === 'checking' || state.state === 'downloading';
  updateAutomatic.checked = state.automatic;
  updateAutomatic.disabled = state.state === 'unsupported-location';
  updateCheck.disabled = busy || updateAutomatic.disabled;
  if (app.page === 'settings') updatePoll = window.setTimeout(() => void updateAction(), busy ? 1000 : 10000);
}

async function loadCredentials(): Promise<void> {
  if (credentialsLoading) return;
  credentialsLoading = true;
  const r = await api<Credentials>('/api/credentials');
  credentialsLoading = false;
  if (r.status === 200 && r.body) fillCredentials(r.body);
  else credentialStatus('无法读取接入设置，请重新打开设置页。', 'bad');
}

function fillCredentials(c: Credentials): void {
  credentials = c;
  credentialsDirty = false;
  credAppId.value = c.appId;
  credOwner.value = c.ownerOpenid ?? '';
  credSecret.value = '';
  showSecret(false);
  credSource.textContent = c.unreadable ? '需重新填写' : c.savedLocally ? '本机已加密' : c.appId && c.hasAppSecret ? '外部配置' : '待配置';
  if (c.unreadable) credentialStatus('无法读取本机凭证，请重新填写并保存。', 'bad');
  syncCredentialForm();
}

function showSecret(shown: boolean): void {
  credSecret.type = shown ? 'text' : 'password';
  btnReveal.textContent = shown ? '隐藏' : '显示';
  btnReveal.setAttribute('aria-pressed', String(shown));
}

function syncCredentialForm(): void {
  const appId = credAppId.value.trim();
  const keepSecret = credentials?.hasAppSecret && appId === credentials.appId;
  credSecret.placeholder = keepSecret ? '已设置，留空保留当前密钥' : 'QQ 开放平台的 AppSecret';
  const disabled = !credentials || credentialsBusy;
  credAppId.disabled = credOwner.disabled = credSecret.disabled = disabled;
  btnCopy.disabled = disabled || !appId;
  btnReveal.disabled = disabled || !credSecret.value;
  btnVerify.disabled = btnSaveCredentials.disabled = disabled || !appId || !(keepSecret || credSecret.value.trim());
  btnExport.disabled = disabled || !credentials?.appId || !credentials.hasAppSecret;
  btnImport.disabled = disabled;
}

function credentialStatus(message: string, kind?: 'ok' | 'bad'): void {
  credMsg.textContent = message;
  credMsg.className = kind ? `msg ${kind}` : 'msg';
}

async function submitCredentials(action: 'save' | 'verify'): Promise<void> {
  if ((action === 'save' ? btnSaveCredentials : btnVerify).disabled) return;
  credentialsBusy = true;
  showSecret(false);
  syncCredentialForm();
  credentialStatus(action === 'save' ? '正在保存…' : '正在向 QQ 验证…');
  const r = await api<CredentialReply>(`/api/credentials/${action}`, {
    appId: credAppId.value.trim(),
    appSecret: credSecret.value.trim(),
    ownerOpenid: credOwner.value.trim(),
  });
  credentialsBusy = false;
  syncCredentialForm();
  if (!r.body?.ok) {
    credentialStatus(r.body?.error ?? '操作失败，请重试。', 'bad');
  } else if (action === 'verify') {
    credentialStatus('QQ 凭证验证通过。', 'ok');
  } else {
    fillCredentials(r.body);
    if (r.body.connectError) credentialStatus(`凭证已保存。启动失败（${r.body.connectError}）`, 'bad');
    else credentialStatus('凭证已保存。连接状态见窗口顶部。', 'ok');
  }
}

function openTransfer(action: Transfer): void {
  transfer = action;
  const exporting = action === 'export';
  transferTitle.textContent = exporting ? '导出已保存的凭证' : '导入凭证备份';
  transferHint.textContent = exporting
    ? '设置至少 12 个字符的密码，导入时需要输入同一个密码。'
    : '输入导出时设置的密码并选择备份文件。导入成功后会替换本机凭证并尝试连接。';
  transferRepeatField.hidden = !exporting;
  transferRepeat.required = exporting;
  transferRepeat.value = transferPassword.value = transferStatus.textContent = '';
  transferSubmit.textContent = exporting ? '选择保存位置' : '选择备份文件';
  transferDialog.showModal();
  transferPassword.focus();
}

async function submitTransfer(): Promise<void> {
  if (credentialsBusy) return;
  const exporting = transfer === 'export';
  const password = transferPassword.value;
  const error = [...password].length < 12 ? '备份密码至少需要 12 个字符。'
    : exporting && password !== transferRepeat.value ? '两次输入的密码不一致。' : '';
  if (error) {
    transferStatus.className = 'msg bad';
    transferStatus.textContent = error;
    return;
  }
  credentialsBusy = true;
  showSecret(false);
  syncCredentialForm();
  transferPassword.disabled = transferRepeat.disabled = transferSubmit.disabled = transferCancel.disabled = true;
  transferStatus.className = 'msg';
  transferStatus.textContent = exporting ? '等待保存加密备份…' : '等待读取加密备份…';
  const r = await transferCredentials<CredentialReply>(transfer, password);
  credentialsBusy = false;
  transferPassword.disabled = transferRepeat.disabled = transferSubmit.disabled = transferCancel.disabled = false;
  syncCredentialForm();
  if (r.body?.cancelled) {
    transferStatus.textContent = '';
  } else if (!r.body?.ok) {
    transferStatus.className = 'msg bad';
    transferStatus.textContent = r.body?.error ?? '操作失败，请重试。';
  } else {
    transferDialog.close();
    if (exporting) {
      credentialStatus('已导出加密凭证备份。', 'ok');
    } else {
      fillCredentials(r.body);
      if (r.body.connectError) credentialStatus(`凭证已导入。启动失败（${r.body.connectError}）`, 'bad');
      else credentialStatus('凭证已导入。连接状态见窗口顶部。', 'ok');
    }
  }
}

function copyAppId(): void {
  post({ kind: 'copy', text: credAppId.value.trim() });
  credentialStatus('已复制 AppID。', 'ok');
}

// Fills the fields from the gateway, except while they hold unsaved changes.
function fill(): void {
  renderBackends();
  const s = app.overview?.settings;
  if (!s || edited) return;
  idle.value = String(s.idleMinutes);
  max.value = String(s.maxResident);
  idleStep.sync();
  maxStep.sync();
}

async function saveSettings(): Promise<void> {
  btnSave.disabled = true;
  const r = await api<{ ok: boolean; idleMinutes: number; maxResident: number }>('/api/settings', { idleMinutes: Number(idle.value), maxResident: Number(max.value) });
  btnSave.disabled = false;
  if (r.body?.ok) {
    edited = false;
    idle.value = String(r.body.idleMinutes);
    max.value = String(r.body.maxResident);
    idleStep.sync();
    maxStep.sync();
    saveMsg.textContent = '已保存，立即生效。';
    saveMsg.className = 'msg ok';
  } else {
    saveMsg.textContent = '没有保存成功。';
    saveMsg.className = 'msg bad';
  }
  await refreshOverview();
}

async function exitApp(): Promise<void> {
  if (await confirmDialog('退出后机器人不再回复 QQ 消息，常驻的 CLI 进程也会一起关闭。确定退出吗？', '退出')) post({ kind: 'exit' });
}

// A number in a glass capsule between − and +. Holding a button keeps stepping, faster the longer it is
// held (and in bigger strides on a wide range); each step rolls the number the way it went. The
// field stays a plain number input, so typing and the arrow keys work as before.
function stepper(input: HTMLInputElement, unit: string): { el: HTMLElement; sync: () => void } {
  const min = Number(input.min);
  const lim = Number(input.max);
  const wide = lim - min > 100;
  const minus = h('button', { type: 'button', class: 'step minus', 'aria-label': '减少', tabindex: -1 });
  const plus = h('button', { type: 'button', class: 'step plus', 'aria-label': '增加', tabindex: -1 });
  const sync = () => {
    const v = Number(input.value);
    minus.disabled = !(v > min);
    plus.disabled = !(v < lim);
  };
  const bump = (dir: number, size: number): boolean => {
    const v = Number(input.value) || min;
    const next = Math.min(lim, Math.max(min, size > 1 ? Math.round((v + dir * size) / size) * size || v + dir : v + dir));
    if (next === v) return false;
    input.value = String(next);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    if (!reduced.matches)
      input.animate(
        [
          { transform: `translateY(${dir > 0 ? 9 : -9}px)`, opacity: 0.2, filter: 'blur(2px)' },
          { transform: 'none', opacity: 1, filter: 'blur(0)' },
        ],
        { duration: 260, easing: SPRING_SOFT },
      );
    return true;
  };
  let timer = 0;
  const release = () => window.clearTimeout(timer);
  for (const [button, dir] of [[minus, -1], [plus, 1]] as const) {
    button.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || button.disabled) return;
      e.preventDefault(); // keep the focus where it is
      try {
        button.setPointerCapture(e.pointerId);
      } catch {}
      let n = 0;
      bump(dir, 1);
      const repeat = () => {
        n++;
        const size = wide ? (n > 28 ? 10 : n > 12 ? 5 : 1) : 1;
        if (!bump(dir, size)) return;
        timer = window.setTimeout(repeat, Math.max(36, 130 - n * 7));
      };
      timer = window.setTimeout(repeat, 380);
    });
    button.addEventListener('pointerup', release);
    button.addEventListener('pointercancel', release);
    button.addEventListener('lostpointercapture', release);
  }
  input.addEventListener('input', sync);
  input.addEventListener('change', sync);
  return { el: h('div', { class: 'stepper' }, minus, h('span', { class: 'stepper-value' }, input, h('span', { class: 'unit' }, unit)), plus), sync };
}
