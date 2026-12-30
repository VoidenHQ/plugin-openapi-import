/**
 * Three-way merge of a JSON body. Works as text edits, so the user's
 * formatting, comments, large numbers and unquoted {{variables}} survive.
 */
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";

export type MergeLog = { changes: string[]; notes: string[] };

const isObject = (v: any): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const has = (o: any, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export const deepEqual = (a: any, b: any): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => has(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
};

/** Quote unquoted {{variables}} so the text parses; `unmask` puts them back. */
const mask = (text: string) => {
  const vars: string[] = [];
  let out = "";
  let i = 0;
  while (i < text.length) {
    // Strings and comments are copied as they are.
    const skip = /^(?:"(?:\\[\s\S]|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\/)/.exec(text.slice(i, i + 1) === '"' || text[i] === "/" ? text.slice(i) : "");
    if (skip) {
      out += skip[0];
      i += skip[0].length;
      continue;
    }
    const variable = text[i] === "{" && text[i + 1] === "{" ? /^\{\{[^{}\n]+\}\}/.exec(text.slice(i)) : null;
    if (variable) {
      out += `"@@VOIDEN_VAR_${vars.length}@@"`;
      vars.push(variable[0]);
      i += variable[0].length;
      continue;
    }
    out += text[i++];
  }
  return { text: out, unmask: (s: string) => s.replace(/"@@VOIDEN_VAR_(\d+)@@"/g, (_, n) => vars[Number(n)]) };
};

/** Parse JSON the way the editor accepts it. Undefined when it isn't valid. */
export const parseJson = (text: string): any => {
  const errors: ParseError[] = [];
  const value = parse(mask(text).text, errors, { allowTrailingComma: true });
  return errors.length ? undefined : value;
};

const show = (path: (string | number)[]) => path.join(".") || "whole body";

/** Returns undefined when one of the texts isn't JSON. `base` is undefined when there is no import record. */
export const mergeJsonText = (base: string | undefined, current: string, next: string): (MergeLog & { text: string }) | undefined => {
  const masked = mask(current);
  const cur = parseJson(current);
  const target = parseJson(next);
  const old = base === undefined ? undefined : parseJson(base);
  if (cur === undefined || target === undefined || (base !== undefined && old === undefined)) return undefined;

  const tracked = base !== undefined;
  const log: MergeLog = { changes: [], notes: [] };
  let text = masked.text;
  const edit = (path: (string | number)[], value: any) => {
    text = path.length
      ? applyEdits(text, modify(text, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } }))
      : JSON.stringify(value, null, 2);
  };

  const merge = (b: any, c: any, n: any, path: (string | number)[]) => {
    if (deepEqual(c, n)) return;

    if (isObject(c) && isObject(n) && (b === undefined || isObject(b))) {
      for (const key of Object.keys(n)) {
        const at = [...path, key];
        if (has(c, key)) {
          // In the spec now but not before, and the user already had it: theirs wins.
          if (b !== undefined && !has(b, key)) continue;
          merge(b?.[key], c[key], n[key], at);
        } else if (b === undefined || !has(b, key)) {
          edit(at, n[key]);
          log.changes.push(`+ body: ${show(at)}`);
        }
      }
      for (const key of Object.keys(c)) {
        if (has(n, key)) continue;
        const at = [...path, key];
        if (b === undefined) {
          log.notes.push(`Body field ${show(at)} is not in the spec`);
        } else if (has(b, key)) {
          if (deepEqual(b[key], c[key])) {
            edit(at, undefined);
            log.changes.push(`- body: ${show(at)}`);
          } else {
            log.notes.push(`Body field ${show(at)} was removed from the spec; kept because you changed it`);
          }
        }
      }
      return;
    }

    // The importer writes one sample item; apply its changes to every item the user has.
    const sample = (v: any) => Array.isArray(v) && v.length === 1 && isObject(v[0]);
    if (sample(n) && (b === undefined || sample(b)) && Array.isArray(c) && c.length && c.every(isObject)) {
      c.forEach((item, i) => merge(b?.[0], item, n[0], [...path, i]));
      return;
    }

    if (tracked && b !== undefined && deepEqual(b, n)) return;
    if (tracked && b !== undefined && deepEqual(b, c)) {
      edit(path, n);
      log.changes.push(`~ body: ${show(path)}`);
    } else if (tracked) {
      log.notes.push(`Kept your value for body field ${show(path)} (spec now: ${JSON.stringify(n)})`);
    } else if (!isGeneratedDate(c, n)) {
      log.notes.push(`Body field ${show(path)} differs from the spec (${JSON.stringify(n)})`);
    }
  };

  merge(old, cur, target, []);
  return { ...log, text: masked.unmask(text) };
};

/** Two date samples from different imports differ only by when they were generated. */
const isGeneratedDate = (a: any, b: any) => {
  const date = /^\d{4}-\d\d-\d\d(T[\d:.]+Z)?$/;
  return typeof a === "string" && typeof b === "string" && date.test(a) && date.test(b);
};
