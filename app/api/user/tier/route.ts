import { createClient } from '@/lib/supabase/server'
import { getUserSubscription, getBasicModel } from '@/lib/subscription'
import { NextRequest, NextResponse } from 'next/server'

function getRequestLocale(req: NextRequest): string {
  return req.cookies.get('NEXT_LOCALE')?.value || 'en'
}

export async function GET(req: NextRequest) {
  const locale = getRequestLocale(req)
  const supabase = await createClient()
  if (!supabase) {
    return NextResponse.json({
      tier: 'anonymous',
      model: getBasicModel(locale),
      saveHistory: false,
      authenticated: false,
    })
  }

  // First try cookie-based auth
  let user = null
  const { data: { user: cookieUser } } = await supabase.auth.getUser()

  if (cookieUser) {
    user = cookieUser
  } else {
    // Try Bearer token from Authorization header
    const authHeader = req.headers.get('authorization')
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.substring(7)
      const { data: { user: tokenUser } } = await supabase.auth.getUser(token)
      user = tokenUser
    }
  }

  if (!user) {
    return NextResponse.json({
      tier: 'anonymous',
      model: getBasicModel(locale),
      saveHistory: false,
      authenticated: false,
    })
  }

  const subscription = await getUserSubscription(user.id, locale)

  // Get user profile for avatar
  const { data: profile } = await supabase
    .from('profiles')
    .select('avatar_url, full_name')
    .eq('id', user.id)
    .single()

  return NextResponse.json({
    ...subscription,
    authenticated: true,
    email: user.email,
    avatar_url: profile?.avatar_url || user.user_metadata?.avatar_url || user.user_metadata?.picture || '',
    full_name: profile?.full_name || user.user_metadata?.full_name || user.user_metadata?.name || '',
  })
}
