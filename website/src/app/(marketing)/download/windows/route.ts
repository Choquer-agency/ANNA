import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

const GITHUB_OWNER = 'Choquer-agency'
const GITHUB_REPO = 'ANNA'

export async function GET() {
  try {
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
        },
        next: { revalidate: 300 },
      }
    )

    if (!res.ok) {
      return NextResponse.redirect(`https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`)
    }

    const release = await res.json()

    // Find the Windows installer (.exe, not blockmap)
    const exeAsset = (release.assets || []).find(
      (a: { name: string }) =>
        a.name.endsWith('.exe') && !a.name.includes('blockmap')
    )

    if (!exeAsset) {
      return NextResponse.json(
        { error: 'No Windows installer found in latest release' },
        { status: 404 }
      )
    }

    // ANNA releases are public; avoid private-asset API authorization and expiring URLs.
    return NextResponse.redirect(exeAsset.browser_download_url || release.html_url)
  } catch {
    return NextResponse.redirect(
      `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`
    )
  }
}
