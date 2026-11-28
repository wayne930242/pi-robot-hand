/**
 * Sessions that close as their turn ends. A subagent launched with auto-exit (pi-herdr-agents and its Maestro fork set
 * `PI_SUBAGENT_AUTO_EXIT=1`) shuts down when a turn settles, and a persistent specialist (`PI_SUBAGENT_PERSISTENT=1`)
 * reports its task done there. A command left in such a session's prompt, clipboard, or Herdr pane would run after the
 * session stopped listening, so its result would reach no one: there robot_hand and secret_drop hold the tool call
 * until the user acts or the wait runs out.
 */

import { readFileSync } from "node:fs";

/** How long a closing session waits for the user by default. */
export const WAIT_MINUTES = 30;

export function closesWithTurn(env: NodeJS.ProcessEnv): boolean {
	return env.PI_SUBAGENT_AUTO_EXIT === "1" || env.PI_SUBAGENT_PERSISTENT === "1";
}

/** The wait in milliseconds: `subagentWaitMinutes` in robot-hand.json when it is a positive number, else WAIT_MINUTES. */
export function loadWaitMs(file: string): number {
	try {
		const data = JSON.parse(readFileSync(file, "utf8")) as { subagentWaitMinutes?: unknown };
		const minutes = data.subagentWaitMinutes;
		if (typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0) return Math.round(minutes * 60_000);
	} catch {}
	return WAIT_MINUTES * 60_000;
}

/** The wait as words for the agent. */
export function waitWords(ms: number): string {
	if (ms >= 60_000) {
		const minutes = Math.round(ms / 60_000);
		return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	}
	const seconds = Math.max(1, Math.round(ms / 1000));
	return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** The call's own signal joined with the wait's end; `timedOut` tells the two apart, an abort winning. */
export function deadline(signal: AbortSignal | undefined, ms: number) {
	const timer = new AbortController();
	const handle = setTimeout(() => timer.abort(), ms);
	return {
		signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
		get timedOut(): boolean {
			return timer.signal.aborted && !signal?.aborted;
		},
		dispose(): void {
			clearTimeout(handle);
		},
	};
}

/** What reporting back to the caller means, said once for every way a closing session's hand-over ends unseen. */
export const REPORT_IT =
	"This session closes when your turn ends: put the command, why it must run, and what happened to it in your final report for your caller.";
