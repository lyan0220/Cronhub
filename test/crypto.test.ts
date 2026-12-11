import { describe, it, expect } from "vitest";
import {
  encryptText, decryptText, tokenFingerprint,
  createSessionToken, verifySessionToken, verifyPassword,
  verifyPasswordHash,
} from "../src/server/crypto";

async function createLegacySessionToken(secret: string, expiresAt: number): Promise<string> {
  const encoder = new TextEncoder();
  const keyBytes = await crypto.subtle.digest("SHA-256", encoder.encode(`session:${secret}`));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(String(expiresAt)));
  const encoded = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${expiresAt}.${encoded}`;
}

describe("AES-GCM 文本加密", () => {
  it("加解密往返", async () => {
    const enc = await encryptText("ghp_abc123", "key1");
    expect(enc).not.toContain("ghp_abc123");
    expect(await decryptText(enc, "key1")).toBe("ghp_abc123");
  });
  it("错误密钥解密失败", async () => {
    const enc = await encryptText("ghp_abc123", "key1");
    await expect(decryptText(enc, "key2")).rejects.toThrow();
  });
  it("相同明文两次加密产生不同密文（随机 IV）", async () => {
    expect(await encryptText("x", "k")).not.toBe(await encryptText("x", "k"));
  });
});

describe("token 指纹", () => {
  it("只保留末 4 位", () => {
    expect(tokenFingerprint("ghp_" + "a".repeat(36) + "wxyz")).toBe("****wxyz");
  });
});

describe("会话令牌", () => {
  it("创建后可验证", async () => {
    const t = await createSessionToken("secret");
    expect(await verifySessionToken(t, "secret")).toBe(true);
  });
  it("过期后验证失败", async () => {
    const now = 1_700_000_000_000;
    const t = await createSessionToken("secret", 0, now);
    expect(await verifySessionToken(t, "secret", 0, now + 8 * 24 * 3600 * 1000)).toBe(false);
  });
  it("密钥不同验证失败", async () => {
    const t = await createSessionToken("secret");
    expect(await verifySessionToken(t, "other")).toBe(false);
  });
  it("篡改令牌验证失败", async () => {
    const t = await createSessionToken("secret");
    expect(await verifySessionToken(t.slice(0, -2) + "xx", "secret")).toBe(false);
  });
  it("epoch 被修改后仍按新 epoch 验证也必须失败", async () => {
    const now = 1_700_000_000_000;
    const token = await createSessionToken("secret", 0, now);
    const changedEpoch = token.replace(/^0\./, "1.");
    expect(await verifySessionToken(changedEpoch, "secret", 1, now)).toBe(false);
  });
  it("拒绝旧两段式令牌和空会话密钥", async () => {
    const now = 1_700_000_000_000;
    const legacy = await createLegacySessionToken("secret", now + 60_000);
    expect(await verifySessionToken(legacy, "secret", 0, now)).toBe(false);
    const token = await createSessionToken("secret", 0, now);
    await expect(createSessionToken("", 0, 1_700_000_000_000)).rejects.toThrow();
    expect(await verifySessionToken(token, "", 0, 1_700_000_000_000)).toBe(false);
  });
});

describe("密码验证", () => {
  it("正确密码", async () => expect(await verifyPassword("abc", "abc")).toBe(true));
  it("错误密码", async () => expect(await verifyPassword("abc", "abd")).toBe(false));
  it("哈希存储格式损坏时安全返回验证失败而不抛错", async () => {
    await expect(verifyPasswordHash("pbkdf2-sha256$10000$!$!", "pw")).resolves.toBe(false);
  });
});
