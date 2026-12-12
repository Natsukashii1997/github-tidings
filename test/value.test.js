import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const valueSource = readFileSync(new URL('../src/web/assets/value.js', import.meta.url), 'utf8');
function loadValue() {
  const context = vm.createContext({ Object, Number, String, TypeError });
  vm.runInContext(valueSource, context, { filename: 'src/web/assets/value.js' });
  return context.TidingsValue;
}

test('present、missing 和 render 保留值、缺失原因及调用处格式', () => {
  const value = loadValue();
  assert.deepEqual({ ...value.present(0) }, { value: 0 });
  assert.deepEqual({ ...value.missing('暂缺') }, { missing: '暂缺' });
  assert.equal(value.render(value.present(7), (n) => String(n).padStart(2, '0')), '07');
  assert.equal(value.render(value.present(12000), (n) => `★ ${(n / 10000).toFixed(1)}万`), '★ 1.2万');
  const decoded = JSON.parse(JSON.stringify(value.present(5)));
  assert.equal(value.render(decoded, String), '5');
  assert.equal(value.render(value.missing('缺少官方星数历史'), String), '缺少官方星数历史');
  assert.equal(value.isMissing(value.missing('原因')), true);
  assert.equal(value.isMissing(value.present(0)), false);
  assert.throws(() => value.present(undefined), /有限数字/);
  assert.throws(() => value.present(null), /有限数字/);
  assert.throws(() => value.missing('  '), /非空原因/);
});

test('render 拒绝裸值、空值、空对象、空原因和混合对象', () => {
  const { render, missing } = loadValue();
  for (const invalid of [0, undefined, null, {}, { missing: '' }, { missing: ' ' }, { value: 0, missing: '原因' }, { value: undefined }]) {
    assert.throws(() => render(invalid, String), TypeError, `应拒绝 ${String(invalid)}`);
  }
  assert.throws(() => render({ value: 1 }), /格式化函数/);
  assert.equal(render(missing('上游未提供')), '上游未提供');
});

test('项目详情栏实际渲染拒绝名次裸 0 或 undefined，缺失原因照实输出', () => {
  const value = loadValue();
  const context = vm.createContext({
    document: {
      getElementById: () => ({ textContent: JSON.stringify({ projects: {}, windows: { d1: { label: '近 1 天' }, d7: { label: '近 7 天' }, d30: { label: '近 30 天' } } }) }),
      addEventListener() {},
      querySelectorAll: () => [],
    },
    TidingsValue: value,
    HO: { block: () => '', keyOf: () => '', foot: () => '' },
    window: {},
    setTimeout,
    clearTimeout,
    console,
    URLSearchParams,
    Object,
    Math,
    Number,
    String,
    Date,
    Set,
    Map,
    Promise,
    CustomEvent: class {},
  });
  context.window = context;
  vm.runInContext(readFileSync(new URL('../src/web/assets/bw.js', import.meta.url), 'utf8'), context, { filename: 'assets/bw.js' });
  const { drawer, D, rankText, plainRankText, starText, totalText, fillMissingTotal } = context.BW;
  assert.equal(D.projects && Object.keys(D.projects).length, 0);
  assert.equal(rankText(value.present(4)), '04');
  assert.equal(plainRankText(value.present(4)), '4');
  assert.equal(starText(value.present(148000)), '★ 14.8万');
  assert.equal(totalText(value.present(148000)), '14.8万');
  assert.equal(totalText(value.missing('暂缺')), '暂缺');
  assert.equal(starText(value.missing('暂缺')), '暂缺');
  const missingTotal = { total: value.missing('暂缺') };
  fillMissingTotal(missingTotal, null);
  assert.equal(totalText(missingTotal.total), '暂缺');
  fillMissingTotal(missingTotal, value.present(148000));
  assert.equal(totalText(missingTotal.total), '14.8万');
  const item = {
    repo: 'acme/project', name: 'project', avatar: '', skills: [], maint: { release: { state: 'unknown' } },
    gains: {}, total: value.present(12), series: value.missing('没有官方星数历史'), use: [], scene: [], cats: [],
  };
  const html = (rank) => drawer(item, { cur: { rank, w: 'd1', tie: false, mv: { c: '', t: '' } }, w: 'd1' });
  assert.match(html(value.present(1)), /No\.01/);
  assert.match(html(value.missing('没有可用名次')), /No\.没有可用名次/);
  assert.match(html(value.present(1)), /<b>12<\/b><span>总 Star<\/span>/);
  assert.throws(() => html(0), /只接受/);
  assert.throws(() => html(undefined), /只接受/);
});
