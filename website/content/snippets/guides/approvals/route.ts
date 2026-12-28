/** Your sign-in: who sent the request, from a session or a token you verified. */
declare function userOf(
  request?: Request,
): Promise<{ name: string; team: string; mayDeploy: boolean } | undefined>;

// #region route
import { FetchEndpoint, registerSSEStream } from '@m4trix/core';
import { DeployDecided, DeployWanted, network, Questions } from './deploys';

const app = await network.start();
const projectOf = (request: Request) => new URL(request.url).searchParams.get('project');

const api = app.expose(
  registerSSEStream({
    triggerEvents: [DeployWanted, DeployDecided],
    // One key for each question: it is decided once.
    idempotencyKey: (event) =>
      event.name === 'deploy-decided' ? `deploy:${event.payload.id}` : undefined,
    auth: async ({ request }, { event }) => {
      const user = await userOf(request);
      if (!user) return { allowed: false };
      const sent = await event();
      if (sent?.name === 'deploy-decided' && !user.mayDeploy) {
        return { allowed: false, status: 403, message: 'Ask somebody who may deploy' };
      }
      // The conversations of a team, so that whoever decides finds what another one has asked.
      return { allowed: true, principal: { id: user.team, name: user.name } };
    },
    // What was allowed goes on when the page is closed.
    reconnectWindow: Infinity,
  }),
);
export const POST = FetchEndpoint.from(api, { requestToContextId: projectOf }).handler();

/** For a page that is opened: what is still open. */
export async function GET(request: Request): Promise<Response> {
  const user = await userOf(request);
  const contextId = projectOf(request);
  if (!user || !contextId) return new Response(null, { status: 404 });
  const questions = await app.fold(Questions, { contextId, principal: { id: user.team } });
  return Response.json(questions.filter(({ decidedBy }) => decidedBy === undefined));
}
// #endregion route
