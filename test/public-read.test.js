// #127：看不用登录，改东西才要登录。发现、涨星、项目页、安装指令、交接文字不登录也能看，页面里不带任何账号的收藏、决策和投票；
// 我的收藏、设置两页跳登录页，所有写接口回 401、不写库。已登录的行为由其余测试覆盖。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { http, form, serve, dataOf } from './helpers/web.js';

// 近 1 天榜（首页测试用的快照），榜首 php/php-src 另有资料（一个 Skill）。
const ID = '1903522', REPO = 'php/php-src';
function dataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'gc-public-'));
  mkdirSync(join(dir, 'profiles'), { recursive: true });
  mkdirSync(join(dir, 'snapshots', 'd1'), { recursive: true });
  copyFileSync(new URL('./fixtures/snapshot-d1-2026-10-22.json', import.meta.url), join(dir, 'snapshots', 'd1', '2026-10-22.json'));
  writeFileSync(join(dir, 'profiles', `${ID}.json`), JSON.stringify({
    projectId: Number(ID), fullName: REPO, defaultBranch: 'master',
    material: { hash: 'h1', listing: ['README.md', 'skills/'], readme: { path: 'README.md', htmlUrl: `https://github.com/${REPO}/blob/master/README.md`, truncated: false }, docs: [], skills: [{ path: 'skills/pdf', name: 'pdf', description: 'Read PDFs.' }], fetchedAt: '2026-10-23T02:00:00Z' },
    generated: null,
  }));
  return dir;
}
const anon = (site, path) => http(site.url + path);
const anonPost = (site, path, fields) => http(site.url + path, form(fields));
const mine = async (site) => dataOf((await site.get('favorites')).body).items.map((f) => `${f.repo}#${f.skill?.path ?? ''}`);

test('没登录能看发现、涨星、项目页：页面里没有账号、收藏和决策，顶栏是「登录」并带回原页面', async () => {
  const site = await serve(dataDir());
  try {
    // 已登录的账号先收藏项目和 Skill，没登录的人不能看到。
    for (const skill of ['', 'skills/pdf']) assert.equal((await http(site.url + 'api/favorites', form({ project_id: ID, skill, action: 'add' }, { cookie: site.cookie }))).status, 200);
    const pages = [['', '/'], ['stars', '/stars'], ['stars?w=d1', '/stars?w=d1'], [`p/${REPO}`, `/p/${REPO}`]];
    for (const [path, back] of pages) {
      const r = await anon(site, path);
      assert.equal(r.status, 200, path);
      const data = dataOf(r.body);
      assert.equal(data.account, null, path);
      assert.deepEqual(data.decisions, {}, path);
      if (path !== '') assert.ok(data.projects[REPO], `${path} 上有这个项目`);
      for (const p of Object.values(data.projects ?? {})) assert.deepEqual([p.saved, p.savedSkills], [false, []], `${path} ${p.repo}`);
      assert.ok(r.body.includes(`<a class="out" href="/login?next=${encodeURIComponent(back)}">登录</a>`), path);
      assert.doesNotMatch(r.body, /action="\/logout"|class="me"/, path);
    }
    // 对照：登录了照旧看到自己的收藏，顶栏是账号首字和「退出」。
    const logged = await site.get(`p/${REPO}`);
    assert.deepEqual([dataOf(logged.body).projects[REPO].saved, dataOf(logged.body).projects[REPO].savedSkills], [true, ['skills/pdf']]);
    assert.match(logged.body, /<span class="me" title="tester">t<\/span><form method="post" action="\/logout">/);
    // 页面要的样式和脚本、安装指令、交接文字不登录也能取。
    for (const f of ['shell.css', 'bw.css', 'sharks.js', 'shell.js', 'bw.js', 'ho.js', 'home.js', 'project.js', 'categories.js']) assert.equal((await anon(site, `assets/${f}`)).status, 200, f);
    const install = await anon(site, `api/install?project=${ID}&ai=codex`);
    assert.equal(install.status, 200);
    assert.equal(install.body, (await site.get(`api/install?project=${ID}&ai=codex`)).body);
    const handoff = await anonPost(site, 'api/handoff', { kind: '研究', ai: 'codex', project: ID, need: '读 PDF' });
    assert.equal(handoff.status, 200);
    assert.match(handoff.body, /php\/php-src/);
  } finally {
    site.close();
  }
});

test('没登录：我的收藏、设置跳登录页；收藏、投票、换卡、改设置的接口回 401，库里不多一条', async () => {
  const site = await serve(dataDir());
  try {
    for (const path of ['favorites', 'settings', 'settings?tab=ai']) {
      const r = await anon(site, path);
      assert.deepEqual([r.status, r.headers.location], [303, `/login?next=${encodeURIComponent('/' + path)}`], path);
      assert.doesNotMatch(r.body, /gc-data/, path);
    }
    const writes = [
      ['api/favorites', { project_id: ID, skill: '', action: 'add' }],
      ['api/favorites', { project_id: ID, skill: '', action: 'handoff', type: '研究' }],
      ['api/picks/vote', { tag: '1', project: ID, value: '1' }],
      ['api/picks/restore', { tag: '1' }],
      ['api/picks/tags', { action: 'add', name: '新标签', color: '#000000' }],
      ['api/settings', { key: 'x', value: 'y' }],
    ];
    for (const [path, fields] of writes) {
      const r = await anonPost(site, path, fields);
      assert.deepEqual([r.status, JSON.parse(r.body)], [401, { error: '未登录' }], path);
    }
    // 收藏表单（非接口）照旧跳登录页。
    const formPost = await anonPost(site, 'favorites', { project_id: ID, skill: '', action: 'add', next: `/p/${REPO}` });
    assert.deepEqual([formPost.status, formPost.headers.location], [303, `/login?next=${encodeURIComponent('/favorites')}`]);
    assert.deepEqual(await mine(site), []);
    // 精选榜上没人投过票。
    const cards = dataOf((await site.get('')).body).picks.tags.flatMap((t) => t.cards);
    assert.ok(cards.every((c) => c.up === 0 && c.down === 0));
  } finally {
    site.close();
  }
});
