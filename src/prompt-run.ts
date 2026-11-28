/**
 * A `!` command run from the prompt while robot_hand holds its call. pi runs such a command at once even while the agent
 * works, but keeps its output for after the turn; a session that closes with its turn would never read it. So robot_hand
 * takes the run through `user_bash`, runs it with pi's own local backend (the live output still shows), and keeps a
 * copy of the output for the tool result.
 */

import { stripVTControlCharacters } from "node:util";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { MAX_OUTPUT_CHARS, trimOutput } from "./herdr.ts";
import { REPORT_IT, waitWords } from "./wait.ts";

export type PromptRun =
	| { kind: "ran"; ran: string; excluded: boolean; exitCode: number | null; output: string }
	| { kind: "failed"; ran: string; message: string }
	| { kind: "timeout" }
	/** The wait ran out and the prompt no longer held the command, though no run of it was seen. */
	| { kind: "gone" }
	| { kind: "message" }
	| { kind: "aborted" };

/** Runs through `local`, passing every chunk on to pi, and reports the run once it ends. A `!!` run keeps no output. */
export function capturing(local: BashOperations, ran: string, excluded: boolean, done: (run: PromptRun) => void): BashOperations {
	return {
		async exec(command, cwd, options) {
			const decoder = new TextDecoder();
			let text = "";
			const onData = (data: Buffer): void => {
				if (!excluded) {
					text += decoder.decode(data, { stream: true });
					if (text.length > MAX_OUTPUT_CHARS * 2) text = text.slice(-MAX_OUTPUT_CHARS * 2);
				}
				options.onData(data);
			};
			try {
				const result = await local.exec(command, cwd, { ...options, onData });
				const output = excluded ? "" : trimOutput(stripVTControlCharacters(text + decoder.decode()).replace(/\r/g, "").split("\n"));
				done({ kind: "ran", ran, excluded, exitCode: result.exitCode, output });
				return result;
			} catch (error) {
				done({ kind: "failed", ran, message: (error as Error).message });
				throw error;
			}
		},
	};
}

/** What the tool tells the agent once the wait for a prompt run ends. */
export function promptRunText(run: PromptRun, offered: string, waitMs: number): string {
	const shown = `! ${offered}`;
	if (run.kind === "timeout") {
		return `robot_hand waited ${waitWords(waitMs)} and saw no run of \`${shown}\` from the prompt. It took the command back out of the prompt, so nothing ran. ${REPORT_IT}`;
	}
	if (run.kind === "gone") {
		return `robot_hand waited ${waitWords(waitMs)} for \`${shown}\`; the prompt no longer holds the command as handed over, and robot_hand saw no run of it, so whether it ran is unknown. Any edited line in the prompt was left alone. ${REPORT_IT}`;
	}
	if (run.kind === "message") {
		return `The user sent a message while \`${shown}\` waited in the prompt, and robot_hand saw no run of it, so whether it ran is unknown. Read their message and respond to it.`;
	}
	if (run.kind === "aborted") {
		return `The turn was aborted while \`${shown}\` waited in the prompt. It is still there and runs only when the user presses Enter; its output then returns as a new message.`;
	}
	const edited = run.ran === offered ? "" : ` (edited from \`${offered}\`)`;
	if (run.kind === "failed") return `The user ran \`${run.ran}\` from their prompt${edited}, but it failed to run: ${run.message}.`;
	const code = run.exitCode === null ? "It ended without an exit code." : `Exit code ${run.exitCode}.`;
	if (run.excluded) return `The user ran this from their prompt with \`!!\`${edited}, which keeps its output out of your context. ${code}`;
	return [`The user ran this from their prompt${edited}. ${code}`, "", "```", `$ ${run.ran}`, run.output, "```", "", "Read the output and respond to it."].join("\n");
}
