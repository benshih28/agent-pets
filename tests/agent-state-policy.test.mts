import assert from 'node:assert/strict'
import test from 'node:test'
import { AGENT_STATES, isAttentionState, isLiveState, isNotifiableState, isRunningState, isWaitingState } from '#shared/types/agent.ts'
import { HISTORY_TERMINAL_STATES } from '#shared/types/history.ts'

// 分類由狀態表推導；這裡用字面值把既有的成員釘住，改表時才看得出哪些行為會跟著變。
test('state groups derived from the policy table keep their members', () => {
  const members = (matches: (state: string) => boolean) => AGENT_STATES.filter(matches).sort()
  assert.deepEqual(members(isRunningState), ['thinking', 'tool-running'])
  assert.deepEqual(members(isWaitingState), ['waiting-input', 'waiting-permission'])
  assert.deepEqual(members(isLiveState), ['thinking', 'tool-running', 'waiting-input', 'waiting-permission'])
  assert.deepEqual(members(isAttentionState), ['error', 'waiting-input', 'waiting-permission'])
  assert.deepEqual(members(isNotifiableState), ['error', 'success', 'waiting-input', 'waiting-permission'])
  assert.deepEqual([...HISTORY_TERMINAL_STATES].sort(), ['error', 'offline', 'success'])
  for (const matches of [isRunningState, isWaitingState, isLiveState, isAttentionState, isNotifiableState]) assert.equal(matches('constructor'), false)
})
