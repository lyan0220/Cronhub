import { describe, it, expect, beforeEach } from "vitest";
import runRoutes from "../src/server/routes/runs";
import miscRoutes from "../src/server/routes/misc";
import { FakeD1 } from "./helpers/fake-d1";
import type { Env } from "../src/server/types";

let db: FakeD1;
let env: Env;
beforeEach(() => {
  db = new FakeD1();
  env = { DB: db as unknown as D1Database, ASSETS: null as never, ADMIN_PASSWORD: "pw", TOKEN_ENC_KEY: "k" };
  db.jobs.push({ id: 1, name: "job1", account_id: 1, repo: "a/b", trigger_type: "workflow_dispatch", workflow_id: "x.yml", event_type: null, ref: "main", inputs_json: null, schedule_json: "{}", enabled: 1, next_run_at: 0, last_run_at: null, created_at: 0, updated_at: 0 });
  db.runs.push(
    { id: 1, job_id: 1, triggered_at: 100, source: "schedule", status: "success", http_status: 204, error_message: null },
    { id: 2, job_id: 1, triggered_at: 200, source: "manual", status: "failed", http_status: 401, error_message: "GitHub API 401" },
    { id: 3, job_id: 9, triggered_at: 300, source: "schedule", status: "success", http_status: 204, error_message: null },
  );
});

describe("runs 路由", () => {
  it("列表按时间倒序并带 job_name", async () => {
    const res = await runRoutes.request("/", {}, env);
    const json = (await res.json()) as { data: { total: number; rows: Array<{ id: number; job_name: string | null }> } };
    expect(json.data.total).toBe(3);
    expect(json.data.rows).toHaveLength(3);
    expect(json.data.rows[0].id).toBe(3);
    expect(json.data.rows[0].job_name).toBeNull();
    expect(json.data.rows[2].job_name).toBe("job1");
  });
  it("按 job_id 筛选", async () => {
    const res = await runRoutes.request("/?job_id=1", {}, env);
    const json = (await res.json()) as { data: { total: number } };
    expect(json.data.total).toBe(2);
  });
  it("status=success 只返回成功记录", async () => {
    const res = await runRoutes.request("/?status=success", {}, env);
    const json = (await res.json()) as { data: { total: number; rows: Array<{ id: number; status: string }> } };
    expect(json.data.total).toBe(2);
    expect(json.data.rows.map((r) => r.id)).toEqual([3, 1]);
    expect(json.data.rows.every((r) => r.status === "success")).toBe(true);
  });
  it("status=failed 只返回失败记录", async () => {
    const res = await runRoutes.request("/?status=failed", {}, env);
    const json = (await res.json()) as { data: { total: number; rows: Array<{ id: number; status: string }> } };
    expect(json.data.total).toBe(1);
    expect(json.data.rows.map((r) => r.id)).toEqual([2]);
    expect(json.data.rows[0].status).toBe("failed");
  });
  it("无 status 返回全部记录", async () => {
    const res = await runRoutes.request("/", {}, env);
    const json = (await res.json()) as { data: { total: number; rows: unknown[] } };
    expect(json.data.total).toBe(3);
    expect(json.data.rows).toHaveLength(3);
  });
  it("status 与 job_id 组合过滤", async () => {
    const res = await runRoutes.request("/?job_id=1&status=failed", {}, env);
    const json = (await res.json()) as { data: { total: number; rows: Array<{ id: number; job_id: number; status: string }> } };
    expect(json.data.total).toBe(1);
    expect(json.data.rows.map((r) => r.id)).toEqual([2]);
    expect(json.data.rows[0].job_id).toBe(1);
    expect(json.data.rows[0].status).toBe("failed");
  });

  describe("统一状态筛选（兼容旧 gh 参数）", () => {
    const failedIds = [14, 13, 12, 11, 10, 9, 4, 2];
    const successIds = [8, 3, 1];
    const allIds = [14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    const nonSuccessConclusions = ["cancelled", "timed_out", "startup_failure", "skipped", null];
    const statusCases = [
      { status: "failed", ids: failedIds, jobIds: [4, 2] },
      { status: "success", ids: successIds, jobIds: [8, 1] },
      { status: "running", ids: [5], jobIds: [5] },
      { status: "waiting", ids: [6], jobIds: [6] },
      { status: "unknown", ids: [7], jobIds: [7] },
    ];

    beforeEach(() => {
      // id1 保留缺少 gh 字段的历史行；id8 显式 gh_state=null。
      // id2/14 触发失败；id3 workflow 成功；id4/9-13 workflow 非成功；
      // id5-7 是中间态，不能算 success。两个 job 都包含失败记录以验证并集分组。
      Object.assign(db.runs.find((r) => r.id === 3)!, {
        gh_state: "done", gh_conclusion: "success", gh_run_id: 3, gh_run_url: null, gh_completed_at: 350,
      });
      db.runs.push(
        { id: 4, job_id: 1, triggered_at: 400, source: "schedule", status: "success", http_status: 204, error_message: null, gh_state: "done", gh_conclusion: "failure", gh_run_url: "https://github.com/a/b/actions/runs/1", gh_run_id: 1, gh_completed_at: 500 },
        { id: 5, job_id: 1, triggered_at: 500, source: "schedule", status: "success", http_status: 204, error_message: null, gh_state: "running", gh_conclusion: null, gh_run_url: null, gh_run_id: 2, gh_completed_at: null },
        { id: 6, job_id: 1, triggered_at: 600, source: "schedule", status: "success", http_status: 204, error_message: null, gh_state: "waiting", gh_conclusion: null, gh_run_url: null, gh_run_id: null, gh_completed_at: null },
        { id: 7, job_id: 1, triggered_at: 700, source: "schedule", status: "success", http_status: 204, error_message: null, gh_state: "unknown", gh_conclusion: null, gh_run_url: null, gh_run_id: null, gh_completed_at: null },
        { id: 8, job_id: 1, triggered_at: 800, source: "schedule", status: "success", http_status: 204, error_message: null, gh_state: null, gh_conclusion: null },
        ...nonSuccessConclusions.map((conclusion, index) => ({
          id: 9 + index, job_id: 9, triggered_at: (9 + index) * 100, source: "schedule",
          status: "success", http_status: 204, error_message: null, gh_state: "done", gh_conclusion: conclusion,
        })),
        { id: 14, job_id: 9, triggered_at: 1400, source: "manual", status: "failed", http_status: 500, error_message: "GitHub API 500" },
      );
    });

    async function expectFilter(query: string, ids: number[]) {
      const res = await runRoutes.request(`/${query ? `?${query}` : ""}`, {}, env);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; data: { total: number; rows: Array<{ id: number }> } };
      expect(json.ok).toBe(true);
      expect(json.data.total).toBe(ids.length);
      expect(json.data.rows.map((r) => r.id)).toEqual(ids);
    }

    describe.each(["status", "gh"])("%s 参数", (param) => {
      it.each(statusCases)("$status 按统一语义返回记录", async ({ status, ids }) => {
        await expectFilter(`${param}=${status}`, ids);
      });
      it.each(statusCases)("$status 与 job_id 组合过滤", async ({ status, jobIds }) => {
        await expectFilter(`job_id=1&${param}=${status}`, jobIds);
      });
      it.each(["whatever", "done", "failure", "SUCCESS"])("非法值 %s 按无状态筛选处理", async (value) => {
        await expectFilter(`${param}=${value}`, allIds);
        await expectFilter(`job_id=1&${param}=${value}`, [8, 7, 6, 5, 4, 2, 1]);
      });
      it("空值按无筛选处理", async () => {
        await expectFilter(`${param}=`, allIds);
      });
    });

    it("无筛选返回全部记录", async () => {
      await expectFilter("", allIds);
    });
    it.each(statusCases)("status=$status 优先于冲突的 gh 参数", async ({ status, ids }) => {
      const gh = status === "failed" ? "success" : "failed";
      await expectFilter(`status=${status}&gh=${gh}`, ids);
      await expectFilter(`gh=${gh}&status=${status}`, ids);
    });
    it("相同 status 和 gh 不做旧式 AND 交集", async () => {
      await expectFilter("status=failed&gh=failed", failedIds);
    });
    it.each(["", "whatever"])("status=%s 即使为空或非法也不回退到 gh", async (status) => {
      await expectFilter(`status=${status}&gh=failed`, allIds);
      await expectFilter(`gh=failed&status=${status}&job_id=1`, [8, 7, 6, 5, 4, 2, 1]);
    });
    it("job_id 同时约束触发失败和 workflow 非成功的并集", async () => {
      await expectFilter("job_id=9&status=failed", [14, 13, 12, 11, 10, 9]);
      await expectFilter("job_id=99&status=failed", []);
    });
  });
  it("cleanup 删除过期记录", async () => {
    db.runs.push({ id: 4, job_id: 1, triggered_at: Date.now() - 91 * 24 * 3600 * 1000, source: "schedule", status: "success", http_status: 204, error_message: null });
    const res = await runRoutes.request("/cleanup", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } }, env);
    const json = (await res.json()) as { data: { deleted: number } };
    expect(json.data.deleted).toBe(1);
    expect(db.runs).toHaveLength(3);
  });
  it("cleanup 自定义天数 + 仅失败记录", async () => {
    const day = 24 * 3600 * 1000;
    db.runs.push(
      { id: 4, job_id: 1, triggered_at: Date.now() - 40 * day, source: "schedule", status: "failed", http_status: 500, error_message: "x" },
      { id: 5, job_id: 1, triggered_at: Date.now() - 40 * day, source: "schedule", status: "success", http_status: 204, error_message: null },
      { id: 6, job_id: 1, triggered_at: Date.now() - 10 * day, source: "manual", status: "failed", http_status: 500, error_message: "x" },
    );
    const res = await runRoutes.request("/cleanup", {
      method: "POST",
      body: JSON.stringify({ days: 30, failedOnly: true }),
      headers: { "Content-Type": "application/json" },
    }, env);
    const json = (await res.json()) as { data: { deleted: number } };
    expect(json.data.deleted).toBe(1); // 只有 40 天前的失败记录被删
    expect(db.runs.map((r) => r.id).sort()).toEqual([1, 2, 3, 5, 6]);
  });
  it("cleanup 天数超过 3650 返回 400", async () => {
    const res = await runRoutes.request("/cleanup", {
      method: "POST",
      body: JSON.stringify({ days: 4000 }),
      headers: { "Content-Type": "application/json" },
    }, env);
    expect(res.status).toBe(400);
  });
  it("cleanup 显式的非法天数返回 400，不静默使用默认值", async () => {
    for (const days of [0, -1, "30", null]) {
      const res = await runRoutes.request("/cleanup", {
        method: "POST",
        body: JSON.stringify({ days }),
        headers: { "Content-Type": "application/json" },
      }, env);
      expect(res.status).toBe(400);
    }
  });
  it("retention 默认 90，PUT 后生效且校验非法值", async () => {
    const before = await runRoutes.request("/retention", {}, env);
    expect(((await before.json()) as { data: { days: number } }).data.days).toBe(90);
    const bad = await runRoutes.request("/retention", {
      method: "PUT", body: JSON.stringify({ days: 0 }), headers: { "Content-Type": "application/json" },
    }, env);
    expect(bad.status).toBe(400);
    const put = await runRoutes.request("/retention", {
      method: "PUT", body: JSON.stringify({ days: 30 }), headers: { "Content-Type": "application/json" },
    }, env);
    expect(put.status).toBe(200);
    const after = await runRoutes.request("/retention", {}, env);
    expect(((await after.json()) as { data: { days: number } }).data.days).toBe(30);
  });
});

describe("misc 路由", () => {
  it("stats 返回计数与调度器心跳", async () => {
    const res = await miscRoutes.request("/stats", {}, env);
    const json = (await res.json()) as { data: Record<string, number | null> };
    expect(json.data).toMatchObject({ total_jobs: 1, enabled_jobs: 1 });
    expect(json.data.scheduler_last_run_at).toBeNull(); // 没有心跳记录时为 null
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)")
      .bind("scheduler_last_run_at", "123456").run();
    const res2 = await miscRoutes.request("/stats", {}, env);
    const json2 = (await res2.json()) as { data: { scheduler_last_run_at: number | null } };
    expect(json2.data.scheduler_last_run_at).toBe(123456);
  });
  it("cron/preview 返回 5 个时间与描述", async () => {
    const rule = encodeURIComponent(JSON.stringify({ type: "interval", mode: "fixed", value: 30, unit: "m" }));
    const res = await miscRoutes.request(`/cron/preview?rule=${rule}`, {}, env);
    const json = (await res.json()) as { data: { times: number[]; describe: string } };
    expect(json.data.times).toHaveLength(5);
    expect(json.data.describe).toContain("30");
  });
  it("非法规则返回 400", async () => {
    const rule = encodeURIComponent(JSON.stringify({ type: "cron", expr: "bad" }));
    const res = await miscRoutes.request(`/cron/preview?rule=${rule}`, {}, env);
    expect(res.status).toBe(400);
  });
});
