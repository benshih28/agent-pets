<script setup lang="ts">
import { locale, t } from '#src/i18n.ts'
import type { AppLocale } from '#shared/types/locale.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'
import Card from '#src/components/ui/Card.vue'
import Select from '#src/components/ui/Select.vue'

const store = useAgentStore()
</script>

<template>
  <Card :title="t('languageSection')">
    <p class="section-copy">{{ t('languageHelp') }}</p>
    <div class="field-row">
      <span class="field-copy">
        <span class="field-label">{{ t('language') }}</span>
        <span class="field-help">{{ t('languageHint') }}</span>
      </span>
      <Select
        :model-value="locale"
        :aria-label="t('language')"
        class="field-control"
        @update:model-value="store.setLocalePreference($event as AppLocale)"
      >
        <option value="zh-TW">{{ t('localeTraditionalChinese') }}</option>
        <option value="en-US">{{ t('localeEnglish') }}</option>
      </Select>
    </div>
  </Card>
</template>
