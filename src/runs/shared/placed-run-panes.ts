import * as fs from "node:fs";
import * as path from "node:path";
import type { PlacementMachineReference } from "../../shared/types.ts";
import type { PlacedRunIdentity } from "./placed-run.ts";
import { placedRunJournalDir } from "./placed-run-owner.ts";
import type { PlacementMachineAccess, PlacementPaneHost, PlacementSockets } from "./placement-host.ts";

/** A pane a placed run recorded (PlacedRunOwner.journal). */
export interface PlacedRunPaneRecord {
	file: string;
	identity: PlacedRunIdentity;
	machine: PlacementMachineReference;
	sourceRunId: string;
	/** The transcript the pane's Pi writes; every run that resumes it shares this file. */
	sessionFile?: string;
	state: string;
}

/** Which panes to find: those of a run, and those writing a transcript, whichever run opened them. */
export interface PlacedRunPaneMatch {
	sourceRunId?: string;
	sessionFile?: string;
}

function canonical(file: string): string {
	try { return fs.realpathSync(file); } catch { return path.resolve(file); }
}

/** Undefined for a record this version did not write (no subagent run or machine); throws for one it cannot read. */
function parseRecord(file: string): PlacedRunPaneRecord | undefined {
	let raw: { version?: unknown; identity?: Partial<PlacedRunIdentity>; machine?: { provider?: unknown }; sourceRunId?: unknown; sessionFile?: unknown; state?: unknown };
	try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) {
		throw new Error(`Cannot read placed-run journal record ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	if (typeof raw.sourceRunId !== "string" || !raw.machine) return undefined;
	const identity = raw.identity;
	if (raw.version !== 1 || typeof raw.machine.provider !== "string" || !identity
		|| typeof identity.runId !== "string" || typeof identity.workspaceId !== "string" || typeof identity.paneId !== "string" || typeof identity.tabId !== "string") {
		throw new Error(`Placed-run journal record ${file} is malformed.`);
	}
	return { file, identity: identity as PlacedRunIdentity, machine: raw.machine as PlacementMachineReference, sourceRunId: raw.sourceRunId, ...(typeof raw.sessionFile === "string" ? { sessionFile: raw.sessionFile } : {}), state: typeof raw.state === "string" ? raw.state : "ready" };
}

/**
 * The open panes of a run, or writing a transcript. Throws when the journal cannot be read, so a caller
 * guarding "one Pi per transcript" refuses instead of seeing no panes; a journal that does not exist yet has none.
 */
export function openPlacedRunPanes(match: PlacedRunPaneMatch, journalDir = placedRunJournalDir()): PlacedRunPaneRecord[] {
	let names: string[];
	try { names = fs.readdirSync(journalDir).filter((name) => name.endsWith(".json")); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw new Error(`Cannot read the placed-run journal ${journalDir}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	const sessionFile = match.sessionFile ? canonical(match.sessionFile) : undefined;
	return names.map((name) => parseRecord(path.join(journalDir, name))).filter((record): record is PlacedRunPaneRecord => record !== undefined && record.state !== "closed"
		&& ((match.sourceRunId !== undefined && record.sourceRunId === match.sourceRunId) || (sessionFile !== undefined && record.sessionFile !== undefined && canonical(record.sessionFile) === sessionFile)));
}

type Host = PlacementPaneHost<PlacementSockets>;

/**
 * The pane host that reconnects to a recorded pane the way its owner connected. A Rex SSH machine also needs the
 * Rex session recorded at launch (identity.session). `sshAccess` replaces the SSH transport to a Rex machine, as
 * RexPlacedRunOwner.create's option does.
 */
async function hostFor(record: PlacedRunPaneRecord, options: { sshAccess?: PlacementMachineAccess } = {}): Promise<Host | undefined> {
	if (record.machine.provider === "rex") return (await import("./rex-pane-host.ts")).recordedRexPaneHost(record.identity.session, options) as unknown as Host;
	return undefined;
}

/** After a failed close, whether the host confirms the pane is gone (the user closed it). Rex's close already treats a gone block as closed. */
export async function paneConfirmedGone(_host: Host, _connection: PlacementSockets, _record: PlacedRunPaneRecord): Promise<boolean> {
	return false;
}

/**
 * Close the still-open panes of a run, or those writing a transcript, keeping the session for a later resume.
 * A pane the user already closed counts as closed. Each closed pane is marked closed in its journal record.
 * Throws when the journal cannot be read.
 */
export async function closePlacedRunPanes(match: PlacedRunPaneMatch, deps: { journalDir?: string; hostFor?: (record: PlacedRunPaneRecord) => Promise<Host | undefined>; sshAccess?: PlacementMachineAccess; confirmGone?: typeof paneConfirmedGone } = {}): Promise<{ closed: number; failures: string[] }> {
	const failures: string[] = []; let closed = 0;
	for (const record of openPlacedRunPanes(match, deps.journalDir)) {
		try {
			const host = await (deps.hostFor ? deps.hostFor(record) : hostFor(record, deps.sshAccess ? { sshAccess: deps.sshAccess } : {}));
			if (!host) throw new Error(`no pane host for machine provider '${record.machine.provider}'`);
			const connection = await host.connect(record.machine);
			try {
				try {
					await host.closeOwnedPane(connection, { workspaceId: record.identity.workspaceId, tabId: record.identity.tabId, paneId: record.identity.paneId }, { runId: record.identity.runId, terminalId: record.identity.terminalId, agentName: record.identity.agentName });
				} catch (error) {
					if (!await (deps.confirmGone ?? paneConfirmedGone)(host, connection, record)) throw error;
				}
			} finally {
				await connection.close();
			}
			const raw = JSON.parse(fs.readFileSync(record.file, "utf8")) as Record<string, unknown>;
			fs.writeFileSync(record.file, JSON.stringify({ ...raw, state: "closed", updatedAt: Date.now() }), { mode: 0o600 });
			closed++;
		} catch (error) {
			failures.push(`pane ${record.identity.paneId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { closed, failures };
}
