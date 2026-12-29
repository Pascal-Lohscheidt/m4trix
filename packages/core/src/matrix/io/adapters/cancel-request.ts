import { ExposeRunNotFoundError, ExposeValidationError } from '../expose-errors.js';
import {
  assertAskedFor,
  extractPayload,
  isJsonContentType,
  parseJson,
  pickMaxBodyBytes,
  queryParamOf,
  readBody,
} from '../request-payload.js';
import type { ExposedAPI, ExposeRequest } from '../types.js';

/** What a `cancelHandler()` needs of a handle (see `cancelCapable`). */
type CancelCapable = Required<Pick<ExposedAPI, 'authorize' | 'cancel' | 'maxBodyBytes'>>;

/** @internal The JSON body of a stop request that stopped its run. */
export const CANCELLED_BODY = { cancelled: true } as const;

/**
 * @internal `api` when it can answer stop requests; throws otherwise. Without `authorize` there is
 * no telling who asks, so a handle with `cancel` alone is refused too.
 */
export function cancelCapable(api: ExposedAPI, adapter: string): CancelCapable {
  const { authorize, cancel } = api;
  if (!authorize || !cancel) {
    throw new Error(
      `${adapter}.cancelHandler: the handle has no cancel() or no authorize(). A custom proxy ` +
        'passes on those of createInteractiveStream(), or brings its own',
    );
  }
  return { authorize, cancel, maxBodyBytes: pickMaxBodyBytes(api.maxBodyBytes, adapter) };
}

/** The JSON body of a stop request of any method (a stream's payload is a POST's only). */
async function jsonBodyOf(req: ExposeRequest, maxBodyBytes: number): Promise<unknown> {
  const { request } = req;
  if (!request) return extractPayload(req, maxBodyBytes);
  if (!isJsonContentType(request.headers.get('content-type'))) return undefined;
  // A copy is read: `auth` may still want the body.
  return parseJson(await readBody(request.clone(), maxBodyBytes));
}

/** The run a stop request names: `runId` in its JSON body, or its query parameter. */
async function sentRunId(req: ExposeRequest, maxBodyBytes: number): Promise<string | undefined> {
  const body = (await jsonBodyOf(req, maxBodyBytes)) as { runId?: unknown } | null | undefined;
  const sent = [body?.runId, queryParamOf(req, 'runId')].filter(
    (id): id is string => typeof id === 'string' && id !== '',
  );
  // An `auth` that reads one of them must not be asked about it while the other run is stopped.
  if (new Set(sent).size > 1) {
    throw new ExposeValidationError([
      { path: 'runId', message: 'The body and the query name two different run ids' },
    ]);
  }
  return sent[0];
}

/**
 * @internal Answers a stop request: cancels the run it names (`requestToRunId`'s, when given, and
 * no other) for the principal `auth` returns, which is asked about that run. Resolves once it is
 * cancelled; rejects with `ExposeAuthError` (401, 403), `ExposeCrossOriginError` (403),
 * `ExposeValidationError` (400, no run id), `ExposePayloadTooLargeError` (413) or
 * `ExposeRunNotFoundError` (404).
 */
export async function cancelRequestedRun(
  { authorize, cancel, maxBodyBytes }: CancelCapable,
  req: ExposeRequest,
  requestToRunId?: () => string | undefined,
): Promise<void> {
  const named: { runId?: string; error?: unknown } = requestToRunId
    ? { runId: requestToRunId() }
    : await sentRunId(req, maxBodyBytes).then(
        (runId) => ({ runId }),
        (error: unknown) => ({ error }),
      );
  // Who may not ask gets the auth error, whatever is wrong with the request.
  const principal = await authorize({ ...req, runId: named.runId });
  assertAskedFor(req);
  if (named.error !== undefined) throw named.error;
  if (!named.runId) {
    throw new ExposeValidationError([{ path: 'runId', message: 'Expected the run id to cancel' }]);
  }
  if (!(await cancel(named.runId, { principal }))) throw new ExposeRunNotFoundError();
}
