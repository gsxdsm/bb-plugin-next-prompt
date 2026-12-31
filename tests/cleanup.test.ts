import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

const OLD = Date.now() - 60 * 60_000;
type Row = Record<string, unknown> & { id: string };
const worker = (id: string, over: Record<string, unknown> = {}): Row => ({
	...makeThreadResponse({ id, status: "idle", visibility: "hidden", projectId: "p", environmentId: "env_live" }),
	title: "Next prompt worker", archivedAt: OLD, createdAt: OLD, ...over,
});

async function boot(rows: Row[], failDelete: string[] = []) {
	const calls: string[] = [];
	const listed: Record<string, unknown>[] = [];
	const host = createFakePluginHost({
		pluginId: "next-prompt",
		sdk: {
			threads: {
				list: async (args: Record<string, unknown>) => {
					listed.push(args);
					if (args.environmentId) return args.environmentId === "env_live" ? [{ id: "visible" }] : [];
					const offset = args.offset as number;
					return rows.filter((row) => (row.archivedAt !== null) === args.archived).slice(offset, offset + (args.limit as number));
				},
				archive: async ({ threadId }: { threadId: string }) => void calls.push(`archive ${threadId}`),
				delete: async ({ threadId }: { threadId: string }) => {
					if (failDelete.includes(threadId)) throw new Error("busy");
					calls.push(`delete ${threadId}`);
				},
			},
		},
	} as never);
	await plugin(host.bb);
	const cleanup = async (...flags: string[]) => JSON.parse((await host.harness.runCli(["cleanup", "--json", ...flags])).stdout!);
	return { host, calls, listed, cleanup };
}

test("cleanup deletes finished workers and leaves everything else", async () => {
	const w = await boot([
		worker("done"),
		worker("failed", { status: "error", archivedAt: null }),
		worker("busy", { status: "active" }),
		worker("new", { createdAt: Date.now() }),
		worker("visible", { visibility: "visible" }),
		worker("other", { title: "Something else" }),
		worker("last", { environmentId: "env_gone" }),
		worker("no-env", { environmentId: null }),
	]);
	const report = await w.cleanup();
	assert.deepEqual(report.deleted.sort(), ["done", "failed", "no-env"]);
	assert.deepEqual(report.skipped.map(({ id }: { id: string }) => id).sort(), ["busy", "last", "new", "other", "visible"]);
	assert.deepEqual(w.calls, ["delete done", "delete no-env", "archive failed", "delete failed"]);
	assert.ok(w.listed.filter((args) => !args.environmentId).every((args) => args.originPluginId === "next-prompt"), "only its own threads are looked at");
	await w.host.harness.dispose();
});

test("a dry run deletes nothing", async () => {
	const w = await boot([worker("done")]);
	assert.deepEqual(await w.cleanup("--dry-run"), { dryRun: true, deleted: ["done"], skipped: [] });
	assert.deepEqual(w.calls, []);
	await w.host.harness.dispose();
});

test("one worker that can't be deleted doesn't stop the rest, and all pages are read", async () => {
	const rows = Array.from({ length: 150 }, (_, index) => worker(`w${index}`));
	const w = await boot(rows, ["w3"]);
	const report = await w.cleanup();
	assert.equal(report.deleted.length, 149);
	assert.deepEqual(report.skipped, [{ id: "w3", reason: "failed: busy" }]);
	await w.host.harness.dispose();
});

test("an unknown flag deletes nothing", async () => {
	const w = await boot([worker("done")]);
	assert.equal((await w.host.harness.runCli(["cleanup", "--dryrun"])).exitCode, 1);
	assert.deepEqual(w.calls, []);
	await w.host.harness.dispose();
});

test("leftovers are deleted by themselves shortly after load, but not after the plugin is unloaded", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const kept = await boot([worker("done")]);
	await kept.host.harness.dispose();
	const w = await boot([worker("done")]);
	t.mock.timers.tick(5_000);
	for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(w.calls, ["delete done"]);
	assert.deepEqual(kept.calls, []);
	await w.host.harness.dispose();
});
