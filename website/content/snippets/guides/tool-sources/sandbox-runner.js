// #region runner
import process from 'node:process';
import { createInterface } from 'node:readline';

const write = console.log;
console.log = () => {}; // standard output is the line to the host
const send = (message) => write(JSON.stringify(message));

const calls = [];
const call = (tool, input) =>
  new Promise((resolve, reject) => {
    send({ id: calls.length, tool, input });
    calls.push({ resolve, reject });
  });
const tools = new Proxy({}, { get: (_, tool) => (input) => call(tool, input) });

const run = async (code) => {
  try {
    const AsyncFunction = (async () => {}).constructor;
    send({ result: await new AsyncFunction('tools', code)(tools) });
  } catch (error) {
    send({ error: String(error?.message ?? error) });
  }
};

createInterface({ input: process.stdin }).on('line', (line) => {
  const { code, id, output, error } = JSON.parse(line);
  if (code !== undefined) run(code);
  else if (error === undefined) calls[id].resolve(output);
  else calls[id].reject(new Error(error));
});
// #endregion runner
