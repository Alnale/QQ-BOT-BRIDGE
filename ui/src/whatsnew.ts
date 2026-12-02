// The update card: after the app has updated itself (or been replaced by a newer exe), the first time
// the window opens it shows what changed since the version the user last saw (changelog.ts). The host
// keeps that version in data\ui.json (seenVersion) and reports it in every host state; closing the card
// tells it the current one. A first run shows the intro instead and only notes the version. 设置 ›
// 软件更新 opens the card again for the version running.
//
// The card is a slab of glass with all three themes inside it, folded together like marbled paint
// (marble.ts); the light slides over the liquid as the card tilts.
// It is 3D: it leans toward the pointer (and breathes when the pointer is away) on a spring, has a
// thickness (stacked edge layers that show on the side turned away), an iridescent rim, a glare that
// follows the tilt, and its words float above the liquid at two depths (parallax).
// It arrives as a drop of the liquid that swells into the card, and leaves by draining: the liquid
// spirals into the middle while the card gathers back into a drop and is gone.
// The motion is transforms, a filter and the border radius; the glass sheet is never faded on its own,
// and there are no clip-paths (WebView2 156). Driven in the real exe without a crash.

import { post } from './bridge.ts';
import { releasesBetween, parseVersion, compareVersions } from './changelog.ts';
import { decode } from './glitch.ts';
import { marble, marbleLook, type MarbleLook } from './marble.ts';
import { EASE_OUT, reduced } from './motion.ts';
import type { HostState } from './types.ts';
import { h, load } from './util.ts';

const EDGES = 5; // layers stacked behind the card for its thickness

interface Open {
  root: HTMLElement;
  look: MarbleLook;
  stage: HTMLElement;
  version: string;
  closing: boolean;
  stop(): void;
}
let open: Open | null = null;

// Shows what changed in `current` (and every version after `since`, newest first).
export function showWhatsNew(current: string, since: string | null): void {
  if (open) return;
  const still = reduced.matches;
  const releases = releasesBetween(since, current);
  const ver = `v${parseVersion(current)?.join('.') ?? current.replace(/^v/, '')}`;
  const canvas = h('canvas', { 'aria-hidden': 'true' });
  const versionEl = h('div', { class: 'whatsnew-version' }, ver);
  const from = parseVersion(since);
  const sub = from ? `已从 v${from.join('.')} 自动更新` : '已更新到这个版本';
  const hero = h(
    'header',
    { class: 'whatsnew-hero' },
    h('div', { class: 'whatsnew-chip' }, h('span', { class: 'whatsnew-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), '更新完成'),
    versionEl,
    h('div', { class: 'whatsnew-sub' }, sub),
  );
  const list = h(
    'div',
    { class: 'whatsnew-body' },
    ...(releases.length
      ? releases.map((r) =>
          h(
            'section',
            { class: 'whatsnew-release' },
            h('h3', null, h('span', { class: 'whatsnew-tag' }, `v${r.version}`), r.title),
            h('ul', null, ...r.items.map((it) => h('li', null, it))),
          ),
        )
      : [h('p', { class: 'whatsnew-none' }, '这个版本带来了一些改进和修复。')]),
  );
  const ok = h('button', { class: 'primary', type: 'button', onclick: () => close() }, '开始使用');
  const foot = h('footer', { class: 'whatsnew-foot' }, ok);
  const card = h('div', { class: 'whatsnew-card' }, canvas, h('div', { class: 'whatsnew-glare', 'aria-hidden': 'true' }), hero, list, foot);
  const edges = Array.from({ length: EDGES }, (_, i) => h('div', { class: 'whatsnew-edge', 'aria-hidden': 'true', style: `--i:${(i + 1) / EDGES}` }));
  const tilt = h('div', { class: 'whatsnew-tilt' }, ...edges.reverse(), card);
  const stage = h('div', { class: 'whatsnew-stage' }, tilt);
  const scrim = h('div', { class: 'whatsnew-scrim', onclick: () => close() });
  const root = h('div', { class: 'whatsnew', id: 'whatsnew', role: 'dialog', 'aria-modal': 'true', 'aria-label': `QQ Bot ${ver} 更新内容` }, scrim, stage);
  document.body.append(root);
  const field = marble(canvas, card);

  // the lean, on a slightly loose spring (degrees), and the look of the liquid
  const look = marbleLook();
  look.open = still ? 1 : 0;
  let rx = 0;
  let ry = 0;
  let vx = 0;
  let vy = 0;
  let aim: [number, number] | null = null; // the pointer over the card, -1..1
  const onPtr = (e: PointerEvent) => {
    const r = card.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * 2 - 1;
    const py = ((e.clientY - r.top) / r.height) * 2 - 1;
    aim = Math.abs(px) <= 1.25 && Math.abs(py) <= 1.25 ? [Math.max(-1, Math.min(1, px)), Math.max(-1, Math.min(1, py))] : null;
  };
  addEventListener('pointermove', onPtr, { passive: true });
  const t0 = performance.now();
  let last = t0;
  let raf = 0;
  const frame = (now: number) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const sec = (now - t0) / 1000;
    look.t += dt;
    if (!still) {
      const closing = open?.closing ?? true;
      // toward the pointer, or a slow breath when it is away (and level while it drains)
      const tx = closing ? 0 : aim ? -aim[1] * 9 : Math.sin(sec * 0.7) * 2.6;
      const ty = closing ? 0 : aim ? aim[0] * 12 : Math.cos(sec * 0.5) * 3.6;
      const k = 70;
      const c = 11; // a little under critical: it settles with one soft overshoot
      vx += (k * (tx - rx) - c * vx) * dt;
      vy += (k * (ty - ry) - c * vy) * dt;
      rx += vx * dt;
      ry += vy * dt;
      tilt.style.transform = `perspective(1100px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
      tilt.style.setProperty('--rx', rx.toFixed(2));
      tilt.style.setProperty('--ry', ry.toFixed(2));
      look.open = Math.min(1, sec / 1.15);
      look.open = 1 - (1 - look.open) ** 3;
    }
    look.tilt = [ry / 12, rx / 9];
    field?.draw(look);
    if (!still) raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);

  open = {
    root,
    look,
    stage,
    version: ver,
    closing: false,
    stop() {
      cancelAnimationFrame(raf);
      removeEventListener('pointermove', onPtr);
      field?.stop();
    },
  };
  document.addEventListener('keydown', onKey, true);
  ok.focus({ preventScroll: true });

  if (still) return;
  // a drop of the liquid swells into the card
  scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500, easing: EASE_OUT });
  stage.animate(
    [
      { transform: 'perspective(1200px) translateY(40px) rotate(-120deg) rotateX(22deg) scale(.07)', offset: 0 },
      { transform: 'perspective(1200px) translateY(-6px) rotate(4deg) rotateX(-3deg) scale(1.025)', offset: 0.55 },
      { transform: 'perspective(1200px) translateY(0px) rotate(-1deg) rotateX(1deg) scale(.995)', offset: 0.78 },
      { transform: 'perspective(1200px) translateY(0px) rotate(0deg) rotateX(0deg) scale(1)', offset: 1 },
    ],
    { duration: 980, easing: 'cubic-bezier(.2,.75,.25,1)' },
  );
  for (const el of [card, ...edges])
    el.animate([{ borderRadius: '50%' }, { borderRadius: '50%', offset: 0.12 }, { borderRadius: 'var(--r-sheet)' }], {
      duration: 720,
      easing: 'cubic-bezier(.3,.6,.3,1)',
    });
  for (const [el, delay] of [[hero, 260], [list, 360], [foot, 460]] as const)
    el.animate([{ filter: 'blur(10px)', transform: 'translateY(14px) scale(.97)' }, { filter: 'blur(0)', transform: 'none' }], {
      duration: 640,
      delay,
      easing: EASE_OUT,
      fill: 'backwards',
      composite: 'add',
    });
  decode(versionEl, 700, 380);
  list.querySelectorAll<HTMLElement>('h3, li').forEach((el, i) =>
    el.animate([{ transform: 'translateY(8px)', filter: 'blur(5px)', color: 'transparent' }, { transform: 'none', filter: 'blur(0)' }], {
      duration: 520,
      delay: 480 + i * 50,
      easing: EASE_OUT,
      fill: 'backwards',
    }),
  );
}

function onKey(e: KeyboardEvent): void {
  if (!open || open.closing) return;
  if (e.key === 'Escape' || e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    close();
  } else if (e.key === 'Tab') {
    e.preventDefault(); // one button: focus stays on it
  } else if (e.key === 'F1' || (e.ctrlKey && /^[1-6]$/.test(e.key))) {
    e.preventDefault();
    e.stopPropagation();
  }
}

// Drains away: the card levels out and winds back a touch, then spins down as one piece, frame, edge
// and liquid together (the liquid turning a little faster in the middle), gathering into a drop that
// shrinks to nothing as the scrim clears.
function close(): void {
  if (!open || open.closing) return;
  const o = open;
  o.closing = true;
  document.removeEventListener('keydown', onKey, true);
  post({ kind: 'seen-version', version: o.version });
  const done = () => {
    o.stop();
    o.root.remove();
    if (open === o) open = null;
  };
  if (reduced.matches) return done();
  const D = 820;
  const { look } = o;
  const t0 = performance.now();
  const drain = (now: number) => {
    if (open !== o) return;
    const u = Math.min(1, (now - t0) / (D * 0.9));
    look.close = u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
    if (u < 1) requestAnimationFrame(drain);
  };
  requestAnimationFrame(drain);
  const card = o.root.querySelector<HTMLElement>('.whatsnew-card')!;
  const edges = o.root.querySelectorAll<HTMLElement>('.whatsnew-edge');
  const scrim = o.root.querySelector<HTMLElement>('.whatsnew-scrim')!;
  for (const el of o.root.querySelectorAll<HTMLElement>('.whatsnew-hero, .whatsnew-body, .whatsnew-foot'))
    el.animate([{ filter: 'blur(0)', transform: 'none' }, { filter: 'blur(12px)', transform: 'scale(.94)' }], {
      duration: 300,
      easing: 'cubic-bezier(.4,0,.6,1)',
      fill: 'forwards',
      composite: 'add',
    });
  for (const el of [card, ...edges])
    el.animate([{ borderRadius: 'var(--r-sheet)' }, { borderRadius: 'var(--r-sheet)', offset: 0.25 }, { borderRadius: '50%', offset: 0.7 }, { borderRadius: '50%' }], {
      duration: D,
      easing: 'cubic-bezier(.45,0,.55,1)',
      fill: 'forwards',
    });
  scrim.animate([{ opacity: 1 }, { opacity: 1, offset: 0.2 }, { opacity: 0 }], { duration: D, easing: 'cubic-bezier(.45,0,.55,1)', fill: 'forwards' });
  o.stage
    .animate(
      [
        // the same functions in every frame, so the turn interpolates as a turn (not a matrix)
        { transform: 'perspective(1200px) translateY(0px) rotate(0deg) rotateX(0deg) scale(1)', offset: 0 },
        { transform: 'perspective(1200px) translateY(-8px) rotate(-4deg) rotateX(0deg) scale(1.02)', offset: 0.2, easing: 'cubic-bezier(.5,0,.75,.25)' },
        { transform: 'perspective(1200px) translateY(8px) rotate(85deg) rotateX(8deg) scale(.34)', offset: 0.7, easing: 'cubic-bezier(.3,0,.6,1)' },
        { transform: 'perspective(1200px) translateY(14px) rotate(240deg) rotateX(12deg) scale(.001)', offset: 1 },
      ],
      { duration: D, fill: 'forwards' },
    )
    .finished.then(done, done);
}

export function isWhatsNewOpen(): boolean {
  return open !== null;
}

// Called with each host state: the first one decides whether the card is due.
let decided = false;
export function checkWhatsNew(s: HostState, introOpen: boolean): void {
  if (decided) return;
  decided = true;
  const current = parseVersion(s.version);
  if (!current) return;
  const ver = `v${current.join('.')}`;
  const seen = parseVersion(s.seenVersion);
  const knownUser = !!s.introDone || load('intro') === 'done';
  // a first run (the intro shows instead), a version already seen, or an older exe started again
  if ((!seen && !knownUser) || introOpen || (seen && compareVersions(seen, current) >= 0)) {
    if (!seen || compareVersions(seen, current) !== 0) post({ kind: 'seen-version', version: ver });
    return;
  }
  // let the window arrive first
  setTimeout(() => showWhatsNew(ver, s.seenVersion || null), 900);
}

// The desktop tests put it away at once.
(window as unknown as { qqbotSkipWhatsNew: () => void }).qqbotSkipWhatsNew = () => close();
