import { describe, it, expect, beforeEach } from "vitest";
import statusPageRoutes from "../src/server/routes/status-page";
import statusRoutes from "../src/server/routes/status";
import { FakeD1 } from "./helpers/fake-d1";
import type { Env } from "../src/server/types";

let db: FakeD1;
let env: Env;
beforeEach(() => {
  db = new FakeD1();
  env = { DB: db as unknown as D1Database, ASSETS: null as never, ADMIN_PASSWORD: "pw", TOKEN_ENC_KEY: "enckey" };
});

function cfgReq(init?: RequestInit) {
  return statusPageRoutes.request("/", {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers as Record<string, string>) },
  }, env);
}

function publicReq(slug: string) {
  return statusRoutes.request(`/${slug}`, {}, env);
}

function monitorRow(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id, name: `监控${id}`, url: `https://example.com/${id}`, method: "GET",
    expected_status: "200-299", keyword: null, headers_json: null, timeout_ms: 10000,
    interval_seconds: 300, enabled: 1, notify: 0, notify_channel_ids: null, fail_threshold: 1,
    on_down_job_id: null, on_up_job_id: null, status: "up", fail_streak: 0, last_latency_ms: 100,
    next_run_at: Date.now() + 60_000, last_run_at: Date.now(),
    pause_start: null, pause_end: null, timezone: null, created_at: 1, updated_at: 1, ...overrides,
  };
}

function beat(id: number, monitor_id: number, created_at: number, status: "up" | "down") {
  return { id, monitor_id, created_at, status, http_status: 200, latency_ms: 120, error_message: status === "down" ? "boom" : null };
}

async function enablePage(monitor_ids: number[], slug = "status", title = "服务状态") {
  return cfgReq({ method: "PUT", body: JSON.stringify({ enabled: 1, slug, title, monitor_ids }) });
}

describe("公开状态页配置", () => {
  it("PUT 校验：slug 格式、标题、监控必选、存在性与上限 20", async () => {
    const cases = [
      { enabled: 1, slug: "Bad Slug", title: "t", monitor_ids: [1] }, // 格式
      { enabled: 1, slug: "", title: "t", monitor_ids: [1] }, // 空
      { enabled: 1, slug: "a".repeat(51), title: "t", monitor_ids: [1] }, // 超长
      { enabled: 1, slug: "ok-slug", title: "", monitor_ids: [1] }, // 标题必填
      { enabled: 1, slug: "ok-slug", title: "x".repeat(61), monitor_ids: [1] },
      { enabled: 1, slug: "ok-slug", title: "t", monitor_ids: [] }, // 至少一个
      { enabled: 1, slug: "ok-slug", title: "t", monitor_ids: [1, 2] }, // 2 不存在
      { enabled: 1, slug: "ok-slug", title: "t", monitor_ids: Array.from({ length: 21 }, (_, i) => i + 1) }, // 超上限
    ];
    for (const body of cases) {
      const res = await cfgReq({ method: "PUT", body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(db.settings.has("status_page")).toBe(false);
  });

  it("PUT 合法配置后 GET 回读一致", async () => {
    db.monitors.push(monitorRow(1));
    expect((await enablePage([1])).status).toBe(200);
    const json = (await (await cfgReq()).json()) as { data: { config: { enabled: number; slug: string; title: string; monitor_ids: number[] } } };
    expect(json.data.config).toMatchObject({ enabled: 1, slug: "status", title: "服务状态", monitor_ids: [1] });
  });

  it("关闭状态允许空草稿（slug/标题/监控都不校验），公开端点仍 404", async () => {
    const res = await cfgReq({ method: "PUT", body: JSON.stringify({ enabled: 0, slug: "", title: "", monitor_ids: [] }) });
    expect(res.status).toBe(200);
    expect((await publicReq("anything")).status).toBe(404);
  });

  it("启用时忽略已删除或停用监控的残留 ID，并保存仍有效的选择", async () => {
    db.monitors.push(monitorRow(1), monitorRow(3, { enabled: 0 }));
    const res = await enablePage([1, 2, 3]);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { config: { monitor_ids: number[] } } };
    expect(json.data.config.monitor_ids).toEqual([1]);
  });
});

describe("公开状态端点", () => {
  it("未配置或 slug 不匹配一律 404", async () => {
    expect((await publicReq("anything")).status).toBe(404);
    db.monitors.push(monitorRow(1));
    await enablePage([1]);
    expect((await publicReq("wrong")).status).toBe(404);
    expect((await publicReq("status")).status).toBe(200);
  });

  it("返回脱敏数据：beats 仅两字段，无地址/错误详情/延迟明细；停用监控被过滤", async () => {
    const now = Date.now();
    db.monitors.push(
      monitorRow(1, { name: "官网首页", status: "up" }),
      monitorRow(2, { name: "内网后台", status: "down" }),
      monitorRow(3, { name: "已停用", enabled: 0 }),
    );
    db.heartbeats.push(
      beat(1, 1, now - 300_000, "up"),
      beat(2, 1, now - 200_000, "up"),
      beat(3, 2, now - 100_000, "down"),
    );
    await enablePage([1, 2, 3]);
    const res = await publicReq("status");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("max-age=15");

    const raw = JSON.stringify(await res.json());
    const json = JSON.parse(raw) as {
      data: {
        title: string;
        overall: string;
        monitors: Array<{ id: number; name: string; status: string; uptime_24h: number | null; avg_latency_24h: number | null; beats: Array<Record<string, unknown>> }>;
      };
    };
    expect(json.data.title).toBe("服务状态");
    expect(json.data.overall).toBe("down"); // 监控 2 为 down
    expect(json.data.monitors.map(m => m.id)).toEqual([1, 2]); // 停用的 3 被过滤

    // 脱敏：地址与错误详情不出现在响应里；状态码与耗时保留供悬停展示
    expect(raw).not.toContain("example.com");
    expect(raw).not.toContain("boom");
    expect(raw).not.toContain("error_message");
    expect(json.data.monitors[0].avg_latency_24h).toBe(120); // 聚合均值保留
    expect(json.data.monitors[0].beats).toHaveLength(2);
    for (const b of json.data.monitors[0].beats) {
      expect(Object.keys(b).sort()).toEqual(["created_at", "http_status", "latency_ms", "status"]);
    }
  });

  it("monitor_ids 超上限的旧配置：公开端点只取前 20 个", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => i + 1);
    db.monitors.push(...ids.map((id) => monitorRow(id)));
    // 直接写 settings 模拟绕过校验的旧/脏数据
    db.settings.set("status_page", JSON.stringify({ enabled: 1, slug: "status", title: "t", monitor_ids: ids }));
    const res = await publicReq("status");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { monitors: unknown[] } };
    expect(json.data.monitors).toHaveLength(20);
  });
});
