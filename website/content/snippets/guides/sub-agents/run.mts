// #region run
import { network, Outline, Report } from './join';

const app = await network.start();
const report = await app.run(Outline.make({ titles: ['History', 'Costs', 'Outlook'] }), {
  until: Report,
});
console.log(report);
// { text: 'All about History. All about Outlook.', missing: [ 'Costs' ] }
await app.stop();
// #endregion run
