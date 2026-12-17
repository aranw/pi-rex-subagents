import * as path from "node:path";

export const PLACED_PI_PROTOCOL = 1;
export const PLACED_PI_MAX_FRAME_BYTES = 1024 * 1024;
export const PLACED_PI_MAX_ACCEPTANCE_PROMPT_BYTES = 256 * 1024;
export const PLACED_PI_MODE_ENV = "PI_SUBAGENTS_PLACED_BRIDGE";
export const PLACED_PI_RUN_ENV = "PI_SUBAGENTS_PLACED_RUN_ID";
export const PLACED_PI_RUNTIME_DIR_ENV = "PI_SUBAGENTS_PLACED_RUNTIME_DIR";
const SAFE_ID = /^[A-Za-z0-9_-]{8,96}$/u;

export function validatePlacedPiRunId(value: unknown): string {
	if (typeof value !== "string" || !SAFE_ID.test(value)) throw new Error("Placed Pi bridge run identity is invalid.");
	return value;
}

export function placedPiRuntimeRoot(agentDir: string): string {
	return path.join(agentDir, "pi-subagents", "placed-runs");
}

export function placedPiRunDir(agentDir: string, runId: string): string {
	return path.join(placedPiRuntimeRoot(agentDir), validatePlacedPiRunId(runId));
}

export interface PlacedPiFrame {
	protocol: number;
	runId: string;
	type: string;
	requestId?: string;
	[key: string]: unknown;
}

export function encodePlacedPiFrame(frame: PlacedPiFrame): Buffer {
	const data = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
	if (data.byteLength > PLACED_PI_MAX_FRAME_BYTES) throw new Error(`Placed Pi frame exceeds ${PLACED_PI_MAX_FRAME_BYTES} bytes.`);
	return data;
}

export class PlacedPiFrameDecoder {
	#buffer = Buffer.alloc(0);
	push(chunk: Buffer): PlacedPiFrame[] {
		this.#buffer = Buffer.concat([this.#buffer, chunk]);
		const frames: PlacedPiFrame[] = [];
		for (;;) {
			const newline = this.#buffer.indexOf(10);
			if ((newline < 0 ? this.#buffer.byteLength : newline) >= PLACED_PI_MAX_FRAME_BYTES) throw new Error(`Placed Pi frame exceeds ${PLACED_PI_MAX_FRAME_BYTES} bytes.`);
			if (newline < 0) break;
			const line = this.#buffer.subarray(0, newline);
			this.#buffer = this.#buffer.subarray(newline + 1);
			let value: unknown;
			try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)) as unknown; } catch { throw new Error("Placed Pi bridge emitted malformed JSON or UTF-8."); }
			if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Placed Pi bridge frame must be an object.");
			const frame = value as PlacedPiFrame;
			if (frame.protocol !== PLACED_PI_PROTOCOL || typeof frame.type !== "string") throw new Error("Placed Pi bridge protocol mismatch.");
			validatePlacedPiRunId(frame.runId);
			frames.push(frame);
		}
		return frames;
	}
	end(): void { if (this.#buffer.byteLength) throw new Error("Placed Pi bridge ended with a partial frame."); }
}
