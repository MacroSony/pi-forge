import type { Capability, Diagnostic } from "../codecs/capability.ts";
import type { AgentProfile, AgentProfileDiagnostic } from "../agent-profile.ts";
import type { AgentProfilePreview, AgentProfileRuntimeStatus } from "../profile-service.ts";
import type { UiContributionTransport } from "../ui-contribution/contrib-port.ts";
import type { ContextDiffView } from "../context-diff-history.ts";
import type { CapabilityAvailableResult, CapabilityStateResult, CapabilityStateView } from "../capability-state.ts";
import type { PromptStack, PromptStackDiagnostic } from "../types.ts";
import type { LoadedCapability } from "../codecs/capability.ts";
export interface WebEditorStackSummary {
    id: string;
    selector: string;
    scope: "global" | "project";
    name?: string;
    filePath: string;
    active: boolean;
    autoActivate?: boolean;
    mode?: string;
    itemCount: number;
    errors: number;
    warnings: number;
    diagnostics: PromptStackDiagnostic[];
}
export type WebEditorLocale = "en" | "zh-CN" | "auto";
export type WebEditorCapabilityOperation = "list" | "get" | "create" | "save" | "delete" | "effective";
export interface WebEditorCapabilityMutation {
    changed: string;
    sourceRevision?: string;
}
export type WebEditorCapabilityResult = WebEditorOperationResult<WebEditorCapabilityCollection | WebEditorCapabilityEntry | WebEditorEffectiveCapabilityCollection | WebEditorCapabilityMutation>;
export interface WebEditorHost {
    capabilityOperation?(action: WebEditorCapabilityOperation, selector?: string, input?: unknown): WebEditorCapabilityResult;
    cwd: string;
    isProjectTrusted?(): boolean;
    readCapabilities?(): readonly LoadedCapability[];
    readCapabilityState?(): CapabilityStateResult;
    readCapabilityChoices?(): CapabilityAvailableResult;
    mutateCapabilityState?(input: unknown): CapabilityStateResult;
    enableCapability?(input: unknown): CapabilityStateResult;
    previewCapabilities?(): WebEditorOperationResult<WebEditorSessionPreview>;
    getEditorConfig(): {
        locale: WebEditorLocale;
    };
    setEditorLocale(locale: WebEditorLocale): WebEditorOperationResult<{
        locale: WebEditorLocale;
    }>;
    listStacks(): WebEditorStackSummary[];
    listProfiles(): WebEditorProfileCollection;
    reloadProfiles(): Promise<WebEditorOperationResult<WebEditorProfileCollection>>;
    validateProfile(profile: AgentProfile, existingId?: string, scope?: "global" | "project"): WebEditorProfileValidation;
    createProfile(profile: AgentProfile, scope?: "global" | "project"): Promise<WebEditorOperationResult<WebEditorProfileMutation>>;
    saveProfile(id: string, profile: AgentProfile): Promise<WebEditorOperationResult<WebEditorProfileMutation>>;
    applyProfile(id: string): Promise<WebEditorOperationResult<WebEditorProfileMutation>>;
    deleteProfile(id: string): Promise<WebEditorOperationResult<WebEditorProfileMutation>>;
    listResources(): WebEditorResources;
    getStack(id: string): {
        stack: PromptStack;
        filePath: string;
        diagnostics: PromptStackDiagnostic[];
        sourceRevision: string;
        selector?: string;
        scope?: "global" | "project";
    } | undefined;
    createStack(stack: PromptStack, options: WebEditorCreateStackOptions): Promise<WebEditorOperationResult<{
        stack: WebEditorStackSummary;
        stacks: WebEditorStackSummary[];
    }>>;
    saveStack(id: string, stack: PromptStack, expectedSourceRevision?: string): Promise<WebEditorOperationResult<{
        stack: WebEditorStackSummary;
        stacks: WebEditorStackSummary[];
        sourceRevision: string;
    }>>;
    deleteStack(id: string): Promise<WebEditorOperationResult<{
        activeId?: string;
        stacks: WebEditorStackSummary[];
    }>>;
    validateStack(stack: PromptStack): PromptStackDiagnostic[];
    previewStack(id: string, stack: PromptStack): WebEditorOperationResult<{
        text: string;
        preview?: WebEditorPreview;
        diagnostics: PromptStackDiagnostic[];
    }>;
    getPayload(): WebEditorOperationResult<WebEditorPayloadSnapshot>;
    armPayload(savePath?: string): WebEditorOperationResult<WebEditorPayloadSnapshot>;
    clearPayload(): WebEditorOperationResult<WebEditorPayloadSnapshot>;
    getContextDiff(): WebEditorOperationResult<ContextDiffView>;
    activateStack(id: string): WebEditorOperationResult<{
        activeId?: string;
        stacks: WebEditorStackSummary[];
    }>;
    disableStacks(): WebEditorOperationResult<{
        activeId?: string;
        stacks: WebEditorStackSummary[];
    }>;
    reloadStacks(): Promise<WebEditorOperationResult<{
        activeId?: string;
        stacks: WebEditorStackSummary[];
    }>>;
}
export interface WebEditorCapabilityEntry {
    selector: string;
    scope: "global" | "project";
    filePath: string;
    capability: Capability;
    sourceRevision: string;
    diagnostics: Diagnostic[];
}
export interface WebEditorCapabilityCollection {
    trusted: boolean;
    capabilities: WebEditorCapabilityEntry[];
}
export interface WebEditorEffectiveCapabilityBinding {
    id: string;
    ref: string;
    modelCallable: boolean;
    source: Capability;
    effective: Capability;
}
export interface WebEditorEffectiveCapabilityCollection {
    bindings: WebEditorEffectiveCapabilityBinding[];
}
export interface WebEditorProfileEntry {
    profile: AgentProfile;
    filePath: string;
    selector: string;
    scope: "global" | "project";
    preview: AgentProfilePreview;
    errors: number;
    warnings: number;
    lastApplied: boolean;
}
export interface WebEditorProfileCollection {
    trusted: boolean;
    profileDirectory: string;
    profiles: WebEditorProfileEntry[];
    status: AgentProfileRuntimeStatus;
    models: WebEditorProfileModelOption[];
    promptStacks: Array<{
        id: string;
        name?: string;
        selector: string;
        scope: "global" | "project";
    }>;
}
export interface WebEditorProfileModelOption {
    provider: string;
    id: string;
    name?: string;
    available: boolean;
}
export interface WebEditorProfileValidation {
    preview: AgentProfilePreview;
    diagnostics: AgentProfileDiagnostic[];
    errors: number;
    warnings: number;
}
export interface WebEditorProfileMutation {
    collection: WebEditorProfileCollection;
    selectedPath: string;
}
export interface WebEditorPreviewPart {
    key: string;
    kind: "text" | "thinking" | "toolCall" | "image" | "unknown";
    text: string;
    toolName?: string;
    callId?: string;
}
export interface WebEditorPreviewSection {
    id: string;
    /** Stable compiled-source identity used to align draft diffs across insertions. */
    diffKey?: string;
    title: string;
    role?: string;
    /** Message body only; structural fields are never synthesized into prose. */
    content: string;
    /** Native named System sections, including explicit removals (null). */
    sections?: Record<string, string | null>;
    /** Read-only instruction projection metadata; not prompt prose or executable state. */
    capabilityUpdate?: {
        activationIds: string[];
        kind: "anchor" | "pending" | "checkpoint";
        throughEventId: string;
    };
    /** Recorded transcript declarations, NOT current executable tool selection. */
    toolChanges?: {
        added: Array<{
            name: string;
            description?: string;
            parameters?: unknown;
        }>;
        removed: string[];
    };
    /** Text-only counts: body plus named section values, excluding tool schemas. */
    chars: number;
    approxTokens: number;
    /** Structured inspection sidecar built directly from compiled message content parts. */
    inspection?: {
        key: string;
        scope: string;
        parts: WebEditorPreviewPart[];
        toolResult?: {
            callId?: string;
            toolName?: string;
            isError?: boolean;
        };
    };
}
export interface WebEditorPreview {
    stackId: string;
    generatedAt: string;
    system: WebEditorPreviewSection;
    messages: WebEditorPreviewSection[];
    /** Evaluated draft policy + current instruction overlays, not historical declarations. */
    selectedTools?: string[];
    totalChars: number;
    approxTokens: number;
}
export interface WebEditorSessionPreview {
    state: CapabilityStateView;
    preset: {
        selector: string;
        name?: string;
    };
    text: string;
    preview: WebEditorPreview;
    diagnostics: PromptStackDiagnostic[];
}
export interface WebEditorPayloadCapture {
    capturedAt: string;
    stackId?: string;
    savePath?: string;
    payload?: unknown;
    text: string;
    chars: number;
    approxTokens: number;
    truncated: boolean;
    error?: string;
}
export type WebEditorPayloadSnapshot = {
    status: "idle";
} | {
    status: "armed";
    armedAt?: string;
    savePath?: string;
} | {
    status: "captured";
    capture: WebEditorPayloadCapture;
};
export interface WebEditorCreateStackOptions {
    activate?: boolean;
    overwrite?: boolean;
    /** Explicit target scope. Defaults to project for unqualified web create routes. */
    scope?: "global" | "project";
}
export interface WebEditorPolicyResource {
    /** Host-reported exposure, absent on earlier hosts. It is not an execution permission. */
    exposure?: string;
    /** Same-registrar tool names eligible to authorize this namespace child. */
    namespaceParents?: string[];
    name: string;
    description?: string;
    source?: string;
    group?: {
        id: string;
        label: string;
    };
    /** Restorable session baseline before Preset/capability selection, for default seeding. */
    baselineActive?: boolean;
    active?: boolean;
    hidden?: boolean;
}
export interface WebEditorPolicyResources {
    tools: WebEditorPolicyResource[];
    skills: WebEditorPolicyResource[];
}
export interface WebEditorExtensionResource {
    name: string;
    description?: string;
    source?: string;
    dependencies: string[];
}
export interface WebEditorResources extends WebEditorPolicyResources {
    macros: WebEditorExtensionResource[];
    slots: WebEditorExtensionResource[];
}
export type WebEditorOperationResult<T> = ({
    ok: true;
} & T) | {
    ok: false;
    status?: number;
    error: string;
};
export interface WebEditorServer {
    url: string;
    port: number;
    updateHost(host: WebEditorHost): void;
    close(): Promise<void>;
}
export interface WebEditorServerOptions {
    port?: number;
    /**
     * Optional Pi event bus used to discover UI contribution providers. When
     * omitted the editor returns an empty contribution list and rejects writes.
     */
    contributionTransport?: UiContributionTransport;
    /** Timeout used for provider discovery at server start / lazy reconnect. */
    contributionDiscoverTimeoutMs?: number;
}
//# sourceMappingURL=types.d.ts.map