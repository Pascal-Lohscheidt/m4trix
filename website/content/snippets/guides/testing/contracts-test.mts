/** Your adapters. */
declare function createRedisStore(): AgentNetworkStore;
declare function createRedisTransport(): EventTransport;

// #region contracts
import type { AgentNetworkStore, EventTransport } from '@m4trix/core';
import { runStoreContract, runTransportContract } from '@m4trix/core/testing';
import { describe, expect, it } from 'vitest';

runStoreContract({ describe, it, expect }, () => createRedisStore());
runTransportContract({ describe, it, expect }, () => createRedisTransport());
// #endregion contracts
