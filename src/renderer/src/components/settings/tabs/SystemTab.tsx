import { useState, useEffect, useCallback } from 'react'
import { SettingsCard } from '../SettingsCard'
import { SettingsRow } from '../SettingsRow'
import { Toggle } from '../Toggle'

export function SystemTab(): React.JSX.Element {
  const [autoPaste, setAutoPaste] = useState(true)
  const [dictationSounds, setDictationSounds] = useState(false)
  const [language, setLanguage] = useState('auto')
  const [deepgramKeyterms, setDeepgramKeyterms] = useState(false)
  const [postLlmModel, setPostLlmModel] = useState('')
  const [skipShortProcessing, setSkipShortProcessing] = useState(true)
  const [loaded, setLoaded] = useState(false)

  const loadSettings = useCallback(async () => {
    const [ap, sounds, lang, llm, skip, keyterms] = await Promise.all([
      window.annaAPI.getSetting('auto_paste'),
      window.annaAPI.getSetting('dictation_sounds'),
      window.annaAPI.getSetting('language'),
      window.annaAPI.getSetting('post_llm_model'),
      window.annaAPI.getSetting('skip_short_processing'),
      window.annaAPI.getSetting('deepgram_keyterms_enabled')
    ])
    setAutoPaste(ap !== 'false')
    setDictationSounds(sounds === 'true')
    setLanguage(lang ?? 'auto')
    setDeepgramKeyterms(keyterms === 'true')
    setPostLlmModel(llm ?? '')
    setSkipShortProcessing(skip !== 'false')
    setLoaded(true)
  }, [])

  useEffect(() => { loadSettings() }, [loadSettings])

  if (!loaded) return <div />

  return (
    <div className="space-y-6">
      <SettingsCard title="Audio">
        <SettingsRow label="Auto-paste" description="Automatically paste processed text into the active app">
          <Toggle value={autoPaste} onChange={(v) => {
            setAutoPaste(v)
            window.annaAPI.setSetting('auto_paste', String(v))
          }} />
        </SettingsRow>
        <SettingsRow label="Dictation sound effects" description="Play sounds when dictation starts and stops">
          <Toggle
            value={dictationSounds}
            onChange={async (v) => {
              setDictationSounds(v)
              await window.annaAPI.setSetting('dictation_sounds', String(v))
            }}
          />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title="Language">
        <SettingsRow label="Language" description="Language used for speech recognition">
          <select
            value={language}
            onChange={async (e) => {
              setLanguage(e.target.value)
              await window.annaAPI.setSetting('language', e.target.value)
            }}
            className="px-3 py-1.5 border border-border rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-primary-ring"
          >
            <option value="auto">Auto-detect</option>
            <option value="en">English</option>
            <option value="zh">Chinese</option>
            <option value="de">German</option>
            <option value="es">Spanish</option>
            <option value="ru">Russian</option>
            <option value="ko">Korean</option>
            <option value="fr">French</option>
            <option value="ja">Japanese</option>
            <option value="pt">Portuguese</option>
            <option value="tr">Turkish</option>
            <option value="pl">Polish</option>
            <option value="ca">Catalan</option>
            <option value="nl">Dutch</option>
            <option value="ar">Arabic</option>
            <option value="sv">Swedish</option>
            <option value="it">Italian</option>
            <option value="id">Indonesian</option>
            <option value="hi">Hindi</option>
            <option value="fi">Finnish</option>
            <option value="vi">Vietnamese</option>
            <option value="he">Hebrew</option>
            <option value="uk">Ukrainian</option>
            <option value="el">Greek</option>
            <option value="ms">Malay</option>
            <option value="cs">Czech</option>
            <option value="ro">Romanian</option>
            <option value="da">Danish</option>
            <option value="hu">Hungarian</option>
            <option value="ta">Tamil</option>
            <option value="no">Norwegian</option>
            <option value="th">Thai</option>
          </select>
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title="AI & Performance">
        <SettingsRow label="Transcription" description="Live speech recognition powered by Deepgram Nova-3">
          <span className="text-sm font-medium text-ink">Deepgram Nova-3</span>
        </SettingsRow>

        <SettingsRow
          label="Deepgram dictionary hints"
          description="Help recognize names and specialist terms from your dictionary. Optional paid add-on; off by default."
        >
          <Toggle
            value={deepgramKeyterms}
            onChange={async (v) => {
              await window.annaAPI.setSetting('deepgram_keyterms_enabled', String(v))
              setDeepgramKeyterms(v)
            }}
          />
        </SettingsRow>

        <SettingsRow
          label="Post-processing model"
          description="Haiku 4.5 is the fast/cheap default. Sonnet 4.6 is slower but cleans up more aggressively."
        >
          <select
            value={postLlmModel}
            onChange={async (e) => {
              setPostLlmModel(e.target.value)
              await window.annaAPI.setSetting('post_llm_model', e.target.value)
            }}
            className="px-3 py-1.5 border border-border rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-primary-ring"
          >
            <option value="">Haiku 4.5 (default · fastest)</option>
            <option value="claude-haiku-4-5-20251001">Haiku 4.5 (explicit)</option>
            <option value="claude-sonnet-4-6">Sonnet 4.6 (slower · better cleanup)</option>
          </select>
        </SettingsRow>

        <SettingsRow
          label="Skip cleanup on short utterances"
          description="Skip the LLM step for short, simple dictations to cut latency by ~500ms-1s. Disable if you notice short dictations look unpolished."
        >
          <Toggle
            value={skipShortProcessing}
            onChange={async (v) => {
              setSkipShortProcessing(v)
              await window.annaAPI.setSetting('skip_short_processing', String(v))
            }}
          />
        </SettingsRow>
      </SettingsCard>
    </div>
  )
}
