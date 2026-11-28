import { existsSync } from "fs";
import { isAbsolute } from "node:path";

export function findSocket(): string {
	const explicitPath = process.env.PI_AGENT_SOCKET;
	if (explicitPath) {
		if (!isAbsolute(explicitPath)) {
			throw new Error("[pi-agent] PI_AGENT_SOCKET must be an absolute path");
		}
		return explicitPath;
	}

	const sessionIdIdx = process.argv.findIndex((value) => value === "--session-id");

	if (sessionIdIdx == -1) {
		throw new Error("[pi-agent] Couldn't find session name");
	}

	const sessionName = process.argv[sessionIdIdx + 1];

	const tmpDir = "/tmp";
	const runtimeDir = process.env.XDG_RUNTIME_DIR;

	let currentCandidate: string;

	if (runtimeDir && runtimeDir.length) {
		currentCandidate = runtimeDir + "/pi-agent/" + sessionName + ".sock";

		if (existsSync(currentCandidate)) {
			return currentCandidate;
		}
	}

	currentCandidate = tmpDir + "/" + sessionName + ".sock";
	if (existsSync(currentCandidate)) {
		return currentCandidate;
	}

	// The socket may appear later: omp can start before the Neovim side opens
	// it (neovide / :OmpServer). Return the expected path and let the
	// dispatcher keep retrying instead of failing at session start.
	return currentCandidate;
}
