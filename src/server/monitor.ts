// HTTP 心跳监控：周期性探测外部地址（默认浏览器 UA + 可自定义请求头，模拟真实
// 访问），状态变化推送通知并可联动触发任务（离线自动恢复场景）。探测是尽力而为：
// 单个监控的任何异常只影响自己，绝不拖垮其余监控与调度循环。
import { BudgetExhaustedError, type SubrequestBudget } from "./budget";
import { notifyLinkJobFailed, notifyMonitorDown, notifyMonitorUp, getChannels, sendNotify, type ChannelRow, type NotifyPayload } from "./notify";
import { triggerJobOnce, type WaitUntilHost } from "./scheduler";
import {
  DEFAULT_HEARTBEAT_RETENTION_DAYS,
  KEY_HEARTBEATS_RETENTION,
  getSetting,
} from "./settings";
import { checkPublicUrl, isDangerousHeader } from "./ssrf";
import { decryptSecret } from "./crypto";
import type { Env, MonitorRow } from "./types";

/** 单轮探测并发度：单探测最坏 30s 超时，并发 5 压住 cron 触发的墙钟窗口。 */
const PROBE_CONCURRENCY = 5;
/** 每轮探测上限：探测与任务派发/GitHub 追踪/通知共享免费版单次调用 50 subrequest 预算。 */
const PROBES_PER_WAKE = 10;
/** 关键词检查最多读取的响应体字节数：只需"包含"判定，读完超大响应纯属浪费。 */
const KEYWORD_MAX_BYTES = 1024 * 1024;

/** 模拟真实浏览器访问的默认请求头；headers_json 里的同名头覆盖这里 */
const DEFAULT_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
};

export type ProbeResult = {
  status: "up" | "down";
  http_status: number | null;
  latency_ms: number;
  error: string | null;
};

/** 读取响应体前 maxBytes 字节后中断连接（关键词只需子串判定，无需读完整个响应）。 */
async function readBodyPrefix(res: Response, maxBytes = KEYWORD_MAX_BYTES): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let bytes = 0;
  let text = "";
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } catch { /* 读一半断了通常也够判定 */ } finally {
    try { await reader.cancel(); } catch { /* 流可能已自然结束 */ }
  }
  return text;
}

/** 及时释放不再需要的响应体，避免连接挂着等 GC。 */
async function drainBody(res: Response): Promise<void> {
  try { await res.body?.cancel(); } catch { /* 已结束的流 cancel 会报错，忽略 */ }
}

/**
 * 解析期望状态码配置为区间列表：紧凑字符串（"200" / "200,204" / "200-299"）
 * 与旧数字（0 = 任意 2xx，N = 单码）均兼容，无法解析时兜底 200-299。
 */
export function parseExpectedCodes(raw: unknown): Array<[number, number]> {
  if (typeof raw === "number") return raw === 0 ? [[200, 299]] : [[raw, raw]];
  if (typeof raw !== "string") return [[200, 299]];
  const ranges: Array<[number, number]> = [];
  for (const t of raw.split(",").map(s => s.trim()).filter(Boolean)) {
    const m = /^(\d{3})-(\d{3})$/.exec(t);
    if (m) { ranges.push([Number(m[1]), Number(m[2])]); continue; }
    if (/^\d{3}$/.test(t)) { const n = Number(t); ranges.push([n, n]); }
  }
  return ranges.length ? ranges : [[200, 299]];
}

/** 区间列表的规范字符串形式（"200" / "200-299" / "200,204"），列表接口与错误文案用 */
export function normalizeExpectedCodes(raw: unknown): string {
  return parseExpectedCodes(raw)
    .map(([lo, hi]) => (lo === hi ? String(lo) : `${lo}-${hi}`))
    .join(",");
}

// ---- 暂停时段（窗口内跳过探测：不请求、不记心跳、不告警不联动）----

const minuteFmtCache = new Map<string, Intl.DateTimeFormat>();

/** 指定时区下 now 的本地钟点（当日 0 点起的分钟数）；时区名非法返回 null */
function localMinuteOfDay(now: number, tz?: string | null): number | null {
  const key = tz || "UTC";
  let fmt = minuteFmtCache.get(key);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat("en-US", { timeZone: key, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      minuteFmtCache.set(key, fmt);
    } catch {
      return null;
    }
  }
  const [h, m] = fmt.format(new Date(now)).split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}

function hhmmToMinute(v: string | null | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec((v ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  return h <= 23 && min <= 59 ? h * 60 + min : null;
}

/** 当前是否处于暂停窗口（跨天窗口如 22:00-06:00 已处理；起止相同视为零长不暂停） */
export function inPauseWindow(m: Pick<MonitorRow, "pause_start" | "pause_end" | "timezone">, now: number): boolean {
  const start = hhmmToMinute(m.pause_start);
  const end = hhmmToMinute(m.pause_end);
  if (start === null || end === null || start === end) return false;
  const cur = localMinuteOfDay(now, m.timezone);
  if (cur === null) return false;
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

/** 窗口结束时刻的时间戳（now 之后的下一个 end），用于把下次探测排到窗口外 */
function pauseEndsAt(m: Pick<MonitorRow, "pause_end" | "timezone">, now: number): number | null {
  const end = hhmmToMinute(m.pause_end);
  const cur = localMinuteOfDay(now, m.timezone);
  if (end === null || cur === null) return null;
  const ahead = (end - cur + 1440) % 1440;
  // 唤醒时刻与整点存在分钟内偏差，至少前进 1 分钟保证落在窗口结束之后
  return now + Math.max(ahead, 1) * 60_000;
}

export async function probeMonitor(
  monitor: MonitorRow,
  fetchFn: typeof fetch = fetch,
  budget?: SubrequestBudget,
  reserved = false,
): Promise<ProbeResult> {
  const started = performance.now();
  const urlCheck = checkPublicUrl(monitor.url);
  if (!urlCheck.ok) {
    return {
      status: "down",
      http_status: null,
      latency_ms: 0,
      error: `URL 不安全：${urlCheck.error}`,
    };
  }
  if (budget && !reserved && !budget.tryAcquire()) throw new BudgetExhaustedError();
  let headers: Record<string, string> = { ...DEFAULT_HEADERS };
  if (monitor.headers_json) {
    try {
      const parsed = JSON.parse(monitor.headers_json) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && !isDangerousHeader(k)) headers[k] = v;
        }
      }
    } catch { /* headers_json 损坏按默认头兜底，创建时已校验过 */ }
  }

  // 整个探测（含重定向链）共享一个总超时预算，而不是每跳重置：
  // 否则 3 跳重定向最坏可达 4×timeout_ms，拖长 cron 墙钟窗口。
  const deadline = started + monitor.timeout_ms;
  const hopSignal = () => AbortSignal.timeout(Math.max(1, Math.round(deadline - performance.now())));
  let res: Response;
  try {
    let target = urlCheck.url.href;
    res = await fetchFn(target, {
      method: monitor.method, headers, redirect: "manual", signal: hopSignal(),
    });
    for (let hop = 0; hop < 3 && res.status >= 300 && res.status < 400; hop++) {
      const location = res.headers.get("location");
      if (!location) break;
      const next = new URL(location, target);
      const nextCheck = checkPublicUrl(next.href);
      if (!nextCheck.ok) {
        await drainBody(res);
        return {
          status: "down",
          http_status: res.status,
          latency_ms: Math.round(performance.now() - started),
          error: `重定向目标不安全：${nextCheck.error}`,
        };
      }
      if (budget && !budget.tryAcquire()) {
        // 预算耗尽不是目标站点故障：抛出让本轮跳过（不记心跳、不判 down、
        // 不触发联动），而不是把 3xx 当最终响应误判离线。
        await drainBody(res);
        throw new BudgetExhaustedError();
      }
      await drainBody(res);
      if (next.origin !== new URL(target).origin) headers = { ...DEFAULT_HEADERS };
      target = nextCheck.url.href;
      res = await fetchFn(target, {
        method: monitor.method, headers, redirect: "manual", signal: hopSignal(),
      });
    }
  } catch (e) {
    if (e instanceof BudgetExhaustedError) throw e;
    const err = e as Error;
    // Workers 上超时抛 TimeoutError；部分运行时以 AbortError 表现，一并识别
    const timedOut = err.name === "TimeoutError" || err.name === "AbortError";
    return {
      status: "down",
      http_status: null,
      latency_ms: Math.round(performance.now() - started),
      error: timedOut
        ? `探测超时（${Math.round(monitor.timeout_ms / 1000)}s 无响应）`
        : `网络错误：${err.message}`.slice(0, 500),
    };
  }
  const latency = Math.round(performance.now() - started);
  const ranges = parseExpectedCodes(monitor.expected_status);
  const expectedOk = ranges.some(([lo, hi]) => res.status >= lo && res.status <= hi);
  if (!expectedOk) {
    await drainBody(res);
    return {
      status: "down",
      http_status: res.status,
      latency_ms: latency,
      error: `状态码 ${res.status}（期望 ${normalizeExpectedCodes(monitor.expected_status)}）`,
    };
  }
  // 关键词检查只在 GET 上进行（HEAD 无响应体）
  if (monitor.keyword && monitor.method === "GET") {
    const body = await readBodyPrefix(res);
    if (!body.includes(monitor.keyword)) {
      return {
        status: "down",
        http_status: res.status,
        latency_ms: latency,
        error: `响应体未包含关键词「${monitor.keyword}」`,
      };
    }
  } else {
    await drainBody(res);
  }
  return { status: "up", http_status: res.status, latency_ms: latency, error: null };
}

export type ProbeOutcome = {
  result: ProbeResult;
  /** 发生 down 转换（达到阈值且原状态非 down）：仅调度路径会出现 */
  downTransition: boolean;
  /** 发生 up 恢复转换（原状态为 down 且本次成功） */
  upTransition: boolean;
  /** 落库后的连续失败计数 */
  failStreak: number;
  /** 联动任务名（成功触发时，通知文案用） */
  linkJobName: string | null;
  /** 联动触发失败的错误描述 */
  linkError: string | null;
};

/**
 * 探测一次并落库：写 heartbeats、按状态机更新 monitors、状态转换时触发联动任务。
 * source=schedule 计入 fail_streak 并参与 down 判定；manual 只记录与恢复，不累计失败
 * （管理员在场，对齐任务手动触发不计入无人值守保护的语义）。
 */
export async function probeAndRecord(
  env: Env,
  monitor: MonitorRow,
  now: number,
  source: "schedule" | "manual",
  fetchFn: typeof fetch = fetch,
  budget?: SubrequestBudget,
  reserved = false,
): Promise<ProbeOutcome> {
  // headers_json 入库为密文（旧数据明文兼容）；探测前解密，解密失败按无自定义头处理
  let probeTarget = monitor;
  if (monitor.headers_json) {
    try {
      probeTarget = { ...monitor, headers_json: await decryptSecret(monitor.headers_json, env.TOKEN_ENC_KEY) };
    } catch {
      probeTarget = { ...monitor, headers_json: null };
    }
  }
  const result = await probeMonitor(probeTarget, fetchFn, budget, reserved);
  await env.DB.prepare(
    "INSERT INTO heartbeats (monitor_id, created_at, status, http_status, latency_ms, error_message) VALUES (?,?,?,?,?,?)",
  )
    .bind(monitor.id, now, result.status, result.http_status, result.latency_ms, result.error)
    .run();

  const prevStatus = monitor.status;
  let failStreak = monitor.fail_streak ?? 0;
  let status = prevStatus;
  let downTransition = false;
  let upTransition = false;
  if (result.status === "up") {
    failStreak = 0;
    upTransition = prevStatus === "down";
    status = "up";
  } else if (source === "schedule") {
    failStreak += 1;
    if (prevStatus !== "down" && failStreak >= (monitor.fail_threshold || 1)) {
      downTransition = true;
      status = "down";
    }
  }
  const update = await env.DB.prepare(
    "UPDATE monitors SET status=?, fail_streak=?, last_latency_ms=?, last_run_at=?, updated_at=? WHERE id=? AND status=? AND fail_streak=?",
  )
    .bind(status, failStreak, result.latency_ms, now, now, monitor.id, prevStatus, monitor.fail_streak ?? 0)
    .run();
  if ((update.meta.changes ?? 0) !== 1) {
    downTransition = false;
    upTransition = false;
    const current = await env.DB.prepare("SELECT fail_streak FROM monitors WHERE id=?")
      .bind(monitor.id)
      .first<{ fail_streak: number }>();
    if (current) failStreak = current.fail_streak;
  }

  // 状态转换时的任务联动：down 触发恢复脚本 / up 触发善后脚本。联动任务往往就是
  // 停用定时调度、只留给联动用的，因此不受任务 enabled 状态限制。
  let linkJobName: string | null = null;
  let linkError: string | null = null;
  const linkJobId = downTransition
    ? monitor.on_down_job_id
    : upTransition
      ? monitor.on_up_job_id
      : null;
  if (linkJobId) {
    const job = await env.DB.prepare("SELECT id, name FROM jobs WHERE id=?")
      .bind(linkJobId)
      .first<{ id: number; name: string }>();
    if (!job) {
      linkError = "联动任务不存在（可能已被删除）";
    } else {
      const r = await triggerJobOnce(env, linkJobId, "monitor", budget);
      if ("notFound" in r) linkError = "联动任务不存在";
      else if (!r.ok) linkError = r.error ?? "触发失败";
      else linkJobName = job.name;
    }
  }
  return { result, downTransition, upTransition, failStreak, linkJobName, linkError };
}

/** 监控级渠道选择：notify=0 关闭；channel_ids 为 JSON 数组多选；NULL/空/损坏 = 全部渠道 */
function monitorNotifyTargets(monitor: MonitorRow, channels: ChannelRow[]): ChannelRow[] {
  if (monitor.notify !== 1) return [];
  if (!monitor.notify_channel_ids) return channels;
  try {
    const ids = JSON.parse(monitor.notify_channel_ids) as unknown;
    if (!Array.isArray(ids) || ids.length === 0) return channels;
    const set = new Set(ids.filter((x): x is number => typeof x === "number"));
    return channels.filter((ch) => set.has(ch.id)); // 所选渠道全被删时为空 → 不发送
  } catch {
    return channels; // JSON 损坏按全部兜底
  }
}

export async function runDueMonitors(
  env: Env,
  now: number = Date.now(),
  ctx?: WaitUntilHost,
  budget?: SubrequestBudget,
): Promise<{ probed: number; down: number }> {
  const due = await env.DB.prepare(
    "SELECT * FROM monitors WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at ASC LIMIT ?",
  )
    .bind(now, PROBES_PER_WAKE)
    .all<MonitorRow>();
  const rows = due.results ?? [];

  // 渠道读失败视同无渠道：照常探测，只是不发通知（同任务调度的取舍）
  let channels: ChannelRow[] = [];
  try {
    channels = await getChannels(env);
  } catch { /* 视同无渠道 */ }
  const notifications: Array<{ channels: ChannelRow[]; payload: NotifyPayload }> = [];

  let probed = 0;
  let down = 0;

  async function processMonitor(monitor: MonitorRow): Promise<void> {
    try {
      // 暂停窗口内：跳过本轮探测（不请求不记心跳），下次探测直接排到窗口结束之后
      if (inPauseWindow(monitor, now)) {
        const endsAt = pauseEndsAt(monitor, now);
        if (endsAt !== null) {
          await env.DB.prepare("UPDATE monitors SET next_run_at=?, updated_at=? WHERE id=?")
            .bind(endsAt, now, monitor.id).run();
        }
        return;
      }
      if (budget && !budget.tryAcquire()) return;
      // 乐观锁认领：先推进 next_run_at 再探测，多 isolate 并发时只有一个实例执行
      const claim = await env.DB.prepare(
        "UPDATE monitors SET next_run_at=?, updated_at=? WHERE id=? AND next_run_at=? AND enabled=1",
      )
        .bind(now + monitor.interval_seconds * 1000, now, monitor.id, monitor.next_run_at)
        .run();
      if ((claim.meta.changes ?? 0) !== 1) return;

      const outcome = await probeAndRecord(env, monitor, now, "schedule", fetch, budget, !!budget);
      probed++;
      if (outcome.result.status === "down") down++;
      const mChannels = monitorNotifyTargets(monitor, channels);
      if (outcome.downTransition) {
        if (mChannels.length > 0) {
          notifications.push({
            channels: mChannels,
            payload: notifyMonitorDown({
              name: monitor.name,
              error: outcome.result.error,
              linkJobName: outcome.linkJobName,
            }),
          });
          // 联动触发失败也是无人值守事故，走同一组渠道告警（notify 关闭时静默）
          if (outcome.linkError) {
            notifications.push({
              channels: mChannels,
              payload: notifyLinkJobFailed({
                name: monitor.name,
                error: outcome.linkError,
              }),
            });
          }
        }
      }
      if (outcome.upTransition && mChannels.length > 0) {
        notifications.push({
          channels: mChannels,
          payload: notifyMonitorUp({
            name: monitor.name,
            httpStatus: outcome.result.http_status,
            latencyMs: outcome.result.latency_ms,
            linkJobName: outcome.linkJobName,
          }),
        });
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) return;
      down++;
      // 落库/联动阶段抛错时本轮结果丢失，写一条降级心跳保底可查；
      // next_run_at 已在认领时推进，不会热循环。
      try {
        await env.DB.prepare(
          "INSERT INTO heartbeats (monitor_id, created_at, status, http_status, latency_ms, error_message) VALUES (?,?,?,?,?,?)",
        )
          .bind(monitor.id, now, "down", null, null, `调度器内部错误: ${(e as Error).message}`.slice(0, 500))
          .run();
      } catch { /* 保底也失败就等下轮 */ }
    }
  }

  // 有界并发：探测超时上限 30s（timeout_ms 校验上界），并发 5 保证最坏情况下
  // 20 个监控也不会拖满 cron 触发的墙钟窗口。
  let next = 0;
  async function worker(): Promise<void> {
    while (next < rows.length) {
      const monitor = rows[next++];
      await processMonitor(monitor);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(PROBE_CONCURRENCY, rows.length) }, () => worker()),
  );

  // 通知在探测收尾后统一发送（有 ctx 挂 waitUntil，无 ctx 就地等待）；
  // allSettled 保证单条失败不影响其余。
  const tail = (async () => {
    if (notifications.length > 0 && channels.length > 0) {
      const sends: Promise<boolean>[] = [];
      for (const n of notifications) {
        for (const ch of n.channels) sends.push(sendNotify(ch, n.payload, fetch, 8_000, budget));
      }
      await Promise.allSettled(sends);
    }
  })();
  if (ctx) ctx.waitUntil(tail);
  else await tail;

  // 心跳保留期清理：每监控每天最多 1440 条（1 分钟粒度），默认 30 天。清理失败
  // 不影响本轮探测结果，下个周期会再试。
  try {
    const configured = Number(await getSetting(env, KEY_HEARTBEATS_RETENTION));
    const retentionDays = Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_HEARTBEAT_RETENTION_DAYS;
    await env.DB.prepare("DELETE FROM heartbeats WHERE created_at < ?")
      .bind(now - retentionDays * 24 * 3600 * 1000)
      .run();
  } catch { /* 清理失败时忽略，下轮重试 */ }

  return { probed, down };
}
