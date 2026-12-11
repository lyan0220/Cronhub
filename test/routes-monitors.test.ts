import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import monitorRoutes from "../src/server/routes/monitors";
import jobRoutes from "../src/server/routes/jobs";
import { FakeD1 } from "./helpers/fake-d1";
import type { Env } from "../src/server/types";

let db: FakeD1;
let env: Env;
beforeEach(() => {
  db = new FakeD1();
  env = { DB: db as unknown as D1Database, ASSETS: null as never, ADMIN_PASSWORD: "pw", TOKEN_ENC_KEY: "enckey" };
});

function req(path: string, init?: RequestInit) {
  return monitorRoutes.request(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers as Record<string, string>) },
  }, env);
}

const validBody = {
  name: "首页", url: "https://example.com/health", method: "GET",
  notify: 0, notify_channel_ids: null, fail_threshold: 2,
  interval_seconds: 300, timeout_ms: 10_000,
  on_down_job_id: null, on_up_job_id: null,
};

describe("监控路由", () => {
  it("创建监控成功：status=pending、next_run_at=now（下轮唤醒即探测）", async () => {
    const res = await req("/", { method: "POST", body: JSON.stringify(validBody) });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: { status: string; fail_streak: number; next_run_at: number } };
    expect(json.data.status).toBe("pending");
    expect(json.data.fail_streak).toBe(0);
    expect(json.data.next_run_at).toBeLessThanOrEqual(Date.now());
  });

  it("允许保存公网 IP 地址作为监控目标", async () => {
    const res = await req("/", { method: "POST", body: JSON.stringify({ ...validBody, url: "https://8.8.8.8/health" }) });
    expect(res.status).toBe(201);
  });

  it("状态码支持多码与区间，规范化（排序去重）存储", async () => {
    const ok = await req("/", {
      method: "POST",
      body: JSON.stringify({ ...validBody, expected_status: "204,200-299,401" }),
    });
    expect(ok.status).toBe(201);
    // 排序后：200-299 → 204 → 401
    const json = (await ok.json()) as { data: { expected_status: string } };
    expect(json.data.expected_status).toBe("200-299,204,401");
  });

  it("暂停时段与时区可配置并落库", async () => {
    const res = await req("/", {
      method: "POST",
      body: JSON.stringify({ ...validBody, pause_start: "22:00", pause_end: "06:00", timezone: "Asia/Shanghai" }),
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: { pause_start: string; pause_end: string; timezone: string } };
    expect(json.data.pause_start).toBe("22:00");
    expect(json.data.pause_end).toBe("06:00");
    expect(json.data.timezone).toBe("Asia/Shanghai");
  });

  it("状态码缺省为 200-299", async () => {
    const body: Record<string, unknown> = { ...validBody };
    delete body.expected_status;
    const res = await req("/", { method: "POST", body: JSON.stringify(body) });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: { expected_status: string } };
    expect(json.data.expected_status).toBe("200-299");
  });

  it("非法参数被拒绝", async () => {
    const cases = [
      { ...validBody, name: "" },
      { ...validBody, url: "ftp://example.com" },
      { ...validBody, url: "not a url" },
      { ...validBody, url: "http://127.0.0.1/health" },
      { ...validBody, url: "http://2130706433/health" },
      { ...validBody, url: "http://[::1]/health" },
      { ...validBody, url: "http://metadata.internal/" },
      { ...validBody, url: "http://monitor.corp/" },
      { ...validBody, url: "http://localhost/" },
      { ...validBody, url: "https://user:pass@example.com/health" },
      { ...validBody, expected_status: 99 },
      { ...validBody, expected_status: 600 },
      { ...validBody, expected_status: "abc" },
      { ...validBody, expected_status: "200-100" },
      { ...validBody, expected_status: "100,101,102,103,104,105,106,107,108,109,110" }, // 超过 10 个
      { ...validBody, headers_json: "not-json" },
      { ...validBody, headers_json: '{"a": 1}' }, // 值必须全为字符串
      { ...validBody, headers_json: '{"Host":"internal.example"}' },
      { ...validBody, headers_json: '{"CF-Connecting-IP":"127.0.0.1"}' },
      { ...validBody, headers_json: JSON.stringify({ "X-Large": "x".repeat(4096) }) },
      { ...validBody, timeout_ms: 500 },
      { ...validBody, timeout_ms: 31_000 },
      { ...validBody, fail_threshold: 0 },
      { ...validBody, fail_threshold: 11 },
      { ...validBody, on_down_job_id: -3 },
      { ...validBody, pause_start: "22:00" }, // 缺结束
      { ...validBody, pause_end: "06:00" }, // 缺开始
      { ...validBody, pause_start: "08:00", pause_end: "08:00" }, // 起止相同
      { ...validBody, pause_start: "8:00", pause_end: "09:00" }, // 格式
      { ...validBody, pause_start: "22:00", pause_end: "06:00", timezone: "Bad/Zone" },
    ];
    for (const body of cases) {
      const res = await req("/", { method: "POST", body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(db.monitors).toHaveLength(0);
  });

  it("探测间隔最小 1 分钟：60 秒合法，低于 60 秒被拒绝", async () => {
    const ok = await req("/", { method: "POST", body: JSON.stringify({ ...validBody, interval_seconds: 60 }) });
    expect(ok.status).toBe(201);
    const bad = await req("/", { method: "POST", body: JSON.stringify({ ...validBody, interval_seconds: 30 }) });
    expect(bad.status).toBe(400);
    expect(db.monitors).toHaveLength(1);
  });

  it("清理显式的非法保留天数返回 400", async () => {
    for (const days of [0, -1, "30", null]) {
      const res = await req("/cleanup", { method: "POST", body: JSON.stringify({ days }) });
      expect(res.status).toBe(400);
    }
  });

  it("非正整数的监控路径 id 返回 400", async () => {
    const res = await req("/1e2/stats");
    expect(res.status).toBe(400);
  });

  it("联动任务必须存在", async () => {
    const res = await req("/", {
      method: "POST",
      body: JSON.stringify({ ...validBody, on_down_job_id: 7 }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("联动任务不存在");
  });

  it("列表带聚合字段：无心跳时在线率为 null，有数据后计算", async () => {
    await req("/", { method: "POST", body: JSON.stringify(validBody) });
    const empty = (await (await req("/")).json()) as { data: Array<Record<string, unknown>> };
    expect(empty.data[0].uptime_24h).toBeNull();
    expect(empty.data[0].last_status).toBeNull();

    const now = Date.now();
    db.heartbeats.push(
      { id: 1, monitor_id: 1, created_at: now - 3_600_000, status: "up", http_status: 200, latency_ms: 100, error_message: null },
      { id: 2, monitor_id: 1, created_at: now - 1_800_000, status: "down", http_status: 500, latency_ms: 40, error_message: "boom" },
    );
    db.monitors[0].status = "down";
    const list = (await (await req("/")).json()) as { data: Array<Record<string, unknown>> };
    expect(list.data[0].hb_24h_total).toBe(2);
    expect(list.data[0].uptime_24h).toBe(50);
    expect(list.data[0].last_status).toBe("down");
    expect(list.data[0].avg_latency_24h).toBe(100); // 仅统计 up 行
  });

  it("列表中启用监控排前，组内按 id 倒序", async () => {
    db.monitors.push(
      ...[0, 1, 0, 1].map((enabled, index) => ({
        id: index + 1,
        enabled,
        name: `监控 ${index + 1}`,
        on_down_job_id: null,
        on_up_job_id: null,
      })),
    );

    const res = await req("/");
    const json = (await res.json()) as { data: Array<{ id: number }> };
    expect(json.data.map(monitor => monitor.id)).toEqual([4, 2, 3, 1]);
  });

  it("编辑换 URL 后重置状态机；未换 URL 保留状态", async () => {
    await req("/", { method: "POST", body: JSON.stringify(validBody) });
    db.monitors[0].status = "down";
    db.monitors[0].fail_streak = 3;
    await req("/1", { method: "PUT", body: JSON.stringify({ ...validBody, url: "https://other.example.com/" }) });
    expect(db.monitors[0].status).toBe("pending");
    expect(db.monitors[0].fail_streak).toBe(0);

    db.monitors[0].status = "down";
    db.monitors[0].fail_streak = 3;
    // 与当前保存的 URL 一致：目标未变，状态保留，下次探测自然收敛
    await req("/1", { method: "PUT", body: JSON.stringify({ ...validBody, url: "https://other.example.com/" }) });
    expect(db.monitors[0].status).toBe("down");
    expect(db.monitors[0].fail_streak).toBe(3);
  });

  it("toggle 清零 fail_streak 并立即排程", async () => {
    await req("/", { method: "POST", body: JSON.stringify(validBody) });
    db.monitors[0].fail_streak = 5;
    await req("/1/toggle", { method: "POST" });
    expect(db.monitors[0].enabled).toBe(0);
    await req("/1/toggle", { method: "POST" });
    expect(db.monitors[0].enabled).toBe(1);
    expect(db.monitors[0].fail_streak).toBe(0);
    expect(db.monitors[0].next_run_at as number).toBeLessThanOrEqual(Date.now());
  });

  it("手动探测：失败不累计 streak；心跳与状态可见", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("err", { status: 500 })));
    await req("/", { method: "POST", body: JSON.stringify({ ...validBody, fail_threshold: 3 }) });
    const res = await req("/1/probe", { method: "POST" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { result: { status: string }; downTransition: boolean } };
    expect(json.data.result.status).toBe("down");
    expect(json.data.downTransition).toBe(false);
    expect(db.heartbeats).toHaveLength(1);
    expect(db.monitors[0].fail_streak).toBe(0); // manual 不累计
    vi.unstubAllGlobals();
  });

  it("心跳历史分页：before 游标取更早的一页", async () => {
    await req("/", { method: "POST", body: JSON.stringify(validBody) });
    db.heartbeats.push(
      ...[1, 2, 3].map((i) => ({ id: i, monitor_id: 1, created_at: Date.now() + i, status: "up", http_status: 200, latency_ms: 1, error_message: null })),
    );
    const page1 = (await (await req("/1/heartbeats?limit=2")).json()) as { data: Array<{ id: number }> };
    expect(page1.data.map((h) => h.id)).toEqual([3, 2]);
    const page2 = (await (await req(`/1/heartbeats?limit=2&before=${page1.data[1].id}`)).json()) as { data: Array<{ id: number }> };
    expect(page2.data.map((h) => h.id)).toEqual([1]);
  });

  it("beats 端点按监控分组且旧→新排序", async () => {
    await req("/", { method: "POST", body: JSON.stringify(validBody) });
    db.heartbeats.push(
      { id: 1, monitor_id: 1, created_at: 100, status: "up", http_status: 200, latency_ms: 1, error_message: null },
      { id: 2, monitor_id: 1, created_at: 200, status: "down", http_status: 500, latency_ms: 2, error_message: null },
    );
    const json = (await (await req("/beats")).json()) as { data: Record<string, Array<{ id: number }>> };
    expect(json.data["1"].map((h) => h.id)).toEqual([1, 2]);
  });

  it("stats 返回三个窗口的在线率与延迟", async () => {
    await req("/", { method: "POST", body: JSON.stringify(validBody) });
    const now = Date.now();
    db.heartbeats.push(
      { id: 1, monitor_id: 1, created_at: now - 3_600_000, status: "up", http_status: 200, latency_ms: 100, error_message: null },
      { id: 2, monitor_id: 1, created_at: now - 3_600_000, status: "up", http_status: 200, latency_ms: 300, error_message: null },
      { id: 3, monitor_id: 1, created_at: now - 8 * 86_400_000, status: "down", http_status: 500, latency_ms: null, error_message: null },
    );
    const json = (await (await req("/1/stats")).json()) as {
      data: { uptime_24h: number; uptime_7d: number; uptime_30d: number; avg_latency_24h: number; max_latency_24h: number };
    };
    expect(json.data.uptime_24h).toBe(100);
    expect(json.data.uptime_7d).toBe(100);
    expect(json.data.uptime_30d).toBe(67); // 2/3
    expect(json.data.avg_latency_24h).toBe(200);
    expect(json.data.max_latency_24h).toBe(300);
  });

  it("删除监控连带删除心跳", async () => {
    await req("/", { method: "POST", body: JSON.stringify(validBody) });
    db.heartbeats.push({ id: 1, monitor_id: 1, created_at: 1, status: "up", http_status: 200, latency_ms: 1, error_message: null });
    await req("/1", { method: "DELETE" });
    expect(db.monitors).toHaveLength(0);
    expect(db.heartbeats).toHaveLength(0);
  });

  it("清空监控全部心跳并返回删除数", async () => {
    await req("/", { method: "POST", body: JSON.stringify(validBody) });
    db.heartbeats.push(
      { id: 1, monitor_id: 1, created_at: 1, status: "up", http_status: 200, latency_ms: 1, error_message: null },
      { id: 2, monitor_id: 1, created_at: 2, status: "down", http_status: 500, latency_ms: null, error_message: "x" },
      { id: 3, monitor_id: 999, created_at: 3, status: "up", http_status: 200, latency_ms: 1, error_message: null },
    );
    const res = await req("/1/heartbeats", { method: "DELETE" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { deleted: number } };
    expect(json.data.deleted).toBe(2);
    expect(db.heartbeats.map(h => h.id)).toEqual([3]); // 其他监控的记录不受影响
  });

  it("删除被联动的任务后，监控引用被置空（jobs 路由 batch 清理）", async () => {
    db.jobs.push({
      id: 5, name: "重启", account_id: 1, repo: "a/b", trigger_type: "workflow_dispatch",
      workflow_id: "w.yml", event_type: null, ref: "main", inputs_json: null,
      schedule_json: "{}", enabled: 1, next_run_at: 1, last_run_at: null,
      created_at: 1, updated_at: 1, notify: 0, fail_streak: 0, timezone: null, notify_channel_ids: null,
    });
    // 先建任务再建监控：创建时校验联动任务必须存在
    await req("/", {
      method: "POST",
      body: JSON.stringify({ ...validBody, on_down_job_id: 5, on_up_job_id: 5 }),
    });
    await jobRoutes.request("/5", { method: "DELETE" }, env);
    expect(db.jobs).toHaveLength(0);
    expect(db.monitors[0].on_down_job_id).toBeNull();
    expect(db.monitors[0].on_up_job_id).toBeNull();
  });

  it("保留期：GET 默认 30；PUT 校验 1-3650 并保存", async () => {
    const init = await req("/retention");
    expect(((await init.json()) as { data: { days: number } }).data.days).toBe(30);
    const bad = await req("/retention", { method: "PUT", body: JSON.stringify({ days: 0 }) });
    expect(bad.status).toBe(400);
    await req("/retention", { method: "PUT", body: JSON.stringify({ days: 45 }) });
    expect(db.settings.get("heartbeats_retention_days")).toBe("45");
  });

  it("立即清理按天数删除真实时间戳心跳", async () => {
    await req("/", { method: "POST", body: JSON.stringify(validBody) });
    db.heartbeats.push(
      { id: 1, monitor_id: 1, created_at: Date.now() - 40 * 86_400_000, status: "up", http_status: 200, latency_ms: 1, error_message: null },
      { id: 2, monitor_id: 1, created_at: Date.now() - 86_400_000, status: "up", http_status: 200, latency_ms: 1, error_message: null },
    );
    const res = await req("/cleanup", { method: "POST", body: JSON.stringify({ days: 30 }) });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { deleted: number } };
    expect(json.data.deleted).toBe(1);
    expect(db.heartbeats.map(h => h.id)).toEqual([2]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
});
