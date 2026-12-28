// #region follow
import { Answer, network, Question } from './child';

const app = await network.start();
const run = await app.start(Question.make({ text: 'How long is the Rhine?' }), { until: Answer });

for await (const event of run.events({ children: true })) {
  const ofChild = event.meta.runId !== run.runId;
  console.log(ofChild ? '   ' : '', event.name);
}
const { payload } = await run.outcome();
console.log(payload.usage?.totalTokens, 'tokens'); // those of the child run as well
await app.stop();
// #endregion follow
