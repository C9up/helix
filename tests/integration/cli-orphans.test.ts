/**
 * A worker never outlives the run that spawned it. When the CLI dies without a
 * chance to clean up — SIGKILL, the OOM killer of a memory-capped scope — a
 * worker stuck in a hanging test used to stay alive, reparented to init, for as
 * long as anything kept its event loop busy. It now notices the parent is gone
 * and takes its own process group down with it.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { project, runtimeUrl } from "../__helpers__/cli.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "../../bin/helix.js");

const roots: string[] = [];
const pids: number[] = [];
const clis: ChildProcess[] = [];

afterEach(async () => {
	// Whatever the assertions said, nothing this test started may survive it.
	for (const pid of pids.splice(0)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	for (const cli of clis.splice(0)) cli.kill("SIGKILL");
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

/** Alive, and not a zombie waiting for a reaper. */
function alive(pid: number): boolean {
	return !["", "Z"].includes(processState(pid));
}

/** The process's state letter, or "" when there is no such process. */
function processState(pid: number): string {
	try {
		if (process.platform === "linux") {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			// The state follows the parenthesised command name.
			return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
		}
		// No procfs (macOS): `ps` exits non-zero for a pid that is gone.
		return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		})
			.trim()
			.slice(0, 1);
	} catch {
		return "";
	}
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return check();
}

const hanging = [
	`import { test } from "${runtimeUrl}";`,
	'import { spawn } from "node:child_process";',
	'import { renameSync, writeFileSync } from "node:fs";',
	'test("hangs", async () => {',
	'	const sleeper = spawn("sleep", ["7741.5"], { stdio: "ignore" });',
	"	setInterval(() => {}, 1000);",
	// Written aside, then renamed: the test reads the file as soon as it exists.
	'	writeFileSync("pids.json.tmp", JSON.stringify({ worker: process.pid, parent: process.ppid, sleeper: sleeper.pid }));',
	'	renameSync("pids.json.tmp", "pids.json");',
	"	await new Promise(() => {});",
	"});",
	"",
].join("\n");

const pools: ReadonlyArray<[string, (root: string) => string[]]> = [
	["native pool", () => []],
	["TypeScript pool", (root) => ["--coverage", `--coverage-dir=${root}/cov`]],
];

// POSIX only: Windows has no process groups and never reparents an orphan,
// so there is nothing for the worker to notice. Not declared there rather than
// skipped: CI fails any skipped test, since a skip usually means the native
// binary did not load.
const posix = process.platform !== "win32";

if (posix)
	describe.each(pools)("a worker whose CLI died — %s", (_label, extra) => {
		it("exits with its process group within two seconds", async () => {
			const root = await project({ "tests/hang.test.ts": hanging });
			roots.push(root);
			const env: Record<string, string | undefined> = { ...process.env };
			for (const key of Object.keys(env)) {
				if (key.startsWith("HELIX_") || key === "CI") delete env[key];
			}
			const cli = spawn(
				process.execPath,
				[
					bin,
					"test",
					"tests/hang.test.ts",
					"--colors=false",
					"--timeout=600000",
					"--file-timeout=600000",
					...extra(root),
				],
				{ cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
			);
			clis.push(cli);
			// What the CLI printed, the last few kilobytes: the diagnostic when no
			// worker comes up.
			let output = "";
			const keep = (chunk: Buffer) => {
				output = (output + chunk.toString("utf8")).slice(-8_000);
			};
			cli.stdout.on("data", keep);
			cli.stderr.on("data", keep);

			const pidFile = path.join(root, "pids.json");
			if (!(await waitFor(() => existsSync(pidFile), 30_000))) {
				const state =
					cli.exitCode === null && cli.signalCode === null
						? "is still running"
						: `exited (${cli.exitCode ?? cli.signalCode})`;
				throw new Error(
					`the worker wrote no pids.json within 30 s; the CLI ${state}:\n${output}`,
				);
			}
			const recorded: unknown = JSON.parse(readFileSync(pidFile, "utf8"));
			const read = (key: string): number => {
				const value =
					recorded !== null && typeof recorded === "object"
						? Reflect.get(recorded, key)
						: undefined;
				if (typeof value !== "number") throw new Error(`no ${key} pid`);
				return value;
			};
			const worker = read("worker");
			const parent = read("parent");
			const sleeper = read("sleeper");
			pids.push(worker, sleeper, parent);

			// The process that spawned the worker dies without running anything.
			process.kill(parent, "SIGKILL");

			expect(await waitFor(() => !alive(worker), 2_000)).toBe(true);
			expect(await waitFor(() => !alive(sleeper), 2_000)).toBe(true);
		}, 60_000);
	});
