// The first-run intro: three glass cards on a carousel, each in one of the window's looks: 深色,
// 熔流, then 浅色. The card in front sets the theme of the whole window, so moving through them is
// also moving through the themes, and the last one opens out into the app itself, in the light theme.
//
// Each card always wears its own theme (style.css scopes the theme's variables to it), so a card
// never recolours as it slides. Behind them the window's theme wipes across in the direction of
// travel: the field as it was is copied onto a canvas over the live one, the theme changes under it,
// and the copy is erased edge first (no view transition: WebView2 fails compositing snapshots with
// animated clip-paths). The new card's words develop in after it.
// Leaving the intro, the card in front opens out into the window: its words fade, the other cards
// drift off, the card grows to the page's place and dissolves while the page scans in beneath it,
// the bar settles from above and the log from below (main.ts arrive()).
// Shown once (localStorage "intro"); 设置 › 外观 plays it again. The desktop tests call
// qqbotSkipIntro() to put it away at once.

import { auroraKick, auroraPage, auroraSnapshot } from './aurora.ts';
import { post } from './bridge.ts';
import { cancelClipAnimations } from './motion.ts';
import { EASE_OUT, reduced } from './motion.ts';
import { holdTheme, showThemePref, theme, type Theme } from './theme.ts';
import { h, load, save } from './util.ts';

type Icon = keyof typeof ICONS;

interface Card {
  theme: Theme;
  name: string;
  scene: string; // where the aurora sits behind it
  title: string;
  lead: string;
  rows: [Icon, string, string][];
}

const ICONS = {
  proc: '<rect x="4" y="4" width="16" height="6" rx="2"/><rect x="4" y="14" width="16" height="6" rx="2"/><path d="M8 7h.01M8 17h.01"/>',
  faces: '<circle cx="8.5" cy="10" r="4.5"/><circle cx="15.5" cy="14" r="4.5"/>',
  swap: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="m20 16-5-5-9 8.5"/>',
  pulse: '<path d="M3 12h4l2.5-6 4 12 2.5-6H21"/>',
  palette: '<path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.4 0 2-1 1.6-2.2-.5-1.4.3-2.8 1.9-2.8H18a3 3 0 0 0 2.5-3A8.5 8.5 0 0 0 12 3.5z"/><path d="M7.5 11h.01M10 7.5h.01M14.5 7.5h.01"/>',
  help: '<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.4M12 17h.01"/>',
  keys: '<rect x="3" y="6" width="18" height="12" rx="3"/><path d="M7 10h.01M11 10h.01M15 10h.01M8 14h8"/>',
};

const CARDS: Card[] = [
  {
    theme: 'dark',
    name: '深色',
    scene: 'sessions',
    title: '故障极其猫',
    lead: '把 Claude 和 Gemini 接进 QQ：私聊、群聊，直接对话。',
    rows: [
      ['proc', '一个聊天，一个常驻进程', '每个会话有自己的 CLI，空闲久了自动回收'],
      ['faces', '两种人格', 'Claude 和 Gemini 各有人设与记忆，互不串台'],
      ['swap', '模型随时换', '在「聊天」页或 QQ 里用 /model 切换'],
    ],
  },
  {
    theme: 'molten',
    name: '熔流',
    scene: 'library',
    title: '接得进，也接得出',
    lead: '网关之外，还有能接入的客户端和共用的素材。',
    rows: [
      ['plug', 'MCP 客户端', '第三方 Agent 可以临时接管指定的 QQ 聊天'],
      ['image', '共享媒体库', '图片和文件存在一处，两种人格都能发'],
      ['pulse', '网关日志', '每条消息去了哪里，实时可查'],
    ],
  },
  {
    theme: 'light',
    name: '浅色',
    scene: 'personas',
    title: '准备好了',
    lead: '先在「设置」填好 QQ 机器人凭证，再点「启动机器人」。',
    rows: [
      ['palette', '外观随时换', '设置 › 外观：浅色、深色、熔流或跟随系统'],
      ['help', '按 F1 看帮助', '接入指南和常用命令都在左上角的「?」里'],
      ['keys', 'Ctrl + 1…6', '在六个页面之间快速切换'],
    ],
  },
];

let overlay: HTMLElement | null = null;
let cards: HTMLElement[] = [];
let dots: HTMLElement[] = [];
let prevBtn: HTMLButtonElement;
let nextBtn: HTMLButtonElement;
let navBar: HTMLElement;
let skipBtn: HTMLElement;
let cur = 0;
let leaving = false; // finish() is opening the window out of the last card
let onArrive: () => void = () => {};

const still = () => reduced.matches;
const CONTENT = '.intro-chip, .intro-kicker, h1, .intro-lead, .intro-rows li';

function icon(name: Icon): HTMLElement {
  const el = h('span', { class: 'intro-ico', 'aria-hidden': 'true' });
  el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  return el;
}

function build(): HTMLElement {
  cards = CARDS.map((c, i) => {
    const card = h(
      'article',
      { class: 'intro-card glass-lit', 'data-theme-card': c.theme, onclick: () => i !== cur && go(i) },
      h('div', { class: 'intro-chip' }, h('span', { class: 'theme-swatch', 'data-swatch': c.theme, 'aria-hidden': 'true' }, h('i'), h('i')), `${c.name}主题`),
      h('p', { class: 'intro-kicker' }, `0${i + 1} / 0${CARDS.length}`),
      h('h1', null, c.title),
      h('p', { class: 'intro-lead' }, c.lead),
      h(
        'ul',
        { class: 'intro-rows' },
        ...c.rows.map(([ic, title, note]) => h('li', null, icon(ic), h('div', null, h('b', null, title), h('span', null, note)))),
      ),
    );
    return card;
  });
  dots = CARDS.map((_, i) => h('i', { onclick: () => go(i) }));
  prevBtn = h('button', { class: 'ghost', type: 'button', onclick: () => go(cur - 1) }, '上一步');
  nextBtn = h('button', { class: 'primary', type: 'button', onclick: () => (cur === CARDS.length - 1 ? finish() : go(cur + 1)) }, '下一步');
  skipBtn = h('button', { class: 'ghost small intro-skip', type: 'button', onclick: () => finish() }, '跳过');
  navBar = h('footer', { class: 'intro-nav' }, prevBtn, h('div', { class: 'intro-dots', role: 'presentation' }, ...dots), nextBtn);
  const el = h(
    'div',
    { class: 'intro', id: 'intro', role: 'dialog', 'aria-modal': 'true', 'aria-label': '欢迎使用 QQ Bot' },
    skipBtn,
    h('div', { class: 'intro-track' }, ...cards),
    navBar,
  );
  // a swipe or a turn of the wheel moves too
  let downX = 0;
  el.addEventListener('pointerdown', (e) => (downX = e.clientX));
  el.addEventListener('pointerup', (e) => {
    const dx = e.clientX - downX;
    if (Math.abs(dx) > 70) go(cur + (dx < 0 ? 1 : -1));
  });
  let wheelAt = 0;
  el.addEventListener(
    'wheel',
    (e) => {
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (Math.abs(d) < 24 || performance.now() - wheelAt < 700) return;
      wheelAt = performance.now();
      go(cur + (d > 0 ? 1 : -1));
    },
    { passive: true },
  );
  return el;
}

// the card in front, its neighbours turned away a little to either side, the next ones out of sight
function place(i: number): string {
  const w = cards[0]?.offsetWidth || 520;
  const off = i - cur;
  const a = Math.abs(off);
  const x = a === 0 ? 0 : Math.sign(off) * (w * 0.8 + (a - 1) * w * 0.55);
  const s = a === 0 ? 1 : a === 1 ? 0.84 : 0.7;
  return `translate(-50%, -50%) translateX(${x.toFixed(1)}px) scale(${s})`;
}

function layout(): void {
  cards.forEach((c, i) => {
    const a = Math.abs(i - cur);
    c.style.transform = place(i);
    c.style.opacity = a === 0 ? '1' : a === 1 ? '0.46' : '0';
    c.style.zIndex = String(10 - a);
    c.classList.toggle('active', a === 0);
    c.setAttribute('aria-hidden', String(a !== 0));
  });
  dots.forEach((d, i) => d.classList.toggle('on', i === cur));
  prevBtn.disabled = cur === 0;
  nextBtn.textContent = cur === CARDS.length - 1 ? '进入 QQ Bot' : '下一步';
}

// ---- the theme wiping across the window ----

let wipe: { canvas: HTMLCanvasElement; raf: number } | null = null;

function stopWipe(): void {
  if (!wipe) return;
  cancelAnimationFrame(wipe.raf);
  wipe.canvas.remove();
  wipe = null;
}

// Changes the window's theme to next, the old field wiped away from the side the new card came in
// from (dir +1: from the right). A wipe still running is folded into the copy, so quick steps never
// flash.
function wipeTheme(next: Theme, dir: number, duration = 860): void {
  if (theme() === next) return;
  if (!overlay || still()) {
    stopWipe();
    showThemePref(next);
    return;
  }
  let src = auroraSnapshot();
  if (!src) {
    // no live field: the CSS lights change at once; the old ground colour fades off them instead
    src = document.createElement('canvas');
    src.width = src.height = 16;
    const c = src.getContext('2d')!;
    c.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#000';
    c.fillRect(0, 0, 16, 16);
  }
  if (wipe) src.getContext('2d')?.drawImage(wipe.canvas, 0, 0, src.width, src.height);
  stopWipe();
  showThemePref(next);

  const cover = h('canvas', { class: 'intro-cover', 'aria-hidden': 'true' });
  cover.width = src.width;
  cover.height = src.height;
  overlay.prepend(cover);
  const ctx = cover.getContext('2d');
  if (!ctx) return cover.remove();
  const w = cover.width;
  const band = w * 0.5; // the soft edge between the themes
  const t0 = performance.now();
  const step = (now: number): void => {
    const p = Math.min(1, (now - t0) / duration);
    const e = p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2;
    const edge = dir > 0 ? w + band / 2 - e * (w + band) : -band / 2 + e * (w + band);
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(src, 0, 0, w, cover.height);
    ctx.globalCompositeOperation = 'destination-in';
    const g = ctx.createLinearGradient(edge - band / 2, 0, edge + band / 2, 0);
    g.addColorStop(0, dir > 0 ? '#000' : 'rgba(0,0,0,0)');
    g.addColorStop(1, dir > 0 ? 'rgba(0,0,0,0)' : '#000');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, cover.height);
    ctx.globalCompositeOperation = 'source-over';
    if (p >= 1) stopWipe();
    else if (wipe) wipe.raf = requestAnimationFrame(step);
  };
  wipe = { canvas: cover, raf: 0 };
  step(t0); // the first frame now, before the new theme can paint without it
}

// ---- moving between the cards ----

// The words of the card now in front develop in, one after another, drifting the way it came.
function develop(card: HTMLElement, dir: number, delay: number): void {
  if (still()) return;
  card.querySelectorAll<HTMLElement>(CONTENT).forEach((el, i) => {
    for (const an of el.getAnimations()) an.cancel();
    el.animate(
      [
        { opacity: 0, transform: `translateX(${16 * dir}px)`, filter: 'blur(6px)' },
        { opacity: 1, transform: 'none', filter: 'blur(0)' },
      ],
      { duration: 560, delay: delay + i * 42, easing: EASE_OUT, fill: 'backwards' },
    );
  });
}

function go(to: number): void {
  if (!overlay || leaving || to < 0 || to >= CARDS.length || to === cur) return;
  const dir = to > cur ? 1 : -1;
  const from = cards[to].getBoundingClientRect();
  const card = CARDS[to];
  cur = to;
  layout();
  develop(cards[to], dir, 140);
  wipeTheme(card.theme, dir);
  auroraPage(card.scene);
  auroraKick(dir, from);
  // (the buttons and dots take the new theme through their own colour transitions; never animate
  // their opacity: an opacity group over the glass buttons crashes WebView2 156 mid-wipe)
}

function onKey(e: KeyboardEvent): void {
  if (!overlay) return;
  if (leaving) {
    // the window is on its way in: nothing reaches it until it has arrived
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  let handled = true;
  if (e.key === 'ArrowRight' || e.key === 'PageDown') go(cur + 1);
  else if (e.key === 'ArrowLeft' || e.key === 'PageUp') go(cur - 1);
  else if (e.key === 'Escape') finish();
  else if (e.key === 'F1' || (e.ctrlKey && /^[1-6]$/.test(e.key))) handled = true; // the app waits
  else handled = false;
  if (handled) {
    e.preventDefault();
    e.stopPropagation();
  }
}

export function isIntroOpen(): boolean {
  return overlay !== null;
}

function close(): void {
  stopWipe();
  overlay?.remove();
  overlay = null;
  leaving = false;
  document.getElementById('app')?.classList.remove('intro-open');
  removeEventListener('keydown', onKey, true);
  removeEventListener('resize', layout);
}

// the box a page's sheets fill: the active page inside its padding
function pageBox(): DOMRect | null {
  const page = document.querySelector<HTMLElement>('#pages > .page.active');
  if (!page) return null;
  const r = page.getBoundingClientRect();
  const cs = getComputedStyle(page);
  const top = r.top + parseFloat(cs.paddingTop);
  const left = r.left + parseFloat(cs.paddingLeft);
  const right = r.right - parseFloat(cs.paddingRight);
  const bottom = r.bottom - parseFloat(cs.paddingBottom);
  if (right - left < 40 || bottom - top < 40) return null;
  return new DOMRect(left, top, right - left, bottom - top);
}

function markIntroDone(): void {
  save('intro', 'done');
  document.documentElement.dataset.introDone = '1';
  post({ kind: 'intro-done' });
}

// Into the window, in the light theme. The card in front opens out into it (see the top of the file).
function finish(): void {
  if (!overlay || leaving) return;
  const el = overlay;
  markIntroDone();
  post({ kind: 'theme', theme: 'light' });
  if (still()) {
    showThemePref('light');
    holdTheme(false, 'light');
    close();
    onArrive();
    return;
  }
  leaving = true;
  removeEventListener('resize', layout);
  wipeTheme('light', 1, 900);
  holdTheme(false, 'light');
  el.classList.add('leaving');

  const card = cards[cur];
  // the other cards drift on out of sight
  cards.forEach((c, i) => {
    if (c === card) return;
    const away = Math.sign(i - cur) * 90;
    c.style.transform = `${place(i)} translateX(${away}px)`;
    c.style.opacity = '0';
  });
  // the words leave the card first, so what grows is only glass
  card.querySelectorAll<HTMLElement>(CONTENT).forEach((w, i) => {
    for (const an of w.getAnimations()) an.cancel();
    w.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(-6px)', filter: 'blur(6px)' }], {
      duration: 200,
      delay: i * 12,
      easing: 'cubic-bezier(.3,0,.7,1)',
      fill: 'forwards',
    });
  });

  // The window comes in now, in this same task: laying it out is the slow part, and done here it is
  // only a beat of input latency rather than a hitch mid-animation. Its arrival animates in from
  // nothing, so nothing shows until it does; the card, emptied first, is what it grows out of.
  const from = card.getBoundingClientRect();
  document.getElementById('app')?.classList.remove('intro-open');
  onArrive();
  auroraKick(1, from);
  const to = pageBox() ?? new DOMRect(from.left - 40, from.top - 30, from.width + 80, from.height + 60);
  card.style.transition = 'none';
  card.style.overflow = 'hidden';
  card.style.transform = 'none';
  const box = (r: DOMRect) => ({ left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  Object.assign(card.style, box(from));
  const grow = card.animate(
    [
      { ...box(from), borderRadius: '30px', opacity: 1 },
      { opacity: 0.9, offset: 0.4 },
      { ...box(to), borderRadius: '26px', opacity: 0 },
    ],
    { duration: 780, delay: 170, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' },
  );
  grow.finished.catch(() => {}).finally(() => overlay === el && close());
}

// Plays the intro from the first card in the dark theme.
export function openIntro(): void {
  if (overlay) return;
  const app = document.getElementById('app');
  // A replay can start while the Settings page is still revealing its panels.
  if (app) cancelClipAnimations(app);
  app?.classList.add('intro-open');
  cur = 0;
  holdTheme(true);
  showThemePref(CARDS[0].theme);
  auroraPage(CARDS[0].scene);
  overlay = build();
  document.body.append(overlay);
  layout();
  develop(cards[0], 1, 220);
  addEventListener('keydown', onKey, true);
  addEventListener('resize', layout);
  nextBtn.focus({ preventScroll: true });
}

// Shows the intro on the first run. arrive plays the window's own arrival as the intro opens into it.
export function initIntro(arrive: () => void): void {
  onArrive = arrive;
  // the desktop tests put it away at once, keeping the window's own theme
  (window as unknown as { qqbotSkipIntro: () => void }).qqbotSkipIntro = () => {
    markIntroDone();
    if (!overlay) return;
    close();
    holdTheme(false);
  };
  if (document.documentElement.dataset.introDone !== '1' && !load('intro')) openIntro();
}
