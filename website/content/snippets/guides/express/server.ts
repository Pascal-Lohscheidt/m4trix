// #region network
import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: `You asked: ${triggerEvent.payload.text}` }));
  });

const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Answer]).proxy(proxy.sse());
    registerAgent(assistant).subscribe(mainChannel).publishTo(client);
    endsOn(Answer); // the answer ends the run, and with it the response
  },
);
// #endregion network

// #region server
import { ExpressEndpoint, registerSSEStream } from '@m4trix/core';
import express from 'express';

const app = await network.start();
const api = app.expose(registerSSEStream({ channel: 'client', triggerEvents: [Question] }));
const endpoint = ExpressEndpoint.from(api);

const server = express();
server.use(express.json());
server.post('/api/chat', endpoint.handler());
server.get('/api/chat', endpoint.handler()); // for EventSource, which cannot POST
server.delete('/api/chat', endpoint.cancelHandler()); // the stop button

const http = server.listen(3000, () => console.log('Listening on http://localhost:3000'));
// #endregion server

// #region stop
process.on('SIGTERM', async () => {
  http.close(); // takes no new connections, and ends once the streams have
  await app.stop({ drain: '20 seconds' }); // then what still runs is cancelled
  process.exit(0);
});
// #endregion stop

// #region plain
/** Without a stream: the answer as JSON, once it is there. */
server.post('/api/ask', async (req, res) => {
  const { text } = await app.run(Question.fromJson(req.body), { until: Answer });
  res.json({ text });
});
// #endregion plain

// #region errors
import { InvalidEventError } from '@m4trix/core';

// After the routes: Express asks it about the errors of what comes before it.
server.use(
  (error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    if (!(error instanceof InvalidEventError)) return next(error);
    res.status(400).json({ error: 'invalid_request', issues: error.issues });
  },
);
// #endregion errors

/** Your session middleware: who sent the request. */
declare function getUser(req: unknown): Promise<{ id: string } | undefined>;

// #region conversations
const chats = app.expose(
  registerSSEStream({
    channel: 'client',
    triggerEvents: [Question],
    auth: async ({ req }) => {
      const user = await getUser(req);
      return user
        ? { allowed: true, principal: { id: user.id } }
        : { allowed: false, status: 401, message: 'Sign in first' };
    },
  }),
);

const chat = ExpressEndpoint.from(chats, {
  requestToContextId: (req) => String((req as express.Request).params.chat),
});

server.post('/api/chats/:chat', chat.handler()); // starts a run in it
server.get('/api/chats/:chat', chat.conversationHandler()); // follows all its runs
// #endregion conversations
