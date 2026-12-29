import { describe, expect, it } from "vitest";
import { planRerun, type WorkflowFiles } from "./workflow";

const ENTRY = "Example-Org/Widgets/.github/workflows/ci.yml@abc";
const files = (entry: string, called: Record<string, string> = {}): WorkflowFiles => ({
	entry: ENTRY,
	text: new Map([
		[ENTRY.toLowerCase(), entry],
		...Object.entries(called).map(([k, v]) => [k.toLowerCase(), v] as [string, string]),
	]),
});
const job = (body: string, top = "") =>
	files(
		`name: CI\n${top}\njobs:\n  test:\n    runs-on: x\n${body}\n    steps: [{ run: pnpm test }]\n`,
	);
const risk = (f: WorkflowFiles, name = "test") => planRerun(f, name).risk;

describe("planRerun", () => {
	it("allows a job that holds nothing it could change anything with", () => {
		expect(risk(job(""))).toBeNull();
		expect(risk(job("    permissions: { contents: read, checks: write }"))).toBeNull();
		expect(risk(job(`    env: { T: "\${{ secrets.GITHUB_TOKEN }}" }`))).toBeNull();
		// Reads the word, not a secret.
		expect(risk(job("    name: Scan for secrets"), "Scan for secrets")).toBeNull();
	});

	it.each([
		["an environment", "    environment: production", "", /environment/],
		["an identity token", "    permissions: { id-token: write }", "", /id-token: write/],
		["a write permission", "    permissions: { contents: write }", "", /contents: write/],
		["write-all", "    permissions: write-all", "", /write permissions/],
		["a workflow-wide permission", "", "permissions: { packages: write }", /packages: write/],
		["a secret", `    env: { DB: "\${{ secrets.DATABASE_URL }}" }`, "", /secret/],
		["an indexed secret", `    env: { DB: "\${{ secrets['DB'] }}" }`, "", /secret/],
		["a secret in capitals", `    env: { DB: "\${{ SECRETS.DATABASE_URL }}" }`, "", /secret/],
		["every secret", `    env: { ALL: "\${{ toJSON(secrets) }}" }`, "", /secret/],
		["a workflow-wide secret", "", `env: { K: "\${{ secrets.KEY }}" }`, /secret/],
	])("refuses a job with %s", (_what, body, top, why) => {
		expect(risk(job(body, top))).toMatch(why);
	});

	it.each(["Deploy", "Release build", "Publish docs", "Provision", "Tofu apply", "Rollback"])(
		"refuses a job called %s even when it holds nothing",
		(name) => {
			expect(risk(job(`    name: ${name}`), name)).toContain(name);
		},
	);

	it.each(["Deploy guards", "deploy-guards", "Deploy logs print no secrets"])(
		"allows %s, which checks the deploy workflow, unless it holds something",
		(name) => {
			expect(risk(job(`    name: ${name}`), name)).toBeNull();
			expect(risk(job(`    name: ${name}\n    environment: production`), name)).toMatch(
				/environment/,
			);
		},
	);

	it("refuses a safe job that a deploy waits for, but not its safe siblings", () => {
		const f = files(`
jobs:
  lint: { runs-on: x, steps: [] }
  test: { runs-on: x, steps: [] }
  package: { needs: test, runs-on: x, steps: [] }
  ship: { needs: [package], environment: production, runs-on: x, steps: [] }`);
		expect(risk(f, "test")).toMatch(/runs after it \(ship\)/);
		expect(risk(f, "lint")).toBeNull();
	});

	const shared = "example-org/shared/.github/workflows/ci.yml@v1";
	const calls = `
jobs:
  ci: { uses: Example-Org/shared/.github/workflows/ci.yml@v1 }
  after: { name: After CI, needs: ci, runs-on: x, steps: [] }`;

	it("looks inside a reusable workflow, and knows what runs after a job in it", () => {
		const f = files(calls, {
			[shared]: `
jobs:
  shard:
    name: "Unit tests shard \${{ matrix.n }}"
    strategy: { matrix: { n: [1, 2] } }
    runs-on: x
    steps: []
  test: { name: Unit tests (Vitest), needs: shard, runs-on: x, steps: [] }
  scan: { name: Scan, runs-on: x, steps: [{ run: "x \${{ secrets.TOKEN }}" }] }`,
		});
		const plan = planRerun(f, "ci / Unit tests shard 2");
		expect(plan.risk).toBeNull();
		expect(plan.covers("ci / Unit tests (Vitest)")).toBe(true);
		expect(plan.covers("After CI")).toBe(true);
		expect(plan.covers("ci / Scan")).toBe(false);
		expect(risk(f, "ci / Scan")).toMatch(/secret/);
	});

	it("finds a matrix job by the values GitHub appends", () => {
		const f = files("jobs: { test: { strategy: { matrix: { v: [1] } }, runs-on: x, steps: [] } }");
		expect(risk(f, "test (1)")).toBeNull();
	});

	it("follows a local reusable workflow and the caller's permissions into it", () => {
		const local = "example-org/widgets/.github/workflows/inner.yml@abc";
		const f = files(
			"jobs: { a: { uses: ./.github/workflows/inner.yml, permissions: { deployments: write } } }",
			{ [local]: "jobs: { b: { runs-on: x, steps: [] } }" },
		);
		expect(risk(f, "a / b")).toMatch(/deployments: write/);
	});

	it("refuses what it cannot read or find", () => {
		expect(risk(files(calls), "After CI")).toMatch(/could not be read/);
		expect(risk(files("jobs: ["))).toMatch(/could not be read/);
		expect(risk({ entry: ENTRY, text: new Map() })).toMatch(/could not be read/);
		expect(risk(job(""), "something else")).toMatch(/could not be found/);
	});
});
