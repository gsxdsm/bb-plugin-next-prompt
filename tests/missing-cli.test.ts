// A bb server whose agents all run on other machines has no claude or codex, and
// no primary machine to list models: requests then run as worker threads.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

const T = "thr_1";
const REPLY = '{"suggestions": ["run the tests"]}';
const realPath = process.env.PATH;
let bin: string;

beforeEach(async () => {
	bin = await mkdtemp(join(tmpdir(), "next-prompt-bin-"));
	process.env.PATH = bin;
});
afterEach(async () => {
	process.env.PATH = realPath;
	await rm(bin, { recursive: true, force: true });
});

/** Puts a `claude` on the PATH that runs `script` in node. */
async function installClaude(script: string) {
	const file = join(bin, "claude");
	await writeFile(file, `#!${process.execPath}\n${script}\n`);
	await chmod(file, 0o755);
}

/** `listing` names the machine whose models bb can list; null is the primary one. */
async function boot(settings: Record<string, unknown> = {}, environmentId: string | null = "env_1", listing: string | null = "host_good") {
	const spawned: Record<string, unknown>[] = [];
	const asked: Record<string, unknown>[] = [];
	const ended: string[] = [];
	const worker = makeThreadResponse({ id: "thr_worker", status: "idle" });
	const current = createFakePluginHost({
		pluginId: "next-prompt",
		settings,
		sdk: {
			hosts: { list: async () => [
				{ id: "host_off", status: "disconnected" },
				{ id: "host_broken", status: "connected" },
				{ id: "host_good", status: "connected" },
			] },
			system: {
				executionOptions: async ({ hostId = null, environmentId: env }: { hostId?: string | null; environmentId?: string } = {}) => {
					asked.push(env ? { environmentId: env } : { hostId });
					if (hostId === "host_broken") throw new Error("machine is down");
					if (!env && hostId !== listing) return { models: [], providers: [] };
					return { models: [{ model: "m" }], providers: ["claude-code", "codex"].map((id) => ({ id, capabilities: { permissionModes: ["auto", "full"] } })) };
				},
			},
			threads: {
				interactions: { list: async () => [] },
				timeline: async () => ({
					rows: [
						{ kind: "conversation", role: "user", id: "u1", threadId: T, text: "fix the bug, then run the tests" },
						{ kind: "conversation", role: "assistant", id: "a1", threadId: T, text: "Fixed it. Should I run the tests?" },
					],
					timelinePage: { olderCursor: null },
				}),
				get: async () => makeThreadResponse({ id: T, status: "idle", projectId: "proj_1", environmentId }),
				spawn: async (args: Record<string, unknown>) => {
					spawned.push(args);
					return worker;
				},
				wait: async () => worker,
				output: async () => ({ output: REPLY }),
				archive: async ({ threadId }: { threadId: string }) => { ended.push(`archive ${threadId}`); return worker; },
				stop: async ({ threadId }: { threadId: string }) => { ended.push(`stop ${threadId}`); return worker; },
			},
		},
	} as never);
	await plugin(current.bb);
	const cli = (...argv: string[]) => current.harness.runCli(argv);
	return { current, cli, spawned, asked, ended };
}

for (const [providerId, model] of [["claude-code", "claude-sonnet-5-5"], ["codex", "gpt-6-luna"]] as const) {
	test(`without its CLI on the bb server, ${providerId} answers from a worker thread in the thread's environment`, async () => {
		const w = await boot();
		await w.current.harness.callRpc("model_set", { providerId, model, reasoningLevel: "low" });
		assert.equal((await w.cli("suggest", T)).stdout, "run the tests");
		assert.equal(w.spawned.length, 1);
		const { environment, projectId, visibility, permissionMode, ...rest } = w.spawned[0]!;
		assert.deepEqual({ environment, projectId, visibility }, { environment: { type: "reuse", environmentId: "env_1" }, projectId: "proj_1", visibility: "hidden" });
		assert.deepEqual([rest.providerId, rest.model, rest.reasoningLevel], [providerId, model, "low"]);
		assert.equal(permissionMode, "auto", "the least permissive mode on the thread's own machine");
		assert.deepEqual(w.asked, [{ environmentId: "env_1" }]);
		assert.deepEqual(w.ended, ["archive thr_worker", "stop thr_worker"]);
		assert.match((await w.cli("status")).stdout, /is not on the bb server, so a hidden worker thread answers/);
	});
}

test("a thread without an environment reads permission modes from a connected machine", async () => {
	const w = await boot({}, null);
	assert.equal((await w.cli("suggest", T)).exitCode, 0);
	assert.deepEqual(w.spawned[0]!.environment, { type: "project-default" });
	assert.equal(w.spawned[0]!.permissionMode, "auto");
});

test("a fallback does not change the record's fingerprint: an unchanged thread asks nothing again", async () => {
	const w = await boot();
	await w.cli("suggest", T);
	await w.current.harness.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: T, status: "idle", queuedMessageCount: 0 }), lastAssistantText: null });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(w.spawned.length, 1);
});

test("an executable the user set is not replaced when it is missing", async () => {
	const w = await boot({ claudePath: "/nonexistent/claude" });
	const { exitCode, stderr } = await w.cli("suggest", T);
	assert.equal(exitCode, 1);
	assert.match(stderr ?? "", /spawn \/nonexistent\/claude ENOENT/);
	assert.equal(w.spawned.length, 0);
});

test("a CLI that is there answers itself, and one that fails says so", async () => {
	await installClaude(`console.log(JSON.stringify({ result: ${JSON.stringify(REPLY)} }))`);
	const w = await boot();
	assert.equal((await w.cli("suggest", T)).stdout, "run the tests");
	await installClaude('console.error("not logged in"); process.exit(1)');
	assert.match((await w.cli("suggest", T)).stderr ?? "", /claude exited 1: not logged in/);
	assert.equal(w.spawned.length, 0);
});

test("the CLI is used again once it is installed", async () => {
	const w = await boot();
	await w.cli("suggest", T);
	await installClaude(`console.log(JSON.stringify({ result: ${JSON.stringify(REPLY)} }))`);
	await w.cli("suggest", T);
	assert.equal(w.spawned.length, 1);
	assert.doesNotMatch((await w.cli("status")).stdout, /worker thread/);
});

test("the model picker reads from a connected machine only when the primary one lists nothing", async () => {
	const get = async (listing: string | null) => {
		const w = await boot({}, "env_1", listing);
		return { hostId: ((await w.current.harness.callRpc("model_get", {})) as { hostId: string | null }).hostId, asked: w.asked.length };
	};
	assert.deepEqual(await get("host_good"), { hostId: "host_good", asked: 3 });
	assert.deepEqual(await get(null), { hostId: null, asked: 1 });
	assert.equal((await get("host_off")).hostId, null, "a disconnected machine is not asked");
});
