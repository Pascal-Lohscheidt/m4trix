import 'dotenv/config';
import { parseCliArgs } from './cli-args.js';
import { configureProcessLogging } from './logging.js';
import { startAssistant } from './network/network.js';
import { startServer } from './server/start-server.js';

configureProcessLogging();

const app = await startAssistant();
startServer(app, parseCliArgs(process.argv).port);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  // Ends the running turns and writes their traces.
  process.once(signal, () => app.stop().finally(() => process.exit()));
}
