// Helpers shared by the rules. Everything here reads one parsed file; nothing
// touches the disk, the environment or the network.
import ts from 'typescript';

/** Parse `source` as TypeScript (TSX when the file name ends in `x`). */
export function parse(source, filename = 'file.ts') {
  return ts.createSourceFile(
    filename,
    source,
    ts.ScriptTarget.Latest,
    true,
    /x$/.test(filename) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/** 1-based line of `node`. */
export function lineOf(file, node) {
  return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
}

/** True when line `line` (1-based) or the line above carries `marker` followed by a reason. */
export function optedOut(lines, line, marker) {
  return marker.test(lines[line - 1] ?? '') || marker.test(lines[line - 2] ?? '');
}

/** `<marker>: <reason>`, as a regular expression. A marker with no reason does not count. */
export function optOutMarker(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}:\\s*\\S`);
}

/**
 * A `.from('<table>')` call (or `.rpc('<fn>')` when `withRpc`) whose first
 * argument is a string literal. `Array.from(x)` and `Buffer.from(x)` are not.
 */
export function isQueryCall(node, { withRpc = false } = {}) {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const name = callee.name.text;
  if (name !== 'from' && !(withRpc && name === 'rpc')) return false;
  const [first] = node.arguments;
  if (!first || !ts.isStringLiteralLike(first)) return false;
  const receiver = callee.expression;
  if (ts.isIdentifier(receiver) && (receiver.text === 'Array' || receiver.text === 'Buffer')) return false;
  return true;
}

export const isFromCall = (node) => isQueryCall(node);

/** `supabase.storage.from('bucket')` is a storage bucket, not a table. */
export function isStorageFrom(node) {
  const receiver = node.expression.expression;
  return ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'storage';
}

/** Steps out of `(x)`, `x as T`, `x!`, `<T>x` and `x satisfies T`. */
export function unwrapUp(node) {
  let current = node;
  for (;;) {
    const parent = current.parent;
    if (
      parent &&
      (ts.isParenthesizedExpression(parent) ||
        ts.isAsExpression(parent) ||
        ts.isNonNullExpression(parent) ||
        ts.isTypeAssertionExpression(parent) ||
        ts.isSatisfiesExpression(parent)) &&
      parent.expression === current
    ) {
      current = parent;
      continue;
    }
    return current;
  }
}

/** The method calls chained onto `start`, innermost first, and the outermost expression. */
export function chainOf(start) {
  const calls = [];
  let current = unwrapUp(start);
  for (;;) {
    const parent = current.parent;
    if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === current) {
      const call = parent.parent;
      if (call && ts.isCallExpression(call) && call.expression === parent) {
        calls.push({ name: parent.name.text, call });
        current = unwrapUp(call);
        continue;
      }
    }
    return { calls, top: current };
  }
}

export function enclosingFunctions(node) {
  const out = [];
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionLike(current)) out.push(current);
  }
  return out;
}

function declares(scope, name) {
  let found = false;
  (function visit(node) {
    if (found) return;
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name) && node.name.text === name) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  })(scope);
  return found;
}

/** The innermost function that declares `name`, or the file. */
export function scopeOf(name, node, file) {
  for (const fn of enclosingFunctions(node)) {
    if (declares(fn, name)) return fn;
  }
  return file;
}

/** Is this identifier a use of a value (not a property name, a declaration or a binding)? */
export function isReference(identifier) {
  const parent = identifier.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === identifier) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === identifier) return false;
  if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.name === identifier) return false;
  if (ts.isBindingElement(parent)) return false;
  return true;
}

/** The name a function is called by: `function f` or `const f = () =>`. */
export function functionName(fn) {
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) return fn.name.text;
  const holder = unwrapUp(fn).parent;
  if (holder && ts.isVariableDeclaration(holder) && holder.initializer && ts.isIdentifier(holder.name)) {
    return holder.name.text;
  }
  return null;
}

export function propertyNameText(name) {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  return null;
}

/**
 * Follows a query builder to wherever its value goes, asking `test(chain)` of
 * every chain it reaches. Used by the rules that accept a condition on the
 * chain itself, on a later use of the variable it was assigned to, or on every
 * call of the in-file builder function that returns it.
 *
 * `combine` folds the answers of the several places a value goes:
 * - `results` from every reference of a variable (any one is enough: `some`),
 * - `results` from every call of a builder (all must hold: `every`).
 * Answers are ranked by `rank` (higher wins for variables); `best` is the
 * answer that ends the search early.
 */
export function makeFlow(file, { test, none, best, pickVariable, pickBuilder }) {
  function resolve(start, seen, depth) {
    const chain = chainOf(start);
    const here = test(chain.calls);
    if (here === best) return best;
    const onward = flow(chain.top, seen, depth + 1);
    return pickVariable([here, onward]);
  }

  function flow(top, seen, depth) {
    if (depth > 6) return none;
    const parent = top.parent;
    if (!parent) return none;

    // const query = <chain>   |   query = <chain>
    let name = null;
    if (ts.isVariableDeclaration(parent) && parent.initializer === top && ts.isIdentifier(parent.name)) {
      name = parent.name.text;
    } else if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      parent.right === top &&
      ts.isIdentifier(parent.left)
    ) {
      name = parent.left.text;
    }
    if (name) return variableFlow(name, scopeOf(name, parent, file), seen, depth);

    // return <chain>   |   () => <chain>
    if (ts.isReturnStatement(parent) && parent.expression === top) {
      const [fn] = enclosingFunctions(parent);
      return fn ? builderFlow(fn, seen, depth) : none;
    }
    if (ts.isArrowFunction(parent) && parent.body === top) return builderFlow(parent, seen, depth);

    // applyFilters(<chain>, filters): a helper that hands the query back.
    if (ts.isCallExpression(parent) && parent.arguments.includes(top)) return resolve(parent, seen, depth);

    // (condition ? <chain>.is(...) : <chain>).order('id')
    if (ts.isConditionalExpression(parent) && (parent.whenTrue === top || parent.whenFalse === top)) {
      return resolve(parent, seen, depth);
    }
    return none;
  }

  function variableFlow(name, scope, seen, depth) {
    const key = `v:${scope.pos}:${name}`;
    if (seen.has(key)) return none;
    seen.add(key);
    const results = [];
    let done = false;
    (function visit(node) {
      if (done) return;
      if (ts.isIdentifier(node) && node.text === name && isReference(node)) {
        const here = resolve(node, seen, depth);
        results.push(here);
        if (here === best) done = true;
      }
      ts.forEachChild(node, visit);
    })(scope);
    return results.length ? pickVariable(results) : none;
  }

  function builderFlow(fn, seen, depth) {
    const name = functionName(fn);
    if (!name) return none;
    const key = `f:${fn.pos}:${name}`;
    if (seen.has(key)) return none;
    seen.add(key);
    const results = [];
    (function visit(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
        // Each call site is its own question: give it a fresh copy of what was seen.
        results.push(resolve(node, new Set(seen), depth));
      }
      ts.forEachChild(node, visit);
    })(file);
    return results.length ? pickBuilder(results) : none;
  }

  return (start) => resolve(start, new Set(), 0);
}
