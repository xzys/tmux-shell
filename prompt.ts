export function isInteractiveShellCommand(command: string): boolean {
	const tokens = command.trim().split(/\s+/).filter(Boolean);
	let executableIndex = 0;
	while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[executableIndex] ?? "")) executableIndex++;

	const executable = tokens[executableIndex]?.split("/").pop() ?? "";
	if (!/^(sh|bash|zsh|fish|ksh|dash|tcsh)$/.test(executable)) return false;

	for (const argument of tokens.slice(executableIndex + 1)) {
		if (argument === "--command" || /^-[^-]*c/.test(argument)) return false;
		if (!argument.startsWith("-")) return false;
	}
	return true;
}

function lastNonEmptyLine(capture: string): string {
	const lines = capture.split("\n");
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index].trimEnd();
		if (line.trim().length > 0) return line;
	}
	return "";
}

function promptFacingPart(line: string): string {
	let longestGapIndex = -1;
	let longestGapLength = 0;
	for (const match of line.matchAll(/\s{2,}/g)) {
		const matchIndex = match.index ?? -1;
		if (matchIndex >= 0 && match[0].length > longestGapLength) {
			longestGapIndex = matchIndex;
			longestGapLength = match[0].length;
		}
	}
	return (longestGapIndex >= 0 ? line.slice(0, longestGapIndex) : line).trimEnd();
}

export function extractPromptFromCapture(capture: string): string {
	const promptLine = lastNonEmptyLine(capture);
	return /[#$%>❯➜]$/u.test(promptFacingPart(promptLine)) ? promptFacingPart(promptLine) : "";
}

export function promptMatchesCapture(capture: string, prompt: string): boolean {
	return promptFacingPart(lastNonEmptyLine(capture)) === prompt.trimEnd();
}
