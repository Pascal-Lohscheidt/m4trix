/**
 * Stands in for `cloudflare:workers` in the snippets (see `paths` in tsconfig.json). Only what the
 * snippets use, as Cloudflare types it.
 */
export declare abstract class DurableObject<Env = unknown> {
  constructor(ctx: unknown, env: Env);
  protected env: Env;
}

export interface DurableObjectNamespace {
  getByName(name: string): { fetch(request: Request): Promise<Response> };
}
