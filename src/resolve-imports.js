import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { exportedFilterConstant } from './rules/unsafe-filter-text.js';

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js'];

function resolveFile(fromFile, specifier, root, aliases) {
  let base = null;
  if (specifier.startsWith('.')) base = path.resolve(path.dirname(fromFile), specifier);
  else {
    for (const [prefix, target] of Object.entries(aliases)) {
      if (specifier.startsWith(prefix)) base = path.resolve(root, target + specifier.slice(prefix.length));
    }
  }
  if (!base) return null;
  if (existsSync(base) && statSync(base).isFile()) return base;
  for (const ext of EXTENSIONS) if (existsSync(base + ext)) return base + ext;
  return null;
}

/**
 * The `importedConstant` callback for `no-unsafe-filter-text`: follows an
 * import (relative, or through a `paths` alias) to the file that defines it,
 * through re-exports, and says whether it is a plain string or `pgText(...)`
 * constant there.
 */
export function makeImportedConstant(fromFile, { root, paths = {}, filterModules } = {}) {
  const cache = new Map();
  function check(file, name, depth) {
    if (depth > 8) return false;
    const key = `${file}#${name}`;
    if (cache.has(key)) return cache.get(key);
    cache.set(key, false);
    const options = { filterModules, importedConstant: (specifier, imported) => follow(file, specifier, imported, depth + 1) };
    const result = exportedFilterConstant(readFileSync(file, 'utf8'), file, name, options);
    const answer =
      result === true ||
      (typeof result === 'object' && result.reexports.some((r) => follow(file, r.specifier, r.name, depth + 1)));
    cache.set(key, answer);
    return answer;
  }
  function follow(file, specifier, name, depth) {
    const target = resolveFile(file, specifier, root, paths);
    return target ? check(target, name, depth) : false;
  }
  return (specifier, name) => follow(fromFile, specifier, name, 0);
}
