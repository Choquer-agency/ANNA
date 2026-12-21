import { NextRequest, NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'
export async function GET(request: NextRequest) {
  const code = request.nextUrl.searchParams.get('code')
  if (!code || code.length > 4096) return new NextResponse('Sign-in could not finish. Return to Anna and try again.', { status: 400 })
  const url = new URL('anna://auth')
  url.searchParams.set('code', code)
  return NextResponse.redirect(url, { status: 302, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } })
}
