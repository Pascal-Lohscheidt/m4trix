// #region define
import { AgentNetworkEvent, S } from '@m4trix/core';

export const OrderShipped = AgentNetworkEvent.of(
  'order-shipped',
  S.Struct({
    orderId: S.String,
    shippedAt: S.Date,
    note: S.optional(S.String),
  }),
);
// #endregion define

// #region make
const event = OrderShipped.make({ orderId: '1042', shippedAt: new Date() });
// #endregion make

// #region json
const received = OrderShipped.fromJson({ orderId: '1042', shippedAt: '2026-10-10T08:00:00Z' });
console.log(received.payload.shippedAt.getFullYear()); // 2026: a Date
// #endregion json

// #region invalid
import { InvalidEventError } from '@m4trix/core';

try {
  OrderShipped.fromJson({ orderId: 1042 });
} catch (error) {
  if (error instanceof InvalidEventError) console.log(error.eventName, error.issues);
}
// #endregion invalid

// #region transient
export const Token = AgentNetworkEvent.of('token', S.Struct({ text: S.String }), {
  transient: true,
});
// #endregion transient

export { event };
