// Smooth typing: text fields hide their native caret and show one that glides to each new position,
// leaves a short blurred trail as it moves, and breathes instead of blinking. The text itself stays
// native, so IME composition, selection and undo are untouched. Number fields keep the native caret
// (the browser does not report a caret position for them).
import { reduced } from './motion.ts';

const FIELDS = 'input[type="text"], input[type="search"], input:not([type]), textarea';
const COPY = [
  'boxSizing', 'width', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontFamily', 'fontSize', 'fontWeight',
  'fontStyle', 'fontStretch', 'letterSpacing', 'lineHeight', 'textTransform', 'textIndent', 'tabSize',
] as const;
// what decides where lines break and how wide the glyphs are, beyond the box and font above
const WRAP = [
  'wordBreak', 'lineBreak', 'wordSpacing', 'fontKerning', 'fontVariant', 'fontFeatureSettings',
  'fontVariationSettings', 'textRendering', 'direction',
] as const;

let field: HTMLInputElement | HTMLTextAreaElement | null = null;
let caret: HTMLDivElement;
let mirror: HTMLDivElement;
let frame = 0;
let last = { x: NaN, y: NaN };

function measure(el: HTMLInputElement | HTMLTextAreaElement, pos: number): { x: number; y: number; h: number } {
  const cs = getComputedStyle(el);
  const s = mirror.style;
  for (const k of COPY) s[k] = cs[k];
  for (const k of WRAP) s[k] = cs[k];
  const area = el instanceof HTMLTextAreaElement;
  s.whiteSpace = area ? 'pre-wrap' : 'pre';
  s.overflowWrap = area ? 'break-word' : 'normal';
  s.height = 'auto';
  if (area) {
    // Wrap where the field really wraps: its content box, which narrows when its scrollbar shows.
    s.boxSizing = 'content-box';
    s.width = `${Math.max(0, el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight))}px`;
  } else s.width = 'auto';
  mirror.textContent = el.value.slice(0, pos);
  const mark = document.createElement('span');
  mark.textContent = el.value.slice(pos) || '.';
  mirror.append(mark);
  const fontSize = parseFloat(cs.fontSize);
  const lh = cs.lineHeight === 'normal' ? fontSize * 1.35 : parseFloat(cs.lineHeight);
  // The first box of the rest of the text is the glyph box the caret stands in: the native caret is
  // as tall as that box and the line's leading splits evenly above and below it.
  const box = mark.getClientRects()[0] ?? mark.getBoundingClientRect();
  const origin = mirror.getBoundingClientRect();
  const rawH = Math.max(fontSize * 1.2, Math.min(lh, box.height || fontSize * 1.3));
  const h = Math.round(area ? Math.min(lh, box.height || fontSize * 1.3) : Math.min(Math.max(10, el.clientHeight - 6), rawH));
  const x = box.left - origin.left - mirror.clientLeft + el.clientLeft - el.scrollLeft;
  let y: number;
  if (area) y = box.top - origin.top - mirror.clientTop + box.height / 2 - h / 2 + el.clientTop - el.scrollTop;
  else y = (el.offsetHeight - h) / 2; // single line fields centre their text
  return { x, y, h };
}

// Mount the caret inside the nearest positioned scroll container (e.g. .scroll, .library-detail) so
// the browser's scroll compositor moves and clips it in exact lockstep with the field, with zero
// drift or catch-up lag. Dialogs remain hosts when no inner scroll container sits inside them.
function findHost(el: HTMLElement): HTMLElement {
  const dlg = el.closest<HTMLElement>('dialog');
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const cs = getComputedStyle(p);
    const scrolls = /(auto|scroll|overlay)/.test(cs.overflowY) || /(auto|scroll|overlay)/.test(cs.overflowX);
    if (scrolls && cs.position !== 'static') return p;
    if (p === dlg) break;
  }
  return dlg ?? document.body;
}

function place(forceSnap = false): void {
  if (frame) {
    cancelAnimationFrame(frame);
    frame = 0;
  }
  const el = field;
  if (!el || document.activeElement !== el || el.disabled) return hide();
  const start = el.selectionStart;
  if (start === null || start !== el.selectionEnd) return hide();
  const host = findHost(el);
  if (caret.parentElement !== host) {
    host.append(caret);
    last = { x: NaN, y: NaN };
  }
  const { x, y, h } = measure(el, start);
  // Outside the visible part of a scrolled field: no caret rather than one floating over the border.
  const clipped = x < 0 || x > el.clientWidth + 2 || y < -2 || y + h > el.offsetHeight + 2;
  let left: number;
  let top: number;
  // In a dialog the caret lives inside it, so it is placed in the dialog's own layout: that stays
  // right while the dialog is still tilting and scaling in, and the caret rides along with it.
  const at = host.tagName === 'DIALOG' ? within(el, host) : null;
  if (at) {
    left = at.x + x;
    top = at.y + y;
  } else {
    const rect = el.getBoundingClientRect();
    left = rect.left + x;
    top = rect.top + y;
    if (host !== document.body) {
      const hr = host.getBoundingClientRect();
      left += host.scrollLeft - hr.left - host.clientLeft;
      top += host.scrollTop - hr.top - host.clientTop;
    }
  }
  caret.style.position = host === document.body ? 'fixed' : 'absolute';
  caret.style.height = `${h}px`;
  caret.classList.toggle('hidden', clipped);
  // Something around the field is still moving (a dialog opening, a page arriving): follow it every
  // frame, without the glide, until it settles.
  const settling = animating(el);
  if (settling) frame = requestAnimationFrame(() => place(false));
  const jump = Math.hypot(left - last.x, top - last.y);
  const snap = forceSnap || Number.isNaN(jump) || jump > 240 || reduced.matches || settling || following;
  following = settling;
  caret.classList.toggle('snap', snap);
  caret.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  if (!snap && jump > 0.5) {
    // A trail the length of the move, blurred and fading: reads as motion blur on the glide.
    caret.classList.remove('moving');
    void caret.offsetWidth;
    caret.classList.add('moving');
    // The trail hangs off the caret's right edge and points back the way it came.
    const w = Math.min(jump, 60);
    caret.style.setProperty('--trail-w', `${w}px`);
    caret.style.setProperty('--trail-x', `${left >= last.x ? 0 : w - 2}px`);
  }
  // Typing keeps it solid; it starts breathing again once the hands stop.
  caret.classList.remove('idle');
  window.clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => caret.classList.add('idle'), 520);
  last = { x: left, y: top };
}
let idleTimer = 0;
let following = false;

// The field's place in the host's own (untransformed) layout, or null when the host is not one of
// its offset parents.
function within(el: HTMLElement, host: HTMLElement): { x: number; y: number } | null {
  let x = 0;
  let y = 0;
  let n: HTMLElement = el;
  while (n !== host) {
    x += n.offsetLeft;
    y += n.offsetTop;
    const parent = n.offsetParent as HTMLElement | null;
    if (!parent) return null;
    if (parent !== host) {
      x += parent.clientLeft;
      y += parent.clientTop;
    }
    n = parent;
  }
  for (let a = el.parentElement; a && a !== host; a = a.parentElement) {
    x -= a.scrollLeft;
    y -= a.scrollTop;
  }
  return { x, y };
}

// Whether a finite animation is running on the field or anything holding it.
function animating(el: Element): boolean {
  for (const a of document.getAnimations()) {
    if (a.playState !== 'running' || !(a.effect instanceof KeyframeEffect)) continue;
    const target = a.effect.target;
    if (!target || !target.contains(el)) continue;
    if (Number.isFinite(Number(a.effect.getComputedTiming().endTime))) return true;
  }
  return false;
}

function hide(): void {
  // idle/moving animations override the hidden rule's opacity; stop them so nothing keeps blinking.
  caret.classList.remove('idle', 'moving');
  caret.classList.add('hidden', 'snap');
  caret.style.transform = '';
  if (caret.parentElement !== document.body) {
    caret.style.position = 'fixed';
    document.body.append(caret);
  }
  last = { x: NaN, y: NaN };
}

const schedule = () => {
  if (!frame) frame = requestAnimationFrame(() => place(false));
};

const onScroll = (e: Event) => {
  if (!field) return;
  // When the caret's own scroll host moves, the browser compositor scrolls the caret natively in
  // lockstep with the field — no repositioning or transition needed.
  if (e.target === caret.parentElement) return;
  // Inner field scroll (textarea / horizontal input) or unpositioned ancestor scroll: snap immediately.
  place(true);
};

const onResize = () => {
  if (field) place(true);
};

export function initCaret(): void {
  caret = document.createElement('div');
  caret.className = 'smooth-caret hidden snap';
  caret.setAttribute('aria-hidden', 'true');
  mirror = document.createElement('div');
  mirror.className = 'caret-mirror';
  mirror.setAttribute('aria-hidden', 'true');
  document.body.append(caret, mirror);

  document.addEventListener('focusin', (e) => {
    const el = e.target as Element;
    if (!el.matches?.(FIELDS)) return;
    field?.classList.remove('caret-smooth');
    field = el as HTMLInputElement | HTMLTextAreaElement;
    field.classList.add('caret-smooth');
    last = { x: NaN, y: NaN };
    schedule();
  });
  document.addEventListener('focusout', (e) => {
    if (e.target !== field) return;
    field?.classList.remove('caret-smooth');
    field = null;
    hide();
  });
  document.addEventListener('selectionchange', schedule);
  for (const type of ['input', 'keydown', 'keyup', 'pointerup', 'compositionupdate']) document.addEventListener(type, schedule, true);
  document.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onResize);
}
