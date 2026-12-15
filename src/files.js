import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_IGNORE = ['node_modules', '.git', '.next', 'dist', 'build', 'coverage'];
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION = /\.d\.[cm]?ts$/;

/** `**` and `*` globs, matched against a path relative to the working directory. */
export function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      out += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/**
 * Source files under `paths` (files or directories), skipping dependency and
 * build folders and declaration files. `ignore` holds globs relative to `cwd`.
 */
export function sourceFiles(paths, { cwd = process.cwd(), ignore = [] } = {}) {
  const ignored = ignore.map(globToRegExp);
  const out = [];
  const seen = new Set();
  const rel = (absolute) => path.relative(cwd, absolute).split(path.sep).join('/');
  function add(absolute) {
    const relative = rel(absolute);
    if (seen.has(relative) || ignored.some((re) => re.test(relative))) return;
    seen.add(relative);
    out.push({ absolute, relative });
  }
  function walk(dir) {
    for (const entry of readdirSync(dir).sort()) {
      const full = path.join(dir, entry);
      const stats = statSync(full);
      if (stats.isDirectory()) {
        if (DEFAULT_IGNORE.includes(entry) || ignored.some((re) => re.test(rel(full)))) continue;
        walk(full);
      } else if (SOURCE.test(entry) && !DECLARATION.test(entry)) {
        add(full);
      }
    }
  }
  for (const p of paths) {
    const absolute = path.resolve(cwd, p);
    if (statSync(absolute).isDirectory()) walk(absolute);
    else add(absolute);
  }
  return out;
}
