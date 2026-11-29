// =============================================================================
// Listen address (Code Hardener closure item 5): the API and its WebSocket
// speak clear text, so startServer() binds loopback unless ECONOMICS_BIND_HOST
// opts in to another address, rejects a value that is not an IP literal or
// `localhost`, logs the address it binds, and warns when that address is not
// loopback. The bind tests listen on a real socket (port 0) and read the
// address back from it, so they check where the server listens, not only the
// arguments it was given.
// =============================================================================

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

let servers: Server[] = [];
let signalListeners: { term: Function[]; int: Function[] };

beforeEach(() => {
  servers = [];
  signalListeners = {
    term: process.listeners('SIGTERM'),
    int: process.listeners('SIGINT'),
  };
});

afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  // startServer() registers SIGTERM/SIGINT shutdown handlers; drop ours.
  for (const fn of process.listeners('SIGTERM')) {
    if (!signalListeners.term.includes(fn)) process.removeListener('SIGTERM', fn as never);
  }
  for (const fn of process.listeners('SIGINT')) {
    if (!signalListeners.int.includes(fn)) process.removeListener('SIGINT', fn as never);
  }
  vi.doUnmock('node:http');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

async function loadServer(bindHost: string | undefined) {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('ECONOMICS_PORT', '0');
  vi.stubEnv('ECONOMICS_AUTH_DEV_BYPASS', '');
  vi.stubEnv('ECONOMICS_PRICING_FILE', '');
  vi.stubEnv('AUDIT_FORWARDER_ENABLED', 'false');
  vi.stubEnv('ECONOMICS_BIND_HOST', bindHost ?? '');
  vi.doMock('node:http', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:http')>();
    const createServer = ((...args: Parameters<typeof actual.createServer>) => {
      const s = actual.createServer(...args);
      servers.push(s);
      return s;
    }) as typeof actual.createServer;
    return { ...actual, default: { ...actual, createServer }, createServer };
  });
  return import('../server.js');
}

/** Run startServer() on a real socket and return the address it bound. */
async function start(bindHost: string | undefined) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const server = await loadServer(bindHost);
  await server.startServer();
  expect(servers).toHaveLength(1);
  const http = servers[0];
  if (!http.listening) await new Promise<void>((resolve) => http.once('listening', () => resolve()));
  return {
    address: http.address() as AddressInfo,
    logs: log.mock.calls.map((c) => String(c[0])),
    warnings: warn.mock.calls.map((c) => String(c[0])),
  };
}

describe('listen address', () => {
  it('binds 127.0.0.1 by default, logs it, and does not warn', async () => {
    const { address, logs, warnings } = await start(undefined);
    expect(address.address).toBe('127.0.0.1');
    expect(logs).toContain(`[server] Agent Economics API listening on 127.0.0.1:${address.port}`);
    expect(warnings.filter((w) => w.includes('non-loopback'))).toEqual([]);
  });

  it('binds the address ECONOMICS_BIND_HOST names (0.0.0.0) and warns that it is clear text', async () => {
    const { address, logs, warnings } = await start('0.0.0.0');
    expect(address.address).toBe('0.0.0.0');
    expect(logs).toContain(`[server] Agent Economics API listening on 0.0.0.0:${address.port}`);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/non-loopback address 0\.0\.0\.0 without TLS/);
  });

  it.each(['0.0.0.0 ', 'example.com', 'eth0', '127.0.0.1:8097', '[::1]', '256.1.1.1', 'LOCALHOST'])(
    'rejects ECONOMICS_BIND_HOST=%j before anything listens',
    async (value) => {
      await expect(loadServer(value)).rejects.toThrow(/Invalid ECONOMICS_BIND_HOST/);
      expect(servers).toEqual([]);
    },
  );
});

describe('warnIfExposedWithoutTls()', () => {
  it.each(['127.0.0.1', '127.8.9.10', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', 'localhost'])(
    'is silent for loopback %s',
    async (host) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const server = await loadServer(undefined);
      server.warnIfExposedWithoutTls(host);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each(['0.0.0.0', '::', '10.0.0.5', '192.168.1.20', '::ffff:10.0.0.5', 'fe80::1'])(
    'warns for non-loopback %s',
    async (host) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const server = await loadServer(undefined);
      server.warnIfExposedWithoutTls(host);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain(`non-loopback address ${host} without TLS`);
    },
  );
});

describe('formatListenAddress()', () => {
  it('brackets IPv6 literals only', async () => {
    const server = await loadServer(undefined);
    expect(server.formatListenAddress('::1', 8097)).toBe('[::1]:8097');
    expect(server.formatListenAddress('127.0.0.1', 8097)).toBe('127.0.0.1:8097');
    expect(server.formatListenAddress('localhost', 8097)).toBe('localhost:8097');
  });
});
