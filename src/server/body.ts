type JsonBodyContext = {
  req: {
    json(): Promise<unknown>;
  };
};

type IdParamContext = {
  req: {
    param(name: string): string | undefined;
  };
};

export async function parseJsonObject(c: JsonBodyContext): Promise<Record<string, unknown> | null> {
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
