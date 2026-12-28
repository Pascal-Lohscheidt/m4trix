declare function show(text: string): void;

// #region page
import { followRun } from '@m4trix/core/chat';

/** For the two buttons at a question. */
export async function decide(id: string, approved: boolean) {
  const start = { name: 'deploy-decided', payload: { id, approved } };
  for await (const { name, payload } of followRun('/api/deploys?project=shop', { start })) {
    if (name === 'deploy-done') show((payload as { text: string }).text);
  }
}
// #endregion page
