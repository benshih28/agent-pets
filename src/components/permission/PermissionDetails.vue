<script setup lang="ts">
import { computed, watch } from 'vue'
import { t } from '#src/i18n.ts'
import { useCopied } from '#src/composables/useCopied.ts'
import type { PermissionRequestView } from '#shared/types/permission.ts'
import { permissionSourceName } from '#src/utils/permission-source.ts'

// Everything shown was already sanitized and redacted in main; copy only copies that same text.
const props = defineProps<{
  request: PermissionRequestView
  idPrefix: string
}>()

const { copied, copy: copyText, reset: resetCopied } = useCopied<true>(1800)

watch(() => props.request.requestId, () => resetCopied())

const hasDetails = computed(() => props.request.details.length > 0)
const detailText = computed(() => props.request.details.join('\n'))

function copy(): Promise<void> {
  return copyText(true, [props.request.description, ...props.request.details].join('\n'))
}
</script>

<template>
  <div class="permission-details">
    <pre v-if="hasDetails" class="permission-details-code" tabindex="0" :aria-label="t('permission.argumentsLabel')">{{ detailText }}</pre>
    <p :id="`${idPrefix}-description`" class="permission-details-summary">{{ request.description }}</p>
    <p v-if="request.truncated" class="permission-details-truncated">
      {{ t('permissionWarning', { count: request.truncatedChars, source: permissionSourceName(request.agentId) }) }}
    </p>
    <div class="permission-details-tools">
      <!-- raw-control: 權限泡泡內的文字連結；有框的 Button 會和允許／拒絕按鈕搶視覺層級 -->
      <button
        type="button"
        class="permission-details-link"
        @mousedown.stop
        @click.stop="copy"
      >
        {{ copied ? t('permission.copied') : t('permission.copy') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
/* 不裁切也不收合：核准前一定讀得到全文，放不下時由外層捲動。 */
.permission-details {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.permission-details-summary,
.permission-details-truncated {
  margin: 0 1px;
  font-size: var(--font-sm);
  line-height: var(--leading-normal);
  overflow-wrap: anywhere;
}

.permission-details-truncated {
  font-size: var(--font-xs);
  font-weight: var(--weight-medium);
}

.permission-details > * {
  flex: none;
}

.permission-details-code {
  margin: 0;
  padding: var(--space-2);
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, currentColor 10%, transparent);
  font: var(--weight-medium) var(--font-xs) / 1.4 ui-monospace, SFMono-Regular, Consolas, monospace;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  word-break: break-all;
}

.permission-details-tools {
  display: flex;
  gap: var(--space-3);
}

.permission-details-link::after {
  content: '';
  position: absolute;
  inset-block: min(0px, calc((100% - var(--hit-min)) / 2));
  inset-inline: -4px;
}

.permission-details-link {
  position: relative;
  min-height: 24px;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  cursor: pointer;
  font: var(--weight-medium) var(--font-xs) / 1 var(--font-ui);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.permission-details-link:focus-visible,
.permission-details-code:focus-visible {
  outline: var(--focus-ring-width) solid var(--focus-ring-color);
  outline-offset: var(--focus-ring-offset);
}
</style>
