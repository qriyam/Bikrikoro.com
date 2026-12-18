import type { VercelRequest, VercelResponse } from '@vercel/node'
import mobileV1 from '../../server/api/mobile-v1.js'

/**
 * Explicit Vercel route for the Android API.
 * The root api/[...route].ts handles legacy routes; this nested catch-all
 * ensures Vercel dispatches every /api/v1/* request to the mobile adapter.
 */
export default function handler(req: VercelRequest, res: VercelResponse) {
  return mobileV1(req, res)
}
