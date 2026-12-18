type FirebaseApp = import('firebase-admin/app').App

export type WebPushMessage = {
  title: string
  body: string
  link: string
  data?: Record<string, string>
}

export async function getFirebaseApp(): Promise<FirebaseApp> {
  const { cert, getApps, initializeApp } = await import('firebase-admin/app')
  const existing = getApps()[0]
  if (existing) return existing

  const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
  if (json) {
    const parsed = JSON.parse(json) as { project_id?: string; client_email?: string; private_key?: string }
    return initializeApp({
      credential: cert({
        projectId: parsed.project_id,
        clientEmail: parsed.client_email,
        privateKey: parsed.private_key?.replace(/\\n/g, '\n'),
      }),
    })
  }

  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID || process.env.FIREBASE_PROJECT_ID
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL || process.env.FIREBASE_CLIENT_EMAIL
  const privateKey = (process.env.FIREBASE_ADMIN_PRIVATE_KEY || process.env.FIREBASE_PRIVATE_KEY)?.replace(/\\n/g, '\n')
  if (!projectId || !clientEmail || !privateKey) {
    throw new Error('Firebase service-account configuration is missing')
  }
  return initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) })
}

export function getPublicPushAssets() {
  const siteUrl = (process.env.SITE_URL || 'https://www.bikrikoro.com').replace(/\/$/, '')
  return {
    icon: `${siteUrl}/icon-192.png`,
    badge: `${siteUrl}/notification-badge-v2.png`,
    siteUrl,
  }
}

function absolutePushLink(link: string, siteUrl: string) {
  if (/^https?:\/\//i.test(link)) return link
  return `${siteUrl}/${link.replace(/^\/+/, '')}`
}

export function isInvalidTokenCode(code?: string) {
  return code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token'
}

/** Order id from links like /orders/{uuid}, so the Android app can open that order directly. */
function orderIdFromLink(link: string) {
  return link.match(/\/orders\/([0-9a-f-]{36})/i)?.[1] ?? ''
}

/**
 * Sends to web browsers AND the Android app (tokens saved with platform ANDROID).
 * Android: high priority, the app's notification channel ("orders" or "promo") and status-bar icon.
 */
export async function sendWebPushBatch(app: FirebaseApp, tokens: string[], message: WebPushMessage) {
  const { getMessaging } = await import('firebase-admin/messaging')
  const assets = getPublicPushAssets()
  const absoluteLink = absolutePushLink(message.link, assets.siteUrl)
  const orderId = orderIdFromLink(message.link)
  const channelId = message.data?.campaignId ? 'promo' : 'orders'
  return getMessaging(app).sendEachForMulticast({
    tokens,
    notification: {
      title: message.title,
      body: message.body,
    },
    data: {
      title: message.title,
      body: message.body,
      link: message.link,
      ...(orderId ? { orderId, type: 'order' } : {}),
      ...message.data,
    },
    android: {
      priority: 'high',
      notification: { channelId, icon: 'ic_stat_notify', color: '#017C50' },
    },
    webpush: {
      notification: {
        icon: assets.icon,
        badge: assets.badge,
      },
      fcmOptions: { link: absoluteLink },
    },
  })
}
