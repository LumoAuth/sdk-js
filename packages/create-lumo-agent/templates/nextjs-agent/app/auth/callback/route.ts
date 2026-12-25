import { authRoutes } from '@/lib/auth';

/**
 * LumoAuth sends the person back here after the sign-in. This is the redirect
 * URI in NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI, which the application in LumoAuth must allow.
 */
export function GET(request: Request) {
  return authRoutes.GET(request, { params: Promise.resolve({ lumoauth: ['callback'] }) });
}
