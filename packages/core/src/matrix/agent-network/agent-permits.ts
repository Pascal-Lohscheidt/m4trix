import type { AgentNetwork } from './agent-network.js';
import { createPlaces, type Places } from './place.js';

/** An agent as one network registered it (`network.getAgentRegistrations()`). */
type Registration = NonNullable<
  ReturnType<ReturnType<AgentNetwork['getAgentRegistrations']>['get']>
>;

/** The permits of each capped agent, by its registration: a network's own, shared by its planes. */
const permitsByRegistration = new WeakMap<Registration, Places>();

/**
 * What caps the agent's invocations (`AgentBuilder.concurrency`), made on first use; `undefined`
 * when uncapped. `expose()` starts a plane per request, so a cap per plane would cap nothing.
 */
export function permitsOf(registration: Registration): Places | undefined {
  const limit = registration.agent.getConcurrency?.() ?? Number.POSITIVE_INFINITY;
  if (!Number.isFinite(limit)) return undefined;
  let permits = permitsByRegistration.get(registration);
  if (!permits) {
    permits = createPlaces(limit);
    permitsByRegistration.set(registration, permits);
  }
  return permits;
}
