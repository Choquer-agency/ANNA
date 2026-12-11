import { unlinkSync, realpathSync } from 'fs'
import { dirname, resolve } from 'path'
import type { Session } from '../shared/types'
import { isAudioExpired } from '../shared/audio-retention'

/** Only remove finished dictation audio inside Anna's audio directory. */
export function pruneDictationAudio(options: {
  directory: string
  sessions: Session[]
  clearAudioPath: (id: string) => void
  now?: number
}): { removed: number; errors: number } {
  let removed = 0
  let errors = 0
  for (const session of options.sessions) {
    if (!session.audio_path || !['completed', 'failed'].includes(session.status) || !isAudioExpired(session.created_at, options.now)) continue
    try {
      const path = resolve(session.audio_path)
      if (dirname(path) !== resolve(options.directory)) continue
      // Refuse paths whose parent resolves outside the app's audio directory.
      if (realpathSync(dirname(path)) !== realpathSync(options.directory)) continue
      try { unlinkSync(path) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      options.clearAudioPath(session.id)
      removed++
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        options.clearAudioPath(session.id)
        removed++
      } else {
        errors++
        console.warn('[audio-retention] Could not remove audio for session', session.id, error)
      }
    }
  }
  return { removed, errors }
}
