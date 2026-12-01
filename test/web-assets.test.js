import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ASSETS } from '../src/web/server.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('ASSETS 表登记的所有文件都存在且非空', () => {
  for (const name of Object.keys(ASSETS)) {
    const content = read(`../src/web/assets/${name}`);
    assert.ok(content.length > 0, `${name} 内容为空`);
  }
});

test('使用 TidingsValue 的浏览器脚本在 frame 中排于 value.js 之后，login.js 不使用它', () => {
  const frame = read('../src/web/frame.js');
  const valueScript = frame.indexOf('<script src="/assets/value.js"></script>');
  const pageScripts = frame.indexOf('${js.map((f) => `<script src="/assets/${f}"></script>`).join(\'\\n\')}');
  assert.notEqual(valueScript, -1, 'frame 没有加载 value.js');
  assert.notEqual(pageScripts, -1, 'frame 没有输出页面脚本');
  assert.ok(valueScript < pageScripts, '页面脚本可能在 value.js 前执行');

  const consumers = Object.keys(ASSETS).filter((name) => name.endsWith('.js') && /\bTidingsValue\b/.test(read(`../src/web/assets/${name}`)));
  assert.ok(consumers.length > 0, '没有找到 TidingsValue 使用者');
  assert.ok(consumers.every((name) => name !== 'login.js'));
  assert.doesNotMatch(read('../src/web/assets/login.js'), /\bTidingsValue\b/);
});
