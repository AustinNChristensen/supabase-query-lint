/**
 * no-discarded-error: a Supabase result whose `error` is never read.
 *
 * supabase-js does not throw on a failed query; it resolves to `{ data, error }`.
 * `const { data } = await db.from('t').select()` therefore turns a failure
 * (a missing column, a permission error, a timeout) into an empty result, and
 * the code carries on as if there were no rows. Two shapes are reported:
 *
 * - a destructuring that takes `data` and not `error` from an awaited query,
 *   including each element of `const [a, b] = await Promise.all([q1, q2])`;
 * - a bare `await db.from('t').insert(...)` statement, which drops the whole
 *   result. A chain ending in `.throwOnError()` rejects instead, so it passes.
 *
 * Queries are followed through variables (`const q = db.from(...); await q`),
 * ternaries and lexical scopes, so a non-database `{ data }` is not reported.
 */
import ts from 'typescript';
import { lineOf, parse } from './shared.js';

function scan(source, filename) {
  const file = parse(source, filename);
  const scopes = new Map();
  const nodeScopes = new Map();
  const isScope = (node) => ts.isSourceFile(node) || ts.isBlock(node) || ts.isFunctionLike(node) || ts.isCatchClause(node);
  function register(name, initializer, scope) {
    if (ts.isIdentifier(name)) scopes.get(scope).bindings.set(name.text, initializer);
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const element of name.elements) if (ts.isBindingElement(element)) register(element.name, undefined, scope);
    }
  }
  (function index(node, parentScope) {
    const scope = isScope(node) ? node : parentScope;
    if (scope !== parentScope) scopes.set(scope, { parent: parentScope, bindings: new Map() });
    nodeScopes.set(node, scope);
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) register(node.name, node.initializer, scope);
    ts.forEachChild(node, (child) => index(child, scope));
  })(file, undefined);

  function resolve(identifier) {
    let scope = nodeScopes.get(identifier);
    while (scope) {
      const entry = scopes.get(scope);
      if (entry.bindings.has(identifier.text)) return entry.bindings.get(identifier.text);
      scope = entry.parent;
    }
    return undefined;
  }

  function isQuery(expression, seen = new Set()) {
    if (!expression || seen.has(expression)) return false;
    seen.add(expression);
    if (ts.isIdentifier(expression)) return isQuery(resolve(expression), seen);
    if (ts.isAwaitExpression(expression) || ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression)) {
      return isQuery(expression.expression, seen);
    }
    if (ts.isConditionalExpression(expression)) {
      return isQuery(expression.whenTrue, new Set(seen)) || isQuery(expression.whenFalse, new Set(seen));
    }
    if (ts.isCallExpression(expression)) {
      const callee = expression.expression;
      if (ts.isPropertyAccessExpression(callee)) {
        if (callee.name.text === 'from' || callee.name.text === 'rpc') {
          const receiver = callee.expression;
          return !(ts.isIdentifier(receiver) && (receiver.text === 'Array' || receiver.text === 'Buffer'));
        }
        return isQuery(callee.expression, seen);
      }
    }
    return false;
  }

  function throwsOnError(expression) {
    let current = expression;
    while (current) {
      if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
        if (current.expression.name.text === 'throwOnError') return true;
        current = current.expression.expression;
      } else if (ts.isAwaitExpression(current) || ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)) {
        current = current.expression;
      } else return false;
    }
    return false;
  }

  const bindings = [];
  const statements = [];
  function inspectBinding(binding, expression, node) {
    if (ts.isObjectBindingPattern(binding)) {
      const names = binding.elements.map((element) => (element.propertyName ?? element.name).getText(file));
      if (names.includes('data') && !names.includes('error') && isQuery(expression) && !throwsOnError(expression)) {
        bindings.push({ line: lineOf(file, node), binding: binding.getText(file).slice(1, -1).trim() });
      }
    } else if (
      ts.isArrayBindingPattern(binding) &&
      ts.isCallExpression(expression) &&
      ts.isPropertyAccessExpression(expression.expression) &&
      expression.expression.expression.getText(file) === 'Promise' &&
      expression.expression.name.text === 'all' &&
      expression.arguments[0] &&
      ts.isArrayLiteralExpression(expression.arguments[0])
    ) {
      const queries = expression.arguments[0].elements;
      binding.elements.forEach((element, index) => {
        if (ts.isBindingElement(element) && queries[index]) inspectBinding(element.name, queries[index], element);
      });
    }
  }
  (function visit(node) {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isAwaitExpression(node.initializer)) {
      inspectBinding(node.name, node.initializer.expression, node);
    }
    if (
      ts.isExpressionStatement(node) &&
      ts.isAwaitExpression(node.expression) &&
      isQuery(node.expression.expression) &&
      !throwsOnError(node.expression.expression)
    ) {
      statements.push({ line: lineOf(file, node), statement: node.getText(file).slice(0, 80) });
    }
    ts.forEachChild(node, visit);
  })(file);
  return { bindings, statements };
}

/** `{ data }` destructured from a query without `error`: `{ line, binding }`. */
export function discardedErrors(source, filename = 'file.ts') {
  return scan(source, filename).bindings;
}

/** Bare `await db.from(...)` / `.rpc(...)` statements whose result is never read: `{ line, statement }`. */
export function discardedStatements(source, filename = 'file.ts') {
  return scan(source, filename).statements;
}

export const rule = {
  id: 'no-discarded-error',
  description: 'A Supabase result whose error is never read, so a failure looks like an empty result.',
  optOut: null,
  check(source, filename) {
    const { bindings, statements } = scan(source, filename);
    return [
      ...bindings.map((site) => ({
        line: site.line,
        message: `{ ${site.binding} } is taken from a query without its error: a failed query reads as no rows. Destructure error and handle it, or end the chain with .throwOnError().`,
      })),
      ...statements.map((site) => ({
        line: site.line,
        message: 'The result of this query is never read, so a failure goes unnoticed. Read { error } or end the chain with .throwOnError().',
      })),
    ].sort((a, b) => a.line - b.line);
  },
};
