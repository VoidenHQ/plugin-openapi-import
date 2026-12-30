import type { PluginContext } from "@voiden/sdk/ui";
import * as jsyaml from "js-yaml";

declare global {
  interface Window {
    jsyaml?: { load: (str: string) => any };
    __voidenHelpers__?: { [pluginName: string]: any };
  }
}

export type OpenAPIDocument = {
  openapi: string; // "3.0.x" or "3.1.x"
  info?: { title?: string; version?: string;[k: string]: any }; // optional but handy
  servers?: { url: string }[];
  paths: Record<string, any>;
  components?: any;
};

export type TagNode = { id: string; description:string; type: "tag"; label: string; children: PathNode[] };
export type PathNode = { id: string; type: "path"; label: string; children: EndpointNode[] };
export type EndpointNode = {
  id: string;
  type: "endpoint";
  tag?: string;
  path: string;
  method: string;
  operationId?: string;
  summary?: string;
  description?: string;
  requestBody?: any;
  parameters?: any[];
  responses?: Record<string, any>;
  raw?: any; // keep original op for debugging if needed
};

const looksLikeYaml = (s: string) => {
  const t = s.trimStart();
  if (t.startsWith("{") || t.startsWith("[")) return false;
  return /^openapi\s*:/.test(t) || /:\s*\S/.test(t);
};

export const parseOpenAPI = (raw: string): OpenAPIDocument => {
  let doc: any;
  try {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      doc = JSON.parse(raw);
    } else {
      doc = jsyaml.load(raw);
    }
  } catch (e: any) {
    throw new Error(`Failed to parse: ${e?.message || e}`);
  }
  if (!doc?.openapi || !String(doc.openapi).startsWith("3.")) throw new Error("OpenAPI 3.x required");
  if (!doc.paths) throw new Error('Missing "paths"');
  return doc;
};

// ──────────────────────────────────────────────────────────────────────────────
// $ref resolver (supports #/components/... and merges simple allOf)
// ──────────────────────────────────────────────────────────────────────────────

type DerefFn = <T = any>(value: T) => T;

/** Tiny JSON pointer reader for "#/a/b/c" */
const getByPointer = (root: any, pointer: string) => {
  if (!pointer.startsWith("#/")) return undefined;
  const parts = pointer
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: any = root;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur;
};

/** Deep merge tailored for JSON Schemas & OpenAPI bits (very small subset) */
const mergeObjects = (a: any, b: any): any => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  // Explicit null checks (typeof null === 'object' in JS!)
  if (a === null) return b;
  if (b === null) return a;
  if (Array.isArray(a) && Array.isArray(b)) {
    // For things like "required": unique union
    const set = new Set([...(a as any[]), ...(b as any[])]);
    return Array.from(set);
  }
  if (Array.isArray(a) || Array.isArray(b) || typeof a !== "object" || typeof b !== "object") {
    // Primitive or array/object mismatch: prefer "b" (override)
    return b;
  }
  const out: any = { ...a };
  for (const k of Object.keys(b)) {
    if (k === "allOf") continue; // handled elsewhere
    out[k] = mergeObjects(a[k], b[k]);
  }
  return out;
};

/** Create a ref resolver for a given document */
const createOpenApiRefResolver = (doc: OpenAPIDocument) => {
  const cache = new Map<any, any>(); // memo for objects
  const refCache = new Map<string, any>(); // memo for refs by pointer
  const resolvingStack = new Set<string>(); // detect simple cycles

  const deepDeref: DerefFn = (value: any): any => {
    if (value == null) return value;

    // Primitive
    if (typeof value !== "object") return value;

    // Already memoized
    if (cache.has(value)) return cache.get(value);

    // Array
    if (Array.isArray(value)) {
      const out = value.map(deepDeref);
      cache.set(value, out);
      return out;
    }

    // Object: handle $ref
    if (typeof value.$ref === "string") {
      const ref = value.$ref as string;
      if (refCache.has(ref)) {
        // Merge local overrides on top of resolved ref
        const base = refCache.get(ref);
        const merged = mergeObjects(base, { ...value, $ref: undefined });
        cache.set(value, merged);
        return merged;
      }

      if (resolvingStack.has(ref)) {
        // circular; fall back to the ref itself to avoid infinite loop
        return { ...value, __circularRef__: true };
      }

      resolvingStack.add(ref);
      const target = getByPointer(doc as any, ref);
      const resolvedTarget = deepDeref(target);
      refCache.set(ref, resolvedTarget);

      const merged = mergeObjects(resolvedTarget, { ...value, $ref: undefined });
      cache.set(value, merged);
      resolvingStack.delete(ref);
      return merged;
    }

    // Object: handle allOf (very basic merge)
    if (Array.isArray(value.allOf)) {
      const parts = value.allOf.map(deepDeref);
      const mergedAll = (parts as any[]).reduce<any>((acc, cur) => mergeObjects(acc, cur), {} as any);
      const rest = { ...value };
      delete rest.allOf;
      const merged = mergeObjects(mergedAll, deepDeref(rest));
      cache.set(value, merged);
      return merged;
    }

    // Recurse props
    const out: any = {};
    cache.set(value, out); // set early to break self-refs during recursion
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepDeref(v);
    }
    return out;
  };

  return deepDeref;
};

// ──────────────────────────────────────────────────────────────────────────────

export const openApiToNodes = (doc: OpenAPIDocument): TagNode[] => {
  const deref = createOpenApiRefResolver(doc);

  const tagIndex = new Map<string, TagNode>();
  const ensureTag = (name: string) => {
    if (!tagIndex.has(name)) tagIndex.set(name, { id: `tag:${name}`, description: "", type: "tag", label: name, children: [] });
    return tagIndex.get(name)!;
  };

  // Add guard for null/undefined paths (typeof null === 'object' in JS!)
  if (!doc.paths || doc.paths === null || typeof doc.paths !== 'object' || Array.isArray(doc.paths)) {
    return [];
  }

  Object.entries<any>(doc.paths).forEach(([path, item]) => {
    // Skip null/undefined path items (typeof null === 'object')
    if (!item || item === null || typeof item !== 'object' || Array.isArray(item)) return;
    
    // Parameters declared on the path apply to each of its operations.
    const sharedParameters: any[] = Array.isArray(item.parameters) ? item.parameters.map((p: any) => deref(p)) : [];

    Object.entries<any>(item).forEach(([method, op]) => {
      // Skip null/undefined operations (typeof null === 'object')
      if (!op || op === null || typeof op !== 'object' || Array.isArray(op)) return;
      
      const http = String(method).toLowerCase();
      if (!["get", "post", "put", "patch", "delete", "options", "head", "trace"].includes(http)) return;

      // Deref the pieces we care about
      const ownParameters: any[] = Array.isArray(op?.parameters) ? op.parameters.map((p: any) => deref(p)) : [];
      // An operation overrides a shared parameter by declaring one with the same name and location.
      const opParameters = [
        ...sharedParameters.filter((s) => !ownParameters.some((p) => p?.name === s?.name && p?.in === s?.in)),
        ...ownParameters,
      ];
      const opRequestBody = op?.requestBody ? deref(op.requestBody) : undefined;
      const opResponses = op?.responses ? deref(op.responses) : undefined;

      const ep: EndpointNode = {
        id: `ep:${http}:${path}`,
        type: "endpoint",
        path,
        method: http,
        operationId: op?.operationId,
        summary: op?.summary,
        description: op?.description,
        parameters: opParameters,
        requestBody: opRequestBody,
        responses: opResponses,
        tag: (op?.tags && op.tags[0]) || "untagged",
        raw: op, // keep original for debugging if needed
      };

      const tagNode = ensureTag(ep.tag!);
      let pathNode = tagNode.children.find((p) => p.label === path);
      if (!pathNode) {
        pathNode = { id: `path:${path}:${ep.tag}`, type: "path", label: path, children: [] };
        tagNode.children.push(pathNode);
      }
      pathNode.children.push(ep);
    });
  });

  return Array.from(tagIndex.values()).sort((a, b) => a.label.localeCompare(b.label));
};

export const firstServer = (doc: OpenAPIDocument) => {
  const url = normalizeTemplateVars(doc.servers?.[0]?.url) || "";
  return url.endsWith("/") ? url.slice(0, -1) : url;
};

// ⬇️ Add these helpers near your converter:

const makeUid = () =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Math.random().toString(36).slice(2);

export function sampleFromSchema(schema: any, depth = 0, now = new Date().toISOString()): any {
  if (!schema || depth > 8) return null;

  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.default !== undefined) return schema.default;
  if (schema.example !== undefined) return schema.example;

  const t = schema.type || (schema.properties ? "object" : schema.items ? "array" : undefined);

  switch (t) {
    case "object": {
      const props = schema.properties || {};
      const out: any = {};
      for (const [key, propSchema] of Object.entries<any>(props)) {
        out[key] = sampleFromSchema(propSchema, depth + 1, now);
      }
      // fallback if nothing resolved
      if (Object.keys(out).length === 0) return {};
      return out;
    }
    case "array": {
      const item = schema.items || {};
      return [sampleFromSchema(item, depth + 1, now)];
    }
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    case "string":
      if (schema.format === "date-time") return now;
      if (schema.format === "date") return now.slice(0, 10);
      if (schema.format === "uuid") return "00000000-0000-0000-0000-000000000000";
      if (schema.format === "email") return "user@example.com";
      return "string";
    default:
      if (schema.anyOf?.length) return sampleFromSchema(schema.anyOf[0], depth + 1, now);
      if (schema.oneOf?.length) return sampleFromSchema(schema.oneOf[0], depth + 1, now);
      if (schema.allOf?.length) {
        return schema.allOf.reduce((acc: any, s: any) => {
          const v = sampleFromSchema(s, depth + 1, now);
          return typeof acc === "object" && acc && typeof v === "object" && v ? { ...acc, ...v } : acc ?? v;
        }, {});
      }
      return null;
  }
}

const asJsonBlockString = (value: any): string => {
  if (value == null) return "{}";
  if (typeof value === "string") {
    try {
      JSON.parse(value);
      return value;
    } catch {
      /* keep as-is */
    }
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "{}";
  }
};

// Pick the most suitable content entry from a responses/requestBody "content" object
export function pickBestContent(content: any): { type: string; content: any } | undefined {
  if (!content || typeof content !== "object") return undefined;

  const types = Object.keys(content);
  if (types.length === 0) return undefined;

  // Priority order for picking content type
  const priority = [
    "application/json",
    "application/xml",
    "text/xml",
    "application/x-yaml",
    "text/yaml",
    "application/yaml",
    "multipart/form-data",
    "application/x-www-form-urlencoded",
  ];

  for (const mimeType of priority) {
    if (content[mimeType]) {
      return { type: mimeType, content: content[mimeType] };
    }
  }

  // JSON-ish vendor types: application/*+json
  const plusJson = types.find((k) => /^application\/.+\+json$/i.test(k));
  if (plusJson) return { type: plusJson, content: content[plusJson] };

  // Wildcard */*
  if (content["*/*"]) return { type: "*/*", content: content["*/*"] };

  // Fallback to the first entry
  const firstType = types[0];
  return { type: firstType, content: content[firstType] };
}

export type JsonMockResponse = {
  type: string;
  example: any;
  schema: any;
};

const firstNamedExample = (examples: any) =>
  Object.values(examples ?? {}).find((example: any) => example?.value !== undefined) as { value: any } | undefined;

/** Build a JSON mock from one documented OpenAPI response. */
export function getJsonMockResponse(response: any): JsonMockResponse | undefined {
  const content = response?.content;
  if (!content || typeof content !== "object") return undefined;

  const types = Object.keys(content);
  const type = types.find((candidate) => candidate.toLowerCase() === "application/json")
    ?? types.find((candidate) => /^application\/.+\+json$/i.test(candidate));
  if (!type) return undefined;

  const body = content[type] ?? {};
  const schema = body.schema;
  const explicit = [body.example, firstNamedExample(body.examples)?.value, schema?.example, schema?.default]
    .find((value) => value !== undefined);
  const example = explicit !== undefined ? explicit : schema ? sampleFromSchema(schema) : undefined;

  return { type, example, schema };
}

function sampleFromParamSchemaToString(schema: any): string {
  const v = sampleFromSchema(schema);
  if (v === undefined || v === null) return "";
  if (typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return "";
    }
  }
  return String(v);
}

/** Pull an example (object/array/primitive) from request body (already de-ref’d) */
function getRequestExample(ep: EndpointNode, now?: string) {
  const best = pickBestContent(ep.requestBody?.content);
  if (!best) return undefined;

  const { type, content: bodyContent } = best;
  const schema = bodyContent.schema;
  const ex = bodyContent.example ?? bodyContent.examples?.default?.value ?? schema?.example ?? schema?.examples?.default?.value;

  let exampleValue;
  if (ex !== undefined) {
    if (typeof ex === "string" && (type.includes("json") || type === "*/*")) {
      try {
        exampleValue = JSON.parse(ex);
      } catch {
        exampleValue = ex;
      }
    } else {
      exampleValue = ex;
    }
  } else if (schema) {
    exampleValue = sampleFromSchema(schema, 0, now);
  }

  return { type, example: exampleValue, schema };
}

/** Pull an example from a response content (already de-ref’d) */
function getResponseExample(resp: any, now?: string) {
  const best = pickBestContent(resp?.content);
  if (!best) return undefined;

  const { type, content: bodyContent } = best;
  const schema = bodyContent.schema;
  const ex = bodyContent.example ?? bodyContent.examples?.default?.value ?? schema?.example ?? schema?.examples?.default?.value;

  let exampleValue;
  if (ex !== undefined) {
    if (typeof ex === "string" && (type.includes("json") || type === "*/*")) {
      try {
        exampleValue = JSON.parse(ex);
      } catch {
        exampleValue = ex;
      }
    } else {
      exampleValue = ex;
    }
  } else if (schema) {
    exampleValue = sampleFromSchema(schema, 0, now);
  }

  return { type, example: exampleValue, schema };
}

const getVoidenApiHelpers = () => {
  const helpers = (window as any).__voidenHelpers__?.["voiden-rest-api"];
  if (!helpers || typeof helpers.convertBlocksToVoidFile !== "function") {
    throw new Error("Required 'voiden-rest-api' plugin helpers not found. Please enable the Voiden REST API plugin.");
  }
  return helpers;
};

function isPlainObject(v: any): v is Record<string, any> {
  return v && typeof v === "object" && !Array.isArray(v);
}

// Turn a schema into a compact string for table cells (only if default is
// provided). Returns "—", never "" — the editor's ProseMirror engine
// rejects an empty text node outright and silently discards the whole
// block it's in when the file is next opened, and a schema with no
// `default` (the common case for a header/query param — OpenAPI parameters
// describe shape, not a concrete value to send) is exactly when this
// function used to return "".
// A spec's default value is very rarely a template reference — OpenAPI has
// no environment-variable concept of its own — but a spec hand-authored or
// migrated from a tool that does (Postman/Insomnia collections often get
// converted to/from OpenAPI) can carry over Insomnia's native `{{ _.VAR }}`
// namespace syntax, which Voiden's {{VAR}} substitution doesn't recognize.
// Normalize it the same way every other importer does.
function normalizeTemplateVars<T extends string | undefined>(text: T): T {
  if (!text) return text;
  return text.replace(/\{\{\s*_\.\s*([^}]+?)\s*\}\}/g, '{{$1}}') as T;
}

/**
 * A parameter's concrete value from the spec, if it has one: its schema
 * `default`, the parameter's `example`, its first `examples` entry, or the
 * schema's `example`. Undefined when the spec gives none.
 */
function paramExampleValue(p: any): string | undefined {
  const firstExample = isPlainObject(p?.examples)
    ? Object.values<any>(p.examples).find((e) => e && e.value !== undefined)?.value
    : undefined;
  const candidates = [p?.schema?.default, p?.example, firstExample, p?.schema?.example];
  const v = candidates.find((c) => c !== undefined && c !== null && String(c) !== "");
  if (v === undefined) return undefined;
  return normalizeTemplateVars(isPlainObject(v) || Array.isArray(v) ? JSON.stringify(v) : String(v));
}

function tableValueFromSchema(schema: any): string {
  if (schema && schema.default !== undefined) {
    const v = schema.default;
    if (v === undefined || v === null) return "—";
    if (isPlainObject(v) || Array.isArray(v)) {
      try {
        return JSON.stringify(v);
      } catch {
        return "—";
      }
    }
    return normalizeTemplateVars(String(v));
  }
  return "—";
}

/**
 * Flatten an object schema's immediate properties to rows.
 * Deeply nested objects are flattened with dot notation (up to `maxDepth`).
 * Arrays yield a single representative sample (index 0) stringified.
 * Third element is the property's own schema description, or "—" — never
 * "" (see tableValueFromSchema).
 */
function flattenSchemaToRows(baseName: string, schema: any, maxDepth = 3, depth = 0): Array<[string, string, string]> {
  const rows: Array<[string, string, string]> = [];

  const type = schema?.type || (schema?.properties ? "object" : schema?.items ? "array" : undefined);

  if (type === "object" && isPlainObject(schema?.properties)) {
    for (const [k, subSchema] of Object.entries<any>(schema.properties)) {
      const key = depth === 0 ? k : `${baseName}.${k}`;
      const subType = subSchema?.type || (subSchema?.properties ? "object" : subSchema?.items ? "array" : undefined);

      if (subType === "object" && depth < maxDepth) {
        rows.push(...flattenSchemaToRows(key, subSchema, maxDepth, depth + 1));
      } else {
        rows.push([key, tableValueFromSchema(subSchema), subSchema?.description || "—"]);
      }
    }
    if (rows.length === 0) {
      // object with no properties -> at least give one row so the user can fill it
      rows.push([baseName, tableValueFromSchema(schema), schema?.description || "—"]);
    }
    return rows;
  }

  // arrays or primitives -> single row
  rows.push([baseName, tableValueFromSchema(schema), schema?.description || "—"]);
  return rows;
}

export type SpecRow = [name: string, value: string, description: string];

export type BodySnapshot =
  | { kind: "json" | "xml" | "yaml"; contentType: string; text: string }
  | { kind: "multipart" | "urlencoded"; rows: SpecRow[] }
  | { kind: "file" };

/**
 * Everything the importer takes from the spec for one operation. Import turns
 * it into blocks; sync stores it and later compares it with a newer one, so
 * both always agree on what "comes from the spec".
 */
export type OperationSnapshot = {
  method: string;
  server: string;
  path: string;
  operationId?: string;
  headers: SpecRow[];
  query: SpecRow[];
  pathParams: SpecRow[];
  body: BodySnapshot | null;
  responses: Array<{ code: string; label: string; text: string }>;
};

/** For spec text written into a file as Markdown: it must load as the literal text, not as styling. */
export const escapeMarkdown = (text: string) => text.replace(/[\\`*_~[\]<]/g, "\\$&");

export const operationKey = (op: { method: string; path: string }) => `${op.method.toUpperCase()} ${op.path}`;

/** `now` is the time used for generated date samples; sync passes the time of the last import. */
export const buildOperationSnapshot = (ep: EndpointNode, doc: OpenAPIDocument, now?: string): OperationSnapshot => {
  // HEADERS
  const headers = (ep.parameters || [])
    .filter((p) => p.in === "header")
    .map((p) => [p.name, tableValueFromSchema(p.schema), p.description || "—"] as SpecRow);

  // QUERY
  const query: SpecRow[] = [];
  (ep.parameters || [])
    .filter((p) => p.in === "query")
    .forEach((p) => {
      const schema = p.schema || {};
      const type = schema?.type || (schema?.properties ? "object" : schema?.items ? "array" : undefined);

      // If style/explode suggest we should keep it as a single param, don't expand
      const style = p.style ?? "form";
      const explode = p.explode ?? true; // OpenAPI default for query is explode=true with style=form

      if (type === "object" && explode && style === "form") {
        // Expand object props into multiple rows (rqo.query, rqo.page, …)
        query.push(...flattenSchemaToRows(p.name, schema));
      } else {
        // Single row (primitive, array, or non-exploded object)
        query.push([p.name, tableValueFromSchema(schema), p.description || "—"]);
      }
    });

  // PATH PARAMETERS — OpenAPI's `{param}` segments already match Voiden's
  // own path-param syntax verbatim (no conversion needed).
  // The value is the spec's default or example. With neither, it is
  // `{{name}}` rather than the "—" placeholder: "—" was sent as the value
  // (`/users/%E2%80%94`), while an unresolved `{{name}}` is caught before
  // sending and prompts the user to set it.
  const pathParams = (ep.parameters || [])
    .filter((p) => p.in === "path")
    .map((p) => [p.name, paramExampleValue(p) ?? `{{${p.name}}}`, p.description || "—"] as SpecRow);

  // REQUEST BODY
  let body: BodySnapshot | null = null;
  const reqRes = getRequestExample(ep, now);
  if (reqRes?.example !== undefined && reqRes?.example !== null) {
    const { type, example, schema } = reqRes;

    if (type === "multipart/form-data" || type === "application/x-www-form-urlencoded") {
      body = {
        kind: type === "multipart/form-data" ? "multipart" : "urlencoded",
        rows: schema ? flattenSchemaToRows("root", schema) : [],
      };
    } else if (type === "application/xml" || type === "text/xml") {
      body = { kind: "xml", contentType: type, text: String(example) };
    } else if (type === "application/x-yaml" || type === "text/yaml" || type === "application/yaml") {
      body = { kind: "yaml", contentType: type, text: String(example) };
    } else if (type === "application/octet-stream") {
      body = { kind: "file" };
    } else {
      // Default to JSON for application/json, */*, or unknown
      body = { kind: "json", contentType: "json", text: asJsonBlockString(example) };
    }
  }

  // RESPONSES
  const responses: OperationSnapshot["responses"] = [];
  for (const [code, resp] of Object.entries<any>(ep.responses || {})) {
    const respRes = getResponseExample(resp, now);
    if (respRes?.example !== undefined && respRes?.example !== null) {
      responses.push({
        code,
        label: `Response ${code}${resp?.description ? ` – ${String(resp.description).replace(/\s+/g, " ").trim()}` : ""} – Example`,
        text: asJsonBlockString(respRes.example),
      });
    }
  }

  return {
    method: ep.method.toUpperCase(),
    server: firstServer(doc),
    path: ep.path,
    ...(ep.operationId ? { operationId: ep.operationId } : {}),
    headers,
    query,
    pathParams,
    body,
    responses,
  };
};

const endpointToVoidenFileContent = (ep: EndpointNode, snapshot: OperationSnapshot, activeSource: string): string => {
  const helpers = getVoidenApiHelpers();
  const blocks: any[] = [];

  blocks.push({
    type: "openapispecLink",
    attrs: {
      uid: makeUid(),
      filePath: activeSource,
      filename: activeSource.split("/").pop(),
      isExternal: /^https?:\/\//i.test(activeSource),
      operation: operationKey(snapshot),
      operationId: snapshot.operationId ?? null,
    },
  });

  blocks.push({
    type: "request",
    attrs: { uid: makeUid() },
    content: [
      {
        type: "method",
        attrs: { uid: makeUid(), method: snapshot.method, importedFrom: "", visible: true },
        content: snapshot.method, // string
      },
      { type: "url", attrs: { uid: makeUid() }, content: `${snapshot.server}${snapshot.path}` }, // string
    ],
  });

  if (snapshot.headers.length) blocks.push(helpers.createHeadersTableNode(snapshot.headers));
  if (snapshot.query.length) blocks.push(helpers.createQueryTableNode(snapshot.query));
  if (snapshot.pathParams.length) blocks.push(helpers.createPathParamsTableNode(snapshot.pathParams));

  const body = snapshot.body;
  if (body?.kind === "multipart") blocks.push(helpers.createMultipartTableNode(body.rows));
  else if (body?.kind === "urlencoded") blocks.push(helpers.createUrlTableNode(body.rows));
  else if (body?.kind === "file") blocks.push({ type: "restFile", attrs: { uid: makeUid(), fieldName: "file" } });
  else if (body) {
    blocks.push({
      type: { json: "json_body", xml: "xml_body", yaml: "yml_body" }[body.kind],
      attrs: { uid: makeUid(), importedFrom: "", contentType: body.contentType, body: body.text },
    });
  }

  for (const response of snapshot.responses) {
    // The block writer reads a paragraph's `text`; a plain string in `content` is dropped.
    blocks.push({ type: "paragraph", text: escapeMarkdown(response.label) });
    blocks.push({ type: "inline-json", text: response.text });
  }

  const title = ep.summary || ep.operationId || `${ep.method.toUpperCase()} ${ep.path}`;
  return helpers.convertBlocksToVoidFile(title, blocks);
};

/** The file name an operation is imported under. */
export const requestFileName = (ep: { method: string; path: string }): string => {
  const safePath = ep.path.replace(/[^\w/-]+/g, "").replace(/\//g, "_") || "root";
  return `${ep.method}_${safePath}.void`.replace("__", "_");
};

export function sanitizeName(name: string): string {
  return name
    .trim()
    .replace(/\/+/g, "-")
    .replace(/[^a-zA-Z0-9-\s]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
}

export const getFolderExists = async (activeProject?: string, rootFolderName?: string) => {
  const electronApi = (window as any).electron;
  const alreadExists = await electronApi!.files!.getDirectoryExist(activeProject!, sanitizeName(rootFolderName!));

  return alreadExists;
};

export const getFilesExists = async (activeProject?: string, rootFolderName?: string, endpoints?: EndpointNode[]) => {
  const electronApi = (window as any).electron;
  const alreadExists = await electronApi!.files!.getDirectoryExist(activeProject!, sanitizeName(rootFolderName!));
  const willWriteFiles = Boolean(activeProject && electronApi?.files?.write && electronApi?.files?.createDirectory);
  if (!alreadExists || !endpoints || !willWriteFiles) {
    return false;
  } // No folder

  rootFolderName = sanitizeName(rootFolderName || "openapi-import");
  const rootPath = `${activeProject}/${rootFolderName}/requests`;

  for (const ep of endpoints) {
    try {
      const tagFolder = sanitizeName(ep.tag || "untagged");
      const tagPath = `${rootPath}/${tagFolder}`;
      const alreadExistsTag = await electronApi!.files!.getDirectoryExist(rootPath, tagFolder);
      if (alreadExistsTag) {
        const fileName = requestFileName(ep);

        const alreadExistsFile = await electronApi!.files!.getFileExist(tagPath, fileName);
        if (alreadExistsFile) {
          return true;
        }
      }
    } catch (e) {
      /* error */
    }
  }

  return false;
};

export type GenerateResult = {
  /** Absolute import folder, or undefined when tabs were opened instead of files. */
  rootPath?: string;
  written: Array<{ snapshot: OperationSnapshot; sampledAt: string }>;
};

export const generateSelected = async (
  context: PluginContext,
  doc: OpenAPIDocument,
  endpoints: EndpointNode[],
  activeSource:string,
  onProgress?: (current: number, total: number) => void,
  opts?: {
    activeProject?: string;
    rootFolderName?: string;
    pickedOverwrite?: number;
    /** Existing import folder (absolute) to add to, instead of one named after rootFolderName. */
    rootPath?: string;
    /** Pick a free file name instead of replacing an existing file. */
    keepExisting?: boolean;
  },
): Promise<GenerateResult> => {
  const electronApi = (window as any).electron;
  const createdTagFolders = new Set<string>();
  const written: GenerateResult["written"] = [];

  // Prefer the value passed from the UI (like the Postman importer).
  let activeProject = opts?.activeProject;

  // Fallback to electron state if available
  if (!activeProject && electronApi?.state?.get) {
    try {
      activeProject = (await electronApi.state.get())?.activeProject;
    } catch (e) {
      console.warn("Could not read activeProject from electron.state.get()", e);
    }
  }

  // If we have a project, we write files; otherwise, open tabs.
  const willWriteFiles = Boolean(activeProject && electronApi?.files?.write && electronApi?.files?.createDirectory);

  // Create a predictable root folder (similar to the Postman importer flow)
  let rootFolderName = sanitizeName(opts?.rootFolderName || "openapi-import");
  let rootPath = willWriteFiles ? opts?.rootPath ?? `${activeProject}/${rootFolderName}` : undefined;

  // Ensure folder structure
  if (willWriteFiles && rootPath && opts?.rootPath) {
    if (!(await electronApi!.files!.getDirectoryExist(rootPath, "requests"))) {
      await electronApi!.files!.createDirectory(rootPath, "requests");
    }
  } else if (willWriteFiles && rootPath) {
    // If not found or create new folder
    const alreadyExists = await electronApi!.files!.getDirectoryExist(activeProject!, rootFolderName);
    if (opts?.pickedOverwrite != 1 || !alreadyExists) {
      try {
        rootFolderName = await electronApi!.files!.createDirectory(activeProject!, rootFolderName);
        rootPath = `${activeProject}/${rootFolderName}`;
      } catch (_) {
        // ok if it already exists
      }
      try {
        await electronApi!.files!.createDirectory(rootPath, "requests");
      } catch (_) {
        // ok if it already exists
      }
    }
  }

  let i = 0;
  for (const ep of endpoints) {
    try {
      const sampledAt = new Date().toISOString();
      const snapshot = buildOperationSnapshot(ep, doc, sampledAt);
      const md = endpointToVoidenFileContent(ep, snapshot, activeSource);

      if (willWriteFiles && rootPath) {
        const tagFolder = sanitizeName(ep.tag || "untagged");
        const requestsPath = `${rootPath}/requests`;
        const tagPath = `${requestsPath}/${tagFolder}`;

        if (!createdTagFolders.has(tagFolder)) {
          try {
            const tagFolderExists = await electronApi!.files!.getDirectoryExist(requestsPath, tagFolder);
            if (!tagFolderExists) {
              await electronApi!.files!.createDirectory(requestsPath, tagFolder);
            }
          } catch (_) {
            // ok if exists
          }
          createdTagFolders.add(tagFolder);
        }

        const fileName = requestFileName(ep);
        let filePath = `${tagPath}/${fileName}`;
        // Sync adds endpoints next to existing requests and must never replace one.
        if (opts?.keepExisting) {
          for (let n = 1; await electronApi!.files!.getFileExist(tagPath, filePath.slice(tagPath.length + 1)); n++) {
            filePath = `${tagPath}/${fileName.replace(/\.void$/, `-${n}.void`)}`;
          }
        }

        await electronApi!.files!.write(filePath, md);
        written.push({ snapshot, sampledAt });
      } else {
        // No active project – fallback to opening tabs
        await context.openVoidenTab(ep.summary || ep.operationId || `${ep.method.toUpperCase()} ${ep.path}`, md, { readOnly: false });
      }
    } catch (error: any) {
      console.error(`Failed to generate for ${ep.path}: ${error?.message || error}`);
    } finally {
      i++;
      onProgress?.(i, endpoints.length);
    }
  }

  return { rootPath, written };
};
