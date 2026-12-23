// 型別檢查用：實際內容由 sfc-mount.mts 編譯。
declare module '*.vue' {
  import type { Component } from 'vue'
  const component: Component
  export default component
}
