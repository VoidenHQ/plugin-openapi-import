/**
 * A .void file as a list of segments: fenced blocks and the text between
 * them. Only segments that are edited get rewritten; every other byte of the
 * file is written back as it was read.
 */
import YAML from "yaml";

export type Segment = {
  /** Exact source text. Rebuilt from `node` when a void block is edited. */
  raw: string;
  /** Fence language, or undefined for plain text. */
  lang?: string;
  /** Content between the fence lines. */
  inner?: string;
  /** Parsed node of a ```void block. Undefined when it can't be parsed; such a block is never touched. */
  node?: any;
};

export type VoidFile = { segments: Segment[]; crlf: boolean };

// The app writes this marker for blank lines inside block values and removes it on load.
const EMPTY_LINE = /%%EMPTY_LINE%%/g;

const clean = (value: any): any => {
  if (typeof value === "string") return value.replace(EMPTY_LINE, "");
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]));
  return value;
};

const parseNode = (inner: string) => {
  const lines = inner.split("\n");
  const end = lines.indexOf("---", 1);
  if (lines[0]?.trim() !== "---" || end === -1) return undefined;
  try {
    const node = clean(YAML.parse(lines.slice(1, end).join("\n")));
    return node && typeof node.type === "string" ? node : undefined;
  } catch {
    return undefined;
  }
};

export const parseVoidFile = (source: string): VoidFile => {
  const crlf = source.includes("\r\n");
  const lines = (crlf ? source.replace(/\r\n/g, "\n") : source).split("\n");
  const segments: Segment[] = [];
  let text: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const open = /^(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/.exec(lines[i]);
    let close = -1;
    if (open) {
      const fence = new RegExp(`^\\${open[1][0]}{${open[1].length},}\\s*$`);
      close = lines.findIndex((line, n) => n > i && fence.test(line));
    }
    if (!open || close === -1) {
      text.push(lines[i++]);
      continue;
    }
    segments.push({ raw: text.map((l) => `${l}\n`).join("") });
    text = [];
    const inner = lines.slice(i + 1, close).join("\n");
    segments.push({
      raw: lines.slice(i, close + 1).join("\n"),
      lang: open[2],
      inner,
      node: open[2] === "void" ? parseNode(inner) : undefined,
    });
    i = close + 1;
    // The newline after the fence belongs to the text that follows.
    text = i < lines.length ? [""] : [];
  }
  segments.push({ raw: text.join("\n") });
  return { segments, crlf };
};

export const printVoidFile = (file: VoidFile): string => {
  const out = file.segments.map((s) => s.raw).join("");
  return file.crlf ? out.replace(/\n/g, "\r\n") : out;
};

const print = (node: any) => "```void\n---\n" + YAML.stringify(node, { lineWidth: 0 }) + "---\n```";

/** Call after changing `segment.node`. */
export const rewrite = (segment: Segment) => {
  segment.raw = print(segment.node);
};

export const voidSegment = (node: any): Segment => ({ raw: print(node), lang: "void", node });

export const fencedSegment = (lang: string, inner: string): Segment => ({
  raw: "```" + lang + "\n" + inner + "\n```",
  lang,
  inner,
});

/** Depth-first search for a node of `type`; the app wraps inline nodes in a paragraph when it saves. */
export const findNode = (node: any, type: string): any => {
  if (!node || typeof node !== "object") return undefined;
  if (node.type === type) return node;
  if (!Array.isArray(node.content)) return undefined;
  for (const child of node.content) {
    const found = findNode(child, type);
    if (found) return found;
  }
  return undefined;
};

/** One request of a file: its segments, live (edits show up in the file). */
export type Section = { file: VoidFile; index: number };

export const sectionCount = (file: VoidFile) =>
  1 + file.segments.filter((s) => s.node?.type === "request-separator").length;

/** Segment positions [from, to) of the section. Recomputed on use, since edits insert and remove segments. */
export const sectionRange = ({ file, index }: Section): [number, number] => {
  const bounds = [-1];
  file.segments.forEach((s, i) => {
    if (s.node?.type === "request-separator") bounds.push(i);
  });
  return [bounds[index] + 1, bounds[index + 1] ?? file.segments.length];
};

export const sectionSegments = (section: Section): Segment[] => section.file.segments.slice(...sectionRange(section));

export const insertAfter = (file: VoidFile, anchor: Segment, ...added: Segment[]) => {
  const at = file.segments.indexOf(anchor);
  file.segments.splice(at + 1, 0, ...added.flatMap((s) => [{ raw: "\n\n" }, s]));
};

export const removeSegment = (file: VoidFile, segment: Segment) => {
  const at = file.segments.indexOf(segment);
  const next = file.segments[at + 1];
  if (next && next.lang === undefined) next.raw = next.raw.replace(/^\n{1,2}/, "");
  file.segments.splice(at, 1);
};
