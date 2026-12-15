import { readFileSync } from 'node:fs';
import { rules } from './rules/index.js';
import { sourceFiles } from './files.js';
import { makeImportedConstant } from './resolve-imports.js';

/**
 * Runs the enabled rules on one source text. `options` is a normalized config
 * (see `normalizeConfig`); `rules` there decides which run and at what level.
 * Returns `{ rule, severity, line, message }`, sorted by line.
 */
export function lintSource(source, filename, options = {}) {
  const levels = options.rules ?? {};
  const findings = [];
  for (const rule of rules) {
    const severity = levels[rule.id] ?? 'error';
    if (severity === 'off') continue;
    for (const finding of rule.check(source, filename, options)) {
      findings.push({ rule: rule.id, severity, line: finding.line, message: finding.message });
    }
  }
  return findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

/** Lints every source file the config includes: `{ file, rule, severity, line, message }`. */
export function lintFiles(config, paths = config.include) {
  const out = [];
  for (const file of sourceFiles(paths, { cwd: config.root, ignore: config.ignore })) {
    const options = {
      ...config,
      importedConstant: makeImportedConstant(file.absolute, config),
    };
    for (const finding of lintSource(readFileSync(file.absolute, 'utf8'), file.relative, options)) {
      out.push({ file: file.relative, ...finding });
    }
  }
  return out;
}
