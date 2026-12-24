export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM：程序存在但不屬於我們；只有 ESRCH 才表示已結束。
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
