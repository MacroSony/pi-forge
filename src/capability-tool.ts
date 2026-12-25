import { Type, type Static } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CapabilityRuntime } from "./runtime/capability-runtime.ts";

export const FORGE_CAPABILITY_TOOL_NAME = "forge_capability";

export const ForgeCapabilityParameters = Type.Object(
	{
		action: Type.Union(
			[
				Type.Literal("list"),
				Type.Literal("status"),
				Type.Literal("enable"),
				Type.Literal("disable"),
			],
			{ description: "Capability action: list, status, enable, or disable." },
		),
		id: Type.Optional(
			Type.String({ maxLength: 128, description: "Preset-bound capability binding ID to enable or disable." }),
		),
	},
	{ additionalProperties: false },
);

export type ForgeCapabilityParams = Static<typeof ForgeCapabilityParameters>;

const ToolPatch = Type.Object({
	add: Type.Array(Type.String()),
	remove: Type.Array(Type.String()),
});

/** What codemode scripts receive. Failures still throw, so a script sees a rejected call. */
export const ForgeCapabilityOutput = Type.Union([
	Type.Object({
		action: Type.Literal("list"),
		capabilities: Type.Array(Type.Object({
			id: Type.String({ description: "Binding ID to pass to enable." }),
			name: Type.Optional(Type.String()),
			description: Type.Optional(Type.String()),
			tools: ToolPatch,
		}), { description: "Capabilities you may enable." }),
	}),
	Type.Object({
		action: Type.Literal("status"),
		activeCount: Type.Integer(),
		active: Type.Array(Type.Object({
			activationId: Type.String({ description: "Exact ID to pass to disable." }),
			actor: Type.Union([Type.Literal("user"), Type.Literal("agent")], { description: "Owner. You cannot disable user-owned activations." }),
			source: Type.String({ description: "Qualified capability ID, or manual." }),
			bindingId: Type.Optional(Type.String()),
			tools: ToolPatch,
		})),
		selectedTools: Type.Array(Type.String(), { description: "Currently selected tool names." }),
	}),
	Type.Object({
		action: Type.Literal("enable"),
		activationId: Type.String({ description: "Directly exposed tools it adds become callable in the next codemode call, not later in the same script." }),
		idempotent: Type.Boolean({ description: "True when it was already active; ownership is unchanged." }),
	}),
	Type.Object({
		action: Type.Literal("disable"),
		activationId: Type.String(),
	}),
], { description: "Result by action." });

export type ForgeCapabilityOutput = Static<typeof ForgeCapabilityOutput>;

type Patch = Static<typeof ToolPatch>;
/** `details` as returned by CapabilityRuntime.executeAgentTool; optional fields may be present but undefined. */
type CapabilityDetails =
	| { action: "list"; capabilities: Array<{ id: string; name?: string; tools: Patch }> }
	| { action: "status"; activeCount: number; active: Array<{ activationId: string; actor: "user" | "agent"; source: string; bindingId?: string; tools: Patch }> }
	| { action: "enable"; activationId: string; idempotent: boolean }
	| { action: "disable"; activationId: string };

const copyPatch = (tools: Patch): Patch => ({ add: [...tools.add], remove: [...tools.remove] });

/** Plain JSON copy of the details: no undefined fields and no references into runtime state. */
function toStructuredContent(details: CapabilityDetails, describe: () => Map<string, string>, selectedTools: () => string[]): ForgeCapabilityOutput {
	switch (details.action) {
		case "list": {
			const descriptions = describe();
			return {
				action: "list",
				capabilities: details.capabilities.map(({ id, name, tools }) => {
					const description = descriptions.get(id);
					return { id, ...(name ? { name } : {}), ...(description ? { description } : {}), tools: copyPatch(tools) };
				}),
			};
		}
		case "status":
			return {
				action: "status",
				activeCount: details.activeCount,
				active: details.active.map(({ activationId, actor, source, bindingId, tools }) => ({
					activationId, actor, source, ...(bindingId === undefined ? {} : { bindingId }), tools: copyPatch(tools),
				})),
				selectedTools: [...selectedTools()],
			};
		case "enable":
			return { action: "enable", activationId: details.activationId, idempotent: details.idempotent };
		case "disable":
			return { action: "disable", activationId: details.activationId };
	}
}

export function registerCapabilityTool(pi: ExtensionAPI, runtime: CapabilityRuntime): void {
	pi.registerTool({
		name: FORGE_CAPABILITY_TOOL_NAME,
		label: "Capability",
		description:
			"Use only capabilities authorized by the active Preset: list, status, enable by binding ID, or disable your own Agent-owned activation. Requires a trusted project and current authorization on every call. Cannot add arbitrary rules, reset, or stop human-owned capabilities.",
		parameters: ForgeCapabilityParameters,
		// Hosts before Pi 0.99 ignore outputSchema and structuredContent and keep using the text.
		outputSchema: ForgeCapabilityOutput,
		execute: async (toolCallId, params, signal, onUpdate, ctx) => {
			if (!ctx) throw new Error("forge_capability requires an active extension context.");
			const result = await runtime.executeAgentTool(ctx, params);
			return {
				...result,
				structuredContent: toStructuredContent(result.details as CapabilityDetails, () => {
					const bindings = runtime.readBindings(ctx);
					return new Map(bindings.ok
						? bindings.bindings.flatMap(({ id, capability }) => capability.description ? [[id, capability.description] as const] : [])
						: []);
				}, () => pi.getActiveTools()),
			};
		},
	});
}
