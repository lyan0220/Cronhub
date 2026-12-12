import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildNotifyRequest, isNotifyType, notifyJobFailed, notifyMonitorDown, notifyTest, sendNotify } from "../src/server/notify";
import notifyRoutes from "../src/server/routes/notify";
import type { ChannelRow } from "../src/server/notify";
import { FakeD1 } from "./helpers/fake-d1";

const cfg = { type: "generic" as const, url: "https://hooks.example.com/x" };
const payload = { event: "job_failed" as const, title: "T", body: "B" };

describe("isNotifyType", () => {
  it("白名单内的渠道类型合法，其余拒绝", () => {
    for (const t of ["wecom", "feishu", "telegram", "bark", "generic"]) expect(isNotifyType(t)).toBe(true);
    for (const t of ["hack", "", "WECOM", 1, null]) expect(isNotifyType(t)).toBe(false);
  });
});

describe("buildNotifyRequest", () => {
  it("企业微信 markdown 消息：标题加粗，正文换行保留", () => {
    const r = buildNotifyRequest({ type: "wecom", url: "https://qyapi/x" }, payload);
    expect(JSON.parse(r.body)).toEqual({ msgtype: "markdown", markdown: { content: "**T**\nB" } });
  });
  it("单行消息（body 为空）不带尾换行", () => {
    const r = buildNotifyRequest({ type: "wecom", url: "https://qyapi/x" }, { event: "test", title: "T", body: "" });
    expect(JSON.parse(r.body)).toEqual({ msgtype: "markdown", markdown: { content: "**T**" } });
  });
  it("飞书 text 消息结构", () => {
    const r = buildNotifyRequest({ type: "feishu", url: "https://feishu/x" }, payload);
    expect(JSON.parse(r.body)).toEqual({ msg_type: "text", content: { text: "T\nB" } });
  });
  it("telegram HTML：标题加粗，正文转义尖括号与 &", () => {
    const r = buildNotifyRequest({ type: "telegram", url: "https://tg/x" }, {
      event: "monitor_down", title: "🚨 监控告警", body: "目标：https://a.b/<x>&y",
    });
    expect(JSON.parse(r.body)).toEqual({
      text: "<b>🚨 监控告警</b>\n目标：https://a.b/&lt;x&gt;&amp;y",
      parse_mode: "HTML",
    });
  });
  it("bark 携带 title/body/group", () => {
    const r = buildNotifyRequest({ type: "bark", url: "https://api.day.app/k" }, payload);
    expect(JSON.parse(r.body)).toEqual({ title: "T", body: "B", group: "Cronhub" });
  });
  it("generic 原样透传 payload 字段", () => {
    const r = buildNotifyRequest(cfg, payload);
    expect(JSON.parse(r.body)).toEqual(payload);
  });
});

describe("统一文案构造器", () => {
  it("单行消息：[对象名] [emoji 状态] 原因", () => {
    const p = notifyJobFailed({ name: "每日签到", error: "GitHub API 422: no ref" });
    expect(p.event).toBe("job_failed");
    expect(p.title).toBe("[每日签到] [❌ 触发失败] GitHub API 422: no ref");
    expect(p.body).toBe("");
  });

  it("联动信息是唯一的第二行", () => {
    const noLink = notifyMonitorDown({ name: "后台", error: "探测超时（10s 无响应）" });
    expect(noLink.title).toBe("[后台] [🔴 离线] 探测超时（10s 无响应）");
    expect(noLink.body).toBe("");
    const linked = notifyMonitorDown({ name: "后台", error: "探测超时（10s 无响应）", linkJobName: "重启" });
    expect(linked.body).toBe("已联动触发「重启」");
  });

  it("测试通知是单行消息", () => {
    const p = notifyTest({ channelName: "值班群" });
    expect(p.title).toBe("[值班群] [🔔 连通正常]");
    expect(p.body).toBe("");
  });
});

describe("sendNotify", () => {
  it("2xx 返回 true", async () => {
    const f = vi.fn(async () => new Response(null, { status: 200 }));
    expect(await sendNotify(cfg, payload, f)).toBe(true);
  });
  it("非 2xx 与网络异常都返回 false，不抛出", async () => {
    expect(await sendNotify(cfg, payload, vi.fn(async () => new Response(null, { status: 500 })))).toBe(false);
    expect(await sendNotify(cfg, payload, vi.fn(async () => { throw new Error("down"); }))).toBe(false);
  });
  it("发送前复验 Webhook 公网地址，拒绝存量私网目标", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));
    expect(await sendNotify({ ...cfg, url: "https://127.0.0.1/admin" }, payload, fetchFn)).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

function makeEnv() {
  const db = new FakeD1();
  return { env: { DB: db as unknown as D1Database, ASSETS: null as never, ADMIN_PASSWORD: "pw", TOKEN_ENC_KEY: "k" }, db };
}

const channel = (over: Partial<ChannelRow> = {}): ChannelRow => ({
  id: 1, name: "运维群", type: "wecom", url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc",
  created_at: 0, updated_at: 0, ...over,
});

describe("notify 渠道路由", () => {
  beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000));
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("GET /channels 列出渠道（地址掩码，不泄露完整 Webhook）", async () => {
    const { env, db } = makeEnv();
    db.channels.push(channel());
    const res = await notifyRoutes.request("/channels", {}, env);
    const json = (await res.json()) as { data: { channels: Array<{ id: number; name: string; url: string }> } };
    expect(json.data.channels).toHaveLength(1);
    expect(json.data.channels[0].url).toBe("https://qyapi.weixin.qq.com/****=abc");
    expect(json.data.channels[0].url).not.toContain("key=");
  });

  it("POST 校验名称/类型/URL 后创建", async () => {
    const { env } = makeEnv();
    const bad = await notifyRoutes.request("/channels", {
      method: "POST", body: JSON.stringify({ name: "", type: "wecom", url: "https://x.com" }),
      headers: { "Content-Type": "application/json" },
    }, env);
    expect(bad.status).toBe(400);
    const noHttps = await notifyRoutes.request("/channels", {
      method: "POST", body: JSON.stringify({ name: "n", type: "wecom", url: "http://x.com" }),
      headers: { "Content-Type": "application/json" },
    }, env);
    expect(noHttps.status).toBe(400);
    const privateAddress = await notifyRoutes.request("/channels", {
      method: "POST", body: JSON.stringify({ name: "n", type: "wecom", url: "https://[::ffff:7f00:1]/hook" }),
      headers: { "Content-Type": "application/json" },
    }, env);
    expect(privateAddress.status).toBe(400);
    const ok = await notifyRoutes.request("/channels", {
      method: "POST", body: JSON.stringify({ name: "新渠道", type: "telegram", url: "https://api.telegram.org/botT/sendMessage?chat_id=1" }),
      headers: { "Content-Type": "application/json" },
    }, env);
    expect(ok.status).toBe(201);
  });

  it("PUT 编辑：url 留空保持原地址，填写则覆盖", async () => {
    const { env, db } = makeEnv();
    db.channels.push(channel());
    const keep = await notifyRoutes.request("/channels/1", {
      method: "PUT", body: JSON.stringify({ name: "改名", type: "wecom", url: "" }),
      headers: { "Content-Type": "application/json" },
    }, env);
    const keepJson = (await keep.json()) as { data: { name: string; url: string } };
    expect(keepJson.data.name).toBe("改名");
    expect(keepJson.data.url).toBe("https://qyapi.weixin.qq.com/****=abc"); // 未覆盖（掩码不变）
    expect(String(db.channels[0].url)).toMatch(/^enc:v1:/); // 旧明文编辑后升级为密文
    const replace = await notifyRoutes.request("/channels/1", {
      method: "PUT", body: JSON.stringify({ name: "改名", type: "wecom", url: "https://new.example.com/hook" }),
      headers: { "Content-Type": "application/json" },
    }, env);
    const repJson = (await replace.json()) as { data: { url: string } };
    expect(repJson.data.url).toBe("https://new.example.com/****hook");
    expect(String(db.channels[0].url)).toMatch(/^enc:v1:/);
    expect(String(db.channels[0].url)).not.toContain("new.example.com");
  });

  it("DELETE 删除渠道", async () => {
    const { env, db } = makeEnv();
    db.channels.push(channel());
    const res = await notifyRoutes.request("/channels/1", { method: "DELETE" }, env);
    expect(res.status).toBe(200);
    expect(db.channels).toHaveLength(0);
  });

  it("单渠道测试：按该渠道地址发送；失败返回 502", async () => {
    const { env, db } = makeEnv();
    db.channels.push(channel());
    const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      new Response(null, { status: String(input).includes("qyapi") ? 200 : 404 }));
    vi.stubGlobal("fetch", f);
    const ok = await notifyRoutes.request("/channels/1/test", { method: "POST" }, env);
    expect(ok.status).toBe(200);
    expect(f.mock.calls[0][0]).toBe("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc");
    const body = JSON.parse(f.mock.calls[0][1]!.body as string) as { markdown: { content: string } };
    expect(body.markdown.content).toContain("运维群");

    f.mock.calls.length = 0;
    db.channels[0].url = "https://dead.example.com/hook";
    const bad = await notifyRoutes.request("/channels/1/test", { method: "POST" }, env);
    expect(bad.status).toBe(502);
    vi.unstubAllGlobals();
  });

  it("全局阈值：GET 默认 0；PUT 校验 0-100 并保存", async () => {
    const { env, db } = makeEnv();
    const init = await notifyRoutes.request("/config", {}, env);
    expect(((await init.json()) as { data: { auto_pause_threshold: number } }).data.auto_pause_threshold).toBe(0);
    const bad = await notifyRoutes.request("/config", {
      method: "PUT", body: JSON.stringify({ auto_pause_threshold: 101 }),
      headers: { "Content-Type": "application/json" },
    }, env);
    expect(bad.status).toBe(400);
    await notifyRoutes.request("/config", {
      method: "PUT", body: JSON.stringify({ auto_pause_threshold: 3 }),
      headers: { "Content-Type": "application/json" },
    }, env);
    expect(db.settings.get("notify_auto_pause_threshold")).toBe("3");
  });
});
