// A session that closes as its turn ends (an auto-exit subagent, or a persistent specialist whose task ends there) must
// never lose a handed command: robot_hand and secret_drop hold the tool call until the user runs, declines, or the wait
// runs out, and the result carries what happened. A long-lived main keeps handing over and returning at once.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionContext, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { HandSelect, type Picked } from "../src/hand-select.ts";
import { startMarker } from "../src/herdr.ts";
import { createRobotHand } from "../src/index.ts";
import secretDrop from "../src/secret-drop/index.ts";
import { closesWithTurn, loadWaitMs, WAIT_MINUTES } from "../src/wait.ts";

const plain = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const AUTO_EXIT = { PI_SUBAGENT_AUTO_EXIT: "1" };
type Handler = (event: unknown, ctx: unknown) => unknown;

const scratch: string[] = [];
function dir(prefix: string): string {
	const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	scratch.push(path);
	return path;
}
test.after(() => {
	for (const path of scratch) rmSync(path, { recursive: true, force: true });
});

// An agent dir whose robot-hand.json sets the wait; minutes may be a fraction.
function agentDirWith(minutes?: number): string {
	const agentDir = dir("robot-hand-agent-");
	if (minutes !== undefined) writeFileSync(join(agentDir, "robot-hand.json"), JSON.stringify({ subagentWaitMinutes: minutes }));
	return agentDir;
}

interface Setup {
	env: NodeJS.ProcessEnv;
	editor: string;
	agentDir: string;
	tmp: string;
	herdr: (args: string[]) => { stdout: string; code: number };
	// What the clipboard's follow-up question answers; undefined is Esc.
	input: (title: string, signal?: AbortSignal) => Promise<string | undefined>;
}

// Starts robot_hand the way pi does, with the user picking the choice that matches `pick`, and returns at once with the
// call still running, so a test can act as the user while the tool waits.
function start(params: Record<string, unknown>, pick: RegExp, setup: Partial<Setup> = {}) {
	const handlers = new Map<string, Handler[]>();
	const state = { editor: setup.editor ?? "", copied: [] as string[], herdr: [] as string[][], herdrOptions: [] as unknown[], sent: [] as unknown[], blocked: [] as unknown[], selects: 0, inputs: [] as string[] };
	let tool: ToolDefinition | undefined;
	const pi = {
		registerTool: (definition: ToolDefinition) => {
			tool = definition;
		},
		events: { emit: (channel: string, data: unknown) => channel === "herdr:blocked" && state.blocked.push(data), on: () => () => {} },
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		exec: async (_bin: string, args: string[], options?: unknown) => {
			state.herdr.push(args);
			state.herdrOptions.push(options);
			return { stderr: "", killed: false, ...(setup.herdr?.(args) ?? { stdout: "", code: 0 }) };
		},
		sendMessage: (message: unknown) => state.sent.push(message),
	} as unknown as ExtensionAPI;
	createRobotHand(
		async (text) => {
			state.copied.push(text);
		},
		setup.env ?? AUTO_EXIT,
		setup.tmp ?? tmpdir(),
		setup.agentDir ?? agentDirWith(),
	)(pi);
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: "/repo",
		isProjectTrusted: () => false,
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getBranch: () => [] },
		ui: {
			getEditorText: () => state.editor,
			setEditorText: (text: string) => {
				state.editor = text;
			},
			notify: () => {},
			input: async (title: string, _placeholder?: string, options?: { signal?: AbortSignal }) => {
				state.inputs.push(title);
				return (setup.input ?? (async () => undefined))(title, options?.signal);
			},
			custom: async (factory: (...args: unknown[]) => HandSelect) => {
				let result: Picked | null = null;
				const select = factory({ requestRender: () => {} }, plain, {}, (value: Picked) => {
					result = value;
				});
				state.selects++;
				const at = select.props.labels.findIndex((label) => pick.test(label));
				assert.ok(at >= 0, `no choice matches ${pick}: ${select.props.labels.join(" | ")}`);
				for (let i = 0; i < at; i++) select.handleInput("\x1b[B");
				select.handleInput("\r");
				return result;
			},
		},
	} as unknown as ExtensionContext;
	assert.ok(tool);
	let settled = false;
	const call = tool.execute("call-1", params as never, undefined, undefined, ctx).finally(() => {
		settled = true;
	});
	const emit = async (name: string, event: unknown) => {
		let out: unknown;
		for (const handler of handlers.get(name) ?? []) out ??= await handler(event, ctx);
		return out;
	};
	return { call, state, emit, settled: () => settled, text: async () => textOf(await call) };
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
	const first = result.content[0];
	return first?.type === "text" ? (first.text ?? "") : "";
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

// pi runs a `!` command through the operations a user_bash handler returns, streaming its output to onData.
async function runFromPrompt(emit: (name: string, event: unknown) => Promise<unknown>, command: string, excludeFromContext = false) {
	const handled = (await emit("user_bash", { type: "user_bash", command, excludeFromContext, cwd: "/repo" })) as
		| { operations?: { exec: (command: string, cwd: string, options: { onData: (data: Buffer) => void }) => Promise<{ exitCode: number | null }> } }
		| undefined;
	assert.ok(handled?.operations, "robot_hand takes the run so it can read the output");
	const shown: string[] = [];
	const { exitCode } = await handled.operations.exec(command, tmpdir(), { onData: (data) => shown.push(data.toString()) });
	return { exitCode, shown: shown.join("") };
}

test("an auto-exit child's prompt hand-over holds the call until the user runs it, and the result carries the output", async () => {
	const { call, state, emit, settled } = start({ command: "printf 'upgraded\\n'; exit 3", reason: "需要 sudo" }, /prompt/);
	await tick();
	assert.equal(state.editor, "! printf 'upgraded\\n'; exit 3");
	assert.equal(settled(), false, "the turn cannot end while the command waits in the prompt: an auto-exit child would close and lose it");
	assert.deepEqual(state.blocked.at(-1), { active: true, label: "Waiting for the user to run a command" });

	const { exitCode, shown } = await runFromPrompt(emit, "printf 'upgraded\\n'; exit 3");
	assert.equal(exitCode, 3);
	assert.equal(shown, "upgraded\n", "pi still shows the live output");
	const result = await call;
	const text = textOf(result);
	assert.match(text, /The user ran this from their prompt\. Exit code 3\./);
	assert.match(text, /\$ printf 'upgraded\\n'; exit 3\nupgraded\n```/);
	assert.equal(result.terminate, false, "the agent goes on to write its report");
	assert.equal((result.details as { run?: string }).run, "ran");
	assert.deepEqual(state.blocked.at(-1), { active: false });
	assert.equal(await emit("user_bash", { type: "user_bash", command: "ls", excludeFromContext: false, cwd: "/repo" }), undefined, "later `!` commands are pi's again");
});

test("an edited command is reported as edited, and `!!` output stays out of the result", async () => {
	const edited = start({ command: "echo one", reason: "x" }, /prompt/);
	await tick();
	await runFromPrompt(edited.emit, "echo two");
	assert.match(await edited.text(), /from their prompt \(edited from `echo one`\)\. Exit code 0\.[\s\S]*\$ echo two\ntwo/);

	const hidden = start({ command: "echo secret-ish", reason: "x" }, /prompt/);
	await tick();
	await runFromPrompt(hidden.emit, "echo secret-ish", true);
	const text = await hidden.text();
	assert.match(text, /from their prompt with `!!`, which keeps its output out of your context\. Exit code 0\./);
	assert.doesNotMatch(text, /\nsecret-ish/);
});

test("when the wait runs out, the command leaves the prompt, the draft returns, and the agent is told to report it", async () => {
	const { call, state, settled } = start({ command: "sudo reboot", reason: "重開機" }, /prompt/, { editor: "my draft", agentDir: agentDirWith(0.002) });
	await tick(40);
	assert.equal(settled(), false);
	const result = await call;
	const text = textOf(result);
	assert.match(text, /no run of `! sudo reboot`/);
	assert.match(text, /nothing ran/);
	assert.match(text, /final report/);
	assert.equal(state.editor, "my draft");
	assert.equal(result.terminate, false);
	assert.equal((result.details as { run?: string }).run, "timeout");
});

test("a message from the user while the command waits ends the wait", async () => {
	const { call, emit, settled } = start({ command: "make deploy", reason: "部署" }, /prompt/);
	await tick();
	await emit("input", { type: "input", text: "先不要", source: "interactive", streamingBehavior: "steer" });
	const text = await call;
	assert.equal(settled(), true);
	assert.match(textOf(text), /sent a message while `! make deploy` waited.*whether it ran is unknown/s);
	assert.doesNotMatch(textOf(text), /nothing ran/);
});

test("an auto-exit child cannot hand a pi command: it would only run after the session closed", async () => {
	const { call, state } = start({ command: "/reload", reason: "載入新設定", kind: "pi" }, /prompt/, { editor: "draft" });
	await assert.rejects(call, /closes when your turn ends.*final report/s);
	assert.equal(state.selects, 0, "nothing is offered");
	assert.equal(state.editor, "draft");
});

test("a clipboard hand-over waits for the user's word on the run", async () => {
	const said = start({ command: "make deploy", reason: "在正式機執行" }, /clipboard/, { input: async () => "跑完了，全綠" });
	const text = await said.text();
	assert.deepEqual(said.state.copied, ["make deploy"]);
	assert.equal(said.state.inputs.length, 1);
	assert.match(text, /copied the command.*their note: "跑完了，全綠"/s);

	const esc = start({ command: "make deploy", reason: "在正式機執行" }, /clipboard/);
	assert.match(await esc.text(), /did not run it/);

	const late = start({ command: "make deploy", reason: "x" }, /clipboard/, {
		agentDir: agentDirWith(0.001),
		input: (_title, signal) => new Promise((resolve) => signal?.addEventListener("abort", () => resolve(undefined))),
	});
	assert.match(await late.text(), /no word from the user.*final report/s);
});

test("a Herdr hand-over in an auto-exit child holds the call and returns the pane's output", async () => {
	const tmp = dir("robot-hand-test-");
	let token = "";
	const herdr = (args: string[]) => {
		if (args[1] === "split") return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p9" } } }), code: 0 };
		if (args[1] === "read") return { stdout: `${startMarker(token)}\nupgraded\n`, code: 0 };
		return { stdout: "", code: 0 };
	};
	const { call, state, settled } = start({ command: "sudo apt upgrade", reason: "需要密碼", default: "herdr-type" }, /Herdr pane \(I press Enter\)/, {
		env: { ...AUTO_EXIT, HERDR_PANE_ID: "w1:p2", PATH: "" },
		tmp,
		herdr,
	});
	await tick(100);
	assert.equal(settled(), false);
	token = readdirSync(join(tmp, "pi-robot-hand"))[0] ?? "";
	writeFileSync(join(tmp, "pi-robot-hand", token, "ran"), "sudo apt upgrade\n");
	writeFileSync(join(tmp, "pi-robot-hand", token, "status"), "0\n");
	const result = await call;
	assert.match(textOf(result), /\$ sudo apt upgrade\nupgraded/);
	assert.equal(result.terminate, false);
	assert.deepEqual(state.sent, [], "no follow-up message: the result is the call's own");
	assert.deepEqual(state.herdr.at(-1), ["pane", "close", "w1:p9"]);
	assert.deepEqual(readdirSync(join(tmp, "pi-robot-hand")), []);
});

test("a Herdr command the user never started is closed when the wait runs out", async () => {
	const tmp = dir("robot-hand-test-");
	const herdr = (args: string[]) => (args[1] === "split" ? { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p9" } } }), code: 0 } : { stdout: "", code: 0 });
	const { call, state } = start({ command: "sudo apt upgrade", reason: "x", default: "herdr-type" }, /Herdr pane \(I press Enter\)/, {
		env: { ...AUTO_EXIT, HERDR_PANE_ID: "w1:p2", PATH: "" },
		tmp,
		herdr,
		agentDir: agentDirWith(0.002),
	});
	const text = textOf(await call);
	assert.match(text, /never started.*closed.*nothing ran.*final report/s);
	assert.deepEqual(state.herdr.at(-1), ["pane", "close", "w1:p9"]);
	assert.deepEqual(readdirSync(join(tmp, "pi-robot-hand")), []);
});

test("a long-lived main still returns as soon as the command is placed", async () => {
	const { call, state, emit } = start({ command: "sudo apt upgrade", reason: "需要 sudo" }, /prompt/, { env: {} });
	const result = await call;
	assert.match(textOf(result), /Nothing has run yet; wait for the user/);
	assert.equal(result.terminate, true);
	assert.equal(state.editor, "! sudo apt upgrade");
	assert.equal(await emit("user_bash", { type: "user_bash", command: "sudo apt upgrade", excludeFromContext: false, cwd: "/repo" }), undefined, "pi runs it");
});

test("which sessions close with their turn, and the configured wait", () => {
	assert.equal(closesWithTurn({ PI_SUBAGENT_AUTO_EXIT: "1" }), true);
	assert.equal(closesWithTurn({ PI_SUBAGENT_PERSISTENT: "1", PI_SUBAGENT_AUTO_EXIT: "0" }), true);
	assert.equal(closesWithTurn({ PI_SUBAGENT_AUTO_EXIT: "0" }), false);
	assert.equal(closesWithTurn({}), false);
	assert.equal(WAIT_MINUTES, 30);
	assert.equal(loadWaitMs(join(agentDirWith(), "robot-hand.json")), 30 * 60_000);
	assert.equal(loadWaitMs(join(agentDirWith(5), "robot-hand.json")), 5 * 60_000);
	for (const bad of [0, -1, "10"]) {
		const agentDir = dir("robot-hand-agent-");
		writeFileSync(join(agentDir, "robot-hand.json"), JSON.stringify({ subagentWaitMinutes: bad }));
		assert.equal(loadWaitMs(join(agentDir, "robot-hand.json")), 30 * 60_000);
	}
});

test("secret_drop in an auto-exit child stops waiting for the apply command when the wait runs out", async () => {
	const agentDir = agentDirWith(0.002);
	const saved = { dir: process.env.PI_CODING_AGENT_DIR, auto: process.env.PI_SUBAGENT_AUTO_EXIT };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_SUBAGENT_AUTO_EXIT = "1";
	try {
		let tool: ToolDefinition | undefined;
		secretDrop({ registerTool: (definition: ToolDefinition) => (tool = definition), registerCommand: () => {}, on: () => {}, events: createEventBus() } as unknown as ExtensionAPI);
		let editor = "draft";
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: agentDir,
			ui: {
				custom: async () => ({ kind: "secret", value: "s3cret-value-1" }),
				getEditorText: () => editor,
				setEditorText: (text: string) => {
					editor = text;
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext;
		const params = { label: "Token", instructions: ["Type it"], format: "env", key: "TOKEN", destination: join(agentDir, ".env") };
		const result = await tool!.execute("call-1", params as never, undefined, undefined, ctx);
		assert.match(textOf(result), /did not run the prefilled apply command within .*not applied.*discarded.*final report/s);
		assert.equal((result.details as { status?: string }).status, "timeout");
		assert.equal(editor, "draft", "the apply command leaves the prompt");
		assert.deepEqual(readdirSync(join(agentDir, "secret-drop", "staging")), [], "the staged value is gone");
	} finally {
		for (const [key, value] of [["PI_CODING_AGENT_DIR", saved.dir], ["PI_SUBAGENT_AUTO_EXIT", saved.auto]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("at the timeout only the command as handed over is taken back; an edited one or an unrelated draft stays, and the outcome is unknown", async () => {
	for (const typed of ["! sudo reboot now", "an unrelated note"]) {
		const wait = start({ command: "sudo reboot", reason: "重開機" }, /prompt/, { editor: "my draft", agentDir: agentDirWith(0.002) });
		await tick();
		wait.state.editor = typed;
		const left = await wait.call;
		assert.equal(wait.state.editor, typed, "a line robot_hand cannot prove it delivered stays");
		assert.match(textOf(left), /no longer holds the command as handed over.*unknown/s);
		assert.doesNotMatch(textOf(left), /nothing ran/);
		assert.equal((left.details as { run?: string }).run, "unknown");
	}
});

// What the Herdr wrapper does as the user presses Enter: it starts unless robot_hand withdrew the command first.
function wrapperStarts(dir: string, command: string): boolean {
	if (existsSync(join(dir, "retracted"))) return false;
	if (existsSync(join(dir, "armed"))) renameSync(join(dir, "armed"), join(dir, "started"));
	writeFileSync(join(dir, "ran"), `${command}\n`);
	return true;
}
const runDir = (args: string[]) => dirname((args[3] ?? "").replace(/^\S+ /, ""));

test("a Herdr command that started before the timeout is waited for to its end", async () => {
	const tmp = dir("robot-hand-test-");
	let token = "";
	const herdr = (args: string[]) => {
		if (args[1] === "split") return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p9" } } }), code: 0 };
		if (args[1] === "run") {
			const at = runDir(args);
			token = at.split("/").at(-1) ?? "";
			wrapperStarts(at, "sudo apt upgrade");
			setTimeout(() => writeFileSync(join(at, "status"), "0\n"), 400);
		}
		if (args[1] === "read") return { stdout: `${startMarker(token)}\nupgraded\n`, code: 0 };
		return { stdout: "", code: 0 };
	};
	const { call, state } = start({ command: "sudo apt upgrade", reason: "x", default: "herdr-run" }, /Run it in a new Herdr pane/, {
		env: { ...AUTO_EXIT, HERDR_PANE_ID: "w1:p2", PATH: "" },
		tmp,
		herdr,
		agentDir: agentDirWith(0.002),
	});
	const result = await call;
	assert.match(textOf(result), /Exit code 0[\s\S]*\$ sudo apt upgrade\nupgraded/);
	assert.equal((result.details as { run?: string }).run, "ran");
	assert.ok(state.herdrOptions.every((options) => typeof (options as { timeout?: unknown } | undefined)?.timeout === "number"), "every herdr call has a time limit");
});

test("an Enter that races the timeout's close never runs a command reported as not run, and a failed close is reported", async () => {
	const tmp = dir("robot-hand-test-");
	let started = false;
	let at = "";
	const herdr = (args: string[]) => {
		if (args[1] === "split") return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p9" } } }), code: 0 };
		if (args[1] === "run") at = runDir(args);
		// The user presses Enter just before the close takes effect, and the close fails.
		if (args[1] === "close") {
			started = wrapperStarts(at, "sudo apt upgrade");
			if (started) writeFileSync(join(at, "status"), "0\n");
			return { stdout: "", code: 1 };
		}
		return { stdout: "", code: 0 };
	};
	const { call } = start({ command: "sudo apt upgrade", reason: "x", default: "herdr-type" }, /Herdr pane \(I press Enter\)/, {
		env: { ...AUTO_EXIT, HERDR_PANE_ID: "w1:p2", PATH: "" },
		tmp,
		herdr,
		agentDir: agentDirWith(0.002),
	});
	const text = textOf(await call);
	assert.equal(started, false, "the withdrawn command cannot start");
	assert.match(text, /nothing ran/);
	assert.match(text, /could not close/);
});

test("secret_drop waits for an apply that started before the timeout instead of reporting it not applied", async () => {
	const agentDir = agentDirWith(0.02);
	const saved = { dir: process.env.PI_CODING_AGENT_DIR, auto: process.env.PI_SUBAGENT_AUTO_EXIT };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_SUBAGENT_AUTO_EXIT = "1";
	try {
		let tool: ToolDefinition | undefined;
		secretDrop({ registerTool: (definition: ToolDefinition) => (tool = definition), registerCommand: () => {}, on: () => {}, events: createEventBus() } as unknown as ExtensionAPI);
		let editor = "";
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: agentDir,
			ui: {
				custom: async () => ({ kind: "secret", value: "s3cret-value-2" }),
				getEditorText: () => editor,
				// The user runs the prefilled command at once; it consumes the secret, then outlasts the wait.
				setEditorText: (text: string) => {
					editor = text;
					if (text.startsWith("! ")) spawn("/bin/sh", ["-c", text.slice(2)], { cwd: agentDir, stdio: "ignore" });
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext;
		const params = { label: "Token", instructions: ["Type it"], format: "command", command: "cat {secret} > got; sleep 2" };
		const result = await tool!.execute("call-1", params as never, undefined, undefined, ctx);
		assert.equal((result.details as { status?: string }).status, "applied", textOf(result));
		assert.equal(readFileSync(join(agentDir, "got"), "utf8"), "s3cret-value-2");
	} finally {
		for (const [key, value] of [["PI_CODING_AGENT_DIR", saved.dir], ["PI_SUBAGENT_AUTO_EXIT", saved.auto]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("secret_drop calls a claimed value with no report unknown: it keeps the value redacted and the destination protected", async () => {
	const agentDir = agentDirWith();
	const saved = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		let tool: ToolDefinition | undefined;
		const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
		secretDrop({ registerTool: (definition: ToolDefinition) => (tool = definition), registerCommand: (name: string, command: never) => (commands[name] = command), on: () => {}, events: createEventBus() } as unknown as ExtensionAPI);
		let editor = "";
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: agentDir,
			ui: {
				custom: async () => ({ kind: "secret", value: "s3cret-value-3" }),
				getEditorText: () => editor,
				// An apply run claims the value and dies before it reports.
				setEditorText: (text: string) => {
					editor = text;
					const staged = text.match(/--from (\S+)/)?.[1];
					if (staged) renameSync(join(agentDir, staged), `${join(agentDir, staged)}.claimed.999999`);
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext;
		const destination = join(agentDir, ".env");
		const params = { label: "Token", instructions: ["Type it"], format: "env", key: "TOKEN", destination };
		const result = await tool!.execute("call-1", params as never, undefined, undefined, ctx);
		assert.equal((result.details as { status?: string }).status, "unknown", textOf(result));
		assert.match(textOf(result), /unknown/);
		const notes: string[] = [];
		await commands["secret-drop"]?.handler("", { cwd: agentDir, ui: { notify: (text: string) => notes.push(text) } });
		assert.match(notes.join("\n"), new RegExp(destination.replace(/[.]/g, "\\.")), "the destination is protected");
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
});
