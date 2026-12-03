import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CURRENT_SHIPPER_STATE_VERSION, runUpcastChain, type SchemaUpcaster } from '../schema.js';
import { writeFileAtomic } from '../storage-adapter/atomic-write.js';
import type { ShipperState } from './types.js';

const STATE_DIR = '.shipper';
const STATE_FILE = 'state.json';

const SHIPPER_STATE_UPCASTERS: Readonly<Record<number, SchemaUpcaster>> = {
  // 1: (v1) => ({ ...v1, schemaVersion: 2, ... }),
};

export function shipperStatePath(root: string): string {
  return join(root, STATE_DIR, STATE_FILE);
}

export function emptyShipperState(): ShipperState {
  return { structure: {} };
}

/**
 * Loads shipping progress. Corrupt JSON is treated as empty (re-shipping structure is idempotent
 * and never touches annotations), whereas a state file written with a newer `schemaVersion`
 * throws `UnsupportedSchemaVersionError` so an older sidecar stops instead of overwriting it.
 */
export async function loadShipperState(root: string): Promise<ShipperState> {
  let raw: string;
  try {
    raw = await readFile(shipperStatePath(root), 'utf-8');
  } catch (error) {
    if (isEnoent(error)) return emptyShipperState();
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return emptyShipperState();
  }

  const upcasted = runUpcastChain<Partial<ShipperState>>(parsed, {
    kind: 'shipper-state',
    currentVersion: CURRENT_SHIPPER_STATE_VERSION,
    upcasters: SHIPPER_STATE_UPCASTERS,
    defaultVersion: 1,
    recordId: shipperStatePath(root),
  });
  if (!upcasted.ok) throw upcasted.error;

  return { structure: isRecord(upcasted.value.structure) ? upcasted.value.structure : {} };
}

export async function saveShipperState(root: string, state: ShipperState): Promise<void> {
  await mkdir(join(root, STATE_DIR), { recursive: true });
  const payload = {
    schemaVersion: CURRENT_SHIPPER_STATE_VERSION,
    structure: state.structure,
  };
  await writeFileAtomic(shipperStatePath(root), `${JSON.stringify(payload, null, 2)}\n`);
}

function isRecord(value: unknown): value is Record<string, number> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
