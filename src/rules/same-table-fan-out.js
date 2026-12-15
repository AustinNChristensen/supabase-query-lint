/**
 * no-same-table-fan-out: one function sends the same statement shape (verb +
 * table, or one RPC) `threshold` or more times.
 *
 * Even when the reads differ and run concurrently, they are that many round
 * trips, and Sentry's N+1 detector (which names a Supabase span by verb and
 * table only, such as "select orders") reports five or more of them under one
 * request as an N+1. Read the rows once and split them in memory, or use an RPC.
 *
 * Sites in every closure of the function count, and a site inside a named
 * local builder (`const base = () => db.from('orders')...`) counts once per
 * call of that builder. Lexical: branches that never run together still count.
 *
 * Opt out with `n+1-ok: <reason>` on a query's line or the line above, or on
 * the function's first line or the line above it.
 */
import ts from 'typescript';
import { chainOf, isQueryCall, lineOf, optOutMarker, optedOut, parse } from './shared.js';

export const OPT_OUT = 'n+1-ok';
const MARKER = optOutMarker(OPT_OUT);
/** Sentry's N+1 detector fires at five repeats of one span name. */
export const DEFAULT_FAN_OUT_THRESHOLD = 5;

const WRITE_VERBS = ['insert', 'upsert', 'update', 'delete'];

function outermostFunction(node) {
  let outer = null;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) outer = parent;
  }
  return outer;
}

function localName(fn) {
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) return fn.name.text;
  const parent = fn.parent;
  if (parent && ts.isVariableDeclaration(parent) && parent.initializer === fn && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  return null;
}

function callCount(scope, name) {
  let count = 0;
  (function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) count++;
    ts.forEachChild(node, visit);
  })(scope);
  return count;
}

function siteWeight(node, outer) {
  let weight = 1;
  for (let parent = node.parent; parent && parent !== outer; parent = parent.parent) {
    if (!ts.isFunctionLike(parent)) continue;
    const name = localName(parent);
    if (name) weight *= Math.max(1, callCount(outer, name));
  }
  return weight;
}

/** Functions that send one statement shape `threshold`+ times: `{ line, shape, count, sites }`. */
export function sameTableFanOut(source, filename = 'file.ts', { threshold = DEFAULT_FAN_OUT_THRESHOLD } = {}) {
  const file = parse(source, filename);
  const lines = source.split('\n');
  const groups = new Map();
  (function visit(node) {
    if (isQueryCall(node, { withRpc: true })) {
      const fn = outermostFunction(node);
      const line = lineOf(file, node);
      if (fn && !optedOut(lines, line, MARKER) && !optedOut(lines, lineOf(file, fn), MARKER)) {
        const name = node.arguments[0].text;
        const names = new Set(chainOf(node).calls.map((call) => call.name));
        const verb = WRITE_VERBS.find((v) => names.has(v)) ?? 'select';
        const shape = node.expression.name.text === 'rpc' ? `rpc ${name}` : `${verb} ${name}`;
        const key = `${fn.pos}:${shape}`;
        const group = groups.get(key) ?? { fn, shape, lines: [], count: 0 };
        group.lines.push(line);
        group.count += siteWeight(node, fn);
        groups.set(key, group);
      }
    }
    ts.forEachChild(node, visit);
  })(file);
  return [...groups.values()]
    .filter((group) => group.count >= threshold)
    .map((group) => ({ line: lineOf(file, group.fn), shape: group.shape, count: group.count, sites: group.lines }));
}

export const rule = {
  id: 'no-same-table-fan-out',
  description: 'One function sends the same statement (verb + table, or one RPC) five or more times.',
  optOut: OPT_OUT,
  check(source, filename, options = {}) {
    return sameTableFanOut(source, filename, { threshold: options.fanOutThreshold }).map((group) => ({
      line: group.line,
      message: `This function sends "${group.shape}" ${group.count} times (lines ${group.sites.join(', ')}). Read the rows once and split them in memory, or use an RPC; or add "${OPT_OUT}: <reason>".`,
    }));
  },
};
