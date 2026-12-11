import { describe, expect, it } from "vitest";
import { parseIdParam, parseJsonObject } from "../src/server/body";

describe("request input parsing", () => {
  it("accepts only JSON objects", async () => {
    expect(await parseJsonObject({ req: { json: async () => ({ value: 1 }) } })).toEqual({ value: 1 });
    for (const value of [null, [], "text", 1]) {
      expect(await parseJsonObject({ req: { json: async () => value } })).toBeNull();
    }
    expect(await parseJsonObject({ req: { json: async () => { throw new Error("invalid JSON"); } } })).toBeNull();
  });

  it("accepts only safe positive integer path ids", () => {
    expect(parseIdParam({ req: { param: () => "42" } })).toBe(42);
    for (const raw of ["", "0", "-1", "1.5", "1e2", "9007199254740992", "abc"]) {
      expect(parseIdParam({ req: { param: () => raw } })).toBeNull();
    }
  });
});
