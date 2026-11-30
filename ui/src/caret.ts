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

let field: HTMLInputElement | HTMLTextAreaElement | null = null;
let caret: HTMLDivElement;
let mirror: HTMLDivElement;
let frame = 0;
let last = { x: NaN, y: NaN };

function measure(el: HTMLInputElement | HTMLTextAreaElement, pos: number): { x: number; y: number; h: number } {
  const cs = getComputedStyle(el);
  const s = mirror.style;
  for (const k of COPY) s[k] = cs[k];
  const area = el instanceof HTMLTextAreaElement;
  s.whiteSpace = area ? 'pre-wrap' : 'pre';
  s.overflowWrap = area ? 'break-word' : 'normal';
  s.height = 'auto';
  if (!area) s.width = 'auto';
  mirror.textContent = el.value.slice(0, pos);
  const mark = document.createElement('span');
  mark.textContent = el.value.slice(pos) || '.';
  mirror.append(mark);
  const fontSize = parseFloat(cs.fontSize);
  const lh = cs.lineHeight === 'normal' ? fontSize * 1.35 : parseFloat(cs.lineHeight);
  const h = Math.round(Math.min(lh, fontSize * 1.45));
  // offsetLeft/Top count from the mirror's padding edge; the field's own border sits outside that.
  const x = mark.offsetLeft + el.clientLeft - el.scrollLeft;
  let y: number;
  if (area) y = mark.offsetTop + el.clientTop - el.scrollTop + (lh - h) / 2;
  else y = (el.offsetHeight - h) / 2; // single line fields centre their text
  return { x, y, h };
}

function place(): void {
  frame = 0;
  const el = field;
  if (!el || document.activeElement !== el || el.disabled) return hide();
  const start = el.selectionStart;
  if (start === null || start !== el.selectionEnd) return hide();
  const host = el.closest('dialog') ?? document.body;
  if (caret.parentElement !== host) {
    host.append(caret);
    last = { x: NaN, y: NaN };
  }
  const { x, y, h } = measure(el, start);
  const rect = el.getBoundingClientRect();
  // Outside the visible part of a scrolled field: no caret rather than one floating over the border.
  const clipped = x < 0 || x > el.clientWidth + 2 || y < -2 || y + h > el.offsetHeight + 2;
  let left = rect.left + x;
  let top = rect.top + y;
  if (host !== document.body) {
    const hr = host.getBoundingClientRect();
    left += host.scrollLeft - hr.left - host.clientLeft;
    top += host.scrollTop - hr.top - host.clientTop;
  }
  caret.style.position = host === document.body ? 'fixed' : 'absolute';
  caret.style.height = `${h}px`;
  caret.classList.toggle('hidden', clipped);
  const jump = Math.hypot(left - last.x, top - last.y);
  const snap = Number.isNaN(jump) || jump > 240 || reduced.matches;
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

function hide(): void {
  caret.classList.add('hidden');
}

const schedule = () => {
  if (!frame) frame = requestAnimationFrame(place);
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
  document.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
}
