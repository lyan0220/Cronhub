import { describe, it, expect, beforeEach } from "vitest";
import tokenRoutes from "../src/server/routes/tokens";
import triggerRoutes from "../src/server/routes/trigger";
import { FakeD1 } from "./helpers/fake-d1";
import type { Env } from "../src/server/types";

let db: FakeD1;
let env: Env;
beforeEach(() => {
  db = new FakeD1();
  env = { DB: db as unknown as D1Database, ASSETS: null as never, ADMIN_PASSWORD: "pw", TOKEN_ENC_KEY: "enckey" };
});

function tokenReq(path: string, init?: RequestInit) {
  return tokenRoutes.request(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers as Record<string, string>) },
  }, env);
}

function triggerReq(headers?: Record<string, string>, method: "GET" | "HEAD" | "POST" = "POST") {
  return triggerRoutes.request("/", { method, headers }, env);
}

/** 建一个令牌并返回明文（只在本用例生命周期内存在） */
async function createToken(name = "外部 cron"): Promise<{ id: number; token: string }> {
  const res = await tokenReq("/", { method: "POST", body: JSON.stringify({ name }) });
  const json = (await res.json()) as { data: { id: number; token: string } };
  return { id: json.data.id, token: json.data.token };
}

describe("API 令牌与外部触发", () => {
  it("创建令牌：201，明文格式合法且只存在于创建响应，库里只有哈希与前缀", async () => {
    const res = await tokenReq("/", { method: "POST", body: JSON.stringify({ name: "外部 cron" }) });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: { id: number; name: string; token: string; token_prefix: string; last_used_at: number | null } };
    expect(json.data.name).toBe("外部 cron");
    expect(json.data.token).toMatch(/^chb_[A-Za-z0-9_-]{43}$/);
    expect(json.data.token_prefix).toBe(json.data.token.slice(0, 10));
    expect(json.data.last_used_at).toBeNull();

    expect(db.tokens).toHaveLength(1);
    const row = JSON.stringify(db.tokens[0]);
    expect(row).not.toContain(json.data.token); // 明文不落库
    expect(row).toContain("token_hash");
  });

  it("创建令牌：名称必填且 ≤50 字", async () => {
    expect((await tokenReq("/", { method: "POST", body: JSON.stringify({ name: "  " }) })).status).toBe(400);
    expect((await tokenReq("/", { method: "POST", body: JSON.stringify({ name: "x".repeat(51) }) })).status).toBe(400);
    expect(db.tokens).toHaveLength(0);
  });

  it("列表只含脱敏字段，不泄露哈希与明文", async () => {
    const { token } = await createToken();
    const json = (await (await tokenReq("/")).json()) as { data: { tokens: Array<Record<string, unknown>> } };
    expect(json.data.tokens).toHaveLength(1);
    const raw = JSON.stringify(json);
    expect(raw).not.toContain(token);
    expect(raw).not.toContain("token_hash");
    expect(json.data.tokens[0].token_prefix).toBe(token.slice(0, 10));
    expect(json.data.tokens[0].last_used_at ?? null).toBeNull();
  });

  it("外部触发：缺少或无效令牌一律 401", async () => {
    expect((await triggerReq()).status).toBe(401);
    expect((await triggerReq({ Authorization: "Token chb_abc" })).status).toBe(401);
    expect((await triggerReq({ Authorization: "Bearer chb_wrong" })).status).toBe(401);
    expect(db.tokens).toHaveLength(0);
  });

  it("有效令牌触发一轮调度：空库返回零值、写调度器心跳、更新 last_used_at", async () => {
    const { token } = await createToken();
    const res = await triggerReq({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { triggered: number; failed: number; probed: number; down: number } };
    expect(json.data).toEqual({ triggered: 0, failed: 0, probed: 0, down: 0 });
    expect(db.tokens[0].last_used_at).toBeGreaterThan(0);
    // 外部触发同样写调度器心跳：纯外部驱动时仪表盘判活依然成立
    expect(db.settings.get("scheduler_last_run_at")).toBeDefined();
  });

  it("GET/HEAD 不触发调度，即使带有效令牌", async () => {
    const { token } = await createToken();
    for (const method of ["GET", "HEAD"] as const) {
      const res = await triggerReq({ Authorization: `Bearer ${token}` }, method);
      expect(res.status).toBe(404);
      expect(db.settings.get("scheduler_last_run_at")).toBeUndefined();
    }
  });

  it("GET/HEAD 不会触发调度，即使未提供令牌", async () => {
    for (const method of ["GET", "HEAD"] as const) {
      const res = await triggerReq(undefined, method);
      expect(res.status).not.toBe(200);
      expect(db.settings.get("scheduler_last_run_at")).toBeUndefined();
    }
  });

  it("撤销令牌后再触发 401，列表为空；删除不存在的令牌 404", async () => {
    const { id, token } = await createToken();
    expect((await tokenReq("/999", { method: "DELETE" })).status).toBe(404);
    expect((await tokenReq(`/${id}`, { method: "DELETE" })).status).toBe(200);
    expect((await triggerReq({ Authorization: `Bearer ${token}` })).status).toBe(401);
    const json = (await (await tokenReq("/")).json()) as { data: { tokens: unknown[] } };
    expect(json.data.tokens).toHaveLength(0);
  });

  it("认证前按 IP 限流：无令牌洪水也直接 429", async () => {
    env.RATE_LIMITER = { limit: async () => ({ success: false }) };
    expect((await triggerReq()).status).toBe(429);
  });

  it("认证后全局限流：命中返回 429（按 IP 一层放行、仅全局 key 拒绝）", async () => {
    env.RATE_LIMITER = { limit: async (k) => ({ success: k.key !== "api_trigger" }) };
    const { token } = await createToken();
    const res = await triggerReq({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toContain("频繁");
  });

  it("两层限流独立计数：按 IP key 在认证前消耗，全局 key 仅在令牌通过后消耗", async () => {
    const keys: string[] = [];
    env.RATE_LIMITER = { limit: async (k) => { keys.push(k.key); return { success: true }; } };
    await triggerReq(); // 无令牌：401，但按 IP 的配额已消耗
    expect((await triggerReq()).status).toBe(401);
    expect(keys).toEqual(["trigger:unknown", "trigger:unknown"]);
    const { token } = await createToken();
    await triggerReq({ Authorization: `Bearer ${token}` });
    expect(keys[keys.length - 1]).toBe("api_trigger");
  });
});
