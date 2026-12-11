import type { VercelRequest, VercelResponse } from '@vercel/node'
import adminRpc from '../server/api/admin-rpc.js'
import adminAccess from '../server/api/admin-access.js'
import adminHealth from '../server/api/admin-health.js'
import adminSellerVerifications from '../server/api/admin-seller-verifications.js'
import agentRouter from '../server/api/agent-router.js'
import chat from '../server/api/chat.js'
import cronExpire from '../server/api/cron-expire.js'
import health from '../server/api/health.js'
import sellerBasic from '../server/api/seller-basic.js'
import notificationEvents from '../server/api/notification-events.js'
import notificationPush from '../server/api/notification-push.js'
import notifications from '../server/api/notifications.js'
import orderAction from '../server/api/order-action.js'
import orderReview from '../server/api/order-review.js'
import orderRead from '../server/api/order-read.js'
import paymentReconcile from '../server/api/payment-reconcile.js'
import paymentReturn from '../server/api/payment-return.js'
import paymentAccounts from '../server/api/payment-accounts.js'
import pendingOrder from '../server/api/pending-order.js'
import productPreview from '../server/api/product-preview.js'
import productInterest from '../server/api/product-interest.js'
import productOgImage from '../server/api/product-og-image.js'
import productQuestion from '../server/api/product-question.js'
import sellerPreview from '../server/api/seller-preview.js'
import sellerOgImage from '../server/api/seller-og-image.js'
import profileBootstrap from '../server/api/profile-bootstrap.js'
import sellerVerificationStatus from '../server/api/seller-verification-status.js'
import sellerVerificationSubmit from '../server/api/seller-verification-submit.js'
import sellerProfile from '../server/api/seller-profile.js'
import sellerDigitalContent from '../server/api/seller-digital-content.js'
import sellerProduct from '../server/api/seller-product.js'
import sellerListings from '../server/api/seller-listings.js'
import sellerListingOptions from '../server/api/seller-listing-options.js'
import sitemap from '../server/api/sitemap.xml.js'
import verificationDocument from '../server/api/verification-document.js'
import verificationUploadUrl from '../server/api/verification-upload-url.js'
import walletWithdrawal from '../server/api/wallet-withdrawal.js'
import walletBalance from '../server/api/wallet-balance.js'
import userFeatures from '../server/api/user-features.js'
import mobileCatalog from '../server/api/mobile-catalog.js'
import mobileFavorites from '../server/api/mobile-favorites.js'
import mobilePayment from '../server/api/mobile-payment.js'
import mobileSeller from '../server/api/mobile-seller.js'
import mobileV1 from '../server/api/mobile-v1.js'

type ApiHandler = (req: VercelRequest, res: VercelResponse) => unknown | Promise<unknown>

function applyAllowedCors(req: VercelRequest, res: VercelResponse) {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : ''
  const allowed = /^https:\/\/(?:www\.)?bikrikoro\.com$/i.test(origin)
    || /^https:\/\/[a-z0-9-]+\.us3\.manus\.computer$/i.test(origin)
  if (!allowed) return false
  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type, Authorization')
  res.setHeader('Vary', 'Origin')
  return true
}

const HANDLERS: Record<string, ApiHandler> = {
  'admin-rpc': adminRpc,
  'admin-access': adminAccess,
  'admin-health': adminHealth,
  'admin-seller-verifications': adminSellerVerifications,
  'agent-router': agentRouter,
  chat,
  'cron-expire': cronExpire,
  health,
  'seller-basic': sellerBasic,
  'notification-events': notificationEvents,
  'notification-push': notificationPush,
  notifications,
  'order-action': orderAction,
  'order-review': orderReview,
  'order-read': orderRead,
  'payment-reconcile': paymentReconcile,
  'payment-return': paymentReturn,
  'payment-accounts': paymentAccounts,
  'pending-order': pendingOrder,
  'product-preview': productPreview,
  'product-interest': productInterest,
  'product-og-image': productOgImage,
  'product-question': productQuestion,
  'seller-preview': sellerPreview,
  'seller-og-image': sellerOgImage,
  'profile-bootstrap': profileBootstrap,
  'seller-verification-status': sellerVerificationStatus,
  'seller-verification-submit': sellerVerificationSubmit,
  'seller-profile': sellerProfile,
  'seller-digital-content': sellerDigitalContent,
  'seller-product': sellerProduct,
  'seller-listings': sellerListings,
  'seller-listing-options': sellerListingOptions,
  'sitemap.xml': sitemap,
  'verification-document': verificationDocument,
  'verification-upload-url': verificationUploadUrl,
  'wallet-withdrawal': walletWithdrawal,
  'wallet-balance': walletBalance,
  'user-features': userFeatures,
  'mobile-catalog': mobileCatalog,
  'mobile-favorites': mobileFavorites,
  'mobile-payment': mobilePayment,
  'mobile-seller': mobileSeller,
}

function asPath(value: unknown) {
  const raw = Array.isArray(value) ? value.join('/') : typeof value === 'string' ? value : ''
  if (!raw) return ''
  try {
    return decodeURIComponent(raw).split('?')[0].replace(/^\/+|\/+$/g, '').replace(/^api\//, '')
  } catch {
    return raw.split('?')[0].replace(/^\/+|\/+$/g, '').replace(/^api\//, '')
  }
}

function routeCandidates(req: VercelRequest) {
  const query = req.query ?? {}
  const candidates: unknown[] = [query.route, query['...route'], query['[...route]'], query.path, query.slug]
  for (const [key, value] of Object.entries(query)) {
    if (key.toLowerCase().includes('route')) candidates.push(value)
  }
  candidates.push(req.url)
  const forwarded = req.headers['x-vercel-original-url'] ?? req.headers['x-forwarded-uri']
  candidates.push(forwarded)
  return candidates.map(asPath).filter(Boolean)
}

function routeName(req: VercelRequest) {
  const candidates = routeCandidates(req)
  return candidates.find((candidate) => Boolean(HANDLERS[candidate])) ?? candidates[0] ?? ''
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  applyAllowedCors(req, res)
  if (req.method === 'OPTIONS') {
    res.status(204).end()
    return
  }
  // Android app API: /api/v1/* is handled by one adapter (server/api/mobile-v1.ts).
  if (routeCandidates(req).some((candidate) => candidate === 'v1' || candidate.startsWith('v1/'))) {
    return mobileV1(req, res)
  }
  const name = routeName(req)
  const target = HANDLERS[name]
  if (!target) {
    res.status(404).json({ error: 'API route not found', route: name || null })
    return
  }
  return target(req, res)
}
