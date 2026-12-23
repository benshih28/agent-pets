import { t } from '#src/i18n.ts'

export function formatProject(project?: string): string {
  if (!project) return ''
  const parts = project.split(/[/\\]/)
  return parts[parts.length - 1] || project
}

// Backend window ids/labels vary by provider.
export function quotaWindowKind(id: string, label: string): 'session' | 'weekly' | 'other' {
  const identity = `${id} ${label}`.toLowerCase()
  if (identity.includes('session') || identity.includes('five_hour')) return 'session'
  if (identity.includes('weekly') || identity.includes('seven_day')) return 'weekly'
  return 'other'
}

export function quotaWindowLabel(id: string, label: string): string {
  const kind = quotaWindowKind(id, label)
  if (kind === 'session') return t('fiveHourLimit')
  return kind === 'weekly' ? t('weeklyLimit') : label
}

// Keep one decimal below 10%, where "0%" vs "0.4%" reads as empty vs nearly empty.
export function roundQuotaPercent(value: number): number {
  return value >= 10 ? Math.round(value) : Math.round(value * 10) / 10
}
