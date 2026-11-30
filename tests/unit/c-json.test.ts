// The C JSON library must read and write exactly like JSON.parse / JSON.stringify, because the
// gateway's data files and API answers are compared byte for byte by people and tests.
// Needs native\out\QQBot.exe (native\build-next.cmd). Run: node --test tests/unit/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXE = path.join(ROOT, 'native', 'out', 'QQBot.exe');
const skip = !fs.existsSync(EXE) && 'native\\out\\QQBot.exe is not built';

const run = (args: string[], input: string) => {
  const r = spawnSync(EXE, ['dev', ...args], { input, encoding: 'utf8' });
  return { code: r.status, out: r.stdout };
};

const docs: unknown[] = [
  null, true, false, 0, -0, 1, -1, 1.5, 0.1, 0.1 + 0.2, 1e21, 1e-7, 123456789012345680000, 1764500000000, -2.5e-8, 5e-324, 1.7976931348623157e308,
  '', 'plain', 'quote " backslash \\ slash /', 'ctrl \b\f\n\r\t \u0001 \u001f', '中文 😀 emoji', '  ',
  [], {}, [[], {}], { a: [] }, { nested: { deep: [1, 'two', { three: 3 }] } },
  { 'key with "quotes"': 'v', 中文键: '值', '': 'empty key' },
  { inbox: { 'm-1': { receivedAt: 1764500000123, content: '你好\n世界', attachments: [], quoted: null } } },
];

test('stringify(parse(x)) matches JSON.stringify, compact and pretty', { skip }, () => {
  for (const doc of docs) {
    const text = JSON.stringify(doc);
    for (const indent of [0, 2]) {
      const expected = indent ? JSON.stringify(JSON.parse(text), null, indent) : JSON.stringify(JSON.parse(text));
      const { code, out } = run(['json', String(indent)], text);
      assert.equal(code, 0, `parse failed for ${text}`);
      assert.equal(out, expected, `indent ${indent}: ${text}`);
    }
  }
});

test('escapes and surrogate pairs written by other programs are decoded', { skip }, () => {
  const text = '{"a":"\\u4e2d\\u6587","b":"\\ud83d\\ude00","c":"\\/"}';
  assert.equal(run(['json', '0'], text).out, JSON.stringify(JSON.parse(text)));
});

test('a UTF-8 BOM is accepted, malformed input is refused', { skip }, () => {
  assert.equal(run(['json', '0'], '﻿{"a":1}').out, '{"a":1}');
  for (const bad of ['{', '[1,]', '{"a":1,}', 'nul', '"open', '{"a" 1}', '1 2']) {
    assert.equal(run(['json', '0'], bad).code, 1, bad);
  }
});

test('numbers print like String(n)', { skip }, () => {
  const nums = [0, 1, -1, 0.5, 0.1, 0.3, 1 / 3, 2 / 3, 100, 1e20, 1e21, 1.5e21, 1e-6, 1e-7, 1.234e-7, 123.456, 9007199254740991, 9007199254740993, 1764500000000.25, 5e-324];
  const out = run(['jsnum'], nums.map((n) => n.toString()).join('\n')).out.trim().split('\n');
  assert.deepEqual(out, nums.map((n) => String(n)));
});
