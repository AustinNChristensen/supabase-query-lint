/**
 * The rules as an ESLint plugin. Each rule re-parses the file with the
 * TypeScript compiler, so it works with any parser ESLint is set up with and
 * needs no type information.
 *
 *     // eslint.config.js
 *     import supabaseQueryLint from 'supabase-query-lint/eslint';
 *     export default [supabaseQueryLint.configs.recommended];
 *
 * Rule options are the config file's settings (`maxRows`, `tenantColumn`,
 * `tenantTables`, `fanOutThreshold`, `filterModules`, `uniqueKeys`, ...),
 * set per rule or shared through `settings["supabase-query-lint"]`.
 * `typesFile` is read relative to ESLint's working directory.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { rules } from './rules/index.js';
import { tablesWithColumn } from './rules/tenant-filter.js';
import { makeImportedConstant } from './resolve-imports.js';
import { PACKAGE_NAME } from './name.js';

const typesCache = new Map();

function optionsFor(context) {
  const shared = context.settings?.[PACKAGE_NAME] ?? {};
  const own = context.options?.[0] ?? {};
  const options = { ...shared, ...own };
  const cwd = context.cwd ?? process.cwd();
  if (options.tenantColumn && !options.tenantTables && options.typesFile) {
    const key = `${path.resolve(cwd, options.typesFile)}#${options.tenantColumn}`;
    if (!typesCache.has(key)) {
      typesCache.set(key, tablesWithColumn(readFileSync(path.resolve(cwd, options.typesFile), 'utf8'), options.tenantColumn));
    }
    options.tenantTables = typesCache.get(key);
  }
  options.root = cwd;
  return options;
}

function eslintRule(rule) {
  return {
    meta: {
      type: 'problem',
      docs: { description: rule.description },
      schema: [{ type: 'object', additionalProperties: true }],
    },
    create(context) {
      return {
        'Program:exit'(node) {
          const sourceCode = context.sourceCode ?? context.getSourceCode();
          const filename = context.filename ?? context.getFilename();
          const options = optionsFor(context);
          options.importedConstant = makeImportedConstant(path.resolve(options.root, filename), options);
          for (const finding of rule.check(sourceCode.text, filename, options)) {
            const line = Math.min(Math.max(finding.line, 1), sourceCode.lines.length);
            context.report({
              node,
              loc: { start: { line, column: 0 }, end: { line, column: sourceCode.lines[line - 1].length } },
              message: finding.message,
            });
          }
        },
      };
    },
  };
}

const plugin = {
  meta: { name: PACKAGE_NAME },
  rules: Object.fromEntries(rules.map((rule) => [rule.id, eslintRule(rule)])),
  configs: {},
};

plugin.configs.recommended = {
  plugins: { [PACKAGE_NAME]: plugin },
  rules: Object.fromEntries(rules.map((rule) => [`${PACKAGE_NAME}/${rule.id}`, 'error'])),
};

export default plugin;
