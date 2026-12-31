// Deletes the hidden worker threads that answered earlier requests. A worker is
// archived as soon as its request ends; this removes it for good a little later.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export const WORKER_TITLE = "Next prompt worker";

const PAGE = 100;
const SCAN_LIMIT = 2_000;
const MAX_DELETES = 200;
/** Long enough to look at a worker that just failed. */
const MIN_AGE_MS = 5 * 60_000;
const EVERY_MS = 10 * 60_000;
const AT_LOAD_MS = 5_000;

export type CleanupReport = { deleted: string[]; skipped: { id: string; reason: string }[] };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createWorkerCleanup(bb: BbPluginApi) {
	/** Workers a request is still using. */
	const live = new Set<string>();
	let lastRunAt = 0;
	let running = false;
	let disposed = false;

	/** This plugin's own threads, archived or not. */
	const listOwn = async () => {
		const rows = new Map<string, Awaited<ReturnType<typeof bb.sdk.threads.list>>[number]>();
		for (const archived of [true, false]) {
			for (let offset = 0; offset < SCAN_LIMIT; offset += PAGE) {
				const page = await bb.sdk.threads.list({ originPluginId: bb.pluginId, includeHidden: true, archived, limit: PAGE, offset });
				for (const row of page) rows.set(row.id, row);
				if (page.length < PAGE) break;
			}
		}
		return [...rows.values()];
	};

	const sweep = async ({ dryRun = false } = {}): Promise<CleanupReport> => {
		const report: CleanupReport = { deleted: [], skipped: [] };
		const held = new Map<string, boolean>();
		/**
		 * bb removes an environment with its last thread, and a worker only borrows
		 * its source thread's. The default list has no archived or hidden threads.
		 */
		const heldByAnother = async (environmentId: string) => {
			const known = held.get(environmentId);
			if (known !== undefined) return known;
			const alive = (await bb.sdk.threads.list({ environmentId, limit: 1 })).length > 0;
			held.set(environmentId, alive);
			return alive;
		};
		for (const worker of await listOwn()) {
			if (disposed) break;
			const skip = (reason: string) => report.skipped.push({ id: worker.id, reason });
			if (worker.visibility !== "hidden" || worker.title !== WORKER_TITLE) skip("not a hidden worker");
			else if (live.has(worker.id)) skip("in use");
			else if (worker.status !== "idle" && worker.status !== "error") skip(`still ${worker.status}`);
			else if (Date.now() - worker.createdAt < MIN_AGE_MS) skip("too recent");
			else if (report.deleted.length >= MAX_DELETES) skip("over the per-run limit");
			else {
				try {
					if (worker.environmentId !== null && !(await heldByAnother(worker.environmentId))) {
						skip("its environment has no other live thread");
						continue;
					}
					if (!dryRun) {
						// Archiving first lets the provider archive its own copy of the chat.
						if (worker.archivedAt === null) await bb.sdk.threads.archive({ threadId: worker.id });
						await bb.sdk.threads.delete({ threadId: worker.id, childThreadsConfirmed: false });
					}
					report.deleted.push(worker.id);
				} catch (error) {
					skip(`failed: ${errorText(error)}`);
				}
			}
		}
		return report;
	};

	const run = async () => {
		if (disposed || running) return;
		running = true;
		lastRunAt = Date.now();
		try {
			const { deleted, skipped } = await sweep();
			if (disposed) return;
			if (deleted.length > 0) bb.log.info(`cleanup: deleted ${deleted.length} worker thread(s)`);
			const failed = skipped.filter(({ reason }) => reason.startsWith("failed:"));
			if (failed.length > 0) bb.log.warn(`cleanup: ${failed.length} worker(s) not deleted, e.g. ${failed[0]!.reason}`);
		} catch (error) {
			if (!disposed) bb.log.warn(`cleanup failed: ${errorText(error)}`);
		} finally {
			running = false;
		}
	};

	// Catches what an earlier run left behind.
	const timer = setTimeout(() => void run(), AT_LOAD_MS);
	timer.unref?.();

	return {
		sweep,
		started: (workerId: string) => void live.add(workerId),
		/** A request is done with its worker: run a cleanup if one is due. */
		released: (workerId: string) => {
			live.delete(workerId);
			if (Date.now() - lastRunAt >= EVERY_MS) void run();
		},
		dispose: () => {
			disposed = true;
			clearTimeout(timer);
		},
	};
}
