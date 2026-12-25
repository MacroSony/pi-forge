import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";

// Import the real SDK harness first: it installs the process-wide fetch guard.
import { createCapabilityAgentHarness } from "./helpers/capability-agent-harness.ts";

const SDK: any = await import("@earendil-works/pi-coding-agent");
const { getCurrentTools } = await import("@earendil-works/pi-ai");
SDK.initTheme();
// Hosts without native codemode have no script-only route to exercise.
const skip = typeof SDK.createCodemodeExtension !== "function" || typeof SDK.createToolSearchExtension !== "function"
	? "host has no native codemode/tool_search extensions" : false;

const CORE = ["fake_read", "codemode", "tool_search", "forge_capability"];

test("real SDK: script-only tools run from codemode, never directly, even after tool_search loads them", { skip }, async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-forge-script-only-"));
	const forgeDir = join(cwd, ".pi", "forge");
	for (const dir of ["prompt-stacks", "capabilities"]) mkdirSync(join(forgeDir, dir), { recursive: true });
	writeFileSync(join(forgeDir, "prompt-stacks", "script.json"), JSON.stringify({
		schemaVersion: 1, id: "script",
		tools: { allow: [...CORE, "pet_lookup", "pet_locked"], initial: [...CORE, "pet_lookup"], scriptOnly: ["pet_lookup", "pet_locked"] },
		items: [{ kind: "slot", id: "tools", role: "system", slot: "tools", options: { format: "plain" } }],
	}));
	writeFileSync(join(forgeDir, "capabilities", "unlock.json"), JSON.stringify({
		schemaVersion: 1, type: "pi-forge.capability", id: "unlock", content: "UNLOCKED", tools: { add: ["pet_locked"], remove: [] },
	}));

	const calls: string[] = [];
	const harness = await createCapabilityAgentHarness({
		cwd,
		initialTools: ["fake_read"],
		allowedTools: [...CORE, "pet_lookup", "pet_locked"],
		extensionFactories: [SDK.createCodemodeExtension({ models: false }), SDK.createToolSearchExtension(), (pi: any) => {
			for (const name of ["pet_lookup", "pet_locked"]) pi.registerTool({
				name, label: name, description: `Look up a pet registry record (${name})`, exposure: "deferred", parameters: Type.Object({}),
				execute: async (id: string) => { calls.push(`${name}:${id}`); return { content: [{ type: "text", text: `${name}-RESULT` }], details: undefined }; },
			});
		}],
	});
	const declared = () => getCurrentTools(harness.streamContexts.at(-1)!.messages).map((tool: any) => tool.name);
	const run = async (name: string, args: Record<string, unknown>) => {
		harness.setResponses([{ toolCalls: [{ name, args }] }, "done"]);
		await harness.prompt(`call ${name}`);
		const results = harness.streamContexts.at(-1)!.messages.filter((message: any) => message.role === "toolResult");
		return JSON.stringify(results.at(-1));
	};
	const script = (name: string) => run("codemode", { code: `text(await tools.${name}({}));` });
	try {
		await harness.prompt("/preset use script");
		assert.deepEqual([...harness.getActiveToolNames()].sort(), [...CORE].sort());

		assert.match(await script("pet_lookup"), /pet_lookup-RESULT/);
		assert.equal(calls.length, 1);
		assert.match(calls[0], /^pet_lookup:.+\/1$/, "a genuine nested call");
		assert.ok(!declared().includes("pet_lookup"));

		// Authorization still comes from the preset or a capability, not from scriptOnly.
		assert.match(await script("pet_locked"), /not currently enabled/);
		assert.equal(calls.length, 1);

		// tool_search activates both; the model then calls one directly in the same run.
		harness.setResponses([
			{ toolCalls: [{ name: "tool_search", args: { query: "pet registry record" } }] },
			{ toolCalls: [{ name: "pet_lookup" }] },
			"done",
		]);
		await harness.prompt("discover then call directly");
		const transcript = JSON.stringify(harness.streamContexts.at(-1)!.messages);
		assert.match(transcript, /Loaded 2 tools/);
		assert.equal(calls.length, 1, "direct execution must not happen");
		assert.ok(!declared().includes("pet_lookup"));
		assert.deepEqual([...harness.getActiveToolNames()].sort(), [...CORE].sort());

		// Discovery did not authorize the locked tool.
		assert.match(await script("pet_locked"), /not currently enabled/);
		await harness.prompt("/capability enable unlock");
		assert.match(await script("pet_locked"), /pet_locked-RESULT/);
		assert.equal(calls.length, 2);
		assert.ok(!harness.getActiveToolNames().includes("pet_locked"));
		await harness.prompt("/capability disable unlock");
		assert.match(await script("pet_locked"), /not currently enabled/);
		assert.equal(calls.length, 2);

		// The gate itself, with the tool really active at call time.
		harness.session.setActiveToolsByName([...harness.getActiveToolNames(), "pet_lookup"]);
		assert.ok(harness.getActiveToolNames().includes("pet_lookup"));
		const blocked = await harness.session.extensionRunner.emitToolCall({ type: "tool_call", toolName: "pet_lookup", toolCallId: "direct", input: {} } as any);
		assert.equal(blocked?.block, true);
		assert.match(blocked!.reason!, /script-only/);
		assert.equal(harness.fetchAttempts, 0);
	} finally {
		await harness.dispose();
		rmSync(cwd, { recursive: true, force: true });
	}
});
