/** Maps provider sample positions to monotonic capture times; never extrapolates into unsent audio. */
export class AudioClock {
  private spans: Array<{ start: number; end: number; capturedEndMs: number }> = []
  samples = 0
  constructor(readonly sampleRate = 16000) {}
  append(sampleCount: number, capturedEndMs: number): void {
    if (!Number.isInteger(sampleCount) || sampleCount <= 0 || !Number.isFinite(capturedEndMs)) throw new Error('Invalid audio clock sample')
    this.spans.push({ start: this.samples, end: this.samples + sampleCount, capturedEndMs })
    this.samples += sampleCount
  }
  lag(endSeconds: number, receivedMs: number): { lagMs: number | null; invalidReason?: string } {
    const sample = endSeconds * this.sampleRate
    if (!Number.isFinite(sample) || sample < 0) return { lagMs: null, invalidReason: 'invalid-word-time' }
    if (sample > this.samples) return { lagMs: null, invalidReason: 'word-end-beyond-sent-audio' }
    const span = this.spans.find(s => sample >= s.start && sample <= s.end)
    if (!span) return { lagMs: null, invalidReason: 'unmapped-audio' }
    const endMs = span.capturedEndMs - (span.end - sample) / this.sampleRate * 1000
    const lag = receivedMs - endMs
    if (lag < 0) return { lagMs: null, invalidReason: 'word-end-after-result-arrival' }
    return { lagMs: Math.round(lag) }
  }
}
/** Swift pipe framing: ANNA, PCM byte count, sample end Unix ms, then mono s16le. */
export class AudioFrames {
  private pending = Buffer.alloc(0)
  push(bytes: Buffer): Array<{ pcm: Buffer; capturedEndUnixMs: number }> {
    this.pending = Buffer.concat([this.pending, bytes])
    const frames: Array<{ pcm: Buffer; capturedEndUnixMs: number }> = []
    while (this.pending.length >= 16) {
      if (this.pending.toString('ascii', 0, 4) !== 'ANNA') throw new Error('Invalid audio helper frame')
      const size = this.pending.readUInt32LE(4)
      const capturedEndUnixMs = this.pending.readDoubleLE(8)
      if (size === 0 || size > 32000 || size % 2 || !Number.isFinite(capturedEndUnixMs)) throw new Error('Invalid audio helper frame size/time')
      if (this.pending.length < 16 + size) break
      frames.push({ pcm: this.pending.subarray(16, 16 + size), capturedEndUnixMs })
      this.pending = this.pending.subarray(16 + size)
    }
    return frames
  }
}
