import { describe, it, expect, vi, afterEach } from "vitest";
import jobRoutes from "../src/server/routes/jobs";
import accountRoutes from "../src/server/routes/accounts";
import statusRoutes from "../src/server/routes/status";
import { runDueJobs } from "../src/server/scheduler";
import { probeMonitor } from "../src/server/monitor";
import { pollGhRuns } from "../src/server/runtrack";
import { SubrequestBudget, BudgetExhaustedError } from "../src/server/budget";
import { decryptSecret, encryptSecret, encryptText } from "../src/server/crypto";
import { parseJsonObject } from "../src/server/body";
import { FakeD1 } from "./helpers/fake-d1";
import type { Env, MonitorRow } from "../src/server/types";

const NOW = 1_800_000_000_000;

async function makeEnv(): Promise<{ env: Env; db: FakeD1 }> {
  const db = new FakeD1();
  const env = { DB: db as unknown as D1Database, ASSETS: null as never, ADMIN_PASSWORD: "pw", TOKEN_ENC_KEY: "enckey" };
  db.accounts.push({
    id: 1, name: "acc1", github_login: "alice",
    token_encrypted: await encryptText("ghp_test_token_xxxx", "enckey"),
    token_fingerprint: "****xxxx", status: "ok", last_verified_at: NOW,
    created_at: NOW, updated_at: NOW,
  });
  return { env, db };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("代码审阅修复", () => {
  it("toggle 重新启用带时区的 cron 任务时按任务时区算 next_run_at", async () => {
    const { env, db } = await makeEnv();
    const headers = { "Content-Type": "application/json" };
    const created = await jobRoutes.request("/", {
      method: "POST", headers,
      body: JSON.stringify({
        name: "上海九点", account_id: 1, repo: "alice/repo1",
        trigger_type: "workflow_dispatch", workflow_id: "run.yml", ref: "main",
        schedule: { type: "cron", expr: "0 9 * * *" }, timezone: "Asia/Shanghai",
      }),
    }, env);
    expect(created.status).toBe(201);
    await jobRoutes.request("/1/toggle", { method: "POST", headers }, env);
    await jobRoutes.request("/1/toggle", { method: "POST", headers }, env);
    const wall = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(new Date(db.jobs[0].next_run_at as number));
    expect(wall).toBe("09:00");
  });

  it("调度规则损坏的任务被冷却推进并记录失败，不堵队列", async () => {
    const { env, db } = await makeEnv();
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    db.jobs.push({
      id: 1, name: "坏任务", account_id: 1, repo: "alice/repo1",
      trigger_type: "workflow_dispatch", workflow_id: "run.yml", event_type: null, ref: "main",
      inputs_json: null, schedule_json: JSON.stringify({ type: "bogus" }),
      enabled: 1, next_run_at: NOW - 60_000, last_run_at: null, created_at: NOW, updated_at: NOW,
      notify: 0, fail_streak: 0, timezone: null, notify_channel_ids: null,
    });
    const r = await runDueJobs(env, NOW);
    expect(r).toEqual({ triggered: 0, failed: 1 });
    expect(db.jobs[0].next_run_at).toBe(NOW + 30 * 60_000);
    expect(db.runs).toHaveLength(1);
    expect(String(db.runs[0].error_message)).toContain("调度规则损坏");
  });

  it("监控重定向时预算耗尽抛 BudgetExhaustedError，不误判 down", async () => {
    const monitor = {
      id: 1, name: "m", url: "https://example.com/", method: "GET",
      expected_status: "200-299", keyword: null, headers_json: null,
      timeout_ms: 10_000, interval_seconds: 300, enabled: 1, notify: 0,
      notify_channel_ids: null, fail_threshold: 1, on_down_job_id: null, on_up_job_id: null,
      pause_start: null, pause_end: null, timezone: null, status: "pending",
      fail_streak: 0, last_latency_ms: null, next_run_at: NOW, last_run_at: null,
      created_at: NOW, updated_at: NOW,
    } as MonitorRow;
    const fetchFn = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: "https://example.com/next" } }));
    await expect(probeMonitor(monitor, fetchFn as never, new SubrequestBudget(1)))
      .rejects.toBeInstanceOf(BudgetExhaustedError);
  });

  it("run 追踪能匹配 refs/heads/* 与 SHA 形式的 ref", async () => {
    for (const [ref, ghOver] of [
      ["refs/heads/main", { head_branch: "main", head_sha: "a".repeat(40) }],
      ["b".repeat(40), { head_branch: "main", head_sha: "b".repeat(40) }],
      ["refs/tags/v1.0", { head_branch: "v1.0", head_sha: "c".repeat(40) }],
    ] as const) {
      const { env, db } = await makeEnv();
      db.jobs.push({
        id: 1, name: "job1", account_id: 1, repo: "alice/repo1",
        trigger_type: "workflow_dispatch", workflow_id: "run.yml", event_type: null, ref,
        inputs_json: null, schedule_json: JSON.stringify({ type: "interval", mode: "fixed", value: 45, unit: "m" }),
        enabled: 1, next_run_at: NOW, last_run_at: null, created_at: NOW, updated_at: NOW,
        notify: 0, fail_streak: 0, timezone: null, notify_channel_ids: null,
      });
      db.runs.push({
        id: 1, job_id: 1, triggered_at: NOW - 60_000, source: "schedule", status: "success",
        http_status: 204, error_message: null, gh_run_id: null, gh_state: "waiting",
        gh_conclusion: null, gh_run_url: null, gh_completed_at: null,
      });
      const fetchFn = vi.fn(async () => new Response(JSON.stringify({
        workflow_runs: [{
          id: 501, created_at: new Date(NOW - 70_000).toISOString(),
          updated_at: new Date(NOW - 10_000).toISOString(), status: "completed",
          conclusion: "success", html_url: "https://github.com/alice/repo1/actions/runs/501",
          ...ghOver,
        }],
      }), { status: 200 }));
      const r = await pollGhRuns(env, NOW, fetchFn as never);
      expect(r.matched, `ref=${ref}`).toBe(1);
      expect(db.runs[0].gh_state).toBe("done");
    }
  });

  it("encryptSecret/decryptSecret 往返且兼容旧明文", async () => {
    const enc = await encryptSecret("https://hooks.example.com/secret", "k");
    expect(enc).toMatch(/^enc:v1:/);
    expect(enc).not.toContain("secret");
    expect(await decryptSecret(enc, "k")).toBe("https://hooks.example.com/secret");
    expect(await decryptSecret("https://legacy.example.com/hook", "k")).toBe("https://legacy.example.com/hook");
  });

  it("账号 PUT 验证失败不覆盖旧 token；未验证换 token 重置状态", async () => {
    const { env, db } = await makeEnv();
    const headers = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
    const bad = await accountRoutes.request("/1", {
      method: "PUT", headers,
      body: JSON.stringify({ token: "ghp_bad_token_123456", verify: true }),
    }, env);
    expect(bad.status).toBe(400);
    expect(db.accounts[0].token_fingerprint).toBe("****xxxx");
    expect(db.accounts[0].status).toBe("ok");
    vi.unstubAllGlobals();

    const ok = await accountRoutes.request("/1", {
      method: "PUT", headers,
      body: JSON.stringify({ token: "ghp_new_token_123456" }),
    }, env);
    expect(ok.status).toBe(200);
    expect(db.accounts[0].status).toBe("unknown");
    expect(db.accounts[0].github_login).toBeNull();
  });

  it("公开状态页限流：超配额返回 429", async () => {
    const { env } = await makeEnv();
    const limited = { ...env, STATUS_RATE_LIMITER: { limit: async () => ({ success: false }) } };
    const res = await statusRoutes.request("/whatever", {}, limited);
    expect(res.status).toBe(429);
  });

  it("请求体超限被拒绝", async () => {
    const ctx = { req: { json: async () => ({ a: 1 }), header: () => String(1024 * 1024) } };
    expect(await parseJsonObject(ctx)).toBeNull();
  });
});
