// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { freshKey, makeEvent } from './contract-fixtures.js';
import { createInMemoryNetworkStore } from './inmemory-network-store.js';
import { connectStore, serveStore } from './remote-store.spec-helper.js';
import { RunFencedError } from './run-ledger.js';
import { runStoreContract } from './store-contract.js';

/** What specs with several processes stand on: the store they share behaves like any other. */
describe('a store shared with other processes', () => {
  const closing: Array<() => unknown> = [];
  afterEach(async () => {
    for (const close of closing.splice(0)) await close();
  });

  const share = async () => {
    const store = createInMemoryNetworkStore({ durable: true });
    if (!store.runs) throw new Error('the in-memory store has a ledger');
    const served = await serveStore({ ...store, runs: store.runs });
    const remote = connectStore(served.port);
    closing.push(remote.disconnect, served.close);
    return { store, remote, ...served };
  };

  runStoreContract({ describe, it, expect }, async () => (await share()).remote);

  it('is one store for all who are connected', async () => {
    const { store, remote, port } = await share();
    const other = connectStore(port);
    closing.unshift(other.disconnect);
    const key = freshKey();
    const event = makeEvent(key, 'run-1', 'message', { text: 'zwei\nZeilen' });

    await remote.append(key, event);

    expect(await other.readRun(key, 'run-1')).toEqual([event]);
    expect(await store.readRun(key, 'run-1')).toEqual([event]);
  });

  it('says that a write was fenced, and passes other errors on', async () => {
    const { remote } = await share();
    const key = freshKey();
    const event = makeEvent(key, 'run-1', 'message');

    const fenced = remote.append(key, event, { runId: 'run-1', epoch: 1 });
    await expect(fenced).rejects.toBeInstanceOf(RunFencedError);
    await expect(fenced).rejects.toMatchObject({ runId: 'run-1' });
    await expect(remote.readContext(key, { after: 'a', before: 'b' })).rejects.toThrow(/before/);
  });

  it('leaves no call waiting when the connection is gone', async () => {
    const { remote, close } = await share();
    const reading = remote.readRun(freshKey(), 'run-1');
    const lost = expect(reading).rejects.toThrow('The store is gone');
    remote.disconnect();

    await lost;
    await expect(remote.readRun(freshKey(), 'run-1')).rejects.toThrow('The store is gone');
    await close();
    closing.length = 0;
  });
});
