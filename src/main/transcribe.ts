import type Langfuse from 'langfuse'
import type { STTProvider } from './transcribe/providers'
import { groqProvider } from './transcribe/providers/groq'
import { openaiProvider } from './transcribe/providers/openai'
import { openaiGPTTranscribeProvider } from './transcribe/providers/openai-gpt-transcribe'
import { nvidiaProvider, nemotronProvider } from './transcribe/providers/nvidia'
import { localProvider } from './transcribe/providers/local'
import { deepgramProvider } from './transcribe/providers/deepgram'
import { elevenlabsProvider } from './transcribe/providers/elevenlabs'

// Provider registry is retained for offline tooling and existing provider tests.
// App dictation always uses Deepgram.

const PROVIDERS: Record<string, STTProvider> = {
  groq: groqProvider,
  openai: openaiProvider,
  'openai-gpt-transcribe': openaiGPTTranscribeProvider,
  nvidia: nvidiaProvider,
  'nvidia-nemotron': nemotronProvider,
  local: localProvider,
  deepgram: deepgramProvider,
  elevenlabs: elevenlabsProvider,
}

/** Public access to the provider registry — used by the pipeline to start streaming sessions. */
export function getProvider(id: string): STTProvider | undefined {
  return PROVIDERS[id]
}

/** Deepgram is the sole live dictation provider, regardless of legacy settings. */
export function resolveStreamingProvider(): STTProvider | null {
  return deepgramProvider.isAvailable() ? deepgramProvider : null
}

function resolveProviderChain(): STTProvider[] {
  return deepgramProvider.isAvailable() ? [deepgramProvider] : []
}

export async function transcribe(
  wavBuffer: Buffer,
  language: string = 'auto',
  trace?: ReturnType<Langfuse['trace']>,
  promptHint?: string,
  keyterms?: string[]
): Promise<string> {
  const chain = resolveProviderChain()
  if (chain.length === 0) {
    throw new Error('Deepgram is unavailable. Sign in again or check your Deepgram configuration.')
  }

  let lastErr: unknown = null
  for (const provider of chain) {
    try {
      console.log(`[transcribe] Using provider: ${provider.label}`)
      const text = await provider.transcribe({
        audio: wavBuffer,
        language,
        promptHint,
        // Only pass keyterms to providers that support them — for others it's
        // a no-op but the type signature expects it to be optional anyway.
        keyterms: provider.capabilities.keyterms ? keyterms : undefined,
        trace,
      })
      return text
    } catch (err) {
      console.warn(`[transcribe] ${provider.label} failed, trying next provider:`, err)
      lastErr = err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('All STT providers failed')
}
