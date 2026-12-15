import { Hono } from "hono";
import { DEFAULT_RUN_RETENTION_DAYS, KEY_RUNS_RETENTION, getSetting, setSetting } from "../settings";
import { parseJsonObject } from "../body";
import type { Env } from "../types";

const runRoutes = new Hono<{ Bindings: Env }>();
const PAGE_SIZE = 50;

/** 状态互斥：失败包含触发与执行失败；成功仅包含执行成功及未追踪的触发成功历史行。 */
const STATUS_FILTERS: Record<string, string> = {
  failed: "(r.status='failed' OR (r.status='success' AND r.gh_state='done' AND COALESCE(r.gh_conclusion,'')!='success'))",
  success: "(r.status='success' AND (r.gh_state IS NULL OR (r.gh_state='done' AND r.gh_conclusion='success')))",
  running: "(r.status='success' AND r.gh_state='running')",
  waiting: "(r.status='success' AND r.gh_state='waiting')",
  unknown: "(r.status='success' AND r.gh_state='unknown')",
};

/**
 * Dashboard preview: one newest run per task, ordered by its latest trigger time.
 * 以 jobs 为驱动逐任务用 idx_runs_job 取最新一条（任务数少），避免旧版
 * ROW_NUMBER 窗口函数对 runs 全表排序——仪表盘 30 秒刷新一次，全表扫描
 * 直接推高 D1 读取行数。无 runs 的任务不出现（与旧版一致）；任务已删除
 * 的孤儿 runs 不再出现（删任务/账号时 runs 同批级联删除，正常不存在）。
 */
runRoutes.get("/latest-by-job", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT latest.id, latest.job_id, latest.triggered_at, latest.source,
       latest.status, latest.http_status, latest.error_message, latest.gh_run_id,
       latest.gh_state, latest.gh_conclusion, latest.gh_run_url,
       latest.gh_completed_at, j.name AS job_name
     FROM jobs j
     JOIN runs latest ON latest.id = (
       SELECT r.id FROM runs r WHERE r.job_id=j.id
       ORDER BY r.triggered_at DESC, r.id DESC LIMIT 1
     )
     ORDER BY latest.triggered_at DESC, latest.id DESC
     LIMIT 10`,
  ).all();
  return c.json({ ok: true, data: { rows: rows.results ?? [] } });
});

runRoutes.get("/", async (c) => {
  const jobId = Number(c.req.query("job_id") ?? 0);
  // page 取整并设上限：小数页码无意义；超大 page 会让 offset 超出 SQLite
  // int64 触发 datatype mismatch → 500。上限 100000 页（offset 约 500 万）
  // 远超任何真实 runs 量级，超出按上限页返回空列表而非报错。
  const page = Math.min(100_000, Math.max(1, Math.floor(Number(c.req.query("page") ?? 1)) || 1));
  // 旧链接可能带 gh= 参数（上一版的两段式筛选），按同语义迁移
  const statusKey = c.req.query("status") ?? c.req.query("gh") ?? "";
  const statusCond = Object.hasOwn(STATUS_FILTERS, statusKey) ? STATUS_FILTERS[statusKey] : undefined;
  const offset = (page - 1) * PAGE_SIZE;
  const conds: string[] = [];
  const binds: (number | string)[] = [];
  if (jobId > 0) { conds.push("r.job_id=?"); binds.push(jobId); }
  if (statusCond) conds.push(statusCond);
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

  // 不再查精确总数：无筛选 COUNT 要扫遍 runs 全部索引条目、failed 筛选
  // COUNT 全表扫描，而本页 30 秒自动刷新。多取一条探 has_more 代替总数，
  // 前端分页据此启用/禁用「下一页」。
  const rows = await c.env.DB.prepare(
    `SELECT r.*, j.name AS job_name FROM runs r LEFT JOIN jobs j ON r.job_id=j.id ${where} ORDER BY r.triggered_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(...binds, PAGE_SIZE + 1, offset)
    .all();
  const all = rows.results ?? [];
  const hasMore = all.length > PAGE_SIZE;
  return c.json({ ok: true, data: { has_more: hasMore, page, rows: all.slice(0, PAGE_SIZE) } });
});

runRoutes.get("/retention", async (c) => {
  const v = await getSetting(c.env, KEY_RUNS_RETENTION);
  const days = Number(v);
  return c.json({ ok: true, data: { days: Number.isFinite(days) && days > 0 ? days : DEFAULT_RUN_RETENTION_DAYS } });
});

runRoutes.put("/retention", async (c) => {
  const body = (await parseJsonObject(c)) as { days?: unknown } | null;
  if (!body) return c.json({ ok: false, error: "请求体必须是 JSON 对象" }, 400);
  const days = body.days;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 3650) {
    return c.json({ ok: false, error: "保留期必须是 1-3650 的整数（天）" }, 400);
  }
  await setSetting(c.env, KEY_RUNS_RETENTION, String(days));
  return c.json({ ok: true, data: { days } });
});

runRoutes.post("/cleanup", async (c) => {
  const body = (await parseJsonObject(c)) as { days?: unknown; failedOnly?: unknown } | null;
  if (!body) return c.json({ ok: false, error: "请求体必须是 JSON 对象" }, 400);
  if (body.days !== undefined && (!Number.isInteger(body.days) || (body.days as number) < 1 || (body.days as number) > 3650)) {
    return c.json({ ok: false, error: "保留期必须是 1-3650 的整数（天）" }, 400);
  }
  const days = body.days === undefined ? DEFAULT_RUN_RETENTION_DAYS : (body.days as number);
  const failedOnly = body.failedOnly === true;
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const r = failedOnly
    ? await c.env.DB.prepare("DELETE FROM runs WHERE triggered_at < ? AND status='failed'").bind(cutoff).run()
    : await c.env.DB.prepare("DELETE FROM runs WHERE triggered_at < ?").bind(cutoff).run();
  return c.json({ ok: true, data: { deleted: r.meta.changes ?? 0 } });
});

export default runRoutes;
