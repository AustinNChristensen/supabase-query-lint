import { execFileSync } from "node:child_process";
import { mkdtempSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { lintFiles, loadConfig } from "../src/index.js";

const FIXTURE = path.join(import.meta.dirname, "fixture");
const CLI = path.join(import.meta.dirname, "..", "src", "cli.js");

function copyFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "sql-lint-"));
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

function run(cwd: string, args: string[]) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", stdio: "pipe" }) };
  } catch (error: any) {
    return { code: error.status as number, out: `${error.stdout}${error.stderr}` };
  }
}

describe("lintFiles on a small project", () => {
  it("finds each problem once, follows aliased imports, and leaves the safe lines alone", () => {
    const findings = lintFiles(loadConfig({ root: FIXTURE }));
    expect(findings.map((f) => `${f.file}:${f.line} ${f.rule}`)).toEqual([
      "src/routes.ts:4 no-discarded-error",
      "src/routes.ts:4 no-unbounded-read",
      "src/routes.ts:6 no-discarded-error",
      "src/routes.ts:6 no-query-in-loop",
      "src/routes.ts:8 no-unsafe-filter-text",
      "src/routes.ts:8 require-tenant-filter",
      "src/routes.ts:10 require-tenant-filter",
    ]);
  });

  it("reports an imported constant it cannot follow", () => {
    const config = loadConfig({ root: FIXTURE });
    const findings = lintFiles({ ...config, paths: {} });
    expect(findings.filter((f) => f.rule === "no-unsafe-filter-text").map((f) => f.line)).toEqual([8, 9, 9, 9]);
  });
});

describe("the command line", () => {
  it("exits 1 with findings and 0 once they are in the baseline", () => {
    const dir = copyFixture();
    expect(run(dir, []).code).toBe(1);
    expect(run(dir, ["--update-baseline"]).code).toBe(0);
    const baseline = JSON.parse(readFileSync(path.join(dir, "supabase-query-lint.baseline.json"), "utf8"));
    expect(baseline["src/routes.ts"]["require-tenant-filter"]).toBe(2);
    expect(run(dir, ["--baseline"]).code).toBe(0);
  });

  it("fails on a new finding above the baseline and reports one that can be lowered", () => {
    const dir = copyFixture();
    run(dir, ["--update-baseline"]);
    const file = path.join(dir, "src", "routes.ts");
    const source = readFileSync(file, "utf8");
    writeFileSync(file, source.replace("return {", "await db.from('posts').insert({});\n  return {"));
    const worse = run(dir, ["--baseline"]);
    expect(worse.code).toBe(1);
    expect(worse.out).toContain("no-discarded-error");

    writeFileSync(file, source.replace('.or(`name.ilike.%${term}%`)', ""));
    const better = run(dir, ["--baseline", "--strict"]);
    expect(better.code).toBe(1);
    expect(better.out).toContain("no-unsafe-filter-text: baseline 1, now 0");
    expect(run(dir, ["--baseline"]).code).toBe(0);
  });

  it("turns rules off from the config and prints GitHub annotations", () => {
    const dir = copyFixture();
    const configFile = path.join(dir, "supabase-query-lint.config.json");
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    config.rules = { "require-tenant-filter": "off", "no-unbounded-read": "warn" };
    writeFileSync(configFile, JSON.stringify(config));
    const { out } = run(dir, ["--format", "github"]);
    expect(out).not.toContain("require-tenant-filter");
    expect(out).toContain("::warning file=src/routes.ts,line=4,title=no-unbounded-read::");
  });

  it("rejects an unknown rule with exit 2", () => {
    const dir = copyFixture();
    writeFileSync(path.join(dir, "supabase-query-lint.config.json"), JSON.stringify({ rules: { "no-such-rule": "error" } }));
    expect(run(dir, []).code).toBe(2);
  });
});
