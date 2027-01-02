import { Agent, fetch as undiciFetch } from 'undici';

export type UpstreamFetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Creates a per-AppInstance HTTP keep-alive client for provider-bound requests.
 * Uses npm undici's own fetch together with its own Agent so it is independent of
 * the Node runtime's internal bundled undici version (Node 24 CI vs Node 26 local).
 */
export function createUpstreamHttp(): { fetch: UpstreamFetch; close: () => void } {
  const agent = new Agent({
    keepAliveTimeout: 60_000,
    keepAliveMaxTimeout: 600_000,
    keepAliveTimeoutThreshold: 500,
    connections: 128,
    pipelining: 1,
  });
  const doFetch: UpstreamFetch = (url, init = {}) =>
    undiciFetch(url, { ...init, dispatcher: agent } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
  return {
    fetch: doFetch,
    close: () => {
      void agent.close().catch(() => undefined);
    },
  };
}

export const fallbackUpstreamFetch: UpstreamFetch = (url, init) => fetch(url, init);
