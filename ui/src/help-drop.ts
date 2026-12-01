// The Help page is a drop of liquid glass: it pours out of the "?" button and drains back into it.
//
// The drop is the help screen itself, cut to a live outline (clip-path) every frame:
//   - its radius rides an easing: on the way in it wells up inside the button, floods outward and
//     settles; on the way out it clings for a moment, drains, and slows as it sinks into the button;
//   - its centre travels between the button and the middle of the window, and the side it travels
//     toward bulges like a flung drop while the trailing side flattens;
//   - ripples run round the rim, excited by how fast the front moves and dying away after it slows,
//     so the surface keeps moving a moment after the motion itself stops;
//   - inside the drop is the help page exactly as it will be, over a live copy of the aurora (help.ts),
//     so the liquid simply covers the console: nothing behind it blurs, fades or pops, and when the
//     drop has covered the window the copy is dropped without a visible change;
//   - nothing under the liquid moves: neither the help page nor the console is scaled or faded. A
//     transform makes Chromium draw text as a scaled bitmap and redraw it crisp and pixel-snapped
//     when it ends (the type visibly changes and jumps), and fading the console would cut its glass
//     cards off from the light behind them. The drop alone reveals and hides the page.
//     It is also a crash: in WebView2 156, transform/opacity animations on the help page or the
//     console while the help screen's clip-path changes every frame trip a CHECK in Blink's
//     PaintPropertyTreeBuilder (pre-paint), and the page dies with STATUS_BREAKPOINT. Reproduced in
//     the real runtime within ~15 open/close rounds; without those animations, 80+ rounds pass.
// An SVG meniscus traces the same outline: a soft aurora halo, a tinted band of thickness just inside
// the rim, a thin coloured edge and two specular glints.

const NS = 'http://www.w3.org/2000/svg';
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

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// CSS-style cubic-bezier timing function.
function bezier(x1: number, y1: number, x2: number, y2: number): (u: number) => number {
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
function pathOf(pts: Float64Array): string {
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

interface Rim {
  halo: SVGSVGElement;
  crisp: SVGSVGElement;
  band: SVGPathElement;
  glow: SVGPathElement;
  clip: SVGPathElement;
  edge: SVGPathElement;
  specA: SVGPathElement;
  specB: SVGPathElement;
  tint: SVGLinearGradientElement;
  edgeGrad: SVGLinearGradientElement;
  gA: SVGRadialGradientElement;
  gB: SVGRadialGradientElement;
}

function svg(cls: string, inner: string): SVGSVGElement {
  const el = document.createElementNS(NS, 'svg');
  el.setAttribute('class', `help-drop ${cls}`);
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('width', String(innerWidth));
  el.setAttribute('height', String(innerHeight));
  el.setAttribute('viewBox', `0 0 ${innerWidth} ${innerHeight}`);
  el.innerHTML = inner;
  return el;
}

function makeRim(): Rim {
  const cols = ['--aurora-1', '--aurora-2', '--aurora-3', '--aurora-4', '--aurora-1'].map(opaque);
  const stops = cols.map((c, i) => `<stop offset="${i / (cols.length - 1)}" stop-color="${c}"/>`).join('');
  const halo = svg(
    'halo',
    `<defs><linearGradient id="hd-tint" gradientUnits="userSpaceOnUse">${stops}</linearGradient>` +
      `<clipPath id="hd-in"><path/></clipPath></defs>` +
      `<path class="band" fill="none" stroke="url(#hd-tint)" clip-path="url(#hd-in)"/>` +
      `<path class="glow" fill="none" stroke="url(#hd-tint)"/>`,
  );
  const glint = (id: string, o: number) =>
    `<radialGradient id="${id}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff" stop-opacity="${o}"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>`;
  const crisp = svg(
    'rim',
    `<defs><linearGradient id="hd-edge" gradientUnits="userSpaceOnUse">${stops}</linearGradient>${glint('hd-ga', 0.95)}${glint('hd-gb', 0.55)}</defs>` +
      `<path class="edge" fill="none" stroke="url(#hd-edge)" stroke-width="1.6"/>` +
      `<path class="spec" fill="none" stroke="url(#hd-ga)" stroke-width="2.6"/>` +
      `<path class="spec" fill="none" stroke="url(#hd-gb)" stroke-width="2"/>`,
  );
  document.body.append(halo, crisp);
  const [specA, specB] = Array.from(crisp.querySelectorAll<SVGPathElement>('path.spec'));
  return {
    halo,
    crisp,
    band: halo.querySelector('path.band')!,
    glow: halo.querySelector('path.glow')!,
    clip: halo.querySelector('clipPath path')!,
    edge: crisp.querySelector('path.edge')!,
    specA,
    specB,
    tint: halo.querySelector('#hd-tint')!,
    edgeGrad: crisp.querySelector('#hd-edge')!,
    gA: crisp.querySelector('#hd-ga')!,
    gB: crisp.querySelector('#hd-gb')!,
  };
}

function set(el: Element, attrs: Record<string, number | string>): void {
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, typeof v === 'number' ? v.toFixed(1) : v);
}

function drawRim(rim: Rim, s: Shape, d: string): void {
  for (const p of [rim.band, rim.glow, rim.clip, rim.edge, rim.specA, rim.specB]) p.setAttribute('d', d);
  rim.band.setAttribute('stroke-width', Math.min(70, s.r * 0.9).toFixed(1));
  rim.glow.setAttribute('stroke-width', Math.min(16, s.r * 0.6).toFixed(1));
  // the colour along the rim turns slowly, as if the liquid were swirling
  const a = s.t * 0.9 + 0.6;
  const g = { x1: s.cx - Math.cos(a) * s.r, y1: s.cy - Math.sin(a) * s.r, x2: s.cx + Math.cos(a) * s.r, y2: s.cy + Math.sin(a) * s.r };
  set(rim.tint, g);
  set(rim.edgeGrad, g);
  // a hard glint up-left where the light is, a softer one on the far side
  const k = 0.7071 * s.r;
  set(rim.gA, { cx: s.cx - k, cy: s.cy - k, r: Math.max(8, s.r * 0.8) });
  set(rim.gB, { cx: s.cx + k, cy: s.cy + k, r: Math.max(6, s.r * 0.55) });
}

function dropRim(rim: Rim, fade: number): void {
  if (fade <= 0) {
    rim.halo.remove();
    rim.crisp.remove();
    return;
  }
  for (const el of [rim.halo, rim.crisp]) {
    el.animate([{}, { opacity: 0 }], { duration: fade, easing: 'ease-out', fill: 'forwards' }).finished.finally(() => el.remove());
  }
}

// ---- the flow ----

export interface DropOptions {
  dir: 1 | -1; // 1 pours out (open), -1 drains back (close)
  origin?: DOMRect; // the "?" button
  sheet: HTMLElement; // the help screen, cut to the drop
  button?: HTMLElement | null;
  onStart?: () => void; // after the first frame's state is in place
  onCovered?: () => void; // dir 1: the drop now covers the whole window
}

let running = false;

export function isFlowing(): boolean {
  return running;
}

function jelly(button: HTMLElement | null | undefined, dir: 1 | -1): void {
  if (!button) return;
  const frames =
    dir > 0
      ? ['scale(1)', 'scale(.8,.84)', 'scale(1.12,.92)', 'scale(.96,1.04)', 'scale(1.01,.99)', 'scale(1)']
      : ['scale(1)', 'scale(1.2,.84)', 'scale(.9,1.1)', 'scale(1.05,.96)', 'scale(.99,1.01)', 'scale(1)'];
  button.animate(
    frames.map((transform, i) => ({ transform, offset: [0, 0.16, 0.4, 0.62, 0.82, 1][i] })),
    { duration: 680, easing: 'cubic-bezier(.3,.6,.4,1)' },
  );
}

export function playDrop(o: DropOptions): Promise<void> {
  if (running) return Promise.resolve();
  if (still()) {
    o.onStart?.();
    o.onCovered?.();
    return Promise.resolve();
  }
  running = true;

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

  const rim = makeRim();
  const t0 = performance.now();
  let last = t0;
  let prevR = o.dir > 0 ? r0 : rEnd;
  let ripple = 0;
  let stretch = 0;
  let covered = false;
  let jellied = false;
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
    const d = pathOf(pts);
    o.sheet.style.clipPath = `path('${d}')`;
    drawRim(rim, s, d);
    return min;
  };

  // first frame in place before the page is shown, so nothing flashes uncut
  const first = frame(t0);
  paint(first);
  o.onStart?.();
  if (o.dir > 0) jelly(o.button, 1);

  return new Promise((resolve) => {
    const done = () => {
      running = false;
      resolve();
    };
    const step = (now: number) => {
      const u = Math.min(1, (now - t0) / duration);
      const s = frame(now);
      const min = paint(s);

      if (o.dir > 0) {
        const reach = Math.max(...corners.map(([x, y]) => Math.hypot(x - s.cx, y - s.cy)));
        if (!covered && (min > reach + 2 || u >= 1)) {
          covered = true;
          o.sheet.style.clipPath = '';
          dropRim(rim, 0);
          // the console is under the liquid everywhere now: hide it in the same frame
          o.onCovered?.();
          done();
          return;
        }
      } else {
        if (!jellied && s.r < r0 * 1.5) {
          jellied = true;
          jelly(o.button, -1);
        }
        if (u >= 1) {
          dropRim(rim, 160);
          done();
          return;
        }
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}
