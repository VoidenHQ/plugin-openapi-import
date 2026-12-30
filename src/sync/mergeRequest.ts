/** Three-way merge of one imported request: last import (base), the user's file, the spec now (next). */
import { escapeMarkdown, type BodySnapshot, type OperationSnapshot, type SpecRow } from "../utils/converter";
import { deepEqual, mergeJsonText, parseJson, type MergeLog } from "./mergeJson";
import {
  fencedSegment,
  findNode,
  insertAfter,
  removeSegment,
  rewrite,
  sectionSegments,
  voidSegment,
  type Section,
  type Segment,
} from "./voidFile";

/** Without an import record only the operation itself is known. */
export type Base = { method: string; path: string; snapshot?: OperationSnapshot };

const uid = () => crypto.randomUUID();
const byType = (section: Section, type: string) => sectionSegments(section).find((s) => s.node?.type === type);

// ── Request line ────────────────────────────────────────────────────────────

export const requestLine = (section: Section): { method?: string; url?: string; segment?: Segment } => {
  const segment = byType(section, "request");
  const method = findNode(segment?.node, "method");
  const url = findNode(segment?.node, "url");
  const text = (n: any) => (typeof n?.content === "string" ? n.content.trim() : undefined);
  return { segment, method: (text(method) ?? method?.attrs?.method)?.toUpperCase(), url: text(url) };
};

const splitUrl = (url: string, path: string): { host: string; rest: string } | undefined => {
  const end = url.search(/[?#]/);
  const main = end === -1 ? url : url.slice(0, end);
  return main.endsWith(path) ? { host: main.slice(0, -path.length), rest: url.slice(main.length) } : undefined;
};

const mergeRequestLine = (section: Section, base: Base, next: OperationSnapshot, log: MergeLog) => {
  const { segment, method, url } = requestLine(section);
  if (!segment) return;
  let changed = false;

  if (base.method !== next.method && method !== next.method) {
    if (method === base.method) {
      const node = findNode(segment.node, "method");
      node.content = next.method;
      if (node.attrs) node.attrs.method = next.method;
      log.changes.push(`~ method: ${base.method} → ${next.method}`);
      changed = true;
    } else {
      log.notes.push(`Kept your method ${method} (spec now: ${next.method})`);
    }
  }

  const before = base.snapshot?.server;
  const parts = url === undefined ? undefined : splitUrl(url, base.path) ?? splitUrl(url, next.path);
  if (!parts) {
    if (base.path !== next.path || (before !== undefined && before !== next.server)) {
      log.notes.push(`Kept your URL (spec now: ${next.server}${next.path})`);
    }
  } else {
    let { host } = parts;
    if (before !== undefined && before !== next.server) {
      if (host === before) {
        host = next.server;
        log.changes.push(`~ server: ${before || "none"} → ${next.server || "none"}`);
      } else if (host !== next.server) {
        log.notes.push(`Kept your host ${host} (spec now: ${next.server})`);
      }
    } else if (before === undefined && host !== next.server && !host.includes("{{")) {
      log.notes.push(`Host ${host || "(none)"} differs from the spec (${next.server || "none"})`);
    }
    const merged = `${host}${next.path}${parts.rest}`;
    if (merged !== url) {
      findNode(segment.node, "url").content = merged;
      if (base.path !== next.path && splitUrl(url!, next.path) === undefined) log.changes.push(`~ path: ${base.path} → ${next.path}`);
      changed = true;
    }
  }
  if (changed) rewrite(segment);
};

// ── Tables ──────────────────────────────────────────────────────────────────

const TABLES = ["headers-table", "query-table", "path-table"];

const isBlank = (v: any) => v === undefined || v === null || v === "" || v === "—";
const sameCell = (a: any, b: any) => (isBlank(a) && isBlank(b)) || deepEqual(a, b);
/** The spec has no value of its own: nothing is set, or only a {{name}} to fill in. */
const isPlaceholder = (row: SpecRow) => isBlank(row[1]) || row[1] === `{{${row[0]}}}`;

const mergeTable = (
  section: Section,
  type: string,
  label: string,
  base: SpecRow[] | undefined,
  next: SpecRow[],
  log: MergeLog,
  insert: (segment: Segment) => void,
) => {
  const norm = (name: any) => (type === "headers-table" ? String(name).toLowerCase() : String(name));
  const index = (rows?: SpecRow[]) => new Map((rows ?? []).map((r) => [norm(r[0]), r]));
  const old = index(base);
  const target = index(next);
  const segment = byType(section, type);
  const table = findNode(segment?.node, "table");
  if (segment && !Array.isArray(table?.rows)) return;

  const rows: any[] = table ? table.rows : [];
  const mine = new Map<string, any>();
  for (const r of rows) if (!isBlank(r?.row?.[0]) && !mine.has(norm(r.row[0]))) mine.set(norm(r.row[0]), r);
  let changed = false;

  for (const [key, spec] of target) {
    const [name, value, description] = spec;
    const row = mine.get(key);
    const was = old.get(key);
    if (!row) {
      if (was) continue; // the user deleted it
      const width = Math.max(2, rows[0]?.row?.length ?? 3);
      const at = rows.findIndex((r) => isBlank(r?.row?.[0]) && isBlank(r?.row?.[1]));
      rows.splice(at === -1 ? rows.length : at, 0, { attrs: { disabled: false }, row: [name, value, description].slice(0, width) });
      log.changes.push(`+ ${label}: ${name}`);
      changed = true;
      continue;
    }
    const cells = row.row;
    if (!was) {
      if (!base && !isPlaceholder(spec) && !sameCell(cells[1], value)) {
        log.notes.push(`${label} ${name} differs from the spec (${value})`);
      }
      continue;
    }
    if (!sameCell(was[1], value) && !sameCell(cells[1], value)) {
      if (sameCell(cells[1], was[1])) {
        log.changes.push(`~ ${label}: ${name} = ${value} (was ${was[1]})`);
        cells[1] = value;
        changed = true;
      } else if (!isPlaceholder(spec)) {
        log.notes.push(`Kept your value for ${label} ${name} (spec now: ${value})`);
      }
    }
    if (cells.length > 2 && !sameCell(was[2], description) && sameCell(cells[2], was[2])) {
      cells[2] = description;
      log.changes.push(`~ ${label}: ${name} description`);
      changed = true;
    }
  }

  for (const [key, row] of mine) {
    if (target.has(key)) continue;
    const name = row.row[0];
    const was = old.get(key);
    if (!base) {
      log.notes.push(`${label} ${name} is not in the spec`);
    } else if (was) {
      if (sameCell(row.row[1], was[1]) && (row.row.length < 3 || sameCell(row.row[2], was[2]))) {
        rows.splice(rows.indexOf(row), 1);
        log.changes.push(`- ${label}: ${name}`);
        changed = true;
      } else {
        log.notes.push(`${label} ${name} was removed from the spec; kept because you changed it`);
      }
    }
  }

  if (!changed) return;
  if (!segment) insert(voidSegment({ type, attrs: { uid: uid() }, content: [{ type: "table", rows }] }));
  else if (rows.length) rewrite(segment);
  else removeSegment(section.file, segment);
};

// ── Body ────────────────────────────────────────────────────────────────────

const BODY_TYPES: Record<string, BodySnapshot["kind"]> = {
  json_body: "json",
  xml_body: "xml",
  yml_body: "yaml",
  "multipart-table": "multipart",
  "url-table": "urlencoded",
  restFile: "file",
};
const typeOfKind = (kind: BodySnapshot["kind"]) => Object.keys(BODY_TYPES).find((t) => BODY_TYPES[t] === kind)!;

const isRows = (b: BodySnapshot): b is Extract<BodySnapshot, { rows: SpecRow[] }> => "rows" in b;
const isText = (b: BodySnapshot): b is Extract<BodySnapshot, { text: string }> => "text" in b;

const bodyNode = (body: BodySnapshot) => {
  const type = typeOfKind(body.kind);
  if (isRows(body)) {
    return { type, attrs: { uid: uid() }, content: [{ type: "table", rows: body.rows.map((row) => ({ attrs: { disabled: false }, row })) }] };
  }
  if (isText(body)) return { type, attrs: { uid: uid(), importedFrom: "", contentType: body.contentType, body: body.text } };
  return { type, attrs: { uid: uid(), fieldName: "file" } };
};

const sameText = (a: string, b: string) => {
  if (a.trim() === b.trim()) return true;
  const parsed = parseJson(a);
  return parsed !== undefined && deepEqual(parsed, parseJson(b));
};

/** Is the block still exactly what the import wrote? */
const isUntouched = (node: any, body: BodySnapshot) => {
  if (BODY_TYPES[node.type] !== body.kind) return false;
  if (isText(body)) return sameText(String(node.attrs?.body ?? ""), body.text);
  if (isRows(body)) {
    const rows = findNode(node, "table")?.rows ?? [];
    return rows.length === body.rows.length && rows.every((r: any, i: number) => r.row.every((c: any, j: number) => sameCell(c, body.rows[i][j])));
  }
  return isBlank(node.attrs?.filePath) && isBlank(node.attrs?.path) && !node.content?.length;
};

const mergeBody = (section: Section, base: BodySnapshot | null | undefined, next: BodySnapshot | null, log: MergeLog, insert: (s: Segment) => void) => {
  const segment = sectionSegments(section).find((s) => s.node && s.node.type in BODY_TYPES);
  const tracked = base !== undefined;
  if (tracked && deepEqual(base, next)) return;

  if (!segment) {
    // Nothing there: new in the spec, or the user removed it.
    if (next && !base) {
      insert(voidSegment(bodyNode(next)));
      log.changes.push(`+ body (${next.kind})`);
    }
    return;
  }

  const kind = BODY_TYPES[segment.node.type];
  if (next && next.kind === kind && (!base || base.kind === kind)) {
    if (isRows(next)) {
      mergeTable(section, segment.node.type, "form field", tracked ? (base && isRows(base) ? base.rows : []) : undefined, next.rows, log, insert);
      return;
    }
    if (!isText(next)) return;
    const mine = String(segment.node.attrs?.body ?? "");
    const was = base && isText(base) ? base.text : undefined;
    const merged = kind === "json" && !(tracked && !base) ? mergeJsonText(was, mine, next.text) : undefined;
    if (merged) {
      log.notes.push(...merged.notes);
      if (merged.changes.length) {
        segment.node.attrs.body = merged.text;
        rewrite(segment);
        log.changes.push(...merged.changes);
      }
    } else if (sameText(mine, next.text)) {
      return;
    } else if (was !== undefined && sameText(mine, was)) {
      segment.node.attrs.body = next.text;
      rewrite(segment);
      log.changes.push("~ body");
    } else {
      log.notes.push(tracked ? "The spec's body changed; kept yours because it was edited" : "Body differs from the spec");
    }
    return;
  }

  if (!tracked) {
    log.notes.push(next ? `The spec's body is ${next.kind}, yours is ${kind}` : "The spec has no body for this request");
  } else if (base && isUntouched(segment.node, base)) {
    if (next) insertAfter(section.file, segment, voidSegment(bodyNode(next)));
    removeSegment(section.file, segment);
    log.changes.push(next ? `~ body: ${base.kind} → ${next.kind}` : `- body (${base.kind})`);
  } else {
    log.notes.push(next ? `The spec's body is now ${next.kind}; kept yours` : "The spec no longer has a body; kept yours because it was edited");
  }
};

// ── Response examples ───────────────────────────────────────────────────────

const LABEL = /(?:^|\n)(Response (\S+)(?: – (?:(?!\nResponse )[\s\S])*?)? – Example)\s*$/;
/** Compares headings without escapes and Markdown marks, which differ between a fresh and an app-saved file. */
const plain = (s: string) => s.replace(/[\\`*_~[\]<]/g, "").replace(/\s+/g, " ").trim();
const textOf = (node: any): string =>
  typeof node === "string" ? node : node?.text ?? (Array.isArray(node?.content) ? node.content.map(textOf).join("") : typeof node?.content === "string" ? node.content : "");

/** `label` is missing when the file has the example without its heading, as in files imported by 1.0.9 and older. */
type ResponseEntry = { code: string; text: string; codeSegment: Segment; label?: { text: string; segment: Segment } };

/** Freshly imported files hold plain markdown; once saved in the app the same content is in void blocks. */
const findExamples = (section: Section): ResponseEntry[] => {
  const segments = sectionSegments(section);
  const found: ResponseEntry[] = [];
  segments.forEach((segment, i) => {
    const isJson = segment.lang === "json" || (segment.node?.type === "codeBlock" && segment.node.attrs?.language === "json");
    const text = segment.node ? segment.node.attrs?.body : segment.inner;
    if (!isJson || typeof text !== "string") return;
    let at = i - 1;
    while (at >= 0 && segments[at].lang === undefined && !segments[at].raw.trim()) at--;
    const before = segments[at];
    const labelText = before?.lang === undefined ? before?.raw : before.node?.type === "paragraph" ? textOf(before.node) : undefined;
    const match = typeof labelText === "string" ? LABEL.exec(labelText) : null;
    found.push({ code: match?.[2] ?? "", text, codeSegment: segment, label: match ? { text: match[1], segment: before } : undefined });
  });
  return found;
};

const setResponse = ({ label, codeSegment }: ResponseEntry, spec: { label: string; text: string }) => {
  if (label?.segment.node) {
    label.segment.node.content = spec.label;
    rewrite(label.segment);
  } else if (label) {
    label.segment.raw = label.segment.raw.replace(label.text, () => escapeMarkdown(spec.label));
  }
  if (codeSegment.node) {
    codeSegment.node.attrs.body = spec.text;
    rewrite(codeSegment);
  } else {
    codeSegment.raw = fencedSegment("json", spec.text).raw;
  }
};

const removeResponse = (file: Section["file"], { label, codeSegment }: ResponseEntry) => {
  if (label?.segment.node) removeSegment(file, label.segment);
  else if (label) label.segment.raw = label.segment.raw.replace(LABEL, "\n");
  removeSegment(file, codeSegment);
};

const mergeResponses = (section: Section, base: OperationSnapshot["responses"] | undefined, next: OperationSnapshot["responses"], log: MergeLog) => {
  const examples = findExamples(section);
  const mine = examples.filter((e) => e.label);
  const unlabelled = examples.filter((e) => !e.label);
  const same = (e: ResponseEntry, r: { label: string; text: string }) =>
    (!e.label || plain(e.label.text) === plain(r.label)) && sameText(e.text, r.text);

  // Without a heading, the only proof of what an example belongs to is that it is still what the import wrote.
  const missing = (list: OperationSnapshot["responses"]) => list.filter((r) => !mine.some((e) => e.code === r.code));
  if (base) {
    for (const was of missing(base)) {
      const at = unlabelled.findIndex((e) => sameText(e.text, was.text));
      if (at !== -1) mine.push({ ...unlabelled.splice(at, 1)[0], code: was.code });
    }
  } else if (missing(next).length === unlabelled.length) {
    // No record: the importer wrote them in the spec's order. Used for comparing only.
    missing(next).forEach((r, i) => mine.push({ ...unlabelled[i], code: r.code }));
    unlabelled.length = 0;
  }

  for (const spec of next) {
    const entry = mine.find((e) => e.code === spec.code);
    const was = base?.find((r) => r.code === spec.code);
    if (!entry) {
      if (was) {
        // Deleted by the user, or edited beyond recognition.
        if (unlabelled.length && !sameText(was.text, spec.text)) log.notes.push(`The spec's ${spec.code} response example changed; yours was edited, so it was kept`);
        continue;
      }
      if (!base && unlabelled.length) {
        log.notes.push(`The ${spec.code} response example could not be compared with yours`);
        continue;
      }
      const all = findExamples(section).filter((e) => e.label || mine.some((m) => m.codeSegment === e.codeSegment));
      const segments = sectionSegments(section).filter((s) => s.lang !== undefined);
      const anchor = all[all.length - 1]?.codeSegment ?? segments[segments.length - 1];
      insertAfter(section.file, anchor, { raw: escapeMarkdown(spec.label) }, fencedSegment("json", spec.text));
      log.changes.push(`+ response example: ${spec.code}`);
    } else if (same(entry, spec) || (was && deepEqual(was, spec))) {
      continue;
    } else if (was && same(entry, was)) {
      setResponse(entry, spec);
      log.changes.push(`~ response example: ${spec.code}`);
    } else if (base) {
      log.notes.push(`Kept your ${spec.code} response example (the spec's changed)`);
    } else {
      // Compared field by field, so date samples from another day don't count as a difference.
      const diff = mergeJsonText(undefined, entry.text, spec.text);
      if (!diff || diff.notes.length || diff.changes.length) log.notes.push(`The ${spec.code} response example differs from the spec`);
    }
  }

  for (const entry of mine) {
    if (next.some((r) => r.code === entry.code)) continue;
    const was = base?.find((r) => r.code === entry.code);
    if (was && same(entry, was)) {
      removeResponse(section.file, entry);
      log.changes.push(`- response example: ${entry.code}`);
    } else if (was) {
      log.notes.push(`Response ${entry.code} was removed from the spec; kept your example`);
    }
  }
};

// ── Everything ──────────────────────────────────────────────────────────────

/** Merges into `section` in place and returns what changed and what was left alone. */
export const mergeRequest = (section: Section, base: Base, next: OperationSnapshot): MergeLog => {
  const log: MergeLog = { changes: [], notes: [] };
  const was = base.snapshot;
  const insertAfterLast = (types: string[]) => (added: Segment) => {
    const anchors = sectionSegments(section).filter((s) => s.node && types.includes(s.node.type));
    if (anchors.length) insertAfter(section.file, anchors[anchors.length - 1], added);
  };

  mergeRequestLine(section, base, next, log);
  mergeTable(section, "headers-table", "header", was?.headers, next.headers, log, insertAfterLast(["request"]));
  mergeTable(section, "query-table", "query", was?.query, next.query, log, insertAfterLast(["request", "headers-table"]));
  mergeTable(section, "path-table", "path param", was?.pathParams, next.pathParams, log, insertAfterLast(["request", ...TABLES]));
  mergeBody(section, was ? was.body : undefined, next.body, log, insertAfterLast(["request", ...TABLES]));
  mergeResponses(section, was?.responses, next.responses, log);
  return log;
};
