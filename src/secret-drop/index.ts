/**
 * pi-secret-drop: the user types a secret into a masked dialog, the extension stages it outside
 * the project, and pre-fills a `!` command that the user runs to apply it. The model only sees
 * where the secret went and the apply script's length check.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { access } from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { checkOverwrite, checkValue, describePlacement, extractSecret, type Placement, validateSyntax } from "../../lib/placement.ts";
import { parseFileMode, readExisting } from "../../lib/write.ts";
import { settingsPath } from "../check.ts";
import { closesWithTurn, deadline, loadWaitMs, waitWords } from "../wait.ts";
import { canonicalPath, checkToolCall } from "./guard.ts";
import { findLegacySecretDrop, legacyNotice } from "./legacy.ts";
import { Redactor, serveRedaction } from "./redact.ts";
import { Registry } from "./registry.ts";
import { type DialogResult, dialogOptions, SecretInput } from "./secret-input.ts";
import {
	type ApplyPlan,
	buildApplyCommand,
	clearStale,
	discardStaged,
	displayPath,
	newStagedPath,
	retractStaged,
	stageSecret,
	waitForResult,
} from "./stage.ts";

const APPLY_SCRIPT = fileURLToPath(new URL("../../dist/apply.js", import.meta.url));

interface DropDetails {
	target: string;
	command: string;
	/** `timeout`: in a session that closes with its turn, the apply command was not run in time. */
	/** `unknown`: the apply run started but did not report, or the turn was aborted while it ran. */
	status: "entering" | "staged" | "cancelled" | "reply" | "applied" | "timeout" | "unknown";
	message?: string;
}

const Params = Type.Object({
	label: Type.String({ description: "Which secret to enter, in the user's language." }),
	instructions: Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		maxItems: 10,
		description:
			"Numbered steps: exact URL/menu, clicks and fields (name, scope, permissions, expiration), what to copy. If already known, say which value to enter.",
	}),
	url: Type.Optional(Type.String({ description: "Link to create or find the secret." })),
	format: Type.Optional(
		StringEnum(["env", "regex", "file", "command"] as const, {
			description:
				"env: replace or append KEY=value. regex: replace group 1 or whole match in existing file. file: whole file. command: consume staged file. Default: env if key, command if command, else file.",
		}),
	),
	destination: Type.Optional(
		Type.String({
			description:
				"env/regex/file target, cwd-relative or with ~; written by user-run apply command.",
		}),
	),
	key: Type.Optional(Type.String({ description: "env: variable name." })),
	quote: Type.Optional(StringEnum(["auto", "none", "single", "double"] as const, { description: "env: value quoting. Default auto." })),
	regex: Type.Optional(Type.String({ description: "JavaScript regex for the secret slot." })),
	flags: Type.Optional(Type.String({ description: "regex: flags such as 'm' or 'g'." })),
	fileMode: Type.Optional(
		Type.String({ description: "Octal mode; default 600 if new, else unchanged." }),
	),
	overwrite: Type.Optional(
		Type.Boolean({
			description:
				"file: allow replacing an existing single-secret file. For multi-value files use env/regex.",
		}),
	),
	command: Type.Optional(
		Type.String({
			description:
				"Shell command consuming the staged file (substitute its path for {secret}). Stdout is discarded; redirect needed output to files.",
		}),
	),
});

interface DropParams {
	format?: "env" | "regex" | "file" | "command";
	destination?: string;
	key?: string;
	quote?: "auto" | "none" | "single" | "double";
	regex?: string;
	flags?: string;
	fileMode?: string;
	overwrite?: boolean;
	command?: string;
}

/** What the tool returns when the user replied instead of entering the secret. */
export function replyResult(text: string): string {
	return [
		`The user did not enter the secret and replied instead: "${text}". Nothing was staged.`,
		"If they asked a question, answer it in chat, then call secret_drop again when they are ready.",
		"If they said the secret is already stored somewhere, or is not needed, do not call secret_drop again for it: point the program at that location without reading or printing the value, and ask the user when the location is unclear. secret_drop does not guard that location: reads of it are not blocked and its value is not redacted, so keeping it out of the conversation is on you.",
	].join(" ");
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

async function buildPlan(params: DropParams, cwd: string): Promise<ApplyPlan> {
	const format = params.format ?? (params.key ? "env" : params.command ? "command" : "file");
	if (format === "command") {
		if (!params.command) throw new Error("format=command requires `command`.");
		if (!params.command.includes("{secret}")) throw new Error("`command` must reference {secret}, the staged file path.");
		return { format: "exec", command: params.command };
	}
	if (!params.destination) throw new Error(`format=${format} requires \`destination\`.`);
	let placement: Placement;
	if (format === "env") {
		if (!params.key) throw new Error("format=env requires `key`.");
		placement = { mode: "env", key: params.key, quote: params.quote ?? "auto" };
	} else if (format === "regex") {
		if (!params.regex) throw new Error("format=regex requires `regex`.");
		placement = { mode: "regex", pattern: params.regex, flags: params.flags ?? "" };
	} else {
		placement = { mode: "file" };
	}
	validateSyntax(placement);
	parseFileMode(params.fileMode);
	const destination = canonicalPath(params.destination, cwd);
	const overwrite = params.overwrite === true;
	const refused = checkOverwrite(placement, await exists(destination), overwrite);
	if (refused) throw new Error(refused);
	return { format: "placement", destination, placement, fileMode: params.fileMode, overwrite };
}

export default function secretDrop(pi: ExtensionAPI) {
	const legacy = findLegacySecretDrop(getAgentDir(), process.cwd());
	if (legacy) {
		pi.on("session_start", async (_event, ctx) => {
			if (ctx.hasUI) ctx.ui.notify(legacyNotice(legacy), "warning");
		});
		return;
	}
	const home = join(getAgentDir(), "secret-drop");
	const stagingDir = join(home, "staging");
	const registry = new Registry(join(home, "registry.json"));
	const redactor = new Redactor();
	// Values fed to a command reach no file, so no registry entry brings them back after a clear.
	const commandValues = new Set<string>();
	// Values staged by calls still running, kept when an unapplied value is dropped.
	const staging = new Set<string>();
	serveRedaction(pi.events, redactor);

	const isProtected = (path: string): boolean => {
		const staging = canonicalPath(stagingDir, "/");
		return path === staging || path.startsWith(`${staging}${sep}`) || registry.paths().has(path);
	};

	async function reloadSecrets(): Promise<void> {
		await registry.load();
		for (const entry of registry.list()) {
			const content = await readExisting(entry.path).catch(() => undefined);
			if (content === undefined) continue;
			const secret = extractSecret(content, entry.placement);
			if (secret) redactor.add(secret);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		try {
			await clearStale(stagingDir);
			await reloadSecrets();
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`secret-drop: ${(error as Error).message}`, "error");
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		const reason = checkToolCall(event.toolName, event.input, ctx.cwd, isProtected);
		if (!reason) return undefined;
		if (ctx.hasUI) ctx.ui.notify("secret-drop blocked a tool call that touches a secret file", "warning");
		return { block: true, reason };
	});

	pi.on("tool_result", async (event) => {
		const content = redactor.redactDeep(event.content);
		return content === event.content ? undefined : { content };
	});

	pi.on("context", async (event) => {
		const messages = redactor.redactDeep(event.messages);
		return messages === event.messages ? undefined : { messages };
	});

	pi.registerTool({
		name: "secret_drop",
		label: "Secret Drop",
		description:
			"Collect a secret in a masked dialog, or return the user's Tab reply. Stages input outside the project and prefills a `!` apply command; waits for the user to run it. Reports changes and a length check, never the value. After apply, reads/prints of destinations are blocked and tool output redacts the value.",
		promptSnippet: "Accept a secret without exposing its value to the agent",
		promptGuidelines: [
			"Use secret_drop for any credential going to a file or command. Never ask for secrets in chat; let programs consume secret files without reading or printing them yourself.",
			"Use the user's language for label and complete instructions. For new browser-created secrets, if their signed-in profile is already open to you, ask with your question tool to prepare up to the final Create button. The user presses it and copies the value. Make no further browser calls in that session, whatever secret_drop returns, until the user confirms through your question tool that the tab is closed. For existing secrets give URL and steps; never open the value page. If declined, give full steps.",
			"On a Tab question, answer and call secret_drop again. If they name an existing storage location, use it without reading the value; do not ask again.",
		],
		parameters: Params,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (ctx.mode !== "tui") {
				throw new Error("secret_drop needs the interactive terminal UI; ask the user to write the secret themselves.");
			}
			const plan = await buildPlan(params, ctx.cwd);
			const replacesFile =
				plan.format === "placement" && plan.placement.mode === "file" && plan.overwrite === true && (await exists(plan.destination));
			const staged = newStagedPath(stagingDir);
			const command = `! ${buildApplyCommand(APPLY_SCRIPT, staged, plan, ctx.cwd)}`;
			const target =
				plan.format === "exec" ? "command" : `${displayPath(plan.destination, ctx.cwd)} (${describePlacement(plan.placement)})`;
			const details: DropDetails = { target, command, status: "entering" };
			const next =
				"Enter here stages the value. Your prompt then holds a ! command; press Enter on it to apply. The agent never sees the value.";
			const check = (candidate: string): string | undefined =>
				plan.format === "exec" ? (candidate.length === 0 ? "Value is empty." : undefined) : checkValue(plan.placement, candidate);

			onUpdate?.({ content: [{ type: "text", text: "Waiting for the user to enter the secret..." }], details });
			pi.events.emit("herdr:blocked", { active: true, label: "Waiting for secret input" });
			let draft: string | undefined;
			// A value that was never applied protects nothing: once its call ends it stops being redacted,
			// unless something applied earlier holds the same value.
			let unapplied: string | undefined;
			let stagedValue: string | undefined;
			try {
				const choice = await ctx.ui.custom<DialogResult | null>(
					(tui, theme, _keybindings, done) => {
						const input = new SecretInput(
							{
								title: "Secret Drop",
								label: params.label,
								steps: params.instructions,
								url: params.url,
								rows: [
									["Goes to", plan.format === "exec" ? `the command ${params.command}` : target],
									["Next", next],
								],
								warning: replacesFile ? "Replaces the entire existing file" : undefined,
								footer: "Stuck, or is the secret already saved somewhere? Press Tab and reply; the dialog closes and the agent reads it.",
								check,
							},
							theme,
							() => tui.requestRender(),
							done,
						);
						if (signal?.aborted) input.cancel();
						else signal?.addEventListener("abort", () => input.cancel(), { once: true });
						return input;
					},
					dialogOptions(),
				);
				if (choice === null || choice === undefined) {
					return {
						content: [{ type: "text", text: "User cancelled; nothing was staged or applied." }],
						details: { ...details, status: "cancelled" },
					};
				}
				if (choice.kind === "reply") {
					return {
						content: [{ type: "text", text: replyResult(choice.text) }],
						details: { ...details, status: "reply", message: choice.text },
					};
				}
				const value = choice.value;

				if (!redactor.has(value)) unapplied = value;
				redactor.add(value);
				staging.add(value);
				stagedValue = value;
				if (plan.format === "exec") commandValues.add(value);
				await stageSecret(staged, value, stagingDir);
				draft = ctx.ui.getEditorText();
				ctx.ui.setEditorText(command);
				ctx.ui.notify("Secret staged. Review the prefilled ! command and press Enter to apply it.", "info");
				onUpdate?.({
					content: [{ type: "text", text: "Secret staged; waiting for the user to run the prefilled ! command..." }],
					details: { ...details, status: "staged" },
				});

				// A session that closes with its turn stops waiting in time, so the agent can still report the secret is missing.
				const waitMs = closesWithTurn(process.env) ? loadWaitMs(settingsPath(getAgentDir())) : undefined;
				const limit = waitMs === undefined ? undefined : deadline(signal, waitMs);
				let result = await waitForResult(staged, limit?.signal ?? signal).finally(() => limit?.dispose());
				if (result === null) {
					// Withdraw the value, racing the apply run's claim: only a won withdrawal means it was not applied.
					if (await retractStaged(staged)) {
						if (limit?.timedOut && waitMs !== undefined) {
							const back = ctx.ui.getEditorText() === command;
							if (back && draft !== undefined) ctx.ui.setEditorText(draft);
							return {
								content: [
									{
										type: "text",
										text: `The user did not run the prefilled apply command within ${waitWords(waitMs)}, so the secret was not applied: the staged value was withdrawn and discarded${back ? " and the command taken back out of the prompt" : ", so the apply command no longer works"}. This session closes when your turn ends: say in your final report for your caller that "${params.label}" still has to be entered (${target}).`,
									},
								],
								details: { ...details, status: "timeout" },
							};
						}
						return {
							content: [{ type: "text", text: "Aborted before the user applied the secret; the staged value was discarded." }],
							details: { ...details, status: "cancelled" },
						};
					}
					// The apply run claimed the value before the withdrawal: it started, so wait for its report.
					result = signal?.aborted ? null : await waitForResult(staged, signal);
				}
				if (result === null || result.unknown) {
					// It may have applied: keep the value redacted and its destination protected.
					unapplied = undefined;
					if (plan.format === "placement") {
						await registry.upsert({ path: plan.destination, placement: plan.placement, label: params.label, updatedAt: new Date().toISOString() });
					}
					const why = result === null ? "the turn was aborted while it ran" : result.message;
					return {
						content: [
							{
								type: "text",
								text: `The user started the apply command, but ${why}, so whether "${params.label}" was applied to ${target} is unknown. Do not read the destination; ask the user, or say so in your report.`,
							},
						],
						details: { ...details, status: "unknown" },
					};
				}
				if (!result.ok) {
					throw new Error(
						redactor.redactText(`Apply failed: ${result.message}. The staged value was discarded; call secret_drop again to retry.`),
					);
				}
				unapplied = undefined;
				if (plan.format === "placement") {
					await registry.upsert({
						path: plan.destination,
						placement: plan.placement,
						label: params.label,
						updatedAt: new Date().toISOString(),
					});
				}
				const protection = plan.format === "placement" ? " The destination is now protected; programs consume it, the agent does not read it." : "";
				return {
					content: [{ type: "text", text: `Applied: ${result.message}.${protection}` }],
					details: { ...details, status: "applied", message: result.message },
				};
			} finally {
				pi.events.emit("herdr:blocked", { active: false });
				await discardStaged(staged);
				if (stagedValue !== undefined) staging.delete(stagedValue);
				if (unapplied !== undefined) {
					commandValues.delete(unapplied);
					redactor.clear();
					for (const kept of [...commandValues, ...staging]) redactor.add(kept);
					await reloadSecrets().catch(() => undefined);
				}
				if (draft !== undefined && ctx.ui.getEditorText() === command) ctx.ui.setEditorText(draft);
			}
		},

		renderCall(args, theme) {
			const where = args.destination ?? args.command ?? "";
			const head = `${theme.fg("toolTitle", theme.bold("secret_drop "))}${theme.fg("muted", where)} ${theme.fg("dim", args.label)}`;
			// The steps stay readable here when the dialog has to shorten them.
			const steps = (args.instructions ?? []).map((step, i) => `  ${theme.fg("accent", `${i + 1}.`)} ${step}`);
			const url = args.url ? [`  ${theme.fg("muted", "Open")} ${theme.fg("accent", args.url)}`] : [];
			return new Text([head, ...steps, ...url].join("\n"), 0, 0);
		},

		renderResult(result, _options, theme) {
			const details = result.details as DropDetails | undefined;
			if (!details || typeof details.status !== "string") {
				const first = result.content[0];
				return new Text(first?.type === "text" ? first.text : "", 0, 0);
			}
			if (details.status === "entering") return new Text(theme.fg("dim", `Waiting for secret input → ${details.target}`), 0, 0);
			if (details.status === "staged") return new Text(theme.fg("dim", `Staged — press Enter on: ${details.command}`), 0, 0);
			if (details.status === "cancelled") return new Text(theme.fg("warning", "Cancelled — nothing applied"), 0, 0);
			if (details.status === "unknown") return new Text(theme.fg("warning", "Started — whether it applied is unknown"), 0, 0);
			if (details.status === "timeout") return new Text(theme.fg("warning", "Not applied in time — the staged value was discarded"), 0, 0);
			if (details.status === "reply") return new Text(theme.fg("warning", `Replied instead — nothing applied: ${details.message ?? ""}`), 0, 0);
			return new Text(`${theme.fg("success", "✓ ")}${theme.fg("text", details.message ?? details.target)}`, 0, 0);
		},
	});

	pi.registerCommand("secret-drop", {
		description: "List protected secret files, or `forget <path>` to stop protecting one",
		handler: async (args, ctx) => {
			await reloadSecrets();
			const [action, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			if (action === "forget") {
				const target = rest.join(" ");
				if (!target) {
					ctx.ui.notify("Usage: /secret-drop forget <path>", "warning");
					return;
				}
				const removed = await registry.forget(canonicalPath(target, ctx.cwd));
				redactor.clear();
				for (const value of [...commandValues, ...staging]) redactor.add(value);
				await reloadSecrets();
				ctx.ui.notify(removed > 0 ? `No longer protecting ${target}` : `${target} is not protected`, "info");
				return;
			}
			const entries = registry.list();
			if (entries.length === 0) {
				ctx.ui.notify("No protected secret files", "info");
				return;
			}
			const lines = entries.map((entry) => `${entry.path} — ${describePlacement(entry.placement)} (${entry.label})`);
			ctx.ui.notify(`Protected secret files:\n${lines.join("\n")}`, "info");
		},
	});
}
