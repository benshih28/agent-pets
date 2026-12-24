import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { createRenderer, type App, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'

Object.assign(globalThis, {
  document: { documentElement: {}, body: {}, activeElement: null, hidden: false, addEventListener() {}, removeEventListener() {}, hasFocus: () => true },
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  window: globalThis,
  HTMLElement: class {},
  Document: class {},
  ShadowRoot: class {},
  MutationObserver: class { observe() {} },
  getComputedStyle: () => ({}),
  cancelAnimationFrame: clearTimeout,
  addEventListener() {},
  removeEventListener() {},
})

// 測試直接載入 .vue 的 script 與 template（略過樣式），掛在不需要 DOM 的假節點上。
registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.vue')) return nextLoad(url, context)
    const { descriptor } = parse(readFileSync(fileURLToPath(url), 'utf8'), { filename: fileURLToPath(url) })
    const compiled = compileScript(descriptor, { id: 'test', inlineTemplate: true })
    const source = ts.transpileModule(compiled.content, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, verbatimModuleSyntax: true },
    }).outputText
    return { format: 'module', source, shortCircuit: true }
  },
})

export interface FakeNode {
  type: string
  text: string
  props: Record<string, unknown>
  children: FakeNode[]
  parent: FakeNode | null
  listeners: Map<string, ((event: unknown) => void)[]>
  value: unknown
  style: Record<string, string>
  readonly options: (FakeNode & { selected?: boolean })[]
}

// 其餘 DOM 成員只在執行時給 Vue 用，型別上不列出。
function node(type: string, text = ''): FakeNode {
  const members = {
    type, text, props: {}, children: [], parent: null, listeners: new Map(),
    value: '', style: {},
    addEventListener(name: string, listener: (event: unknown) => void) {
      self.listeners.set(name, [...(self.listeners.get(name) ?? []), listener])
    },
    removeEventListener() {},
    setAttribute() {},
    classList: { add() {}, remove() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    focus() {},
    getRootNode: () => ({ activeElement: null }),
    get options() { return findAll(self, child => child.type === 'option') },
  }
  const self: FakeNode = members
  return self
}

const { createApp } = createRenderer<FakeNode, FakeNode>({
  createElement: type => node(type),
  createText: text => node('#text', text),
  createComment: () => node('#comment'),
  setText: (target, text) => { target.text = text },
  setElementText: (target, text) => { target.children = [node('#text', text)] },
  insert: (child, parent, anchor) => {
    // 和 DOM 一樣，已在樹上的節點是搬移。
    const previous = child.parent?.children
    if (previous) previous.splice(previous.indexOf(child), 1)
    child.parent = parent
    const at = anchor ? parent.children.indexOf(anchor) : -1
    if (at < 0) parent.children.push(child)
    else parent.children.splice(at, 0, child)
  },
  remove: child => {
    const siblings = child.parent?.children
    if (siblings) siblings.splice(siblings.indexOf(child), 1)
    child.parent = null
  },
  parentNode: child => child.parent,
  nextSibling: child => child.parent?.children[child.parent.children.indexOf(child) + 1] ?? null,
  querySelector: () => null,
  patchProp: (target, key, _previous, next) => {
    target.props[key] = next
    if (key === 'value') target.value = next
  },
})

export function findAll(root: FakeNode, match: (node: FakeNode) => boolean): FakeNode[] {
  return root.children.flatMap(child => [...(match(child) ? [child] : []), ...findAll(child, match)])
}

export function textOf(root: FakeNode): string {
  return root.type === '#text' ? root.text : root.children.map(textOf).join('')
}

export function fire(target: FakeNode, name: string, event: Record<string, unknown> = {}): void {
  const payload = { target, currentTarget: target, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...event }
  const handler = target.props[`on${name[0].toUpperCase()}${name.slice(1)}`] as ((event: unknown) => void) | ((event: unknown) => void)[] | undefined
  for (const listener of [...(target.listeners.get(name) ?? []), ...(Array.isArray(handler) ? handler : handler ? [handler] : [])]) listener(payload)
}

export function mountComponent(component: Component, props: Record<string, unknown> = {}, prepare?: (app: App<FakeNode>) => void) {
  const root = node('#root')
  const app = createApp(component, props)
  prepare?.(app)
  app.mount(root)
  return { root, unmount: () => app.unmount() }
}
