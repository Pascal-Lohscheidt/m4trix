import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

export type CliArgs = ReturnType<typeof parseCliArgs>;

/**
 * The CLI's options in `argv` (`process.argv.slice(2)`), with defaults from `env`. A leading `--`
 * is dropped: `pnpm start -- -p …` passes it on (npm does not), and it is not an argument of the
 * CLI. Throws for an unknown option, a positional argument, and a value that makes no sense.
 */
export function parseCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv) {
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : [...argv],
    options: {
      print: { type: 'string', short: 'p' },
      cwd: { type: 'string', default: '.' },
      model: { type: 'string', default: env.M4TRIX_CODE_MODEL || 'gpt-5.4' },
      yes: { type: 'boolean', short: 'y', default: false },
      'max-steps': { type: 'string', default: '60' },
      'context-budget': { type: 'string', default: '100000' },
      session: { type: 'string' },
      trace: { type: 'boolean', default: false },
    },
  });
  const count = (name: 'max-steps' | 'context-budget', unit: string): number => {
    const value = Number(values[name]);
    if (Number.isInteger(value) && value > 0) return value;
    throw new Error(`--${name} must be a whole number of ${unit} from 1, got "${values[name]}".`);
  };
  // `pnpm --filter … start` runs in the directory of the package, and says here where you are.
  const here = env.INIT_CWD ?? '.';
  return {
    print: values.print,
    root: resolve(here, values.cwd),
    model: values.model,
    yes: values.yes,
    maxSteps: count('max-steps', 'steps'),
    contextBudget: count('context-budget', 'tokens'),
    session: values.session === undefined ? undefined : resolve(here, values.session),
    trace: values.trace,
  };
}
