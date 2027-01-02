import { Agent } from 'undici';

export type UpstreamFetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Creates a per-AppInstance HTTP keep-alive client for provider-bound requests.
 * Keeps idle HTTPS connections warm across interactive turns instead of re-handshaking
 * after Node's default ~4s idle close.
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
    fetch(url, { ...init, dispatcher: agent } as RequestInit);
  return {
    fetch: doFetch,
    close: () => {
      void agent.close().catch(() => undefined);
    },
  };
}

export const fallbackUpstreamFetch: UpstreamFetch = (url, init) => fetch(url, init);
