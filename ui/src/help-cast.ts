// Under 熔流 the Help page is shot into the liquid instead of poured as a drop of glass (help-drop.ts).
//
// Opening: a needle of molten gold fires from the "?" button to the middle of the window (fluid.ts
// needle) and lands with a splash; from the impact a shock front races out (fluid.ts flood), throwing
// the liquid ahead of it, fast at first and slowing as it reaches the corners. Behind it the front
// leaves a mask that the flow carries like ink. The mask is read back from the GPU and traced into
// a separate canvas cover, so its edge is the liquid's own. The live page swaps behind the cover.
// Closing runs it back: the front is sucked in toward the middle, quicker and quicker, and when it has
// closed the gold is drawn back up the needle into the button.
//
import type { Flood } from './aurora.ts';
import { fadeHelpCover, makeHelpCover, paintHelpFrame } from './help-cover.ts';
import { bezier, pathOf, type DropOptions } from './help-drop.ts';

const RAYS = 128;

// the shock races out and slows as it reaches the corners; the suction gathers speed as it closes
const BLAST = bezier(0.08, 0.7, 0.3, 1);
const SUCK = bezier(0.55, 0, 0.85, 0.45);
const NEEDLE_MS = 110;

export interface CastOptions extends DropOptions {
  flood: Flood;
}

type Sample = (x: number, y: number) => number;

// The mask (rows from the bottom, one byte in four) as a function of window pixels, bilinear.
function sampler(m: { data: Uint8Array; w: number; h: number }, W: number, H: number): Sample {
  const { data, w, h } = m;
  return (x, y) => {
    const gx = Math.min(w - 1, Math.max(0, (x / W) * w - 0.5));
    const gy = Math.min(h - 1, Math.max(0, ((H - y) / H) * h - 0.5));
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const x1 = Math.min(w - 1, x0 + 1);
    const y1 = Math.min(h - 1, y0 + 1);
    const fx = gx - x0;
    const fy = gy - y0;
    const v = (i: number, j: number) => data[(j * w + i) * 4];
    return (v(x0, y0) * (1 - fx) + v(x1, y0) * fx) * (1 - fy) + (v(x0, y1) * (1 - fx) + v(x1, y1) * fx) * fy;
  };
}

// Walks out along each ray from (ox, oy) to where the mask first ends. A ray that leaves the window
// still inside it ends well past the edge. Returns the outline and whether every ray left the window.
function trace(sample: Sample, ox: number, oy: number, W: number, H: number): { pts: Float64Array; all: boolean } {
  const radii = new Float64Array(RAYS);
  const step = Math.max(3, Math.min(W, H) / 140);
  const out = new Uint8Array(RAYS);
  let all = true;
  const inside = sample(ox, oy) >= 128;
  for (let i = 0; i < RAYS; i++) {
    const a = (i / RAYS) * Math.PI * 2;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    if (!inside) {
      radii[i] = 0;
      all = false;
      continue;
    }
    let r = 0;
    for (;;) {
      const nr = r + step;
      const x = ox + dx * nr;
      const y = oy + dy * nr;
      if (x < -1 || x > W + 1 || y < -1 || y > H + 1) {
        radii[i] = nr + 90;
        out[i] = 1;
        break;
      }
      const v = sample(x, y);
      if (v < 128) {
        // the crossing between the last two samples, by interpolation
        const pv = sample(ox + dx * r, oy + dy * r);
        radii[i] = r + (step * (pv - 128)) / Math.max(1, pv - v);
        all = false;
        break;
      }
      r = nr;
    }
  }
  // smooth the rays that end inside the window (the mask is coarse); the ones past the edge stay put
  for (let pass = 0; pass < 2; pass++) {
    const prev = radii.slice();
    for (let i = 0; i < RAYS; i++) {
      if (out[i]) continue;
      const l = prev[(i + RAYS - 1) % RAYS];
      const n = prev[(i + 1) % RAYS];
      radii[i] = (Math.min(l, prev[i] * 2) + 2 * prev[i] + Math.min(n, prev[i] * 2)) / 4;
    }
  }
  const pts = new Float64Array(RAYS * 2);
  for (let i = 0; i < RAYS; i++) {
    const a = (i / RAYS) * Math.PI * 2;
    pts[i * 2] = ox + Math.cos(a) * radii[i];
    pts[i * 2 + 1] = oy + Math.sin(a) * radii[i];
  }
  return { pts, all };
}

// a plain ragged circle, for a frame when the mask cannot be read
function circle(ox: number, oy: number, r: number): Float64Array {
  const pts = new Float64Array(RAYS * 2);
  for (let i = 0; i < RAYS; i++) {
    const a = (i / RAYS) * Math.PI * 2;
    pts[i * 2] = ox + Math.cos(a) * r;
    pts[i * 2 + 1] = oy + Math.sin(a) * r;
  }
  return pts;
}

// ---- the rim of hot gold ----

function drawRim(ctx: CanvasRenderingContext2D, path: Path2D): void {
  ctx.lineJoin = 'round';
  for (const [width, color] of [[18, '#ffb21e22'], [8, '#ff892c66'], [2.6, '#ffc83a'], [1, '#fff4cf']] as const) {
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.stroke(path);
  }
}

// ---- the cast ----

export function playCast(o: CastOptions): Promise<void> {
  const ctx = makeHelpCover();
  if (!ctx) {
    o.flood.end();
    o.onStart();
    return Promise.resolve();
  }
  const W = innerWidth;
  const H = innerHeight;
  const bx = o.origin ? o.origin.left + o.origin.width / 2 : 34;
  const by = o.origin ? o.origin.top + o.origin.height / 2 : 34;
  // the needle lands a little short of the middle, on the button's side
  const ox = W / 2 + (bx - W / 2) * 0.12;
  const oy = H / 2 + (by - H / 2) * 0.12;
  const reach = Math.max(...[[0, 0], [W, 0], [0, H], [W, H]].map(([x, y]) => Math.hypot(x - ox, y - oy)));
  const rFar = o.dir > 0 ? reach + 120 : reach * 0.9;
  const duration = o.dir > 0 ? 620 : 520;
  const t0 = performance.now();
  // opening: the needle flies first, the front starts at the impact. closing: the front first
  const frontStart = o.dir > 0 ? t0 + NEEDLE_MS : t0;

  const frontAt = (u: number): number => (o.dir > 0 ? rFar * BLAST(u) : rFar * (1 - SUCK(u)));

  const lay = (u: number): void => {
    const r = Math.max(0, frontAt(u));
    o.flood.front(ox, oy, r, {
      paint: 0, // the front lays no gold: left across the window it reads as a mess; the rim is its line
      // the shock throws hardest at the start; the suction pulls harder as it closes
      push: o.dir > 0 ? 6000 * Math.pow(1 - u, 2) : 2600 * SUCK(u),
      swirl: 0,
    });
  };

  // The cover and rim follow the mask as the liquid carries it.
  const paint = (u: number): boolean => {
    const m = o.flood.map();
    const { pts, all } = m ? trace(sampler(m, W, H), ox, oy, W, H) : { pts: circle(ox, oy, Math.max(0, frontAt(u))), all: false };
    const path = new Path2D(pathOf(pts));
    paintHelpFrame(ctx, o.frame, W, H, o.dir, path);
    drawRim(ctx, path);
    return all;
  };

  if (o.dir > 0) {
    o.flood.needle(bx, by, ox, oy, NEEDLE_MS / 1000, 1.3);
  } else {
    paintHelpFrame(ctx, o.frame, W, H, o.dir);
    lay(0);
    o.onStart();
  }

  return new Promise((resolve) => {
    let showedHelp = false;
    const step = (now: number) => {
      if (now < frontStart) {
        requestAnimationFrame(step);
        return;
      }
      const u = Math.min(1, (now - frontStart) / duration);
      if (o.dir > 0) {
        lay(u);
        const all = paint(u);
        if (!showedHelp) {
          o.onStart();
          showedHelp = true;
        }
        if ((all && u > 0.25) || now - frontStart > duration + 400) {
          o.flood.end();
          ctx.canvas.remove();
          resolve();
          return;
        }
      } else {
        lay(u);
        paint(u);
        if (u >= 1) {
          o.flood.end();
          o.flood.needle(ox, oy, bx, by, NEEDLE_MS / 1000, 0.6);
          void fadeHelpCover(ctx, 120).then(resolve);
          return;
        }
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}
