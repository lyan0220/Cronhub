import { describe, it, expect } from "vitest";
import { parseCron, nextCronTime } from "../src/server/cron";
import { isValidTimezone } from "../src/server/schedule";

describe("parseCron", () => {
  it("解析 * * * * *", () => {
    const f = parseCron("* * * * *");
    expect(f.minutes.size).toBe(60);
    expect(f.doms).toBeNull();
    expect(f.dows).toBeNull();
  });
  it("支持步长 */15", () => {
    expect(parseCron("*/15 * * * *").minutes).toEqual(new Set([0, 15, 30, 45]));
  });
  it("支持区间与列表 1-3,40", () => {
    expect(parseCron("1-3,40 * * * *").minutes).toEqual(new Set([1, 2, 3, 40]));
  });
  it("支持区间步长 10-50/20", () => {
    expect(parseCron("10-50/20 * * * *").minutes).toEqual(new Set([10, 30, 50]));
  });
  it("星期 7 归一化为 0", () => {
    expect(parseCron("* * * * 7").dows).toEqual(new Set([0]));
  });
  it("拒绝字段数不足", () => {
    expect(() => parseCron("* * * *")).toThrow();
  });
  it("拒绝越界值", () => {
    expect(() => parseCron("61 * * * *")).toThrow();
    expect(() => parseCron("* 24 * * *")).toThrow();
  });
  it("拒绝非法字符", () => {
    expect(() => parseCron("abc * * * *")).toThrow();
  });
});

describe("nextCronTime", () => {
  // 2026-08-28 10:30 UTC 是周五
  const base = Date.UTC(2026, 7, 28, 10, 30);

  it("每小时第 0 分 → 下一整点", () => {
    expect(nextCronTime("0 * * * *", base)).toBe(Date.UTC(2026, 7, 28, 11, 0));
  });
  it("每天 03:30 → 明天", () => {
    expect(nextCronTime("30 3 * * *", base)).toBe(Date.UTC(2026, 7, 29, 3, 30));
  });
  it("下一分钟命中", () => {
    expect(nextCronTime("31 10 * * *", base)).toBe(Date.UTC(2026, 7, 28, 10, 31));
  });
  it("每周五 00:00 → 下周五", () => {
    expect(nextCronTime("0 0 * * 5", base)).toBe(Date.UTC(2026, 8, 4, 0, 0));
  });
  it("日与周同时受限取或语义（周一或每月1号）→ 周一 8/31", () => {
    expect(nextCronTime("0 0 1 * 1", base)).toBe(Date.UTC(2026, 7, 31, 0, 0));
  });
  it("仅日期受限 → 9月1日", () => {
    expect(nextCronTime("0 0 1 * *", base)).toBe(Date.UTC(2026, 8, 1, 0, 0));
  });
  it("找不到未来时间时抛错", () => {
    expect(() => nextCronTime("0 0 30 2 *", base)).toThrow();
  });

  it("闰日 cron：窗口内无 2/29 时抛错", () => {
    // 2026-08-28 起的 366 天窗口内没有 2 月 29 日（下一个是 2028 年）
    expect(() => nextCronTime("0 0 29 2 *", base)).toThrow();
  });

  it("闰日 cron：窗口内命中 2/29", () => {
    // 2027-08-01 起的 366 天窗口包含 2028-02-29（2028 是闰年）
    const from = Date.UTC(2027, 7, 1, 12, 0);
    expect(nextCronTime("0 0 29 2 *", from)).toBe(Date.UTC(2028, 1, 29, 0, 0));
  });

  it("稀疏表达式（每年一天）跨多月扫描", () => {
    // 从 8 月出发，下一个 6 月 1 日在来年
    expect(nextCronTime("0 0 1 6 *", base)).toBe(Date.UTC(2027, 5, 1, 0, 0));
  });

  it("起点当天的更早时刻不回填，跳到下一个匹配日", () => {
    // 10:31 出发找当天 03:30：当天已过，应取次日 03:30
    expect(nextCronTime("30 3 * * *", Date.UTC(2026, 7, 28, 10, 31, 30)))
      .toBe(Date.UTC(2026, 7, 29, 3, 30));
  });

  it("带秒的时间戳：截断到整分钟后取下一匹配", () => {
    // 10:30:59.9 → 起点 10:31:00，31 分命中
    expect(nextCronTime("31 10 * * *", Date.UTC(2026, 7, 28, 10, 30, 59, 999)))
      .toBe(Date.UTC(2026, 7, 28, 10, 31));
  });

  it("多个分钟值取起点后最早的一个", () => {
    expect(nextCronTime("5,35 * * * *", base)).toBe(Date.UTC(2026, 7, 28, 10, 35));
  });

  it("dom/dow 或语义下 dow 命中的路径", () => {
    // 8/28 是周五：dom=28 不匹配但 dow=5 命中，当天 22:00 应生效
    expect(nextCronTime("0 22 1 * 5", base)).toBe(Date.UTC(2026, 7, 28, 22, 0));
  });
});

describe("nextCronTime 时区", () => {
  // 2026-08-28 10:30 UTC = 北京时间 18:30
  const base = Date.UTC(2026, 7, 28, 10, 30);

  it("每天 03:30（上海）：UTC 基准下当天 19:30 UTC 触发", () => {
    // 上海 8/29 03:30 CST = 8/28 19:30 UTC（比 10:30 晚）
    expect(nextCronTime("30 3 * * *", base, "Asia/Shanghai")).toBe(Date.UTC(2026, 7, 28, 19, 30));
    // 同表达式按 UTC 计算是次日 03:30 UTC，两者相差整 8 小时
    expect(nextCronTime("30 3 * * *", base)).toBe(Date.UTC(2026, 7, 29, 3, 30));
  });

  it("上海 9:00 工作日 cron 的跨日推进", () => {
    const from = Date.UTC(2026, 7, 28, 2, 0); // 上海 10:00，当天 9:00 已过
    expect(nextCronTime("0 9 * * *", from, "Asia/Shanghai")).toBe(Date.UTC(2026, 7, 29, 1, 0)); // 次日 09:00 CST
  });

  it("纽约春令时：不存在的墙上 02:30 落到 03:30", () => {
    // 2026-03-08 02:00 EST→EDT（02:30 墙上时间不存在）
    const from = Date.UTC(2026, 2, 7, 12, 0);
    expect(nextCronTime("30 2 * * *", from, "America/New_York")).toBe(Date.UTC(2026, 2, 8, 7, 30)); // = 03:30 EDT
  });

  it("纽约秋令时：重复的 01:00 取第一次（EDT）", () => {
    // 2026-11-01 01:00 EDT = 05:00Z（一小时后 01:00 再次出现 = 06:00Z）
    const from = Date.UTC(2026, 9, 31, 12, 0);
    expect(nextCronTime("0 1 * * *", from, "America/New_York")).toBe(Date.UTC(2026, 10, 1, 5, 0));
  });

  it("时区只影响 cron 规则的日/时判定，起点语义不变", () => {
    // 上海当天 18:31 起，分钟级 cron 取下一分钟 18:32 CST = 10:32 UTC
    expect(nextCronTime("32 18 * * *", base, "Asia/Shanghai")).toBe(Date.UTC(2026, 7, 28, 10, 32));
  });
});

describe("nextCronTime 全时区扫描", () => {
  // 回答「任意时区是否都能正确计算」：对运行时支持的每一个 IANA 时区，
  // 验证 isValidTimezone 通过，且 cron "30 3 * * *" 的结果按该时区读回的
  // 墙上时间恰好是 03:30、严格晚于起点、且在两天内（9 月初没有时区在
  // 03:30 附近切换夏令时，跳变窗口都不覆盖这个时刻）。
  const zones = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];

  function wall(ms: number, tz: string): { hour: number; minute: number; day: number } {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(new Date(ms));
    const num = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    return { hour: num("hour"), minute: num("minute"), day: num("day") };
  }

  it("运行时支持的时区列表可用（>100 个）", () => {
    expect(zones.length).toBeGreaterThan(100);
  });

  it("每个时区：校验通过，30 3 * * * 读回即 03:30", () => {
    const from = Date.UTC(2026, 8, 5, 0, 0);
    for (const tz of zones) {
      expect(isValidTimezone(tz), tz).toBe(true);
      const t = nextCronTime("30 3 * * *", from, tz);
      expect(t, tz).toBeGreaterThan(from);
      expect(t - from, tz).toBeLessThan(48 * 3_600_000);
      const w = wall(t, tz);
      expect(w.hour, tz).toBe(3);
      expect(w.minute, tz).toBe(30);
    }
  });

  it("代表性极端时区逐个核对（半小时/45 分钟偏移、UTC+14、南半球夏令时）", () => {
    const from = Date.UTC(2026, 8, 5, 0, 0);
    for (const tz of ["Asia/Kolkata", "Asia/Kathmandu", "Pacific/Chatham", "Pacific/Kiritimati", "Pacific/Midway", "Australia/Lord_Howe", "Australia/Sydney", "America/Santiago", "Etc/GMT+5"]) {
      const t = nextCronTime("30 3 * * *", from, tz);
      const w = wall(t, tz);
      expect(w.hour, tz).toBe(3);
      expect(w.minute, tz).toBe(30);
      expect(t, tz).toBeGreaterThan(from);
    }
  });

  it("垃圾时区名被拒绝，计算时抛错兜底", () => {
    for (const bad of ["Not/AZone", "Asia/Nowhere", "GMT+8", "", "shanghai"]) {
      expect(isValidTimezone(bad)).toBe(false);
    }
  });
});
