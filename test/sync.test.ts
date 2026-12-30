import assert from "node:assert/strict";
import YAML from "yaml";
import { applyPlan, loadPlan, recordImport, type SyncIO } from "../src/sync/apply.js";
import { indexOperations } from "../src/sync/plan.js";
import { parseVoidFile, printVoidFile } from "../src/sync/voidFile.js";
import { mergeJsonText } from "../src/sync/mergeJson.js";
import { generateSelected, openApiToNodes, type EndpointNode } from "../src/utils/converter.js";

// ── A tiny app: files in memory, and the REST plugin's block writer ─────────
const table = (type: string) => (rows: string[][]) => ({ type, attrs: { uid: "t" }, content: [{ type: "table", rows: rows.map((row) => ({ attrs: { disabled: false }, row })) }] });
const block = (node: any) => "```void\n---\n" + YAML.stringify(node, { lineWidth: 0 }) + "---\n```\n\n";
const files = new Map<string, string>();
const unsaved = new Set<string>();
let confirmDelete = true;

(globalThis as any).window = {
  __voidenHelpers__: {
    "voiden-rest-api": {
      createHeadersTableNode: table("headers-table"),
      createQueryTableNode: table("query-table"),
      createPathParamsTableNode: table("path-table"),
      createMultipartTableNode: table("multipart-table"),
      createUrlTableNode: table("url-table"),
      convertBlocksToVoidFile: (title: string, blocks: any[]) =>
        `---\nversion: 1\n---\n\n# ${title}\n\n` +
        blocks.map((b) => (b.type === "inline-json" ? "```json\n" + b.text + "\n```\n\n" : b.type === "paragraph" ? `\n${b.text ?? ""}\n` : block(b))).join(""),
    },
  },
  electron: {
    files: {
      write: async (p: string, c: string) => void files.set(p, c),
      createDirectory: async (_: string, name: string) => name,
      getDirectoryExist: async (dir: string, name: string) => [...files.keys()].some((f) => f.startsWith(`${dir}/${name}/`)),
      getFileExist: async (dir: string, name: string) => files.has(`${dir}/${name}`),
    },
  },
};

const PROJECT = "/work";
const io = (doc: any): SyncIO => ({
  listVoidFiles: async () => [...files].filter(([p]) => p.endsWith(".void")).map(([path, content]) => ({ path, content })),
  read: async (p) => files.get(p) ?? null,
  write: async (p, c) => void files.set(p, c),
  trash: async (paths) => (confirmDelete ? paths.filter((p) => files.delete(p)) : []),
  unsavedPaths: async () => unsaved,
  generate: (eps, rootPath) => generateSelected({} as any, doc, eps, "api.yaml", undefined, { activeProject: PROJECT, rootPath, keepExisting: true }),
});
const endpoints = (doc: any): EndpointNode[] => openApiToNodes(doc).flatMap((t) => t.children.flatMap((p) => p.children));
const operations = (doc: any) => indexOperations(doc, endpoints(doc), "api.yaml");

const doImport = async (doc: any, pick: (e: EndpointNode) => boolean = () => true) => {
  files.clear();
  unsaved.clear();
  confirmDelete = true;
  const result = await generateSelected({} as any, doc, endpoints(doc).filter(pick), "api.yaml", undefined, { activeProject: PROJECT, rootFolderName: "Pets", pickedOverwrite: 1 });
  await recordImport(io(doc), operations(doc), result);
};
const preview = (doc: any) => loadPlan(io(doc), PROJECT, operations(doc));
const sync = async (doc: any, choose = (i: any) => i.kind !== "removed") => {
  const loaded = await preview(doc);
  const result = await applyPlan(io(doc), operations(doc), loaded, new Set(loaded.plan.items.filter(choose).map((i) => i.id)));
  return { ...loaded, result };
};

const RECORD = "/work/Pets/.openapi-sync.json";
const LIST = "/work/Pets/requests/pets/get_pets.void";
const ADD = "/work/Pets/requests/pets/post_pets.void";
const edit = (path: string, from: string | RegExp, to: string) => {
  const before = files.get(path)!;
  const after = before.replace(from, () => to);
  assert.notEqual(after, before, `nothing matched ${from}`);
  files.set(path, after);
};
const nodes = (path: string) => parseVoidFile(files.get(path)!).segments.flatMap((s) => (s.node ? [s.node] : []));
const rowsOf = (path: string, type: string) => nodes(path).find((n) => n.type === type)?.content[0].rows.map((r: any) => r.row);
const bodyOf = (path: string) => nodes(path).find((n) => n.type === "json_body").attrs.body;
const urlOf = (path: string) => nodes(path).find((n) => n.type === "request").content[1].content;

const query = (name: string, value?: any) => ({ name, in: "query", schema: { type: "string", ...(value === undefined ? {} : { default: value }) } });
const json = (properties: any) => ({ content: { "application/json": { schema: { type: "object", properties } } } });
const spec = (): any => ({
  openapi: "3.0.0",
  info: { title: "Pets" },
  servers: [{ url: "https://api.test/v1" }],
  paths: {
    "/pets": {
      get: { operationId: "listPets", tags: ["pets"], summary: "List", parameters: [query("limit", 10), query("offset", 0)], responses: { 200: { description: "OK", ...json({ id: { type: "integer" } }) } } },
      post: { operationId: "addPet", tags: ["pets"], requestBody: json({ name: { type: "string" }, age: { type: "integer" }, born: { type: "string", format: "date-time" } }), responses: {} },
    },
    "/pets/{petId}": { get: { operationId: "getPet", tags: ["pets"], parameters: [{ name: "petId", in: "path", schema: { type: "string" } }], responses: {} } },
  },
});
const GET = "/work/Pets/requests/pets/get_pets_petId.void";
const EXTRAS = "\n## My notes\n\nKeep *this*.\n\n" + block({ type: "assertions-table", attrs: { uid: "a" }, content: [{ type: "table", rows: [{ row: ["Status", "status", "equals", "200"] }] }] });

const tests: Record<string, () => Promise<void>> = {
  "files are reproduced exactly when nothing is edited": async () => {
    for (const text of ["", "a", "a\n", "```void\n---\ntype: x\n---\n```", "```js\n1\n```\n```js\n2\n```\n\ntext\n", "x\r\n```void\r\n---\r\ntype: y\r\n---\r\n```\r\n", "```\nnever closed\n"]) {
      assert.equal(printVoidFile(parseVoidFile(text)), text);
    }
  },
  "an unchanged spec gives nothing to do, also on a later day": async () => {
    await doImport(spec());
    const record = JSON.parse(files.get(RECORD)!);
    const op = record.specs["api.yaml"].operations["POST /pets"];
    op.body.text = op.body.text.replace(op.sampledAt, "2020-01-01T00:00:00.000Z");
    edit(ADD, op.sampledAt, "2020-01-01T00:00:00.000Z");
    op.sampledAt = "2020-01-01T00:00:00.000Z";
    files.set(RECORD, JSON.stringify(record));
    const { plan } = await preview(spec());
    assert.deepEqual(plan.items, []);
    assert.equal(plan.linkedFiles, 3);
  },
  "spec changes arrive; scripts, notes and values stay": async () => {
    await doImport(spec());
    files.set(LIST, files.get(LIST)! + EXTRAS);
    edit(LIST, '- "10"', '- "{{mine}}"');
    const next = spec();
    next.paths["/pets"].get.parameters = [query("limit", 20), query("sort", "asc")];
    next.paths["/pets"].get.responses[200] = { description: "OK", ...json({ id: { type: "integer" }, tag: { type: "string" } }) };
    const { plan, result } = await sync(next);
    assert.equal(plan.items.length, 1);
    assert.deepEqual(plan.items[0].changes, ["+ query: sort", "- query: offset", "~ response example: 200"]);
    assert.deepEqual(plan.items[0].notes, ["Kept your value for query limit (spec now: 20)"]);
    assert.equal(result.updated, 1);
    assert.deepEqual(rowsOf(LIST, "query-table"), [["limit", "{{mine}}", "—"], ["sort", "asc", "—"]]);
    assert.ok(files.get(LIST)!.endsWith(EXTRAS));
    assert.match(files.get(LIST)!, /"tag": "string"/);
    assert.deepEqual((await preview(next)).plan.items, [], "a second sync has nothing left to do");
  },
  "nothing is written by a preview": async () => {
    await doImport(spec());
    const before = new Map(files);
    const next = spec();
    delete next.paths["/pets"].post;
    next.servers[0].url = "https://api.test/v2";
    await preview(next);
    assert.deepEqual(files, before);
  },
  "body fields are merged around the user's values": async () => {
    await doImport(spec());
    const mine = '{\n  // my pet\n  "name": "Rex", "age": {{age}},\n  "big": 12345678901234567890\n}';
    const file = parseVoidFile(files.get(ADD)!);
    const seg = file.segments.find((s) => s.node?.type === "json_body")!;
    seg.node.attrs.body = mine;
    seg.raw = block(seg.node).trimEnd();
    files.set(ADD, printVoidFile(file));
    const next = spec();
    next.paths["/pets"].post.requestBody = json({ name: { type: "string", default: "Tom" }, age: { type: "integer" }, email: { type: "string", format: "email" } });
    const { plan } = await sync(next);
    assert.deepEqual(plan.items[0].changes, ["+ body: email"]);
    assert.deepEqual(plan.items[0].notes, ['Kept your value for body field name (spec now: "Tom")']);
    const body = bodyOf(ADD);
    for (const kept of ["// my pet", '"name": "Rex", "age": {{age}}', "12345678901234567890", '"email": "user@example.com"']) assert.ok(body.includes(kept), `${kept} in ${body}`);
  },
  "rows, fields and examples the user deleted stay deleted": async () => {
    await doImport(spec());
    const file = parseVoidFile(files.get(LIST)!);
    file.segments = file.segments.filter((s) => s.node?.type !== "query-table" && s.lang !== "json");
    files.set(LIST, printVoidFile(file));
    const next = spec();
    next.paths["/pets"].get.parameters[0] = query("limit", 99);
    next.paths["/pets"].get.parameters.push(query("sort"));
    const { plan } = await sync(next);
    assert.deepEqual(plan.items[0].changes, ["+ query: sort"]);
    assert.deepEqual(rowsOf(LIST, "query-table"), [["sort", "—", "—"]]);
  },
  "a new path is followed by operationId, with a custom host and a renamed file": async () => {
    await doImport(spec());
    const moved = "/work/elsewhere/one pet.void";
    edit(GET, "https://api.test/v1/pets/{petId}", '"{{BASE_URL}}/pets/{petId}?debug=1"');
    files.set(moved, files.get(GET)!);
    files.delete(GET);
    const next = spec();
    next.paths["/animals/{petId}"] = next.paths["/pets/{petId}"];
    delete next.paths["/pets/{petId}"];
    const { plan, result } = await sync(next);
    assert.deepEqual(plan.items.map((i) => [i.kind, i.changes]), [["changed", ["~ path: /pets/{petId} → /animals/{petId}"]]]);
    assert.deepEqual(result.failed, []);
    assert.equal(urlOf(moved), "{{BASE_URL}}/animals/{petId}?debug=1");
    assert.deepEqual((await preview(next)).plan.items, []);
  },
  "removed endpoints are only deleted when chosen and confirmed": async () => {
    await doImport(spec());
    const next = spec();
    delete next.paths["/pets"].post;
    let r = await sync(next);
    assert.deepEqual(r.plan.items.map((i) => i.kind), ["removed"]);
    assert.ok(files.has(ADD));
    confirmDelete = false;
    r = await sync(next, () => true);
    assert.equal(r.result.deleted, 0);
    assert.ok(files.has(ADD));
    assert.equal((await preview(next)).plan.items.length, 1, "still listed after cancelling");
    confirmDelete = true;
    r = await sync(next, () => true);
    assert.equal(r.result.deleted, 1);
    assert.ok(!files.has(ADD));
    assert.deepEqual((await preview(next)).plan.items, []);
  },
  "a file with other requests is never deleted, and its other requests are not touched": async () => {
    await doImport(spec());
    const other = block({ type: "request-separator", attrs: { label: "Mine" } }) + block({ type: "request", content: [{ type: "method", content: "GET" }, { type: "url", content: "https://api.test/v1/pets" }] }) + block(table("query-table")([["own", "1", "—"]]));
    files.set(ADD, files.get(ADD)! + other);
    const next = spec();
    next.paths["/pets"].post.parameters = [query("dry")];
    await sync(next);
    assert.ok(files.get(ADD)!.endsWith(other));
    delete next.paths["/pets"].post;
    await sync(next, () => true);
    assert.ok(files.has(ADD));
  },
  "new endpoints are added without replacing a file; ones left out on import are not called new": async () => {
    await doImport(spec(), (e) => e.operationId !== "addPet");
    const next = spec();
    next.paths["/pets/petId"] = { get: { operationId: "clash", tags: ["pets"], responses: {} } };
    const before = files.get(GET);
    const { plan, result } = await sync(next, (i) => i.kind === "new");
    assert.deepEqual(plan.items.map((i) => [i.kind, i.path, i.method]), [["notImported", "/pets", "POST"], ["new", "/pets/petId", "GET"]]);
    assert.equal(result.added, 1);
    assert.equal(files.get(GET), before);
    assert.ok(files.has(GET.replace(".void", "-1.void")));
  },
  "files with unsaved edits are skipped and picked up next time": async () => {
    await doImport(spec());
    const next = spec();
    next.paths["/pets"].get.parameters.push(query("sort"));
    unsaved.add(LIST);
    const before = files.get(LIST);
    const { result } = await sync(next);
    assert.deepEqual(result.skipped, [LIST]);
    assert.equal(files.get(LIST), before);
    unsaved.clear();
    assert.deepEqual((await preview(next)).plan.items[0].changes, ["+ query: sort"]);
  },
  "older imports: add what is missing, flag the rest, then track": async () => {
    await doImport(spec());
    files.delete(RECORD);
    for (const path of [LIST, ADD, GET]) files.set(path, files.get(path)!.replace(/  operation: .*\n  operationId: .*\n/, ""));
    assert.doesNotMatch(files.get(LIST)!, /operationId/);
    const next = spec();
    next.paths["/pets"].get.parameters = [query("limit", 20), query("sort")];
    const { plan } = await sync(next);
    assert.equal(plan.items.length, 1);
    assert.deepEqual(plan.items[0].changes, ["+ query: sort"]);
    assert.deepEqual(plan.items[0].notes, ["query limit differs from the spec (20)", "query offset is not in the spec"]);
    assert.deepEqual(rowsOf(LIST, "query-table").map((r: any) => r[0]), ["limit", "offset", "sort"]);
    assert.equal(Object.keys(JSON.parse(files.get(RECORD)!).specs["api.yaml"].operations).length, 3);
    assert.match(files.get(LIST)!, /operationId: listPets/);
  },
  "an unreadable record is reported and nothing is removed": async () => {
    await doImport(spec());
    files.set(RECORD, "<<<<<<< HEAD\n" + files.get(RECORD));
    const next = spec();
    next.paths["/pets"].get.parameters.pop();
    const { plan, warnings } = await preview(next);
    assert.equal(warnings.length, 1);
    assert.deepEqual(plan.items[0].changes, []);
  },
  "a copied request pointed at another endpoint is matched by its URL": async () => {
    await doImport(spec());
    files.set("/work/Pets/requests/pets/copy.void", files.get(LIST)!.replace("https://api.test/v1/pets", "https://api.test/v1/owners"));
    const { plan } = await preview(spec());
    assert.deepEqual(plan.unmatched, ["/work/Pets/requests/pets/copy.void"]);
    assert.deepEqual(plan.items, []);
  },
  "imported response examples have a heading": async () => {
    const doc = spec();
    doc.paths["/pets"].get.responses[200].description = "All\n\n*good*";
    await doImport(doc);
    assert.match(files.get(LIST)!, /\nResponse 200 – All \\\*good\\\* – Example\n```json/);
    assert.deepEqual((await preview(doc)).plan.items, []);
    // Saving in the app puts it in a void block, without the escapes.
    const content = "Response 200 – All *good* – Example";
    files.set(LIST, files.get(LIST)!.replace(/Response 200.*Example\n/, () => block({ type: "paragraph", attrs: { uid: "l" }, content })));
    doc.paths["/pets"].get.responses[200].description = "Fine";
    assert.deepEqual((await sync(doc)).plan.items[0].changes, ["~ response example: 200"]);
    assert.match(files.get(LIST)!, /Response 200 – Fine – Example/);
  },
  "parameters shared by a whole path are imported and synced; an operation can override one": async () => {
    const shared = [query("tenant", "a"), query("limit", 1), { name: "petId", in: "path", schema: { type: "string", default: "7" } }];
    const doc = spec();
    doc.paths["/pets"].parameters = shared.slice(0, 2);
    doc.paths["/pets/{petId}"] = { parameters: shared.slice(2), get: { operationId: "getPet", tags: ["pets"], responses: {} } };
    await doImport(doc);
    assert.deepEqual(rowsOf(LIST, "query-table").map((r: any) => r.slice(0, 2)), [["tenant", "a"], ["limit", "10"], ["offset", "0"]]);
    assert.deepEqual(rowsOf(GET, "path-table"), [["petId", "7", "—"]]);
    doc.paths["/pets"].parameters = [query("tenant", "b")];
    const { plan } = await sync(doc);
    assert.deepEqual(plan.items.map((i) => [i.method, i.changes]), [["GET", ["~ query: tenant = b (was a)"]], ["POST", ["~ query: tenant = b (was a)", "- query: limit"]]]);
  },
  "response examples without a heading are updated, removed, and kept when edited": async () => {
    await doImport(spec());
    edit(LIST, /Response 200.*\n/, "");
    files.set(LIST, files.get(LIST)! + '\nMine:\n\n```json\n{"note": 1}\n```\n');
    const imported = files.get(LIST)!;
    const next = spec();
    next.paths["/pets"].get.responses[200] = { description: "OK", ...json({ tag: { type: "string" } }) };
    await sync(next);
    assert.match(files.get(LIST)!, /"tag": "string"/);
    assert.ok(files.get(LIST)!.endsWith('```json\n{"note": 1}\n```\n'));
    next.paths["/pets"].get.responses = {};
    assert.deepEqual((await sync(next)).plan.items[0].changes, ["- response example: 200"]);
    assert.match(files.get(LIST)!, /"note": 1/);
    await doImport(spec());
    assert.doesNotMatch(imported, /Response 200/);
    files.set(LIST, imported.replace('"id": 0', '"id": 7'));
    next.paths["/pets"].get.responses = { 200: { description: "OK", ...json({ tag: { type: "string" } }) } };
    const { plan } = await sync(next);
    assert.deepEqual([plan.items[0].changes, plan.items[0].notes.length], [[], 1]);
    assert.match(files.get(LIST)!, /"id": 7/);
  },
  "files saved by the app (everything in void blocks) still sync": async () => {
    await doImport(spec());
    const file = parseVoidFile(files.get(LIST)!);
    files.set(
      LIST,
      file.segments
        .map((s) => {
          if (s.node?.type === "openapispecLink") return block({ type: "paragraph", attrs: { uid: "p" }, content: [s.node] });
          if (s.lang === "json") return block({ type: "codeBlock", attrs: { uid: "c", language: "json", body: s.inner } });
          const label = /Response .* Example/.exec(s.raw)?.[0];
          return label ? "\n\n" + block({ type: "paragraph", attrs: { uid: "l" }, content: label }) : s.raw;
        })
        .join(""),
    );
    assert.deepEqual((await preview(spec())).plan.items, []);
    const next = spec();
    next.paths["/pets"].get.responses = { 201: { description: "Made", ...json({ ok: { type: "boolean" } }) } };
    const { plan } = await sync(next);
    assert.deepEqual(plan.items[0].changes, ["+ response example: 201", "- response example: 200"]);
    assert.doesNotMatch(files.get(LIST)!, /Response 200/);
    assert.match(files.get(LIST)!, /Response 201 – Made – Example/);
    assert.deepEqual((await preview(next)).plan.items, []);
  },
  "body type changes replace only an untouched body": async () => {
    await doImport(spec());
    const next = spec();
    const form = { "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string" } } } } };
    next.paths["/pets"].post.requestBody = { content: form };
    const original = files.get(ADD)!;
    const { plan } = await sync(next);
    assert.deepEqual(plan.items[0].changes, ["~ body: json → multipart"]);
    assert.deepEqual(rowsOf(ADD, "multipart-table"), [["file", "—", "—"]]);
    await doImport(spec());
    files.set(ADD, original.replace('"name": "string"', '"name": "Rex"'));
    const kept = await preview(next);
    assert.deepEqual(kept.plan.items[0].changes, []);
    assert.equal(kept.plan.items[0].notes.length, 1);
  },
  "every item of an edited array gets the new field": async () => {
    const merged = mergeJsonText('[{"a":0}]', '[{"a":1},{"a":2}]', '[{"a":0,"b":true}]')!;
    assert.deepEqual(JSON.parse(merged.text), [{ a: 1, b: true }, { a: 2, b: true }]);
  },
};

let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (error: any) {
    failed++;
    console.log(`FAIL ${name}\n${error.stack}`);
  }
}
if (failed) process.exit(1);
