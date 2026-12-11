import { describe, it, expect, vi } from "vitest";
import { triggerGithub, verifyGithubToken } from "../src/server/github";
import { SubrequestBudget } from "../src/server/budget";

function res(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

describe("triggerGithub", () => {
  const wfCfg = {
    repo: "alice/repo1", triggerType: "workflow_dispatch" as const,
    workflowId: "run.yml", ref: "main", inputsJson: null,
  };

  it("204 视为成功", async () => {
    const fn = vi.fn(async () => res(204));
    const r = await triggerGithub("tok", wfCfg, fn as unknown as typeof fetch);
    expect(r).toEqual({ ok: true, httpStatus: 204 });
  });
  it("workflow_dispatch 请求 URL 与 body 正确", async () => {
    const fn = vi.fn(async (_url: string, _init?: RequestInit) => res(204));
    await triggerGithub("tok", { ...wfCfg, inputsJson: '{"foo":"bar"}' }, fn as unknown as typeof fetch);
    const [url, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/alice/repo1/actions/workflows/run.yml/dispatches");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ ref: "main", inputs: { foo: "bar" } });
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });
  it("repository_dispatch 请求正确", async () => {
    const fn = vi.fn(async (_url: string, _init?: RequestInit) => res(204));
    await triggerGithub("tok", {
      repo: "bob/repo2", triggerType: "repository_dispatch",
      eventType: "cron", inputsJson: '{"k":"v"}',
    }, fn as unknown as typeof fetch);
    const [url, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/bob/repo2/dispatches");
    expect(JSON.parse(init.body as string)).toEqual({ event_type: "cron", client_payload: { k: "v" } });
  });
  it("拒绝仓库和 workflow 路径穿越，且不会发出请求", async () => {
    const fn = vi.fn(async () => res(204));
    const badRepo = await triggerGithub("tok", { ...wfCfg, repo: "alice/../other" }, fn as unknown as typeof fetch);
    const badWorkflow = await triggerGithub("tok", { ...wfCfg, workflowId: "../other.yml" }, fn as unknown as typeof fetch);
    expect(badRepo.ok).toBe(false);
    expect(badWorkflow.ok).toBe(false);
    expect(fn).not.toHaveBeenCalled();
  });
  it("允许子目录 workflow 路径并按路径段编码", async () => {
    const fn = vi.fn(async (_url: string, _init?: RequestInit) => res(204));
    await triggerGithub("tok", { ...wfCfg, workflowId: "ci/release.yml" }, fn as unknown as typeof fetch);
    expect(String(fn.mock.calls[0][0])).toContain("/actions/workflows/ci/release.yml/dispatches");
  });
  it("404 返回错误并带 GitHub 消息", async () => {
    const r = await triggerGithub("tok", wfCfg, (async () => res(404, { message: "Not Found" })) as unknown as typeof fetch);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.httpStatus).toBe(404);
      expect(r.error).toContain("Not Found");
    }
  });
  it("非法 inputs JSON 报错", async () => {
    const r = await triggerGithub("tok", { ...wfCfg, inputsJson: "not-json" }, (async () => res(204)) as unknown as typeof fetch);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("inputs");
  });

  it("5xx 瞬时失败重试一次后成功", async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce(res(502))
      .mockResolvedValueOnce(res(204));
    const r = await triggerGithub("tok", wfCfg, fn as unknown as typeof fetch, 15_000, 1);
    expect(r).toEqual({ ok: true, httpStatus: 204 });
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it("429 重试后仍失败，返回最后一次的结果", async () => {
    const fn = vi.fn(async () => res(429, { message: "Too Many Requests" }));
    const r = await triggerGithub("tok", wfCfg, fn as unknown as typeof fetch, 15_000, 1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.httpStatus).toBe(429);
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it("404 是明确失败，不重试", async () => {
    const fn = vi.fn(async () => res(404, { message: "Not Found" }));
    await triggerGithub("tok", wfCfg, fn as unknown as typeof fetch, 15_000, 1);
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it("网络异常重试一次后成功", async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(res(204));
    const r = await triggerGithub("tok", wfCfg, fn as unknown as typeof fetch, 15_000, 1);
    expect(r).toEqual({ ok: true, httpStatus: 204 });
  });
  it("初次派发预算耗尽时不发送请求", async () => {
    const fn = vi.fn(async () => res(204));
    const r = await triggerGithub("tok", wfCfg, fn as unknown as typeof fetch, 15_000, 1, {
      budget: new SubrequestBudget(0),
    });
    expect(r).toMatchObject({ ok: false, budgetExhausted: true });
    expect(fn).not.toHaveBeenCalled();
  });
  it("重试预算耗尽时保留首次网络失败结果", async () => {
    const fn = vi.fn(async () => res(502));
    const r = await triggerGithub("tok", wfCfg, fn as unknown as typeof fetch, 15_000, 1, {
      budget: new SubrequestBudget(1),
    });
    expect(r).toMatchObject({ ok: false, httpStatus: 502 });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("verifyGithubToken", () => {
  it("有效 token 返回 login", async () => {
    const r = await verifyGithubToken("tok", (async () => res(200, { login: "alice" })) as unknown as typeof fetch);
    expect(r).toEqual({ ok: true, login: "alice" });
  });
  it("401 返回错误", async () => {
    const r = await verifyGithubToken("bad", (async () => res(401)) as unknown as typeof fetch);
    expect(r.ok).toBe(false);
  });
});
