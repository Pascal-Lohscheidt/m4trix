import { chatEndpoint, LoopAgent } from '@m4trix/core';
import { support } from '@/lib/support';

const network = LoopAgent.network(support);

export const { GET, POST, DELETE } = chatEndpoint(() => network.start());
