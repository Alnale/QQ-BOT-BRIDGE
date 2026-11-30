// The window's motion language, treated like film editing: pages change by a cut (the outgoing shot
// recedes into depth, letterbox bars snap in, the incoming shot dollies forward and its title types
// itself in), controls answer the pointer with light and a sprung press, text that changes or streams
// in resolves out of a fast gaussian blur, and dialogs / toasts open and close instead of popping.
// Everything here yields to prefers-reduced-motion.

export const reduced = matchMedia('(prefers-reduced-motion: reduce)');

export const EASE_OUT = 'cubic-bezier(.16,1,.3,1)'; // expo out: settles like a dolly stopping
export const EASE_IN = 'cubic-bezier(.7,0,.84,0)';
export const EASE_INOUT = 'cubic-bezier(.76,0,.24,1)';
export const SPRING = 'cubic-bezier(.34,1.56,.64,1)';

const still = () => reduced.matches;

// ---- blur-in text ----

// Resolves an element out of a quick blur, the way a focus pull lands.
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

// Text that the pages rewrite in place (status lines, counts, badges) blurs in when it really changes.
const WATCHED = '.msg, #botText, .status-detail, .library-summary, .hint, .target, .badge, .chip, .facts dd';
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

// ---- the cut between pages ----

let cutSeq = 0;

function letterbox(stage: HTMLElement): void {
  for (const bar of stage.querySelectorAll<HTMLElement>('.letterbox')) {
    bar.animate(
      [
        { transform: 'scaleY(0)' },
        { transform: 'scaleY(1)', offset: 0.32 },
        { transform: 'scaleY(1)', offset: 0.5 },
        { transform: 'scaleY(0)' },
      ],
      { duration: 760, easing: EASE_INOUT },
    );
  }
  stage.querySelector('.splice')?.animate(
    [{ opacity: 0 }, { opacity: 1, offset: 0.4 }, { opacity: 0 }],
    { duration: 520, easing: 'ease-out' },
  );
}

// Splits a heading into characters once, so its title card can be typed in.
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

export function titleCard(page: HTMLElement, delay = 200): void {
  if (still()) return;
  const heading = page.querySelector<HTMLElement>('.page-head h1, .library-heading h1, .list-head .pane-title');
  if (!heading) return;
  titleChars(heading).forEach((c, i) =>
    c.animate(
      [
        { opacity: 0, filter: 'blur(12px)', transform: 'translateY(.45em) scale(1.15)' },
        { opacity: 1, filter: 'blur(0)', transform: 'none' },
      ],
      { duration: 620, delay: delay + i * 42, easing: EASE_OUT, fill: 'backwards' },
    ),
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
          { opacity: 0, transform: 'translateY(10px)', filter: 'blur(6px)' },
          { opacity: 1, transform: 'none', filter: 'blur(0)' },
        ],
        { duration: 560, delay: delay + i * 30, easing: EASE_OUT, fill: 'backwards' },
      ),
    );
}

const PAGE_PARTS = 'tbody tr, .library-row, .settings > section, .info, .facts > div, .detail-head, .library-item-head, .library-preview, .actionbar';

// dir: +1 moving down the nav, -1 moving up. The outgoing page keeps painting (class "leaving")
// until it has receded, but takes no input.
export function cut(stage: HTMLElement, from: HTMLElement | null, to: HTMLElement, dir: number): void {
  const seq = ++cutSeq;
  for (const p of stage.querySelectorAll<HTMLElement>('.page')) {
    for (const a of p.getAnimations()) if (a.effect && (a.effect as KeyframeEffect).target === p) a.cancel();
    p.classList.remove('leaving');
    if (p !== to) p.classList.remove('active');
  }
  to.classList.add('active');
  if (!from || from === to) {
    if (!still()) {
      to.animate([{ opacity: 0, filter: 'blur(10px)' }, { opacity: 1, filter: 'blur(0)' }], { duration: 700, easing: EASE_OUT });
      titleCard(to, 120);
      stagger(to, PAGE_PARTS, 120);
    }
    return;
  }
  if (still()) {
    to.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
    return;
  }
  const d = dir >= 0 ? 1 : -1;
  from.classList.add('leaving');
  const out = from.animate(
    [
      { transform: 'none', opacity: 1, filter: 'blur(0)', clipPath: 'inset(0 round 0px)' },
      { transform: `translate3d(${-6 * d}%, 0, -280px) rotateY(${10 * d}deg)`, opacity: 0, filter: 'blur(16px)', clipPath: 'inset(3% 2% round 26px)' },
    ],
    { duration: 480, easing: EASE_INOUT, fill: 'forwards' },
  );
  out.onfinish = () => {
    if (seq === cutSeq) from.classList.remove('leaving');
    out.cancel();
  };
  to.animate(
    [
      { transform: `translate3d(${8 * d}%, 0, 200px) rotateY(${-12 * d}deg)`, opacity: 0, filter: 'blur(20px)', clipPath: 'inset(6% 5% round 30px)' },
      { opacity: 1, offset: 0.55 },
      { transform: 'none', opacity: 1, filter: 'blur(0)', clipPath: 'inset(0 round 0px)' },
    ],
    { duration: 720, delay: 110, easing: EASE_OUT, fill: 'backwards' },
  );
  letterbox(stage);
  titleCard(to, 300);
  stagger(to, PAGE_PARTS, 330);
}

// ---- the nav playhead ----

export function movePlayhead(nav: HTMLElement, target: HTMLElement, instant = false): void {
  const head = nav.querySelector<HTMLElement>('.playhead');
  if (!head) return;
  const top = target.offsetTop;
  const height = target.offsetHeight;
  const oldTop = parseFloat(head.style.top);
  const oldHeight = parseFloat(head.style.height) || height;
  head.style.top = `${top}px`;
  head.style.height = `${height}px`;
  if (instant || Number.isNaN(oldTop) || oldTop === top || still()) return;
  // It stretches across the gap first, then its tail catches up: a little elastic, like a scrub.
  const down = top > oldTop;
  head.animate(
    [
      { top: `${oldTop}px`, height: `${oldHeight}px` },
      down
        ? { top: `${oldTop}px`, height: `${top - oldTop + height}px`, offset: 0.45 }
        : { top: `${top}px`, height: `${oldTop - top + oldHeight}px`, offset: 0.45 },
      { top: `${top}px`, height: `${height}px` },
    ],
    { duration: 520, easing: EASE_OUT },
  );
}

// ---- the aperture ----

const IRIS: Record<string, number> = { online: 92, listening: 112, connecting: 128, busy: 128, error: 150, stopped: 174 };

// Six blades, each the circle segment cut off by a chord spanning `span` degrees: the wider the
// span, the closer the chords come to the centre and the smaller the opening.
export function setIris(state: string): void {
  const group = document.getElementById('irisBlades');
  if (!group) return;
  const span = IRIS[state] ?? 150;
  const r = 47;
  const pt = (deg: number) => {
    const a = (deg * Math.PI) / 180;
    return `${(r * Math.cos(a)).toFixed(2)} ${(r * Math.sin(a)).toFixed(2)}`;
  };
  if (!group.childElementCount) {
    for (let i = 0; i < 6; i++) group.append(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
  }
  Array.from(group.children).forEach((blade, i) => {
    const a = i * 60;
    (blade as SVGPathElement).style.setProperty('d', `path("M ${pt(a)} A ${r} ${r} 0 0 1 ${pt(a + span)} Z")`);
  });
  group.style.setProperty('--turn', `${-span / 2}deg`);
}

// ---- pointer feedback ----

const LIT = 'button, tr.row, .library-row, .library-more summary, .library-tabs label, .check';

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
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (still() || e.button !== 0) return;
      const el = (e.target as Element | null)?.closest?.('button:not(:disabled), .library-row') as HTMLElement | null;
      if (!el) return;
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
            { transform: 'scale(0)', opacity: 0.32 },
            { transform: 'scale(1)', opacity: 0 },
          ],
          { duration: 680, easing: EASE_OUT },
        )
        .finished.finally(() => ink.remove());
    },
    { passive: true },
  );
}

// ---- dialogs ----

// showModal / close are wrapped so every dialog, including the ones the pages build, opens out of a
// blur and closes back into one before it leaves the top layer.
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
    if (still()) return;
    this.animate(
      [
        { opacity: 0, transform: 'perspective(900px) translateY(18px) rotateX(9deg) scale(.94)', filter: 'blur(12px)' },
        { opacity: 1, transform: 'none', filter: 'blur(0)' },
      ],
      { duration: 460, easing: EASE_OUT },
    );
  };
  proto.close = function (this: HTMLDialogElement, value?: string) {
    if (!this.open || this.dataset.closing) return;
    if (still()) return nativeClose.call(this, value);
    this.dataset.closing = '1';
    const a = this.animate(
      [
        { opacity: 1, transform: 'none', filter: 'blur(0)' },
        { opacity: 0, transform: 'translateY(8px) scale(.97)', filter: 'blur(8px)' },
      ],
      { duration: 170, easing: EASE_IN, fill: 'forwards' },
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
}
