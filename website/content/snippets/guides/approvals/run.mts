// #region run
import { DeployAsked, DeployDecided, DeployDone, DeployWanted, network } from './deploys';

const project = { contextId: 'shop', principal: { id: 'team-7' } };

const monday = await network.start();
const { id, service } = await monday.run(DeployWanted.make({ service: 'web' }), {
  ...project,
  until: DeployAsked,
});
console.log(`May I deploy ${service}?`);
await monday.stop();

const nextWeek = await network.start(); // only the store has the question now
const decide = (approved: boolean) =>
  nextWeek.run(DeployDecided.make({ id, approved }), {
    ...project,
    idempotencyKey: `deploy:${id}`,
    until: DeployDone,
  });
console.log(await decide(true));
console.log(await decide(false)); // too late: it gets the run of the first decision
await nextWeek.stop();
// #endregion run
