// SSRF 防护：监控探测与通知 Webhook 只允许访问公网 HTTP(S) 地址。
// 创建/更新时校验，实际请求前复验；监控重定向逐跳复验。
// 仅能校验 IP 字面量和明显内网主机名；Workers fetch 无法固定预校验的 DNS 结果，
// 因此域名 DNS rebinding 是残余风险。

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    n = n * 256 + value;
  }
  return n >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  const inRange = (base: string, bits: number) => {
    const b = ipv4ToInt(base)!;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (b & mask);
  };
  return (
    inRange("0.0.0.0", 8) || inRange("10.0.0.0", 8) || inRange("100.64.0.0", 10) ||
    inRange("127.0.0.0", 8) || inRange("169.254.0.0", 16) || inRange("172.16.0.0", 12) ||
    inRange("192.0.0.0", 24) || inRange("192.0.2.0", 24) || inRange("192.168.0.0", 16) ||
    inRange("198.18.0.0", 15) || inRange("198.51.100.0", 24) || inRange("203.0.113.0", 24) ||
    inRange("224.0.0.0", 4) || inRange("240.0.0.0", 4)
  );
}

function expandIpv6(host: string): number[] | null {
  let value = host;
  const dottedV4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (dottedV4) {
    const ip = ipv4ToInt(dottedV4[1]);
    if (ip === null) return null;
    const high = ((ip >>> 16) & 0xffff).toString(16);
    const low = (ip & 0xffff).toString(16);
    value = value.slice(0, -dottedV4[1].length) + high + ":" + low;
  }
  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const halves = value.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parsePart(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parsePart(halves[0]);
  const right = parsePart(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...Array(missing).fill(0), ...right];
}

function embeddedIpv4(groups: number[]): string {
  const high = groups[6], low = groups[7];
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

function isPrivateIpv6(host: string): boolean {
  const value = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (value === "::1" || value === "::") return true;
  const groups = expandIpv6(value);
  if (!groups) return true;
  const first = groups[0];
  if ((first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00 || (first & 0xff00) === 0xff00) return true;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return isPrivateIpv4(embeddedIpv4(groups));
  }
  if (groups.slice(0, 4).every((group) => group === 0) && groups[4] === 0xffff && groups[5] === 0) {
    return isPrivateIpv4(embeddedIpv4(groups));
  }
  if (groups[0] === 0x64 && groups[1] === 0xff9b) {
    if (groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
      return isPrivateIpv4(embeddedIpv4(groups));
    }
    if (groups[2] === 1) {
      const ip = `${(groups[3] >> 8) & 0xff}.${groups[3] & 0xff}.${groups[4] & 0xff}.${(groups[5] >> 8) & 0xff}`;
      return isPrivateIpv4(ip);
    }
  }
  return false;
}

const PRIVATE_HOST_SUFFIXES = [
  "localhost", "local", "internal", "lan", "home", "home.arpa", "corp", "intranet", "private",
];

export function checkPublicUrl(
  raw: string,
  httpsOnly = false,
): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "URL 格式无效" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "URL 必须是 http/https 地址" };
  }
  if (httpsOnly && url.protocol !== "https:") {
    return { ok: false, error: "Webhook 地址必须是 https:// 开头的完整 URL" };
  }
  if (url.username || url.password) return { ok: false, error: "URL 不能内嵌用户名密码" };

  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return { ok: false, error: "URL 格式无效" };
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
    return { ok: false, error: "URL 不能指向内网地址" };
  }
  if (host.includes(":")) {
    if (isPrivateIpv6(host)) return { ok: false, error: "URL 不能指向内网地址" };
  } else if (/^[\d.]+$/.test(host) && isPrivateIpv4(host)) {
    return { ok: false, error: "URL 不能指向内网地址" };
  }
  return { ok: true, url };
}

const DANGEROUS_HEADERS = new Set([
  "host", "content-length", "transfer-encoding", "connection",
  "cf-connecting-ip", "cf-ipcountry", "cf-ray", "cf-visitor", "cf-worker",
  "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host",
]);

export function isDangerousHeader(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return DANGEROUS_HEADERS.has(normalized) || normalized.startsWith("cf-");
}
