import { describe, it, expect } from "vitest";
import { fmtShort, fmtShortTz, fmtTimeTz, relativeTime } from "../src/client/utils/time";

const NOW = Date.UTC(2026, 7, 31, 6, 0, 0); // 2026-08-31 06:00 UTC

describe("relativeTime", () => {
  it("空值返回短横线", () => {
    expect(relativeTime(null, NOW)).toBe("-");
    expect(relativeTime(undefined, NOW)).toBe("-");
  });
  it("一分钟内的过去是刚刚", () => {
    expect(relativeTime(NOW - 30_000, NOW)).toBe("刚刚");
  });
  it("一分钟内的未来是即将", () => {
    expect(relativeTime(NOW + 30_000, NOW)).toBe("即将");
  });
  it("过去用前缀后缀「前」", () => {
    expect(relativeTime(NOW - 5 * 60_000, NOW)).toBe("5 分钟前");
    expect(relativeTime(NOW - 2 * 3_600_000, NOW)).toBe("2 小时前");
    expect(relativeTime(NOW - 3 * 86_400_000, NOW)).toBe("3 天前");
  });
  it("未来用后缀「后」", () => {
    expect(relativeTime(NOW + 45 * 60_000, NOW)).toBe("45 分钟后");
    expect(relativeTime(NOW + 2 * 3_600_000, NOW)).toBe("2 小时后");
    expect(relativeTime(NOW + 10 * 86_400_000, NOW)).toBe("10 天后");
  });
  it("向下取整，不四舍五入", () => {
    expect(relativeTime(NOW + 119 * 60_000, NOW)).toBe("1 小时后");
  });
});

describe("fmtShort", () => {
  it("空值返回短横线", () => {
    expect(fmtShort(null)).toBe("-");
  });
  it("输出 MM-DD HH:mm，不含年和秒", () => {
    expect(fmtShort(new Date(2026, 7, 31, 14, 30, 5).getTime())).toBe("08-31 14:30");
  });
});

describe("fmtShortTz / fmtTimeTz", () => {
  // 2026-08-31 03:30 UTC = 上海 11:30 = 纽约 8/30 23:30（EDT，UTC-4）
  const ms = Date.UTC(2026, 7, 31, 3, 30, 5);

  it("按指定时区显示，与本机时区无关", () => {
    expect(fmtShortTz(ms, "UTC")).toBe("08-31 03:30");
    expect(fmtShortTz(ms, "Asia/Shanghai")).toBe("08-31 11:30");
    expect(fmtShortTz(ms, "America/New_York")).toBe("08-30 23:30");
  });
  it("tz 为空退回本机时区（与 fmtShort 一致）", () => {
    expect(fmtShortTz(ms, null)).toBe(fmtShort(ms));
    expect(fmtShortTz(ms, undefined)).toBe(fmtShort(ms));
  });
  it("空值返回短横线", () => {
    expect(fmtShortTz(null, "UTC")).toBe("-");
  });
  it("fmtTimeTz 输出完整日期时间", () => {
    expect(fmtTimeTz(ms, "UTC")).toBe("2026/8/31 03:30:05");
    expect(fmtTimeTz(ms, "Asia/Shanghai")).toBe("2026/8/31 11:30:05");
  });

  it("任意 IANA 时区都能格式化（半小时/45 分钟偏移、UTC±14、南半球夏令时）", () => {
    // 与 Intl 自身逐字段对比：保证 formatter 接线（h23、补零）对所有时区一致
    const zones = [
      "UTC", "Asia/Shanghai", "Asia/Kolkata", "Asia/Kathmandu", "Pacific/Chatham",
      "Pacific/Kiritimati", "Pacific/Midway", "Australia/Lord_Howe", "Australia/Sydney",
      "America/New_York", "America/Santiago", "Europe/London", "Europe/Paris", "Etc/GMT+5",
    ];
    for (const tz of zones) {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      }).formatToParts(new Date(ms));
      const num = (type: string) => Number(parts.find((p) => p.type === type)?.value);
      const p2 = (n: number) => String(n).padStart(2, "0");
      const expectedShort = `${p2(num("month"))}-${p2(num("day"))} ${p2(num("hour"))}:${p2(num("minute"))}`;
      expect(fmtShortTz(ms, tz), tz).toBe(expectedShort);
      const expectedTime = `${num("year")}/${num("month")}/${num("day")} ${p2(num("hour"))}:${p2(num("minute"))}:${p2(num("second"))}`;
      expect(fmtTimeTz(ms, tz), tz).toBe(expectedTime);
    }
  });
});
