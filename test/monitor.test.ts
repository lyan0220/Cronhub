import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runDueMonitors, probeAndRecord, probeMonitor } from "../src/server/monitor";
import { SubrequestBudget } from "../src/server/budget";
import { encryptText } from "../src/server/crypto";
import { FakeD1 } from "./helpers/fake-d1";
import type { Env, MonitorRow } from "../src/server/types";

const NOW = 1_800_000_000_000; // 固定"当前时间"

async function makeEnv(): Promise<{ env: Env; db: FakeD1 }> {
  const db = new FakeD1();
  const env = { DB: db as unknown as D1Database, ASSETS: null as never, ADMIN_PASSWORD: "pw", TOKEN_ENC_KEY: "enckey" };
  db.accounts.push({
    id: 1, name: "acc1", github_login: "alice",
    token_encrypted: await encryptText("ghp_test_token", "enckey"),
    token_fingerprint: "****oken", status: "ok", last_verified_at: NOW,
    created_at: NOW, updated_at: NOW,
  });
  return { env, db };
}

function addMonitor(db: FakeD1, over: Partial<MonitorRow> = {}) {
  db.monitors.push({
    id: 1, name: "web", url: "https://svc.example.com/health", method: "GET",
    expected_status: 0, keyword: null, headers_json: null, timeout_ms: 5_000,
    interval_seconds: 300, enabled: 1, notify: 0, notify_channel_ids: null,
    fail_threshold: 1, on_down_job_id: null, on_up_job_id: null,
    status: "pending", fail_streak: 0, last_latency_ms: null,
    next_run_at: NOW - 1_000, last_run_at: null, created_at: NOW, updated_at: NOW,
    ...over,
  } as MonitorRow);
}

function addJob(db: FakeD1, over: Record<string, unknown> = {}) {
  db.jobs.push({
    id: 1, name: "重启脚本", account_id: 1, repo: "alice/repo1",
    trigger_type: "workflow_dispatch", workflow_id: "restart.yml", event_type: null,
    ref: "main", inputs_json: null, schedule_json: "{}",
    enabled: 0, next_run_at: NOW + 9_999_999, last_run_at: null, created_at: NOW, updated_at: NOW,
    notify: 0, fail_streak: 0, timezone: null, notify_channel_ids: null,
    ...over,
  });
}

function addChannel(db: FakeD1) {
  db.channels.push({ id: 1, name: "ch1", type: "generic", url: "https://hook.example/1", created_at: 1, updated_at: 1 });
}

type FetchCall = { url: string; init?: RequestInit };

/** 提取发往测试 webhook 渠道（https://hook.example）的通知 event 列表 */
function hookEvents(calls: FetchCall[]): string[] {
  return calls
    .filter((c) => c.url.startsWith("https://hook.example"))
    .map((c) => {
      try {
        return (JSON.parse(String(c.init?.body)) as { event?: string }).event ?? "";
      } catch {
        return "";
      }
    })
    .filter(Boolean);
}

/** 探测响应按 URL 前缀分流：webhook 渠道记录调用，GitHub dispatch 返回 204，
 * 其余（探测目标）返回指定状态/响应体 */
function stubProbeFetch(opts: { status?: number; body?: string; onProbe?: (call: FetchCall) => void } = {}) {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: unknown) => {
    const call: FetchCall = { url: String(url), init: init as RequestInit | undefined };
    calls.push(call);
    if (String(url).startsWith("https://hook.example")) return new Response(null, { status: 200 });
    if (String(url).includes("api.github.com")) return new Response(null, { status: 204 });
    const status = opts.status ?? 200;
    // 204/304 是无 body 状态码，带 body 构造 Response 会直接抛错
    const body = status === 204 || status === 304 ? null : (opts.body ?? "ok");
    opts.onProbe?.(call);
    return new Response(body, { status });
  }));
  return calls;
}

describe("probeMonitor 判定", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("2xx 且无关键词 → up", async () => {
    const { db } = await makeEnv();
    addMonitor(db);
    stubProbeFetch({ status: 204 });
    const r = await probeMonitor(db.monitors[0] as MonitorRow);
    expect(r.status).toBe("up");
    expect(r.http_status).toBe(204);
  });

  it("expected_status=0 时不匹配的 3xx/4xx/5xx 判 down", async () => {
    const { db } = await makeEnv();
    addMonitor(db);
    stubProbeFetch({ status: 503 });
    const r = await probeMonitor(db.monitors[0] as MonitorRow);
    expect(r.status).toBe("down");
    expect(r.error).toContain("503");
  });

  it("精确状态码断言：非该码即 down", async () => {
    const { db } = await makeEnv();
    addMonitor(db, { expected_status: 401 });
    stubProbeFetch({ status: 401, body: "unauthorized" });
    const r = await probeMonitor(db.monitors[0] as MonitorRow);
    expect(r.status).toBe("up");
    stubProbeFetch({ status: 200 });
    const r2 = await probeMonitor(db.monitors[0] as MonitorRow);
    expect(r2.status).toBe("down");
  });

  it("关键词命中与未命中", async () => {
    const { db } = await makeEnv();
    addMonitor(db, { keyword: '"status":"ok"' });
    stubProbeFetch({ body: '{"status":"ok","up":1}' });
    expect((await probeMonitor(db.monitors[0] as MonitorRow)).status).toBe("up");
    stubProbeFetch({ body: '{"status":"fail"}' });
    const r = await probeMonitor(db.monitors[0] as MonitorRow);
    expect(r.status).toBe("down");
    expect(r.error).toContain("关键词");
  });

  it("超时判 down 且带可读文案", async () => {
    const { db } = await makeEnv();
    addMonitor(db, { timeout_ms: 3_000 });
    vi.stubGlobal("fetch", vi.fn(async () => {
      const e = new Error("aborted");
      e.name = "TimeoutError";
      throw e;
    }));
    const r = await probeMonitor(db.monitors[0] as MonitorRow);
    expect(r.status).toBe("down");
    expect(r.error).toContain("超时");
  });

  it("状态码字符串：支持多码与区间", async () => {
    const { db } = await makeEnv();
    addMonitor(db, { expected_status: "200,204,301-302" });
    for (const status of [200, 204, 301, 302]) {
      stubProbeFetch({ status });
      expect((await probeMonitor(db.monitors[0] as MonitorRow)).status).toBe("up");
      db.monitors[0].next_run_at = NOW - 1_000;
    }
    stubProbeFetch({ status: 205 });
    expect((await probeMonitor(db.monitors[0] as MonitorRow)).status).toBe("down");
  });

  it("默认携带浏览器 UA，自定义请求头可覆盖", async () => {
    const { db } = await makeEnv();
    addMonitor(db, { headers_json: JSON.stringify({ "User-Agent": "MyAgent/1.0", "X-Token": "abc" }) });
    const calls = stubProbeFetch();
    await probeMonitor(db.monitors[0] as MonitorRow);
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["User-Agent"]).toBe("MyAgent/1.0");
    expect(headers["X-Token"]).toBe("abc");
    expect(headers["Accept-Language"]).toContain("zh-CN");
  });

  it("拒绝私有/保留地址、常见内网名称和带凭据的 URL", async () => {
    const fetchFn: typeof fetch = async () => new Response(null, { status: 200 });
    for (const url of [
      "http://127.0.0.1/health",
      "http://2130706433/health",
      "http://0x7f000001/health",
      "http://0177.0.0.1/health",
      "http://[::1]/health",
      "http://[::ffff:7f00:1]/health",
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.internal/",
      "http://metadata.internal./",
      "http://monitor.corp/",
      "http://localhost/",
      "https://user:pass@example.com/health",
    ]) {
      const { db } = await makeEnv();
      addMonitor(db, { url });
      const fetchSpy = vi.fn(fetchFn);
      const result = await probeMonitor(db.monitors[0] as MonitorRow, fetchSpy);
      expect(result.status, url).toBe("down");
      expect(fetchSpy, url).not.toHaveBeenCalled();
    }
  });

  it("允许探测公网 IP 地址", async () => {
    const { db } = await makeEnv();
    addMonitor(db, { url: "https://8.8.8.8/health" });
    let called = false;
    const fetchFn: typeof fetch = async () => {
      called = true;
      return new Response(null, { status: 200 });
    };

    expect((await probeMonitor(db.monitors[0] as MonitorRow, fetchFn)).status).toBe("up");
    expect(called).toBe(true);
  });

  it("逐跳校验重定向，并在跨源时剥离敏感请求头", async () => {
    const { db } = await makeEnv();
    addMonitor(db, {
      headers_json: JSON.stringify({
        Authorization: "Bearer secret",
        Cookie: "session=secret",
        "X-Monitor": "ok",
        "X-Api-Key": "private-key",
      }),
    });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return calls.length === 1
        ? new Response(null, { status: 302, headers: { Location: "https://other.example.com/health" } })
        : new Response(null, { status: 200 });
    };

    expect((await probeMonitor(db.monitors[0] as MonitorRow, fetchFn)).status).toBe("up");
    expect(calls).toHaveLength(2);
    expect(calls[0].init?.redirect).toBe("manual");
    expect(calls[1].init?.redirect).toBe("manual");
    const firstHeaders = calls[0].init?.headers as Record<string, string>;
    const secondHeaders = calls[1].init?.headers as Record<string, string>;
    expect(firstHeaders.Authorization).toBe("Bearer secret");
    expect(firstHeaders.Cookie).toBe("session=secret");
    expect(firstHeaders["X-Api-Key"]).toBe("private-key");
    expect(secondHeaders.Authorization).toBeUndefined();
    expect(secondHeaders.Cookie).toBeUndefined();
    expect(secondHeaders["X-Api-Key"]).toBeUndefined();
    expect(secondHeaders["X-Monitor"]).toBeUndefined();
    expect(secondHeaders["User-Agent"]).toBeDefined();
  });

  it("重定向目标为内网地址时不发起第二个请求", async () => {
    const { db } = await makeEnv();
    addMonitor(db);
    let calls = 0;
    const fetchFn: typeof fetch = async () => {
      calls++;
      return new Response(null, { status: 302, headers: { Location: "http://[::ffff:7f00:1]/admin" } });
    };

    const result = await probeMonitor(db.monitors[0] as MonitorRow, fetchFn);

    expect(calls).toBe(1);
    expect(result.status).toBe("down");
    expect(result.error).toContain("重定向目标不安全");
  });

  it("忽略可覆盖 Host 和 Cloudflare 请求元数据的自定义头", async () => {
    const { db } = await makeEnv();
    addMonitor(db, { headers_json: JSON.stringify({ Host: "metadata.google.internal", "CF-Connecting-IP": "127.0.0.1" }) });
    let sentHeaders: Record<string, string> | undefined;
    const fetchFn: typeof fetch = async (_input, init) => {
      sentHeaders = init?.headers as Record<string, string>;
      return new Response(null, { status: 200 });
    };

    await probeMonitor(db.monitors[0] as MonitorRow, fetchFn);

    expect(sentHeaders?.Host).toBeUndefined();
    expect(sentHeaders?.["CF-Connecting-IP"]).toBeUndefined();
  });
});

describe("runDueMonitors", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("到期监控被探测：写心跳、推进 next_run_at、更新延迟", async () => {
    const { env, db } = await makeEnv();
    addMonitor(db);
    stubProbeFetch({ status: 200 });
    const r = await runDueMonitors(env, NOW);
    expect(r.probed).toBe(1);
    expect(r.down).toBe(0);
    expect(db.heartbeats).toHaveLength(1);
    expect(db.heartbeats[0].status).toBe("up");
    expect(db.monitors[0].status).toBe("up");
    expect(db.monitors[0].next_run_at).toBe(NOW + 300_000);
    expect(db.monitors[0].last_run_at).toBe(NOW);
  });

  it("未到期与停用的监控不探测", async () => {
    const { env, db } = await makeEnv();
    addMonitor(db, { next_run_at: NOW + 999_999 });
    addMonitor(db, { id: 2, enabled: 0 });
    const r = await runDueMonitors(env, NOW);
    expect(r.probed).toBe(0);
    expect(db.heartbeats).toHaveLength(0);
  });

  it("子请求预算耗尽时保留到期监控且不写失败心跳", async () => {
    const { env, db } = await makeEnv();
    addMonitor(db);
    const calls = stubProbeFetch({ status: 500 });

    const result = await runDueMonitors(env, NOW, undefined, new SubrequestBudget(0));

    expect(result).toEqual({ probed: 0, down: 0 });
    expect(db.monitors[0].next_run_at).toBe(NOW - 1_000);
    expect(db.heartbeats).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("连续失败达阈值判 down 并推送 monitor_down；未达阈值不通知", async () => {
    const { env, db } = await makeEnv();
    addMonitor(db, { fail_threshold: 2, notify: 1 });
    addChannel(db);
    stubProbeFetch({ status: 500 });

    await runDueMonitors(env, NOW);
    expect(db.monitors[0].status).toBe("pending"); // 第一次失败：streak=1 未达阈值
    expect(db.monitors[0].fail_streak).toBe(1);
    expect(db.heartbeats[0].status).toBe("down");

    // 下一轮（next_run_at 已推进，手动改回到期）
    db.monitors[0].next_run_at = NOW - 1_000;
    const calls = stubProbeFetch({ status: 500 });
    await runDueMonitors(env, NOW);
    expect(db.monitors[0].status).toBe("down");
    expect(db.monitors[0].fail_streak).toBe(2);
    const events = hookEvents(calls);
    expect(events).toContain("monitor_down");
  });

  it("down 后继续失败不重复通知；恢复判 up 并推送 monitor_up", async () => {
    const { env, db } = await makeEnv();
    addMonitor(db, { fail_threshold: 1, notify: 1, status: "down", fail_streak: 1 });
    addChannel(db);
    // 已是 down，继续失败：无状态转换 → 不应产生任何 webhook
    const calls1 = stubProbeFetch({ status: 500 });
    await runDueMonitors(env, NOW);
    expect(db.monitors[0].status).toBe("down");
    expect(hookEvents(calls1)).toEqual([]);

    // 恢复：up 转换 → monitor_up
    db.monitors[0].next_run_at = NOW - 1_000;
    const calls2 = stubProbeFetch({ status: 200 });
    await runDueMonitors(env, NOW);
    expect(db.monitors[0].status).toBe("up");
    expect(db.monitors[0].fail_streak).toBe(0);
    expect(hookEvents(calls2)).toEqual(["monitor_up"]);
  });

  it("状态转换触发联动任务：down 触发 on_down_job_id，恢复触发 on_up_job_id", async () => {
    const { env, db } = await makeEnv();
    addJob(db, { id: 10, name: "重启脚本" });
    addMonitor(db, { on_down_job_id: 10, on_up_job_id: 10 });
    const calls = stubProbeFetch({ status: 500 });

    await runDueMonitors(env, NOW);
    // 联动 dispatch 走 GitHub API（api.github.com），探测走 svc.example.com
    expect(db.runs).toHaveLength(1);
    expect(db.runs[0].source).toBe("monitor");
    expect(db.runs[0].status).toBe("success");
    expect(db.runs[0].gh_state).toBe("waiting");
    expect(calls.some((c) => c.url.includes("api.github.com"))).toBe(true);

    // 已是 down，继续失败不再触发联动
    db.monitors[0].next_run_at = NOW - 1_000;
    await runDueMonitors(env, NOW);
    expect(db.runs).toHaveLength(1);

    // 恢复触发 on_up 联动
    db.monitors[0].next_run_at = NOW - 1_000;
    stubProbeFetch({ status: 200 });
    await runDueMonitors(env, NOW);
    expect(db.runs).toHaveLength(2);
    expect(db.monitors[0].status).toBe("up");
  });

  it("联动任务不存在时跳过并带错误说明，不炸整轮", async () => {
    const { env, db } = await makeEnv();
    addMonitor(db, { on_down_job_id: 99 });
    stubProbeFetch({ status: 500 });
    const r = await runDueMonitors(env, NOW);
    expect(r.probed).toBe(1);
    expect(db.runs).toHaveLength(0);
    expect(db.heartbeats).toHaveLength(1);
  });

  it("联动触发失败（dispatch 报错）时推送 monitor_down + job_failed 告警", async () => {
    const { env, db } = await makeEnv();
    addJob(db, { id: 10, account_id: 999 }); // 账号不存在 → dispatch 失败
    addMonitor(db, { on_down_job_id: 10, notify: 1 });
    addChannel(db);
    const calls = stubProbeFetch({ status: 500 });

    await runDueMonitors(env, NOW);
    expect(db.runs[0].status).toBe("failed");
    const events = hookEvents(calls);
    expect(events).toContain("monitor_down");
    expect(events).toContain("job_failed");
  });

  it("暂停窗口内跳过探测，下次探测排到窗口结束", async () => {
    const { env, db } = await makeEnv();
    // NOW = 2027-01-15 08:00 UTC，窗口 07:00-09:00 覆盖当前时刻
    addMonitor(db, { pause_start: "07:00", pause_end: "09:00", timezone: "UTC" });
    const calls = stubProbeFetch();
    const r = await runDueMonitors(env, NOW);
    expect(r.probed).toBe(0);
    expect(calls).toHaveLength(0); // 窗口内不发起请求
    expect(db.heartbeats).toHaveLength(0);
    expect(db.monitors[0].next_run_at).toBe(NOW + 3600_000); // 直接排到 09:00
  });

  it("窗口外照常探测；起止相同与时区非法均视为无窗口", async () => {
    const { env, db } = await makeEnv();
    addMonitor(db, { pause_start: "09:00", pause_end: "10:00", timezone: "UTC" });
    let calls = stubProbeFetch();
    await runDueMonitors(env, NOW);
    expect(calls.some((c) => c.url.startsWith("https://svc.example.com"))).toBe(true);

    addMonitor(db, { id: 2, pause_start: "08:00", pause_end: "08:00", timezone: "UTC", next_run_at: NOW - 1_000 });
    addMonitor(db, { id: 3, pause_start: "07:00", pause_end: "09:00", timezone: "Bad/Zone", next_run_at: NOW - 1_000 });
    calls = stubProbeFetch();
    await runDueMonitors(env, NOW);
    // 起止相同 = 零长不暂停；时区非法 = 无窗口概念，均照常探测
    expect(db.heartbeats.filter((h) => h.monitor_id === 2 || h.monitor_id === 3).length).toBe(2);
  });

  it("跨天暂停窗口（22:00-06:00）在凌晨命中", async () => {
    const { env, db } = await makeEnv();
    // NOW 08:00 UTC 落在 07:00-06:00 的跨天窗口内（cur >= start 分支）
    addMonitor(db, { pause_start: "07:00", pause_end: "06:00", timezone: "UTC" });
    const calls = stubProbeFetch({ status: 500 });
    await runDueMonitors(env, NOW);
    expect(calls).toHaveLength(0);
    expect(db.heartbeats).toHaveLength(0);
  });

  it("心跳保留期清理：过期的真实时间戳记录被删除", async () => {
    const { env, db } = await makeEnv();
    addMonitor(db);
    db.heartbeats.push(
      { id: 1, monitor_id: 1, created_at: NOW - 40 * 86_400_000, status: "up", http_status: 200, latency_ms: 10, error_message: null },
      { id: 2, monitor_id: 1, created_at: NOW - 86_400_000, status: "up", http_status: 200, latency_ms: 10, error_message: null },
    );
    stubProbeFetch();
    await runDueMonitors(env, NOW);
    // 心跳 [1] 过期被清理；[2] 保留；[3] 本轮探测新写入
    expect(db.heartbeats.map((h) => h.id)).toEqual([2, 3]);
  });
});

describe("probeAndRecord 手动探测语义", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("并发探测对同一快照只触发一次 down 转换", async () => {
    const { env, db } = await makeEnv();
    addMonitor(db, { status: "up", fail_streak: 0 });
    const snapshot = { ...(db.monitors[0] as MonitorRow) };
    const fetchFn = vi.fn(async () => new Response(null, { status: 500 }));
    const results = await Promise.all([
      probeAndRecord(env, snapshot, NOW, "schedule", fetchFn),
      probeAndRecord(env, snapshot, NOW + 1, "schedule", fetchFn),
    ]);
    expect(results.filter((result) => result.downTransition)).toHaveLength(1);
  });

  it("manual 失败不计 streak、不判 down；成功可立即恢复 up 并触发恢复联动", async () => {
    const { env, db } = await makeEnv();
    addJob(db, { id: 10, name: "善后脚本" });
    addMonitor(db, { status: "down", fail_streak: 2, on_up_job_id: 10 });
    stubProbeFetch({ status: 500 });

    const bad = await probeAndRecord(env, db.monitors[0] as MonitorRow, NOW, "manual");
    expect(bad.result.status).toBe("down");
    expect(bad.downTransition).toBe(false);
    expect(db.monitors[0].fail_streak).toBe(2); // 未累计
    expect(db.monitors[0].status).toBe("down");

    db.monitors[0].next_run_at = NOW + 9_999_999; // 排除调度探测干扰
    stubProbeFetch({ status: 200 });
    const good = await probeAndRecord(env, db.monitors[0] as MonitorRow, NOW, "manual");
    expect(good.upTransition).toBe(true);
    expect(good.linkJobName).toBe("善后脚本");
    expect(db.monitors[0].status).toBe("up");
    expect(db.runs).toHaveLength(1);
    expect(db.runs[0].source).toBe("monitor");
  });
});
