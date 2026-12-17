import { AsyncLocalStorage } from "node:async_hooks";

export type TimingEntry = {
  name: string;
  durMs: number;
  desc?: string;
};

type TimingStore = {
  startedAt: number;
  entries: TimingEntry[];
};

const timingStorage = new AsyncLocalStorage<TimingStore>();

const SAFE_TOKEN = /[^A-Za-z0-9_.-]/g;

function sanitizeName(name: string) {
  return name.replace(SAFE_TOKEN, "_") || "span";
}

function sanitizeDesc(desc: string) {
  return desc.replace(/["\\\r\n]/g, " ").trim().slice(0, 64);
}

export function formatServerTiming(
  entries: TimingEntry[],
  totalMs?: number,
): string {
  const parts = entries.map((entry) => {
    const base = `${sanitizeName(entry.name)};dur=${Math.max(0, entry.durMs).toFixed(1)}`;
    const desc = entry.desc ? sanitizeDesc(entry.desc) : "";
    return desc ? `${base};desc="${desc}"` : base;
  });
  if (typeof totalMs === "number" && Number.isFinite(totalMs)) {
    parts.push(`total;dur=${Math.max(0, totalMs).toFixed(1)}`);
  }
  return parts.join(", ");
}

/**
 * Records a completed timing span into the active request's Server-Timing list.
 * Safe no-op outside a `withServerTiming` context.
 */
export function recordTiming(name: string, durMs: number, desc?: string) {
  const store = timingStorage.getStore();
  if (!store || store.entries.length >= 32) return;
  store.entries.push({ name, durMs, ...(desc ? { desc } : {}) });
}

/**
 * Measures an async operation and records it into the active request's
 * Server-Timing header if one is active.
 */
export async function timeSpan<T>(
  name: string,
  fn: () => Promise<T>,
  desc?: string | ((result: T) => string | undefined),
): Promise<T> {
  const store = timingStorage.getStore();
  if (!store) return fn();
  const startedAt = performance.now();
  try {
    const result = await fn();
    const resolvedDesc = typeof desc === "function" ? desc(result) : desc;
    recordTiming(name, performance.now() - startedAt, resolvedDesc);
    return result;
  } catch (error) {
    recordTiming(name, performance.now() - startedAt, "error");
    throw error;
  }
}

/**
 * Runs a route handler inside a Server-Timing AsyncLocalStorage scope and
 * appends the formatted `Server-Timing` header onto the returned Response.
 */
export async function withServerTiming<T extends Response>(
  fn: () => Promise<T>,
): Promise<T> {
  const store: TimingStore = { startedAt: performance.now(), entries: [] };
  return timingStorage.run(store, async () => {
    const response = await fn();
    const header = formatServerTiming(
      store.entries,
      performance.now() - store.startedAt,
    );
    if (header) {
      const existing = response.headers.get("Server-Timing");
      response.headers.set(
        "Server-Timing",
        existing ? `${existing}, ${header}` : header,
      );
    }
    return response;
  });
}
