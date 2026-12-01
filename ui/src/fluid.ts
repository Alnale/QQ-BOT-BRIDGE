// 熔流's liquid: a real fluid, solved on the GPU every frame (stable fluids: semi-Lagrangian advection,
// a Jacobi pressure projection, a little vorticity confinement), and the ink it carries.
// The ink is marbled, not dyed. What the flow carries is
//   r  a phase: the stripes are drawn from it, sin(phase · k), crimson on the crests, black between
//   g  where the stripes run hot pink          b  where thin copper threads run beside them
//   a  where there is ink at all (black elsewhere)
// The flow is smooth and large-scale on purpose: it stretches and folds the stripes, which is what
// draws them out into fine parallel threads and winds them into hooks. Carrying the colours themselves
// would not work: once a stripe is stretched thinner than a texel it averages into a flat mean and
// the window goes grey; a phase averaged is still a phase, so its stripes never run out. Where the
// phase changes faster than a pixel can show, the stripes melt to their average instead of aliasing.
// The ink drifts back, slowly, toward a broad pattern (so the window never mixes out), small jets of
// ink and momentum land now and then (each one rings the stripes, like a drop on marbling size), and
// a slow force stirs everything so it is never still.
// The display pass lights the stripes as round tubes of a heavy metal: a hard highlight along each
// crest, deep shade between. The pointer pushes the liquid (aurora.ts feeds it).
//
// Gold, a second heavy metal, is carried in a texture of its own (the same flow moves it):
//   r  how much gold is there      g  how hot it still is (white-yellow, gone in a moment)
//   b  the help page's reveal mask (see flood below)
// A page change injects gold like a needle (inject → needle): a thin line of it shoots in from a random
// edge in a tenth of a second, carrying the liquid with it, and stops dead. The impact sends a shock
// ring out through the liquid (SHOCK: the liquid can not be squeezed, so the solver would swallow an
// outward burst; the ring moves the ink itself instead), shoving the stripes outward as it passes so
// they bunch up behind it. The liquid then eats the gold, patchily
// (the METABOLISE pass): it does not dull or brown, it narrows, from whole stripes to their crests to
// nothing, as if drawn into the crimson.
// The help page uses the same needle (help-cast.ts): it fires from the "?" button to the middle of
// the window, and a shock front spreads from the impact (flood), shoving the liquid ahead of it and
// leaving a reveal mask behind; help-cast.ts reads the mask back and cuts the help page to it.
// Needs float16 render targets with linear filtering; createFluid returns null without them and the
// aurora falls back to its procedural molten field.

type GL = WebGLRenderingContext | WebGL2RenderingContext;

interface Target {
  tex: WebGLTexture;
  fb: WebGLFramebuffer;
  w: number;
  h: number;
}
interface Pair {
  read: Target;
  write: Target;
  swap(): void;
}
interface Prog {
  p: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
}

export interface FluidLook {
  base: [number, number, number];
  gold: [number, number, number];
  c1: [number, number, number, number];
  c2: [number, number, number, number];
  c3: [number, number, number, number];
  c4: [number, number, number, number];
  light: number; // the angle the light comes from
  kick: number; // 0..1, a page change brightening the liquid for a moment
}

export interface Fluid {
  resize(canvasW: number, canvasH: number): void;
  step(dt: number): void;
  render(canvasW: number, canvasH: number, look: FluidLook): void;
  // the pointer, in uv (0..1, y up), moving at (vx, vy) uv per second
  push(x: number, y: number, vx: number, vy: number): void;
  // a vortex at (x, y) in uv, turning one way or the other
  spin(x: number, y: number, dir: number): void;
  // a needle of gold from a random edge of the window
  inject(): void;
  // a needle of gold from (ax, ay) to (bx, by) in uv, taking t seconds; impact scales the splash
  needle(ax: number, ay: number, bx: number, by: number, t?: number, impact?: number): void;
  // the help page's front (see FloodFront); null ends it
  flood(f: FloodFront | null): void;
  // starts a fresh reveal mask: empty (dir 1) or full (dir -1)
  floodReset(dir: number): void;
  // the reveal mask, read back small: one byte per cell (the red of RGBA), rows from the bottom
  revealMap(): { data: Uint8Array; w: number; h: number } | null;
  dispose(): void;
}

// The help page's front: a ragged circle round (x, y) in uv, r in window heights. dir 1 spreads (the
// mask grows out to the front), -1 drains (the mask is cut back to it).
export interface FloodFront {
  x: number;
  y: number;
  r: number;
  dir: number;
  paint: number; // 0..1, how much gold the front lays down
  push: number; // texels/s², along the front's normal (outward for dir 1, inward for dir -1)
  swirl: number; // texels/s², along the front (the drain's whirlpool)
}

const SIM = 176; // velocity / pressure grid, short side
const DYE = 900; // dye grid, short side (the fine detail lives here)
const PRESSURE_ITERATIONS = 22;
const CURL = 1.5; // vorticity confinement: how hard the eddies are kept turning
const VELOCITY_FADE = 0.6;
const DYE_FADE = 0;
const FEED = 0.07; // per second: how fast the ink drifts back toward its pattern (far slower than the flow folds it)
const STRIPES = 170; // stripes per unit of phase
const SPLATS_PER_SECOND = 0.9;
const NEEDLE_T = 0.1; // seconds a needle's jet takes to reach its mark
const NEEDLE_SPEED = 950; // texels/s, the liquid along the jet
const SHOCK_T = 0.5; // seconds a shock ring runs
const SHOCK_REACH = 0.55; // window heights it runs out to
const READ_SHORT = 100; // the reveal map's short side

const VERT = `
precision highp float;
attribute vec2 p;
uniform vec2 texel;
varying vec2 vUv, vL, vR, vT, vB;
void main(){
  vUv = p * .5 + .5;
  vL = vUv - vec2(texel.x, 0.);
  vR = vUv + vec2(texel.x, 0.);
  vT = vUv + vec2(0., texel.y);
  vB = vUv - vec2(0., texel.y);
  gl_Position = vec4(p, 0., 1.);
}`;

const HEAD = `precision highp float;
precision highp sampler2D;
varying vec2 vUv, vL, vR, vT, vB;
`;

const SPLAT = `${HEAD}
uniform sampler2D uTarget;
uniform float aspect;
uniform vec4 color;
uniform vec2 point;
uniform float radius;
uniform float spin;
uniform float cap; // 1: the masks (g, b, a) of the ink stay within 0..1; 2: all of the gold does
void main(){
  vec2 d = vUv - point;
  d.x *= aspect;
  float g = exp(-dot(d, d) / radius);
  vec4 v = texture2D(uTarget, vUv) + g * (color + vec4(spin * vec2(-d.y, d.x) / sqrt(radius), 0., 0.));
  if (cap > 1.5) v = clamp(v, 0., 1.);
  else if (cap > 0.) v.gba = clamp(v.gba, 0., 1.);
  gl_FragColor = v;
}`;

// a splat along the segment a-b (a point when a = b); radial pushes the velocity away from it
const SEG = `${HEAD}
uniform sampler2D uTarget;
uniform float aspect;
uniform vec4 color;
uniform vec2 a;
uniform vec2 b;
uniform float radius;
uniform float radial;
uniform float cap;
void main(){
  vec2 p = vec2(vUv.x * aspect, vUv.y);
  vec2 A = vec2(a.x * aspect, a.y);
  vec2 ab = vec2(b.x * aspect, b.y) - A;
  float h = clamp(dot(p - A, ab) / max(dot(ab, ab), 1e-9), 0., 1.);
  vec2 d = p - (A + ab * h);
  float g = exp(-dot(d, d) / radius);
  vec4 v = texture2D(uTarget, vUv) + g * color;
  v.xy += radial * g * d / (length(d) + 1e-4) * smoothstep(0., .02, length(d));
  if (cap > 1.5) v = clamp(v, 0., 1.);
  else if (cap > 0.) v.gba = clamp(v.gba, 0., 1.);
  gl_FragColor = v;
}`;

// a shock ring at radius R round c: everything on it is shoved outward by amp (window heights); heat
// lights the ring on the gold's heat channel (g)
const SHOCK = `${HEAD}
uniform sampler2D uSource;
uniform vec2 c;
uniform float R;
uniform float width;
uniform float amp;
uniform float heat;
uniform float aspect;
void main(){
  vec2 d = (vUv - c) * vec2(aspect, 1.);
  float dist = length(d);
  float x = (dist - R) / width;
  float prof = exp(-x * x);
  vec2 off = d / (dist + 1e-5) * amp * prof * smoothstep(0., .03, dist);
  vec4 v = texture2D(uSource, vUv - vec2(off.x / aspect, off.y));
  v.g = max(v.g, heat * prof);
  gl_FragColor = v;
}`;

const ADVECT = `${HEAD}
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 simTexel;
uniform float dt;
uniform float fade;
void main(){
  vec2 at = vUv - dt * texture2D(uVelocity, vUv).xy * simTexel;
  gl_FragColor = texture2D(uSource, at) / (1. + fade * dt);
}`;

// The dye is carried with MacCormack's scheme: a step back along the flow, a step forward again to
// measure what that lost, and half the loss put back, clamped to the texels it came from. Plain
// semi-Lagrangian advection blurs a little every frame, which turns fine threads into smoke.
const ADVECT_MC = `${HEAD}
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 simTexel;
uniform vec2 srcTexel;
uniform float dt;
uniform float fade;
vec2 back(vec2 x){ return x - dt * texture2D(uVelocity, x).xy * simTexel; }
void main(){
  vec2 a = back(vUv);
  vec4 hat = texture2D(uSource, a);
  vec4 bar = texture2D(uSource, back(vUv + dt * texture2D(uVelocity, vUv).xy * simTexel));
  vec4 fixd = hat + .5 * (texture2D(uSource, vUv) - bar);
  vec2 i0 = (floor(a / srcTexel - .5) + .5) * srcTexel;
  vec4 s00 = texture2D(uSource, i0);
  vec4 s10 = texture2D(uSource, i0 + vec2(srcTexel.x, 0.));
  vec4 s01 = texture2D(uSource, i0 + vec2(0., srcTexel.y));
  vec4 s11 = texture2D(uSource, i0 + srcTexel);
  fixd = clamp(fixd, min(min(s00, s10), min(s01, s11)), max(max(s00, s10), max(s01, s11)));
  gl_FragColor = fixd / (1. + fade * dt);
}`;

const DIVERGENCE = `${HEAD}
uniform sampler2D uVelocity;
void main(){
  float L = texture2D(uVelocity, vL).x;
  float R = texture2D(uVelocity, vR).x;
  float T = texture2D(uVelocity, vT).y;
  float B = texture2D(uVelocity, vB).y;
  vec2 C = texture2D(uVelocity, vUv).xy;
  // the window's edges are walls
  if (vL.x < 0.) L = -C.x;
  if (vR.x > 1.) R = -C.x;
  if (vT.y > 1.) T = -C.y;
  if (vB.y < 0.) B = -C.y;
  gl_FragColor = vec4(.5 * (R - L + T - B), 0., 0., 1.);
}`;

const CURL_FS = `${HEAD}
uniform sampler2D uVelocity;
void main(){
  float L = texture2D(uVelocity, vL).y;
  float R = texture2D(uVelocity, vR).y;
  float T = texture2D(uVelocity, vT).x;
  float B = texture2D(uVelocity, vB).x;
  gl_FragColor = vec4(.5 * (R - L - T + B), 0., 0., 1.);
}`;

const VORTICITY = `${HEAD}
uniform sampler2D uVelocity;
uniform sampler2D uCurl;
uniform float curl;
uniform float dt;
void main(){
  float L = texture2D(uCurl, vL).x;
  float R = texture2D(uCurl, vR).x;
  float T = texture2D(uCurl, vT).x;
  float B = texture2D(uCurl, vB).x;
  float C = texture2D(uCurl, vUv).x;
  vec2 force = .5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
  force /= length(force) + .0001;
  force *= curl * C;
  force.y *= -1.;
  vec2 v = texture2D(uVelocity, vUv).xy + force * dt;
  gl_FragColor = vec4(clamp(v, -1000., 1000.), 0., 1.);
}`;

// a slow force everywhere, the curl of a drifting noise, so no part of the liquid ever comes to rest;
// and a touch of viscosity, which smooths away the grid-sized ripples the solver leaves (they would
// show as a zigzag along every stripe)
const STIR = `${HEAD}
uniform sampler2D uVelocity;
uniform float t;
uniform float aspect;
uniform float strength;
uniform float dt;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  // quintic, so the force has no creases along the lattice (the flow would fold the ink along them)
  vec2 u = f * f * f * (f * (f * 6. - 15.) + 10.);
  return mix(mix(hash(i), hash(i + vec2(1., 0.)), u.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), u.x), u.y);
}
float field(vec2 p){ return noise(p + vec2(t * .05, -t * .035)) + .3 * noise(p * 1.9 - vec2(t * .06, t * .03)); }
void main(){
  vec2 p = vec2(vUv.x * aspect, vUv.y) * 1.1;
  float e = .02;
  vec2 c = vec2(field(p + vec2(0., e)) - field(p - vec2(0., e)), -(field(p + vec2(e, 0.)) - field(p - vec2(e, 0.)))) / (2. * e);
  vec2 v = texture2D(uVelocity, vUv).xy;
  vec2 around = (texture2D(uVelocity, vL).xy + texture2D(uVelocity, vR).xy + texture2D(uVelocity, vT).xy + texture2D(uVelocity, vB).xy) * .25;
  gl_FragColor = vec4(mix(v, around, .35) + c * strength * dt, 0., 1.);
}`;

// The ink drifts back, slowly, toward a broad pattern: a phase that rises across the window along a
// drifting noise (so its stripes follow the noise's contours), hot pink in some regions, copper in
// others, and no ink at all in a few. The flow folds the stripes far faster than this restores them.
const FEED_FS = `${HEAD}
uniform sampler2D uDye;
uniform float t;
uniform float aspect;
uniform float amount;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * f * (f * (f * 6. - 15.) + 10.); // quintic: many stripes would show cubic noise creases
  return mix(mix(hash(i), hash(i + vec2(1., 0.)), u.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), u.x), u.y);
}
void main(){
  vec2 p = vec2(vUv.x * aspect, vUv.y) * 1.3;
  float phase = noise(p + vec2(t * .02, t * .013)) * .7 + noise(p * 2.2 - vec2(t * .015, 0.)) * .3 + vUv.y * .25 - .6;
  vec4 ink = vec4(
    phase,
    smoothstep(.55, .8, noise(p * .9 + vec2(9.1, 3.7) - t * .011)),
    smoothstep(.5, .75, noise(p * 1.1 + vec2(4.3, 8.2) + t * .015)),
    smoothstep(.2, .45, noise(p * .7 + vec2(3.1, 7.7) - t * .01)));
  gl_FragColor = mix(texture2D(uDye, vUv), ink, amount);
}`;

const QUINTIC = `
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * f * (f * (f * 6. - 15.) + 10.);
  return mix(mix(hash(i), hash(i + vec2(1., 0.)), u.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), u.x), u.y);
}`;

// The gold is eaten: patchily (a drifting noise sets the rate), and a little everywhere, so it is
// gone in a few seconds; the heat goes at once.
const METABOLISE = `${HEAD}
uniform sampler2D uGold;
uniform float t;
uniform float dt;
uniform float aspect;
${QUINTIC}
void main(){
  vec4 g = texture2D(uGold, vUv);
  vec2 p = vec2(vUv.x * aspect, vUv.y);
  float n = noise(p * 6. + vec2(t * .11, -t * .08)) * .6 + noise(p * 17. - vec2(t * .19, t * .07)) * .4;
  float rate = .12 + 2.7 * n * n * n;
  g.r = max(0., g.r * exp(-rate * dt) - dt * .03);
  g.g *= exp(-dt * 2.4);
  gl_FragColor = g;
}`;

// The help page's front on the gold: the reveal mask grows to it (or is cut back to it), and the front
// itself lays down a band of hot gold. It is ragged: the radius wanders with a noise read on the
// circle round the origin (so there is no seam), and the rag grows with the radius.
const FLOOD = `${HEAD}
uniform sampler2D uGold;
uniform vec2 origin;
uniform float radius;
uniform float dir;
uniform float paint;
uniform float t;
uniform float aspect;
${QUINTIC}
void main(){
  vec4 g = texture2D(uGold, vUv);
  vec2 d = vUv - origin;
  d.x *= aspect;
  float dist = length(d);
  vec2 n = d / (dist + 1e-5);
  float rag = (noise(n * 2.2 + vec2(t * .9, -t * .6)) - .5) * .24 + (noise(n * 7. + vec2(-t * 1.7, t * 1.1) + 9.) - .5) * .09;
  float s = dist - radius - rag * min(1., radius * 2.5);
  float inside = smoothstep(.004, -.004, s);
  g.b = dir > 0. ? max(g.b, inside) : min(g.b, inside);
  float band = exp(-s * s / .00018) * paint;
  g.r = max(g.r, band);
  g.g = max(g.g, band * .6);
  gl_FragColor = g;
}`;

// The front pushes the liquid along its normal, unevenly round the circle (that draws it into
// fingers), and the drain also turns it round the origin.
const RING = `${HEAD}
uniform sampler2D uVelocity;
uniform vec2 origin;
uniform float radius;
uniform float push;
uniform float swirl;
uniform float t;
uniform float aspect;
${QUINTIC}
void main(){
  vec2 v = texture2D(uVelocity, vUv).xy;
  vec2 d = vUv - origin;
  d.x *= aspect;
  float dist = length(d) + 1e-5;
  vec2 n = d / dist;
  float band = exp(-pow((dist - radius) / max(.04, radius * .12), 2.));
  float uneven = .35 + 1.3 * noise(n * 3.1 + vec2(t * .7, 4.2));
  v += (n * push * uneven + vec2(-n.y, n.x) * swirl) * band;
  gl_FragColor = vec4(clamp(v, -1000., 1000.), 0., 1.);
}`;

const SET_B = `${HEAD}
uniform sampler2D uGold;
uniform float value;
void main(){ vec4 g = texture2D(uGold, vUv); g.b = value; gl_FragColor = g; }`;

// the reveal mask, shrunk to a few thousand bytes for the CPU (four taps, so it does not alias)
const READ = `${HEAD}
uniform sampler2D uGold;
uniform vec2 srcTexel;
void main(){
  vec2 o = srcTexel * 1.5;
  float b = texture2D(uGold, vUv + vec2(o.x, o.y)).b + texture2D(uGold, vUv + vec2(-o.x, o.y)).b
          + texture2D(uGold, vUv + vec2(o.x, -o.y)).b + texture2D(uGold, vUv - o).b;
  gl_FragColor = vec4(b * .25, 0., 0., 1.);
}`;

const PRESSURE = `${HEAD}
uniform sampler2D uPressure;
uniform sampler2D uDivergence;
void main(){
  float L = texture2D(uPressure, vL).x;
  float R = texture2D(uPressure, vR).x;
  float T = texture2D(uPressure, vT).x;
  float B = texture2D(uPressure, vB).x;
  float div = texture2D(uDivergence, vUv).x;
  gl_FragColor = vec4((L + R + B + T - div) * .25, 0., 0., 1.);
}`;

const GRADIENT = `${HEAD}
uniform sampler2D uPressure;
uniform sampler2D uVelocity;
void main(){
  float L = texture2D(uPressure, vL).x;
  float R = texture2D(uPressure, vR).x;
  float T = texture2D(uPressure, vT).x;
  float B = texture2D(uPressure, vB).x;
  vec2 v = texture2D(uVelocity, vUv).xy - vec2(R - L, T - B);
  gl_FragColor = vec4(v, 0., 1.);
}`;

const SCALE = `${HEAD}
uniform sampler2D uTexture;
uniform float value;
void main(){ gl_FragColor = value * texture2D(uTexture, vUv); }`;

const DISPLAY = `${HEAD}
uniform sampler2D uDye;
uniform sampler2D uGold;
uniform vec2 dyeTexel;
uniform vec2 res;
uniform vec3 uBase;
uniform vec3 uAu;
uniform vec4 uC1;
uniform vec4 uC2;
uniform vec4 uC3;
uniform vec4 uC4;
uniform vec2 uLight;
uniform float uKick;
uniform float uK;
uniform float t;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
void main(){
  vec4 d = texture2D(uDye, vUv);
  vec2 g = vec2(
    texture2D(uDye, vUv + vec2(dyeTexel.x, 0.)).r - texture2D(uDye, vUv - vec2(dyeTexel.x, 0.)).r,
    texture2D(uDye, vUv + vec2(0., dyeTexel.y)).r - texture2D(uDye, vUv - vec2(0., dyeTexel.y)).r) * .5 * uK;
  // radians of stripe per texel: past about one, the stripes melt to their average
  float rate = length(g);
  float sharp = exp(-rate * rate * .35);
  float ph = d.r * uK;
  float w = sin(ph) * sharp;
  float ink = clamp(d.a, 0., 1.);
  float hot = clamp(d.g, 0., 1.);

  // a stripe is a round tube: w is its height across it
  float body = smoothstep(-.1, .65, w) * ink;
  float pink = smoothstep(.15, .85, w) * hot * ink;
  float core = smoothstep(.8, .98, w) * hot * ink;
  // copper only as threads: where the phase is flat there are no stripes for it to run beside
  float thread = smoothstep(.9, .99, sin(ph + 2.3) * sharp) * clamp(d.b, 0., 1.) * smoothstep(.04, .14, rate);

  vec3 col = uBase;
  col = mix(col, uC1.rgb * (.5 + .7 * smoothstep(-.3, 1., w)), body);
  col = mix(col, uC2.rgb, pink * uC2.a);
  col = mix(col, mix(uC2.rgb, vec3(1., .88, .95), .75), core * .85);
  col = mix(col, uC3.rgb, thread * uC3.a);
  // a faint violet where the hot pink is broad
  col += uC4.rgb * uC4.a * hot * ink * (1. - sharp) * .12;

  // gold: a hot metal of its own on the same stripes, gold to white on the crests and glowing red in
  // the troughs (a dark brass would read as mud). As it is eaten it keeps its colour and narrows
  // instead: thick gold covers whole stripes, thin gold only their crests, then nothing
  vec4 au4 = texture2D(uGold, vUv);
  float au = clamp(au4.r, 0., 1.);
  float heat = clamp(au4.g, 0., 1.);
  float lift = w + (1. - sharp) * .35;
  float crest = mix(.92, -1.3, au);
  float auM = smoothstep(crest - .1, crest + .1, lift) * smoothstep(.01, .07, au);
  vec3 gcol = mix(uC1.rgb * 1.3 + vec3(.16, .03, 0.), uAu, smoothstep(-.55, .4, w));
  gcol = mix(gcol, vec3(1., .96, .8), smoothstep(.8, .99, w) * .65);
  col = mix(col, gcol, auM);

  // the tube's slope across the stripe tilts its surface toward or away from the light
  vec2 slope = cos(ph) * sharp * g * min(1., body + pink + auM) * 1.6;
  vec3 n = normalize(vec3(-slope, 1.));
  vec3 L3 = normalize(vec3(uLight, 1.1));
  float diffuse = .62 + .38 * dot(n, L3);
  col = uBase + (col - uBase) * diffuse;
  float spec = pow(max(dot(reflect(-L3, n), vec3(0., 0., 1.)), 0.), 22.) * min(1., body + pink + auM);
  col += mix(mix(vec3(1., .88, .94), uC2.rgb, .35), vec3(1., .93, .7), auM) * spec * (.45 + .3 * auM);
  // fresh gold glows white-yellow
  col += vec3(1., .86, .5) * heat * heat * .75;

  col *= 1. + uKick * .18;
  float aspect = res.x / res.y;
  float vig = smoothstep(1.3, .3, length((vUv - .5) * vec2(aspect * .78, 1.)));
  col = mix(uBase, col, .68 + .32 * vig);
  col += (hash(gl_FragCoord.xy + fract(t * 7.)) - .5) / 200.;
  gl_FragColor = vec4(col, 1.);
}`;

function compile(gl: GL, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
  return s;
}

// The float16 texture format this context can render to and filter, or null.
function halfFloat(gl: GL): { internal: number; type: number } | null {
  if ('RGBA16F' in gl) {
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) return null;
    return { internal: gl.RGBA16F, type: gl.HALF_FLOAT };
  }
  const half = gl.getExtension('OES_texture_half_float');
  if (!half || !gl.getExtension('OES_texture_half_float_linear')) return null;
  gl.getExtension('EXT_color_buffer_half_float');
  return { internal: gl.RGBA, type: half.HALF_FLOAT_OES };
}

function gridSize(short: number, w: number, h: number): [number, number] {
  const aspect = w / h;
  return aspect >= 1 ? [Math.round(short * aspect), short] : [short, Math.round(short / aspect)];
}

export function createFluid(gl: GL): Fluid | null {
  const fmt = halfFloat(gl);
  // the phase wants float32 (half floats step visibly once it is multiplied into many stripes)
  const full = 'RGBA32F' in gl && gl.getExtension('EXT_color_buffer_float') && gl.getExtension('OES_texture_float_linear') ? { internal: gl.RGBA32F, type: gl.FLOAT } : null;
  if (!fmt) return null;

  const targets: Target[] = [];
  function target(w: number, h: number, f = fmt): Target | null {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, f!.internal, w, h, 0, gl.RGBA, f!.type, null);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      gl.deleteFramebuffer(fb);
      gl.deleteTexture(tex);
      return null;
    }
    const t = { tex, fb, w, h };
    targets.push(t);
    return t;
  }
  function pair(w: number, h: number, f = fmt): Pair | null {
    const a = target(w, h, f);
    const b = a && target(w, h, f);
    if (!a || !b) return null;
    const p: Pair = {
      read: a,
      write: b,
      swap() {
        const x = p.read;
        p.read = p.write;
        p.write = x;
      },
    };
    return p;
  }
  function freeTargets(): void {
    for (const t of targets) {
      gl.deleteFramebuffer(t.fb);
      gl.deleteTexture(t.tex);
    }
    targets.length = 0;
  }

  const shaders: WebGLShader[] = [];
  const programs: WebGLProgram[] = [];
  let vert: WebGLShader;
  function prog(src: string, names: string[]): Prog {
    const fs = compile(gl, gl.FRAGMENT_SHADER, src);
    shaders.push(fs);
    const p = gl.createProgram()!;
    gl.attachShader(p, vert);
    gl.attachShader(p, fs);
    gl.bindAttribLocation(p, 0, 'p');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link');
    programs.push(p);
    const u: Prog['u'] = {};
    for (const n of ['texel', ...names]) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }

  let shockP: Prog, segP: Prog, metabolise: Prog, floodP: Prog, ring: Prog, setB: Prog, readP: Prog;
  let feed: Prog, splat: Prog, advect: Prog, advectMC: Prog, divergence: Prog, curlP: Prog, vorticity: Prog, stir: Prog, pressureP: Prog, gradient: Prog, scale: Prog, display: Prog;
  try {
    vert = compile(gl, gl.VERTEX_SHADER, VERT);
    shaders.push(vert);
    feed = prog(FEED_FS, ['uDye', 't', 'aspect', 'amount']);
    splat = prog(SPLAT, ['uTarget', 'aspect', 'color', 'point', 'radius', 'spin', 'cap']);
    advect = prog(ADVECT, ['uVelocity', 'uSource', 'simTexel', 'dt', 'fade']);
    advectMC = prog(ADVECT_MC, ['uVelocity', 'uSource', 'simTexel', 'srcTexel', 'dt', 'fade']);
    divergence = prog(DIVERGENCE, ['uVelocity']);
    curlP = prog(CURL_FS, ['uVelocity']);
    vorticity = prog(VORTICITY, ['uVelocity', 'uCurl', 'curl', 'dt']);
    stir = prog(STIR, ['uVelocity', 't', 'aspect', 'strength', 'dt']);
    pressureP = prog(PRESSURE, ['uPressure', 'uDivergence']);
    gradient = prog(GRADIENT, ['uPressure', 'uVelocity']);
    scale = prog(SCALE, ['uTexture', 'value']);
    shockP = prog(SHOCK, ['uSource', 'c', 'R', 'width', 'amp', 'heat', 'aspect']);
    segP = prog(SEG, ['uTarget', 'aspect', 'color', 'a', 'b', 'radius', 'radial', 'cap']);
    metabolise = prog(METABOLISE, ['uGold', 't', 'dt', 'aspect']);
    floodP = prog(FLOOD, ['uGold', 'origin', 'radius', 'dir', 'paint', 't', 'aspect']);
    ring = prog(RING, ['uVelocity', 'origin', 'radius', 'push', 'swirl', 't', 'aspect']);
    setB = prog(SET_B, ['uGold', 'value']);
    readP = prog(READ, ['uGold', 'srcTexel']);
    display = prog(DISPLAY, ['uDye', 'uGold', 'uAu', 'dyeTexel', 'res', 'uBase', 'uC1', 'uC2', 'uC3', 'uC4', 'uLight', 'uKick', 'uK', 't']);
  } catch (e) {
    console.warn('fluid: shaders', e);
    for (const p of programs) gl.deleteProgram(p);
    for (const s of shaders) gl.deleteShader(s);
    return null;
  }

  let velocity: Pair, dye: Pair, pressure: Pair, div: Target, curl: Target, gold: Pair, reveal: Target | null = null;
  let readBuf = new Uint8Array(0);
  let front: FloodFront | null = null;
  // the needles of gold in flight: from a to b (uv), over t seconds, age so far, how hard they land
  const needles: { ax: number; ay: number; bx: number; by: number; t: number; age: number; impact: number }[] = [];
  // the shock rings running out from impacts
  const shocks: { x: number; y: number; age: number; impact: number }[] = [];
  let simW = 0;
  let simH = 0;
  let aspect = 1;
  let time = Math.random() * 100;
  let splatDue = 0;

  // draws `p` into `to` (null: the canvas), with `texel` set for that grid
  function run(p: Prog, to: Target | null, w: number, h: number, texel: [number, number]): void {
    gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.fb : null);
    gl.viewport(0, 0, w, h);
    gl.uniform2f(p.u.texel, texel[0], texel[1]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function bind(unit: number, t: Target, loc: WebGLUniformLocation | null): void {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.uniform1i(loc, unit);
  }
  const simTexel = (): [number, number] => [1 / simW, 1 / simH];
  const dyeTexel = (): [number, number] => [1 / dye.read.w, 1 / dye.read.h];

  function splatInto(p: Pair, x: number, y: number, c: [number, number, number, number], radius: number, spinBy = 0): void {
    gl.useProgram(splat.p);
    bind(0, p.read, splat.u.uTarget);
    gl.uniform1f(splat.u.aspect, aspect);
    gl.uniform2f(splat.u.point, x, y);
    gl.uniform4f(splat.u.color, c[0], c[1], c[2], c[3]);
    gl.uniform1f(splat.u.cap, p === dye ? 1 : p === gold ? 2 : 0);
    gl.uniform1f(splat.u.radius, radius);
    gl.uniform1f(splat.u.spin, spinBy);
    run(splat, p.write, p.write.w, p.write.h, [1 / p.write.w, 1 / p.write.h]);
    p.swap();
  }

  // a jet of liquid: a push of momentum, and a drop of ink that rings the stripes around it (a bump in
  // the phase), sometimes hot pink, sometimes with copper
  function jet(x: number, y: number, vx: number, vy: number, strength = 1): void {
    const r = 0.0009 + Math.random() * 0.0018;
    splatInto(velocity, x, y, [vx, vy, 0, 0], r);
    const roll = Math.random();
    const ring = (Math.random() < 0.5 ? -1 : 1) * (0.03 + Math.random() * 0.04) * strength;
    splatInto(dye, x, y, [ring, roll < 0.35 ? 0.9 : 0, roll > 0.8 ? 0.8 : 0, 0.9], r * 2.2);
  }
  function randomJet(): void {
    const a = Math.random() * Math.PI * 2;
    const speed = 60 + Math.random() * 120;
    jet(0.05 + Math.random() * 0.9, 0.05 + Math.random() * 0.9, Math.cos(a) * speed, Math.sin(a) * speed);
  }

  function seg(p: Pair, a: [number, number], b: [number, number], c: [number, number, number, number], radius: number, radial = 0): void {
    gl.useProgram(segP.p);
    bind(0, p.read, segP.u.uTarget);
    gl.uniform1f(segP.u.aspect, aspect);
    gl.uniform2f(segP.u.a, a[0], a[1]);
    gl.uniform2f(segP.u.b, b[0], b[1]);
    gl.uniform4f(segP.u.color, c[0], c[1], c[2], c[3]);
    gl.uniform1f(segP.u.radius, radius);
    gl.uniform1f(segP.u.radial, radial);
    gl.uniform1f(segP.u.cap, p === dye ? 1 : p === gold ? 2 : 0);
    run(segP, p.write, p.write.w, p.write.h, [1 / p.write.w, 1 / p.write.h]);
    p.swap();
  }

  function needle(ax: number, ay: number, bx: number, by: number, t = NEEDLE_T, impact = 1): void {
    needles.push({ ax, ay, bx, by, t, age: 0, impact });
    if (needles.length > 4) needles.shift();
  }

  // A needle of gold from a random point on a random edge, aimed into the window within 25° of
  // straight in, a third to two thirds of the way across.
  function inject(): void {
    const edge = Math.floor(Math.random() * 4);
    const along = 0.15 + Math.random() * 0.7;
    const [x, y, a0] =
      edge === 0 ? [0, along, 0] : edge === 1 ? [1, along, Math.PI] : edge === 2 ? [along, 0, Math.PI / 2] : [along, 1, -Math.PI / 2];
    const a = a0 + (Math.random() - 0.5) * 0.9;
    const len = 0.38 + Math.random() * 0.3; // window heights
    const clampU = (v: number) => Math.min(0.92, Math.max(0.08, v));
    needle(x, y, clampU(x + (Math.cos(a) * len) / aspect), clampU(y + Math.sin(a) * len));
  }

  // Each frame the jet lays the stretch it crossed: a thin line of hot gold, and the liquid along it
  // thrown forward. Where it stops, the impact.
  function flyNeedles(dt: number): void {
    for (let i = needles.length - 1; i >= 0; i--) {
      const n = needles[i];
      const ease = (u: number) => 1 - Math.pow(1 - u, 1.5);
      const e0 = ease(Math.min(1, n.age / n.t));
      n.age += dt;
      const e1 = ease(Math.min(1, n.age / n.t));
      const at = (e: number): [number, number] => [n.ax + (n.bx - n.ax) * e, n.ay + (n.by - n.ay) * e];
      const dx = (n.bx - n.ax) * aspect;
      const dy = n.by - n.ay;
      const len = Math.hypot(dx, dy) || 1;
      const speed = NEEDLE_SPEED * (1 - 0.45 * e1);
      const v: [number, number, number, number] = [(dx / len) * speed, (dy / len) * speed, 0, 0];
      seg(velocity, at(e0), at(e1), v, 0.00022);
      seg(gold, at(e0), at(e1), [1, 1, 0, 0], 0.00007);
      if (e1 >= 1) {
        const b: [number, number] = [n.bx, n.by];
        // the landing: the jet stops dead (its last stretch is braked), a bead of gold splashes, and a
        // shock ring sets off
        seg(velocity, at(0.6), b, [-v[0] * 0.7, -v[1] * 0.7, 0, 0], 0.0004);
        seg(velocity, b, b, [0, 0, 0, 0], 0.003, 500 * n.impact);
        seg(gold, b, b, [0.95, 1, 0, 0], 0.00026 * n.impact);
        shocks.push({ x: n.bx, y: n.by, age: 0, impact: n.impact });
        if (shocks.length > 4) shocks.shift();
        needles.splice(i, 1);
      }
    }
  }

  // Each shock ring moves out fast and slows, shoving less as it goes.
  function runShocks(dt: number): void {
    for (let i = shocks.length - 1; i >= 0; i--) {
      const k = shocks[i];
      k.age += dt;
      const u = k.age / SHOCK_T;
      if (u >= 1) {
        shocks.splice(i, 1);
        continue;
      }
      const R = SHOCK_REACH * (1 - Math.pow(1 - u, 2.2)) + 0.01;
      // the shove per frame follows the ring's speed, so the stripes move with it
      const speed = SHOCK_REACH * 2.2 * Math.pow(1 - u, 1.2) / SHOCK_T;
      const amp = Math.min(0.025, speed * dt * 0.7) * k.impact * (1 - u * 0.7);
      const width = 0.025 + 0.05 * u;
      // only the stripes are shoved: the gold bead stays where it landed (dragged along, it swells
      // into a bubble)
      gl.useProgram(shockP.p);
      bind(0, dye.read, shockP.u.uSource);
      gl.uniform2f(shockP.u.c, k.x, k.y);
      gl.uniform1f(shockP.u.R, R);
      gl.uniform1f(shockP.u.width, width);
      gl.uniform1f(shockP.u.amp, amp);
      gl.uniform1f(shockP.u.heat, 0);
      gl.uniform1f(shockP.u.aspect, aspect);
      run(shockP, dye.write, dye.write.w, dye.write.h, dyeTexel());
      dye.swap();
    }
  }

  function goldStep(dt: number): void {
    gl.useProgram(metabolise.p);
    bind(0, gold.read, metabolise.u.uGold);
    gl.uniform1f(metabolise.u.t, time);
    gl.uniform1f(metabolise.u.dt, dt);
    gl.uniform1f(metabolise.u.aspect, aspect);
    run(metabolise, gold.write, gold.write.w, gold.write.h, dyeTexel());
    gold.swap();
    if (front) {
      gl.useProgram(floodP.p);
      bind(0, gold.read, floodP.u.uGold);
      gl.uniform2f(floodP.u.origin, front.x, front.y);
      gl.uniform1f(floodP.u.radius, front.r);
      gl.uniform1f(floodP.u.dir, front.dir);
      gl.uniform1f(floodP.u.paint, front.paint);
      gl.uniform1f(floodP.u.t, time);
      gl.uniform1f(floodP.u.aspect, aspect);
      run(floodP, gold.write, gold.write.w, gold.write.h, dyeTexel());
      gold.swap();
    }
  }

  function ringPush(dt: number): void {
    if (!front || (!front.push && !front.swirl)) return;
    gl.useProgram(ring.p);
    bind(0, velocity.read, ring.u.uVelocity);
    gl.uniform2f(ring.u.origin, front.x, front.y);
    gl.uniform1f(ring.u.radius, front.r);
    gl.uniform1f(ring.u.push, front.push * front.dir * dt);
    gl.uniform1f(ring.u.swirl, front.swirl * dt);
    gl.uniform1f(ring.u.t, time);
    gl.uniform1f(ring.u.aspect, aspect);
    run(ring, velocity.write, simW, simH, simTexel());
    velocity.swap();
  }

  function feedInk(amount: number): void {
    gl.useProgram(feed.p);
    bind(0, dye.read, feed.u.uDye);
    gl.uniform1f(feed.u.t, time);
    gl.uniform1f(feed.u.aspect, aspect);
    gl.uniform1f(feed.u.amount, amount);
    run(feed, dye.write, dye.write.w, dye.write.h, dyeTexel());
    dye.swap();
  }

  function step(dt: number): void {
    dt = Math.min(dt, 1 / 30);
    time += dt;
    const st = simTexel();
    gl.disable(gl.BLEND);

    // stirring everywhere
    gl.useProgram(stir.p);
    bind(0, velocity.read, stir.u.uVelocity);
    gl.uniform1f(stir.u.t, time);
    gl.uniform1f(stir.u.aspect, aspect);
    gl.uniform1f(stir.u.strength, 16);
    gl.uniform1f(stir.u.dt, dt);
    run(stir, velocity.write, simW, simH, st);
    velocity.swap();
    flyNeedles(dt);
    ringPush(dt);

    // the curl, and the push that keeps each eddy turning
    gl.useProgram(curlP.p);
    bind(0, velocity.read, curlP.u.uVelocity);
    run(curlP, curl, simW, simH, st);
    gl.useProgram(vorticity.p);
    bind(0, velocity.read, vorticity.u.uVelocity);
    bind(1, curl, vorticity.u.uCurl);
    gl.uniform1f(vorticity.u.curl, CURL);
    gl.uniform1f(vorticity.u.dt, dt);
    run(vorticity, velocity.write, simW, simH, st);
    velocity.swap();

    // make it incompressible: solve for the pressure and take its gradient away
    gl.useProgram(divergence.p);
    bind(0, velocity.read, divergence.u.uVelocity);
    run(divergence, div, simW, simH, st);
    gl.useProgram(scale.p);
    bind(0, pressure.read, scale.u.uTexture);
    gl.uniform1f(scale.u.value, 0.8);
    run(scale, pressure.write, simW, simH, st);
    pressure.swap();
    gl.useProgram(pressureP.p);
    bind(1, div, pressureP.u.uDivergence);
    for (let i = 0; i < PRESSURE_ITERATIONS; i++) {
      bind(0, pressure.read, pressureP.u.uPressure);
      run(pressureP, pressure.write, simW, simH, st);
      pressure.swap();
    }
    gl.useProgram(gradient.p);
    bind(0, pressure.read, gradient.u.uPressure);
    bind(1, velocity.read, gradient.u.uVelocity);
    run(gradient, velocity.write, simW, simH, st);
    velocity.swap();

    // carry the velocity, then the dye, along the flow
    gl.useProgram(advect.p);
    gl.uniform2f(advect.u.simTexel, st[0], st[1]);
    gl.uniform1f(advect.u.dt, dt);
    bind(0, velocity.read, advect.u.uVelocity);
    bind(1, velocity.read, advect.u.uSource);
    gl.uniform1f(advect.u.fade, VELOCITY_FADE);
    run(advect, velocity.write, simW, simH, st);
    velocity.swap();
    gl.useProgram(advectMC.p);
    gl.uniform2f(advectMC.u.simTexel, st[0], st[1]);
    gl.uniform2f(advectMC.u.srcTexel, ...dyeTexel());
    gl.uniform1f(advectMC.u.dt, dt);
    bind(0, velocity.read, advectMC.u.uVelocity);
    bind(1, dye.read, advectMC.u.uSource);
    gl.uniform1f(advectMC.u.fade, DYE_FADE);
    run(advectMC, dye.write, dye.write.w, dye.write.h, dyeTexel());
    dye.swap();
    bind(1, gold.read, advectMC.u.uSource);
    run(advectMC, gold.write, gold.write.w, gold.write.h, dyeTexel());
    gold.swap();
    goldStep(dt);
    runShocks(dt);

    feedInk(1 - Math.exp(-FEED * dt));

    // new jets of liquid a few times a second
    splatDue += dt * SPLATS_PER_SECOND;
    while (splatDue >= 1) {
      splatDue -= 1;
      randomJet();
    }
  }

  function build(canvasW: number, canvasH: number): boolean {
    freeTargets();
    [simW, simH] = gridSize(SIM, canvasW, canvasH);
    const [dw, dh] = gridSize(DYE, canvasW, canvasH);
    aspect = canvasW / canvasH;
    const v = pair(simW, simH);
    const d = (full && pair(dw, dh, full)) || pair(dw, dh);
    const pr = pair(simW, simH);
    const dv = target(simW, simH);
    const cu = target(simW, simH);
    const au = pair(dw, dh);
    const [rw, rh] = gridSize(READ_SHORT, canvasW, canvasH);
    const rd = target(rw, rh, { internal: gl.RGBA, type: gl.UNSIGNED_BYTE });
    if (!v || !d || !pr || !dv || !cu || !au || !rd) return false;
    gold = au;
    reveal = rd;
    readBuf = new Uint8Array(rw * rh * 4);
    needles.length = 0;
    shocks.length = 0;
    velocity = v;
    dye = d;
    pressure = pr;
    div = dv;
    curl = cu;
    // start already marbled: lay the pattern down, drop some ink, and let it run a few seconds so it is
    // folded into threads before the first frame is seen
    feedInk(1);
    for (let i = 0; i < 10; i++) randomJet();
    for (let i = 0; i < 150; i++) step(1 / 60);
    return true;
  }

  const fluid: Fluid = {
    resize(canvasW, canvasH) {
      const [w, h] = gridSize(SIM, canvasW, canvasH);
      if (w === simW && h === simH) return;
      build(canvasW, canvasH);
    },
    step,
    render(canvasW, canvasH, look) {
      gl.useProgram(display.p);
      bind(0, dye.read, display.u.uDye);
      bind(1, gold.read, display.u.uGold);
      gl.uniform3f(display.u.uAu, ...look.gold);
      const dt = dyeTexel();
      gl.uniform2f(display.u.dyeTexel, dt[0], dt[1]);
      gl.uniform2f(display.u.res, canvasW, canvasH);
      gl.uniform3f(display.u.uBase, ...look.base);
      gl.uniform4f(display.u.uC1, ...look.c1);
      gl.uniform4f(display.u.uC2, ...look.c2);
      gl.uniform4f(display.u.uC3, ...look.c3);
      gl.uniform4f(display.u.uC4, ...look.c4);
      gl.uniform2f(display.u.uLight, Math.cos(look.light), Math.sin(look.light));
      gl.uniform1f(display.u.uKick, look.kick);
      gl.uniform1f(display.u.uK, STRIPES);
      gl.uniform1f(display.u.t, time);
      run(display, null, canvasW, canvasH, dt);
    },
    push(x, y, vx, vy) {
      const speed = Math.hypot(vx, vy);
      if (speed < 0.02) return;
      splatInto(velocity, x, y, [vx * simW * 0.5, vy * simH * 0.5, 0, 0], 0.0011);
    },
    spin(x, y, dir) {
      splatInto(velocity, x, y, [0, 0, 0, 0], 0.012, dir * 900);
      jet(x, y, 0, 0, 1.4);
    },
    inject,
    needle,
    flood(f) {
      front = f;
    },
    floodReset(dir) {
      gl.useProgram(setB.p);
      bind(0, gold.read, setB.u.uGold);
      gl.uniform1f(setB.u.value, dir > 0 ? 0 : 1);
      run(setB, gold.write, gold.write.w, gold.write.h, dyeTexel());
      gold.swap();
    },
    revealMap() {
      if (!reveal) return null;
      gl.useProgram(readP.p);
      bind(0, gold.read, readP.u.uGold);
      gl.uniform2f(readP.u.srcTexel, ...dyeTexel());
      run(readP, reveal, reveal.w, reveal.h, [1 / reveal.w, 1 / reveal.h]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, reveal.fb);
      gl.readPixels(0, 0, reveal.w, reveal.h, gl.RGBA, gl.UNSIGNED_BYTE, readBuf);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { data: readBuf, w: reveal.w, h: reveal.h };
    },
    dispose() {
      freeTargets();
      for (const p of programs) gl.deleteProgram(p);
      for (const s of shaders) gl.deleteShader(s);
    },
  };
  return fluid;
}
