import { createMiddleware } from "hono/factory";
import { getCookie } from "hono/cookie";
import { verifySessionToken } from "./crypto";
import { getAuthState } from "./settings";
import type { Env } from "./types";

// 挂载在 /api/*（auth 路由除外），校验签名会话 Cookie。
// 每个请求都从 D1 primary 读取当前 epoch，确保改密后旧会话立即失效。
export const requireAuth = createMiddleware<{ Bindings: Env }>(async (c, next) => {
  const token = getCookie(c, "session");
  const { epoch } = await getAuthState(c.env);
  if (!token || !(await verifySessionToken(token, c.env.TOKEN_ENC_KEY, epoch))) {
    return c.json({ ok: false, error: "未登录" }, 401);
  }
  await next();
});
