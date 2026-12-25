import { Type, type Static } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CapabilityRuntime } from "./runtime/capability-runtime.ts";
export declare const FORGE_CAPABILITY_TOOL_NAME = "forge_capability";
export declare const ForgeCapabilityParameters: Type.TObject<{
    action: Type.TUnion<[Type.TLiteral<"list">, Type.TLiteral<"status">, Type.TLiteral<"enable">, Type.TLiteral<"disable">]>;
    id: Type.TOptional<Type.TString>;
}>;
export type ForgeCapabilityParams = Static<typeof ForgeCapabilityParameters>;
/** What codemode scripts receive. Failures still throw, so a script sees a rejected call. */
export declare const ForgeCapabilityOutput: Type.TUnion<[Type.TObject<{
    action: Type.TLiteral<"list">;
    capabilities: Type.TArray<Type.TObject<{
        id: Type.TString;
        name: Type.TOptional<Type.TString>;
        description: Type.TOptional<Type.TString>;
        tools: Type.TObject<{
            add: Type.TArray<Type.TString>;
            remove: Type.TArray<Type.TString>;
        }>;
    }>>;
}>, Type.TObject<{
    action: Type.TLiteral<"status">;
    activeCount: Type.TInteger;
    active: Type.TArray<Type.TObject<{
        activationId: Type.TString;
        actor: Type.TUnion<[Type.TLiteral<"user">, Type.TLiteral<"agent">]>;
        source: Type.TString;
        bindingId: Type.TOptional<Type.TString>;
        tools: Type.TObject<{
            add: Type.TArray<Type.TString>;
            remove: Type.TArray<Type.TString>;
        }>;
    }>>;
    selectedTools: Type.TArray<Type.TString>;
}>, Type.TObject<{
    action: Type.TLiteral<"enable">;
    activationId: Type.TString;
    idempotent: Type.TBoolean;
}>, Type.TObject<{
    action: Type.TLiteral<"disable">;
    activationId: Type.TString;
}>]>;
export type ForgeCapabilityOutput = Static<typeof ForgeCapabilityOutput>;
export declare function registerCapabilityTool(pi: ExtensionAPI, runtime: CapabilityRuntime): void;
//# sourceMappingURL=capability-tool.d.ts.map