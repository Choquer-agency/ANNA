import WebSocket from 'ws'

export interface LiveWord { word: string; start: number; end: number; speaker?: number; confidence?: number }
export interface LiveEvent {
  // Deepgram speech_final is distinct from UtteranceEnd.
  type: 'interim' | 'final' | 'utterance-end'
  text: string
  words: LiveWord[]
  speechFinal: boolean
  receivedAt: number
}
export function parseLiveMessage(payload: any, receivedAt = Date.now()): LiveEvent | null {
  if (!payload || typeof payload !== 'object') return null
  if (payload.type === 'UtteranceEnd') return { type: 'utterance-end', text: '', words: [], speechFinal: false, receivedAt }
  if (payload.type !== 'Results') return null
  const alternative = payload.channel?.alternatives?.[0]
  if (!alternative || typeof alternative.transcript !== 'string') return null
  const words = (Array.isArray(alternative.words) ? alternative.words : []).filter((w: any) =>
    typeof w.word === 'string' && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end >= w.start)
  return { type: payload.is_final ? 'final' : 'interim', text: alternative.transcript, words, speechFinal: payload.speech_final === true, receivedAt }
}
export interface LiveSession { pushAudio(chunk: Buffer): void; close(): Promise<void>; abort(): void }
/** Dedicated long-running API; does not change dictation's finish-to-string session. */
export async function openLiveDeepgram(options: {
  authorization: () => Promise<string>; diarize: boolean; sampleRate: number
  onEvent: (event: LiveEvent) => void; onError: (error: Error) => void
}): Promise<LiveSession> {
  const authorization = await options.authorization()
  const params = new URLSearchParams({ model: 'nova-3', language: 'en', encoding: 'linear16',
    sample_rate: String(options.sampleRate), channels: '1', interim_results: 'true', smart_format: 'true', no_delay: 'true', vad_events: 'true',
    endpointing: '300', utterance_end_ms: '1000', diarize: String(options.diarize) })
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, { headers: { Authorization: authorization }, handshakeTimeout: 5000 })
    let closing = false
    let opened = false
    let timer: ReturnType<typeof setInterval> | undefined
    let lastSent = Date.now()
    const fail = (error: Error): void => { if (!opened) reject(error); else if (!closing) options.onError(error) }
    socket.on('error', fail)
    socket.on('message', data => {
      try {
        const payload = JSON.parse(data.toString())
        if (payload.type === 'Error') { fail(new Error(`Deepgram: ${payload.description ?? 'stream error'}`)); return }
        const event = parseLiveMessage(payload)
        if (event) options.onEvent(event)
      } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
    })
    socket.on('close', code => {
      clearInterval(timer)
      if (!opened) reject(new Error(`Deepgram closed before opening (${code})`))
      else if (!closing) options.onError(new Error(`Deepgram disconnected (${code}); stop and restart spike`))
    })
    socket.on('open', () => {
      opened = true
      timer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN && Date.now() - lastSent > 2000) socket.send(JSON.stringify({ type: 'KeepAlive' }))
      }, 1000)
      resolve({
        pushAudio(chunk) {
          if (socket.readyState !== WebSocket.OPEN || closing) throw new Error('Live stream unavailable')
          if (socket.bufferedAmount > 160_000) throw new Error('STT backpressure exceeded five seconds')
          lastSent = Date.now(); socket.send(chunk)
        },
        close() {
          if (closing || socket.readyState === WebSocket.CLOSED) return Promise.resolve()
          closing = true; clearInterval(timer)
          return new Promise<void>(done => {
            const deadline = setTimeout(() => { socket.terminate(); done() }, 3000)
            socket.once('close', () => { clearTimeout(deadline); done() })
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'CloseStream' }))
            else socket.terminate()
          })
        },
        abort() { closing = true; clearInterval(timer); socket.terminate() }
      })
    })
  })
}
