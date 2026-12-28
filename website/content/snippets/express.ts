import type { Server } from 'node:http';
import type { ExpressRequest, ExpressResponse } from '@m4trix/core';

/**
 * Stands in for `express` in the snippets (see `paths` in tsconfig.json): the docs need no server
 * package. Only what the snippets use, as `@types/express` has it.
 */
declare function express(): express.Express;
declare namespace express {
  type Request = ExpressRequest & { params: Record<string, string | string[]>; body: unknown };
  type Response = Omit<ExpressResponse, 'status'> & {
    json(body: unknown): void;
    status(code: number): Response;
  };
  type NextFunction = (error?: unknown) => void;
  type Handler = (req: Request, res: Response, next: NextFunction) => unknown;
  type ErrorHandler = (error: unknown, req: Request, res: Response, next: NextFunction) => unknown;
  type Route = (path: string, handler: Handler) => Express;
  type Express = {
    use(handler: Handler): Express;
    use(handler: ErrorHandler): Express;
    get: Route;
    post: Route;
    delete: Route;
    listen(port: number, ready?: () => void): Server;
  };
  function json(): Handler;
}

export default express;
