/** Dictation audio is temporary; transcripts have no automatic expiry. */
export const AUDIO_RETENTION_MS = 3 * 24 * 60 * 60 * 1000

export function isAudioExpired(createdAt: string, now = Date.now()): boolean {
  // SQLite timestamps are UTC without an explicit suffix.
  const timestamp = Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/i.test(createdAt) ? createdAt : createdAt + 'Z')
  return Number.isFinite(timestamp) && now - timestamp >= AUDIO_RETENTION_MS
}

export function canUseSessionAudio(session: { created_at: string; audio_path: string | null }, now = Date.now()): boolean {
  return Boolean(session.audio_path) && !isAudioExpired(session.created_at, now)
}
