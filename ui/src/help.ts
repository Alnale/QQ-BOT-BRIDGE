// Standalone Help & Integration Guide page, opened from the top-left help trigger
// as a drop of liquid glass that pours out of the button and drains back into it (help-drop.ts).
import { app, on } from './app.ts';
import { auroraKick, auroraMirror, auroraPage } from './aurora.ts';
import { post } from './bridge.ts';
import { liquid } from './glass.ts';
import { isFlowing, playDrop } from './help-drop.ts';
import { stagger } from './motion.ts';
import { h, toast } from './util.ts';

type HelpTab = 'mcp' | 'cli';

let screen: HTMLElement | null = null;
let bodyEl: HTMLElement | null = null;
let tabMcpBtn: HTMLButtonElement | null = null;
let tabCliBtn: HTMLButtonElement | null = null;
let mcpPanel: HTMLElement | null = null;
let cliPanel: HTMLElement | null = null;
let activeTab: HelpTab = 'mcp';
let opened = false;
let light: HTMLElement | null = null; // the drop's copy of the aurora, while it moves

function copyBlock(title: string, code: string, copyText = code): HTMLElement {
  const btn = h(
    'button',
    {
      class: 'ghost small help-copy',
      type: 'button',
      onclick: () => {
        post({ kind: 'copy', text: copyText });
        toast(`已复制：${title}`);
      },
    },
    '复制',
  );
  return h(
    'div',
    { class: 'help-code' },
    h('div', { class: 'help-code-head' }, h('span', null, title), btn),
    h('pre', { class: 'selectable' }, h('code', null, code)),
  );
}

function stepCard(num: string, title: string, desc: string, ...extra: (Node | string | null)[]): HTMLElement {
  return h(
    'article',
    { class: 'help-step' },
    h(
      'div',
      { class: 'help-step-head' },
      h('span', { class: 'help-step-num' }, num),
      h('h3', null, title),
    ),
    h('p', { class: 'help-desc' }, desc),
    ...extra,
  );
}

function renderMcpPanel(): void {
  if (!mcpPanel) return;
  const rawUrl = app.overview?.mcpUrl || 'http://127.0.0.1:18790/mcp';
  const live = Boolean(app.overview?.mcpUrl);
  const clientUrl = `${rawUrl}?client=<你的客户端名>`;

  const claudeCmd = `claude mcp add --transport http qq-bot "${rawUrl}?client=claude-code" --header "Authorization: Bearer <TOKEN>"`;
  const cursorJson = JSON.stringify(
    {
      mcpServers: {
        'qq-bot': {
          url: `${rawUrl}?client=cursor`,
          headers: { Authorization: 'Bearer <TOKEN>' },
        },
      },
    },
    null,
    2,
  );
  const codexToml = `# 先设置环境变量 QQ_MCP_TOKEN=<TOKEN>\n[mcp_servers.qq-bot]\nurl = "${rawUrl}?client=codex"\nbearer_token_env_var = "QQ_MCP_TOKEN"`;
  const urlOnly = `${rawUrl}?client=my-agent&token=<TOKEN>`;

  const tools: [string, string, string][] = [
    ['接管控制', 'qq_claim_chat / qq_release_chat', '临时接管某个聊天的消息流（可带 model 名称显示），释放后自动恢复该聊天原模型。'],
    ['消息监听', 'qq_wait_messages', '长轮询（最长 55s）等待接管聊天的新消息，返回 text、media、quoted、group_context 与近期 history。'],
    ['回复与媒体', 'qq_bot_reply / qq_bot_send_media', '按 chat_key + msg_id 发文本、按钮、图片、视频或 ≤200MB 文件；群聊链接推荐用 qq_bot_send_card。'],
    ['媒体库', 'qq_bot_library', '统一读写网关媒体库（save / list / get / update / delete / send），支持直接检索并发送已导入的表情包与素材。'],
    ['收件箱与管理', 'qq_bot_list_chats / qq_bot_get_message', '查看最近会话及最新消息原文与本地附件路径；另有 qq_bot_recall、qq_bot_schedule、qq_bot_group_admin。'],
  ];

  mcpPanel.replaceChildren(
    h(
      'section',
      { class: 'help-hero' },
      h('div', { class: 'help-eyebrow' }, live ? 'MCP Streamable HTTP · 本机在线' : 'MCP Streamable HTTP · 未启动或已关闭'),
      h('h2', null, '第三方客户端通过 MCP 接入 QQ Bot'),
      h(
        'p',
        { class: 'help-lead' },
        '任何支持 HTTP MCP（JSON-RPC 2.0 over POST）的 Agent 或编辑器（Cursor、Claude Code、Codex、自研 Agent 等）都可以连入网关，临时接管指定 QQ 聊天的消息并直接调用发图、媒体库、定时提醒等全部能力。',
      ),
      h(
        'div',
        { class: 'help-endpoint' },
        h('code', { class: 'selectable' }, clientUrl),
        h(
          'div',
          { class: 'help-endpoint-actions' },
          h(
            'button',
            {
              class: 'primary small',
              type: 'button',
              onclick: () => {
                post({ kind: 'copy', text: `${rawUrl}?client=` });
                toast('已复制 MCP 地址');
              },
            },
            '复制 MCP 地址',
          ),
          h(
            'button',
            {
              class: 'small',
              type: 'button',
              onclick: () => {
                post({ kind: 'copy-token' });
                toast('已复制 Bearer Token');
              },
            },
            '复制 Token',
          ),
        ),
      ),
      h(
        'p',
        { class: 'help-note' },
        '认证方式：推荐 HTTP 头 Authorization: Bearer <Token>，也支持 X-QQ-Token 头或 URL 查询参数 &token=<Token>。Token 保存在 data/mcp-token.txt（可在 .env 中用 QQ_MCP_TOKEN 自定义、QQ_MCP_PORT 修改端口或设为 0 关闭）。仅允许本机 Origin 访问。',
      ),
    ),

    h(
      'section',
      { class: 'help-section' },
      h('h3', { class: 'help-section-title' }, '一、常见客户端配置模板'),
      h(
        'div',
        { class: 'help-grid two' },
        copyBlock('Claude Code（命令行添加）', claudeCmd),
        copyBlock('Cursor / 通用 JSON MCP 客户端', cursorJson),
        copyBlock('Codex（~/.codex/config.toml）', codexToml),
        copyBlock('仅支持单 URL 的客户端', urlOnly),
      ),
    ),

    h(
      'section',
      { class: 'help-section' },
      h('h3', { class: 'help-section-title' }, '二、接管聊天与消息循环'),
      h(
        'div',
        { class: 'help-grid three' },
        stepCard(
          '01',
          '建立连接与身份识别',
          '发送 MCP initialize 请求并在 URL 中携带 ?client=<名字>（如 cursor）。网关返回 MCP-Session-Id，后续请求携带该头即可保持会话。',
        ),
        stepCard(
          '02',
          '接管目标聊天',
          '客户端调用 qq_claim_chat（传入 chat_key 与可选展示名 model），或由管理员在 QQ 聊天里直接发 /model client <名字> 将该聊天交给你。',
        ),
        stepCard(
          '03',
          '长轮询收消息并回复',
          '循环调用 qq_wait_messages(timeout_sec=30)。收到 type="message" 后，使用原消息的 chat_key 和 msg_id 调用 qq_bot_reply / qq_bot_send_media 回复；收到 type="reset" 时清空上下文；结束时调用 qq_release_chat 交还聊天。',
        ),
      ),
    ),

    h(
      'section',
      { class: 'help-section' },
      h('h3', { class: 'help-section-title' }, '三、核心工具速查与平台限制'),
      h(
        'div',
        { class: 'help-tools' },
        ...tools.map(([cat, name, desc]) =>
          h(
            'div',
            { class: 'help-tool-row' },
            h('span', { class: 'help-pill' }, cat),
            h('code', { class: 'help-tool-name selectable' }, name),
            h('span', { class: 'help-tool-desc' }, desc),
          ),
        ),
      ),
      h(
        'div',
        { class: 'help-callout' },
        h('strong', null, '被动回复额度提示：'),
        '腾讯官方 QQ 机器人对每条 msg_id 仅允许在 60 分钟内回复有限次数（私聊 4 次、群聊默认 5 次）。每次文本回复、每张图片以及超长回答的每个 ~1400 字分片都会消耗 1 次；额度用完时网关会自动转为主动消息或存入待发队列。',
      ),
    ),
  );
}

function renderCliPanel(): void {
  if (!cliPanel) return;

  const familySnippet = `// native/src/core.c -> FAMILIES[]
{"mycli", "mycli-pro", "MyCLI Pro", "mycli-pro-v1",
 {"low", "medium", "high"}, {"mc", "my"}, "MyCLI Pro"},`;

  const adapterSnippet = `// native/src/sessions.c -> 实现 3 个回调并注册到 adapter_of()
static bool mycli_spec(const Session *s, const Config *cfg, SpawnSpec *sp, char **err) {
  sp->bin = mycli_bin(cfg);
  sp->cwd = tkeep(path_join(DATA_DIR, "mycli-workspace"));
  add_arg(sp, "--input-format");  add_arg(sp, "stream-json");
  add_arg(sp, "--output-format"); add_arg(sp, "stream-json");
  if (s->convId && *s->convId) add_arg(sp, "--resume"), add_arg(sp, s->convId);
  return true;
}

static char *mycli_encode(const char *text) {
  // 编码为写入子进程 stdin 的单行 JSON
}

static void mycli_parse(const Jv *ev, ParseState *st, Parsed *out) {
  // 解析 stdout 每行 JSON：填充 out->init / out->text / out->tool / out->hasResult
}

static const Adapter MYCLI = {"mycli", mycli_spec, mycli_encode, mycli_parse};`;

  const testCmd = `native\\build.cmd --test-only\nnpm run typecheck\nnpm run test:c\nnative\\build.cmd`;

  cliPanel.replaceChildren(
    h(
      'section',
      { class: 'help-hero' },
      h('div', { class: 'help-eyebrow' }, '原生 C 网关扩展 · native/src/'),
      h('h2', null, '如何为网关适配新的常驻 CLI 后端'),
      h(
        'p',
        { class: 'help-lead' },
        '网关通过统一的常驻进程池（sessions.c）驱动外部 AI CLI（目前已内置 agy / claude）。只要目标 CLI 支持通过 stdin 接收消息、通过 stdout 输出流式 JSON 事件，按以下 4 步即可将其原生接入网关，享受进程复用、超时回收、热切换模型、/stop 中断与实时日志面板。',
      ),
      h(
        'div',
        { class: 'help-callout' },
        h('strong', null, '什么时候需要适配新 CLI？'),
        '如果你只是想让外部工具临时回答 QQ 消息，优先用「第三方 MCP 接入」（零代码改动）；只有希望像 Gemini / Claude 一样由网关托管常驻进程、支持 /model 热切与流式输出时，才需要新增 CLI 适配器。',
      ),
    ),

    h(
      'section',
      { class: 'help-section' },
      h('h3', { class: 'help-section-title' }, '适配四步走'),
      h(
        'div',
        { class: 'help-steps-list' },
        stepCard(
          '01',
          '在模型目录与配置中注册后端（native/src/core.h & core.c）',
          '在 FAMILIES[] 中声明模型家族、推理等级与快捷别名；在 backend_of() 中把新模型前缀映射到新后端名（例如 "mycli"）；并在 Config 结构体与 config_load() 里增加可执行路径与超时读取（如 MYCLI_BIN、MYCLI_TIMEOUT_SEC）。',
          copyBlock('模型家族注册示例（native/src/core.c）', familySnippet),
        ),
        stepCard(
          '02',
          '实现常驻进程适配器 Adapter（native/src/sessions.c）',
          '编写 spawnSpec、encode、parse 三个回调函数并在 adapter_of() 中返回该 Adapter。sessions.c 会自动接管 Job Object 进程树托管、最大常驻数 LRU 淘汰、空闲回收、16 MiB 输出上限保护以及 WebView2 实时流式推送。',
          copyBlock('Adapter 回调骨架（native/src/sessions.c）', adapterSnippet),
        ),
        stepCard(
          '03',
          '接入轮次调度与上下文持久化（native/src/turns.c & gateway.c）',
          '在 turns.c 中参照 gemini_run_turn() / claude_dispatch() 实现本后端的轮次函数：读取跨模型 carryover 历史、拼装 [QQ] 场景提示词、调用 cli_run()、回写上下文数据库（context.sqlite3）并发送最终回答。随后在 gateway.c 中接入对应路由队列，并同步补充 /status、/new、/stop 的处理分支。',
        ),
        stepCard(
          '04',
          '补充假 CLI 替身并跑通编译与验收测试',
          '参照 tests/fixtures/fake-agy.mjs 编写一个极简 Node 替身脚本，在 tests/acceptance/gateway.test.ts 中验证 /model 切换、进程复用、上下文继承与 /stop 停止，然后构建并安装 QQBot.exe。',
          copyBlock('编译与全套验收命令', testCmd),
        ),
      ),
    ),

    h(
      'section',
      { class: 'help-section' },
      h('h3', { class: 'help-section-title' }, '关键源码速查'),
      h(
        'div',
        { class: 'help-tools' },
        ...[
          ['模型与配置', 'native/src/core.c', 'FAMILIES[]、parse_model_id()、backend_of()、config_load()'],
          ['进程池与适配器', 'native/src/sessions.c', 'Adapter、spawn_process()、stdout_task()、cli_run()、空闲/LRU 回收'],
          ['轮次与上下文', 'native/src/turns.c', 'gemini_run_turn()、claude_dispatch()、历史继承与回复投递'],
          ['路由与指令', 'native/src/gateway.c', 'handle_incoming()、/model、/effort、/status、/new、/stop 队列分发'],
        ].map(([cat, path, desc]) =>
          h(
            'div',
            { class: 'help-tool-row' },
            h('span', { class: 'help-pill' }, cat),
            h('code', { class: 'help-tool-name selectable' }, path),
            h('span', { class: 'help-tool-desc' }, desc),
          ),
        ),
      ),
    ),
  );
}

function setTab(tab: HelpTab): void {
  activeTab = tab;
  tabMcpBtn?.classList.toggle('active', tab === 'mcp');
  tabCliBtn?.classList.toggle('active', tab === 'cli');
  tabMcpBtn?.setAttribute('aria-selected', tab === 'mcp' ? 'true' : 'false');
  tabCliBtn?.setAttribute('aria-selected', tab === 'cli' ? 'true' : 'false');
  if (mcpPanel) mcpPanel.hidden = tab !== 'mcp';
  if (cliPanel) cliPanel.hidden = tab !== 'cli';
  if (bodyEl) bodyEl.scrollTop = 0;
  const shownPanel = tab === 'mcp' ? mcpPanel : cliPanel;
  if (opened && shownPanel) stagger(shownPanel, '.help-hero, .help-section, .help-step, .help-code', 20, 12);
}

export function isHelpOpen(): boolean {
  return opened;
}

export function initHelp(host: HTMLElement): void {
  screen = host;

  const backBtn = h(
    'button',
    {
      class: 'help-back',
      id: 'btnHelpBack',
      type: 'button',
      title: '返回控制台（Esc）',
      onclick: () => void closeHelp(),
    },
    h('span', { class: 'help-back-arrow', 'aria-hidden': 'true' }, '←'),
    h('span', null, '返回控制台'),
  );

  tabMcpBtn = h(
    'button',
    { type: 'button', role: 'tab', class: 'active', 'aria-selected': 'true', onclick: () => setTab('mcp') },
    '第三方 MCP 接入',
  ) as HTMLButtonElement;
  tabCliBtn = h(
    'button',
    { type: 'button', role: 'tab', 'aria-selected': 'false', onclick: () => setTab('cli') },
    '适配新 CLI',
  ) as HTMLButtonElement;

  const switcher = h('div', { class: 'help-switch', role: 'tablist', 'aria-label': '帮助专题' }, tabMcpBtn, tabCliBtn);

  const header = h(
    'header',
    { class: 'help-top' },
    backBtn,
    h('div', { class: 'help-brand' }, h('h1', null, '帮助与接入指南'), h('span', { class: 'help-sub' }, 'QQ Bot 网关文档')),
    switcher,
  );

  mcpPanel = h('div', { class: 'help-panel', id: 'help-panel-mcp' });
  cliPanel = h('div', { class: 'help-panel', id: 'help-panel-cli', hidden: true });
  bodyEl = h('div', { class: 'help-body' }, mcpPanel, cliPanel);

  screen.replaceChildren(header, bodyEl);
  liquid(header, { bevel: 24, scale: 52 });

  renderMcpPanel();
  renderCliPanel();
  on('overview', renderMcpPanel);
}

// The drop always pours from, and drains back into, the "?" button on the console's bar.
function homeRect(): DOMRect | undefined {
  return document.getElementById('btnHelp')?.getBoundingClientRect();
}

// While the drop is moving, the help screen carries its own copy of the aurora, so inside the drop
// is exactly the page the window settles on and the console under it is simply covered. Without a
// live field the CSS lights are cloned instead.
function lightOn(sheet: HTMLElement): void {
  lightOff();
  const canvas = h('canvas', { class: 'help-light', 'aria-hidden': 'true' }) as HTMLCanvasElement;
  sheet.prepend(canvas);
  if (auroraMirror(canvas)) {
    light = canvas;
    return;
  }
  canvas.remove();
  const field = document.querySelector<HTMLElement>('#app > .aurora');
  if (!field) return;
  light = field.cloneNode(true) as HTMLElement;
  light.classList.add('help-light');
  sheet.prepend(light);
}

function lightOff(): void {
  auroraMirror(null);
  light?.remove();
  light = null;
}

// the gas reaches the help page's place in step with the drop, instead of drifting on after it
const AURORA_RATE = 4.4;

export async function openHelp(origin?: DOMRect): Promise<void> {
  if (!screen || opened || isFlowing()) return;
  const sheet = screen;
  const appEl = document.getElementById('app')!;
  const rect = origin ?? homeRect();
  opened = true;
  if (bodyEl) bodyEl.scrollTop = 0;
  renderMcpPanel();
  auroraKick(1, rect);
  auroraPage('help', AURORA_RATE);
  lightOn(sheet);

  await playDrop({
    dir: 1,
    origin: rect,
    sheet,
    button: document.getElementById('btnHelp'),
    onStart: () => {
      sheet.classList.add('open');
      sheet.hidden = false;
    },
    onCovered: () => {
      appEl.classList.add('help-open');
      sheet.style.clipPath = '';
      lightOff();
    },
  });
}

export async function closeHelp(): Promise<void> {
  if (!screen || !opened || isFlowing()) return;
  const sheet = screen;
  const appEl = document.getElementById('app')!;
  const rect = homeRect();
  auroraKick(-1, rect);
  auroraPage(app.page, AURORA_RATE);
  lightOn(sheet);

  await playDrop({
    dir: -1,
    origin: rect,
    sheet,
    button: document.getElementById('btnHelp'),
    onStart: () => appEl.classList.remove('help-open'),
  });
  opened = false;
  sheet.hidden = true;
  sheet.classList.remove('open');
  sheet.style.clipPath = '';
  lightOff();
}
