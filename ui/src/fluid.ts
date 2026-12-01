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
// crest, deep shade between. The pointer pushes the liquid; a page change spins a vortex under the
// new tab (aurora.ts feeds both).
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
  dispose(): void;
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
uniform float cap; // the masks (g, b, a) of the ink stay within 0..1
void main(){
  vec2 d = vUv - point;
  d.x *= aspect;
  float g = exp(-dot(d, d) / radius);
  vec4 v = texture2D(uTarget, vUv) + g * (color + vec4(spin * vec2(-d.y, d.x) / sqrt(radius), 0., 0.));
  if (cap > 0.) v.gba = clamp(v.gba, 0., 1.);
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
uniform vec2 dyeTexel;
uniform vec2 res;
uniform vec3 uBase;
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

  // the tube's slope across the stripe tilts its surface toward or away from the light
  vec2 slope = cos(ph) * sharp * g * (body + pink) * 1.6;
  vec3 n = normalize(vec3(-slope, 1.));
  vec3 L3 = normalize(vec3(uLight, 1.1));
  float diffuse = .62 + .38 * dot(n, L3);
  col = uBase + (col - uBase) * diffuse;
  float spec = pow(max(dot(reflect(-L3, n), vec3(0., 0., 1.)), 0.), 22.) * (body + pink);
  col += mix(vec3(1., .88, .94), uC2.rgb, .35) * spec * .45;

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
    display = prog(DISPLAY, ['uDye', 'dyeTexel', 'res', 'uBase', 'uC1', 'uC2', 'uC3', 'uC4', 'uLight', 'uKick', 'uK', 't']);
  } catch (e) {
    console.warn('fluid: shaders', e);
    for (const p of programs) gl.deleteProgram(p);
    for (const s of shaders) gl.deleteShader(s);
    return null;
  }

  let velocity: Pair, dye: Pair, pressure: Pair, div: Target, curl: Target;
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
    gl.uniform1f(splat.u.cap, p === dye ? 1 : 0);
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
    if (!v || !d || !pr || !dv || !cu) return false;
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
    dispose() {
      freeTargets();
      for (const p of programs) gl.deleteProgram(p);
      for (const s of shaders) gl.deleteShader(s);
    },
  };
  return fluid;
}
