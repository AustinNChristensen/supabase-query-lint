/**
 * no-unsafe-filter-text: PostgREST filter text written by hand around a value.
 *
 * supabase-js sends the text given to `.or()` to PostgREST as a logic tree:
 * `,` separates conditions, `(` `)` group them, `"` quotes, and every
 * condition names its own column and operator. A value pasted into that text
 * can therefore write conditions of its own:
 *
 *     .or(`name.ilike.%${term}%`)        // term = 'x,ssn.like.123*'
 *
 * also searches a column the code never offered. Escaping `%` and `_` does not
 * help. The fix is the `filter` entry point of this package: `pgFilter`
 * encodes every `${}` as one value, and `pgText` hands out text only for what
 * it built. The rule holds the sinks to that:
 *
 * 1. `.or(x)`: `x` is a plain string, `pgText(...)`, a `const` that is one of
 *    those (in the same file, or imported from a file that defines it so), or
 *    `cond ? a : b` of those. A template with `${}`, joined text, a parameter
 *    or anything else is reported.
 * 2. `.filter(col, op, value)` and `.not(col, op, value)`: the operator is a
 *    plain string. When it takes a list (`in`, `cs`, `cd`, `ov`, a range
 *    operator, `eq(any)`), the value is a plain string or
 *    `pgText(pgList(...))`: PostgREST splits that text at every comma.
 * 3. No cast to `PgFilter`, `PgList`, `PgColumn` or `PgPattern`.
 * 4. In a `pgFilter` template every `${}` stands where `pgFilter` accepts one,
 *    so `%${x}%` is reported before it throws at run time.
 *
 * A zod schema's `.or(z.string())` is not a filter: a call whose receiver or
 * argument starts at the identifier `z` is skipped.
 *
 * Static and lexical. Not seen: a sink reached through another name
 * (`const or = query.or`), and column names that come from variables.
 */
import ts from 'typescript';
import { parse } from './shared.js';
import { PACKAGE_NAME } from '../name.js';

/** Import specifiers that count as the filter module. Add your own re-exporting file in config. */
export const DEFAULT_FILTER_MODULES = [`${PACKAGE_NAME}/filter`];

/** Operators a `${}` may follow in a `pgFilter` template (the filter module's `PG_FILTER_OPERATORS`). */
export const VALUE_OPERATORS = [
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'match', 'imatch', 'isdistinct',
  'fts', 'plfts', 'phfts', 'wfts', 'cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj',
  'like', 'ilike', 'in', 'is',
];
const OPERATOR_BEFORE = new RegExp(`\\.(?:not\\.)?(${VALUE_OPERATORS.join('|')})(?:\\([a-z_]+\\))?\\.$`);

/** Operators whose value PostgREST or Postgres reads as a list. */
const LIST_OPERATORS = new Set(['in', 'cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj']);
const PIECE_TYPES = new Set(['PgFilter', 'PgList', 'PgColumn', 'PgPattern']);
const MAX_CONSTANT_DEPTH = 6;

function unwrap(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function isPlainText(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

/** The identifier an expression chain starts at: `z` for `z.object({}).passthrough()`. */
function rootIdentifier(node) {
  let current = unwrap(node);
  while (current) {
    if (ts.isIdentifier(current)) return current.text;
    if (ts.isCallExpression(current) || ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      current = unwrap(current.expression);
    } else {
      return null;
    }
  }
  return null;
}

/** Every name a file declares, with the nodes that declare it. */
function declarations(sourceFile) {
  const found = new Map();
  const add = (name, node) => {
    if (!ts.isIdentifier(name)) return;
    const list = found.get(name.text) ?? [];
    list.push(node);
    found.set(name.text, list);
  };
  (function visit(node) {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) add(node.name, node);
    else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isFunctionExpression(node)) {
      if (node.name) add(node.name, node);
    } else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) add(node.name, node);
    else if (ts.isImportClause(node) && node.name) add(node.name, node);
    ts.forEachChild(node, visit);
  })(sourceFile);
  return found;
}

function moduleSpecifierOf(importSpecifier) {
  // ImportSpecifier -> NamedImports -> ImportClause -> ImportDeclaration
  const declaration = importSpecifier.parent?.parent?.parent;
  return declaration && ts.isImportDeclaration(declaration) && ts.isStringLiteral(declaration.moduleSpecifier)
    ? declaration.moduleSpecifier.text
    : null;
}

/** The local name a file gives to one of the filter module's exports, or null when it does not import it. */
function localNameOf(exported, declared, isFilterModule) {
  for (const [local, nodes] of declared) {
    if (nodes.length !== 1 || !ts.isImportSpecifier(nodes[0])) continue;
    const specifier = nodes[0];
    const imported = (specifier.propertyName ?? specifier.name).text;
    const from = moduleSpecifierOf(specifier);
    if (imported === exported && from && isFilterModule(from)) return local;
  }
  return null;
}

function isConst(declaration) {
  return (
    ts.isVariableDeclaration(declaration) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    (declaration.parent.flags & ts.NodeFlags.Const) !== 0
  );
}

function context(sourceFile, options) {
  const declared = declarations(sourceFile);
  const specifiers = options.filterModules ?? DEFAULT_FILTER_MODULES;
  const isFilterModule = (from) => specifiers.includes(from);
  return {
    declared,
    isFilterModule,
    pgText: localNameOf('pgText', declared, isFilterModule),
    pgFilter: localNameOf('pgFilter', declared, isFilterModule),
    importedConstant: options.importedConstant ?? (() => false),
  };
}

/** Null when `node` is filter text nobody wrote around a value; otherwise why it is not. */
function unsafeReason(node, ctx, depth = 0) {
  const expr = unwrap(node);
  if (!expr) return 'no filter text';
  if (isPlainText(expr)) return null;
  if (ts.isConditionalExpression(expr)) {
    return unsafeReason(expr.whenTrue, ctx, depth) ?? unsafeReason(expr.whenFalse, ctx, depth);
  }
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && ctx.pgText && expr.expression.text === ctx.pgText) {
    return null;
  }
  if (ts.isIdentifier(expr)) return constantReason(expr.text, ctx, depth);
  if (ts.isTemplateExpression(expr)) return 'a template with ${} writes filter syntax around a value: use pgText(pgFilter`...`)';
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return 'joined text writes filter syntax around a value: use pgText(pgFilter`...`)';
  }
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'pgText') {
    return 'this pgText is not the one imported from the filter module';
  }
  return 'not a plain string and not pgText(...): build the filter with pgFilter and pass pgText(filter)';
}

function constantReason(name, ctx, depth) {
  if (depth >= MAX_CONSTANT_DEPTH) return `"${name}" could not be followed to a plain string or pgText(...)`;
  const nodes = ctx.declared.get(name) ?? [];
  if (nodes.length !== 1) {
    return `"${name}" is not one constant here (declared ${nodes.length} times): pass pgText(filter) at the call`;
  }
  const [declaration] = nodes;
  if (isConst(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer) {
    const reason = unsafeReason(declaration.initializer, ctx, depth + 1);
    return reason ? `"${name}" is not a plain string or pgText(...) constant (${reason})` : null;
  }
  if (ts.isImportSpecifier(declaration)) {
    const from = moduleSpecifierOf(declaration);
    const imported = (declaration.propertyName ?? declaration.name).text;
    if (from && ctx.importedConstant(from, imported)) return null;
    return `"${name}" is imported from "${from}", which does not define it as a plain string or pgText(...) constant`;
  }
  return `"${name}" is a variable or a parameter: take a PgFilter and pass pgText(filter) at the call`;
}

/** Operator names when `node` is a plain string or `cond ? "a" : "b"`; null otherwise. */
function literalOperators(node) {
  const expr = unwrap(node);
  if (!expr) return null;
  if (isPlainText(expr)) return [expr.text];
  if (ts.isConditionalExpression(expr)) {
    const whenTrue = literalOperators(expr.whenTrue);
    const whenFalse = literalOperators(expr.whenFalse);
    return whenTrue && whenFalse ? [...whenTrue, ...whenFalse] : null;
  }
  return null;
}

function takesList(operator) {
  const name = operator.replace(/^not\./, '');
  return LIST_OPERATORS.has(name.replace(/\(.*$/, '')) || /\((any|all)\)$/.test(name);
}

/** Why substitution `index` of a `pgFilter` template stands where the module accepts none; null when it may stand there. */
export function misplacedSubstitution(chunks, index) {
  const before = chunks[index];
  const after = chunks[index + 1];
  const last = index === chunks.length - 2;
  const endsCondition = (last && after === '') || /^[,)]/.test(after);
  const startsCondition = (index === 0 && before === '') || /[,(][ \t]*$/.test(before);
  if (OPERATOR_BEFORE.test(before) && endsCondition) return null; // a value, a list or a pattern
  if (startsCondition && after.startsWith('.')) return null; // a column
  if (startsCondition && endsCondition) return null; // a nested filter
  return `\${} #${index + 1} stands neither directly after ".operator." (a value) nor at the start of a condition (a column or a nested filter)`;
}

function methodName(callee) {
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
    return callee.argumentExpression.text;
  }
  return null;
}

function isCallback(node) {
  return Boolean(node) && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

/**
 * Sites in one file that break the rules in this file's header.
 *
 * `options.importedConstant(specifier, name)` says whether the module `specifier`
 * (as written in this file's import) defines `name` as a plain string or a
 * `pgText(...)` constant; without it an imported name is reported.
 */
export function unsafeFilterText(source, fileName = 'file.ts', options = {}) {
  const sourceFile = parse(source, fileName);
  const ctx = context(sourceFile, options);
  const sites = [];
  const report = (node, call, reason) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    sites.push({ line, call, reason });
  };

  (function visit(node) {
    if (ts.isCallExpression(node)) {
      const method = methodName(node.expression);
      const args = node.arguments;
      if (method === 'or' && args.length >= 1 && !isCallback(args[0])) {
        const zod = rootIdentifier(args[0]) === 'z' || rootIdentifier(node.expression.expression) === 'z';
        if (!zod) {
          const reason = unsafeReason(args[0], ctx);
          if (reason) report(node.expression.name ?? node, '.or()', reason);
        }
      } else if ((method === 'filter' || method === 'not') && args.length === 3 && !isCallback(args[0])) {
        const operators = literalOperators(args[1]);
        if (!operators) {
          report(node.expression.name ?? node, `.${method}()`, 'the operator comes from a variable: write it as a plain string');
        } else if (operators.some(takesList)) {
          const reason = unsafeReason(args[2], ctx);
          if (reason) {
            report(
              node.expression.name ?? node,
              `.${method}()`,
              `"${operators.find(takesList)}" reads its value as a list: pass pgText(pgList(values)) (${reason})`,
            );
          }
        }
      }
    }

    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node))) {
      const type = node.type;
      if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && PIECE_TYPES.has(type.typeName.text)) {
        report(node, `as ${type.typeName.text}`, 'a cast does not make filter text: only pgFilter, pgJoin, pgColumn, pgList and the pattern helpers do');
      }
    }

    if (
      ts.isTaggedTemplateExpression(node) &&
      ts.isIdentifier(node.tag) &&
      ctx.pgFilter &&
      node.tag.text === ctx.pgFilter &&
      ts.isTemplateExpression(node.template)
    ) {
      const chunks = [node.template.head.text, ...node.template.templateSpans.map((span) => span.literal.text)];
      for (let index = 0; index < chunks.length - 1; index += 1) {
        const reason = misplacedSubstitution(chunks, index);
        if (reason) report(node.template.templateSpans[index].expression, 'pgFilter`...`', reason);
      }
    }

    ts.forEachChild(node, visit);
  })(sourceFile);

  return sites;
}

/**
 * How a file exports `name`, for an importer that hands it to `.or()`:
 * `true` when it is `export const name = <plain string | pgText(...)>`,
 * `{ reexports: [{ specifier, name }] }` when the file passes the name on from
 * other modules (`export { name } from`, `export * from`), `false` otherwise.
 */
export function exportedFilterConstant(source, fileName, name, options = {}) {
  const sourceFile = parse(source, fileName);
  const ctx = context(sourceFile, options);
  const reexports = [];
  /** The name the constant has inside this file, when the file itself exports it. */
  let local = null;
  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      const exported = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
      if (exported && statement.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)) {
        local = name;
      }
    } else if (ts.isExportDeclaration(statement)) {
      const from = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
      if (!statement.exportClause) {
        if (from) reexports.push({ specifier: from, name });
      } else if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (element.name.text !== name) continue;
          const original = (element.propertyName ?? element.name).text;
          if (from) reexports.push({ specifier: from, name: original });
          else local = original;
        }
      }
    }
  }
  if (local) return constantReason(local, ctx, 0) === null;
  return reexports.length > 0 ? { reexports } : false;
}


export const rule = {
  id: 'no-unsafe-filter-text',
  description: 'Filter text for .or(), .filter() or .not() written by hand around a value (filter injection).',
  optOut: null,
  check(source, filename, options = {}) {
    return unsafeFilterText(source, filename, options).map((site) => ({
      line: site.line,
      message: `${site.call}: ${site.reason}`,
    }));
  },
};
