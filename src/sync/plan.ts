/** Compares a spec with the requests imported from it. Pure: reads nothing and writes nothing. */
import { buildOperationSnapshot, firstServer, operationKey, type EndpointNode, type OpenAPIDocument, type OperationSnapshot } from "../utils/converter";
import { mergeRequest, requestLine, type Base } from "./mergeRequest";
import type { RecordedOperation, SyncRecord } from "./record";
import { findNode, parseVoidFile, printVoidFile, rewrite, sectionCount, sectionSegments, type Section } from "./voidFile";

export type SourceFile = { path: string; content: string };
/** `folder` is the absolute import folder the record was read from. */
export type FolderRecord = { folder: string; record: SyncRecord };

/** One imported request. `folder` is where its record is (or will be) kept. */
export type Target = { path: string; section: number; folder: string; oldKey: string; hasRecord: boolean };

export type SyncItem = {
  id: string;
  kind: "changed" | "removed" | "new" | "notImported";
  method: string;
  path: string;
  summary?: string;
  targets: Target[];
  changes: string[];
  notes: string[];
  /** Files that can't be updated or deleted now, with the reason. */
  blocked: Array<{ path: string; reason: string }>;
};

export type SyncPlan = {
  items: SyncItem[];
  unchanged: Target[];
  /** Linked requests that fit no operation: removed from the spec, or the user changed the URL. */
  unmatched: string[];
  linkedFiles: number;
};

export const normalizePath = (path: string) => path.replace(/\\/g, "/");

/** Path relative to the project where possible; the form the importer stores in the spec link. */
export const relativeTo = (project: string, path: string) => {
  const p = normalizePath(path);
  const root = normalizePath(project).replace(/\/+$/, "");
  return (root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p).replace(/^\.\//, "");
};

/** `/pets/{id}` also fits `/pets/42` and `/pets/{{id}}`. */
const pathPattern = (path: string) =>
  path
    .split(/(\{[^{}]+\})/)
    .map((part, i) => (i % 2 ? "[^/?#]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");

const urlFits = (url: string, path: string) => new RegExp(`${pathPattern(path)}$`).test(url.split(/[?#]/)[0]);

/** What comes before the path must look like a server, or `/owners/{id}/pets` would pass for `/pets`. */
const serverFits = (url: string, path: string, server: string) => {
  const main = url.split(/[?#]/)[0];
  const match = new RegExp(`^(.*?)${pathPattern(path)}$`).exec(main);
  if (!match) return false;
  const pathOf = (s: string) => s.replace(/^(?:[a-z][a-z\d+.-]*:\/\/[^/]*|\{\{[^{}]+\}\})/i, "");
  return pathOf(match[1]) === pathOf(server) || /^(?:\/(?:api|v\d+[\w.]*))*$/i.test(pathOf(match[1]));
};

const linkedSections = (file: SourceFile, isSpec: (path: string) => boolean): Section[] => {
  const parsed = parseVoidFile(file.content);
  const out: Section[] = [];
  for (let index = 0; index < sectionCount(parsed); index++) {
    const section = { file: parsed, index };
    const link = findLink(section)?.node;
    if (link?.attrs?.filePath && isSpec(String(link.attrs.filePath)) && requestLine(section).segment) out.push(section);
  }
  return out;
};

const findLink = (section: Section) => {
  for (const segment of sectionSegments(section)) {
    const node = findNode(segment.node, "openapispecLink");
    if (node) return { segment, node };
  }
  return undefined;
};

const importFolder = (path: string) => {
  const p = normalizePath(path);
  const at = p.lastIndexOf("/requests/");
  return at > 0 ? p.slice(0, at) : p.slice(0, p.lastIndexOf("/"));
};

export type Operations = {
  spec: string;
  server: string;
  byKey: Map<string, EndpointNode>;
  byId: Map<string, EndpointNode>;
  build: (ep: EndpointNode, now?: string) => OperationSnapshot;
};

export const indexOperations = (doc: OpenAPIDocument, endpoints: EndpointNode[], spec: string): Operations => {
  const byId = new Map<string, EndpointNode>();
  const repeated = new Set<string>();
  for (const ep of endpoints) {
    if (!ep.operationId) continue;
    if (byId.has(ep.operationId)) repeated.add(ep.operationId);
    byId.set(ep.operationId, ep);
  }
  repeated.forEach((id) => byId.delete(id));
  return {
    spec,
    server: firstServer(doc),
    byId,
    byKey: new Map(endpoints.map((ep) => [operationKey(ep), ep])),
    build: (ep, now) => buildOperationSnapshot(ep, doc, now),
  };
};

type Match = { oldKey: string; endpoint?: EndpointNode; folder: string; recorded?: RecordedOperation };

const matchSection = (section: Section, path: string, ops: Operations, records: FolderRecord[]): Match | undefined => {
  const { method, url } = requestLine(section);
  const attrs = findLink(section)!.node.attrs;
  const file = normalizePath(path);
  // The closest folder's record first, then the others, for files moved out of their import folder.
  const ordered = [...records].sort((a, b) => Number(file.startsWith(`${b.folder}/`)) - Number(file.startsWith(`${a.folder}/`)) || b.folder.length - a.folder.length);
  const recordedIn = (key: string) => {
    const hit = ordered.find((r) => r.record.specs[ops.spec]?.operations[key]);
    return hit && { folder: hit.folder, recorded: hit.record.specs[ops.spec].operations[key] };
  };
  const closest = ordered[0] && file.startsWith(`${ordered[0].folder}/`) ? ordered[0].folder : importFolder(file);

  let oldKey: string | undefined;
  if (typeof attrs.operation === "string" && attrs.operation.includes(" ")) {
    const oldPath = attrs.operation.slice(attrs.operation.indexOf(" ") + 1);
    const moved = (attrs.operationId && ops.byId.get(attrs.operationId)?.path) || oldPath;
    // A copied file whose URL now points elsewhere no longer belongs to this operation.
    if (url === undefined || urlFits(url, oldPath) || urlFits(url, moved)) oldKey = attrs.operation;
  }
  if (!oldKey && method && url !== undefined) {
    const candidates = [
      ...ordered.flatMap((r) => Object.values(r.record.specs[ops.spec]?.operations ?? {})),
      ...[...ops.byKey.values()].map((ep) => ({ method: ep.method, path: ep.path, server: ops.server })),
    ].filter((c) => c.method.toUpperCase() === method && serverFits(url, c.path, c.server));
    // Literal text beats a placeholder: /pets/mine before /pets/{id}.
    const exact = candidates.find((c) => url.split(/[?#]/)[0].endsWith(c.path));
    const best = exact ?? candidates.sort((a, b) => a.path.split("{").length - b.path.split("{").length)[0];
    if (best) oldKey = operationKey(best);
  }
  if (!oldKey) return undefined;

  const hit = recordedIn(oldKey);
  const id = attrs.operation === oldKey && attrs.operationId ? attrs.operationId : hit?.recorded.operationId;
  return { oldKey, endpoint: (id && ops.byId.get(id)) || ops.byKey.get(oldKey), folder: hit?.folder ?? closest, recorded: hit?.recorded };
};

export type MergeResult = { match: Match; content: string; changes: string[]; notes: string[]; snapshot: OperationSnapshot; sampledAt: string };

/** Merge one linked request and return the file's new text. */
export const mergeTarget = (file: SourceFile, index: number, ops: Operations, records: FolderRecord[]): MergeResult | undefined => {
  const section: Section = { file: parseVoidFile(file.content), index };
  if (index >= sectionCount(section.file) || !findLink(section)) return undefined;
  const match = matchSection(section, file.path, ops, records);
  if (!match?.endpoint) return undefined;

  const sampledAt = match.recorded?.sampledAt ?? new Date().toISOString();
  const snapshot = ops.build(match.endpoint, sampledAt);
  const space = match.oldKey.indexOf(" ");
  const base: Base = { method: match.oldKey.slice(0, space), path: match.oldKey.slice(space + 1), snapshot: match.recorded };
  const { changes, notes } = mergeRequest(section, base, snapshot);

  const link = findLink(section)!;
  const operation = operationKey(snapshot);
  const operationId = snapshot.operationId ?? null;
  if (link.node.attrs.operation !== operation || (link.node.attrs.operationId ?? null) !== operationId) {
    Object.assign(link.node.attrs, { operation, operationId });
    rewrite(link.segment);
  }
  return { match, content: printVoidFile(section.file), changes, notes, snapshot, sampledAt };
};

export const planSync = (input: {
  project: string;
  ops: Operations;
  files: SourceFile[];
  records: FolderRecord[];
  unsaved: Set<string>;
}): SyncPlan => {
  const { ops, records, project } = input;
  const items = new Map<string, SyncItem>();
  const plan: SyncPlan = { items: [], unchanged: [], unmatched: [], linkedFiles: 0 };
  const matched = new Set<string>();
  const isSpec = (path: string) => relativeTo(project, path) === relativeTo(project, ops.spec);
  const push = (list: string[], more: string[]) => more.forEach((m) => list.includes(m) || list.push(m));
  const itemFor = (id: string, make: () => Pick<SyncItem, "kind" | "method" | "path" | "summary">) => {
    if (!items.has(id)) items.set(id, { id, ...make(), targets: [], changes: [], notes: [], blocked: [] });
    return items.get(id)!;
  };

  for (const file of input.files) {
    if (!file.content.includes("openapispecLink")) continue;
    const sections = linkedSections(file, isSpec);
    if (sections.length) plan.linkedFiles++;
    const unsaved = input.unsaved.has(normalizePath(file.path));

    for (const section of sections) {
      const match = matchSection(section, file.path, ops, records);
      if (!match) {
        plan.unmatched.push(file.path);
        continue;
      }
      const target: Target = { path: file.path, section: section.index, folder: match.folder, oldKey: match.oldKey, hasRecord: !!match.recorded };

      if (!match.endpoint) {
        const at = match.oldKey.indexOf(" ");
        const item = itemFor(`removed ${match.oldKey}`, () => ({ kind: "removed", method: match.oldKey.slice(0, at), path: match.oldKey.slice(at + 1) }));
        item.targets.push(target);
        const others = section.file.segments.filter((s) => s.node?.type === "request").length > 1;
        if (unsaved) item.blocked.push({ path: file.path, reason: "has unsaved edits" });
        else if (others) item.blocked.push({ path: file.path, reason: "also holds other requests; remove this one by hand" });
        continue;
      }

      const key = operationKey(match.endpoint);
      matched.add(key);
      const merged = mergeTarget(file, section.index, ops, records)!;
      if (!merged.changes.length && !merged.notes.length && match.oldKey === key) {
        plan.unchanged.push(target);
        continue;
      }
      const ep = match.endpoint;
      const item = itemFor(`changed ${key}`, () => ({ kind: "changed", method: ep.method.toUpperCase(), path: ep.path, summary: ep.summary }));
      item.targets.push(target);
      push(item.changes, merged.changes);
      push(item.notes, merged.notes);
      if (unsaved) item.blocked.push({ path: file.path, reason: "has unsaved edits" });
    }
  }

  const known = new Set(records.flatMap((r) => r.record.specs[ops.spec]?.known ?? []));
  for (const [key, ep] of ops.byKey) {
    if (matched.has(key)) continue;
    // Without a record there is no telling what is new, so nothing is claimed to be.
    const isNew = known.size > 0 && !known.has(key);
    itemFor(`add ${key}`, () => ({ kind: isNew ? "new" : "notImported", method: ep.method.toUpperCase(), path: ep.path, summary: ep.summary }));
  }

  plan.items = [...items.values()];
  return plan;
};
