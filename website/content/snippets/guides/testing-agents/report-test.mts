// #region team
import { scriptedModel } from '@m4trix/core/testing';
import { expect, test } from 'vitest';
import { Llm, network, Outline, Report } from './report';

test('the report says which part is missing', async () => {
  const model = scriptedModel(({ messages }) =>
    JSON.stringify(messages).includes('Costs')
      ? { error: new Error('No numbers to go by') }
      : 'A good read.',
  );
  const app = await network.start({ layers: { Llm: Llm.make(model) } });

  const report = await app.run(Outline.make({ titles: ['History', 'Costs'] }), { until: Report });

  expect(report).toEqual({ text: 'A good read.', missing: ['Costs'] });
  await app.stop();
});
// #endregion team
