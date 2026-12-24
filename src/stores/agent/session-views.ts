import { computed } from 'vue'
import { t } from '#src/i18n.ts'
import type { AgentFamilyKey, AgentSession, AgentSource, AgentState } from '#shared/types/agent.ts'
import {
  AGENT_FAMILY_REGISTRY,
  ALL_SOURCES,
  FAMILY_SOURCES,
  familyOfSource,
  isDesktopSource,
  isQuotaCapableSource,
  SOURCE_LABELS,
  STATE_PRIORITY,
} from '#shared/types/agent.ts'
import { compareAttention, mostUrgentSession, stateSince, summarizeFamilies } from '#src/utils/session-attention.ts'
import { petWindowHeight, petWindowWidth } from '#shared/utils/pet-window-size.ts'

// 排序最後一層：localeCompare 順序在載入時算成名次，每次比較只做整數相減。
const SOURCE_LABEL_RANK = Object.freeze(Object.fromEntries(
  [...ALL_SOURCES]
    .sort((a, b) => SOURCE_LABELS[a].localeCompare(SOURCE_LABELS[b]))
    .map((source, rank) => [source, rank]),
) as Record<AgentSource, number>)

/** `noticeDismissed` 屬於目前這段狀態：狀態一變就清掉，session 移除時跟著消失。 */
export type ViewSession = AgentSession & { noticeDismissed?: boolean }

export interface SessionViewsDeps {
  sessionsByKey: ReadonlyMap<string, ViewSession>
  selectedPet: { readonly value: string }
  petsById: { readonly value: ReadonlyMap<string, unknown> }
  multiPetEnabled: { readonly value: boolean }
  petScale: { readonly value: number }
  getPetForFamily: (familyKey: string) => string
}

export function useSessionViews(deps: SessionViewsDeps) {
  const { sessionsByKey, selectedPet, petsById, multiPetEnabled, petScale, getPetForFamily } = deps
  const sessionList = computed(() => [...sessionsByKey.values()].sort((a, b) => {
    const priorityDelta = (STATE_PRIORITY[b.state] ?? 0) - (STATE_PRIORITY[a.state] ?? 0)
    if (priorityDelta !== 0) return priorityDelta
    const recencyDelta = b.lastSeenAt - a.lastSeenAt
    if (recencyDelta !== 0) return recencyDelta
    return SOURCE_LABEL_RANK[a.source] - SOURCE_LABEL_RANK[b.source]
  }))
  const sessions = computed(() => Object.fromEntries(sessionsByKey))

  // Unsorted on purpose so the hot path never pays for sessionList's full sort.
  const activeSessions = computed(() => [...sessionsByKey.values()].filter(session => session.state !== 'offline'))

  const hasQuotaCapableSessions = computed(
    () => activeSessions.value.some((session) => isQuotaCapableSource(session.source)),
  )

  const hasSuccessSessions = computed(() => {
    return activeSessions.value.some((s) => s.state === 'success')
  })

  // 路由指定的寵物可能已被移除。
  function resolveRoutedPet(routedPetId: string | undefined, fallback: () => string): string {
    return routedPetId && petsById.value.has(routedPetId) ? routedPetId : fallback()
  }

  const familyLines = computed(() => summarizeFamilies(sessionsByKey.values()).map((family) => {
    const top = family.top
    const variants = FAMILY_SOURCES[family.key]
      .filter((source) => family.sources.has(source))
      .map((source) => (isDesktopSource(source) ? 'Desktop' : 'CLI'))
    return {
      key: family.key,
      label: family.label,
      variants,
      state: top.state,
      project: top.project,
      since: stateSince(top),
      petId: resolveRoutedPet(top.routedPetId, () => getPetForFamily(family.key)),
      sessionKey: top.key,
    }
  }))

  const isMultiPet = computed(() => multiPetEnabled.value && familyLines.value.length > 1)

  const scaledW = computed(() => petWindowWidth(familyLines.value.length, isMultiPet.value, petScale.value))
  const scaledH = computed(() => {
    // Bubbles and tooltip headroom must never resize the window: a resize repositions/animates it.
    return petWindowHeight(familyLines.value.length, isMultiPet.value, petScale.value)
  })

  const highestPrioritySession = computed<AgentSession | null>(() => mostUrgentSession(sessionsByKey.values()))

  const currentStateSince = computed(() => highestPrioritySession.value ? stateSince(highestPrioritySession.value) : undefined)

  const currentState = computed<AgentState>(() => {
    return highestPrioritySession.value?.state ?? 'offline'
  })

  const currentSource = computed(() => {
    return highestPrioritySession.value?.source ?? null
  })

  const currentFamilyKey = computed<AgentFamilyKey | null>(() => {
    const source = currentSource.value
    return source ? familyOfSource(source) : null
  })

  const activePetId = computed(() => resolveRoutedPet(highestPrioritySession.value?.routedPetId, () => {
    if (!multiPetEnabled.value) return selectedPet.value
    return currentFamilyKey.value ? getPetForFamily(currentFamilyKey.value) : selectedPet.value
  }))

  const activityText = computed<string | null>(() => {
    const s = highestPrioritySession.value
    if (!s || s.state !== 'tool-running' || !s.toolName) return null
    return s.toolName
  })

  // Codex / Claude can only report a permission wait; every such session is listed so the user sees how many are blocked.
  const permissionNoticeItems = computed(() => {
    const waiting: AgentSession[] = []
    for (const session of sessionsByKey.values()) {
      if (
        session.state === 'waiting-permission'
        && session.permissionNotice?.responseMode === 'external_only'
        && !session.noticeDismissed
      ) waiting.push(session)
    }
    return waiting.sort(compareAttention).map((session) => {
      const family = familyOfSource(session.source)
      return {
        key: session.key,
        source: family ? AGENT_FAMILY_REGISTRY[family].label : session.source,
        project: session.project ?? '',
        desktop: isDesktopSource(session.source),
        sessionKey: session.key,
      }
    })
  })

  const permissionNotice = computed(() => {
    const items = permissionNoticeItems.value
    const first = items[0]
    if (!first) return null
    const multiple = items.length > 1
    return {
      title: multiple
        ? t('permission.noticeTitleMulti', { count: items.length })
        : t('permission.noticeTitle', { source: first.source, project: first.project || t('projectUnknown') }),
      detail: multiple
        ? t('permission.noticeExternalOnly')
        : first.desktop
          ? t('permission.noticeWhereApp', { source: first.source })
          : t('returnToTerminal'),
      items,
    }
  })

  function dismissPermissionNotice(): void {
    for (const item of permissionNoticeItems.value) {
      const session = sessionsByKey.get(item.key)
      if (session) session.noticeDismissed = true
    }
  }

  return {
    sessionList,
    sessions,
    activeSessions,
    hasQuotaCapableSessions,
    hasSuccessSessions,
    familyLines,
    isMultiPet,
    scaledW,
    scaledH,
    highestPrioritySession,
    currentStateSince,
    currentState,
    activePetId,
    activityText,
    permissionNotice,
    dismissPermissionNotice,
  }
}
