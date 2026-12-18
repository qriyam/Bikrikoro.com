import type { VercelRequest, VercelResponse } from '@vercel/node'
import mobileV1 from '../../server/api/mobile-v1.js'

export default function handler(req: VercelRequest, res: VercelResponse) {
  return mobileV1(req, res)
}
