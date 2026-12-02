// The desktop program (QQBot.exe without a subcommand) against the fake QQ server: the window's UI is
// driven over the DevTools protocol of its WebView2. Opens a real window, so it only runs on request:
//   npm run test:desktop        (needs native\out\QQBot.exe from native\build-next.cmd)
// DevTools use a free loopback port, or QQBOT_TEST_DEVTOOLS_PORT when set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXE, Harness, MCP_TOKEN, OWNER, ROOT, freePort, sleep } from '../acceptance/harness.ts';

const skip = !fs.existsSync(EXE) && 'native\\out\\QQBot.exe is not built';

// Starts the harness's fake QQ server, then swaps its headless gateway for the desktop program.
async function desktop(args: string[], extraEnv: Record<string, string> = {}) {
  const h = new Harness(EXE);
  await h.start({ QQ_STREAM_C2C: 'true' });
  await h.ready();
  const g = (h as any).gateway as ChildProcess;
  g.kill();
  await new Promise((r) => g.once('exit', r));
  (h as any).wsMessages.length = 0;
  const app = spawn(EXE, args, { env: { ...h.env, WEBVIEW2_USER_DATA_FOLDER: path.join(h.tmp, 'webview'), ...extraEnv }, stdio: 'ignore' });
  (h as any).gateway = app;
  const exit = new Promise<number | null>((r) => app.once('exit', r));
  await h.ready();
  return { h, app, exit };
}

class Page {
  private ws!: WebSocket;
  private nextId = 1;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  rendererCrashes = 0;

  private abortPending(message: string): void {
    for (const command of this.waiting.values()) command.reject(new Error(message));
    this.waiting.clear();
  }

  async connect(port: number, pageTitle?: string, skipIntro = true): Promise<void> {
    let target: any;
    for (let i = 0; i < 100 && !target; i++) {
      try {
        target = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as any[]).find((t) => t.type === 'page' && (!pageTitle || t.title === pageTitle));
      } catch {
        // not listening yet
      }
      if (!target) await sleep(200);
    }
    assert.ok(target, `no WebView2 DevTools on port ${port}`);
    this.ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r) => (this.ws.onopen = r));
    this.ws.onclose = () => this.abortPending('WebView2 DevTools connection closed');
    this.ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.method === 'Inspector.targetCrashed') {
        this.rendererCrashes++;
        this.abortPending('WebView2 renderer exited');
      }
      const command = this.waiting.get(d.id);
      if (command) {
        this.waiting.delete(d.id);
        command.resolve(d.result ?? d);
      }
    };
    // The window may still be on its initial about:blank document when DevTools connects.
    if (!pageTitle) {
      await this.untilTrue(`typeof qqbotSkipIntro === 'function'${skipIntro ? ' && (qqbotSkipIntro(), true)' : ''}`, 'console initialized');
    }
  }

  async key(key: string, code: string, virtualKeyCode: number, modifiers = 0): Promise<void> {
    await this.send('Emulation.setFocusEmulationEnabled', {enabled:true});
    const params = {key,code,windowsVirtualKeyCode:virtualKeyCode,modifiers};
    await this.send('Input.dispatchKeyEvent', {type:'keyDown', ...params});
    await this.send('Input.dispatchKeyEvent', {type:'keyUp', ...params});
  }

  async doubleClick(selector: string): Promise<void> {
    let point: {x: number; y: number} | null = null;
    // The list's opening clip animation can hide a row whose text and bounds already exist.
    for (let i = 0; i < 50 && !point; i++) {
      point = await this.js(`(() => {
        const row = document.querySelector(${JSON.stringify(selector)});
        const rect = row.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        return row.contains(document.elementFromPoint(x, y)) ? {x, y} : null;
      })()`);
      if (!point) await sleep(80);
    }
    assert.ok(point, `could not hit ${selector} with a double click`);
    for (const clickCount of [1,2]) {
      const params = {...point, button:'left', clickCount};
      await this.send('Input.dispatchMouseEvent', {type:'mousePressed', ...params});
      await this.send('Input.dispatchMouseEvent', {type:'mouseReleased', ...params});
    }
  }

  async pointerClick(selector: string): Promise<void> {
    const hit = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`;
    let point: { x: number; y: number } | null = null;
    for (let i = 0; i < 40 && !point; i++) {
      point = await this.js(hit);
      if (!point) await sleep(50);
    }
    assert.ok(point, `could not reach ${selector}`);
    await this.send('Input.dispatchMouseEvent', { ...point, type: 'mouseMoved' });
    const params = { ...point, button: 'left', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { ...params, type: 'mousePressed' });
    await this.send('Input.dispatchMouseEvent', { ...params, type: 'mouseReleased' });
  }

  async screenshot(file: string): Promise<void> {
    const clip = await this.js(`(() => {
      const trigger = document.getElementById('chat-model').getBoundingClientRect();
      const menuEl = document.getElementById('chat-model-menu');
      const rects = [trigger];
      if (menuEl && !menuEl.hidden) rects.push(menuEl.getBoundingClientRect());
      const x = Math.max(0, Math.min(...rects.map(r => r.left)) - 22);
      const y = Math.max(0, Math.min(...rects.map(r => r.top)) - 22);
      const right = Math.max(...rects.map(r => r.right));
      const bottom = Math.max(...rects.map(r => r.bottom));
      return { x, y, width: Math.min(innerWidth - x, right - x + 22),
        height: Math.min(innerHeight - y, bottom - y + 22), scale: 1 };
    })()`);
    const { data } = await this.send('Page.captureScreenshot', {format:'png', clip});
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`WebView2 DevTools did not answer ${method}`));
      }, 8000);
      this.waiting.set(id, {
        resolve: (value) => { clearTimeout(timeout); resolve(value); },
        reject: (error) => { clearTimeout(timeout); reject(error); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async js<T = any>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  }

  text = (selector: string) => this.js<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  click = (selector: string) => this.js(`document.querySelector(${JSON.stringify(selector)}).click()`);
  clickText = (selector: string, text: string) =>
    this.js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find((b) => b.textContent.includes(${JSON.stringify(text)})).click()`);

  async untilTrue(expression: string, label: string, ms = 8000): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await this.js(expression)) return;
      await sleep(50);
    }
    assert.fail(`timed out waiting for ${label}`);
  }

  async until(selector: string, pred: (s: string) => boolean, label: string, ms = 10000): Promise<string> {
    const end = Date.now() + ms;
    let last = '';
    while (Date.now() < end) {
      last = await this.text(selector);
      if (pred(last)) return last;
      await sleep(150);
    }
    throw new Error(`timed out waiting for ${label}; ${selector} shows: ${last}`);
  }

  close = () => this.ws?.close();
}

test('the first-run intro and replay move through all three theme cards without capturing the window', { skip, timeout: 75_000 }, async () => {
  const port = await freePort();
  const { h } = await desktop([], { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, QQBOT_DEVTOOLS: '1' });
  const page = new Page();
  const next = '#intro .intro-nav button:last-child';
  const card = (theme: string) => page.untilTrue(`(() => {
    const active = document.querySelector('#intro .intro-card.active');
    if (active?.dataset.themeCard !== "${theme}" || document.documentElement.dataset.theme !== "${theme}") return false;
    const { left, width } = active.getBoundingClientRect();
    return Math.abs(left + width / 2 - innerWidth / 2) < 2;
  })()`, `centered ${theme} intro card`);
  const consoleVisible = '!document.getElementById("intro") && document.querySelector("#app > .top").getClientRects().length > 0';
  const replay = async () => {
    await page.click('#nav [data-page=settings]');
    await page.js('document.querySelector(".intro-replay").scrollIntoView({ block: "center", behavior: "instant" })');
    await page.pointerClick('.intro-replay');
  };
  let phase = 'opening the first-run intro';
  try {
    await page.connect(port, undefined, false);
    await page.send('Inspector.enable');
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await page.js(`(() => {
      window.introSnapshots = 0;
      if (!document.startViewTransition) return;
      const start = document.startViewTransition.bind(document);
      document.startViewTransition = (...args) => {
        if (document.getElementById('intro')) window.introSnapshots++;
        return start(...args);
      };
    })()`);
    const introRounds = Number(process.env.QQBOT_TEST_INTRO_ROUNDS) || 4;
    for (let round = 0; round < introRounds; round++) {
      phase = `opening the intro in round ${round + 1}`;
      if (round > 0) await replay();
      await card('dark');
      phase = `clicking Next from the first card in round ${round + 1}`;
      await page.pointerClick(next);
      await card('molten');
      phase = `returning and advancing via keyboard in round ${round + 1}`;
      await page.key('ArrowLeft', 'ArrowLeft', 37);
      await card('dark');
      await page.key('ArrowRight', 'ArrowRight', 39);
      await card('molten');
      phase = `finishing the intro in round ${round + 1}`;
      await page.pointerClick(next);
      await card('light');
      assert.match(await page.text(next), /进入 QQ Bot/);
      await page.pointerClick(next);
      await page.untilTrue(consoleVisible, 'console visible after intro');
      assert.equal(page.rendererCrashes, 0);
    }
    phase = 'checking reduced motion and Skip';
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await replay();
    await card('dark');
    await page.pointerClick(next);
    await card('molten');
    const durations = await page.js<string>('getComputedStyle(document.querySelector(".intro-card.active")).transitionDuration');
    assert.ok(durations.split(',').every((value) => Number.parseFloat(value) < 0.001));
    await page.pointerClick('#intro .intro-skip');
    await page.untilTrue(consoleVisible, 'console visible after skipping');
    assert.equal(await page.js('window.introSnapshots'), 0);
    assert.equal(page.rendererCrashes, 0);
    await page.untilTrue('document.getElementById("app")?.dataset.state === "online"', 'console still online');
    phase = 'verifying intro stays dismissed across restarts';
    assert.equal(h.readJson('ui.json').introDone, true);
    await page.click('#nav [data-page=settings]');
    const firstClosed = new Promise((r) => (h as any).gateway.once('exit', r));
    await page.clickText('#page-settings button', '退出');
    await page.click('#confirmOk');
    assert.equal(await Promise.race([firstClosed, sleep(10000).then(() => 'still running')]), 0);
    page.close();
    (h as any).wsMessages.length = 0;
    const port2 = await freePort();
    const reopened = spawn(EXE, [], { env: { ...h.env, WEBVIEW2_USER_DATA_FOLDER: path.join(h.tmp, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port2}`, QQBOT_DEVTOOLS: '1' }, stdio: 'ignore' });
    (h as any).gateway = reopened;
    await h.ready();
    const page2 = new Page();
    try {
      await page2.connect(port2, undefined, false);
      await page2.untilTrue('document.getElementById("app")?.dataset.state === "online"', 'reopened console online');
      assert.equal(await page2.js('!!document.getElementById("intro")'), false);
      assert.equal(await page2.js('document.documentElement.dataset.introDone'), '1');
    } finally {
      page2.close();
    }
  } catch (error) {
    throw new Error(`Intro failed while ${phase}`, { cause: error });
  } finally {
    page.close();
    h.stop();
  }
});

const helpRounds = Number(process.env.QQBOT_TEST_HELP_ROUNDS) || 4;

test('Help reveals the destination behind a moving canvas edge in all three themes', { skip, timeout: 30_000 + helpRounds * 13_000 }, async () => {
  const port = await freePort();
  const { h } = await desktop([], { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, QQBOT_DEVTOOLS: '1' });
  const page = new Page();
  const opened = 'document.getElementById("app").classList.contains("help-open")';
  const layers = 'document.querySelectorAll("body > .help-drop").length';
  const settled = `document.getElementById("help-screen").hidden && !(${opened}) && !(${layers})`;
  const partial = `(() => {
    const canvas = document.querySelector("body > .help-drop");
    if (!canvas) return false;
    const ctx = canvas.getContext("2d");
    const alpha = [[.12,.12], [.5,.5], [.5,.15], [.15,.5], [.85,.5], [.5,.85], [.88,.88]]
      .map(([x,y]) => ctx.getImageData(Math.floor(canvas.width*x), Math.floor(canvas.height*y), 1, 1).data[3]);
    return alpha.some(a => a < 4) && alpha.some(a => a > 245);
  })()`;
  let phase = 'initializing the console';
  try {
    await page.connect(port);
    await page.send('Inspector.enable');
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await page.js(`(() => {
      const sheet = document.getElementById('help-screen');
      window.helpTestClips = 0;
      new MutationObserver(() => {
        if (sheet.style.clipPath) window.helpTestClips++;
      }).observe(sheet, { attributes: true, attributeFilter: ['style'] });
    })()`);
    for (const theme of ['light', 'dark', 'molten']) {
      phase = `selecting the ${theme} theme`;
      await page.click('#nav [data-page="settings"]');
      await page.click(`[data-pick="${theme}"]`);
      await page.untilTrue(`document.documentElement.dataset.theme === "${theme}"`, `${theme} theme`);
      await page.untilTrue('![...document.getAnimations()].some(a => a.effect?.pseudoElement?.startsWith("::view-transition"))', 'theme transition');
      for (let i = 0; i < helpRounds; i++) {
        phase = `opening help in ${theme}, round ${i + 1}`;
        await page.click(`#nav [data-page="${i % 2 ? 'chats' : 'sessions'}"]`);
        await page.pointerClick('#btnHelp');
        await page.untilTrue(layers, 'animated liquid cover');
        await page.untilTrue(`(${opened}) && (${partial})`, 'the live Help page is visible inside the expanding edge');
        if (i % 4 === 1) {
          await page.send('Emulation.setDeviceMetricsOverride', { width: 990, height: 660, deviceScaleFactor: 1, mobile: false });
        }
        await page.untilTrue(`(${opened}) && !(${layers})`, 'help page fully revealed');
        phase = `using and closing help in ${theme}, round ${i + 1}`;
        await page.click('#help-screen [role=tab]:last-child');
        assert.match(await page.text('#help-panel-cli h2'), /CLI/);
        if (i % 2) await page.key('Escape', 'Escape', 27);
        else await page.pointerClick('#btnHelpBack');
        await page.untilTrue(`document.getElementById("help-screen").hidden && (${partial})`, 'the live console is visible outside the shrinking edge');
        if (i % 4 === 1) await page.send('Emulation.clearDeviceMetricsOverride');
        await page.untilTrue(settled, 'console restored and animation removed');
        assert.equal(page.rendererCrashes, 0);
      }
    }
    phase = 'checking the animation with reduced motion';
    assert.equal(await page.js('window.helpTestClips'), 0);
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await page.pointerClick('#btnHelp');
    await page.untilTrue(opened, 'help with reduced motion');
    assert.equal(await page.js(layers), 0);
    await page.key('Escape', 'Escape', 27);
    await page.untilTrue(settled, 'console with reduced motion');
  } catch (error) {
    throw new Error(`Failed while ${phase}`, { cause: error });
  } finally {
    page.close();
    h.stop();
  }
});

test('the main window recovers from a renderer exit without restarting the gateway', { skip, timeout: 40_000 }, async () => {
  const port = await freePort();
  const { h, app } = await desktop([], { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, QQBOT_DEVTOOLS: '1' });
  const page = new Page();
  try {
    await page.connect(port);
    const online = 'document.getElementById("app")?.dataset.state === "online"';
    await page.untilTrue(online, 'online console');
    const before = await page.js<number>('performance.timeOrigin');
    await page.send('Inspector.enable');
    void page.send('Page.crash').catch(() => {});
    await h.waitFor(() => page.rendererCrashes === 1, 8000, 'renderer exit');
    await page.untilTrue(`performance.timeOrigin > ${before} && !!document.getElementById("btnHelp")`, 'main view reloaded');
    await page.untilTrue(online, 'recovered online console');
    const health = await (await fetch(`http://127.0.0.1:${h.mcpPort}/health`)).json() as { pid: number };
    assert.equal(health.pid, app.pid);
  } finally {
    page.close();
    h.stop();
  }
});

test('the six process cards fit the detail pane at wide, short and narrow sizes', { skip, timeout: 60000 }, async () => {
  const port = await freePort();
  const { h, exit } = await desktop([], { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, QQBOT_DEVTOOLS: '1' });
  const page = new Page();
  try {
    await page.connect(port);
    await page.until('header', (text) => text.includes('已连接 QQ'), 'online header');
    h.c2c('facts-model', '/model ds-pro max');
    await h.waitFor(() => h.state().chats?.[`c2c:${OWNER}`]?.model === 'deepseek-v4-pro-max', 8000, 'DeepSeek model switch');
    h.c2c('facts-message', '测试常驻进程卡片');
    await page.click('[data-page=sessions]');
    await page.until('#page-sessions tbody', (text) => text.includes('deepseek'), 'DeepSeek process row');
    await page.js("document.documentElement.classList.add('still')");
    await page.click('#page-sessions tbody tr');
    await page.until('#page-sessions .output', (text) => text.includes('DeepSeek假装回答'), 'DeepSeek session output');
    await page.until('#page-sessions .fact-mem dd', (text) => text.includes('MB'), 'memory figure');

    const previews = process.env.QQBOT_TEST_SESSION_PREVIEWS;
    for (const [width, height, rows] of [[1720, 920, 1], [1180, 760, 2], [960, 620, 2], [390, 844, 3]]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await page.untilTrue(`innerWidth === ${width} && innerHeight === ${height}`, 'resized viewport');
      const layout = await page.js(`(() => {
        const panel = document.querySelector('#page-sessions .split > .detail');
        const grid = panel.querySelector('.facts');
        const output = panel.querySelector('.output');
        const visibleOutput = () => {
          const frame = panel.getBoundingClientRect();
          const log = output.getBoundingClientRect();
          return Math.max(0, Math.min(frame.bottom, log.bottom) - Math.max(frame.top, log.top));
        };
        panel.scrollTop = 0;
        const cards = [...grid.children];
        const bounds = grid.getBoundingClientRect();
        const rects = cards.map(card => card.getBoundingClientRect());
        const logAtTop = visibleOutput();
        panel.scrollTop = panel.scrollHeight;
        const logAtBottom = visibleOutput();
        panel.scrollTop = 0;
        return {
          cards: cards.length,
          rows: new Set(rects.map(rect => Math.round(rect.top))).size,
          allFit: rects.every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1),
          valuesFit: cards.every(card => {
            const value = card.querySelector('dd');
            return value.scrollWidth <= value.clientWidth + 1;
          }),
          noHorizontalScroll: grid.scrollWidth <= grid.clientWidth && panel.scrollWidth <= panel.clientWidth,
          logAtTop,
          logAtBottom,
        };
      })()`);
      const { logAtTop, logAtBottom, ...cards } = layout;
      assert.deepEqual(cards, {
        cards: 6, rows, allFit: true, valuesFit: true, noHorizontalScroll: true,
      }, `${width}×${height} ${JSON.stringify(layout)}`);
      assert.ok(logAtBottom >= 95, `${width}×${height} has ${logAtBottom}px of reachable output`);
      if (width >= 960) assert.ok(logAtTop >= 60, `${width}×${height} has ${logAtTop}px of output below the cards`);
      if (previews) {
        await sleep(180);
        const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(previews, `session-${width}.png`), Buffer.from(data, 'base64'));
      }
    }
  } finally {
    page.close();
    h.stop();
    await exit;
  }
});

test('the desktop window drives the bot in-process', { skip, timeout: 120_000 }, async () => {
  const port = Number(process.env.QQBOT_TEST_DEVTOOLS_PORT) || await freePort();
  const { h, app, exit } = await desktop([], { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, QQBOT_DEVTOOLS: '1' });
  const page = new Page();
  try {
    await page.connect(port);
    await page.until('header', (s) => s.includes('已连接 QQ'), 'online header');

    // a turn: the session shows up with its output
    h.c2c('d1', '你好');
    await h.waitFor(() => h.calls.find((c) => c.body?.msg_id === 'd1'), 15000, 'answer');
    await page.click('[data-page=sessions]');
    await page.until('#page-sessions tbody', (s) => s.includes('私聊 主人大人'), 'session row');
    await page.click('#page-sessions tbody tr');
    await page.until('#page-sessions .output', (s) => s.includes('假装回答'), 'session output');
    await page.until('#page-sessions tbody tr td:last-child', (s) => /\d+ MB/.test(s), 'memory figure');

    // a second launch only wakes this one
    const second = spawn(EXE, [], { env: h.env, stdio: 'ignore' });
    assert.equal(await new Promise((r) => second.once('exit', r)), 0);
    assert.equal(app.exitCode, null);

    // Chats offer the Gemini (agy) and Claude families with a right-side reasoning-tier picker on hover (default medium).
    const ownerChat = 'c2c:D46A24819925CA0DF842F572358C8120';
    h.c2c('old-model', '/model claude-opus low');
    await h.waitFor(() => h.readJson('state.json').chats[ownerChat]?.model === 'claude-code-opus-low');
    await page.click('[data-page=chats]');
    await page.until('#page-chats tbody', (s) => s.includes('Claude 5.5 Opus · 低'), 'chat row with model and tier label');
    await page.click('#page-chats tbody tr');
    assert.equal(await page.js("document.querySelector('#chat-model').dataset.value"), 'claude-code-opus-low');
    assert.match(await page.text('#chat-model'), /5\.5 Opus[\s\S]*低/);
    await page.click('#chat-model');
    assert.equal(await page.js("document.getElementById('chat-model-menu').hidden"), false);
    assert.deepEqual(await page.js("[...document.querySelectorAll('#chat-model-menu .model-group')].map(g => [g.dataset.family, ...[...g.querySelectorAll('.model-item-name')].map(o => o.textContent)])"), [
      ['Gemini', '4 Carbon', '4 Neon', '4 Hydrogen'],
      ['Claude', '5.5 Opus', '5.5 Sonnet', '5.5 Haiku'],
      ['DeepSeek', 'V4.1 Flash', 'V4 Pro'],
    ]);
    // Hovering each model updates the right-side tier list to match Gemini, Claude and DeepSeek tiers.
    const hoverModel = async (prefix: string) => {
      const point = await page.js<{ x: number; y: number }>(`(() => {
        const el = document.querySelector('#chat-model-menu .model-item[data-prefix="${prefix}"]');
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await page.send('Input.dispatchMouseEvent', { ...point, type: 'mouseMoved' });
    };
    await hoverModel('gemini-4-carbon');
    assert.deepEqual(await page.js("[...document.querySelectorAll('#chat-model-menu .tier-item')].map(t => t.dataset.tier)"), ['low', 'medium', 'high']);
    assert.equal(await page.js("document.querySelector('#chat-model-menu .tier-item.preselected')?.dataset.tier"), 'medium');
    await hoverModel('gemini-4-neon');
    assert.deepEqual(await page.js("[...document.querySelectorAll('#chat-model-menu .tier-item')].map(t => t.dataset.tier)"), ['low', 'medium', 'high', 'xhigh']);
    await hoverModel('deepseek-flash');
    assert.deepEqual(await page.js("[...document.querySelectorAll('#chat-model-menu .tier-item')].map(t => t.dataset.tier)"), ['off', 'low', 'high', 'max']);
    assert.equal(await page.js("document.querySelector('#chat-model-menu .tier-item.preselected')?.dataset.tier"), 'high');
    await hoverModel('claude-code-sonnet');
    assert.deepEqual(await page.js("[...document.querySelectorAll('#chat-model-menu .tier-item')].map(t => t.dataset.tier)"), ['low', 'medium', 'high', 'xhigh', 'max']);
    if (process.env.QQBOT_TEST_MODEL_PREVIEW) await page.screenshot(process.env.QQBOT_TEST_MODEL_PREVIEW);
    // Clicking a model directly picks the default medium tier.
    await page.click('#chat-model-menu .model-item[data-prefix="claude-code-sonnet"]');
    assert.equal(await page.js("document.getElementById('chat-model-menu').hidden"), true);
    assert.equal(await page.js("document.querySelector('#chat-model').dataset.value"), 'claude-code-sonnet-medium');
    await page.clickText('#page-chats .actionbar button', '切换模型');
    await page.until('#page-chats .msg', (s) => s.includes('Claude 5.5 Sonnet · 中'), 'model switched with default medium tier');
    assert.equal(h.readJson('state.json').chats[ownerChat]?.model, 'claude-code-sonnet-medium');
    // Selecting an explicit tier from the right-side list applies that tier.
    await page.click('#chat-model');
    await hoverModel('claude-code-sonnet');
    await page.click('#chat-model-menu .tier-item[data-tier="max"]');
    assert.equal(await page.js("document.querySelector('#chat-model').dataset.value"), 'claude-code-sonnet-max');
    await page.clickText('#page-chats .actionbar button', '切换模型');
    await page.until('#page-chats .msg', (s) => s.includes('Claude 5.5 Sonnet · 最高'), 'model switched to max tier');
    assert.equal(h.readJson('state.json').chats[ownerChat]?.model, 'claude-code-sonnet-max');
    await page.clickText('#page-chats .actionbar button', '跟随默认');
    await page.until('#page-chats .msg', (s) => s.includes('已恢复'), 'model reset');
    assert.equal(h.readJson('state.json').chats[ownerChat]?.model, undefined);

    // settings are saved to console-settings.json
    await page.click('[data-page=settings]');
    await page.js(`(() => { const i = document.querySelector('#page-settings input[type=number]'); i.value = '30'; i.dispatchEvent(new Event('input')); })()`);
    await page.clickText('#page-settings section:nth-child(2) button', '保存');
    await page.until('#page-settings section:nth-child(2) .msg', (s) => s.includes('已保存'), 'settings saved');
    assert.equal(h.readJson('console-settings.json').idleMinutes, 30);

    // stop (after confirming) frees gateway.lock; start connects again
    await page.click('#btnStop');
    await page.click('#confirmOk');
    await page.until('header', (s) => s.includes('机器人没有运行'), 'stopped header');
    assert.equal(fs.existsSync(path.join(h.tmp, 'gateway.lock')), false);
    (h as any).wsMessages.length = 0;
    await page.click('#btnStart');
    await h.ready();
    await page.until('header', (s) => s.includes('已连接 QQ'), 'online again');
    assert.equal(fs.existsSync(path.join(h.tmp, 'gateway.lock')), true);

    // External stop/start must operate on the same desktop process, including with the bot stopped.
    execFileSync(EXE, ['stop'], { env: h.env, windowsHide: true });
    await page.until('header', (s) => s.includes('机器人没有运行'), 'CLI stop');
    h.wsMessages.length = 0;
    execFileSync(EXE, ['start', '--background'], { env: h.env, windowsHide: true });
    await h.ready();
    assert.equal(h.readJson('gateway.lock').pid, app.pid);

    // 退出 ends the program and the bot with it
    await page.clickText('#page-settings button', '退出');
    await page.click('#confirmOk');
    assert.equal(await Promise.race([exit, sleep(10000).then(() => 'still running')]), 0);
    assert.equal(fs.existsSync(path.join(h.tmp, 'gateway.lock')), false);
  } finally {
    page.close();
    h.stop();
  }
});

// Select a file in the desktop process's real Windows dialog, without sending global keystrokes.
function completeFileDialog(pid: number, title: string, file: string): void {
  const psString = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class FilePickerWindow {
    private delegate bool WindowCallback(IntPtr h, IntPtr arg);

    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr arg);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr h, WindowCallback callback, IntPtr arg);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr h, StringBuilder text, int length);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr h, StringBuilder text, int length);
    [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr h);
    [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr h, int id);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessage(IntPtr h, uint message, IntPtr w, string text);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr h, uint message, IntPtr w, IntPtr l);

    public static IntPtr Find(uint pid, string title) {
        IntPtr result = IntPtr.Zero;
        EnumWindows(delegate(IntPtr window, IntPtr arg) {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != pid) return true;
            var text = new StringBuilder(256);
            GetWindowText(window, text, text.Capacity);
            if (text.ToString() != title) return true;
            result = window;
            return false;
        }, IntPtr.Zero);
        return result;
    }

    public static bool TryChoose(IntPtr dialog, string path) {
        IntPtr edit = IntPtr.Zero;
        EnumChildWindows(dialog, delegate(IntPtr child, IntPtr arg) {
            int id = GetDlgCtrlID(child);
            if (id != 1001 && id != 1148) return true;
            var type = new StringBuilder(64);
            GetClassName(child, type, type.Capacity);
            if (type.ToString() != "Edit") return true;
            edit = child;
            return false;
        }, IntPtr.Zero);
        IntPtr button = GetDlgItem(dialog, 1);
        if (edit == IntPtr.Zero || button == IntPtr.Zero) return false;
        if (SendMessage(edit, 0x000c, IntPtr.Zero, path) == IntPtr.Zero ||
            !PostMessage(dialog, 0x0111, new IntPtr(1), button)) throw new InvalidOperationException("Could not submit the file path");
        return true;
    }

}
'@
for ($i = 0; $i -lt 80; $i++) {
  $handle = [FilePickerWindow]::Find(${pid}, ${psString(title)})
  if ($handle -ne [IntPtr]::Zero -and [FilePickerWindow]::TryChoose($handle, ${psString(file)})) { exit 0 }
  Start-Sleep -Milliseconds 100
}
throw 'Native credential file dialog controls were not ready'
`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true, timeout: 15000, encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr);
}

test('a single EXE saves, exports and imports QQ credentials across clean folders', { skip, timeout: 120_000 }, async () => {
  const h = new Harness(EXE);
  const folder = path.join(h.tmp, 'distribution');
  const exe = path.join(folder, 'QQBot.exe');
  const data = path.join(folder, 'data');
  const tokenCache = path.join(data, 'token-cache.json');
  const credentials = path.join(data, 'qq-credentials.dat');
  const owner = 'PORTABLE-OWNER';
  const firstSecret = 'portable-secret-first';
  const secondSecret = 'portable-secret-second';
  const appId = 'portable-app';
  const password = 'portable test password';
  const backup = path.join(h.tmp, '凭证.qqbot-credentials');
  const damaged = path.join(h.tmp, '已修改.qqbot-credentials');
  const restored = path.join(h.tmp, 'restored');
  h.apiResponse = (call) => call.url === '/token' ? { access_token: `token-for-${call.body.clientSecret}`, expires_in: 7200 } : undefined;
  fs.mkdirSync(folder);
  fs.copyFileSync(EXE, exe);
  assert.deepEqual(fs.readdirSync(folder), ['QQBot.exe']);
  await h.start();
  const headless = (h as any).gateway as ChildProcess;
  const headlessExit = new Promise((r) => headless.once('exit', r));
  headless.kill();
  await headlessExit;
  let child: ChildProcess | undefined;
  let page: Page | undefined;
  const open = async (location = folder) => {
    h.wsMessages.length = 0;
    const port = await freePort();
    child = spawn(path.join(location, 'QQBot.exe'), [], { cwd: location, stdio: 'ignore', env: {
      ...h.env, QQ_APP_ID: '', QQ_APP_SECRET: '', QQ_OWNER_OPENID: '', QQ_BOT_DATA_DIR: '',
      QQ_BOT_ENV_PATH: '', WEBVIEW2_USER_DATA_FOLDER: path.join(location, 'data', 'webview'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, QQBOT_DEVTOOLS: '1',
    } });
    page = new Page();
    await page.connect(port);
    return page;
  };
  const exit = async (p: Page) => {
    const closed = new Promise((r) => child!.once('exit', r));
    await p.clickText('#page-settings button', '退出');
    await p.click('#confirmOk');
    assert.equal(await Promise.race([closed, sleep(10000).then(() => 'still running')]), 0);
    p.close();
  };
  const fill = (p: Page, id: string, value: string) => p.js(`(() => {
    const input = document.getElementById(${JSON.stringify(id)});
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event('input'));
  })()`);
  const selectBackup = async (p: Page, value: string, file: string, exporting = false) => {
    await fill(p, 'credential-transfer-password', value);
    if (exporting) await fill(p, 'credential-transfer-repeat', value);
    await p.click('.credential-transfer button[type=submit]');
    try {
      completeFileDialog(child!.pid!, exporting ? '导出 QQ Bot 凭证' : '导入 QQ Bot 凭证', file);
    } catch (e) {
      throw new Error(await p.text('.credential-transfer .msg'), { cause: e });
    }
  };
  const api = (p: string, body?: object) => fetch(`http://127.0.0.1:${h.mcpPort}${p}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${MCP_TOKEN}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  try {
    let p = await open();
    await p.until('header', s => s.includes('待配置 QQ 凭证'), 'first-run header');
    await p.until('#page-settings .sheet-head', s => s.includes('待配置'), 'credential form loaded');
    assert.equal(await p.js("document.querySelector('#app').dataset.page"), 'settings');
    assert.equal(await p.js("document.querySelector('#qq-app-secret').type"), 'password');
    assert.equal(fs.existsSync(path.join(folder, '.env')), false);
    assert.equal((await api('/api/credentials/save', { appId, appSecret: firstSecret })).status, 404);
    await fill(p, 'qq-app-id', appId);
    await fill(p, 'qq-app-secret', firstSecret);
    await fill(p, 'qq-owner-openid', owner);
    await p.clickText('.credentials-form button', '验证凭证');
    await p.until('.credentials-form .msg', s => s.includes('验证通过'), 'draft verified');
    assert.equal(fs.existsSync(credentials), false);
    assert.equal(fs.existsSync(tokenCache), false);
    await p.click('.credentials-form button[type=submit]');
    await p.until('.credentials-form .msg', s => s.includes('已保存'), 'initial credentials saved');
    assert.equal((await h.ready()).d.token, `QQBot token-for-${firstSecret}`);
    await p.until('header', s => s.includes('已连接 QQ'), 'first connection');
    assert.equal(await p.js("document.querySelector('#qq-app-secret').value"), '');
    assert.equal(fs.readFileSync(credentials).includes(firstSecret), false);
    assert.equal((await (await api('/api/credentials/reveal', {})).json()).appSecret, undefined);
    h.c2c('portable-ping', '/ping', { author: { user_openid: owner } });
    await h.waitFor(() => h.sentTo(`/v2/users/${owner}`).find(c => c.body?.msg_id === 'portable-ping'), 5000, 'configured owner can use private chat');

    h.wsMessages.length = 0;
    await fill(p, 'qq-app-secret', secondSecret);
    await p.click('.credentials-form button[type=submit]');
    await p.until('.credentials-form .msg', s => s.includes('已保存'), 'new secret saved');
    assert.equal((await h.ready()).d.token, `QQBot token-for-${secondSecret}`);
    await p.until('header', s => s.includes('已连接 QQ'), 'reconnected with new secret');
    assert.equal(fs.readFileSync(credentials).includes(secondSecret), false);

    await exit(p);
    p = await open();
    assert.equal((await h.ready()).d.token, `QQBot token-for-${secondSecret}`);
    await p.until('header', s => s.includes('已连接 QQ'), 'connected after reopening');
    await p.click('[data-page=settings]');
    await p.until('#page-settings .sheet-head', s => s.includes('本机已加密'), 'reopened credentials loaded');
    assert.deepEqual(await p.js("['qq-app-id', 'qq-app-secret', 'qq-owner-openid'].map(id => document.getElementById(id).value)"), [appId, '', owner]);
    await p.clickText('.credentials-form button', '导出凭证');
    await selectBackup(p, password, backup, true);
    await p.until('.credentials-form .msg', s => s.includes('已导出'), 'backup saved');
    const encrypted = fs.readFileSync(backup);
    for (const value of [appId, secondSecret, owner, password]) assert.equal(encrypted.includes(value), false);
    encrypted[encrypted.length - 1] ^= 1;
    fs.writeFileSync(damaged, encrypted);
    await exit(p);

    fs.mkdirSync(restored);
    fs.copyFileSync(EXE, path.join(restored, 'QQBot.exe'));
    const importedFile = path.join(restored, 'data', 'qq-credentials.dat');
    p = await open(restored);
    await p.until('#page-settings .sheet-head', s => s.includes('待配置'), 'clean installation');
    await p.clickText('.credentials-form button', '导入凭证');
    await selectBackup(p, 'an incorrect password', backup);
    await p.until('.credential-transfer .msg', s => s.includes('密码错误或备份文件已损坏'), 'wrong password refused');
    assert.equal(fs.existsSync(importedFile), false);
    await selectBackup(p, password, damaged);
    await p.until('.credential-transfer .msg', s => s.includes('密码错误或备份文件已损坏'), 'tampered backup refused');
    assert.equal(fs.existsSync(importedFile), false);
    await selectBackup(p, password, backup);
    await p.until('.credentials-form .msg', s => s.includes('已导入'), 'backup restored');
    assert.equal((await h.ready()).d.token, `QQBot token-for-${secondSecret}`);
    await p.until('header', s => s.includes('已连接 QQ'), 'restored credentials connect');
    assert.deepEqual(await p.js("['qq-app-id', 'qq-app-secret', 'qq-owner-openid'].map(id => document.getElementById(id).value)"), [appId, '', owner]);
    assert.equal(fs.readFileSync(importedFile).includes(secondSecret), false);
    await exit(p);
  } finally {
    page?.close();
    if (child?.exitCode === null) child.kill();
    h.stop();
  }
});

test('signing in without owner OpenID provisionally allows first private chat, prompts to save owner, and sign-out keeps login sharp', { skip, timeout: 90_000 }, async () => {
  const h = new Harness(EXE);
  const folder = path.join(h.tmp, 'dsh-dist');
  const exe = path.join(folder, 'QQBot.exe');
  const owner = 'FIRST-TIME-DSH-OWNER';
  const stranger = 'SECOND-STRANGER-OPENID';
  const appId = 'dsh-dist-app';
  const secret = 'dsh-dist-secret';
  h.apiResponse = (call) => call.url === '/token' ? { access_token: `token-for-${call.body.clientSecret}`, expires_in: 7200 } : undefined;
  fs.mkdirSync(folder);
  fs.copyFileSync(EXE, exe);
  fs.mkdirSync(path.join(folder, 'data'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'data', 'ui.json'), JSON.stringify({ theme: 'dark', introDone: true }));
  await h.start({ DSH_PROVIDER: 'deepseek-account' });
  const headless = (h as any).gateway as ChildProcess;
  const headlessExit = new Promise((r) => headless.once('exit', r));
  headless.kill();
  await headlessExit;
  let child: ChildProcess | undefined;
  let page: Page | undefined;
  try {
    h.wsMessages.length = 0;
    const port = await freePort();
    child = spawn(exe, [], {
      cwd: folder,
      stdio: 'ignore',
      env: {
        ...h.env,
        QQ_APP_ID: '',
        QQ_APP_SECRET: '',
        QQ_OWNER_OPENID: '',
        ALLOWED_USERS: '',
        CLAUDE_BIN: '',
        AGY_BIN: '',
        AGY_MODEL: '',
        DSH_PROVIDER: 'deepseek-account',
        QQ_BOT_DATA_DIR: '',
        QQ_BOT_ENV_PATH: '',
        WEBVIEW2_USER_DATA_FOLDER: path.join(folder, 'data', 'webview'),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
        QQBOT_DEVTOOLS: '1',
      },
    });
    page = new Page();
    await page.connect(port, undefined, false);
    await page.untilTrue('!!document.getElementById("login-app-id")', 'login screen opened');
    await page.until('#login-backends', (s) => s.includes('DeepSeek (dsh)'), 'detected dsh shown on login screen');
    await page.js(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input')); };
      set('login-app-id', ${JSON.stringify(appId)});
      set('login-secret', ${JSON.stringify(secret)});
      document.querySelector('#login form button[type=submit]').click();
    })()`);
    await h.ready();
    await page.untilTrue('!document.getElementById("login")', 'login screen closed');
    await page.until('header', (s) => s.includes('已连接 QQ'), 'connected after login');
    // First-run reminder dialog appears when ownerOpenid is empty.
    await page.untilTrue('document.getElementById("ownerGuide").open', 'first-run owner guide modal opened');
    await page.until('#ownerGuide', (s) => s.includes('私聊一次') && s.includes('激活完整功能'), 'owner guide copy shown');
    await page.click('#ownerGuideOk');
    await page.untilTrue('!document.getElementById("ownerGuide").open', 'owner guide closed');
    await page.until('#ownerBanner', (s) => s.includes('尚未设置主人 OpenID'), 'missing-owner notice shown');

    // Settings form refreshed with the account signed in on the login screen.
    await page.click('[data-page=settings]');
    await page.until('#page-settings .sheet-head', (s) => s.includes('本机已加密'), 'settings refreshed after login');
    assert.equal(await page.js("document.getElementById('qq-app-id').value"), appId);
    await page.until('#settings-backends', (s) => s.includes('DeepSeek Harness') && s.includes('DeepSeek V4.1 Flash'), 'detected backends shown in settings');

    // Stranger A sends a private message first -> provisionally allowed ONCE and triggers modal.
    const firstStranger = 'TEMP-STRANGER-A';
    h.c2c('temp-a-1', '我是路人A第一次', { author: { user_openid: firstStranger } });
    const aReply = await h.waitFor(
      () => h.sentTo(`/v2/users/${firstStranger}`).find((c) => c.body?.msg_id === 'temp-a-1' && String(c.body?.content ?? '').includes('DeepSeek假装回答')),
      15000,
      'first provisional private message answered once by dsh',
    );
    assert.match(String(aReply.body?.content ?? ''), /我是路人A第一次/);
    await page.untilTrue('document.getElementById("ownerPrompt").open', 'owner confirmation modal opened for stranger A');
    await page.until('#ownerPromptId', (s) => s.includes(firstStranger), 'modal shows stranger A openid');

    // Second private message from A before confirmation MUST be blocked (only 1 reply allowed).
    h.c2c('temp-a-2', '路人A第二次', { author: { user_openid: firstStranger } });
    await sleep(600);
    assert.equal(h.sentTo(`/v2/users/${firstStranger}`).filter((c) => c.body?.msg_id === 'temp-a-2').length, 0);

    // Reject stranger A -> modal closes; next OTHER sender (real owner) can still trigger provisional 1-reply + modal.
    await page.click('#ownerPromptReject');
    await page.untilTrue('!document.getElementById("ownerPrompt").open', 'modal closed after rejecting stranger A');

    h.c2c('first-c2c', '你好DSH', { author: { user_openid: owner } });
    const reply = await h.waitFor(
      () => h.sentTo(`/v2/users/${owner}`).find((c) => c.body?.msg_id === 'first-c2c' && String(c.body?.content ?? '').includes('DeepSeek假装回答')),
      15000,
      'real owner provisionally answered once after previous rejection',
    );
    assert.match(String(reply.body?.content ?? ''), /你好DSH/);
    await page.untilTrue('document.getElementById("ownerPrompt").open', 'owner confirmation modal reopened for real owner');
    await page.until('#ownerPromptId', (s) => s.includes(owner), 'modal shows real owner openid');

    // Second message from real owner before clicking accept is also blocked (strict 1-reply limit).
    h.c2c('owner-before-accept', '确认前第二条', { author: { user_openid: owner } });
    await sleep(600);
    assert.equal(h.sentTo(`/v2/users/${owner}`).filter((c) => c.body?.msg_id === 'owner-before-accept').length, 0);

    // Confirm saving as permanent owner.
    await page.click('#ownerPromptAccept');
    await page.untilTrue('!document.getElementById("ownerPrompt").open', 'owner confirmation modal closed');
    await page.untilTrue('document.getElementById("ownerBanner").hidden', 'owner banner hidden after confirmation');
    await page.untilTrue(`document.getElementById('qq-owner-openid').value === ${JSON.stringify(owner)}`, 'settings owner input updated');

    // After confirmation, owner can chat normally again, while other strangers are strictly blocked.
    h.c2c('owner-after-accept', '确认后继续聊', { author: { user_openid: owner } });
    await h.waitFor(
      () => h.sentTo(`/v2/users/${owner}`).find((c) => c.body?.msg_id === 'owner-after-accept' && String(c.body?.content ?? '').includes('DeepSeek假装回答')),
      15000,
      'confirmed owner can keep chatting',
    );
    h.c2c('stranger-after-owner', '陌生人测试', { author: { user_openid: stranger } });
    await sleep(600);
    assert.equal(h.sentTo(`/v2/users/${stranger}`).length, 0);

    // Signing out from Settings returns to the login screen without residual blur from enterApp().
    await page.clickText('#page-settings button', '退出登录');
    await page.click('#confirmOk');
    await page.untilTrue('!!document.getElementById("login")', 'login screen reopened after sign-out');
    await sleep(1200);
    const filters = await page.js<string[]>(`['.login-stage', '.login-hero', '.login-saved', '.login-form'].map(sel => getComputedStyle(document.querySelector(sel)).filter)`);
    assert.deepEqual(filters, ['none', 'none', 'none', 'none']);

    // Exit cleanly via closing login back -> sign in saved account -> exit.
    await page.clickText('#login .login-row button', '登录');
    await h.ready();
    await page.untilTrue('!document.getElementById("login")', 're-signed in');
    await page.click('[data-page=settings]');
    const closed = new Promise((r) => child!.once('exit', r));
    await page.clickText('#page-settings button', '退出 QQ Bot');
    await page.click('#confirmOk');
    assert.equal(await Promise.race([closed, sleep(10000).then(() => 'still running')]), 0);
  } finally {
    page?.close();
    if (child?.exitCode === null) child.kill();
    h.stop();
  }
});

test('guest login previews features, Settings merges data into launch card, and clicking a ready backend picks default model and tier', { skip, timeout: 90_000 }, async () => {
  const h = new Harness(EXE);
  const folder = path.join(h.tmp, 'guest-backend');
  const exe = path.join(folder, 'QQBot.exe');
  fs.mkdirSync(folder);
  fs.copyFileSync(EXE, exe);
  fs.mkdirSync(path.join(folder, 'data'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'data', 'ui.json'), JSON.stringify({ theme: 'dark', introDone: true }));
  await h.start({ DSH_PROVIDER: 'deepseek-account' });
  const headless = (h as any).gateway as ChildProcess;
  const headlessExit = new Promise((r) => headless.once('exit', r));
  headless.kill();
  await headlessExit;
  let child: ChildProcess | undefined;
  let page: Page | undefined;
  try {
    const port = await freePort();
    child = spawn(exe, [], {
      cwd: folder,
      stdio: 'ignore',
      env: {
        ...h.env,
        QQ_APP_ID: '',
        QQ_APP_SECRET: '',
        QQ_OWNER_OPENID: '',
        ALLOWED_USERS: '',
        CLAUDE_BIN: '',
        AGY_BIN: '',
        AGY_MODEL: '',
        DSH_PROVIDER: 'deepseek-account',
        QQ_BOT_DATA_DIR: '',
        QQ_BOT_ENV_PATH: '',
        WEBVIEW2_USER_DATA_FOLDER: path.join(folder, 'data', 'webview'),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
        QQBOT_DEVTOOLS: '1',
      },
    });
    page = new Page();
    await page.connect(port, undefined, false);
    await page.untilTrue('!!document.getElementById("btnGuestLogin")', 'guest login button shown');

    // Enter app as guest without credentials.
    await page.click('#btnGuestLogin');
    await page.untilTrue('!document.getElementById("login")', 'login closed for guest');
    await page.until('header', (s) => s.includes('游客预览') && s.includes('游客模式'), 'guest header shown');
    await page.until('#ownerBanner', (s) => s.includes('当前为游客模式'), 'guest banner shown');
    assert.equal(await page.js("document.getElementById('btnStart').disabled"), true);

    // Can browse pages freely; Settings merges Data into Launch card (6 cards total, no separate Data card).
    await page.click('[data-page=personas]');
    assert.equal(await page.js("document.getElementById('app').dataset.page"), 'personas');
    await page.click('[data-page=settings]');
    const headings = await page.js<string[]>("[...document.querySelectorAll('#page-settings .settings > section > h2, #page-settings .settings > section > .sheet-head > h2')].map(e => e.textContent)");
    assert.deepEqual(headings, ['QQ 机器人接入', '常驻进程', '本地 AI 后端', '启动与数据', '软件更新', '外观']);
    assert.equal(await page.js("document.querySelectorAll('#page-settings .settings-launch button').length >= 3"), true);

    // Click ready DeepSeek backend -> card transforms into Model List + Reasoning Tiers picker.
    await page.untilTrue("!!document.querySelector('#settings-backends button.backend-row.ok[data-backend=\"deepseek\"]')", 'ready deepseek card');
    await page.click('#settings-backends button.backend-row.ok[data-backend="deepseek"]');
    await page.untilTrue("document.getElementById('settings-backends').dataset.mode === 'picker'", 'backend card switched to picker mode');
    await page.click('#settings-backends .backend-pick-item[data-prefix="deepseek-v4-pro"]');
    await page.click('#settings-backends .backend-tier-item[data-tier="max"]');
    await page.click('#btnSaveDefaultModel');
    await page.untilTrue("document.getElementById('settings-backends').dataset.mode === 'list'", 'returned to backend list after save');
    await page.until('#settings-backends', (s) => s.includes('DeepSeek V4 Pro') && s.includes('手动默认'), 'saved default model displayed');
    const savedState = JSON.parse(fs.readFileSync(path.join(folder, 'data', 'state.json'), 'utf8'));
    assert.equal(savedState.defaultModel, 'deepseek-v4-pro-max');

    // Restore automatic default model.
    await page.clickText('#settings-backends button', '恢复自动默认');
    await page.until('#settings-backends', (s) => s.includes('自动默认') && s.includes('DeepSeek V4.1 Flash'), 'restored auto default');
    const resetState = JSON.parse(fs.readFileSync(path.join(folder, 'data', 'state.json'), 'utf8'));
    assert.equal(resetState.defaultModel, null);

    // Returning to login page from guest mode works cleanly without confirm dialog.
    await page.clickText('#page-settings button', '返回登录页');
    await page.untilTrue('!!document.getElementById("login")', 'returned to login page from guest mode');
    await page.click('#btnGuestLogin');
    await page.untilTrue('!document.getElementById("login")', 're-entered guest mode');
    await page.click('[data-page=settings]');
    const closed = new Promise((r) => child!.once('exit', r));
    await page.clickText('#page-settings button', '退出 QQ Bot');
    await page.click('#confirmOk');
    assert.equal(await Promise.race([closed, sleep(10000).then(() => 'still running')]), 0);
  } finally {
    page?.close();
    if (child?.exitCode === null) child.kill();
    h.stop();
  }
});

// A tiny VP8 WebM with three frames. It keeps the test independent of system video encoders.
const contextVideo = 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIwEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1OsggIa7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjEuNy4xMDBXQYxMYXZmNjEuNy4xMDBEiYhAgsAAAAAAABZUrmvIrgEAAAAAAAA/14EBc8WIACEaiejHZLmcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QL68IA4JCwgTC6gSCagQJVsIRVuYEBElTDZ/tzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYxLjcuMTAwc3PWY8CLY8WIACEaiejHZLlnyKFFo4dFTkNPREVSRIeUTGF2YzYxLjE5LjEwMSBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjYwMDAwMDAwMAAfQ7Z18ueBAKO/gQAAgPACAJ0BKjAAIAAARwiFhYiFhIgCAgJ1qgP4AgeRq50KAP72E1//b4f7fD/b4f/t8P/774e98Pe+H+Sgo5WBAMgAsQEAARAQABgAGFgv9AAIgACjlYEBkACxAQABEBAAGAAYWC/0AAiAABxTu2uRu4+zgQC3iveBAfGCAaPwgQM=';

function contextAudio(): Buffer {
  const samples = 8000, wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin(i * Math.PI * 0.11) * 2400), 44 + i * 2);
  return wav;
}

test('double-click opens a separate context window and /new archives the live transcript', {skip, timeout:60000}, async () => {
  const port = await freePort();
  const {h, exit} = await desktop([], {WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port, QQBOT_DEVTOOLS:'1'});
  const main = new Page(), popup = new Page();
  try {
    await main.connect(port);
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=', 'base64');
    const media = {
      '/context-image': {body:image, filename:'现场图片.png', content_type:'image/png'},
      '/context-video': {body:Buffer.from(contextVideo, 'base64'), filename:'现场视频.webm', content_type:'video/webm'},
      '/context-audio': {body:contextAudio(), filename:'现场语音.wav', content_type:'audio/wav'},
      '/context-file': {body:Buffer.from('file'), filename:'普通附件.txt', content_type:'text/plain'},
    };
    h.apiResponse = (call) => media[call.url as keyof typeof media]?.body;
    h.c2c('to-agy', '/model agy-sonnet');
    await h.waitFor(() => h.ownerReplies('to-agy')[0]);
    h.c2c('before-archive', '独立窗口里的旧消息', {attachments:Object.entries(media).map(([url, info]) => ({
      url:h.env.QQ_API_BASE + url, filename:info.filename, content_type:info.content_type,
    }))});
    await h.waitFor(() => h.ownerReplies('before-archive')[0]);
    await main.click('[data-page=sessions]');
    await main.until('#page-sessions tbody', text => text.includes('私聊'), 'session row');
    await main.doubleClick("#page-sessions tbody tr");
    await popup.connect(port, '会话上下文');
    await popup.until('#messages', text => text.includes('独立窗口里的旧消息'), 'messages in second WebView');
    await popup.until('#messages', text => text.includes('假装的回答'), 'assistant reply in second WebView');

    assert.equal(await popup.js("document.querySelector('#messages img').decode().then(() => document.querySelector('#messages img').naturalWidth)"), 1);
    assert.deepEqual(await popup.js(`Promise.all(['video','audio'].map(tag => new Promise((resolve) => {
      const player = document.querySelector('#messages ' + tag);
      if (!player || !player.controls) return resolve(false);
      const ready = () => resolve(Number.isFinite(player.duration) && player.duration > 0);
      if (player.readyState >= 1) return ready();
      player.onloadedmetadata = ready;
      player.onerror = () => resolve(false);
      player.load();
      setTimeout(() => resolve(false), 6000);
    })))`), [true, true]);
    assert.equal(await popup.js(`new Promise(resolve => {
      const video = document.querySelector('#messages video');
      video.muted = true;
      video.requestVideoFrameCallback(() => { video.pause(); resolve(true); });
      video.play().catch(() => resolve(false));
      setTimeout(() => resolve(false), 6000);
    })`), true);
    await popup.until('#messages', text => text.includes('文件 · 普通附件.txt'), 'generic attachment');

    h.c2c('new-context', '/new');
    await h.waitFor(() => h.ownerReplies('new-context')[0]);
    await popup.until('#status', text => text.includes('还没有消息') , 'empty current transcript');
    await popup.until('#archives', text => text.includes('2 条消息'), 'archive count');
    await popup.click('#archives button');
    await popup.until('#messages', text => text.includes('独立窗口里的旧消息'), 'old transcript');
    assert.equal(await popup.js("document.querySelector('#messages img').decode().then(() => document.querySelector('#messages img').naturalWidth)"), 1);
    assert.equal(await popup.js("document.querySelectorAll('#messages video, #messages audio').length"), 2);
    fs.unlinkSync(h.state().inbox['before-archive'].localMedia[0].localPath);
    await popup.click('#reload');
    await popup.until('#messages', text => text.includes('附件没有可用的本地预览'), 'missing local file fallback');
    await main.click('[data-page=settings]');
    await main.clickText('#page-settings button', '退出');
    await main.click('#confirmOk');
    assert.equal(await Promise.race([exit, sleep(10000).then(() => 'still running')]), 0);
  } finally {
    popup.close();
    main.close();
    h.stop();
  }
});

test('the media library is shared between the desktop and an MCP agent', { skip, timeout: 60000 }, async () => {
  const port = await freePort();
  const { h } = await desktop([], { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port, QQBOT_DEVTOOLS: '1' });
  const page = new Page();
  try {
    await page.connect(port);
    await page.until('header', (s) => s.includes('已连接 QQ'), 'online header');
    await page.click('[data-page=library]');
    await page.clickText('#page-library button', '新建文本');
    await page.js("document.querySelector('.library-editor input').value = '欢迎词'; document.querySelector('.library-editor textarea').value = '欢迎加入！'");
    await page.clickText('.library-editor button', '保存');
    await page.until('.library-preview', (s) => s.includes('欢迎加入！'), 'created text');
    const id = await page.js<string>("document.querySelector('.library-row').dataset.id");

    let session = '';
    async function rpc(method: string, params: object) {
      const response = await fetch('http://127.0.0.1:' + h.mcpPort + '/mcp?client=desktop-library-test', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + MCP_TOKEN, 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      session = response.headers.get('mcp-session-id') || session;
      return (await response.json()).result;
    }
    async function agent(args: object) {
      const result = await rpc('tools/call', { name: 'qq_bot_library', arguments: args });
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    await rpc('initialize', { clientInfo: { name: 'desktop-library-test', version: '1' }, protocolVersion: '2025-06-18' });
    const created = await agent({ action: 'get', id });
    assert.equal(created.text, '欢迎加入！');
    await agent({ action: 'update', id, text: 'Agent 更新的内容', if_revision: created.revision });
    await page.until('.library-preview', (s) => s.includes('Agent 更新的内容'), 'agent update', 4000);
    await page.clickText('.library-actions button', '编辑');
    await page.js("document.querySelector('.library-editor textarea').value = '用户编辑的内容'");
    await page.clickText('.library-editor button', '保存');
    await page.until('.library-preview', (s) => s.includes('用户编辑的内容'), 'edited text');
    assert.equal((await agent({ action: 'get', id })).text, '用户编辑的内容');

    await page.click('.library-more summary');
    await page.clickText('.library-more button', '删除');
    await page.click('#confirmOk');
    await page.until('.library-summary', (s) => s.includes('还没有文本'), 'deleted text');
    assert.equal((await agent({ action: 'list', kind: 'text' })).items.length, 0);

    await page.clickText('.library-tabs label', '图片');
    const data_base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=';
    await agent({ action: 'save', kind: 'image', name: '图片预览', data_base64 });
    await page.until('.library-item-title', (s) => s.includes('图片预览'), 'image added by agent');
    assert.equal(await page.js("document.querySelector('.library-preview img').decode().then(() => document.querySelector('.library-preview img').naturalWidth)"), 1);
    await page.js("const search = document.querySelector('.library-toolbar input[type=search]'); search.value = '找不到'; search.dispatchEvent(new Event('input'))");
    await page.until('.library-summary', (s) => s.includes('没有匹配的条目'), 'search result');

    const video = process.env.QQBOT_TEST_LIBRARY_VIDEO;
    if (video) {
      await page.js("document.querySelector('.library-toolbar input[type=search]').value = ''");
      await agent({ action: 'save', kind: 'video', name: '视频预览', file_path: video });
      await page.clickText('.library-tabs label', '视频');
      await page.until('.library-item-title', (s) => s.includes('视频预览'), 'video selected');
      assert.equal(await page.js("new Promise(resolve => { const v = document.querySelector('.library-preview video'); if (!v) return resolve(false); if (v.readyState >= 1) return resolve(true); v.onloadedmetadata = () => resolve(true); v.onerror = () => resolve(false); setTimeout(() => resolve(false), 6000); })"), true);
      assert.equal(await page.js("new Promise(resolve => { const v = document.querySelector('.library-preview video'); v.muted = true; v.requestVideoFrameCallback(() => { v.pause(); resolve(true); }); v.play().catch(() => resolve(false)); setTimeout(() => resolve(false), 6000); })"), true);
    }

    const previews = process.env.QQBOT_TEST_LIBRARY_PREVIEWS;
    if (previews) {
      for (const [name, width, height] of [['desktop', 1120, 760], ['mobile', 390, 844]] as const) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: 1, mobile: false });
        await sleep(200);
        assert.equal(await page.js('document.documentElement.scrollWidth <= innerWidth'), true);
        const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(previews, 'library-' + name + '.png'), Buffer.from(data, 'base64'));
      }
    }
  } finally {
    page.close();
    h.stop();
  }
});

test('--autostart runs the bot in the tray without starting WebView2', { skip, timeout: 60_000 }, async () => {
  const { h, app } = await desktop(['--autostart']);
  try {
    h.c2c('a1', '/ping');
    await h.waitFor(() => h.calls.find((c) => c.body?.msg_id === 'a1'), 8000, 'ping answer');
    const webviews = execSync(
      `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${app.pid}' | Where-Object Name -eq 'msedgewebview2.exe' | Measure-Object).Count"`,
    )
      .toString()
      .trim();
    assert.equal(webviews, '0');
  } finally {
    h.stop();
  }
});
