import { type Context, Exit, Layer, type Option, Tracer } from 'effect';

const randomHexString = (length: number): string => {
  const chars = 'abcdef0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
};

/** Span that logs to console when ended */
class ConsoleSpan implements Tracer.Span {
  readonly _tag = 'Span' as const;
  readonly spanId: string;
  readonly traceId: string;
  readonly sampled = true;
  status: Tracer.SpanStatus;
  attributes: Map<string, unknown> = new Map();
  links: Tracer.SpanLink[] = [];

  readonly name: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly annotations: Context.Context<never>;
  readonly kind: Tracer.SpanKind;
  readonly depth: number;

  constructor(options: Parameters<Tracer.Tracer['span']>[0]) {
    const { name, parent, annotations, links, startTime, kind } = options;
    this.name = name;
    this.parent = parent;
    this.annotations = annotations;
    this.kind = kind;
    this.depth = getDepth(parent);
    this.traceId = parent._tag === 'Some' ? parent.value.traceId : randomHexString(32);
    this.spanId = randomHexString(16);
    this.links = [...links];
    this.status = { _tag: 'Started', startTime };
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === 'Ended') return;
    const startTime = this.status.startTime;
    const durationNs = endTime - startTime;
    const durationMs = Number(durationNs) / 1_000_000;
    const indent = '  '.repeat(this.depth);
    const attrs = Object.fromEntries(this.attributes);
    const status = Exit.isSuccess(exit) ? 'ok' : 'error';
    // eslint-disable-next-line no-console
    console.log(
      `${indent}[trace] ${this.name} ${durationMs.toFixed(2)}ms (${status})`,
      Object.keys(attrs).length > 0 ? attrs : '',
    );
    this.status = { _tag: 'Ended', startTime, endTime, exit };
  }

  attribute(key: string, value: unknown): void {
    this.attributes.set(key, value);
  }

  event(_name: string, _startTime: bigint, _attributes?: Record<string, unknown>): void {
    // no-op for console tracer
  }

  addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    this.links.push(...links);
  }
}

function getDepth(parent: Option.Option<Tracer.AnySpan>): number {
  if (parent._tag === 'None') return 0;
  const p = parent.value;
  if (p._tag === 'ExternalSpan') return 0;
  return 1 + getDepth((p as Tracer.Span).parent);
}

/**
 * A Tracer that logs spans to console when they end. No optional dependencies
 * required. Use `consoleTracerLayer` when running your program to enable.
 *
 * @example
 * ```ts
 * import { Effect } from 'effect';
 * import { AgentNetwork } from '@m4trix/core/matrix';
 *
 * const network = AgentNetwork.setup(({ ... }) => { ... }, { consoleTracing: true });
 * const program = network.run().pipe(Effect.scoped);
 * Effect.runPromise(program);
 * ```
 */
export const consoleTracer: Tracer.Tracer = Tracer.make({
  span: (options) => new ConsoleSpan(options),
});

/**
 * Layer that provides the console tracer. Pipe your program with
 * `Effect.provide(consoleTracerLayer)` before running to see spans in stdout.
 */
export const consoleTracerLayer: Layer.Layer<never> = Layer.succeed(Tracer.Tracer, consoleTracer);
