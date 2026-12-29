import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TraceViewerApi } from '@m4trix/tracing';
import { createHTTPHandler } from '@trpc/server/adapters/standalone';
import { createTraceMcpHttpHandler, isAllowedRequest, MCP_HTTP_PATH } from '../mcp/http';
import { appRouter } from './router';

/**
 * `import.meta.url` is the emitting file. When this module is bundled into `dist/cli.js`
 * or `dist/index.js`, that directory is `dist/`, and the Vite app lives at `dist/client`.
 * When run as `dist/server/start-server.js`, the client directory is one level up.
 */
function clientDistPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const nextToEmitter = join(here, 'client');
  const fromServerSubdir = join(here, '..', 'client');
  if (existsSync(nextToEmitter)) return nextToEmitter;
  if (existsSync(fromServerSubdir)) return fromServerSubdir;
  return nextToEmitter;
}

function contentType(path: string): string {
  switch (extname(path)) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.ico':
      return 'image/x-icon';
    default:
      return 'application/octet-stream';
  }
}

/** The path of an address, decoded; `undefined` when it cannot be. */
function pathnameOf(url: string): string | undefined {
  try {
    return decodeURIComponent(new URL(url, 'http://trace-viewer.local').pathname);
  } catch {
    return undefined;
  }
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function serveClientAsset(pathname: string, res: http.ServerResponse): void {
  const clientRoot = resolve(clientDistPath());
  const requestedPath = pathname === '/' ? '/index.html' : pathname;
  const candidate = resolve(clientRoot, `.${requestedPath}`);
  const relativePath = relative(clientRoot, candidate);

  if (
    relativePath.startsWith('..') ||
    relativePath === '' ||
    relativePath.split(sep).includes('..')
  ) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  const filePath =
    existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : extname(requestedPath)
        ? null
        : join(clientRoot, 'index.html');

  if (!filePath) {
    sendText(res, 404, 'Not found');
    return;
  }

  try {
    const body = readFileSync(filePath);
    res.writeHead(200, { 'Content-Type': contentType(filePath) });
    res.end(body);
  } catch {
    sendText(res, 500, 'client bundle missing; run pnpm --filter @m4trix/trace-viewer build');
  }
}

export type StartServerOptions = {
  traceViewerApi: TraceViewerApi;
  port: number;
  /** The interface to listen on. Default `127.0.0.1`: nobody else in the network gets to it. */
  host?: string;
  /**
   * Names under which the viewer is opened besides those of this computer (`localhost`,
   * `127.0.0.1`, `::1`) and `host`, e.g. `['devbox.local']` with a `host` of `0.0.0.0`. Requests
   * for any other name are refused: it could be that of a web page that wants to read your traces.
   * The viewer has no login, so whoever reaches it can read them all.
   */
  allowedHostnames?: string[];
  /** Serve the trace MCP (Streamable HTTP) at `/mcp`. Default true. */
  mcp?: boolean;
  /** Version reported by the MCP server. */
  version?: string;
  /** Allow MCP `label_record` calls to set `pii` to `freeOfPII` / `redacted`. Default false. */
  allowPiiApproval?: boolean;
};

function isMcpPath(url: string): boolean {
  return (
    url === MCP_HTTP_PATH ||
    url.startsWith(`${MCP_HTTP_PATH}?`) ||
    url.startsWith(`${MCP_HTTP_PATH}/`)
  );
}

/**
 * Starts the viewer: the page, its API at `/trpc` and the MCP endpoint. It answers only requests for
 * a name of this computer, or one of `allowedHostnames`, and none from the page of another site.
 */
export function startTraceViewerServer(options: StartServerOptions): http.Server {
  const { traceViewerApi, port, host = '127.0.0.1', mcp = true } = options;
  const allowedHostnames = [host, ...(options.allowedHostnames ?? [])];

  const trpcHandler = createHTTPHandler({
    router: appRouter,
    createContext: () => ({ traceViewerApi }),
    basePath: '/trpc/',
  });
  const mcpHandler = mcp
    ? createTraceMcpHttpHandler({
        traceViewerApi,
        version: options.version,
        allowedHostnames,
        allowPiiApproval: options.allowPiiApproval,
      })
    : null;

  const answer = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!isAllowedRequest(req, allowedHostnames)) {
      return sendText(res, 403, 'Forbidden: not a name of this computer. See "allowedHostnames".');
    }
    const url = req.url ?? '/';
    const pathname = pathnameOf(url);
    if (pathname === undefined) return sendText(res, 400, 'Bad request');
    if (url.startsWith('/trpc')) return trpcHandler(req, res);
    if (mcpHandler && isMcpPath(url)) return mcpHandler(req, res);
    serveClientAsset(pathname, res);
  };

  const server = http.createServer((req, res) => {
    // What goes wrong with one request must not end the viewer.
    answer(req, res).catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.error('Trace viewer: a request failed:', error);
      if (res.headersSent) res.destroy();
      else sendText(res, 500, 'Internal server error');
    });
  });

  server.listen(port, host, () => {
    // eslint-disable-next-line no-console
    console.log(`Trace viewer listening on http://${host}:${port}`);
    if (mcpHandler) {
      // eslint-disable-next-line no-console
      console.log(`Trace MCP endpoint:  http://${host}:${port}${MCP_HTTP_PATH}`);
    }
  });

  return server;
}
