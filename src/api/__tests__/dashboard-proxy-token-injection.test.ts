// =============================================================================
// Dashboard token proxy, allowed path (security review 2026-11-10).
// The review probed the requests the dashboard image's nginx refuses; it did not
// confirm that an allowed request reaches the API with the token injected.
// This runs the nginx configuration embedded in src/dashboard/Dockerfile under a
// real nginx, in front of a recording upstream on an ephemeral loopback port.
//
// Needs an `nginx` binary. Without one the suite is skipped, unless
// DASHBOARD_PROXY_TEST_REQUIRED=1 (set by the CI job that installs nginx), in
// which case it fails: a skipped test is not a pass.
// =============================================================================

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCKERFILE = fileURLToPath(new URL('../../dashboard/Dockerfile', import.meta.url));

const nginxBin = ['nginx', '/usr/sbin/nginx'].find(
  (bin) => spawnSync(bin, ['-v']).status === 0,
);
const required = process.env.DASHBOARD_PROXY_TEST_REQUIRED === '1';

interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  rawHeaders: string[];
}

interface Reply {
  status: number;
  body: string;
}

// Random per run: the token nginx must inject, a value the client tries to pass
// off as that token, and the body only the upstream can produce.
const injectedToken = randomBytes(24).toString('hex');
const spoofedToken = randomBytes(24).toString('hex');
const upstreamBody = JSON.stringify({ marker: randomBytes(16).toString('hex') });

const recorded: Recorded[] = [];
let upstream: http.Server;
let nginx: ChildProcess | undefined;
let nginxStderr = '';
let workDir: string;
let proxyPort: number;

/** Replaces `find` in `text`, and fails if it does not occur exactly `times` times. */
function replaceExactly(text: string, find: string, replacement: string, times: number): string {
  const parts = text.split(find);
  if (parts.length - 1 !== times) {
    throw new Error(`expected ${times} occurrence(s) of "${find}" in the nginx template, found ${parts.length - 1}`);
  }
  return parts.join(replacement);
}

/**
 * The server configuration nginx gets in the dashboard image: the heredoc
 * template in the Dockerfile, with the two variables the image's entrypoint
 * substitutes (envsubst). Only what cannot exist outside the container is
 * pointed elsewhere: the listen port, the upstream address and the static root.
 */
function renderServerConfig(upstreamPort: number, staticRoot: string): string {
  const dockerfile = readFileSync(DOCKERFILE, 'utf8');
  const template = /^COPY <<'EOF' \/etc\/nginx\/templates\/default\.conf\.template\n([\s\S]*?)\nEOF$/m.exec(dockerfile);
  const serverName = /^ENV ECONOMICS_DASHBOARD_SERVER_NAME="([^"]*)"$/m.exec(dockerfile);
  if (!template || !serverName) {
    throw new Error(`nginx template or ECONOMICS_DASHBOARD_SERVER_NAME default not found in ${DOCKERFILE}`);
  }

  let conf = template[1];
  conf = replaceExactly(conf, '${ECONOMICS_DASHBOARD_TOKEN}', injectedToken, 1);
  conf = replaceExactly(conf, '${ECONOMICS_DASHBOARD_SERVER_NAME}', serverName[1], 1);
  if (conf.includes('${')) {
    throw new Error('the nginx template has a ${...} variable this test does not substitute');
  }

  conf = replaceExactly(conf, 'listen 8080', `listen 127.0.0.1:${proxyPort}`, 2);
  conf = replaceExactly(conf, 'http://economics-api:8097', `http://127.0.0.1:${upstreamPort}`, 1);
  conf = replaceExactly(conf, 'root /usr/share/nginx/html;', `root ${staticRoot};`, 1);
  return conf;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

async function waitForProxy(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (nginx?.exitCode !== null) break;
    if (await canConnect(proxyPort)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  let errorLog = '';
  try {
    errorLog = readFileSync(path.join(workDir, 'error.log'), 'utf8');
  } catch {
    // no error log written
  }
  throw new Error(`nginx did not start listening on ${proxyPort}\n${nginxStderr}\n${errorLog}`);
}

/** One request to the proxy, as the dashboard host `localhost`. */
function request(method: string, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: '/economics/summary',
        method,
        agent: false,
        headers: { Host: `localhost:${proxyPort}`, ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe.skipIf(!nginxBin && !required)('dashboard nginx token proxy', () => {
  beforeAll(async () => {
    if (!nginxBin) {
      throw new Error('DASHBOARD_PROXY_TEST_REQUIRED=1 but no nginx binary was found');
    }

    upstream = http.createServer((req, res) => {
      recorded.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        rawHeaders: req.rawHeaders,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(upstreamBody);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    proxyPort = await freePort();

    workDir = mkdtempSync(path.join(tmpdir(), 'dashboard-proxy-'));
    const staticRoot = path.join(workDir, 'html');
    mkdirSync(staticRoot);
    writeFileSync(path.join(workDir, 'default.conf'), renderServerConfig(upstreamPort, staticRoot));
    // The image's own nginx.conf includes conf.d/*.conf inside http {}; this is
    // the same wrapper with every path nginx writes to moved under workDir.
    writeFileSync(
      path.join(workDir, 'nginx.conf'),
      [
        'daemon off;',
        `pid ${workDir}/nginx.pid;`,
        `error_log ${workDir}/error.log;`,
        'events {}',
        'http {',
        '  access_log off;',
        `  client_body_temp_path ${workDir}/client_body;`,
        `  proxy_temp_path ${workDir}/proxy;`,
        `  fastcgi_temp_path ${workDir}/fastcgi;`,
        `  uwsgi_temp_path ${workDir}/uwsgi;`,
        `  scgi_temp_path ${workDir}/scgi;`,
        `  include ${workDir}/default.conf;`,
        '}',
        '',
      ].join('\n'),
    );

    nginx = spawn(nginxBin, ['-p', workDir, '-e', path.join(workDir, 'error.log'), '-c', path.join(workDir, 'nginx.conf')], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    nginx.stderr?.on('data', (chunk: Buffer) => {
      nginxStderr += chunk.toString('utf8');
    });
    await waitForProxy();
  });

  afterAll(async () => {
    if (nginx && nginx.exitCode === null) {
      const exited = new Promise<void>((resolve) => nginx?.once('exit', () => resolve()));
      nginx.kill('SIGTERM');
      await exited;
    }
    if (upstream) {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('passes an allowed GET to the upstream with the configured token, and nothing else', async () => {
    const reply = await request('GET', {
      Origin: `http://localhost:${proxyPort}`,
      Authorization: `Bearer ${spoofedToken}`,
    });

    // The client got the upstream's response.
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(upstreamBody);

    // The upstream saw one request, carrying the injected token.
    expect(recorded).toHaveLength(1);
    expect(recorded[0].method).toBe('GET');
    expect(recorded[0].url).toBe('/economics/summary');
    expect(recorded[0].headers.authorization).toBe(`Bearer ${injectedToken}`);

    // The client-supplied Authorization did not survive, in any header.
    const authorizationValues = recorded[0].rawHeaders.filter(
      (_value, index, raw) => index % 2 === 1 && raw[index - 1].toLowerCase() === 'authorization',
    );
    expect(authorizationValues).toEqual([`Bearer ${injectedToken}`]);
    expect(recorded[0].rawHeaders.join('\n')).not.toContain(spoofedToken);

    // A refused request (POST) gets nginx's 403 and never reaches the upstream.
    const refused = await request('POST', { Authorization: `Bearer ${spoofedToken}` });
    expect(refused.status).toBe(403);
    expect(refused.body).not.toBe(upstreamBody);
    expect(recorded).toHaveLength(1);
  });
});
