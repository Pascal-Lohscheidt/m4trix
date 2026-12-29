import { Brand, Effect, Schema as S } from 'effect';
import type { ItemArgs, ItemsIn } from './item-args.js';
import { decodeGiven } from './json-codec.js';
import { sharedMap } from './shared-map.js';

/** Regex: PascalCase (e.g. MyLayerFoo) */
const PASCAL_CASE_REGEX = /^[A-Z][a-zA-Z0-9]*$/;

export const DependencyLayerInstanceTypeId: unique symbol = Symbol.for(
  'm4trix/DependencyLayerInstance',
);

/**
 * Branded type for layer/dependency names. Enforces PascalCase at runtime via refinement.
 * Used internally for parsing, validation, and uniqueness enforcement across layers.
 */
export type LayerName = string & Brand.Brand<'LayerName'>;

export const LayerName = Brand.make<LayerName>(
  (s: unknown) =>
    (typeof s === 'string' && PASCAL_CASE_REGEX.test(s)) ||
    `Expected PascalCase (e.g. MyLayerFoo), got: ${s}`,
);

/** Error type when DepType contains reserved 'config' - produces explicit type error */
type ReservedConfigError = "DepType must not contain 'config' - it is reserved by the layer";

/**
 * The `config` of a layer. Optional where only "some layer" is known (`S.Constraint`): if it were
 * required there, a layer without config would not count as a layer.
 */
type ConfigField<ConfigSchema extends S.Constraint, TConfig> = [ConfigSchema] extends [S.Top]
  ? { config: TConfig }
  : { config?: TConfig };

/** What agents and tools get for a layer: what it was made of, with its config if it has one. */
export type DependencyLayerValue<DepType, ConfigSchema extends S.Constraint> = [
  S.Schema.Type<ConfigSchema>,
] extends [never]
  ? DepType
  : Omit<DepType, 'config'> & ConfigField<ConfigSchema, S.Schema.Type<ConfigSchema>>;

/** What `make` returns. The brand is for types: at run time only a layer with config has it. */
export type DependencyLayerInstance<
  N extends string,
  DepType,
  ConfigSchema extends S.Constraint,
> = DependencyLayerValue<DepType, ConfigSchema> & {
  readonly [DependencyLayerInstanceTypeId]: {
    readonly name: N;
  };
};

/** What `make` takes. A layer declared without `config` has none. */
type DependencyLayerMakeInput<DepType, ConfigSchema extends S.Constraint> = [
  S.Schema.Type<ConfigSchema>,
] extends [never]
  ? DepType
  : Omit<DepType, 'config'> & ConfigField<ConfigSchema, unknown>;

export type DependencyLayerMakeOptions<DepType, ConfigSchema extends S.Constraint = S.Never> = {
  /**
   * Closes the layer: `(pool) => pool.end()`. `app.stop()` calls it when nothing goes on any more,
   * for the last of `layers` first. When several started apps have the same layer, the last one to
   * stop does. Leave it out for what the rest of your process still needs. An endpoint without an
   * app (`network.expose`) closes nothing.
   */
  readonly close?: (layer: DependencyLayerValue<DepType, ConfigSchema>) => unknown;
};

/**
 * Definition of a single dependency layer with a branded name and config schema (`S.Never` for a
 * layer without config).
 */
export type DependencyLayerDef<N extends string, DepType, ConfigSchema extends S.Constraint> = {
  readonly _tag: 'DependencyLayerDef';
  readonly name: LayerName;
  readonly _name: N;
  readonly config: ConfigSchema;
  readonly decodeConfig: (u: unknown) => Effect.Effect<S.Schema.Type<ConfigSchema>, S.SchemaError>;
  make(
    value: DependencyLayerMakeInput<DepType, ConfigSchema>,
    options?: DependencyLayerMakeOptions<DepType, ConfigSchema>,
  ): DependencyLayerInstance<N, DepType, ConfigSchema>;
};

type AnyLayer = DependencyLayerDef<string, unknown, S.Constraint>;

/** What `dependsOn` takes: `dependsOn(Db, Mail)` or `dependsOn([Db, Mail])`. */
export type LayerArgs = ItemArgs<AnyLayer>;

/** The layers in the arguments of `dependsOn`, as a union. */
export type LayersIn<TArgs extends LayerArgs> = ItemsIn<TArgs, AnyLayer>;

/** The layers in the arguments of `dependsOn`, in order. */
export const layersIn = <TArgs extends LayerArgs>(args: TArgs): ReadonlyArray<LayersIn<TArgs>> =>
  args.flat() as unknown as ReadonlyArray<LayersIn<TArgs>>;

/** Build layers object type from a tuple of dependency definitions */
type DependenciesToLayers<T> =
  T extends DependencyLayerDef<infer N, infer DepType, infer ConfigSchema>
    ? { [K in N]: DependencyLayerValue<DepType, ConfigSchema> }
    : never;

type DependenciesToLayerInstances<T> =
  T extends DependencyLayerDef<infer N, infer DepType, infer ConfigSchema>
    ? { [K in N]: DependencyLayerInstance<N, DepType, ConfigSchema> }
    : never;

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

/** Build layers object from union of dependency types */
export type LayersFromDeps<T extends DependencyLayerDef<string, unknown, S.Constraint>> = [
  T,
] extends [never]
  ? Record<string, never>
  : UnionToIntersection<DependenciesToLayers<T>>;

/** Build runtime layer instance object from union of dependency types */
export type LayerInstancesFromDeps<T extends DependencyLayerDef<string, unknown, S.Constraint>> = [
  T,
] extends [never]
  ? Record<string, never>
  : UnionToIntersection<DependenciesToLayerInstances<T>>;

type DependencyLayerBuilder<
  N extends string,
  ConfigSchema extends S.Constraint,
> = DependencyLayerDef<N, object, ConfigSchema> & {
  define<_DepType>(): 'config' extends keyof _DepType
    ? ReservedConfigError
    : DependencyLayerDef<N, _DepType, ConfigSchema>;
};

export const DependencyLayer = {
  /**
   * Declares something agents and tools need from outside (a client, a database): its name
   * (PascalCase) and its type with `.define<T>()`. Agents get what `make()` was given, the very
   * object: a client of an SDK, a function, or a stand-in in a test.
   *
   * ```ts
   * const Db = DependencyLayer.of({ name: 'Db' }).define<Database>();
   * const app = await network.start({ layers: { Db: Db.make(new Database(url)) } });
   * ```
   *
   * `Db.make(pool, { close: (pool) => pool.end() })` is closed by `app.stop()`.
   *
   * With `config`, a schema, the layer also has settings, checked when it is made. It is then a copy
   * of the object `make()` was given, with the decoded `config` in it.
   */
  of<const N extends string, ConfigSchema extends S.Constraint = S.Never>(def: {
    name: N;
    config?: ConfigSchema;
  }): DependencyLayerBuilder<N, ConfigSchema> {
    const name = LayerName(def.name as string);
    const config = def.config ?? (S.Never as S.Constraint as ConfigSchema);
    const decodeConfig = (u: unknown): Effect.Effect<S.Schema.Type<ConfigSchema>, S.SchemaError> =>
      Effect.suspend(() => Effect.fromResult(decodeGiven(config, u)));
    const instanceOf = (value: object & { config?: unknown }): object => {
      if (!def.config) return value;
      assertCopyable(def.name, value);
      const instance = { ...value, config: Effect.runSync(decodeConfig(value.config)) };
      Object.defineProperty(instance, DependencyLayerInstanceTypeId, {
        value: { name: def.name },
        enumerable: false,
      });
      return instance;
    };
    const dep = {
      _tag: 'DependencyLayerDef' as const,
      name,
      _name: def.name,
      config,
      decodeConfig,
      make(
        value: object & { config?: unknown },
        { close }: { close?: (layer: object) => unknown } = {},
      ) {
        const instance = instanceOf(value);
        if (close) closeWith(instance, () => close(instance));
        return instance;
      },
    };
    return Object.assign(dep, {
      define: () => dep,
    }) as unknown as DependencyLayerBuilder<N, ConfigSchema>;
  },
};

/** Throws when a copy of `value` would lose what it has from its class. */
function assertCopyable(layer: string, value: object): void {
  const own = new Set(Object.getOwnPropertyNames(value));
  let proto = Object.getPrototypeOf(value);
  // The last prototype is that of all objects.
  while (proto !== null && Object.getPrototypeOf(proto) !== null) {
    const lost = Object.getOwnPropertyNames(proto).find(
      (key) => key !== 'constructor' && !own.has(key),
    );
    if (lost !== undefined) {
      const kind = value.constructor.name;
      throw new Error(
        `DependencyLayer "${layer}": a layer with config is a copy of what make() is given, and a ` +
          `copy of a ${kind} has no "${lost}". Give it an object with what agents need, or leave ` +
          `out the config: then the layer is the ${kind} itself.`,
      );
    }
    proto = Object.getPrototypeOf(proto);
  }
}

/** Check for duplicate layer names and throw if found */
export function assertUniqueLayerNames<D extends DependencyLayerDef<string, unknown, S.Constraint>>(
  layers: ReadonlyArray<D>,
): void {
  const seen = new Set<string>();
  for (const dep of layers) {
    const key = dep.name as string;
    if (seen.has(key)) {
      throw new Error(`Duplicate layer name: ${key}`);
    }
    seen.add(key);
  }
}

/** What to do about two layers of one name. */
export const ONE_PER_NAME =
  'Define a layer once and import it wherever it is needed, or give each a name of its own.';

/**
 * The layers that `whose` names, each once. Throws when two of them have the same name but are not
 * the same: only one of them could be in `layers`, and the other half of the agents would get it.
 */
export function mergeDependencyLayers<D extends AnyLayer>(
  layers: ReadonlyArray<D>,
  whose: string,
): ReadonlyArray<D> {
  const merged = new Map<string, D>();
  for (const layer of layers) {
    const known = merged.get(layer._name) ?? layer;
    if (known !== layer) {
      throw new Error(`${whose} need two different layers named "${layer._name}". ${ONE_PER_NAME}`);
    }
    merged.set(layer._name, layer);
  }
  return [...merged.values()];
}

export function isDependencyLayerInstance(
  u: unknown,
): u is DependencyLayerInstance<string, unknown, S.Constraint> {
  return typeof u === 'object' && u !== null && DependencyLayerInstanceTypeId in u;
}

/** Ensure an agent's declared dependencies are covered by the network contract */
export function assertDependencyMatch(options: {
  agentId: string;
  agentLayers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>;
  networkLayers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>;
}): void {
  const ofNetwork = new Map(options.networkLayers.map((layer) => [layer._name, layer]));
  const missing = options.agentLayers
    .map((layer) => layer._name)
    .filter((name) => !ofNetwork.has(name));

  if (missing.length > 0) {
    throw new Error(
      `Dependency mismatch for agent ${options.agentId}: missing network layer(s): ` +
        `${missing.join(', ')}. Declare them with AgentNetwork.dependsOn(…), or in \`dependsOn\` ` +
        'of the agent that LoopAgent.network(agent) gets.',
    );
  }

  const other = options.agentLayers.find((layer) => ofNetwork.get(layer._name) !== layer);
  if (other) {
    throw new Error(
      `Dependency mismatch for agent ${options.agentId}: its layer "${other._name}" is not the ` +
        `one that the network has by that name. ${ONE_PER_NAME}`,
    );
  }
}

/** Ensure runtime injection includes all network-declared dependency layers */
export function assertLayersProvided(
  networkLayers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>,
  injected: Record<string, unknown> | undefined,
): void {
  if (networkLayers.length === 0) {
    return;
  }

  if (!injected) {
    const names = networkLayers.map((layer) => layer._name).join(', ');
    throw new Error(`The network needs its layers: pass { layers } with ${names}`);
  }

  const missing = networkLayers
    .map((layer) => layer._name)
    .filter((name) => injected[name] === undefined);

  if (missing.length > 0) {
    throw new Error(`Missing injected layer(s): ${missing.join(', ')}`);
  }

  const invalid = networkLayers
    // One without config is whatever it was made of: nothing tells it from anything else.
    .filter((layer) => layer.config !== S.Never)
    .map((layer) => layer._name)
    .filter((name) => {
      const value = injected[name];
      if (!isDependencyLayerInstance(value)) {
        return true;
      }
      return value[DependencyLayerInstanceTypeId].name !== name;
    });

  if (invalid.length > 0) {
    throw new Error(`Invalid injected layer instance(s): ${invalid.join(', ')}`);
  }

  const closed = networkLayers.find(({ _name }) => closingOf(injected[_name])?.isClosed);
  if (closed) {
    throw new Error(
      `The layer "${closed._name}" is closed: the app that had it was stopped. Make a new one for ` +
        'each app, or leave out `close` and close it yourself.',
    );
  }
}

/** What `make` was told to do in the end, and how many started apps have the layer. */
type Closing = { close: () => unknown; apps: number; isClosed: boolean };
const closings = sharedMap<object, Closing>('layer-closings/1');
const closingOf = (layer: unknown): Closing | undefined => closings.get(layer as object);

function closeWith(layer: object, close: () => unknown): void {
  const known = closingOf(layer);
  // The very object was made into a layer before, and apps may have it.
  if (known && !known.isClosed) known.close = close;
  else closings.set(layer, { close, apps: 0, isClosed: false });
}

/**
 * Notes that a started app has these layers. The function it returns gives them up: it closes those
 * that no other app has, one after the other, the last one first. `onFailure` is told of each that
 * could not be closed.
 */
export function holdLayers(
  networkLayers: ReadonlyArray<AnyLayer>,
  injected: Record<string, unknown> | undefined,
  onFailure: (layer: string, error: unknown) => void,
): () => Promise<void> {
  const names = new Set(networkLayers.map((layer) => layer._name));
  // One object can be two layers.
  const held = new Map<Closing, string>();
  for (const [name, layer] of Object.entries(injected ?? {})) {
    const closing = names.has(name) ? closingOf(layer) : undefined;
    if (closing) held.set(closing, name);
  }
  for (const closing of held.keys()) closing.apps += 1;
  return async () => {
    for (const closing of held.keys()) closing.apps -= 1;
    const unused = [...held].reverse().filter(([{ apps }]) => apps === 0);
    // At once for all: no app may start with one that waits for its turn.
    for (const [closing] of unused) closing.isClosed = true;
    for (const [{ close }, name] of unused) {
      try {
        await close();
      } catch (error) {
        onFailure(name, error);
      }
    }
  };
}
