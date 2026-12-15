#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { lintFiles } from './lint.js';
import { compareToBaseline, serializeBaseline } from './baseline.js';
import { findUpsertTargets } from './upsert-arbiters.js';
import { rules } from './rules/index.js';
import { PACKAGE_NAME } from './name.js';

const HELP = `Usage: ${PACKAGE_NAME} [paths...] [options]

Finds Supabase query mistakes that tests with a mocked client cannot see.

Options:
  -c, --config <file>     Config file (default: ./${PACKAGE_NAME}.config.json)
      --baseline          Fail only on findings above the baseline file
      --update-baseline   Write the current counts to the baseline file and exit 0
      --strict            With --baseline, also fail when the baseline can be lowered
      --format <f>        text (default), json or github (workflow annotations)
      --list-rules        Print the rules and exit
      --upserts           Print every upsert's (table, onConflict columns) as JSON and exit
  -h, --help              Show this help

Exit codes: 0 no findings (or none above the baseline), 1 findings, 2 usage or config error.`;

function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      baseline: { type: 'boolean' },
      'update-baseline': { type: 'boolean' },
      strict: { type: 'boolean' },
      format: { type: 'string', default: 'text' },
      'list-rules': { type: 'boolean' },
      upserts: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values['list-rules']) {
    for (const rule of rules) {
      console.log(`${rule.id}\n  ${rule.description}${rule.optOut ? `\n  opt out: // ${rule.optOut}: <reason>` : ''}`);
    }
    return 0;
  }
  if (!['text', 'json', 'github'].includes(values.format)) throw new Error(`--format must be text, json or github`);

  const config = loadConfig({ file: values.config });
  const paths = positionals.length ? positionals : config.include;

  if (values.upserts) {
    console.log(JSON.stringify(findUpsertTargets(paths, { cwd: config.root, ignore: config.ignore }), null, 2));
    return 0;
  }

  const findings = lintFiles(config, paths);
  const baselinePath = path.resolve(config.root, config.baseline);

  if (values['update-baseline']) {
    const errors = findings.filter((f) => f.severity === 'error');
    writeFileSync(baselinePath, serializeBaseline(compareToBaseline(errors, {}).counts));
    console.log(`Wrote ${path.relative(process.cwd(), baselinePath) || baselinePath} (${errors.length} findings).`);
    return 0;
  }

  let shown = findings;
  let stale = [];
  if (values.baseline) {
    const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : {};
    const errors = findings.filter((f) => f.severity === 'error');
    const result = compareToBaseline(errors, baseline);
    shown = [...result.fresh, ...findings.filter((f) => f.severity === 'warn')];
    stale = result.stale;
  }

  const failing = shown.filter((f) => f.severity === 'error');
  if (values.format === 'json') {
    console.log(JSON.stringify({ findings: shown, stale }, null, 2));
  } else if (values.format === 'github') {
    for (const f of shown) {
      const level = f.severity === 'error' ? 'error' : 'warning';
      console.log(`::${level} file=${f.file},line=${f.line},title=${f.rule}::${f.message.replace(/\r?\n/g, ' ')}`);
    }
  } else {
    let current = null;
    for (const f of shown) {
      if (f.file !== current) {
        console.log(`\n${f.file}`);
        current = f.file;
      }
      console.log(`  ${String(f.line).padStart(4)}  ${f.severity === 'error' ? 'error' : 'warn '}  ${f.message}  [${f.rule}]`);
    }
    if (shown.length) console.log(`\n${failing.length} error(s), ${shown.length - failing.length} warning(s)`);
  }
  if (stale.length) {
    console.error(`\nThe baseline can be lowered (run with --update-baseline):`);
    for (const s of stale) console.error(`  ${s.file} ${s.rule}: baseline ${s.allowed}, now ${s.now}`);
  }
  return failing.length > 0 || (values.strict && stale.length > 0) ? 1 : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(`${PACKAGE_NAME}: ${error.message}`);
  process.exitCode = 2;
}
