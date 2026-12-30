import { ProxyAgent, fetch as undiciFetch, request } from "undici";
import {
  readStaticEgressProxy,
  type StaticEgressProxy,
} from "@/server/static-egress";

let proxyUrl: string | null = null;
let proxyCa: string | null = null;
let proxyAgent: ProxyAgent | null = null;

function createProxyAgent(proxy: StaticEgressProxy, connections?: number) {
  return new ProxyAgent({
    uri: proxy.url.href,
    ...(connections ? { connections } : {}),
    ...(proxy.custom
      ? {
          proxyTls: {
            rejectUnauthorized: true,
            ...(proxy.ca ? { ca: proxy.ca } : {}),
          },
        }
      : {}),
  });
}

function dispatcherFor(proxy: StaticEgressProxy): ProxyAgent {
  const url = proxy.url.href;
  if (!proxyAgent || proxyUrl !== url || proxyCa !== proxy.ca) {
    proxyAgent?.close().catch(() => undefined);
    proxyUrl = url;
    proxyCa = proxy.ca;
    proxyAgent = createProxyAgent(proxy);
  }
  return proxyAgent;
}

/**
 * Send SAP traffic through the configured static-egress proxy. Without the
 * proxy variable, local development continues to use the normal connection.
 */
export function sapFetch(
  input: string | URL,
  init: RequestInit = {},
): Promise<globalThis.Response> {
  const proxy = readStaticEgressProxy();
  return send(input, init, proxy ? dispatcherFor(proxy) : undefined);
}

function send(input: string | URL, init: RequestInit, dispatcher?: ProxyAgent) {
  const proxyInit = {
    ...init,
    ...(dispatcher ? { dispatcher } : {}),
  } as unknown as Parameters<typeof undiciFetch>[1];

  return undiciFetch(
    input,
    proxyInit,
  ) as unknown as Promise<globalThis.Response>;
}

// Keep one tunnel for an entire read-only refresh. The normal shared pool
// remains available for matching, file transfers and draft creation.
export async function withSapReadConnection<T>(
  run: (connection?: typeof sapFetch) => Promise<T>,
) {
  const proxy = readStaticEgressProxy();
  if (!proxy) return run();
  const agent = createProxyAgent(proxy, 1);
  try {
    return await run((input, init = {}) => send(input, init, agent));
  } finally {
    await agent.close().catch(() => undefined);
  }
}

export function isSapStaticEgressConfigured(): boolean {
  return readStaticEgressProxy() !== null;
}

/** Server-side download: fetch rejects the client's HTTPS port 5061 as a bad port. */
export async function sapAttachmentDownload(
  url: string,
  authorization: string,
) {
  const proxy = readStaticEgressProxy();
  const response = await request(url, {
    method: "GET",
    headers: { Authorization: authorization, Accept: "application/zip" },
    ...(proxy ? { dispatcher: dispatcherFor(proxy) } : {}),
    maxRedirections: 0,
    signal: AbortSignal.timeout(35_000),
    headersTimeout: 35_000,
    bodyTimeout: 35_000,
  });
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (value !== undefined) headers.set(name, String(value));
  }
  if ([204, 205, 304].includes(response.statusCode)) {
    response.body.destroy();
    return new Response(null, { status: response.statusCode, headers });
  }
  // Guard a pending read when a size/error check cancels the response.
  let cancelled = false;
  const iterator = response.body[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await iterator.next();
        if (cancelled) return;
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        if (!cancelled) controller.error(error);
      }
    },
    async cancel() {
      cancelled = true;
      response.body.destroy();
      await iterator.return?.().catch(() => {});
    },
  });
  return new Response(body, { status: response.statusCode, headers });
}
