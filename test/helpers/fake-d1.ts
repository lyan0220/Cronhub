// 测试用内存 D1：只支持本项目用到的 SQL 语句（正则匹配）。
type Row = Record<string, unknown>;

export class FakeD1 {
  jobs: Row[] = [];
  accounts: Row[] = [];
  runs: Row[] = [];
  channels: Row[] = [];
  monitors: Row[] = [];
  heartbeats: Row[] = [];
  tokens: Row[] = [];
  settings = new Map<string, string>();
  /** schema_migrations 已应用的迁移 id（migrations.ts 测试用） */
  migrations: number[] = [];
  lastRowId = 0;

  prepare(sql: string) {
    return new FakeStmt(this, sql);
  }

  withSession() {
    return this;
  }

  // 真实 D1 的 batch 在一个事务里顺序执行；这里顺序执行即可满足断言需要
  async batch(stmts: FakeStmt[]) {
    const out: Array<{ meta: { changes: number; last_row_id: number } }> = [];
    for (const s of stmts) out.push(await s.run());
    return out;
  }
}

class FakeStmt {
  private params: unknown[] = [];
  constructor(private db: FakeD1, private sql: string) {}
  bind(...params: unknown[]) {
    this.params = params;
    return this;
  }
  async first<T>(): Promise<T | null> {
    const rows = this.exec() as Row[]; // first() 只用于 SELECT，exec 必返回数组
    return (rows.length ? (rows[0] as T) : null);
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.exec() as T[] };
  }
  async run(): Promise<{ meta: { changes: number; last_row_id: number } }> {
    const r = this.exec();
    const changes = typeof r === "number" ? r : r.length;
    return { meta: { changes, last_row_id: this.db.lastRowId } };
  }

  private exec(): Row[] | number {
    const s = this.sql.replace(/\s+/g, " ").trim();
    const p = this.params as Array<Record<string, unknown> & number>;
    const db = this.db;

    // ---- scheduler ----
    if (/SELECT \* FROM jobs WHERE enabled=1 AND next_run_at<=\?/.test(s))
      return db.jobs
        .filter((j) => j.enabled === 1 && (j.next_run_at as number) <= p[0])
        .sort((a, b) => (a.next_run_at as number) - (b.next_run_at as number))
        .slice(0, Number(p[1] ?? 50));
    if (/SELECT fail_streak FROM jobs WHERE id=\?/.test(s))
      return db.jobs.filter((j) => j.id === p[0]).map((j) => ({ fail_streak: j.fail_streak }));
    if (/SELECT \* FROM jobs WHERE id=\?/.test(s))
      return db.jobs.filter((j) => j.id === p[0]);
    if (/SELECT \* FROM accounts WHERE id=\?/.test(s))
      return db.accounts.filter((a) => a.id === p[0]);
    if (/INSERT INTO runs /.test(s)) {
      db.lastRowId = db.runs.length + 1;
      db.runs.push({
        id: db.lastRowId, job_id: p[0], triggered_at: p[1], source: p[2],
        status: p[3], http_status: p[4], error_message: p[5],
        gh_run_id: null, gh_conclusion: null, gh_run_url: null, gh_completed_at: null,
        gh_state: p[6] ?? null,
      });
      return 1;
    }

    // ---- runtrack（workflow 结果追踪）----
    if (/SELECT r\.id AS run_id, r\.job_id, r\.triggered_at, r\.gh_run_id, r\.gh_state,/.test(s)) {
      return db.runs
        .filter((r) => r.status === "success"
          && (r.gh_state === "waiting" || r.gh_state === "running")
          && (r.triggered_at as number) > p[0])
        .sort((a, b) => (a.triggered_at as number) - (b.triggered_at as number))
        .slice(0, p[1])
        .map((r) => {
          const j = db.jobs.find((x) => x.id === r.job_id);
          return {
            run_id: r.id, job_id: r.job_id, triggered_at: r.triggered_at,
            gh_run_id: r.gh_run_id, gh_state: r.gh_state,
            repo: j?.repo ?? null, trigger_type: j?.trigger_type ?? null,
            workflow_id: j?.workflow_id ?? null, event_type: j?.event_type ?? null,
            ref: j?.ref ?? null, job_name: j?.name ?? null,
            account_id: j?.account_id ?? null, notify: j?.notify ?? 0,
            notify_channel_ids: j?.notify_channel_ids ?? null,
          };
        });
    }
    if (/SELECT id, job_id FROM runs\s+WHERE status='success' AND gh_state IN \('waiting','running'\) AND triggered_at <= \?/.test(s)) {
      return db.runs
        .filter((r) => r.status === "success"
          && (r.gh_state === "waiting" || r.gh_state === "running")
          && (r.triggered_at as number) <= p[0])
        .slice(0, p[1])
        .map((r) => ({ id: r.id, job_id: r.job_id }));
    }
    if (/UPDATE runs SET gh_state='done', gh_run_id=\?, gh_conclusion=\?, gh_run_url=\?, gh_completed_at=\? WHERE id=\? AND gh_state IN \('waiting','running'\)/.test(s)) {
      let changes = 0;
      for (const r of db.runs) {
        const validState = r.gh_state === "waiting" || r.gh_state === "running";
        const validRunId = s.endsWith("gh_run_id=?")
          ? r.gh_run_id === p[5]
          : r.gh_run_id == null;
        if (r.id === p[4] && validState && validRunId) {
          r.gh_state = "done"; r.gh_run_id = p[0]; r.gh_conclusion = p[1];
          r.gh_run_url = p[2]; r.gh_completed_at = p[3];
          changes++;
        }
      }
      return changes;
    }
    if (/UPDATE runs SET gh_state='running', gh_run_id=\?, gh_run_url=\? WHERE id=\? AND gh_run_id IS NULL AND gh_state IN \('waiting','running'\)/.test(s)) {
      let changes = 0;
      for (const r of db.runs) if (r.id === p[2] && r.gh_run_id == null && (r.gh_state === "waiting" || r.gh_state === "running")) {
        r.gh_state = "running"; r.gh_run_id = p[0]; r.gh_run_url = p[1]; changes++;
      }
      return changes;
    }
    if (/UPDATE runs SET gh_state='running' WHERE id=\? AND gh_state='waiting'/.test(s)) {
      let changes = 0;
      for (const r of db.runs) if (r.id === p[0] && r.gh_state === "waiting") { r.gh_state = "running"; changes++; }
      return changes;
    }
    if (/UPDATE runs SET gh_state='unknown' WHERE id=\?/.test(s)) {
      for (const r of db.runs) if (r.id === p[0]) r.gh_state = "unknown";
      return 1;
    }
    if (/SELECT DISTINCT r2\.gh_run_id AS gid FROM runs r2/.test(s)) {
      const repoJobIds = new Set(db.jobs.filter((j) => j.repo === p[0]).map((j) => j.id));
      const gids = new Set<number>();
      for (const r of db.runs)
        if (repoJobIds.has(r.job_id) && typeof r.gh_run_id === "number" && (r.triggered_at as number) > (p[1] as number))
          gids.add(r.gh_run_id);
      return [...gids].map((gid) => ({ gid }));
    }
    if (/UPDATE jobs SET next_run_at=\?, updated_at=\? WHERE id=\? AND next_run_at=\? AND enabled=1/.test(s)) {
      let changes = 0;
      for (const j of db.jobs)
        if (j.id === p[2] && j.next_run_at === p[3] && j.enabled === 1) {
          j.next_run_at = p[0]; j.updated_at = p[1]; changes++;
        }
      return changes;
    }
    if (/UPDATE jobs SET last_run_at=\? WHERE id=\?/.test(s)) {
      for (const j of db.jobs) if (j.id === p[1]) j.last_run_at = p[0];
      return 1;
    }
    if (/UPDATE jobs SET fail_streak=\? WHERE id=\?/.test(s)) {
      for (const j of db.jobs) if (j.id === p[1]) j.fail_streak = p[0];
      return 1;
    }
    if (/UPDATE jobs SET fail_streak=fail_streak\+1 WHERE id=\? AND enabled=1/.test(s)) {
      let changes = 0;
      for (const j of db.jobs) if (j.id === p[0] && j.enabled === 1) {
        j.fail_streak = Number(j.fail_streak ?? 0) + 1;
        changes++;
      }
      return changes;
    }
    if (/UPDATE jobs SET enabled=0, updated_at=\? WHERE id=\? AND enabled=1/.test(s)) {
      let changes = 0;
      for (const j of db.jobs)
        if (j.id === p[1] && j.enabled === 1) { j.enabled = 0; j.updated_at = p[0]; changes++; }
      return changes;
    }
    if (/UPDATE accounts SET status='invalid', updated_at=\? WHERE id=\?/.test(s)) {
      for (const a of db.accounts) if (a.id === p[1]) { a.status = "invalid"; a.updated_at = p[0]; }
      return 1;
    }
    if (/DELETE FROM runs WHERE triggered_at < \? AND status='failed'/.test(s)) {
      const before = db.runs.length;
      db.runs = db.runs.filter((r) => !(
        (r.triggered_at as number) > 1e12
        && (r.triggered_at as number) < p[0]
        && r.status === "failed"
      ));
      return before - db.runs.length;
    }
    if (/DELETE FROM runs WHERE triggered_at < \?/.test(s)) {
      // 仅清理“真实毫秒时间戳”的过期行：测试夹具中的小时间戳(如 100)视为新记录，不参与清理
      const before = db.runs.length;
      db.runs = db.runs.filter((r) => !((r.triggered_at as number) > 1e12 && (r.triggered_at as number) < p[0]));
      return before - db.runs.length;
    }

    // ---- monitors / heartbeats（心跳监控）----
    if (/SELECT \* FROM monitors WHERE enabled=1 AND next_run_at<=\?/.test(s))
      return db.monitors
        .filter((m) => m.enabled === 1 && (m.next_run_at as number) <= p[0])
        .sort((a, b) => (a.next_run_at as number) - (b.next_run_at as number))
        .slice(0, p[1]);
    if (/SELECT id, name FROM jobs WHERE id=\?/.test(s))
      return db.jobs.filter((j) => j.id === p[0]).map((j) => ({ id: j.id, name: j.name }));
    if (/SELECT fail_streak FROM monitors WHERE id=\?/.test(s))
      return db.monitors.filter((m) => m.id === p[0]).map((m) => ({ fail_streak: m.fail_streak }));
    if (/^SELECT id FROM jobs$/.test(s)) return db.jobs.map((j) => ({ id: j.id }));
    if (/^SELECT id FROM monitors(?: WHERE enabled=1)?$/.test(s)) return db.monitors
      .filter((m) => !s.includes("WHERE enabled=1") || m.enabled === 1)
      .map((m) => ({ id: m.id }));
    if (/INSERT INTO heartbeats/.test(s)) {
      db.lastRowId = db.heartbeats.length + 1;
      db.heartbeats.push({
        id: db.lastRowId, monitor_id: p[0], created_at: p[1], status: p[2],
        http_status: p[3], latency_ms: p[4], error_message: p[5],
      });
      return 1;
    }
    // 暂停窗口推进（无乐观锁后缀，区别于认领更新；$ 锚定避免误截获认领分支）
    if (/UPDATE monitors SET next_run_at=\?, updated_at=\? WHERE id=\?$/.test(s)) {
      for (const m of db.monitors) if (m.id === p[2]) { m.next_run_at = p[0]; m.updated_at = p[1]; }
      return 1;
    }
    if (/UPDATE monitors SET next_run_at=\?, updated_at=\? WHERE id=\? AND next_run_at=\? AND enabled=1/.test(s)) {
      let changes = 0;
      for (const m of db.monitors)
        if (m.id === p[2] && m.next_run_at === p[3] && m.enabled === 1) {
          m.next_run_at = p[0]; m.updated_at = p[1]; changes++;
        }
      return changes;
    }
    if (/UPDATE monitors SET status=\?, fail_streak=\?, last_latency_ms=\?, last_run_at=\?, updated_at=\? WHERE id=\? AND status=\? AND fail_streak=\?/.test(s)) {
      let changes = 0;
      for (const m of db.monitors) if (m.id === p[5] && m.status === p[6] && m.fail_streak === p[7]) {
        m.status = p[0]; m.fail_streak = p[1]; m.last_latency_ms = p[2];
        m.last_run_at = p[3]; m.updated_at = p[4];
        changes++;
      }
      return changes;
    }
    if (/UPDATE monitors SET on_down_job_id=NULL, updated_at=\? WHERE on_down_job_id=\?/.test(s)) {
      let changes = 0;
      for (const m of db.monitors) if (m.on_down_job_id === p[1]) { m.on_down_job_id = null; m.updated_at = p[0]; changes++; }
      return changes;
    }
    if (/UPDATE monitors SET on_up_job_id=NULL, updated_at=\? WHERE on_up_job_id=\?/.test(s)) {
      let changes = 0;
      for (const m of db.monitors) if (m.on_up_job_id === p[1]) { m.on_up_job_id = null; m.updated_at = p[0]; changes++; }
      return changes;
    }
    if (/DELETE FROM heartbeats WHERE monitor_id=\?/.test(s)) {
      const before = db.heartbeats.length;
      db.heartbeats = db.heartbeats.filter((h) => h.monitor_id !== p[0]);
      return before - db.heartbeats.length;
    }
    if (/DELETE FROM monitors WHERE id=\?/.test(s)) {
      const before = db.monitors.length;
      db.monitors = db.monitors.filter((m) => m.id !== p[0]);
      return before - db.monitors.length;
    }
    if (/DELETE FROM heartbeats WHERE created_at < \?/.test(s)) {
      // 与 runs 清理同款的小时间戳保护
      const before = db.heartbeats.length;
      db.heartbeats = db.heartbeats.filter((h) => !((h.created_at as number) > 1e12 && (h.created_at as number) < p[0]));
      return before - db.heartbeats.length;
    }
    if (/INSERT INTO monitors/.test(s)) {
      // 路由 SQL 里 status='pending'、fail_streak=0 是内联字面量，非绑定参数
      db.lastRowId = db.monitors.length + 1;
      db.monitors.push({
        id: db.lastRowId, name: p[0], url: p[1], method: p[2], expected_status: p[3],
        keyword: p[4], headers_json: p[5], timeout_ms: p[6], interval_seconds: p[7],
        enabled: p[8], notify: p[9], notify_channel_ids: p[10], fail_threshold: p[11],
        on_down_job_id: p[12], on_up_job_id: p[13],
        pause_start: p[14], pause_end: p[15], timezone: p[16],
        status: "pending", fail_streak: 0,
        next_run_at: p[17], last_run_at: null, last_latency_ms: null,
        created_at: p[18], updated_at: p[19],
      });
      return 1;
    }
    if (/SELECT \* FROM monitors WHERE id=\?/.test(s))
      return db.monitors.filter((m) => m.id === p[0]);
    if (/UPDATE monitors SET name=\?, url=\?/.test(s)) {
      for (const m of db.monitors) if (m.id === p[21]) {
        [m.name, m.url, m.method, m.expected_status, m.keyword, m.headers_json, m.timeout_ms,
         m.interval_seconds, m.enabled, m.notify, m.notify_channel_ids, m.fail_threshold,
         m.on_down_job_id, m.on_up_job_id, m.status, m.fail_streak, m.next_run_at, m.updated_at,
         m.pause_start, m.pause_end, m.timezone] = p;
      }
      return 1;
    }
    if (/UPDATE monitors SET enabled=\?, next_run_at=\?, updated_at=\?, fail_streak=0 WHERE id=\?/.test(s)) {
      for (const m of db.monitors) if (m.id === p[3]) {
        m.enabled = p[0]; m.next_run_at = p[1]; m.updated_at = p[2]; m.fail_streak = 0;
      }
      return 1;
    }
    if (/SELECT \* FROM heartbeats WHERE monitor_id=\? AND \(\? = 0 OR id < \?\) ORDER BY id DESC LIMIT \?/.test(s)) {
      const [mid, before, before2, limit] = p as number[];
      return db.heartbeats
        .filter((h) => h.monitor_id === mid && (before === 0 || (h.id as number) < before2))
        .sort((a, b) => (b.id as number) - (a.id as number))
        .slice(0, limit);
    }
    if (/SELECT id, created_at, status, http_status, latency_ms, error_message FROM heartbeats WHERE monitor_id=\? ORDER BY created_at DESC, id DESC LIMIT \?/.test(s)) {
      return db.heartbeats
        .filter((h) => h.monitor_id === p[0])
        .sort((a, b) => (b.created_at as number) - (a.created_at as number) || (b.id as number) - (a.id as number))
        .slice(0, p[1])
        .map((h) => ({
          id: h.id, created_at: h.created_at, status: h.status,
          http_status: h.http_status, latency_ms: h.latency_ms, error_message: h.error_message,
        }));
    }
    // 监控列表：聚合列在 JS 侧计算，语义与 SQL 标量子查询一致
    if (/SELECT m\.\*, jd\.name AS on_down_job_name/.test(s)) {
      const d24 = p[0] as number;
      const d7 = p[3] as number;
      return [...db.monitors]
        .sort((a, b) =>
          /ORDER BY m\.enabled DESC/.test(s)
            ? (b.enabled as number) - (a.enabled as number) || (b.id as number) - (a.id as number)
            : (b.id as number) - (a.id as number))
        .map((m) => {
          const hbs = db.heartbeats.filter((h) => h.monitor_id === m.id);
          const last = [...hbs]
            .sort((a, b) => (b.created_at as number) - (a.created_at as number) || (b.id as number) - (a.id as number))[0] ?? null;
          const t24 = hbs.filter((h) => (h.created_at as number) >= d24);
          const t7 = hbs.filter((h) => (h.created_at as number) >= d7);
          const lat = t24.filter((h) => h.status === "up" && typeof h.latency_ms === "number");
          return {
            ...m,
            on_down_job_name: db.jobs.find((j) => j.id === m.on_down_job_id)?.name ?? null,
            on_up_job_name: db.jobs.find((j) => j.id === m.on_up_job_id)?.name ?? null,
            last_status: (last?.status as string) ?? null,
            last_heartbeat_at: (last?.created_at as number) ?? null,
            hb_24h_total: t24.length,
            hb_24h_up: t24.filter((h) => h.status === "up").length,
            hb_7d_total: t7.length,
            hb_7d_up: t7.filter((h) => h.status === "up").length,
            // 真实 SQL 是 CAST(AVG(...) AS INTEGER) 截断，不是四舍五入
            avg_latency_24h: lat.length
              ? Math.trunc(lat.reduce((s, h) => s + (h.latency_ms as number), 0) / lat.length)
              : null,
          };
        });
    }
    // 监控详情统计（一次聚合）：绑定顺序 d24/d24/d7/d7/d24/d24/id/d30
    if (/AS t30/.test(s) && /FROM heartbeats WHERE monitor_id=\?/.test(s)) {
      const d24 = p[0] as number;
      const d7 = p[2] as number;
      const mid = p[6] as number;
      const d30 = p[7] as number;
      const hbs = db.heartbeats.filter((h) => h.monitor_id === mid);
      const win = (from: number) => hbs.filter((h) => (h.created_at as number) >= from);
      const lat24 = win(d24).filter((h) => h.status === "up" && typeof h.latency_ms === "number");
      return [{
        t24: win(d24).length,
        u24: win(d24).filter((h) => h.status === "up").length,
        t7: win(d7).length,
        u7: win(d7).filter((h) => h.status === "up").length,
        t30: win(d30).length,
        u30: win(d30).filter((h) => h.status === "up").length,
        avg_latency_24h: lat24.length
          ? Math.trunc(lat24.reduce((s, h) => s + (h.latency_ms as number), 0) / lat24.length)
          : null,
        max_latency_24h: lat24.length ? Math.max(...lat24.map((h) => h.latency_ms as number)) : null,
      }];
    }
    // 公开状态页统计（一次聚合）：绑定顺序 d24/d24/d24/id/d7
    if (/AS t24/.test(s) && /FROM heartbeats WHERE monitor_id=\?/.test(s)) {
      const d24 = p[0] as number;
      const mid = p[3] as number;
      const d7 = p[4] as number;
      const hbs = db.heartbeats.filter((h) => h.monitor_id === mid);
      const win = (from: number) => hbs.filter((h) => (h.created_at as number) >= from);
      const lat24 = win(d24).filter((h) => h.status === "up" && typeof h.latency_ms === "number");
      return [{
        t24: win(d24).length,
        u24: win(d24).filter((h) => h.status === "up").length,
        t7: win(d7).length,
        u7: win(d7).filter((h) => h.status === "up").length,
        avg_latency_24h: lat24.length
          ? Math.trunc(lat24.reduce((s, h) => s + (h.latency_ms as number), 0) / lat24.length)
          : null,
      }];
    }

    // ---- accounts 路由 ----
    if (/SELECT \* FROM accounts ORDER BY id/.test(s)) return [...db.accounts].sort((a, b) => (a.id as number) - (b.id as number));
    if (/INSERT INTO accounts/.test(s)) {
      db.lastRowId = db.accounts.length + 1;
      db.accounts.push({
        id: db.lastRowId, name: p[0], github_login: p[1], token_encrypted: p[2],
        token_fingerprint: p[3], status: p[4], last_verified_at: p[5], created_at: p[6], updated_at: p[7],
      });
      return 1;
    }
    if (/UPDATE accounts SET name=\?, token_encrypted=\?, token_fingerprint=\?, updated_at=\? WHERE id=\?/.test(s)) {
      for (const a of db.accounts) if (a.id === p[4]) {
        a.name = p[0]; a.token_encrypted = p[1]; a.token_fingerprint = p[2]; a.updated_at = p[3];
      }
      return 1;
    }
    if (/UPDATE accounts SET github_login=\?, status=\?, last_verified_at=\?, updated_at=\? WHERE id=\?/.test(s)) {
      for (const a of db.accounts) if (a.id === p[4]) {
        a.github_login = p[0]; a.status = p[1]; a.last_verified_at = p[2]; a.updated_at = p[3];
      }
      return 1;
    }
    if (/UPDATE accounts SET name=\?, updated_at=\? WHERE id=\?/.test(s)) {
      for (const a of db.accounts) if (a.id === p[2]) { a.name = p[0]; a.updated_at = p[1]; }
      return 1;
    }
    if (/DELETE FROM runs WHERE job_id IN \(SELECT id FROM jobs WHERE account_id=\?\)/.test(s)) {
      const jobIds = db.jobs.filter((j) => j.account_id === p[0]).map((j) => j.id);
      const before = db.runs.length;
      db.runs = db.runs.filter((r) => !jobIds.includes(r.job_id));
      return before - db.runs.length;
    }
    if (/DELETE FROM jobs WHERE account_id=\?/.test(s)) {
      const before = db.jobs.length;
      db.jobs = db.jobs.filter((j) => j.account_id !== p[0]);
      return before - db.jobs.length;
    }
    if (/DELETE FROM accounts WHERE id=\?/.test(s)) {
      const before = db.accounts.length;
      db.accounts = db.accounts.filter((a) => a.id !== p[0]);
      return before - db.accounts.length;
    }

    // ---- jobs 路由 ----
    if (/SELECT \* FROM jobs WHERE enabled=1$/.test(s))
      return db.jobs.filter((j) => j.enabled === 1);
    if (/SELECT j\.\*, a\.name AS account_name FROM jobs j LEFT JOIN accounts a/.test(s))
      return [...db.jobs]
        .sort((a, b) =>
          /ORDER BY j\.enabled DESC/.test(s)
            ? (b.enabled as number) - (a.enabled as number) || (b.id as number) - (a.id as number)
            : (b.id as number) - (a.id as number))
        .map((j) => ({ ...j, account_name: db.accounts.find((a) => a.id === j.account_id)?.name ?? null }));
    if (/INSERT INTO jobs/.test(s)) {
      db.lastRowId = db.jobs.length + 1;
      db.jobs.push({
        id: db.lastRowId, name: p[0], account_id: p[1], repo: p[2], trigger_type: p[3],
        workflow_id: p[4], event_type: p[5], ref: p[6], inputs_json: p[7], schedule_json: p[8],
        notify: p[9], notify_channel_ids: p[10], timezone: p[11], enabled: p[12], next_run_at: p[13],
        created_at: p[14], updated_at: p[15],
        last_run_at: null, fail_streak: 0,
      });
      return 1;
    }
    if (/UPDATE jobs SET name=\?, account_id=\?, repo=\?, trigger_type=\?, workflow_id=\?, event_type=\?, ref=\?, inputs_json=\?, schedule_json=\?, notify=\?, notify_channel_ids=\?, timezone=\?, enabled=\?, next_run_at=\?, updated_at=\? WHERE id=\?/.test(s)) {
      for (const j of db.jobs) if (j.id === p[15]) {
        [j.name, j.account_id, j.repo, j.trigger_type, j.workflow_id, j.event_type, j.ref,
         j.inputs_json, j.schedule_json, j.notify, j.notify_channel_ids, j.timezone, j.enabled, j.next_run_at, j.updated_at] = p;
      }
      return 1;
    }
    if (/UPDATE jobs SET enabled=\?, next_run_at=\?, updated_at=\?(?:, fail_streak=0)? WHERE id=\?/.test(s)) {
      for (const j of db.jobs) if (j.id === p[3]) {
        j.enabled = p[0]; j.next_run_at = p[1]; j.updated_at = p[2];
        if (s.includes("fail_streak=0")) j.fail_streak = 0;
      }
      return 1;
    }
    if (/DELETE FROM runs WHERE job_id=\?/.test(s)) {
      const before = db.runs.length;
      db.runs = db.runs.filter((r) => r.job_id !== p[0]);
      return before - db.runs.length;
    }
    if (/DELETE FROM jobs WHERE id=\?/.test(s)) {
      const before = db.jobs.length;
      db.jobs = db.jobs.filter((j) => j.id !== p[0]);
      return before - db.jobs.length;
    }
    if (/SELECT id FROM accounts WHERE id=\?/.test(s)) return db.accounts.filter((a) => a.id === p[0]).map((a) => ({ id: a.id }));

    // ---- 通知渠道 ----
    if (/SELECT \* FROM notify_channels ORDER BY id/.test(s))
      return [...db.channels].sort((a, b) => (a.id as number) - (b.id as number));
    if (/SELECT \* FROM notify_channels WHERE id=\?/.test(s))
      return db.channels.filter((ch) => ch.id === p[0]);
    if (/SELECT id FROM notify_channels WHERE id=\?/.test(s))
      return db.channels.filter((ch) => ch.id === p[0]).map((ch) => ({ id: ch.id }));
    if (/INSERT INTO notify_channels \(name, type, url, created_at, updated_at\) VALUES/.test(s)) {
      db.lastRowId = db.channels.length + 1;
      db.channels.push({
        id: db.lastRowId, name: p[0], type: p[1], url: p[2], created_at: p[3], updated_at: p[4],
      });
      return 1;
    }
    if (/UPDATE notify_channels SET name=\?, type=\?, url=\?, updated_at=\? WHERE id=\?/.test(s)) {
      for (const ch of db.channels) if (ch.id === p[4]) {
        ch.name = p[0]; ch.type = p[1]; ch.url = p[2]; ch.updated_at = p[3];
      }
      return 1;
    }
    if (/DELETE FROM notify_channels WHERE id=\?/.test(s)) {
      const before = db.channels.length;
      db.channels = db.channels.filter((ch) => ch.id !== p[0]);
      return before - db.channels.length;
    }

    // ---- api_tokens（外部触发令牌）----
    if (/SELECT \* FROM api_tokens ORDER BY id/.test(s))
      return [...db.tokens].sort((a, b) => (a.id as number) - (b.id as number));
    if (/SELECT \* FROM api_tokens WHERE token_hash=\?/.test(s))
      return db.tokens.filter((t) => t.token_hash === p[0]);
    if (/SELECT \* FROM api_tokens WHERE id=\?/.test(s))
      return db.tokens.filter((t) => t.id === p[0]);
    if (/INSERT INTO api_tokens/.test(s)) {
      db.lastRowId = db.tokens.length + 1;
      db.tokens.push({
        id: db.lastRowId, name: p[0], token_hash: p[1], token_prefix: p[2],
        last_used_at: null, created_at: p[3], updated_at: p[4],
      });
      return 1;
    }
    if (/UPDATE api_tokens SET last_used_at=\? WHERE id=\?/.test(s)) {
      for (const t of db.tokens) if (t.id === p[1]) t.last_used_at = p[0];
      return 1;
    }
    if (/DELETE FROM api_tokens WHERE id=\?/.test(s)) {
      const before = db.tokens.length;
      db.tokens = db.tokens.filter((t) => t.id !== p[0]);
      return before - db.tokens.length;
    }

    // ---- runs 路由 ----
    // latest-by-job：以 jobs 为驱动逐任务取最新一条（无 runs 的任务不出现）
    if (/FROM jobs j JOIN runs latest ON latest\.id/.test(s)) {
      const out: Row[] = [];
      for (const j of db.jobs) {
        const mine = db.runs
          .filter((r) => r.job_id === j.id)
          .sort((a, b) => (b.triggered_at as number) - (a.triggered_at as number) || (b.id as number) - (a.id as number));
        if (mine.length) out.push({ ...mine[0], job_name: j.name });
      }
      return out
        .sort((a, b) => (b.triggered_at as number) - (a.triggered_at as number) || (b.id as number) - (a.id as number))
        .slice(0, 10)
        .map((r) => ({
          id: r.id, job_id: r.job_id, triggered_at: r.triggered_at, source: r.source,
          status: r.status, http_status: r.http_status, error_message: r.error_message,
          gh_run_id: r.gh_run_id ?? null, gh_state: r.gh_state ?? null,
          gh_conclusion: r.gh_conclusion ?? null, gh_run_url: r.gh_run_url ?? null,
          gh_completed_at: r.gh_completed_at ?? null, job_name: r.job_name,
        }));
    }
    if (/SELECT r\.\*, j\.name AS job_name FROM runs r/.test(s)) {
      // 绑定顺序 (...binds, LIMIT, OFFSET)：倒数第 2 个是 LIMIT，最后一个是 OFFSET
      const offset = p[p.length - 1] as number;
      const limit = p[p.length - 2] as number;
      const rows = this.filterRuns()
        .sort((a, b) => (b.triggered_at as number) - (a.triggered_at as number))
        .slice(offset, offset + limit);
      return rows.map((r) => ({ ...r, job_name: db.jobs.find((j) => j.id === r.job_id)?.name ?? null }));
    }

    // ---- plan（计划对照窗口内的实际触发明细）----
    if (/SELECT job_id, triggered_at, status FROM runs WHERE triggered_at >= \?/.test(s))
      return db.runs
        .filter((r) => (r.triggered_at as number) >= p[0] && (r.triggered_at as number) <= p[1])
        .map((r) => ({ job_id: r.job_id, triggered_at: r.triggered_at, status: r.status }));

    // ---- settings ----
    if (/SELECT key, value FROM settings WHERE key IN \(\?,\?\)/.test(s)) {
      return p
        .map((key) => {
          const settingKey = key as unknown as string;
          const value = db.settings.get(settingKey);
          return value === undefined ? null : { key: settingKey, value };
        })
        .filter((row): row is { key: string; value: string } => row !== null);
    }
    if (/SELECT value FROM settings WHERE key=\?/.test(s)) {
      const v = db.settings.get(p[0] as unknown as string);
      return v === undefined ? [] : [{ value: v }];
    }
    if (/INSERT OR REPLACE INTO settings/.test(s)) {
      db.settings.set(p[0] as unknown as string, p[1] as unknown as string);
      return 1;
    }

    // ---- migrations ----
    if (/CREATE TABLE IF NOT EXISTS schema_migrations/.test(s)) return 0;
    if (/CREATE TABLE IF NOT EXISTS/.test(s)) return 0; // monitors/heartbeats 等新建表（迁移 id=3）
    if (/CREATE INDEX IF NOT EXISTS/.test(s)) return 0;
    if (/SELECT id FROM schema_migrations/.test(s)) return db.migrations.map((id) => ({ id }));
    if (/INSERT OR IGNORE INTO schema_migrations/.test(s)) {
      if (!db.migrations.includes(p[0] as number)) db.migrations.push(p[0] as number);
      return 1;
    }
    // 迁移（合并版）的配置抽取：settings.notify_config → 默认渠道 + 独立阈值键
    if (/INSERT INTO settings \(key, value\)\s+SELECT 'notify_auto_pause_threshold'/.test(s.replace(/\s+/g, " "))) {
      const raw = db.settings.get("notify_config");
      if (raw !== undefined) {
        const threshold = Number((JSON.parse(raw) as { auto_pause_threshold?: unknown }).auto_pause_threshold);
        db.settings.set("notify_auto_pause_threshold", String(Number.isFinite(threshold) ? threshold : 0));
      }
      return 1;
    }
    if (/INSERT INTO notify_channels \(name, type, url, created_at, updated_at\)\s+SELECT/.test(s.replace(/\s+/g, " "))) {
      const raw = db.settings.get("notify_config");
      if (raw !== undefined) {
        const cfg = JSON.parse(raw) as { type?: string; url?: string };
        if (cfg.url) {
          db.lastRowId = db.channels.length + 1;
          db.channels.push({ id: db.lastRowId, name: "默认渠道", type: cfg.type, url: cfg.url, created_at: 0, updated_at: 0 });
        }
      }
      return 1;
    }
    if (/DELETE FROM settings WHERE key\s*=\s*'notify_config'/.test(s.replace(/\s+/g, " "))) {
      db.settings.delete("notify_config");
      return 1;
    }
    // ALTER TABLE ADD COLUMN：给存量行补上默认值（NOT NULL DEFAULT x / 可空为 null）。
    // 所有行都已带该列时模拟真实 D1 抛 duplicate column，验证迁移的容错分支。
    if (/ALTER TABLE (\w+) ADD COLUMN (\w+)/.test(s)) {
      const m = s.match(/ALTER TABLE (\w+) ADD COLUMN (\w+)/)!;
      const tables: Record<string, Row[]> = { jobs: db.jobs, runs: db.runs, monitors: db.monitors, accounts: db.accounts, channels: db.channels, heartbeats: db.heartbeats };
      const table = tables[m[1]];
      if (!table) throw new Error(`FakeD1 不支持的 SQL: ${s}`);
      const col = m[2];
      if (table.length > 0 && table.every((j) => j[col] !== undefined)) {
        throw new Error(`duplicate column name: ${col}`);
      }
      const def = /NOT NULL DEFAULT (\d+)/.exec(s);
      const val = def ? Number(def[1]) : null;
      for (const j of table) if (j[col] === undefined) j[col] = val;
      return 1;
    }

    // ---- stats ----
    if (/SELECT \(SELECT COUNT\(\*\) FROM accounts\) AS accounts/.test(s)) {
      // 绑定顺序 [dayStart, now-24h, now-24h, weekAgo]（runs 一次聚合）
      const ghDone = db.runs.filter((r) => (r.triggered_at as number) >= p[3] && r.gh_state === "done");
      const ghSuccess = ghDone.filter((r) => r.gh_conclusion === "success");
      return [{
        accounts: db.accounts.length,
        total_jobs: db.jobs.length,
        enabled_jobs: db.jobs.filter((j) => j.enabled === 1).length,
        total_monitors: db.monitors.length,
        down_monitors: db.monitors.filter((m) => m.enabled === 1 && m.status === "down").length,
        today_runs: db.runs.filter((r) => (r.triggered_at as number) >= p[0]).length,
        failed_24h: db.runs.filter((r) => (r.triggered_at as number) >= p[1] && r.status === "failed").length,
        gh_failed_24h: db.runs.filter((r) => (r.triggered_at as number) >= p[2] && r.status === "success"
          && r.gh_state === "done" && (r.gh_conclusion as string ?? "") !== "success").length,
        gh_done_7d: ghDone.length,
        gh_success_7d: ghSuccess.length,
      }];
    }

    throw new Error(`FakeD1 不支持的 SQL: ${s}`);
  }

  private filterRuns(): Row[] {
    const s = this.sql.replace(/\s+/g, " ").trim();
    const db = this.db;
    // 绑定顺序与 WHERE 构造顺序一致：job_id、source 在前，status 组合条件无绑定参数
    let rows = [...db.runs];
    let i = 0;
    if (/WHERE r\.job_id=\?/.test(s)) { const v = this.params[i++]; rows = rows.filter((r) => r.job_id === v); }
    // status 合并筛选（routes/runs.ts 的 STATUS_FILTERS 三类 SQL 片段，无绑定参数）
    if (/r\.status='failed' OR/.test(s)) {
      rows = rows.filter((r) => r.status === "failed"
        || (r.status === "success" && r.gh_state === "done" && (r.gh_conclusion as string ?? "") !== "success"));
    } else if (/r\.gh_state IS NULL OR/.test(s)) {
      rows = rows.filter((r) => r.status === "success"
        && (r.gh_state == null || (r.gh_state === "done" && r.gh_conclusion === "success")));
    } else if (/r\.gh_state='running'/.test(s)) rows = rows.filter((r) => r.status === "success" && r.gh_state === "running");
    else if (/r\.gh_state='waiting'/.test(s)) rows = rows.filter((r) => r.status === "success" && r.gh_state === "waiting");
    else if (/r\.gh_state='unknown'/.test(s)) rows = rows.filter((r) => r.status === "success" && r.gh_state === "unknown");
    return rows;
  }
}
