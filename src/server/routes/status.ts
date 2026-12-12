import { Hono } from "hono";
import { getStatusPage } from "../settings";
import type { Env, MonitorRow } from "../types";

const statusRoutes = new Hono<{ Bindings: Env }>();

const DAY = 24 * 3600 * 1000;
const BEATS = 40;

// 公开状态页数据：只暴露配置选中的启用中监控，地址/错误详情在服务端裁剪
// （心跳保留状态码与耗时供悬停展示，error_message 不出库）。
statusRoutes.get("/:slug", async (c) => {
  // 公开接口限流：每请求最多打 20 个监控的统计查询，无限流时刷接口即可烧 D1 读数。
  // 配额在 wrangler.jsonc 单独配置（比登录的 5 次/分宽松，容纳页面 30s 轮询与多标签页）。
  const rl = c.env.STATUS_RATE_LIMITER;
  if (rl) {
    const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
    const r = await rl.limit({ key: `status:${ip}` });
    if (!r.success) return c.json({ ok: false, error: "请求过于频繁，请稍后再试" }, 429);
  }
  const cfg = await getStatusPage(c.env);
  const slug = c.req.param("slug");
  if (!cfg || cfg.enabled !== 1 || cfg.slug !== slug) {
    return c.json({ ok: false, error: "状态页不存在或未开放" }, 404);
  }

  const now = Date.now();
  const ids = [...new Set(cfg.monitor_ids)].slice(0, 20);
  const monitors = (await Promise.all(
    ids.map(async (id) => {
      const m = await c.env.DB.prepare("SELECT * FROM monitors WHERE id=?").bind(id).first<MonitorRow>();
      if (!m || m.enabled !== 1) return null; // 停用的监控自动从公开页消失
      const [stats, beatsRows] = await Promise.all([
        c.env.DB.prepare(
          `SELECT
             (SELECT COUNT(*) FROM heartbeats WHERE monitor_id=? AND created_at>=?) AS t24,
             (SELECT COUNT(*) FROM heartbeats WHERE monitor_id=? AND created_at>=? AND status='up') AS u24,
             (SELECT COUNT(*) FROM heartbeats WHERE monitor_id=? AND created_at>=?) AS t7,
             (SELECT COUNT(*) FROM heartbeats WHERE monitor_id=? AND created_at>=? AND status='up') AS u7,
             (SELECT CAST(AVG(latency_ms) AS INTEGER) FROM heartbeats WHERE monitor_id=? AND created_at>=? AND status='up') AS avg_latency_24h`,
        )
          .bind(id, now - DAY, id, now - DAY, id, now - 7 * DAY, id, now - 7 * DAY, id, now - DAY)
          .first<Record<string, number>>(),
        c.env.DB.prepare(
          "SELECT id, created_at, status, http_status, latency_ms, error_message FROM heartbeats WHERE monitor_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
        )
          .bind(id, BEATS)
          .all<{ created_at: number; status: string; http_status: number | null; latency_ms: number | null }>(),
      ]);
      const s = stats ?? {};
      const pct = (t: unknown, u: unknown) => (Number(t) > 0 ? Math.round((Number(u) / Number(t)) * 100) : null);
      return {
        id: m.id,
        name: m.name,
        status: m.status,
        uptime_24h: pct(s.t24, s.u24),
        uptime_7d: pct(s.t7, s.u7),
        avg_latency_24h: s.avg_latency_24h ?? null,
        beats: (beatsRows.results ?? [])
          .reverse()
          .map((b) => ({
            created_at: b.created_at,
            status: b.status as "up" | "down",
            http_status: b.http_status,
            latency_ms: b.latency_ms,
          })),
      };
    }),
  )).filter((m): m is NonNullable<typeof m> => m !== null);

  const down = monitors.filter((m) => m.status === "down").length;
  // 浏览器短缓存，吸收页面 30s 轮询的重复请求
  c.header("Cache-Control", "public, max-age=15");
  return c.json({
    ok: true,
    data: { title: cfg.title, overall: down > 0 ? "down" : "up", monitors },
  });
});

export default statusRoutes;
