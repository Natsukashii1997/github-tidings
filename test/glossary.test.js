import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

// 适用语境的窄例外；每条需精确到文件、词、原句和理由。
const WHITELIST = [
  { file: 'src/web/assets/bw.js', term: '模型', fragment: "Codex' ? '默认模型'", reason: '这里指留痕中明确的模型名称，不指代 AI 执行方。' },
  { file: 'src/web/assets/bw.js', term: '模型', fragment: ": '模型没取到'", reason: '这里说明留痕字段取值状态，不指代 AI 执行方。' },
  { file: 'src/web/assets/bw.js', term: '分类', fragment: '<dt>分类</dt>', reason: '这是 GLOSSARY 中定义的项目分类字段。' },
  { file: 'src/web/assets/bw.js', term: '分类', fragment: "aiSay(a.cats, '分类', '给出')", reason: '这是详情栏中项目分类的来源字段，正式文字由留痕模板拼出。' },
  { file: 'src/web/assets/categories.js', term: '工具', fragment: 'AI 应用工具', reason: '这是已用的分类名称，不是把项目统称为工具。' },
  { file: 'src/web/assets/categories.js', term: '工具', fragment: '开发者工具与基础设施', reason: '这是已用的分类名称，不是把项目统称为工具。' },
  { file: 'src/web/assets/categories.js', term: '工具', fragment: '数据库与数据工具', reason: '这是已用的分类名称，不是把项目统称为工具。' },
  { file: 'src/web/assets/categories.js', term: '工具', fragment: '开发者工具与基础设施', reason: '这是已用的分类名称，不是把项目统称为工具。' },
  { file: 'src/web/assets/categories.js', term: '工具', fragment: ": '开发者工具'", reason: '这是已用的分类简称，不是把项目统称为工具。' },
  { file: 'src/web/assets/categories.js', term: '标签', fragment: '精选标签由 ', reason: '这是精选标签建议留痕的悬停说明。' },
  { file: 'src/web/assets/categories.js', term: '标签', fragment: '还没有精选标签', reason: '这是空状态对精选榜分组的正式称呼。' },
  { file: 'src/web/assets/categories.js', term: '标签', fragment: 'aria-label="精选标签"', reason: '这是切换精选标签的无障碍名称。' },
  { file: 'src/web/assets/categories.js', term: '标签', fragment: '这一类还没有卡', reason: '这里指精选榜的标签分组，是页面正式功能名。' },
  { file: 'src/web/assets/categories.js', term: '标签', fragment: '已经在 2 个标签里了，换不进来', reason: '这里指精选榜的标签分组，是页面正式功能名。' },
  { file: 'src/web/assets/categories.js', term: '标签', fragment: '<span>定义标签</span>', reason: '这是精选卡上项目定义标签字段的名称。' },
  { file: 'src/web/assets/categories.js', term: '模型', fragment: "x.model ?? '默认模型'", reason: '这里指留痕中明确的模型名称，不指代 AI 执行方。' },
  { file: 'src/web/assets/favorites.js', term: '工具', fragment: 'AI 应用工具', reason: '这是已用的分类名称，不是把项目统称为工具。' },
  { file: 'src/web/assets/favorites.js', term: '工具', fragment: '开发者工具与基础设施', reason: '这是已用的分类名称，不是把项目统称为工具。' },
  { file: 'src/web/assets/favorites.js', term: '工具', fragment: '数据库与数据工具', reason: '这是已用的分类名称，不是把项目统称为工具。' },
  { file: 'src/web/assets/ho.js', term: '试用', fragment: "const KIND = { 研究: '只读：查资料、看仓库，不安装、不运行代码，带回证据和未知项。', 试用:", reason: '这里把试用作为交接类型键，页面显示为“试用交接”。' },
  { file: 'src/web/assets/ho.js', term: '试用', fragment: "const KIND_SHORT = { 研究: '只读，不安装', 试用:", reason: '这里把试用作为交接类型键，页面显示为“试用交接”。' },
  { file: 'src/web/assets/ho.js', term: '试用', fragment: "kind === '试用' ? ''", reason: '这里按已选的试用交接类型切换测试场景输入。' },
  { file: 'src/web/assets/ho.js', term: '试用', fragment: "panel.kind === '试用' ? '测试场景（可选）'", reason: '这里按已选的试用交接类型显示测试场景。' },
  { file: 'src/web/assets/ho.js', term: '试用', fragment: "panel.kind === '试用' ? '' : why", reason: '这里按已选的试用交接类型决定默认需求。' },
  { file: 'src/web/assets/ho.js', term: '类型', fragment: '<span class="ho-l">交接类型</span>', reason: '这里指研究、试用、安装三种交接，不指 GLOSSARY 中的项目定义标签。' },
  { file: 'src/web/assets/home.js', term: '全站', fragment: '全站 ${countText(W.lede.candidates)}', reason: 'DECIDED 已定涨星榜范围为 GitHub 全站，待所有者确认。' },
  { file: 'src/web/assets/home.js', term: '标签', fragment: '最多的定义标签', reason: '定义标签是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/assets/home.js', term: '标签', fragment: '还没有定义标签', reason: '定义标签是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/assets/home.js', term: '标签', fragment: ' 个还没生成定义标签', reason: '定义标签是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/assets/home.js', term: '标签', fragment: '定义标签：<select', reason: '定义标签是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/home.js', term: '标签', fragment: '搜项目名、标签、用途', reason: '这是定稿的搜索提示，标签指页面可见的说明标签和定义标签。' },
  { file: 'src/web/home.js', term: '详情', fragment: 'aria-label="详情栏"', reason: '详情栏是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/assets/settings.js', term: '模型', fragment: '默认模型（Codex 不报具体名）', reason: '这里说明模型名称字段，不指代 AI 执行方。' },
  { file: 'src/web/assets/settings.js', term: '模型', fragment: '· 模型：', reason: '这里说明模型名称字段，不指代 AI 执行方。' },
  { file: 'src/web/assets/settings.js', term: '标签', fragment: '精选标签建议', reason: '精选标签是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/assets/settings.js', term: '工具', fragment: '执行命令的工具', reason: '这里描述执行环境权限，不是把项目称为工具。' },
  { file: 'src/web/assets/settings.js', term: '插件', fragment: 'MCP 和插件', reason: '这里描述不向 AI 执行环境开放的扩展，不是 Skill 的类别。' },
  { file: 'src/web/assets/settings.js', term: '推送', fragment: '周报推送由猛鬼兽按这里的设置发', reason: '这是已定设置说明中的周报推送功能名。' },
  { file: 'src/web/assets/settings.js', term: '推送', fragment: '定时与推送 <small>', reason: '这是已定设置分区名，指周报发送设置。' },
  { file: 'src/web/assets/settings.js', term: '推送', fragment: '周报推送 <span class="tag t-on">已接入</span>', reason: '这是周报推送设置项的状态文字。' },
  { file: 'src/web/assets/settings.js', term: '推送', fragment: 'aria-label="周报推送星期"', reason: '这是周报发送星期的无障碍名称。' },
  { file: 'src/web/assets/settings.js', term: '推送', fragment: 'aria-label="周报推送时间"', reason: '这是周报发送时间的无障碍名称。' },
  { file: 'src/web/assets/settings.js', term: '推送', fragment: '晚于周报推送时间 ', reason: '这是设置校验中指向周报发送时间的提示。' },
  { file: 'src/web/assets/settings.js', term: '推送', fragment: '先把周报推送改晚', reason: '这是设置校验中指向周报发送时间的提示。' },
  { file: 'src/web/assets/settings.js', term: '推送', fragment: "'周报推送'", reason: '这是迁移设置键对应的正式功能名。' },
  { file: 'src/web/assets/settings.js', term: '全站', fragment: '全站 Star 前 100', reason: 'DECIDED 已定该数据步骤的名称，待所有者确认。' },
  { file: 'src/web/categories.js', term: '标签', fragment: '没有这个精选标签', reason: '精选标签是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/categories.js', term: '标签', fragment: '只有所有者能改精选标签', reason: '精选标签是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/categories.js', term: '标签', fragment: '搜项目名、标签、用途', reason: '这是定稿的搜索提示，标签指页面可见的说明标签和定义标签。' },
  { file: 'src/web/categories.js', term: '分类', fragment: '搜项目名、标签、用途', reason: '这是定稿的搜索提示，分类指 GLOSSARY 定义的项目分类。' },
  { file: 'src/web/categories.js', term: '详情', fragment: 'aria-label="详情栏"', reason: '详情栏是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/favorites.js', term: '试用', fragment: "HANDOFF_TYPES = ['研究', '试用', '安装']", reason: 'GLOSSARY 将试用列为交接的正式种类；此处没有把它当作安装。' },
  { file: 'src/web/pages.js', term: '标签', fragment: '搜项目名、标签、用途', reason: '这是定稿的搜索提示，标签指页面可见的说明标签和定义标签。' },
  { file: 'src/web/pages.js', term: '详情', fragment: 'aria-label="详情栏"', reason: '详情栏是 GLOSSARY 定义的正式名称。' },
  { file: 'src/web/pages.js', term: '全站', fragment: '全站的 Star 事件', reason: 'DECIDED 已定涨星榜范围为 GitHub 全站，待所有者确认。' },
  { file: 'src/web/server.js', term: '类型', fragment: '交接类型', reason: '这是服务端接口错误说明，不是页面上的术语或字段名。' },
  { file: 'src/web/settings.js', term: '库', fragment: 'ClickHouse 公开库', reason: '这里是 ClickHouse 公共数据库服务的名称，不指一个项目。' },
  { file: 'src/web/settings.js', term: '全站', fragment: '全站 Star 前 100', reason: 'DECIDED 已定该数据步骤的名称，待所有者确认。' },
];

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return entry.isFile() && path.endsWith('.js') ? [path] : [];
  });
}

export function avoidWords(glossary) {
  const terms = [];
  for (const line of glossary.split(/\r?\n/)) {
    const match = line.match(/^\s*_Avoid_:\s*(.+?)\s*$/);
    if (!match) continue;
    const withoutNotes = match[1].replace(/（[^）]*）|\([^)]*\)/g, '');
    terms.push(...withoutNotes.split(/[、,，]/).map((word) => word.trim()).filter(Boolean));
  }
  return [...new Set(terms)];
}

export function stringLiterals(source, withLocations = false) {
  const result = [];
  const record = (text, start) => result.push(withLocations ? { text, start } : text);
  let i = 0;
  function quoted(quote) {
    const start = ++i;
    while (i < source.length) {
      if (source[i] === '\\') { i += 2; continue; }
      if (source[i] === quote) break;
      i++;
    }
    record(source.slice(start, i), start);
    i++;
  }
  function regexLiteral() {
    i++;
    let inClass = false;
    while (i < source.length) {
      if (source[i] === '\\') { i += 2; continue; }
      if (source[i] === '[') inClass = true;
      else if (source[i] === ']') inClass = false;
      else if (source[i] === '/' && !inClass) { i++; break; }
      i++;
    }
    while (/[a-z]/i.test(source[i] ?? '')) i++;
  }
  function template() {
    i++;
    let textStart = i;
    let text = '';
    while (i < source.length) {
      if (source[i] === '\\') { text += source.slice(i, i + 2); i += 2; continue; }
      if (source[i] === '`') { record(text, textStart); i++; return; }
      if (source[i] === '$' && source[i + 1] === '{') {
        record(text, textStart);
        text = '';
        i += 2;
        code(true);
        textStart = i;
        continue;
      }
      text += source[i++];
    }
    record(text, textStart);
  }
  function code(interpolation = false) {
    let braces = 0;
    while (i < source.length) {
      const c = source[i];
      if (c === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < source.length && source[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && source[i + 1] === '*') {
        i += 2;
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
        i = Math.min(source.length, i + 2);
        continue;
      }
      if (c === '/') {
        const before = source.slice(0, i).trimEnd();
        if (!before || /(?:[([{=,:;!?&|]|=>|\breturn|\bthrow|\bcase)$/.test(before)) {
          regexLiteral();
          continue;
        }
      }
      if (c === "'" || c === '"') { quoted(c); continue; }
      if (c === '`') { template(); continue; }
      if (interpolation && c === '}') {
        if (braces === 0) { i++; return; }
        braces--;
      } else if (interpolation && c === '{') braces++;
      i++;
    }
  }
  code();
  return result;
}

export function scanSource(file, source, terms) {
  return stringLiterals(source, true).map(({ text, start }) => {
    const lineStart = start < 0 ? 0 : source.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = start < 0 ? source.length : (source.indexOf('\n', start) < 0 ? source.length : source.indexOf('\n', start));
    return { text, line: source.slice(lineStart, lineEnd) };
  }).filter(({ text }) => /\p{Script=Han}/u.test(text))
    .flatMap(({ text, line }) => terms.filter((term) => {
      if (term === '库') return [...text.matchAll(/库/g)].some((m) => !['仓', '据', '件'].includes(text[m.index - 1]));
      return text.includes(term);
    }).map((term) => ({ file, term, text, line })));
}

function violationsFor(root, terms, allow = WHITELIST) {
  const all = filesUnder(join(root, 'src/web'));
  const hits = all.flatMap((file) => scanSource(relative(root, file), readFileSync(file, 'utf8'), terms));
  return hits.filter((hit) => !allow.some((item) => item.file === hit.file && item.term === hit.term && item.fragment && (hit.text.includes(item.fragment) || hit.line.includes(item.fragment)) && item.reason?.trim()));
}

test('术语表解析每条 _Avoid_ 忌用词并跳过括号说明', () => {
  assert.deepEqual(avoidWords('_Avoid_: 全部候选（说明）、安装命令,一键安装'), ['全部候选', '安装命令', '一键安装']);
});

test('扫描页面字符串并忽略 JavaScript 注释', () => {
  const hits = scanSource('src/web/page.js', `// 安装命令\nconst a = '安装命令'; /* 工具 */ const b = \`页面安装命令\`;`, ['安装命令', '工具']);
  assert.deepEqual(hits.map(({ term }) => term), ['安装命令', '安装命令']);
});

test('src/web 页面文案不含未列入白名单的忌用词', () => {
  const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
  const terms = avoidWords(readFileSync(join(root, 'GLOSSARY.md'), 'utf8'));
  const violations = violationsFor(root, terms);
  assert.deepEqual(violations.map(({ file, term, text }) => ({ file, term, text: text.slice(0, 160) })), []);
});

test('扫描器能查出假页面文字中的「安装命令」', () => {
  assert.deepEqual(scanSource('src/web/fake.js', `const page = '<p>安装命令</p>';`, ['安装命令']).map(({ term }) => term), ['安装命令']);
});
