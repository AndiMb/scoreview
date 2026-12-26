<template>
	<NcCheckboxRadioSwitch
		v-for="part in parts"
		:key="part.id"
		:modelValue="modelValue.includes(String(part.id))"
		type="checkbox"
		@update:modelValue="$emit('update:modelValue', toggleId(modelValue, part.id))">
		{{ part.name }}
	</NcCheckboxRadioSwitch>
</template>

<script>
import NcCheckboxRadioSwitch from '@nextcloud/vue/components/NcCheckboxRadioSwitch'
import { toggleId } from '../lib/partChoice.js'

/** Which voices something is for: a checkbox per part (lib/partChoice.js). */
export default {
	name: 'PartChoice',

	components: {
		NcCheckboxRadioSwitch,
	},

	props: {
		parts: {
			type: Array,
			required: true,
		},

		// Ids of the chosen parts, as strings
		modelValue: {
			type: Array,
			required: true,
		},
	},

	emits: ['update:modelValue'],

	methods: {
		toggleId,
	},
}
</script>
