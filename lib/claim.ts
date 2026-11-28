/**
 * The apply run's side of the staged-value protocol. The run claims the value by renaming it to
 * `<staged>.claimed.<pid>`, racing secret_drop's withdrawal (retractStaged): a rename is atomic, so the value is
 * either applied by this run or withdrawn, never both, and the pid tells secret_drop whether the claimant still runs.
 * Only the claimant publishes `<staged>.result`, whole, through a rename.
 */

import { rename, writeFile } from "node:fs/promises";

export interface Report {
	ok: boolean;
	message: string;
}

/** `lost`: another run claimed the value or it was withdrawn; this run publishes nothing. `published` is false when its report could not be written. */
export type ClaimOutcome = { kind: "lost" } | { kind: "applied"; message: string; published: boolean } | { kind: "failed"; message: string; published: boolean };

export type Publish = (staged: string, pid: number, report: Report) => Promise<void>;

/** Writes the report next to the staged path through a temporary file and a rename, so it is never read half-written. */
export const publishReport: Publish = async (staged, pid, report) => {
	const temp = `${staged}.result.${pid}.tmp`;
	await writeFile(temp, JSON.stringify(report), { mode: 0o600 });
	await rename(temp, `${staged}.result`);
};

/**
 * Claims `staged`, applies it, publishes the outcome, and wipes the claimed copy. The apply's failure and the
 * report's are kept apart: after a successful apply, a report that cannot be written stays missing (secret_drop then
 * says the outcome is unknown and keeps the destination protected); it is never turned into a failed apply.
 */
export async function runClaimed(
	staged: string,
	pid: number,
	apply: (claimed: string) => Promise<string>,
	describe: (error: unknown) => string,
	wipe: (path: string) => Promise<void>,
	publish: Publish = publishReport,
): Promise<ClaimOutcome> {
	const claimed = `${staged}.claimed.${pid}`;
	try {
		await rename(staged, claimed);
	} catch {
		return { kind: "lost" };
	}
	const published = (report: Report): Promise<boolean> =>
		publish(staged, pid, report).then(
			() => true,
			() => false,
		);
	try {
		let message: string;
		try {
			message = await apply(claimed);
		} catch (error) {
			const text = describe(error);
			return { kind: "failed", message: text, published: await published({ ok: false, message: text }) };
		}
		return { kind: "applied", message, published: await published({ ok: true, message }) };
	} finally {
		await wipe(claimed);
	}
}
