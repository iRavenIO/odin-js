// What the fake server of the shared scenarios answered, checked against the descriptions of the servers: those of the
// folder ODIN_SPECS (<product>/openapi.yaml, a workspace) where it is set, else the copies in api/.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Answer {
  method: string;
  path: string;
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

// The YAML parser and the validator that openapi-typescript itself brings.
const own = createRequire(import.meta.url);
const theirs = createRequire(createRequire(own.resolve('openapi-typescript')).resolve('@redocly/openapi-core'));
const { parseYaml } = createRequire(own.resolve('openapi-typescript'))('@redocly/openapi-core');
const Ajv = theirs('@redocly/ajv/dist/2020').default;

const loaded = new Map<string, { doc: any; ajv: any }>();
function description(product: string) {
  let found = loaded.get(product);
  if (!found) {
    const specs = process.env['ODIN_SPECS'];
    const file = specs ? path.join(specs, product, 'openapi.yaml') : fileURLToPath(new URL(`../api/${product}.yaml`, import.meta.url));
    const doc = parseYaml(readFileSync(file, 'utf8'));
    const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
    ajv.addSchema(doc, 'it');
    loaded.set(product, (found = { doc, ajv }));
  }
  return found;
}

const pointer = (part: string) => encodeURIComponent(part.replaceAll('~', '~0').replaceAll('/', '~1'));

/** What is wrong with the answers. Nothing, when each is described and agrees with its schema. */
export function wrong(answers: readonly Answer[]): string[] {
  const found: string[] = [];
  for (const { method, path: at, status, headers, body } of answers) {
    const told = `${method} ${at} ${status}`;
    const { doc, ajv } = description(at.split('/')[1]!);
    const parts = at.split('/');
    // The most literal template wins: `memory/recall` before `memory/{id}`.
    const template = Object.keys(doc.paths)
      .filter((one) => {
        const wanted = one.split('/');
        return wanted.length === parts.length && wanted.every((part, i) => part.startsWith('{') || part === parts[i]);
      })
      .sort((a, b) => a.split('{').length - b.split('{').length)[0];
    const operation = template === undefined ? undefined : doc.paths[template][method.toLowerCase()];
    if (!operation) {
      found.push(`${told}: no such route`);
      continue;
    }
    const code = String(status) in operation.responses ? String(status) : 'default';
    let response = operation.responses[code];
    let where = `#/paths/${pointer(template!)}/${method.toLowerCase()}/responses/${code}`;
    if (response?.$ref) {
      where = response.$ref;
      response = response.$ref.slice(2).split('/').reduce((value: any, key: string) => value[key], doc);
    }
    if (!response) {
      found.push(`${told}: the status is not described`);
      continue;
    }
    for (const name of Object.keys(response.headers ?? {})) {
      if (response.headers[name].required && !(name.toLowerCase() in headers)) found.push(`${told}: without ${name}`);
    }
    const type = response.content && Object.keys(response.content).find((one) => one.includes('json'));
    if (!type) {
      if (!response.content && body !== null) found.push(`${told}: a body where none is described`);
      continue;
    }
    const validate = ajv.compile({ $ref: `it${where}/content/${pointer(type)}/schema` });
    if (!validate(body)) found.push(`${told}: ${ajv.errorsText(validate.errors)}`);
  }
  return found;
}
