type JsonBodyContext = {
  req: {
    json(): Promise<unknown>;
    header?(name: string): string | undefined;
  };
};

/** 请求体大小上限：管理接口的 JSON 都很小，超限直接拒绝，避免大 body 烧 CPU/内存 */
export const MAX_JSON_BODY_BYTES = 64 * 1024;

type IdParamContext = {
  req: {
    param(name: string): string | undefined;
  };
};

export async function parseJsonObject(c: JsonBodyContext): Promise<Record<string, unknown> | null> {
  const contentLength = Number(c.req.header?.("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) return null;
  let value: unknown;
  try {
    value = await c.req.json();
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function parseIdParam(c: IdParamContext): number | null {
  const raw = c.req.param("id");
  if (!raw || !/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return id;
}
