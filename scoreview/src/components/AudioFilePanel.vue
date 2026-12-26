<!--
	A real recording along the notes (E26): the audio files beside the score,
	and which of them plays instead of the synthesizer.

	There is no upload and no file picker: a file put next to the score in
	Files appears here, for everyone who can read that folder.
-->
<template>
	<div class="scoreview-afile">
		<NcNoteCard v-if="error" type="error">
			{{ error }}
		</NcNoteCard>
		<p v-if="files === null && !error" class="scoreview-afile-hint">
			{{ t('Loading…') }}
		</p>
		<p v-else-if="files !== null && files.length === 0">
			{{ t('Put an audio file into the folder of this score, and it appears here: the cursor then follows the recording.') }}
		</p>
		<ul v-else-if="files !== null" class="scoreview-afile-list">
			<li v-for="file in files" :key="file.id" class="scoreview-afile-item">
				<span class="scoreview-afile-name" :title="file.name">{{ file.name }}</span>
				<span v-if="file.tooLarge" class="scoreview-afile-hint">{{ t('File too large') }}</span>
				<NcButton v-else-if="file.id === activeId" variant="secondary" @click="$emit('stop')">
					{{ t('Put away') }}
				</NcButton>
				<NcButton v-else-if="file.id === pendingId" @click="$emit('stop')">
					{{ t('Cancel') }}
				</NcButton>
				<NcButton
					v-else
					:disabled="!ready"
					:aria-label="t('Use {name}', { name: file.name })"
					@click="$emit('choose', file)">
					{{ t('Use') }}
				</NcButton>
			</li>
		</ul>
		<p v-if="phase !== 'idle'" role="status">
			{{ phase === 'loading'
				? t('Loading the recording: {percent} %', { percent })
				: t('Comparing the recording with the score: {percent} %', { percent }) }}
		</p>
		<p v-else-if="files !== null && files.length > 0 && !ready" class="scoreview-afile-hint">
			{{ t('Available once the sound of the score has loaded.') }}
		</p>
		<template v-if="activeId !== null">
			<NcNoteCard v-if="doubtful" type="warning">
				{{ t('The recording and the score match only partly. It may be another piece or another arrangement.') }}
			</NcNoteCard>
			<p v-if="missing" role="status">
				{{ t('The recording leaves this passage out.') }}
			</p>
			<p class="scoreview-afile-hint">
				{{ t('Play, jump, loop and tempo work as usual. The mixer and transposing do not change a recording.') }}
			</p>
		</template>
	</div>
</template>

<script>
import NcButton from '@nextcloud/vue/components/NcButton'
import NcNoteCard from '@nextcloud/vue/components/NcNoteCard'
import { t } from '../l10n.js'

export default {
	name: 'AudioFilePanel',

	components: { NcButton, NcNoteCard },

	props: {
		/** From the server; null while loading. */
		files: { type: Array, default: null },
		activeId: { type: Number, default: null },
		pendingId: { type: Number, default: null },
		/** 'idle' | 'loading' | 'comparing' */
		phase: { type: String, required: true },
		percent: { type: Number, default: 0 },
		error: { type: String, default: '' },
		doubtful: { type: Boolean, default: false },
		missing: { type: Boolean, default: false },
		ready: { type: Boolean, default: false },
	},

	emits: ['refresh', 'choose', 'stop'],

	// Every time the card opens: a file may just have been put there.
	mounted() {
		this.$emit('refresh')
	},

	methods: { t },
}
</script>

<style scoped>
.scoreview-afile {
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.scoreview-afile-list {
	display: flex;
	flex-direction: column;
	gap: 4px;
}

.scoreview-afile-item {
	display: flex;
	align-items: center;
	gap: 8px;
	min-height: var(--default-clickable-area, 34px);
}

.scoreview-afile-name {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.scoreview-afile-hint {
	color: var(--color-text-maxcontrast);
}
</style>
