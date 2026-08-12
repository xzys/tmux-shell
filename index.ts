import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateTail,
} from "@mariozechner/pi-coding-agent";
import { StringEnum } from "@mariozechner/pi-ai";
import { Type } from "@sinclair/typebox";
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	extractPromptFromCapture,
	isInteractiveShellCommand,
	promptMatchesCapture,
} from "./prompt.ts";

const TOOL_NAME = "tmux_shell";
const DEFAULT_HEIGHT = 10;
const PROMPT_POLL_MS = 300;
const PROMPT_BACKGROUND_POLL_MS = 1000;
const PROMPT_DETECT_TIMEOUT_MS = 5000;
const PROMPT_DEFAULT_TIMEOUT_MS = 30000;
const OPT_PREFIX = "@pi_tmux_shell_";
const OPT_HOST = `${OPT_PREFIX}host`;
const OPT_SESSION = `${OPT_PREFIX}session`;
const OPT_NAME = `${OPT_PREFIX}name`;
const OPT_COMMAND = `${OPT_PREFIX}command`;
const OPT_EXIT_DIR = `${OPT_PREFIX}exit_dir`;
const OPT_PROMPT = `${OPT_PREFIX}prompt`;

interface ManagedPane {
	sessionId: string;
	name: string;
	paneId: string;
	alive: boolean;
	command: string;
	currentCommand: string;
	cwd: string;
	windowId: string;
	paneTop: number;
	exitDir: string;
	prompt: string;
}

function stripAnsi(text: string): string {
	return text
		.replace(/\x1b\].*?(?:\x07|\x1b\\)/g, "")
		.replace(/\x1bPtmux;.*?\x1b\\/g, "")
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[^\[]/g, "")
		.replace(/\r/g, "");
}

function trimPaneOutput(text: string): string {
	return text
		.replace(/\n*Pane is dead \(status \d+(?:, [^)]+)?\)\s*$/m, "")
		.replace(/\n+$/, "")
		.trimEnd();
}

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return slug || "shell";
}

function exitCodeLabel(code: number): string {
	if (code === 0) return "exited successfully (0)";
	const sig = code > 128 ? ` (signal ${code - 128})` : "";
	return `exited with code ${code}${sig}`;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function tmuxCommandQuote(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function makeSessionId(name?: string, command?: string): string {
	const basis = name?.trim() || command?.trim().split(/\s+/)[0] || "shell";
	return `${slugify(basis)}-${randomBytes(3).toString("hex")}`;
}

async function writeTempCaptureFile(text: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-tmux-shell-capture-"));
	const path = join(dir, "capture.txt");
	await writeFile(path, text, "utf8");
	return path;
}

interface SessionMeta {
	sessionId: string;
	name: string;
	paneId: string;
	command: string;
	exitDir: string;
}

interface RunWatch {
	sessionId: string;
	name: string;
	paneId: string;
	prompt: string;
	text: string;
	startedAt: number;
}

export default function tmuxShellExtension(pi: ExtensionAPI) {
	if (!process.env.TMUX || !process.env.TMUX_PANE) {
		return;
	}

	let hostPaneId: string | null = null;
	let hostWindowId: string | null = null;
	const exitWatchers = new Map<string, ReturnType<typeof setInterval>>();
	const promptWatchers = new Map<string, ReturnType<typeof setInterval>>();
	const sessionMetas = new Map<string, SessionMeta>();

	async function discoverHostPane(): Promise<void> {
		if (hostPaneId && hostWindowId) return;
		const result = await pi.exec("tmux", [
			"display-message",
			"-p",
			"-t",
			process.env.TMUX_PANE || "",
			"#{pane_id}\t#{window_id}",
		]);
		if (result.code !== 0) {
			throw new Error(`Unable to determine current tmux pane: ${result.stderr || result.stdout}`);
		}
		const [paneId, windowId] = result.stdout.trim().split("\t");
		if (!paneId || !windowId) throw new Error("Unable to parse current tmux pane metadata.");
		hostPaneId = paneId;
		hostWindowId = windowId;
	}

	async function requireHostPaneId(): Promise<string> {
		await discoverHostPane();
		if (!hostPaneId) throw new Error("Current tmux pane is unavailable.");
		return hostPaneId;
	}

	async function listManagedPanes(): Promise<ManagedPane[]> {
		const host = await requireHostPaneId();
		const result = await pi.exec("tmux", [
			"list-panes",
			"-a",
			"-F",
			[
				"#{pane_id}",
				"#{pane_dead}",
				"#{pane_current_command}",
				"#{pane_current_path}",
				"#{window_id}",
				"#{pane_top}",
				`#{${OPT_HOST}}`,
				`#{${OPT_SESSION}}`,
				`#{${OPT_NAME}}`,
				`#{${OPT_COMMAND}}`,
				`#{${OPT_EXIT_DIR}}`,
				`#{${OPT_PROMPT}}`,
			].join("\t"),
		]);
		if (result.code !== 0) {
			throw new Error(`tmux list-panes failed: ${result.stderr || result.stdout}`);
		}

		const panes: ManagedPane[] = [];
		for (const line of result.stdout.split("\n")) {
			if (!line.trim()) continue;
			const [
				paneId,
				dead,
				currentCommand,
				cwd,
				windowId,
				paneTop,
				paneHost,
				sessionId,
				name,
				storedCommand,
				exitDir,
				prompt,
			] = line.split("\t");
			if (!sessionId || paneHost !== host) continue;
			panes.push({
				sessionId,
				name: name || sessionId,
				paneId,
				alive: dead !== "1",
				command: storedCommand || currentCommand || "",
				currentCommand: currentCommand || "",
				cwd: cwd || "",
				windowId: windowId || "",
				paneTop: Number.parseInt(paneTop || "0", 10) || 0,
				exitDir: exitDir || "",
				prompt: prompt || "",
			});
		}

		return panes.sort((a, b) => a.paneTop - b.paneTop || a.sessionId.localeCompare(b.sessionId));
	}

	async function getManagedPane(sessionId: string): Promise<ManagedPane | null> {
		const panes = await listManagedPanes();
		return panes.find((pane) => pane.sessionId === sessionId) ?? null;
	}

	async function capturePane(paneId: string, lines: number): Promise<string> {
		const safeLines = Math.max(1, Math.floor(lines));
		const result = await pi.exec("tmux", [
			"capture-pane",
			"-p",
			"-J",
			"-t",
			paneId,
			"-S",
			`-${safeLines}`,
		]);
		if (result.code !== 0) {
			throw new Error(`tmux capture-pane failed: ${result.stderr || result.stdout}`);
		}
		return trimPaneOutput(stripAnsi(result.stdout));
	}

	async function capturePaneFull(paneId: string, signal?: AbortSignal): Promise<string> {
		const result = await pi.exec("tmux", ["capture-pane", "-p", "-J", "-S", "-", "-t", paneId], { signal });
		if (result.code !== 0) {
			throw new Error(`tmux capture-pane failed: ${result.stderr || result.stdout}`);
		}
		return trimPaneOutput(stripAnsi(result.stdout));
	}

	async function detectPrompt(paneId: string): Promise<string> {
		return extractPromptFromCapture(await capturePaneFull(paneId));
	}

	async function runAndWait(
		paneId: string,
		text: string,
		prompt: string,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<{ output: string; completed: boolean; elapsedMs: number }> {
		const initialOutput = await capturePaneFull(paneId, signal);
		await pi.exec("tmux", ["send-keys", "-l", "-t", paneId, text], { signal });
		await pi.exec("tmux", ["send-keys", "-t", paneId, "Enter"], { signal });

		const start = Date.now();
		const deadline = start + timeoutMs;
		let lastOutput = initialOutput;

		while (Date.now() < deadline) {
			const remainingMs = deadline - Date.now();
			await delay(Math.min(PROMPT_POLL_MS, remainingMs), undefined, { signal });
			if (signal?.aborted) throw new Error("Aborted");
			if (Date.now() >= deadline) break;

			const captured = await capturePaneFull(paneId, signal);
			lastOutput = captured;
			if (captured !== initialOutput && promptMatchesCapture(captured, prompt)) {
				return { output: captured, completed: true, elapsedMs: Date.now() - start };
			}
		}

		return { output: lastOutput, completed: false, elapsedMs: Date.now() - start };
	}

	async function formatCapturedText(text: string): Promise<{ text: string; filePath?: string }> {
		const truncated = truncateTail(text, {
			maxBytes: DEFAULT_MAX_BYTES,
			maxLines: DEFAULT_MAX_LINES,
		});
		if (!truncated.truncated) {
			return { text: truncated.content };
		}
		const filePath = await writeTempCaptureFile(text);
		let message = truncated.content;
		message += `\n\n[Capture truncated: ${truncated.outputLines} of ${truncated.totalLines} lines`;
		message += ` (${formatSize(truncated.outputBytes)} of ${formatSize(truncated.totalBytes)}).`;
		message += ` Full capture saved to: ${filePath}]`;
		return { text: message, filePath };
	}

	function makePaneDiedHook(paneId: string, exitDir: string): string {
		const outputFile = join(exitDir, "output");
		const exitFile = join(exitDir, "exit-code");
		const script = [
			`mkdir -p ${shellQuote(exitDir)}`,
			`tmux capture-pane -p -J -S - -t ${shellQuote(paneId)} > ${shellQuote(outputFile)}`,
			`tmux display-message -p -t ${shellQuote(paneId)} '##{pane_dead_status}' > ${shellQuote(exitFile)}`,
		].join("; ");
		return `run-shell ${tmuxCommandQuote(script)}`;
	}

	async function installPaneDiedHook(paneId: string, exitDir: string, signal?: AbortSignal): Promise<void> {
		await pi.exec("tmux", ["set-hook", "-p", "-t", paneId, "pane-died", makePaneDiedHook(paneId, exitDir)], { signal });
	}

	async function readHookExit(meta: SessionMeta): Promise<{ exitCode: number; output: string } | null> {
		let exitRaw: string;
		try { exitRaw = await readFile(join(meta.exitDir, "exit-code"), "utf8"); } catch { return null; }
		const exitCode = Number.parseInt(exitRaw.trim(), 10);
		if (Number.isNaN(exitCode)) return null;

		let output = "";
		try { output = await readFile(join(meta.exitDir, "output"), "utf8"); } catch { /* output file missing, proceed */ }
		return { exitCode, output: trimPaneOutput(stripAnsi(output)) };
	}

	async function isPaneAlive(paneId: string): Promise<boolean> {
		const result = await pi.exec("tmux", ["display-message", "-p", "-t", paneId, "#{pane_dead}"]);
		return result.code === 0 && result.stdout.trim() !== "1";
	}

	async function readPaneDeadStatus(paneId: string): Promise<number | null> {
		const result = await pi.exec("tmux", ["display-message", "-p", "-t", paneId, "#{pane_dead_status}"]);
		if (result.code !== 0) return null;
		const exitCode = Number.parseInt(result.stdout.trim(), 10);
		return Number.isNaN(exitCode) ? null : exitCode;
	}

	async function inferLegacyExitDir(paneId: string): Promise<string> {
		const result = await pi.exec("tmux", ["show-hooks", "-w", "-t", paneId, "pane-died"]);
		if (result.code !== 0 || !result.stdout.includes("pi-tmux-shell")) return "";
		if (!result.stdout.includes(`-t ${paneId}`) && !result.stdout.includes(`-t '${paneId}'`)) return "";
		const match = result.stdout.match(/'([^']*pi-tmux-shell-[^']*)\/(?:output|exit-code)'/);
		return match?.[1] || "";
	}

	async function unsetLegacyWindowHook(paneId: string): Promise<void> {
		const exitDir = await inferLegacyExitDir(paneId);
		if (!exitDir) return;
		await pi.exec("tmux", ["set-hook", "-u", "-w", "-t", paneId, "pane-died"]).catch(() => {});
	}

	async function finishPaneExit(meta: SessionMeta, exitCode: number, output: string): Promise<void> {
		const { sessionId, paneId, name, command, exitDir } = meta;
		const formatted = await formatCapturedText(trimPaneOutput(stripAnsi(output)));
		pi.sendMessage({
			customType: "tmux_shell_exit",
			content: [
				`Tmux shell '${name}' (${sessionId}) ${exitCodeLabel(exitCode)}.\n`,
				`Command: ${command}\n`,
				`Pane: ${paneId}\n\n`,
				formatted.text,
			].join(""),
			display: true,
			details: { sessionId, name, paneId, command, exitCode, filePath: formatted.filePath },
		}, {
			deliverAs: "followUp",
			triggerTurn: true,
		});

		// A run outstanding on this pane can never see its prompt again; the exit message carries the output.
		stopPromptWatch(sessionId);
		const timer = exitWatchers.get(sessionId);
		if (timer) { clearInterval(timer); exitWatchers.delete(sessionId); }
		sessionMetas.delete(sessionId);

		// The pane is kept dead by remain-on-exit so hooks can capture it; remove it now.
		pi.exec("tmux", ["kill-pane", "-t", paneId]).catch(() => {});
		// Cleanup temp dir in background.
		rm(exitDir, { recursive: true, force: true }).catch(() => {});
	}

	function watchPaneExit(meta: SessionMeta) {
		if (exitWatchers.has(meta.sessionId)) return;
		let finalizing = false;
		const timer = setInterval(async () => {
			if (finalizing) return;
			try {
				const hookExit = await readHookExit(meta);
				if (!hookExit) return;
				finalizing = true;
				await finishPaneExit(meta, hookExit.exitCode, hookExit.output);
			} catch (error) {
				finalizing = false;
				// Keep retrying. The common failure mode is pi refusing a follow-up while
				// busy; clearing the watcher here loses the notification and strands the
				// dead remain-on-exit pane.
				const message = error instanceof Error ? error.stack || error.message : String(error);
				writeFile(join(meta.exitDir, "notify-error"), `${new Date().toISOString()}\n${message}\n`, "utf8").catch(() => {});
			}
		}, 500);
		exitWatchers.set(meta.sessionId, timer);
	}

	function stopPromptWatch(sessionId: string) {
		const timer = promptWatchers.get(sessionId);
		if (timer) { clearInterval(timer); promptWatchers.delete(sessionId); }
	}

	async function finishPromptReturn(watch: RunWatch, output: string): Promise<void> {
		const { sessionId, paneId, name, text, startedAt } = watch;
		const formatted = await formatCapturedText(output || "(no output)");
		const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
		await pi.sendMessage({
			customType: "tmux_shell_run_done",
			content: [
				`Tmux shell '${name}' (${sessionId}) finished a command after ${elapsed}s.\n`,
				`Command: ${text}\n`,
				`Pane: ${paneId}\n\n`,
				formatted.text,
			].join(""),
			display: true,
			details: { sessionId, name, paneId, text, elapsedMs: Date.now() - startedAt, filePath: formatted.filePath },
		}, {
			deliverAs: "followUp",
			triggerTurn: true,
		});
	}

	// Background half of `run`: once the inline wait gives up, keep polling for the shell prompt
	// so a slow command still reports back instead of stranding the agent. Mirrors watchPaneExit.
	function watchPromptReturn(watch: RunWatch) {
		stopPromptWatch(watch.sessionId);
		let finalizing = false;
		const timer = setInterval(async () => {
			if (finalizing) return;
			let captured: string;
			try {
				captured = await capturePaneFull(watch.paneId);
			} catch {
				// The pane is gone; pane-died reporting owns this session now.
				stopPromptWatch(watch.sessionId);
				return;
			}
			if (!promptMatchesCapture(captured, watch.prompt)) return;
			// remain-on-exit keeps dead panes capturable, so a stale prompt line can still match.
			// Let pane-died own that case rather than reporting a completion that never happened.
			if (!await isPaneAlive(watch.paneId).catch(() => false)) {
				stopPromptWatch(watch.sessionId);
				return;
			}

			finalizing = true;
			try {
				await finishPromptReturn(watch, captured);
				stopPromptWatch(watch.sessionId);
			} catch {
				// Keep retrying: pi refuses follow-ups while busy, and dropping the watcher
				// here would lose the completion notification entirely.
				finalizing = false;
			}
		}, PROMPT_BACKGROUND_POLL_MS);
		promptWatchers.set(watch.sessionId, timer);
	}

	function cleanupSession(sessionId: string) {
		stopPromptWatch(sessionId);
		const timer = exitWatchers.get(sessionId);
		if (timer) { clearInterval(timer); exitWatchers.delete(sessionId); }
		const meta = sessionMetas.get(sessionId);
		if (meta) {
			sessionMetas.delete(sessionId);
			rm(meta.exitDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	pi.on("session_start", async () => {
		await discoverHostPane();
		for (const pane of await listManagedPanes()) {
			let exitDir = pane.exitDir || await inferLegacyExitDir(pane.paneId);
			if (!exitDir) {
				exitDir = await mkdtemp(join(tmpdir(), `pi-tmux-shell-${slugify(pane.sessionId)}-`));
				await writeFile(join(exitDir, "command"), pane.command || pane.currentCommand || "shell", "utf8").catch(() => {});
			}
			if (!pane.exitDir) {
				await pi.exec("tmux", ["set-option", "-p", "-t", pane.paneId, OPT_EXIT_DIR, exitDir]).catch(() => {});
			}
			const meta: SessionMeta = {
				sessionId: pane.sessionId,
				name: pane.name || pane.sessionId,
				paneId: pane.paneId,
				command: pane.command || pane.currentCommand || "shell",
				exitDir,
			};
			sessionMetas.set(meta.sessionId, meta);

			if (pane.alive) {
				await installPaneDiedHook(pane.paneId, exitDir);
				await unsetLegacyWindowHook(pane.paneId);
				watchPaneExit(meta);
				continue;
			}

			const hookExit = await readHookExit(meta);
			if (!hookExit) {
				const exitCode = await readPaneDeadStatus(pane.paneId);
				let output = "";
				try { output = await capturePaneFull(pane.paneId); } catch { /* best effort */ }
				await writeFile(join(exitDir, "output"), output, "utf8").catch(() => {});
				await writeFile(join(exitDir, "exit-code"), String(exitCode ?? 0), "utf8").catch(() => {});
			}
			watchPaneExit(meta);
		}
	});

	pi.on("session_shutdown", () => {
		exitWatchers.forEach((timer) => clearInterval(timer));
		exitWatchers.clear();
		promptWatchers.forEach((timer) => clearInterval(timer));
		promptWatchers.clear();
		// Do not remove exit dirs here: panes may outlive reload/session switches, and their
		// pane-died hooks need those paths so the next extension instance can rehydrate.
		sessionMetas.clear();
	});

	pi.registerTool({
		name: TOOL_NAME,
		label: TOOL_NAME,
		description:
			"Run and interact with tmux-backed commands in panes stacked above the current pi pane, with automatic exit notification and output capture.",
		promptSnippet:
			"Run long-lived or interactive commands in managed tmux panes; inspect live output with capture/send/keys and receive an automatic message with exit code + captured output when the command finishes.",
		promptGuidelines: [
			"Use this tool for commands that need a persistent terminal: dev servers, watch modes, debuggers, REPLs, database shells, log tails, or other interactive/stateful processes.",
			"`start` creates a new tmux pane stacked above the current pi pane and runs the provided command as that pane's process (`sh -c <command>`).",
			"Pass the command you want to run, for example `npm run dev`, `python -m pdb app.py`, or `psql`; only pass `bash` or `zsh` if you explicitly want an interactive shell session.",
			"Use `capture` to inspect live output, `send` or `keys` to interact with a running session, and `kill` when you want to stop it manually.",
			"When the command exits on its own, the tool sends a `tmux_shell_exit` message with the exit code and captured output; wait for that message instead of polling with sleep/capture loops.",
			"Use built-in `bash` for short-lived, non-interactive commands that do not need a persistent terminal.",
			"Use `run` for commands in an interactive shell session. It polls until the shell prompt is the last line, then returns the capture. Prefer `--no-pager | cat` for commands that may invoke a pager.",
			"If a `run` command outlives its timeout, the tool keeps watching the pane in the background and sends a `tmux_shell_run_done` message with the capture once the prompt returns; wait for that message instead of polling with sleep/capture loops.",
		],
		parameters: Type.Object({
			action: StringEnum(["start", "list", "capture", "send", "keys", "run", "kill", "kill_all"] as const, {
				description: "Action to perform",
			}),
			sessionId: Type.Optional(
				Type.String({ description: "Managed session id. Required for capture/send/keys/kill." }),
			),
			name: Type.Optional(Type.String({ description: "Optional human-friendly label for start." })),
			command: Type.Optional(Type.String({ description: "Command to execute in the new tmux pane (`sh -c <command>`). Pass the program/command you want to run; use `bash` or `zsh` only when an interactive shell is intentional." })),
			cwd: Type.Optional(Type.String({ description: "Working directory for start." })),
			restart: Type.Optional(
				Type.Boolean({ description: "Replace an existing live session with the same sessionId for start." }),
			),
			lines: Type.Optional(Type.Number({ description: "Scrollback lines to capture (default: 80)." })),
			text: Type.Optional(Type.String({ description: "Literal text to type for send." })),
			submit: Type.Optional(Type.Boolean({ description: "Press Enter after send (default: false)." })),
			keys: Type.Optional(
				Type.Array(Type.String({ description: "tmux key name." }), {
					description: "tmux keys to send, for example ['C-c'] or ['Enter'].",
				}),
			),
			prompt: Type.Optional(
				Type.String({ description: "Exact rendered shell prompt line for run. Auto-detected when an interactive shell starts, including any right-aligned status prompt." }),
			),
			timeout: Type.Optional(
				Type.Number({ description: "How long run waits inline before handing off to a background prompt watcher (default: 30000). The command is never interrupted; exceeding this only defers the result to a `tmux_shell_run_done` message." }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			switch (params.action) {
				case "start": {
					const command = params.command?.trim();
					if (!command) throw new Error("'command' is required for start");

					const sessionId = params.sessionId?.trim() || makeSessionId(params.name, command);
					const existing = await getManagedPane(sessionId);
					if (existing?.alive && !params.restart) {
						throw new Error(
							`Session '${sessionId}' already exists (${existing.paneId}, ${existing.currentCommand || existing.command}). Use restart: true to replace it.`,
						);
					}
					if (existing) {
						await pi.exec("tmux", ["set-hook", "-u", "-p", "-t", existing.paneId, "pane-died"], { signal }).catch(() => {});
						await unsetLegacyWindowHook(existing.paneId);
						cleanupSession(sessionId);
						if (existing.exitDir) rm(existing.exitDir, { recursive: true, force: true }).catch(() => {});
						await pi.exec("tmux", ["kill-pane", "-t", existing.paneId], { signal });
					}

					const host = await requireHostPaneId();
					const label = params.name?.trim() || sessionId;

					// Kill watcher if restarting an existing session.
					cleanupSession(sessionId);

					const exitDir = await mkdtemp(join(tmpdir(), `pi-tmux-shell-${slugify(sessionId)}-`));
					const commandPath = join(exitDir, "command");
					const launcherPath = join(exitDir, "launch.sh");
					const goPath = join(exitDir, "go");
					await writeFile(commandPath, command, "utf8");
					await writeFile(launcherPath, [
						"#!/bin/sh",
						"set -eu",
						"while [ ! -f \"$1/go\" ]; do sleep 0.05; done",
						"command=$(cat \"$1/command\")",
						"exec sh -c \"$command\"",
						"",
					].join("\n"), "utf8");

					const splitArgs = [
						"split-window",
						"-d",
						"-v",
						"-b",
						"-l",
						String(DEFAULT_HEIGHT),
						"-P",
						"-F",
						"#{pane_id}",
						"-t",
						host,
					];
					if (params.cwd) splitArgs.push("-c", params.cwd);
					// Start a tiny launcher that waits until pane metadata + exit hook are registered.
					// This avoids missing pane-died for commands that exit immediately.
					splitArgs.push("--", "sh", launcherPath, exitDir);
					const split = await pi.exec("tmux", splitArgs, { signal });
					if (split.code !== 0) {
						await rm(exitDir, { recursive: true, force: true }).catch(() => {});
						throw new Error(`tmux split-window failed: ${split.stderr || split.stdout}`);
					}
					const paneId = split.stdout.trim();
					if (!paneId) {
						await rm(exitDir, { recursive: true, force: true }).catch(() => {});
						throw new Error("tmux did not return a pane id.");
					}

					await pi.exec("tmux", ["set-option", "-p", "-t", paneId, OPT_HOST, host], { signal });
					await pi.exec("tmux", ["set-option", "-p", "-t", paneId, OPT_SESSION, sessionId], { signal });
					await pi.exec("tmux", ["set-option", "-p", "-t", paneId, OPT_NAME, label], { signal });
					await pi.exec("tmux", ["set-option", "-p", "-t", paneId, OPT_COMMAND, command], { signal });
					await pi.exec("tmux", ["set-option", "-p", "-t", paneId, OPT_EXIT_DIR, exitDir], { signal });
					await pi.exec("tmux", ["set-option", "-p", "-t", paneId, "remain-on-exit", "on"], { signal });

					// Register a pane-local tmux hook: capture output + exit code when this pane dies.
					// pane-died only fires when remain-on-exit is on; the launcher waits for `go`,
					// so these are installed before the real command can exit.
					await installPaneDiedHook(paneId, exitDir, signal);

					const meta: SessionMeta = { sessionId, name: label, paneId, command, exitDir };
					sessionMetas.set(sessionId, meta);
					watchPaneExit(meta);
					await writeFile(goPath, "", "utf8");

					await new Promise((resolve) => setTimeout(resolve, 300));
					let detectedPrompt = "";
					if (isInteractiveShellCommand(command)) {
						const promptDeadline = Date.now() + PROMPT_DETECT_TIMEOUT_MS;
						while (!detectedPrompt && Date.now() < promptDeadline) {
							try { detectedPrompt = await detectPrompt(paneId); } catch { break; }
							if (!detectedPrompt) await new Promise((resolve) => setTimeout(resolve, 150));
						}
						if (detectedPrompt) {
							await pi.exec("tmux", ["set-option", "-p", "-t", paneId, OPT_PROMPT, detectedPrompt], { signal }).catch(() => {});
						}
					}

					let preview = "";
					try { preview = await capturePane(paneId, Math.max(20, Math.floor(params.lines ?? 40))); } catch { /* pane may exit instantly */ }
					const formatted = await formatCapturedText(preview || "(waiting for output...)");

					return {
						content: [
							{
								type: "text",
								text: `Started tmux shell session '${label}' (${sessionId}) in pane ${paneId}.\nCommand: ${command}\nThe agent will be notified when the command exits.\n\n${formatted.text}`,
							},
						],
						details: {
							action: "start",
							sessionId,
							name: label,
							paneId,
							command,
							cwd: params.cwd,
							prompt: detectedPrompt || undefined,
							filePath: formatted.filePath,
						},
					};
				}

				case "list": {
					const panes = await listManagedPanes();
					if (panes.length === 0) {
						return {
							content: [{ type: "text", text: "No tmux_shell sessions are attached to this pi pane." }],
							details: { action: "list", sessions: [] },
						};
					}

					const lines = panes.map((pane) => {
						const status = pane.alive ? "running" : "exited";
						const label = pane.name || pane.sessionId;
						const command = pane.command || pane.currentCommand || "shell";
						const cwd = pane.cwd ? ` — ${pane.cwd}` : "";
						return `${label} (${pane.sessionId}) [${status}] ${pane.paneId} — ${command}${cwd}`;
					});

					return {
						content: [{ type: "text", text: lines.join("\n") }],
						details: { action: "list", sessions: panes },
					};
				}

				case "capture": {
					const sessionId = params.sessionId?.trim();
					if (!sessionId) throw new Error("'sessionId' is required for capture");
					const pane = await getManagedPane(sessionId);
					if (!pane) throw new Error(`Unknown tmux_shell session: '${sessionId}'`);
					const captured = await capturePane(pane.paneId, Math.floor(params.lines ?? 80));
					const formatted = await formatCapturedText(captured);
					const status = pane.alive ? "running" : "exited";
					return {
						content: [
							{
								type: "text",
								text: `Session '${pane.name || sessionId}' (${sessionId}) in pane ${pane.paneId} is ${status}.\n\n${formatted.text}`,
							},
						],
						details: {
							action: "capture",
							sessionId,
							paneId: pane.paneId,
							alive: pane.alive,
							filePath: formatted.filePath,
						},
					};
				}

				case "send": {
					const sessionId = params.sessionId?.trim();
					if (!sessionId) throw new Error("'sessionId' is required for send");
					if (params.text === undefined) throw new Error("'text' is required for send");
					const pane = await getManagedPane(sessionId);
					if (!pane) throw new Error(`Unknown tmux_shell session: '${sessionId}'`);
					if (!pane.alive) throw new Error(`Session '${sessionId}' is not running.`);
					await pi.exec("tmux", ["send-keys", "-l", "-t", pane.paneId, params.text], { signal });
					if (params.submit) {
						await pi.exec("tmux", ["send-keys", "-t", pane.paneId, "Enter"], { signal });
					}
					return {
						content: [
							{
								type: "text",
								text: `Sent ${params.submit ? "text + Enter" : "text"} to session '${sessionId}' (${pane.paneId}).`,
							},
						],
						details: { action: "send", sessionId, paneId: pane.paneId, submit: !!params.submit },
					};
				}

				case "keys": {
					const sessionId = params.sessionId?.trim();
					if (!sessionId) throw new Error("'sessionId' is required for keys");
					if (!params.keys?.length) throw new Error("'keys' is required for keys");
					const pane = await getManagedPane(sessionId);
					if (!pane) throw new Error(`Unknown tmux_shell session: '${sessionId}'`);
					if (!pane.alive) throw new Error(`Session '${sessionId}' is not running.`);
					await pi.exec("tmux", ["send-keys", "-t", pane.paneId, ...params.keys], { signal });
					return {
						content: [{ type: "text", text: `Sent keys to session '${sessionId}' (${pane.paneId}).` }],
						details: { action: "keys", sessionId, paneId: pane.paneId, keys: params.keys },
					};
				}

				case "run": {
					const sessionId = params.sessionId?.trim();
					if (!sessionId) throw new Error("'sessionId' is required for run");
					if (params.text === undefined) throw new Error("'text' is required for run");
					const pane = await getManagedPane(sessionId);
					if (!pane) throw new Error(`Unknown tmux_shell session: '${sessionId}'`);
					if (!pane.alive) throw new Error(`Session '${sessionId}' is not running.`);

					const promptText = params.prompt?.trim() || pane.prompt;
					if (!promptText) {
						throw new Error(
							`No prompt configured for session '${sessionId}'. Pass 'prompt', or start an interactive shell to auto-detect it.`,
						);
					}

					const timeoutMs = Math.max(1000, Math.floor(params.timeout ?? PROMPT_DEFAULT_TIMEOUT_MS));
					const startedAt = Date.now();
					// A previous run on this session is superseded by this one.
					stopPromptWatch(sessionId);
					const result = await runAndWait(pane.paneId, params.text, promptText, timeoutMs, signal);
					const formatted = await formatCapturedText(result.output || "(no output)");
					const elapsed = (result.elapsedMs / 1000).toFixed(1);
					const status = result.completed
						? `completed in ${elapsed}s`
						: `still running after ${elapsed}s — watching for the prompt in the background`;

					if (result.completed && ctx.hasUI) {
						ctx.ui.notify(`tmux_shell '${pane.name || sessionId}' is ready`, "info");
					} else if (!result.completed) {
						watchPromptReturn({
							sessionId,
							name: pane.name || sessionId,
							paneId: pane.paneId,
							prompt: promptText,
							text: params.text,
							startedAt,
						});
					}

					const followUpNote = result.completed
						? ""
						: "\n\nA `tmux_shell_run_done` message will arrive with the full capture when the prompt returns; do not poll for it.";

					return {
						content: [
							{
								type: "text",
								text: `Ran command in '${pane.name || sessionId}' (${sessionId}) — ${status}.\n\n${formatted.text}${followUpNote}`,
							},
						],
						details: {
							action: "run",
							sessionId,
							paneId: pane.paneId,
							text: params.text,
							prompt: promptText,
							completed: result.completed,
							watching: !result.completed,
							elapsedMs: result.elapsedMs,
							timeoutMs,
							filePath: formatted.filePath,
						},
					};
				}

				case "kill": {
					const sessionId = params.sessionId?.trim();
					if (!sessionId) throw new Error("'sessionId' is required for kill");
					const pane = await getManagedPane(sessionId);
					if (!pane) throw new Error(`Unknown tmux_shell session: '${sessionId}'`);
					// Unregister hooks before killing to prevent them firing.
					await pi.exec("tmux", ["set-hook", "-u", "-p", "-t", pane.paneId, "pane-died"], { signal }).catch(() => {});
					await unsetLegacyWindowHook(pane.paneId);
					cleanupSession(sessionId);
					if (pane.exitDir) rm(pane.exitDir, { recursive: true, force: true }).catch(() => {});
					await pi.exec("tmux", ["kill-pane", "-t", pane.paneId], { signal });
					return {
						content: [{ type: "text", text: `Killed session '${sessionId}' (${pane.paneId}).` }],
						details: { action: "kill", sessionId, paneId: pane.paneId },
					};
				}

				case "kill_all": {
					const panes = await listManagedPanes();
					for (const pane of panes) {
						await pi.exec("tmux", ["set-hook", "-u", "-p", "-t", pane.paneId, "pane-died"], { signal }).catch(() => {});
						await unsetLegacyWindowHook(pane.paneId);
					}
					exitWatchers.forEach((timer) => clearInterval(timer));
					exitWatchers.clear();
					promptWatchers.forEach((timer) => clearInterval(timer));
					promptWatchers.clear();
					sessionMetas.forEach((meta) => {
						rm(meta.exitDir, { recursive: true, force: true }).catch(() => {});
					});
					sessionMetas.clear();
					for (const pane of panes) {
						if (pane.exitDir) rm(pane.exitDir, { recursive: true, force: true }).catch(() => {});
						await pi.exec("tmux", ["kill-pane", "-t", pane.paneId], { signal });
					}
					if (panes.length === 0) {
						return {
							content: [{ type: "text", text: "No tmux_shell sessions were running for this pi pane." }],
							details: { action: "kill_all", killed: [] },
						};
					}
					return {
						content: [
							{ type: "text", text: `Killed ${panes.length} tmux_shell session(s): ${panes.map((p) => p.sessionId).join(", ")}.` },
						],
						details: {
							action: "kill_all",
							killed: panes.map((pane) => ({ sessionId: pane.sessionId, paneId: pane.paneId })),
						},
					};
				}
			}
		},
	});
}
