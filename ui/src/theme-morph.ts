// A change of theme in the main window, as one event that crosses it (theme.ts asks for it).
// The light behind the glass is torn open from the point the theme was picked at and the new world
// bursts out of it behind a ragged, glowing front (aurora.ts auroraMorph). The glass keeps time with
// that front: every element on screen is stamped with the moment the front reaches it (--morph-at,
// read by the transition rules under :root.theme-morphing in style.css), so the new colours run
// across the window as a wave from the same point instead of changing everywhere at once.
// Only colours move (and gradients and frost, which change in a step when the front arrives): no
// snapshots, no clip-paths, no opacity, so none of the patterns that crash WebView2 156 are in play.
// And no transforms on anything holding text: Chromium draws transformed text on a layer of its own
// and draws it again, crisp, when the transform ends, so the words would visibly re-render as each
// animation finished.
// Text colour is inherited, and that needs care. Most text has no colour of its own: it takes its
// container's, which takes its container's. In WebView2 a colour transition on such an element is
// cancelled and started again, from the old colour, each time an ancestor's own transition starts or
// ends; so titles turned, turned back, and turned again a second later. While the wave runs every
// element therefore holds its own colour and text shadow (pin), the values the theme gives it, and
// nothing on screen inherits them.

import { auroraMorph, morphArrival } from './aurora.ts';
import { setThemeMorph } from './theme.ts';

// how long an element's colours take to turn once the front reaches it (style.css matches it)
const TURN = 0.45;

// inherited properties held on each element while the wave runs (see the top)
const PINNED = ['color', 'text-shadow'] as const;
const KEY = { color: 'color', 'text-shadow': 'textShadow' } as const;

let stamped: HTMLElement[] = [];
let timer = 0;

function clear(): void {
  clearTimeout(timer);
  // in the same frame as the class goes, and to the values they already show: nothing repaints
  for (const el of stamped) {
    el.style.removeProperty('--morph-at');
    for (const p of PINNED) el.style.removeProperty(p);
  }
  stamped = [];
  document.documentElement.classList.remove('theme-morphing');
}

// The moment the front reaches a box: a little after it first touches the box, so a large sheet
// turns while the front is crossing it, not before. Only a little (at most 35px further): everything
// inside a box waits for it (see morph), so a large one must not hold its contents back.
function arrival(r: DOMRect, ox: number, oy: number, rmax: number): number {
  const nx = Math.min(Math.max(ox, r.left), r.right);
  const ny = Math.min(Math.max(oy, r.top), r.bottom);
  const near = Math.hypot(nx - ox, ny - oy);
  const far = Math.hypot(Math.max(Math.abs(r.left - ox), Math.abs(r.right - ox)), Math.max(Math.abs(r.top - oy), Math.abs(r.bottom - oy)));
  return morphArrival((near + Math.min(far - near, 160) * 0.22) / innerHeight, rmax);
}

// Pin every element's inherited properties to its value in the new theme. Run right after the theme
// changed: an element whose value changed has just started its transition, and the end of that
// transition is the value; one that did not change shows it already. Reads all, then writes all, so
// the style is worked out once.
function pin(els: HTMLElement[]): void {
  const values = els.map((el) => {
    const cs = getComputedStyle(el);
    const v: Record<string, string> = {};
    for (const p of PINNED) v[p] = cs.getPropertyValue(p);
    for (const a of el.getAnimations()) {
      if (!(a instanceof CSSTransition) || !(a.transitionProperty in KEY) || !(a.effect instanceof KeyframeEffect)) continue;
      const frames = a.effect.getKeyframes();
      const end = frames[frames.length - 1]?.[KEY[a.transitionProperty as keyof typeof KEY]];
      if (typeof end === 'string') v[a.transitionProperty] = end;
    }
    return v;
  });
  els.forEach((el, i) => {
    for (const p of PINNED) el.style.setProperty(p, values[i][p], 'important');
  });
}

// Every element that is on screen, skipping whole subtrees that are not (the hidden pages) and the
// light itself.
function visible(): HTMLElement[] {
  const out: HTMLElement[] = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) => {
      const el = n as Element;
      if (el.classList.contains('aurora') || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return NodeFilter.FILTER_REJECT;
      if (!el.getClientRects().length) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n instanceof HTMLElement || n instanceof SVGElement) out.push(n as HTMLElement);
  return out;
}

function morph(apply: () => void, from?: { x: number; y: number }): boolean {
  const ox = from?.x ?? innerWidth / 2;
  const oy = from?.y ?? innerHeight / 2;
  const root = document.documentElement;
  let last = 0;
  const ran = auroraMorph(ox, oy, (rmax) => {
    clear();
    // stamp everything before the theme changes, so the change itself starts every transition
    const els = visible();
    const rects = els.map((el) => el.getBoundingClientRect());
    // never before anything it sits in (els is in document order, so a parent is stamped first): text
    // whose own turn ended before its container's would fall back to inheriting the container's colour,
    // still the old one while the container waits, and turn a second time, visibly, when it went
    const times = new Map<Element, number>();
    els.forEach((el, i) => {
      const up = el.parentElement ? times.get(el.parentElement) : undefined;
      const at = Math.max(arrival(rects[i], ox, oy, rmax), up ?? 0);
      times.set(el, at);
      last = Math.max(last, at);
      el.style.setProperty('--morph-at', `${at.toFixed(3)}s`);
    });
    stamped = els;
    root.classList.add('theme-morphing');
    apply();
    pin(els);
  });
  if (!ran) return false;
  timer = window.setTimeout(clear, (last + TURN) * 1000 + 120);
  return true;
}

export function initThemeMorph(): void {
  setThemeMorph(morph);
}
