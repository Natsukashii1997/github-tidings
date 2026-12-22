// 接缝 1：出榜管线。上游全部来自录制数据，不访问网络。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rankDay, readLatestSnapshot, readStatus } from '../src/ranking/index.js';
import { readCandidates } from '../src/ranking/files.js';
import { completenessFloor } from '../src/ranking/check.js';
import { recordedUpstream } from './helpers/recorded-upstream.js';

const day = '2026-10-22';
const now = () => new Date('2026-10-23T08:40:00Z');
const fresh = () => mkdtempSync(join(tmpdir(), 'gc-rank-'));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const noSleep = async () => {};
const fixture = (path) => JSON.parse(readFileSync(new URL(`./fixtures/upstream/${path}`, import.meta.url)));
// 这次请求过的 GH Archive 小时文件（如 2026-10-22-7），和发给 ClickHouse 的请求。
const archiveFiles = (upstream) => upstream.calls.flatMap((c) => c.url.match(/^https:\/\/data\.gharchive\.org\/(.+)\.json\.gz$/)?.[1] ?? []);
const clickhouseCalls = (upstream) => upstream.calls.filter((c) => c.url.startsWith('https://play.clickhouse.com/'));

// 只跑近 1 天；返回这个窗口的结果。
async function d1({ upstream = recordedUpstream(), dataDir = fresh(), ...opts } = {}) {
  const r = await rankDay({ day, dataDir, fetch: upstream.fetch, token: 't', now, windows: ['d1'], lists: [], sleep: noSleep, ...opts });
  return r.windows.d1;
}

// 预先放好某天的全站 Star 事件合计（代替下载），用来设定每个项目的事件记录次数。
function seedEvents(dataDir, d, rows) {
  mkdirSync(join(dataDir, 'events'), { recursive: true });
  writeFileSync(join(dataDir, 'events', `${d}.json`), JSON.stringify({ day: d, source: 'gharchive', fallbackHours: [], rows }));
}

// 录制素材里每个有官方历史的项目，事件记录次数设成统计日当天新增的一半（记录比例 50%）。
function halfRecorded() {
  return ['1903522', '1140828898', '1266797999', '1273427276', '1200597263', '1241364151', '1428842369', '1423101235', '1246285721', '1420922340',
    '1429685674', '1422525548', '1143604550', '937253475', '214587193', '160919119', '1092047360', '518122174', '1284084888', '1145981909',
    '1306722822', '1178268818', '1330431542', '42976210'].map((id) => {
    const gain = fixture(`history/${id}.json`).find((w) => w.week === 1792281600).days[4];
    return { id: Number(id), name: fixture(`repos/${id}.json`).full_name, events: Math.floor(gain / 2) };
  });
}

test('近 1 天榜单取前 20，末位并列一起上榜，同分同名次', async () => {
  const { snapshot } = await d1();
  const rows = snapshot.entries.map((e) => [e.rank, e.fullName, e.gain]);
  assert.equal(rows.length, 21);
  assert.deepEqual(rows.slice(0, 7), [
    [1, 'php/php-src', 5200],
    [2, 'anthropics/knowledge-work-plugins', 3100],
    [3, 'DietrichGebert/ponytail', 2400],
    [4, 'cloudflare/security-audit-skill', 1800],
    [5, 'Graphify-Labs/graphify', 1500],
    [5, 'nicholasx417/WinNative-Components', 1500],
    [7, 'GabrielTaiga/Taiga-Launcher-for-Steam', 1200],
  ]);
  assert.deepEqual(rows.slice(19).map(([r, , g]) => [r, g]), [[20, 120], [20, 120]]);
  assert.equal(snapshot.entries[0].total, 193409);
  assert.equal(snapshot.statDay, day);
  assert.equal(snapshot.window, 'd1');
});

test('每个上榜数字都能追溯到保存的官方原始响应', async () => {
  const dataDir = fresh();
  const { snapshot } = await d1({ dataDir });
  // 2026-10-22 是周四：所在周从 2026-10-18 周日 00:00 UTC（1792281600）起，第 4 格。
  assert.deepEqual(snapshot.bucket, { week: 1792281600, dayIndex: 4 });
  for (const e of snapshot.entries) {
    const history = readFileSync(join(dataDir, e.evidence.history.path));
    assert.equal(sha256(history), e.evidence.history.sha256);
    assert.match(e.evidence.history.url, /^https:\/\/api\.github\.com\/.+\/stargazers\/history\?per_page=6$/);
    assert.equal(JSON.parse(history).find((w) => w.week === 1792281600).days[4], e.gain);
    const project = readFileSync(join(dataDir, e.evidence.project.path));
    assert.equal(sha256(project), e.evidence.project.sha256);
    assert.equal(JSON.parse(project).stargazers_count, e.total);
  }
});

test('同一统计日重跑不覆盖已发布的快照，也不再请求上游', async () => {
  const dataDir = fresh();
  const first = await rankDay({ day, dataDir, fetch: recordedUpstream().fetch, token: 't', now, sleep: noSleep, windows: ['d1', 'd7'], lists: [] });
  assert.equal(first.windows.d1.status, 'published');
  const before = readFileSync(join(dataDir, first.windows.d1.path));
  const again = recordedUpstream();
  const second = await rankDay({ day, dataDir, fetch: again.fetch, token: 't', now: () => new Date('2026-10-23T09:10:00Z'), sleep: noSleep, windows: ['d1'], lists: [] });
  assert.equal(second.windows.d1.status, 'exists');
  assert.equal(second.windows.d1.path, first.windows.d1.path);
  assert.deepEqual(readFileSync(join(dataDir, first.windows.d1.path)), before);
  assert.equal(again.calls.length, 0);
});

test('候选来自全站事件和官方热门日榜；事件计数只用来找候选和自检，每个项目的记录次数不进快照', async () => {
  const upstream = recordedUpstream();
  const { snapshot } = await d1({ upstream });
  // 事件数据里 15 个项目（含 php/php-src 用旧名出现的一次），热门日榜 9 个，按项目 id 去重后 23 个。
  assert.deepEqual(snapshot.candidates, { total: 23, verified: 23, archive: 15, trending: 9, fallbackHours: [], backfilledDays: [], unavailable: [], failed: [] });
  assert.deepEqual(snapshot.requests, { history: 23, project: 21, graphql: 1 });
  // 统计日 10-22 是太平洋夏令时：读 UTC 10-22 07:00 至 10-23 07:00 这 24 个小时文件。
  const archive = upstream.calls.filter((c) => c.url.startsWith('https://data.gharchive.org/')).map((c) => c.url);
  const want = [...Array.from({ length: 17 }, (_, i) => `2026-10-22-${i + 7}`), ...Array.from({ length: 7 }, (_, i) => `2026-10-23-${i}`)];
  assert.deepEqual(archive.sort(), want.map((h) => `https://data.gharchive.org/${h}.json.gz`).sort());
  assert.equal(upstream.calls.filter((c) => c.url.startsWith('https://play.clickhouse.com/')).length, 0);
  for (const e of snapshot.entries) assert.deepEqual(Object.keys(e), ['rank', 'projectId', 'fullName', 'gain', 'total', 'evidence']);
  assert.equal(snapshot.entries.filter((e) => e.projectId === 1903522).length, 1);
  assert.ok(!JSON.stringify(snapshot).includes('events'));
});

test('某小时 GH Archive 缺失时，用 ClickHouse 公开库补这一小时的候选', async () => {
  const upstream = recordedUpstream({ missingArchiveHours: [5] });
  const { snapshot } = await d1({ upstream });
  // 第 5 小时只落在窗口里的 UTC 10-23 那一天（10-22 05 时属于前一个统计日）。
  assert.deepEqual(snapshot.candidates.fallbackHours, ['2026-10-23T05:00Z']);
  assert.equal(snapshot.candidates.total, 24);
  const ch = upstream.calls.filter((c) => c.url.startsWith('https://play.clickhouse.com/'));
  assert.equal(ch.length, 1);
  assert.match(ch[0].body, /created_at >= toDateTime\('2026-10-23 05:00:00'\) AND created_at < toDateTime\('2026-10-23 06:00:00'\)/);
  // ClickHouse 只给项目名：按名字读官方星数历史；只有上榜才再读项目信息拿 id。
  assert.ok(upstream.calls.some((c) => c.url === 'https://api.github.com/repos/star-history/star-history/stargazers/history?per_page=6'));
});

test('统计日还没结束时拒绝出榜，不请求上游', async () => {
  const upstream = recordedUpstream();
  await assert.rejects(rankDay({ day: '2026-10-23', dataDir: fresh(), fetch: upstream.fetch, token: 't', now }), /还没结束/);
  assert.equal(upstream.calls.length, 0);
});

test('数据源中断时按更新失败处理，不写快照，失败原因记下来', async () => {
  const dataDir = fresh();
  const r = await d1({ dataDir, upstream: recordedUpstream({ failing: [/github\.com\/trending/] }) });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /热门日榜/);
  assert.equal(readLatestSnapshot(dataDir), null);
  assert.equal(readStatus(dataDir).boards.d1.status, 'failed');
});

test('官方星数历史里缺统计日那一周、全部候选都核不了时不发布（缺失不补零）', async () => {
  const dataDir = fresh();
  const r = await d1({ dataDir, day: '2026-09-01' });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /缺统计日 2026-09-01 那一周/);
  assert.equal(readLatestSnapshot(dataDir), null);
});

test('统计日那天还不存在的新项目当天新增就是 0，不算缺失', async () => {
  const r = await d1({ day: '2026-10-08' });
  assert.equal(r.status, 'published');
  assert.equal(r.snapshot.entries.length, 8);
  assert.ok(!r.snapshot.entries.some((e) => e.fullName === 'DietrichGebert/ponytail'));
  assert.equal(r.snapshot.candidates.failed.length, 0);
});

test('某小时 GH Archive 缺失、ClickHouse 也没有数据时不发布', async () => {
  const dataDir = fresh();
  const r = await d1({ dataDir, upstream: recordedUpstream({ missingArchiveHours: [7] }) });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /UTC 2026-10-22T07:00Z/);
  assert.equal(readLatestSnapshot(dataDir), null);
});

test('上榜项目的项目信息读不到时不发布', async () => {
  const dataDir = fresh();
  const r = await d1({ dataDir, upstream: recordedUpstream({ notFound: [/\/repositories\/1903522$/] }) });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /php\/php-src 的项目信息/);
  assert.equal(readLatestSnapshot(dataDir), null);
});

test('官方接口查不到的候选记进快照，不悄悄丢掉', async () => {
  const { status, snapshot } = await d1({ upstream: recordedUpstream({ notFound: [/\/repositories\/1241364151\/stargazers/] }) });
  assert.equal(status, 'published');
  assert.deepEqual(snapshot.candidates.unavailable, ['nicholasx417/WinNative-Components']);
  assert.ok(!snapshot.entries.some((e) => e.fullName === 'nicholasx417/WinNative-Components'));
});

test('小时文件下载到一半断开时，不崩溃，改用 ClickHouse 补这一小时', async () => {
  const { status, snapshot } = await d1({ upstream: recordedUpstream({ brokenArchiveHours: [5] }) });
  assert.equal(status, 'published');
  assert.deepEqual(snapshot.candidates.fallbackHours, ['2026-10-23T05:00Z']);
  assert.equal(snapshot.candidates.total, 24);
});

// ---- #3：近 7/30 天、每日自检、更新失败 ----

const sumDays = (id, days) => {
  const weeks = fixture(`history/${id}.json`);
  return days.reduce((s, d) => {
    const t = Date.parse(`${d}T00:00:00Z`) / 1000;
    const i = new Date(t * 1000).getUTCDay();
    return s + (weeks.find((w) => w.week === t - i * 86400)?.days[i] ?? 0);
  }, 0);
};

test('近 7、30 天按统计日累计官方新增；更早的日子和统计日当天一样按小时读 GH Archive', async () => {
  const dataDir = fresh();
  const upstream = recordedUpstream();
  const r = await rankDay({ day, dataDir, fetch: upstream.fetch, token: 't', now, sleep: noSleep, lists: [] });
  const d7 = r.windows.d7.snapshot;
  const d30 = r.windows.d30.snapshot;
  assert.equal(d7.from, '2026-10-16');
  assert.equal(d30.from, '2026-09-23');
  const week = ['2026-10-16', '2026-10-17', '2026-10-18', '2026-10-19', '2026-10-20', '2026-10-21', '2026-10-22'];
  assert.equal(d7.entries.find((e) => e.projectId === 1903522).gain, sumDays('1903522', week));
  assert.equal(d7.entries.find((e) => e.projectId === 1903522).gain, 13027);
  // ponytail 只有最近 2 周的历史（新建项目），更早的日子按 0 算。
  const month = Array.from({ length: 30 }, (_, i) => new Date(Date.parse('2026-09-23T00:00:00Z') + i * 86400e3).toISOString().slice(0, 10));
  assert.equal(d30.entries.find((e) => e.projectId === 1266797999).gain, sumDays('1266797999', month));
  // 同一次运行里每个候选只读一次官方星数历史，三个窗口共用。
  const historyCalls = upstream.calls.filter((c) => c.url.includes('/stargazers/history'));
  assert.equal(new Set(historyCalls.map((c) => c.url)).size, historyCalls.length);
  // 30 个统计日各 24 个小时文件，每个只下载一遍（近 1、7 天读过的，近 30 天用存下的）；都读到了就不问 ClickHouse。
  const files = archiveFiles(upstream);
  assert.equal(files.length, 30 * 24);
  assert.equal(new Set(files).size, files.length);
  assert.equal(clickhouseCalls(upstream).length, 0);
  // 更早的日子也按太平洋日读：最早的 09-23 是 UTC 09-23 07:00 至 09-24 07:00。
  assert.ok(files.includes('2026-09-23-7') && !files.includes('2026-09-23-6'));
  const saved = JSON.parse(readFileSync(join(dataDir, 'events', '2026-09-23.json')));
  assert.deepEqual([saved.from, saved.to], ['2026-09-23T07:00:00.000Z', '2026-09-24T07:00:00.000Z']);
});

test('自检通过：事件记录够多，候选门槛下的漏失概率小于百分之一，不标注', async () => {
  const dataDir = fresh();
  seedEvents(dataDir, day, halfRecorded());
  const { snapshot } = await d1({ dataDir });
  assert.equal(snapshot.check.passed, true);
  assert.ok(snapshot.check.missProbability < 0.01);
  assert.equal(snapshot.check.recordRatio, 0.5);
  assert.equal(snapshot.check.expectedRecords, 60); // 50% × 第 20 名的 120
  assert.equal(snapshot.incomplete, false);
});

test('自检不通过：先降低候选门槛、补核新进的候选，再排名自检', async () => {
  const dataDir = fresh();
  seedEvents(dataDir, day, halfRecorded());
  const upstream = recordedUpstream();
  // 候选先只取事件记录前 5 名：门槛 750 次，远高于第 20 名应有的约 60 次。
  const { snapshot } = await d1({ dataDir, upstream, limit: 5 });
  assert.equal(snapshot.check.passed, true);
  assert.ok(snapshot.check.threshold > 1 && snapshot.check.threshold < 60);
  assert.equal(snapshot.entries.length, 21);
  assert.equal(snapshot.candidates.total, 22);
  // 扩大候选时已核过的不再请求。
  assert.equal(snapshot.requests.history, 22);
  assert.equal(new Set(upstream.calls.map((c) => c.url + (c.body ?? ''))).size, upstream.calls.length);
});

test('候选扩到当天全部有记录的项目仍不通过：标“可能不完整”，写出漏失概率', async () => {
  const { snapshot } = await d1();
  assert.equal(snapshot.check.passed, false);
  assert.equal(snapshot.check.threshold, 1);
  assert.ok(snapshot.check.missProbability >= 0.01);
  assert.equal(snapshot.incomplete, true);
});

test('候选到上限仍不通过就停下，如实标注“可能不完整”', async () => {
  const dataDir = fresh();
  seedEvents(dataDir, day, halfRecorded());
  // 事件记录第 9 名是 435 次：上限 8 个时门槛最低只能降到 436。
  const { snapshot } = await d1({ dataDir, limit: 5, maxCandidates: 8 });
  assert.equal(snapshot.check.threshold, 436);
  assert.equal(snapshot.candidates.archive, 8);
  assert.equal(snapshot.check.passed, false);
  assert.equal(snapshot.incomplete, true);
});

test('任何一个官方核数失败（重试后仍失败）：照样发布，标“可能不完整”', async () => {
  const dataDir = fresh();
  seedEvents(dataDir, day, halfRecorded());
  const { status, snapshot } = await d1({ dataDir, upstream: recordedUpstream({ failing: [/\/repositories\/1241364151\/stargazers/] }) });
  assert.equal(status, 'published');
  assert.equal(snapshot.check.passed, true);
  assert.equal(snapshot.candidates.failed.length, 1);
  assert.equal(snapshot.candidates.failed[0].name, 'nicholasx417/WinNative-Components');
  assert.match(snapshot.candidates.failed[0].reason, /503/);
  assert.equal(snapshot.incomplete, true);
  assert.ok(!snapshot.entries.some((e) => e.fullName === 'nicholasx417/WinNative-Components'));
  assert.equal(snapshot.candidates.total, 24);
  assert.equal(snapshot.requests.history, 24 + 2); // 失败的那个重试了 2 次
});

test('大面积核数失败按更新失败处理，不发布', async () => {
  const dataDir = fresh();
  const r = await d1({ dataDir, upstream: recordedUpstream({ failing: [/\/repositories\/(1241364151|1200597263)\/stargazers/] }) });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /23 个候选里 2 个核数失败/);
  assert.equal(readLatestSnapshot(dataDir), null);
});

// ---- #131：候选被 GitHub 封禁 ----

// 匹配的网址返回指定的状态码和正文，其余照录制回放。
function answering(re, status, body) {
  const upstream = recordedUpstream();
  return { ...upstream, fetch: async (url, init) => (re.test(String(url)) ? new Response(JSON.stringify(body), { status }) : upstream.fetch(url, init)) };
}
// 官方接口对封禁仓库的返回（2026-12-23 实测的格式）：版权投诉是 451，违反服务条款是 403，正文的 message 一样。
const BLOCKED = {
  451: { message: 'Repository access blocked', block: { reason: 'dmca', created_at: '2026-12-01T18:46:46Z', html_url: 'https://github.com/github/dmca' } },
  403: { message: 'Repository access blocked', block: { reason: 'tos', created_at: '2026-11-22T18:48:07Z', html_url: 'https://github.com/tos' } },
};

for (const [code, why] of [[451, '版权投诉'], [403, '违反服务条款']]) {
  test(`候选被 GitHub 封禁（${why}，返回 ${code}）：和查不到的一样记进快照，不算核数失败，不标“可能不完整”`, async () => {
    const dataDir = fresh();
    seedEvents(dataDir, day, halfRecorded());
    const { status, snapshot } = await d1({ dataDir, upstream: answering(/\/repositories\/1241364151\/stargazers/, code, BLOCKED[code]) });
    assert.equal(status, 'published');
    assert.equal(snapshot.check.passed, true);
    assert.deepEqual(snapshot.candidates.unavailable, ['nicholasx417/WinNative-Components']);
    assert.deepEqual(snapshot.candidates.failed, []);
    assert.equal(snapshot.incomplete, false);
    assert.ok(!snapshot.entries.some((e) => e.fullName === 'nicholasx417/WinNative-Components'));
  });
}

test('被封禁的候选超过 5% 也照常发布，不当成大面积核数失败', async () => {
  const { status, snapshot } = await d1({ upstream: answering(/\/repositories\/(1241364151|1200597263)\/stargazers/, 451, BLOCKED[451]) });
  assert.equal(status, 'published');
  assert.equal(snapshot.candidates.total, 23);
  assert.equal(snapshot.candidates.unavailable.length, 2);
});

test('403 不是封禁（如没有权限）的，照旧算核数失败，标“可能不完整”', async () => {
  const dataDir = fresh();
  seedEvents(dataDir, day, halfRecorded());
  const { status, snapshot } = await d1({ dataDir, upstream: answering(/\/repositories\/1241364151\/stargazers/, 403, { message: 'Resource not accessible by personal access token' }) });
  assert.equal(status, 'published');
  assert.deepEqual(snapshot.candidates.unavailable, []);
  assert.equal(snapshot.candidates.failed.length, 1);
  assert.match(snapshot.candidates.failed[0].reason, /返回 403：.*Resource not accessible/);
  assert.equal(snapshot.incomplete, true);
});

test('更新失败时保留上一次快照；重跑更早的日子不盖掉这条失败记录', async () => {
  const dataDir = fresh();
  const earlier = await d1({ dataDir, day: '2026-10-08' });
  assert.equal(earlier.status, 'published');
  const before = readFileSync(join(dataDir, earlier.path));

  const failed = await d1({ dataDir, upstream: recordedUpstream({ failing: [/github\.com\/trending/] }) });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(readFileSync(join(dataDir, earlier.path)), before);
  assert.equal(readLatestSnapshot(dataDir).statDay, '2026-10-08');
  assert.deepEqual(readStatus(dataDir).boards.d1, { day, at: now().toISOString(), status: 'failed', error: failed.error });

  assert.equal((await d1({ dataDir, day: '2026-10-08' })).status, 'exists');
  assert.equal(readStatus(dataDir).boards.d1.day, day);
});

test('近 7 天合并多天事件：ClickHouse 补的日子没有项目 id，按名字并进同一项目，不丢前几天的记录', async () => {
  const week = ['2026-10-16', '2026-10-17', '2026-10-18', '2026-10-19', '2026-10-20', '2026-10-21'];
  const run = async (earlier) => {
    const dataDir = fresh();
    for (const d of week) seedEvents(dataDir, d, []);
    seedEvents(dataDir, '2026-10-21', earlier);
    seedEvents(dataDir, day, halfRecorded());
    const r = await rankDay({ day, dataDir, fetch: recordedUpstream().fetch, token: 't', now, sleep: noSleep, windows: ['d7'], lists: [] });
    return r.windows.d7.snapshot;
  };
  const withIds = await run(halfRecorded());
  const nameOnly = await run(halfRecorded().map((r) => ({ ...r, id: null })));
  const lastDayOnly = await run([]);
  assert.equal(nameOnly.check.recordRatio, withIds.check.recordRatio);
  assert.equal(nameOnly.candidates.total, withIds.candidates.total);
  assert.ok(nameOnly.check.recordRatio > lastDayOnly.check.recordRatio);
});

test('每期另存全部已核数的候选：按涨星排，带描述、topics、当前总 Star，能追溯到官方原始响应，不含记录次数', async () => {
  const dataDir = fresh();
  const { snapshot } = await d1({ dataDir });
  const file = readCandidates(dataDir, 'd1', day);
  assert.equal(file.items.length, 23);
  assert.equal(snapshot.candidates.verified, 23);
  assert.deepEqual(file.items.map((x) => x.gain), [...file.items.map((x) => x.gain)].sort((a, b) => b - a));
  const php = file.items[0];
  assert.deepEqual({ ...php, evidence: undefined }, { id: 1903522, fullName: 'php/php-src', gain: 5200, total: 41490, description: 'The PHP Interpreter', topics: [], evidence: undefined });
  assert.equal(JSON.parse(readFileSync(join(dataDir, php.evidence.history))).find((w) => w.week === 1792281600).days[4], 5200);
  assert.ok(JSON.parse(readFileSync(join(dataDir, php.evidence.meta))).data);
  assert.deepEqual(file.check, { threshold: snapshot.check.threshold, recordRatio: snapshot.check.recordRatio, completenessFloor: snapshot.check.completenessFloor });
  assert.equal(snapshot.check.completenessFloor, completenessFloor(snapshot.check));
  assert.ok(!JSON.stringify(file).includes('records') && !JSON.stringify(file).includes('"events"'));
  // 同一统计日重跑不重写。
  const before = readFileSync(join(dataDir, 'candidates', 'd1', `${day}.json`));
  await d1({ dataDir });
  assert.deepEqual(readFileSync(join(dataDir, 'candidates', 'd1', `${day}.json`)), before);
});

test('取候选资料失败不影响出榜：候选照存，描述、topics、总 Star 记为 null', async () => {
  const dataDir = fresh();
  const r = await d1({ dataDir, upstream: recordedUpstream({ failing: [/api\.github\.com\/graphql$/] }) });
  assert.equal(r.status, 'published');
  const file = readCandidates(dataDir, 'd1', day);
  assert.equal(file.items.length, 23);
  assert.deepEqual(file.meta, { found: 0, missing: 23 });
  assert.deepEqual({ total: file.items[0].total, description: file.items[0].description, topics: file.items[0].topics, meta: file.items[0].evidence.meta }, { total: null, description: null, topics: null, meta: null });
});

test('近 1、7、30 天共用一次运行取到的资料：每个候选只查一次', async () => {
  const dataDir = fresh();
  // 近 7、30 天比近 1 天多一个候选（只在更早的日子有事件记录），只为它再查一次。
  seedEvents(dataDir, '2026-10-20', [{ id: null, name: 'star-history/star-history', events: 1 }]);
  const upstream = recordedUpstream();
  const r = await rankDay({ day, dataDir, fetch: upstream.fetch, token: 't', now, sleep: noSleep, lists: [] });
  const queries = upstream.calls.filter((c) => c.url === 'https://api.github.com/graphql').map((c) => JSON.parse(c.body).query);
  const names = queries.flatMap((q) => [...q.matchAll(/repository\(owner: "([^"]+)", name: "([^"]+)"\)/g)].map((m) => `${m[1]}/${m[2]}`.toLowerCase()));
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes('star-history/star-history'));
  assert.equal(queries.length, 2);
  assert.equal(queries.length, Object.values(r.windows).reduce((s, w) => s + w.snapshot.requests.graphql, 0));
  for (const w of ['d7', 'd30']) assert.equal(readCandidates(dataDir, w, day).items.length, r.windows[w].snapshot.candidates.verified);
});

// ---- #129：补更早的统计日（那天出榜失败，事件数据没存下）----

// 出统计日 10-23 的近 7 天榜，窗口里只有 10-22 没存过事件数据（它的小时文件有录制素材），其余几天放空的。
const nextDay = '2026-10-23';
async function d7MissingDay({ upstream = recordedUpstream(), dataDir = fresh(), ...opts } = {}) {
  for (const d of ['2026-10-17', '2026-10-18', '2026-10-19', '2026-10-20', '2026-10-21', nextDay]) seedEvents(dataDir, d, []);
  const r = await rankDay({ day: nextDay, dataDir, fetch: upstream.fetch, token: 't', now: () => new Date('2026-10-24T08:40:00Z'), sleep: noSleep, windows: ['d7'], lists: [], ...opts });
  return r.windows.d7;
}

test('更早的统计日没存过、ClickHouse 也没有那天：读齐那天的 GH Archive 小时文件照样出榜，存下来以后直接用', async () => {
  const dataDir = fresh();
  const upstream = recordedUpstream();
  const r = await d7MissingDay({ upstream, dataDir });
  assert.equal(r.status, 'published', r.error);
  assert.equal(r.snapshot.candidates.archive, 15); // 10-22 的事件数据里有 15 个项目，别的日子是空的
  // 只读缺的那一天：太平洋夏令时的 10-22 是 UTC 10-22 07 时至 10-23 06 时，24 个文件各读一次。
  const want = [...Array.from({ length: 17 }, (_, i) => `2026-10-22-${i + 7}`), ...Array.from({ length: 7 }, (_, i) => `2026-10-23-${i}`)];
  assert.deepEqual(archiveFiles(upstream).sort(), want.sort());
  const saved = JSON.parse(readFileSync(join(dataDir, 'events', `${day}.json`)));
  assert.deepEqual({ ...saved, rows: saved.rows.length }, { day, from: '2026-10-22T07:00:00.000Z', to: '2026-10-23T07:00:00.000Z', source: 'gharchive', fallbackHours: [], rows: 15 });
});

test('更早的统计日缺一个小时、两边都没有：按更新失败处理，保留上一期和真实日期，不存半天的数据', async () => {
  const dataDir = fresh();
  for (const d of ['2026-10-15', '2026-10-16', '2026-10-17', '2026-10-18', '2026-10-19', '2026-10-20', '2026-10-21']) seedEvents(dataDir, d, halfRecorded());
  const earlier = await rankDay({ day: '2026-10-21', dataDir, fetch: recordedUpstream().fetch, token: 't', now, sleep: noSleep, windows: ['d7'], lists: [] });
  assert.equal(earlier.windows.d7.status, 'published');
  const before = readFileSync(join(dataDir, earlier.windows.d7.path));

  // ClickHouse 按天查有零星几行（它落后时只收到那天的开头），不能当成整天：统计日 2026-12-13 就这样把 1 小时存成了一天。
  const upstream = recordedUpstream({ notFound: [/\/2026-10-22-9\.json\.gz$/], clickhouseDayRows: [{ repo_name: 'star-history/star-history', stars: 1 }] });
  const r = await d7MissingDay({ upstream, dataDir });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /GH Archive 缺 UTC 2026-10-22T09:00Z 这一小时，ClickHouse 也没有这一小时的数据，按更新失败处理/);
  assert.equal(existsSync(join(dataDir, 'events', `${day}.json`)), false);
  assert.deepEqual(readFileSync(join(dataDir, earlier.windows.d7.path)), before);
  assert.equal(readLatestSnapshot(dataDir, 'd7').statDay, '2026-10-21');
  assert.deepEqual(readStatus(dataDir).boards.d7, { day: nextDay, at: '2026-10-24T08:40:00.000Z', status: 'failed', error: r.error });
});

test('更早的统计日缺一个小时、ClickHouse 有：只补这一小时，记进那天的 fallbackHours', async () => {
  const dataDir = fresh();
  const upstream = recordedUpstream({ missingArchiveHours: [5] });
  const r = await d7MissingDay({ upstream, dataDir });
  assert.equal(r.status, 'published', r.error);
  assert.equal(r.snapshot.candidates.archive, 16); // 多出来的一个是 ClickHouse 补的 star-history/star-history
  assert.equal(clickhouseCalls(upstream).length, 1);
  assert.match(clickhouseCalls(upstream)[0].body, /created_at >= toDateTime\('2026-10-23 05:00:00'\) AND created_at < toDateTime\('2026-10-23 06:00:00'\)/);
  const saved = JSON.parse(readFileSync(join(dataDir, 'events', `${day}.json`)));
  assert.deepEqual([saved.source, saved.fallbackHours], ['gharchive', ['2026-10-23T05:00Z']]);
});

test('更早的统计日：设置页关掉 ClickHouse 也能从 GH Archive 补，不请求 ClickHouse', async () => {
  const upstream = recordedUpstream();
  const r = await d7MissingDay({ upstream, sources: { trending: true, clickhouse: false } });
  assert.equal(r.status, 'published', r.error);
  assert.equal(clickhouseCalls(upstream).length, 0);
});
