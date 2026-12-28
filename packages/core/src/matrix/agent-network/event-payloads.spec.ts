import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { createEventPayloads } from './event-payloads.js';

const Order = AgentNetworkEvent.of(
  'order',
  S.Struct({ items: S.Array(S.Struct({ price: S.Number })) }),
);
const Greeting = AgentNetworkEvent.of('greeting', S.String);

const payloads = createEventPayloads(
  AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    registerAgent(
      Agent.of('clerk')
        .listensTo([Order, Greeting])
        .logic(async () => {}),
    ).subscribe(mainChannel);
  }),
  () => false,
);
const stored = (name: string, payload: unknown): Envelope => ({
  name,
  meta: { runId: 'r', contextId: 'c' },
  payload,
});

describe('where a stored event is not what its schema says', () => {
  it.each([
    ['names the field, and not what is there', stored('order', { items: [{ price: 'secret' }] })],
    ['names a field that is missing', stored('order', { items: [{}] })],
  ])('%s', (_, event) => {
    expect(payloads.whereUnreadable(event)).toBe(' (at items[0].price)');
  });

  it.each([
    ['the whole payload is something else', stored('greeting', 1)],
    ['it fits', stored('order', { items: [{ price: 1 }] })],
    ['the network does not know the event', stored('parcel', 1)],
  ])('is empty when %s', (_, event) => {
    expect(payloads.whereUnreadable(event)).toBe('');
  });
});
