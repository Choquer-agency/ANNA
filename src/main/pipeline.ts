import { app, clipboard, ipcMain } from 'electron'
import { syncSession } from './convex'
import { join } from 'path'
import { mkdirSync, writeFileSync, readFileSync, existsSync, statfsSync } from 'fs'
import { getPlatform } from './platform'
import { startRecording, stopRecording, getRecordingState, getRecordingDuration, setPcmChunkConsumer } from './audio'
import { resolveStreamingProvider } from './transcribe'
import { saveDictationAudio } from './dictation-storage'
import { StreamingCapture } from './transcribe/streaming-capture'
import { createSession, updateSession, getSessionById, getSnippets, getDictionaryEntries, getStyleProfileForApp, getSetting, setSetting, getSessions, getStats, getWeeklyStats } from './db'
import { isMeetingRecording } from './meetings'
import { syncWordCount } from './convex'
import { transcribe } from './transcribe'
import { processTranscript, processCommand } from './process'
import type { ActiveWindowInfo } from './platform'
import { getLangfuse } from './langfuse'
import { getSubscriptionStatus } from './subscription'
import {
  showRecordingIndicator,
  hideRecordingIndicator,
  repositionToActiveScreen,
  setupRecordingIndicatorIPC,
  sendStateChange,
  sendHotkeyInfo,
  sendMicrophoneInfo,
  sendLiveText
} from './recordingIndicator'
import { updateTrayRecordingState } from './tray'
import { trackMainEvent } from './analytics'
import { playDictationStart, playDictationStop } from './sounds'
import { getActiveVocabularyTerms, buildWhisperPrompt, buildClaudeVocabularyHint, applyVocabularyCorrections, buildKeytermArray } from './vocabulary'
import { scheduleCorrection } from './correctionTracker'

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ─── Fast path: skip Claude on short, clean utterances ─────────────────────
//
// For very short transcripts that don't contain fillers or dictation commands,
// Claude's cleanup is minimal (mostly capitalization) and the ~500ms-1s round
// trip is the dominant latency. Skip the LLM and apply lightweight cleanup.
//
// Disabled if the user sets `skip_short_processing` = 'false'.

const FILLER_PATTERN = /\b(um|uh|er+|hmm+|like|you know|basically|i mean)\b/i
const DICTATION_COMMAND_PATTERN = /\b(new line|new paragraph|delete that|scratch that|period|comma|question mark|exclamation|semicolon)\b/i
const SKIP_CLAUDE_MAX_WORDS = 5

function shouldSkipClaude(transcript: string): boolean {
  if (getSetting('skip_short_processing') === 'false') return false
  const trimmed = transcript.trim()
  if (!trimmed) return false
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length
  if (wordCount === 0 || wordCount > SKIP_CLAUDE_MAX_WORDS) return false
  if (FILLER_PATTERN.test(trimmed)) return false
  if (DICTATION_COMMAND_PATTERN.test(trimmed)) return false
  return true
}

/**
 * Lightweight, deterministic cleanup that runs in place of Claude on short
 * clean utterances: capitalize first letter, trim whitespace, normalize
 * doubled spaces. Intentionally does NOT add punctuation — adding a period
 * to "Hi there" might be wrong for chat or code-editor contexts.
 */
function quickClean(transcript: string): string {
  let s = transcript.trim().replace(/\s+/g, ' ')
  if (!s) return s
  s = s[0].toUpperCase() + s.slice(1)
  return s
}

function expandSnippets(text: string): string {
  const snippets = getSnippets()
  if (snippets.length === 0) return text
  let result = text
  for (const s of snippets) {
    const pattern = new RegExp(`\\b${escapeRegex(s.trigger)}\\b`, 'gi')
    result = result.replace(pattern, s.expansion)
  }
  return result
}

function applyDictionaryReplacements(text: string): string {
  const entries = getDictionaryEntries()
  if (entries.length === 0) return text
  const sorted = [...entries].sort((a, b) => b.phrase.length - a.phrase.length)
  let result = text
  for (const e of sorted) {
    const pattern = new RegExp(`\\b${escapeRegex(e.phrase)}\\b`, 'gi')
    result = result.replace(pattern, e.replacement)
  }
  return result
}

// Rolling buffer of recent dictation results for contextual accuracy.
// Kept small — extra context helps less than it costs in latency.
const recentDictations: Array<{ text: string; timestamp: number }> = []
const MAX_CONTEXT_ITEMS = 3
const MAX_CONTEXT_AGE_MS = 5 * 60 * 1000
const CONTEXT_MAX_ITEMS_RETURNED = 2
const CONTEXT_MAX_CHARS = 500

function getRecentContext(): string[] {
  const now = Date.now()
  while (recentDictations.length > 0 && now - recentDictations[0].timestamp > MAX_CONTEXT_AGE_MS) {
    recentDictations.shift()
  }
  const entries: string[] = []
  let totalChars = 0
  for (let i = recentDictations.length - 1; i >= 0 && entries.length < CONTEXT_MAX_ITEMS_RETURNED; i--) {
    const text = recentDictations[i].text
    if (totalChars + text.length > CONTEXT_MAX_CHARS) break
    entries.unshift(text)
    totalChars += text.length
  }
  return entries
}

// Keep only dictionary entries that plausibly match the transcript, to shrink the Claude prompt.
// Always include all entries when the dictionary is small.
function filterDictionaryForTranscript(
  entries: Array<{ phrase: string; replacement: string }>,
  transcript: string
): Array<{ phrase: string; replacement: string }> {
  if (entries.length <= 15) return entries
  const lower = transcript.toLowerCase()
  const relevant = entries.filter(e => {
    const words = e.phrase.toLowerCase().split(/\s+/).filter(w => w.length >= 3)
    if (words.length === 0) return true
    return words.some(w => lower.includes(w))
  })
  return relevant.length > 0 ? relevant.slice(0, 50) : entries.slice(0, 20)
}

const DEFAULT_TRIGGER_PHRASES = ['hey anna', 'anna']

function detectCommandMode(transcript: string): { isCommand: boolean; command: string } {
  if (getSetting('command_mode_enabled') === 'false') {
    return { isCommand: false, command: transcript }
  }

  const triggerSetting = getSetting('command_trigger_phrases')
  const phrases = triggerSetting
    ? JSON.parse(triggerSetting) as string[]
    : DEFAULT_TRIGGER_PHRASES

  // Sort longest-first so "hey anna" matches before "anna"
  const sorted = [...phrases].sort((a, b) => b.length - a.length)
  const lower = transcript.toLowerCase().trimStart()

  for (const phrase of sorted) {
    if (lower.startsWith(phrase.toLowerCase())) {
      const remainder = transcript
        .slice(transcript.toLowerCase().indexOf(phrase.toLowerCase()) + phrase.length)
        .replace(/^[,.\s]+/, '')
        .trim()
      if (remainder.length > 0) {
        return { isCommand: true, command: remainder }
      }
    }
  }
  return { isCommand: false, command: transcript }
}

let mainWindowRef: Electron.BrowserWindow | null = null

export function setPipelineMainWindow(win: Electron.BrowserWindow | null): void {
  mainWindowRef = win
}

function sendStatus(status: string, data?: Record<string, unknown>): void {
  mainWindowRef?.webContents.send('pipeline:status', { status, ...data })
}

function sendComplete(sessionId: string, extra?: Record<string, unknown>): void {
  mainWindowRef?.webContents.send('pipeline:complete', { sessionId, ...extra })
}

function sendError(error: string): void {
  mainWindowRef?.webContents.send('pipeline:error', { error })
}

function getCurrentPage(): Promise<string> {
  return new Promise((resolve) => {
    if (!mainWindowRef) { resolve(''); return }
    const timeout = setTimeout(() => resolve(''), 500)
    ipcMain.once('app:current-page-response', (_event, page: string) => {
      clearTimeout(timeout)
      resolve(page)
    })
    mainWindowRef.webContents.send('app:get-current-page')
  })
}

let repositionInterval: ReturnType<typeof setInterval> | null = null
let selectionPollInterval: ReturnType<typeof setInterval> | null = null
let collectedSelections: string[] = []
let indicatorIPCSetup = false
let cachedActiveWindow: ActiveWindowInfo | null = null
let cachedClipboardContext: string | null = null

// Buffer held temporarily when user cancels (for undo)
let cancelledWavBuffer: Buffer | null = null
let cancelledActiveWindow: ActiveWindowInfo | null = null
let cancelledDurationMs = 0
let cancelUndoTimeout: ReturnType<typeof setTimeout> | null = null

// Live streaming session — opened at recording start when a streaming-capable
// provider is configured (e.g. Deepgram). Receives PCM chunks live via
// setPcmChunkConsumer(); finalized on recording stop to get the transcript.
let streamingSession: StreamingCapture | null = null
let streamingProviderId: string | null = null
let recordingMaxDurationTimeout: ReturnType<typeof setTimeout> | null = null
let recordingWarningTimeout: ReturnType<typeof setTimeout> | null = null
let microphoneStarting = false
let microphoneAttempt = 0

// Warn 30 seconds before the 15-minute recording limit.
const MAX_RECORDING_DURATION_MS = 900_000
const RECORDING_WARNING_MS = MAX_RECORDING_DURATION_MS - 30_000
// Processing timeout (3 minutes)
const PROCESSING_TIMEOUT_MS = 180_000
// "Taking longer" notice threshold
const SLOW_PROCESSING_MS = 15_000


export async function retrySession(sessionId: string, customPrompt?: string): Promise<void> {
  trackMainEvent('dictation_retried')
  const session = getSessionById(sessionId)
  if (!session) throw new Error('Session not found')
  if (!session.audio_path || !existsSync(session.audio_path)) {
    throw new Error('Audio file not found')
  }

  const wavBuffer = readFileSync(session.audio_path)

  const trace = getLangfuse()?.trace({
    name: 'dictation-session',
    sessionId,
    metadata: {
      appName: session.app_name,
      windowTitle: session.window_title,
      retry: true
    }
  })

  try {
    updateSession(sessionId, { status: 'retrying', error: null })
    sendStatus('transcribing', { sessionId })

    const language = getSetting('language') ?? 'auto'
    const vocabTerms = getActiveVocabularyTerms(session.app_name, session.app_bundle_id)
    const whisperPrompt = buildWhisperPrompt(vocabTerms)
    const retryKeyterms = buildKeytermArray(vocabTerms, 100)
    const rawTranscript = await transcribe(wavBuffer, language, trace, whisperPrompt || undefined, retryKeyterms)
    trace?.update({ input: rawTranscript })
    updateSession(sessionId, { raw_transcript: rawTranscript })

    if (!rawTranscript.trim()) {
      updateSession(sessionId, { status: 'completed', processed_transcript: '' })
      trace?.update({ metadata: { status: 'completed', emptyTranscript: true } })
      sendComplete(sessionId)
      return
    }

    const expanded = expandSnippets(rawTranscript)
    const styleProfile = getStyleProfileForApp(session.app_name ?? null, session.app_bundle_id ?? null)
    const claudeVocabHint = buildClaudeVocabularyHint(vocabTerms)

    // Build dictionary hint for Claude — filter against this transcript to shrink the prompt.
    const dictEntries = getDictionaryEntries()
    const relevantDict = filterDictionaryForTranscript(dictEntries, rawTranscript)
    const dictHint = relevantDict.length > 0
      ? relevantDict.map(e => `"${e.phrase}" → "${e.replacement}"`).join(', ')
      : undefined

    const recentContext = getRecentContext()

    sendStatus('processing', { sessionId })
    const processed = await processTranscript(expanded, {
      appName: session.app_name ?? undefined,
      windowTitle: session.window_title ?? undefined
    }, styleProfile?.prompt_addendum, trace, customPrompt, language, claudeVocabHint || undefined, recentContext.length > 0 ? recentContext : undefined, dictHint)

    const vocabCorrected = applyVocabularyCorrections(processed, vocabTerms)
    const final = applyDictionaryReplacements(vocabCorrected)
    trace?.update({ output: final })
    const wordCount = final.split(/\s+/).filter(Boolean).length

    updateSession(sessionId, {
      processed_transcript: final,
      word_count: wordCount,
      status: 'completed'
    })

    trace?.update({ metadata: { status: 'completed', wordCount } })
    sendComplete(sessionId)

    const completedSession = getSessionById(sessionId)
    if (completedSession) {
      syncSession(completedSession).catch(() => {})
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    trace?.update({ metadata: { status: 'failed', error: errorMsg } })
    updateSession(sessionId, { status: 'failed', error: errorMsg })
    sendError(errorMsg)

    const failedSession = getSessionById(sessionId)
    if (failedSession) {
      syncSession(failedSession).catch(() => {})
    }
  }

  await getLangfuse()?.flushAsync()
}

function cleanupRecordingState(): void {
  updateTrayRecordingState(false)
  if (repositionInterval) {
    clearInterval(repositionInterval)
    repositionInterval = null
  }
  if (selectionPollInterval) {
    clearInterval(selectionPollInterval)
    selectionPollInterval = null
  }
  if (recordingMaxDurationTimeout) {
    clearTimeout(recordingMaxDurationTimeout)
    recordingMaxDurationTimeout = null
  }
  if (recordingWarningTimeout) {
    clearTimeout(recordingWarningTimeout)
    recordingWarningTimeout = null
  }
}

/**
 * Try to open a live streaming session. Best-effort — failure is silent and
 * the pipeline falls back to batch transcription on the buffered WAV.
 */
function tryStartStreamingSession(activeWin: ActiveWindowInfo | null, recordingStarted: Promise<number>): void {
  const provider = resolveStreamingProvider()
  if (!provider || !provider.startStream) return
  const language = getSetting('language') ?? 'auto'
  const vocabTerms = getActiveVocabularyTerms(activeWin?.appName, activeWin?.appId)
  const keyterms = provider.id === 'deepgram' && getSetting('deepgram_keyterms_enabled') !== 'true'
    ? []
    : buildKeytermArray(vocabTerms, 100)
  const capture = new StreamingCapture(async () => {
    const sampleRate = await recordingStarted
    if (streamingSession !== capture) throw new Error('Recording ended before streaming started')
    const session = await provider.startStream!({
      language,
      keyterms,
      sampleRate,
      onPartial: (text) => {
        if (streamingSession === capture) sendLiveText(text, 'partial')
      },
    })
    console.log(`[pipeline] Streaming session opened: ${provider.label} @ ${sampleRate}Hz, ${keyterms.length} keyterms`)
    return session
  })
  streamingSession = capture
  streamingProviderId = provider.id
  // Register immediately, before the microphone or network connection is ready.
  setPcmChunkConsumer((chunk) => capture.pushAudio(chunk))
}

function abortStreamingSession(): void {
  if (streamingSession) {
    try { streamingSession.abort() } catch { /* ignore */ }
    streamingSession = null
    streamingProviderId = null
  }
  setPcmChunkConsumer(null)
}

/**
 * Handle cancel: stop recording, discard, show cancelled state with undo option
 */
async function handleCancel(): Promise<void> {
  microphoneAttempt++
  microphoneStarting = false
  if (!getRecordingState()) {
    cleanupRecordingState()
    abortStreamingSession()
    sendStatus('idle')
    sendStateChange('idle')
    hideRecordingIndicator()
    await stopRecording()
    return
  }

  playDictationStop()
  cleanupRecordingState()
  abortStreamingSession()
  sendStatus('idle')

  console.time('[pipeline] stopRecording (cancel)')
  const wavBuffer = await stopRecording()
  console.timeEnd('[pipeline] stopRecording (cancel)')

  // Hold buffer for undo
  cancelledWavBuffer = wavBuffer
  cancelledActiveWindow = cachedActiveWindow
  cancelledDurationMs = getRecordingDuration()
  cachedActiveWindow = null
  cachedClipboardContext = null
  collectedSelections = []

  // Show cancelled state in indicator
  sendStateChange('cancelled')
  trackMainEvent('dictation_cancelled', { reason: 'user_cancel' })
  console.log('[pipeline] Recording cancelled (undo available)')

  // Auto-dismiss after 6 seconds
  if (cancelUndoTimeout) clearTimeout(cancelUndoTimeout)
  cancelUndoTimeout = setTimeout(() => {
    cancelledWavBuffer = null
    cancelledActiveWindow = null
    sendStateChange('idle')
    cancelUndoTimeout = null
  }, 6000)
}

/**
 * Handle undo cancel: run the normal pipeline with the saved buffer
 */
async function handleUndoCancel(): Promise<void> {
  if (!cancelledWavBuffer) return
  if (cancelUndoTimeout) {
    clearTimeout(cancelUndoTimeout)
    cancelUndoTimeout = null
  }

  const wavBuffer = cancelledWavBuffer
  const activeWin = cancelledActiveWindow
  const durationMs = cancelledDurationMs
  cancelledWavBuffer = null
  cancelledActiveWindow = null

  // Show processing state
  sendStateChange('processing')
  console.log('[pipeline] Undo cancel — processing recording')

  await runPipeline(wavBuffer, activeWin, durationMs, null)
}

/**
 * Core pipeline: transcribe, process, paste.
 * Used by both normal stop and undo-cancel flows.
 *
 * If `preTranscribed` is non-null, the transcribe step is skipped — used when
 * a live streaming session has already produced a final transcript by the time
 * recording stops. The wavBuffer is still saved (for retry/audio-file feature).
 */
async function runPipeline(
  wavBuffer: Buffer,
  activeWin: ActiveWindowInfo | null,
  durationMs: number,
  clipboardContext: string | null,
  preTranscribed?: string | null,
  stoppedAt?: number
): Promise<void> {
  const t0 = performance.now()

  // Check for empty recording
  if (wavBuffer.length <= 44) {
    console.log('[pipeline] Empty recording, skipping')
    trackMainEvent('dictation_cancelled', { reason: 'empty_recording' })
    sendStatus('idle')
    hideRecordingIndicator()
    return
  }
  if (wavBuffer.subarray(44).every((byte) => byte === 0)) {
    sendError('Your microphone recorded silence. Check microphone access and choose an input in Settings → General → Microphone.')
    hideRecordingIndicator()
    return
  }

  // Persistence errors happen before the network pipeline: handle them explicitly.
  let created: ReturnType<typeof createSession> | undefined
  try {
    created = createSession({
      app_name: activeWin?.appName ?? null,
      app_bundle_id: activeWin?.appId ?? null,
      window_title: activeWin?.title ?? null
    })
    updateSession(created.id, { duration_ms: durationMs })
    const saved = saveDictationAudio({
      directory: join(app.getPath('userData'), 'audio'), id: created.id,
      wav: wavBuffer, streamedTranscript: preTranscribed,
      update: fields => updateSession(created!.id, fields)
    })
    if (!saved.audioSaved) {
      // The transcript is already safe; complete visibly even without an audio attachment.
      const text = preTranscribed!
      updateSession(created.id, { status: 'completed', processed_transcript: text,
        word_count: text.trim().split(/\s+/).length, error: saved.warning })
      sendComplete(created.id)
      sendError(`${saved.warning} Your transcript is saved in History; copy it from there.`)
      hideRecordingIndicator()
      return
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (created) {
      try { updateSession(created.id, { status: 'failed', error: message }) } catch { /* disk may also prevent database writes */ }
    }
    sendError(message)
    hideRecordingIndicator()
    return
  }
  const session = created

  // Trace name and mode are updated after transcription when we know the mode
  console.time('[pipeline] langfuseTrace')
  const trace = getLangfuse()?.trace({
    name: 'dictation-session',
    sessionId: session.id,
    metadata: {
      appName: activeWin?.appName,
      windowTitle: activeWin?.title,
      durationMs
    }
  })
  console.timeEnd('[pipeline] langfuseTrace')

  // Start slow processing timer
  let slowNoticeTimeout: ReturnType<typeof setTimeout> | null = null
  const hideSlowNotice = getSetting('hide_slow_notice') === 'true'
  if (!hideSlowNotice) {
    slowNoticeTimeout = setTimeout(() => {
      sendStateChange('slow')
    }, SLOW_PROCESSING_MS)
  }

  // Wrap pipeline in a timeout
  const pipelinePromise = (async () => {
    try {
      // Transcribe
      sendStatus('transcribing', { sessionId: session.id })
      updateSession(session.id, { status: 'transcribing' })
      const language = getSetting('language') ?? 'auto'

      // Build vocabulary hints for Whisper
      const vocabTerms = getActiveVocabularyTerms(activeWin?.appName, activeWin?.appId)
      const whisperPrompt = buildWhisperPrompt(vocabTerms)
      if (whisperPrompt) console.log(`[pipeline] Whisper prompt hint: ${whisperPrompt.length} chars`)

      // Run DB reads and context prep in parallel with transcription — all needed for Claude step.
      const prepPromise = Promise.resolve().then(() => ({
        styleProfile: getStyleProfileForApp(activeWin?.appName ?? null, activeWin?.appId ?? null),
        dictEntries: getDictionaryEntries(),
        claudeVocabHint: buildClaudeVocabularyHint(vocabTerms),
        recentContext: getRecentContext()
      }))

      console.time('[pipeline] transcribe')
      const tTranscribe = performance.now()
      const batchKeyterms = buildKeytermArray(vocabTerms, 100)
      const transcribePromise: Promise<string> = preTranscribed != null
        ? Promise.resolve(preTranscribed)
        : transcribe(wavBuffer, language, trace, whisperPrompt || undefined, batchKeyterms)
      const [rawTranscript, prep] = await Promise.all([
        transcribePromise,
        prepPromise
      ])
      const transcribeMs = performance.now() - tTranscribe
      if (preTranscribed != null) {
        console.log(`[pipeline] Using streamed transcript (saved ~${transcribeMs.toFixed(0)}ms by overlapping with recording)`)
      }
      console.timeEnd('[pipeline] transcribe')
      console.log(`[pipeline] RAW: ${rawTranscript}`)
      trace?.update({ input: rawTranscript })
      updateSession(session.id, { raw_transcript: rawTranscript })

      if (!rawTranscript.trim()) {
        updateSession(session.id, { status: 'completed', processed_transcript: '' })
        trace?.update({ metadata: { status: 'completed', emptyTranscript: true } })
        sendComplete(session.id)
        return
      }

      // Detect command mode from trigger phrase
      const { isCommand, command: commandText } = detectCommandMode(rawTranscript)
      const mode = isCommand ? 'command' : 'dictation' as const
      updateSession(session.id, { mode })
      trace?.update({ metadata: { mode } })
      if (isCommand) {
        console.log('[pipeline] Command mode detected, trigger phrase matched')
      }

      let final: string
      let currentPage = ''

      let processMs = 0

      if (mode === 'command') {
        // Command mode: send to Claude as a task, skip snippets/dictionary
        sendStatus('processing', { sessionId: session.id, mode: 'command' })
        updateSession(session.id, { status: 'processing' })
        console.time('[pipeline] processCommand')
        const tProcess = performance.now()
        const currentPagePromise = mainWindowRef?.isFocused() ? getCurrentPage() : Promise.resolve('')
        const [commandResult, page] = await Promise.all([
          processCommand(commandText, activeWin, clipboardContext, trace, language),
          currentPagePromise
        ])
        final = commandResult
        currentPage = page
        processMs = performance.now() - tProcess
        console.timeEnd('[pipeline] processCommand')
        trace?.update({ output: final })
      } else {
        // Dictation mode: existing flow
        console.time('[pipeline] snippets+style')
        const expanded = expandSnippets(rawTranscript)
        const { styleProfile, dictEntries, claudeVocabHint, recentContext } = prep
        console.timeEnd('[pipeline] snippets+style')

        // Fast path: short clean utterances skip the LLM entirely.
        // Saves ~500ms-1s on the most common dictation case (a few words).
        const skipClaude = shouldSkipClaude(expanded)
        let processed: string
        let page = ''

        if (skipClaude) {
          console.log('[pipeline] Fast path: skipping Claude for short utterance')
          processed = quickClean(expanded)
          processMs = 0
          trace?.update({ metadata: { fastPath: true, mode: 'dictation' } })
          page = mainWindowRef?.isFocused() ? await getCurrentPage() : ''
          sendStatus('processing', { sessionId: session.id, fastPath: true })
          updateSession(session.id, { status: 'processing' })
        } else {
          sendStatus('processing', { sessionId: session.id })
          updateSession(session.id, { status: 'processing' })

          // Filter dictionary against the transcript so Claude only sees relevant entries.
          const relevantDict = filterDictionaryForTranscript(dictEntries, rawTranscript)
          const dictHint = relevantDict.length > 0
            ? relevantDict.map(e => `"${e.phrase}" → "${e.replacement}"`).join(', ')
            : undefined

          console.time('[pipeline] processTranscript')
          const tProcess = performance.now()
          const currentPagePromise = mainWindowRef?.isFocused() ? getCurrentPage() : Promise.resolve('')
          const [claudeOut, claudePage] = await Promise.all([
            processTranscript(
              expanded,
              activeWin,
              styleProfile?.prompt_addendum,
              trace,
              undefined,
              language,
              claudeVocabHint || undefined,
              recentContext.length > 0 ? recentContext : undefined,
              dictHint,
              (_delta, accumulated) => sendLiveText(accumulated, 'cleaned')
            ),
            currentPagePromise
          ])
          processed = claudeOut
          page = claudePage
          processMs = performance.now() - tProcess
          console.timeEnd('[pipeline] processTranscript')
          console.log(`[pipeline] CLAUDE: ${processed}`)
        }

        currentPage = page

        console.time('[pipeline] dictionaryReplace')
        const vocabCorrected = applyVocabularyCorrections(processed, vocabTerms)
        if (vocabCorrected !== processed) console.log(`[pipeline] VOCAB-FIX: ${vocabCorrected}`)
        final = applyDictionaryReplacements(vocabCorrected)
        if (final !== vocabCorrected) console.log(`[pipeline] DICT-FIX: ${final}`)
        trace?.update({ output: final })
        console.timeEnd('[pipeline] dictionaryReplace')
      }

      // Add to rolling context buffer for future dictations
      if (final.trim()) {
        recentDictations.push({ text: final, timestamp: Date.now() })
        if (recentDictations.length > MAX_CONTEXT_ITEMS) recentDictations.shift()
      }

      const wordCount = final.split(/\s+/).filter(Boolean).length

      updateSession(session.id, {
        processed_transcript: final,
        word_count: wordCount,
        status: 'completed'
      })

      // Play sound alongside paste (fire-and-forget, no await)
      playDictationStop()

      // Hide indicator BEFORE paste so Anna is not the frontmost app
      hideRecordingIndicator()

      console.time('[pipeline] injectText')
      if (currentPage === 'notes' && mainWindowRef?.isFocused()) {
        mainWindowRef.webContents.send('dictation:append-to-note', final)
      } else {
        const autoPaste = getSetting('auto_paste')
        if (autoPaste !== 'false') {
          const currentWin = await getPlatform().getActiveWindow()
          await getPlatform().injectText(final, currentWin?.appId)
          // Schedule background re-read to detect user corrections
          scheduleCorrection(session.id, final, currentWin?.appId ?? '', activeWin?.appName)
        }
      }
      console.timeEnd('[pipeline] injectText')

      // Include microphone shutdown and stream finalization in the user-visible wait.
      const totalMs = performance.now() - (stoppedAt ?? t0)
      trace?.update({ metadata: { status: 'completed', wordCount } })
      sendComplete(session.id, {
        timing: {
          transcribe: Math.round(transcribeMs),
          process: Math.round(processMs),
          total: Math.round(totalMs)
        }
      })
      console.log(`[pipeline] TOTAL: ${totalMs.toFixed(1)}ms (transcribe: ${transcribeMs.toFixed(1)}ms, process: ${processMs.toFixed(1)}ms)`)
      console.log('[pipeline] Complete:', session.id)

      // Analytics
      trackMainEvent(mode === 'command' ? 'command_completed' : 'dictation_completed', {
        duration_ms: durationMs,
        word_count: wordCount,
        app_context: activeWin?.appName,
        mode
      })

      if (!getSetting('first_dictation_tracked')) {
        trackMainEvent('first_dictation_completed')
        setSetting('first_dictation_tracked', 'true')
      }

      const totalSessions = getSessions().length
      const milestones = [10, 50, 100, 500, 1000]
      for (const m of milestones) {
        if (totalSessions === m) {
          trackMainEvent('milestone_reached', { milestone: String(m) })
          break
        }
      }

      // Sync word count to Convex (fire-and-forget)
      syncWordCount(wordCount).catch(() => {})

      // Check if user just crossed a limit threshold (post-dictation)
      try {
        const sub = getSubscriptionStatus()
        if (sub.planId === 'free') {
          const weekly = getWeeklyStats()
          if (weekly.isLimitReached) {
            // User just crossed the limit — next dictation will be blocked
            mainWindowRef?.webContents.send('paywall:limit-reached-next', {
              wordCount: weekly.weeklyWords,
              wordLimit: weekly.wordLimit,
              periodResetsAt: weekly.periodResetsAt,
            })
          } else if (weekly.wordsRemaining <= weekly.wordLimit * 0.05) {
            mainWindowRef?.webContents.send('paywall:almost-done', {
              wordCount: weekly.weeklyWords,
              wordLimit: weekly.wordLimit,
              wordsRemaining: weekly.wordsRemaining,
              periodResetsAt: weekly.periodResetsAt,
            })
          } else if (weekly.wordsRemaining <= weekly.wordLimit * 0.2) {
            mainWindowRef?.webContents.send('paywall:approaching-limit', {
              wordCount: weekly.weeklyWords,
              wordLimit: weekly.wordLimit,
              wordsRemaining: weekly.wordsRemaining,
              periodResetsAt: weekly.periodResetsAt,
            })
          }
        }
      } catch {
        // Non-critical — don't fail the pipeline
      }

      const completedSession = getSessionById(session.id)
      if (completedSession) {
        syncSession(completedSession).catch(() => {})
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      console.error(`[pipeline] TOTAL (failed): ${(performance.now() - t0).toFixed(1)}ms`)
      console.error('[pipeline] Error:', errorMsg)
      trace?.update({ metadata: { status: 'failed', error: errorMsg } })
      updateSession(session.id, { status: 'failed', error: errorMsg })
      sendError(errorMsg)
      trackMainEvent('dictation_error', { error_type: errorMsg })

      const failedSession = getSessionById(session.id)
      if (failedSession) {
        syncSession(failedSession).catch(() => {})
      }
    }
  })()

  // Timeout wrapper
  const timeoutPromise = new Promise<void>((_, reject) => {
    setTimeout(() => reject(new Error('Processing timed out')), PROCESSING_TIMEOUT_MS)
  })

  try {
    await Promise.race([pipelinePromise, timeoutPromise])
  } catch (err) {
    if (err instanceof Error && err.message === 'Processing timed out') {
      console.error('[pipeline] Processing timed out after 3 minutes')
      updateSession(session.id, { status: 'failed', error: 'Processing timed out — please retry' })
      sendError('Processing timed out')
      trackMainEvent('dictation_error', { error_type: 'timeout' })
    } else {
      const errorMsg = err instanceof Error ? err.message : String(err)
      console.error('[pipeline] Unexpected error:', errorMsg)
      updateSession(session.id, { status: 'failed', error: errorMsg })
      sendError(errorMsg)
      trackMainEvent('dictation_error', { error_type: errorMsg })
    }
  } finally {
    if (slowNoticeTimeout) clearTimeout(slowNoticeTimeout)
    // Hide indicator immediately
    hideRecordingIndicator()
    await getLangfuse()?.flushAsync()
  }
}

export async function handleHotkeyToggle(): Promise<void> {
  if (isMeetingRecording()) return
  if (microphoneStarting) { await handleCancel(); return }
  if (getRecordingState()) {
    const stoppedAt = performance.now()
    // Stop recording and run pipeline
    // Final capture with Cmd+C fallback, targeting the app that was active during recording
    const freshSelectedText = await getPlatform().getSelectedText(true, cachedActiveWindow?.appId)
    if (freshSelectedText && !collectedSelections.includes(freshSelectedText)) {
      collectedSelections.push(freshSelectedText)
    }
    const activeWin = cachedActiveWindow
    // Use collected selections if any, otherwise fall back to clipboard
    const clipboardCtx = collectedSelections.length > 0
      ? collectedSelections.join('\n\n---\n\n')
      : cachedClipboardContext
    cachedActiveWindow = null
    cachedClipboardContext = null
    collectedSelections = []
    const durationMs = getRecordingDuration()

    cleanupRecordingState()

    // Show processing state in indicator (keep visible)
    sendStateChange('processing')
    sendStatus('stopping')

    console.time('[pipeline] stopRecording')
    const wavBuffer = await stopRecording()
    console.timeEnd('[pipeline] stopRecording')

    // Stop forwarding chunks to the stream (recording is over).
    setPcmChunkConsumer(null)

    // If a streaming session was active, await its final transcript instead
    // of running batch transcription on the buffered WAV.
    let streamedTranscript: string | null = null
    if (streamingSession) {
      console.time('[pipeline] streamFinish')
      try {
        streamedTranscript = await streamingSession.finish()
        console.log(`[pipeline] Streamed transcript (${streamingProviderId}): ${streamedTranscript}`)
      } catch (err) {
        console.warn('[pipeline] Streaming finish failed, falling back to batch:', err)
        streamedTranscript = null
      } finally {
        streamingSession = null
        streamingProviderId = null
      }
      console.timeEnd('[pipeline] streamFinish')
    }

    await runPipeline(wavBuffer, activeWin, durationMs, clipboardCtx, streamedTranscript, stoppedAt)
  } else {
    // Paywall check — block recording if free user exceeds weekly word limit
    try {
      const sub = getSubscriptionStatus()
      if (sub.planId === 'free') {
        const weekly = getWeeklyStats()
        if (weekly.isLimitReached) {
          console.log('[pipeline] Free tier weekly word limit reached, showing paywall')
          mainWindowRef?.webContents.send('paywall:limit-reached', {
            wordCount: weekly.weeklyWords,
            wordLimit: weekly.wordLimit,
            periodResetsAt: weekly.periodResetsAt,
          })
          return
        }
        // Warn at 95% — "about one dictation left"
        if (weekly.wordsRemaining <= weekly.wordLimit * 0.05) {
          mainWindowRef?.webContents.send('paywall:almost-done', {
            wordCount: weekly.weeklyWords,
            wordLimit: weekly.wordLimit,
            wordsRemaining: weekly.wordsRemaining,
            periodResetsAt: weekly.periodResetsAt,
          })
        }
        // Warn at 80%
        else if (weekly.wordsRemaining <= weekly.wordLimit * 0.2) {
          mainWindowRef?.webContents.send('paywall:approaching-limit', {
            wordCount: weekly.weeklyWords,
            wordLimit: weekly.wordLimit,
            wordsRemaining: weekly.wordsRemaining,
            periodResetsAt: weekly.periodResetsAt,
          })
        }
      }
    } catch (err) {
      console.error('[pipeline] Paywall check error:', err)
      // Don't block recording on check failure
    }

    // Leave headroom for a full-length WAV and SQLite writes on this volume.
    try {
      const disk = statfsSync(app.getPath('userData'))
      if (disk.bavail * disk.bsize < 512 * 1024 * 1024) {
        sendError('Anna needs at least 512 MB of free disk space before recording. Free some space, then try again.')
        return
      }
    } catch (error) {
      sendError(`Cannot check recording storage: ${error instanceof Error ? error.message : String(error)}`)
      return
    }

    // Start recording
    if (!indicatorIPCSetup) {
      setupRecordingIndicatorIPC(
        () => handleHotkeyToggle(),
        () => handleCancel(),
        () => handleUndoCancel(),
        () => setSetting('hide_slow_notice', 'true')
      )
      indicatorIPCSetup = true
    }
    cachedActiveWindow = await getPlatform().getActiveWindow()
    // Capture any pre-existing selected text
    collectedSelections = []
    const initialSelection = await getPlatform().getSelectedText(true)
    if (initialSelection) {
      collectedSelections.push(initialSelection)
    }
    // Clipboard as last-resort fallback (only if no selections captured)
    cachedClipboardContext = clipboard.readText() || null

    // Poll for new selections every 1.5s during recording (native addon, no side effects)
    selectionPollInterval = setInterval(async () => {
      try {
        const text = await getPlatform().getSelectedText()
        if (text && !collectedSelections.includes(text)) {
          collectedSelections.push(text)
          console.log(`[pipeline] New selection captured (${collectedSelections.length} total, ${text.length} chars)`)
        }
      } catch { /* ignore */ }
    }, 1500)

    // Send hotkey info to indicator for tooltip display
    const hotkey = getSetting('hotkey') || 'Ctrl+Space'
    sendHotkeyInfo(hotkey)

    // Send microphone info on first dictation, or "Dictating with Anna" on subsequent
    const firstShown = getSetting('first_dictation_shown')
    if (!firstShown) {
      const micDevice = getSetting('microphone_device')
      const micName = micDevice && micDevice !== 'default' ? micDevice : 'System Default'
      sendMicrophoneInfo(micName)
      setSetting('first_dictation_shown', 'true')
    } else {
      sendMicrophoneInfo('__dictating__')
    }

    playDictationStart()
    const attempt = ++microphoneAttempt
    microphoneStarting = true
    const recordingStarted = startRecording()
    void recordingStarted.then(() => {
      if (attempt === microphoneAttempt) microphoneStarting = false
    }, () => {})
    void recordingStarted.catch(async (err) => {
      if (attempt !== microphoneAttempt) return
      microphoneStarting = false
      console.warn('[pipeline] Microphone startup failed:', err)
      cleanupRecordingState()
      abortStreamingSession()
      sendStatus('idle')
      sendStateChange('idle')
      hideRecordingIndicator()
      await stopRecording()
    })
    showRecordingIndicator()

    // Best-effort: open a streaming STT session in parallel with recording.
    // Failure is silent — we'll fall back to batch on the buffered WAV.
    tryStartStreamingSession(cachedActiveWindow, recordingStarted)

    // Warning at 14:30, leaving 30 seconds to wrap up.
    recordingWarningTimeout = setTimeout(() => {
      console.log('[pipeline] Recording approaching max duration, showing warning')
      recordingWarningTimeout = null
      sendStateChange('time-warning')
    }, RECORDING_WARNING_MS)

    // Auto-stop after 15 minutes.
    recordingMaxDurationTimeout = setTimeout(() => {
      console.log('[pipeline] Max recording duration reached (15 min), auto-stopping')
      recordingMaxDurationTimeout = null
      if (getRecordingState()) {
        handleHotkeyToggle().catch((err) => {
          console.error('[pipeline] Auto-stop failed:', err)
        })
      }
    }, MAX_RECORDING_DURATION_MS)
    sendStateChange('recording')
    updateTrayRecordingState(true)
    repositionInterval = setInterval(repositionToActiveScreen, 500)
    sendStatus('recording')
    trackMainEvent('dictation_started', { trigger: 'hotkey' })
    console.log('[pipeline] Recording started')
  }
}

/**
 * Mark stale processing sessions as failed on app startup.
 * Called once during app initialization.
 */
export function cleanupStaleSessions(): void {
  const sessions = getSessions()
  const fourMinutesAgo = Date.now() - 4 * 60 * 1000
  for (const s of sessions) {
    if (
      (s.status === 'processing' || s.status === 'transcribing' || s.status === 'retrying') &&
      new Date(s.created_at).getTime() < fourMinutesAgo
    ) {
      console.log(`[pipeline] Marking stale session ${s.id} as failed`)
      updateSession(s.id, { status: 'failed', error: 'Processing timed out — please retry' })
    }
  }
}
