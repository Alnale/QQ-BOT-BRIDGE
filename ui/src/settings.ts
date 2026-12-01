// 设置: how long resident processes stay, how many at once, starting with Windows, the data folder.
import { api, inHost, post } from './bridge.ts';
import { app, on, refreshOverview } from './app.ts';
import { confirmDialog, h } from './util.ts';
import { reduced, SPRING_SOFT } from './motion.ts';
import { setThemePref, themePref, THEME_PREFS, type ThemePref } from './theme.ts';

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
    { class: 'theme-pick', type: 'button', role: 'radio', 'data-pick': pref, onclick: () => pickTheme(pref) },
    h('span', { class: 'theme-swatch', 'data-swatch': pref, 'aria-hidden': 'true' }, h('i'), h('i')),
    h('span', { class: 'theme-name' }, THEME_TEXT[pref][0]),
    h('span', { class: 'theme-note' }, THEME_TEXT[pref][1]),
  ),
);

function pickTheme(pref: ThemePref): void {
  setThemePref(pref, (p) => post({ kind: 'theme', theme: p }));
  showThemePick();
}

function showThemePick(): void {
  const now = themePref();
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

type UpdateState = { version: string; state: string; automatic: boolean; pendingVersion?: string; error?: string };
const updateText = h('span', { class: 'msg', role: 'status' });
const updateVersion = h('span', { class: 'note' });
const updateCheck = h('button', { disabled: true, onclick: () => updateAction({ action: 'check' }) }, '检查并下载更新');
const updateAutomatic = h('input', { type: 'checkbox', disabled: true, onchange: () => updateAction({ action: 'settings', automatic: updateAutomatic.checked }) });
let updatePoll = 0;
let updateRequest = 0;

interface Credentials {
  appId?: string;
  hasAppSecret?: boolean;
  appSecretMasked?: string;
  appSecret?: string;
  envPath?: string;
}

const credAppId = h('span', { class: 'path' });
const credSecret = h('span', { class: 'path' });
const credNote = h('p', { class: 'note' });
const credMsg = h('span', { class: 'msg' });
const btnReveal = h('button', { disabled: true, onclick: () => toggleSecret() }, '显示');
const btnVerify = h('button', { onclick: () => verifyCredentials() }, '验证凭证');
let secretShown = false;

export function initSettings(root: HTMLElement): void {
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
          null,
          h('h2', null, 'APPID 接入凭证'),
          h('div', { class: 'field' }, h('label', null, 'AppID'), credAppId, h('button', { onclick: () => copyAppId() }, '复制')),
          h('div', { class: 'field' }, h('label', null, 'AppSecret'), credSecret, btnReveal),
          h('div', { class: 'row-buttons' }, btnVerify, credMsg),
          h('p', { class: 'note foot' }, '用于服务接入鉴权，请妥善保管。验证会用 AppID 与 AppSecret 向 QQ 换一次 access_token，不修改任何配置。'),
          credNote,
        ),
        h(
          'section',
          null,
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
        h(
          'section',
          null,
          h('h2', null, '启动'),
          h('label', { class: 'check' }, autostart, '登录 Windows 时自动启动 QQ Bot（托盘运行，并启动机器人）'),
          h('p', { class: 'note foot' }, '关闭窗口时 QQ Bot 留在托盘里继续运行。退出程序时机器人也会停止。'),
        ),
        h(
          'section',
          null,
          h('div', { class: 'sheet-head' }, h('h2', null, '软件更新'), updateVersion),
          h('label', { class: 'check' }, updateAutomatic, '自动检查并下载 GitHub 正式版'),
          h('div', { class: 'row-buttons' }, updateCheck, updateText),
          h('p', { class: 'note foot' }, '下载完成后，会在正常退出 QQ Bot 时安装。下次打开即使用新版本。'),
        ),
        h(
          'section',
          null,
          h('h2', null, '数据'),
          h(
            'div',
            { class: 'row-buttons' },
            h('button', { onclick: () => post({ kind: 'open', what: 'data' }) }, '打开数据文件夹'),
            h('button', { onclick: () => post({ kind: 'open', what: 'log' }) }, '用记事本查看网关日志'),
            h('span', { class: 'spacer' }),
            h('button', { class: 'danger', onclick: () => exitApp() }, '退出 QQ Bot'),
          ),
          dataPath,
        ),
        // last in the page so the sheets above keep their order; the grid shows it first
        h(
          'section',
          { class: 'look' },
          h('h2', null, '外观'),
          h('div', { class: 'theme-picks', role: 'radiogroup', 'aria-label': '主题' }, ...themeTiles),
          h('p', { class: 'note foot' }, '主题只改变这台电脑上的窗口外观，会话上下文窗口也跟着变。'),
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
    if (app.page === 'settings' && inHost) void updateAction();
  });
  on('host', () => {
    showThemePick();
    autostart.checked = !!app.host?.autostart;
    dataPath.textContent = app.host?.dataDir ? `数据文件夹：${app.host.dataDir}` : '';
  });
  showThemePick();
  fill();
  void loadCredentials();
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
  const r = await api<Credentials>('/api/credentials');
  const c = r.body;
  if (!c) return;
  credAppId.textContent = c.appId ? c.appId : '未填写';
  credSecret.textContent = c.hasAppSecret ? (secretShown ? credSecret.textContent : c.appSecretMasked || '••••••••') : '未填写';
  credNote.textContent = c.envPath ? `配置文件：${c.envPath}（修改后需重启 QQ Bot）` : '';
  btnReveal.disabled = !c.hasAppSecret;
}

async function toggleSecret(): Promise<void> {
  if (secretShown) {
    secretShown = false;
    btnReveal.textContent = '显示';
    await loadCredentials();
    return;
  }
  const r = await api<Credentials>('/api/credentials/reveal', {});
  if (r.body && r.body.appSecret !== undefined) {
    credSecret.textContent = r.body.appSecret ? r.body.appSecret : '未填写';
    secretShown = true;
    btnReveal.textContent = '隐藏';
  }
}

async function verifyCredentials(): Promise<void> {
  btnVerify.disabled = true;
  credMsg.textContent = '验证中…';
  credMsg.className = 'msg';
  const r = await api<{ ok: boolean; appId?: string; error?: string }>('/api/credentials/verify', {});
  btnVerify.disabled = false;
  if (r.body?.ok) {
    credMsg.textContent = `验证通过（AppID ${r.body.appId ?? ''}）`;
    credMsg.className = 'msg ok';
  } else {
    credMsg.textContent = r.body?.error ? `验证失败：${r.body.error}` : '验证失败';
    credMsg.className = 'msg bad';
  }
}

function copyAppId(): void {
  const text = credAppId.textContent ?? '';
  if (!text || text === '未填写') return;
  const pending = navigator.clipboard?.writeText(text);
  if (!pending) return;
  pending.then(
    () => {
      credMsg.textContent = '已复制 AppID';
      credMsg.className = 'msg ok';
    },
    () => {},
  );
}

// Fills the fields from the gateway, except while they hold unsaved changes.
function fill(): void {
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
