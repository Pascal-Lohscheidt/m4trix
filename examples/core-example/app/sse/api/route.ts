import { getChat } from './chat';

/** The chat so far, for a page that loads. */
export const GET = async (request: Request) => (await getChat()).load(request);

/** Takes a message or a decision, and streams what the agent does until its turn is over. */
export const POST = async (request: Request) => (await getChat()).stream(request);

/** The stop button. */
export const DELETE = async (request: Request) => (await getChat()).stop(request);
