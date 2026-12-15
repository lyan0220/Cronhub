import { Hono } from "hono";
import { normalizeExpectedCodes, probeAndRecord } from "../monitor";
import { isValidTimezone } from "../schedule";
import { checkPublicUrl, isDangerousHeader } from "../ssrf";
import { assertChannelsExist } from "./jobs";
import { parseIdParam, parseJsonObject } from "../body";
import { DEFAULT_HEARTBEAT_RETENTION_DAYS, KEY_HEARTBEATS_RETENTION, getSetting, getStatusPage, setSetting, setStatusPage } from "../settings";
import type { Env, MonitorRow } from "../types";
import { decryptSecret, encryptSecret } from "../crypto";

const monitorRoutes = new Hono<{ Bindings: Env }>();

const DAY = 24 * 3600 * 1000;

type MonitorInput = {
  name: string;
  url: string;
  method: "GET" | "HEAD";
  /** 逗号分隔的单码或区间（"200" / "200,204" / "200-299"） */
  expected_status: string;
  keyword: string | null;
  headers_json: string | null;
  timeout_ms: number;
  interval_seconds: number;
  enabled: number;
  notify: number;
  notify_channel_ids: string | null;
  fail_threshold: number;
  on_down_job_id: number | null;
  on_up_job_id: number | null;
  /** 暂停时段（本地时钟 HH:MM），NULL = 不暂停 */
  pause_start: string | null;
  pause_end: string | null;
  /** 暂停时段生效时区（IANA 名称，NULL = UTC） */
  timezone: string | null;
};

/** 校验并规范化状态码输入，缺省 200-299（任意 2xx） */
function normalizeCodesInput(v: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const raw = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!raw) return { ok: true, value: "200-299" };
  const tokens = raw.split(",").map(t => t.trim()).filter(Boolean);
  if (tokens.length > 10) return { ok: false, error: "状态码最多 10 个" };
  const ranges: Array<[number, number]> = [];
  for (const t of tokens) {
    const single = /^(\d{3})$/.exec(t);
    if (single) {
      const n = Number(t);
      if (n < 100 || n > 599) return { ok: false, error: "状态码应为 100-599 的整数" };
      ranges.push([n, n]);
      continue;
    }
    const span = /^(\d{3})-(\d{3})$/.exec(t);
    if (span) {
      const lo = Number(span[1]), hi = Number(span[2]);
      if (lo > hi || lo < 100 || hi > 599) return { ok: false, error: "状态码区间格式应为 200-299（起点 ≤ 终点）" };
      ranges.push([lo, hi]);
      continue;
    }
    return { ok: false, error: "状态码格式应为 200 或 200-299，多个用英文逗号分隔" };
  }
  ranges.sort((x, y) => x[0] - y[0]);
  return { ok: true, value: ranges.map(([lo, hi]) => (lo === hi ? String(lo) : `${lo}-${hi}`)).join(",") };
}

function validateMonitorBody(body: Record<string, unknown>): { ok: true; data: MonitorInput } | { ok: false; error: string } {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100) return { ok: false, error: "监控名必填（≤100 字）" };

  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!url || url.length > 2048) return { ok: false, error: "URL 必填（≤2048 字符）" };
  const urlCheck = checkPublicUrl(url);
  if (!urlCheck.ok) return { ok: false, error: urlCheck.error };

  const method = body.method === "HEAD" ? "HEAD" : "GET";

  const expected_status = normalizeCodesInput(body.expected_status);
  if (!expected_status.ok) return { ok: false, error: expected_status.error };

  let keyword: string | null = null;
  if (typeof body.keyword === "string" && body.keyword.trim()) {
    keyword = body.keyword.trim();
    if (keyword.length > 200) return { ok: false, error: "关键词长度不能超过 200 字符" };
  }

  let headers_json: string | null = null;
  if (typeof body.headers_json === "string" && body.headers_json.trim()) {
    if (body.headers_json.length > 4096) return { ok: false, error: "自定义请求头过大（≤4KB）" };
    try {
      const v = JSON.parse(body.headers_json) as unknown;
      if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error();
      if (!Object.values(v).every((x) => typeof x === "string")) throw new Error();
      if (Object.keys(v).some(isDangerousHeader)) {
        return { ok: false, error: "自定义请求头不能包含 Host/Content-Length/CF-* 等危险头" };
      }
      headers_json = JSON.stringify(v);
    } catch {
      return { ok: false, error: "自定义请求头必须是「字符串值的 JSON 对象」，如 {\"X-Token\": \"abc\"}" };
    }
  }

  const timeout_ms = body.timeout_ms === undefined || body.timeout_ms === null || body.timeout_ms === ""
    ? 10000
    : Number(body.timeout_ms);
  if (!Number.isInteger(timeout_ms) || timeout_ms < 1000 || timeout_ms > 30000) {
    return { ok: false, error: "超时时间应为 1-30 秒" };
  }

  const interval_seconds = body.interval_seconds === undefined || body.interval_seconds === null || body.interval_seconds === ""
    ? 300
    : Number(body.interval_seconds);
  if (!Number.isInteger(interval_seconds) || interval_seconds < 60 || interval_seconds > 86400) {
    return { ok: false, error: "检测间隔应为 1-1440 分钟（平台每分钟唤醒一次）" };
  }

  const fail_threshold = body.fail_threshold === undefined || body.fail_threshold === null || body.fail_threshold === ""
    ? 1
    : Number(body.fail_threshold);
  if (!Number.isInteger(fail_threshold) || fail_threshold < 1 || fail_threshold > 10) {
    return { ok: false, error: "失败阈值应为 1-10 的整数" };
  }

  const enabled = body.enabled === 0 || body.enabled === false ? 0 : 1;
  const notify = body.notify === 1 || body.notify === true ? 1 : 0;
  let notify_channel_ids: string | null = null;
  if (Array.isArray(body.notify_channel_ids)) {
    if (body.notify_channel_ids.length > 50) return { ok: false, error: "通知渠道选择过多（≤50 个）" };
    const ids = [...new Set(body.notify_channel_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    notify_channel_ids = ids.length ? JSON.stringify(ids) : null;
  }

  // 联动任务：可空；非空时必须是正整数（存在性在路由里查库校验）
  const parseJobId = (v: unknown): number | null => {
    if (v === undefined || v === null || v === "" || v === 0) return null;
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : -1; // -1 = 非法
  };
  const on_down_job_id = parseJobId(body.on_down_job_id);
  const on_up_job_id = parseJobId(body.on_up_job_id);
  if (on_down_job_id === -1 || on_up_job_id === -1) {
    return { ok: false, error: "联动任务选择无效" };
  }

  // 暂停时段：两者同时设置（HH:MM，可跨天），窗口内跳过探测；起止相同无意义
  const pause_start = typeof body.pause_start === "string" ? body.pause_start.trim() : "";
  const pause_end = typeof body.pause_end === "string" ? body.pause_end.trim() : "";
  if (!!pause_start !== !!pause_end) return { ok: false, error: "暂停时段的开始与结束需同时设置" };
  if (pause_start && !/^([01]\d|2[0-3]):[0-5]\d$/.test(pause_start)) return { ok: false, error: "暂停开始时间格式应为 HH:MM" };
  if (pause_end && !/^([01]\d|2[0-3]):[0-5]\d$/.test(pause_end)) return { ok: false, error: "暂停结束时间格式应为 HH:MM" };
  if (pause_start && pause_start === pause_end) return { ok: false, error: "暂停时段起止相同" };

  let timezone: string | null = null;
  if (typeof body.timezone === "string" && body.timezone.trim()) {
    timezone = body.timezone.trim();
    if (!isValidTimezone(timezone)) return { ok: false, error: "时区名称无效（应为 IANA 时区，如 Asia/Shanghai）" };
  }

  return {
    ok: true,
    data: { name, url, method, expected_status: expected_status.value, keyword, headers_json, timeout_ms, interval_seconds, enabled, notify, notify_channel_ids, fail_threshold, on_down_job_id, on_up_job_id, pause_start: pause_start || null, pause_end: pause_end || null, timezone },
  };
}

/** 校验联动任务都存在（任务可能被并发删除） */
async function assertLinkJobsExist(env: Env, ids: Array<number | null>): Promise<string | null> {
  const real = ids.filter((x): x is number => typeof x === "number");
  if (real.length === 0) return null;
  const rows = await env.DB.prepare("SELECT id FROM jobs").all<{ id: number }>();
  const known = new Set((rows.results ?? []).map((r) => r.id));
  const missing = [...new Set(real)].filter((id) => !known.has(id));
  return missing.length ? `联动任务不存在（id: ${missing.join(", ")}），请重新选择` : null;
}

monitorRoutes.get("/", async (c) => {
  const now = Date.now();
  // heartbeats 统计一次聚合扫完 7 天窗（24h 指标用条件聚合在同一遍算出），
  // 不再每监控 5 个相关子查询把同一时间窗重复扫 5 遍。无心跳的监控
  // LEFT JOIN 不到行，计数 COALESCE 成 0、平均延迟保持 null，与旧版一致。
  const rows = await c.env.DB.prepare(
    `SELECT m.*,
       jd.name AS on_down_job_name,
       ju.name AS on_up_job_name,
       (SELECT status FROM heartbeats h WHERE h.monitor_id=m.id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_status,
       (SELECT created_at FROM heartbeats h WHERE h.monitor_id=m.id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_heartbeat_at,
       COALESCE(hb.hb_24h_total, 0) AS hb_24h_total,
       COALESCE(hb.hb_24h_up, 0) AS hb_24h_up,
       COALESCE(hb.hb_7d_total, 0) AS hb_7d_total,
       COALESCE(hb.hb_7d_up, 0) AS hb_7d_up,
       hb.avg_latency_24h AS avg_latency_24h
     FROM monitors m
     LEFT JOIN jobs jd ON m.on_down_job_id=jd.id
     LEFT JOIN jobs ju ON m.on_up_job_id=ju.id
     LEFT JOIN (
       SELECT monitor_id,
         SUM(created_at>=?) AS hb_24h_total,
         SUM(created_at>=? AND status='up') AS hb_24h_up,
         COUNT(*) AS hb_7d_total,
         SUM(status='up') AS hb_7d_up,
         CAST(AVG(CASE WHEN created_at>=? AND status='up' THEN latency_ms END) AS INTEGER) AS avg_latency_24h
       FROM heartbeats WHERE created_at>=? GROUP BY monitor_id
     ) hb ON hb.monitor_id=m.id
     ORDER BY m.enabled DESC, m.id DESC`,
  )
    .bind(now - DAY, now - DAY, now - DAY, now - 7 * DAY)
    .all();
  const list = await Promise.all((rows.results ?? []).map(async (r) => {
    const row = r as Record<string, unknown>;
    const total24 = (row.hb_24h_total as number) ?? 0;
    const up24 = (row.hb_24h_up as number) ?? 0;
    const total7d = (row.hb_7d_total as number) ?? 0;
    const up7d = (row.hb_7d_up as number) ?? 0;
    // headers_json 入库为密文，列表接口解密后返回供管理员编辑（旧明文兼容）
    if (typeof row.headers_json === "string" && row.headers_json) {
      try { row.headers_json = await decryptSecret(row.headers_json, c.env.TOKEN_ENC_KEY); }
      catch { row.headers_json = null; }
    }
    return {
      ...row,
      // 旧版数字（0 = 任意 2xx）统一规范为新字符串形式，前端表单直接可用
      expected_status: normalizeExpectedCodes(row.expected_status),
      // 无数据时为 null（前端隐藏，避免 0% 误读为「全部离线」）
      uptime_24h: total24 > 0 ? Math.round((up24 / total24) * 100) : null,
      uptime_7d: total7d > 0 ? Math.round((up7d / total7d) * 100) : null,
    };
  }));
  return c.json({ ok: true, data: list });
});

// 各监控最近 N 次心跳（列表卡片条带用）。监控数量少，逐监控走 (monitor_id,
// created_at DESC) 索引的小查询，比全表窗口函数扫描划算；返回旧→新排序。
monitorRoutes.get("/beats", async (c) => {
  const per = Math.min(100, Math.max(10, Number(c.req.query("per") ?? 40) || 40));
  const ids = await c.env.DB.prepare("SELECT id FROM monitors").all<{ id: number }>();
  const out: Record<number, unknown[]> = {};
  await Promise.all((ids.results ?? []).map(async (m) => {
    const rows = await c.env.DB.prepare(
      "SELECT id, created_at, status, http_status, latency_ms, error_message FROM heartbeats WHERE monitor_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
    )
      .bind(m.id, per)
      .all();
    out[m.id] = (rows.results ?? []).reverse();
  }));
  return c.json({ ok: true, data: out });
});

// ---- 心跳保留期与清理（约定同 /api/runs/retention | /cleanup）----

monitorRoutes.get("/retention", async (c) => {
  const v = await getSetting(c.env, KEY_HEARTBEATS_RETENTION);
  const days = Number(v);
  return c.json({ ok: true, data: { days: Number.isFinite(days) && days > 0 ? days : DEFAULT_HEARTBEAT_RETENTION_DAYS } });
});

monitorRoutes.put("/retention", async (c) => {
  const body = (await parseJsonObject(c)) as { days?: unknown } | null;
  if (!body) return c.json({ ok: false, error: "请求体必须是 JSON 对象" }, 400);
  const days = body.days;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 3650) {
    return c.json({ ok: false, error: "保留期必须是 1-3650 的整数（天）" }, 400);
  }
  await setSetting(c.env, KEY_HEARTBEATS_RETENTION, String(days));
  return c.json({ ok: true, data: { days } });
});

// 立即按保留天数清理全部监控的心跳；日常自动清理由调度器每轮执行
monitorRoutes.post("/cleanup", async (c) => {
  const body = (await parseJsonObject(c)) as { days?: unknown } | null;
  if (!body) return c.json({ ok: false, error: "请求体必须是 JSON 对象" }, 400);
  if (body.days !== undefined && (!Number.isInteger(body.days) || (body.days as number) < 1 || (body.days as number) > 3650)) {
    return c.json({ ok: false, error: "保留期必须是 1-3650 的整数（天）" }, 400);
  }
  const days = body.days === undefined ? DEFAULT_HEARTBEAT_RETENTION_DAYS : (body.days as number);
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const r = await c.env.DB.prepare("DELETE FROM heartbeats WHERE created_at < ?").bind(cutoff).run();
  return c.json({ ok: true, data: { deleted: r.meta.changes ?? 0 } });
});

monitorRoutes.post("/", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ ok: false, error: "请求体必须是 JSON 对象" }, 400);
  const v = validateMonitorBody(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  const jobErr = await assertLinkJobsExist(c.env, [v.data.on_down_job_id, v.data.on_up_job_id]);
  if (jobErr) return c.json({ ok: false, error: jobErr }, 400);
  const chErr = await assertChannelsExist(c.env, v.data.notify_channel_ids);
  if (chErr) return c.json({ ok: false, error: chErr }, 400);

  const now = Date.now();
  const headersStored = v.data.headers_json ? await encryptSecret(v.data.headers_json, c.env.TOKEN_ENC_KEY) : null;
  const r = await c.env.DB.prepare(
    `INSERT INTO monitors (name, url, method, expected_status, keyword, headers_json, timeout_ms, interval_seconds,
       enabled, notify, notify_channel_ids, fail_threshold, on_down_job_id, on_up_job_id,
       pause_start, pause_end, timezone, status, fail_streak, next_run_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, ?, 'pending', 0, ?, ?, ?)`,
  )
    .bind(v.data.name, v.data.url, v.data.method, v.data.expected_status, v.data.keyword, headersStored,
      v.data.timeout_ms, v.data.interval_seconds, v.data.enabled, v.data.notify, v.data.notify_channel_ids,
      v.data.fail_threshold, v.data.on_down_job_id, v.data.on_up_job_id,
      v.data.pause_start, v.data.pause_end, v.data.timezone, now, now, now)
    .run();
  const monitor = await c.env.DB.prepare("SELECT * FROM monitors WHERE id=?").bind(r.meta.last_row_id).first<MonitorRow>();
  if (monitor) monitor.headers_json = v.data.headers_json;
  return c.json({ ok: true, data: monitor }, 201);
});

monitorRoutes.put("/:id", async (c) => {
  const id = parseIdParam(c);
  if (id === null) return c.json({ ok: false, error: "id 必须是正整数" }, 400);
  const monitor = await c.env.DB.prepare("SELECT * FROM monitors WHERE id=?").bind(id).first<MonitorRow>();
  if (!monitor) return c.json({ ok: false, error: "监控不存在" }, 404);
  const body = await parseJsonObject(c);
  if (!body) return c.json({ ok: false, error: "请求体必须是 JSON 对象" }, 400);
  const v = validateMonitorBody(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  const jobErr = await assertLinkJobsExist(c.env, [v.data.on_down_job_id, v.data.on_up_job_id]);
  if (jobErr) return c.json({ ok: false, error: jobErr }, 400);
  const chErr = await assertChannelsExist(c.env, v.data.notify_channel_ids);
  if (chErr) return c.json({ ok: false, error: chErr }, 400);

  const now = Date.now();
  const headersStored = v.data.headers_json ? await encryptSecret(v.data.headers_json, c.env.TOKEN_ENC_KEY) : null;
  // 换了探测目标：旧结论不再有意义，重置状态机，避免下次探测成功时对新目标误触发恢复联动
  const targetChanged = monitor.url !== v.data.url || monitor.method !== v.data.method;
  const status = targetChanged ? "pending" : monitor.status;
  const failStreak = targetChanged ? 0 : monitor.fail_streak;
  await c.env.DB.prepare(
    `UPDATE monitors SET name=?, url=?, method=?, expected_status=?, keyword=?, headers_json=?, timeout_ms=?,
       interval_seconds=?, enabled=?, notify=?, notify_channel_ids=?, fail_threshold=?, on_down_job_id=?, on_up_job_id=?,
       status=?, fail_streak=?, next_run_at=?, updated_at=?, pause_start=?, pause_end=?, timezone=? WHERE id=?`,
  )
    .bind(v.data.name, v.data.url, v.data.method, v.data.expected_status, v.data.keyword, headersStored,
      v.data.timeout_ms, v.data.interval_seconds, v.data.enabled, v.data.notify, v.data.notify_channel_ids,
      v.data.fail_threshold, v.data.on_down_job_id, v.data.on_up_job_id, status, failStreak, now, now,
      v.data.pause_start, v.data.pause_end, v.data.timezone, id)
    .run();
  const updated = await c.env.DB.prepare("SELECT * FROM monitors WHERE id=?").bind(id).first<MonitorRow>();
  if (updated) updated.headers_json = v.data.headers_json;
  return c.json({ ok: true, data: updated });
});

monitorRoutes.post("/:id/toggle", async (c) => {
  const id = parseIdParam(c);
  if (id === null) return c.json({ ok: false, error: "id 必须是正整数" }, 400);
  const monitor = await c.env.DB.prepare("SELECT * FROM monitors WHERE id=?").bind(id).first<MonitorRow>();
  if (!monitor) return c.json({ ok: false, error: "监控不存在" }, 404);
  const newEnabled = monitor.enabled === 1 ? 0 : 1;
  // 手动启停清零 fail_streak 并立即排程：与任务启停同语义，避免旧计数影响 down 判定
  await c.env.DB.prepare("UPDATE monitors SET enabled=?, next_run_at=?, updated_at=?, fail_streak=0 WHERE id=?")
    .bind(newEnabled, Date.now(), Date.now(), id)
    .run();
  return c.json({ ok: true, data: { enabled: newEnabled } });
});

monitorRoutes.post("/:id/probe", async (c) => {
  const id = parseIdParam(c);
  if (id === null) return c.json({ ok: false, error: "id 必须是正整数" }, 400);
  const monitor = await c.env.DB.prepare("SELECT * FROM monitors WHERE id=?").bind(id).first<MonitorRow>();
  if (!monitor) return c.json({ ok: false, error: "监控不存在" }, 404);
  // 手动探测：记录心跳、成功可立即恢复 up（联动照常），但不累计失败、不判 down
  const outcome = await probeAndRecord(c.env, monitor, Date.now(), "manual");
  return c.json({ ok: true, data: outcome });
});

monitorRoutes.get("/:id/heartbeats", async (c) => {
  const id = parseIdParam(c);
  if (id === null) return c.json({ ok: false, error: "id 必须是正整数" }, 400);
  const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
  const before = Number(c.req.query("before") ?? 0) || 0;
  const rows = await c.env.DB.prepare(
    "SELECT * FROM heartbeats WHERE monitor_id=? AND (? = 0 OR id < ?) ORDER BY id DESC LIMIT ?",
  )
    .bind(id, before, before, limit)
    .all();
  return c.json({ ok: true, data: rows.results ?? [] });
});

monitorRoutes.get("/:id/stats", async (c) => {
  const id = parseIdParam(c);
  if (id === null) return c.json({ ok: false, error: "id 必须是正整数" }, 400);
  const now = Date.now();
  // 一次聚合扫完 30 天窗，24h/7d 指标条件聚合在同一遍算出（旧版 8 个
  // 子查询把各窗口重复扫）。无心跳时聚合仍返回一行：COUNT=0、SUM 经
  // COALESCE 为 0、AVG/MAX 为 null，与旧版逐值一致。
  const row = await c.env.DB.prepare(
    `SELECT
       COALESCE(SUM(created_at>=?), 0) AS t24,
       COALESCE(SUM(created_at>=? AND status='up'), 0) AS u24,
       COALESCE(SUM(created_at>=?), 0) AS t7,
       COALESCE(SUM(created_at>=? AND status='up'), 0) AS u7,
       COUNT(*) AS t30,
       COALESCE(SUM(status='up'), 0) AS u30,
       CAST(AVG(CASE WHEN created_at>=? AND status='up' THEN latency_ms END) AS INTEGER) AS avg_latency_24h,
       MAX(CASE WHEN created_at>=? AND status='up' THEN latency_ms END) AS max_latency_24h
     FROM heartbeats WHERE monitor_id=? AND created_at>=?`,
  )
    .bind(now - DAY, now - DAY, now - 7 * DAY, now - 7 * DAY, now - DAY, now - DAY, id, now - 30 * DAY)
    .first<Record<string, number>>();
  const s = row ?? {};
  const pct = (t: number, u: number) => (t > 0 ? Math.round((u / t) * 100) : null);
  return c.json({
    ok: true,
    data: {
      uptime_24h: pct((s.t24 ?? 0), (s.u24 ?? 0)),
      uptime_7d: pct((s.t7 ?? 0), (s.u7 ?? 0)),
      uptime_30d: pct((s.t30 ?? 0), (s.u30 ?? 0)),
      hb_24h_total: s.t24 ?? 0,
      avg_latency_24h: s.avg_latency_24h ?? null,
      max_latency_24h: s.max_latency_24h ?? null,
    },
  });
});

// 清空该监控的全部心跳（详情页「清空记录」，前端带二次确认）
monitorRoutes.delete("/:id/heartbeats", async (c) => {
  const id = parseIdParam(c);
  if (id === null) return c.json({ ok: false, error: "id 必须是正整数" }, 400);
  const monitor = await c.env.DB.prepare("SELECT * FROM monitors WHERE id=?").bind(id).first();
  if (!monitor) return c.json({ ok: false, error: "监控不存在" }, 404);
  const r = await c.env.DB.prepare("DELETE FROM heartbeats WHERE monitor_id=?").bind(id).run();
  return c.json({ ok: true, data: { deleted: r.meta.changes ?? 0 } });
});

monitorRoutes.delete("/:id", async (c) => {
  const id = parseIdParam(c);
  if (id === null) return c.json({ ok: false, error: "id 必须是正整数" }, 400);
  const statusPage = await getStatusPage(c.env);
  if (statusPage?.monitor_ids.includes(id)) {
    await setStatusPage(c.env, { ...statusPage, monitor_ids: statusPage.monitor_ids.filter((monitorId) => monitorId !== id) });
  }
  // batch 是原子事务：避免「心跳删了、监控还在」的半删状态
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM heartbeats WHERE monitor_id=?").bind(id),
    c.env.DB.prepare("DELETE FROM monitors WHERE id=?").bind(id),
  ]);
  return c.json({ ok: true, data: null });
});

export default monitorRoutes;
