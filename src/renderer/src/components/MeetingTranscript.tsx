import { useLayoutEffect, useRef, useState } from 'react'
import { Pencil, Play } from 'lucide-react'
import type { MeetingResult, MeetingSegment } from '../../../shared/meetings'

function timestamp(seconds: number): string {
  const total = Math.floor(seconds)
  return `${Math.floor(total / 3600) ? `${Math.floor(total / 3600)}:` : ''}${String(Math.floor(total / 60) % 60).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

function Passage({ segment, index, names, disabled, onSeek, onChange }: {
  segment: MeetingSegment; index: number; names: Record<string, string>; disabled: boolean
  onSeek: (start: number) => void; onChange: (next: MeetingSegment) => void
}): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const field = useRef<HTMLTextAreaElement | null>(null)
  function resize(): void {
    if (!field.current) return
    field.current.style.height = 'auto'
    field.current.style.height = `${field.current.scrollHeight}px`
  }
  useLayoutEffect(() => { if (editing) { resize(); field.current?.focus() } }, [editing])
  return <div className="group px-3 py-3 sm:px-4">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-1">
      <button aria-label={`Play from ${timestamp(segment.start)}`} className="inline-flex items-center gap-1 text-primary text-xs font-medium tabular-nums hover:underline" onClick={() => onSeek(segment.start)}>
        <Play size={12} aria-hidden="true" />{timestamp(segment.start)}
      </button>
      <select aria-label={`Speaker for passage ${index + 1}`} className="text-sm font-semibold bg-transparent max-w-full" value={segment.speaker} disabled={disabled} onChange={e => onChange({ ...segment, speaker: e.target.value })}>
        {Object.entries(names).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      <button aria-label={`Edit passage ${index + 1}`} disabled={disabled} className="ml-auto p-1 text-ink-muted hover:text-primary focus:text-primary disabled:opacity-40" onClick={() => setEditing(true)}><Pencil size={12} /></button>
    </div>
    {editing ? <textarea ref={field} aria-label={`Passage ${index + 1}`} defaultValue={segment.text} rows={1} onInput={resize} className="block w-full resize-none overflow-hidden bg-surface-raised rounded-md px-2 py-1 text-sm leading-relaxed text-ink outline-primary" onBlur={e => {
      if (e.target.value !== segment.text) onChange({ ...segment, text: e.target.value })
      setEditing(false)
    }} /> : <p className="text-sm leading-relaxed text-ink whitespace-pre-wrap break-words">{segment.text}</p>}
  </div>
}

export function MeetingTranscript({ result, disabled, onSeek, onEdit }: {
  result: MeetingResult; disabled: boolean; onSeek: (start: number) => void; onEdit: (next: MeetingResult) => void
}): React.JSX.Element {
  return <div className="rounded-xl border border-border divide-y divide-border">
    {result.segments.map((segment, index) => <Passage key={index} segment={segment} index={index} names={result.names} disabled={disabled} onSeek={onSeek} onChange={next => onEdit({ ...result, segments: result.segments.map((s, i) => i === index ? next : s) })} />)}
  </div>
}
