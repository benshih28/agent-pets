import { createQuotaService } from './quota/service.ts'
import { QUOTA_SOURCES } from './quota/sources.ts'

const quotaService = createQuotaService({ sources: Object.values(QUOTA_SOURCES), now: () => Date.now() })

export const getQuotaUsage = quotaService.getUsage
