-- 表结构定义。字段说明见各字段行尾，表级与索引说明就近标注。

-- GitHub 账号与 PAT。
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  github_login TEXT,
  token_encrypted TEXT NOT NULL,           -- AES-GCM 加密的 PAT
  token_fingerprint TEXT NOT NULL,         -- 脱敏指纹（****尾 4 位）
  status TEXT NOT NULL DEFAULT 'unknown',  -- ok / invalid / unknown；由 PAT 验证与触发 401 时自动标记
  last_verified_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- GitHub Actions 定时任务。
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  repo TEXT NOT NULL,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('workflow_dispatch','repository_dispatch')),
  workflow_id TEXT,
  event_type TEXT,
  ref TEXT,
  inputs_json TEXT,
  schedule_json TEXT NOT NULL,             -- 调度规则 JSON（cron / 固定间隔 / 随机间隔），结构见 src/server/schedule.ts
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER NOT NULL,            -- 下次触发时间；调度器以 WHERE next_run_at=旧值 乐观锁认领并推进，防并发实例重复触发
  last_run_at INTEGER,
  notify INTEGER NOT NULL DEFAULT 0,       -- 失败通知开关（默认 0=关闭）
  fail_streak INTEGER NOT NULL DEFAULT 0,  -- 定时调度连续失败计数，成功清零；enabled=0 且 >0 即「已自动暂停」
  timezone TEXT,                           -- cron 计算时区（IANA 名称，NULL = UTC）
  notify_channel_ids TEXT,                 -- 通知渠道 id 的 JSON 数组；NULL = 全部渠道（仅 notify=1 时有意义）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- 调度器每轮查询到期任务，按 enabled 和 next_run_at 筛选。
CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(enabled, next_run_at);
-- runtrack 按 repo 查同仓库已占用的 gh_run_id，避免扫全部 jobs。
CREATE INDEX IF NOT EXISTS idx_jobs_repo ON jobs(repo);
-- 删账号时按 account_id 级联删任务，避免扫 jobs 全表。
CREATE INDEX IF NOT EXISTS idx_jobs_account ON jobs(account_id);

-- 每次任务触发一条；workflow 真实执行结果由 runtrack 轮询器回填到 gh_* 列。
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  triggered_at INTEGER NOT NULL,
  source TEXT NOT NULL,            -- schedule（定时）/ manual（手动）/ monitor（监控联动）
  status TEXT NOT NULL,            -- dispatch 请求状态（HTTP 204 即 success）
  http_status INTEGER,             -- dispatch 请求 HTTP 状态码
  error_message TEXT,              -- dispatch 请求错误信息
  gh_run_id INTEGER,               -- 匹配到的 GitHub run id（跨任务唯一绑定，先到先得）
  gh_state TEXT CHECK (gh_state IN ('waiting','running','done','unknown')), -- waiting → running → done / unknown（超追踪窗口放弃）
  gh_conclusion TEXT,              -- GitHub conclusion：success / failure / cancelled / startup_failure / timed_out…
  gh_run_url TEXT,                 -- GitHub run 页面链接（前端跳转用）
  gh_completed_at INTEGER          -- workflow 结束时间
);
-- 任务详情按 job_id 倒序分页。
CREATE INDEX IF NOT EXISTS idx_runs_job ON runs(job_id, triggered_at DESC);
-- runtrack 每轮查询 waiting/running 待追踪行。
CREATE INDEX IF NOT EXISTS idx_runs_gh_pending ON runs(gh_state, triggered_at);
-- 按触发时间清理运行记录；避免全表扫描。
CREATE INDEX IF NOT EXISTS idx_runs_time ON runs(triggered_at);

-- settings：键值配置。以下列出已使用的 key。
--   admin_password_hash       管理员密码的 PBKDF2 哈希；环境变量 ADMIN_PASSWORD 仅在无哈希时兜底。
--   session_epoch             会话纪元，改密 +1 使旧会话全部失效。
--   runs_retention_days       运行记录保留期（天，默认 90）。
--   heartbeats_retention_days 心跳保留期（天，默认 30）。
--   notify_auto_pause_threshold 连续失败自动停用阈值（0 = 不自动停用）。
--   scheduler_last_run_at     调度器每轮写入，仪表盘据此判断定时链路是否存活。
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 通知渠道（Webhook 目标），供任务失败与监控状态变化推送共用。
CREATE TABLE IF NOT EXISTS notify_channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 外部触发调度器的 API 令牌（「账户 → API 令牌」创建，明文只展示一次）。
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,  -- 明文的 SHA-256；校验按哈希查库（UNIQUE），数据库泄露也拿不到明文
  token_prefix TEXT NOT NULL,       -- 明文前 10 字符（chb_ 前缀 + 6 位随机字符），列表脱敏展示用
  last_used_at INTEGER,             -- 最近一次通过该令牌成功调用 /api/trigger 的时间
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- HTTP 心跳监控：周期性探测 http(s) 地址，状态变化时通知并联动触发任务。
CREATE TABLE IF NOT EXISTS monitors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'GET' CHECK (method IN ('GET','HEAD')),
  expected_status TEXT NOT NULL DEFAULT '200-299', -- 期望状态码：逗号分隔的单码或区间（"200" / "200,204" / "200-299"）；缺省 200-299（任意 2xx），旧版数值（0 / N）由读取侧解析兼容
  keyword TEXT,                                    -- 响应体包含判定（子串匹配），仅 GET 有意义；NULL = 不检查
  headers_json TEXT,                               -- 自定义请求头 JSON 对象，合并覆盖默认头（默认浏览器 UA，模拟真实访问）
  timeout_ms INTEGER NOT NULL DEFAULT 10000,
  interval_seconds INTEGER NOT NULL DEFAULT 300,   -- 最小 60：平台 Cron 每分钟唤醒一次
  enabled INTEGER NOT NULL DEFAULT 1,
  notify INTEGER NOT NULL DEFAULT 0,               -- 状态变化推送开关；渠道约定同 jobs（NULL = 全部渠道）
  notify_channel_ids TEXT,                         -- 状态变化推送渠道多选；NULL = 全部渠道
  fail_threshold INTEGER NOT NULL DEFAULT 1,       -- 连续失败 N 次才判 down（防抖）；状态转换当轮才触发通知与联动
  on_down_job_id INTEGER REFERENCES jobs(id),      -- down 状态转换时触发一次指定任务（自动恢复场景），NULL = 不联动
  on_up_job_id INTEGER REFERENCES jobs(id),        -- up 状态转换时触发一次指定任务（自动恢复场景），NULL = 不联动
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','up','down')), -- pending（尚未探测）/ up / down；由调度器维护
  fail_streak INTEGER NOT NULL DEFAULT 0,          -- 连续失败计数；由调度器维护
  last_latency_ms INTEGER,                         -- 最近探测延迟；由调度器维护
  next_run_at INTEGER NOT NULL,                    -- 下次探测时间；由调度器维护
  last_run_at INTEGER,                             -- 最近探测时间；由调度器维护
  pause_start TEXT,                                -- 暂停时段开始（本地时钟 HH:MM，可跨天；NULL = 不暂停）
  pause_end TEXT,                                  -- 暂停时段结束；窗口内跳过探测，不产生心跳/告警/联动，恢复后自动继续
  timezone TEXT,                                   -- 暂停时段生效时区（IANA 名称，NULL = UTC）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- 调度器每轮查询到期监控，按 enabled 和 next_run_at 筛选。
CREATE INDEX IF NOT EXISTS idx_monitors_due ON monitors(enabled, next_run_at);
-- 删任务时把联动引用置空，按 on_down/on_up_job_id 查，避免扫 monitors 全表。
CREATE INDEX IF NOT EXISTS idx_monitors_on_down ON monitors(on_down_job_id);
CREATE INDEX IF NOT EXISTS idx_monitors_on_up ON monitors(on_up_job_id);

-- 每次探测一条记录，按 settings.heartbeats_retention_days 定时清理。
CREATE TABLE IF NOT EXISTS heartbeats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id INTEGER NOT NULL REFERENCES monitors(id),
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('up','down')),
  http_status INTEGER,
  latency_ms INTEGER,
  error_message TEXT
);
-- 监控详情按 monitor_id 倒序分页。
CREATE INDEX IF NOT EXISTS idx_heartbeats_monitor ON heartbeats(monitor_id, created_at DESC);
-- 按 created_at 清理心跳；避免全表扫描。
CREATE INDEX IF NOT EXISTS idx_heartbeats_time ON heartbeats(created_at);

-- 老库升级走 src/server/migrations.ts 的有序迁移列表；新库由上面的全量建表直接到位，
-- 迁移遇 duplicate column / already exists 时按逻辑容错跳过。
CREATE TABLE IF NOT EXISTS schema_migrations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
