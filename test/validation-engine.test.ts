import assert from "node:assert/strict";
import { test } from "node:test";
import { listOperations, validateAgainstSpec } from "../src/lib/openapiValidationEngine";

const specWith = (schema: any, extra: any = {}) => ({
  openapi: "3.0.3",
  servers: [{ url: "https://api.test/v1" }],
  paths: {
    "/users/{id}": {
      get: { responses: { 200: { description: "ok", content: { "application/json": { schema } } } }, ...extra.operation },
      ...extra.pathItem,
    },
  },
  components: extra.components,
});

const check = (spec: any, body: any, request: any = {}, response: any = {}) =>
  validateAgainstSpec(spec, {
    request: { method: "GET", path: "/v1/users/1", url: "https://api.test/v1/users/1", headers: [], query: [], ...request } as any,
    response: { status: 200, statusText: "OK", headers: [], contentType: "application/json", body, ...response },
  });
const messages = (result: any) => result.errors.map((e: any) => e.message);
const passes = (spec: any, body: any, request?: any, response?: any) =>
  assert.deepEqual(messages(check(spec, body, request, response)), []);
const fails = (pattern: RegExp, spec: any, body: any, request?: any, response?: any) =>
  assert.match(messages(check(spec, body, request, response)).join("\n"), pattern);
const field = (schema: any) => specWith({ type: "object", properties: { v: schema } });

test("integer accepts whole numbers only", () => {
  passes(field({ type: "integer" }), { v: 5 });
  passes(field({ type: "integer" }), { v: 0 });
  fails(/not an integer/, field({ type: "integer" }), { v: 5.5 });
  fails(/Type mismatch/, field({ type: "integer" }), { v: "5" });
  passes(field({ type: "number" }), { v: 5.5 });
});

test("OpenAPI 3.1 type lists", () => {
  const nullable = field({ type: ["string", "null"] });
  passes(nullable, { v: "a" });
  passes(nullable, { v: null });
  fails(/Type mismatch/, nullable, { v: 1 });
  passes(field({ type: ["integer", "string"] }), { v: 1.0 });
  fails(/not an integer/, field({ type: ["integer", "string"] }), { v: 1.5 });
  passes(field({ type: ["integer", "number"] }), { v: 1.5 });
});

test("null", () => {
  passes(field({ type: "string", nullable: true }), { v: null });
  fails(/null/, field({ type: "string" }), { v: null });
  passes(field({ anyOf: [{ type: "string" }, { type: "null" }] }), { v: null });
  passes(field({ oneOf: [{ type: "string" }, { type: "null" }] }), { v: null });
  fails(/anyOf/, field({ anyOf: [{ type: "string" }, { type: "integer" }] }), { v: null });
  passes(field({ enum: ["a", null] }), { v: null });
  passes(field({}), { v: null });
});

test("keywords next to allOf, oneOf and anyOf are checked too", () => {
  for (const combined of [{ allOf: [{ type: "object" }] }, { oneOf: [{ type: "object" }] }, { anyOf: [{ type: "object" }] }]) {
    fails(/Missing required property: id/, specWith({ ...combined, required: ["id"] }), {});
    passes(specWith({ ...combined, required: ["id"] }), { id: 1 });
  }
});

test("required readOnly and writeOnly fields only count on their own side", () => {
  const schema = {
    type: "object",
    required: ["id", "password", "name"],
    properties: { id: { type: "integer", readOnly: true }, password: { type: "string", writeOnly: true }, name: { type: "string" } },
  };
  const spec = specWith(schema, { operation: { requestBody: { content: { "application/json": { schema } } } } });
  passes(spec, { id: 1, name: "a" }, { body: { password: "p", name: "a" } });
  fails(/Missing required property: id/, spec, { name: "a" }, { body: { password: "p", name: "a" } });
  fails(/Missing required property: password/, spec, { id: 1, name: "a" }, { body: { name: "a" } });
});

test("$ref to a parameter, response, request body and header", () => {
  const components = {
    parameters: { Q: { name: "q", in: "query", required: true, schema: { type: "integer" } } },
    responses: {
      Ok: {
        headers: { "X-Rate": { $ref: "#/components/headers/Rate" } },
        content: { "application/json": { schema: { $ref: "#/components/schemas/a~1b" } } },
      },
    },
    headers: { Rate: { required: true, schema: { type: "integer" } } },
    requestBodies: { B: { required: true, content: { "application/json": { schema: { type: "object" } } } } },
    schemas: { "a/b": { $ref: "#/components/schemas/Id" }, Id: { type: "object", required: ["id"] } },
  };
  const spec = specWith({}, {
    components,
    operation: {
      parameters: [{ $ref: "#/components/parameters/Q" }],
      requestBody: { $ref: "#/components/requestBodies/B" },
      responses: { 200: { $ref: "#/components/responses/Ok" } },
    },
  });
  const good = { query: [{ key: "q", value: "1" }], body: { a: 1 } };
  const headers = { headers: [{ key: "x-rate", value: "10" }] };
  passes(spec, { id: 1 }, good, headers);
  fails(/Missing required query parameter: q/, spec, { id: 1 }, { ...good, query: [] }, headers);
  fails(/Request body is required/, spec, { id: 1 }, { ...good, body: undefined }, headers);
  fails(/Missing required property: id/, spec, {}, good, headers);
  fails(/Missing required response header: X-Rate/, spec, { id: 1 }, good);
});

test("parameters declared on the path apply to its operations, which can override them", () => {
  const q = (required: boolean) => ({ name: "q", in: "query", required, schema: { type: "string" } });
  fails(/Missing required query parameter: q/, specWith({}, { pathItem: { parameters: [q(true)] } }), {});
  passes(specWith({}, { pathItem: { parameters: [q(true)] }, operation: { parameters: [q(false)] } }), {});
});

test("a $ref that cannot be resolved is a warning, not a silent pass", () => {
  const result = check(field({ $ref: "./other.yaml#/User" }), { v: 1 });
  assert.deepEqual(messages(result), []);
  assert.match(result.warnings.map((w) => w.message).join(), /Could not resolve \$ref: \.\/other\.yaml#\/User/);
});

test("matches the path under any server, including one with variables", () => {
  const spec = { ...specWith({}), servers: [{ url: "https://a.test/v1" }, { url: "https://{host}/{ver}", variables: { host: { default: "b.test" }, ver: { default: "v2" } } }] };
  for (const url of ["https://a.test/v1/users/1", "https://b.test/v2/users/1", "http://localhost:3000/users/1"]) {
    const result = check(spec, {}, { url });
    assert.deepEqual(messages(result), [], url);
    assert.equal(result.validatedAgainst.path, "/users/{id}");
  }
  // "/v1" is not a prefix of "/v10/...".
  assert.equal(check(spec, {}, { url: "https://a.test/v10/users/1" }).notInSpec, true);
});

test("a request the spec does not have is told apart from a violation", () => {
  const missing = check(specWith({}), {}, { url: "https://api.test/v1/login" });
  assert.equal(missing.notInSpec, true);
  assert.equal(missing.passed, false);
  assert.equal(check(specWith({}), {}, { method: "POST" }).notInSpec, true);
  assert.equal(check(specWith({ type: "string" }), {}).notInSpec, undefined);
});

test("status codes", () => {
  fails(/Status code 500 not defined/, specWith({}), {}, {}, { status: 500 });
  const lower = specWith({}, { operation: { responses: { "4xx": { content: { "application/json": { schema: { type: "object", required: ["error"] } } } } } } });
  fails(/Missing required property: error/, lower, {}, {}, { status: 404 });
});

test("a missing body is reported when the spec describes one", () => {
  const result = check(specWith({ type: "object" }), null);
  assert.match(result.warnings.map((w) => w.message).join(), /no body/);
});

test("lists the operations of a spec", () => {
  const spec = { paths: { "/a": { get: { operationId: "getA" }, post: {}, parameters: [], summary: "x" }, "/b": { delete: {} } } };
  assert.deepEqual(listOperations(spec), [
    { method: "GET", path: "/a", operationId: "getA" },
    { method: "POST", path: "/a", operationId: undefined },
    { method: "DELETE", path: "/b", operationId: undefined },
  ]);
});

test("writes nothing to stdout, which the runner uses for --json", () => {
  const original = console.log;
  const lines: unknown[] = [];
  console.log = (...args: unknown[]) => { lines.push(args); };
  try { check(field({ type: "integer" }), { v: 1 }, { body: { a: 1 } }); } finally { console.log = original; }
  assert.deepEqual(lines, []);
});

test("additionalProperties can be a schema", () => {
  const map = specWith({ type: "object", properties: { id: { type: "string" } }, patternProperties: { "^x-": {} }, additionalProperties: { type: "integer" } });
  passes(map, { id: "a", "x-b": "b", n: 1 });
  fails(/Type mismatch at response\.body\.n/, map, { n: "1" });
});

test("additionalProperties: false reports only undeclared fields", () => {
  const extra = (schema: any, body: any) => check(specWith({ ...schema, additionalProperties: false }), body).warnings.map((w) => w.message);
  assert.deepEqual(extra({ properties: { a: {} }, patternProperties: { "^x-": {} } }, { a: 1, "x-b": 1, c: 1 }), ["Additional property not in spec: c"]);
  assert.deepEqual(extra({}, { c: 1 }), ["Additional property not in spec: c"]);
});

test("enum and const compare objects and lists by value", () => {
  passes(field({ const: { a: [1] } }), { v: { a: [1] } });
  passes(field({ enum: [[1, 2], "a"] }), { v: [1, 2] });
  fails(/const/, field({ const: { a: [1] } }), { v: { a: [2] } });
});

test("schemas that refer to themselves", () => {
  const Tree = { type: "object", properties: { v: { type: "integer" }, kids: { type: "array", items: { $ref: "#/components/schemas/Tree" } } } };
  const components = { schemas: { Tree, Loop: { allOf: [{ $ref: "#/components/schemas/Loop" }] } } };
  const tree = specWith({ $ref: "#/components/schemas/Tree" }, { components });
  passes(tree, { v: 1, kids: [{ v: 2, kids: [{ v: 3 }] }] });
  fails(/kids\[0\]\.kids\[0\]\.v/, tree, { kids: [{ kids: [{ v: "x" }] }] });
  passes(specWith({ $ref: "#/components/schemas/Loop" }, { components }), {});
});

test("a required field named like an Object method", () => {
  fails(/Missing required property: constructor/, specWith({ type: "object", required: ["constructor"] }), {});
});

const pathsSpec = (paths: any, top: any = {}) => ({ openapi: "3.1.0", paths, ...top });
const at = (spec: any, url: string, request: any = {}) => check(spec, {}, { url: `http://a.test${url}`, ...request });
const get = (extra: any = {}) => ({ get: { responses: { 200: {} }, ...extra } });

test("the most specific path wins, whatever their order", () => {
  const spec = pathsSpec({ "/{a}/{b}": get(), "/users/{id}": get(), "/users/me": get() });
  assert.equal(at(spec, "/users/me").validatedAgainst.path, "/users/me");
  assert.equal(at(spec, "/users/1").validatedAgainst.path, "/users/{id}");
  assert.equal(at(spec, "/x/1").validatedAgainst.path, "/{a}/{b}");
});

test("unusual paths", () => {
  const id = (type: string) => ({ parameters: [{ name: "n", in: "path", required: true, schema: { type } }] });
  const spec = pathsSpec({ "/r/{n}.json": get(id("integer")), "/f/{n}": get(id("string")), "/my path": get(), "/caf\u00e9": get() });
  assert.deepEqual(messages(at(spec, "/r/5.json")), []);
  assert.match(messages(at(spec, "/r/x.json")).join(), /Invalid type for path parameter: n/);
  assert.deepEqual(messages(at(spec, "/f/100%")), []);
  assert.deepEqual(messages(at(spec, "/f/a%2Fb")), []);
  assert.deepEqual(messages(at(spec, "/my path")), []);
  assert.deepEqual(messages(at(spec, "/caf\u00e9")), []);
});

test("a path that is a $ref, and servers of a path or operation", () => {
  const spec = pathsSpec(
    { "/a": { $ref: "#/components/pathItems/A" }, "/b": { servers: [{ url: "/v9" }], ...get() }, "/c": get({ servers: [{ url: "https://c.test/v8" }] }) },
    { servers: [{ url: "/v1" }], components: { pathItems: { A: get() } } },
  );
  assert.deepEqual(messages(at(spec, "/v1/a")), []);
  assert.deepEqual(messages(at(spec, "/v9/b")), []);
  assert.deepEqual(messages(at(spec, "/v8/c")), []);
  assert.equal(at(spec, "/v1/b").notInSpec, true);
  assert.deepEqual(listOperations(spec).map((o) => o.path), ["/a", "/b", "/c"]);
});

test("query and header parameters", () => {
  const run = (param: any, query: [string, string][] = []) =>
    messages(at(pathsSpec({ "/a": get({ parameters: [{ name: "p", in: "query", required: true, ...param }] }) }), "/a", { query: query.map(([key, value]) => ({ key, value })) })).join();
  const list = { schema: { type: "array", minItems: 2, items: { type: "integer" } } };
  assert.equal(run(list, [["p", "1"], ["p", "2"]]), "");
  assert.equal(run({ ...list, explode: false }, [["p", "1,2"]]), "");
  assert.match(run(list, [["p", "1"], ["p", "x"]]), /Type mismatch at request\.query\.p\[1\]/);
  assert.match(run(list, [["p", "1"]]), /fewer items/);
  assert.equal(run({ style: "deepObject", schema: { type: "object" } }, [["p[a]", "1"]]), "");
  assert.equal(run({ content: { "application/json": { schema: { type: "object" } } } }, [["p", "{}"]]), "");
  assert.equal(run({ schema: { type: "boolean" } }, [["p", "false"]]), "");
  assert.match(run({ schema: { type: "boolean" } }, [["p", "maybe"]]), /Type mismatch/);
  assert.match(run({ schema: { type: "integer" } }, [["p", ""]]), /Invalid type/);
  // OpenAPI says to ignore these: authentication is described elsewhere in the spec.
  assert.equal(run({ name: "Authorization", in: "header", schema: { type: "string" } }), "");
});

test("decimal multipleOf, such as prices", () => {
  for (const v of [19.99, 0.3, 1.1, 1234567.89, 4.35]) passes(field({ type: "number", multipleOf: 0.01 }), { v });
  fails(/not a multiple/, field({ type: "number", multipleOf: 0.01 }), { v: 19.999 });
  fails(/not a multiple/, field({ type: "integer", multipleOf: 5 }), { v: 12 });
});

test("text length and patterns with letters outside ASCII", () => {
  passes(field({ type: "string", maxLength: 1 }), { v: "\u{1F600}" });
  passes(field({ type: "string", pattern: "^\\p{L}+$" }), { v: "J\u00fcrgen" });
  fails(/pattern/, field({ type: "string", pattern: "^\\p{L}+$" }), { v: "a1" });
});

test("lists with a schema for each position", () => {
  const point = field({ type: "array", prefixItems: [{ type: "string" }, { type: "integer" }], items: { type: "boolean" } });
  passes(point, { v: ["a", 1, true] });
  passes(point, { v: ["a"] });
  fails(/v\[1\]/, point, { v: ["a", "b"] });
  fails(/v\[2\]/, point, { v: ["a", 1, 2] });
});

test("a oneOf, anyOf or not option that forbids extra fields does not match a value that has them", () => {
  const user = { type: "object", required: ["id"], properties: { id: { type: "integer" } } };
  const empty = { type: "object", additionalProperties: false };
  passes(field({ oneOf: [user, empty] }), { v: { id: 1 } });
  passes(field({ oneOf: [user, empty] }), { v: {} });
  passes(field({ not: empty }), { v: { id: 1 } });
  fails(/not validation failed/, field({ not: empty }), { v: {} });
  // Extra fields alone are a warning, as they are outside oneOf.
  for (const key of ["oneOf", "anyOf"]) {
    const result = check(field({ [key]: [{ ...user, additionalProperties: false }, { type: "string" }] }), { v: { id: 1, x: 1 } });
    assert.deepEqual([result.passed, result.warnings.map((w) => w.message)], [true, ["Additional property not in spec: x"]]);
  }
});
