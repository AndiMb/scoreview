<template>
	<!--
		Microphone not available (E8): recognised by the error, not by the
		device. In the Android app's WebView getUserMedia always refuses
		today - there the link leads to the browser, where everything works.
	-->
	<NcNoteCard :type="error.kind === 'blocked' ? 'warning' : 'error'">
		<p>{{ text }}</p>
		<p v-if="error.kind === 'blocked' && browserUrl">
			<a
				class="scoreview-mic-error-open"
				:href="browserUrl"
				target="_blank"
				rel="noopener noreferrer">
				{{ t('Open in browser') }}
			</a>
		</p>
	</NcNoteCard>
</template>

<script>
import NcNoteCard from '@nextcloud/vue/components/NcNoteCard'
import { t } from '../l10n.js'

export default {
	name: 'MicErrorCard',

	components: {
		NcNoteCard,
	},

	props: {
		// {kind: 'blocked'|'noDevice'|'busy'|…} from useMicrophone
		error: {
			type: Object,
			required: true,
		},

		browserUrl: {
			type: String,
			default: '',
		},
	},

	computed: {
		text() {
			switch (this.error.kind) {
				case 'blocked':
					return this.t('The microphone is not available here. In the Nextcloud app it cannot be used; in a browser it may have been blocked for this site.')
				case 'noDevice':
					return this.t('No microphone was found.')
				case 'busy':
					return this.t('The microphone is being used by another application.')
				default:
					return this.t('The microphone could not be started.')
			}
		},
	},

	methods: {
		t,
	},
}
</script>

<style scoped>
.scoreview-mic-error-open {
	font-weight: bold;
	text-decoration: underline;
}
</style>
