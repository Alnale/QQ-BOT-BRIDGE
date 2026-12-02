// Glitches, the way games draw them: generated frame by frame at display rate, not as a handful of
// stepped poses. Every frame tears a fresh band out of the element, throws it sideways and splits it
// into cyan and magenta, with the strength following an envelope over the glitch's life.
//   - lensOut / lensIn: the tab lens being swallowed at the old tab and spat out at the new one.
//   - channels: an element whose ::before / ::after carry cyan and magenta copies of its text (the tab
//     labels, the bot's name) tears and splits through those copies.
//   - idle: every few seconds, something on screen that is otherwise still (the chosen tab, the bot's
//     name, the page title) flickers for a fraction of a second, like a HUD with a loose cable.

const CYAN = 'rgba(0, 229, 255, 0.9)';
const MAGENTA = 'rgba(255, 40, 190, 0.9)';
const FPS = 60;

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const jitter = (amount: number) => (Math.random() * 2 - 1) * amount;
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const inset = (t: number, r: number, b: number, l: number) => `inset(${t.toFixed(1)}% ${r.toFixed(1)}% ${b.toFixed(1)}% ${l.toFixed(1)}%)`;

// A band torn out of the element, as top / bottom insets in percent, or the whole of it. The
// stronger the glitch, the more often a frame is torn. `least` is the smallest band, in percent.
function tear(strength: number, least = 14): [number, number] {
  if (Math.random() > 0.25 + 0.7 * strength) return [0, 0];
  const height = rand(least, Math.max(least, 62));
  const top = rand(0, 100 - height);
  return [top, Math.max(0, 100 - top - height)];
}

function frameCount(ms: number): number {
  return Math.max(6, Math.round((ms / 1000) * FPS));
}

// ---- the tab lens ----

function split(base: string, d: number): string {
  return `${base}, ${(-d).toFixed(1)}px 0 0 ${CYAN}, ${d.toFixed(1)}px 0 0 ${MAGENTA}`;
}

// Swallowed: torn and thrown about, then crushed to a line and drawn into a point.
export function lensOut(el: HTMLElement, x: number, base: string, ms = 340): Animation {
  const n = frameCount(ms);
  const frames: Keyframe[] = [];
  for (let i = 0; i <= n; i++) {
    const p = i / n;
    const strength = p < 0.5 ? 0.45 + p : 1 - (p - 0.5);
    const crush = clamp((p - 0.42) / 0.38) ** 2; // to a line
    const pinch = clamp((p - 0.8) / 0.2); // to a point
    let [t, b] = crush > 0.55 ? [0, 0] : tear(strength);
    t = Math.max(t, 49 * crush);
    b = Math.max(b, 49 * crush);
    const last = i === n;
    frames.push({
      offset: p,
      clipPath: last ? inset(50, 50, 50, 50) : inset(t, -8 + 58 * pinch, b, -8 + 58 * pinch),
      transform: `translateX(${(x + jitter(14 * strength * (1 - crush * 0.7))).toFixed(1)}px) scaleX(${(1 + jitter(0.08 * strength) + 0.12 * crush).toFixed(3)})`,
      boxShadow: split(base, 1 + rand(0, 6) * strength),
      opacity: last ? 0 : 1,
    });
  }
  return el.animate(frames, { duration: ms, fill: 'forwards' });
}

// Spat out: a point opens into a line, the line tears open into the lens, the tearing dies down.
export function lensIn(el: HTMLElement, x: number, base: string, ms = 460, delay = 150): Animation {
  const n = frameCount(ms);
  const frames: Keyframe[] = [];
  for (let i = 0; i <= n; i++) {
    const p = i / n;
    const open = clamp(p / 0.16); // point to line
    const rise = clamp((p - 0.16) / 0.26); // line to full height
    const strength = p < 0.42 ? 1 : (1 - (p - 0.42) / 0.58) ** 1.4;
    let [t, b] = p < 0.16 ? [0, 0] : tear(strength);
    const line = 47 * (1 - (1 - (1 - rise) ** 3));
    t = Math.max(t, line);
    b = Math.max(b, line);
    const side = -8 + 58 * (1 - open);
    const last = i === n;
    frames.push({
      offset: p,
      clipPath: last ? inset(0, 0, 0, 0) : inset(t, side, b, side),
      transform: last ? `translateX(${x}px)` : `translateX(${(x + jitter(12 * strength)).toFixed(1)}px) scaleX(${(1 + jitter(0.07 * strength)).toFixed(3)})`,
      boxShadow: last ? base : split(base, 1 + rand(0, 6) * strength),
    });
  }
  return el.animate(frames, { duration: ms, delay, fill: 'backwards' });
}

// ---- text with colour-channel copies ----

// mode "in": arrives torn; "out": shudders and settles; "burst": a short flicker (strength 0..1).
export function channels(el: HTMLElement, mode: 'in' | 'out' | 'burst', ms: number, delay = 0, peak = 1): void {
  if (still()) return;
  const n = frameCount(ms);
  const main: Keyframe[] = [];
  const a: Keyframe[] = [];
  const b: Keyframe[] = [];
  for (let i = 0; i <= n; i++) {
    const p = i / n;
    const strength =
      peak * (mode === 'in' ? (1 - p) ** 1.3 : mode === 'out' ? (p < 0.3 ? 1 : 1 - (p - 0.3) / 0.7) : Math.sin(Math.PI * p));
    const last = i === n;
    // the text itself only ever loses a wide band (at least half of it): a thin one reads as the words
    // squashed flat rather than torn
    const [mt, mb] = mode === 'in' && p < 0.35 ? tear(1, 50) : strength > 0.55 && Math.random() < 0.4 ? tear(strength, 50) : [0, 0];
    main.push({
      offset: p,
      transform: last ? 'none' : `translateX(${jitter(3 * strength).toFixed(1)}px) skewX(${jitter(9 * strength).toFixed(1)}deg)`,
      clipPath: last ? inset(0, 0, 0, 0) : inset(mt, -15, mb, -15),
    });
    for (const [list, dir] of [
      [a, -1],
      [b, 1],
    ] as const) {
      const [t, bt] = tear(strength);
      list.push({
        offset: p,
        opacity: last || strength < 0.04 ? 0 : Math.min(1, 0.35 + strength),
        clipPath: inset(t, 0, bt, 0),
        transform: `translateX(${(dir * (0.8 + rand(0, 6) * strength)).toFixed(1)}px)`,
      });
    }
  }
  // No backwards fill: while it waits to start, the text is shown as it is. Holding the first frame
  // through the delay froze the words as a thin torn sliver for a third of a second after the click.
  const opts: KeyframeAnimationOptions = { duration: ms, delay };
  el.animate(main, opts);
  el.animate(a, { ...opts, pseudoElement: '::before' });
  el.animate(b, { ...opts, pseudoElement: '::after' });
}

// Text without channel copies (the page titles): the split is drawn with text-shadow.
function shadowBurst(el: HTMLElement, ms: number, peak: number): void {
  const n = frameCount(ms);
  const frames: Keyframe[] = [];
  for (let i = 0; i <= n; i++) {
    const p = i / n;
    const strength = peak * Math.sin(Math.PI * p);
    const d = 1 + rand(0, 5) * strength;
    const [t, b] = strength > 0.3 ? tear(strength) : [0, 0];
    const last = i === n;
    frames.push({
      offset: p,
      textShadow: last ? 'none' : `${(-d).toFixed(1)}px 0 0 ${CYAN}, ${d.toFixed(1)}px 0 0 ${MAGENTA}`,
      transform: last ? 'none' : `translateX(${jitter(4 * strength).toFixed(1)}px)`,
      clipPath: last ? inset(0, 0, 0, 0) : inset(t, -6, b, -6),
    });
  }
  el.animate(frames, { duration: ms });
}

// ---- idle flicker ----

function lensBurst(lens: HTMLElement, ms: number, peak: number): void {
  const x = parseFloat(lens.style.transform.replace(/[^\d.-]+/g, ' ').trim().split(' ')[0]) || 0;
  const base = getComputedStyle(lens).boxShadow;
  const n = frameCount(ms);
  const frames: Keyframe[] = [];
  for (let i = 0; i <= n; i++) {
    const p = i / n;
    const strength = peak * Math.sin(Math.PI * p);
    const [t, b] = tear(strength);
    const last = i === n;
    frames.push({
      offset: p,
      clipPath: last ? inset(0, 0, 0, 0) : inset(t, -8, b, -8),
      transform: `translateX(${(x + (last ? 0 : jitter(8 * strength))).toFixed(1)}px)`,
      boxShadow: last ? base : split(base, 1 + rand(0, 4) * strength),
    });
  }
  lens.animate(frames, { duration: ms });
}

let idleTimer = 0;

export function initIdleGlitch(): void {
  const next = () => {
    idleTimer = window.setTimeout(fire, rand(3200, 7600));
  };
  const fire = () => {
    next();
    if (still() || document.hidden || document.querySelector('#intro, #app.help-open, body > .help-drop')) return;
    const roll = Math.random();
    const ms = rand(150, 260);
    const peak = rand(0.45, 0.85);
    if (roll < 0.5) {
      const tab = document.querySelector<HTMLElement>('.tabs button.active');
      const lens = document.querySelector<HTMLElement>('.tabs .lens:not(.ghost)');
      if (!tab || !lens || lens.getAnimations().length) return;
      lensBurst(lens, ms, peak);
      const label = tab.querySelector<HTMLElement>('.nav-label');
      if (label) channels(label, 'burst', ms, 0, peak);
    } else if (roll < 0.75) {
      const name = document.getElementById('botName');
      if (name) channels(name, 'burst', ms, 0, peak);
    } else {
      const title = document.querySelector<HTMLElement>('.page.active .page-head h1, .page.active .library-heading h1');
      if (title && !title.getAnimations({ subtree: true }).length) shadowBurst(title, ms, peak);
    }
  };
  clearTimeout(idleTimer);
  next();
}

// ---- the jump between tabs: shards, beam, jolt ----

const SHARD_COLORS = ['#ffffff', 'rgb(0, 229, 255)', 'rgb(255, 40, 190)', 'rgb(140, 123, 255)'];

// Pixel shards. "in": drawn from the rect's area into its centre (implode); "out": burst from the
// centre and scatter (explode). x/y/w/h are in the host's coordinates.
export function shards(host: HTMLElement, x: number, y: number, w: number, h: number, mode: 'in' | 'out', delay = 0, count = 18): void {
  const cx = x + w / 2;
  const cy = y + h / 2;
  for (let i = 0; i < count; i++) {
    const s = document.createElement('span');
    s.className = 'shard';
    s.setAttribute('aria-hidden', 'true');
    const sw = rand(3, 14);
    const sh = rand(2, 5);
    s.style.width = `${sw.toFixed(1)}px`;
    s.style.height = `${sh.toFixed(1)}px`;
    s.style.left = `${(cx - sw / 2).toFixed(1)}px`;
    s.style.top = `${(cy - sh / 2).toFixed(1)}px`;
    s.style.background = SHARD_COLORS[i % SHARD_COLORS.length];
    host.append(s);
    const far = `translate(${jitter(w * 0.75).toFixed(1)}px, ${jitter(h * 1.1).toFixed(1)}px) scaleX(${rand(0.6, 2.2).toFixed(2)})`;
    const near = `translate(${jitter(3).toFixed(1)}px, ${jitter(2).toFixed(1)}px) scale(.2)`;
    const ms = rand(220, 360);
    const frames: Keyframe[] =
      mode === 'in'
        ? [
            { transform: far, opacity: 0 },
            { opacity: 1, offset: 0.25 },
            { transform: near, opacity: 0.9, offset: 0.85 },
            { transform: near, opacity: 0 },
          ]
        : [
            { transform: near, opacity: 0 },
            { opacity: 1, offset: 0.12 },
            { transform: far, opacity: 0.8, offset: 0.7 },
            { transform: `${far} translateY(${jitter(6).toFixed(1)}px)`, opacity: 0 },
          ];
    s.animate(frames, { duration: ms, delay: delay + rand(0, 70), easing: mode === 'in' ? 'cubic-bezier(.7,0,.84,0)' : 'cubic-bezier(.16,1,.3,1)', fill: 'backwards' })
      .finished.catch(() => {})
      .finally(() => s.remove());
  }
}

// A streak of light from one point to another along the bar, split into its colour channels.
export function beam(host: HTMLElement, x1: number, x2: number, y: number, delay: number, ms = 150): void {
  const b = document.createElement('span');
  b.className = 'beam';
  b.setAttribute('aria-hidden', 'true');
  const left = Math.min(x1, x2);
  b.style.left = `${left}px`;
  b.style.width = `${Math.abs(x2 - x1)}px`;
  b.style.top = `${y - 1}px`;
  host.append(b);
  const right = x2 > x1;
  const head = (p: number) => (right ? inset(0, 100 - p, 0, 0) : inset(0, 0, 0, 100 - p));
  const tail = (p: number) => (right ? inset(0, 0, 0, p) : inset(0, p, 0, 0));
  b.animate(
    [
      { clipPath: head(0), opacity: 1 },
      { clipPath: head(100), opacity: 1, offset: 0.55 },
      { clipPath: tail(100), opacity: 0.6 },
    ],
    { duration: ms, delay, easing: 'cubic-bezier(.5,0,.3,1)', fill: 'both' },
  )
    .finished.catch(() => {})
    .finally(() => b.remove());
}

// The whole bar takes the hit: a few frames of sideways shudder.
export function jolt(el: HTMLElement, delay: number, ms = 140, amount = 3): void {
  const n = frameCount(ms);
  const frames: Keyframe[] = [];
  for (let i = 0; i <= n; i++) {
    const p = i / n;
    const s = (1 - p) * amount;
    frames.push({ offset: p, transform: i === n ? 'none' : `translate(${jitter(s).toFixed(1)}px, ${jitter(s * 0.4).toFixed(1)}px)` });
  }
  el.animate(frames, { duration: ms, delay });
}

// ---- decoding text ----

const realText = new WeakMap<HTMLElement, string[]>(); // what an element says while it is being decoded

const CJK_NOISE = '故障猫電脳夢零壊乱光影码譯晶幻鏡域界雷霧灯斬';
const ASCII_NOISE = '#%&*+/<>=?@[]{}01X$';

// Text resolves out of noise: each character cycles through random glyphs of its own kind (so the
// width hardly moves) and locks into place, left to right. The characters are the element's own
// .ch spans when it has them (page titles), or its text otherwise (its width is held while it runs).
export function decode(el: HTMLElement, ms = 520, delay = 0): void {
  if (still()) return;
  const spans = Array.from(el.querySelectorAll<HTMLElement>('.ch'));
  // a decode that starts over an unfinished one keeps the real text, not the noise on screen
  const real = (el.dataset.decoding && realText.get(el)) || (spans.length ? spans.map((s) => s.textContent ?? '') : Array.from(el.textContent ?? ''));
  if (!real.length) return;
  realText.set(el, real);
  const token = String(Math.random());
  el.dataset.decoding = token;
  if (!spans.length) el.style.width = `${el.getBoundingClientRect().width}px`;
  const noise = (c: string) => {
    if (/\s/.test(c)) return c;
    const set = /[　-鿿＀-￯]/.test(c) ? CJK_NOISE : ASCII_NOISE;
    return set[Math.floor(Math.random() * set.length)];
  };
  const start = performance.now() + delay;
  const settle = real.map((_, i) => (ms * 0.35) + (ms * 0.65 * (i + 1)) / real.length);
  let lastSwap = 0;
  const render = (now: number) => {
    if (el.dataset.decoding !== token) return;
    const t = now - start;
    if (t < 0) return void requestAnimationFrame(render);
    const done = t >= ms;
    // swap glyphs every ~45 ms: fast enough to read as noise, slow enough to see the glyphs
    if (done || now - lastSwap > 45) {
      lastSwap = now;
      const out = real.map((c, i) => (done || t >= settle[i] ? c : noise(c)));
      if (spans.length) spans.forEach((s, i) => (s.textContent = out[i]));
      else el.textContent = out.join('');
    }
    if (done) {
      delete el.dataset.decoding;
      if (!spans.length) el.style.width = '';
      return;
    }
    requestAnimationFrame(render);
  };
  requestAnimationFrame(render);
}
