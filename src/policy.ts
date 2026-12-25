import type { PromptResourcePolicy, PromptToolPolicy } from "./types.ts";

export function hasToolSelectionPolicy(policy: PromptToolPolicy | undefined): boolean {
	return hasResourcePolicy(policy) || Array.isArray(policy?.initial) || hasScriptOnlyPolicy(policy);
}

function hasScriptOnlyPolicy(policy: PromptToolPolicy | undefined): boolean {
	return Array.isArray(policy?.scriptOnly) && policy.scriptOnly.length > 0;
}

/** Exact match only: naming a namespace parent does not cover its children. */
export function isScriptOnlyTool(name: string, policy: PromptToolPolicy | undefined): boolean {
	return hasScriptOnlyPolicy(policy) && policy!.scriptOnly!.includes(name);
}

/** Exposures Pi keeps callable from scripts while the tool is not declared to the model. */
export function isScriptCallableExposure(exposure: unknown): boolean {
	return exposure === "codemode" || exposure === "deferred";
}

export function hasResourcePolicy(policy: PromptResourcePolicy | undefined): boolean {
	return !!policy && (hasEffectiveAllowPolicy(policy.allow) || hasPatterns(policy.deny));
}

export function applyResourcePolicy(names: string[], policy: PromptResourcePolicy | undefined): string[] {
	if (!hasResourcePolicy(policy)) return names;
	if (hasEffectiveAllowPolicy(policy?.allow)) {
		return names.filter((name) => matchesAnyPattern(name, policy.allow!));
	}
	if (hasPatterns(policy?.deny)) {
		return names.filter((name) => !matchesAnyPattern(name, policy.deny!));
	}
	return names;
}

export function matchesAnyPattern(name: string, patterns: string[]): boolean {
	return patterns.some((pattern) => resourcePatternMatches(name, pattern));
}

export function resourcePatternMatches(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (!pattern.includes("*")) return name === pattern;
	const escaped = pattern
		.split("*")
		.map(escapeRegExp)
		.join(".*");
	return new RegExp(`^${escaped}$`).test(name);
}

function hasPatterns(value: string[] | undefined): value is string[] {
	return Array.isArray(value) && value.length > 0;
}

function hasEffectiveAllowPolicy(value: string[] | undefined): value is string[] {
	return hasPatterns(value) && value.some((pattern) => pattern !== "*");
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
