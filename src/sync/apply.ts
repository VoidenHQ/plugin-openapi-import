import { operationKey, type EndpointNode, type GenerateResult } from "../utils/converter";
import { mergeTarget, normalizePath, planSync, type FolderRecord, type Operations, type SyncPlan } from "./plan";
import { emptyRecord, parseRecord, printRecord, RECORD_FILE, updateRecord } from "./record";

/** Everything sync needs from the app, so it can be tested without it. */
export type SyncIO = {
  listVoidFiles: (project: string) => Promise<Array<{ path: string; content: string }>>;
  read: (path: string) => Promise<string | null>;
  write: (path: string, content: string) => Promise<unknown>;
  /** Asks the user, then moves to the trash. Returns the files that are gone. */
  trash: (paths: string[]) => Promise<string[]>;
  unsavedPaths: () => Promise<Set<string>>;
  generate: (endpoints: EndpointNode[], folder: string) => Promise<GenerateResult>;
};

export type Loaded = { plan: SyncPlan; records: FolderRecord[]; warnings: string[] };

export type SyncResult = { updated: number; added: number; deleted: number; skipped: string[]; failed: string[] };

const parents = (path: string, project: string) => {
  const root = normalizePath(project).replace(/\/+$/, "");
  const out: string[] = [];
  let dir = normalizePath(path);
  while (dir.length > root.length && dir.includes("/")) {
    dir = dir.slice(0, dir.lastIndexOf("/"));
    if (dir.length >= root.length) out.push(dir);
  }
  return out;
};

export const loadPlan = async (io: SyncIO, project: string, ops: Operations): Promise<Loaded> => {
  const files = (await io.listVoidFiles(project)).filter((f) => f.content.includes("openapispecLink"));
  const folders = new Set(files.flatMap((f) => parents(f.path, project)));
  const records: FolderRecord[] = [];
  const warnings: string[] = [];
  for (const folder of folders) {
    const text = await io.read(`${folder}/${RECORD_FILE}`);
    if (!text) continue;
    const record = parseRecord(text);
    if (record) records.push({ folder, record });
    else warnings.push(`${RECORD_FILE} in ${folder.split("/").pop()} can't be read, so differences are only flagged.`);
  }
  const plan = planSync({ project, ops, files, records, unsaved: await io.unsavedPaths() });
  return { plan, records, warnings };
};

export const applyPlan = async (io: SyncIO, ops: Operations, { plan, records }: Loaded, chosen: Set<string>): Promise<SyncResult> => {
  const result: SyncResult = { updated: 0, added: 0, deleted: 0, skipped: [], failed: [] };
  const unsaved = await io.unsavedPaths();
  const items = plan.items.filter((i) => chosen.has(i.id));

  type Pending = { set: Map<string, GenerateResult["written"][number]>; remove: Set<string>; hold: Set<string> };
  const pending = new Map<string, Pending>();
  const forFolder = (folder: string) => {
    if (!pending.has(folder)) pending.set(folder, { set: new Map(), remove: new Set(), hold: new Set() });
    return pending.get(folder)!;
  };

  const process = async (target: SyncPlan["unchanged"][number], write: boolean) => {
    const changes = forFolder(target.folder);
    try {
      if (unsaved.has(normalizePath(target.path))) {
        result.skipped.push(target.path);
        changes.hold.add(target.oldKey);
        return;
      }
      // Read again: the file may have changed since the preview.
      const content = await io.read(target.path);
      const merged = content === null ? undefined : mergeTarget({ path: target.path, content }, target.section, ops, records);
      if (!merged || merged.match.oldKey !== target.oldKey) throw new Error("the request changed since the preview");
      if (write && merged.content !== content) {
        await io.write(target.path, merged.content);
        result.updated++;
      }
      if (operationKey(merged.snapshot) !== target.oldKey) changes.remove.add(target.oldKey);
      changes.set.set(target.oldKey, { snapshot: merged.snapshot, sampledAt: merged.sampledAt });
    } catch (error: any) {
      changes.hold.add(target.oldKey);
      result.failed.push(`${target.path}: ${error?.message || error}`);
    }
  };

  for (const item of items.filter((i) => i.kind === "changed")) for (const target of item.targets) await process(target, true);
  // Requests that already match but have no record yet get one, so the next sync knows where they stand.
  for (const target of plan.unchanged) if (!target.hasRecord) await process(target, false);

  const doomed = items.filter((i) => i.kind === "removed").flatMap((i) => i.targets.filter((t) => !i.blocked.some((b) => b.path === t.path)));
  const deletable = doomed.filter((t) => {
    if (!unsaved.has(normalizePath(t.path))) return true;
    result.skipped.push(t.path);
    return false;
  });
  if (deletable.length) {
    const gone = new Set(await io.trash([...new Set(deletable.map((t) => t.path))]));
    result.deleted = gone.size;
    for (const target of deletable) {
      const changes = forFolder(target.folder);
      if (gone.has(target.path)) changes.remove.add(target.oldKey);
      else changes.hold.add(target.oldKey);
    }
  }

  const added = items.filter((i) => i.kind === "new" || i.kind === "notImported").map((i) => ops.byKey.get(`${i.method} ${i.path}`)!);
  if (added.length) {
    const count = new Map<string, number>();
    for (const t of [...plan.unchanged, ...plan.items.flatMap((i) => i.targets)]) count.set(t.folder, (count.get(t.folder) ?? 0) + 1);
    const folder = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (folder) {
      const { written } = await io.generate(added, folder);
      const changes = forFolder(folder);
      for (const entry of written) changes.set.set(operationKey(entry.snapshot), entry);
      result.added = written.length;
      if (written.length < added.length) result.failed.push(`${added.length - written.length} new endpoint(s) could not be written`);
    }
  }

  // Every folder's list of known operations moves forward, also where no request changed.
  if (items.length) records.forEach((r) => r.record.specs[ops.spec] && forFolder(r.folder));
  for (const [folder, changes] of pending) {
    // An operation with a file that was skipped keeps its old record; merging again is harmless for the others.
    const set = [...changes.set].filter(([key]) => !changes.hold.has(key)).map(([, entry]) => entry);
    const remove = [...changes.remove].filter((key) => !changes.hold.has(key));
    const existing = records.find((r) => r.folder === folder)?.record;
    const record = updateRecord(existing ?? emptyRecord(), ops.spec, { known: [...ops.byKey.keys()], set, remove });
    try {
      await io.write(`${folder}/${RECORD_FILE}`, printRecord(record));
    } catch (error: any) {
      result.failed.push(`${folder}/${RECORD_FILE}: ${error?.message || error}`);
    }
  }
  return result;
};

/** After an import: remember what was written. */
export const recordImport = async (io: Pick<SyncIO, "read" | "write">, ops: Operations, { rootPath, written }: GenerateResult) => {
  if (!rootPath || !written.length) return;
  const path = `${rootPath}/${RECORD_FILE}`;
  const record = parseRecord(await io.read(path)) ?? emptyRecord();
  await io.write(path, printRecord(updateRecord(record, ops.spec, { known: [...ops.byKey.keys()], set: written })));
};
