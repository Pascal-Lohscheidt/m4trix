/** Prefix reserved for events the runtime publishes itself. User events cannot use it. */
export const RESERVED_EVENT_PREFIX = 'm4trix:';

export const isReservedEventName = (name: string): boolean =>
  name.startsWith(RESERVED_EVENT_PREFIX);
