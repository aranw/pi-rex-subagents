import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { resolveAutoRexPlacement } from "../../src/runs/shared/machine-placement.ts";
import { rexSessionLink } from "../../src/runs/shared/rex-machine.ts";
import { renderSubagentResult, truncLine } from "../../src/tui/render.ts";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import { setChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import { createChildSafeState } from "../../src/extension/fanout-child.ts";
import { makeMinimalCtx } from "../support/helpers.ts";

const FAKE_REX = `#!/bin/sh
d="$FAKE_REX_DIR"; printf '%s\\n' "$*" >> "$d/calls"
case "$*" in
  *" session inspect "*)
    for a in "$@"; do case "$a" in session:*) printf '{"session_id":"%s"}\n' "$a"; exit 0;; esac; done
    exit 9;;
  *) exit 9;;
esac
`;
const session = "session:auto-1";

describe("automatic Rex pane placement", { skip: process.platform === "win32" }, () => {
	it("resolves a compatible launch inside Rex even when no machine is set", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rex-auto-")));
		try {
			fs.writeFileSync(path.join(dir, "rex"), FAKE_REX, { mode: 0o755 });
			const env = { PATH: "/usr/bin:/bin", REX_BIN_DIR: dir, FAKE_REX_DIR: dir, REX_SESSION: session, REX_SERVER: "unix:///tmp/auto.sock" };
			assert.deepEqual(resolveAutoRexPlacement({ cwd: dir, env }), {
				machine: { provider: "rex", id: "local", session, server: "unix:///tmp/auto.sock", cwd: dir },
			});
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("skips unsupported launches and outside-Rex sessions without invoking the Rex CLI", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rex-auto-skip-")));
		try {
			fs.writeFileSync(path.join(dir, "rex"), FAKE_REX, { mode: 0o755 });
			const inside = { PATH: "/usr/bin:/bin", REX_BIN_DIR: dir, FAKE_REX_DIR: dir, REX_SESSION: session, REX_SERVER: "unix:///tmp/auto.sock" };
			const skipped = [
				{ runnerType: "external-cli" },
				{ runnerType: "external-job" },
				{ worktree: true },
				{ context: "fork" as const },
				{ fast: true },
				{ hasPermissions: true },
				{ hasToolBudget: true },
				{ hasStructuredOutput: true },
				{ hasMcpDirectTools: true },
				{ hasExtensionPaths: true },
				{ hasExtensionBindings: true },
				{ hasRequiredExtensions: true },
				{ hasSubagentOnlyExtensions: true },
				{ hasLauncher: true },
				{ nested: true },
			];
			for (const extra of skipped) assert.equal(resolveAutoRexPlacement({ cwd: dir, env: inside, ...extra }), undefined, JSON.stringify(extra));
			assert.equal(resolveAutoRexPlacement({ cwd: dir, env: { PATH: "/usr/bin:/bin", REX_BIN_DIR: dir, FAKE_REX_DIR: dir } }), undefined);
			assert.equal(fs.existsSync(path.join(dir, "calls")), false, "skipped launches must not run rex");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});
	it("places a foreground child inside Rex and exposes its pane link in progress", async () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rex-auto-fg-")));
		const names = ["REX_BIN_DIR", "REX_SESSION", "REX_SERVER"] as const;
		const previous = names.map((name) => process.env[name]);
		const link = rexSessionLink(session, "window:fg1", "block:fg2");
		let capturedMachine: unknown;
		setChildSessionFactory({
			async create(launch) {
				capturedMachine = launch.machine;
				const listeners = new Set<(event: unknown) => void>();
				const messages: unknown[] = [];
				return {
					messages,
					sessionFile: undefined,
					sessionId: "child-session",
					modelId: undefined,
					rexPaneLink: link,
					subscribe: (listener: (event: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
					prompt: async () => {
						const message = { role: "assistant", content: [{ type: "text", text: "done" }], api: "openai", provider: "openai", model: "gpt", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop", timestamp: Date.now() };
						messages.push(message);
						for (const listener of listeners) listener({ type: "message_end", message });
					},
					steer: async () => {},
					followUp: async () => {},
					abort: async () => {},
					dispose: async () => {},
				};
			},
			dispose: async () => {},
			disposeForParent: async () => {},
		});
		try {
			fs.writeFileSync(path.join(dir, "rex"), FAKE_REX, { mode: 0o755 });
			Object.assign(process.env, { REX_BIN_DIR: dir, FAKE_REX_DIR: dir, REX_SESSION: session, REX_SERVER: "unix:///tmp/auto-fg.sock" });
			const executor = createSubagentExecutor({
				pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName() { return "parent"; } } as never,
				state: createChildSafeState(),
				config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
				asyncByDefault: false,
				tempArtifactsDir: dir,
				getSubagentSessionRoot: () => path.join(dir, "sessions"),
				expandTilde: (value) => value,
				discoverAgents: () => ({ agents: [{ name: "worker", description: "worker", systemPromptMode: "replace", inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false, systemPrompt: "Work.", source: "project", filePath: "worker.md" }] as never[] }),
			});
			const result = await executor.execute("fg-auto", { agent: "worker", task: "Do work" }, new AbortController().signal, undefined, makeMinimalCtx(dir) as never);
			assert.equal(result.isError, undefined, JSON.stringify(result.content));
			assert.deepEqual(capturedMachine, { provider: "rex", id: "local", session, server: "unix:///tmp/auto-fg.sock", cwd: dir });
			assert.equal((result.details as { results: Array<{ rexLink?: string }> }).results[0]?.rexLink, link);
			const rendered = renderSubagentResult(result, { expanded: false }, { fg: (_name: string, text: string) => text, bold: (text: string) => text } as never).render(200).join("\n");
			assert.ok(rendered.includes(`\x1b]8;;${link}\x1b\\worker\x1b]8;;\x1b\\`), JSON.stringify(rendered));
		} finally {
			setChildSessionFactory(undefined);
			names.forEach((name, index) => { const value = previous[index]; if (value === undefined) delete process.env[name]; else process.env[name] = value; });
			delete process.env.FAKE_REX_DIR;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

});

describe("Rex pane links", () => {
	it("builds a session deep link that targets the tab and pane", () => {
		assert.equal(rexSessionLink("session:abc"), "rex://session/session%3Aabc");
		assert.equal(rexSessionLink("session:abc", "window:w1", "block:b2"), "rex://session/session%3Aabc?window_id=window%3Aw1&block_id=block%3Ab2");
	});

	it("renders a placed agent's name as an OSC 8 link and preserves it when truncated", () => {
		const link = rexSessionLink("session:abc", "window:w1", "block:b2");
		const theme = { fg: (_name: string, text: string) => text, bold: (text: string) => text } as never;
		const output = renderSubagentResult({
			content: [{ type: "text", text: "done" }],
			details: {
				mode: "single",
				results: [{
					index: 0,
					agent: "worker",
					task: "Inspect",
					exitCode: 0,
					outputState: "present",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
					rexLink: link,
				}],
			},
		} as never, { expanded: false }, theme).render(200).join("\n");
		assert.ok(output.includes(`\x1b]8;;${link}\x1b\\worker\x1b]8;;\x1b\\`), JSON.stringify(output));
		const line = `before \x1b]8;;${link}\x1b\\worker\x1b]8;;\x1b\\ after`;
		assert.equal(truncLine(line, 200), line);
		assert.ok(truncLine(line, 12).endsWith("\x1b]8;;\x1b\\…"));
	});
});
