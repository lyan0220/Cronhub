import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import githubRoutes from "../src/server/routes/github";
import { encryptText } from "../src/server/crypto";
import { FakeD1 } from "./helpers/fake-d1";
import type { Env } from "../src/server/types";

const NOW = 1_800_000_000_000;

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

describe("GET /github/workflows", () => {
  beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(NOW));
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("账号或仓库参数不合法返回 400", async () => {
    const { env } = await makeEnv();
    const res = await githubRoutes.request("/workflows?account_id=0&repo=a/b", {}, env);
    expect(res.status).toBe(400);
  });

  it("成功返回映射后的 workflow 列表（数字 ID 为字符串）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      workflows: [
        { id: 101, name: "Build", path: ".github/workflows/build.yml", state: "active" },
        { id: 102, name: null, path: ".github/workflows/sub/deploy.yml", state: "disabled_inactivity" },
      ],
    }), { status: 200 })));
    const { env } = await makeEnv();
    const res = await githubRoutes.request("/workflows?account_id=1&repo=alice/repo1", {}, env);
    const json = (await res.json()) as { data: { workflows: Array<{ id: string; name: string; path: string }> } };
    expect(json.data.workflows).toEqual([
      { id: "101", name: "Build", path: ".github/workflows/build.yml", state: "active" },
      { id: "102", name: "", path: ".github/workflows/sub/deploy.yml", state: "disabled_inactivity" },
    ]);
  });

  it("仓库不存在 / 无权访问映射为 404 与中文提示", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })));
    const { env } = await makeEnv();
    const res = await githubRoutes.request("/workflows?account_id=1&repo=alice/missing", {}, env);
    expect(res.status).toBe(404);
  });

  it("PAT 缺 Actions 读权限映射为 403 与中文提示", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 })));
    const { env } = await makeEnv();
    const res = await githubRoutes.request("/workflows?account_id=1&repo=alice/repo1", {}, env);
    expect(res.status).toBe(403);
  });

  it("网络异常返回 502，不 reject", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    const { env } = await makeEnv();
    const res = await githubRoutes.request("/workflows?account_id=1&repo=alice/repo1", {}, env);
    expect(res.status).toBe(502);
  });
});
