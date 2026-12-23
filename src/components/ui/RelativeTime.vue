<script setup lang="ts">
import { computed } from 'vue'
import { locale } from '#src/i18n.ts'
import { useRelativeTime } from '#src/composables/useRelativeTime.ts'
import { formatDateTimeFull, type RelativeTimeOptions } from '#src/utils/intl-format.ts'

const props = defineProps<{ at: number; options?: RelativeTimeOptions }>()
const label = useRelativeTime(() => props.at, () => props.options)
const iso = computed(() => new Date(props.at).toISOString())
const full = computed(() => formatDateTimeFull(props.at, locale.value))
</script>

<template>
  <time :datetime="iso" :title="full">{{ label }}</time>
</template>
