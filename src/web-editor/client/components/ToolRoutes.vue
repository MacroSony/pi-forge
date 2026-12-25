<script setup lang="ts">
import { computed, ref } from "vue";
import { t } from "../i18n.ts";
import { matchesAnyPattern, seedDefaultTools } from "../tool-picker-helpers.ts";
import type { WebEditorPolicyResource } from "../types.ts";

const props = defineProps<{
	tools: WebEditorPolicyResource[];
	mode: "none" | "allow" | "deny";
	patterns: string[];
	initial?: string[];
	scriptOnly: string[];
	refresh?: () => void;
}>();
const emit = defineEmits<{ change: [names: string[]] }>();
const query = ref("");
const rows = computed(() => {
	const base = new Set(props.initial ?? seedDefaultTools(props.tools, props.mode, props.patterns));
	const restricted = new Set(props.scriptOnly);
	const byName = new Map(props.tools.map(tool => [tool.name, tool]));
	const needle = query.value.trim().toLowerCase();
	// Preserve stale names: losing a restriction on a save would silently broaden the next loadout.
	return [...new Set([...byName.keys(), ...restricted])].flatMap(name => {
		const tool = byName.get(name);
		if (needle && !`${name} ${tool?.exposure ?? ""}`.toLowerCase().includes(needle)) return [];
		const supported = tool?.exposure === "codemode" || tool?.exposure === "deferred";
		const match = matchesAnyPattern(name, props.patterns);
		const viaParent = tool?.namespaceParents?.some(parent => base.has(parent));
		const denied = props.mode === "deny" ? match : props.mode === "allow" && !!props.patterns.length && !match && !viaParent;
		const checked = restricted.has(name);
		const warning = checked && !supported;
		const draft = !tool ? t("routes.missing") : warning ? t("routes.unsupported")
			: denied ? t("routes.blocked") : tool.exposure === "hidden" ? t("routes.hidden")
			: !base.has(name) && !viaParent ? t("routes.later") : checked ? t("routes.only")
			: !base.has(name) ? t("routes.parent") : t("routes.base");
		return [{ name, tool, supported, checked, warning, draft }];
	});
});
function toggle(name: string, event: Event): void {
	const checked = (event.target as HTMLInputElement).checked;
	emit("change", checked ? [...props.scriptOnly, name] : props.scriptOnly.filter(value => value !== name));
}
</script>

<template>
	<details data-tool-routes>
		<summary>{{ t("routes.title") }} <span>{{ t("routes.summary", { count: scriptOnly.length }) }}</span></summary>
		<p>{{ t("routes.explain") }} {{ t("routes.note") }}</p>
		<div class="filters">
			<input v-model="query" type="search" :aria-label="t('routes.filter')" :placeholder="t('routes.filter')">
			<button v-if="refresh" type="button" @click="refresh()">{{ t("routes.refresh") }}</button>
		</div>
		<div class="routes-scroll">
			<table>
				<thead><tr>
					<th>{{ t("routes.name") }}</th><th>{{ t("routes.native") }}</th><th>{{ t("routes.draft") }}</th>
					<th>{{ t("routes.live") }}</th><th>{{ t("routes.script") }}</th>
				</tr></thead>
				<tbody>
					<tr v-for="row in rows" :key="row.name" :data-route="row.name" :class="{ restricted: row.checked, warning: row.warning }">
						<td :title="row.tool?.description"><code>{{ row.name }}</code></td>
						<td>{{ row.tool?.exposure ?? t("routes.unknown") }}</td>
						<td>{{ row.draft }}</td>
						<td>{{ row.tool ? (row.tool.active ? t("routes.on") : t("routes.off")) : '—' }}</td>
						<td :title="!row.tool ? t('routes.pending') : !row.supported ? t('routes.restrict') : undefined">
							<input type="checkbox" :checked="row.checked" :disabled="!row.supported && !row.checked"
								:aria-label="t('routes.toggle', { name: row.name })" @change="toggle(row.name, $event)">
						</td>
					</tr>
					<tr v-if="!rows.length"><td colspan="5">{{ t("routes.empty") }}</td></tr>
				</tbody>
			</table>
		</div>
	</details>
</template>

<style scoped>
summary { cursor: pointer; font-size: 13px; font-weight: 600; }
summary span, p { font-size: 12px; font-weight: normal; color: var(--muted); }
summary span { margin-left: 10px; }
p { line-height: 1.6; margin: 10px 0; }
.filters { display: flex; gap: 8px; margin-bottom: 8px; }
.filters input { min-width: 0; flex: 1; }
.routes-scroll { overflow: auto; max-height: 310px; }
table { width: 100%; font-size: 12px; border-spacing: 0; text-align: left; }
th, td { padding: 6px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
th { position: sticky; top: 0; background: var(--bg); color: var(--muted); font-weight: 500; }
td:first-child { overflow-wrap: anywhere; min-width: 10em; max-width: 24em; white-space: normal; }
th:last-child, td:last-child { text-align: center; }
input[type="checkbox"] { width: 15px; height: 15px; min-height: 15px; accent-color: var(--accent); }
.restricted { background: color-mix(in srgb, var(--accent) 8%, transparent); }
.warning td:nth-child(3) { color: var(--danger, #b55328); }
</style>
