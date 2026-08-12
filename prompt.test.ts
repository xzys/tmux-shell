import assert from "node:assert/strict";
import test from "node:test";

import {
	extractPromptFromCapture,
	isInteractiveShellCommand,
	promptMatchesCapture,
} from "./prompt.ts";

test("classifies only an interactive shell executable", () => {
	assert.equal(isInteractiveShellCommand("zsh"), true);
	assert.equal(isInteractiveShellCommand("FOO=bar bash --noprofile"), true);
	assert.equal(isInteractiveShellCommand("sh -c 'sleep 10'"), false);
	assert.equal(isInteractiveShellCommand("echo bash"), false);
});

test("extracts the facing part of the rendered prompt line", () => {
	const capture = [
		"",
		"[sachin@nanopim4]❯                                                                 pi-tmux-shell/git/main",
	].join("\n");

	// The right-aligned status prompt is dropped: it changes on cd and would break matching.
	assert.equal(extractPromptFromCapture(capture), "[sachin@nanopim4]❯");
});

test("does not treat startup output as a shell prompt", () => {
	assert.equal(extractPromptFromCapture("Loading shell configuration..."), "");
});

test("does not mistake an echoed command with a right prompt for completion", () => {
	const prompt =
		"[sachin@nanopim4]❯                                                                 pi-tmux-shell/git/main";
	const capture =
		"[sachin@nanopim4]❯ sleep 1; printf done                                      pi-tmux-shell/git/main";

	assert.equal(promptMatchesCapture(capture, prompt), false);
});

test("does not mistake a leading-space command for the prompt", () => {
	const prompt =
		"[sachin@nanopim4]❯                                                                 pi-tmux-shell/git/main";
	const capture =
		"[sachin@nanopim4]❯   sleep 10                                                pi-tmux-shell/git/main";

	assert.equal(promptMatchesCapture(capture, prompt), false);
});

test("does not mistake output ending in a prompt character for the prompt", () => {
	const prompt = "sachin@host:repo$";
	const capture = [prompt, "printf '$\\n'; sleep 10", "$"].join("\n");

	assert.equal(promptMatchesCapture(capture, prompt), false);
});

test("matches when the captured prompt is the last pane line", () => {
	const prompt = "[sachin@nanopim4]❯";
	const capture = [
		"done",
		"[sachin@nanopim4]❯                                                        pi-tmux-shell/git/main",
	].join("\n");

	assert.equal(promptMatchesCapture(capture, prompt), true);
});

test("matches after the right-aligned status prompt changes", () => {
	const prompt = "[sachin@nanopim4]❯";
	const capture = [
		"done",
		"[sachin@nanopim4]❯                                                        some-other-repo/git/feature",
	].join("\n");

	assert.equal(promptMatchesCapture(capture, prompt), true);
});
