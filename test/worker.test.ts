import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/worker";
import { _resetMigrated } from "../src/server/migrations";
import type { Env } from "../src/server/types";

function makeEnv(): Env {
  const db = {
    withSession: () => db,
    prepare: () => {
      const stmt = {
        bind: () => stmt,
        run: async () => ({ meta: { changes: 0 } }),
        all: async () => ({ results: Array.from({ length: 10 }, (_, id) => ({ id: id + 1 })) }),
      };
      return stmt;
    },
  };
  const assets = { fetch: async () => new Response("asset") };
  return { DB: db as unknown as D1Database, ASSETS: assets as never, ADMIN_PASSWORD: "pw", TOKEN_ENC_KEY: "key" };
}

describe("worker security headers", () => {
  beforeEach(() => _resetMigrated());

  it("adds security headers to static asset responses", async () => {
    const response = await worker.fetch(
      new Request("https://cronhub.example/favicon.svg"),
      makeEnv(),
      { waitUntil: () => {} } as unknown as ExecutionContext,
    );
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Strict-Transport-Security")).toContain("max-age=");
  });

  it("adds security headers to API responses", async () => {
    const response = await worker.fetch(
      new Request("https://cronhub.example/api/not-found"),
      makeEnv(),
      { waitUntil: () => {} } as unknown as ExecutionContext,
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  });
});
