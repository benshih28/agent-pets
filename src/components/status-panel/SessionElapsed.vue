<script setup lang="ts">
import { computed } from 'vue'
import { useNow } from '#src/composables/useNow.ts'
import { formatElapsed } from '#src/utils/session-view.ts'

const props = defineProps<{ since: number }>()
const now = useNow()
const label = computed(() => formatElapsed(now.value - props.since))
</script>

<template>
  <span class="session-time">{{ label }}</span>
</template>
