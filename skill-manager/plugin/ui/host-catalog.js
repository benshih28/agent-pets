import { displayText } from './catalog.js'

const text = value => displayText(value ?? '')

export const agentLabels = {
  codex: 'Codex',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
}

export function locationLabel({ directory, path }) {
  return [displayText(directory), displayText(path)].filter(Boolean).join('/')
}

export function readHostCatalog(result) {
  if (!Array.isArray(result?.skills) || !Array.isArray(result.unread) || typeof result.truncated !== 'boolean') {
    throw new Error('invalid_result')
  }
  return {
    skills: result.skills.map(({ name, description, locations }) => {
      const agents = new Set()
      const keywords = [name, description]
      const places = locations.map(location => {
        const path = locationLabel(location)
        const aliases = location.agents.filter(({ agent }) => Object.hasOwn(agentLabels, agent))
          .map(({ agent, name }) => ({ agent, name: displayText(name) }))
        keywords.push(path)
        for (const { agent } of aliases) agents.add(agent)
        return { path, aliases }
      })
      return {
        name: displayText(name),
        description: text(description),
        agents: [...agents],
        places,
        keywords: keywords.map(text).join('\n').toLowerCase(),
      }
    }),
    unread: result.unread.map(locationLabel),
    truncated: result.truncated,
  }
}

export function filterHostSkills(skills, agent, query, hiddenAgents = new Set()) {
  const term = query.trim().toLowerCase()
  const scoped = []
  for (const skill of skills) {
    const agents = skill.agents.filter(id => !hiddenAgents.has(id))
    if (!agents.length && skill.agents.length) continue
    if (agent && !agents.includes(agent)) continue
    scoped.push(agents.length === skill.agents.length ? skill : { ...skill, agents })
  }
  const matches = term ? scoped.filter(skill =>
    skill.keywords.includes(term) || skill.places.some(({ aliases }) => aliases.some(({ agent, name }) =>
      !hiddenAgents.has(agent) && (agentLabels[agent].toLowerCase().includes(term) || name.toLowerCase().includes(term)),
    )),
  ) : scoped
  return { total: scoped.length, matches }
}

export function groupHostSkills(skills) {
  const groups = new Map(['multi', ...Object.keys(agentLabels), 'unclassified'].map(id => [id, []]))
  for (const skill of skills) {
    const id = skill.agents.length > 1 ? 'multi' : skill.agents[0] ?? 'unclassified'
    groups.get(id).push(skill)
  }
  return [...groups].filter(([, entries]) => entries.length > 0)
}
