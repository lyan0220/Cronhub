import { describe, it, expect } from "vitest";
import { EMPTY_SCHEDULE, parseSchedule, describeRule, describeLocal, timezoneOptions, displayTzOf, LOCAL_TZ } from "../src/client/pages/Jobs/schedule";

describe("parseSchedule", () => {
  it("解析合法 JSON", () => {
    expect(parseSchedule('{"type":"cron","expr":"30 3 * * *"}'))
      .toEqual({ type: "cron", expr: "30 3 * * *" });
  });
  it("非法 JSON 兜底为默认间隔规则，不抛错", () => {
    expect(parseSchedule("{坏数据")).toEqual(EMPTY_SCHEDULE);
    expect(parseSchedule("")).toEqual(EMPTY_SCHEDULE);
  });
  it("合法 JSON 但不是对象也兜底", () => {
    expect(parseSchedule("42")).toEqual(EMPTY_SCHEDULE);
    expect(parseSchedule("null")).toEqual(EMPTY_SCHEDULE);
    expect(parseSchedule("[1,2]")).toEqual(EMPTY_SCHEDULE);
  });
});

describe("describeRule", () => {
  it("类型词统一前置", () => {
    expect(describeRule({ type: "cron", expr: "30 3 * * *" })).toBe("cron 30 3 * * *");
    expect(describeRule({ type: "interval", mode: "fixed", value: 45, unit: "m" })).toBe("固定 每 45 分钟");
    expect(describeRule({ type: "interval", mode: "random", min: 30, max: 90, unit: "m" })).toBe("随机 每 30~90 分钟");
  });
});

describe("describeLocal", () => {
  it("cron 规则标注 UTC", () => {
    expect(describeLocal({ type: "cron", expr: "30 3 * * *" })).toBe("cron 30 3 * * * · UTC");
  });
  it("固定间隔", () => {
    expect(describeLocal({ type: "interval", mode: "fixed", value: 45, unit: "m" })).toBe("固定 每 45 分钟");
    expect(describeLocal({ type: "interval", mode: "fixed", value: 6, unit: "h" })).toBe("固定 每 6 小时");
  });
  it("随机间隔", () => {
    expect(describeLocal({ type: "interval", mode: "random", min: 30, max: 90, unit: "m" }))
      .toBe("随机 每 30~90 分钟");
  });
  it("缺字段时不崩，按默认单位处理", () => {
    expect(describeLocal({ type: "cron" })).toBe("cron · UTC");
    expect(describeLocal({ type: "interval", mode: "fixed", value: 5 })).toBe("固定 每 5 分钟");
  });
  it("cron 按任务时区标注", () => {
    expect(describeLocal({ type: "cron", expr: "30 3 * * *" }, "Asia/Shanghai"))
      .toBe("cron 30 3 * * * · Asia/Shanghai");
    expect(describeLocal({ type: "cron", expr: "30 3 * * *" }, ""))
      .toBe("cron 30 3 * * * · UTC");
  });
});

describe("timezoneOptions", () => {
  it("UTC 置顶；常用时区覆盖 -11 ~ +12（含半小时区）且按偏移升序", () => {
    const opts = timezoneOptions();
    const extras = opts.filter((o) => o.label.includes("本机") || o.label.includes("当前"));
    const rest = opts.filter((o) => !extras.includes(o));
    expect(rest[0]).toEqual({ value: "UTC", label: "(UTC+00:00) UTC" });
    const common = rest.slice(1);
    expect(common[0].value).toBe("Pacific/Pago_Pago"); // -11 起步
    expect(common.at(-1)?.value).toBe("Pacific/Auckland"); // +12 收尾
    expect(common.some((o) => o.value === "Asia/Kolkata")).toBe(true); // 半小时偏移
    // 偏移升序（解析标签里的 (UTC±HH:MM)）
    const mins = common.map((o) => {
      const m = /^\(UTC([+-])(\d{2}):(\d{2})\) /.exec(o.label)!;
      return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
    });
    expect([...mins]).toEqual([...mins].sort((a, b) => a - b));
  });
  it("标签格式为 UTC 偏移量 + IANA 名称（含分钟）", () => {
    const opts = timezoneOptions();
    expect(opts.find((o) => o.value === "Asia/Shanghai")?.label).toBe("(UTC+08:00) Asia/Shanghai");
    expect(opts.find((o) => o.value === "Asia/Kolkata")?.label).toBe("(UTC+05:30) Asia/Kolkata");
    expect(opts.find((o) => o.value === "UTC")?.label).toBe("(UTC+00:00) UTC");
  });
  it("东八区唯一代表：Hong_Kong/Taipei/Singapore 不在常用列表", () => {
    const values = timezoneOptions().map((o) => o.value);
    for (const gone of ["Asia/Hong_Kong", "Asia/Taipei", "Asia/Singapore"]) {
      if (gone !== LOCAL_TZ) expect(values).not.toContain(gone);
    }
  });
  it("本机时区始终可选：在常用列表内按标准格式展示，否则置顶并标注本机", () => {
    const local = timezoneOptions().find((o) => o.value === LOCAL_TZ);
    expect(local).toBeDefined();
    expect(
      local?.label.includes("本机") || /^\(UTC[+-]\d{2}:\d{2}\) /.test(local?.label ?? ""),
    ).toBe(true);
  });
  it("当前值不在常用列表时动态补充（跨时区机器编辑不显示空白）", () => {
    // Asia/Hong_Kong 不在新常用列表：无论测试机本机是哪个时区，都必须能匹配选中值
    const opts = timezoneOptions("Asia/Hong_Kong");
    const hk = opts.find((o) => o.value === "Asia/Hong_Kong");
    expect(hk).toBeDefined();
    expect(hk?.label).toContain(LOCAL_TZ === "Asia/Hong_Kong" ? "本机" : "当前");
  });
  it("当前值为 UTC/空时不产生重复选项", () => {
    for (const cur of ["UTC", ""]) {
      const values = timezoneOptions(cur).map((o) => o.value);
      expect(values.filter((v) => v === "UTC")).toHaveLength(1);
    }
  });
});

describe("displayTzOf", () => {
  it("cron 任务按生效时区显示（空 = UTC）", () => {
    expect(displayTzOf({ type: "cron", expr: "30 3 * * *" }, "Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(displayTzOf({ type: "cron", expr: "30 3 * * *" }, null)).toBe("UTC");
    expect(displayTzOf({ type: "cron", expr: "30 3 * * *" }, "")).toBe("UTC");
  });
  it("间隔任务与时区无关，返回 null（用本机时区）", () => {
    expect(displayTzOf({ type: "interval", mode: "fixed", value: 45, unit: "m" }, "Asia/Tokyo")).toBeNull();
  });
});
