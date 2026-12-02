// The gas behind the glass, drawn live: a small WebGL canvas (a quarter of the window's resolution,
// smoothed up by the browser) renders two layers of self-warped noise in the theme's aurora colours:
// far banks that drift slowly and near plumes lit from one side, so the folds have shadowed and
// sunlit faces like smoke. The 媒体库 page's look is the reference: big soft plumes, deep folds, no
// fine lines; every page stays within it.
//
// It answers the window:
//   - the pages sit side by side in the gas, in tab order, and the near layer moves twice as far as
//     the far one, so changing page travels through it with depth. Position, tint, the angle of the
//     light and how much gas there is all ride on springs, so a change never steps, not even when the
//     page changes again mid-way;
//   - a page change speeds the flow and stirs a vortex under the new tab (under 熔流, a needle of molten
//     gold shoots in from a random edge instead; fluid.ts);
//   - the pointer drags the gas behind it. Both go into a small wake field (a displacement map that
//     carries itself along, spreads and fades) when the GPU can render half floats; otherwise the
//     vortex is drawn directly and the pointer is ignored.
// It runs at 30 fps while calm and 60 while moving, stops while the window is hidden, and draws one
// still frame under prefers-reduced-motion. Without WebGL the CSS lights (.aurora i) stay instead.

import { isDark, onTheme, theme } from './theme.ts';
import { createFluid, type Fluid, type FloodFront, type FluidLook } from './fluid.ts';

type GL = WebGLRenderingContext | WebGL2RenderingContext;

const VERT = `attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}`;

const NOISE = `
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1., 0.)), u.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), u.x), u.y);
}
float fbm(vec2 p){
  float v = 0., a = .5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 4; i++){ v += a * noise(p); p = m * p; a *= .45; }
  return v;
}`;

const FRAG = `
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform float uKick;
uniform vec2 uScene;
uniform float uHue;
uniform float uLight;
uniform float uCover;
uniform vec3 uSwirl;
uniform sampler2D uWake;
uniform float uWakeOn;
uniform vec3 uBase;
uniform vec4 uC1;
uniform vec4 uC2;
uniform vec4 uC3;
uniform vec4 uC4;
uniform float uDark;
${NOISE}
vec3 hue(vec3 c, float a){
  const vec3 k = vec3(.57735);
  float ca = cos(a);
  return c * ca + cross(k, c) * sin(a) + k * dot(k, c) * (1. - ca);
}
// the gas: a density warped twice by itself, so it rolls and folds like smoke
float gas(vec2 p, float t, out vec2 q, out vec2 r){
  q = vec2(fbm(p + vec2(0., t * .42)), fbm(p + vec2(5.2, 1.3) - vec2(t * .33, 0.)));
  r = vec2(fbm(p + 3.1 * q + vec2(1.7, 9.2) + t * .26), fbm(p + 3.1 * q + vec2(8.3, 2.8) - t * .21));
  return fbm(p + 2.5 * r);
}
vec2 twirl(vec2 p, vec2 c, float a){
  vec2 d = p - c;
  float k = a * exp(-dot(d, d) * 3.);
  float s = sin(k), co = cos(k);
  return c + vec2(co * d.x - s * d.y, s * d.x + co * d.y);
}

void main(){
  vec2 uv = gl_FragCoord.xy / uRes;
  float aspect = uRes.x / uRes.y;
  vec2 s = (uv - .5) * vec2(aspect, 1.);
  vec2 wake = texture2D(uWake, uv).xy * uWakeOn;
  s = twirl(s - wake, uSwirl.xy, uSwirl.z);
  float t = uTime;
  vec2 L = vec2(cos(uLight), sin(uLight));

  // far banks: broad and slow, and they move half as far as the near gas, which gives the depth
  vec2 qb, rb;
  float db = gas(s * vec2(.34, .5) + uScene * .5 + vec2(11.3, 4.1), t * .55, qb, rb);
  // near plumes; a second look toward the light says which faces it sees
  vec2 pf = s * vec2(.5, .72) + uScene;
  vec2 q, r, ql, rl;
  float f = gas(pf, t, q, r);
  float fl = gas(pf + L * .16, t, ql, rl);
  float lit = smoothstep(-.12, .12, f - fl);

  vec3 col = uBase;
  vec3 farC = mix(uC1.rgb, uC3.rgb, smoothstep(.3, .8, qb.y));
  col = mix(col, mix(uBase, farC, .55), smoothstep(.35, .85, db) * .5 * uCover);
  col = mix(col, uC1.rgb, smoothstep(.28, .82, f) * uC1.a * uCover);
  col = mix(col, uC2.rgb, smoothstep(.32, .88, q.x) * uC2.a * uCover);
  col = mix(col, uC3.rgb, smoothstep(.42, .92, r.y) * uC3.a * uCover);
  col = mix(col, uC4.rgb, smoothstep(.5, .95, q.y * r.x * 1.7) * uC4.a * uCover);
  // light and shadow on the gas: the folds turned from the light sink, the faces toward it lift
  col = uBase + (col - uBase) * (uDark > .5 ? mix(.45, 1.34, lit) : mix(.84, 1.08, lit));

  // the sunlit rims, and a little glow where the gas has been stirred
  float rim = smoothstep(.45, .62, f) * (1. - smoothstep(.62, .85, f)) * lit;
  vec3 glow = mix(vec3(1.), uC2.rgb, .45);
  col += glow * rim * (uDark > .5 ? .09 : .04);
  col += glow * min(length(wake) * 1.5, .3) * smoothstep(.3, .8, f) * (uDark > .5 ? .4 : .18);

  col = hue(col - uBase, uHue) + uBase;
  col *= 1. + uKick * (uDark > .5 ? .22 : .07);

  // keep the edges from going flat or blown, and dither so the smooth gradients do not band
  float vig = smoothstep(1.25, .2, length((uv - .5) * vec2(aspect * .8, 1.)));
  col = mix(uBase, col, .78 + .22 * vig);
  col += (hash(gl_FragCoord.xy + fract(t * 7.)) - .5) / 170.;
  gl_FragColor = vec4(col, 1.);
}`;

// 熔流 (the molten theme): a heavy liquid metal instead of a gas. Slow vortices wind the field into
// hooks and curls, then it is warped three times by itself, hard, so it tears into marbled bands:
// near-black between them, a crimson body, hot pink where it is thickest (white-hot at the core),
// copper veins along the edges of the bands and thin dark seams between them, the way inks marble.
// A second look a little toward the light gives each band a lit face and a shadowed one, and a tight
// highlight on the crests, so it reads as dense and glossy rather than as smoke.
// Colours: uC1 crimson body, uC2 hot pink, uC3 copper, uC4 the rare violet glow (CSS --aurora-*).
const MOLTEN = `
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform float uKick;
uniform vec2 uScene;
uniform float uHue;
uniform float uLight;
uniform float uCover;
uniform vec3 uSwirl;
uniform sampler2D uWake;
uniform float uWakeOn;
uniform vec3 uBase;
uniform vec4 uC1;
uniform vec4 uC2;
uniform vec4 uC3;
uniform vec4 uC4;
${NOISE}
vec3 hue(vec3 c, float a){
  const vec3 k = vec3(.57735);
  float ca = cos(a);
  return c * ca + cross(k, c) * sin(a) + k * dot(k, c) * (1. - ca);
}
vec2 twirl(vec2 p, vec2 c, float a, float r){
  vec2 d = p - c;
  float k = a * exp(-dot(d, d) / r);
  float s = sin(k), co = cos(k);
  return c + vec2(co * d.x - s * d.y, s * d.x + co * d.y);
}
// the liquid: wound by three slow vortices, then torn into bands by warping it with itself
float melt(vec2 p, float t, out vec2 q, out vec2 r){
  // five vortices of either hand, small and strong, drifting slowly: they wind the bands into hooks
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    vec2 c = vec2(sin(t * .053 + fi * 2.39) * 1.5, cos(t * .041 + fi * 1.73) * .85);
    float turn = (mod(fi, 2.) < .5 ? 3.6 : -3.3) * (.75 + .25 * sin(t * .08 + fi * 1.3));
    p = twirl(p, c, turn, .14);
  }
  q = vec2(fbm(p + vec2(0., t * .1)), fbm(p + vec2(5.2, 1.3) - vec2(t * .08, 0.)));
  r = vec2(fbm(p + 4. * q + vec2(1.7, 9.2) + t * .06), fbm(p + 4. * q + vec2(8.3, 2.8) - t * .05));
  return fbm(p + 4.4 * r);
}

void main(){
  vec2 uv = gl_FragCoord.xy / uRes;
  float aspect = uRes.x / uRes.y;
  vec2 s = (uv - .5) * vec2(aspect, 1.);
  vec2 wake = texture2D(uWake, uv).xy * uWakeOn;
  s = twirl(s - wake, uSwirl.xy, uSwirl.z, .33);
  float t = uTime * .8;
  vec2 L = vec2(cos(uLight), sin(uLight));

  vec2 p = s * vec2(1.45, 1.6) + uScene * .7;
  vec2 q, r, ql, rl;
  float d = melt(p, t, q, r);
  float dl = melt(p + L * .025, t, ql, rl);
  float slope = (d - dl) * 14.;            // > 0 where the band faces the light
  float lit = clamp(.5 + slope, 0., 1.);

  // fine streaks that run along the flow, like ink drawn through the liquid
  float streak = .5 + .5 * sin(d * 38. + r.x * 6. + q.y * 3.);
  // the bands have crisp edges, as a dense liquid does against another
  float body = smoothstep(.44, .5, d);     // the crimson
  float tube = smoothstep(.36, .5, r.y);   // where the pink runs
  float hot = smoothstep(.55, .6, d) * tube;   // the pink tubes

  vec3 col = uBase;
  // where the liquid thins it is almost black, with a dull crimson haze so it never goes flat
  col = mix(col, uC1.rgb * .28, smoothstep(.27, .45, d) * .85);
  col = mix(col, uC1.rgb * (.55 + .5 * streak), body);
  // the pink is shaded within itself: deeper near its edge, brighter toward the thick middle
  col = mix(col, uC2.rgb * (.66 + .16 * streak + .3 * smoothstep(.58, .8, d)), hot * uC2.a);
  // white-hot cores in the thickest tubes
  col = mix(col, mix(uC2.rgb, vec3(1., .86, .93), .6), smoothstep(.72, .88, d) * tube);
  // each pink tube is outlined by a bright rim where it meets the crimson
  float rim = exp(-pow((d - .575) / .012, 2.)) * tube;
  col = mix(col, mix(uC2.rgb, vec3(1., .8, .9), .45), rim * .8);
  // copper: a vein along the edge of the crimson, and loose threads drifting in the dark
  float vein = exp(-pow((d - .44) / .02, 2.)) * smoothstep(.42, .66, q.x);
  float thread = smoothstep(.82, 1., sin(d * 26. + q.y * 5.)) * (1. - body) * smoothstep(.28, .4, d) * smoothstep(.4, .64, q.x);
  col = mix(col, uC3.rgb, max(vein, thread) * uC3.a);
  // a thin black seam where each band ends
  float seam = exp(-pow((d - .41) / .014, 2.));
  col = mix(col, uBase, seam * .75);
  // now and then a violet glow deep in the liquid
  float glow = smoothstep(.62, .9, fbm(s * .7 + vec2(t * .021, -t * .017) + 7.3));
  col += uC4.rgb * glow * body * .5 * uC4.a;

  // a heavy metal: the bands are shaded, softly, by which way they face, and only the pink tubes
  // carry a gloss on their crests
  col = uBase + (col - uBase) * mix(.72, 1.2, lit);
  float spec = pow(clamp(slope * .7 + .1, 0., 1.), 4.) * hot;
  col += mix(vec3(1., .84, .92), uC2.rgb, .35) * spec * .45;
  col += uC2.rgb * min(length(wake) * 1.5, .3) * body * .35;

  col = hue(col - uBase, uHue * .35) + uBase;
  col = mix(uBase, col, uCover);
  col *= 1. + uKick * .2;
  // heavier at the edges, so the light pools in the middle of the window
  float vig = smoothstep(1.3, .25, length((uv - .5) * vec2(aspect * .78, 1.)));
  col = mix(uBase, col, .62 + .38 * vig);
  col += (hash(gl_FragCoord.xy + fract(t * 7.)) - .5) / 170.;
  gl_FragColor = vec4(col, 1.);
}`;

// The wake: rg is how far the gas at each point has been pushed (in the same units as the field).
const WAKE = `
precision highp float;
uniform sampler2D uPrev;
uniform vec2 uRes;
uniform float uDt;
uniform vec4 uPtr;
uniform vec4 uBurst;
void main(){
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 px = 1. / uRes;
  float aspect = uRes.x / uRes.y;
  vec2 s = (uv - .5) * vec2(aspect, 1.);
  // carried along by itself, spread to the neighbours, fading
  vec2 d0 = texture2D(uPrev, uv).xy;
  vec2 d = texture2D(uPrev, uv - d0 * vec2(1. / aspect, 1.) * uDt * 2.5).xy;
  vec2 n = texture2D(uPrev, uv + vec2(px.x, 0.)).xy + texture2D(uPrev, uv - vec2(px.x, 0.)).xy
         + texture2D(uPrev, uv + vec2(0., px.y)).xy + texture2D(uPrev, uv - vec2(0., px.y)).xy;
  d = mix(d, n * .25, .2) * exp(-uDt * .85);
  // the pointer drags the gas along
  vec2 pd = s - uPtr.xy;
  d += uPtr.zw * uDt * exp(-dot(pd, pd) / .02) * 1.3;
  // a page change turns a vortex under the tab
  vec2 bd = s - uBurst.xy;
  d += vec2(-bd.y, bd.x) * uBurst.z * exp(-dot(bd, bd) / uBurst.w);
  gl_FragColor = vec4(clamp(d, -.6, .6), 0., 1.);
}`;

// A change of theme (theme-morph.ts): the window as it was, copied before the change, laid over the
// new field and torn open from the point the theme was picked at. For a moment the old world is drawn
// in toward that point; then the new one bursts out of it behind a ragged front that throws the old
// world ahead of itself, splits its colours, and leaves flakes of it behind that come apart. Into
// 熔流 the old world chars and reddens before the metal reaches it and the flakes burn at their edges;
// into the gas it lights up instead and goes to wisps. The rim of the front is a hot core in a broad
// glow of the new theme's colours, throwing sparks; on the light theme it is laid over, not added,
// so it still shows on a pale ground. Everything is in window heights from the origin.
const MORPH = `
precision highp float;
uniform sampler2D uOld;
uniform vec2 uRes;
uniform vec2 uO;
uniform float uR;
uniform float uPinch;
uniform float uFlash;
uniform float uT;
uniform float uEnd;
uniform float uBurn;
uniform float uOver;
uniform vec3 uCore;
uniform vec3 uOuter;
uniform vec3 uTint;
${NOISE}
vec3 old(vec2 d, vec2 split, float aspect){
  vec2 k = vec2(1. / aspect, 1.);
  vec2 u = uO + d * k;
  vec2 c = split * k;
  return vec3(texture2D(uOld, u - c).r, texture2D(uOld, u).g, texture2D(uOld, u + c).b);
}
void main(){
  float aspect = uRes.x / uRes.y;
  vec2 d = (gl_FragCoord.xy / uRes - uO) * vec2(aspect, 1.);
  float dist = length(d) + 1e-5;
  vec2 n = d / dist;
  float grow = min(1., uR * 2.2);
  // the front: broad lobes drifting round it, and finer fingers on them
  float rag = (fbm(n * 1.7 + d * 1.2 + vec2(uT * .3, -uT * .2)) - .5) * .36 * grow
            + (noise(d * 11. + n * 3. - uT * 1.6) - .5) * .07 * grow;
  float s = dist - uR - rag;
  float ahead = max(s, 0.);
  float behind = max(-s, 0.);
  // the old world: pulled in toward the burst at first, then thrown ahead of the front, its colours split
  float pull = uPinch * .2 * exp(-dist * dist / .12) * dist / (dist + .04);
  float shove = .085 * exp(-ahead / .06) * grow;
  float split = .016 * exp(-ahead / .05) * grow + uPinch * .008;
  vec3 o = old(d + n * (pull - shove), n * split, aspect);
  float near = exp(-ahead / .09) * grow;
  // into 熔流 it chars before the metal reaches it; into the gas it lights up in the rim's colours
  vec3 charred = o * mix(vec3(1.), vec3(.6, .2, .12), near) * (1. - .5 * near);
  vec3 lit = o + (uOuter * .5 + uTint * .3) * near * .55;
  o = mix(lit, charred, uBurn);
  // where the old world still is: ahead of the front, and in flakes it leaves behind
  float edge = mix(.03, .007, uBurn);
  float m = smoothstep(-edge, edge, s);
  float f = noise(d * mix(8., 22., uBurn) + n * uT * 1.5) * .65 + noise(d * mix(20., 48., uBurn) - uT) * .35;
  float flake = smoothstep(.6, .74, f - behind * mix(3.2, 7., uBurn)) * (1. - m) * (1. - uEnd);
  float flakeRim = flake * (1. - flake) * 4.;
  m = max(m, flake * mix(.75, 1., uBurn));
  // the rim: a hot core in a broad glow that turns between the new theme's colours, and sparks
  float core = exp(-s * s / .00014) * grow;
  float glow = (exp(-abs(s) / .05) * .7 + exp(-abs(s) / .22) * .22) * grow;
  float a = atan(n.y, n.x);
  float sp = noise(vec2(a * 46., (dist - uT * .55) * 22.));
  float spark = smoothstep(.8, .96, sp) * exp(-behind / .03) * exp(-ahead / .14) * grow;
  vec3 hue2 = mix(uOuter, uTint, .5 + .5 * sin(a * 3. + uT * 2.4));
  vec3 rim = uCore * (core * 1.25 + spark * 1.5) + hue2 * glow + mix(uOuter, uCore, uBurn * .6) * flakeRim * (.5 + .9 * uBurn);
  // the burst at the origin
  rim += (uCore * exp(-dist * dist / .005) + uOuter * .55 * exp(-dist * dist / .07)) * uFlash;
  rim *= 1. - uEnd;
  float ra = clamp(max(core, max(glow * .75, spark)), 0., 1.) * uOver * (1. - uEnd);
  vec3 col = o * m * (1. - ra) + rim;
  gl_FragColor = vec4(col, m + ra * (1. - m));
}`;

type Vec4 = [number, number, number, number];
// where each page sits in the gas: x, y, hue turn, angle the light comes from, how much gas
type Scene = [number, number, number, number, number];

const SCENES: Record<string, Scene> = {
  sessions: [0, 0, 0, 1.25, 0.95],
  chats: [0.95, 0.3, 0.32, 1.85, 0.92],
  clients: [1.9, -0.25, -0.38, 0.95, 0.97],
  settings: [2.85, 0.45, 0.5, 2.25, 0.9],
  menu: [3.35, -0.15, -0.22, 1.45, 0.96],
  library: [3.8, 0.15, -0.55, 1.55, 1],
  personas: [4.75, -0.35, 0.7, 0.75, 0.95],
  help: [-1.15, 0.42, -0.45, 2.05, 1.0],
};
const SPRING = 2.3; // rad/s; critically damped, so every change glides in and settles without overshoot
let spring = SPRING; // the rate of the current move (the help page asks for a quicker one)

let gl: GL | null = null;
let canvas: HTMLCanvasElement | null = null;
let fieldProg: WebGLProgram | null = null; // the program drawing now: the gas, or the molten metal
// 熔流 draws a real fluid (fluid.ts) when the GPU can; the procedural MOLTEN field is its fallback
let fluid: Fluid | null = null;
let fluidLook: FluidLook | null = null;
let fluidBurst = -1; // the page change whose vortex the fluid has already been given
let vertShader: WebGLShader | null = null;
const fieldProgs: Partial<Record<'gas' | 'molten', WebGLProgram>> = {};
const FIELD_UNIFORMS = ['uRes', 'uTime', 'uKick', 'uScene', 'uHue', 'uLight', 'uCover', 'uSwirl', 'uWake', 'uWakeOn', 'uBase', 'uC1', 'uC2', 'uC3', 'uC4', 'uDark'];
let wakeProg: WebGLProgram | null = null;
let loc: Record<string, WebGLUniformLocation | null> = {};
let wloc: Record<string, WebGLUniformLocation | null> = {};
let running = false;
let last = 0;
let time = Math.random() * 40;
let kick = 0;
let frame = 0;
let target: Scene = [...SCENES.sessions];
const pos: Scene = [...SCENES.sessions];
const vel: Scene = [0, 0, 0, 0, 0];

// the change of theme running now (see MORPH)
type RGB = [number, number, number];
interface Morph {
  x: number; // the origin, uv (y up)
  y: number;
  t0: number;
  rmax: number; // window heights: past the farthest corner, ragged edge and glow included
  burn: number;
  over: number;
  core: RGB;
  outer: RGB;
  tint: RGB;
}
let morph: Morph | null = null;
let morphProg: WebGLProgram | null = null;
let mloc: Record<string, WebGLUniformLocation | null> = {};
let oldTex: WebGLTexture | null = null;
// the timeline: the in-draw, then the front spreading out (fast, slowing toward the corners)
export const MORPH_PINCH = 0.15;
export const MORPH_SPREAD = 1.35;
const MORPH_POW = 2.4;
const MORPH_END = 0.25; // the last flakes and the glow fade out over this, after the front has gone

// the wake field, ping-ponged between two half-float targets
let wake: { tex: WebGLTexture; fb: WebGLFramebuffer }[] = [];
let wakeSize: [number, number] = [0, 0];
let wakeRead = 0;
let wakeEnergy = 0;
let blank: WebGLTexture | null = null;


// the pointer, in field units, and how fast it is moving
let ptr: [number, number] = [0, 0];
let ptrVel: [number, number] = [0, 0];
let ptrAt = 0;

// the vortex of the last page change
let burstAt = -1;
let burstDir = 1;
let burstCentre: [number, number] = [0, 0.3];
let burstGold = true; // under 熔流: whether this page change shoots gold in (the help page casts its own)
const BURST_T = 0.24; // seconds to the strongest turn

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const dark = () => isDark();
const molten = () => theme() === 'molten';

function color(name: string): Vec4 {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const m = v.match(/[\d.]+/g)?.map(Number) ?? [];
  if (v.startsWith('#')) {
    const n = parseInt(v.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  }
  return [(m[0] ?? 0) / 255, (m[1] ?? 0) / 255, (m[2] ?? 0) / 255, m[3] ?? 1];
}

// window pixels to field units: the height of the window is 1, the centre is 0, y points up
function toField(x: number, y: number): [number, number] {
  return [(x / innerWidth - 0.5) * (innerWidth / innerHeight), 0.5 - y / innerHeight];
}

function palette(): void {
  if (!gl) return;
  gl.useProgram(fieldProg);
  const base = color('--bg');
  gl.uniform3f(loc.uBase, base[0], base[1], base[2]);
  // the CSS alphas were tuned for soft blobs; the gas overlaps less, so lift them
  const lift = dark() ? 1.2 : 1.0;
  for (const [u, v] of [
    ['uC1', '--aurora-1'],
    ['uC2', '--aurora-2'],
    ['uC3', '--aurora-3'],
    ['uC4', '--aurora-4'],
  ] as const) {
    const c = color(v);
    gl.uniform4f(loc[u], c[0], c[1], c[2], Math.min(1, c[3] * lift));
  }
  gl.uniform1f(loc.uDark, dark() ? 1 : 0);
  const c = (v: string): [number, number, number, number] => {
    const x = color(v);
    return [x[0], x[1], x[2], Math.min(1, x[3])];
  };
  const au = color('--aurora-gold');
  const gold: [number, number, number] = au[0] + au[1] + au[2] > 0 ? [au[0], au[1], au[2]] : [1, 0.78, 0.18];
  fluidLook = { base: [base[0], base[1], base[2]], gold, c1: c('--aurora-1'), c2: c('--aurora-2'), c3: c('--aurora-3'), c4: c('--aurora-4'), light: pos[3], kick: 0 };
}

function halfFloatTarget(w: number, h: number): { tex: WebGLTexture; fb: WebGLFramebuffer } | null {
  if (!gl) return null;
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if ('RGBA16F' in gl) {
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) return null;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
  } else {
    const half = gl.getExtension('OES_texture_half_float');
    if (!half || !gl.getExtension('OES_texture_half_float_linear')) return null;
    gl.getExtension('EXT_color_buffer_half_float');
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, half.HALF_FLOAT_OES, null);
  }
  const fb = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  if (ok) {
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (!ok) {
    gl.deleteFramebuffer(fb);
    gl.deleteTexture(tex);
    return null;
  }
  return { tex, fb };
}

function sizeWake(w: number, h: number): void {
  if (!gl || !wakeProg) return;
  const ww = Math.max(16, Math.ceil(w / 3));
  const wh = Math.max(16, Math.ceil(h / 3));
  if (wakeSize[0] === ww && wakeSize[1] === wh) return;
  for (const t of wake) {
    gl.deleteFramebuffer(t.fb);
    gl.deleteTexture(t.tex);
  }
  const a = halfFloatTarget(ww, wh);
  const b = a && halfFloatTarget(ww, wh);
  wake = a && b ? [a, b] : [];
  wakeSize = wake.length ? [ww, wh] : [0, 0];
  wakeRead = 0;
  wakeEnergy = 0;
}

function size(): void {
  if (!canvas || !gl) return;
  // the soft gas needs few pixels; the fluid's threads are fine, so it is drawn at the window's own
  // resolution (capped, for very dense screens); the procedural molten field sits in between
  const scale = fluid ? Math.min(devicePixelRatio || 1, 1.25) : molten() ? 0.5 : 0.25;
  const w = Math.max(64, Math.round(innerWidth * scale));
  const h = Math.max(64, Math.round(innerHeight * scale));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  if (fluid) fluid.resize(w, h);
  else sizeWake(w, h);
  gl.useProgram(fieldProg);
  gl.uniform2f(loc.uRes, w, h);
}

// how strongly the vortex of the last page change is turning now (0 → 1 at BURST_T → 0)
function burstNow(): number {
  if (burstAt < 0) return 0;
  const x = (performance.now() - burstAt) / 1000 / BURST_T;
  if (x > 8) {
    burstAt = -1;
    return 0;
  }
  return x * Math.exp(1 - x);
}

// One frame of the fluid: the pointer and a fresh page change push it, it moves on, it is drawn.
function drawFluid(dt: number): void {
  if (!gl || !canvas || !fluid || !fluidLook) return;
  const aspect = canvas.width / canvas.height;
  if (dt > 0) {
    if (burstAt >= 0 && burstAt !== fluidBurst) {
      fluidBurst = burstAt;
      if (burstGold) fluid.inject();
    }
    const speed = Math.hypot(ptrVel[0], ptrVel[1]);
    if (speed > 0.02) fluid.push(ptr[0] / aspect + 0.5, ptr[1] + 0.5, ptrVel[0] / aspect, ptrVel[1]);
    fluid.step(dt);
  }
  fluidLook.light = pos[3];
  fluidLook.kick = kick;
  fluid.render(canvas.width, canvas.height, fluidLook);
}

// Where the change of theme is now, or null when there is none (it ends itself here). Under 熔流's
// fluid the front also shoves the liquid outward as it goes, so the metal pours in behind it.
let morphFlood = false;
interface MorphFrame {
  m: Morph;
  t: number;
  r: number;
  pinch: number;
  flash: number;
  end: number;
}
function morphFrame(): MorphFrame | null {
  if (!morph) return null;
  const t = (performance.now() - morph.t0) / 1000;
  const u = Math.min(1, Math.max(0, (t - MORPH_PINCH) / MORPH_SPREAD));
  if (t > MORPH_PINCH + MORPH_SPREAD + MORPH_END) {
    morph = null;
    if (morphFlood) fluid?.flood(null);
    morphFlood = false;
    return null;
  }
  const r = morph.rmax * (1 - Math.pow(1 - u, MORPH_POW));
  const pinch = t < MORPH_PINCH ? Math.sin((t / MORPH_PINCH) * (Math.PI / 2)) : Math.exp(-(t - MORPH_PINCH) * 14);
  const flash = t < MORPH_PINCH ? (t / MORPH_PINCH) ** 2 : Math.exp(-(t - MORPH_PINCH) * 4.5);
  const end = Math.min(1, Math.max(0, (t - MORPH_PINCH - MORPH_SPREAD * 0.8) / (MORPH_SPREAD * 0.2 + MORPH_END)));
  if (fluid && u > 0) {
    fluid.flood({ x: morph.x, y: morph.y, r, dir: 1, paint: 0, push: 4200 * (1 - u) ** 2, swirl: 0 });
    morphFlood = true;
  }
  return { m: morph, t, r, pinch, flash, end };
}

function drawMorph(f: MorphFrame): void {
  if (!gl || !canvas || !morphProg) return;
  const { m } = f;
  gl.useProgram(morphProg);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, oldTex);
  gl.uniform1i(mloc.uOld, 0);
  gl.uniform2f(mloc.uRes, canvas.width, canvas.height);
  gl.uniform2f(mloc.uO, m.x, m.y);
  gl.uniform1f(mloc.uR, f.r);
  gl.uniform1f(mloc.uPinch, f.pinch);
  gl.uniform1f(mloc.uFlash, f.flash);
  gl.uniform1f(mloc.uT, f.t);
  gl.uniform1f(mloc.uEnd, f.end);
  gl.uniform1f(mloc.uBurn, m.burn);
  gl.uniform1f(mloc.uOver, m.over);
  gl.uniform3f(mloc.uCore, ...m.core);
  gl.uniform3f(mloc.uOuter, ...m.outer);
  gl.uniform3f(mloc.uTint, ...m.tint);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.disable(gl.BLEND);
}

function draw(dt = 0): void {
  if (!gl || !canvas) return;
  const m = morphFrame();
  if (fluid) drawFluid(dt);
  else drawGas(dt);
  if (m) drawMorph(m);
}

function drawGas(dt: number): void {
  if (!gl || !canvas) return;
  const burst = burstNow();
  const live = wake.length === 2;
  if (live && dt > 0) {
    // advance the wake one step
    const write = 1 - wakeRead;
    gl.useProgram(wakeProg);
    gl.bindFramebuffer(gl.FRAMEBUFFER, wake[write].fb);
    gl.viewport(0, 0, wakeSize[0], wakeSize[1]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, wake[wakeRead].tex);
    gl.uniform1i(wloc.uPrev, 0);
    gl.uniform2f(wloc.uRes, wakeSize[0], wakeSize[1]);
    gl.uniform1f(wloc.uDt, dt);
    gl.uniform4f(wloc.uPtr, ptr[0], ptr[1], ptrVel[0], ptrVel[1]);
    // the turn is spread over the frames, so the vortex winds up smoothly: about 0.9 rad in all
    const turn = burstDir * burst * (0.9 / (BURST_T * Math.E)) * dt;
    gl.uniform4f(wloc.uBurst, burstCentre[0], burstCentre[1], turn, 0.09);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    wakeRead = write;
  }
  gl.useProgram(fieldProg);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, live ? wake[wakeRead].tex : blank);
  gl.uniform1i(loc.uWake, 0);
  gl.uniform1f(loc.uWakeOn, live ? 1 : 0);
  // without a wake the vortex is drawn directly: it winds up and lets go
  gl.uniform3f(loc.uSwirl, burstCentre[0], burstCentre[1], live ? 0 : burstDir * burst * 0.7);
  gl.uniform1f(loc.uTime, time);
  gl.uniform1f(loc.uKick, kick);
  gl.uniform2f(loc.uScene, pos[0], pos[1]);
  gl.uniform1f(loc.uHue, pos[2]);
  gl.uniform1f(loc.uLight, pos[3]);
  gl.uniform1f(loc.uCover, pos[4]);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function tick(now: number): void {
  if (!running) return;
  requestAnimationFrame(tick);
  const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016);
  last = now;
  // the pointer stops dragging soon after it stops moving
  const since = (now - ptrAt) / 1000;
  if (since > 0.05) {
    const f = Math.exp(-dt * 10);
    ptrVel = [ptrVel[0] * f, ptrVel[1] * f];
  }
  const ptrSpeed = Math.hypot(ptrVel[0], ptrVel[1]);
  let travel = 0;
  for (let i = 0; i < 5; i++) travel += Math.abs(target[i] - pos[i]) + Math.abs(vel[i]) * 0.2;
  // the fluid never rests: it is always stepped at the full frame rate
  const moving = !!fluid || !!morph || kick > 0.01 || travel > 0.002 || burstAt >= 0 || ptrSpeed > 0.02 || wakeEnergy > 0.003;
  // calm: every other frame is enough for a slow flow
  if (!moving && ++frame % 2) return;
  const step = moving ? dt : dt * 2;
  // critically damped springs: velocity carries over when the target changes mid-way
  for (let i = 0; i < 5; i++) {
    vel[i] += (spring * spring * (target[i] - pos[i]) - 2 * spring * vel[i]) * step;
    pos[i] += vel[i] * step;
  }
  // the flow quickens while the page changes and while the gas travels
  const rush = Math.min(1.2, Math.hypot(vel[0], vel[1]) * 0.6);
  time += step * (0.1 + kick * 0.5 + rush * 0.35);
  kick *= Math.exp(-step * 2.1);
  wakeEnergy = Math.max(wakeEnergy * Math.exp(-step * 0.85), ptrSpeed * 0.05, burstAt >= 0 ? 0.1 : 0);
  draw(step);
}

function start(): void {
  if (running || !gl || document.hidden) return;
  if (still()) {
    draw();
    return;
  }
  running = true;
  last = 0;
  requestAnimationFrame(tick);
}

function stop(): void {
  running = false;
}

function onPointer(e: PointerEvent): void {
  if (!running) return;
  const p = toField(e.clientX, e.clientY);
  const now = performance.now();
  const dt = (now - ptrAt) / 1000;
  if (ptrAt && dt > 0.002 && dt < 0.2) {
    let vx = (p[0] - ptr[0]) / dt;
    let vy = (p[1] - ptr[1]) / dt;
    const v = Math.hypot(vx, vy);
    if (v > 3) {
      vx *= 3 / v;
      vy *= 3 / v;
    }
    ptrVel = [ptrVel[0] * 0.6 + vx * 0.4, ptrVel[1] * 0.6 + vy * 0.4];
  }
  ptr = p;
  ptrAt = now;
}

function program(gl: GL, vert: WebGLShader, src: string): WebGLProgram {
  const s = gl.createShader(gl.FRAGMENT_SHADER)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vert);
  gl.attachShader(prog, s);
  gl.bindAttribLocation(prog, 0, 'p');
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link');
  return prog;
}

// Picks the field program for the theme (the molten one is compiled the first time it is needed; if
// it cannot be, the gas stays) and looks up its uniforms.
function useField(): void {
  if (!gl || !vertShader) return;
  const want = molten() ? 'molten' : 'gas';
  // the real fluid first; its textures are freed again when the theme leaves 熔流
  if (want === 'molten' && !fluid) fluid = createFluid(gl);
  if (want !== 'molten' && fluid) {
    fluid.dispose();
    fluid = null;
  }
  if (want === 'molten' && !fluid && !fieldProgs.molten) {
    try {
      fieldProgs.molten = program(gl, vertShader, MOLTEN);
    } catch (e) {
      console.warn('aurora: no molten field', e);
    }
  }
  const prog = fieldProgs[want] ?? fieldProgs.gas!;
  if (prog === fieldProg) return;
  fieldProg = prog;
  loc = {};
  for (const u of FIELD_UNIFORMS) loc[u] = gl.getUniformLocation(prog, u);
}

export function initAurora(host: HTMLElement): boolean {
  canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  const options = { antialias: false, depth: false, stencil: false, alpha: false, preserveDrawingBuffer: false, powerPreference: 'low-power' } as const;
  gl = (canvas.getContext('webgl2', options) ?? canvas.getContext('webgl', options)) as GL | null;
  if (!gl) return false;
  try {
    const vert = gl.createShader(gl.VERTEX_SHADER)!;
    gl.shaderSource(vert, VERT);
    gl.compileShader(vert);
    if (!gl.getShaderParameter(vert, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(vert) ?? 'vertex');
    vertShader = vert;
    fieldProgs.gas = program(gl, vert, FRAG);
    useField();
    try {
      wakeProg = program(gl, vert, `${WAKE}`);
    } catch (e) {
      console.warn('aurora: no wake', e);
      wakeProg = null;
    }
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    wloc = {};
    if (wakeProg) for (const u of ['uPrev', 'uRes', 'uDt', 'uPtr', 'uBurst']) wloc[u] = gl.getUniformLocation(wakeProg, u);
    // what the field samples when there is no wake: one still texel
    blank = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, blank);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
  } catch (e) {
    console.warn('aurora: WebGL unavailable', e);
    gl = null;
    return false;
  }
  host.prepend(canvas);
  host.classList.add('gl');
  palette();
  size();
  draw();
  addEventListener('resize', () => {
    size();
    if (!running) draw();
  });
  addEventListener('pointermove', onPointer, { passive: true });
  document.documentElement.addEventListener('pointerleave', () => (ptrVel = [0, 0]));
  // a change of theme swaps the field's program and colours, and draws at once, so the window's
  // cross-fade (theme.ts) already has the new light in its snapshot
  onTheme(() => {
    if (!gl) return;
    useField();
    palette();
    size();
    draw();
  });
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => (still() ? stop() : start()));
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    stop();
  });
  canvas.addEventListener('webglcontextrestored', () => location.reload());
  start();
  return true;
}

// The page the gas should settle on; rate (rad/s) makes this one move quicker or slower than usual.
export function auroraPage(page: string, rate = SPRING): void {
  target = [...(SCENES[page] ?? SCENES.sessions)];
  spring = rate;
  if (still() && gl) {
    for (let i = 0; i < 5; i++) {
      pos[i] = target[i];
      vel[i] = 0;
    }
    draw();
  }
}

// The field as it looks now, copied onto a 2D canvas (at the field's own resolution), so it can be
// laid over the window while the theme changes underneath and then wiped away (intro.ts). The copy
// is taken right after a fresh draw, while the drawing buffer still holds it. Null without WebGL.
export function auroraSnapshot(): HTMLCanvasElement | null {
  if (!gl || !canvas) return null;
  draw();
  const copy = document.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  const ctx = copy.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(canvas, 0, 0);
  return copy;
}

// A page change: quicken the flow, brighten a little and stir a vortex under the new tab (d = +1 when
// the pages travel right, -1 left; it sets which way the vortex turns); under 熔流, fire a needle of gold
// in from an edge unless gold is false. Returns false when there is no live field.
export function auroraKick(d: number, from?: DOMRect, gold = true): boolean {
  if (!gl) return false;
  if (still()) return true;
  kick = 1;
  burstGold = gold;
  burstDir = -d;
  const at = from ? toField(from.left + from.width / 2, from.bottom) : ([0, 0.3] as [number, number]);
  burstCentre = [at[0], at[1] - 0.08];
  burstAt = performance.now();
  start();
  return true;
}

// The window's change of theme (theme-morph.ts). Copies the field as it is now, runs apply (which
// changes the theme and with it the field: see onTheme in initAurora), and tears the copy open from
// (x, y), in window pixels (see MORPH). apply is told how far the front will travel, in window
// heights, so the glass can keep time with it (morphArrival). Returns false, having applied nothing,
// when there is no live field to draw it on.
export function auroraMorph(x: number, y: number, apply: (rmax: number) => void): boolean {
  if (!gl || !canvas || !running || still()) return false;
  if (!morphProg) {
    if (!vertShader) return false;
    try {
      morphProg = program(gl, vertShader, MORPH);
    } catch (e) {
      console.warn('aurora: no morph', e);
      return false;
    }
    mloc = {};
    for (const u of ['uOld', 'uRes', 'uO', 'uR', 'uPinch', 'uFlash', 'uT', 'uEnd', 'uBurn', 'uOver', 'uCore', 'uOuter', 'uTint']) mloc[u] = gl.getUniformLocation(morphProg, u);
    oldTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, oldTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
  // the window as it looks now (a change still running included, so a quick second pick never
  // flashes), copied straight off the drawing buffer while it still holds the fresh frame
  draw();
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, oldTex);
  gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB, 0, 0, canvas.width, canvas.height, 0);

  const aspect = innerWidth / innerHeight;
  const ox = x / innerWidth;
  const oy = 1 - y / innerHeight;
  const far = Math.max(...[[0, 0], [1, 0], [0, 1], [1, 1]].map(([cx, cy]) => Math.hypot((cx - ox) * aspect, cy - oy)));
  const rmax = far + 0.42; // past the corner with the ragged edge, the glow and the flakes behind it
  const m: Morph = { x: ox, y: oy, t0: performance.now(), rmax, burn: 0, over: 0, core: [1, 1, 1], outer: [1, 1, 1], tint: [1, 1, 1] };
  morph = m;
  if (morphFlood) fluid?.flood(null);
  morphFlood = false;
  apply(rmax);

  // the rim in the new theme's colours
  const rgb = (v: string): RGB => {
    const c = color(v);
    return [c[0], c[1], c[2]];
  };
  const now = theme();
  if (now === 'molten') {
    const au = rgb('--aurora-gold');
    Object.assign(m, { burn: 1, over: 0, core: [1, 0.92, 0.66], outer: au[0] + au[1] + au[2] > 0 ? au : [1, 0.78, 0.18], tint: rgb('--aurora-2') });
  } else if (now === 'dark') {
    Object.assign(m, { burn: 0, over: 0, core: [0.95, 0.93, 1], outer: rgb('--aurora-1'), tint: rgb('--aurora-2') });
  } else {
    Object.assign(m, { burn: 0, over: 0.6, core: rgb('--accent'), outer: rgb('--aurora-1'), tint: rgb('--aurora-2') });
  }
  // the timeline starts once the new field is ready (building the fluid takes a moment)
  m.t0 = performance.now();
  kick = 1;
  if (!fluid) {
    // the gas: a vortex turns at the origin
    burstGold = false;
    burstDir = Math.random() < 0.5 ? -1 : 1;
    burstCentre = [(ox - 0.5) * aspect, oy - 0.5];
    burstAt = m.t0;
  }
  draw();
  return true;
}

// When the change of theme's front reaches r window heights from its origin, in seconds from its start.
export function morphArrival(r: number, rmax: number): number {
  const v = Math.min(1, Math.max(0, r / rmax));
  return MORPH_PINCH + MORPH_SPREAD * (1 - Math.pow(1 - v, 1 / MORPH_POW));
}

// The help page's flood (help-cast.ts) while 熔流's fluid is running; null without it, or under reduced
// motion. Positions and the radius are in window pixels; map() is the reveal mask as it stands.
export interface Flood {
  front(x: number, y: number, r: number, f: Pick<FloodFront, 'paint' | 'push' | 'swirl'>): void;
  // a needle of gold from (ax, ay) to (bx, by), taking t seconds
  needle(ax: number, ay: number, bx: number, by: number, t: number, impact?: number): void;
  map(): { data: Uint8Array; w: number; h: number } | null;
  end(): void;
}

export function auroraFlood(dir: 1 | -1): Flood | null {
  if (!fluid || !running || still()) return null;
  const f = fluid;
  f.floodReset(dir);
  return {
    front(x, y, r, o) {
      if (fluid === f) f.flood({ x: x / innerWidth, y: 1 - y / innerHeight, r: r / innerHeight, dir, ...o });
    },
    needle(ax, ay, bx, by, t, impact) {
      if (fluid === f) f.needle(ax / innerWidth, 1 - ay / innerHeight, bx / innerWidth, 1 - by / innerHeight, t, impact);
    },
    map: () => (fluid === f ? f.revealMap() : null),
    end() {
      if (fluid === f) f.flood(null);
    },
  };
}
