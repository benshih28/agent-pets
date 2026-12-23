import * as path from 'node:path'

/** `target` 在 `root` 內時的相對路徑（同一個目錄是空字串），否則 null。`..foo` 是合法的子目錄名。 */
export function relativeInside(root: string, target: string, pathApi: Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'> = path): string | null {
  const relative = pathApi.relative(root, target)
  return relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative) ? null : relative
}

export function isPathInside(root: string, target: string): boolean {
  return relativeInside(root, target) !== null
}
