import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GROUP, Harness, MCP_TOKEN, OWNER } from './harness.ts';

test('gateway /api/menu supports C2C custom menu, C2C & group panels, and enforces QQ official limits', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());

  let remoteMenu: any = { items: [] };
  let menuVersion = 1;
  let nextPanelId = 1;
  const remotePanels = new Map<string, any>();

  h.apiResponse = (call) => {
    if (call.method === 'GET' && call.url === '/v2/menu') {
      return { version: menuVersion, menu: remoteMenu };
    }
    if (call.method === 'PUT' && call.url === '/v2/menu') {
      remoteMenu = call.body.menu;
      menuVersion++;
      return { version: menuVersion };
    }
    if (call.method === 'GET' && call.url.startsWith('/v2/panels')) {
      const scope = new URL('http://x' + call.url).searchParams.get('scope');
      const records = [...remotePanels.values()].filter((p) => p.scope === scope);
      return { records, is_end: true };
    }
    if (call.method === 'POST' && call.url === '/v2/panels') {
      const id = `p_${nextPanelId++}`;
      remotePanels.set(id, {
        panel_id: id,
        scope: call.body.scope,
        target_type: call.body.target_type,
        panel: call.body.panel,
        version: 1,
      });
      return { panel_id: id };
    }
    const targetMatch = call.url.match(/^\/v2\/panels\/([^/]+)\/target$/);
    if (call.method === 'PUT' && targetMatch) {
      return { ok: true };
    }
    const panelMatch = call.url.match(/^\/v2\/panels\/([^/]+)$/);
    if (panelMatch) {
      const id = decodeURIComponent(panelMatch[1]!);
      if (call.method === 'PUT') {
        const rec = remotePanels.get(id);
        if (rec) {
          rec.panel = call.body.panel;
          rec.version = (rec.version || 1) + 1;
        }
        return { version: rec?.version ?? 2 };
      }
      if (call.method === 'DELETE') {
        remotePanels.delete(id);
        return {};
      }
    }
    return undefined;
  };

  await h.start();
  await h.ready();

  const callMenu = async (method: 'GET' | 'POST', body?: object, expectedStatus = 200) => {
    const res = await fetch(`http://127.0.0.1:${h.mcpPort}/api/menu`, {
      method,
      headers: {
        authorization: `Bearer ${MCP_TOKEN}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as any;
    assert.equal(res.status, expectedStatus, `unexpected status ${res.status}: ${JSON.stringify(json)}`);
    return json;
  };

  // 1. Initial GET returns official limits + dynamic defaults (including DeepSeek) + remote state.
  const init = await callMenu('GET');
  assert.equal(init.configured, true);
  assert.deepEqual(init.limits, {
    menu: { maxItems: 10, nameMaxUnits: 10, maxSubItems: 5, subNameMaxUnits: 14 },
    panel: { maxTotalPanels: 20, maxItems: 20, nameMaxUnits: 14, descMaxUnits: 30, remarkMaxChars: 255, maxTargets: 20 },
  });
  assert.ok(init.defaults.menu.items.some((x: any) => x.name === 'DeepSeek'));
  assert.deepEqual(init.remote.menu.items, []);

  // 2. Save valid C2C custom menu with menu / send_message / link / switch.
  const savedMenu = await callMenu('POST', {
    action: 'save_menu',
    menu: {
      items: [
        {
          type: 'menu',
          name: '模型切换',
          sub_menu_items: [
            { type: 'send_message', name: '4 Neon', send_message: '/model neon' },
            { type: 'link', name: '官方帮助文档', link: 'https://bot.q.qq.com/wiki/' },
          ],
        },
        { type: 'send_message', name: '状态', send_message: '/status' },
        { type: 'switch', name: '联网', switch_id: 'web_search', default: true },
        { type: 'link', name: '主页', link: 'https://example.com' },
      ],
    },
  });
  assert.equal(savedMenu.ok, true);
  assert.equal(savedMenu.menuVersion, 2);
  assert.equal(remoteMenu.items.length, 4);
  assert.equal(remoteMenu.items[2].switch_id, 'web_search');
  assert.equal(remoteMenu.items[2].default, true);

  // 3. Enforce official C2C custom menu limits.
  // > 10 top-level items
  await callMenu(
    'POST',
    {
      action: 'save_menu',
      menu: {
        items: Array.from({ length: 11 }, (_, i) => ({ type: 'send_message', name: `m${i}`, send_message: '/status' })),
      },
    },
    400,
  );
  // Top-level name > 10 units (6 Chinese chars = 12 units)
  await callMenu(
    'POST',
    { action: 'save_menu', menu: { items: [{ type: 'send_message', name: '六个汉字名称', send_message: '/status' }] } },
    400,
  );
  // > 5 sub-menu items
  await callMenu(
    'POST',
    {
      action: 'save_menu',
      menu: {
        items: [
          {
            type: 'menu',
            name: '推理等级',
            sub_menu_items: Array.from({ length: 6 }, (_, i) => ({
              type: 'send_message',
              name: `t${i}`,
              send_message: `/effort t${i}`,
            })),
          },
        ],
      },
    },
    400,
  );
  // Sub-menu name > 14 units (8 Chinese chars = 16 units)
  await callMenu(
    'POST',
    {
      action: 'save_menu',
      menu: {
        items: [
          {
            type: 'menu',
            name: '菜单',
            sub_menu_items: [{ type: 'send_message', name: '八个汉字超过限制', send_message: '/status' }],
          },
        ],
      },
    },
    400,
  );
  // Nested submenu disallowed
  await callMenu(
    'POST',
    {
      action: 'save_menu',
      menu: {
        items: [{ type: 'menu', name: '嵌套', sub_menu_items: [{ type: 'menu', name: '子组', sub_menu_items: [] }] }],
      },
    },
    400,
  );
  // Link must be https://
  await callMenu(
    'POST',
    { action: 'save_menu', menu: { items: [{ type: 'link', name: '链接', link: 'http://example.com' }] } },
    400,
  );

  // 4. Create C2C panel + Group panel (with only_admin & specific target_type), update, targets, delete.
  const c2cRes = await callMenu('POST', {
    action: 'save_panel',
    scope: 'c2c',
    target_type: 'all',
    remark: '好友常用指令',
    items: [
      { type: 'command', name: '/帮助', desc: '查看使用说明', only_admin: true },
      { type: 'link', name: '文档', desc: '打开帮助页面', link: 'https://example.com/doc' },
    ],
  });
  assert.equal(c2cRes.ok, true);
  assert.ok(c2cRes.panel_id);
  // C2C must not send only_admin
  assert.equal(remotePanels.get(c2cRes.panel_id).panel.items[0].only_admin, undefined);

  const grpRes = await callMenu('POST', {
    action: 'save_panel',
    scope: 'group',
    target_type: 'specific',
    group_openids: [GROUP],
    remark: '群管指令',
    items: [
      { type: 'command', name: '/总结', desc: '总结最近群聊要点', only_admin: false },
      { type: 'command', name: '/提醒', desc: '设置群定时提醒', only_admin: true },
    ],
  });
  assert.equal(grpRes.ok, true);
  assert.equal(remotePanels.get(grpRes.panel_id).panel.items[1].only_admin, true);

  // Update existing group panel via PUT
  const grpUpdated = await callMenu('POST', {
    action: 'save_panel',
    scope: 'group',
    panel_id: grpRes.panel_id,
    remark: '群管指令 v2',
    items: [{ type: 'command', name: '/帮助', desc: '查看群内可用指令', only_admin: false }],
  });
  assert.equal(grpUpdated.ok, true);
  assert.equal(grpUpdated.version, 2);

  // Update targets via PUT /v2/panels/{id}/target
  const tgtRes = await callMenu('POST', {
    action: 'panel_targets',
    panel_id: grpRes.panel_id,
    scope: 'group',
    op: 'add',
    openids: [GROUP],
  });
  assert.equal(tgtRes.ok, true);

  // 5. Enforce official panel limits.
  // > 20 items in one panel
  await callMenu(
    'POST',
    {
      action: 'save_panel',
      scope: 'c2c',
      items: Array.from({ length: 21 }, (_, i) => ({ type: 'command', name: `/c${i}`, desc: 'ok' })),
    },
    400,
  );
  // Name > 14 units
  await callMenu(
    'POST',
    { action: 'save_panel', scope: 'c2c', items: [{ type: 'command', name: '八个汉字超过限制', desc: 'ok' }] },
    400,
  );
  // Desc > 30 units (16 Chinese chars = 32 units)
  await callMenu(
    'POST',
    {
      action: 'save_panel',
      scope: 'group',
      items: [{ type: 'command', name: '/帮助', desc: '一二三四五六七八九十十一十二十三十四' }],
    },
    400,
  );
  // Remark > 255 chars
  await callMenu(
    'POST',
    {
      action: 'save_panel',
      scope: 'c2c',
      remark: '备'.repeat(256),
      items: [{ type: 'command', name: '/帮助', desc: 'ok' }],
    },
    400,
  );
  // > 20 targets
  await callMenu(
    'POST',
    {
      action: 'save_panel',
      scope: 'c2c',
      target_type: 'specific',
      user_openids: Array.from({ length: 21 }, (_, i) => `${OWNER}_${i}`),
      items: [{ type: 'command', name: '/帮助', desc: 'ok' }],
    },
    400,
  );

  // Fill up to 20 total panels, then verify the 21st is rejected (400).
  while (remotePanels.size < 20) {
    const id = `p_fill_${remotePanels.size}`;
    remotePanels.set(id, { panel_id: id, scope: 'c2c', target_type: 'all', panel: { items: [] } });
  }
  await callMenu(
    'POST',
    { action: 'save_panel', scope: 'group', items: [{ type: 'command', name: '/帮助', desc: '超限测试' }] },
    400,
  );

  // Delete one panel succeeds and frees quota.
  const delRes = await callMenu('POST', { action: 'delete_panel', panel_id: c2cRes.panel_id });
  assert.equal(delRes.ok, true);
  assert.equal(remotePanels.has(c2cRes.panel_id), false);
});

test('the gateway adopts existing QQ panels into its local library once', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());

  const remotePanels = new Map<string, any>([
    [
      'p_existing',
      {
        panel_id: 'p_existing',
        scope: 'c2c',
        target_type: 'all',
        panel: { remark: '已存在的好友面板', items: [{ type: 'command', name: '/帮助', desc: '查看帮助' }] },
        version: 4,
      },
    ],
  ]);
  h.apiResponse = (call) => {
    if (call.method === 'GET' && call.url === '/v2/menu') return { version: 2, menu: { items: [] } };
    if (call.method === 'GET' && call.url.startsWith('/v2/panels')) {
      const scope = new URL('http://x' + call.url).searchParams.get('scope');
      return { records: [...remotePanels.values()].filter((p) => p.scope === scope), is_end: true };
    }
    return undefined;
  };

  await h.start();
  await h.ready();

  const state = async () => {
    const res = await fetch(`http://127.0.0.1:${h.mcpPort}/api/menu`, {
      method: 'POST',
      headers: { authorization: `Bearer ${MCP_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'get' }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as any;
  };

  const first = await state();
  assert.equal(first.local.c2cPanels.length, 1);
  assert.equal(first.local.c2cPanels[0].remote_panel_id, 'p_existing');
  assert.equal(first.local.c2cPanels[0].remote_version, 4);
  assert.equal(first.local.c2cPanels[0].panel.remark, '已存在的好友面板');

  // Reading again neither duplicates nor re-links anything.
  const second = await state();
  assert.equal(second.local.c2cPanels.length, 1);
  assert.equal(second.local.c2cPanels[0].local_id, first.local.c2cPanels[0].local_id);
});

test('gateway local panel library keeps several panels per scene and pushes one at a time', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());

  let nextPanelId = 1;
  const remotePanels = new Map<string, any>();
  h.apiResponse = (call) => {
    if (call.method === 'GET' && call.url === '/v2/menu') return { version: 1, menu: { items: [] } };
    if (call.method === 'GET' && call.url.startsWith('/v2/panels')) {
      const scope = new URL('http://x' + call.url).searchParams.get('scope');
      return { records: [...remotePanels.values()].filter((p) => p.scope === scope), is_end: true };
    }
    if (call.method === 'POST' && call.url === '/v2/panels') {
      // QQ keeps one all-scope panel per scene: a new one replaces the previous.
      if (call.body.target_type !== 'specific') {
        for (const [id, rec] of remotePanels) if (rec.scope === call.body.scope && rec.target_type === 'all') remotePanels.delete(id);
      }
      const id = `p_${nextPanelId++}`;
      remotePanels.set(id, {
        panel_id: id,
        scope: call.body.scope,
        target_type: call.body.target_type,
        panel: call.body.panel,
        version: 1,
      });
      return { panel_id: id };
    }
    const panelMatch = call.url.match(/^\/v2\/panels\/([^/]+)$/);
    if (panelMatch) {
      const id = decodeURIComponent(panelMatch[1]!);
      if (call.method === 'PUT') {
        const rec = remotePanels.get(id);
        if (rec) {
          rec.panel = call.body.panel;
          rec.version = (rec.version || 1) + 1;
        }
        return { version: rec?.version ?? 2 };
      }
      if (call.method === 'DELETE') {
        remotePanels.delete(id);
        return {};
      }
    }
    return undefined;
  };

  await h.start();
  await h.ready();

  const menu = async (body: object, expectedStatus = 200) => {
    const res = await fetch(`http://127.0.0.1:${h.mcpPort}/api/menu`, {
      method: 'POST',
      headers: { authorization: `Bearer ${MCP_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as any;
    assert.equal(res.status, expectedStatus, `unexpected status ${res.status}: ${JSON.stringify(json)}`);
    return json;
  };
  const state = () => menu({ action: 'get' });

  // Two panels in the same scene are both accepted and stay independent.
  const a = await menu({
    action: 'save_local_panel',
    scope: 'c2c',
    remark: '面板 A',
    items: [{ type: 'command', name: '/a', desc: 'A' }],
  });
  const b = await menu({
    action: 'save_local_panel',
    scope: 'c2c',
    remark: '面板 B',
    items: [{ type: 'command', name: '/b', desc: 'B' }],
  });
  assert.ok(a.local_id && b.local_id && a.local_id !== b.local_id);

  let now = await state();
  assert.equal(now.local.c2cPanels.length, 2);
  assert.equal(now.remote.totalPanels, 0);

  // Pushing A creates the scene's QQ panel; B stays local-only.
  const pushA = await menu({ action: 'push_panel', local_id: a.local_id });
  assert.equal(pushA.replaced, false);
  now = await state();
  let panels = now.local.c2cPanels;
  assert.equal(panels.find((p: any) => p.local_id === a.local_id).remote_panel_id, 'p_1');
  assert.equal(panels.find((p: any) => p.local_id === b.local_id).remote_panel_id, undefined);

  // Pushing B replaces the scene's global QQ panel; A keeps its local copy, without a QQ link.
  const pushB = await menu({ action: 'push_panel', local_id: b.local_id });
  assert.equal(pushB.replaced, true);
  now = await state();
  panels = now.local.c2cPanels;
  assert.equal(panels.find((p: any) => p.local_id === b.local_id).remote_panel_id, 'p_2');
  assert.equal(panels.find((p: any) => p.local_id === a.local_id).remote_panel_id, undefined);
  assert.deepEqual([...remotePanels.keys()], ['p_2']);

  // Deleting the synced panel removes the QQ one; the local A panel survives.
  await menu({ action: 'delete_local_panel', local_id: b.local_id });
  now = await state();
  assert.equal(now.local.c2cPanels.length, 1);
  assert.equal(now.local.c2cPanels[0].local_id, a.local_id);
  assert.equal(remotePanels.size, 0);
});

test('group chats resolve real group_name via QQ group info API and expose targetId/groupName in /api/chats', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());

  h.apiResponse = (call) => {
    if (call.method === 'GET' && call.url === `/v2/groups/${GROUP}/info`) {
      return {
        group_openid: GROUP,
        group_name: '测试研发群',
        group_member_num: 12,
      };
    }
    return undefined;
  };

  await h.start();
  await h.ready();

  // Trigger a group message so the group chat exists in state.json.
  h.pushEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'grp-name-msg-1',
    group_openid: GROUP,
    content: '/ping',
    author: { member_openid: OWNER, username: '群成员甲' },
    attachments: [],
  });

  await h.waitFor(() => h.state().chats?.[`group:${GROUP}`]?.groupName === '测试研发群', 8000, 'groupName persisted');

  const res = await fetch(`http://127.0.0.1:${h.mcpPort}/api/chats`, {
    headers: { authorization: `Bearer ${MCP_TOKEN}` },
  });
  assert.equal(res.status, 200);
  const chats = (await res.json()) as any[];
  const grp = chats.find((c) => c.chatKey === `group:${GROUP}`);
  assert.ok(grp);
  assert.equal(grp.targetId, GROUP);
  assert.equal(grp.groupName, '测试研发群');
  assert.equal(grp.groupMemberNum, 12);
  assert.equal(grp.label, '群 测试研发群');
});

test('gateway local custom menu library supports multiple presets, switching, pushing and deleting', async (t) => {
  const h = new Harness();
  t.after(() => h.stop());

  let remoteMenu: any = { items: [{ type: 'send_message', name: '状态', send_message: '/status' }] };
  let remoteVersion = 5;

  h.apiResponse = (call) => {
    if (call.method === 'GET' && call.url === '/v2/menu') {
      return { version: remoteVersion, menu: remoteMenu };
    }
    if (call.method === 'PUT' && call.url === '/v2/menu') {
      remoteMenu = call.body.menu;
      remoteVersion++;
      return { version: remoteVersion };
    }
    if (call.method === 'GET' && call.url.startsWith('/v2/panels')) {
      return { records: [], is_end: true };
    }
    return undefined;
  };

  await h.start();
  await h.ready();

  const callMenu = async (method: 'GET' | 'POST', body?: object, status = 200) => {
    const res = await fetch(`http://127.0.0.1:${h.mcpPort}/api/menu`, {
      method,
      headers: {
        authorization: `Bearer ${MCP_TOKEN}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(res.status, status);
    return (await res.json()) as any;
  };

  // First GET adopts existing QQ menu into local.menus[]
  const first = await callMenu('GET');
  assert.equal(first.local.menus.length, 1);
  assert.equal(first.local.menus[0].synced, true);
  assert.equal(first.local.menus[0].remote_version, 5);
  const adoptedId = first.local.menus[0].local_id;

  // Save a second local preset without overwriting QQ
  const presetB = await callMenu('POST', {
    action: 'save_local_menu',
    name: '极简方案',
    menu: { items: [{ type: 'send_message', name: '新对话', send_message: '/new' }] },
  });
  assert.equal(presetB.ok, true);
  assert.equal(presetB.synced, false);
  assert.equal(remoteMenu.items[0].name, '状态');

  // Push preset B -> replaces active QQ menu, marks B synced and keeps adopted preset locally
  const pushed = await callMenu('POST', { action: 'push_menu', local_id: presetB.local_id });
  assert.equal(pushed.ok, true);
  assert.equal(pushed.synced, true);
  assert.equal(pushed.replaced, true);
  assert.equal(pushed.remote_version, 6);
  assert.equal(remoteMenu.items[0].name, '新对话');

  const afterPush = await callMenu('GET');
  assert.equal(afterPush.local.menus.length, 2);
  assert.equal(afterPush.local.menus.find((m: any) => m.local_id === adoptedId).synced, false);
  assert.equal(afterPush.local.menus.find((m: any) => m.local_id === presetB.local_id).synced, true);

  // Deleting an unsynced preset leaves QQ untouched
  const delLocal = await callMenu('POST', { action: 'delete_local_menu', local_id: adoptedId });
  assert.equal(delLocal.ok, true);
  assert.equal(delLocal.clearedRemote, false);
  assert.equal(remoteMenu.items[0].name, '新对话');

  // Deleting the synced preset clears QQ remote menu
  const delSynced = await callMenu('POST', { action: 'delete_local_menu', local_id: presetB.local_id });
  assert.equal(delSynced.ok, true);
  assert.equal(delSynced.clearedRemote, true);
  assert.deepEqual(remoteMenu.items, []);
});
