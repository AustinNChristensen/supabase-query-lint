/**
 * A ratchet for adopting the rules on an existing code base: the baseline
 * records how many findings each file has per rule today. A run fails only
 * where a count goes up, and reports counts that went down so the baseline
 * can be lowered (it never goes back up by itself).
 *
 * File format: `{ "<file>": { "<rule>": <count> } }`, sorted, one per line,
 * so a diff shows exactly which file got better or worse.
 */
export function countFindings(findings) {
  const counts = {};
  for (const { file, rule } of findings) {
    counts[file] ??= {};
    counts[file][rule] = (counts[file][rule] ?? 0) + 1;
  }
  return counts;
}

export function serializeBaseline(counts) {
  const sorted = {};
  for (const file of Object.keys(counts).sort()) {
    sorted[file] = {};
    for (const rule of Object.keys(counts[file]).sort()) sorted[file][rule] = counts[file][rule];
  }
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/**
 * Splits `findings` against `baseline`: `fresh` are the findings of every
 * (file, rule) whose count is above the baseline (all of that pair's
 * findings are shown, since a count cannot say which one is new), `stale`
 * lists the pairs whose count dropped below it.
 */
export function compareToBaseline(findings, baseline) {
  const counts = countFindings(findings);
  const over = new Set();
  for (const [file, byRule] of Object.entries(counts)) {
    for (const [rule, count] of Object.entries(byRule)) {
      if (count > (baseline[file]?.[rule] ?? 0)) over.add(`${file}\u0000${rule}`);
    }
  }
  const fresh = findings.filter((f) => over.has(`${f.file}\u0000${f.rule}`));
  const stale = [];
  for (const [file, byRule] of Object.entries(baseline)) {
    for (const [rule, allowed] of Object.entries(byRule)) {
      const now = counts[file]?.[rule] ?? 0;
      if (now < allowed) stale.push({ file, rule, allowed, now });
    }
  }
  return { fresh, stale, counts };
}
