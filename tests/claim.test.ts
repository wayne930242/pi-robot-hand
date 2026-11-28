import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Report, runClaimed } from "../lib/claim.ts";

function staged() {
	const dir = mkdtempSync(join(tmpdir(), "secret-drop-claim-"));
	const path = join(dir, "staged");
	writeFileSync(path, "s3cret-value", { mode: 0o600 });
	return { dir, path };
}
const wipe = async (path: string) => rmSync(path, { force: true });

test("a successful apply whose report cannot be written is never reported as a failed apply", async () => {
	const { dir, path } = staged();
	const reports: Report[] = [];
	let calls = 0;
	// The first write fails; a second would succeed.
	const publish = async (_staged: string, _pid: number, report: Report) => {
		calls++;
		if (calls === 1) throw new Error("ENOSPC");
		reports.push(report);
	};
	const outcome = await runClaimed(path, 4242, async (claimed) => `wrote ${readFileSync(claimed, "utf8").length} chars`, (error) => (error as Error).message, wipe, publish);
	assert.deepEqual(outcome, { kind: "applied", message: "wrote 12 chars", published: false });
	assert.equal(calls, 1, "no second report follows the failed one");
	assert.deepEqual(reports, []);
	assert.equal(existsSync(`${path}.result`), false, "the report stays missing, which secret_drop reads as unknown");
	assert.equal(existsSync(`${path}.claimed.4242`), false, "the claimed copy is wiped");
	rmSync(dir, { recursive: true, force: true });
});

test("a failed apply is reported as failed; a lost claim reports nothing", async () => {
	const { dir, path } = staged();
	const failed = await runClaimed(path, 1, async () => Promise.reject(new Error("bad key")), (error) => (error as Error).message, wipe);
	assert.deepEqual(failed, { kind: "failed", message: "bad key", published: true });
	assert.deepEqual(JSON.parse(readFileSync(`${path}.result`, "utf8")), { ok: false, message: "bad key" });
	const lost = await runClaimed(path, 2, async () => assert.fail("a lost claim applies nothing"), () => "", wipe);
	assert.deepEqual(lost, { kind: "lost" });
	rmSync(dir, { recursive: true, force: true });
});
