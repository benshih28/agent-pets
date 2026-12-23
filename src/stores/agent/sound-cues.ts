import type { SoundCue } from '#shared/types/sound.ts'

export type CueSink = (cue: SoundCue) => void

/** store 只說「這件事該出聲」；播不播（視窗、偏好、節流）由唯一的接收端決定。 */
export function useSoundCues() {
  let sink: CueSink | null = null

  function emitCue(cue: SoundCue | null): void {
    if (cue) sink?.(cue)
  }

  function onCue(next: CueSink): () => void {
    sink = next
    return () => {
      if (sink === next) sink = null
    }
  }

  return { emitCue, onCue }
}
