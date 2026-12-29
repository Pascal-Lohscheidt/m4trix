import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { createDoor, soon, useFakeProcesses } from './processes.spec-helper.js';
import { deployment, SECOND } from './recovery.spec-helper.js';

const Ask = AgentNetworkEvent.of('ask', S.Struct({ of: S.String }));
const Tell = AgentNetworkEvent.of('tell', S.Struct({}));
const Told = AgentNetworkEvent.of('told', S.Struct({}));

useFakeProcesses();

/**
 * Two runs that each begin one in the conversation of the other wait for each other. A process finds
 * that among its own runs (see `when-busy.child-runs`). Nobody sees the runs of two processes at once.
 */
describe('runs of two servers that wait for each other', () => {
  it('go on when the first of them has used up its maxDuration', async () => {
    const bothWork = createDoor();
    let atWork = 0;
    const leader = Agent.of('leader')
      .listensTo([Ask])
      .emits([Tell])
      .logic(async ({ triggerEvent, run }) => {
        if (++atWork === 2) bothWork.open();
        await bothWork.opened;
        await run(Tell.make({}), { contextId: triggerEvent.payload.of, until: Told });
      });
    const helper = Agent.of('helper')
      .listensTo([Tell])
      .emits([Told])
      .logic(({ emit }) => emit(Told.make({})));
    const servers = deployment();
    const [one, two] = [
      await servers.start([leader, helper]),
      await servers.start([leader, helper]),
    ];
    const short = await one.app.start(Ask.make({ of: 'b' }), {
      ...{ contextId: 'a', maxDuration: '1 minute' },
    });
    const long = await two.app.start(Ask.make({ of: 'a' }), { contextId: 'b' });
    const startedAt = Date.now();

    expect(await soon(short.outcome())).toMatchObject({
      payload: { error: { kind: 'max-duration' } },
    });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(59 * SECOND);
    // That one has its turn then.
    expect(await soon(long.outcome())).toMatchObject({ status: 'completed' });
    expect(Date.now() - startedAt).toBeLessThan(70 * SECOND);
    expect(await servers.log('a')).toEqual([
      ...['ask', 'child.started', 'child.ended', 'run.failed', 'tell', 'told', 'run.completed'],
    ]);
  });
});
