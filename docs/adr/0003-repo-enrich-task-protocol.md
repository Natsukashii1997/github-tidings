# ADR 0003：补全任务协议

状态：**草案，待所有者或 ChatGPT 评审（#76）**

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
| `last_error` | `TEXT` | 可空；清理后的短错误说明，不存认证头或完整响应 |
| `created_at` | `TEXT` | 非空；创建时刻 |
| `updated_at` | `TEXT` | 非空；每次状态或内容变更时更新 |

唯一约束：主键 `id`；部分唯一索引 `UNIQUE(task_type, object_key) WHERE status IN ('pending','processing','failed_retryable')`，保证同对象同类型至多一条待办、处理中或可重试任务。必须把所有 `failed_retryable` 纳入，不论 `next_retry_at` 是否已到；创建请求应复用原任务。普通索引 `(status, next_retry_at, created_at)` 支持领取及超时巡检；索引 `(account_id, created_at)` 支持按首个发起账号观察任务。另新增 `favorite_pending` 表，结构如下：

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
| 新建 → `pending` | 服务器收到榜外仓库收藏；同对象同类型没有 `pending`、`processing` 或 `failed_retryable` 任务时建任务，否则复用；同一 SQLite 事务内为该账号新增一行 `favorite_pending` | 新任务写 `id`、`task_type`、小写 `object_key`、首个 `account_id`、`status`、`attempt_count=0`、`created_at`、`updated_at`；pending 收藏写账号、对象、空 `skill_path`、`task_id`、时间。`INSERT OR IGNORE` 按账号去重 |
| `pending` → `processing` | Mac 请求领取；服务器按服务器时钟写领取时间，在事务中原子领取；每次认领生成新的 UUID fencing token | `status`、`claimed_at=server_now`、`claim_token=new_uuid`、`updated_at=server_now` |
| `failed_retryable` → `processing` | Mac 请求领取；服务器判断 `next_retry_at <= server_now` 后原子认领并生成不同于上次的新 UUID | `status`、`claimed_at=server_now`、`claim_token=new_uuid`、`updated_at=server_now`；清空旧 `next_retry_at` |
| `processing` → `completed` | `enrich-complete` 携带的 task id、claim token 匹配当前 processing 任务；服务器在写锁内发布增量索引快照，并在 SQLite 事务内将关联的全部 pending 收藏转为正式收藏 | 写 `repo_id`、`result_json`、`status='completed'`、清空失败字段及 `next_retry_at`、更新时间；保留本次 `claim_token` 供完成回写幂等比对；迁移关联收藏并删除对应 pending 行 |
| `processing` → `failed_retryable` | `enrich-fail` 的 task id、claim token 匹配；失败属于可重试类别且本次是第 1–5 次可重试失败 | `status`、`failure_type`、`last_error`、`attempt_count + 1`、按退避算出的 `next_retry_at`、`updated_at=server_now`；清空 `claim_token`、`claimed_at` |
| `processing` → `failed_permanent` | 匹配的 `enrich-fail` 报 404/永久错误，或第 6 次可重试失败 | `status`、`failure_type`、`last_error`、（仅第 6 次可重试失败时）`attempt_count=6`、清空 `next_retry_at`、`claim_token`、`claimed_at`、更新时间 |
| 超时的 `processing` → `pending` | 服务器在 `enrich-claim` 或健康检查统计任务时发现 `claimed_at` 超过 30 分钟；视为执行器中断，不计失败次数 | `status='pending'`、清空 `claimed_at` 和 `claim_token`、`updated_at=服务器当前时间` |
| `failed_permanent` → `pending` | 用户在收藏卡选择“手动重试”；服务器确认该账号有指向此任务的 `favorite_pending` 行 | `status='pending'`、`attempt_count=0`、清空失败字段、`next_retry_at`、`claimed_at`、`claim_token`、`last_error`，更新 `updated_at`；复用原任务记录和 id |

### 完成回写判定

| 当前服务器任务 | 请求条件 | 服务器响应 |
|---|---|---|
| `processing` | `task_id` 和 `claim_token` 都匹配 | 正常执行回写 |
| `completed` | `claim_token`、`repo_id`、规范化后的结果内容都与已存值一致 | 返回“已完成”，作为幂等成功，不重复迁移收藏或产生重复索引记录 |
| `completed` | token 或结果内容不同 | 拒绝并报告回写冲突；不改任务、收藏或索引 |
| `pending` 或任一 `failed_*` | 任意；包括 token 不匹配 | 拒绝并返回“过期回写”；不改任何状态、收藏或索引 |

`enrich-fail` 仅接受当前为 processing 且 task id、claim token 匹配的请求；其他情况均返回“过期回写”，不改状态。完成后保留最后一次 `claim_token` 仅供上述幂等比对；超时回收、失败转移和手动重试都会清空它。任务完成不可自动转回活动状态。手动重试若已有同对象活动任务，复用该活动任务并关联收藏展示；不得另建并行任务。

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

- 同一小写 `owner/repo`、同一 `task_type` 已有 pending、processing 或 `failed_retryable` 任务时一律复用原任务；可重试任务无论是否到 `next_retry_at` 都保留原 task id 和失败次数。活动及可重试任务的唯一索引覆盖三种状态。
- **榜外收藏先持久化。** 现有 `src/web/favorites.js` 定义 favorites 的 `project_id INTEGER NOT NULL`，主键为 `(account_id, project_id, skill_path)`。现有项目资料把 GitHub 项目接口返回的 `info.id` 存为 `projectId`（`src/profiles/update.js`）；`src/ranking/github.js` 使用 GitHub 仓库接口读取项目资料，换卡查询 `src/web/repo-lookup.js` 也直接返回 GitHub 的 `r.id`。据此，`favorites.project_id` 是 GitHub 仓库数字 id。榜外收藏尚无该 id 时不能先写 favorites；服务器须在一个事务中建/复用任务并对该账号执行 `INSERT OR IGNORE` 写 `favorite_pending`。不同账号各有自己的 pending 行并指向同一任务。用户删除待补全收藏只删自己的 pending 行，任务继续运行，完成结果仍写入全站索引。
- 补全成功时，在同一 SQLite 事务中查出所有关联 pending 行，用 GitHub `repo_id` 写入现有 favorites 表（冲突按现有复合主键忽略），再删除这些 pending 行。收藏页连接 pending 行和任务状态，显示“待补全”“补全失败（分类）”或“可手动重试”。手动重试权限查 `favorite_pending` 中当前账号与任务的关联，不以任务表 `account_id` 代替。
- 任务表的 `account_id` 保留为首个发起账号，仅作观察字段；共享任务的授权关系由 `favorite_pending` 表达。
- 回写以 GitHub 数字 `repo_id` 为稳定键覆盖同仓库基本资料。相同任务重复回写必须得到相同字段值；不得追加重复检索记录。`repo_id` 首次解析后同步写入任务和仓库资料。
- 任务状态及结果字段在 SQLite 事务中更新。增量索引是独立 JSON 文件，无法与 SQLite 共用事务；服务器锁内先原子覆盖增量记录，再提交任务结果，重复回写可按 `repo_id` 安全覆盖。只有两步均完成后才向 Mac 确认成功。

## Mac 运行窗口和巡检流程

**现状核对：** `scripts/schedule.sh` 只有一个 launchd 定时任务，每 15 分钟启动 `node bin/update.js --scheduled`；`bin/update.js` 用 `spawnSync` 顺序跑每日更新各步，没有互斥锁。按本单给定的 launchd 单任务行为，每日更新没结束时不会另起同一任务的新叫醒进程，因而不能保证更新运行期间继续巡检。下列是新增的叫醒控制流程，不代表当前代码已实现。

保留一个 launchd 任务和现有 09:00–23:45 每 15 分钟窗口。将 `node bin/update.js --scheduled` 作为短时叫醒入口：先尝试取得 `data/enrich.lock` 并执行一次巡检，然后独立判断每日更新时间和当天是否已跑；到点且当天未跑过时，以脱离叫醒进程的独立子进程启动每日更新，叫醒进程随即退出。每日更新仍一天一次；`data/update.lock` 保证每日更新进程同时最多一个。子进程启动后必须再次核对当天状态，避免相邻叫醒同时判定到点后启动两份。

新增 `data/enrich.lock`、`data/update.lock` 均以 `O_EXCL` 原子创建，记录 PID 与开始时间。只有锁中记录的 PID 已不存在时才允许接管；PID 仍存活时，不论锁龄多久，都不接管、不启动新实例。巡检锁对应的进程仍存活时，本轮巡检跳过，并将诊断写入 `data/enrich-state.json`；每日更新锁对应的进程仍存活时，不启动第二个每日更新实例，并将诊断写入 `data/update-state.json`。锁龄超过 6 小时且 PID 仍存活时，`bin/health.js` 新增检查并报告锁类型、PID 和锁龄。

巡检处理最多 10 条到期任务（单轮上限是待评审的实现建议）。流程为：读取 Mac `data/remote.json`；无远端配置时记录诊断并返回；有配置时，经 SSH 回收超时任务并领取；逐条以 GitHub 官方 API 查询，再经 SSH 回写；最后写本机 `data/enrich-state.json`。每次 15 分钟叫醒都能独立启动新的短时巡检入口，不等待脱离运行的每日更新结束。

**独立错误边界（GT76-P1-06）：** 整次巡检包在 catch 边界内。SSH 不通或巡检发生任何未处理异常时，只写 `data/enrich-state.json` 的当前时间和错误摘要；不写远端任务状态、不分类为 `not_found`、不向叫醒入口抛出。叫醒入口随后仍判断每日更新时间并在到点时启动每日更新。下一次叫醒继续尝试巡检。只有 SSH 成功领取后 GitHub 明确返回 404，才归 `not_found`。

## 拉取与回写通道

现有通道：`bin/push.js` 调用 `src/remote/index.js` 的 `pushData()`；它用 rsync 将 Mac `data/` 增量推至 `${remote.ssh}:${remote.dir}/data/`，排除 `center.db`、`settings.json` 等，再 SSH 执行 `bash ${remote.dir}/scripts/server.sh apply`。`scripts/server.sh` 目前没有任务相关子命令，`apply` 只调用 `bin/picks.js --apply`。因此补全任务不能把 `center.db` 从 Mac 推上去，也不能把任务 JSON 当成现有通道。

建议沿用同一 SSH 参数（`src/remote/index.js` 的 `sshArgs`：专用 key、BatchMode、15 秒连接超时）新增以下接口：

| 动作 | 通道和格式 | 服务器责任 | 状态 |
|---|---|---|---|
| 领取 | **新增** `bash scripts/server.sh enrich-claim`；服务器 stdout 返回 JSON 数组，每项含 `task_id`、`claim_token`、任务字段及小写对象名；空队列返回 `[]` | 服务器按服务器时钟回收超时任务，事务中最多领取 10 条，每条生成新的 UUID `claim_token` 并提交 processing |
| 成功回写 | **新增** `bash scripts/server.sh enrich-complete`，stdin 一行 JSON：`{task_id, claim_token, repo_id, result}` | 仅 token 匹配当前 processing 任务时发布增量版本并事务迁移 favorites；已完成且 token、repo_id、结果完全一致时返回幂等成功；其余按回写判定表拒绝 |
| 失败回写 | **新增** `bash scripts/server.sh enrich-fail`，stdin 一行 JSON：`{task_id, claim_token, failure_type, error}` | 必须匹配当前 processing 的 token；匹配才按退避更新状态，否则返回“过期回写”且不改状态 |
| 手动重试 | **新增** 网站收藏卡操作；登录用户经收藏页面请求服务器本机处理，不经 Mac 文件推送 | 校验 `favorite_pending` 中该账号到任务的关系，重置任务至 pending；返回任务状态 |
| 发布公共索引 | Mac 每日更新生成 `data/search-index-incoming/public.json`，随后写其 SHA-256 十六进制校验文件 `public.json.sha256`；现有 rsync 原样推送同路径，成功后既有 `pushData()` 才调用 apply | apply 持索引锁验证校验和及 JSON；有效时生成版本文件并原子换 manifest；无效时记录失败、保留原 manifest 和 delta，不清理数据 |

JSON 只允许仓库描述、topics、总 Star、最近推送时间、GitHub 数字 id 和 `fetched_at` 等 PRD 7.3 要求的基本资料；不传原始响应、凭据或账号会话。SSH 子命令的 JSON 用 stdin/stdout 传输，不拼进 shell 命令行。领取与回写脚本必须以网站账号 `tidings` 执行，遵循 `scripts/server.sh` 现有 `runuser` 写库方式。`favorite_pending` 插入和 favorites 迁移由服务器网站事务完成。所有任务通道及公共索引输入文件均为新增，P0-03 需同时实现 Mac 客户端和服务端命令。

## 与每日更新的写入互斥

`data/update-state.json`（`src/update-steps.js`）只记录每日更新日期、开始/结束和失败步骤，不是互斥锁。每日更新的单实例由下文新增 `data/update.lock` 保证；巡检由 `data/enrich.lock` 独立保证。

**两端写入清单及交集核对：**

| 流程 | Mac 本机写入 | 服务器写入 |
|---|---|---|
| 每日更新 | Mac `data/` 下榜单、快照、项目资料、分类、周报、状态等；生成 `data/search-index-incoming/public.json`，再写 `public.json.sha256` | rsync 推送公共数据和 incoming；`scripts/server.sh apply` 更新 `center.db` 精选池并发布公共索引版本 |
| 补全巡检 | 仅写本机 `data/enrich-state.json` 诊断时间和错误摘要；另创建/释放 `data/enrich.lock` | 经 SSH 读写 `center.db` 任务和 `favorite_pending` / favorites；更新版本化 delta 索引及 manifest |

Mac 本机的业务数据写入集合不相交：每日更新写每日数据及公共索引 incoming；巡检只写 `data/enrich-state.json`，不碰每日更新生成的榜单、快照、项目资料或索引输入。`src/remote/index.js` 的 `PUSH_EXCLUDE` 新增 `search-index/`、`enrich-state.json`、`server-data-write.lock`。其中 `search-index/` 是服务器独有的版本化索引目录，`enrich-state.json` 是 Mac 本机诊断文件，锁文件在服务器侧；三者都不得随 rsync 覆盖。rsync 不带 `--delete`，服务器独有文件不会被删除，但同名文件会被覆盖，故必须按上述路径排除。每日更新长步骤运行期间，叫醒进程仍可执行独立巡检。

服务器端 `data/center.db` 确实被两边使用：`apply` 写精选池表；补全和收藏网页写任务表、`favorite_pending` 及 favorites。SQLite WAL 与 `src/web/center-db.js` 的 5 秒 busy timeout 串行化短事务；忙时操作返回失败，重试时不得将未确认的任务标成完成。该数据库写入不使用 Mac 全程锁。仓库基本资料和检索字段存于专用版本化 delta 索引，不写入 rsync 会覆盖的 `data/profiles/`。

**服务器索引写入互斥：** 新增 `data/server-data-write.lock`，只由服务器 `apply` 的索引发布/清理阶段和 `enrich-complete` 的 delta 更新阶段持有。两者以 `flock` 获取排他锁，锁文件由 `tidings` 持有；Mac rsync 排除该文件及整个 `search-index/` 目录。`apply` 的精选池 SQLite 事务和领取/失败/健康检查的 SQLite 操作由 WAL 及 busy timeout 序列化，不持索引文件锁。索引锁只覆盖服务器短写入段，不覆盖每日更新在 Mac 上的长步骤、巡检领取或 GitHub 查询。

每日更新只把公共 JSON 与 SHA-256 输入文件推到 `data/search-index-incoming/`。现有 `pushData()` 只有 rsync 成功后才调用 apply；若 rsync 失败，不运行 apply。apply 在持锁后先读取同目录 JSON 与校验文件，核对 SHA-256 并确认 JSON 可解析；任一校验失败时记录失败、保留当前 manifest 和所有 delta，不发布也不清理。校验通过后，将公共输入写成新版本文件，再在同目录临时文件中生成新 manifest，以原子改名替换 `manifest.json`。随后可以生成一个新 delta 版本清理已被新公共索引覆盖的记录，再原子替换 manifest 指向新 delta；绝不原地修改任何版本索引文件。每次 manifest 替换都在锁内完成。

`enrich-complete` 在同一把锁内从当前 manifest 读取 delta，按 `repo_id` 覆盖该仓库资料/检索项，写出新 delta 版本，再原子替换 manifest。随后在 SQLite 事务中迁移全部 `favorite_pending` 行并将任务标 completed。若 SQLite 事务失败，旧任务状态和 pending 收藏仍在；按原 claim token 重放相同结果是安全的。

## 索引合并规则

服务器 `data/search-index/` 内保存不可变的版本文件：`public-<版本>.json`、`delta-<版本>.json`，以及指向当前配对的 `manifest.json`。manifest 格式为 JSON，至少含 `public: {file, version}`、`delta: {file, version}` 和两份文件的版本号。任何读取方先读一次 manifest，再按其中两个文件名读取公共和增量索引；两份文件由同一个 manifest 配对，查询无需持锁。若 manifest 指向的文件意外缺失，查询重新读取一次 manifest 并用新指针重试，不混读两代文件。

- 公共输入：Mac 每日更新只写 `data/search-index-incoming/public.json`，写完后再写 `public.json.sha256`（原始 JSON 字节的 SHA-256 十六进制值）。rsync 原样推送这两个路径。`search-index/` 目录由服务器独占，必须在 `PUSH_EXCLUDE` 排除。
- 公共发布：`scripts/server.sh apply` 持服务器索引锁校验 checksum 和 JSON。成功时写出新的 `public-<版本>.json`，manifest 改指向它；校验失败则记录错误，原 manifest 保持不变，不清理 delta。版本文件完整落盘后才可更新 manifest。
- 增量写入与清理：`enrich-complete` 和公共索引清理都生成新的 `delta-<版本>.json`；写完后才通过原子替换 manifest 发布，绝不原地删改现有 delta 文件。清理仅在公共索引含该 `repo_id` 且公共记录更新时可移除较旧 delta 项。
- 一致性与保留：manifest 是一组索引快照的唯一入口。写入方在服务器锁内写齐新版本文件，最后以同目录原子改名替换 manifest。版本文件至少保留当前版本和上一版；被替换下来的文件只有在距替换时间超过 10 分钟后才可删除。不能用单文件原子改名推断两份索引不会跨代混读。
- 合并：按 `repo_id` 合并；只有一边存在时取该项，两边都有时比较 `fetched_at`，较新的胜出；相同时间优先公共部分。`fetched_at` 统一表示该仓库资料从 GitHub 成功取回的时间：公共索引取每日更新实际抓取时间，delta 取补全任务查询时间；不使用文件生成或 manifest 发布时间。缺少 id 或 `fetched_at` 的项记错误并跳过，不用仓库名推断同一性。
- 旧版本清理：每次发布后可清理已被替换超过 10 分钟的版本文件，但必须至少保留当前及上一版。公共索引替换、delta 更新和 delta 清理都通过写新版本再切换 manifest 实现。
- 公共推送不会触及服务器独有的 `data/search-index/` 版本目录或 `center.db`；新增公开索引入口校验失败时旧 manifest 继续服务。

## 可观察性

设置页“数据源”分区**新增**任务概览：排队数（pending + 到期可重试）、处理中数、失败数（两类 failed 状态分别列数）、最近巡检时间。服务器为真相源；Mac 每次巡检经新增 SSH 命令将 `last_inspected_at` 写入 `center.db` 的新增巡检状态记录，设置页读取服务器记录。`data/enrich-state.json` 只留本机诊断状态，不作为页面数据源。失败任务在收藏卡显示分类和可手动重试入口；任务表不暴露完整错误响应。

`bin/health.js` **新增**检查：服务器任务表中 `created_at` 超过 24 小时且状态不是 completed/failed_permanent 的任务数，非零时报告数量、最早建立时间和状态分布。当前 `bin/health.js` / `src/remote/health.js` 没有任务检查；需要新增服务器子命令提供统计 JSON。未配置 `data/remote.json` 时不做远程任务检查。

`bin/health.js` 另**新增**本机锁检查：`data/update.lock` 或 `data/enrich.lock` 的记录 PID 仍存活且锁龄超过 6 小时时，报告锁类型、PID、开始时间和锁龄。锁年龄本身不触发接管；PID 存活的锁始终阻止相应的新实例。

## 测试清单

以下是 P0-03 应新增的测试文件建议，文件名当前不存在；所有远程调用使用项目现有可注入 runner 风格的测试替身，不联网、不读真实账号或数据库。第六项专门覆盖 B0-03 验收的“每日更新推送后新收藏仓库仍能检索”。

| 情况 | 前置状态 | 动作 | 期望结果 | 测试文件 |
|---|---|---|---|---|
| Mac 在线 | 有榜外仓库 pending，Mac 已配置 remote | 叫醒一次并成功调用 GitHub | claim token 与任务同返；完成后任务、增量索引和所有关联收藏都更新 | `test/enrich/online.test.js` |
| 每日更新进行中 | 每日更新子进程持有 `data/update.lock`；服务器有 pending 任务 | 再触发一次短时叫醒入口 | 叫醒进程不受更新子进程阻塞，巡检取得 `data/enrich.lock` 并领取、处理、完成任务；不会再起第二个每日更新进程 | `test/enrich/during-update.test.js` |
| 本机锁与超时诊断 | `data/update.lock` 或 `data/enrich.lock` 中的 PID 仍存活；锁龄分别处于未超过和已超过 6 小时 | 再次请求启动相应流程，并运行 `bin/health.js` | 两种锁龄下都不接管且不启动重复实例；巡检锁诊断写入 `data/enrich-state.json`，每日更新锁诊断写入 `data/update-state.json`；锁龄超过 6 小时由健康检查报告。另验证 PID 已不存在时允许接管 | `test/enrich/lock.test.js` |
| Mac 离线 | SSH 连接失败；每日更新设置已到点且当天未跑 | 运行叫醒入口 | 只记 `enrich-state.json` 时间/错误摘要；远端任务不变、不报 not_found；每日更新时间判断仍执行并启动脱离子进程 | `test/enrich/offline.test.js` |
| Mac 重启及旧执行器迟到 | Mac-1 的任务 processing 超过 30 分钟；服务器已回收并由 Mac-2 以新 token 重新领取 | 先后提交 Mac-1 的 enrich-complete 和 enrich-fail，再由 Mac-2 正常提交 | 两个旧请求均返回“过期回写”，不改状态/索引/收藏；Mac-2 仍可完成任务 | `test/enrich/fencing.test.js` |
| 请求重复及收藏持久化 | 两个账号收藏同一榜外仓库；已有同对象 pending、processing 或 failed_retryable；也有 completed 任务 | 重复收藏、重复建任务；完成后重复提交相同完成回写，再提交不同内容 | 每账号一条 favorite_pending，共享一个任务；完成迁移到 favorites；同 token/repo_id/结果返回幂等成功，不同内容冲突；其它状态/token 不匹配返回过期回写 | `test/enrich/idempotency.test.js` |
| 收藏数字 id | 使用 GitHub 仓库接口返回的整数 `id` 建资料 | 完成收藏迁移 | favorites.project_id 等于该 GitHub 数字 id；符合现有 favorites 主键，无名字字符串代替 | `test/enrich/favorite-promotion.test.js` |
| GitHub 临时失败 | processing 任务；依次使用假响应和假时钟 | 覆盖限流、网络、5xx、退避第 1–5 次及可重试失败第 6 次；另测 403 + `X-RateLimit-Reset` + `X-RateLimit-Remaining > 0` | 限流只认 Remaining=0、Retry-After 或明确 secondary rate limit；指定 403 反例归 other；等待依次为 15 分钟、1 小时、6 小时、24 小时、72 小时，第六次失败才永久失败 | `test/enrich/retry.test.js` |
| 每日推送后可检索 | delta 中有仓库 A，待推公共索引也有 A 且版本更新 | rsync 后 apply 发布公共索引并清理旧 delta，再查询 | 查询仍通过同一 manifest 读取一对文件，A 可检索 | `test/enrich/index-merge.test.js` |
| manifest 读快照竞态 | 查询读完旧 manifest（公共索引无 A、delta 有 A），写入方准备发布包含 A 的公共版本并清理 delta | 在查询读两份索引文件之间暂停，完成公共发布和 delta 清理，再恢复查询 | 旧 manifest 指向的旧公共和旧 delta 版本至少保留 10 分钟，查询读到旧配对仍找到 A；新查询读新配对也找到 A | `test/enrich/index-snapshot.test.js` |
| incoming 校验失败 | 当前 manifest 指向有效旧索引；incoming JSON 与 sha256 不匹配，或 JSON 格式错误 | 运行服务器 apply | 报发布失败；manifest、当前索引和 delta 不变，旧索引继续服务 | `test/enrich/index-input.test.js` |

另外应有单元测试覆盖每条状态转移、超时清 token、重复失败回写、manifest 原子切换/旧版本清理、锁竞争和 PID 不存在时的锁接管、SQLite busy 重试。此表中的测试文件是 P0-03 拟新增内容，不表示它们当前存在或已通过。

## 与 PRD 7.4 的对照

| PRD 7.4 条目 | 本规格对应与差异 |
|---|---|
| 运行窗口、先巡检后判断每日更新 | 保持 09:00–23:45、每 15 分钟；当前 `scripts/schedule.sh` 只有一个叫醒任务，直接启动顺序执行更新的 `bin/update.js`，任务运行期间不会再启动叫醒。新增短时叫醒入口先巡检，再判断每日更新是否到点；每日更新以脱离进程启动。Mac 本机写入集合分离，每日更新运行中巡检照常启动和处理任务；服务器索引写入冲突等待短锁 |
| 任务字段 | 补充类型、对象键、账号、状态、次数、重试时间、失败类型、结果及创建/更新时间；另增 repo id、领取时间、错误摘要，满足幂等和超时恢复 |
| 状态 | 与 PRD 的五种状态一致；增加 `other` 失败分类字段值，不增加状态 |
| 失败分类 | 404 永久；限流、网络、5xx 可重试；补充其他响应的归类规则，403 无限流证据按 `other` 永久失败 |
| 重试次数与退避 | 保留 PRD 示例的 15 分钟、1 小时、6 小时，补为 24 小时、72 小时；允许 5 次重试，第 6 次可重试失败才永久失败。PRD 未定义尝试次数上限，具体次数为本规格补充 |
| processing 超时 | 保持超过 30 分钟退回 pending；服务器在领取和健康检查统计时按服务器时钟回收，避免跨机器时钟差异 |
| 幂等 | 同对象同类型的 pending、processing、failed_retryable（不论是否到重试时间）均复用原任务；部分唯一索引覆盖三种状态；另把收藏唯一性与 repo id 覆盖写具体化 |
| 结果回写 | 保持服务器资料与检索记录立即更新；资料和检索字段写入独立增量记录，锁内原子替换后再事务更新任务状态 |
| 索引合并 | 保持公共与增量分开、查询合并、较新为准、推送不覆盖增量；公共索引先推 incoming 及 SHA-256，再由服务器索引锁写版本化文件、原子替换 manifest 并发布 delta 清理版本；补全回写持同锁发布新 delta 版本。查询先读一次 manifest，再读其配对文件，旧版本至少保留 10 分钟 |
| 可观察性 | 保持设置页队列计数、最近巡检、健康检查超过 24 小时提示；明确为新增数据与命令 |
| 验收 | 保留五种恢复场景，并增加每日推送后仍可检索、每日更新进行中巡检照常完成任务两项测试；具体测试文件是拟新增 |

PRD 未规定具体 SQLite 列名和索引、SSH 子命令/载荷、退避后两档间隔、每轮领取数量、服务器锁工具、索引文件名及“较新”的时间字段。本规格已补充这些实现细节；其中服务器 `flock` 可用性和 `tidings` 账号的锁文件权限仍待 P0-03 前核实。

## 未决问题

1. **服务器锁工具与权限**：P0-03 前核实服务器有 `flock` 且 `tidings` 可持有 `data/server-data-write.lock`。若任一条件不成立，需在实现前选定等效的服务器端互斥方式。当前还没有服务器环境证据。

## 决策记录

本记录为 #76 实施规格草案，未获所有者或 ChatGPT 评审前不作为已定实现接口。
