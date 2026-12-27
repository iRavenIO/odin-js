// Copies the openapi.yaml of each product at a release into api/, in the JSON form of YAML.
//   node scripts/copy-api.mjs <folder with the products' repositories> <target api folder> <release>
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const PRODUCTS = ['heimdall', 'odin', 'huginn', 'saga', 'muninn'];

// The YAML parser that openapi-typescript itself brings.
const own = createRequire(import.meta.url);
const theirs = createRequire(own.resolve('openapi-typescript'));
const { parseYaml } = theirs('@redocly/openapi-core');

const git = (folder, ...args) =>
  execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', maxBuffer: 100_000_000 });

async function copy(folders, target, release) {
  await mkdir(target, { recursive: true });
  for (const product of PRODUCTS) {
    // The text of the tag, so that nothing that is half done comes along.
    const text = git(path.join(folders, product), 'show', `refs/tags/${release}:openapi.yaml`);
    await writeFile(path.join(target, `${product}.yaml`), `${JSON.stringify(parseYaml(text), null, 2)}\n`);
    console.log(`copied ${product} ${release}`);
  }
  await writeFile(path.join(target, 'SOURCES'), PRODUCTS.map((product) => `${product} ${release}\n`).join(''));
}

const [folders, target, release, ...rest] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(release ?? '') || rest.length > 0) {
  console.error("use: node scripts/copy-api.mjs <folder with the products' repositories> <target api folder> <release>");
  process.exitCode = 2;
} else {
  await copy(path.resolve(folders), path.resolve(target), release);
}
