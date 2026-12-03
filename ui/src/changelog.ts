// What each release changed, in the words the update card shows (whatsnew.ts) after the app has updated
// itself. The exe carries its own notes, so the card works offline and needs nothing from GitHub.
// Newest first. A release adds its entry here (CLAUDE.md › Releases); a version with no entry still
// gets the card, with a line saying it was updated.

export interface Release {
  version: string; // X.Y.Z, as in native/src/version.h
  date: string;
  title: string;
  items: string[];
}

export const CHANGELOG: Release[] = [
  {
    version: '2.7.1',
    date: '2026-12',
    title: '配置菜单实时预览与场景切换动效优化',
    items: [
      '修复配置菜单切换「仅管理员」开关时右侧预览整列闪烁与跳动的问题：改为原地更新徽章并做轻量弹入/缩隐动画，不再重建整行或干扰页面滚动',
      '优化好友场景与群聊场景的切换动效：顶部场景卡改为持久节点与滑动液态玻璃光框，左侧编辑区支持可随时打断的无空白重叠交叉切换，右侧预览手机保持锚定并平滑形变',
      '优化底部自定义菜单标签页预览切换：同卡原地平滑过渡高度并按方向交叉滑入，从对应按钮位置展开/收起，点击边缘标签时自动滚入可视区域',
    ],
  },
  {
    version: '2.7.0',
    date: '2026-12',
    title: '可视化配置菜单、群聊名称识别与全链路交互动效',
    items: [
      '新增独立的「配置菜单」一级页面（Ctrl+5）与 /api/menu 网关接口，支持好友场景（底部自定义菜单 + 好友指令面板）与群聊场景（群聊指令面板，支持仅管理员权限），并按 QQ 开放平台 OpenAPI v2 官方上限做前后端实时校验',
      '自定义菜单与好友/群聊指令面板均支持网关本地多套预设保存、一键切换与推送同步到 QQ，首次拉取自动收编现有 QQ 在线配置，同时提供含 Gemini / Claude / DeepSeek 的推荐菜单一键填充',
      '聊天页自动通过 QQ 接口拉取并缓存真实群聊名称与群人数，不再把最近发言成员昵称显示为群名；配置指定群聊/好友面板时，支持直接从聊天页记录多选并可同时手动输入 OpenID',
      '新增右侧交互式 QQ 实时预览与官方配额进度仪，左侧修改、增删、手柄拖拽排序时右侧原地同步高亮与 FLIP 换位，好友/群聊场景切换接入原生故障光束、极光涌动与 3D 玻璃转场，并补全所有下拉框与二级菜单的关闭动画',
      '修复页面上下滚动时平滑光标延迟偏移的问题：光标现挂载在滚动容器内部随合成器同帧锁定滚动，零延迟且自动裁切',
    ],
  },
  {
    version: '2.6.2',
    date: '2026-12',
    title: '光标残留修复与账号切换动效',
    items: [
      '修复输入框失焦或切换页面后，光标停在原处持续闪烁的问题：隐藏时会一并停止呼吸动画，不再残留一个输入光标',
      '切换账号与退出登录新增转场：主界面内容模糊淡出后，登录卡从模糊中浮现；点击返回时登录卡下沉淡出，主界面内容重新浮现',
      '登录页遮罩改为渐显；系统开启“减少动态效果”时直接切换，不播放动画',
    ],
  },
  {
    version: '2.6.1',
    date: '2026-12',
    title: 'Gemini 自动挂载 QQ 工具',
    items: [
      '修复常驻 Gemini（agy）会话没有挂载 QQ 工具的问题：网关会在启动前自动维护 agy 的 mcp_config.json 中的 qq-bot MCP 服务，模型现在可以直接调用 qq_bot_send_media、qq_bot_library、qq_bot_send_card 等全部 QQ 工具',
      '修复 /画图、/表情 生成图片后无法发到聊天的问题：提示词明确要求使用 qq_bot_send_media，并带上当前消息的 chat_key 与 msg_id',
      '自动挂载只增改 qq-bot 一项，保留用户已有的其他 MCP 服务配置，exe 路径变化时自动同步',
    ],
  },
  {
    version: '2.6.0',
    date: '2026-12',
    title: '白名单分级与群功能白名单管理',
    items: [
      '新增私聊白名单（ALLOWED_USERS）与群聊功能白名单（GROUP_ALLOWED_USERS）：白名单权限高于普通群成员、低于机器人管理员，两份名单互不通用',
      '群成员仍可正常聊天；只有群聊功能白名单成员可以使用切换模型、推理等级、新对话、停止、画图、搜索、总结、翻译、表情等高级指令',
      '私聊白名单成员可以私聊机器人并使用切换模型等非敏感功能；撤回、提醒、群管理、平台管理、媒体库和发送任意本机文件等敏感操作仍仅管理员可用',
      '管理员可在群里直接 @ 某人并让机器人把他加入或踢出群功能白名单；机器人按消息里的 @ 记录解析 OpenID，写入 .env 后下一条消息生效，也可查询当前名单',
      '修复配置缓存被多个线程同时读取时可能崩溃的问题，并限制全局默认模型切换仅管理员可用',
    ],
  },
  {
    version: '2.5.4',
    date: '2026-12',
    title: '权限加固与动效打磨',
    items: [
      '群聊只响应机器人管理员和 ALLOWED_USERS 名单内的成员，其他群成员即使 @ 机器人也会被忽略，避免非授权用户驱动本机模型',
      '媒体库、切换模型、重置会话等管理工具增加管理员校验；发送工具绑定当前会话，非管理员只能发送媒体目录或媒体库里的文件',
      '提示词中标注发送者是否为机器人管理员，非管理员触发本机文件、命令、群管理等敏感操作时会被明确拒绝',
      '人格绑定新增名称飞入、落位光环与徽章弹入弹出动效，并适配系统的“减少动态效果”设置',
      '本地 AI 后端的模型选择器新增展开、折叠与液滴式选中动效，设置页交互更顺滑',
    ],
  },
  {
    version: '2.5.2',
    date: '2026-12',
    title: '游客预览、设置页重排与 AI 后端默认模型选择',
    items: [
      '登录页新增「游客登录」入口，无需填写 QQ 凭证即可先进入主界面体验外观、页面与本地 AI 后端配置，随时可点击登录账号上线机器人',
      '重新排版设置页网格布局：将「数据」卡片整合进「启动与数据」卡片，消除底部孤立板块，整体排布更紧凑协调',
      '支持直接修改 AI 后端的全局默认模型：点击「设置 › 本地 AI 后端」中任意已就绪的后端卡片，卡片会就地切换为「模型列表 + 推理挡位」选择器，保存后立即生效并支持一键恢复自动默认',
    ],
  },
  {
    version: '2.5.1',
    date: '2026-12',
    title: '无主人 ID 首次激活与单次临时放行优化',
    items: [
      '首次使用且未填写主人 OpenID 时，连接成功后主动弹出提醒：用主人 QQ 与 QQ Bot 私聊一次即可自动获取 OpenID 并激活完整功能',
      '无主人 ID 时的临时主人私聊严格限制为仅回复一次，未确认前不会继续回复后续消息',
      '在确认弹窗点击「不设为主人」后，下一次其他账号私聊仍可作为临时主人仅限回复一次并再次触发确认弹窗',
    ],
  },
  {
    version: '2.5.0',
    date: '2026-12',
    title: '零配置上手：静默扫描本地 CLI 与首次私聊放行',
    items: [
      '启动时静默扫描本机的 Claude Code（claude）、DeepSeek Harness（dsh）和 Antigravity（agy），包括未重启系统生效的用户 PATH 与常见安装目录，并自动选用可用后端作为默认模型',
      '登录页与 设置 › 本地 AI 后端 实时展示已检测到的本地 CLI 和自动默认模型，支持一键重新扫描',
      '首次登录未填写主人 OpenID 时，私聊消息会先默认放行并立即回复，同时弹窗询问是否将该账号设为后续主人',
      '修复通过登录页登录后设置页凭证未同步刷新的问题',
      '修复在设置页退出登录后，返回登录页出现残留模糊的问题',
    ],
  },
  {
    version: '2.4.0',
    date: '2026-12',
    title: '登录页、多账号与主题切换',
    items: [
      '新增登录页：不登录就进不了程序，支持保存多个账号，每个账号的 AppID、AppSecret 和主人 OpenID 分开加密保存',
      '支持记住密码和自动登录；开启自动登录后，启动时可以随时取消',
      '登录页可以直接导入加密的凭证备份登录',
      '选中 AppID、再选中密码，三个主题会一步步互相侵蚀；登录时火线蔓延全屏，再烧穿露出主界面',
      '点左上角的机器人名字，或在 设置 › QQ 机器人接入 里，可以切换账号或退出登录',
      '切换主题时，新主题从你点下的主题卡里炸开：极光被撕开、烧焦，熔流顺着前沿涌进来，界面随着波前一路换色',
      '自动更新后再打开，会弹出这张卡片，告诉你这次更新了什么',
      '设置 › 软件更新 里可以随时再看本版本的更新内容',
    ],
  },
  {
    version: '2.3.1',
    date: '2026-12',
    title: 'DeepSeek Harness 修复',
    items: ['修复 DeepSeek Harness 后端的若干问题', '常驻进程卡片会随窗口宽度自适应排布'],
  },
  {
    version: '2.3.0',
    date: '2026-12',
    title: 'DeepSeek Harness 与推理档位',
    items: [
      '新增 DeepSeek Harness 原生后端',
      '鼠标悬停即可选择模型的推理档位',
      '首次启动的引导看完就不会再出现（记录在数据目录里）',
      '自我更新不再被后台运行的伴随进程卡住',
    ],
  },
  {
    version: '2.2.0',
    date: '2026-11',
    title: '在应用里接入 QQ',
    items: [
      '设置 › QQ 机器人接入：直接在窗口里填写、验证并保存 AppID / AppSecret，凭据按 Windows 用户加密保存',
      '可以导出 / 导入带密码的凭据备份，把机器人搬到另一台电脑',
      '首次引导更顺滑：每张卡片保持自己的主题，最后一张展开成主窗口',
    ],
  },
  {
    version: '2.1.0',
    date: '2026-11',
    title: '熔流主题',
    items: [
      '设置 › 外观 可选 跟随系统 / 浅色 / 深色 / 熔流',
      '熔流的背景是实时 GPU 流体：赤红与亮粉的大理石纹，鼠标可以推动液体',
      '帮助页以液态玻璃水滴的方式打开和收回',
      '允许的群里所有成员都可以聊天',
    ],
  },
];

// "v2.3.1" or "2.3.1" as three numbers, or null.
export function parseVersion(v: string | undefined | null): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec((v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

// The releases after `since` up to and including `current`, newest first (at most four); just the
// current one when `since` is unknown.
export function releasesBetween(since: string | null, current: string): Release[] {
  const to = parseVersion(current);
  if (!to) return [];
  const from = parseVersion(since);
  return CHANGELOG.filter((r) => {
    const v = parseVersion(r.version);
    if (!v || compareVersions(v, to) > 0) return false;
    return from ? compareVersions(v, from) > 0 : compareVersions(v, to) === 0;
  }).slice(0, 4);
}
