import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { EXE, Harness, MCP_TOKEN, OWNER, textOf } from './harness.ts';

const run = promisify(execFile);
const digest = (data: Buffer, algorithm = 'md5') => crypto.createHash(algorithm).update(data).digest('hex');
const chat_key = 'c2c:' + OWNER;

test('shared library imports CLI files, inbox attachments and text and sends them through a registered client', async t => {
  const h = new Harness();
  t.after(() => h.stop());
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=', 'base64');
  const video = crypto.randomBytes(11 * 1024 * 1024);
  video.write('ftypisom', 4);
  const block = 4 * 1024 * 1024;
  h.apiResponse = call => {
    if (call.url === '/attachment') return png;
    if (call.url.endsWith('/upload_prepare')) return {upload_id:'upload-1', block_size:block, parts:[0,1,2].map(index => ({
      index, presigned_url:h.env.QQ_API_BASE + '/part/' + index,
    }))};
    if (call.url.endsWith('/files')) return {file_info:'qq-media', file_uuid:'file-1'};
  };
  await h.start();
  await h.ready();
  const msg_id = 'original';
  h.c2c(msg_id, '/ping', {attachments:[{url:h.env.QQ_API_BASE + '/attachment', filename:'原图.png', content_type:'image/png'}]});
  await h.waitFor(() => h.ownerReplies(msg_id)[0]);
  async function cli(action: string, args?: object) {
    const file = h.file(crypto.randomUUID() + '.json');
    if (args) fs.writeFileSync(file, JSON.stringify(args));
    const result = await run(EXE, ['media',action,...(args ? [file] : [])], {env:h.env, windowsHide:true});
    return JSON.parse(result.stdout);
  }
  let sid = '';
  async function rpc(method: string, params: object) {
    const res = await fetch('http://127.0.0.1:' + h.mcpPort + '/mcp?client=library-test', {
      method:'POST', headers:{authorization:'Bearer ' + MCP_TOKEN, 'content-type':'application/json', ...(sid ? {'mcp-session-id':sid} : {})},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
    });
    assert.equal(res.status, 200);
    sid = res.headers.get('mcp-session-id') || sid;
    return (await res.json() as any).result;
  }
  async function library(args: object) {
    const reply = await rpc('tools/call', {name:'qq_bot_library',arguments:args});
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  }
  await rpc('initialize', {clientInfo:{name:'library-test',version:'1'}, protocolVersion:'2025-06-18'});
  const tool = (await rpc('tools/list', {})).tools.find((tool: any) => tool.name === 'qq_bot_library');
  assert.deepEqual(new Set(tool.inputSchema.properties.action.enum), new Set(['save', 'list', 'get', 'update', 'delete', 'send']));
  const image = await library({action:'save',kind:'image',chat_key,msg_id});
  assert.equal(image.name, '原图.png');
  await assert.rejects(cli('save', {kind:'image',chat_key:'c2c:someone-else',msg_id}));
  await assert.rejects(cli('save', {kind:'video',data_base64:png.toString('base64')}));
  const largeImage = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 - png.length)]);
  const inline = await library({action:'save',kind:'image',data_base64:largeImage.toString('base64')});
  assert.equal(inline.bytes, largeImage.length);
  const file = h.file('视频.mp4');
  fs.writeFileSync(file, video);
  const movie = await cli('save', {kind:'video',file_path:file});
  fs.unlinkSync(file);
  const favorite = await library({action:'save',kind:'text',text:'收藏的文字'});
  assert.deepEqual(new Set((await cli('list')).items.map((x: any) => x.id)), new Set([inline.id,image.id,movie.id,favorite.id]));
  for (const [i, item] of [image,movie,favorite].entries()) {
    const msg_id = 'send-' + i;
    h.c2c(msg_id, '/ping');
    await h.waitFor(() => h.ownerReplies(msg_id)[0]);
    const args = {id:item.id,chat_key,msg_id};
    if (i === 1) await cli('send', args);
    else await library({action:'send', ...args});
    const sent = h.ownerReplies(msg_id).at(-1)!;
    if (i < 2) assert.equal(sent.body.media.file_info, 'qq-media');
    else assert.equal(textOf(sent), '收藏的文字');
  }
  const uploads = h.calls.filter(c => c.url.endsWith('/files'));
  assert.deepEqual(uploads.map(c => c.body.file_type), [1,2]);
  assert.deepEqual(Buffer.from(uploads[0]!.body.file_data,'base64'), png);
  const prep = h.calls.find(c => c.url.endsWith('/upload_prepare'))!.body;
  assert.equal(prep.md5, digest(video));
  assert.equal(prep.sha1, digest(video,'sha1'));
  assert.equal(prep.md5_10m, digest(video.subarray(0,10002432)));
  const parts = h.calls.filter(c => c.method === 'PUT').map(c => c.body as Buffer);
  assert.deepEqual(parts.map(b => b.length), [block,block,video.length-2*block]);
  assert.ok(Buffer.concat(parts).equals(video));
  assert.deepEqual(h.calls.filter(c => c.url.endsWith('/upload_part_finish')).map(c => c.body.md5), parts.map(b => digest(b)));
  await h.restartGateway();
  assert.equal((await cli('list')).items.length,4);

  // Agent changes are visible to the CLI and the same API that the desktop uses.
  sid = '';
  await rpc('initialize', {clientInfo:{name:'library-test',version:'1'}, protocolVersion:'2025-06-18'});
  async function desktopLibrary(args: object, status = 200) {
    const response = await fetch('http://127.0.0.1:' + h.mcpPort + '/api/library', {
      method: 'POST',
      headers: {authorization: 'Bearer ' + MCP_TOKEN, 'content-type': 'application/json'},
      body: JSON.stringify(args),
    });
    assert.equal(response.status, status);
    return response.json();
  }
  assert.equal((await library({action:'get',id:favorite.id})).text, '收藏的文字');
  const edited = await library({action:'update',id:favorite.id,name:'Agent 欢迎词',text:'更新的文字',if_revision:favorite.revision});
  assert.equal(edited.id, favorite.id);
  assert.equal((await cli('get', {id:favorite.id})).text, '更新的文字');
  assert.deepEqual((await desktopLibrary({action:'list',kind:'text',query:'agent 欢迎'})).items.map((item: any) => item.id), [favorite.id]);
  await desktopLibrary({action:'delete',id:favorite.id,if_revision:favorite.revision}, 409);
  const oldFile = (await cli('get', {id:image.id})).file_path;
  await desktopLibrary({action:'update',id:image.id,file_path:'missing.png',if_revision:image.revision}, 400);
  assert.ok(fs.readFileSync(oldFile).equals(png));
  await library({action:'update',id:image.id,data_base64:largeImage.toString('base64'),if_revision:image.revision});
  const replacement = await desktopLibrary({action:'get',id:image.id});
  assert.notEqual(replacement.file_path, oldFile);
  assert.ok(!fs.existsSync(oldFile));
  assert.ok(fs.readFileSync(replacement.file_path).equals(largeImage));
  await library({action:'delete',id:image.id,if_revision:replacement.revision});
  assert.ok(!fs.existsSync(replacement.file_path));
  await desktopLibrary({action:'get',id:image.id}, 404);
  assert.equal((await cli('list')).items.length, 3);

  // Pre-existing records have no revision and use the item ID as the media filename.
  const legacy = h.readJson('library/' + movie.id + '.json');
  delete legacy.revision;
  delete legacy.updated_at;
  fs.writeFileSync(h.file('library/' + movie.id + '.json'), JSON.stringify(legacy));
  const renamed = await library({action:'update',id:movie.id,name:'旧视频',if_revision:0});
  assert.equal(renamed.revision, 1);
  assert.equal((await cli('get', {id:movie.id})).file_path.endsWith(movie.id + '.mp4'), true);
});

test('idle retirement and forced gateway exit reap resident CLI and descendants', {timeout:60000}, async t => {
  const h = new Harness();
  t.after(() => h.stop());
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  fs.writeFileSync(h.file('console-settings.json'), JSON.stringify({idleMinutes:0.001,maxResident:2}));
  await h.start({QQBOT_TEST_CHILD:h.file('test-child.json')});
  await h.ready();
  h.c2c('to-agy', '/model agy-sonnet');
  await h.waitFor(() => h.ownerReplies('to-agy')[0]);
  for (const mode of ['idle','exit']) {
    h.c2c(mode,'hello');
    const pair: number[] = await h.waitFor(() => h.readJson('test-child.json'));
    assert.ok(pair.every(alive));
    await h.waitFor(() => h.ownerReplies(mode)[0]);
    if (mode === 'exit') h.stop();
    await h.waitFor(() => pair.every(pid => !alive(pid)), mode === 'idle' ? 41000 : 5000, mode + ' process cleanup');
    fs.unlinkSync(h.file('test-child.json'));
  }
});

