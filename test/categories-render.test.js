import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const asset = (name) => readFileSync(new URL(`../src/web/assets/${name}`, import.meta.url), 'utf8');

class FakeNode {
  constructor() {
    this.innerHTML = '';
    this.textContent = '';
    this.dataset = {};
    this.children = [];
    this.parentNode = { clientHeight: 500 };
    this.clientHeight = 500;
    this.style = { setProperty() {} };
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  querySelector() { return new FakeNode(); }
  querySelectorAll() { return []; }
  addEventListener() {}
  setAttribute() {}
  remove() {}
  focus() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, right: 100, width: 100, height: 100 }; }
}

function fixtureData(pickTotal = { value: 148000 }) {
  const repo = (name) => `owner/${name}`;
  const project = (name) => ({
    id: name, repo: repo(name), ownerId: null, cats: [], skills: [], savedSkills: [], use: [], scene: [],
    runs: {}, line: `简介 ${name}`, ghDesc: null, tag: null, type: null,
  });
  const picksRepo = repo('featured');
  const histRepo = repo('historic');
  const hotRepo = repo('trending');
  return {
    account: { name: 'test' }, guest: false, decisions: {}, favorites: [], ais: [['codex', 'Codex']],
    windows: { d1: { label: '近 1 天' }, d7: { label: '近 7 天' }, d30: { label: '近 30 天' } },
    projects: { [picksRepo]: project('featured'), [histRepo]: project('historic'), [hotRepo]: project('trending') },
    views: {},
    picks: {
      canEdit: true, slots: 1,
      tags: [{ id: 'tag-1', name: '精选', color: '#123456', cards: [
        { slot: 1, repo: picksRepo, projectId: 1, total: pickTotal, up: 0, down: 0, mine: 0 },
      ] }],
    },
    hist: { entries: [{
      rank: { value: 1 }, skill: '示例 Skill', count: { value: 3 }, mirrors: { value: 0 }, source: 'owner/historic',
      repo: histRepo, installs: { value: 4620454 }, cat: null,
    }] },
    hot: { entries: [{
      rank: { value: 1 }, repo: hotRepo, heat: { value: 1234 }, posts: { value: 2 },
      sources: { hn: { value: 1234 } }, series: [1, 2, 3], change: { delta: { value: 3 }, ratio: { value: 0.25 } },
    }], sources: { hn: { name: 'Hacker News', status: 'ok' } }, backfilled: [], complete: true },
  };
}

async function renderCategories(pickTotal) {
  const nodes = new Map(['gc-data', 'mast', 'sec-pick', 'duo', 'swhost', 'swl', 'drawer'].map((id) => [id, new FakeNode()]));
  nodes.get('gc-data').textContent = JSON.stringify(fixtureData(pickTotal));
  const document = {
    body: new FakeNode(),
    getElementById: (id) => nodes.get(id) ?? new FakeNode(),
    createElement: () => new FakeNode(),
    addEventListener(type, callback) { (listeners[type] ??= []).push(callback); },
    dispatchEvent() {},
    querySelector: () => new FakeNode(),
    querySelectorAll: () => [],
    documentElement: new FakeNode(),
  };
  const listeners = {};
  const context = vm.createContext({
    document, window: null, innerWidth: 1440, addEventListener() {},
    setTimeout: (callback) => setTimeout(callback, 0), clearTimeout,
    fetch: async () => ({ ok: true, json: async () => ({ items: [{
      projectId: 2, fullName: 'owner/candidate', ownerId: null, total: { missing: '暂缺' }, inTags: 0,
      line: '候选项目',
    }] }) }),
    URLSearchParams, console, Object, Math, Number, String, Date, Set, Map, Promise,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    HTMLImageElement: class {}, CSS: { escape: String },
  });
  context.window = context;
  for (const name of ['value.js', 'bw.js', 'ho.js', 'categories.js']) {
    vm.runInContext(asset(name), context, { filename: `src/web/assets/${name}` });
  }
  const swap = { dataset: { swap: '' }, closest(selector) { return selector.includes('[data-swap]') ? this : null; } };
  for (const callback of listeners.click ?? []) callback({ target: swap });
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { mast: nodes.get('mast').innerHTML, pick: nodes.get('sec-pick').innerHTML, duo: nodes.get('duo').innerHTML, swap: nodes.get('swhost').innerHTML + nodes.get('swl').innerHTML };
}

test('发现页脚本实际渲染榜单、精选卡和换卡候选数字及缺失原因', async () => {
  const html = await renderCategories();
  assert.match(html.mast, /1 类/);
  assert.equal((html.duo.match(/<span class="n">1<\/span>/g) ?? []).length, 2);
  assert.match(html.duo, /等 3 个/);
  assert.match(html.duo, /4,620,454/);
  assert.match(html.duo, /1,234/);
  assert.match(html.duo, /↑ 25%/);
  assert.match(html.pick, /<span>总 Star<\/span><b>14\.8万<\/b>/);
  assert.match(html.swap, /<em>暂缺<\/em>/);
  assert.doesNotMatch(html.pick.match(/<span>总 Star<\/span><b>(.*?)<\/b>/)?.[1] ?? '', /—|undefined|NaN/);
  assert.doesNotMatch(html.swap.match(/<em>(.*?)<\/em>/)?.[1] ?? '', /—|undefined|NaN/);
  const missing = await renderCategories({ missing: '暂缺' });
  assert.match(missing.pick, /<span>总 Star<\/span><b>暂缺<\/b>/);
  assert.doesNotMatch(missing.pick.match(/<span>总 Star<\/span><b>(.*?)<\/b>/)?.[1] ?? '', /—|undefined|NaN/);
});
