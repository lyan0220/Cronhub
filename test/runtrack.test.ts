import { describe, it, expect, vi } from "vitest";
import { pollGhRuns, TRACK_WINDOW_MS } from "../src/server/runtrack";
import { SubrequestBudget } from "../src/server/budget";
import { encryptText } from "../src/server/crypto";
import { FakeD1 } from "./helpers/fake-d1";
import type { Env } from "../src/server/types";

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

function addJob(db: FakeD1, over: Record<string, unknown> = {}) {
  db.jobs.push({
    id: db.jobs.length + 1, name: `job${db.jobs.length + 1}`, account_id: 1, repo: "alice/repo1",
    trigger_type: "workflow_dispatch", workflow_id: "run.yml", event_type: null,
    ref: "main", inputs_json: null,
    schedule_json: JSON.stringify({ type: "interval", mode: "fixed", value: 45, unit: "m" }),
    enabled: 1, next_run_at: NOW - 1_000, last_run_at: null, created_at: NOW, updated_at: NOW,
    notify: 0, fail_streak: 0, timezone: null, notify_channel_ids: null,
    ...over,
  });
}

/** 待追踪的 runs 行：默认「1 分钟前成功触发、尚未匹配到 run」 */
function addRun(db: FakeD1, over: Record<string, unknown> = {}) {
  db.runs.push({
    id: db.runs.length + 1, job_id: 1, triggered_at: NOW - 60_000, source: "schedule",
    status: "success", http_status: 204, error_message: null,
    gh_run_id: null, gh_state: "waiting", gh_conclusion: null, gh_run_url: null, gh_completed_at: null,
    ...over,
  });
}

/** GitHub Runs API 返回的一条 run（默认：已失败、70 秒前创建） */
function ghRun(over: Record<string, unknown> = {}) {
  return {
    id: 501,
    created_at: new Date(NOW - 70_000).toISOString(),
    updated_at: new Date(NOW - 10_000).toISOString(),
    head_branch: "main", status: "completed", conclusion: "failure",
    html_url: "https://github.com/alice/repo1/actions/runs/501",
    ...over,
  };
}

/** 构造 fake fetch：workflow runs 列表 / 单条 run / webhook 各自可辨 */
function ghFetch(list: Record<string, unknown>[], single?: Record<string, unknown>) {
  return vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    if (/\/repos\/alice\/repo1\/actions\/runs\/\d+$/.test(url)) {
      return new Response(JSON.stringify(single ?? list[0]), { status: 200 });
    }
    if (url.includes("/api.github.com/")) {
      return new Response(JSON.stringify({ total_count: list.length, workflow_runs: list }), { status: 200 });
    }
    // 其余按 webhook 目标处理
    return new Response(null, { status: 200 });
  });
}

function webhookCalls(fetchFn: ReturnType<typeof ghFetch>) {
  return fetchFn.mock.calls.filter(([u]) => !String(u).includes("api.github.com"));
}

describe("pollGhRuns", () => {
  it("waiting 行匹配到失败的 run：回填 done 并按任务渠道发 workflow_failed 通知", async () => {
    const { env, db } = await makeEnv();
    addJob(db, { notify: 1 });
    addRun(db);
    // generic 渠道原文透传 payload，便于直接断言 event 字段
    db.channels.push({ id: 1, name: "通用", type: "generic", url: "https://hooks.test/generic", created_at: NOW, updated_at: NOW });
    const fetchFn = ghFetch([ghRun()]);

    const r = await pollGhRuns(env, NOW, fetchFn);

    expect(r.matched).toBe(1);
    expect(r.updated).toBe(1);
    expect(db.runs[0]).toMatchObject({
      gh_state: "done", gh_run_id: 501, gh_conclusion: "failure",
      gh_run_url: "https://github.com/alice/repo1/actions/runs/501",
    });
    const calls = webhookCalls(fetchFn);
    expect(calls).toHaveLength(1);
    const body = JSON.parse((calls[0]![1] as RequestInit).body as string) as Record<string, unknown>;
    expect(body.event).toBe("workflow_failed");
    expect(String(body.title)).toContain("[job1] [❌ 执行失败] failure");
    expect(String(body.body)).toContain("https://github.com/alice/repo1/actions/runs/501");
  });

  it("waiting 行匹配到进行中的 run：绑定 run id 推进 running，不发通知", async () => {
    const { env, db } = await makeEnv();
    addJob(db, { notify: 1 });
    addRun(db);
    const fetchFn = ghFetch([ghRun({ status: "in_progress", conclusion: null, updated_at: new Date(NOW - 70_000).toISOString() })]);

    const r = await pollGhRuns(env, NOW, fetchFn);

    expect(r.matched).toBe(1);
    expect(db.runs[0]).toMatchObject({ gh_state: "running", gh_run_id: 501, gh_conclusion: null });
    expect(webhookCalls(fetchFn)).toHaveLength(0);
  });

  it("running 行按 run id 刷新：完成且成功 → done，配置了渠道也不发通知", async () => {
    const { env, db } = await makeEnv();
    addJob(db, { notify: 1 });
    addRun(db, { gh_state: "running", gh_run_id: 501 });
    db.channels.push({ id: 1, name: "群机器人", type: "wecom", url: "https://hooks.test/wecom", created_at: NOW, updated_at: NOW });
    const fetchFn = ghFetch([], ghRun({ conclusion: "success" }));

    const r = await pollGhRuns(env, NOW, fetchFn);

    expect(r.updated).toBe(1);
    expect(db.runs[0]).toMatchObject({ gh_state: "done", gh_conclusion: "success", gh_completed_at: Date.parse(ghRun().updated_at as string) });
    expect(webhookCalls(fetchFn)).toHaveLength(0);
  });

  it("并发轮询同一失败 run 只回填并发送一次告警", async () => {
    const { env, db } = await makeEnv();
    addJob(db, { notify: 1 });
    addRun(db);
    db.channels.push({ id: 1, name: "通用", type: "generic", url: "https://hooks.example.com/generic", created_at: NOW, updated_at: NOW });
    let arrivals = 0;
    let release!: () => void;
    const bothListsRequested = new Promise<void>((resolve) => { release = resolve; });
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("api.github.com")) {
        arrivals++;
        if (arrivals === 2) release();
        await bothListsRequested;
        return new Response(JSON.stringify({ total_count: 1, workflow_runs: [ghRun()] }), { status: 200 });
      }
      return new Response(null, { status: 200 });
    });

    await Promise.all([
      pollGhRuns(env, NOW, fetchFn),
      pollGhRuns(env, NOW, fetchFn),
    ]);

    expect(db.runs[0].gh_state).toBe("done");
    expect(webhookCalls(fetchFn)).toHaveLength(1);
  });

  it("超过追踪窗口仍未决：置 unknown 停止轮询，不再请求 GitHub", async () => {
    const { env, db } = await makeEnv();
    addJob(db);
    addRun(db, { triggered_at: NOW - TRACK_WINDOW_MS - 1_000 });
    const fetchFn = ghFetch([ghRun()]);

    const r = await pollGhRuns(env, NOW, fetchFn);

    expect(r.expired).toBe(1);
    expect(db.runs[0].gh_state).toBe("unknown");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("同 repo 的 run 先到先得：不会被第二个待追踪行重复绑定", async () => {
    const { env, db } = await makeEnv();
    addJob(db); // job1
    addJob(db, { name: "job2" }); // job2 同 repo
    addRun(db, { job_id: 1, triggered_at: NOW - 70_000 }); // 更早 → 先处理
    addRun(db, { job_id: 2, triggered_at: NOW - 30_000 });
    // 列表里只有一条 run：只有第一行能绑
    const fetchFn = ghFetch([ghRun()]);

    await pollGhRuns(env, NOW, fetchFn);

    // 第一行（更早触发）直接绑定并回填结论；第二行拿不到未被占用的 run，保持 waiting
    expect(db.runs[0]).toMatchObject({ gh_state: "done", gh_run_id: 501 });
    expect(db.runs[1]).toMatchObject({ gh_state: "waiting", gh_run_id: null });
  });

  it("占用窗口含 48h 前 2 分钟区间：极端边界的已占用 run 不重复绑定", async () => {
    const { env, db } = await makeEnv();
    addJob(db);
    // 占用行 triggered_at 落在 (now-48h-2min, now-48h]：本行逼近追踪窗口
    // 下沿（now-24h+1min）、候选 created_at 可低至 triggered_at-2min 时，
    // 占用行正是在这个区间内绑定的，占用查询必须覆盖到它。
    addRun(db, {
      triggered_at: NOW - 2 * TRACK_WINDOW_MS - 60_000,
      gh_state: "done", gh_run_id: 501, gh_conclusion: "failure",
    });
    addRun(db, { triggered_at: NOW - TRACK_WINDOW_MS + 60_000 });
    const fetchFn = ghFetch([ghRun({
      created_at: new Date(NOW - TRACK_WINDOW_MS - 60_000).toISOString(),
    })]);

    const r = await pollGhRuns(env, NOW, fetchFn);

    expect(r.matched).toBe(0);
    expect(db.runs[1]).toMatchObject({ gh_state: "waiting", gh_run_id: null });
  });

  it("同 repo 多行同轮只查一次占用集合，且不重复绑定", async () => {
    const { env, db } = await makeEnv();
    addJob(db); // job1
    addJob(db, { name: "job2" }); // job2 同 repo
    addJob(db, { name: "job3" }); // job3 同 repo
    addRun(db, { job_id: 1, triggered_at: NOW - 70_000 });
    addRun(db, { job_id: 2, triggered_at: NOW - 60_000 });
    addRun(db, { job_id: 3, triggered_at: NOW - 50_000 });
    // 列表两条 run：前两行各绑一条，第三行无未占用 run 保持 waiting
    const fetchFn = ghFetch([
      ghRun(),
      ghRun({ id: 502, created_at: new Date(NOW - 65_000).toISOString(), html_url: "https://github.com/alice/repo1/actions/runs/502" }),
    ]);
    let takenQueries = 0;
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (sql.includes("DISTINCT r2.gh_run_id")) takenQueries++;
      return origPrepare(sql);
    };

    await pollGhRuns(env, NOW, fetchFn);

    expect(takenQueries).toBe(1);
    const bound = db.runs.map((r) => r.gh_run_id).filter((x) => x !== null);
    expect(new Set(bound).size).toBe(bound.length);
    expect(bound).toHaveLength(2);
    expect(db.runs[2]).toMatchObject({ gh_state: "waiting", gh_run_id: null });
  });

  it("workflow_dispatch 分支不匹配的 run 不绑定", async () => {
    const { env, db } = await makeEnv();
    addJob(db, { ref: "main" });
    addRun(db);
    const fetchFn = ghFetch([ghRun({ head_branch: "dev" })]);

    const r = await pollGhRuns(env, NOW, fetchFn);

    expect(r.matched).toBe(0);
    expect(db.runs[0]).toMatchObject({ gh_state: "waiting", gh_run_id: null });
  });

  it("repository_dispatch 任务按事件过滤匹配 runs 列表", async () => {
    const { env, db } = await makeEnv();
    addJob(db, { trigger_type: "repository_dispatch", workflow_id: null, event_type: "cron", ref: null, notify: 1 });
    addRun(db);
    db.channels.push({ id: 1, name: "群机器人", type: "wecom", url: "https://hooks.test/wecom", created_at: NOW, updated_at: NOW });
    const fetchFn = ghFetch([ghRun()]);

    await pollGhRuns(env, NOW, fetchFn);

    const listCall = fetchFn.mock.calls.find(([u]) => String(u).includes("/actions/runs?"));
    expect(listCall).toBeDefined();
    expect(String(listCall![0])).toContain("event=repository_dispatch");
    expect(db.runs[0]).toMatchObject({ gh_state: "done", gh_conclusion: "failure" });
  });

  it("PAT 解密失败时整轮跳过，行保持原态", async () => {
    const { env, db } = await makeEnv();
    db.accounts[0]!.token_encrypted = "not-ciphertext";
    addJob(db);
    addRun(db);
    const fetchFn = ghFetch([ghRun()]);

    const r = await pollGhRuns(env, NOW, fetchFn);

    expect(r.matched).toBe(0);
    expect(db.runs[0]).toMatchObject({ gh_state: "waiting", gh_run_id: null });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("追踪预算耗尽时保留 waiting 状态并跳过 GitHub 请求", async () => {
    const { env, db } = await makeEnv();
    addJob(db);
    addRun(db);
    const fetchFn = ghFetch([ghRun()]);

    await pollGhRuns(env, NOW, fetchFn, { budget: new SubrequestBudget(0) });

    expect(db.runs[0]).toMatchObject({ gh_state: "waiting", gh_run_id: null });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("账号已删除时将不可追踪的 waiting 行置为 unknown", async () => {
    const { env, db } = await makeEnv();
    addJob(db);
    addRun(db);
    db.accounts.length = 0;
    const fetchFn = ghFetch([ghRun()]);

    await pollGhRuns(env, NOW, fetchFn);

    expect(db.runs[0].gh_state).toBe("unknown");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
