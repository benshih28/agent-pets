import test from 'node:test'
import assert from 'node:assert/strict'
import { filterHostSkills, groupHostSkills, locationLabel, readHostCatalog } from './plugin/ui/host-catalog.js'

const location = (directory, path, agents = []) => ({ directory, path, agents })
const alias = (agent, name) => ({ agent, name })

test('keeps one row with all locations and never merges distinct same-named skills', () => {
  const { skills } = readHostCatalog({
    skills: [
      { name: 'review', description: null, locations: [
        location('~/.agents/skills', 'review', [alias('codex', 'review'), alias('opencode', 'review')]),
        location('~/.claude/skills', 'review-alias', [alias('claude', 'review-alias'), alias('opencode', 'review')]),
      ] },
      { name: 'review', description: 'Independent copy', locations: [
        location('$CODEX_HOME/skills', 'teams/review', [alias('codex', 'review')]),
      ] },
    ],
    unread: [],
    truncated: false,
  })
  assert.equal(skills.length, 2)
  assert.equal(skills[0].places.length, 2)
  assert.deepEqual(skills[0].agents, ['codex', 'opencode', 'claude'])
  assert.equal(skills[0].description, '')
  assert.deepEqual(skills[0].places[1].aliases[0], alias('claude', 'review-alias'))
  assert.deepEqual(filterHostSkills(skills, 'opencode', 'REVIEW-ALIAS'), { total: 1, matches: [skills[0]] })
  assert.deepEqual(filterHostSkills(skills, 'codex', 'teams/review'), { total: 2, matches: [skills[1]] })
})

test('keeps unclassified skills visible and reports unread roots and truncation independently', () => {
  const result = readHostCatalog({
    skills: [{ name: 'unclassified', description: '<b>fixture</b>', locations: [
      location('~/.agents/skills', 'unknown', [alias('future-agent', 'not an exposed label')]),
    ] }],
    unread: [location('~/.claude/skills', ''), location('$CODEX_HOME/skills', 'broken')],
    truncated: true,
  })
  assert.deepEqual(result.skills[0].agents, [])
  assert.deepEqual(result.skills[0].places[0].aliases, [])
  assert.deepEqual(result.unread, ['~/.claude/skills', '$CODEX_HOME/skills/broken'])
  assert.equal(result.truncated, true)
  assert.equal(filterHostSkills(result.skills, '', '<b>fixture</b>').matches.length, 1)
  assert.equal(filterHostSkills(result.skills, 'claude', '').matches.length, 0)
})

test('normalizes display-only controls and rejects a malformed snapshot instead of showing empty', () => {
  const result = readHostCatalog({
    skills: [{ name: 'a\u202eb', description: 'note\x00', locations: [
      location('~/.agents/skills', 'sub/\u200freview', [alias('codex', 'r\x01eview')]),
    ] }],
    unread: [],
    truncated: false,
  })
  assert.equal(result.skills[0].name, 'ab')
  assert.equal(result.skills[0].description, 'note')
  assert.equal(result.skills[0].places[0].path, '~/.agents/skills/sub/review')
  assert.equal(result.skills[0].places[0].aliases[0].name, 'review')
  assert.equal(locationLabel(location('~/.agents/skills', '')), '~/.agents/skills')
  assert.throws(() => readHostCatalog({ skills: [] }), /invalid_result/)
})

test('groups by tool support with each physical skill in one category', () => {
  const { skills } = readHostCatalog({
    skills: [
      { name: 'review', description: null, locations: [location('~/.codex/skills', 'review', [alias('codex', 'review')])] },
      { name: 'legacy', description: null, locations: [location('~/.codex/skills', 'legacy')] },
      { name: 'review', description: null, locations: [
        location('~/.agents/skills', 'review', [alias('codex', 'review'), alias('opencode', 'review')]),
        location('~/.claude/skills', 'review-copy', [alias('claude', 'review-copy')]),
      ] },
      { name: 'search', description: null, locations: [location('~/.gemini/skills', 'search', [alias('gemini', 'search')])] },
    ],
    unread: [],
    truncated: false,
  })
  assert.deepEqual(groupHostSkills(skills), [
    ['multi', [skills[2]]], ['codex', [skills[0]]], ['gemini', [skills[3]]], ['unclassified', [skills[1]]],
  ])
  const { matches } = filterHostSkills(skills, 'codex', 'review')
  assert.deepEqual(groupHostSkills(matches), [['multi', [skills[2]]], ['codex', [skills[0]]]])
})

test('regroups skills by enabled tools and keeps only originally unclassified skills when all are hidden', () => {
  const { skills } = readHostCatalog({
    skills: [
      { name: 'release', description: null, locations: [
        location('~/.agents/skills', 'release', [alias('codex', 'release'), alias('opencode', 'publish')]),
      ] },
      { name: 'standalone', description: null, locations: [
        location('~/.config/opencode/skills', 'standalone', [alias('opencode', 'standalone')]),
      ] },
      { name: 'legacy', description: null, locations: [location('~/.codex/skills', 'legacy')] },
    ],
    unread: [],
    truncated: false,
  })
  const hidden = new Set(['opencode'])
  const { matches, total } = filterHostSkills(skills, '', '', hidden)
  assert.equal(total, 2)
  const codexSkill = { ...skills[0], agents: ['codex'] }
  assert.deepEqual(groupHostSkills(matches), [['codex', [codexSkill]], ['unclassified', [skills[2]]]])
  assert.deepEqual(filterHostSkills(skills, '', 'publish', hidden).matches, [])
  assert.deepEqual(filterHostSkills(skills, '', 'release', hidden).matches, [codexSkill])
  assert.deepEqual(filterHostSkills(skills, 'opencode', '', hidden).matches, [])

  const allHidden = new Set(['codex', 'claude', 'gemini', 'opencode'])
  assert.deepEqual(groupHostSkills(filterHostSkills(skills, '', '', allHidden).matches), [['unclassified', [skills[2]]]])
  assert.deepEqual(filterHostSkills(skills, '', '').matches, skills)
  assert.deepEqual(skills[0].agents, ['codex', 'opencode'])
})
