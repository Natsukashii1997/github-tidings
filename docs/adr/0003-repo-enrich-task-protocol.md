# ADR 0003：补全任务协议

状态：**草案，待所有者或 ChatGPT 评审（#76）**

## 背景与范围

服务器不能连接 GitHub；榜单外仓库由服务器接收收藏并建补全任务，Mac 在可运行时段领取任务、查询 GitHub、回写资料。本文把 P0 的 `repo_enrich` 任务和数据同步约定到可供 P0-03 实现的程度。本文只定义协议，不代表相关功能已实现。

PRD 7.4 已定：与每日更新解耦；Mac 每 15 分钟巡检；09:00–23:45（北京时间）运行；任务状态、失败分类、超时恢复、幂等、回写与索引合并要求见 PRD 7.4。下文补齐实现字段、传输格式、重试时点、互斥和测试边界。

代码现状：`src/remote/index.js` 用 `/usr/bin/ssh` 以 BatchMode 连服务器，15 秒连接超时；每日推送用 `/usr/bin/rsync -rtz`，排除设置、服务器库等文件，再经 `scripts/server.sh apply` 处理精选池。`scripts/server.sh` 当前只有 settings、picks-state、apply、backup、status、version 子命令。服务器库通过 `src/web/center-db.js` 的 `openCenterDb()` 打开，启用 SQLite WAL，busy timeout 为 5 秒。收藏表由 `src/web/favorites.js` 初始化。以下新增的命令和文件均明确标为“新增”，不把它们描述为现有接口。

## 任务表结构

新表名 `repo_enrich_tasks`（小写，存放于服务器 `data/center.db`）。时间字段统一存 UTC ISO 8601 文本，比较时按 UTC 时间解析；`attempt_count` 是已发生的可重试失败次数，不含首次领取前的次数。

| 字段 | SQLite 类型 | 约束与用途 |
|---|---|---|
| `id` | `TEXT` | 主键；UUID，创建时生成 |
| `task_type` | `TEXT` | 非空；P0 固定 `repo_enrich` |
| `object_key` | `TEXT` | 非空；小写 `owner/repo`，用于任务去重 |
| `repo_id` | `INTEGER` | 可空；GitHub 返回的仓库数字 id，查询成功后写入 |
| `account_id` | `INTEGER` | 可空；发起账号，外键 `accounts(id)`；系统触发任务可空 |
| `status` | `TEXT` | 非空且限于 `pending`、`processing`、`completed`、`failed_retryable`、`failed_permanent` |
| `attempt_count` | `INTEGER` | 非空，默认 0，范围 0–5 |
| `next_retry_at` | `TEXT` | 可空；仅 `failed_retryable` 有值 |
| `failure_type` | `TEXT` | 可空；仅失败状态有值，限 `not_found`、`rate_limited`、`network`、`upstream`、`other` |
| `claimed_at` | `TEXT` | 可空；最近一次进入 `processing` 的 UTC 时刻 |
| `result_json` | `TEXT` | 可空；成功回写所需的仓库基本资料 JSON |
| `last_error` | `TEXT` | 可空；清理后的短错误说明，不存认证头或完整响应 |
| `created_at` | `TEXT` | 非空；创建时刻 |
| `updated_at` | `TEXT` | 非空；每次状态或内容变更时更新 |

唯一约束：主键 `id`；部分唯一索引 `UNIQUE(task_type, object_key) WHERE status IN ('pending','processing','failed_retryable')`，保证同对象同类型至多一条待办、处理中或可重试任务。必须把所有 `failed_retryable` 纳入，不论 `next_retry_at` 是否已到；创建请求应复用原任务。普通索引 `(status, next_retry_at, created_at)` 支持领取及超时巡检；索引 `(account_id, created_at)` 支持按账号观察任务。实现应在 `openCenterDb()` 打开后以 `CREATE TABLE/INDEX IF NOT EXISTS` 迁移，不重建现有库。

### 状态机与字段写入

| 转移 | 触发者与条件 | 必须写入字段 |
|---|---|---|
| 新建 → `pending` | 服务器收到对未收录仓库的收藏；同对象同类型没有 `pending`、`processing` 或 `failed_retryable` 任务；若有则复用该任务（包括尚未到重试时间的 `failed_retryable`） | 仅不存在可复用任务时写新 `id`、`task_type`、小写 `object_key`、`account_id`、`status`、`attempt_count=0`、`created_at`、`updated_at`；其余空值 |
| `pending` → `processing` | Mac 请求领取；服务器按服务器时钟写入领取时间，在事务中选一条到期任务并原子条件更新，更新行数为 1 才算领取成功 | `status`、`claimed_at=server_now`、`updated_at=server_now` |
| `failed_retryable` → `processing` | Mac 请求领取；服务器判断 `next_retry_at <= server_now`，同上原子认领 | `status`、`claimed_at=server_now`、`updated_at=server_now`；清空旧 `next_retry_at`，保留 `attempt_count` 以累计次数 |
| `processing` → `completed` | Mac 成功取回资料；服务器验证任务仍为 processing 后，在服务器写锁内原子更新增量索引，再以数据库事务更新任务结果和状态 | `repo_id`、`result_json`、`status`、清空失败字段及 `next_retry_at`、`updated_at` |
| `processing` → `failed_retryable` | Mac 回报临时故障且尚有重试次数；服务器按服务器时钟计算退避时间 | `status`、`failure_type`、`last_error`、`attempt_count + 1`、按退避算出的 `next_retry_at`、`updated_at=server_now` |
| `processing` → `failed_permanent` | Mac 回报明确 404 或永久性其他错误；或服务器记录的临时失败次数达到 5 | `status`、`failure_type`、`last_error`、`attempt_count`、清空 `next_retry_at`、`updated_at=server_now` |
| 超时的 `processing` → `pending` | 服务器在 `enrich-claim` 或健康检查统计任务时发现 `claimed_at` 超过 30 分钟；视为执行器中断，不计失败次数 | `status='pending'`、清空 `claimed_at`、`updated_at=服务器当前时间` |
| `failed_permanent` → `pending` | 用户在收藏卡选择“手动重试”；服务器确认该账号拥有该仓库收藏 | `status='pending'`、`attempt_count=0`、清空失败字段、`next_retry_at`、`claimed_at`、`last_error`，更新 `updated_at`；复用原任务记录和 id |

完成任务不可自动转回活动状态。手动重试若已有同对象活动任务，复用该活动任务并关联收藏展示；不得另建并行任务。

### 失败分类与 GitHub 响应

| 结果 | 归类 | 处理 |
|---|---|---|
| HTTP 404 | `not_found` | 立即 `failed_permanent`；收藏卡显示“仓库不存在或不公开” |
| HTTP 403 或 429，且响应含 GitHub 限流证据（`X-RateLimit-Remaining: 0`、`Retry-After` 或 `X-RateLimit-Reset`） | `rate_limited` | 可重试；403/429 缺少明确限流头时归为 `other`，避免把权限错误误当限流 |
| 请求超时、DNS 失败、连接失败或连接重置 | `network` | 可重试；不解释为仓库不存在 |
| HTTP 500–599 | `upstream` | 可重试 |
| HTTP 200 但响应结构不合规、HTTP 400/401/403（无明确限流证据）、其他非 2xx | `other` | `failed_permanent`，记录简短原因；不得无限重试 |

**实现接口依据。** `src/web/repo-lookup.js` 已用 `GET https://api.github.com/repos/{owner}/{repo}`，10 秒超时；它用于换卡时的一次查询，并非补全任务执行器。P0-03 应复用其 GitHub URL、认证和超时约定，但新增任务调用层须将状态码、限流头与网络异常映射为上表分类。GitHub 响应正文不得原样写进任务表。

### 退避与 processing 超时

可重试失败次数达到 1–5 时，分别等待 15 分钟、1 小时、6 小时、24 小时、72 小时；`next_retry_at = failed_at + delay`。第五次仍失败，直接改为 `failed_permanent`，收藏卡显示“多次补全失败，可手动重试”。故障计数是任务级累计计数，不因一次重新领取而清零；只有明确的手动重试重置为 0。`not_found` 不进入退避。

`claimed_at` 由服务器领取任务时用服务器时钟写入。超时回收统一由服务器执行：`enrich-claim` 和健康检查统计任务时，都按服务器当前 UTC 时间，将 `claimed_at <= server_now - 30 minutes` 且仍为 processing 的任务条件更新回 pending，并清空 `claimed_at`。回收不计失败次数，也不依赖 Mac 时钟或 GitHub 连通性。

## 幂等规则

- 同一小写 `owner/repo`、同一 `task_type` 已有 pending、processing 或 `failed_retryable` 任务时一律复用原任务，不新建；`failed_retryable` 不论是否到 `next_retry_at` 都复用，并保留原任务 id 和失败次数。到重试时间后才可领取；唯一索引覆盖全部三种状态，避免并发请求建出重复任务。
- 收藏表的主键是 `(account_id, project_id, skill_path)`，`src/web/favorites.js` 使用 `INSERT OR IGNORE`，同一账号重复收藏不会新建第二条收藏。榜单外仓库完成解析前需由 P0-03 将数字 `repo_id` 解析后建立收藏对象；以 `(account_id, repo_id, skill_path='')` 去重，仓库名称仅作显示值。
- 回写以 GitHub 数字 `repo_id` 为稳定键覆盖同仓库基本资料。相同任务重复回写必须得到相同字段值；不得追加重复检索记录。`repo_id` 首次解析后同步写入任务和仓库资料。
- 任务状态及结果字段在 SQLite 事务中更新。增量索引是独立 JSON 文件，无法与 SQLite 共用事务；服务器锁内先原子覆盖增量记录，再提交任务结果，重复回写可按 `repo_id` 安全覆盖。只有两步均完成后才向 Mac 确认成功。

## Mac 运行窗口和巡检流程

`scripts/schedule.sh` 已安装的 `cn.github-tidings.update` 每天北京时间 09:00–23:45 每 15 分钟启动 `node bin/update.js --scheduled`；`src/update-steps.js` 决定每日完整更新是否到点。需在此既有叫醒点插入巡检：先巡检任务，再按现有逻辑判断每日更新是否到点。巡检不增加独立 launchd 任务，也不改变每日更新设置或一天一次规则。

巡检顺序：读取 Mac `data/remote.json`；无远端配置则记录“未配置服务器”并跳过；有配置时，经 SSH 先回收超时任务、领取最多 10 条到期任务；逐条以 GitHub 官方 API 查询；每条完成后经 SSH 回写；单任务失败按分类登记，不能阻塞当次后续任务；最后写入最近巡检时间。离线时不推进远端任务状态，任务留在服务器；恢复联网后的下次叫醒继续领取。处理条数上限 10 是单次耗时保护建议，待评审。

## 拉取与回写通道

现有通道：`bin/push.js` 调用 `src/remote/index.js` 的 `pushData()`；它用 rsync 将 Mac `data/` 增量推至 `${remote.ssh}:${remote.dir}/data/`，排除 `center.db`、`settings.json` 等，再 SSH 执行 `bash ${remote.dir}/scripts/server.sh apply`。`scripts/server.sh` 目前没有任务相关子命令，`apply` 只调用 `bin/picks.js --apply`。因此补全任务不能把 `center.db` 从 Mac 推上去，也不能把任务 JSON 当成现有通道。

建议沿用同一 SSH 参数（`src/remote/index.js` 的 `sshArgs`：专用 key、BatchMode、15 秒连接超时）新增以下接口：

| 动作 | 通道和格式 | 服务器责任 | 状态 |
|---|---|---|---|
| 领取 | **新增** `bash scripts/server.sh enrich-claim`；服务器 stdout 返回 JSON 数组，每项含任务字段及对象小写名；空队列返回 `[]` | 服务器事务中回收超时任务并原子领取最多 10 条，提交 `processing` 后输出结果 |
| 成功回写 | **新增** `bash scripts/server.sh enrich-complete`，stdin 接收一行 JSON：`{task_id, repo_id, result}` | 服务器校验任务状态、校验字段、事务内写仓库描述级记录与增量索引并将任务标为 completed；stdout 回 JSON 确认 |
| 失败回写 | **新增** `bash scripts/server.sh enrich-fail`，stdin 接收 `{task_id, failure_type, error}` | 服务器依统一退避规则更新任务状态并返回新状态和 `next_retry_at` |
| 手动重试 | **新增** 网站收藏卡操作；登录用户经现有收藏页面请求服务器本机处理，不经 Mac 文件推送 | 校验收藏归属，重置任务至 pending；返回任务状态 |

JSON 只允许仓库描述、topics、总 Star、最近推送时间和 GitHub id 等 PRD 7.3 要求的基本资料；不传原始响应、凭据或账号会话。SSH 子命令的具体参数解析可用 stdin/stdout，避免把 JSON 拼入 shell 命令行。领取与回写脚本必须以网站账号 `tidings` 执行，遵循 `scripts/server.sh` 现有 `runuser` 写库方式。所有任务通道均为新增，P0-03 需同时实现 Mac 客户端和服务端命令。

## 与每日更新的写入互斥

目前没有跨每日更新步骤与新巡检之间的通用写锁。`data/update-state.json`（`src/update-steps.js`）只记录每日更新的日期、开始/结束和失败步骤，不具备互斥能力；`src/web/center-db.js` 的 SQLite WAL 与 5 秒 busy timeout 只处理 SQLite 连接并发。

**两端写入清单及交集核对：**

| 流程 | Mac 本机写入 | 服务器写入 |
|---|---|---|
| 每日更新 | `data/` 下榜单、快照、项目资料、分类、周报、状态等每日数据；生成公共检索索引并准备推送 | rsync 推送公共数据至 incoming；`scripts/server.sh apply` 更新 `center.db` 的精选池并发布公共索引 |
| 补全巡检 | 最多写 `data/enrich-state.json`，只记录最近巡检时间和本机巡检结果 | 经 SSH 更新 `center.db` 的任务表及巡检时间记录；将仓库基本资料和可检索字段写入增量索引 |

Mac 侧文件写入集合不相交：每日更新写每日数据和待推送的公共索引；巡检只写 `data/enrich-state.json`，该文件必须加入 `src/remote/index.js` 的 `PUSH_EXCLUDE`，不得推送。巡检不得在 Mac 本机写每日更新使用的项目资料、公共索引或其他数据文件。每日更新运行期间，巡检照常经 SSH 处理任务。

服务器侧有一个明确的共享文件：`data/center.db`。每日更新的 `apply` 写精选池表；补全流程及网页收藏入口写 `repo_enrich_tasks` 表。SQLite WAL 与 `src/web/center-db.js` 配置的 5 秒 busy timeout 负责这些短数据库事务的串行化；遇到 `SQLITE_BUSY` 时本次操作失败并按可重试规则重试，不能把它当作任务完成。此数据库锁与公共/增量索引的文件锁分工不同，不把每日更新在 Mac 上的长步骤锁住。仓库基本资料与可检索字段保存在专用增量索引记录中，不写到 rsync 会覆盖的 `data/profiles/` 路径。

**服务器索引写入互斥：** rsync 不得直接覆盖正在被查询的公共索引。新增临时目标 `data/search-index-public.json.incoming`；每日推送先将新公共索引传到该临时文件。`scripts/server.sh apply` 完成精选池写库后，只在公共索引发布及 delta 清理这一小段取得新增排他锁 `data/server-data-write.lock`；`enrich-complete` 只在 delta 读改写这一小段取得同一把锁。领取、失败状态更新和健康检查的超时回收只写 SQLite，由 SQLite 事务串行化，不取得索引文件锁。建议通过 `flock` 对锁文件加排他锁，锁文件由 `tidings` 账号持有；Mac `PUSH_EXCLUDE` 必须排除该路径，避免同步碰锁文件。该锁不覆盖每日更新在 Mac 上的长步骤或 GitHub 查询。

`apply` 在锁内以同目录原子改名将 incoming 替换为 `search-index-public.json`，随后核对版本并清理已被公共索引覆盖的 delta 记录；完成后释放锁。`enrich-complete` 在锁内原子替换 delta 文件，并在 SQLite 事务内更新任务结果和状态。增量索引先写入、任务再标 completed；若中途失败，重复回写按 `repo_id` 覆盖并可安全重试。读取方不持锁，通过原子改名读取完整文件；公共索引先替换、delta 后清理，清理中断时重复记录由 `repo_id` 和 `updated_at` 合并，不会丢增量结果。服务器锁保护共享索引文件及相关数据库写入短区，不阻塞 Mac 侧领取等待之外的 GitHub 查询。

## 索引合并规则

索引分成两份，均为服务器文件，查询端在服务端按仓库数字 id 合并：

- 公共部分：**新增** `data/search-index-public.json`，只由 Mac 每日生成并通过现有 rsync 推送到 `data/search-index-public.json.incoming`；`scripts/server.sh apply` 持服务器索引锁后原子替换正式文件。
- 增量部分：**新增** `data/search-index-delta.json`，每项包含仓库基本资料及检索字段，只由服务器的补全任务写入；Mac rsync 排除该文件，永不覆盖它。
- 合并查询：按 `repo_id` 合并；只在一边存在时采用该项，两边都有时比较 `updated_at`，时间较新的版本胜出；相同时间优先公共部分。忽略缺少 `repo_id` 或 `updated_at` 的索引行并记错误，不以仓库名猜测同一性。
- 增量清理：一次公共索引替换后，服务器逐条核对 `repo_id` 与资料版本；只有公共索引包含该 id 且 `public.updated_at >= delta.updated_at` 才删除增量项。核对和写入原子执行；部分失败保留增量项。
- 增量记录写入完成资料后立即可检索。公共推送只触及公共文件，不更改收藏、任务、增量文件或 `center.db`。

## 可观察性

设置页“数据源”分区**新增**任务概览：排队数（pending + 到期可重试）、处理中数、失败数（两类 failed 状态分别列数）、最近巡检时间。服务器为真相源；Mac 每次巡检经新增 SSH 命令将 `last_inspected_at` 写入 `center.db` 的新增巡检状态记录，设置页读取服务器记录。`data/enrich-state.json` 只留本机诊断状态，不作为页面数据源。失败任务在收藏卡显示分类和可手动重试入口；任务表不暴露完整错误响应。

`bin/health.js` **新增**检查：服务器任务表中 `created_at` 超过 24 小时且状态不是 completed/failed_permanent 的任务数，非零时报告数量、最早建立时间和状态分布。当前 `bin/health.js` / `src/remote/health.js` 没有任务检查；需要新增服务器子命令提供统计 JSON。未配置 `data/remote.json` 时不做远程任务检查。

## 测试清单

以下是 P0-03 应新增的测试文件建议，文件名当前不存在；所有远程调用使用项目现有可注入 runner 风格的测试替身，不联网、不读真实账号或数据库。第六项专门覆盖 B0-03 验收的“每日更新推送后新收藏仓库仍能检索”。

| 情况 | 前置状态 | 动作 | 期望结果 | 测试文件 |
|---|---|---|---|---|
| Mac 在线 | 服务器有榜外仓库 pending 任务；Mac 配好 remote；处于运行窗口 | 调用一次巡检 | 任务完成，服务器任务为 completed；仓库资料与增量索引可见；收藏不变且可检索 | `test/enrich/online.test.js` |
| 每日更新进行中 | 每日更新正在运行并进入服务器 apply；服务器另有 pending 任务，apply 持有索引写锁 | 并行启动任务巡检；待巡检领取任务并取回 GitHub 结果后释放 apply 锁 | 巡检正常启动、领取和处理任务；仅冲突的增量索引回写等待锁，释放后完成；本机 `enrich-state.json` 与每日更新文件分离，任务不因每日更新被整轮跳过 | `test/enrich/during-update.test.js` |
| Mac 离线 | 服务器有 pending 任务；Mac SSH 连接失败 | 巡检一次，再恢复连接后巡检 | 离线时任务仍 pending、不误报 not_found、不丢收藏；恢复后正常完成 | `test/enrich/offline.test.js` |
| Mac 重启 | 有 `processing` 且 `claimed_at` 超过 30 分钟的任务 | 重启后首次巡检 | 超时任务回 pending 后可再次领取；不重复建收藏/索引；未超时任务不被抢领 | `test/enrich/restart.test.js` |
| 请求重复 | 同账号重复收藏同仓库；另有同对象 pending、processing 或未到重试时间的 failed_retryable 任务 | 重复提交收藏和建任务请求，并重复发送完成回写 | 收藏唯一；三种状态的任务均复用且保留原 id/失败次数；仓库资料按 repo_id 覆盖；查询只有一条结果 | `test/enrich/idempotency.test.js` |
| GitHub 临时失败 | processing 任务；GitHub 返回限流 429/带限流头 403、超时/连接失败或 5xx | 逐类触发失败并推进假时钟到退避时点 | 正确 failure_type 与等待时点；自动重试；第五次失败变 failed_permanent 并显示指定文字；不误判 not_found | `test/enrich/retry.test.js` |
| 每日推送后可检索 | 服务器增量索引已有新收藏仓库；Mac 生成不含该仓库的公共索引 | 跑一次每日数据推送与服务器 apply，再执行检索查询 | 公共索引被替换；delta 未被删或覆盖；同仓库新收藏仍在全站检索结果中 | `test/enrich/index-merge.test.js` |

另外应有单元测试覆盖每条状态转移、HTTP 分类边界、时区窗口、并发任务创建去重，以及服务器写锁竞争、SQLite busy 重试和索引原子替换。现有项目通过 `npm test` 运行全量测试；此 ADR 仅列计划，不表示这些测试已存在或通过。

## 与 PRD 7.4 的对照

| PRD 7.4 条目 | 本规格对应与差异 |
|---|---|
| 运行窗口、先巡检后判断每日更新 | 保持 09:00–23:45、每 15 分钟；`scripts/schedule.sh` 现有叫醒点先巡检，再走 `src/update-steps.js`；Mac 本机写入集合分离，每日更新运行中巡检照常启动和处理任务，只有服务器索引写入冲突等待短锁 |
| 任务字段 | 补充类型、对象键、账号、状态、次数、重试时间、失败类型、结果及创建/更新时间；另增 repo id、领取时间、错误摘要，满足幂等和超时恢复 |
| 状态 | 与 PRD 的五种状态一致；增加 `other` 失败分类字段值，不增加状态 |
| 失败分类 | 404 永久；限流、网络、5xx 可重试；补充其他响应的归类规则，403 无限流证据按 `other` 永久失败 |
| 重试次数与退避 | 保留 PRD 示例的 15 分钟、1 小时、6 小时，补为 24 小时、72 小时；解释为最多 5 次重试失败后永久失败，待评审确认 |
| processing 超时 | 保持超过 30 分钟退回 pending；服务器在领取和健康检查统计时按服务器时钟回收，避免跨机器时钟差异 |
| 幂等 | 同对象同类型的 pending、processing、failed_retryable（不论是否到重试时间）均复用原任务；部分唯一索引覆盖三种状态；另把收藏唯一性与 repo id 覆盖写具体化 |
| 结果回写 | 保持服务器资料与检索记录立即更新；资料和检索字段写入独立增量记录，锁内原子替换后再事务更新任务状态 |
| 索引合并 | 保持公共与增量分开、查询合并、较新为准、推送不覆盖增量；公共索引先推 incoming，再由服务器索引锁保护原子替换及 delta 清理；补全回写持同锁原子更新 delta |
| 可观察性 | 保持设置页队列计数、最近巡检、健康检查超过 24 小时提示；明确为新增数据与命令 |
| 验收 | 保留五种恢复场景，并增加每日推送后仍可检索、每日更新进行中巡检照常完成任务两项测试；具体测试文件是拟新增 |

PRD 未规定具体 SQLite 列名和索引、SSH 子命令/载荷、退避后两档间隔、每轮领取数量、服务器锁工具、索引文件名及“较新”的时间字段。本规格提出了实现建议，这些新增接口须在评审后作为 P0-03 的实现依据。

## 未决问题

1. **退避间隔**：采用 15 分钟、1 小时、6 小时、24 小时、72 小时，还是后两档改短？推荐当前五档；既保留 PRD 示例，也能跨夜恢复而不密集请求。
2. **单次领取上限**：每次最多 10 条，还是不设上限？推荐 10 条，避免单次 launchd 执行过长；若实际补全耗时高，应通过观测调整。
3. **服务器锁工具可用性**：推荐 `scripts/server.sh apply` 的公共索引发布/清理阶段与 `enrich-complete` 的 delta 更新共用 `data/server-data-write.lock`（`flock` 排他锁）；incoming 公共索引以同目录原子改名替换，之后才清理 delta。Mac 本机写入无需共享锁，因为巡检状态文件排除在 rsync 外，巡检不写每日更新的文件。P0-03 需先核对服务器有 `flock` 且 `tidings` 可持有锁文件；若无，应在实现前选定等效的服务器端原子互斥方式。
4. **收藏对象数字 id**：现有收藏表要求 `project_id INTEGER`，榜外仓库收藏流程需解析 GitHub id 才能满足现有主键模型。推荐收藏请求先保存待补全对象键与待补全标记，补全后再绑定正式 id；具体 schema 与页面行为由 P0-03 一并确定。
5. **公共/增量索引载体**：本规格建议 JSON 文件，但 PRD 只要求逻辑分区，不规定载体。推荐采用两个 JSON 文件以沿用现有 rsync 数据方式；若检索实现选择 SQLite，需保持同样的写入隔离与合并语义。

## 决策记录

本记录为 #76 实施规格草案，未获所有者或 ChatGPT 评审前不作为已定实现接口。
