import { mkdirSync, writeFileSync, renameSync } from 'fs'
import { join } from 'path'

export function saveDictationAudio(options: {
  directory: string
  id: string
  wav: Buffer
  streamedTranscript?: string | null
  update: (fields: { raw_transcript?: string; audio_path?: string }) => void
}): { audioSaved: boolean; warning?: string } {
  // Text is small and already available: preserve it before the larger audio write.
  if (options.streamedTranscript?.trim()) options.update({ raw_transcript: options.streamedTranscript })
  const path = join(options.directory, `${options.id}.wav`)
  try {
    mkdirSync(options.directory, { recursive: true })
    writeFileSync(path + '.tmp', options.wav, { mode: 0o600 })
    renameSync(path + '.tmp', path)
    options.update({ audio_path: path })
    return { audioSaved: true }
  } catch (error) {
    const full = (error as NodeJS.ErrnoException).code === 'ENOSPC'
    const warning = full ? 'Disk is full; audio could not be saved.' : `Audio could not be saved: ${error instanceof Error ? error.message : String(error)}`
    if (!options.streamedTranscript?.trim()) throw new Error(`${warning} No streaming transcript is available to recover.`)
    return { audioSaved: false, warning }
  }
}
