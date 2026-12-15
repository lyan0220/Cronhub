import { describe, it, expect, beforeEach } from "vitest";
import { ensureMigrated, _resetMigrated } from "../src/server/migrations";
import { FakeD1 } from "./helpers/fake-d1";
import type { Env } from "../src/server/types";

function makeEnv(db: FakeD1): Env {
  return { DB: db as unknown as D1Database, ASSETS: null as never, ADMIN_PASSWORD: "pw", TOKEN_ENC_KEY: "enckey" };
}

function legacyJob(): Record<string, unknown> {
  return {
    id: 1, name: "j", account_id: 1, repo: "a/b", trigger_type: "workflow_dispatch",
    workflow_id: "w.yml", event_type: null, ref: "main", inputs_json: null,
    schedule_json: "{}", enabled: 1, next_run_at: 1, last_run_at: null,
    created_at: 1, updated_at: 1,
  };
}

function legacyRun(): Record<string, unknown> {
  return {
    id: 1, job_id: 1, triggered_at: 1, source: "schedule", status: "success",
    http_status: 204, error_message: null,
  };
}

describe("ensureMigrated", () => {
  beforeEach(() => _resetMigrated());

  it("老库补列：存量任务行获得默认值（通知默认关闭），runs 获得追踪列，迁移记录落库", async () => {
    const db = new FakeD1();
    db.jobs.push(legacyJob());
    db.runs.push(legacyRun());
    await ensureMigrated(makeEnv(db));
    expect(db.migrations).toEqual([1, 2, 3, 4, 5, 6]);
    expect(db.jobs[0].notify).toBe(0);
    expect(db.jobs[0].fail_streak).toBe(0);
    expect(db.jobs[0].timezone).toBeNull();
    expect(db.jobs[0].notify_channel_ids).toBeNull();
    // 迁移 2：runs 表的 GitHub 结果追踪列补齐，存量行 gh_state 为 NULL（不参与追踪）
    expect(db.runs[0].gh_state).toBeNull();
    expect(db.runs[0].gh_run_id).toBeNull();
    expect(db.runs[0].gh_conclusion).toBeNull();
  });

  it("把旧 notify_config 迁移为默认渠道并拆出阈值", async () => {
    const db = new FakeD1();
    db.jobs.push(legacyJob());
    db.settings.set("notify_config", JSON.stringify({ type: "wecom", url: "https://qyapi/old", auto_pause_threshold: 3 }));
    await ensureMigrated(makeEnv(db));
    expect(db.migrations).toEqual([1, 2, 3, 4, 5, 6]);
    expect(db.channels).toHaveLength(1);
    expect(db.channels[0]).toMatchObject({ name: "默认渠道", type: "wecom", url: "https://qyapi/old" });
    expect(db.settings.get("notify_auto_pause_threshold")).toBe("3");
    expect(db.settings.has("notify_config")).toBe(false);
  });

  it("没有旧配置时不产生渠道，阈值缺省为空", async () => {
    const db = new FakeD1();
    await ensureMigrated(makeEnv(db));
    expect(db.channels).toHaveLength(0);
    expect(db.settings.has("notify_auto_pause_threshold")).toBe(false);
  });

  it("重复调用是幂等 no-op（isolate 缓存 + 迁移记录）", async () => {
    const db = new FakeD1();
    const env = makeEnv(db);
    await ensureMigrated(env);
    await ensureMigrated(env); // 不应再执行 ALTER / 重复写迁移行 / 重复建渠道
    expect(db.migrations).toEqual([1, 2, 3, 4, 5, 6]);
    expect(db.channels).toHaveLength(0);
  });

  it("迁移已记录的库直接跳过", async () => {
    const db = new FakeD1();
    db.migrations.push(1, 2, 3, 4, 5);
    await ensureMigrated(makeEnv(db));
    expect(db.migrations).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("ALTER 撞上已存在的列（新库经 schema.sql 建表）按已生效处理", async () => {
    const db = new FakeD1();
    // 模拟新版 schema.sql 建出的库：新列已存在但 schema_migrations 为空
    db.jobs.push({ ...legacyJob(), notify: 0, fail_streak: 0, timezone: "UTC", notify_channel_ids: null });
    db.runs.push({
      ...legacyRun(),
      gh_run_id: null, gh_state: null, gh_conclusion: null, gh_run_url: null, gh_completed_at: null,
    });
    await ensureMigrated(makeEnv(db));
    expect(db.migrations).toEqual([1, 2, 3, 4, 5, 6]);
    expect(db.jobs[0].timezone).toBe("UTC"); // 未被默认值覆盖
    expect(db.runs[0].gh_state).toBeNull();
  });
});
