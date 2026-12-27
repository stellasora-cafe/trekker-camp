<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<fieldset :class="$style.settings" :disabled="disabled" :aria-label="t.privacy">
	<div :class="$style.row">
		<b>{{ t.audience }}</b>
		<div :class="$style.scopes" role="group" :aria-label="t.audience">
			<button v-for="scope in scopes" :key="scope" class="_button" type="button" :aria-pressed="draft.card === scope"
				@click="setScope(scope)">
				<i aria-hidden="true" :class="['ti', icons[scope]]"></i>{{ labels[scope] }}
			</button>
		</div>
	</div>
	<template v-if="draft.card !== 'private'">
		<div v-if="!basicVisible" :class="$style.note">
			{{ t.customized }}
			<button type="button" class="_textButton" @click="draft = withBasicVisibility(draft, draft.card)">{{ t.showBasic }}</button>
		</div>
		<div v-else :class="$style.note">{{ t.privacyHelp }}</div>
		<div :class="$style.row">
			<b>{{ t.extras }}</b>
			<button type="button" class="_textButton" @click="setExtras(extraFields, !allSelected)">{{ allSelected ? t.clearAll : t.selectAll }}</button>
		</div>
		<div :class="$style.extras">
			<label v-for="group in groups" :key="group.keys[0]">
				<input type="checkbox" :checked="isSelected(group.keys)" :indeterminate="isPartial(group.keys)"
					@change="setExtras(group.keys, !isSelected(group.keys))"/>
				<i aria-hidden="true" :class="['ti', isSelected(group.keys) ? 'ti-check' : isPartial(group.keys) ? 'ti-minus' : 'ti-plus']"></i>
				{{ group.label }}
			</label>
		</div>
		<details :class="$style.details" :open="expanded" @toggle="expanded = ($event.target as HTMLDetailsElement).open">
			<summary>{{ t.customize }} <i aria-hidden="true" class="ti ti-chevron-down"></i></summary>
			<div v-if="expanded" :class="$style.grid">
				<label v-for="key in individual" :key="key">
					{{ t.field[key] }}
					<select :value="effective(key)" :aria-label="t.field[key]" @change="setField(key, $event)">
						<option v-for="scope in allowed" :key="scope" :value="scope">{{ labels[scope] }}</option>
					</select>
				</label>
			</div>
		</details>
	</template>
</fieldset>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { basicFields, cappedAccess, extraFields, withBasicVisibility } from './game-profile.js';
import type { Access, Visibility } from './game-profile.js';
import { i18n } from '@/i18n.js';

defineProps<{ disabled: boolean }>();
const draft = defineModel<Visibility>({ required: true });
const t = i18n.ts._gameProfile;
const scopes = ['private', 'followers', 'public'] as const;
const labels = { private: t.private, followers: t.followers, public: i18n.ts.public };
const icons = { private: 'ti-lock', followers: 'ti-users', public: 'ti-world' };
const groups = [
	{ keys: ['uid'], label: t.field.uid },
	{ keys: ['stats'], label: t.field.stats },
	{ keys: ['history'], label: t.field.history },
	{ keys: ['ranking', 'affinity'], label: t.bond },
	{ keys: ['updatedAt'], label: t.field.updatedAt },
] as const;
const individual = [...basicFields, ...extraFields];
type Field = typeof individual[number];
const expanded = ref(false);
const allowed = computed(() => scopes.filter(scope => cappedAccess(scope, draft.value.card) === scope));
const basicVisible = computed(() => isSelected(basicFields));
const allSelected = computed(() => isSelected(extraFields));

function effective(key: Field): Access {
	return cappedAccess(draft.value[key], draft.value.card);
}

function isSelected(keys: readonly Field[]) {
	return keys.every(key => effective(key) === draft.value.card);
}

function isPartial(keys: readonly Field[]) {
	return !isSelected(keys) && keys.some(key => effective(key) !== 'private');
}

function setScope(scope: Access) {
	if (draft.value.card === scope) return;
	const next = withBasicVisibility(draft.value, scope);
	// Respect exceptions when changing a customized card, e.g. hiding a signature.
	if (!basicVisible.value) {
		for (const key of basicFields) {
			if (effective(key) !== draft.value.card) next[key] = cappedAccess(effective(key), scope);
		}
	}
	draft.value = next;
}

function setExtras(keys: readonly Field[], show: boolean) {
	const next = { ...draft.value };
	for (const key of keys) next[key] = show ? next.card : 'private';
	draft.value = next;
}

function setField(key: Field, event: Event) {
	const value = (event.target as HTMLSelectElement).value;
	const scope = allowed.value.find(s => s === value);
	if (scope) draft.value = { ...draft.value, [key]: scope };
}
</script>

<style lang="scss" module>
.settings {
	min-width: 0;
	display: grid;
	gap: 12px;
	margin: var(--MI-margin) 0;
	padding: 0 0 var(--MI-margin);
	border: 0;
	border-bottom: 1px solid var(--MI_THEME-divider);
	font-size: .91em;
	line-height: 1.5;
}

.row, .scopes, .extras, .settings label, .details summary {
	display: flex;
	align-items: center;
	gap: 7px;
	flex-wrap: wrap;
}

.row {
	justify-content: space-between;
	color: var(--MI_THEME-fgHighlighted);
}

.scopes {
	background: var(--MI_THEME-buttonBg);
	border-radius: 999px;
	padding: 3px;
	gap: 2px;

	button {
		flex: 1 0 auto;
		border-radius: inherit;
		padding: 7px 13px;
		font-size: .95em;
		transition: background-color .16s ease, color .16s ease;
		i { margin-inline-end: 5px; }
		&:hover { background: var(--MI_THEME-buttonHoverBg); }
		&[aria-pressed=true] {
			background: var(--MI_THEME-accent);
			color: var(--MI_THEME-fgOnAccent);
			font-weight: 600;
		}
	}
}

.note {
	font-size: .93em;
	color: color-mix(in srgb, var(--MI_THEME-fg) 84%, var(--MI_THEME-panel));
	button { margin-inline-start: 6px; }
}

.extras {
	gap: 8px;
	label {
		position: relative;
		padding: 5px 11px;
		cursor: pointer;
		border-radius: 999px;
		font-size: .94em;
		background: var(--MI_THEME-buttonBg);
		border: 1px solid transparent;
		transition: background-color .16s ease, border-color .16s ease;

		&:hover { background: var(--MI_THEME-buttonHoverBg); }
		&:has(:focus-visible) { outline: 2px solid var(--MI_THEME-accent); }
		&:has(:checked), &:has(:indeterminate) {
			background: var(--MI_THEME-accentedBg);
			border-color: var(--MI_THEME-accent);
			i { color: var(--MI_THEME-accent); }
		}
		&:has(:indeterminate) { border-style: dashed; }
	}
	input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
}

.details {
	summary {
		width: fit-content;
		cursor: pointer;
		font-size: .94em;
		&::-webkit-details-marker { display: none; }
		i { transition: transform .16s ease; }
	}
	&[open] summary i { transform: rotate(180deg); }
}

.grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr));
	gap: 8px 20px;
	margin-top: 12px;
	label { justify-content: space-between; }
	select {
		border-radius: 18px;
		padding: 7px 10px;
		max-width: 100%;
		border: 1px solid var(--MI_THEME-divider);
		background: var(--MI_THEME-buttonBg);
		color: var(--MI_THEME-fg);
		cursor: pointer;
	}
}

@container (max-width: 440px) {
	.scopes {
		width: 100%;
		border-radius: var(--MI-radius);
		button { padding-inline: 6px; }
	}
}

@container (max-width: 340px) {
	.scopes i { display: none; }
}
</style>
