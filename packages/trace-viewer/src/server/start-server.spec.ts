import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFixtureTraceApi, PASSING_TRACE_ID } from '../mcp/test-fixtures';
import { type StartServerOptions, startTraceViewerServer } from './start-server';

let server: http.Server;
let port: number;

async function start(options: Partial<StartServerOptions> = {}): Promise<void> {
  const { api } = await createFixtureTraceApi();
  server = startTraceViewerServer({ traceViewerApi: api, port: 0, ...options });
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
}

type Answer = { status: number; body: string };

function ask(
  path: string,
  { method = 'GET', headers = {}, body }: { method?: string; headers?: object; body?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers: { ...headers } },
      (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** The status of the answer to a request whose first line is as it is here. */
function statusOf(target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
    });
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => resolve(Number(text.split(' ')[1])));
  });
}

const input = (value: unknown): string => encodeURIComponent(JSON.stringify(value));
const LIST = `/trpc/traces.list?input=${input({})}`;
const TRACE = { traceId: PASSING_TRACE_ID };

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('who gets an answer of the viewer', () => {
  beforeEach(() => start());

  it('answers the page that it serves, by every name of this computer', async () => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      const { status, body } = await ask(LIST, { headers: { Host: host } });
      expect(status, host).toBe(200);
      expect(body).toContain(PASSING_TRACE_ID);
    }
    // The page is not built here: that the answer says so shows that the request got to it.
    expect((await ask('/traces')).body).toContain('client bundle missing');
    expect((await ask('/assets/none.js')).status).toBe(404);
  });

  it('refuses a page that has made its own name one of this computer', async () => {
    const headers = { Host: `evil.example:${port}` };
    for (const path of [LIST, '/', '/index.html', '/assets/none.js', '/mcp']) {
      const { status, body } = await ask(path, { headers });
      expect(status, path).toBe(403);
      expect(body).not.toContain(PASSING_TRACE_ID);
    }
  });

  it('lets no page of another site write', async () => {
    const keep = (headers: object): Promise<Answer> =>
      ask('/trpc/traces.setKeep', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ ...TRACE, keep: true }),
      });
    const kept = async (): Promise<string> =>
      (await ask(`/trpc/traces.getTree?input=${input(TRACE)}`)).body;

    expect((await keep({ Origin: 'https://evil.example' })).status).toBe(403);
    expect((await keep({ Origin: 'null' })).status).toBe(403);
    expect((await keep({ Host: 'evil.example' })).status).toBe(403);
    expect(await kept()).not.toContain('"keep":true');

    expect((await keep({ Origin: `http://127.0.0.1:${port}` })).status).toBe(200);
    expect(await kept()).toContain('"keep":true');
  });
});

describe('a viewer that others in the network may open', () => {
  it('answers the names that it was given, and no others', async () => {
    await start({ host: '0.0.0.0', allowedHostnames: ['DevBox.local'] });
    const from = (host: string, origin?: string): Promise<Answer> =>
      ask(LIST, { headers: { Host: host, ...(origin && { Origin: origin }) } });
    expect((await from('devbox.local:4319')).status).toBe(200);
    expect((await from('devbox.local:4319', 'http://devbox.local:4319')).status).toBe(200);
    expect((await from('localhost:4319')).status).toBe(200);
    expect((await from('evil.example:4319')).status).toBe(403);
    expect((await from('devbox.local:4319', 'http://evil.example')).status).toBe(403);
  });
});

describe('an address that is none', () => {
  beforeEach(() => start());

  it('is a 400 on every route, and the viewer goes on', async () => {
    const broken = ['/%E0%A4%A', '/trpc/%E0%A4%A', '/mcp/%E0%A4%A', '/%', '//', 'http://['];
    for (const target of broken) expect(await statusOf(target), target).toBe(400);
    expect((await ask(LIST)).status).toBe(200);
  });

  it('has no way out of the folder of the app', async () => {
    for (const target of ['/..%2f..%2fpackage.json', '/%00', '/%00.js', '/.%2f']) {
      expect([403, 404, 500], target).toContain(await statusOf(target));
    }
    expect((await ask(LIST)).status).toBe(200);
  });
});
