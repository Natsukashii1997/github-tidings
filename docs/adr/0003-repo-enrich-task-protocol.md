# ADR 0003：补全任务协议

状态：**已通过 ChatGPT 工程审查（PR #120，2026-12-07，5 轮）；作为 P0-03 的实施依据**

## 背景与范围

服务器不能连接 GitHub；榜单外仓库由服务器接收收藏并建补全任务，Mac 在可运行时段领取任务、查询 GitHub、回写资料。本文把 P0 的 `repo_enrich` 任务和数据同步约定到可供 P0-03 实现的程度。本文只定义协议，不代表相关功能已实现。

PRD 7.4 已定：与每日更新解耦；Mac 每 15 分钟巡检；09:00–23:45（北京时间）运行；任务状态、失败分类、超时恢复、幂等、回写与索引合并要求见 PRD 7.4。下文补齐实现字段、传输格式、重试时点、互斥和测试边界。

代码现状（本轮核对）：`src/remote/index.js` 的 `pushData()` 用 `/usr/bin/rsync -rtz`，不带 `--delete`，按相对路径推送 Mac `data/`，现有 `PUSH_EXCLUDE` 为 runs/、logs/、backups/、center.db、center.db-*、settings.json、update-state.json、remote.json、*.tmp；rsync 成功后才 SSH 调用 `scripts/server.sh apply`。SSH 使用 BatchMode 和 15 秒连接超时。`scripts/schedule.sh` 只安装一个 `cn.github-tidings.update` 定时任务，每 15 分钟启动 `node bin/update.js --scheduled`；`bin/update.js` 在同一进程中用 `spawnSync` 顺序执行每日更新步骤，没有单实例锁。`src/web/center-db.js` 为服务器库启用 SQLite WAL 和 5 秒 busy timeout。`src/web/favorites.js` 当前 favorites 表以 `(account_id, project_id, skill_path)` 为主键，`project_id` 是 `INTEGER NOT NULL`。以下新增命令、表、文件及锁均标为“新增”，不是现有接口。

## 任务表结构

新表名 `repo_enrich_tasks`（小写，存放于服务器 `data/center.db`）。时间字段统一存 UTC ISO 8601 文本，比较时按 UTC 时间解析；`attempt_count` 是已发生的可重试失败次数，不含首次领取前的次数。

| 字段 | SQLite 类型 | 约束与用途 |
|---|---|---|
| `id` | `TEXT` | 主键；UUID，创建时生成 |
| `task_type` | `TEXT` | 非空；P0 固定 `repo_enrich` |
| `object_key` | `TEXT` | 非空；小写 `owner/repo`，用于任务去重 |
| `repo_id` | `INTEGER` | 可空；GitHub 返回的仓库数字 id，查询成功后写入 |
| `account_id` | `INTEGER` | 非空；首个发起账号，外键 `accounts(id)`；只作观察，不代表该账号独占任务，也不用于授权重试或结果回写 |
| `status` | `TEXT` | 非空且限于 `pending`、`processing`、`completed`、`failed_retryable`、`failed_permanent` |
| `attempt_count` | `INTEGER` | 非空，默认 0，范围 0–6；只累计可重试失败 |
| `next_retry_at` | `TEXT` | 可空；仅 `failed_retryable` 有值 |
| `failure_type` | `TEXT` | 可空；仅失败状态有值，限 `not_found`、`rate_limited`、`network`、`upstream`、`other` |
| `claimed_at` | `TEXT` | 可空；最近一次进入 `processing` 的 UTC 时刻 |
| `claim_token` | `TEXT` | 可空；每次领取生成的新 UUID；领取中和已完成时保留，超时回收或失败时清空 |
| `result_json` | `TEXT` | 可空；成功回写所需的仓库基本资料 JSON |
| `result_hash` | `TEXT` | 可空；完成回写允许字段按字段名排序、缺失字段补 `null` 后序列化所得内容的 SHA-256 十六进制摘要 |
| `last_error` | `TEXT` | 可空；清理后的短错误说明，不存认证头或完整响应 |
| `created_at` | `TEXT` | 非空；创建时刻 |
| `updated_at` | `TEXT` | 非空；每次状态或内容变更时更新 |

唯一约束：主键 `id`；部分唯一索引 `UNIQUE(task_type, object_key) WHERE status <> 'completed'`，确保同对象同类型最多一条未完成任务，涵盖 `pending`、`processing`、`failed_retryable`、`failed_permanent`。收藏请求遇到永久失败任务时复用并重置；遇到已完成且已有 `repo_id` 的任务则直接建正式收藏，不建新任务。普通索引 `(status, next_retry_at, created_at)` 支持领取及超时巡检；索引 `(account_id, created_at)` 支持按首个发起账号观察任务。另新增 `favorite_pending` 表，结构如下：

| 字段 | SQLite 类型 | 约束与用途 |
|---|---|---|
| `account_id` | `INTEGER` | 非空，外键 `accounts(id)` |
| `object_key` | `TEXT` | 非空，小写 `owner/repo` |
| `skill_path` | `TEXT` | 非空，默认空字符串；榜外仓库初始收藏整仓库 |
| `task_id` | `TEXT` | 非空，外键 `repo_enrich_tasks(id)` |
| `created_at` | `TEXT` | 非空，UTC ISO 8601 |

主键为 `(account_id, object_key, skill_path)`。任务表及该表都通过 `CREATE TABLE/INDEX IF NOT EXISTS` 增量迁移，不重建现有库。

### 状态机与字段写入

| 转移 | 触发者与条件 | 必须写入字段 |
|---|---|---|
| 新建 → `pending` 或复用未完成任务 | 服务器收到榜外仓库收藏；同对象同类型无任务时新建；已有 `pending`、`processing` 或 `failed_retryable` 时复用；已有 `failed_permanent` 时复用并重置；同一 SQLite 事务处理任务和收藏 | 新任务写 `id`、`task_type`、小写 `object_key`、首个 `account_id`、`status='pending'`、`attempt_count=0`、`created_at`、`updated_at`；永久失败任务重置为 pending 并清空失败字段、`next_retry_at`、`claim_token`、`claimed_at`、`last_error`；新账号的 pending 收藏写账号、对象、空 `skill_path`、`task_id`、时间。`INSERT OR IGNORE` 按账号去重 |
| 新收藏 → 正式收藏 | 服务器收到收藏请求；同对象同类型已有 completed 任务且 `repo_id` 非空 | 不建任务、不写 `favorite_pending`；在同一事务中以该 `repo_id` 向 favorites 执行 `INSERT OR IGNORE` |
| `pending` → `processing` | Mac 请求领取；服务器按服务器时钟写领取时间，在事务中原子领取；每次认领生成新的 UUID fencing token | `status`、`claimed_at=server_now`、`claim_token=new_uuid`、`updated_at=server_now` |
| `failed_retryable` → `processing` | Mac 请求领取；服务器判断 `next_retry_at <= server_now` 后原子认领并生成不同于上次的新 UUID | `status`、`claimed_at=server_now`、`claim_token=new_uuid`、`updated_at=server_now`；清空旧 `next_retry_at` |
| `processing` → `completed` | `enrich-complete` 依序取得服务器索引写锁、开启 SQLite `BEGIN IMMEDIATE`，并在事务内确认 task id、claim token、processing 状态匹配；验证后才发布索引和更新收藏/任务；COMMIT 错误按下文规则确定事务结果后才释放锁 | 写 delta 新版本并发布 manifest；迁移全部关联 pending 收藏；写 `repo_id`、`result_json`、`result_hash`、`status='completed'`，清空失败字段及 `next_retry_at`，更新时间；保留本次 `claim_token` 供完成回写幂等比对；最后提交事务 |
| `processing` → `failed_retryable` | `enrich-fail` 的 task id、claim token 匹配；失败属于可重试类别且本次是第 1–5 次可重试失败 | `status`、`failure_type`、`last_error`、`attempt_count + 1`、按退避算出的 `next_retry_at`、`updated_at=server_now`；清空 `claim_token`、`claimed_at` |
| `processing` → `failed_permanent` | 匹配的 `enrich-fail` 报 404/永久错误，或第 6 次可重试失败 | `status`、`failure_type`、`last_error`、（仅第 6 次可重试失败时）`attempt_count=6`、清空 `next_retry_at`、`claim_token`、`claimed_at`、更新时间 |
| 超时的 `processing` → `pending` | 服务器在 `enrich-claim` 或健康检查统计任务时，以 `BEGIN IMMEDIATE` 写事务发现 `claimed_at` 超过 30 分钟；回收更新与领取在同一写事务串行处理 | `status='pending'`、清空 `claimed_at` 和 `claim_token`、`updated_at=服务器当前时间` |
| `failed_permanent` → `pending` | 用户在收藏卡选择“手动重试”；服务器确认该账号有指向此任务的 `favorite_pending` 行 | `status='pending'`、`attempt_count=0`、清空失败字段、`next_retry_at`、`claimed_at`、`claim_token`、`last_error`，更新 `updated_at`；复用原任务记录和 id |

### 完成回写判定

| 当前服务器任务 | 请求条件 | 服务器响应 |
|---|---|---|
| `processing` | `task_id` 和 `claim_token` 都匹配 | 正常执行回写 |
| `completed` | `claim_token`、`repo_id` 和允许字段规范化结果的 SHA-256（`result_hash`）都与已存值一致 | 返回“已完成”，作为幂等成功，不重复迁移收藏或产生重复索引记录 |
| `completed` | token、`repo_id` 或规范化结果摘要不同 | 拒绝并报告回写冲突；不改任务、收藏或索引 |
| `pending` 或任一 `failed_*` | 任意；包括 token 不匹配 | 拒绝并返回“过期回写”；不改任何状态、收藏或索引 |

规范化结果仅取接口允许字段集合，按字段名排序序列化，缺失字段统一填为 `null`，以 UTF-8 字节计算 SHA-256 并存入 `result_hash`；重复完成请求使用相同规则计算摘要。`enrich-fail` 仅接受当前为 processing 且 task id、claim token 匹配的请求；其他情况均返回“过期回写”，不改状态。完成后保留最后一次 `claim_token` 仅供上述幂等比对；超时回收、失败转移和手动重试都会清空它。任务完成不可自动转回活动状态。同对象未完成任务唯一，因此手动重试直接重置该对象唯一的 `failed_permanent` 任务，不会与另一条活动任务并行。

### 失败分类与 GitHub 响应

| 结果 | 归类 | 处理 |
|---|---|---|
| HTTP 404 | `not_found` | 立即 `failed_permanent`；收藏卡显示“仓库不存在或不公开” |
| HTTP 403 或 429，且满足以下任一条件：`X-RateLimit-Remaining: 0`；有 `Retry-After`；响应错误信息明确写明 `secondary rate limit` | `rate_limited` | 可重试。除此之外的 403/429 归 `other` |
| 请求超时、DNS 失败、连接失败或连接重置 | `network` | 可重试；不解释为仓库不存在 |
| HTTP 500–599 | `upstream` | 可重试 |
| HTTP 200 但响应结构不合规、HTTP 400/401/403/429（无上述明确限流证据）、其他非 2xx | `other` | `failed_permanent`，记录简短原因；不得无限重试。特别是 403 带 `X-RateLimit-Reset` 且 `X-RateLimit-Remaining > 0` 时归 `other` |

**实现接口依据。** `src/web/repo-lookup.js` 已用 `GET https://api.github.com/repos/{owner}/{repo}`，10 秒超时；它用于换卡时的一次查询，并非补全任务执行器。P0-03 应复用其 GitHub URL、认证和超时约定，但新增任务调用层须将状态码、限流头与网络异常映射为上表分类。GitHub 响应正文不得原样写进任务表。

### 退避与 processing 超时

`attempt_count` 只累计可重试失败，首次领取前为 0。第 1–5 次可重试失败后，分别等待 15 分钟、1 小时、6 小时、24 小时、72 小时，再进入下一次领取；`next_retry_at = server_failed_at + delay`。允许最多 5 次重试：若第 6 次领取后仍发生可重试失败，将 `attempt_count` 记为 6 并转为 `failed_permanent`，收藏卡显示“多次补全失败，可手动重试”。手动重试才把计数归零。`not_found` 和其他永久失败不增加 `attempt_count`，也不进入退避。

`claimed_at` 由服务器领取任务时用服务器时钟写入。超时回收统一由服务器执行：`enrich-claim` 和健康检查统计任务时，都按服务器当前 UTC 时间，将 `claimed_at <= server_now - 30 minutes` 且仍为 processing 的任务条件更新回 pending，并清空 `claimed_at` 和 `claim_token`。回收不计失败次数，也不依赖 Mac 时钟或 GitHub 连通性。

## 幂等规则

- 同一小写 `owner/repo`、同一 `task_type` 最多一条 `status <> 'completed'` 的任务。已有 `pending`、`processing`、`failed_retryable` 时，新收藏复用原任务；已有 `failed_permanent` 时，新收藏在事务中复用并重置该任务为 pending，清零 `attempt_count` 并清空失败信息、`next_retry_at`、`claim_token`、`claimed_at`。唯一索引覆盖所有未完成状态。手动重试同样重置此唯一任务，不会另有同对象活动任务。
- **已完成仓库直接收藏。** 现有 `src/web/favorites.js` 定义 favorites 的 `project_id INTEGER NOT NULL`，主键为 `(account_id, project_id, skill_path)`。现有项目资料把 GitHub 项目接口返回的 `info.id` 存为 `projectId`（`src/profiles/update.js`）；`src/ranking/github.js` 使用 GitHub 仓库接口读取项目资料，换卡查询 `src/web/repo-lookup.js` 也直接返回 GitHub 的 `r.id`。据此，`favorites.project_id` 是 GitHub 仓库数字 id。榜外仓库已有 completed 任务且有 `repo_id` 时，收藏请求直接用该 id 写正式 favorites，不建任务也不写 `favorite_pending`。其余收藏请求在一个事务中建/复用任务并对该账号执行 `INSERT OR IGNORE` 写 `favorite_pending`。不同账号各有自己的 pending 行并指向同一任务。用户删除待补全收藏只删自己的 pending 行，任务继续运行，完成结果仍写入全站索引。
- 补全成功时，在同一 SQLite 事务中查出所有关联 pending 行，用 GitHub `repo_id` 写入现有 favorites 表（冲突按现有复合主键忽略），再删除这些 pending 行。收藏页连接 pending 行和任务状态，显示“待补全”“补全失败（分类）”或“可手动重试”。手动重试权限查 `favorite_pending` 中当前账号与任务的关联，不以任务表 `account_id` 代替。
- 任务表的 `account_id` 保留为首个发起账号，仅作观察字段；共享任务的授权关系由 `favorite_pending` 表达。
- 回写以 GitHub 数字 `repo_id` 为稳定键覆盖同仓库基本资料。相同任务重复回写必须得到相同字段值；不得追加重复检索记录。`repo_id` 首次解析后同步写入任务和仓库资料。
- `enrich-complete` 的 fencing 校验和副作用按同一串行区执行：先取得服务器索引写锁，再执行 SQLite `BEGIN IMMEDIATE`；在事务内条件校验 `status='processing'` 且 `claim_token` 匹配。不匹配就回滚、释放锁并返回过期回写，绝不发布 delta。匹配后写出 delta 新版本并原子替换 manifest，在同一事务内迁移 `favorite_pending`、更新任务为 completed 并写 `result_hash`，最后 COMMIT，再释放索引锁。
- 超时回收（`enrich-claim` 和健康检查）也在 `BEGIN IMMEDIATE` 写事务中执行条件更新。完成回写持有 SQLite 写事务期间，回收、领取及其他写事务只能等待现有 busy timeout；取锁失败时本次失败、下轮重试，不能绕过事务更新任务。
- delta 文件与 SQLite 不能组成跨介质事务。若 delta 新版本及 manifest 已发布、COMMIT 前进程崩溃，SQLite 会撤销未提交事务，任务仍为 processing 且原 token 仍有效；delta 中的结果来自当时有效 token。同一 token 重放时按 `repo_id` 覆盖相同结果。若任务后来被回收并由新执行器领取，新结果的 `fetched_at` 更新，按索引合并规则覆盖旧结果。
- **COMMIT 返回错误的处理（GT76-P1-10）。** 本协议要求 `enrich-claim`、`enrich-complete`、`enrich-fail` 每次 SSH 调用都由 `scripts/server.sh` 经 `runuser` 启动一个独立短命 Node 进程；不得放进网站常驻进程执行。`enrich-complete` 和 `enrich-fail` 每次各处理一条回写，`enrich-claim` 按接口表处理领取批次。当前 `scripts/server.sh` 尚无这些子命令；P0-03 新增命令须沿用其 `as_site "$NODE" ...` 的单次命令模式。`enrich-complete` 的索引锁 fd 和 `DatabaseSync` 连接均属于该 Node 进程，以下无法确认状态时由进程退出 fail-stop。

`src/web/center-db.js` 使用 Node 内置 `node:sqlite` 的 `DatabaseSync`，连接配置 5 秒 `busy_timeout`；事务状态通过 `db.isTransaction` 读取。COMMIT 重试的总时限固定为 10 秒，使用单调时钟计时；每次调用 COMMIT 前将本次 `busy_timeout` 设为不超过剩余总时限，防止累计等待超过 10 秒。若 COMMIT 报 `SQLITE_BUSY`（按 SQLite 错误 `errcode` 主码识别），只在该总时限内重试 COMMIT。重试成功则继续确认完成结果。其他 COMMIT 错误或重试超时后，读取 `db.isTransaction`：若为 true，执行 `ROLLBACK`；只有 ROLLBACK 成功且随后确认 `db.isTransaction === false`，才视为已回滚。ROLLBACK 成功且事务状态为 false，或 COMMIT 报错后 `db.isTransaction` 已为 false 时，都必须用新的、一次性 `db.prepare(...).get(...)` 查询重读任务行：只有 `completed` 且 `claim_token`、`result_hash` 与本次请求一致时按已提交处理并返回幂等成功，或 `processing` 且原 `claim_token` 不变时按已回滚处理并返回可重放的失败。任务行须在索引锁仍持有时确认，之后才可正常释放索引锁。

若事务状态读取失败、ROLLBACK 失败或任务行读不出/状态不符合上述两种结果，必须 fail-stop：向 stderr 和服务器日志写一行错误，然后立即 `process.exit(非零)`；不调用 `db.close()`，也不主动释放索引锁。进程退出时由内核关闭数据库和索引锁的文件描述符；WAL 中没有提交帧的事务不会因此变成已提交。Mac 将该次 SSH 调用视为失败，下次用原 token 重放或等待超时回收。

强制语句生命周期规则：`enrich-complete` 只使用会立即执行完毕的 `exec`、`run`、`get`、`all`；不得使用 `iterate()` 迭代器或 `SQLTagStore`。即使实现违反此约束，fail-stop 也不依赖语句是否结束：DatabaseSync.close() 返回成功或 `db.isOpen === false` 都不代表连接已实际销毁；完成回写路径不得依赖 `close()` 结束事务，状态无法确认时一律 fail-stop 退出进程。fail-stop 前的错误记录必须用同步写入（如 `fs.writeSync` 写 stderr 和服务器日志文件），因为 `process.exit()` 会截断尚未完成的异步输出；日志写没写成功都不影响退出，也不作为事务已回滚的依据。

已确认回滚时，任务仍为 processing 且原 token 不变；已发布的 delta 版本保留，因为结果来自当时有效 token。同 token 重放按 `repo_id` 覆盖同一结果，再完成收藏迁移和任务提交；如果确认任务已提交，则按 completed 与 `result_hash` 返回幂等成功，不重复迁移收藏。COMMIT 错误、重试次数及最终确认状态都写入服务器日志，不记录敏感响应内容。

## Mac 运行窗口和巡检流程

**现状核对：** `scripts/schedule.sh` 只有一个 launchd 定时任务，每 15 分钟启动 `node bin/update.js --scheduled`；`bin/update.js` 用 `spawnSync` 顺序跑每日更新各步，没有互斥锁。按本单给定的 launchd 单任务行为，每日更新没结束时不会另起同一任务的新叫醒进程，因而不能保证更新运行期间继续巡检。下列是新增的叫醒控制流程，不代表当前代码已实现。

保留一个 launchd 任务和现有 09:00–23:45 每 15 分钟窗口。将 `node bin/update.js --scheduled` 作为短时叫醒入口：先启动并等待一次独立巡检进程，再判断每日更新时间和当天是否已跑；到点且当天未跑过时，以脱离叫醒进程的方式直接启动 `node bin/update.js --run-daily`，不经 lockf 命令包装，叫醒进程随即退出。每日更新进程启动后先取得本机锁，再复核当天是否已跑，之后执行每日更新。每日更新仍一天一次，同一时刻只有一个实例。若每日更新进程取锁返回 75，由该工作进程写未启动诊断至 `data/update-state.json` 并退出；下次叫醒再判断。

**Mac 本机锁使用内核锁。** 每日更新和巡检工作进程在启动后的第一步，分别打开 `data/update.lock` 或 `data/enrich.lock`：`const fd = fs.openSync(lockPath, 'a')`。随后同步调用 `/usr/bin/lockf` 的文件描述符模式：`spawnSync('/usr/bin/lockf', ['-s', '-t', '0', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] })`。第三个子进程描述符 3 指向 Node 打开的同一文件描述；lockf 成功加锁后立即退出并返回 0，持有锁的是 Node 仍打开的 fd，直到该 Node 进程退出或崩溃（包括 `kill -9`）才由内核释放。返回 75 表示锁被占用：每日更新进程写未启动诊断至 `data/update-state.json` 并退出；巡检进程跳过本轮并写诊断到 `data/enrich-state.json`。Node 工作进程全程不关闭该 fd，也不主动传给后续子进程。每日更新步骤使用 `spawnSync` 启动的子进程默认不继承此 fd；它们不单独持锁，但每日更新父进程会等待各步骤结束，因此锁持续覆盖整轮每日更新。服务器端 `data/server-data-write.lock` 仍使用独立服务器锁方案。

巡检处理最多 10 条到期任务（单轮上限 10 条，P0-03 上线后按实际耗时观测调整）。流程为：读取 Mac `data/remote.json`；无远端配置时记录诊断并返回；有配置时，经 SSH 回收超时任务并领取；逐条以 GitHub 官方 API 查询，再经 SSH 回写；最后写本机 `data/enrich-state.json`。每次 15 分钟叫醒都能独立启动新的短时巡检入口，不等待脱离运行的每日更新结束。

**独立错误边界（GT76-P1-06）：** 整次巡检包在 catch 边界内。SSH 不通或巡检发生任何未处理异常时，只写 `data/enrich-state.json` 的当前时间和错误摘要；不写远端任务状态、不分类为 `not_found`、不向叫醒入口抛出。叫醒入口随后仍判断每日更新时间并在到点时启动每日更新。下一次叫醒继续尝试巡检。只有 SSH 成功领取后 GitHub 明确返回 404，才归 `not_found`。

## 拉取与回写通道

现有通道：`bin/push.js` 调用 `src/remote/index.js` 的 `pushData()`；它用 rsync 将 Mac `data/` 增量推至 `${remote.ssh}:${remote.dir}/data/`，排除 `center.db`、`settings.json` 等，再 SSH 执行 `bash ${remote.dir}/scripts/server.sh apply`。`scripts/server.sh` 目前没有任务相关子命令，`apply` 只调用 `bin/picks.js --apply`。因此补全任务不能把 `center.db` 从 Mac 推上去，也不能把任务 JSON 当成现有通道。

建议沿用同一 SSH 参数（`src/remote/index.js` 的 `sshArgs`：专用 key、BatchMode、15 秒连接超时）新增以下接口：

| 动作 | 通道和格式 | 服务器责任 | 状态 |
|---|---|---|---|
| 领取 | **新增** `bash scripts/server.sh enrich-claim`；服务器 stdout 返回 JSON 数组，每项含 `task_id`、`claim_token`、任务字段及小写对象名；空队列返回 `[]` | 以 `BEGIN IMMEDIATE` 开启单个写事务，按服务器时钟条件回收超时任务，再领取最多 10 条到期任务；每条生成新的 UUID `claim_token` 并在该事务提交 processing |
| 成功回写 | **新增** `bash scripts/server.sh enrich-complete`，stdin 一行 JSON：`{task_id, claim_token, repo_id, result}`；每次 SSH 调用由 `runuser` 启动一个独立短命 Node 进程，一次只处理一条回写，不得放进网站常驻进程 | 当前 `scripts/server.sh` 尚未实现此子命令；P0-03 须沿用 `as_site "$NODE" ...` 单次进程模式。先取服务器索引锁，再 `BEGIN IMMEDIATE` 并在事务内校验 processing 和 token；匹配后发布 delta/manifest、迁移收藏、写任务结果与摘要并提交。COMMIT 错误依上文在索引锁内重试、回滚并核对任务；无法确认时 fail-stop。已完成且令牌、repo_id、`result_hash` 一致时返回幂等成功；其余按回写判定表拒绝 |
| 失败回写 | **新增** `bash scripts/server.sh enrich-fail`，stdin 一行 JSON：`{task_id, claim_token, failure_type, error}` | 必须匹配当前 processing 的 token；匹配才按退避更新状态，否则返回“过期回写”且不改状态 |
| 新收藏及手动重试 | **新增** 网站收藏卡操作；登录用户经收藏页面请求服务器处理，不经 Mac 文件推送 | 同对象最多一条未完成任务；failed_permanent 被新收藏触发时复用并重置，写入新账号的 `favorite_pending`；已有 completed 且有 repo_id 时直接写 favorites。手动重试校验该账号的 pending 关联后重置唯一任务 |
| 发布公共索引 | Mac 每日更新生成 `data/search-index-incoming/public.json`，随后写其 SHA-256 十六进制校验文件 `public.json.sha256`；现有 rsync 原样推送同路径，成功后既有 `pushData()` 才调用 apply | apply 持索引锁验证校验和及 JSON；有效时生成版本文件并原子换 manifest；无效时记录失败、保留原 manifest 和 delta，不清理数据 |

JSON 只允许仓库描述、topics、总 Star、最近推送时间、GitHub 数字 id 和 `fetched_at` 等 PRD 7.3 要求的基本资料；不传原始响应、凭据或账号会话。SSH 子命令的 JSON 用 stdin/stdout 传输，不拼进 shell 命令行。领取与回写脚本必须以网站账号 `tidings` 执行，遵循 `scripts/server.sh` 现有 `runuser` 写库方式。`favorite_pending` 插入和 favorites 迁移由服务器网站事务完成。所有任务通道及公共索引输入文件均为新增，P0-03 需同时实现 Mac 客户端和服务端命令。

## 与每日更新的写入互斥

`data/update-state.json`（`src/update-steps.js`）记录每日更新日期、开始/结束和失败步骤，不是互斥锁；本规格要求另在每日更新仍被锁阻止启动时记录诊断。每日更新和巡检分别由 `/usr/bin/lockf` 在 `data/update.lock`、`data/enrich.lock` 上取得内核锁。

**两端写入清单及交集核对：**

| 流程 | Mac 本机写入 | 服务器写入 |
|---|---|---|
| 每日更新 | Mac `data/` 下榜单、快照、项目资料、分类、周报、状态等；生成 `data/search-index-incoming/public.json`，再写 `public.json.sha256` | rsync 推送公共数据和 incoming；`scripts/server.sh apply` 更新 `center.db` 精选池并发布公共索引版本 |
| 补全巡检 | 仅写本机 `data/enrich-state.json` 诊断时间和错误摘要；持有 `data/enrich.lock` 的打开文件描述符 | 经 SSH 读写 `center.db` 任务和 `favorite_pending` / favorites；更新版本化 delta 索引及 manifest |

Mac 本机的业务数据写入集合不相交：每日更新写每日数据及公共索引 incoming；巡检只写 `data/enrich-state.json`，不碰每日更新生成的榜单、快照、项目资料或索引输入。`src/remote/index.js` 的 `PUSH_EXCLUDE` 新增 `search-index/`、`enrich-state.json`、`update.lock`、`enrich.lock`、`server-data-write.lock`。其中 `search-index/` 是服务器独有的版本化索引目录，诊断文件和 Mac 锁文件不应推送，服务器锁文件也不得被覆盖。rsync 不带 `--delete`，服务器独有文件不会被删除，但同名文件会被覆盖，故必须按上述路径排除。叫醒入口只短暂等待巡检子进程；每日更新由脱离的子进程持有内核锁运行，后续叫醒仍可巡检。

服务器端 `data/center.db` 确实被两边使用：`apply` 写精选池表；补全和收藏网页写任务表、`favorite_pending` 及 favorites。SQLite WAL 与 `src/web/center-db.js` 的 5 秒 busy timeout 串行化短事务；忙时操作返回失败，重试时不得将未确认的任务标成完成。该数据库写入不使用 Mac 全程锁。仓库基本资料和检索字段存于专用版本化 delta 索引，不写入 rsync 会覆盖的 `data/profiles/`。

**服务器索引写入互斥：** 新增 `data/server-data-write.lock`，只由服务器 `apply` 的索引发布/清理阶段和 `enrich-complete` 的 delta 更新阶段持有。两者以 `flock` 获取排他锁，锁文件由 `tidings` 持有；Mac rsync 排除该文件及整个 `search-index/` 目录。`apply` 的精选池 SQLite 事务和领取/失败/健康检查的 SQLite 操作由 WAL 及 busy timeout 序列化，不持索引文件锁。索引锁只覆盖服务器短写入段，不覆盖每日更新在 Mac 上的长步骤、巡检领取或 GitHub 查询。

每日更新只把公共 JSON 与 SHA-256 输入文件推到 `data/search-index-incoming/`。现有 `pushData()` 只有 rsync 成功后才调用 apply；若 rsync 失败，不运行 apply。apply 在持锁后先读取同目录 JSON 与校验文件，核对 SHA-256 并确认 JSON 可解析；任一校验失败时记录失败、保留当前 manifest 和所有 delta，不发布也不清理。校验通过后，将公共输入写成新版本文件，再在同目录临时文件中生成新 manifest，以原子改名替换 `manifest.json`。随后可以生成一个新 delta 版本清理已被新公共索引覆盖的记录，再原子替换 manifest 指向新 delta；绝不原地修改任何版本索引文件。每次 manifest 替换都在锁内完成。

`enrich-complete` 严格按“服务器索引写锁 → SQLite `BEGIN IMMEDIATE` → 事务内校验状态与 token → 发布 delta 和 manifest → 迁移收藏并更新任务 → COMMIT → 确认事务结果 → 释放索引锁”执行。事务开始后，超时回收和其他 SQLite 写事务无法在 token 校验与提交之间插入；busy timeout 内无法取得写事务的调用失败并留待下轮重试。COMMIT 返回错误时按前文 GT76-P1-10 流程重试或回滚、确认任务状态并记服务器日志；状态确定前不得释放索引锁。若 manifest 发布后、COMMIT 前进程崩溃，SQLite 撤销未提交事务，任务保持原 processing 状态和 token，delta 已包含该有效 token 的结果；仅在原 token 仍有效时，重放才可按 `repo_id` 覆盖同一结果。若任务之后已被回收并由新执行器领取，新结果以较新的 `fetched_at` 胜出，旧结果不会反压。

## 索引合并规则

服务器 `data/search-index/` 内保存不可变的版本文件：`public-<版本>.json`、`delta-<版本>.json`，以及指向当前配对的 `manifest.json`。manifest 格式为 JSON，至少含 `public: {file, version}`、`delta: {file, version}` 和两份文件的版本号。任何读取方先读一次 manifest，再按其中两个文件名读取公共和增量索引；两份文件由同一个 manifest 配对，查询无需持锁。若 manifest 指向的文件意外缺失，查询重新读取一次 manifest 并用新指针重试，不混读两代文件。

- 公共输入：Mac 每日更新只写 `data/search-index-incoming/public.json`，写完后再写 `public.json.sha256`（原始 JSON 字节的 SHA-256 十六进制值）。rsync 原样推送这两个路径。`search-index/` 目录由服务器独占，必须在 `PUSH_EXCLUDE` 排除。
- 公共发布：`scripts/server.sh apply` 持服务器索引锁校验 checksum 和 JSON。成功时写出新的 `public-<版本>.json`，manifest 改指向它；校验失败则记录错误，原 manifest 保持不变，不清理 delta。版本文件完整落盘后才可更新 manifest。
- 增量写入与清理：`enrich-complete` 和公共索引清理都生成新的 `delta-<版本>.json`；写完后才通过原子替换 manifest 发布，绝不原地删改现有 delta 文件。清理仅在公共索引含该 `repo_id` 且公共记录更新时可移除较旧 delta 项。
- 一致性与保留：manifest 是一组索引快照的唯一入口。写入方在服务器锁内写齐新版本文件，最后以同目录原子改名替换 manifest。版本文件至少保留当前版本和上一版；清理器根据文件实际被 manifest 替换的时间计算宽限期，只能删除已被替换超过 10 分钟的文件，不能按版本号推算。不能用单文件原子改名推断两份索引不会跨代混读。
- 合并：按 `repo_id` 合并；只有一边存在时取该项，两边都有时比较 `fetched_at`，较新的胜出；相同时间优先公共部分。`fetched_at` 统一表示该仓库资料从 GitHub 成功取回的时间：公共索引取每日更新实际抓取时间，delta 取补全任务查询时间；不使用文件生成或 manifest 发布时间。缺少 id 或 `fetched_at` 的项记错误并跳过，不用仓库名推断同一性。
- 旧版本清理：每次发布后可清理已被替换超过 10 分钟的版本文件，但必须至少保留当前及上一版。公共索引替换、delta 更新和 delta 清理都通过写新版本再切换 manifest 实现。
- 公共推送不会触及服务器独有的 `data/search-index/` 版本目录或 `center.db`；新增公开索引入口校验失败时旧 manifest 继续服务。

## 可观察性

设置页“数据源”分区**新增**任务概览：排队数（pending + 到期可重试）、处理中数、失败数（两类 failed 状态分别列数）、最近巡检时间。服务器为真相源；Mac 每次巡检经新增 SSH 命令将 `last_inspected_at` 写入 `center.db` 的新增巡检状态记录，设置页读取服务器记录。`data/enrich-state.json` 只留本机诊断状态，不作为页面数据源。失败任务在收藏卡显示分类和可手动重试入口；任务表不暴露完整错误响应。

`bin/health.js` **新增**检查：服务器任务表中 `created_at` 超过 24 小时且状态不是 completed/failed_permanent 的任务数，非零时报告数量、最早建立时间和状态分布。当前 `bin/health.js` / `src/remote/health.js` 没有任务检查；需要新增服务器子命令提供统计 JSON。未配置 `data/remote.json` 时不做远程任务检查。

`bin/health.js` 另**新增**本机每日更新超时检查：读取 `data/update-state.json` 的开始时间，并用一次 `lockf -k -t 0 data/update.lock true` 非阻塞探测确认每日更新内核锁当前被持有；只有锁正被持有且运行时长超过 6 小时才报告开始时间和已运行时长。探测成功时该短命命令会短暂持有锁后立即释放；若每日更新恰在探测持锁时取锁失败，按退出码 75 处理，下次叫醒再试，不会产生双实例。此检查不把锁文件存在当成锁正被持有的证据，也不尝试中止更新或启动第二个实例。

## 测试清单

以下是 P0-03 应新增的测试文件建议，文件名当前不存在；所有远程调用使用项目现有可注入 runner 风格的测试替身，不联网、不读真实账号或数据库。第六项专门覆盖 B0-03 验收的“每日更新推送后新收藏仓库仍能检索”。

| 情况 | 前置状态 | 动作 | 期望结果 | 测试文件 |
|---|---|---|---|---|
| Mac 在线 | 有榜外仓库 pending，Mac 已配置 remote | 叫醒一次并成功调用 GitHub | claim token 与任务同返；完成后任务、增量索引和所有关联收藏都更新 | `test/enrich/online.test.js` |
| 每日更新进行中 | 每日更新子进程持有 `data/update.lock`；服务器有 pending 任务 | 再触发一次短时叫醒入口 | 叫醒进程不受更新子进程阻塞，巡检取得 `data/enrich.lock` 并领取、处理、完成任务；不会再起第二个每日更新进程 | `test/enrich/during-update.test.js` |
| 本机内核锁与每日更新超时 | 两个独立 Node 进程同时请求同一把 fd 锁；另有每日更新从 `update-state.json` 开始时间计算已运行超过 6 小时 | (1) 两个 Node 同时取锁；(2) kill -9 持锁 Node 后重试；(3) 另测 lockf 子进程退出或被杀；(4) 每日更新持锁时再次叫醒；最后运行 `bin/health.js` | (1) 仅一个 Node 成功，另一个以 75 退出且不影响持有者；(2) 内核立即释放锁，下一进程可取得；(3) 已取得锁的 Node 继续持锁；(4) 不启动第二个每日更新；超过 6 小时的每日更新由健康检查报告 | `test/enrich/lock.test.js` |
| 服务器进程链持锁 | 按最终部署方式经 `runuser`、`flock` 包装启动 Node 执行 enrich-complete | 在 Node 持有服务器索引锁时 fail-stop 退出；另测包装层正常退出 | 退出前其他进程拿不到索引锁；Node 退出后锁释放，不出现提前释放 | `test/enrich/server-lock-chain.test.js` |
| Mac 离线 | SSH 连接失败；每日更新设置已到点且当天未跑 | 运行叫醒入口 | 只记 `enrich-state.json` 时间/错误摘要；远端任务不变、不报 not_found；每日更新时间判断仍执行并启动脱离子进程 | `test/enrich/offline.test.js` |
| Mac 重启及旧执行器迟到 | Mac-1 的任务 processing 超过 30 分钟；服务器已回收并由 Mac-2 以新 token 重新领取 | 先后提交 Mac-1 的 enrich-complete 和 enrich-fail，再由 Mac-2 正常提交 | 两个旧请求均返回“过期回写”，不改状态/索引/收藏；Mac-2 仍可完成任务 | `test/enrich/fencing.test.js` |
| 请求重复及收藏持久化 | 两个账号收藏同一榜外仓库；已有同对象 pending、processing 或 failed_retryable；也有 completed 任务 | 重复收藏、重复建任务；完成后重复提交相同完成回写，再提交不同内容 | 每账号一条 favorite_pending，共享一个任务；完成迁移到 favorites；同 token/repo_id/结果返回幂等成功，不同内容冲突；其它状态/token 不匹配返回过期回写 | `test/enrich/idempotency.test.js` |
| 收藏数字 id 与永久失败后新收藏 | A 收藏 X，任务 T1 已 `failed_permanent`；B 随后收藏 X；GitHub 查询成功返回数字 id | B 的收藏触发 T1 重置并重新领取，补全成功 | T1 被复用，任务表中 X 只有一条任务；完成时 A、B 的 `favorite_pending` 都迁入 favorites，`project_id` 均为 GitHub 数字 id，且没有遗留 pending 行 | `test/enrich/favorite-promotion.test.js` |
| GitHub 临时失败 | processing 任务；依次使用假响应和假时钟 | 覆盖限流、网络、5xx、退避第 1–5 次及可重试失败第 6 次；另测 403 + `X-RateLimit-Reset` + `X-RateLimit-Remaining > 0` | 限流只认 Remaining=0、Retry-After 或明确 secondary rate limit；指定 403 反例归 other；等待依次为 15 分钟、1 小时、6 小时、24 小时、72 小时，第六次失败才永久失败 | `test/enrich/retry.test.js` |
| 每日推送后可检索 | delta 中有仓库 A，待推公共索引也有 A 且版本更新 | rsync 后 apply 发布公共索引并清理旧 delta，再查询 | 查询仍通过同一 manifest 读取一对文件，A 可检索 | `test/enrich/index-merge.test.js` |
| manifest 读快照竞态 | 查询读完 V0 manifest，已取得 V0 两份文件名；之后将连续发布 V1、V2 | 暂停查询读两份文件之间，连续完成两次独立发布，再恢复查询 | 查询仍读完 V0 的完整公共/增量配对；清理器按各文件实际被替换的时间计算 10 分钟宽限，不按版本号提前删除；新查询读 V2 配对 | `test/enrich/index-snapshot.test.js` |
| 完成回写 fencing、回收并发及 COMMIT 故障 | 单次 SSH 调用对应独立短命 Node 进程；Mac-1 持有 processing 任务的有效 token；在 token 校验后、manifest 替换前设置屏障；另准备 manifest 已发布后的 COMMIT 故障注入 | 同时触发超时回收和 Mac-2 领取；分别注入 SQLITE_BUSY 后在 10 秒总时限内 COMMIT 成功，以及非 BUSY COMMIT 错误；另保留一个未完成的 prepared statement（迭代器只读一半），注入非 BUSY COMMIT 错误和 ROLLBACK 失败；再用原 token 重放。另测 COMMIT 报错但事务实际已提交 | 回收/领取等待 Mac-1 提交后重试（任务已 completed，回收不生效），或 Mac-1 校验发现令牌已失效而不发布 delta。普通提交错误须在释放索引锁前确认事务结果；ROLLBACK 失败时进程非零退出且退出前不释放索引锁，另一进程在其退出前拿不到锁；退出后新连接看到 processing 和原 token。重放后仅有一条正确 delta 和一组正式收藏；实际已提交的路径重读任务行并按 `result_hash` 幂等成功 | `test/enrich/complete-fencing.test.js` |
| incoming 校验失败 | 当前 manifest 指向有效旧索引；incoming JSON 与 sha256 不匹配，或 JSON 格式错误 | 运行服务器 apply | 报发布失败；manifest、当前索引和 delta 不变，旧索引继续服务 | `test/enrich/index-input.test.js` |

另外应有单元测试覆盖每条状态转移、超时清 token、重复失败回写、manifest 原子切换/旧版本清理、内核锁竞争与进程退出后的自动释放、SQLite busy 重试。此表中的测试文件是 P0-03 拟新增内容，不表示它们当前存在或已通过。

## 与 PRD 7.4 的对照

| PRD 7.4 条目 | 本规格对应与差异 |
|---|---|
| 运行窗口、先巡检后判断每日更新 | 保持 09:00–23:45、每 15 分钟；当前 `scripts/schedule.sh` 只有一个叫醒任务，直接启动顺序执行更新的 `bin/update.js`，任务运行期间不会再启动叫醒。新增短时叫醒入口先巡检，再判断每日更新是否到点；每日更新以脱离进程启动，并由 macOS `lockf` 内核锁保证本机单实例。Mac 本机写入集合分离，每日更新运行中巡检照常启动和处理任务；服务器索引写入冲突等待短锁 |
| 任务字段 | 补充类型、对象键、账号、状态、次数、重试时间、失败类型、结果及创建/更新时间；另增 repo id、领取时间、错误摘要，满足幂等和超时恢复 |
| 状态 | 与 PRD 的五种状态一致；增加 `other` 失败分类字段值，不增加状态 |
| 失败分类 | 404 永久；限流、网络、5xx 可重试；补充其他响应的归类规则，403 无限流证据按 `other` 永久失败 |
| 重试次数与退避 | 保留 PRD 示例的 15 分钟、1 小时、6 小时，补为 24 小时、72 小时；允许 5 次重试，第 6 次可重试失败才永久失败。PRD 未定义尝试次数上限，具体次数为本规格补充 |
| processing 超时 | 保持超过 30 分钟退回 pending；服务器在领取和健康检查统计时按服务器时钟回收，避免跨机器时钟差异 |
| 幂等 | 每对象同类型最多一条未完成任务；pending、processing、failed_retryable 复用，failed_permanent 由新收藏触发重置；completed 且有 repo_id 时新收藏直接写正式 favorites。部分唯一索引覆盖全部未完成状态 |
| 结果回写 | 保持服务器资料与检索记录立即更新；先持服务器索引锁、再 BEGIN IMMEDIATE 并在事务内校验 token，之后发布 delta/manifest、迁移收藏并更新任务，最后提交；结果规范化摘要存入 `result_hash`。COMMIT 最多重试 10 秒；事务状态由 `node:sqlite` 的 `db.isTransaction` 与一次性任务查询确认。状态无法确认时独立 Node 命令 fail-stop，退出前记录 stderr/服务器日志，进程退出释放内核锁；不依赖 `DatabaseSync.close()` 结束事务 |
| 索引合并 | 保持公共与增量分开、查询合并、较新为准、推送不覆盖增量；公共索引先推 incoming 及 SHA-256，再由服务器索引锁写版本化文件、原子替换 manifest 并发布 delta 清理版本；补全回写持同锁发布新 delta 版本。查询先读一次 manifest，再读其配对文件，旧版本至少保留 10 分钟 |
| 可观察性 | 保持设置页队列计数、最近巡检、健康检查超过 24 小时提示；新增按 `update-state.json` 开始时间报告运行超过 6 小时的每日更新 |
| 验收 | 保留原恢复场景，并增加内核锁竞争/释放、永久失败任务重置、完成回写与超时回收并发、连续索引发布中的快照读取测试；具体测试文件是拟新增 |

PRD 未规定具体 SQLite 列名和索引、SSH 子命令/载荷、退避后两档间隔、每轮领取数量、服务器锁工具、索引文件名及“较新”的时间字段。本规格已补充这些实现细节；其中服务器 `flock` 可用性和 `tidings` 账号的锁文件权限仍待 P0-03 前核实。

## 未决问题

1. **服务器锁工具与权限**：P0-03 前核实服务器有 `flock` 且 `tidings` 可持有 `data/server-data-write.lock`。若任一条件不成立，需在实现前选定等效的服务器端互斥方式。当前还没有服务器环境证据。

## 决策记录

本规格经 ChatGPT 工程审查 5 轮通过（PR #120，2026-12-07，受审版本 25aebf1），作为 P0-03 的实施依据；P0-03 须落实独立短命进程、本机与服务器锁的生命周期、fail-stop 约束，不得自行简化。服务器 `flock` 可用性与 `tidings` 锁文件权限仍待 P0-03 前核实。
