import { join } from "node:path";
import { commandNames, PI_BIN, type PiExit, REPO_ROOT, RpcProcess, type RpcRecord } from "../../shared/test-helpers.ts";

export { commandNames, type PiExit, type RpcRecord };
export const repoRoot = REPO_ROOT;
export const piBin = PI_BIN;
const piDocs = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "docs");
export const noModelsWarning = `Warning: No models available. Use /login to log into a provider via OAuth or API key. See:\n  ${piDocs}/providers.md\n  ${piDocs}/models.md`;

export class PiRpc {
	private readonly proc: RpcProcess;

	constructor(args: string[], options: { cwd: string; env: Record<string, string> }) {
		this.proc = new RpcProcess(args, options);
	}

	get records(): RpcRecord[] { return this.proc.records; }
	get exited(): Promise<PiExit> { return this.proc.exited; }
	get stderr(): string { return this.proc.stderr; }
	send(command: Record<string, unknown>): void { this.proc.send(command); }
	waitFor(predicate: (record: RpcRecord) => boolean, timeoutMs: number): Promise<RpcRecord> { return this.proc.waitForRecord(predicate, timeoutMs); }
	request(command: Record<string, unknown> & { id: string }, timeoutMs: number): Promise<RpcRecord> { return this.proc.request(command.id, command, timeoutMs); }
	close(): Promise<PiExit> { return this.proc.stop(); }
	kill(): void { this.proc.kill(); }
}
