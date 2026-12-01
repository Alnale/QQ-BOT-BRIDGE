// Liquid glass pours out of the "?" button and drains back into it. The drop cuts the outgoing
// image on a canvas so the live destination shows through as the outline moves.

import { fadeHelpCover, makeHelpCover, paintHelpFrame } from './help-cover.ts';
const SAMPLES = 72;

// ripple modes round the rim: lobes, weight, angular drift (rad/s), phase
const MODES: [number, number, number, number][] = [
  [2, 0.34, -1.3, 0.4],
  [3, 0.5, 2.2, 1.9],
  [5, 0.3, -3.4, 4.1],
  [7, 0.17, 4.8, 2.6],
  [11, 0.07, -6.5, 5.3],
];
const MODE_SUM = MODES.reduce((s, m) => s + m[1], 0);

// broad lobes the liquid spills out in: they swell while it spreads, slosh slowly, and even out as
// it settles, so the front is never a plain circle
const LOBES: [number, number, number, number][] = [
  [2, 0.3, -0.5, 1.1],
  [3, 0.5, 0.8, 4.0],
  [4, 0.32, -1.1, 2.2],
  [5, 0.2, 1.5, 5.6],
];
const LOBE_SUM = LOBES.reduce((s, m) => s + m[1], 0);

// CSS-style cubic-bezier timing function.
export function bezier(x1: number, y1: number, x2: number, y2: number): (u: number) => number {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sx = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sy = (t: number) => ((ay * t + by) * t + cy) * t;
  const dx = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
  return (u) => {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    let t = u;
    for (let i = 0; i < 8; i++) {
      const e = sx(t) - u;
      const d = dx(t);
      if (Math.abs(e) < 1e-6 || Math.abs(d) < 1e-6) break;
      t -= e / d;
    }
    if (!(t >= 0 && t <= 1) || Math.abs(sx(t) - u) > 1e-4) {
      let lo = 0;
      let hi = 1;
      t = u;
      for (let i = 0; i < 30; i++) {
        if (sx(t) < u) lo = t;
        else hi = t;
        t = (lo + hi) / 2;
      }
    }
    return sy(t);
  };
}

// enter: a slow welling-up in the button, then a flood that settles softly
const POUR = bezier(0.32, 0, 0.12, 1);
// leave: clings, drains, then eases into the button
const DRAIN = bezier(0.4, 0, 0.24, 1);

interface Shape {
  cx: number;
  cy: number;
  r: number;
  ripple: number; // px
  stretch: number; // 0..~.3, bulge toward the direction of travel
  lobes: number; // 0..~.2, relative depth of the spill lobes
  heading: number; // rad, the direction of travel
  t: number; // s
}

function outline(s: Shape): { pts: Float64Array; min: number } {
  const pts = new Float64Array(SAMPLES * 2);
  let min = Infinity;
  const ripple = Math.min(s.ripple, s.r * 0.2);
  for (let i = 0; i < SAMPLES; i++) {
    const a = (i / SAMPLES) * Math.PI * 2;
    const c = Math.cos(a - s.heading);
    let l = 0;
    for (const [k, amp, drift, phase] of LOBES) l += amp * Math.sin(k * a + phase + drift * s.t);
    let r = s.r * (1 + s.stretch * (c > 0 ? c * c : c * 0.28) + (s.lobes * l) / LOBE_SUM);
    let w = 0;
    for (const [k, amp, drift, phase] of MODES) w += amp * Math.sin(k * a + phase + drift * s.t);
    r += (ripple * w) / MODE_SUM;
    r = Math.max(r, s.r * 0.5);
    if (r < min) min = r;
    pts[i * 2] = s.cx + r * Math.cos(a);
    pts[i * 2 + 1] = s.cy + r * Math.sin(a);
  }
  return { pts, min };
}

// A closed Catmull-Rom spline through the samples, as cubic Béziers.
export function pathOf(pts: Float64Array): string {
  const n = pts.length / 2;
  const x = (i: number) => pts[((i + n) % n) * 2];
  const y = (i: number) => pts[((i + n) % n) * 2 + 1];
  const f = (v: number) => v.toFixed(1);
  let d = `M${f(x(0))} ${f(y(0))}`;
  for (let i = 0; i < n; i++) {
    const c1x = x(i) + (x(i + 1) - x(i - 1)) / 6;
    const c1y = y(i) + (y(i + 1) - y(i - 1)) / 6;
    const c2x = x(i + 1) - (x(i + 2) - x(i)) / 6;
    const c2y = y(i + 1) - (y(i + 2) - y(i)) / 6;
    d += `C${f(c1x)} ${f(c1y)} ${f(c2x)} ${f(c2y)} ${f(x(i + 1))} ${f(y(i + 1))}`;
  }
  return `${d}Z`;
}

function opaque(name: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (v.startsWith('#')) return v;
  const m = v.match(/[\d.]+/g)?.map(Number) ?? [120, 90, 255];
  return `rgb(${m[0] ?? 0},${m[1] ?? 0},${m[2] ?? 0})`;
}

// ---- the meniscus ----

const COLOR_NAMES = ['--aurora-1', '--aurora-2', '--aurora-3', '--aurora-4', '--aurora-1'];

function drawRim(ctx: CanvasRenderingContext2D, s: Shape, path: Path2D, colors: string[]): void {
  const a = s.t * 0.9 + 0.6;
  const dx = Math.cos(a) * s.r;
  const dy = Math.sin(a) * s.r;
  const tint = ctx.createLinearGradient(s.cx - dx, s.cy - dy, s.cx + dx, s.cy + dy);
  for (const [i, color] of colors.entries()) tint.addColorStop(i / (colors.length - 1), color);
  ctx.strokeStyle = tint;
  ctx.lineJoin = 'round';
  for (const [width, opacity] of [[18, 0.09], [8, 0.22], [1.6, 0.9]]) {
    ctx.globalAlpha = opacity;
    ctx.lineWidth = width;
    ctx.stroke(path);
  }
  const highlight = ctx.createRadialGradient(s.cx - s.r * 0.7, s.cy - s.r * 0.7, 0, s.cx - s.r * 0.7, s.cy - s.r * 0.7, Math.max(8, s.r * 0.8));
  highlight.addColorStop(0, '#fff');
  highlight.addColorStop(1, '#fff0');
  ctx.globalAlpha = 1;
  ctx.strokeStyle = highlight;
  ctx.lineWidth = 2.2;
  ctx.stroke(path);
}

// ---- the flow ----

export interface DropOptions {
  dir: 1 | -1; // 1 pours out (open), -1 drains back (close)
  origin?: DOMRect; // the "?" button
  frame: HTMLImageElement;
  onStart: () => void; // after the first frame's state is in place
}

export function playDrop(o: DropOptions): Promise<void> {
  const ctx = makeHelpCover();
  if (!ctx) {
    o.onStart();
    return Promise.resolve();
  }

  const W = innerWidth;
  const H = innerHeight;
  const ox = o.origin ? o.origin.left + o.origin.width / 2 : 34;
  const oy = o.origin ? o.origin.top + o.origin.height / 2 : 34;
  const r0 = o.origin ? Math.max(12, Math.min(o.origin.width, o.origin.height) / 2) : 18;
  const mx = W / 2;
  const my = H / 2;
  // spread out it just covers the window: draining starts at the window's edge at once (pouring
  // overshoots a little and stops as soon as every corner is under the liquid)
  const rEnd = Math.hypot(W, H) / 2 + (o.dir > 0 ? 150 : 16);
  const heading = Math.atan2(my - oy, mx - ox) + (o.dir > 0 ? 0 : Math.PI);
  const corners = [
    [0, 0],
    [W, 0],
    [0, H],
    [W, H],
  ];
  const duration = o.dir > 0 ? 860 : 760;
  const ease = o.dir > 0 ? POUR : DRAIN;
  const rLast = o.dir > 0 ? rEnd : r0 * 0.4;

  const colors = COLOR_NAMES.map(opaque);
  const t0 = performance.now();
  let last = t0;
  let prevR = o.dir > 0 ? r0 : rEnd;
  let ripple = 0;
  let stretch = 0;
  const seed = Math.random() * 40;

  const frame = (now: number): Shape => {
    const u = Math.min(1, (now - t0) / duration);
    const dt = Math.max(1 / 240, (now - last) / 1000);
    last = now;
    const p = ease(u); // 0 at the button, 1 spread over the window
    const k = o.dir > 0 ? p : 1 - p;
    const r = o.dir > 0 ? r0 + (rEnd - r0) * k : rLast + (rEnd - rLast) * k;
    const cx = ox + (mx - ox) * k;
    const cy = oy + (my - oy) * k;
    const speed = Math.abs(r - prevR) / dt;
    prevR = r;
    // fast attack, slow release: the rim keeps rippling a moment after the front has slowed
    const rTarget = Math.min(64, speed * 0.015);
    ripple += (rTarget - ripple) * Math.min(1, dt * (rTarget > ripple ? 16 : 3.6));
    const sTarget = Math.min(0.32, speed / 9000);
    stretch += (sTarget - stretch) * Math.min(1, dt * (sTarget > stretch ? 12 : 4));
    // lobes are deepest mid-way, while the liquid is still finding its way across the window
    const lobes = 0.2 * Math.pow(Math.sin(Math.PI * Math.min(1, k * 1.08)), 0.8);
    return { cx, cy, r, ripple, stretch, lobes, heading, t: seed + (now - t0) / 1000 };
  };

  const paint = (s: Shape): number => {
    const { pts, min } = outline(s);
    const path = new Path2D(pathOf(pts));
    paintHelpFrame(ctx, o.frame, W, H, o.dir, path);
    drawRim(ctx, s, path, colors);
    return min;
  };

  // Place the outgoing image before rendering the destination.
  if (o.dir > 0) paint(frame(t0));
  else paintHelpFrame(ctx, o.frame, W, H, o.dir);
  o.onStart();

  return new Promise((resolve) => {
    const step = (now: number) => {
      const u = Math.min(1, (now - t0) / duration);
      const s = frame(now);
      const min = paint(s);

      if (o.dir > 0) {
        const reach = Math.max(...corners.map(([x, y]) => Math.hypot(x - s.cx, y - s.cy)));
        if (min > reach + 2 || u >= 1) {
          ctx.canvas.remove();
          resolve();
          return;
        }
      } else if (u >= 1) {
        void fadeHelpCover(ctx, 120).then(resolve);
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}
