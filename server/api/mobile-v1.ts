import type { VercelRequest, VercelResponse } from '@vercel/node'
import { ensureFirebaseProfile, getFirebaseApp, getServiceSupabase, getVerifiedFirebaseToken, isAuthError } from './_server-auth.js'

/**
 * Android app API (`/api/v1/*`), the contract in the app's docs/API_CONTRACT.md.
 *
 * This file adds NO new business logic. It only translates the app's REST shape to what the website already
 * uses: the same Supabase tables, the same RPCs (create_order_pending_payment, buyer_get_order,
 * report_order_dispute, submit_order_review, ...), and the same UddoktaPay edge functions
 * (uddoktapay-create-charge, uddoktapay-reconcile-payment). Order, escrow and payment rules stay in one place.
 *
 * Security: every buyer route verifies the Firebase ID token and filters by `buyer_id = uid`. Catalog routes
 * select only the public columns of `public_products` (approved, visible, digital). Delivery secrets are only
 * returned by GET /orders/{id}/delivery, to the buyer of that order.
 */

type Row = Record<string, any>
type Ctx = { req: VercelRequest; res: VercelResponse; parts: string[]; method: string }
class HttpError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const PRODUCT_FIELDS = 'id, title, description, price, original_price, images, category_id, seller_id, created_at, auto_delivery_enabled, completed_order_count, popularity_score'
const MOBILE_RETURN_URL = 'bikrikoro://payment/callback'
/** Shown at /api/v1/health and in the X-Mobile-Api header, so the app and the owner can tell which code is live. */
const API_VERSION = '2026-12-20-c'

// ---------------------------------------------------------------- helpers

function bodyOf(req: VercelRequest): Row {
  if (typeof req.body === 'string') { try { return JSON.parse(req.body) } catch { return {} } }
  return (req.body ?? {}) as Row
}
function q(req: VercelRequest, key: string) {
  const v = req.query[key]
  return (Array.isArray(v) ? v[0] : v ?? '').toString().trim()
}
const money = (v: unknown) => Math.round(Number(v ?? 0))
const iso = (v: unknown) => (v ? new Date(String(v)).toISOString() : null)
const ok = (res: VercelResponse, data: unknown, extra: Row = {}) => res.status(200).json({ data, ...extra })
const fail = (status: number, code: string, message: string): never => { throw new HttpError(status, code, message) }

async function uid(req: VercelRequest) {
  const token = await getVerifiedFirebaseToken(req)
  await ensureFirebaseProfile(getServiceSupabase(), token)
  return token
}

function firstImage(images: unknown): string | null {
  if (Array.isArray(images)) return images.find((x) => typeof x === 'string' && x.startsWith('http')) ?? null
  if (typeof images === 'string' && images.startsWith('http')) return images
  return null
}


// ---------------------------------------------------------------- category tree (the website's digital_category_templates)

type Tree = { top: Row[]; parentOf: Map<string, string>; childrenOf: Map<string, string[]> }
let treeCache: { at: number; tree: Tree } | null = null

/**
 * The website shows only the categories listed (and active) in `digital_category_templates`, with
 * `parent_category_id` making sub-categories. Old seed categories in `categories` are therefore not shown.
 * Cached for 5 minutes per server instance.
 */
async function categoryTree(): Promise<Tree> {
  if (treeCache && Date.now() - treeCache.at < 5 * 60_000) return treeCache.tree
  const sb = getServiceSupabase()
  const [{ data: templates }, { data: cats }] = await Promise.all([
    sb.from('digital_category_templates').select('category_id, name_en, parent_category_id, sort_order').eq('is_active', true).order('sort_order'),
    sb.from('categories').select('id, name, icon_url, sort_order').order('sort_order'),
  ])
  const nameBn = new Map<string, Row>((cats ?? []).map((x: Row) => [String(x.id), x] as [string, Row]))
  let rows: Row[] = (templates ?? []).map((t: Row) => ({ id: String(t.category_id), en: t.name_en, parent: t.parent_category_id ? String(t.parent_category_id) : null }))
  if (!rows.length) rows = (cats ?? []).map((x: Row) => ({ id: String(x.id), en: '', parent: null })) // no templates yet: show every category
  const parentOf = new Map<string, string>()
  const childrenOf = new Map<string, string[]>()
  for (const r of rows) {
    if (r.parent && rows.some((x) => x.id === r.parent)) {
      parentOf.set(r.id, r.parent)
      childrenOf.set(r.parent, [...(childrenOf.get(r.parent) ?? []), r.id])
    }
  }
  const dto = (r: Row) => {
    const c = nameBn.get(r.id)
    return { id: r.id, name: String(r.en || c?.name || r.id), nameBn: String(c?.name ?? r.en ?? r.id), imageUrl: c?.icon_url ?? null }
  }
  const top = rows.filter((r) => !parentOf.has(r.id)).map((r) => ({
    ...dto(r),
    subcategories: (childrenOf.get(r.id) ?? []).map((id) => { const d = dto(rows.find((x) => x.id === id)!); return { id: d.id, name: d.name, nameBn: d.nameBn } }),
  }))
  const tree = { top, parentOf, childrenOf }
  treeCache = { at: Date.now(), tree }
  return tree
}

/** Adds seller names, ratings, stock and delivery data to public product rows, in batches. */
async function toProducts(rows: Row[]): Promise<Row[]> {
  if (!rows.length) return []
  const sb = getServiceSupabase()
  const tree = await categoryTree()
  const ids = rows.map((r) => r.id)
  const sellerIds = [...new Set(rows.map((r) => r.seller_id).filter(Boolean))]
  const [{ data: sellers }, { data: specs }, { data: reviews }] = await Promise.all([
    sb.from('profiles').select('id, name').in('id', sellerIds),
    sb.from('product_digital_specs')
      .select('product_id, stock_mode, stock_quantity, fulfillment_window_minutes, warranty_period, subscription_period, region_code')
      .in('product_id', ids),
    sb.from('reviews').select('product_id, rating').in('product_id', ids.map(String)),
  ])
  const sellerName = new Map<string, string>((sellers ?? []).map((s: Row) => [String(s.id), String(s.name ?? '')] as [string, string]))
  const specBy = new Map<string, Row>((specs ?? []).map((s: Row) => [String(s.product_id), s] as [string, Row]))
  const stats = new Map<string, { sum: number; n: number }>()
  for (const r of reviews ?? []) {
    const s = stats.get(String(r.product_id)) ?? { sum: 0, n: 0 }
    s.sum += Number(r.rating); s.n++
    stats.set(String(r.product_id), s)
  }
  return rows.map((p) => {
    const spec = specBy.get(String(p.id))
    const st = stats.get(String(p.id))
    const images = Array.isArray(p.images) ? p.images.filter((x: unknown) => typeof x === 'string') : []
    const price = money(p.price)
    const original = p.original_price != null ? money(p.original_price) : null
    const specsList: Row[] = []
    if (spec?.region_code) specsList.push({ label: 'Region', labelBn: 'অঞ্চল', value: spec.region_code })
    if (spec?.subscription_period) specsList.push({ label: 'Duration', labelBn: 'মেয়াদ', value: spec.subscription_period })
    if (spec?.warranty_period) specsList.push({ label: 'Warranty', labelBn: 'ওয়ারেন্টি', value: spec.warranty_period })
    const warrantyDays = Number(String(spec?.warranty_period ?? '').match(/\d+/)?.[0] ?? 0) || 0
    return {
      id: String(p.id),
      title: p.title ?? '',
      description: p.description ?? '',
      price,
      originalPrice: original && original > price ? original : null,
      imageUrl: firstImage(p.images),
      images,
      categoryId: tree.parentOf.get(String(p.category_id)) ?? p.category_id ?? '',
      subcategoryId: tree.parentOf.has(String(p.category_id)) ? String(p.category_id) : '',
      sellerId: p.seller_id ?? '',
      sellerName: sellerName.get(p.seller_id) ?? '',
      rating: st ? Math.round((st.sum / st.n) * 10) / 10 : 0,
      reviewCount: st?.n ?? 0,
      soldCount: Number(p.completed_order_count ?? 0),
      deliveryType: p.auto_delivery_enabled ? 'instant' : 'seller',
      deliveryMinutes: Number(spec?.fulfillment_window_minutes ?? 0),
      // UNLIMITED and KEY_POOL are shown as available; the order RPC enforces the real stock.
      stock: spec?.stock_mode === 'QUANTITY' ? Number(spec.stock_quantity ?? 0) : 999,
      packageLabel: spec?.subscription_period ?? '',
      specs: specsList,
      tags: original && original > price ? ['special_offers'] : [],
      createdAt: iso(p.created_at),
      warrantyDays,
    }
  })
}

function publicProducts() {
  return getServiceSupabase().from('public_products').select(PRODUCT_FIELDS)
}

// ---------------------------------------------------------------- catalog (public)

async function categories(c: Ctx) {
  const { top } = await categoryTree()
  c.res.setHeader('Cache-Control', 'public, max-age=300')
  if (c.parts[1]) {
    const one = top.find((x) => x.id === c.parts[1])
    if (!one) fail(404, 'not_found', 'Category not found')
    return ok(c.res, one)
  }
  return ok(c.res, top)
}

async function products(c: Ctx) {
  const [, id, sub] = c.parts
  if (id && sub === 'reviews') return productReviews(c, id)
  if (id && sub === 'related') {
    const { data: base } = await publicProducts().eq('id', id).maybeSingle()
    if (!base) return ok(c.res, [])
    const { data } = await publicProducts().eq('category_id', base.category_id).neq('id', id).order('popularity_score', { ascending: false }).limit(8)
    return ok(c.res, await toProducts(data ?? []))
  }
  if (id) {
    const { data, error } = await publicProducts().eq('id', id).maybeSingle()
    if (error) throw error
    if (!data) fail(404, 'not_found', 'Product not found')
    return ok(c.res, (await toProducts([data!]))[0])
  }

  const limit = Math.min(Math.max(Number(q(c.req, 'limit')) || 60, 1), 200)
  const offset = Math.max(Number(q(c.req, 'offset')) || 0, 0)
  let query = publicProducts()
  const ids = q(c.req, 'ids')
  if (ids) query = query.in('id', ids.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 100))
  const search = q(c.req, 'search').slice(0, 80).replace(/[%_,()]/g, '')
  if (search) query = query.ilike('title', `%${search}%`)
  const category = q(c.req, 'category')
  if (category) {
    const { childrenOf } = await categoryTree()
    query = query.in('category_id', [category, ...(childrenOf.get(category) ?? [])])
  }
  const sellers = q(c.req, 'sellers')
  if (sellers) query = query.in('seller_id', sellers.split(',').slice(0, 20))
  if (q(c.req, 'minPrice')) query = query.gte('price', Number(q(c.req, 'minPrice')))
  if (q(c.req, 'maxPrice')) query = query.lte('price', Number(q(c.req, 'maxPrice')))
  if (q(c.req, 'delivery') === 'instant') query = query.eq('auto_delivery_enabled', true)
  if (q(c.req, 'delivery') === 'seller') query = query.eq('auto_delivery_enabled', false)

  const collection = q(c.req, 'collection')
  // Each home section orders differently, so they do not all show the same products.
  const collectionSort: Record<string, string> = {
    featured: 'relevance', trending: 'trending', best_selling: 'best_selling', recommended: 'recommended', new_arrivals: 'newest', special_offers: 'relevance',
  }
  // The app always sends sort=relevance; that must not hide a section's own ordering.
  const requestedSort = q(c.req, 'sort')
  const sort = requestedSort && requestedSort !== 'relevance' ? requestedSort : collectionSort[collection] || 'relevance'
  if (sort === 'price_low_high') query = query.order('price', { ascending: true })
  else if (sort === 'price_high_low') query = query.order('price', { ascending: false })
  else if (sort === 'newest') query = query.order('created_at', { ascending: false })
  else if (sort === 'best_selling') query = query.order('completed_order_count', { ascending: false }).order('popularity_score', { ascending: false })
  else if (sort === 'trending') query = query.order('popularity_score', { ascending: false }).order('created_at', { ascending: false })
  else if (sort === 'recommended') query = query.order('created_at', { ascending: false }).order('completed_order_count', { ascending: false })
  else query = query.order('popularity_score', { ascending: false })

  const wide = collection === 'special_offers'
  const { data, error } = wide ? await query.limit(300) : await query.range(offset, offset + limit - 1)
  if (error) throw error
  let list = await toProducts(data ?? [])
  if (collection === 'special_offers') list = list.filter((p) => p.originalPrice).slice(offset, offset + limit)
  const minRating = Number(q(c.req, 'minRating'))
  if (minRating) list = list.filter((p) => p.rating >= minRating)
  if (sort === 'rating') list.sort((a, b) => b.rating - a.rating)
  c.res.setHeader('Cache-Control', 'public, max-age=60')
  return ok(c.res, list)
}

async function productReviews(c: Ctx, productId: string) {
  const { data, error } = await getServiceSupabase().from('reviews')
    .select('id, buyer_name, rating, comment, created_at').eq('product_id', productId)
    .order('created_at', { ascending: false }).limit(50)
  if (error) throw error
  return ok(c.res, (data ?? []).map((r) => ({
    id: r.id, author: r.buyer_name || 'Buyer', rating: r.rating, text: r.comment ?? '', createdAt: iso(r.created_at),
    verifiedBuyer: true, // every review on Bikrikoro is tied to a completed order
  })))
}

async function sellers(c: Ctx) {
  const sb = getServiceSupabase()
  const [, id, sub] = c.parts
  if (id && sub === 'reviews') {
    const { data } = await sb.from('reviews').select('id, buyer_name, rating, comment, created_at').eq('seller_id', id).order('created_at', { ascending: false }).limit(50)
    return ok(c.res, (data ?? []).map((r) => ({ id: r.id, author: r.buyer_name || 'Buyer', rating: r.rating, text: r.comment ?? '', createdAt: iso(r.created_at), verifiedBuyer: true })))
  }
  let sellerIds: string[]
  if (id) sellerIds = [id]
  else {
    const { data } = await publicProducts().order('popularity_score', { ascending: false }).limit(300)
    sellerIds = [...new Set((data ?? []).map((p: Row) => String(p.seller_id)))].slice(0, 30) as string[]
  }
  const [{ data: profiles }, { data: prods }, { data: revs }] = await Promise.all([
    sb.from('profiles').select('id, name, photo_url, rating, created_at').in('id', sellerIds),
    sb.from('public_products').select('seller_id, completed_order_count').in('seller_id', sellerIds),
    sb.from('reviews').select('seller_id').in('seller_id', sellerIds),
  ])
  const list = (profiles ?? []).map((p) => {
    const mine = (prods ?? []).filter((x) => x.seller_id === p.id)
    return {
      id: p.id, name: p.name ?? '', rating: Number(p.rating ?? 0),
      reviewCount: (revs ?? []).filter((r) => r.seller_id === p.id).length,
      productCount: mine.length,
      completedOrders: mine.reduce((s, x) => s + Number(x.completed_order_count ?? 0), 0),
      verified: false, createdAt: iso(p.created_at), avatarUrl: p.photo_url ?? null,
    }
  })
  if (id) {
    if (!list[0]) fail(404, 'not_found', 'Seller not found')
    return ok(c.res, list[0])
  }
  return ok(c.res, list)
}

async function search(c: Ctx) {
  const kind = c.parts[1]
  let query = getServiceSupabase().from('public_products').select('title')
  const text = q(c.req, 'q').slice(0, 60).replace(/[%_,()]/g, '')
  if (kind === 'suggestions') {
    if (!text) return ok(c.res, [])
    query = query.ilike('title', `%${text}%`)
  }
  const { data } = await query.order('popularity_score', { ascending: false }).limit(20)
  return ok(c.res, [...new Set((data ?? []).map((r) => r.title as string))].slice(0, 8))
}

// ---------------------------------------------------------------- account

async function me(c: Ctx) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  if (c.method === 'POST' || c.method === 'PATCH') {
    const b = bodyOf(c.req)
    const patch: Row = {}
    if (typeof b.name === 'string' && b.name.trim()) patch.name = b.name.trim().slice(0, 80)
    if (typeof b.phone === 'string') patch.phone = b.phone.trim().slice(0, 20) || null
    if (Object.keys(patch).length) {
      const { error } = await sb.from('profiles').update(patch).eq('id', token.uid)
      if (error) throw error
    }
  } else if (c.method === 'DELETE') {
    // Same rule as the website's account-delete: nothing may be in progress.
    const { data: active, error: activeError } = await sb.from('orders').select('id')
      .or(`buyer_id.eq.${token.uid},seller_id.eq.${token.uid}`)
      .not('status', 'in', '(COMPLETED,CANCELLED,REFUNDED)').limit(1)
    if (activeError) throw activeError
    if (active && active.length > 0) fail(409, 'active_orders', 'Finish or cancel your running orders first')
    const { getAuth } = await import('firebase-admin/auth')
    await getAuth(await getFirebaseApp()).deleteUser(token.uid)
    const { error: cleanupError } = await sb.from('profiles').delete().eq('id', token.uid)
    if (cleanupError) console.error('Profile cleanup failed after account deletion:', cleanupError)
    return ok(c.res, { deleted: true })
  }
  const { data } = await sb.from('profiles').select('id, name, email, phone, created_at').eq('id', token.uid).maybeSingle()
  return ok(c.res, {
    id: token.uid, name: data?.name ?? '', email: data?.email ?? token.email ?? '', phone: data?.phone ?? '',
    role: 'customer', createdAt: iso(data?.created_at),
  })
}

async function revokeSessions(c: Ctx) {
  const token = await uid(c.req)
  const { getAuth } = await import('firebase-admin/auth')
  await getAuth(await getFirebaseApp()).revokeRefreshTokens(token.uid)
  return ok(c.res, { revoked: true })
}

// ---------------------------------------------------------------- orders

function mapStatus(s: string): string {
  switch (s) {
    case 'PENDING_PAYMENT': return 'pending_payment'
    case 'ESCROW_HELD': case 'PREPARING': return 'processing'
    case 'SHIPPED': return 'delivery_pending'
    case 'DIGITAL_DELIVERED': case 'DELIVERED': return 'delivered'
    case 'COMPLETED': return 'completed'
    case 'DISPUTED': return 'disputed'
    case 'REFUNDED': return 'refunded'
    default: return 'cancelled'
  }
}

async function toOrders(rows: Row[]): Promise<Row[]> {
  if (!rows.length) return []
  const sb = getServiceSupabase()
  const sellerIds = [...new Set(rows.map((o) => o.seller_id))]
  const ids = rows.map((o) => o.id)
  const [{ data: sellers }, { data: disputes }] = await Promise.all([
    sb.from('profiles').select('id, name').in('id', sellerIds),
    sb.from('order_disputes').select('order_id, reason, description, status, created_at, updated_at').in('order_id', ids),
  ])
  const sellerName = new Map<string, string>((sellers ?? []).map((s: Row) => [String(s.id), String(s.name ?? '')] as [string, string]))
  return rows.map((o) => {
    const d = (disputes ?? []).filter((x) => String(x.order_id) === String(o.id))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0]
    const dStatus = String(d?.status ?? '')
    const total = money(o.price) + money(o.escrow_fee)
    return {
      id: String(o.id),
      orderNumber: o.order_number != null ? String(o.order_number) : null,
      status: mapStatus(String(o.status)),
      total,
      sellerId: o.seller_id,
      sellerName: sellerName.get(o.seller_id) ?? '',
      paymentMethod: null,
      placedAt: iso(o.created_at),
      paidAt: null,
      expectedMinutes: 0,
      deliveredAt: iso(o.digital_delivered_at),
      completedAt: iso(o.buyer_confirmed_at ?? o.escrow_released_at),
      autoConfirmed: false,
      replacements: 0,
      cancelledAt: o.status === 'CANCELLED' ? iso(o.updated_at) : null,
      items: [{ productId: String(o.product_id), title: o.product_title ?? '', unitPrice: total, quantity: Number(o.quantity ?? 1), imageUrl: firstImage(o.product_image) }],
      dispute: d ? {
        reason: d.reason, details: d.description ?? '', openedAt: iso(d.created_at),
        status: dStatus.startsWith('RESOLVED') ? 'resolved' : dStatus === 'UNDER_REVIEW' ? 'under_review' : 'open',
        resolution: dStatus === 'RESOLVED_REFUNDED' ? 'refund' : null,
        resolvedAt: dStatus.startsWith('RESOLVED') ? iso(d.updated_at) : null,
      } : null,
      refund: null,
    }
  })
}

async function loadOwnOrder(buyerUid: string, orderId: string): Promise<Row> {
  const { data, error } = await getServiceSupabase().rpc('buyer_get_order', { p_user_id: buyerUid, p_order_id: orderId })
  if (error) throw error
  const row = Array.isArray(data) ? data[0] : data
  if (!row || String(row.buyer_id) !== buyerUid) fail(404, 'not_found', 'Order not found')
  return row as Row
}

const DISPUTE_REASONS: Array<[RegExp, string]> = [
  [/not.?receiv|didn|পাইনি|আসেনি/i, 'NOT_RECEIVED'],
  [/wrong|ভুল/i, 'WRONG_ITEM'],
  [/fake|নকল/i, 'FAKE_OR_COUNTERFEIT'],
  [/work|invalid|expired|describ|কাজ|মেয়াদ|বর্ণনা/i, 'NOT_AS_DESCRIBED'],
]
const disputeReason = (text: string) => DISPUTE_REASONS.find(([re]) => re.test(text))?.[1] ?? 'OTHER'

async function orders(c: Ctx) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  const [, id, sub] = c.parts
  try { await sb.rpc('expire_pending_payment_orders', { p_limit: 200 }) } catch { /* never blocks reads */ }

  if (!id) {
    const { data, error } = await sb.rpc('buyer_list_orders', { p_user_id: token.uid })
    if (error) throw error
    const mine = ((data ?? []) as Row[]).filter((o) => String(o.buyer_id) === token.uid && o.status !== 'PENDING_PAYMENT')
    return ok(c.res, await toOrders(mine), { nextCursor: null })
  }

  if (c.method === 'GET' && !sub) return ok(c.res, (await toOrders([await loadOwnOrder(token.uid, id)]))[0])

  if (c.method === 'GET' && sub === 'delivery') {
    const order = await loadOwnOrder(token.uid, id)
    const { data, error } = await sb.rpc('buyer_get_digital_delivery', { p_buyer_id: token.uid, p_order_id: id })
    if (error) throw error
    const d = (Array.isArray(data) ? data[0] : data) as Row | null
    if (!d) fail(404, 'not_delivered', 'Not delivered yet')
    c.res.setHeader('Cache-Control', 'no-store, private')
    return ok(c.res, {
      deliveredAt: iso(d!.delivered_at ?? order.digital_delivered_at),
      instructions: '',
      fields: [{ label: 'Delivery details', labelBn: 'ডেলিভারির তথ্য', value: d!.delivery_text ?? '', secret: true }],
      files: [],
    })
  }

  if (c.method !== 'POST') fail(405, 'method_not_allowed', 'Method not allowed')
  const b = bodyOf(c.req)
  const order = await loadOwnOrder(token.uid, id)
  let result: { error: any }
  if (sub === 'confirm') {
    result = order.status === 'DIGITAL_DELIVERED'
      ? await sb.rpc('buyer_confirm_digital_delivery', { p_order_id: id, p_buyer_id: token.uid })
      : await sb.rpc('confirm_order_delivery', { p_order_id: id, p_buyer_id: token.uid })
  } else if (sub === 'cancel') {
    result = await sb.rpc('buyer_cancel_order', { p_order_id: id, p_buyer_id: token.uid })
  } else if (sub === 'dispute' || sub === 'refund') {
    const reasonText = String(b.reason ?? '')
    const evidence = (Array.isArray(b.evidenceUrls) ? b.evidenceUrls : []).slice(0, 4).map((u: unknown) => ownedUrl('dispute-evidence', id, u))
    const details = `${reasonText}${b.details ? `\n${b.details}` : ''}${sub === 'refund' ? '\n[Buyer asks for a refund]' : ''}`.trim()
    result = await sb.rpc('report_order_dispute', {
      p_order_id: id, p_buyer_id: token.uid,
      p_reason: sub === 'refund' && !/describ|কাজ/i.test(reasonText) ? 'NOT_RECEIVED' : disputeReason(reasonText),
      p_description: details || 'Problem with the order', p_evidence_urls: evidence,
    })
  } else {
    return fail(404, 'not_found', 'Unknown order action')
  }
  if (result.error) fail(409, 'conflict', String(result.error.message ?? 'Order changed'))
  return ok(c.res, (await toOrders([await loadOwnOrder(token.uid, id)]))[0])
}

// ---------------------------------------------------------------- checkout and payment

/**
 * One payment = one order = one product (how the website and its UddoktaPay functions work).
 * The app pays a multi-item cart as several payments in a row.
 */
async function checkout(c: Ctx) {
  if (c.method !== 'POST') fail(405, 'method_not_allowed', 'Method not allowed')
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  const key = String(c.req.headers['idempotency-key'] ?? '').slice(0, 100)
  if (!key) fail(400, 'idempotency_key_required', 'Idempotency-Key header required')

  const { data: seen } = await sb.from('mobile_checkout_requests').select('order_id, payment_url, total')
    .eq('idempotency_key', key).eq('buyer_id', token.uid).maybeSingle()
  if (seen?.payment_url) {
    return ok(c.res, { paymentId: seen.order_id, orderIds: [seen.order_id], total: seen.total, next: { type: 'redirect', url: seen.payment_url } })
  }

  const b = bodyOf(c.req)
  const items = Array.isArray(b.items) ? b.items : []
  if (items.length !== 1 || Number(items[0]?.qty ?? 1) !== 1 || !items[0]?.productId) {
    fail(422, 'one_item_per_payment', 'Send one product per checkout')
  }
  const { data: refund } = await sb.from('payment_accounts').select('id')
    .eq('user_id', token.uid).eq('purpose', 'BUYER_REFUND').eq('is_default', true).maybeSingle()
  if (!refund) fail(428, 'refund_account_required', 'Add a refund account first')

  const email = String(b.contact?.email ?? token.email ?? '').trim() || null
  const coupon = String(b.couponCode ?? '').trim()
  const created = coupon
    ? await sb.rpc('create_order_pending_payment_with_coupon', { p_product_id: items[0].productId, p_buyer_id: token.uid, p_delivery_address: null, p_delivery_email: email, p_coupon_code: coupon })
    : await sb.rpc('create_order_pending_payment', { p_product_id: items[0].productId, p_buyer_id: token.uid, p_delivery_address: null, p_delivery_email: email })
  if (created.error) {
    const why = String(created.error.message ?? 'Product unavailable')
    fail(409, /price|stock|sold|unavailable/i.test(why) ? 'price_changed' : 'order_rejected', why.slice(0, 200))
  }
  const orderId = typeof created.data === 'string' ? created.data : ''
  if (!orderId) fail(500, 'order_failed', 'Order could not be created')

  const { data: charge, error: chargeError } = await sb.functions.invoke<{ payment_url?: string; error?: string }>(
    'uddoktapay-create-charge', { body: { orderId, returnUrl: MOBILE_RETURN_URL } },
  )
  if (chargeError || !charge?.payment_url) {
    try { await sb.rpc('buyer_cancel_pending_order', { p_order_id: orderId, p_buyer_id: token.uid }) } catch { /* best effort */ }
    fail(502, 'gateway_unavailable', String(chargeError?.message ?? charge?.error ?? 'Payment could not be started').slice(0, 200))
  }
  const { data: order } = await sb.from('orders').select('price, escrow_fee').eq('id', orderId).maybeSingle()
  const total = money(order?.price) + money(order?.escrow_fee)
  await sb.from('mobile_checkout_requests').insert({ idempotency_key: key, buyer_id: token.uid, order_id: orderId, payment_url: charge!.payment_url, total })
  return ok(c.res, { paymentId: orderId, orderIds: [orderId], total, next: { type: 'redirect', url: charge!.payment_url } })
}

/** GET /payments/{orderId}: asks UddoktaPay (via the existing reconcile function) while still unpaid. */
async function payments(c: Ctx) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  const id = c.parts[1]
  if (!id) fail(404, 'not_found', 'Payment not found')
  const { data: order } = await sb.from('orders').select('id, buyer_id, status, price, escrow_fee').eq('id', id).maybeSingle()
  if (!order || String(order.buyer_id) !== token.uid) fail(404, 'not_found', 'Payment not found')
  let status = String(order!.status)
  if (status === 'PENDING_PAYMENT') {
    const invoiceId = q(c.req, 'invoiceId') || undefined
    const { data } = await sb.functions.invoke<{ status?: string }>('uddoktapay-reconcile-payment', { body: { orderId: id, invoiceId } })
    if (data?.status) status = data.status
  }
  const state = status === 'PENDING_PAYMENT' ? 'initiated' : status === 'CANCELLED' ? 'cancelled' : 'paid'
  return ok(c.res, { id, status: state, total: money(order!.price) + money(order!.escrow_fee), orderIds: [id] })
}

async function coupons(c: Ctx) {
  const token = await uid(c.req)
  const b = bodyOf(c.req)
  const items = Array.isArray(b.items) ? b.items : []
  if (items.length !== 1) fail(422, 'one_item_only', 'Coupons work on a single product')
  const { data, error } = await getServiceSupabase().rpc('validate_coupon', { p_code: String(b.code ?? ''), p_product_id: items[0].productId, p_buyer_id: token.uid })
  if (error) throw error
  const r = (Array.isArray(data) ? data[0] : data) as Row | null
  if (!r?.valid) fail(422, 'invalid_coupon', r?.message ?? 'Invalid coupon')
  return ok(c.res, { code: r!.normalized_code, kind: 'flat', value: money(r!.discount_amount), minSubtotal: 0, description: r!.message ?? '' })
}

/** The website requires a default refund account (bKash, Nagad, Rocket or Upay) before the first order. */
async function refundAccount(c: Ctx) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  if (c.method === 'PUT' || c.method === 'POST') {
    const b = bodyOf(c.req)
    const provider = String(b.provider ?? '').toUpperCase()
    const number = String(b.accountNumber ?? '').replace(/\D/g, '')
    if (!['BKASH', 'NAGAD', 'ROCKET', 'UPAY'].includes(provider)) fail(422, 'invalid_provider', 'Invalid provider')
    if (!/^01[3-9]\d{8}\d?$/.test(number)) fail(422, 'invalid_number', 'Invalid account number')
    await sb.from('payment_accounts').update({ is_default: false, updated_at: new Date().toISOString() })
      .eq('user_id', token.uid).eq('purpose', 'BUYER_REFUND')
    const { error } = await sb.from('payment_accounts').insert({
      user_id: token.uid, provider, purpose: 'BUYER_REFUND', transaction_type: 'SEND_MONEY', account_type: 'PERSONAL',
      account_number: number, account_holder_name: String(b.holderName ?? '').trim().slice(0, 80) || null, is_default: true,
    })
    if (error) throw error
  }
  const { data } = await sb.from('payment_accounts').select('provider, account_number, account_holder_name')
    .eq('user_id', token.uid).eq('purpose', 'BUYER_REFUND').eq('is_default', true).maybeSingle()
  if (!data) return ok(c.res, null)
  return ok(c.res, { provider: data.provider.toLowerCase(), accountNumberMasked: `•••${String(data.account_number).slice(-4)}`, holderName: data.account_holder_name ?? '' })
}

// ---------------------------------------------------------------- reviews, devices, notifications

async function submitReview(c: Ctx, productId: string) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  const b = bodyOf(c.req)
  const rating = Number(b.rating)
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) fail(422, 'invalid_rating', 'Rating must be 1-5')
  const { data: orders } = await sb.from('orders').select('id, seller_id').eq('buyer_id', token.uid).eq('product_id', productId).eq('status', 'COMPLETED')
  const { data: done } = await sb.from('reviews').select('order_id').eq('buyer_id', token.uid).eq('product_id', productId)
  const reviewed = new Set((done ?? []).map((r) => String(r.order_id)))
  const order = (orders ?? []).find((o) => !reviewed.has(String(o.id)))
  if (!order) fail(403, 'no_completed_order', 'Only buyers with a completed order can review')
  const { data: profile } = await sb.from('profiles').select('name').eq('id', token.uid).maybeSingle()
  const reviewId = crypto.randomUUID()
  const { error } = await sb.rpc('submit_order_review', {
    p_review_id: reviewId, p_order_id: order!.id, p_product_id: productId, p_seller_id: order!.seller_id,
    p_buyer_id: token.uid, p_buyer_name: profile?.name ?? '', p_rating: rating, p_comment: String(b.text ?? '').trim().slice(0, 1000),
  })
  if (error) fail(409, 'review_rejected', String(error.message))
  return ok(c.res, { id: reviewId, author: profile?.name || 'You', rating, text: String(b.text ?? ''), createdAt: new Date().toISOString(), verifiedBuyer: true })
}

async function devices(c: Ctx) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  if (c.method === 'DELETE' && c.parts[1]) {
    await sb.rpc('disable_notification_push_token', { p_user_id: token.uid, p_token: decodeURIComponent(c.parts[1]) })
    return ok(c.res, { ok: true })
  }
  const b = bodyOf(c.req)
  if (!b.token) fail(422, 'token_required', 'token required')
  const { error } = await sb.rpc('register_notification_push_token', { p_user_id: token.uid, p_token: String(b.token), p_platform: 'ANDROID', p_browser: String(b.locale ?? '') })
  if (error) throw error
  return ok(c.res, { ok: true })
}

async function notifications(c: Ctx) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  const [, id, sub] = c.parts
  if (c.method === 'POST' && id === 'read-all') { await sb.rpc('mark_all_notifications_read', { p_user_id: token.uid }); return ok(c.res, { ok: true }) }
  if (c.method === 'POST' && id && sub === 'read') { await sb.rpc('mark_notification_read', { p_notification_id: id, p_user_id: token.uid }); return ok(c.res, { ok: true }) }
  const { data, error } = await sb.rpc('get_my_notifications', { p_user_id: token.uid, p_limit: 60 })
  if (error) throw error
  return ok(c.res, ((data ?? []) as Row[]).map((n) => {
    const type = String(n.type ?? '').toUpperCase()
    const orderId = String(n.link ?? '').match(/\/orders\/([0-9a-f-]{36})/i)?.[1] ?? null
    return {
      id: String(n.id), type: type.includes('ORDER') || orderId ? 'order' : type.includes('PROMO') || type.includes('CAMPAIGN') ? 'promo' : 'system',
      title: n.title ?? '', message: n.body ?? '', createdAt: iso(n.created_at), read: Boolean(n.is_read), orderId,
      link: typeof n.link === 'string' ? n.link : null,
    }
  }), { nextCursor: null })
}


// ---------------------------------------------------------------- wishlist (the website's `favorites` table)

async function wishlist(c: Ctx) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  const id = c.parts[1]
  if (!id) {
    const { data, error } = await sb.from('favorites').select('product_id').eq('user_id', token.uid)
    if (error) throw error
    return ok(c.res, (data ?? []).map((r) => String(r.product_id)))
  }
  if (c.method === 'PUT') {
    const { data: exists } = await sb.from('public_products').select('id').eq('id', id).maybeSingle()
    if (!exists) fail(404, 'not_found', 'Product not found')
    const { error } = await sb.from('favorites').upsert({ user_id: token.uid, product_id: id }, { onConflict: 'user_id,product_id', ignoreDuplicates: true })
    if (error) throw error
  } else if (c.method === 'DELETE') {
    const { error } = await sb.from('favorites').delete().eq('user_id', token.uid).eq('product_id', id)
    if (error) throw error
  } else fail(405, 'method_not_allowed', 'Method not allowed')
  return ok(c.res, { ok: true })
}

// ---------------------------------------------------------------- chat: sellers (chat_threads) and support (support_cases)

const SUPPORT_ID = 'support'

async function openSupportCase(sb: ReturnType<typeof getServiceSupabase>, buyerUid: string) {
  const { data } = await sb.rpc('list_my_support_cases', { p_customer_id: buyerUid })
  const cases = (data ?? []) as Row[]
  return cases.find((x) => x.status === 'OPEN' || x.status === 'IN_PROGRESS') ?? cases[0] ?? null
}

async function chats(c: Ctx) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  const [, id, sub] = c.parts

  if (!id) {
    if (c.method === 'POST') {
      const b = bodyOf(c.req)
      const sellerId = String(b.sellerId ?? '').trim()
      if (!sellerId || sellerId === token.uid) fail(422, 'invalid_seller', 'Invalid seller')
      const productId = typeof b.productId === 'string' && b.productId.trim() ? b.productId.trim() : null
      const { data, error } = await sb.rpc('find_or_create_chat_thread', { p_buyer_id: token.uid, p_seller_id: sellerId, p_product_id: productId })
      if (error) throw error
      return ok(c.res, { id: String(data), type: 'seller', sellerId })
    }
    const { data, error } = await sb.rpc('list_my_chat_threads', { p_user_id: token.uid })
    if (error) throw error
    const mine = ((data ?? []) as Row[]).filter((t) => String(t.buyer_id) === token.uid)
    const { data: sellers } = await sb.from('profiles').select('id, name').in('id', mine.map((t) => t.seller_id))
    const name = new Map((sellers ?? []).map((p) => [p.id, p.name ?? '']))
    const list: Row[] = mine.map((t) => ({
      id: String(t.id), type: 'seller', sellerId: t.seller_id, title: name.get(t.seller_id) ?? '',
      unread: Number(t.buyer_unread_count ?? 0), lastMessage: t.last_message ?? '', lastMessageAt: iso(t.last_message_at),
    }))
    let supportUnread = 0
    try { supportUnread = Number((await sb.rpc('count_my_support_unread', { p_customer_id: token.uid })).data ?? 0) } catch { /* optional */ }
    list.push({ id: SUPPORT_ID, type: 'support', sellerId: null, title: 'Bikrikoro Support', unread: supportUnread, lastMessage: '', lastMessageAt: null })
    return ok(c.res, list)
  }

  if (sub !== 'messages') fail(404, 'not_found', 'Unknown chat route')

  // ---- support conversation (id "support"): the buyer's latest support case
  if (id === SUPPORT_ID) {
    if (c.method === 'POST') {
      const b = bodyOf(c.req)
      const text = String(b.text ?? '').trim().slice(0, 5000)
      if (!text && !(Array.isArray(b.attachments) && b.attachments.length)) fail(422, 'empty_message', 'Message required')
      const orderId = typeof b.orderId === 'string' && /^[0-9a-f-]{36}$/i.test(b.orderId) ? b.orderId : null
      const attachments = (Array.isArray(b.attachments) ? b.attachments : []).slice(0, 5).map((a: Row) => ({
        name: String(a.name ?? 'file').slice(0, 120), url: ownedUrl('support-attachments', token.uid, a.url),
        type: String(a.type ?? 'application/octet-stream').slice(0, 80), size: Math.max(0, Math.round(Number(a.size) || 0)),
      }))
      const open = await openSupportCase(sb, token.uid)
      if (open && (open.status === 'OPEN' || open.status === 'IN_PROGRESS')) {
        const { error } = await sb.rpc('send_my_support_case_message', { p_customer_id: token.uid, p_case_id: open.id, p_text: text || 'Attachment', p_attachments: attachments })
        if (error) throw error
      } else {
        const { error } = await sb.rpc('create_my_support_case', {
          p_customer_id: token.uid, p_category: orderId ? 'ORDER_PRODUCT' : 'OTHER',
          p_subject: (text || 'Attachment').slice(0, 60), p_order_id: orderId, p_initial_message: text || 'Attachment', p_attachments: attachments,
        })
        if (error) throw error
      }
      return ok(c.res, { ok: true })
    }
    const latest = await openSupportCase(sb, token.uid)
    if (!latest) return ok(c.res, [])
    const { data, error } = await sb.rpc('list_my_support_case_messages', { p_customer_id: token.uid, p_case_id: latest.id })
    if (error) throw error
    try { await sb.rpc('mark_my_support_case_read', { p_customer_id: token.uid, p_case_id: latest.id }) } catch { /* best effort */ }
    return ok(c.res, ((data ?? []) as Row[]).map((m) => ({ id: String(m.id), fromMe: String(m.sender_id) === token.uid, text: m.text ?? '', createdAt: iso(m.created_at), attachments: Array.isArray(m.attachments) ? m.attachments.slice(0, 5) : [] })))
  }

  // ---- seller conversation (id = chat_threads.id), only for the buyer side
  const { data: thread, error: threadError } = await sb.rpc('get_my_chat_thread', { p_user_id: token.uid, p_thread_id: id })
  if (threadError || !thread || String((thread as Row).buyer_id) !== token.uid) fail(404, 'not_found', 'Chat not found')

  if (c.method === 'POST') {
    const text = String(bodyOf(c.req).text ?? '').trim()
    if (!text || text.length > 5000) fail(422, 'invalid_message', 'Message must be 1-5000 characters')
    const { data, error } = await sb.rpc('send_chat_message', { p_sender_id: token.uid, p_thread_id: id, p_text: text })
    if (error) throw error
    return ok(c.res, { id: String(data) })
  }
  const { data, error } = await sb.rpc('list_my_chat_messages', { p_user_id: token.uid, p_thread_id: id })
  if (error) throw error
  try { await sb.rpc('mark_my_chat_thread_read', { p_user_id: token.uid, p_thread_id: id }) } catch { /* best effort */ }
  return ok(c.res, ((data ?? []) as Row[]).map((m) => ({ id: String(m.id), fromMe: String(m.sender_id) === token.uid, text: m.text ?? '', createdAt: iso(m.created_at) })))
}

/** POST /support/reports: "Report a problem" in the app becomes a support case in the website's support center. */
async function supportReports(c: Ctx) {
  const token = await uid(c.req)
  if (c.method !== 'POST') fail(405, 'method_not_allowed', 'Method not allowed')
  const b = bodyOf(c.req)
  const message = String(b.message ?? '').trim().slice(0, 5000)
  if (message.length < 5) fail(422, 'message_too_short', 'Please describe the problem')
  const category = String(b.category ?? '').toLowerCase()
  const mapped = category.includes('pay') ? 'PAYMENT' : category.includes('account') || category.includes('login') ? 'ACCOUNT_SECURITY' : category.includes('order') ? 'ORDER_PRODUCT' : 'REPORT_COMPLAINT'
  const { error } = await getServiceSupabase().rpc('create_my_support_case', {
    p_customer_id: token.uid, p_category: mapped, p_subject: (String(b.category ?? 'Problem') || 'Problem').slice(0, 60),
    p_order_id: null, p_initial_message: message, p_attachments: [],
  })
  if (error) throw error
  return ok(c.res, { ok: true })
}


// ---------------------------------------------------------------- uploads (signed, so the phone never holds a storage key)

const UPLOAD_BUCKETS: Record<string, { bucket: string; ext: string[]; max: number }> = {
  dispute: { bucket: 'dispute-evidence', ext: ['jpg', 'jpeg', 'png', 'webp'], max: 10 * 1024 * 1024 },
  support: { bucket: 'support-attachments', ext: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'pdf', 'txt', 'zip', 'doc', 'docx'], max: 10 * 1024 * 1024 },
}

function publicBase(bucket: string) {
  const url = getServiceSupabase().storage.from(bucket).getPublicUrl('x').data.publicUrl as string
  return url.slice(0, -1) // ".../object/public/<bucket>/"
}

/** A URL the app sends back must point into the bucket, inside the caller's own folder. */
function ownedUrl(bucket: string, folder: string, url: unknown): string {
  const value = String(url ?? '')
  if (!value.startsWith(`${publicBase(bucket)}${folder}/`) || value.length > 600) fail(422, 'invalid_attachment', 'Invalid attachment')
  return value
}

async function uploads(c: Ctx) {
  if (c.method !== 'POST' || c.parts[1] !== 'sign') fail(404, 'not_found', 'Unknown upload route')
  const token = await uid(c.req)
  const b = bodyOf(c.req)
  const kind = UPLOAD_BUCKETS[String(b.kind ?? '')]
  if (!kind) fail(422, 'invalid_kind', 'Invalid upload kind')
  const ext = String(b.fileName ?? '').split('.').pop()?.toLowerCase() ?? ''
  if (!kind.ext.includes(ext)) fail(422, 'invalid_file_type', 'This file type is not allowed')
  if (Number(b.size) > kind.max) fail(422, 'file_too_large', 'File is too large (10 MB max)')
  let folder = token.uid
  if (b.kind === 'dispute') {
    const orderId = String(b.orderId ?? '')
    await loadOwnOrder(token.uid, orderId) // 404 unless this is the buyer's own order
    folder = orderId
  }
  const path = `${folder}/${crypto.randomUUID()}.${ext}`
  const { data, error } = await getServiceSupabase().storage.from(kind.bucket).createSignedUploadUrl(path)
  if (error || !data) throw error ?? new Error('Signed upload failed')
  return ok(c.res, { uploadUrl: data.signedUrl, publicUrl: `${publicBase(kind.bucket)}${path}`, path })
}

// ---------------------------------------------------------------- follow sellers and product alerts

async function follows(c: Ctx, sellerId: string) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  if (c.method === 'POST') {
    if (sellerId === token.uid) fail(422, 'own_shop', 'You cannot follow your own shop')
    const { data, error } = await sb.rpc('toggle_seller_follow', { p_user_id: token.uid, p_seller_id: sellerId })
    if (error) throw error
    return ok(c.res, { following: Boolean(data) })
  }
  const { data } = await sb.from('seller_follows').select('seller_id').eq('user_id', token.uid).eq('seller_id', sellerId).maybeSingle()
  return ok(c.res, { following: Boolean(data) })
}

async function alerts(c: Ctx, productId: string) {
  const token = await uid(c.req)
  const sb = getServiceSupabase()
  if (c.method === 'POST') {
    const type = String(bodyOf(c.req).type ?? '')
    if (type !== 'PRICE_DROP' && type !== 'BACK_IN_STOCK') fail(422, 'invalid_type', 'Invalid alert type')
    const { data, error } = await sb.rpc('toggle_product_alert', { p_user_id: token.uid, p_product_id: productId, p_alert_type: type })
    if (error) throw error
    return ok(c.res, { type, enabled: Boolean(data) })
  }
  const { data } = await sb.from('product_alerts').select('alert_type').eq('user_id', token.uid).eq('product_id', productId)
  const on = new Set((data ?? []).map((r: Row) => String(r.alert_type)))
  return ok(c.res, { priceDrop: on.has('PRICE_DROP'), backInStock: on.has('BACK_IN_STOCK') })
}

// ---------------------------------------------------------------- campaigns (the website's promo banners)

async function campaigns(c: Ctx) {
  const sb = getServiceSupabase()
  const { data: banners } = await sb.from('promo_banners').select('id, image_url, target_category_id, target_product_id, sort_order').order('sort_order')
  const catIds = [...new Set((banners ?? []).map((x: Row) => x.target_category_id).filter(Boolean))]
  const { data: cats } = catIds.length ? await sb.from('categories').select('id, name').in('id', catIds) : { data: [] as Row[] }
  const catName = new Map<string, string>((cats ?? []).map((x: Row) => [String(x.id), String(x.name)] as [string, string]))
  const list = (banners ?? []).map((x: Row) => ({
    id: String(x.id),
    title: x.target_category_id ? (catName.get(String(x.target_category_id)) ?? 'Special offer') : 'Special offer',
    subtitle: '', color: null, endsAt: null,
    categoryIds: x.target_category_id ? [String(x.target_category_id)] : [],
    imageUrl: x.image_url,
    productId: x.target_product_id ?? null,
  }))
  c.res.setHeader('Cache-Control', 'public, max-age=300')
  if (c.parts[1] && c.parts[2] === 'products') {
    const banner = list.find((x) => x.id === c.parts[1])
    if (!banner) fail(404, 'not_found', 'Campaign not found')
    let query = publicProducts()
    if (banner!.productId) query = query.eq('id', banner!.productId)
    else if (banner!.categoryIds.length) query = query.in('category_id', banner!.categoryIds)
    const { data: items } = await query.order('popularity_score', { ascending: false }).limit(50)
    return ok(c.res, await toProducts(items ?? []))
  }
  if (c.parts[1]) {
    const one = list.find((x) => x.id === c.parts[1])
    if (!one) fail(404, 'not_found', 'Campaign not found')
    return ok(c.res, one)
  }
  return ok(c.res, list)
}


// ---------------------------------------------------------------- generic gateway: new app features without a website deploy

/**
 * POST /rpc/{function}: calls a website Postgres function that is listed in `mobile_rpc_allowlist`.
 * The signed-in user's id is always injected into the function's `user_param`; the app cannot send another one.
 * Only parameters named in `allowed_params` are passed on. See supabase/migrations/137_mobile_rpc_gateway.sql.
 */
async function rpcGateway(c: Ctx) {
  if (c.method !== 'POST') fail(405, 'method_not_allowed', 'Method not allowed')
  const token = await uid(c.req)
  const name = String(c.parts[1] ?? '')
  if (!/^[a-z_][a-z0-9_]{2,63}$/.test(name)) fail(404, 'not_found', 'Unknown action')
  const sb = getServiceSupabase()
  const { data: rule, error: ruleError } = await sb.from('mobile_rpc_allowlist')
    .select('user_param, allowed_params, enabled').eq('function_name', name).maybeSingle()
  if (ruleError) throw ruleError
  if (!rule || !rule.enabled) fail(403, 'not_allowed', 'This action is not enabled')

  const input = bodyOf(c.req)
  const args: Row = {}
  for (const key of (rule!.allowed_params ?? []) as string[]) {
    if (Object.prototype.hasOwnProperty.call(input, key)) args[key] = input[key]
  }
  if (rule!.user_param) args[rule!.user_param as string] = token.uid // always the caller, never from the app

  const { data, error } = await sb.rpc(name, args)
  if (error) fail(400, 'rpc_failed', String(error.message ?? 'Action failed').slice(0, 200))
  if (JSON.stringify(data ?? null).length > 1_000_000) fail(413, 'too_large', 'Result too large')
  return ok(c.res, data ?? null)
}

// ---------------------------------------------------------------- router

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const path = String(req.url ?? '').split('?')[0].replace(/^\/+/, '').replace(/^api\/v1\/?/, '').replace(/^v1\/?/, '')
  const parts = path.split('/').filter(Boolean).map((p) => decodeURIComponent(p))
  const c: Ctx = { req, res, parts, method: (req.method ?? 'GET').toUpperCase() }
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Mobile-Api', API_VERSION)
  try {
    switch (parts[0]) {
      case 'health': return ok(res, { version: API_VERSION, time: new Date().toISOString() })
      case 'categories': return await categories(c)
      case 'products':
        if (parts[2] === 'reviews' && c.method === 'POST') return await submitReview(c, parts[1])
        if (parts[2] === 'alerts') return await alerts(c, parts[1])
        return await products(c)
      case 'sellers':
        if (parts[2] === 'follow') return await follows(c, parts[1])
        return await sellers(c)
      case 'search': return await search(c)
      case 'campaigns': return await campaigns(c)
      case 'uploads': return await uploads(c)
      case 'rpc': return await rpcGateway(c)
      case 'me': return await me(c)
      case 'auth': if (parts[1] === 'revoke-sessions') return await revokeSessions(c); break
      case 'orders': return await orders(c)
      case 'checkout': return await checkout(c)
      case 'payments': return await payments(c)
      case 'coupons': return await coupons(c)
      case 'refund-account': return await refundAccount(c)
      case 'devices': return await devices(c)
      case 'notifications': return await notifications(c)
      case 'wishlist': return await wishlist(c)
      case 'chats': return await chats(c)
      case 'support': if (parts[1] === 'reports') return await supportReports(c); break
    }
    return res.status(404).json({ error: { code: 'not_found', message: 'Unknown API route' } })
  } catch (error) {
    if (isAuthError(error) || (error instanceof Error && /id token|auth\/|Firebase ID token/i.test(error.message))) {
      return res.status(401).json({ error: { code: 'unauthorized', message: 'Sign in required' } })
    }
    if (error instanceof HttpError) return res.status(error.status).json({ error: { code: error.code, message: error.message } })
    console.error('mobile-v1 failed:', path, error)
    return res.status(500).json({ error: { code: 'server_error', message: 'Something went wrong' } })
  }
}
