import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// Import the harness first: it installs the fetch guard before the SDK loads.
import { createCapabilityAgentControlHarness } from "./helpers/capability-agent-control-harness.ts";

const SDK = await import("@earendil-works/pi-coding-agent");
SDK.initTheme();
const { Value } = await import("typebox/value");
const { ForgeCapabilityOutput, registerCapabilityTool } = await import("../src/capability-tool.ts");

const BASE = ["fake_write", "fake_read", "fake_driver", "forge_capability"];
/** Pi 0.99+; older hosts have neither codemode nor structured results. */
const createCodemodeExtension = (SDK as { createCodemodeExtension?: () => import("@earendil-works/pi-coding-agent").ExtensionFactory }).createCodemodeExtension;

function project(): string {
	const cwd = mkdtempSync(join(tmpdir(), "pi-forge-cap-structured-"));
	const forge = join(cwd, ".pi", "forge");
	const write = (path: string, value: unknown) => writeFileSync(join(forge, path), JSON.stringify(value));
	mkdirSync(join(forge, "prompt-stacks"), { recursive: true });
	mkdirSync(join(forge, "capabilities"), { recursive: true });
	write("config.json", { autoActivate: true });
	write("prompt-stacks/base.json", {
		schemaVersion: 1, type: "pi-forge.prompt-stack", id: "base", name: "Base", autoActivate: true,
		capabilities: [
			{ ref: "review", id: "review", modelCallable: true },
			{ ref: "plain", id: "plain", modelCallable: true },
			{ ref: "plain", id: "human-only" },
		],
		items: [{ kind: "block", id: "sys", role: "system", content: "Base" }],
	});
	write("capabilities/review.json", {
		schemaVersion: 1, type: "pi-forge.capability", id: "review", name: "Review Mode", description: "Read-only review.",
		content: "SECRET_RULE_BODY", tools: { add: [], remove: ["fake_write"] },
	});
	write("capabilities/plain.json", {
		schemaVersion: 1, type: "pi-forge.capability", id: "plain", content: "PLAIN_RULE_BODY", tools: { add: [], remove: [] },
	});
	return cwd;
}

type Harness = Awaited<ReturnType<typeof createCapabilityAgentControlHarness>>;

async function withHarness(run: (harness: Harness) => Promise<void>, codemode = false): Promise<void> {
	const cwd = project();
	const tools = codemode ? [...BASE, "codemode"] : BASE;
	const harness = await createCapabilityAgentControlHarness({
		cwd, native: true, initialTools: tools, allowedTools: tools,
		...(codemode ? { extensionFactories: [createCodemodeExtension!()] } : {}),
	});
	try {
		await run(harness);
		assert.equal(harness.fetchCount, 0);
	} finally {
		await harness.dispose();
		rmSync(cwd, { recursive: true, force: true });
	}
}

/** Run one model-issued call and return the raw result the host saw. */
async function call(harness: Harness, name: string, args: Record<string, unknown>): Promise<any> {
	const from = harness.observedEvents.length;
	harness.setResponses([{ toolCalls: [{ name, args }] }, "Done."]);
	await harness.prompt("go");
	const end = harness.observedEvents.slice(from).find((event) => event.type === "tool_execution_end" && event.toolName === name) as any;
	assert.ok(end, `${name} finished`);
	return end;
}

const textOf = (end: any): string => end.result.content.map((block: any) => block.text ?? "").join("\n");

/** Run a codemode script that returns one JSON value. */
async function script(harness: Harness, code: string): Promise<any> {
	const end = await call(harness, "codemode", { code });
	assert.equal(end.isError, false, textOf(end));
	return JSON.parse(textOf(end).slice(textOf(end).indexOf("{")));
}

test("every action returns schema-valid structured data beside unchanged text and details", { skip: !createCodemodeExtension }, async () => {
	await withHarness(async (harness) => {
		const check = (end: any): any => {
			assert.equal(end.isError, false, textOf(end));
			const value = end.result.structuredContent;
			assert.ok(Value.Check(ForgeCapabilityOutput, value), JSON.stringify(value));
			assert.deepEqual(JSON.parse(JSON.stringify(value)), value, "must be plain JSON without undefined fields");
			assert.doesNotMatch(JSON.stringify(value), /RULE_BODY/);
			return value;
		};

		const list = await call(harness, "forge_capability", { action: "list" });
		assert.deepEqual(check(list), { action: "list", capabilities: [
			{ id: "review", name: "Review Mode", description: "Read-only review.", tools: { add: [], remove: ["fake_write"] } },
			{ id: "plain", tools: { add: [], remove: [] } },
		] });
		assert.equal(textOf(list), "id: review (Review Mode)\n  description: Read-only review.\n  tools: +(none); -fake_write\n\nid: plain\n  tools: +(none); -(none)");
		assert.equal(list.result.details.capabilities[0].description, "Read-only review.", "one authorized snapshot supplies text and structured content");

		const enabled = check(await call(harness, "forge_capability", { action: "enable", id: "review" }));
		assert.equal(enabled.idempotent, false);
		assert.deepEqual(check(await call(harness, "forge_capability", { action: "enable", id: "review" })), { ...enabled, idempotent: true });

		const status = await call(harness, "forge_capability", { action: "status" });
		assert.deepEqual(check(status), {
			action: "status", activeCount: 1,
			active: [{ activationId: enabled.activationId, actor: "agent", source: "project:review", bindingId: "review", tools: { add: [], remove: ["fake_write"] } }],
			selectedTools: harness.getActiveToolNames(),
		});
		assert.match(textOf(status), /^Capability capabilities: 1;/);

		const disabled = await call(harness, "forge_capability", { action: "disable", id: enabled.activationId });
		assert.deepEqual(check(disabled), { action: "disable", activationId: enabled.activationId });
		assert.match(textOf(disabled), /^Stopped /);
	});
});

test("structured content never reaches the model transcript", async () => {
	await withHarness(async (harness) => {
		await call(harness, "forge_capability", { action: "list" });
		const message = harness.streamContexts.at(-1)!.messages.filter((entry: any) => entry.role === "toolResult").at(-1) as any;
		assert.equal(message.toolName, "forge_capability");
		assert.equal("structuredContent" in message, false);
	});
});

test("human-owned activations are reported but stay protected, and failures have no structured result", async () => {
	await withHarness(async (harness) => {
		await harness.prompt("/capability enable-bound review");
		const status = await call(harness, "forge_capability", { action: "status" });
		assert.equal(status.result.details.active[0].actor, "user");
		if (createCodemodeExtension) assert.equal(status.result.structuredContent.active[0].actor, "user");
		for (const args of [{ action: "disable", id: "review" }, { action: "enable", id: "human-only" }, { action: "enable" }]) {
			const failed = await call(harness, "forge_capability", args);
			assert.equal(failed.isError, true, JSON.stringify(args));
			assert.equal(failed.result.structuredContent, undefined);
		}
		assert.ok(!harness.getActiveToolNames().includes("fake_write"));
	});
});

test("structured patches are copies and listing never rereads bindings", async () => {
	let definition: any;
	const tools = { add: ["a"], remove: [] };
	registerCapabilityTool({ registerTool: (tool: unknown) => { definition = tool; }, getActiveTools: () => [] } as any, {
		executeAgentTool: async () => ({ content: [{ type: "text", text: "text" }], details: { action: "list", capabilities: [{ id: "x", name: undefined, tools }] } }),
		readBindings: () => { throw new Error("must not reread"); },
	} as any);
	const result = await definition.execute("call", { action: "list" }, undefined, undefined, {});
	assert.deepEqual(result.structuredContent, { action: "list", capabilities: [{ id: "x", tools }] });
	assert.notEqual(result.structuredContent.capabilities[0].tools.add, tools.add);
	assert.deepEqual(result.content, [{ type: "text", text: "text" }]);
	await assert.rejects(definition.execute("call", { action: "list" }), /active extension context/);
});

test("codemode scripts consume the structured result through the real SDK", { skip: !createCodemodeExtension }, async () => {
	await withHarness(async (harness) => {
		const value = await script(harness, `
			const cap = (args) => tools.forge_capability(args);
			const { capabilities } = await cap({ action: "list" });
			const pick = capabilities.find((item) => item.tools.remove.includes("fake_write"));
			const on = await cap({ action: "enable", id: pick.id });
			const status = await cap({ action: "status" });
			const write = await tools.fake_write({}).then(() => "ran", (error) => "blocked: " + error.message);
			const denied = await cap({ action: "enable", id: "human-only" }).then(() => "ran", (error) => error.message);
			const off = await cap({ action: "disable", id: on.activationId });
			const again = await tools.fake_write({});
			return { ids: capabilities.map((item) => item.id), on, status, write, denied, off, again };
		`);
		assert.deepEqual(value.ids, ["review", "plain"]);
		assert.equal(value.on.idempotent, false);
		assert.equal(value.status.active[0].activationId, value.on.activationId);
		assert.equal(value.status.active[0].actor, "agent");
		assert.ok(!value.status.selectedTools.includes("fake_write"));
		assert.match(value.write, /^blocked: /);
		assert.match(value.denied, /not authorized for agent use/);
		assert.deepEqual(value.off, { action: "disable", activationId: value.on.activationId });
		assert.equal(value.again, "fake_write completed");
		assert.ok(harness.getActiveToolNames().includes("fake_write"));
	}, true);
});

test("codemode scripts cannot stop a human-owned activation", { skip: !createCodemodeExtension }, async () => {
	await withHarness(async (harness) => {
		await harness.prompt("/capability enable-bound review");
		const value = await script(harness, `
			const { active } = await tools.forge_capability({ action: "status" });
			const error = await tools.forge_capability({ action: "disable", id: active[0].activationId }).then(() => null, (e) => e.message);
			return { actor: active[0].actor, error };
		`);
		assert.equal(value.actor, "user");
		assert.match(value.error, /cannot deactivate user-owned/);
	}, true);
});
