// #region route
import { FetchEndpoint, registerSSEStream } from '@m4trix/core';
import { network, Question } from '@/lib/chat-network';

const api = network.expose(registerSSEStream({ channel: 'client', triggerEvents: [Question] }));
const endpoint = FetchEndpoint.from(api);

export const POST = endpoint.handler();
export const DELETE = endpoint.cancelHandler(); // the stop button
// #endregion route
