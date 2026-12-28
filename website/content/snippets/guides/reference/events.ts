import { AgentNetworkEvent, S } from '@m4trix/core';

// #region define
export const OrderPlaced = AgentNetworkEvent.of(
  'order-placed',
  S.Struct({
    id: S.String,
    total: S.Finite.check(S.isGreaterThan(0)),
    at: S.Date,
    note: S.optional(S.String),
  }),
);
// #endregion define

declare const body: unknown;
declare const line: string;

// #region make
const placed = OrderPlaced.make({ id: 'A-1042', total: 99, at: new Date() });
// { name: 'order-placed', payload: { id: 'A-1042', total: 99, at: Date } }
// #endregion make

// #region from-json
import { InvalidEventError } from '@m4trix/core';

try {
  const event = OrderPlaced.fromJson(body); // { id: 'A-1042', total: 99, at: '2026-05-01T…' }
  console.log(event.payload.at.getFullYear()); // `at` is a Date
} catch (error) {
  if (!(error instanceof InvalidEventError)) throw error;
  console.log(error.issues); // [{ path: 'total', message: 'Expected …' }]
}
// #endregion from-json

// #region bound
const whole = OrderPlaced.makeBound({ contextId: 'chat-1' }, placed.payload);
whole.meta.runId; // a new one, because you gave none
// #endregion bound

// #region decode
const received = OrderPlaced.decode(JSON.parse(line)); // name, meta and payload
if (OrderPlaced.is(received)) console.log(received.payload.total);
// #endregion decode

// #region transient
export const TokenDelta = AgentNetworkEvent.of('token-delta', S.Struct({ text: S.String }), {
  transient: true,
});
// #endregion transient
