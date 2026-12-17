import * as fs from "node:fs";
import * as path from "node:path";
import type { PlacementMachineReference } from "../../shared/types.ts";
import { getAgentDir, getProjectConfigDir } from "../../shared/utils.ts";
import { REX_LOCAL_MACHINE, resolveRexLocalPlacement } from "./rex-machine.ts";
export { REX_LOCAL_MACHINE } from "./rex-machine.ts";
export { shellQuoteRemote as shellQuote } from "./ssh-machine-access.ts";

const MAX_MACHINE_NAME_LENGTH = 128;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

interface MachineSettingsEntry {
	cwd?: string;
	/** User settings only: run this machine's children in Rex panes reached over SSH at `ssh`. */
	rex?: { ssh: string };
}

export interface ResolveMachinePlacementInput {
	/** Host label as typed by the operator. */
	machine: string;
	/** Local directory whose project settings hold `subagents.machines`. */
	cwd: string;
	/** Launch cwd: absolute or `~` paths are remote paths as given; relative paths join the configured machine root. */
	stepCwd?: string;
	env?: NodeJS.ProcessEnv;
	/** Test seam: settings entry instead of reading settings files. */
	settings?: MachineSettingsEntry;
}

/** A resolved `machine` value: a Rex SSH host or the reserved `local` (a Rex pane in the session this Pi runs in). */
export interface MachinePlacement {
	machine: PlacementMachineReference;
}

function validateMachineName(value: string): string {
	const trimmed = value.trim();
	if (!trimmed) throw new Error("Machine name is required.");
	if (trimmed.length > MAX_MACHINE_NAME_LENGTH) throw new Error(`Machine '${trimmed.slice(0, 24)}…' exceeds ${MAX_MACHINE_NAME_LENGTH} characters.`);
	if (CONTROL_CHARS.test(trimmed)) throw new Error("Machine name contains control characters.");
	return trimmed;
}

function validateTarget(value: string, requested: string): string {
	const target = value.trim();
	if (!target || target.startsWith("-") || /[\s\u0000-\u001f\u007f]/u.test(target)) {
		throw new Error(`Rex machine '${requested}' has an ssh target that cannot be passed safely: ${JSON.stringify(target)}.`);
	}
	return target;
}

function isRemoteAbsolute(value: string): boolean {
	return value.startsWith("/") || value === "~" || value.startsWith("~/");
}

function validateRemoteCwd(value: string, requested: string): string {
	const cwd = value.trim();
	if (!isRemoteAbsolute(cwd)) throw new Error(`Rex machine '${requested}' cwd must be an absolute POSIX path or start with '~': ${JSON.stringify(cwd)}.`);
	if (CONTROL_CHARS.test(cwd)) throw new Error(`Rex machine '${requested}' cwd contains control characters.`);
	return cwd.length > 1 ? cwd.replace(/\/+$/u, "") : cwd;
}

function readJsonObject(filePath: string): Record<string, unknown> {
	if (!fs.existsSync(filePath)) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as unknown;
	} catch (error) {
		throw new Error(`Failed to read settings file '${filePath}': ${error instanceof Error ? error.message : String(error)}`);
	}
	return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

function machineSettingsFrom(settings: Record<string, unknown>, keys: readonly string[], filePath: string): MachineSettingsEntry | undefined {
	const subagents = settings.subagents;
	if (!subagents || typeof subagents !== "object" || Array.isArray(subagents)) return undefined;
	const machines = (subagents as Record<string, unknown>).machines;
	if (machines === undefined) return undefined;
	if (!machines || typeof machines !== "object" || Array.isArray(machines)) throw new Error(`Subagent settings in '${filePath}' have invalid 'machines'; expected an object keyed by machine label.`);
	const key = keys.find((candidate) => candidate in (machines as Record<string, unknown>));
	if (key === undefined) return undefined;
	const value = (machines as Record<string, unknown>)[key];
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Subagent settings in '${filePath}' have invalid 'machines.${key}'; expected an object with 'cwd' and optional 'rex'.`);
	const record = value as Record<string, unknown>;
	if (Object.keys(record).some((field) => !["cwd", "rex"].includes(field))) {
		throw new Error(`Subagent settings in '${filePath}' have unsupported 'machines.${key}' fields; only 'cwd' and 'rex' are supported.`);
	}
	const entry: MachineSettingsEntry = {};
	if (record.cwd !== undefined) {
		if (typeof record.cwd !== "string" || !record.cwd.trim()) throw new Error(`Subagent settings in '${filePath}' have invalid 'machines.${key}.cwd'; expected a non-empty string.`);
		entry.cwd = validateRemoteCwd(record.cwd, key);
	}
	if (record.rex !== undefined) {
		const rex = record.rex, ssh = rex && typeof rex === "object" && !Array.isArray(rex) && Object.keys(rex).every((field) => field === "ssh") ? (rex as Record<string, unknown>).ssh : undefined;
		if (typeof ssh !== "string") throw new Error(`Subagent settings in '${filePath}' have invalid 'machines.${key}.rex'; expected { "ssh": "<ssh target>" }.`);
		entry.rex = { ssh: validateTarget(ssh, key) };
	}
	return entry;
}

/** Project settings beat user settings, field by field; the entry may be keyed by label. Only user settings may name a Rex SSH host, so a cloned repo never chooses where a task runs. */
function readMachineSettings(cwd: string, keys: readonly string[]): MachineSettingsEntry | undefined {
	const userPath = path.join(getAgentDir(), "settings.json");
	const projectPath = path.join(getProjectConfigDir(findProjectRootForSettings(cwd)), "settings.json");
	const user = machineSettingsFrom(readJsonObject(userPath), keys, userPath);
	const project = projectPath === userPath ? undefined : machineSettingsFrom(readJsonObject(projectPath), keys, projectPath);
	if (project?.rex) throw new Error(`Project settings '${projectPath}' set a Rex SSH host in 'machines'. Move the rex entry to your user settings '${userPath}'; only user settings choose which host a task runs on.`);
	if (!user && !project) return undefined;
	return { ...user, ...project };
}

/** Whether user settings name `machine` as a Rex SSH host. */
function userRexMachine(machine: string): boolean {
	const userPath = path.join(getAgentDir(), "settings.json");
	return machineSettingsFrom(readJsonObject(userPath), [machine], userPath)?.rex !== undefined;
}

function findProjectRootForSettings(cwd: string): string {
	let current = path.resolve(cwd);
	while (true) {
		if (fs.existsSync(path.join(getProjectConfigDir(current), "settings.json"))) return current;
		const parent = path.dirname(current);
		if (parent === current) return path.resolve(cwd);
		current = parent;
	}
}

/** The child's cwd on a remote machine: an absolute launch cwd, or the launch cwd under the machine's configured root. */
function remoteMachineCwd(stepCwd: string | undefined, root: string | undefined, name: string): string {
	const step = stepCwd?.trim();
	if (step && isRemoteAbsolute(step)) return step;
	if (!root) throw new Error(`No root for ${name} in this repo. Set subagents.machines.${name}.cwd in .pi/settings.json or pass an absolute cwd on that machine.`);
	return step ? path.posix.join(root, step) : root;
}

/** `local` resolves to a Rex pane in this Pi's own session; a name with a `rex` entry in user settings resolves to a Rex pane on that SSH host. */
export function resolveMachinePlacement(input: ResolveMachinePlacementInput): MachinePlacement {
	const requested = validateMachineName(input.machine);
	const settings = input.settings ?? readMachineSettings(input.cwd, [requested]);
	if (requested === REX_LOCAL_MACHINE) {
		if (settings?.rex) throw new Error("Machine 'local' is reserved for this machine; give the Rex SSH host in subagents.machines.local.rex another name.");
		const env = input.env ?? process.env;
		// Newer Rex builds export only REX_BLOCK (and REX_SERVER); resolveRexLocalPlacement finds the session from it.
		if (env.REX_SESSION?.trim() || env.REX_BLOCK?.trim()) return { machine: resolveRexLocalPlacement({ cwd: input.cwd, stepCwd: input.stepCwd, env }) };
		throw new Error("Machine 'local' opens the child in a new Rex pane in this session, but this Pi is not running inside Rex (neither REX_SESSION nor REX_BLOCK is set).");
	}
	if (settings?.rex) return { machine: { provider: "rex", id: requested, target: settings.rex.ssh, cwd: validateRemoteCwd(remoteMachineCwd(input.stepCwd, settings.cwd, requested), requested) } };
	throw new Error(`Machine '${requested}' was not found. Add a user setting subagents.machines.${requested}.rex.ssh to run on a Rex host, or use machine 'local' inside Rex.`);
}

/** A placed Pi keeps its transcript on the pane's machine, so it can't start from a local one. */
export const PLACED_RESTORE_UNSUPPORTED = "Pane-native remote Pi does not support fork, resume, or revival; use fresh context.";
/** A pane on this machine reopens only its own saved session (a resume), never a fork's branched transcript. */
export const PLACED_FORK_UNSUPPORTED = "A placed Pi child does not support forked context; use fresh context.";

export function formatMachineRunnerUnsupported(input: {
	machine?: string;
	agentName: string;
	runnerType?: string;
	worktree?: boolean;
}): string | undefined {
	if (input.machine === undefined) return undefined;
	const name = input.machine.trim();
	const local = name === REX_LOCAL_MACHINE;
	let rex: boolean;
	try { rex = local || userRexMachine(name); } catch (error) { return error instanceof Error ? error.message : String(error); }
	if (!rex) return undefined;
	if (input.runnerType !== undefined && input.runnerType !== "pi") return `Agent '${input.agentName}' requested machine '${name}', but ${local ? "machine 'local' runs" : "Rex supports"} native Pi children only. Remove the machine or use a native Pi agent.`;
	if (input.worktree === true) return `Agent '${input.agentName}' requested machine '${name}', but managed worktrees cannot be combined with machine placement.`;
	if (process.platform === "win32") return `Machine '${name}' runs the child in ${local ? "a Rex pane" : "a Rex pane over SSH"}, which is not supported on Windows.`;
	return undefined;
}


export interface AutoRexPlacementInput {
	env?: NodeJS.ProcessEnv;
	/** Real launch directory on this machine. */
	cwd: string;
	/** Optional step directory relative to `cwd`; ignored when `cwd` is already resolved. */
	stepCwd?: string;
	context?: "fresh" | "fork";
	worktree?: boolean;
	runnerType?: string;
	fast?: boolean;
	hasPermissions?: boolean;
	hasToolBudget?: boolean;
	hasStructuredOutput?: boolean;
	hasMcpDirectTools?: boolean;
	hasExtensionPaths?: boolean;
	hasExtensionBindings?: boolean;
	hasRequiredExtensions?: boolean;
	hasSubagentOnlyExtensions?: boolean;
	hasLauncher?: boolean;
	nested?: boolean;
}

/**
 * Automatic Rex pane placement: when this Pi runs inside Rex and the launch is within the bridge's
 * supported contract, default missing-machine launches to a new pane in the parent's Rex session.
 * Unsupported launches return undefined and keep their normal local path instead of failing.
 */
export function resolveAutoRexPlacement(input: AutoRexPlacementInput): MachinePlacement | undefined {
	const env = input.env ?? process.env;
	if (!(env.REX_SESSION?.trim() || env.REX_BLOCK?.trim())) return undefined;
	if (input.runnerType !== undefined && input.runnerType !== "pi") return undefined;
	if (input.worktree === true || input.context === "fork" || input.fast === true) return undefined;
	if (input.hasPermissions || input.hasToolBudget || input.hasStructuredOutput || input.hasMcpDirectTools) return undefined;
	if (input.hasExtensionPaths || input.hasExtensionBindings || input.hasRequiredExtensions || input.hasSubagentOnlyExtensions) return undefined;
	if (input.hasLauncher || input.nested) return undefined;
	return { machine: resolveRexLocalPlacement({ cwd: input.cwd, ...(input.stepCwd ? { stepCwd: input.stepCwd } : {}), env }) };
}
