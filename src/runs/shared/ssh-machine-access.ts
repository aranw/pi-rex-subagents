import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PlacementCommandResult, PlacementMachineAccess, PlacementSockets } from "./placement-host.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 256 * 1024;
export const SSH_REMOTE_PATH = "$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
export const SSH_BASE = ["-T", "-o", "BatchMode=yes", "-o", "NumberOfPasswordPrompts=0", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", "-o", "ConnectionAttempts=1", "-o", "ForwardAgent=no", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-o", "SendEnv=-*", "-o", "SetEnv=PI_SUBAGENTS_SSH_GUARD="] as const;

export function hardenedSshEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return {
		PATH: process.platform === "win32" ? source.PATH : "/usr/bin:/bin:/usr/sbin:/sbin",
		...(source.SystemRoot ? { SystemRoot: source.SystemRoot } : {}),
		...(source.WINDIR ? { WINDIR: source.WINDIR } : {}),
	};
}

export function sshMachineArgs(source: NodeJS.ProcessEnv = process.env): string[] {
	return [...SSH_BASE, ...(source.SSH_AUTH_SOCK ? ["-o", `IdentityAgent=${source.SSH_AUTH_SOCK}`] : [])];
}

export function shellQuoteRemote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function shellScriptCommand(script: string, args: string[] = []): string {
	return `sh -c ${shellQuoteRemote(script)} sh${args.map((arg) => ` ${shellQuoteRemote(arg)}`).join("")}`;
}

export function remoteShellCommand(script: string, args: string[] = []): string {
	return shellScriptCommand(`PATH="${SSH_REMOTE_PATH}"; export PATH; ${script}`, args);
}

/** Spawns one process with bounded output and a SIGTERM-then-SIGKILL timeout; never rejects. */
export function runBoundedCommand(file: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number }): Promise<PlacementCommandResult> {
	return new Promise((resolve) => {
		const child = spawn(file, args, { env: options.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		const stdout: Buffer[] = [], stderr: Buffer[] = [], maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
		let stdoutBytes = 0, stderrBytes = 0, error: Error | undefined, settled = false, escalation: NodeJS.Timeout | undefined;
		const finish = (status: number | null, spawnError = error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (escalation) clearTimeout(escalation);
			resolve({ status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), ...(spawnError ? { error: spawnError } : {}) });
		};
		const terminate = () => {
			child.kill("SIGTERM");
			escalation ??= setTimeout(() => {
				if (!settled) {
					child.kill("SIGKILL");
					finish(child.exitCode ?? null);
				}
			}, 1_000);
			escalation.unref?.();
		};
		const collect = (target: Buffer[], stream: "stdout" | "stderr") => (chunk: Buffer) => {
			const bytes = stream === "stdout" ? (stdoutBytes += chunk.byteLength) : (stderrBytes += chunk.byteLength);
			if (bytes > maxBuffer) {
				error ??= new Error(`${stream} maxBuffer length exceeded`);
				terminate();
			} else target.push(chunk);
		};
		child.stdout.on("data", collect(stdout, "stdout"));
		child.stderr.on("data", collect(stderr, "stderr"));
		child.once("error", (spawnError) => finish(null, spawnError));
		child.once("close", (status) => finish(status));
		const timer = setTimeout(terminate, options.timeout ?? DEFAULT_TIMEOUT_MS);
		timer.unref?.();
	});
}

type SshTarget = Pick<{ target: string }, "target">;

function runSshCommand(machine: SshTarget, command: string, options: { sshBin?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number } = {}) {
	return spawnSync(options.sshBin ?? "ssh", [...sshMachineArgs(options.env), machine.target, command], {
		encoding: "utf8",
		env: hardenedSshEnv(options.env),
		timeout: options.timeout ?? DEFAULT_TIMEOUT_MS,
		maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
		windowsHide: true,
	});
}

function runSshCommandAsync(machine: SshTarget, command: string, options: { sshBin?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number } = {}): Promise<PlacementCommandResult> {
	return runBoundedCommand(options.sshBin ?? "ssh", [...sshMachineArgs(options.env), machine.target, command], {
		env: hardenedSshEnv(options.env),
		timeout: options.timeout,
		maxBuffer: options.maxBuffer,
	});
}

async function waitForSocket(socketPath: string, child: ChildProcess): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (child.exitCode !== null) throw new Error(`SSH StreamLocal forwarding exited with code ${child.exitCode}.`);
		try {
			const stat = fs.lstatSync(socketPath);
			if (stat.isSocket()) {
				fs.chmodSync(socketPath, 0o600);
				return;
			}
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error("SSH StreamLocal forwarding did not create its local socket.");
}

async function terminateChild(child: ChildProcess): Promise<void> {
	const wait = (ms: number) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, ms))]);
	if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
	await wait(1_000);
	if (child.exitCode === null && child.signalCode === null) {
		child.kill("SIGKILL");
		await wait(1_000);
	}
}

function openSshSockets(machine: SshTarget, options: { sshBin?: string; env?: NodeJS.ProcessEnv }): PlacementSockets {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-placed-"));
	fs.chmodSync(dir, 0o700);
	const children = new Set<ChildProcess>();
	const forward = async (remotePath: string, name: string) => {
		if (!path.posix.isAbsolute(remotePath)) throw new Error("Remote socket path must be absolute.");
		const local = path.join(dir, `${name}.sock`);
		// Some sshd policies drop sessions that run no command (`ssh -N`). The remote command reads the open stdin pipe, so it ends on EOF when the connection closes; a non-tty `sleep` would outlive the forwarder.
		const child = spawn(options.sshBin ?? "ssh", [...sshMachineArgs(options.env), "-o", "StreamLocalBindUnlink=yes", "-L", `${local}:${remotePath}`, machine.target, remoteShellCommand("exec cat >/dev/null")], {
			env: hardenedSshEnv(options.env),
			stdio: ["pipe", "ignore", "ignore"],
			windowsHide: true,
		});
		children.add(child);
		const stop = async () => {
			await terminateChild(child);
			children.delete(child);
			try { fs.rmSync(local, { force: true }); } catch {}
		};
		try {
			await waitForSocket(local, child);
		} catch (error) {
			await stop();
			throw error;
		}
		return { socketPath: local, close: stop };
	};
	return {
		forwardRemoteSocket: forward,
		close: async () => {
			await Promise.all([...children].map(terminateChild));
			children.clear();
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** SSH machine access: hardened ssh commands and StreamLocal forwards that share one private local directory per socket scope. */
export function sshMachineAccess(machine: SshTarget, options: { sshBin?: string; env?: NodeJS.ProcessEnv } = {}): PlacementMachineAccess {
	return {
		shellCommand: remoteShellCommand,
		run: (command, limits = {}) => runSshCommand(machine, command, { ...options, ...limits }),
		runAsync: (command, limits = {}) => runSshCommandAsync(machine, command, { ...options, ...limits }),
		openSockets: () => openSshSockets(machine, options),
	};
}
