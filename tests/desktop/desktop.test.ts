// The desktop program (QQBot.exe without a subcommand) against the fake QQ server: the window's UI is
// driven over the DevTools protocol of its WebView2. Opens a real window, so it only runs on request:
//   npm run test:desktop        (needs native\out\QQBot.exe from native\build-next.cmd)
// DevTools use a free loopback port, or QQBOT_TEST_DEVTOOLS_PORT when set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXE, Harness, MCP_TOKEN, ROOT, freePort, sleep } from '../acceptance/harness.ts';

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
  private waiting = new Map<number, (v: any) => void>();

  async connect(port: number, pageTitle?: string): Promise<void> {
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
    this.ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.id && this.waiting.has(d.id)) this.waiting.get(d.id)!(d.result ?? d), this.waiting.delete(d.id);
    };
  }

  async key(key: string, code: string, virtualKeyCode: number, modifiers = 0): Promise<void> {
    await this.send('Emulation.setFocusEmulationEnabled', {enabled:true});
    const params = {key,code,windowsVirtualKeyCode:virtualKeyCode,modifiers};
    await this.send('Input.dispatchKeyEvent', {type:'keyDown', ...params});
    await this.send('Input.dispatchKeyEvent', {type:'keyUp', ...params});
  }

  async doubleClick(selector: string): Promise<void> {
    const point = await this.js(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
    })()`);
    for (const clickCount of [1,2]) {
      const params = {...point, button:'left', clickCount};
      await this.send('Input.dispatchMouseEvent', {type:'mousePressed', ...params});
      await this.send('Input.dispatchMouseEvent', {type:'mouseReleased', ...params});
    }
  }

  async screenshot(file: string): Promise<void> {
    const clip = await this.js(`(() => {
      const select = document.getElementById('chat-model');
      const trigger = select.getBoundingClientRect();
      const menu = [...select.querySelectorAll('optgroup')].map(g => g.getBoundingClientRect());
      const x = Math.max(0, trigger.left - 22);
      const y = Math.max(0, Math.min(trigger.top, ...menu.map(r => r.top)) - 22);
      return { x, y, width: Math.min(innerWidth - x, trigger.width + 44),
        height: Math.min(innerHeight - y, Math.max(trigger.bottom, ...menu.map(r => r.bottom)) - y + 22), scale: 1 };
    })()`);
    const { data } = await this.send('Page.captureScreenshot', {format:'png', clip});
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => this.waiting.set(id, r));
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

    // Chats offer the Gemini (agy) and Claude families and display old reasoning-tier IDs by model name.
    const ownerChat = 'c2c:D46A24819925CA0DF842F572358C8120';
    h.c2c('old-model', '/model claude-opus low');
    await h.waitFor(() => h.readJson('state.json').chats[ownerChat]?.model === 'claude-code-opus-low');
    await page.click('[data-page=chats]');
    await page.until('#page-chats tbody', (s) => s.includes('Claude 5.5 Opus'), 'chat row with model label');
    await page.click('#page-chats tbody tr');
    assert.deepEqual(await page.js("[...document.querySelectorAll('#chat-model optgroup')].map(g => [g.label, ...[...g.children].map(o => o.textContent)])"), [
      ['Gemini', '4 Carbon', '4 Neon', '4 Hydrogen'],
      ['Claude', '5.5 Opus', '5.5 Sonnet', '5.5 Haiku'],
    ]);
    assert.equal(await page.js("document.querySelector('#chat-model').selectedOptions[0].textContent"), '5.5 Opus');
    await page.js("document.querySelector('#chat-model').focus()");
    const pickerState = () => page.js("(() => { const s = document.querySelector('#chat-model'); return [s.matches(':open'), s.disabled, document.activeElement === s, getComputedStyle(s).appearance]; })()");
    await page.key('ArrowDown', 'ArrowDown', 40, 1);
    assert.deepEqual(await pickerState(), [true, false, false, 'base-select']);
    if (process.env.QQBOT_TEST_MODEL_PREVIEW) await page.screenshot(process.env.QQBOT_TEST_MODEL_PREVIEW);
    await page.key('Escape', 'Escape', 27);
    assert.equal(await page.js("document.querySelector('#chat-model').matches(':open')"), false);
    await page.js("(() => { const s = document.querySelector('#chat-model'); s.value = 'claude-code-sonnet-high'; s.dispatchEvent(new Event('change')); })()");
    assert.equal(await page.js("document.querySelector('#chat-model').value"), 'claude-code-sonnet-high');
    await page.clickText('#page-chats .actionbar button', '切换模型');
    await page.until('#page-chats .msg', (s) => s.includes('Claude 5.5 Sonnet'), 'model switched');
    assert.equal(h.readJson('state.json').chats[ownerChat]?.model, 'claude-code-sonnet-high');
    await page.clickText('#page-chats .actionbar button', '跟随默认');
    await page.until('#page-chats .msg', (s) => s.includes('已恢复'), 'model reset');
    assert.equal(h.readJson('state.json').chats[ownerChat]?.model, undefined);

    // settings are saved to console-settings.json
    await page.click('[data-page=settings]');
    await page.js(`(() => { const i = document.querySelector('#page-settings input[type=number]'); i.value = '30'; i.dispatchEvent(new Event('input')); })()`);
    await page.clickText('#page-settings button', '保存');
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
