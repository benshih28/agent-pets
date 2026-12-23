/** 只有簽章與 IHDR 尺寸的假 PNG，給只讀檔頭的驗證用；要能解碼用 `panel-theme-fixtures.mts` 的 `png`。 */
export function pngHeader(width: number, height: number, length = 33): Uint8Array {
  const bytes = new Uint8Array(length)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(bytes.buffer).setUint32(16, width)
  new DataView(bytes.buffer).setUint32(20, height)
  return bytes
}
