<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useAgentStore } from '#src/stores/agentStore.ts'
import { t, tPlural } from '#src/i18n.ts'
import { alsoAnswerableKey, permissionSourceName } from '#src/utils/permission-source.ts'
import type { PermissionOutcomeKind, PermissionRequestView } from '#shared/types/permission.ts'
import { PERMISSION_OUTCOME_LABEL_KEYS, PERMISSION_RISK_LABEL_KEYS } from '#src/utils/permission-view.ts'
import Button from '#src/components/ui/Button.vue'
import PermissionRiskBadge from '#src/components/permission/PermissionRiskBadge.vue'
import PermissionDetails from '#src/components/permission/PermissionDetails.vue'
import PermissionCountdown from '#src/components/permission/PermissionCountdown.vue'
import PermissionQueueOverview from '#src/components/permission/PermissionQueueOverview.vue'
import { usePermissionClickGuard } from '#src/components/permission/usePermissionClickGuard.ts'
import { useNow } from '#src/composables/useNow.ts'
import { usePermissionKeyboard } from '#src/components/permission/usePermissionKeyboard.ts'

// 一個泡泡只屬於一筆請求：離場動畫期間按鈕還點得到，讀 store 就會答到下一筆。
const props = defineProps<{
  request: PermissionRequestView | null
}>()

const store = useAgentStore()
const now = useNow()
const request = computed(() => props.request)
const outcome = computed(() => store.permissionOutcome)

function outcomeText(kind: PermissionOutcomeKind, agentId: string): string {
  return t(PERMISSION_OUTCOME_LABEL_KEYS[kind], { source: permissionSourceName(agentId) })
}

const inlineError = computed(() => {
  const current = request.value
  const result = outcome.value
  if (!current || !result || result.requestId !== current.requestId || result.kind !== 'error') return null
  return outcomeText(result.kind, current.agentId)
})

// Deny takes focus only if this window already has focus: stealing it from another app's text field is worse.
const denyButton = ref<InstanceType<typeof Button> | null>(null)
const { armed, arm } = usePermissionClickGuard(() => {
  if (document.hasFocus()) (denyButton.value?.$el as HTMLButtonElement | undefined)?.focus({ preventScroll: true })
})

function decide(decision: 'allow_once' | 'deny', viaKeyboard = false): void {
  const current = request.value
  if (!current || current.status !== 'pending') return
  if (!current.allowedDecisions.includes(decision)) return
  // 清單會取代請求內容；看不到指令時不能允許。
  if (decision === 'allow_once' && queueShown.value) return
  // Denying is always safe, so the keyboard may deny straight away.
  if (!armed.value && !(viaKeyboard && decision === 'deny')) return
  void store.decidePermission(current.requestId, decision)
}

const queueOpen = ref(false)
const hasQueue = computed(() => store.permissionRequests.length > 1)
const queueShown = computed(() => queueOpen.value && hasQueue.value)

function toggleQueue(): void {
  queueOpen.value = !queueOpen.value
}

const announcement = computed(() => {
  const current = request.value
  if (!current) return ''
  return t('permission.announce', {
    source: permissionSourceName(current.agentId),
    action: current.action,
    risk: t(PERMISSION_RISK_LABEL_KEYS[current.risk] ?? 'permissionRiskUnknown'),
  })
})

const hotkey = computed(() => request.value?.hotkey ?? null)
const showHotkeys = computed(() => hotkey.value?.status === 'active')
function keyCaps(label: string | undefined): string[] {
  if (!label) return []
  return label.includes('+') ? label.replace('Shift', '⇧').split('+').filter(Boolean) : Array.from(label)
}
const denyKeyCaps = computed(() => keyCaps(hotkey.value?.denyLabel))
const allowKeyCaps = computed(() => keyCaps(hotkey.value?.allowLabel))
const sourceName = computed(() => (request.value ? permissionSourceName(request.value.agentId) : ''))
const hotkeyBlocked = computed(() => hotkey.value?.status === 'unavailable')
const alsoAnswerKey = computed(() => (request.value ? alsoAnswerableKey(request.value.agentId) : null))
// The broker drops allow_once for a risky request whose arguments were cut off.
const canAllow = computed(() => request.value?.allowedDecisions.includes('allow_once') ?? false)

const { needsHold, holdProgress, cancelHold, onKeydown, onKeyup } = usePermissionKeyboard({
  risk: computed(() => request.value?.risk),
  decide,
})

if (props.request) arm()

// 全域快捷鍵只能用在使用者看得到、也過了點擊保護的請求。
const shownRequestId = computed(() => (armed.value && !queueShown.value ? request.value?.requestId ?? null : null))
watch(shownRequestId, id => store.reportShownPermission(id), { immediate: true })
onBeforeUnmount(() => store.reportShownPermission(null))
</script>

<template>
  <section
    v-if="request"
    class="permission-request"
    :class="[`risk-${request.risk}`, { deciding: request.status === 'deciding' }]"
    role="alertdialog"
    :aria-label="queueShown ? t('permission.queueLabel') : undefined"
    :aria-labelledby="queueShown ? undefined : 'permission-request-title'"
    :aria-describedby="queueShown ? undefined : 'permission-request-description'"
    data-pet-hit-target="solid"
    @mousedown.stop
    @click.stop
    @keydown="onKeydown"
    @keyup="onKeyup"
    @focusout="cancelHold"
  >
    <span class="permission-sr-only" aria-live="assertive">{{ announcement }}</span>
    <header class="permission-request-header">
      <span class="permission-request-source">{{ sourceName }}</span>
      <span class="permission-request-project" :title="request.projectId">{{ request.projectId || t('projectUnknown') }}</span>
      <Button
        v-if="hasQueue"
        variant="ghost"
        size="sm"
        class="permission-request-queue permission-queue-toggle"
        :aria-expanded="queueOpen"
        :aria-label="tPlural('permission.queueToggle', request.queueSize)"
        @mousedown.stop
        @click.stop="toggleQueue"
      >
        {{ request.queuePosition }}/{{ request.queueSize }}
        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path :d="queueOpen ? 'M3 10.5 8 5.5l5 5' : 'M3 5.5l5 5 5-5'" />
        </svg>
      </Button>
      <span v-else class="permission-request-queue">{{ request.queuePosition }}/{{ request.queueSize }}</span>
    </header>
    <PermissionQueueOverview v-if="queueShown" :now="now" />
    <template v-else>
      <p class="permission-request-heading">
        <strong id="permission-request-title" :title="request.action">{{ request.action }}</strong>
        <PermissionRiskBadge :risk="request.risk" :network="request.network" />
      </p>
      <div class="permission-request-body">
        <PermissionDetails :request="request" id-prefix="permission-request" />
        <p v-if="!canAllow" class="permission-request-hint">{{ t('permission.allowNeedsFullView', { source: sourceName }) }}</p>
        <p class="permission-request-hint permission-keyboard-hint">
          {{ needsHold ? t('permission.keyboardHint') : t('permission.keyboardHintLow') }}
        </p>
        <p v-if="alsoAnswerKey" class="permission-request-hint">{{ t(alsoAnswerKey, { source: sourceName }) }}</p>
        <p v-if="hotkeyBlocked" class="permission-request-hint">{{ t('permission.hotkeyUnavailable') }}</p>
      </div>
      <p v-if="inlineError" class="permission-request-error" role="alert">{{ inlineError }}</p>
      <PermissionCountdown v-else :request="request" :now="now" />
      <div class="permission-request-actions">
        <Button
          ref="denyButton"
          class="permission-button deny"
          :disabled="request.status !== 'pending' || !armed"
          @mousedown.stop
          @click.stop="decide('deny')"
        >
          {{ t('permissionDeny') }}
          <span v-if="showHotkeys" class="permission-keycaps"><kbd v-for="key in denyKeyCaps" :key="key">{{ key }}</kbd></span>
        </Button>
        <Button
          class="permission-button allow"
          :class="{ holding: holdProgress }"
          :disabled="request.status !== 'pending' || !armed || !canAllow"
          @mousedown.stop
          @click.stop="decide('allow_once')"
        >
          {{ request.status === 'deciding' ? t('sending') : t('permissionAllowOnce') }}
          <span v-if="showHotkeys" class="permission-keycaps"><kbd v-for="key in allowKeyCaps" :key="key">{{ key }}</kbd></span>
        </Button>
      </div>
    </template>
  </section>

  <section
    v-else-if="outcome"
    class="permission-request permission-outcome"
    :class="`outcome-${outcome.kind}`"
    role="status"
    aria-live="polite"
    data-pet-hit-target="solid"
    @mousedown.stop
    @click.stop
  >
    <p class="permission-outcome-text">{{ outcomeText(outcome.kind, outcome.agentId) }}</p>
    <div class="permission-request-actions">
      <Button class="permission-button deny" @mousedown.stop @click.stop="store.dismissPermissionOutcome()">
        {{ t('permission.dismiss') }}
      </Button>
      <Button class="permission-button allow" @mousedown.stop @click.stop="store.openPanel()">
        {{ t('permission.viewInPanel') }}
      </Button>
    </div>
  </section>
</template>

<style scoped src="#src/components/permission/PermissionBubble.css"></style>
