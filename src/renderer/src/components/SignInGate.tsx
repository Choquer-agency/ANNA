import { useState } from 'react'
import { AnnaLogo } from './AnnaLogo'

interface SignInGateProps { onSignedIn: () => void }

export function SignInGate({ onSignedIn }: SignInGateProps): React.JSX.Element {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    setLoading(true); setError('')
    try {
      await window.annaAPI.signInWithPassword(email, password)
      setPassword('')
      onSignedIn()
    } catch {
      setPassword('')
      setError('Could not sign in. Check your email, password, and connection, then try again.')
    } finally { setLoading(false) }
  }

  return (
    <div className="flex flex-col h-screen bg-mesh text-ink">
      <div className="h-10 shrink-0" style={{ WebkitAppRegion: 'drag' } as React.CSSProperties} />
      <div className="flex-1 flex items-center justify-center px-10 pb-10">
        <div className="bg-surface-raised rounded-[20px] shadow-medium p-10 w-full max-w-sm">
          <AnnaLogo className="h-6 text-ink mx-auto mb-8" />
          <h1 className="text-xl font-bold mb-2 text-center">Sign in to Anna</h1>
          <p className="text-ink-muted text-sm mb-6 text-center">Sign in to keep your session up to date automatically.</p>
          <form onSubmit={event => void submit(event)} className="space-y-4">
            <label className="block text-sm font-medium">Email
              <input type="email" autoComplete="username" required value={email} onChange={event => setEmail(event.target.value)} disabled={loading} className="mt-1 w-full px-3 py-2 rounded-xl border border-border bg-surface-raised" />
            </label>
            <label className="block text-sm font-medium">Password
              <input type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} disabled={loading} className="mt-1 w-full px-3 py-2 rounded-xl border border-border bg-surface-raised" />
            </label>
            {error && <p role="alert" className="text-sm text-error-text">{error}</p>}
            <button type="submit" disabled={loading} className="w-full font-semibold py-3 rounded-xl bg-primary text-white disabled:opacity-50">{loading ? 'Signing in…' : 'Sign in'}</button>
          </form>
          <div className="mt-5 flex justify-between gap-3 text-xs text-primary">
            <button disabled={loading} onClick={() => { setError(''); void window.annaAPI.signInWithGoogle().catch(() => setError('Could not start Google sign-in. Please try again.')) }}>Continue with Google</button>
            <button onClick={() => void window.annaAPI.openWeb('signup')}>Create account</button>
          </div>
        </div>
      </div>
    </div>
  )
}
