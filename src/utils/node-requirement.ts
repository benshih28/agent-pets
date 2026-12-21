import pkg from '../../package.json' with { type: 'json' }

export const NODE_RANGE: string = pkg.engines.node

/** `^24.24.0 || >=26.15.1` -> `24.24.0+ / 26.15.1+` */
export function nodeFloorList(range: string = NODE_RANGE): string {
  return range.split('||').map(alternative => `${/\d+\.\d+\.\d+/.exec(alternative)?.[0]}+`).join(' / ')
}
