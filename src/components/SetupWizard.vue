<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { backend } from '#src/backend.ts'
import { useDialogA11y } from '#src/composables/useDialogA11y.ts'
import { locale, t } from '#src/i18n.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import Button from '#src/components/ui/Button.vue'
import Card from '#src/components/ui/Card.vue'
import Icon from '#src/components/ui/Icon.vue'
import ConfirmDialog from '#src/components/ui/ConfirmDialog.vue'
import SetupWizardToolCard from '#src/components/setup-wizard/SetupWizardToolCard.vue'
import type { ToolStatus } from '#src/components/setup-wizard/setup-wizard-text.ts'
import { useSetupTools } from '#src/composables/useSetupTools.ts'
import { formatNumber } from '#src/utils/intl-format.ts'

const props = defineProps<{
  firstRun?: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const step = ref<'intro' | 'tools'>(props.firstRun ? 'intro' : 'tools')
const anyReady = computed(() => tools.value.some(tool => tool.installable && tool.health === 'ready'))

const INTRO_CARDS = [
  { icon: 'bell', title: 'onboarding.introStatusTitle', body: 'onboarding.introStatusBody' },
  { icon: 'lock', title: 'onboarding.introPermissionTitle', body: 'onboarding.introPermissionBody' },
  { icon: 'growth', title: 'onboarding.introGrowthTitle', body: 'onboarding.introGrowthBody' },
] as const satisfies ReadonlyArray<{ icon: string, title: TranslationKey, body: TranslationKey }>

// An early exit is remembered as a skip; replays never downgrade a completed state.
function finish() {
  const action = anyReady.value ? 'completed' : 'skipped'
  if (props.firstRun || anyReady.value) void backend()?.updateOnboardingState(action)
  emit('close')
}

const {
  tools, loading, error, installing, testing, diagnosing, elapsedMs, detectTools,
  waitingFor, waitRemainingMs, waitForRealEvent, cancelRealEventWait,
  installError, installSummary, install, removing, pendingRemoval, removalNotice, requestRemoval, confirmRemoval,
  testIntegration, diagnoseAdapter,
} = useSetupTools()

function actionLabel(tool: ToolStatus): string {
  if (installing.value === tool.id) return t('installing')
  if (tool.health === 'ready') return t('reinstall')
  return t(tool.health === 'degraded' ? 'onboarding.repair' : 'install')
}

function removalTitle(): string {
  const target = pendingRemoval.value
  if (target === 'all') return t('onboarding.cleanupTitle')
  const tool = tools.value.find(item => item.id === target)
  return t('onboarding.removeTitle', { name: tool?.displayName ?? '' })
}

function removalMessage(): string {
  return pendingRemoval.value === 'all' ? t('onboarding.cleanupBody') : t('onboarding.removeBody')
}

const overlayRef = ref<HTMLElement | null>(null)
const wizardRef = ref<HTMLElement | null>(null)
const titleId = `setup-wizard-${useId()}-title`
useDialogA11y({
  open: ref(true),
  container: wizardRef,
  scope: overlayRef,
  onClose: finish,
})
</script>

<template>
  <div ref="overlayRef" class="setup-overlay" @click.self="finish">
    <div ref="wizardRef" class="setup-wizard" role="dialog" aria-modal="true" tabindex="-1" :aria-labelledby="titleId">
      <div class="wizard-header">
        <div class="wizard-title-copy">
          <h2 :id="titleId">{{ t('setupWizardTitle') }}</h2>
          <p>{{ t('setupWizardHelp') }}</p>
        </div>
        <Button variant="ghost" icon-only :aria-label="t('close')" @click="finish">
          <Icon name="close" />
        </Button>
      </div>

      <div v-if="step === 'intro'" class="intro">
        <Card v-for="card in INTRO_CARDS" :key="card.title" class="intro-card">
          <div class="intro-card-head">
            <Icon :name="card.icon" :size="18" />
            <strong>{{ t(card.title) }}</strong>
          </div>
          <p>{{ t(card.body) }}</p>
        </Card>
        <p class="wizard-note">{{ t('onboarding.introNext') }}</p>
      </div>

      <div v-else-if="loading" class="loading">
        <div class="pixel-loader">
          <span v-for="i in 9" :key="i" class="pixel-cell" :style="{ animationDelay: `${(i % 3) * 0.12}s` }" />
        </div>
        <span>{{ t('detectingTools') }}</span>
        <span class="elapsed">{{ formatNumber(elapsedMs / 1000, locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) }}s</span>
      </div>

      <div v-else-if="error" class="error-msg">
        {{ error }}
        <Button variant="secondary" size="sm" @click="detectTools">{{ t('retry') }}</Button>
      </div>

      <div v-else class="tools-list">
        <SetupWizardToolCard
          v-for="tool in tools"
          :key="tool.id"
          :tool="tool"
          :action-label="actionLabel(tool)"
          :busy="installing !== null || testing !== null || diagnosing !== null"
          :removing-any="removing !== null"
          :removing="removing === tool.id"
          :testing="testing !== null && testing === tool.testSource"
          :diagnosing="diagnosing === tool.id"
          :waiting="waitingFor === tool.id"
          :wait-remaining-ms="waitRemainingMs"
          @install="install(tool.id)"
          @remove="requestRemoval(tool.id)"
          @test="testIntegration(tool)"
          @diagnose="diagnoseAdapter(tool)"
          @toggle-wait="waitingFor === tool.id ? cancelRealEventWait() : waitForRealEvent(tool)"
        />
      </div>

      <template v-if="step === 'intro'">
        <div class="wizard-actions">
          <Button variant="ghost" @click="finish">{{ t('onboarding.skipForNow') }}</Button>
          <Button variant="primary" @click="step = 'tools'">{{ t('onboarding.start') }}</Button>
        </div>
      </template>
      <template v-else>
      <p class="wizard-note">{{ t('adapterNote') }}</p>

        <div v-if="installError" class="error-msg" role="alert">{{ installError }}</div>
        <p v-if="installSummary" class="wizard-note" role="status">{{ installSummary }}</p>
        <p v-else-if="removalNotice" class="wizard-note" role="status">{{ removalNotice }}</p>

        <div class="wizard-actions">
          <Button
            variant="ghost"
            class="cleanup-btn"
            :disabled="installing !== null || removing !== null"
            @click="requestRemoval('all')"
          >
            {{ removing === 'all' ? t('removing') : t('onboarding.cleanupAll') }}
          </Button>
          <Button variant="secondary" @click="detectTools">{{ t('refresh') }}</Button>
          <Button variant="primary" :disabled="installing !== null" @click="install()">
            {{ installing === 'all' ? t('installing') : t('installAll') }}
          </Button>
        </div>
        <p v-if="anyReady" class="wizard-note" role="status">{{ t('onboarding.nextSteps') }}</p>
        <div v-if="anyReady" class="wizard-actions">
          <Button variant="primary" @click="finish">{{ t('onboarding.finish') }}</Button>
        </div>
      </template>
    </div>

    <ConfirmDialog
      :open="pendingRemoval !== null"
      :title="removalTitle()"
      :message="removalMessage()"
      tone="danger"
      :confirm-label="t('remove')"
      @confirm="confirmRemoval"
      @cancel="pendingRemoval = null"
    />
  </div>
</template>

<style scoped src="#src/components/SetupWizard.css"></style>
