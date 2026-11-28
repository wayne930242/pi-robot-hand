/**
 * pi-robot-hand: the agent hands the user a command. After the user agrees, it lands in the pi
 * prompt (shell commands as `! command`), the clipboard, or a new Herdr pane. The user decides
 * whether to run it; the agent never does. A Herdr pane closes when its command finishes and the
 * output comes back as a message that starts the agent's next turn. In a session that closes as its turn ends (an
 * auto-exit subagent), the tool call instead holds until the user runs, declines, or the wait runs out, and its result
 * carries what happened (see wait.ts).
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	copyToClipboard,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	afterUserMessage,
	type CheckInput,
	type CheckResult,
	checkSummary,
	failureNote,
	findScripts,
	jevClassifier,
	lastUserText,
	loadCheckModel,
	loadDialogTools,
	loadJevCheck,
	loadSecrets,
	modelRef,
	orderModels,
	redactInput,
	runCheck,
	runJevCheck,
	saveCheckModel,
	settingsPath,
	type Unread,
	type Verdict,
} from "./check.ts";
import { openDialog } from "./dialog.ts";
import { busChoices, type Choice, dialogTitle, type Offer, options, promptText, REMOTE_CANCEL_TEXT, resultText, toOffer } from "./hand.ts";
import { HandSelect, type Picked } from "./hand-select.ts";
import { printable } from "./printable.ts";
import { redactThrough } from "./secret-drop/redact.ts";
import { dialogOptions } from "./secret-drop/secret-input.ts";
import { checkRun, cleanup, type Exec, findShell, type HerdrRun, outcomeText, retractRun, startRun } from "./herdr.ts";
import { capturing, type PromptRun, promptRunText } from "./prompt-run.ts";
import { closesWithTurn, deadline, loadWaitMs, REPORT_IT, waitWords } from "./wait.ts";

/**
 * In a session that closes with its turn, how the wait after the hand-over ended: `ran` (the result carries the output),
 * `failed`, `noted` (the clipboard user's word), `not-run`, `timeout` (taken back from the prompt), `message` (the user
 * wrote instead; no run was seen, so whether it ran is unknown), `unknown`, or `aborted` (the turn was aborted; a main-session follow-up applies). A run that started
 * is waited for to its end; `not-run` and `timeout` are said only when robot_hand's own take-back won.
 */
type RunState = "waiting" | Exclude<PromptRun["kind"], "gone"> | "noted" | "not-run" | "unknown";

interface Waited {
	text: string;
	run: RunState;
}

interface HandDetails {
	command: string;
	status: "waiting" | Choice;
	/** Present in a session that closes with its turn, once the command was placed. */
	run?: RunState;
	/** Present when another extension answered the selector. */
	answeredFrom?: "browser";
	/** Present when another extension cancelled the dialog (`robot-hand:answer` with `cancel: true`); Escape in the terminal leaves it out. */
	cancelledFrom?: "remote";
	/** Present when the user ran the `e` check before choosing. */
	check?: { model: string; verdict: Verdict };
	/** Present when the automatic Jev check finished before the user chose. */
	jev?: { model: string; verdict: Verdict };
	/** How many things the selector listed as run but not read by the checks; present when it listed any. */
	unread?: number;
}

export const HERDR_RESULT_TYPE = "robot-hand-herdr";
export const WATCH_MS = 500;
// How long one herdr call may take before robot_hand stops waiting for it.
export const HERDR_TIMEOUT_MS = 10_000;
// Every this many watch ticks, also check that the pane still exists.
const PANE_CHECK_EVERY = 6;

const Params = Type.Object({
	command: Type.String({
		description: "Shell command without `!`, or Pi slash command (kind: pi).",
	}),
	reason: Type.String({ description: "One short line: actions and purpose, in the user's language." }),
	kind: Type.Optional(
		StringEnum(["shell", "pi"] as const, {
			description:
				"shell (default): prompt as `! command`, clipboard or Herdr. pi: prompt as-is.",
		}),
	),
	default: Type.Optional(
		StringEnum(["prompt", "clipboard", "herdr-type", "herdr-run"] as const, {
			description:
				"Initial selection: prompt (default, no TTY for `!`), clipboard, herdr-type (TTY, falls back to clipboard then prompt), herdr-run (start immediately on selection).",
		}),
	),
});

// How a closing session's wait shows in the transcript.
const RUN_SHOWN: Record<RunState, { text: string; ok?: true; dim?: true }> = {
	waiting: { text: "Waiting for you to run it — this session holds its turn until then", dim: true },
	ran: { text: "Ran — its output went back to the agent", ok: true },
	noted: { text: "Copied — your note went back to the agent", ok: true },
	failed: { text: "The run failed to start" },
	"not-run": { text: "Not run — taken back" },
	timeout: { text: "Not run in time — taken back out of your prompt" },
	message: { text: "You wrote instead — no run of it was seen" },
	unknown: { text: "Whether it ran is unknown" },
	aborted: { text: "Turn aborted while the command waited" },
};

/** What the check reads, gathered once per hand-over on the first `e`. */
async function checkInput(offer: Offer, reason: string, ctx: ExtensionContext, agentDir: string, events: ExtensionAPI["events"]): Promise<CheckInput> {
	const dialogTools = loadDialogTools(settingsPath(agentDir));
	const secrets = await loadSecrets(join(agentDir, "secret-drop"), (text) => redactThrough(events, text));
	const { scripts, unread } = offer.kind === "shell" ? await findScripts(offer.command, ctx.cwd, secrets.isSecret, secrets.redact) : { scripts: [], unread: [] };
	const branch = ctx.sessionManager.getBranch();
	const after = afterUserMessage(branch, secrets.redact, dialogTools);
	return redactInput(
		{ command: offer.command, kind: offer.kind, reason, userMessage: lastUserText(branch, secrets.redact), replies: after.replies, since: after.log, scripts, unread },
		secrets.redact,
	);
}

/**
 * One line for the agent: what the selector told the user the checks could not read. Targets, and the names a
 * detail quotes, are untrusted: each is JSON-escaped, so no line break or quote in a file name reaches the agent raw.
 */
function unreadSummary(unread: readonly Unread[]): string {
	const items = unread.map((item) => `${item.kind} ${JSON.stringify(item.target)} (${JSON.stringify(item.detail).slice(1, -1)})`).join("; ");
	return `The selector told the user the checks could not read all of what the command runs: ${items}.`;
}

function lostText(run: HerdrRun, error: unknown): string {
	return `robot_hand lost track of the Herdr pane ${run.paneId} running \`${run.command}\`: ${(error as Error).message}. Its result is unknown; ask the user.`;
}

export function createRobotHand(
	copy: (text: string) => Promise<void> = copyToClipboard,
	env: NodeJS.ProcessEnv = process.env,
	tmp: string = tmpdir(),
	agentDir: string = getAgentDir(),
) {
	return function robotHand(pi: ExtensionAPI) {
		// Only a session that closes with its turn bounds herdr calls, since its tool call waits on them; a main session's
		// calls run as before.
		const bounded = closesWithTurn(env);
		const exec: Exec = async (args, options) => {
			if (!bounded) {
				const plain = await pi.exec(env.HERDR_BIN_PATH || "herdr", args);
				return { stdout: plain.stdout, code: plain.code };
			}
			const result = await pi.exec(env.HERDR_BIN_PATH || "herdr", args, { timeout: HERDR_TIMEOUT_MS, ...(options?.signal ? { signal: options.signal } : {}) });
			if (result.killed) throw new Error(options?.signal?.aborted ? "the call was cancelled" : `herdr did not answer within ${HERDR_TIMEOUT_MS / 1000} s`);
			return { stdout: result.stdout, code: result.code };
		};
		const runs = new Map<string, { run: HerdrRun; ticks: number; busy: boolean }>();
		let timer: ReturnType<typeof setInterval> | undefined;

		const watch = (): void => {
			for (const entry of runs.values()) {
				if (entry.busy) continue;
				entry.busy = true;
				entry.ticks++;
				const report = (content: string): void => {
					pi.sendMessage({ customType: HERDR_RESULT_TYPE, content, display: true }, { triggerTurn: true, deliverAs: "followUp" });
				};
				checkRun(exec, entry.run, entry.ticks % PANE_CHECK_EVERY === 0)
					.then(async (outcome) => {
						if (!outcome) return;
						runs.delete(entry.run.token);
						await cleanup(entry.run);
						report(outcomeText(outcome, entry.run.command));
					})
					.catch((error: unknown) => {
						runs.delete(entry.run.token);
						report(lostText(entry.run, error));
					})
					.finally(() => {
						entry.busy = false;
						if (runs.size === 0 && timer) {
							clearInterval(timer);
							timer = undefined;
						}
					});
			}
		};

		// Providers whose check failed in this session, with the note the picker shows.
		const failedProviders = new Map<string, string>();

		// A pi slash command placed in the prompt (such as /reload) runs only while pi is idle: from then until
		// the run ends, other tool calls are blocked and the run stops after the current turn.
		let holdForPrompt = false;
		pi.on("tool_call", (event) => {
			if (!holdForPrompt || event.toolName === "robot_hand") return;
			return {
				block: true,
				reason: "A pi command waits in the user's prompt and runs only while pi is idle. Stop here and end your turn.",
				terminate: true,
			};
		});
		pi.on("turn_end", (_event, ctx) => {
			if (holdForPrompt) ctx.abort();
		});
		pi.on("agent_end", () => {
			holdForPrompt = false;
		});

		const watchInBackground = (run: HerdrRun): void => {
			runs.set(run.token, { run, ticks: 0, busy: false });
			timer ??= setInterval(watch, WATCH_MS);
		};

		// In a session that closes with its turn, the prompt hand-over waiting for its `!` run. Any `!` or `!!` the user
		// runs meanwhile is that run, edited or not: the prompt holds the command, and the call holds the agent.
		let promptWait: ((run: PromptRun) => void) | undefined;
		pi.on("user_bash", (event, ctx) => {
			const settle = promptWait;
			if (!settle) return undefined;
			promptWait = undefined;
			// pi's own local backend with the user's shell, as pi runs a `!` command no extension takes.
			const shellPath = SettingsManager.create(event.cwd, agentDir, { projectTrusted: ctx.isProjectTrusted() }).getShellPath();
			return { operations: capturing(createLocalBashOperations({ shellPath }), event.command, event.excludeFromContext, settle) };
		});
		// A message typed while the command waits answers the hand-over: the user wants something else.
		pi.on("input", (event) => {
			const settle = promptWait;
			if (!settle || event.source === "extension") return undefined;
			promptWait = undefined;
			settle({ kind: "message" });
			return undefined;
		});

		const waitForPrompt = async (offer: Offer, text: string, draft: string, signal: AbortSignal | undefined, waitMs: number, ctx: ExtensionContext): Promise<Waited> => {
			const limit = deadline(signal, waitMs);
			try {
				ctx.ui.notify(`Review the command in your prompt and press Enter to run it. This session waits ${waitWords(waitMs)} for it.`, "info");
				const run = await new Promise<PromptRun>((resolve) => {
					promptWait = resolve;
					// A run already under way is waited for to its end; only a command still in the prompt times out.
					const end = (): void => {
						if (promptWait !== resolve) return;
						promptWait = undefined;
						resolve({ kind: limit.timedOut ? "timeout" : "aborted" });
					};
					if (limit.signal.aborted) end();
					else limit.signal.addEventListener("abort", end, { once: true });
				});
				let ended = run;
				if (run.kind === "timeout") {
					// Only the exact text handed over is provably robot_hand's: taking it out now, in this tick, wins over
					// any later Enter. An edited line may be the command or the user's own; it stays, and the outcome is unknown.
					if (ctx.ui.getEditorText() === text) ctx.ui.setEditorText(draft);
					else ended = { kind: "gone" };
				}
				return { text: promptRunText(ended, offer.command, waitMs), run: ended.kind === "gone" ? "unknown" : ended.kind };
			} finally {
				limit.dispose();
			}
		};

		const waitForWord = async (signal: AbortSignal | undefined, waitMs: number, ctx: ExtensionContext): Promise<Waited> => {
			const limit = deadline(signal, waitMs);
			try {
				const note = await ctx.ui.input("Robot Hand: did you run the copied command? Enter sends a note or its output; Esc if you did not run it", "a note, or the output", {
					signal: limit.signal,
				});
				if (note !== undefined) {
					const said = note.trim();
					return said
						? { text: `The user copied the command to the clipboard and ran it outside pi; their note: ${JSON.stringify(said)}. Its output reaches you only through that note.`, run: "noted" }
						: { text: "The user copied the command to the clipboard and says they ran it, without a note; its output did not reach you.", run: "noted" };
				}
				if (limit.timedOut) {
					return { text: `robot_hand copied the command to the clipboard and waited ${waitWords(waitMs)}, but had no word from the user; whether it ran is unknown. ${REPORT_IT}`, run: "unknown" };
				}
				if (signal?.aborted) return { text: "The turn was aborted after the user copied the command; whether it ran is unknown.", run: "aborted" };
				return { text: `The user copied the command to the clipboard but did not run it; nothing ran. ${REPORT_IT}`, run: "not-run" };
			} finally {
				limit.dispose();
			}
		};

		// Polls the pane until its run ends, the pane is lost, or `signal` aborts (undefined then).
		const pollPane = async (run: HerdrRun, signal: AbortSignal): Promise<Waited | undefined> => {
			for (let ticks = 1; ; ticks++) {
				await sleep(WATCH_MS, undefined, { signal }).catch(() => undefined);
				if (signal.aborted) return undefined;
				let outcome: Awaited<ReturnType<typeof checkRun>>;
				try {
					outcome = await checkRun(exec, run, ticks % PANE_CHECK_EVERY === 0, signal);
				} catch (error) {
					if (signal.aborted) return undefined;
					return { text: lostText(run, error), run: "unknown" };
				}
				if (!outcome) continue;
				await cleanup(run);
				return { text: outcomeText(outcome, run.command), run: outcome.kind === "finished" ? "ran" : outcome.kind === "cancelled" ? "not-run" : "unknown" };
			}
		};

		const waitForPane = async (run: HerdrRun, signal: AbortSignal | undefined, waitMs: number): Promise<Waited> => {
			const limit = deadline(signal, waitMs);
			let waited: Waited | undefined;
			try {
				waited = await pollPane(run, limit.signal);
			} finally {
				limit.dispose();
			}
			if (waited) return waited;
			const aborted = (): Waited => {
				// An aborted turn does not close the session, so the pane reports back as it does in a main session.
				watchInBackground(run);
				return { text: `The turn was aborted while \`${run.command}\` waited in Herdr pane ${run.paneId}; when it finishes, the pane closes and its output arrives as a new message.`, run: "aborted" };
			};
			if (!limit.timedOut) return aborted();
			// Withdraw the command, racing the user's Enter: only a won withdrawal means it never ran.
			if (await retractRun(run)) {
				const close = await exec(["pane", "close", run.paneId], { signal }).catch((error: unknown) => ({ code: -1, stdout: (error as Error).message }));
				await cleanup(run);
				const closed = close.code === 0 ? "so it withdrew the command and closed that pane" : `so it withdrew the command, but could not close that pane (${close.stdout.trim() || `exit ${close.code}`}); pressing Enter there runs nothing`;
				return { text: `robot_hand waited ${waitWords(waitMs)} and the user never started \`${run.command}\` in Herdr pane ${run.paneId}, ${closed}; nothing ran. ${REPORT_IT}`, run: "not-run" };
			}
			// The command started before the withdrawal: wait for its end, bounded only by the call itself.
			const ended = await pollPane(run, signal ?? new AbortController().signal);
			return ended ?? aborted();
		};

		pi.on("session_shutdown", () => {
			promptWait?.({ kind: "aborted" });
			promptWait = undefined;
			holdForPrompt = false;
			failedProviders.clear();
			if (timer) clearInterval(timer);
			timer = undefined;
			runs.clear();
		});

		// The terminal selector with the `e` check and the automatic Jev check. Resolves with the picked index,
		// `refuse`, or undefined for Esc or abort, and the last finished checks.
		const pickInTerminal = async (
			title: string,
			labels: string[],
			offer: Offer,
			reason: string,
			ctx: ExtensionContext,
			signal: AbortSignal,
		): Promise<{ picked: Picked; check?: CheckResult; jev?: CheckResult; unread?: Unread[] }> => {
			const settings = settingsPath(agentDir);
			let saved = loadCheckModel(settings);
			let input: Promise<CheckInput> | undefined;
			// Both checks read the same input, gathered once; a failed gathering is retried by the next check.
			const gather = async (): Promise<CheckInput> => {
				input ??= checkInput(offer, reason, ctx, agentDir, pi.events);
				return input.catch((error: unknown) => {
					input = undefined;
					throw error;
				});
			};
			const classify = loadJevCheck(settings) ? jevClassifier(ctx.modelRegistry) : undefined;
			let select: HandSelect | undefined;
			try {
				const picked = await ctx.ui.custom<Picked>((tui, theme, _keybindings, done) => {
					select = new HandSelect(
						{
							title,
							labels,
							models: () => orderModels(ctx.modelRegistry.getAvailable().map(modelRef), ctx.model?.provider, failedProviders),
							note: (ref) => failedProviders.get(ref.slice(0, ref.indexOf("/"))),
							saved: () => saved,
							pick: (model) => {
								saved = model;
								saveCheckModel(settings, model).catch((error: unknown) => ctx.ui.notify(`robot_hand could not save the check model: ${(error as Error).message}`, "warning"));
							},
							check: async (ref, signal) => {
								const model = ctx.modelRegistry.getAvailable().find((candidate) => modelRef(candidate) === ref);
								if (!model) throw new Error("it is no longer signed in");
								const gathered = await gather();
								try {
									const result = await runCheck((m, context, options) => ctx.modelRegistry.complete(m, context, options), model, gathered, signal);
									failedProviders.delete(model.provider);
									return result;
								} catch (error) {
									if (!signal.aborted) failedProviders.set(model.provider, failureNote((error as Error).message));
									throw error;
								}
							},
							// The scan reads local files only and sends nothing, so it runs as the selector opens.
							...(offer.kind === "shell" ? { unread: gather().then((gathered) => gathered.unread ?? []) } : {}),
							...(classify
								? {
										jev: async (signal: AbortSignal) => {
											const gathered = await gather();
											// The user may have chosen while the input was gathered; send nothing then.
											signal.throwIfAborted();
											return runJevCheck(classify, gathered, signal);
										},
									}
								: {}),
						},
						theme,
						() => tui.requestRender(),
						done,
					);
					if (signal.aborted) select.cancel();
					else signal.addEventListener("abort", () => select?.cancel(), { once: true });
					return select;
				}, dialogOptions());
				return { picked, check: select?.result, jev: select?.jevResult, unread: select?.unreadResult };
			} finally {
				select?.cancel();
			}
		};

		pi.registerTool({
			name: "robot_hand",
			label: "Robot Hand",
			description:
				"Hand off one command for the user to run via Pi prompt, clipboard or a Herdr pane. Returns their choice, not execution; in an auto-exit subagent it waits for the run and returns its output. Output from the prompt or finished Herdr pane returns as a message; the pane closes. In the terminal, e checks the command and scripts against your reason; configured Jev (TypeSafe) also checks automatically. Results include verdicts; the user can refuse a mismatch.",
			promptSnippet: "Hand the user a command to run",
			promptGuidelines: [
				"Use robot_hand for commands the user must or asks to run: /reload, interactive/sudo, or guard-blocked commands. Give one command and explain all its actions and purpose in the user's language.",
				"Set default: herdr-type when input needs a TTY (password, sudo, confirmation, ssh, full-screen); Pi's ! has no TTY.",
				"Placement is not execution evidence. Wait for the user or the result message.",
				"If refused as a mismatch, change the command or offer it again with a reason covering everything it does, including the finding. Never reword only to pass the check.",
			],
			parameters: Params,
			executionMode: "sequential",

			async execute(toolCallId, params, signal, onUpdate, ctx) {
				if (!ctx.hasUI) {
					throw new Error("robot_hand needs an interactive pi UI; show the command to the user in chat instead.");
				}
				const offer = toOffer(params.command, params.kind);
				// Checked per call: the session's kind comes from its launch environment.
				const closing = closesWithTurn(env);
				if (closing && offer.kind === "pi") {
					throw new Error(
						`This session closes when your turn ends, and a pi command in its prompt runs only after the turn, when no one is left to read it. Do not hand \`${offer.command}\` here: put it, and why it must run, in your final report for your caller.`,
					);
				}
				const text = promptText(offer);
				const piPane = env.HERDR_PANE_ID;
				const reach = {
					hasDraft: ctx.ui.getEditorText().trim().length > 0,
					canCopy: ctx.mode === "tui",
					inHerdr: ctx.mode === "tui" && Boolean(piPane),
				};
				const choices = options(offer, reach, params.default);

				const title = dialogTitle(offer, params.reason);
				const dialog = openDialog(pi.events, { toolCallId, title, choices: busChoices(choices), copy: offer.command, signal });
				try {
					onUpdate?.({ content: [{ type: "text", text: "Waiting for the user to take the command..." }], details: { command: text, status: "waiting" } });
					pi.events.emit("herdr:blocked", { active: true, label: "Waiting for the user to take a command" });
					let won: number | undefined;
					let refused = false;
					let checked: CheckResult | undefined;
					let jevChecked: CheckResult | undefined;
					let unread: Unread[] | undefined;
					try {
						const labels = choices.map((option) => option.label);
						let at: number | undefined;
						if (dialog.open && ctx.mode === "tui") {
							const picked = await pickInTerminal(title, labels, offer, params.reason, ctx, dialog.signal);
							at = typeof picked.picked === "number" ? picked.picked : undefined;
							refused = picked.picked === "refuse";
							checked = picked.check;
							jevChecked = picked.jev;
							unread = picked.unread;
						} else if (dialog.open) {
							const picked = await ctx.ui.select(title, labels, { signal: dialog.signal });
							const found = labels.indexOf(picked ?? "");
							at = found < 0 ? undefined : found;
						}
						// Settle right after the selector resolves, before anything else can run.
						won = dialog.finish(at);
					} finally {
						pi.events.emit("herdr:blocked", { active: false });
					}
					// Refusing settles the published dialog as a cancel: other answerers never see that choice.
					const cancelledRemotely = dialog.remoteCancel;
					const choice = (won === undefined ? undefined : choices[won]?.choice) ?? (refused && !dialog.remote && !cancelledRemotely ? "refuse" : "cancel");

					// A closing session holds the call after placing the command, until the user acts or the wait runs out.
					const waitMs = closing ? loadWaitMs(settingsPath(agentDir)) : 0;
					const holding = async (wait: () => Promise<Waited>): Promise<Waited> => {
						onUpdate?.({ content: [{ type: "text", text: "Waiting for the user to run the command..." }], details: { command: text, status: choice, run: "waiting" } });
						pi.events.emit("herdr:blocked", { active: true, label: "Waiting for the user to run a command" });
						try {
							return await wait();
						} finally {
							pi.events.emit("herdr:blocked", { active: false });
						}
					};
					let waited: Waited | undefined;
					if (choice === "prompt") {
						const draft = ctx.ui.getEditorText();
						ctx.ui.setEditorText(text);
						if (closing) waited = await holding(() => waitForPrompt(offer, text, draft, signal, waitMs, ctx));
						else {
							if (params.kind === "pi") holdForPrompt = true;
							ctx.ui.notify("Review the command in your prompt and press Enter to run it.", "info");
						}
					} else if (choice === "clipboard") {
						await copy(offer.command);
						ctx.ui.notify("Command copied to the clipboard.", "info");
						if (closing) waited = await holding(() => waitForWord(signal, waitMs, ctx));
					} else if ((choice === "herdr-type" || choice === "herdr-run") && piPane) {
						const run = await startRun(exec, { piPane, cwd: ctx.cwd, tmp, command: offer.command, type: choice === "herdr-type", shell: findShell(env.PATH), answerId: dialog.answerId });
						if (closing) waited = await holding(() => waitForPane(run, signal, waitMs));
						else watchInBackground(run);
					}
					const summary = [jevChecked, checked].map((result) => (result ? `\n\n${checkSummary(result)}` : "")).join("") + (unread?.length ? `\n\n${unreadSummary(unread)}` : "");
					const said = waited?.text ?? (cancelledRemotely ? REMOTE_CANCEL_TEXT : resultText(choice, offer));
					return {
						content: [{ type: "text", text: `${said}${summary}` }],
						details: {
							command: text,
							status: choice,
							...(waited ? { run: waited.run } : {}),
							...(dialog.remote ? { answeredFrom: "browser" } : {}),
							...(cancelledRemotely ? { cancelledFrom: "remote" } : {}),
							...(checked ? { check: { model: checked.model, verdict: checked.verdict } } : {}),
							...(jevChecked ? { jev: { model: jevChecked.model, verdict: jevChecked.verdict } } : {}),
							...(unread?.length ? { unread: unread.length } : {}),
						} satisfies HandDetails,
						// The next move is the user's; a follow-up from the agent would only talk over it. After a decline or
						// refusal the agent answers. A closing session's agent always goes on: its next message is its report.
						terminate: !closing && choice !== "cancel" && choice !== "refuse",
					};
				} finally {
					dialog.dispose();
				}
			},

			renderCall(args, theme) {
				const head = `${theme.fg("toolTitle", theme.bold("robot_hand "))}${theme.fg("dim", printable(args.reason ?? "", true))}`;
				const command = printable(args.command ? (args.kind === "pi" ? args.command : `! ${args.command}`) : "");
				const lines = command.split("\n").map((line: string) => `  ${theme.fg("accent", line)}`);
				return new Text([head, ...lines].join("\n"), 0, 0);
			},

			renderResult(result, _options, theme) {
				const details = result.details as HandDetails | undefined;
				if (!details || typeof details.status !== "string") {
					const first = result.content[0];
					return new Text(first?.type === "text" ? first.text : "", 0, 0);
				}
				if (details.status === "waiting") return new Text(theme.fg("dim", "Waiting for you to take the command"), 0, 0);
				const checks = [details.jev, details.check].filter((check) => check !== undefined);
				const checked =
					checks.map((check) => theme.fg("dim", ` · checked by ${check.model}: ${check.verdict}`)).join("") +
					(details.unread ? theme.fg("warning", ` · ${details.unread} not read by the checks`) : "");
				if (details.run) {
					const shown = RUN_SHOWN[details.run];
					return new Text(`${shown.ok ? theme.fg("success", "✓ ") + shown.text : theme.fg(shown.dim ? "dim" : "warning", shown.text)}${checked}`, 0, 0);
				}
				if (details.status === "prompt") return new Text(`${theme.fg("success", "✓ ")}In your prompt — press Enter to run it${checked}`, 0, 0);
				if (details.status === "clipboard") return new Text(`${theme.fg("success", "✓ ")}Copied to your clipboard${checked}`, 0, 0);
				if (details.status === "herdr-type") return new Text(`${theme.fg("success", "✓ ")}In a new Herdr pane — press Enter there to run it${checked}`, 0, 0);
				if (details.status === "herdr-run") return new Text(`${theme.fg("success", "✓ ")}Running in a new Herdr pane${checked}`, 0, 0);
				if (details.status === "refuse") return new Text(`${theme.fg("warning", "Declined as a mismatch — nothing placed or run")}${checked}`, 0, 0);
				return new Text(`${theme.fg("warning", "Declined — nothing placed or run")}${checked}`, 0, 0);
			},
		});
	};
}

export default createRobotHand();
