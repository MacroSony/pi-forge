import assert from "node:assert/strict";
import test from "node:test";

import { parsePromptStack, serializePromptStack } from "../src/codecs/prompt-stack.ts";
import { hasToolSelectionPolicy } from "../src/policy.ts";
import { createToolPolicyRuntime, type ToolPolicySnapshot } from "../src/runtime/tool-policy-runtime.ts";
import { negotiateForgeDelegationTools } from "../src/subagent-host.ts";
import type { LoadedPromptStack, PromptToolPolicy } from "../src/types.ts";

const NESTED = "codemode-parent";
const sourceInfo = { path: "/extensions/mcp.ts", source: "auto", scope: "project", origin: "top-level" };

function loaded(tools: PromptToolPolicy | undefined, id = "gate"): LoadedPromptStack {
	return {
		filePath: `/tmp/${id}.json`, scope: "project", key: { scope: "project", id }, diagnostics: [],
		stack: { schemaVersion: 1, id, ...(tools ? { tools } : {}), items: [] },
	};
}

function fixture(policy: PromptToolPolicy | undefined, options: { exposure?: unknown; active?: string[]; names?: string[] } = {}) {
	const { exposure = "deferred", active: initial = ["read"], names = ["read", "pet", "mcp", "mcp__one", "mcp__two"] } = options;
	let active = [...initial];
	let stack: LoadedPromptStack | undefined = loaded(policy);
	const applied: string[][] = [];
	const tools: any[] = names.map((name) => ({
		name, description: name, sourceInfo: { ...sourceInfo },
		...(name === "read" ? { exposure: "direct" } : exposure === null ? {} : { exposure }),
	}));
	const pi: any = {
		getActiveTools: () => [...active],
		getAllTools: () => tools,
		setActiveTools: (next: string[]) => { active = [...next]; applied.push([...next]); },
	};
	return {
		pi, tools, applied,
		runtime: createToolPolicyRuntime(pi, () => stack),
		active: () => active,
		/** What tool_search does: add a match to the active set. */
		discover: (name: string) => { active = [...active, name]; },
		setStack: (next: LoadedPromptStack | undefined) => { stack = next; },
	};
}

test("codec round-trips scriptOnly and diagnoses invalid, duplicate and policy-blocked names", () => {
	const parse = (tools: unknown) => parsePromptStack(JSON.stringify({ schemaVersion: 1, id: "s", tools, items: [] }), "/tmp/s.json", "project");
	const good = parse({ allow: ["read", "pet"], initial: ["read"], scriptOnly: ["pet"] });
	assert.deepEqual(good.stack.tools, { allow: ["read", "pet"], initial: ["read"], scriptOnly: ["pet"] });
	assert.ok(!good.diagnostics.some((d) => /scriptOnly/.test(d.message)));
	assert.deepEqual(parsePromptStack(serializePromptStack(good.stack), "/tmp/s.json", "project").stack.tools, good.stack.tools);
	assert.deepEqual(parse({ scriptOnly: [] }).stack.tools, { scriptOnly: [] });

	const bad = parse({ allow: ["read"], scriptOnly: ["read", "read", "bash", "pet*", 42] });
	assert.deepEqual(bad.stack.tools?.scriptOnly, ["read", "bash"]);
	const messages = (level: string) => bad.diagnostics.filter((d) => d.level === level).map((d) => d.message).join("\n");
	assert.match(messages("warning"), /Duplicate tools\.scriptOnly/);
	assert.match(messages("warning"), /"bash" is blocked by the allow\/deny policy; scriptOnly does not grant access/);
	assert.match(messages("error"), /tools\.scriptOnly\[3\].*wildcards are not allowed/);
	assert.match(messages("error"), /tools\.scriptOnly\[4\]/);
	assert.ok(parse({ scriptOnly: "pet" }).diagnostics.some((d) => d.level === "error" && /tools\.scriptOnly must be an array/.test(d.message)));

	// The field belongs to tools; old policies serialize without it.
	const legacy = parsePromptStack(JSON.stringify({ id: "s", tools: { deny: ["x"] }, skills: { deny: ["y"], scriptOnly: ["z"] }, items: [] }), "/tmp/s.json", "project");
	assert.deepEqual(legacy.stack.tools, { deny: ["x"] });
	assert.deepEqual(legacy.stack.skills, { deny: ["y"] });
	assert.ok(!serializePromptStack(legacy.stack).includes("scriptOnly"));
});

test("an authorized script-only tool is undeclared, blocked directly and allowed nested", () => {
	for (const exposure of ["deferred", "codemode"]) {
		for (const policy of [
			{ allow: ["read", "pet"], initial: ["read", "pet"], scriptOnly: ["pet"] },
			{ allow: ["read", "pet"], scriptOnly: ["pet"] },
			{ initial: ["read", "pet"], scriptOnly: ["pet"] },
		] as PromptToolPolicy[]) {
			const f = fixture(policy, { exposure });
			f.runtime.sync();
			assert.deepEqual(f.active(), ["read"]);
			assert.match(f.runtime.blockReason("pet")!, /script-only.*codemode script/);
			assert.match(f.runtime.blockReason("pet", "")!, /script-only/, "an empty parent id is not a nested call");
			assert.equal(f.runtime.blockReason("pet", NESTED), undefined);
			assert.equal(f.runtime.blockReason("read"), undefined);
			assert.deepEqual(f.runtime.previewToolNames(loaded(policy).stack), ["read"]);
			assert.deepEqual(f.runtime.previewOptions({ selectedTools: ["read"], toolSnippets: { pet: "Pet" } } as any, loaded(policy).stack).selectedTools, ["read"]);
		}
	}
});

test("scriptOnly is not a grant: unauthorized, denied and removed tools stay blocked both ways", () => {
	const both = (f: ReturnType<typeof fixture>, pattern: RegExp) => {
		for (const parent of [undefined, NESTED]) assert.match(f.runtime.blockReason("pet", parent) ?? "", pattern);
	};
	const notEnabled = fixture({ allow: ["read", "pet"], initial: ["read"], scriptOnly: ["pet"] });
	notEnabled.runtime.sync();
	both(notEnabled, /not currently enabled/);
	const outside = fixture({ allow: ["read"], scriptOnly: ["pet"] });
	outside.runtime.sync();
	both(outside, /blocked by prompt stack/);
	const denied = fixture({ deny: ["pet"], scriptOnly: ["pet"] }, { active: ["read", "pet"] });
	denied.runtime.sync();
	both(denied, /blocked by prompt stack/);
	const ungated = fixture({ initial: ["read"], scriptOnly: ["pet"] });
	ungated.runtime.sync();
	both(ungated, /not currently enabled/);
	assert.equal(ungated.runtime.blockReason("mcp"), undefined, "other names keep the ungated legacy behavior");
	const removed = fixture({ allow: ["read", "pet"], scriptOnly: ["pet"] });
	removed.runtime.setCapabilities([{ add: [], remove: ["pet"] }]);
	removed.runtime.sync();
	both(removed, /blocked by active capability/);
});

test("capability enable authorizes nested use only, and disable revokes it immediately", () => {
	const f = fixture({ allow: ["read", "pet"], initial: ["read"], scriptOnly: ["pet"] });
	f.runtime.sync();
	f.runtime.setCapabilities([{ add: ["pet"], remove: [] }]);
	f.runtime.sync();
	assert.deepEqual(f.active(), ["read"]);
	assert.equal(f.runtime.blockReason("pet", NESTED), undefined);
	assert.match(f.runtime.blockReason("pet")!, /script-only/);
	f.runtime.setCapabilities([]);
	assert.match(f.runtime.blockReason("pet", NESTED)!, /not currently enabled/);
});

test("nested use fails closed for direct, model-only, hidden, missing and unregistered exposure", () => {
	for (const exposure of ["direct", "model-only", "hidden", "future", null]) {
		const f = fixture({ allow: ["read", "pet"], scriptOnly: ["pet"] }, { exposure, active: ["read", "pet"] });
		f.runtime.sync();
		assert.deepEqual(f.active(), ["read"], String(exposure));
		assert.match(f.runtime.blockReason("pet", NESTED)!, /does not support script-only use/, String(exposure));
		assert.match(f.runtime.blockReason("pet")!, /script-only/, String(exposure));
	}
	const f = fixture({ allow: ["read", "pet"], scriptOnly: ["pet"] }, { names: ["read"] });
	f.runtime.sync();
	assert.ok(f.runtime.blockReason("pet", NESTED));
});

test("tool_search reactivation is removed on sync, never permits direct calls and never becomes authorization", () => {
	for (const policy of [
		{ deny: ["forbidden"], scriptOnly: ["pet"] },
		{ scriptOnly: ["pet"] },
		{ allow: ["*", "read"], scriptOnly: ["pet"] },
		{ allow: ["read", "pet"], initial: ["read"], scriptOnly: ["pet"] },
	] as PromptToolPolicy[]) {
		const f = fixture(policy);
		f.runtime.sync();
		for (let round = 0; round < 2; round++) {
			f.discover("pet");
			assert.ok(f.runtime.blockReason("pet"));
			assert.ok(f.runtime.blockReason("pet", NESTED), "before sync");
			f.runtime.sync();
			assert.deepEqual(f.active(), ["read"]);
			assert.ok(f.runtime.blockReason("pet"));
			assert.ok(f.runtime.blockReason("pet", NESTED), JSON.stringify(policy));
			assert.deepEqual(f.runtime.snapshot().baseline, ["read"]);
		}
	}
	// The same activations do not outlive the capability that authorized the tool.
	const f = fixture({ deny: ["forbidden"], scriptOnly: ["pet"] });
	f.runtime.sync();
	f.runtime.setCapabilities([{ add: ["pet"], remove: [] }]);
	f.runtime.sync();
	f.discover("pet");
	f.runtime.sync();
	assert.equal(f.runtime.blockReason("pet", NESTED), undefined);
	f.runtime.setCapabilities([]);
	f.runtime.sync();
	assert.match(f.runtime.blockReason("pet", NESTED)!, /not currently enabled/);
});

test("a tool retained as unauthorized discovery is dropped when a script-only preset takes over", () => {
	const f = fixture({ allow: ["read", "pet"], initial: ["read"] });
	f.runtime.sync();
	f.discover("pet");
	f.runtime.sync();
	assert.deepEqual(f.active(), ["read", "pet"], "legacy retention without the field");
	f.setStack(loaded({ allow: ["read", "pet"], initial: ["read"], scriptOnly: ["pet"] }, "script"));
	f.runtime.sync();
	assert.deepEqual(f.active(), ["read"]);
	assert.match(f.runtime.blockReason("pet", NESTED)!, /not currently enabled/);
});

test("late registration converges in either order and unrelated external tools keep being absorbed", () => {
	const f = fixture({ allow: ["read", "pet", "late"], initial: ["read", "pet"], scriptOnly: ["pet"] }, { names: ["read"] });
	f.runtime.sync();
	assert.ok(f.runtime.blockReason("pet", NESTED));
	f.tools.push({ name: "pet", exposure: "deferred", sourceInfo });
	assert.equal(f.runtime.blockReason("pet", NESTED), undefined, "visible before the next sync");
	assert.match(f.runtime.blockReason("pet")!, /script-only/);
	f.runtime.sync();
	assert.deepEqual(f.active(), ["read"]);
	f.tools.push({ name: "late", exposure: "direct", sourceInfo });
	f.discover("late");
	f.runtime.sync();
	assert.ok(f.runtime.snapshot().baseline.includes("late"));
});

test("matching is exact: namespace siblings and children of a script-only parent are unaffected", () => {
	const child = fixture({ allow: ["mcp"], initial: ["mcp"], scriptOnly: ["mcp__one"] });
	child.runtime.sync();
	const parents = () => child.runtime.policyResources({} as any).tools.find(t => t.name === "mcp__one")?.namespaceParents;
	assert.deepEqual(parents(), ["mcp"]);
	assert.match(child.runtime.blockReason("mcp__one")!, /script-only/);
	assert.equal(child.runtime.blockReason("mcp__one", NESTED), undefined, "authorized through its same-source parent");
	assert.equal(child.runtime.blockReason("mcp__two"), undefined);
	child.tools.find((t) => t.name === "mcp__one").sourceInfo.path = "/extensions/impostor.ts";
	assert.equal(parents(), undefined);
	assert.ok(child.runtime.blockReason("mcp__one", NESTED), "namespace source checks still apply");
	const parent = fixture({ allow: ["mcp"], initial: ["mcp"], scriptOnly: ["mcp"] });
	parent.runtime.sync();
	assert.match(parent.runtime.blockReason("mcp")!, /script-only/);
	assert.equal(parent.runtime.blockReason("mcp__one"), undefined);
});

test("baseline survives: preset off restores script-only tools that were active before it", () => {
	for (const exposure of ["deferred", "direct"]) {
		const f = fixture({ scriptOnly: ["pet"] }, { exposure, active: ["read", "pet"] });
		f.runtime.sync();
		assert.deepEqual(f.active(), ["read"]);
		assert.deepEqual(f.runtime.snapshot(), { baseline: ["read", "pet"], lastApplied: ["read"] });
		assert.equal(f.runtime.blockReason("pet", NESTED) === undefined, exposure === "deferred");
		f.setStack(undefined);
		f.runtime.sync();
		assert.deepEqual(f.active(), ["read", "pet"]);
		assert.equal(f.runtime.blockReason("pet"), undefined);
	}
	const discovered = fixture({ scriptOnly: ["pet"] });
	discovered.runtime.sync();
	discovered.discover("pet");
	discovered.setStack(undefined);
	discovered.runtime.sync();
	assert.deepEqual(discovered.active(), ["read"], "a discovery made under the preset is not a baseline tool");
	// Directly exposed tools registered meanwhile are ordinary baseline additions.
	const direct = fixture({ scriptOnly: ["pet"] }, { exposure: "direct" });
	direct.runtime.sync();
	direct.discover("pet");
	direct.runtime.sync();
	assert.deepEqual(direct.active(), ["read"]);
	direct.setStack(undefined);
	direct.runtime.sync();
	assert.deepEqual(direct.active(), ["read", "pet"]);
});

test("a restored snapshot keeps script-only authorization and ignores a stale transcript declaration", () => {
	const policy: PromptToolPolicy = { deny: ["forbidden"], scriptOnly: ["pet", "mcp"] };
	const before = fixture(policy, { active: ["read", "pet"] });
	before.runtime.sync();
	const saved: ToolPolicySnapshot = JSON.parse(JSON.stringify(before.runtime.snapshot()));
	for (const active of [["read"], ["read", "pet", "mcp"]]) {
		const after = fixture(policy, { active });
		after.runtime.setCapabilities([], saved);
		after.runtime.sync();
		assert.deepEqual(after.active(), ["read"]);
		assert.deepEqual(after.runtime.snapshot().baseline, ["read", "pet"]);
		assert.equal(after.runtime.blockReason("pet", NESTED), undefined);
		assert.match(after.runtime.blockReason("mcp", NESTED)!, /not currently enabled/);
	}
	const unsynced = fixture(policy, { active: ["read", "pet"] });
	assert.ok(unsynced.runtime.blockReason("pet", NESTED), "no baseline yet: fail closed");
});

test("scriptOnly alone activates the policy; empty or absent leaves old policies untouched", () => {
	assert.equal(hasToolSelectionPolicy({ scriptOnly: ["pet"] }), true);
	assert.equal(hasToolSelectionPolicy({ scriptOnly: [] }), false);
	const run = (policy: PromptToolPolicy) => {
		const f = fixture(policy);
		f.runtime.sync();
		f.discover("pet");
		f.runtime.sync();
		f.runtime.setCapabilities([{ add: ["mcp"], remove: [] }]);
		f.runtime.sync();
		return { applied: f.applied, snapshot: f.runtime.snapshot(),
			reasons: f.tools.flatMap((t) => [f.runtime.blockReason(t.name), f.runtime.blockReason(t.name, NESTED)]) };
	};
	for (const policy of [{ allow: ["read", "mcp"], initial: ["read"] }, { deny: ["forbidden"] }, { initial: ["read"] }, { allow: ["*", "read"] }] as PromptToolPolicy[]) {
		const legacy = run(policy);
		assert.deepEqual(run({ ...policy, scriptOnly: [] }), legacy);
		for (let i = 0; i < legacy.reasons.length; i += 2) assert.equal(legacy.reasons[i], legacy.reasons[i + 1], "nesting changes nothing without the field");
	}
});

test("lifecycle passes the host's parentToolCallId to the gate", async () => {
	const { registerLifecycleHandlers } = await import("../src/lifecycle.ts");
	const f = fixture({ allow: ["read", "pet"], scriptOnly: ["pet"] });
	const handlers: Record<string, (...args: any[]) => any> = {};
	registerLifecycleHandlers({ ...f.pi, on: (event: string, handler: any) => { handlers[event] = handler; } } as any,
		{} as any, {} as any, { toolPolicyBlockReason: f.runtime.blockReason } as any);
	f.runtime.sync();
	assert.equal((await handlers.tool_call({ toolName: "pet", toolCallId: "a", input: {} })).block, true);
	assert.equal(await handlers.tool_call({ toolName: "pet", toolCallId: "a/1", parentToolCallId: "a", input: {} }), undefined);
});

test("delegation withholds script-only tools instead of declaring them to the subagent", () => {
	const catalog = [{ id: "read", effects: [] }, { id: "pet", effects: [] }, { id: "net", effects: ["network"] }] as any;
	const access = { level: "workspace-write", network: "deny", allowProcess: true } as any;
	const result = negotiateForgeDelegationTools(catalog, { allow: ["read", "pet", "net"], scriptOnly: ["pet", "net", "missing"] }, access);
	assert.deepEqual(result.effectiveToolNames, ["read"]);
	assert.deepEqual(result.diagnostics.map((d) => [d.level, d.code, d.path]), [
		["warning", "tools.script-only-withheld", "tools.scriptOnly.pet"],
		["info", "tools.access-filtered", "tools.net"],
	]);
});
