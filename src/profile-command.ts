import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	agentProfilePath,
	agentProfilesDir,
	isResolvedAgentProfileUsable,
	isValidAgentProfileId,
	renderAgentProfileDiagnostics,
	type LoadedAgentProfile,
	type ResolvedAgentProfile,
} from "./agent-profile.ts";
import { resolveResourceSelector } from "./catalog.ts";
import { formatResourceKey, parseResourceSelector } from "./resource-identity.ts";
import { globalAgentProfilePath } from "./storage.ts";
import {
	applyResolvedAgentProfile,
	captureAgentProfile,
	createAgentProfilePreview,
	forgetAgentProfileProvenance,
	getAgentProfileRuntimeStatus,
	writeAgentProfile,
	type AgentProfileCurrentRuntime,
	type AgentProfileDriftField,
	type AgentProfilePreview,
} from "./profile-service.ts";
import { showText } from "./preview.ts";
import type { CompileCycleState } from "./compile-cycle.ts";
import type { ContextDiffProviderUsage } from "./context-diff-history.ts";
import { promptCacheWarningForStackSwitch } from "./prompt-cache-warning.ts";
import type { ForgeWorkspace } from "./workspace.ts";
import type { PromptStack } from "./types.ts";

export interface ProfileCommandDeps {
	commandActivationError?(ctx: ExtensionCommandContext): string | undefined;
	activationError?(ctx?: ExtensionContext): string | undefined;
	reloadProfiles(ctx: ExtensionContext): void | Promise<void>;
	resolveProfile(target: LoadedAgentProfile, ctx: ExtensionContext): ResolvedAgentProfile;
	setActive(id: string | undefined, ctx?: ExtensionContext): boolean;
	previewToolNames(stack: PromptStack | undefined): string[];
	latestContextDiffUsage(): ContextDiffProviderUsage | undefined;
}

export function registerProfileCommand(pi: ExtensionAPI, state: ForgeWorkspace, compileCycle: CompileCycleState, deps: ProfileCommandDeps): void {
	pi.registerCommand("profile", {
		description: "Manage pi-forge agent profiles: list, use, save, status, preview, validate, reload, forget, help",
		getArgumentCompletions: (prefix) => profileArgumentCompletions(state, prefix),
		handler: async (args, ctx) => {
			await handleProfileCommand(pi, state, compileCycle, deps, args, ctx);
		},
	});
}

function profileArgumentCompletions(state: ForgeWorkspace, prefix: string) {
	const parts = prefix.trimStart().split(/\s+/);
	if (parts.length <= 1 && !prefix.endsWith(" ")) {
		const commands = ["list", "use", "save", "status", "preview", "validate", "reload", "forget", "help"];
		return commands.filter((command) => command.startsWith(parts[0] ?? "")).map((command) => ({ value: command, label: command }));
	}

	const command = parts[0];
	if (["use", "preview", "validate"].includes(command)) {
		if (parts.length > 2) return [];
		const fragment = parts[1] ?? "";
		return profileSelectorCandidates(state, fragment)
			.filter((id) => id.startsWith(fragment))
			.map((id) => ({ value: `${command} ${id}`, label: id }));
	}
	if (command === "save") {
		if (parts.length === 2) {
			const fragment = parts[1] ?? "";
			return profileSelectorCandidates(state, fragment)
				.filter((id) => id.startsWith(fragment))
				.map((id) => ({ value: `save ${id}`, label: id }));
		}
		if (parts.length === 3) {
			const fragment = parts.at(-1) ?? "";
			return "--overwrite".startsWith(fragment) && fragment !== "--overwrite"
				? [{ value: `${parts.slice(0, -1).join(" ")} --overwrite`, label: "--overwrite" }]
				: [];
		}
	}
	return [];
}

async function handleProfileCommand(
	pi: ExtensionAPI,
	state: ForgeWorkspace,
	compileCycle: CompileCycleState,
	deps: ProfileCommandDeps,
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const trimmed = args.trim();
	const [command = "list", ...rest] = trimmed ? trimmed.split(/\s+/) : ["list"];

	switch (command) {
		case "help":
			if (rest.length) {
				ctx.ui.notify("Usage: /profile help", "warning");
				return;
			}
			await showText(ctx, "pi-forge profile help", profileHelp());
			return;

		case "list":
			if (rest.length) {
				ctx.ui.notify("Usage: /profile list", "warning");
				return;
			}
			await showText(ctx, "pi-forge agent profiles", renderProfileList(state, deps, ctx));
			return;

		case "use":
			if (rest.length !== 1) {
				ctx.ui.notify("Usage: /profile use <id|project:id|global:id>", "warning");
				return;
			}
			await useProfile(pi, state, compileCycle, deps, rest[0], ctx);
			return;

		case "save":
			await saveProfile(pi, state, deps, rest, ctx);
			return;

		case "status":
			if (rest.length) {
				ctx.ui.notify("Usage: /profile status", "warning");
				return;
			}
			await showText(ctx, "pi-forge profile status", renderProfileStatus(pi, state, ctx));
			return;

		case "preview":
			if (rest.length !== 1) {
				ctx.ui.notify("Usage: /profile preview <id|project:id|global:id>", "warning");
				return;
			}
			await previewProfile(pi, state, deps, rest[0], ctx);
			return;

		case "validate":
			if (rest.length > 1) {
				ctx.ui.notify("Usage: /profile validate [id|project:id|global:id]", "warning");
				return;
			}
			await validateProfiles(state, deps, rest[0], ctx);
			return;

		case "reload":
			if (rest.length) {
				ctx.ui.notify("Usage: /profile reload", "warning");
				return;
			}
			await deps.reloadProfiles(ctx);
			ctx.ui.notify(ctx.isProjectTrusted()
				? `pi-forge: reloaded ${state.snapshot().profiles.length} agent profile(s); no profile was applied.`
				: `pi-forge: reloaded ${state.snapshot().profiles.length} global agent profile(s); application and delegation remain disabled in this untrusted project.`,
				ctx.isProjectTrusted() ? "info" : "warning");
			return;

		case "forget":
			if (rest.length) {
				ctx.ui.notify("Usage: /profile forget", "warning");
				return;
			}
			forgetProfileProvenance(pi, state, ctx);
			return;

		default:
			ctx.ui.notify(`Unknown /profile subcommand: ${command}`, "warning");
	}
}

async function useProfile(
	pi: ExtensionAPI,
	state: ForgeWorkspace,
	compileCycle: CompileCycleState,
	deps: ProfileCommandDeps,
	id: string | undefined,
	ctx: ExtensionCommandContext,
): Promise<void> {
	if (!id) {
		ctx.ui.notify("Usage: /profile use <id>", "warning");
		return;
	}
	const hostError = deps.commandActivationError?.(ctx) ?? deps.activationError?.(ctx);
	if (hostError) {
		ctx.ui.notify(hostError, "error");
		return;
	}
	if (!ctx.isProjectTrusted()) {
		ctx.ui.notify("pi-forge: project is not trusted; refusing to apply an agent profile.", "warning");
		return;
	}
	if (!ctx.isIdle()) {
		ctx.ui.notify("pi-forge: wait for the current agent operation to finish before applying a profile.", "warning");
		return;
	}

	const target = findProfile(state, id);
	if (!target) {
		ctx.ui.notify(`Unknown agent profile: ${id}`, "error");
		return;
	}

	const resolved = deps.resolveProfile(target, ctx);
	if (!isResolvedAgentProfileUsable(resolved) || !resolved.model) {
		ctx.ui.notify(`pi-forge: profile ${id} failed preflight; runtime state was not changed.`, "error");
		await showText(ctx, `pi-forge profile validation: ${id}`, renderAgentProfileDiagnostics(resolved.diagnostics));
		return;
	}

	const cacheWarning = promptCacheWarningForStackSwitch(
		state.snapshot().active,
		resolved.promptStack,
		compileCycle,
		deps.latestContextDiffUsage(),
	);
	const result = await applyResolvedAgentProfile(pi, state, deps, resolved, ctx);
	if (!result.ok) {
		const rollbackSuffix = result.rollbackErrors.length > 0 ? ` Rollback problems: ${result.rollbackErrors.join("; ")}` : " Previous runtime state was restored.";
		const detail = result.detail;
		ctx.ui.notify(`pi-forge: failed to apply profile ${id}: ${detail}${detail.endsWith(".") ? "" : "."}${rollbackSuffix}`, "error");
		return;
	}

	const warningCount = result.warningCount;
	ctx.ui.notify(`pi-forge: applied profile ${id} once${warningCount ? ` with ${warningCount} warning(s)` : ""}; later manual changes will be preserved.`, warningCount ? "warning" : "info");
	if (cacheWarning) ctx.ui.notify(`pi-forge: ${cacheWarning}`, "warning");
}

async function saveProfile(
	pi: ExtensionAPI,
	state: ForgeWorkspace,
	deps: ProfileCommandDeps,
	rest: string[],
	ctx: ExtensionCommandContext,
): Promise<void> {
	const selectorText = rest[0];
	const flags = new Set(rest.slice(1));
	if (!selectorText || [...flags].some((flag) => flag !== "--overwrite")) {
		ctx.ui.notify("Usage: /profile save <id|global:id> [--overwrite]", "warning");
		return;
	}
	const parsedSelector = parseResourceSelector(selectorText);
	if (!parsedSelector.ok) {
		ctx.ui.notify(parsedSelector.error, "error");
		return;
	}
	const id = parsedSelector.selector.id;
	const targetScope = parsedSelector.selector.scope ?? "project";
	if (!isValidAgentProfileId(id)) {
		ctx.ui.notify("Profile id must start with a letter or number and contain only letters, numbers, dots, underscores, and hyphens.", "error");
		return;
	}
	if (!ctx.isProjectTrusted()) {
		ctx.ui.notify("pi-forge: project is not trusted; refusing to write an agent profile.", "warning");
		return;
	}
	if (!ctx.model) {
		ctx.ui.notify("pi-forge: cannot save a profile because no model is currently selected.", "error");
		return;
	}

	const existingMatches = state.snapshot().profiles.filter((loaded) => loaded.scope === targetScope && loaded.profile.id === id);
	if (existingMatches.length > 1) {
		ctx.ui.notify(`pi-forge: cannot save profile ${id} while duplicate ${targetScope} profile ids exist.`, "error");
		return;
	}
	const existing = existingMatches[0];
	const filePath = existing?.filePath ?? (targetScope === "project" ? agentProfilePath(ctx.cwd, id) : globalAgentProfilePath(id));
	let overwrite = flags.has("--overwrite");
	if (existsSync(filePath) && !overwrite) {
		if (!ctx.hasUI) {
			ctx.ui.notify(`pi-forge: profile ${id} already exists; re-run with --overwrite.`, "error");
			return;
		}
		overwrite = await ctx.ui.confirm("Overwrite agent profile?", `Replace ${filePath} with the current model, thinking level, and preset selection?`);
		if (!overwrite) {
			ctx.ui.notify("pi-forge: profile save cancelled; the existing file was left unchanged.", "info");
			return;
		}
	}

	const capture = captureAgentProfile(id, targetScope, {
		model: { provider: ctx.model.provider, id: ctx.model.id },
		thinkingLevel: pi.getThinkingLevel(),
		promptStack: state.snapshot().active?.key ?? null,
	}, existing);
	if (!capture.ok) {
		ctx.ui.notify(`pi-forge: current runtime could not be saved as profile ${id}.`, "error");
		await showText(ctx, `pi-forge profile validation: ${id}`, renderAgentProfileDiagnostics(capture.diagnostics));
		return;
	}

	const write = writeAgentProfile(ctx.cwd, capture.profile, { filePath, overwrite, scope: targetScope });
	if (!write.ok) {
		if (write.reason === "exists") {
			ctx.ui.notify(`pi-forge: profile ${id} already exists; re-run with --overwrite.`, "error");
		} else if (write.reason === "validation") {
			ctx.ui.notify(`pi-forge: current runtime could not be saved as profile ${id}.`, "error");
			await showText(ctx, `pi-forge profile validation: ${id}`, renderAgentProfileDiagnostics(write.diagnostics));
		} else {
			ctx.ui.notify(`pi-forge: failed to save profile ${id}: ${write.error ?? write.reason}`, "error");
		}
		return;
	}
	await deps.reloadProfiles(ctx);
	ctx.ui.notify(`pi-forge: saved current runtime as profile ${id}; the profile was not applied or marked active.`, "info");
}

async function previewProfile(
	pi: ExtensionAPI,
	state: ForgeWorkspace,
	deps: ProfileCommandDeps,
	id: string | undefined,
	ctx: ExtensionCommandContext,
): Promise<void> {
	if (!id) {
		ctx.ui.notify("Usage: /profile preview <id>", "warning");
		return;
	}
	const target = findProfile(state, id);
	if (!target) {
		ctx.ui.notify(`Unknown agent profile: ${id}`, "error");
		return;
	}
	const resolved = deps.resolveProfile(target, ctx);
	const targetEffectiveTools = resolved.promptStack || resolved.loaded.profile.promptStack === null
		? deps.previewToolNames(resolved.promptStack?.stack)
		: [];
	const preview = createAgentProfilePreview(resolved, currentRuntime(pi, state, ctx), targetEffectiveTools);
	await showText(ctx, `pi-forge profile preview: ${id}`, renderProfilePreview(preview));
}

async function validateProfiles(
	state: ForgeWorkspace,
	deps: ProfileCommandDeps,
	id: string | undefined,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const targets = id ? [findProfile(state, id)].filter((loaded): loaded is LoadedAgentProfile => !!loaded) : state.snapshot().profiles;
	if (targets.length === 0) {
		ctx.ui.notify(id ? `Unknown agent profile: ${id}` : "No agent profiles found.", "warning");
		return;
	}

	const text = targets.map((target) => {
		const resolved = deps.resolveProfile(target, ctx);
		return `## ${target.profile.id}\n\nSource: ${target.filePath}\n\n${renderAgentProfileDiagnostics(resolved.diagnostics)}`;
	}).join("\n\n");
	await showText(ctx, id ? `pi-forge profile validation: ${id}` : "pi-forge profile validation", text);
}

function forgetProfileProvenance(pi: ExtensionAPI, state: ForgeWorkspace, ctx: ExtensionCommandContext): void {
	if (!forgetAgentProfileProvenance(pi, state)) {
		ctx.ui.notify("pi-forge: there is no last-applied profile provenance to forget.", "info");
		return;
	}
	ctx.ui.notify("pi-forge: forgot last-applied profile provenance; model, thinking level, and preset were not changed.", "info");
}

function renderProfileList(state: ForgeWorkspace, deps: ProfileCommandDeps, ctx: ExtensionCommandContext): string {
	const lines = [
		`Agent profile directory: ${agentProfilesDir(ctx.cwd)}`,
		`Last applied: ${state.snapshot().lastAppliedProfile?.profileId ?? "(none)"}`,
		"",
	];
	if (state.snapshot().profiles.length === 0) {
		lines.push("No agent profiles found.", "Use /profile save <id> to capture the current runtime.");
		return lines.join("\n");
	}

	for (const loaded of state.snapshot().profiles) {
		const resolved = deps.resolveProfile(loaded, ctx);
		const errors = resolved.diagnostics.filter((diagnostic) => diagnostic.level === "error").length;
		const warnings = resolved.diagnostics.filter((diagnostic) => diagnostic.level === "warning").length;
		const markers = [
			loaded.profile.autoActivate === true ? "auto" : undefined,
			state.snapshot().lastAppliedProfile?.sourcePath === loaded.filePath ? "last applied" : "profile",
		].filter((marker): marker is string => !!marker);
		const suffix = errors || warnings ? ` (${errors} errors, ${warnings} warnings)` : "";
		lines.push(`${loaded.profile.id}${loaded.profile.name ? ` — ${loaded.profile.name}` : ""} [${markers.join(", ")}]${suffix}`);
		lines.push(`  ${loaded.filePath}`);
	}

	lines.push(
		"",
		"Commands:",
		"  /profile use <id>",
		"  /profile save <id> [--overwrite]",
		"  /profile status",
		"  /profile preview <id>",
		"  /profile validate [id]",
		"  /profile reload",
		"  /profile forget",
	);
	return lines.join("\n");
}

function renderProfilePreview(preview: AgentProfilePreview): string {
	return [
		`Profile: ${preview.profileId}${preview.name ? ` — ${preview.name}` : ""}`,
		`Source: ${preview.sourcePath}`,
		preview.description ? `Description: ${preview.description}` : undefined,
		`Auto-activate for fresh sessions: ${preview.autoActivate ? "yes" : "no"}`,
		"",
		`Model: ${modelReferenceLabel(preview.current.model)} → ${modelReferenceLabel(preview.target.model)}`,
		`Thinking level: ${preview.current.thinkingLevel} → ${preview.target.thinkingLevel}`,
		`Preset: ${preview.current.promptStack ?? "(none)"} → ${preview.target.promptStack ?? "(none)"}`,
		`Tool policy: ${formatToolPolicy(preview.target.toolPolicy)}`,
		`Effective tools after preset policy: ${preview.target.effectiveTools.length > 0 ? preview.target.effectiveTools.join(", ") : "(none)"}`,
		`Applicable: ${preview.applicable ? "yes" : "no"}`,
		"",
		"Diagnostics:",
		renderAgentProfileDiagnostics(preview.diagnostics),
	].filter((line): line is string => line !== undefined).join("\n");
}

function renderProfileStatus(pi: ExtensionAPI, state: ForgeWorkspace, ctx: ExtensionCommandContext): string {
	const status = getAgentProfileRuntimeStatus(state.snapshot().profiles, state.snapshot().lastAppliedProfile, currentRuntime(pi, state, ctx));
	const lines = [
		`Current model: ${modelReferenceLabel(status.current.model)}`,
		`Current thinking level: ${status.current.thinkingLevel}`,
		`Current preset: ${status.current.promptStack ?? "(none)"}`,
		`Current effective tools: ${status.current.effectiveTools.join(", ") || "(none)"}`,
		"",
	];

	if (!status.lastApplied) {
		lines.push("Last applied profile: (none)");
		return lines.join("\n");
	}

	const { provenance, drift } = status.lastApplied;
	const sourceState = status.lastApplied.sourceState === "changed" ? "changed since application" : status.lastApplied.sourceState;

	lines.push(
		`Last applied profile: ${provenance.profileId}`,
		`Applied at: ${provenance.appliedAt}`,
		`Source: ${provenance.sourcePath}`,
		`Profile source: ${sourceState}`,
		"",
		"Runtime drift:",
		`  model: ${formatDrift(drift.model, modelReferenceLabel)}`,
		`  thinking level: ${formatDrift(drift.thinkingLevel, String)}`,
		`  preset: ${formatDrift(drift.promptStack, (value) => value ?? "(none)")}`,
	);
	return lines.join("\n");
}

function profileSelectorCandidates(state: ForgeWorkspace, fragment = ""): string[] {
	const collidingIds = new Set<string>();
	const byId = new Map<string, number>();
	for (const loaded of state.snapshot().profiles) {
		const count = (byId.get(loaded.profile.id) ?? 0) + 1;
		byId.set(loaded.profile.id, count);
		if (count === 2) collidingIds.add(loaded.profile.id);
	}

	const candidates: string[] = [];
	const wantsScope = fragment.includes(":");
	for (const loaded of state.snapshot().profiles) {
		candidates.push(wantsScope || collidingIds.has(loaded.profile.id) ? formatResourceKey(loaded.key) : loaded.profile.id);
	}
	return [...new Set(candidates)].sort();
}

function profileHelp(): string {
	return [
		"Usage:",
		"  /profile list | use <id|project:id|global:id>",
		"  /profile save <id|global:id> [--overwrite]",
		"  /profile status | preview <id> | validate [id] | reload | forget | help",
		"",
		"validate without an ID checks all loaded profiles. save writes a definition but does not apply or mark it active.",
		"Completions use the current workspace snapshot; /profile reload refreshes definitions without applying a profile.",
	].join("\n");
}

function findProfile(state: ForgeWorkspace, selector: string): LoadedAgentProfile | undefined {
	const parsed = parseResourceSelector(selector);
	if (!parsed.ok) return undefined;
	return resolveResourceSelector(state.snapshot().profiles, parsed.selector);
}

function currentRuntime(pi: ExtensionAPI, state: ForgeWorkspace, ctx: ExtensionContext): AgentProfileCurrentRuntime {
	const active = state.snapshot().active;
	return {
		model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : null,
		thinkingLevel: pi.getThinkingLevel(),
		promptStack: active ? formatResourceKey(active.key) : null,
		effectiveTools: pi.getActiveTools(),
	};
}

function modelReferenceLabel(model: { provider: string; id: string } | null): string {
	return model ? `${model.provider}/${model.id}` : "(none)";
}

function formatDrift<T>(field: AgentProfileDriftField<T>, render: (value: T) => string): string {
	return field.changed ? `${render(field.expected)} → ${render(field.actual)}` : "unchanged";
}

function formatToolPolicy(policy: PromptStack["tools"]): string {
	const scriptOnly = policy?.scriptOnly?.length ? `; script-only ${policy.scriptOnly.join(", ")}` : "";
	if (policy?.allow?.length) return `allow ${policy.allow.join(", ")}${scriptOnly}`;
	if (policy?.deny?.length) return `deny ${policy.deny.join(", ")}${scriptOnly}`;
	return `unrestricted runtime baseline${scriptOnly}`;
}
