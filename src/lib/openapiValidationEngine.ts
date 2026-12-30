import type { ExtendedPluginContextExplicit } from '../plugin';
import type {
  OpenAPIValidation,
  OpenAPIValidationResult,
  OpenAPIValidationContext,
  ValidationError,
  ValidationWarning,
} from './pipelineHook';
import { load } from 'js-yaml';

function normalizeValidatedAgainst(data: any): { path: string; method: string; operationId?: string } {
  if (!data || typeof data !== 'object') {
    return {
      path: '/',
      method: 'GET',
      operationId: undefined,
    };
  }

  // If it's already in the correct format
  if ('path' in data && 'method' in data) {
    return {
      path: String(data.path || '/'),
      method: String(data.method || 'GET'),
      operationId: data.operationId,
    };
  }

  // If it's in the old {key, value, enabled} format
  if ('key' in data || 'value' in data) {
    console.warn('[OpenAPI Validation] Converting old format {key, value, enabled} to {path, method}', data);
    return {
      path: String(data.value || '/'),
      method: String(data.key || 'GET'),
      operationId: data.operationId,
    };
  }

  // Fallback
  return {
    path: '/',
    method: 'GET',
    operationId: undefined,
  };
}

/** Validates one request and its response against a spec that is already loaded. */
export function validateAgainstSpec(spec: any, context: OpenAPIValidationContext): OpenAPIValidationResult {
  const errors: ValidationError[] = [];
  const warnings: ValidationWarning[] = [];

  try {
    const operation = findOperation(spec, context);

    if (operation._notFound) {
      errors.push({
        type: 'schema',
        message: `No matching operation found for ${context.request.method} ${context.request.path} — spec defines: ${operation.availablePaths}`,
      });
      return {
        passed: false,
        errors,
        warnings,
        notInSpec: true,
        validatedAgainst: normalizeValidatedAgainst({
          path: context.request.path,
          method: context.request.method,
        }),
      };
    }

    // VALIDATE REQUEST
    validateRequestParameters(operation, context.request, spec, errors, warnings);
    validateRequestBody(operation, context.request, spec, errors, warnings);

    // VALIDATE RESPONSE
    validateStatusCode(operation, context.response.status, errors);
    validateContentType(operation, context.response, spec, warnings);
    validateResponseSchema(operation, context.response, spec, errors, warnings);
    validateResponseHeaders(operation, context.response, spec, errors, warnings);

    return {
      passed: errors.length === 0,
      errors,
      warnings,
      validatedAgainst: {
        path: operation.path,
        method: operation.method,
        operationId: operation.operationId,
      },
    };
  } catch (error: any) {
    console.error('[OpenAPI Validation] Validation error:', error);
    errors.push({
      type: 'schema',
      message: `Validation error: ${error.message || String(error)}`,
    });
    return { passed: false, errors, warnings, validatedAgainst: { path: '', method: '' } };
  }
}

export async function validateOpenAPI(
  validation: OpenAPIValidation,
  context: OpenAPIValidationContext,
  pluginContext: ExtendedPluginContextExplicit
): Promise<OpenAPIValidationResult> {
  const spec = await loadOpenAPISpec(validation, pluginContext);
  if (!spec) {
    return {
      passed: false,
      errors: [{ type: 'schema', message: 'Failed to load OpenAPI specification' }],
      warnings: [],
      validatedAgainst: normalizeValidatedAgainst({ path: '', method: '' }),
    };
  }
  return validateAgainstSpec(spec, context);
}

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

export interface SpecOperation {
  method: string;
  path: string;
  operationId?: string;
}

/** Every operation the spec describes, in the order it lists them. */
export function listOperations(spec: any): SpecOperation[] {
  return Object.entries<any>(spec?.paths ?? {}).flatMap(([path, rawItem]) => {
    const item = resolveSchema(rawItem, spec) ?? {};
    return Object.keys(item)
      .filter((key) => HTTP_METHODS.includes(key))
      .map((key) => ({ method: key.toUpperCase(), path, operationId: item[key]?.operationId }));
  });
}

/**
 * Load OpenAPI specification from file or URL
 */
async function loadOpenAPISpec(validation: OpenAPIValidation, pluginContext: ExtendedPluginContextExplicit): Promise<any> {
  if (!validation.specFilePath) {
    console.error('[OpenAPI Validation] No spec file path provided');
    return null;
  }

  try {
    const isUrl = /^https?:\/\//i.test(validation.specFilePath) || validation.isExternalSpec === 'true' || (validation as any).isExternalSpec === true;
    let content: string | null = null;

    if (isUrl) {
      const response = await fetch(validation.specFilePath);
      if (!response.ok) {
        throw new Error(`Failed to fetch spec from URL: ${response.status} ${response.statusText}`);
      }
      content = await response.text();
    } else {
      let finalPath = validation.specFilePath;

      // Resolve relative paths against active project root
      const isAbsolute = finalPath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(finalPath);
      if (!isAbsolute) {
        const projectRoot = await pluginContext.project?.getActiveProject?.();
        if (projectRoot) {
          const joined = await (window as any).electron?.utils?.pathJoin?.(projectRoot, finalPath);
          finalPath = joined ?? `${projectRoot.replace(/\\/g, '/').replace(/\/$/, '')}/${finalPath.replace(/\\/g, '/').replace(/^\//, '')}`;
        } else {
          console.warn('[OpenAPI Validation] No active project, cannot resolve relative path:', finalPath);
        }
      }

      content = await pluginContext.files?.read(finalPath) ?? null;
    }

    if (!content) {
      console.error('[OpenAPI Validation] File content is empty or could not be read:', validation.specFilePath);
      return null;
    }

    const isYaml = validation.specFilename?.endsWith('.yaml') ||
      validation.specFilename?.endsWith('.yml') ||
      validation.specFilePath.endsWith('.yaml') ||
      validation.specFilePath.endsWith('.yml');


    if (isYaml) {
      return parseYAML(content);
    } else {
      try {
        return JSON.parse(content);
      } catch (e) {
        // Try YAML if JSON fails, some specs might lack correct extensions
        console.warn('[OpenAPI Validation] Failed to parse as JSON, trying YAML fallback');
        return parseYAML(content);
      }
    }
  } catch (error: any) {
    console.error('[OpenAPI Validation] Failed to load spec:', error);
    return null;
  }
}

/**
 * Parse YAML content to JSON
 */
export function parseYAML(yamlContent: string): any {
  try {
    return load(yamlContent);
  } catch (error) {
    console.error("[OpenAPI Validation] Failed to parse YAML:", error);

    try {
      return JSON.parse(yamlContent);
    } catch {
      throw new Error(
        "Unable to parse content. Provide valid YAML or JSON. js-yaml failed, and JSON fallback also failed."
      );
    }
  }
}


/** The path prefix of each server, plus '' for an API served somewhere the spec doesn't list. */
function getBasePaths(servers: any): string[] {
  const basePaths = (Array.isArray(servers) ? servers : []).map((server) => {
    const url = String(server?.url ?? '').replace(/{([^}]+)}/g, (match, name) => server.variables?.[name]?.default ?? match);
    const path = url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/]*/i, '').split(/[?#]/)[0].replace(/\/+$/, '');
    return path.startsWith('/') ? path : '';
  });
  return [...new Set([...basePaths, ''])];
}

/** The path without the base path, or null when it is not under it. */
function removeBasePath(fullPath: string, basePath: string): string | null {
  if (!basePath) return fullPath;
  if (fullPath === basePath) return '/';
  return fullPath.startsWith(basePath + '/') ? fullPath.slice(basePath.length) : null;
}

/**
 * Find matching operation in OpenAPI spec
 */
function normalizeMatcher(p: string): string {
  // Ensure leading slash, strip trailing slash (except root)
  if (!p.startsWith('/')) p = '/' + p;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/** Matches a request path against a spec path, capturing each {parameter}. */
function buildPathRegex(specPath: string): RegExp {
  const pattern = specPath
    .split(/({[^}]+})/)
    .map((part) => {
      if (/^{[^}]+}$/.test(part)) return '([^/]+)';
      // A request path is percent-encoded; the spec's may not be.
      return encodeURI(part).replace(/%25/g, '%').replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${pattern}$`);
}

/** Sorts paths with fixed text before {parameters}: "/users/me", then "/users/{id}", then "/{a}/{b}". */
function pathOrder(specPath: string): string {
  return specPath.split('/').map((part) => (part.includes('{') ? (part.startsWith('{') && part.endsWith('}') ? '2' : '1') : '0')).join('');
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function findOperation(spec: any, context: OpenAPIValidationContext): any {
  const paths = spec.paths || {};
  const method = context.request.method.toLowerCase();

  let targetPath = String(context.request.path || '/');

  // Prefer extracting pathname from the full URL when available
  if (context.request.url && context.request.url.startsWith('http')) {
    try {
      targetPath = new URL(context.request.url).pathname;
    } catch {
      // fall back to context.request.path
    }
  }

  // Strip query string if it leaked into the path
  if (targetPath.includes('?')) targetPath = targetPath.split('?')[0];

  const matches: { path: string; order: string; item: any; values: string[] }[] = [];
  for (const [path, rawItem] of Object.entries<any>(paths)) {
    const item = resolveSchema(rawItem, spec);
    const operation = item?.[method];
    if (!operation) continue;

    const regex = buildPathRegex(normalizeMatcher(path));
    const basePaths = getBasePaths(operation.servers ?? item.servers ?? spec.servers);
    for (const [index, basePath] of basePaths.entries()) {
      const requestPath = removeBasePath(targetPath, basePath);
      const match = requestPath === null ? null : regex.exec(normalizeMatcher(requestPath));
      if (!match) continue;
      // A path under one of the servers beats one that only matches without a server.
      const rank = basePath || index < basePaths.length - 1 ? '0' : '1';
      matches.push({ path, order: rank + pathOrder(path), item, values: match.slice(1) });
      break;
    }
  }

  const [best] = matches.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  if (!best) return { _notFound: true, availablePaths: Object.keys(paths).join(', ') || '(none)' };

  const operation = best.item[method];
  const names = [...best.path.matchAll(/{([^}]+)}/g)].map((match) => match[1]);
  return {
    path: best.path,
    method: method.toUpperCase(),
    operationId: operation.operationId,
    spec: operation,
    parameters: mergeParameters(best.item.parameters, operation.parameters, spec),
    pathValues: new Map(names.map((name, index) => [name, safeDecode(best.values[index])])),
  };
}

/** An operation's parameters: those of its path, unless the operation declares the same one itself. */
function mergeParameters(fromPath: any, fromOperation: any, spec: any): any[] {
  const byKey = new Map<string, any>();
  for (const raw of [...(fromPath ?? []), ...(fromOperation ?? [])]) {
    const param = resolveSchema(raw, spec);
    byKey.set(`${param?.in} ${param?.name}`, param);
  }
  return [...byKey.values()].filter((param) => param?.name && param?.in);
}

/** The spec's description of a response with this status, or undefined. */
function findResponse(operation: any, status: number, spec: any): any {
  const responses = operation.spec.responses || {};
  const code = String(status);
  return resolveSchema(
    responses[code] || responses[code[0] + 'XX'] || responses[code[0] + 'xx'] || responses.default,
    spec,
  );
}

/**
 * Resolve schema references ($ref)
 */
function resolveSchema(schema: any, spec: any): any {
  const seen = new Set<string>();
  while (typeof schema?.$ref === 'string' && !seen.has(schema.$ref)) {
    seen.add(schema.$ref);
    if (!schema.$ref.startsWith('#/')) return schema;

    let resolved = spec;
    for (const part of schema.$ref.slice(2).split('/')) {
      // "/" and "~" in a name are written as "~1" and "~0".
      resolved = resolved?.[safeDecode(part).replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    if (!resolved) return schema;
    schema = resolved;
  }
  return schema;
}

/** A schema's types: OpenAPI 3.1 allows a list, such as ["string", "null"]. */
function schemaTypes(schema: any): string[] {
  return schema.type === undefined ? [] : [].concat(schema.type);
}

/**
 * UNIFIED VALIDATION FUNCTION - Works for all data types
 * This validates ANY value against ANY schema with ALL validations applied
 */
function validateUnified(
  schema: any,
  data: any,
  path: string,
  spec: any,
  errors: ValidationError[],
  warnings: ValidationWarning[]
): void {
  const resolved = resolveSchema(schema, spec);
  if (!resolved || typeof resolved !== 'object') return;

  // A schema that leads back to itself for the same value adds nothing to check.
  const paths = inProgress.get(resolved) ?? new Set<string>();
  if (paths.has(path)) return;
  inProgress.set(resolved, paths.add(path));
  try {
    validateValue(resolved, data, path, spec, errors, warnings);
  } finally {
    paths.delete(path);
  }
}

/** The values each schema is being checked against right now, by path. */
const inProgress = new WeakMap<object, Set<string>>();

/** Unicode patterns such as \p{L} need the "u" flag, which refuses some older patterns. */
function toRegExp(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'u');
  } catch {
    return new RegExp(pattern);
  }
}

function matchesPattern(pattern: string, text: string): boolean {
  try {
    return toRegExp(pattern).test(text);
  } catch {
    return false;
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameValue((a as any)[key], (b as any)[key]));
}

/** Whether a value matches, or the warnings about extra fields when those are all that keeps it from matching. */
type SchemaMatch = boolean | ValidationWarning[];

function matchSchema(schema: any, data: any, path: string, spec: any): SchemaMatch {
  const errors: ValidationError[] = [];
  const warnings: ValidationWarning[] = [];
  validateUnified(schema, data, path, spec, errors, warnings);
  if (errors.length > 0) return false;
  const extraFields = warnings.filter(({ type }) => type === 'extra-field');
  return extraFields.length > 0 ? extraFields : true;
}

function validateValue(
  schema: any,
  data: any,
  path: string,
  spec: any,
  errors: ValidationError[],
  warnings: ValidationWarning[]
): void {
  if (schema.$ref) {
    warnings.push({ type: 'missing-field', message: `Could not resolve $ref: ${schema.$ref}, so ${path} was not checked`, path });
    return;
  }

  const types = schemaTypes(schema);

  // Handle null
  if (data === null) {
    if (schema.nullable === true || types.includes('null') || schema.enum?.includes(null) || schema.const === null) {
      return; // null is allowed
    }
    if (types.length > 0 || schema.enum || schema.const !== undefined) {
      errors.push({
        type: 'schema',
        message: `Value is null but schema does not allow nullable at ${path}`,
        path,
        expected: 'non-null value',
        actual: null,
      });
      return;
    }
  }

  // Handle undefined
  if (data === undefined) {
    return; // handled by required validation
  }

  // Handle oneOf (exactly one schema must match) and anyOf (at least one)
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    if (!Array.isArray(schema[keyword])) continue;
    const matches = schema[keyword].map((subSchema: any) => matchSchema(subSchema, data, path, spec));
    const matchCount = matches.filter((match: SchemaMatch) => match === true).length;
    if (keyword === 'oneOf' ? matchCount === 1 : matchCount > 0) continue;

    const nearMatch = matches.find((match: SchemaMatch) => Array.isArray(match));
    if (matchCount === 0 && nearMatch) {
      warnings.push(...nearMatch);
      continue;
    }
    errors.push({
      type: 'schema',
      message: `${keyword} validation failed at ${path}: ${keyword === 'oneOf' ? `matched ${matchCount} schemas (expected exactly 1)` : 'no schemas matched'}`,
      path,
      expected: keyword === 'oneOf' ? 'exactly one schema match' : 'at least one schema match',
      actual: matchCount === 0 ? 'no matches' : `${matchCount} matches`,
    });
  }

  // Handle allOf - all schemas must match
  if (schema.allOf && Array.isArray(schema.allOf)) {
    for (const subSchema of schema.allOf) {
      validateUnified(subSchema, data, path, spec, errors, warnings);
    }
  }

  // Handle not - must not match schema
  if (schema.not) {
    if (matchSchema(schema.not, data, path, spec) === true) {
      errors.push({
        type: 'schema',
        message: `not validation failed at ${path}: data matched forbidden schema`,
        path,
        expected: 'not to match schema',
        actual: 'matched',
      });
    }
  }

  // The checks below are about a value; null has none left.
  if (data === null) {
    return;
  }

  // Determine actual type
  let actualType = Array.isArray(data) ? 'array' : typeof data;

  // Type validation
  if (types.length > 0) {
    const matches = types.some((type) => type === actualType || (type === 'integer' && actualType === 'number'));

    if (!matches) {
      errors.push({
        type: 'schema',
        message: `Type mismatch at ${path}`,
        path,
        expected: schema.type,
        actual: actualType,
      });
      return; // Stop further validation if type is wrong
    }
  }

  // Enum validation - applies to ALL types
  if (schema.enum && !schema.enum.some((value: unknown) => sameValue(value, data))) {
    errors.push({
      type: 'schema',
      message: `Value not in enum at ${path}`,
      path,
      expected: schema.enum,
      actual: data,
    });
  }

  // Const validation - applies to ALL types
  if (schema.const !== undefined && !sameValue(data, schema.const)) {
    errors.push({
      type: 'schema',
      message: `Value does not match const at ${path}`,
      path,
      expected: schema.const,
      actual: data,
    });
  }

  // STRING VALIDATIONS
  if (actualType === 'string') {
    const strValue = data as string;
    const length = [...strValue].length; // characters: an emoji counts as one

    // minLength
    if (schema.minLength !== undefined && length < schema.minLength) {
      errors.push({
        type: 'schema',
        message: `String is shorter than minimum length at ${path}`,
        path,
        expected: `>= ${schema.minLength} characters`,
        actual: `${length} characters`,
      });
    }

    // maxLength
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      errors.push({
        type: 'schema',
        message: `String is longer than maximum length at ${path}`,
        path,
        expected: `<= ${schema.maxLength} characters`,
        actual: `${length} characters`,
      });
    }

    // Pattern (regex)
    if (schema.pattern) {
      try {
        const regex = toRegExp(schema.pattern);
        if (!regex.test(strValue)) {
          errors.push({
            type: 'schema',
            message: `String does not match pattern at ${path}`,
            path,
            expected: schema.pattern,
            actual: strValue,
          });
        }
      } catch (e) {
        console.warn(`[OpenAPI Validation] Invalid regex pattern: ${schema.pattern}`);
      }
    }

    // Format validation
    if (schema.format) {
      validateFormat(schema.format, strValue, path, warnings);
    }
  }

  // NUMBER/INTEGER VALIDATIONS
  if (actualType === 'number') {
    const numValue = data as number;

    // Integer check
    if (types.includes('integer') && !types.includes('number') && !Number.isInteger(numValue)) {
      errors.push({
        type: 'schema',
        message: `Value is not an integer at ${path}`,
        path,
        expected: 'integer',
        actual: numValue,
      });
    }

    // minimum
    if (schema.minimum !== undefined && numValue < schema.minimum) {
      errors.push({
        type: 'schema',
        message: `Number below minimum at ${path}`,
        path,
        expected: `>= ${schema.minimum}`,
        actual: numValue,
      });
    }

    // maximum
    if (schema.maximum !== undefined && numValue > schema.maximum) {
      errors.push({
        type: 'schema',
        message: `Number above maximum at ${path}`,
        path,
        expected: `<= ${schema.maximum}`,
        actual: numValue,
      });
    }

    // exclusiveMinimum
    if (schema.exclusiveMinimum !== undefined) {
      const isExclusive = typeof schema.exclusiveMinimum === 'boolean' ? schema.exclusiveMinimum : true;
      const minValue = typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum : schema.minimum;

      if (isExclusive && minValue !== undefined && numValue <= minValue) {
        errors.push({
          type: 'schema',
          message: `Number not above exclusive minimum at ${path}`,
          path,
          expected: `> ${minValue}`,
          actual: numValue,
        });
      }
    }

    // exclusiveMaximum
    if (schema.exclusiveMaximum !== undefined) {
      const isExclusive = typeof schema.exclusiveMaximum === 'boolean' ? schema.exclusiveMaximum : true;
      const maxValue = typeof schema.exclusiveMaximum === 'number' ? schema.exclusiveMaximum : schema.maximum;

      if (isExclusive && maxValue !== undefined && numValue >= maxValue) {
        errors.push({
          type: 'schema',
          message: `Number not below exclusive maximum at ${path}`,
          path,
          expected: `< ${maxValue}`,
          actual: numValue,
        });
      }
    }

    // multipleOf
    if (schema.multipleOf !== undefined) {
      // 19.99 / 0.01 is 1998.9999999999998, so allow for rounding.
      const quotient = numValue / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9 * Math.max(1, Math.abs(quotient))) {
        errors.push({
          type: 'schema',
          message: `Number is not a multiple of ${schema.multipleOf} at ${path}`,
          path,
          expected: `multiple of ${schema.multipleOf}`,
          actual: numValue,
        });
      }
    }
  }

  // ARRAY VALIDATIONS
  if (actualType === 'array') {
    const arrValue = data as any[];

    // minItems
    if (schema.minItems !== undefined && arrValue.length < schema.minItems) {
      errors.push({
        type: 'schema',
        message: `Array has fewer items than minimum at ${path}`,
        path,
        expected: `>= ${schema.minItems} items`,
        actual: `${arrValue.length} items`,
      });
    }

    // maxItems
    if (schema.maxItems !== undefined && arrValue.length > schema.maxItems) {
      errors.push({
        type: 'schema',
        message: `Array has more items than maximum at ${path}`,
        path,
        expected: `<= ${schema.maxItems} items`,
        actual: `${arrValue.length} items`,
      });
    }

    // uniqueItems
    if (schema.uniqueItems === true) {
      const seen = new Set();
      const duplicates: number[] = [];

      arrValue.forEach((item, index) => {
        const serialized = JSON.stringify(item);
        if (seen.has(serialized)) {
          duplicates.push(index);
        }
        seen.add(serialized);
      });

      if (duplicates.length > 0) {
        errors.push({
          type: 'schema',
          message: `Array contains duplicate items at indices: ${duplicates.join(', ')}`,
          path,
          expected: 'unique items',
          actual: 'duplicate items found',
        });
      }
    }

    // Validate array items
    const prefixItems: any[] = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
    arrValue.forEach((item, index) => {
      validateUnified(prefixItems[index] ?? schema.items, item, `${path}[${index}]`, spec, errors, warnings);
    });

    // Contains validation - at least one item must match
    if (schema.contains) {
      let matchFound = false;

      for (let i = 0; i < arrValue.length; i++) {
        const tempErrors: ValidationError[] = [];
        const tempWarnings: ValidationWarning[] = [];
        validateUnified(schema.contains, arrValue[i], `${path}[${i}]`, spec, tempErrors, tempWarnings);

        if (tempErrors.length === 0) {
          matchFound = true;
          break;
        }
      }

      if (!matchFound) {
        errors.push({
          type: 'schema',
          message: `Array does not contain any item matching the "contains" schema at ${path}`,
          path,
          expected: 'at least one matching item',
          actual: 'no matching items',
        });
      }
    }
  }

  // OBJECT VALIDATIONS
  if (actualType === 'object') {
    const objValue = data as Record<string, any>;

    // Required properties
    if (schema.required && Array.isArray(schema.required)) {
      for (const requiredProp of schema.required) {
        // A readOnly field is only sent by the server, a writeOnly one only by the client.
        const propSchema = resolveSchema(schema.properties?.[requiredProp], spec);
        if (path.startsWith('request.') ? propSchema?.readOnly : propSchema?.writeOnly) continue;

        if (!Object.hasOwn(objValue, requiredProp)) {
          errors.push({
            type: 'schema',
            message: `Missing required property: ${requiredProp}`,
            path: path ? `${path}.${requiredProp}` : requiredProp,
            expected: 'required',
            actual: 'undefined',
          });
        }
      }
    }

    // Validate properties
    if (schema.properties) {
      for (const [propName, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(objValue, propName)) {
          const propPath = path ? `${path}.${propName}` : propName;
          validateUnified(propSchema, objValue[propName], propPath, spec, errors, warnings);
        }
      }
    }

    // additionalProperties
    if (schema.additionalProperties === false || typeof schema.additionalProperties === 'object') {
      const patterns = Object.keys(schema.patternProperties ?? {});
      for (const key of Object.keys(objValue)) {
        if (Object.hasOwn(schema.properties ?? {}, key) || patterns.some((pattern) => matchesPattern(pattern, key))) continue;
        const propPath = path ? `${path}.${key}` : key;
        if (schema.additionalProperties === false) {
          warnings.push({ type: 'extra-field', message: `Additional property not in spec: ${key}`, path: propPath });
        } else {
          validateUnified(schema.additionalProperties, objValue[key], propPath, spec, errors, warnings);
        }
      }
    }

    // minProperties
    const propCount = Object.keys(objValue).length;

    if (schema.minProperties !== undefined && propCount < schema.minProperties) {
      errors.push({
        type: 'schema',
        message: `Object has fewer properties than minimum at ${path}`,
        path,
        expected: `>= ${schema.minProperties} properties`,
        actual: `${propCount} properties`,
      });
    }

    // maxProperties
    if (schema.maxProperties !== undefined && propCount > schema.maxProperties) {
      errors.push({
        type: 'schema',
        message: `Object has more properties than maximum at ${path}`,
        path,
        expected: `<= ${schema.maxProperties} properties`,
        actual: `${propCount} properties`,
      });
    }

    // patternProperties validation
    if (schema.patternProperties) {
      for (const [pattern, propSchema] of Object.entries(schema.patternProperties)) {
        try {
          const regex = toRegExp(pattern);
          for (const [key, value] of Object.entries(objValue)) {
            if (regex.test(key)) {
              const propPath = path ? `${path}.${key}` : key;
              validateUnified(propSchema, value, propPath, spec, errors, warnings);
            }
          }
        } catch (e) {
          console.warn(`[OpenAPI Validation] Invalid regex in patternProperties: ${pattern}`);
        }
      }
    }
  }

  // BOOLEAN VALIDATIONS (mainly just type and enum, handled above)
  // No additional validations needed for booleans
}

/**
 * Validate string format
 */
function validateFormat(format: string, value: string, path: string, warnings: ValidationWarning[]): void {
  const formatPatterns: Record<string, RegExp> = {
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    uri: /^https?:\/\/.+/,
    'uri-reference': /^(?:[a-z][a-z0-9+.-]*:)?(?:\/\/)?[^\s]*$/i,
    url: /^https?:\/\/.+/,
    uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    date: /^\d{4}-\d{2}-\d{2}$/,
    'date-time': /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
    time: /^\d{2}:\d{2}:\d{2}/,
    hostname: /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i,
    ipv4: /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/,
    ipv6: /^(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$/,
    byte: /^[A-Za-z0-9+/]+=*$/,
  };

  const pattern = formatPatterns[format];
  if (pattern && !pattern.test(value)) {
    warnings.push({
      type: 'missing-field',
      message: `Invalid format "${format}" at ${path}`,
      path,
    });
  }
}

/**
 * Validate request body against schema
 */
function validateRequestBody(
  operation: any,
  request: any,
  spec: any,
  errors: ValidationError[],
  warnings: ValidationWarning[]
): void {
  const requestBody = resolveSchema(operation.spec.requestBody, spec);

  if (!requestBody) {
    return;
  }

  // {} is what the app passes when there is no body, but it is also a JSON body.
  const bodyIsEmpty = !request.body ||
    (!/json/i.test(request.contentType ?? '') && typeof request.body === 'object' && !Array.isArray(request.body) && Object.keys(request.body).length === 0);

  if (requestBody.required && bodyIsEmpty) {
    errors.push({
      type: 'schema',
      message: 'Request body is required but not provided',
      path: 'request.body',
      expected: 'required',
      actual: 'undefined',
    });
    return;
  }

  if (!request.body) {
    return;
  }

  const content = requestBody.content;
  if (!content) {
    return;
  }

  const contentType = request.contentType?.split(';')[0].trim() || 'application/json';

  const mediaTypeSpec =
    content[contentType] ||
    content['application/json'] ||
    Object.values(content)[0];

  if (!mediaTypeSpec || !mediaTypeSpec.schema) {
    return;
  }

  const schema = resolveSchema(mediaTypeSpec.schema, spec);

  // Only a JSON body has the types a schema describes: a form sends everything as text, a file as bytes
  if (schema.format === 'binary' || !/json/i.test(contentType)) {
    return;
  }

  validateUnified(schema, request.body, 'request.body', spec, errors, warnings);
}

/** OpenAPI describes these outside `parameters` and says to ignore them there. */
const IGNORED_HEADERS = ['accept', 'content-type', 'authorization'];

/** A parameter or header as the type its schema asks for. It stays text when it isn't one. */
function fromText(text: string, schema: any): any {
  const types = schemaTypes(schema ?? {});
  if (types.includes('string')) return text;
  if ((types.includes('number') || types.includes('integer')) && text.trim() !== '' && !Number.isNaN(Number(text))) return Number(text);
  if (types.includes('boolean') && ['true', '1'].includes(text)) return true;
  if (types.includes('boolean') && ['false', '0'].includes(text)) return false;
  return text;
}

/**
 * Validate request parameters (headers, query, path)
 */
function validateRequestParameters(
  operation: any,
  request: any,
  spec: any,
  errors: ValidationError[],
  warnings: ValidationWarning[]
): void {
  const parameters = operation.parameters;

  if (parameters.length === 0) {
    return;
  }


  // Extract actual values
  const headerMap = new Map(
    (request.headers || []).map((h: any) => [h.key.toLowerCase(), h.value])
  );

  // A list is usually sent as ids=1&ids=2, so a name can have several values.
  const queryMap = new Map<string, string[]>();
  for (const { key, value } of Array.isArray(request.query) ? request.query : []) {
    queryMap.set(key, [...(queryMap.get(key) ?? []), value]);
  }

  // Validate each parameter
  for (const param of parameters) {
    const paramLocation = param.in; // 'header', 'query', 'path', 'cookie'
    const paramName = param.name;
    if (paramLocation === 'header' && IGNORED_HEADERS.includes(paramName.toLowerCase())) continue;
    // An object is spread over parameters of its own (p[a]=1, or a=1), which are not put back together here.
    if (paramLocation === 'query' && schemaTypes(resolveSchema(param.schema, spec) ?? {}).includes('object')) continue;
    const isRequired = param.required === true || paramLocation === 'path'; // path params always required

    let actualValue: any;
    let basePath: string;

    // Get actual value based on location
    if (paramLocation === 'header') {
      actualValue = headerMap.get(paramName.toLowerCase());
      basePath = `request.headers.${paramName}`;
    } else if (paramLocation === 'query') {
      const values = queryMap.get(paramName);
      actualValue = values && values.length > 1 ? values : values?.[0];
      basePath = `request.query.${paramName}`;
    } else if (paramLocation === 'path') {
      actualValue = operation.pathValues.get(paramName);
      basePath = `request.path.${paramName}`;
    } else {
      continue; // Skip unsupported locations like 'cookie'
    }

    // Check if required parameter is missing
    if (isRequired && actualValue === undefined) {
      errors.push({
        type: 'schema',
        message: `Missing required ${paramLocation} parameter: ${paramName}`,
        path: basePath,
        expected: 'required',
        actual: 'undefined',
      });
      continue;
    }

    // If parameter doesn't exist and isn't required, skip validation
    if (actualValue === undefined) {
      continue;
    }

    // Type coercion for parameters (they come as strings)
    let coercedValue: any = actualValue;

    if (param.schema) {
      const schema = resolveSchema(param.schema, spec);
      const types = schemaTypes(schema);

      coercedValue = types.includes('array')
        ? (Array.isArray(actualValue) ? actualValue : String(actualValue).split(',')).map((item: string) => fromText(item, resolveSchema(schema.items, spec)))
        : fromText(Array.isArray(actualValue) ? actualValue[actualValue.length - 1] : actualValue, schema);
      if (typeof coercedValue === 'string' && !types.includes('string') && (types.includes('number') || types.includes('integer'))) {
        errors.push({
          type: 'schema',
          message: `Invalid type for ${paramLocation} parameter: ${paramName}`,
          path: basePath,
          expected: schema.type,
          actual: 'string (non-numeric)',
        });
        continue;
      }

      // Now validate using unified function
      validateUnified(schema, coercedValue, basePath, spec, errors, warnings);
    }

    // Deprecated warning
    if (param.deprecated === true) {
      warnings.push({
        type: 'deprecated',
        message: `${paramLocation} parameter is deprecated: ${paramName}`,
        path: basePath,
      });
    }
  }

  // Check for extra parameters not in spec
  const definedHeaders = new Set(
    parameters.filter((p: any) => p.in === 'header').map((p: any) => p.name.toLowerCase())
  );
  const definedQueries = new Set(
    parameters.filter((p: any) => p.in === 'query').map((p: any) => p.name)
  );
  const skipHeaders = [...IGNORED_HEADERS, 'host', 'user-agent', 'accept-encoding', 'connection', 'content-length'];
  for (const [headerName] of headerMap) {
    if (!skipHeaders.includes(headerName as string) && !definedHeaders.has(headerName)) {
      warnings.push({
        type: 'extra-field',
        message: `Request header not defined in spec: ${headerName}`,
        path: `request.headers.${headerName}`,
      });
    }
  }

  for (const [queryName] of queryMap) {
    if (!definedQueries.has(queryName) && !definedQueries.has(queryName.split('[')[0])) {
      warnings.push({
        type: 'extra-field',
        message: `Query parameter not defined in spec: ${queryName}`,
        path: `request.query.${queryName}`,
      });
    }
  }
}

/**
 * Validate response status code
 */
function validateStatusCode(
  operation: any,
  actualStatus: number,
  errors: ValidationError[]
): void {
  const responses = operation.spec.responses || {};

  // Guard against missing or invalid status
  if (!actualStatus || isNaN(actualStatus)) {
    return;
  }

  const statusStr = String(actualStatus);

  if (responses[statusStr]) {
    return;
  }

  // OpenAPI allows both uppercase (2XX) and lowercase (2xx) wildcards
  const firstDigit = statusStr[0];
  if (responses[firstDigit + 'XX'] || responses[firstDigit + 'xx']) {
    return;
  }

  if (responses.default) {
    return;
  }

  const expectedCodes = Object.keys(responses).join(', ');
  errors.push({
    type: 'status',
    message: `Status code ${actualStatus} not defined in OpenAPI spec`,
    expected: expectedCodes,
    actual: actualStatus,
  });
}

/**
 * Validate response content type
 */
function validateContentType(
  operation: any,
  response: any,
  spec: any,
  warnings: ValidationWarning[]
): void {
  const responseSpec = findResponse(operation, response.status, spec);

  if (!responseSpec || !responseSpec.content) {
    return;
  }

  const actualContentType = response.contentType || '';
  // Nothing to check if the response didn't send a content-type
  if (!actualContentType) return;

  const cleanActual = actualContentType.split(';')[0].trim().toLowerCase();
  const definedContentTypes = Object.keys(responseSpec.content);

  const matches = definedContentTypes.some((ct: string) => {
    const cleanDefined = ct.split(';')[0].trim().toLowerCase();
    // Exact match, or wildcard (* / */*)
    return cleanDefined === '*/*' || cleanDefined === cleanActual ||
      (cleanDefined.endsWith('/*') && cleanActual.startsWith(cleanDefined.slice(0, -1)));
  });

  if (!matches) {
    warnings.push({
      type: 'extra-field',
      message: `Content-Type "${actualContentType}" not defined in spec. Expected one of: ${definedContentTypes.join(', ')}`,
      path: 'response.contentType',
    });
  }
}

/**
 * Validate response body against schema
 */
function validateResponseSchema(
  operation: any,
  response: any,
  spec: any,
  errors: ValidationError[],
  warnings: ValidationWarning[]
): void {
  const responseSpec = findResponse(operation, response.status, spec);

  if (responseSpec?.$ref) {
    warnings.push({ type: 'missing-field', message: `Could not resolve $ref: ${responseSpec.$ref}, so the response was not checked`, path: 'response' });
    return;
  }

  if (!responseSpec || !responseSpec.content) {
    return;
  }

  const contentType = response.contentType?.split(';')[0].trim() || 'application/json';

  const mediaTypeSpec =
    responseSpec.content[contentType] ||
    responseSpec.content['application/json'] ||
    Object.values(responseSpec.content)[0];

  if (!mediaTypeSpec || !mediaTypeSpec.schema) {
    return;
  }

  if (response.body === null || response.body === undefined) {
    warnings.push({ type: 'missing-field', message: 'The response has no body, but the spec describes one', path: 'response.body' });
    return;
  }

  const schema = resolveSchema(mediaTypeSpec.schema, spec);

  // Binary responses can't be schema-validated
  if (schema.format === 'binary' || contentType === 'application/octet-stream' || ArrayBuffer.isView(response.body)) {
    return;
  }

  validateUnified(schema, response.body, 'response.body', spec, errors, warnings);
}

/**
 * Validate response headers against spec
 */
function validateResponseHeaders(
  operation: any,
  response: any,
  spec: any,
  errors: ValidationError[],
  warnings: ValidationWarning[]
): void {
  const responseSpec = findResponse(operation, response.status, spec);

  if (!responseSpec || !responseSpec.headers) {
    return;
  }


  const headerMap = new Map(
    (response.headers || []).map((h: any) => [h.key.toLowerCase(), h.value])
  );

  // Validate each defined header
  for (const [headerName, rawHeaderSpec] of Object.entries(responseSpec.headers)) {
    if (!rawHeaderSpec || typeof rawHeaderSpec !== 'object') continue;

    // Resolve $ref if the header spec is a reference
    const headerSpec: any = (rawHeaderSpec as any).$ref
      ? resolveSchema(rawHeaderSpec, spec)
      : rawHeaderSpec;

    if (!headerSpec || typeof headerSpec !== 'object') continue;

    const headerNameLower = headerName.toLowerCase();
    const isRequired = (headerSpec as any).required === true;
    const actualValue = headerMap.get(headerNameLower);
    const basePath = `response.headers.${headerName}`;

    // Check if required header is missing
    if (isRequired && actualValue === undefined) {
      errors.push({
        type: 'header',
        message: `Missing required response header: ${headerName}`,
        path: basePath,
        expected: 'required',
        actual: 'undefined',
      });
      continue;
    }

    // If header exists, validate its schema
    if (actualValue !== undefined && (headerSpec as any).schema) {
      const schema = resolveSchema((headerSpec as any).schema, spec);

      // Header values are always text
      const coercedValue = fromText(actualValue as string, schema);
      if (typeof coercedValue === 'string' && !schemaTypes(schema).includes('string') && /number|integer/.test(String(schema.type))) {
        errors.push({
          type: 'header',
          message: `Invalid type for response header: ${headerName}`,
          path: basePath,
          expected: schema.type,
          actual: 'string (non-numeric)',
        });
        continue;
      }

      validateUnified(schema, coercedValue, basePath, spec, errors, warnings);
    }

    // Deprecated warning
    if ((headerSpec as any).deprecated === true) {
      warnings.push({
        type: 'deprecated',
        message: `Response header is deprecated: ${headerName}`,
        path: basePath,
      });
    }
  }
}