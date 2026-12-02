// The window's motion language. Pages are sheets of glass on a field of light.
//   - Changing page swaps the sheets sideways, in the direction of the tab you went to: the outgoing
//     sheet turns away in depth and frosts over; the incoming one swings in from an angle and lies
//     flat (3D settling into 2D) while its title resolves out of a blur.
//     The light behind the glass drifts to a new place at the same time (CSS, keyed on data-page).
//   - Changing tab is a glitch: the lens on the old tab is swallowed (it tears into slices, splits
//     into its colour channels and collapses to a line, then a point), and the new tab spits a lens
//     back out the same way in reverse.
//   - Text that changes or streams in resolves out of a fast gaussian blur.
//   - Controls answer the pointer with a little light where it is, and a press that gives.
//   - The app icon stamps itself again whenever the bot's state changes; the bot's name splits into
//     its colour channels for a moment (it is, after all, 故障极其猫).
// Everything here yields to prefers-reduced-motion.

import { liquid } from './glass.ts';
import { beam, channels, decode, initIdleGlitch, jolt, lensIn, lensOut, shards } from './glitch.ts';
import { auroraKick } from './aurora.ts';

export const reduced = matchMedia('(prefers-reduced-motion: reduce)');

export const EASE_OUT = 'cubic-bezier(.16,1,.3,1)'; // expo out: a plate settling onto glass
export const EASE_IN = 'cubic-bezier(.7,0,.84,0)';
export const EASE_INOUT = 'cubic-bezier(.76,0,.24,1)';
export const SPRING = 'cubic-bezier(.34,1.56,.64,1)';
export const SPRING_SOFT = 'cubic-bezier(.22,1.25,.36,1)';

const still = () => reduced.matches;

// ---- developing text ----

// Resolves an element out of a quick blur, the way a print comes up in the developer.
export function blurIn(el: Element, strength = 8, duration = 300): void {
  if (still() || !(el as HTMLElement).isConnected) return;
  el.animate(
    [
      { filter: `blur(${strength}px)`, opacity: 0.15 },
      { filter: 'blur(0)', opacity: 1 },
    ],
    { duration, easing: EASE_OUT },
  );
}

// Appends streamed text so each new run of characters develops out of a blur. Short chunks go per
// character with a tight stagger; long ones in a few slices so a burst never trails behind. Once a
// chunk has landed its spans fold back into one text node, keeping the DOM small for long answers.
export function streamText(into: HTMLElement, text: string): void {
  if (!text) return;
  if (still()) {
    into.append(text);
    return;
  }
  const chars = Array.from(text);
  const slices = Math.min(chars.length, 48);
  const per = Math.ceil(chars.length / slices);
  const step = Math.min(14, 150 / slices);
  const spans: HTMLSpanElement[] = [];
  for (let i = 0; i < chars.length; i += per) {
    const s = document.createElement('span');
    s.className = 'tw';
    s.textContent = chars.slice(i, i + per).join('');
    s.style.animationDelay = `${Math.round((i / per) * step)}ms`;
    spans.push(s);
  }
  into.append(...spans);
  window.setTimeout(() => {
    if (!spans[0].isConnected) return;
    spans[0].before(text);
    for (const s of spans) s.remove();
    into.normalize();
  }, slices * step + 340);
}

// Text that the pages rewrite in place (status lines, counts, badges) develops in when it really changes.
const WATCHED = '.msg, .status-text, .status-detail, .library-summary, .hint, .target, .badge, .chip, .facts dd, .statusbar b';
const lastText = new WeakMap<Element, string>();

function watchText(): void {
  new MutationObserver((records) => {
    const seen = new Set<Element>();
    for (const r of records) {
      const node = r.target.nodeType === Node.TEXT_NODE ? r.target.parentElement : (r.target as Element);
      const el = node?.closest?.(WATCHED);
      if (!el || seen.has(el)) continue;
      seen.add(el);
      const text = el.textContent ?? '';
      if (lastText.get(el) === text) continue;
      const first = !lastText.has(el);
      lastText.set(el, text);
      if (!first && text) blurIn(el, el.classList.contains('badge') ? 5 : 8, 320);
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
}

// ---- the exchange of sheets between pages ----

let cutSeq = 0;

// Splits a heading into characters once, so its title can develop in character by character.
function titleChars(el: HTMLElement): HTMLElement[] {
  if (!el.dataset.split) {
    const text = el.textContent ?? '';
    el.dataset.split = '1';
    el.setAttribute('aria-label', text);
    el.replaceChildren(
      ...Array.from(text).map((c) => {
        const s = document.createElement('span');
        s.className = 'ch';
        s.setAttribute('aria-hidden', 'true');
        s.textContent = c;
        return s;
      }),
    );
  }
  return Array.from(el.querySelectorAll<HTMLElement>('.ch'));
}

// A page's title resolves out of noise, character by character (glitch.ts decode), with a brief
// colour split while it does.
export function titleCard(page: HTMLElement, delay = 200): void {
  if (still()) return;
  const heading = page.querySelector<HTMLElement>('.page-head h1, .library-heading h1');
  if (!heading) return;
  titleChars(heading);
  decode(heading, 560, delay);
  heading.animate(
    [
      { opacity: 0, textShadow: '-4px 0 0 rgba(0,229,255,.8), 4px 0 0 rgba(255,40,190,.8)' },
      { opacity: 1, offset: 0.2 },
      { opacity: 1, textShadow: '-1px 0 0 rgba(0,229,255,.5), 1px 0 0 rgba(255,40,190,.5)', offset: 0.7 },
      { opacity: 1, textShadow: '0 0 0 transparent, 0 0 0 transparent' },
    ],
    { duration: 640, delay, easing: 'linear', fill: 'backwards' },
  );
}

// The first visible rows / blocks of a page arrive one after another.
export function stagger(scope: ParentNode, selector: string, delay = 160, limit = 14): void {
  if (still()) return;
  Array.from(scope.querySelectorAll<HTMLElement>(selector))
    .filter((el) => el.offsetParent !== null)
    .slice(0, limit)
    .forEach((el, i) =>
      el.animate(
        [
          { opacity: 0, transform: 'translateY(6px)', filter: 'blur(4px)' },
          { opacity: 1, transform: 'none', filter: 'blur(0)' },
        ],
        { duration: 460, delay: delay + i * 28, easing: EASE_OUT, fill: 'backwards' },
      ),
    );
}

export function cancelClipAnimations(root: Element): void {
  for (const animation of root.getAnimations({ subtree: true })) {
    if (animation.effect instanceof KeyframeEffect && animation.effect.getKeyframes().some((frame) => frame.clipPath)) animation.cancel();
  }
}

// the glass sheets of a page, and the rows and blocks inside them
const SHEETS =
  '.list-pane, .split > .detail, .page-body > .table-wrap, .page-body > .empty, .actionbar, .address, #page-clients .table-wrap, #page-clients .scroll > .empty, .settings > section, .library-results, .library-detail, .library-toolbar, .menu-sheet, .menu-preview-shell';
const PAGE_PARTS =
  '.page-head .hint, tbody tr, .library-row, .facts > div, .detail-head, .library-item-head, .library-preview, .menu-scene-card, .menu-item-card';

// Sheets are scanned in like a display coming up: each is revealed from its top edge down, bright
// at first, settling to its own light; one after another, left to right.
function scanIn(page: HTMLElement, delay: number): void {
  Array.from(page.querySelectorAll<HTMLElement>(SHEETS))
    .filter((el) => el.offsetParent !== null)
    .slice(0, 8)
    .forEach((el, i) =>
      el.animate(
        [
          { clipPath: 'inset(0 0 100% 0 round 26px)', transform: 'translateY(14px) scale(.985)', filter: 'brightness(1.7) saturate(1.5)', opacity: 0.4 },
          { clipPath: 'inset(0 0 0% 0 round 26px)', opacity: 1, offset: 0.55 },
          { clipPath: 'inset(0 0 0% 0 round 26px)', transform: 'none', filter: 'brightness(1) saturate(1)', opacity: 1 },
        ],
        { duration: 620, delay: delay + i * 70, easing: EASE_OUT, fill: 'backwards' },
      ),
    );
}

// dir: +1 moving to a tab on the right, -1 to the left. The outgoing page keeps painting (class
// "leaving") until it has gone, but takes no input. The tab's glitch and the aurora carry the drama;
// the pages themselves change quietly and quickly underneath: the old one sinks away out of focus,
// the new one tips up from a slight angle (3D settling into 2D) while its sheets scan in.
export function cut(stage: HTMLElement, from: HTMLElement | null, to: HTMLElement, dir: number, animate = true): void {
  const seq = ++cutSeq;
  for (const p of stage.querySelectorAll<HTMLElement>('.page')) {
    for (const an of p.getAnimations()) if (an.effect && (an.effect as KeyframeEffect).target === p) an.cancel();
    p.classList.remove('leaving');
    if (p !== to) p.classList.remove('active');
  }
  to.classList.add('active');
  if (!animate) return;
  if (still()) {
    if (from && from !== to) to.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
    return;
  }
  if (!from || from === to) {
    to.animate(
      [
        { opacity: 0, filter: 'blur(14px)' },
        { opacity: 1, filter: 'blur(0)' },
      ],
      { duration: 700, easing: EASE_OUT },
    );
    scanIn(to, 120);
    titleCard(to, 160);
    stagger(to, PAGE_PARTS, 420);
    return;
  }
  const d = dir >= 0 ? 1 : -1;
  from.classList.add('leaving');
  const out = from.animate(
    [
      { transform: 'none', opacity: 1, filter: 'blur(0)' },
      { transform: `perspective(1600px) translate3d(${-3 * d}%, 0, -120px)`, opacity: 0, filter: 'blur(10px)' },
    ],
    { duration: 300, easing: EASE_IN, fill: 'forwards' },
  );
  out.onfinish = () => {
    if (seq === cutSeq) from.classList.remove('leaving');
    out.cancel();
  };
  to.animate(
    [
      { transform: `perspective(1600px) translate3d(${4 * d}%, 0, -80px) rotateY(${-7 * d}deg)`, opacity: 0 },
      { opacity: 1, offset: 0.3 },
      { transform: 'none', opacity: 1 },
    ],
    { duration: 720, delay: 200, easing: EASE_OUT, fill: 'backwards' },
  );
  scanIn(to, 220);
  titleCard(to, 260);
  stagger(to, PAGE_PARTS, 480);
}

// Without WebGL the CSS lights answer instead: the field is pushed the way the pages travel, swells
// and swings its colour, then settles. (Each light also drifts to the page's place via data-page.)
function surgeCss(d: number): void {
  const field = document.querySelector<HTMLElement>('.aurora');
  if (!field) return;
  for (const an of field.getAnimations()) an.cancel();
  field.animate(
    [
      { transform: 'none', filter: 'none' },
      { transform: `translateX(${-6 * d}vw) scale(1.16)`, filter: `hue-rotate(${26 * d}deg) saturate(1.6) brightness(1.22)`, offset: 0.28 },
      { transform: 'none', filter: 'none' },
    ],
    { duration: 1400, easing: 'cubic-bezier(.22,1,.36,1)' },
  );
}

// ---- the lens under the tabs ----

let lensOn: HTMLElement | null = null;

function label(button: Element): HTMLElement | null {
  const el = button.querySelector<HTMLElement>('.nav-label');
  if (el && !el.dataset.decoding && el.dataset.text !== el.textContent) el.dataset.text = el.textContent ?? '';
  return el;
}

// The lens sits on the chosen tab. Moving it is a glitch, drawn frame by frame (glitch.ts):
//   0 ms    the old lens tears and splits, shards are sucked into it, it collapses into a point;
//   190 ms  a split beam of light shoots from that point to the new tab and the bar takes the hit;
//   290 ms  the new lens bursts out of a point there in a spray of shards, its label decodes out of
//           noise, and the aurora surges the way the pages travel.
export function moveLens(nav: HTMLElement, target: HTMLElement, instant = false): void {
  const lens = nav.querySelector<HTMLElement>('.lens:not(.ghost)');
  if (!lens) return;
  for (const btn of nav.querySelectorAll('button')) label(btn);
  const prev = lensOn;
  lensOn = target;
  const x = target.offsetLeft;
  const y = target.offsetTop;
  const w = target.offsetWidth;
  const h = target.offsetHeight;
  lens.style.width = `${w}px`;
  lens.style.height = `${h}px`;
  lens.style.top = `${y}px`;
  lens.style.transform = `translateX(${x}px)`;
  // no dispersion at rest: the colour split belongs to the glitch, not to the glass
  liquid(lens, { bevel: 14, scale: 34, dispersion: 0 });
  if (instant || !prev || prev === target || still()) return;

  for (const an of lens.getAnimations()) an.cancel();
  for (const g of nav.querySelectorAll('.lens.ghost, .shard, .beam')) g.remove();
  const base = getComputedStyle(lens).boxShadow;
  const d = x > prev.offsetLeft ? 1 : -1;
  const px = prev.offsetLeft;
  const pw = prev.offsetWidth;

  const ghost = lens.cloneNode(false) as HTMLElement;
  ghost.removeAttribute('id');
  ghost.classList.add('ghost');
  ghost.style.width = `${pw}px`;
  ghost.style.transform = `translateX(${px}px)`;
  nav.append(ghost);
  lensOut(ghost, px, base, 260)
    .finished.catch(() => {})
    .finally(() => ghost.remove());
  shards(nav, px, y, pw, h, 'in', 0, 16);
  const from = label(prev);
  if (from) channels(from, 'out', 300);

  beam(nav, px + pw / 2, x + w / 2, y + h / 2, 190, 140);
  const bar = nav.closest<HTMLElement>('.top');
  if (bar) jolt(bar, 270, 150, 3);

  lensIn(lens, x, base, 440, 290);
  shards(nav, x, y, w, h, 'out', 290, 22);
  const to = label(target);
  if (to) {
    channels(to, 'in', 520, 290);
    decode(to, 420, 290);
  }

  if (!auroraKick(d, target.getBoundingClientRect())) surgeCss(d);
}

// The lens arriving on the active tab with nothing before it (the window coming out of the intro):
// it bursts out of a point in a spray of shards and the tab's label decodes, without the beam.
export function lensArrive(nav: HTMLElement, delay = 0): void {
  const lens = nav.querySelector<HTMLElement>('.lens:not(.ghost)');
  const target = nav.querySelector<HTMLElement>('button.active');
  if (!lens || !target) return;
  moveLens(nav, target, true);
  if (still()) return;
  for (const an of lens.getAnimations()) an.cancel();
  const x = target.offsetLeft;
  lensIn(lens, x, getComputedStyle(lens).boxShadow, 460, delay);
  shards(nav, x, target.offsetTop, target.offsetWidth, target.offsetHeight, 'out', delay, 22);
  const to = label(target);
  if (to) {
    channels(to, 'in', 520, delay);
    decode(to, 420, delay);
  }
}

// A part of the window settling into place from dy pixels away (the bar from above, the log and the
// status bar from below). Only opacity and transform: these parts carry backdrop filters.
export function settleIn(el: Element | null, dy: number, delay = 0, duration = 680): void {
  if (!el || still()) return;
  el.animate(
    [
      { opacity: 0, transform: `translateY(${dy}px)` },
      { opacity: 1, transform: 'none' },
    ],
    { duration, delay, easing: EASE_OUT, fill: 'backwards' },
  );
}

// ---- the bot's name ----

let markState = '';
let markName = '';

// Shows the bot's name; when the bot's state changes the name glitches, splitting into its colour
// channels (it is, after all, 故障极其猫).
export function setMark(state: string, name: string): void {
  const title = document.getElementById('botName');
  if (name !== markName) {
    markName = name;
    if (title) {
      title.textContent = name;
      title.dataset.text = name;
    }
  }
  if (state === markState) return;
  const first = !markState;
  markState = state;
  if (first || still() || !title?.getClientRects().length) return;
  channels(title, 'in', 560);
}

// ---- pointer feedback ----

const LIT = 'button, tr.row, .library-row, .library-more summary, .library-tabs label, .check, .facts > div';

function pointerLight(): void {
  document.addEventListener(
    'pointermove',
    (e) => {
      const el = (e.target as Element | null)?.closest?.(LIT) as HTMLElement | null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty('--mx', `${e.clientX - r.left}px`);
      el.style.setProperty('--my', `${e.clientY - r.top}px`);
    },
    { passive: true },
  );
  // A press leaves a short flash of light where it landed, like a lamp switched on and off.
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (still() || e.button !== 0) return;
      const el = (e.target as Element | null)?.closest?.('button:not(:disabled), .library-row') as HTMLElement | null;
      // These controls already have feedback from their transition and can be hidden at its handoff.
      if (!el || el.matches('#btnHelp, #btnHelpBack, .intro-replay, .intro button, .model-item, .tier-item')) return;
      const r = el.getBoundingClientRect();
      const size = Math.hypot(r.width, r.height) * 2;
      const ink = document.createElement('span');
      ink.className = 'ripple';
      ink.setAttribute('aria-hidden', 'true');
      ink.style.width = ink.style.height = `${size}px`;
      ink.style.left = `${e.clientX - r.left - size / 2}px`;
      ink.style.top = `${e.clientY - r.top - size / 2}px`;
      el.append(ink);
      ink
        .animate(
          [
            { transform: 'scale(0)', opacity: 0.5 },
            { transform: 'scale(1)', opacity: 0 },
          ],
          { duration: 720, easing: EASE_OUT },
        )
        .finished.finally(() => ink.remove());
    },
    { passive: true },
  );
}

// ---- dialogs ----

// showModal / close are wrapped so every dialog, including the ones the pages build, is laid down
// like a plate (tilted, then flat) and lifted off again before it leaves the top layer.
function animateDialogs(): void {
  const proto = HTMLDialogElement.prototype;
  const nativeShow = proto.showModal;
  const nativeClose = proto.close;
  const wired = new WeakSet<HTMLDialogElement>();
  proto.showModal = function (this: HTMLDialogElement) {
    nativeShow.call(this);
    delete this.dataset.closing;
    if (!wired.has(this)) {
      wired.add(this);
      // Added after the page's own oncancel, so a dialog that refuses Esc (it is saving) still can.
      this.addEventListener('cancel', (e) => {
        if (e.defaultPrevented) return;
        e.preventDefault();
        this.close();
      });
    }
    requestAnimationFrame(() => liquid(this, { bevel: 28, scale: 56 }));
    if (still()) return;
    this.animate(
      [
        { opacity: 0, transform: 'perspective(1000px) translateY(24px) rotateX(14deg) scale(.92)', filter: 'blur(14px)' },
        { opacity: 1, transform: 'none', filter: 'blur(0)' },
      ],
      { duration: 560, easing: SPRING_SOFT },
    );
  };
  proto.close = function (this: HTMLDialogElement, value?: string) {
    if (!this.open || this.dataset.closing) return;
    if (still()) return nativeClose.call(this, value);
    this.dataset.closing = '1';
    const a = this.animate(
      [
        { opacity: 1, transform: 'none', filter: 'blur(0)' },
        { opacity: 0, transform: 'perspective(1000px) translateY(-10px) rotateX(-8deg) scale(.98)', filter: 'blur(10px)' },
      ],
      { duration: 200, easing: EASE_IN, fill: 'forwards' },
    );
    a.onfinish = () => {
      delete this.dataset.closing;
      nativeClose.call(this, value);
      a.cancel();
    };
  };
  // <form method="dialog"> would close at once; route it through the animated close.
  document.addEventListener(
    'submit',
    (e) => {
      const form = e.target as HTMLFormElement;
      if (form.getAttribute('method') !== 'dialog') return;
      const dlg = form.closest('dialog');
      if (!dlg) return;
      e.preventDefault();
      dlg.close((e.submitter as HTMLButtonElement | null)?.value ?? '');
    },
    true,
  );
}

let started = false;
export function initMotion(): void {
  if (started) return;
  started = true;
  document.documentElement.classList.toggle('still', still());
  reduced.addEventListener('change', () => document.documentElement.classList.toggle('still', still()));
  pointerLight();
  animateDialogs();
  watchText();
  initIdleGlitch();
}
