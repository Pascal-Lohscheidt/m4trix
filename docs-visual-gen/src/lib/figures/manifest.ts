/**
 * The figures of the docs: diagrams that the website draws live with `<Visual name="…" />`, in the
 * theme of the page. Plain data without React or CSS, because the Markdown of a page (`.md`,
 * `llms.txt`, search) has the `alt` in place of the picture. So `alt` says all that the picture says.
 */
export interface FigureMeta {
  /** Canvas in px. The column of the docs is 736 px wide, so keep to about 920. */
  width: number;
  height: number;
  alt: string;
}

export const figures = {
  'network-anatomy': {
    width: 920,
    height: 560,
    alt: 'An AgentNetwork with three channels. A topic arrives on main through expose(). logger and planner are subscribed to main. planner publishes an outline to plans, writer takes it from there and publishes a draft to client. client leaves the network through proxy.sse().',
  },
  'request-flow': {
    width: 920,
    height: 460,
    alt: 'One request in six steps. 1: the browser sends a question to expose(). 2: the run starts, and the question is stored and published on the channel main. 3: the agent answerer gets it. 4: it emits an answer on the channel client. 5: proxy.sse() streams the answer to the browser. 6: the run ends with m4trix:run.completed, and with it the response.',
  },
  'tool-loop': {
    width: 920,
    height: 446,
    alt: 'The loop of a LoopAgent. A UserMessage begins the turn and goes to the model. As long as the model calls tools, they run side by side and their results go back to the model, for at most maxSteps calls of the model, 50 by default. When it calls none, its answer is the AssistantMessage that ends the turn. Meanwhile the page gets TextDelta, ToolStarted, ToolFinished and more TextDelta, as they happen.',
  },
  'when-busy': {
    width: 920,
    height: 500,
    alt: "What becomes of a second message that comes while run 1 is at work, for each whenBusy. 'queue': run 2 waits, and begins when run 1 is over. 'interrupt': run 1 is cancelled, and run 2 begins. 'steer': run 1 takes the message and goes on with both. 'reject': run 1 goes on, and the message is refused with a ConversationBusyError. 'parallel': run 2 begins at once, next to run 1.",
  },
  'approval-two-runs': {
    width: 920,
    height: 420,
    alt: 'An approval is two runs. Run 1 begins with a UserMessage, the tool refund_order needs a yes, and the run ends with an ApprovalRequested. Then nothing runs and nothing waits, for a minute or a month, until a person decides. The ApprovalDecided begins run 2, on whichever server it reaches. There the tool runs once, and the run ends with an AssistantMessage. All four events are in one conversation in the store.',
  },
  'crash-recovery': {
    width: 920,
    height: 480,
    alt: "Two servers share a store. On server 1 the agent cashier gets order-placed, and pays in once('charge'). The payment service charges the customer, and the store keeps the receipt. Then server 1 crashes. After 30 seconds without a sign of life, server 2 takes the run. The cashier begins again from the top, but once('charge') gives the stored receipt, and nobody pays twice. It emits order-paid, and the run is completed.",
  },
  'fold-and-view': {
    width: 920,
    height: 470,
    alt: 'From events to a request in three steps. The store keeps every event of the conversation, for good. A fold turns them into state: one segment for each prompt, step and reply. A view makes the state fit into a budget of tokens: the older segments have become a summary, the newest go to the model as they are.',
  },
} satisfies Record<string, FigureMeta>;

export type FigureName = keyof typeof figures;

export function findFigure(name: string | undefined): FigureMeta & { name: FigureName } {
  if (name === undefined || !Object.hasOwn(figures, name)) {
    throw new Error(`There is no figure '${name}'. Known: ${Object.keys(figures).join(', ')}`);
  }
  return { name: name as FigureName, ...figures[name as FigureName] };
}
