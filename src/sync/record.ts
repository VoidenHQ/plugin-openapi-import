/** What the last import or sync wrote for each operation. One file per import folder, meant to be committed. */
import { operationKey, type OperationSnapshot } from "../utils/converter";

export const RECORD_FILE = ".openapi-sync.json";

/** `sampledAt` is the time used for generated date samples, so rebuilding them later gives the same values. */
export type RecordedOperation = OperationSnapshot & { sampledAt: string };

export type SpecRecord = {
  /** Every operation the spec had, imported or not: anything else is new. */
  known: string[];
  operations: Record<string, RecordedOperation>;
};

export type SyncRecord = { version: 1; specs: Record<string, SpecRecord> };

export const emptyRecord = (): SyncRecord => ({ version: 1, specs: {} });

/** Undefined when missing or unreadable (e.g. Git conflict markers). */
export const parseRecord = (text: string | null | undefined): SyncRecord | undefined => {
  if (!text) return undefined;
  try {
    const value = JSON.parse(text);
    return value?.version === 1 && value.specs && typeof value.specs === "object" ? value : undefined;
  } catch {
    return undefined;
  }
};

/** Sorted, so that two people syncing the same spec produce the same file. */
export const printRecord = (record: SyncRecord): string => {
  const sorted = <T,>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
  const specs = Object.entries(record.specs).map(([spec, r]) => [spec, { known: [...r.known].sort(), operations: sorted(r.operations) }]);
  return JSON.stringify({ version: 1, specs: sorted(Object.fromEntries(specs)) }, null, 2) + "\n";
};

export const updateRecord = (
  record: SyncRecord,
  spec: string,
  update: { known: string[]; set?: Array<{ snapshot: OperationSnapshot; sampledAt: string }>; remove?: string[] },
): SyncRecord => {
  const operations = { ...(record.specs[spec]?.operations ?? {}) };
  for (const key of update.remove ?? []) delete operations[key];
  for (const { snapshot, sampledAt } of update.set ?? []) operations[operationKey(snapshot)] = { ...snapshot, sampledAt };
  return { version: 1, specs: { ...record.specs, [spec]: { known: update.known, operations } } };
};
