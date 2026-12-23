import { diffPanelThemeProperties } from '#src/utils/panel-theme-css.ts'

/** 把主題屬性差異套到根元素：一幀一次，只動自己寫過的屬性。 */
export function createRootStyleApplier() {
  const applied = new Map<string, string>()
  let frame = 0

  function cancel(): void {
    if (frame) cancelAnimationFrame(frame)
  }

  function schedule(
    properties: ReadonlyMap<string, string>,
    mark: (element: HTMLElement) => void,
    stale: () => boolean = () => false,
  ): void {
    cancel()
    frame = requestAnimationFrame(() => {
      frame = 0
      const element = document.documentElement
      if (stale()) return
      const { remove, set } = diffPanelThemeProperties(applied, properties)
      for (const name of remove) {
        element.style.removeProperty(name)
        applied.delete(name)
      }
      for (const [name, value] of set) {
        element.style.setProperty(name, value)
        applied.set(name, value)
      }
      mark(element)
    })
  }

  function clear(): void {
    for (const name of applied.keys()) document.documentElement.style.removeProperty(name)
    applied.clear()
  }

  return { schedule, cancel, clear }
}
