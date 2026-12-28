import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  InvalidEventError,
  type RegistrableAgent,
  RunEndedError,
  type RunningNetwork,
  S,
} from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

/** Stands for a call of a model. */
const askModel = async (prompt: string, _options?: { signal: AbortSignal }) =>
  prompt.startsWith('One word') ? 'Billing' : `(${prompt})`;

// #region router
const Billing = AgentNetworkEvent.of('billing', S.Struct({ text: S.String }));
const Technical = AgentNetworkEvent.of('technical', S.Struct({ text: S.String }));

const router = Agent.of('router')
  .listensTo([Question])
  .emits([Billing, Technical])
  .logic(async ({ triggerEvent, emit, signal }) => {
    const { text } = triggerEvent.payload;
    const topic = await askModel(`One word, billing or technical? ${text}`, { signal });
    emit(/billing/i.test(topic) ? Billing.make({ text }) : Technical.make({ text }));
  });

const billing = Agent.of('billing')
  .listensTo([Billing])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit, signal }) => {
    emit(
      Answer.make({ text: await askModel(`Billing: ${triggerEvent.payload.text}`, { signal }) }),
    );
  });
// #endregion router

const technical = Agent.of('technical')
  .listensTo([Technical])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: `Technical: ${triggerEvent.payload.text}` }));
  });

// #region parallel
const LegalReview = AgentNetworkEvent.of('legal-review', S.Struct({ text: S.String }));
const StyleReview = AgentNetworkEvent.of('style-review', S.Struct({ text: S.String }));
const Reviewed = AgentNetworkEvent.of('reviewed', S.Struct({ notes: S.String }));

const lawyer = Agent.of('lawyer')
  .listensTo([LegalReview])
  .emits([Reviewed], { reply: true })
  .logic(async ({ triggerEvent, emit, signal }) => {
    const { text } = triggerEvent.payload;
    emit(Reviewed.make({ notes: await askModel(`Legal problems of: ${text}`, { signal }) }));
  });

const editor = Agent.of('editor')
  .listensTo([Question])
  .emits([LegalReview, StyleReview, Answer])
  .logic(async ({ triggerEvent, ask, emit }) => {
    const { text } = triggerEvent.payload;
    const [law, style] = await Promise.all([
      ask(LegalReview.make({ text }), Reviewed),
      ask(StyleReview.make({ text }), Reviewed),
    ]);
    emit(Answer.make({ text: `${law.notes}\n${style.notes}` }));
  });
// #endregion parallel

const stylist = Agent.of('stylist')
  .listensTo([StyleReview])
  .emits([Reviewed], { reply: true })
  .logic(async ({ emit }) => {
    emit(Reviewed.make({ notes: 'Shorter sentences.' }));
  });

// #region critic
const Draft = AgentNetworkEvent.of('draft', S.Struct({ round: S.Number, text: S.String }));
const Rejected = AgentNetworkEvent.of(
  'rejected',
  S.Struct({ round: S.Number, text: S.String, why: S.String }),
);

const writer = Agent.of('writer')
  .listensTo([Question, Rejected])
  .emits([Draft])
  .logic(async ({ triggerEvent, emit, signal }) => {
    if (triggerEvent.name === 'question') {
      const text = await askModel(`Write about: ${triggerEvent.payload.text}`, { signal });
      emit(Draft.make({ round: 1, text }));
    } else {
      const { round, text, why } = triggerEvent.payload;
      const better = await askModel(`Improve: ${text}. Problem: ${why}`, { signal });
      emit(Draft.make({ round: round + 1, text: better }));
    }
  });

const critic = Agent.of('critic')
  .listensTo([Draft])
  .emits([Rejected, Answer])
  .logic(async ({ triggerEvent, emit, signal }) => {
    const { round, text } = triggerEvent.payload;
    const why = await askModel(`What is wrong with: ${text}`, { signal });
    if (why === 'nothing' || round === 3) emit(Answer.make({ text }));
    else emit(Rejected.make({ round, text, why }));
  });
// #endregion critic

// #region progress
const Progress = AgentNetworkEvent.of(
  'progress',
  S.Struct({ done: S.Number, of: S.Number }),
  { transient: true }, // for the screen, not for the store
);

const importer = Agent.of('importer')
  .listensTo([Question])
  .emits([Progress, Answer])
  .logic(async ({ emit, signal }) => {
    const pages = ['a', 'b', 'c'];
    for (const [i, page] of pages.entries()) {
      await askModel(`Summarize ${page}`, { signal });
      emit(Progress.make({ done: i + 1, of: pages.length }));
    }
    emit(Answer.make({ text: `${pages.length} pages imported` }));
  });
// #endregion progress

/** Every agent on the main channel. The answer ends the run. */
const network = (...agents: RegistrableAgent[]) =>
  AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
    for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    endsOn(Answer);
  });

const networks = {
  router: network(router, billing, technical),
  parallel: network(editor, lawyer, stylist),
  critic: network(writer, critic),
  progress: network(importer),
};

const support = networks.router;
// #region json-route
let app: Promise<RunningNetwork> | undefined;

/** Starts the network with the first request. */
const getApp = () => (app ??= support.start());

export async function POST(request: Request): Promise<Response> {
  try {
    const question = Question.fromJson(await request.json());
    const running = await getApp();
    const answer = await running.run(question, { until: Answer, signal: request.signal });
    return Response.json(answer);
  } catch (error) {
    if (error instanceof InvalidEventError) {
      return Response.json({ issues: error.issues }, { status: 400 });
    }
    if (error instanceof RunEndedError) {
      console.error(error); // `error.cause` is what the agent threw
      return Response.json({ message: 'No answer this time.' }, { status: 502 });
    }
    throw error;
  }
}
// #endregion json-route

for (const [name, each] of Object.entries(networks)) {
  const running = await each.start();
  const run = await running.start(Question.make({ text: 'My invoice is wrong' }));
  const names: string[] = [];
  for await (const event of run.events()) names.push(event.name);
  console.log(name, names.join(' '));
  await running.stop();
}
const post = (body: unknown) =>
  POST(new Request('http://localhost/', { method: 'POST', body: JSON.stringify(body) }));
for (const response of [await post({ text: 'invoice' }), await post({ txt: 1 })]) {
  console.log(response.status, await response.text());
}
await (await getApp()).stop();
