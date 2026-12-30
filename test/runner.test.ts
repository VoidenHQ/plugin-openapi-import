import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import createRunner from "../src/runner";

const dir = mkdtempSync(join(tmpdir(), "voiden-openapi-runner-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const spec = (type: string) => ({
  openapi: "3.0.3",
  paths: {
    "/users/{id}": {
      get: {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
        responses: {
          200: { content: { "application/json": { schema: { type: "object", properties: { id: { type } } } } } },
          400: { description: "bad request" },
        },
      },
      post: {
        requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", properties: { n: { type: "integer" } } } } } },
        responses: { 200: {} },
      },
    },
  },
});

const hooks: Record<string, (ctx: any) => Promise<void>> = {};
createRunner({ pipeline: { registerHook: (stage: string, handler: any) => { hooks[stage] = handler; } } } as any).onload();

const link = (filePath: string) => ({ type: "doc", content: [{ type: "openapispecLink", attrs: { filePath, filename: filePath } }] });

async function run({ doc = { type: "doc", content: [] }, contract = {}, url = "https://a.test/users/1", method = "GET", sent = {}, response = {} }: any) {
  const metadata = {};
  const requestState: any = { method, url: "{{BASE}}/users/1", metadata };
  await hooks["pre-processing"]({ editor: { getJSON: () => doc, __cliContract: { projectRoot: dir, ...contract } }, requestState });
  const responseState: any = {
    status: 200, statusText: "OK", protocol: "https", headers: [], contentType: "application/json", body: { id: 1 }, metadata: {},
    requestMeta: { method, url, headers: [], ...sent }, ...response,
  };
  await hooks["post-processing"]({ requestState, responseState, metadata: requestState.metadata });
  return responseState.metadata.openAPIValidation;
}

test("checks the URL that was sent, not its template", async () => {
  const result = await run({ contract: { name: "api.yaml", spec: spec("integer") } });
  assert.equal(result.passed, true);
  assert.equal(result.spec, "api.yaml");
  assert.deepEqual(result.validatedAgainst, { path: "/users/{id}", method: "GET", operationId: undefined });
});

test("uses the spec the section links to, as JSON or YAML", async () => {
  writeFileSync(join(dir, "good.json"), "\uFEFF" + JSON.stringify(spec("integer")));
  writeFileSync(join(dir, "bad.yaml"), "openapi: 3.0.3\npaths:\n  /users/{id}:\n    get:\n      responses:\n        200:\n          content:\n            application/json:\n              schema: { type: object, properties: { id: { type: string } } }\n");
  assert.equal((await run({ doc: link("good.json") })).passed, true);
  assert.equal((await run({ doc: link("/good.json") })).passed, true);
  const bad = await run({ doc: link("bad.yaml") });
  assert.equal(bad.passed, false);
  assert.equal(bad.errors[0].path, "response.body.id");
});

test("--contract wins over the link", async () => {
  assert.equal((await run({ doc: link("bad.yaml"), contract: { name: "c", spec: spec("integer") } })).passed, true);
});

test("a spec that cannot be loaded is an error", async () => {
  assert.match((await run({ doc: link("gone.yaml") })).error, /Could not load the OpenAPI spec gone\.yaml: the file does not exist/);
  writeFileSync(join(dir, "other.yaml"), "a: 1");
  assert.match((await run({ doc: link("other.yaml") })).error, /not an OpenAPI spec/);
});

test("picks up a spec that changed on disk", async () => {
  writeFileSync(join(dir, "change.json"), JSON.stringify(spec("integer")));
  assert.equal((await run({ doc: link("change.json") })).passed, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  writeFileSync(join(dir, "change.json"), JSON.stringify(spec("string")));
  assert.equal((await run({ doc: link("change.json") })).passed, false);
});

test("a rejected bad request is not a violation, an accepted one is", async () => {
  const bad = { contract: { spec: spec("integer") }, url: "https://a.test/users/abc" };
  assert.equal((await run({ ...bad, response: { status: 400, body: null } })).passed, true);
  assert.equal((await run(bad)).passed, false);
});

test("a form body is not checked as JSON", async () => {
  const sent = { headers: [{ key: "Content-Type", value: "application/x-www-form-urlencoded" }], body: "n=1" };
  assert.deepEqual((await run({ contract: { spec: spec("integer") }, method: "POST", sent })).errors, []);
});

test("leaves other requests alone", async () => {
  const contract = { spec: spec("integer") };
  assert.equal(await run({}), undefined);
  assert.equal(await run({ contract, response: { protocol: "wss" } }), undefined);
  assert.equal(await run({ contract, response: { status: 0, error: "refused" } }), undefined);
});

test("a multipart body, which is sent without its Content-Type in the headers, is not read as JSON", async () => {
  const api: any = spec("integer");
  api.paths["/users/{id}"].post.requestBody.content = { "multipart/form-data": { schema: { type: "object" } } };
  const sent = { body: "n: 1", bodyContentType: "multipart/form-data" };
  assert.deepEqual((await run({ contract: { spec: api }, method: "POST", sent })).errors, []);
});

test("an empty JSON object is a body", async () => {
  const api: any = spec("integer");
  api.paths["/users/{id}"].post.requestBody.content = { "application/json": { schema: { type: "object", required: ["n"] } } };
  const post = async (sent: any) => (await run({ contract: { spec: api }, method: "POST", sent })).errors.map((e: any) => e.message).join();
  assert.match(await post({ body: "{}", bodyContentType: "application/json" }), /Missing required property: n/);
  assert.match(await post({}), /Request body is required/);
});
