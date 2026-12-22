// 记下 #129 改取数之前的行为：小时文件怎么数、ClickHouse 按小时怎么查、统计日当天的事件数据存成什么样。
// 改动前的代码上就能过，改完照旧要过：统计日当天的做法不变。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { archiveHour, clickhouseHour } from '../src/ranking/sources.js';
import { rankDay } from '../src/ranking/rank-day.js';
import { recordedUpstream } from './helpers/recorded-upstream.js';

const event = (type, id, name, payload = {}) => JSON.stringify({ type, repo: { id, name }, payload });

test('小时文件只数 Star 事件，按项目 id 合计，改过名的取先出现的名字，最后一行没有换行也算', async () => {
  const lines = [event('WatchEvent', 1, 'a/old'), event('CreateEvent', 2, 'c/d', { ref: 'WatchEvent' }), event('WatchEvent', 3, 'e/f'), event('WatchEvent', 1, 'a/new')];
  const urls = [];
  const fetch = async (url) => (urls.push(String(url)), new Response(gzipSync(Buffer.from(lines.join('\n')))));
  assert.deepEqual(await archiveHour({ fetch, date: '2026-12-19', hour: 8 }), [{ id: 1, name: 'a/old', events: 2 }, { id: 3, name: 'e/f', events: 1 }]);
  assert.deepEqual(urls, ['https://data.gharchive.org/2026-12-19-8.json.gz']);
});

test('小时文件返回 404 或下载到一半断开都抛错，不返回半个小时的数', async () => {
  await assert.rejects(archiveHour({ fetch: recordedUpstream({ missingArchiveHours: [5] }).fetch, date: '2026-10-23', hour: 5 }), /GH Archive 2026-10-23-5 返回 404/);
  await assert.rejects(archiveHour({ fetch: recordedUpstream({ brokenArchiveHours: [5] }).fetch, date: '2026-10-23', hour: 5 }));
});

test('ClickHouse 按 UTC 整点查一小时的 Star 事件（23 时到次日零点），只给项目名和次数', async () => {
  const calls = [];
  const fetch = async (url, { method, body }) => (calls.push([url, method, body]), new Response('{"repo_name":"a/b","stars":"3"}\n{"repo_name":"c/d","stars":1}\n'));
  assert.deepEqual(await clickhouseHour({ fetch, date: '2026-12-19', hour: 23 }), [{ id: null, name: 'a/b', events: 3 }, { id: null, name: 'c/d', events: 1 }]);
  assert.deepEqual(calls, [['https://play.clickhouse.com/?user=play', 'POST', "SELECT repo_name, count() AS stars FROM github_events WHERE event_type = 'WatchEvent' AND created_at >= toDateTime('2026-12-19 23:00:00') AND created_at < toDateTime('2026-12-20 00:00:00') GROUP BY repo_name ORDER BY stars DESC LIMIT 5000 FORMAT JSONEachRow"]]);
});

// 出统计日 10-22 当天的近 1 天榜，返回存下的事件数据文件。
async function savedToday(upstream) {
  const dataDir = mkdtempSync(join(tmpdir(), 'gc-day-events-'));
  const r = await rankDay({ day: '2026-10-22', dataDir, fetch: upstream.fetch, token: 't', now: () => new Date('2026-10-23T08:40:00Z'), sleep: async () => {}, windows: ['d1'], lists: [] });
  assert.equal(r.windows.d1.status, 'published', r.windows.d1.error);
  const file = readFileSync(join(dataDir, 'events', '2026-10-22.json'));
  rmSync(dataDir, { recursive: true });
  const { rows, ...head } = JSON.parse(file);
  return { head, projects: rows.length, events: rows.reduce((s, x) => s + x.events, 0), sha256: createHash('sha256').update(file).digest('hex') };
}
const head = { day: '2026-10-22', from: '2026-10-22T07:00:00.000Z', to: '2026-10-23T07:00:00.000Z', source: 'gharchive', fallbackHours: [] };

test('统计日当天读齐 24 个小时文件：存下的事件数据逐字节固定', async () => {
  assert.deepEqual(await savedToday(recordedUpstream()), { head, projects: 15, events: 15, sha256: 'a1848c6f2fe15d494e67fd866710ba5b1bfcbb129843e0b3cbb4a5b482ba0861' });
});

test('统计日当天缺一小时、用 ClickHouse 补上：存下的事件数据逐字节固定', async () => {
  assert.deepEqual(await savedToday(recordedUpstream({ missingArchiveHours: [5] })), { head: { ...head, fallbackHours: ['2026-10-23T05:00Z'] }, projects: 16, events: 17, sha256: '459c83dce4cd681fd1aad681218ca9cad7de09fa4c12244c9d5e5c9d322e3699' });
});
