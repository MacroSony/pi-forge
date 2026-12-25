import type { PromptResourcePolicy, PromptToolPolicy } from "./types.ts";
export declare function hasToolSelectionPolicy(policy: PromptToolPolicy | undefined): boolean;
/** Exact match only: naming a namespace parent does not cover its children. */
export declare function isScriptOnlyTool(name: string, policy: PromptToolPolicy | undefined): boolean;
/** Exposures Pi keeps callable from scripts while the tool is not declared to the model. */
export declare function isScriptCallableExposure(exposure: unknown): boolean;
export declare function hasResourcePolicy(policy: PromptResourcePolicy | undefined): boolean;
export declare function applyResourcePolicy(names: string[], policy: PromptResourcePolicy | undefined): string[];
export declare function matchesAnyPattern(name: string, patterns: string[]): boolean;
export declare function resourcePatternMatches(name: string, pattern: string): boolean;
//# sourceMappingURL=policy.d.ts.map