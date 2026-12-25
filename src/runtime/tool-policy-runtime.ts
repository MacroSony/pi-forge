import { formatStatusText } from "../status-text.ts";
import { basename } from "node:path";
import type { BuildSystemPromptOptions, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isValidToolName, type CapabilityToolPatch } from "../codecs/capability.ts";
import { applyResourcePolicy, hasResourcePolicy, hasToolSelectionPolicy, isScriptCallableExposure, isScriptOnlyTool, matchesAnyPattern } from "../policy.ts";
import type { LoadedPromptStack } from "../types.ts";
import type { PromptStack } from "../types.ts";
import type { WebEditorPolicyResource, WebEditorPolicyResources } from "../web-editor/index.ts";

export interface ToolPolicySnapshot {
	baseline: string[];
	lastApplied: string[];
}

export interface ToolPolicyRuntime {
	sync(ctx?: ExtensionContext): void;
	restore(ctx?: ExtensionContext): void;
	/** `parentToolCallId` is set by Pi when another tool, such as a codemode script, made the call. */
	blockReason(toolName: string, parentToolCallId?: string): string | undefined;
	previewToolNames(stack: PromptStack | undefined): string[];
	previewOptions(base: BuildSystemPromptOptions, stack: PromptStack): BuildSystemPromptOptions;
	policyResources(options: BuildSystemPromptOptions): WebEditorPolicyResources;
	snapshot(): ToolPolicySnapshot;
	setCapabilities(patches: readonly CapabilityToolPatch[], restored?: ToolPolicySnapshot): void;
	validateCapabilities(
		patches: readonly CapabilityToolPatch[],
		options?: { prospectiveStack: LoadedPromptStack | undefined },
	): string | undefined;
}

export function createToolPolicyRuntime(pi: ExtensionAPI, getActiveStack: () => LoadedPromptStack | undefined): ToolPolicyRuntime {
	let baseline: string[] | undefined;
	let lastApplied: string[] | undefined;
	// Policy of the last sync: the one under which later external activations happened.
	let appliedPolicy: PromptStack["tools"] | undefined;
	let capabilityPatches: CapabilityToolPatch[] = [];

	function filterKnownTools(names: string[]): string[] {
		const known = new Set(pi.getAllTools().map((tool) => tool.name));
		if (known.size === 0) return names;
		return names.filter((name) => known.has(name));
	}

	function policySourceTools(policy: PromptStack["tools"], activeBaseline: string[]): string[] {
		const hasSelectiveAllow = Array.isArray(policy?.allow)
			&& policy.allow.length > 0
			&& !policy.allow.includes("*");
		return hasSelectiveAllow
			? pi.getAllTools().map((tool) => tool.name).filter((name): name is string => typeof name === "string" && !!name)
			: filterKnownTools(activeBaseline);
	}

	function computeEffectiveTools(policy: PromptStack["tools"] | undefined, sourceBaseline: string[]): string[] {
		const policyActive = hasResourcePolicy(policy);
		const sourceTools = filterKnownTools(sourceBaseline);
		const registered = new Set(pi.getAllTools().map((tool) => tool.name));
		const baseList = Array.isArray(policy?.initial)
			? policy.initial.filter((name) => registered.has(name))
			: policyActive
				? applyResourcePolicy(policySourceTools(policy, sourceTools), policy)
				: sourceTools;

		const effective = [...baseList];
		for (const patch of capabilityPatches) {
			for (const name of patch.add) {
				if (registered.has(name) && !effective.includes(name)) {
					effective.push(name);
				}
			}
		}

		const allRemoved = new Set<string>();
		for (const patch of capabilityPatches) {
			for (const name of patch.remove) {
				allRemoved.add(name);
			}
		}

		let result = effective.filter((name) => !allRemoved.has(name));
		if (policyActive) {
			result = applyResourcePolicy(result, policy);
		}
		result = result.filter((name) => !allRemoved.has(name));
		return result;
	}

	/** What Forge declares to the model: the effective set without script-only tools. */
	function declaredTools(effective: readonly string[], policy: PromptStack["tools"] | undefined): string[] {
		return effective.filter((name) => !isScriptOnlyTool(name, policy));
	}

	/**
	 * Absorb external activations into the restorable baseline. Every sync removes
	 * script-only declarations, so tool_search can load the same tool again and
	 * again; those activations must not turn into a baseline that authorizes it.
	 */
	function reconcileBaseline(saved: string[], applied: string[], current: string[]): string[] {
		const policy = appliedPolicy ?? getActiveStack()?.stack.tools;
		const tools = pi.getAllTools();
		const considered = current.filter((name) => applied.includes(name)
			|| !isScriptOnlyTool(name, policy)
			|| !isScriptCallableExposure(toolExposure(tools, name)));
		return reconcileToolPolicyBaseline(saved, applied, considered);
	}

	// Authorization depends only on Forge's effective set, never retained host tools.
	function toolAuthorization(
		toolName: string,
		effective: readonly string[],
		policy: PromptStack["tools"] | undefined,
		tools = pi.getAllTools(),
	): "authorized" | "not-enabled" | "stack-deny" | "capability-remove" {
		if (hasResourcePolicy(policy) && matchesAnyPattern(toolName, policy?.deny ?? [])) return "stack-deny";
		if (capabilityPatches.some((patch) => patch.remove.includes(toolName))) return "capability-remove";
		if (effective.includes(toolName)) return "authorized";
		const targetSource = registrationSource(tools.find((tool) => tool.name === toolName)?.sourceInfo);
		if (targetSource && effective.some((parent) => toolName.startsWith(`${parent}__`)
			&& registrationSource(tools.find((tool) => tool.name === parent)?.sourceInfo) === targetSource)) {
			return "authorized";
		}
		return "not-enabled";
	}

	function sync(ctx?: ExtensionContext): void {
		const policy = getActiveStack()?.stack.tools;
		const selectionActive = hasToolSelectionPolicy(policy);
		const capabilitiesActive = capabilityPatches.length > 0;

		if (!selectionActive && !capabilitiesActive) {
			restore(ctx);
			return;
		}

		const currentTools = filterKnownTools(pi.getActiveTools());
		if (baseline && lastApplied) baseline = reconcileBaseline(baseline, lastApplied, currentTools);
		const sourceTools = baseline ?? currentTools;
		baseline ??= [...sourceTools];
		const effective = computeEffectiveTools(policy, sourceTools);
		const nextTools = declaredTools(effective, policy);
		const tools = pi.getAllTools();
		for (const name of currentTools) {
			if (nextTools.includes(name) || isScriptOnlyTool(name, policy)) continue;
			const authorization = toolAuthorization(name, effective, policy, tools);
			if (authorization === "stack-deny" || authorization === "capability-remove") continue;
			// Older hosts omit exposure: treat them as direct, preserving selection behavior.
			const exposure = toolExposure(tools, name) ?? "direct";
			if (authorization === "authorized" || isScriptCallableExposure(exposure)) nextTools.push(name);
		}
		if (!sameStringSet(currentTools, nextTools)) pi.setActiveTools(nextTools);
		lastApplied = [...nextTools];
		appliedPolicy = policy;
		if (ctx) {
			const label = nextTools.length > 0 ? `tools:${nextTools.length}` : "tools:none";
			ctx.ui.setStatus("pi-forge-tools", formatStatusText(ctx, nextTools.length > 0 ? "accent" : "warning", label));
		}
	}

	function restore(ctx?: ExtensionContext): void {
		if (baseline) {
			const currentTools = filterKnownTools(pi.getActiveTools());
			if (lastApplied) baseline = reconcileBaseline(baseline, lastApplied, currentTools);
			const restoredTools = filterKnownTools(baseline);
			if (!sameStringSet(currentTools, restoredTools)) pi.setActiveTools(restoredTools);
			baseline = undefined;
		}
		lastApplied = undefined;
		appliedPolicy = undefined;
		capabilityPatches = [];
		if (ctx) ctx.ui.setStatus("pi-forge-tools", undefined);
	}

	function snapshot(): ToolPolicySnapshot {
		return {
			baseline: baseline ? [...baseline] : [...pi.getActiveTools()],
			lastApplied: lastApplied ? [...lastApplied] : [...pi.getActiveTools()],
		};
	}

	function validateCapabilities(
		patches: readonly CapabilityToolPatch[],
		options?: { prospectiveStack: LoadedPromptStack | undefined },
	): string | undefined {
		if (!Array.isArray(patches)) {
			return "Capability capability patches must be an array.";
		}
		const registered = new Set(pi.getAllTools().map((tool) => tool.name));
		const activeStack = options ? options.prospectiveStack : getActiveStack();
		const policy = activeStack?.stack.tools;
		const policyActive = hasResourcePolicy(policy);

		for (const patch of patches) {
			if (!patch || typeof patch !== "object") {
				return "Capability capability patch must be an object.";
			}
			if (!Array.isArray(patch.add) || !Array.isArray(patch.remove)) {
				return "Capability capability patch must have add and remove arrays.";
			}
			for (const name of patch.remove) {
				if (typeof name !== "string" || !isValidToolName(name)) {
					return `Invalid tool name "${name}" in capability remove list.`;
				}
			}
			for (const name of patch.add) {
				if (typeof name !== "string" || !isValidToolName(name)) {
					return `Invalid tool name "${name}" in capability add list.`;
				}
				if (!registered.has(name)) {
					return `Tool "${name}" is not registered.`;
				}
				if (policyActive && activeStack && !applyResourcePolicy([name], policy).includes(name)) {
					return `Tool "${name}" is blocked by prompt stack "${activeStack.stack.id}".`;
				}
			}
		}
		return undefined;
	}

	function setCapabilities(patches: readonly CapabilityToolPatch[], restored?: ToolPolicySnapshot): void {
		const validationError = validateCapabilities(patches);
		if (validationError) throw new Error(validationError);
		if (restored !== undefined) {
			if (!restored || typeof restored !== "object" || !Array.isArray(restored.baseline) || !Array.isArray(restored.lastApplied)) {
				throw new Error("Invalid tool policy snapshot: baseline and lastApplied must be arrays.");
			}
			for (const name of [...restored.baseline, ...restored.lastApplied]) {
				if (typeof name !== "string" || !name || name.length > 1024 || /[\x00-\x1f\x7f]/.test(name)) {
					throw new Error("Invalid tool name in tool policy snapshot.");
				}
			}
			baseline = [...restored.baseline];
			lastApplied = [...restored.lastApplied];
			appliedPolicy = undefined;
		}
		capabilityPatches = patches.map((patch) => ({ add: [...patch.add], remove: [...patch.remove] }));
		if (restored) {
			const current = filterKnownTools(pi.getActiveTools());
			const policy = getActiveStack()?.stack.tools;
			const expected = declaredTools(computeEffectiveTools(policy, restored.baseline), policy);
			// A crash can land before or after the executable-selection update. Neither
			// known side of this transition is an external tool change. Reconcile only
			// distinguishable third-party differences against the saved applied set.
			if (sameStringSet(current, restored.lastApplied) || sameStringSet(current, expected)) lastApplied = [...current];
		}
	}

	function blockReason(toolName: string, parentToolCallId?: string): string | undefined {
		const active = getActiveStack();
		const policy = active?.stack.tools;
		// Recompute from Forge state, never from the host's active list or
		// lastApplied. An absent baseline is fail-closed; an empty one stays empty.
		const effective = computeEffectiveTools(policy, baseline ?? []);
		const tools = pi.getAllTools();
		const authorization = toolAuthorization(toolName, effective, policy, tools);
		if (authorization === "stack-deny" && active) {
			return `Tool "${toolName}" is blocked by prompt stack "${active.stack.id}".`;
		}
		if (authorization === "capability-remove") {
			return `Tool "${toolName}" is blocked by active capability.`;
		}
		const scriptOnly = active !== undefined && isScriptOnlyTool(toolName, policy);
		if (scriptOnly && authorization === "authorized") {
			if (!parentToolCallId) {
				return `Tool "${toolName}" is script-only in prompt stack "${active.stack.id}". Call it from a codemode script instead of directly.`;
			}
			if (isScriptCallableExposure(toolExposure(tools, toolName))) return undefined;
			return `Tool "${toolName}" is script-only in prompt stack "${active.stack.id}", but its registered exposure does not support script-only use (requires codemode or deferred).`;
		}
		// Script-only names always need explicit authorization, even where a preset
		// without allow/deny would leave other tools ungated.
		if (!active || (!scriptOnly && !hasResourcePolicy(policy)) || authorization === "authorized") return undefined;
		const targetSource = registrationSource(tools.find((tool) => tool.name === toolName)?.sourceInfo);
		// A namespace child whose same-source parent is permitted (but not
		// enabled) is reachable by enabling that parent: say so instead of
		// reporting a hard policy block.
		const permittedParent = targetSource !== undefined && tools.some((tool) => typeof tool.name === "string"
			&& toolName.startsWith(`${tool.name}__`)
			&& applyResourcePolicy([tool.name], policy).includes(tool.name)
			&& registrationSource(tool.sourceInfo) === targetSource);
		if (!permittedParent && !applyResourcePolicy([toolName], policy).includes(toolName)) {
			return `Tool "${toolName}" is blocked by prompt stack "${active.stack.id}".`;
		}
		return `Tool "${toolName}" is not currently enabled by prompt stack "${active.stack.id}". If provided by a capability, enable it with forge_capability.`;
	}

	function previewToolNames(stack: PromptStack | undefined): string[] {
		const sourceTools = filterKnownTools(baseline ?? pi.getActiveTools());
		return declaredTools(computeEffectiveTools(stack?.tools, sourceTools), stack?.tools);
	}

	function previewOptions(base: BuildSystemPromptOptions, stack: PromptStack): BuildSystemPromptOptions {
		// Captured prompt options may predate activation OR restoration. The live
		// baseline/current selection is authoritative, including an empty selection.
		const sessionTools = filterKnownTools(baseline ?? pi.getActiveTools());
		const selectedTools = declaredTools(computeEffectiveTools(stack.tools, sessionTools), stack.tools);
		const selectedToolSet = new Set(selectedTools);
		const toolSnippets = filterToolSnippets(base.toolSnippets ?? {}, selectedToolSet);
		const toolInfos = pi.getAllTools();
		for (const tool of toolInfos) {
			const name = stringValue(tool.name);
			if (!name || !selectedToolSet.has(name) || toolSnippets[name]) continue;
			// ToolInfo does not carry promptSnippet; fall back to the tool
			// description so the preview never shows placeholder text.
			const snippet = stringValue((tool as { promptSnippet?: unknown }).promptSnippet)
				?? stringValue((tool as { description?: unknown }).description);
			if (snippet) toolSnippets[name] = snippet;
		}

		// `hiddenTools` first appears in Pi 1.0.4 SDK types; older hosts never set it.
		const hiddenTools = new Set((base as { hiddenTools?: readonly string[] }).hiddenTools ?? []);
		const mappedGuidelines = toolInfos
			.filter((tool) => {
				const name = stringValue(tool.name);
				return !!name && selectedToolSet.has(name) && !hiddenTools.has(name);
			})
			.flatMap((tool) => stringArrayValue(tool.promptGuidelines));
		const promptGuidelines = baseline || capabilityPatches.length > 0 || !sameStringSet(base.selectedTools ?? sessionTools, selectedTools)
			? mappedGuidelines
			: (base.promptGuidelines?.length ? [...base.promptGuidelines] : mappedGuidelines);

		return { ...base, selectedTools, toolSnippets, promptGuidelines };
	}

	function policyResources(options: BuildSystemPromptOptions): WebEditorPolicyResources {
		const current = filterKnownTools(pi.getActiveTools());
		const activeTools = new Set(current);
		const sourceBaseline = baseline && lastApplied
			? reconcileBaseline(baseline, lastApplied, current)
			: baseline ?? current;
		const baselineTools = new Set(sourceBaseline);
		const snippets = options.toolSnippets ?? {};
		const catalog = pi.getAllTools();
		const sources = new Map(catalog.map(tool => [tool.name, registrationSource(tool.sourceInfo)]));
		const tools = catalog
			.map(tool => {
				const resource = normalizeToolResource(tool, activeTools, snippets, baselineTools);
				const source = sources.get(tool.name);
				if (source) {
					for (let i = tool.name.indexOf("__"); i >= 0; i = tool.name.indexOf("__", i + 1)) {
						const parent = tool.name.slice(0, i);
						if (sources.get(parent) === source) (resource.namespaceParents ??= []).push(parent);
					}
				}
				return resource;
			})
			.filter(hasPolicyResourceName)
			.sort(comparePolicyResource);
		const skills = (options.skills ?? [])
			.map(normalizeSkillResource)
			.filter(hasPolicyResourceName)
			.sort(comparePolicyResource);
		return { tools, skills };
	}

	return {
		sync,
		restore,
		blockReason,
		previewToolNames,
		previewOptions,
		policyResources,
		snapshot,
		setCapabilities,
		validateCapabilities,
	};
}

export function reconcileToolPolicyBaseline(baseline: string[], lastApplied: string[], current: string[]): string[] {
	const baselineSet = new Set(baseline);
	const lastAppliedSet = new Set(lastApplied);
	const currentSet = new Set(current);

	for (const name of current) {
		if (!lastAppliedSet.has(name)) baselineSet.add(name);
	}
	for (const name of lastApplied) {
		if (!currentSet.has(name)) baselineSet.delete(name);
	}

	return [
		...baseline.filter((name) => baselineSet.has(name)),
		...current.filter((name) => baselineSet.has(name) && !baseline.includes(name)),
	];
}

/** Undefined on hosts without exposure support and for unregistered tools. */
function toolExposure(tools: readonly { name: string }[], name: string): unknown {
	return (tools.find((tool) => tool.name === name) as { exposure?: unknown } | undefined)?.exposure;
}

function filterToolSnippets(snippets: Record<string, string | undefined>, selectedTools: Set<string>): Record<string, string> {
	const filtered: Record<string, string> = {};
	for (const [name, snippet] of Object.entries(snippets)) {
		if (selectedTools.has(name) && snippet) filtered[name] = snippet;
	}
	return filtered;
}

function normalizeToolResource(
	tool: { name?: unknown; description?: unknown; promptSnippet?: unknown; sourceInfo?: unknown; exposure?: unknown },
	activeTools: Set<string>,
	snippets: Record<string, string | undefined>,
	baselineTools: Set<string>,
): WebEditorPolicyResource {
	const name = String(tool.name ?? "");
	return {
		name,
		description: stringValue(tool.description) ?? stringValue(tool.promptSnippet) ?? snippets[name],
		source: sourceLabel(tool.sourceInfo),
		group: sourceGroup(tool.sourceInfo),
		...(typeof tool.exposure === "string" ? { exposure: tool.exposure } : {}),
		active: activeTools.has(name),
		baselineActive: baselineTools.has(name),
	};
}

function normalizeSkillResource(skill: { name?: unknown; description?: unknown; filePath?: unknown; disableModelInvocation?: unknown }): WebEditorPolicyResource {
	return {
		name: String(skill.name ?? ""),
		description: stringValue(skill.description),
		source: stringValue(skill.filePath),
		hidden: skill.disableModelInvocation === true,
	};
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function stringArrayValue(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item.trim()) : [];
}

function sourceLabel(value: unknown): string | undefined {
	if (!value || typeof value !== "object") return undefined;
	const source = stringValue((value as { source?: unknown }).source);
	const path = stringValue((value as { path?: unknown }).path);
	if (source && path) return `${source}: ${path}`;
	return source ?? path;
}

function sourceGroup(value: unknown): { id: string; label: string } | undefined {
	if (!value || typeof value !== "object") return undefined;
	const info = value as { source?: unknown; path?: unknown; scope?: unknown; origin?: unknown; baseDir?: unknown };
	const source = stringValue(info.source);
	const path = stringValue(info.path);
	const scope = stringValue(info.scope);
	const origin = stringValue(info.origin);
	const baseDir = stringValue(info.baseDir);

	if (source === "builtin" || path?.startsWith("<builtin:")) {
		return { id: "builtin", label: "Pi" };
	}
	if (origin === "package") {
		if (scope && source && baseDir) return { id: JSON.stringify(["package", scope, source, baseDir]), label: source };
		if (path) return { id: JSON.stringify(["package-path", scope, source, path]), label: source ?? path };
		return undefined;
	}
	if (origin === "top-level" && path) {
		return { id: JSON.stringify(["top-level", scope, source, path]), label: `${basename(path)}${scope ? ` (${scope})` : ""}` };
	}
	return undefined;
}

function comparePolicyResource(a: WebEditorPolicyResource, b: WebEditorPolicyResource): number {
	return a.name.localeCompare(b.name);
}

function hasPolicyResourceName(resource: WebEditorPolicyResource): boolean {
	return !!resource.name.trim();
}

function sameStringSet(left: string[], right: string[]): boolean {
	if (left.length !== right.length) return false;
	const rightSet = new Set(right);
	return left.every((value) => rightSet.has(value));
}

// Compare registration identity, not UI/package groups: two entrypoints in
// one package (or two extensions both labelled "auto") are not one registrar.
function registrationSource(value: unknown): string | undefined {
	if (!value || typeof value !== "object") return undefined;
	const info = value as { path?: unknown; source?: unknown; scope?: unknown; origin?: unknown; baseDir?: unknown };
	const fields = [info.path, info.source, info.scope, info.origin];
	if (!fields.every((field) => typeof field === "string" && field.trim())) return undefined;
	return JSON.stringify([...fields, stringValue(info.baseDir) ?? null]);
}
