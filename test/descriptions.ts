// The copied descriptions, read by the tests themselves and not by the generator that they check.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const api = fileURLToPath(new URL('../api', import.meta.url));

export interface Parameter {
  name: string;
  in: string;
  required?: boolean;
}
export interface Operation {
  operationId?: string;
  parameters?: Parameter[];
  requestBody?: { content: Record<string, unknown> };
  responses: Record<string, unknown>;
}
export type Description = { paths: Record<string, Record<string, unknown>> } & Record<string, unknown>;
export type Names = Record<string, Record<string, string>>;

export async function descriptions(): Promise<Record<string, Description>> {
  const found: Record<string, Description> = {};
  for (const name of await readdir(api)) {
    if (!name.endsWith('.yaml')) continue;
    found[name.slice(0, -'.yaml'.length)] = JSON.parse(await readFile(path.join(api, name), 'utf8')) as Description;
  }
  return found;
}

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];

/** Each operation with its line of names.json and all its parameters. */
export function operations(doc: Description) {
  return Object.entries(doc.paths).flatMap(([route, item]) =>
    METHODS.filter((method) => method in item).map((method) => {
      const operation = item[method] as Operation;
      const shared = (item['parameters'] ?? []) as Parameter[];
      return {
        method: method.toUpperCase(),
        line: `${method.toUpperCase()} ${route}`,
        operation,
        parameters: [...shared, ...(operation.parameters ?? [])],
      };
    }),
  );
}
