import { Hono } from 'hono'
import { ensureLatest21hAiSnapshot, getAdminAiUsageReport } from '../aiTelemetry'
import { requireAdmin, requireSuperAdmin } from '../authMiddleware'
import { getOrCreateCreatorMetricsToken } from '../creatorApi'
import { nowShanghaiIso, verifyPassword } from '../crypto'
import {
  GROWTH_SUPER_ADMIN_KEYS,
  adminUpdateUser,
  createInviteCodes,
  createUser,
  getAdminStats,
  getEffectiveAccessMode,
  getSiteSettings,
  getUserById,
  getUserByUsername,
  getUserPlainPassword,
  getUserState,
  isValidAccessMode,
  isValidGrowthStage,
  isValidOnlineCounterMode,
  isValidOnlineRealScope,
  listInviteCodes,
  listUsersWithStats,
  logAudit,
  revokeInviteCode,
  saveSiteSettings,
  toPublicUser,
} from '../db'
import {
  deleteEditorialOverride,
  deleteFeedback,
  getEditorialOverridesDoc,
  getPushConfig,
  getWaitlistEntryById,
  listAuditLogs,
  listFeedback,
  listPushLogs,
  listWaitlistEntries,
  logPush,
  savePushConfig,
  titleFingerprint,
  updateFeedback,
  updateWaitlistEntryStatus,
  upsertEditorialOverride,
} from '../dbExtras'
import {
  approvePredictionProposal,
  listDailyPredictions,
  listPredictionProposals,
  purgePredictionArenaEdgeCache,
  rejectPredictionProposal,
  runPredictionArenaCron,
  settleDailyPrediction,
} from '../predictionArena'
import {
  claimAdminSelfDevice,
  getAdminTrafficReport,
  purgePresenceStatusEdgeCache,
  setAdminIpManualTag,
  unclaimAdminSelfDevice,
} from '../presence'
import {
  QUOTES_CACHE_KEY,
  fetchAndBuildMarketQuotes,
  getDefaultEdgeCache,
  publishMarketQuotesEdgeToR2,
} from '../quotes'
import type { AccessMode, Env, HonoVariables, UserRole } from '../types'
import { getWireLatestDoc, runWireCron } from '../wireCron'

const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{3,32}$/

export const adminRoutes = new Hono<{ Bindings: Env; Variables: HonoVariables }>()

adminRoutes.use('*', requireAdmin)

adminRoutes.get('/overview', async (c) => {
  const admin = c.get('user')!
  const stats = await getAdminStats(c.env.DB)
  let manifestSummary: Record<string, unknown> = {}
  try {
    const obj = await c.env.R2_DATA.get('data/manifest.json')
    if (obj) {
      const m = (await obj.json()) as Record<string, unknown>
      const smart = (m.smart as Record<string, unknown> | undefined) || {}
      const raw = (m.raw as Record<string, unknown> | undefined) || {}
      manifestSummary = {
        smart_batch_id: smart.latest_batch_id || smart.batch_id,
        smart_generated_at: smart.generated_at,
        raw_summary: raw.summary,
        v3: m.v3,
      }
    }
  } catch {
    manifestSummary = {}
  }

  return c.json({
    admin: toPublicUser(admin),
    stats,
    data_status: manifestSummary,
    server_time: nowShanghaiIso(),
  })
})

adminRoutes.get('/users', async (c) => {
  const users = await listUsersWithStats(c.env.DB)
  return c.json({ users })
})

adminRoutes.post('/users/:userId/reveal-password', requireSuperAdmin, async (c) => {
  const admin = c.get('user')!
  const userId = Number(c.req.param('userId'))
  const body = (await c.req.json().catch(() => ({}))) as { admin_password?: string }
  const freshAdmin = await getUserById(c.env.DB, admin.id)
  if (!freshAdmin || !(await verifyPassword(body.admin_password || '', freshAdmin.password_hash))) {
    return c.json({ detail: '管理员二次口令验证失败，无权查看用户密码' }, 403)
  }
  const target = await getUserById(c.env.DB, userId)
  if (!target) {
    return c.json({ detail: '用户不存在' }, 404)
  }
  const plain = await getUserPlainPassword(c.env, userId)
  await logAudit(c.env.DB, {
    action: 'admin_reveal_password',
    userId: admin.id,
    username: admin.username,
    detail: `Verified Level-1 identity to inspect password status for @${target.username}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, password_plain: plain })
})

adminRoutes.post('/users', requireSuperAdmin, async (c) => {
  const admin = c.get('user')!
  const body = (await c.req.json().catch(() => ({}))) as {
    username?: string
    password?: string
    display_name?: string
    email?: string
    phone?: string
    role?: string
  }
  const uname = (body.username || '').trim()
  const pw = body.password || ''
  if (!USERNAME_RE.test(uname)) {
    return c.json({ detail: '用户名须为 3–32 位字母、数字、下划线或中文' }, 400)
  }
  if (pw.length < 6 || pw.length > 128) {
    return c.json({ detail: '密码长度须为 6–128 位' }, 400)
  }
  if (await getUserByUsername(c.env.DB, uname)) {
    return c.json({ detail: '该用户名已存在' }, 409)
  }
  const role: UserRole =
    body.role === 'user' || body.role === 'admin' || body.role === 'super_admin' ? body.role : 'admin'
  const created = await createUser(c.env, {
    username: uname,
    password: pw,
    displayName: (body.display_name || '').trim() || uname,
    email: (body.email || '').trim(),
    phone: (body.phone || '').trim(),
    role,
    ip: c.get('clientIp'),
  })
  await logAudit(c.env.DB, {
    action: 'admin_create_account',
    userId: admin.id,
    username: admin.username,
    detail: `Created account @${uname} role=${role}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, user: toPublicUser(created) })
})

adminRoutes.get('/users/:userId/data', async (c) => {
  const admin = c.get('user')!
  const userId = Number(c.req.param('userId'))
  const target = await getUserById(c.env.DB, userId)
  if (!target) return c.json({ detail: '用户不存在' }, 404)
  const st = await getUserState(c.env, userId)
  await logAudit(c.env.DB, {
    action: 'admin_view_user_data',
    userId: admin.id,
    username: admin.username,
    detail: `Inspected encrypted state of user #${userId} (${target.username})`,
    ip: c.get('clientIp'),
  })
  return c.json({
    user: toPublicUser(target),
    has_state: st !== null,
    updated_at: st ? st.updated_at : null,
    counts: st ? st.counts : null,
    state: st ? st.state : null,
  })
})

adminRoutes.patch('/users/:userId', async (c) => {
  const admin = c.get('user')!
  const userId = Number(c.req.param('userId'))
  const body = (await c.req.json().catch(() => ({}))) as {
    is_active?: boolean
    new_password?: string
    display_name?: string
    email?: string
    phone?: string
    role?: string
  }

  const isSuper = admin.role === 'super_admin'
  if ((body.new_password || body.role) && !isSuper) {
    return c.json({ detail: '权限不足：二级管理员无法直接修改用户密码或变更管理员权限，请联系一级管理员' }, 403)
  }
  if (userId === admin.id) {
    if (body.is_active === false) {
      return c.json({ detail: '不能停用当前登录的管理员账号' }, 400)
    }
    if (body.role && body.role !== admin.role) {
      return c.json({ detail: '不能降级当前登录的一级管理员自身权限' }, 400)
    }
  }
  const target = await getUserById(c.env.DB, userId)
  if (!target) return c.json({ detail: '用户不存在' }, 404)
  if (!isSuper && (target.role === 'admin' || target.role === 'super_admin')) {
    return c.json({ detail: '权限不足：二级管理员无法操作其他管理员账号' }, 403)
  }

  const updated = await adminUpdateUser(c.env, {
    userId,
    isActive: body.is_active,
    newPassword: body.new_password,
    displayName: body.display_name,
    email: body.email,
    phone: body.phone,
    role: body.role,
    actorUsername: admin.username,
    ip: c.get('clientIp'),
  })
  if (!updated) return c.json({ detail: '用户不存在' }, 404)
  return c.json({ ok: true, user: toPublicUser(updated) })
})

// ---------------- One-Time Invite Code Management ----------------

adminRoutes.get('/invite-codes', async (c) => {
  const limit = Number(c.req.query('limit') || 100)
  const items = await listInviteCodes(c.env.DB, limit)
  return c.json({ items })
})

adminRoutes.post('/invite-codes', async (c) => {
  const admin = c.get('user')!
  const body = (await c.req.json().catch(() => ({}))) as {
    count?: number
    note?: string
    expires_days?: number | null
  }
  const created = await createInviteCodes(c.env.DB, {
    count: body.count ?? 1,
    note: body.note ?? '',
    expiresInDays: body.expires_days ?? null,
    createdBy: admin.username,
  })
  await logAudit(c.env.DB, {
    action: 'admin_create_invite_codes',
    userId: admin.id,
    username: admin.username,
    detail: `Generated ${created.length} invite code(s) note="${(body.note || '').slice(0, 40)}"`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, items: created })
})

adminRoutes.delete('/invite-codes/:code', async (c) => {
  const admin = c.get('user')!
  const code = decodeURIComponent(c.req.param('code'))
  const revoked = await revokeInviteCode(c.env.DB, code)
  if (!revoked) {
    return c.json({ detail: '邀请码不存在或已被使用，无法作废' }, 404)
  }
  await logAudit(c.env.DB, {
    action: 'admin_revoke_invite_code',
    userId: admin.id,
    username: admin.username,
    detail: `Revoked invite code ${code}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true })
})

// ---------------- Audit Logs, Push Config & Site Settings ----------------

adminRoutes.get('/audit-logs', async (c) => {
  const limit = Number(c.req.query('limit') || 100)
  return c.json({ logs: await listAuditLogs(c.env.DB, limit) })
})

adminRoutes.get('/push-config', async (c) => {
  return c.json({ config: await getPushConfig(c.env, 'global') })
})

adminRoutes.put('/push-config', async (c) => {
  const admin = c.get('user')!
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const ts = await savePushConfig(c.env, body, 'global')
  await logAudit(c.env.DB, {
    action: 'admin_save_push_config',
    userId: admin.id,
    username: admin.username,
    detail: `Updated global push config (enabled=${Boolean(body.enabled)})`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, updated_at: ts })
})

adminRoutes.post('/push-test', async (c) => {
  const admin = c.get('user')!
  const cfg = await getPushConfig(c.env, 'global')
  const siteUrl = String(cfg.site_url || c.env.SITE_PUBLIC_URL || 'https://mirrorinfo.xyz').replace(/\/+$/, '')
  const text = `【镜信 MirrorBrief 测试推送】\n来自 Cloudflare Workers 边缘后端的连通性测试。\n访问工作台：${siteUrl}/`
  const results: Array<{ channel: string; status: string; error?: string }> = []

  const postWebhook = async (channel: string, url: string, payload: unknown) => {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (r.ok) {
        await logPush(c.env.DB, { channel, status: 'ok', batchId: 'test', summary: 'Push test ok' })
        results.push({ channel, status: 'ok' })
      } else {
        const msg = `HTTP ${r.status}`
        await logPush(c.env.DB, { channel, status: 'error', batchId: 'test', errorMsg: msg })
        results.push({ channel, status: 'error', error: msg })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await logPush(c.env.DB, { channel, status: 'error', batchId: 'test', errorMsg: msg })
      results.push({ channel, status: 'error', error: msg })
    }
  }

  if (String(cfg.feishu_webhook || '').trim()) {
    await postWebhook('feishu', String(cfg.feishu_webhook).trim(), {
      msg_type: 'text',
      content: { text },
    })
  }
  if (String(cfg.wecom_webhook || '').trim()) {
    await postWebhook('wecom', String(cfg.wecom_webhook).trim(), {
      msgtype: 'text',
      text: { content: text },
    })
  }
  if (String(cfg.dingtalk_webhook || '').trim()) {
    await postWebhook('dingtalk', String(cfg.dingtalk_webhook).trim(), {
      msgtype: 'text',
      text: { content: text },
    })
  }
  if (String(cfg.telegram_bot_token || '').trim() && String(cfg.telegram_chat_id || '').trim()) {
    await postWebhook(
      'telegram',
      `https://api.telegram.org/bot${String(cfg.telegram_bot_token).trim()}/sendMessage`,
      {
        chat_id: String(cfg.telegram_chat_id).trim(),
        text,
        disable_web_page_preview: true,
      },
    )
  }

  await logAudit(c.env.DB, {
    action: 'admin_push_test',
    userId: admin.id,
    username: admin.username,
    detail: `Dispatched test push to ${results.length} channels`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, results })
})

adminRoutes.get('/push-logs', async (c) => {
  const limit = Number(c.req.query('limit') || 50)
  return c.json({ logs: await listPushLogs(c.env.DB, limit) })
})

adminRoutes.get('/site-settings', async (c) => {
  return c.json(await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE), 200, {
    'Cache-Control': 'no-store',
  })
})

adminRoutes.put('/site-settings', async (c) => {
  const admin = c.get('user')!
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const hasSuperKey = Object.keys(body).some(
    (k) => GROWTH_SUPER_ADMIN_KEYS.has(k) && body[k] !== undefined,
  )
  if (hasSuperKey && admin.role !== 'super_admin') {
    return c.json({ detail: '仅一级最高管理员可修改全站访问门禁模式与阶段营销策略' }, 403)
  }

  const hasAccessMode = Object.prototype.hasOwnProperty.call(body, 'access_mode') && body.access_mode !== undefined
  const hasGrowthStage = Object.prototype.hasOwnProperty.call(body, 'growth_stage') && body.growth_stage !== undefined
  let oldMode: AccessMode | null = null
  let newMode: AccessMode | null = null

  if (hasAccessMode) {
    const rawMode = typeof body.access_mode === 'string' ? body.access_mode.trim() : ''
    if (!isValidAccessMode(rawMode)) {
      return c.json({ detail: '无效的访问门禁模式，仅支持 public / invite_only / private_gate' }, 400)
    }
    oldMode = await getEffectiveAccessMode(c.env.DB, c.env.SITE_ACCESS_MODE, { bypassCache: true })
    newMode = rawMode
    body.access_mode = rawMode
  }

  if (hasGrowthStage) {
    const rawStage = typeof body.growth_stage === 'string' ? body.growth_stage.trim() : ''
    if (!isValidGrowthStage(rawStage)) {
      return c.json(
        {
          detail:
            '无效的增长阶段，仅支持 stage_1_cold_start / stage_2_soft_invite / stage_3_scarcity_invite / stage_4_elite_circle',
        },
        400,
      )
    }
    body.growth_stage = rawStage
  }

  if (Object.prototype.hasOwnProperty.call(body, 'online_counter_mode') && body.online_counter_mode !== undefined) {
    const rawOnlineMode = typeof body.online_counter_mode === 'string' ? body.online_counter_mode.trim() : ''
    if (!isValidOnlineCounterMode(rawOnlineMode)) {
      return c.json({ detail: '无效的在线人数模式，仅支持 real / simulated' }, 400)
    }
    body.online_counter_mode = rawOnlineMode
  }

  if (Object.prototype.hasOwnProperty.call(body, 'online_real_scope') && body.online_real_scope !== undefined) {
    const rawScope = typeof body.online_real_scope === 'string' ? body.online_real_scope.trim() : ''
    if (!isValidOnlineRealScope(rawScope)) {
      return c.json({ detail: '无效的真实在线范围，仅支持 all / logged_in / guest' }, 400)
    }
    body.online_real_scope = rawScope
  }

  const res = await saveSiteSettings(c.env.DB, body, c.env.SITE_ACCESS_MODE)
  if (Object.keys(body).some((k) => k.startsWith('online_'))) {
    await purgePresenceStatusEdgeCache()
  }
  await logAudit(c.env.DB, {
    action: 'admin_update_site_settings',
    userId: admin.id,
    username: admin.username,
    detail: `Updated settings keys=${Object.keys(body).sort().join(',')} stage=${String(res.growth_stage)}`,
    ip: c.get('clientIp'),
  })
  if (hasAccessMode && oldMode && newMode && oldMode !== newMode) {
    await logAudit(c.env.DB, {
      action: 'admin_change_access_mode',
      userId: admin.id,
      username: admin.username,
      detail: `全站访问门禁模式变更：${oldMode} -> ${newMode}`,
      ip: c.get('clientIp'),
    })
  }
  return c.json({ ok: true, ...res })
})

// ---------------- Stage 3/4 Invite Waitlist Management ----------------

adminRoutes.get('/waitlist', async (c) => {
  const statusFilter = (c.req.query('status') || '').trim()
  const limit = Number(c.req.query('limit') || 100)
  const items = await listWaitlistEntries(c.env.DB, { statusFilter, limit })
  return c.json({ items })
})

adminRoutes.post('/waitlist/:id/approve', async (c) => {
  const admin = c.get('user')!
  const id = Number(c.req.param('id'))
  const existing = await getWaitlistEntryById(c.env.DB, id)
  if (!existing) return c.json({ detail: '候补申请记录不存在' }, 404)
  if (existing.status === 'approved' && existing.assigned_code) {
    return c.json({ ok: true, item: existing, code: existing.assigned_code })
  }
  const codes = await createInviteCodes(c.env.DB, {
    count: 1,
    note: `候补批准#${id}(${existing.contact.slice(0, 24)})`,
    expiresInDays: 30,
    createdBy: admin.username,
  })
  const assignedCode = codes[0]?.code || ''
  const updated = await updateWaitlistEntryStatus(c.env.DB, {
    id,
    status: 'approved',
    assignedCode,
  })
  await logAudit(c.env.DB, {
    action: 'admin_approve_waitlist',
    userId: admin.id,
    username: admin.username,
    detail: `Approved waitlist #${id} contact=${existing.contact.slice(0, 48)} code=${assignedCode}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, item: updated, code: assignedCode })
})

adminRoutes.post('/waitlist/:id/reject', async (c) => {
  const admin = c.get('user')!
  const id = Number(c.req.param('id'))
  const existing = await getWaitlistEntryById(c.env.DB, id)
  if (!existing) return c.json({ detail: '候补申请记录不存在' }, 404)
  const updated = await updateWaitlistEntryStatus(c.env.DB, {
    id,
    status: 'rejected',
    assignedCode: '',
  })
  await logAudit(c.env.DB, {
    action: 'admin_reject_waitlist',
    userId: admin.id,
    username: admin.username,
    detail: `Rejected waitlist #${id} contact=${existing.contact.slice(0, 48)}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, item: updated })
})

// ---------------- Feedback Admin ----------------

adminRoutes.get('/feedback', async (c) => {
  const statusFilter = (c.req.query('status') || '').trim()
  const limit = Number(c.req.query('limit') || 150)
  return c.json({ items: await listFeedback(c.env.DB, { limit, statusFilter }) })
})

adminRoutes.patch('/feedback/:feedbackId', async (c) => {
  const admin = c.get('user')!
  const feedbackId = Number(c.req.param('feedbackId'))
  const body = (await c.req.json().catch(() => ({}))) as { status?: string; admin_reply?: string }
  const updated = await updateFeedback(c.env.DB, {
    feedbackId,
    status: body.status,
    adminReply: body.admin_reply,
    actorUsername: admin.username,
  })
  if (!updated) return c.json({ detail: '反馈记录不存在' }, 404)
  await logAudit(c.env.DB, {
    action: 'admin_reply_feedback',
    userId: admin.id,
    username: admin.username,
    detail: `Feedback #${feedbackId} status=${updated.status}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, item: updated })
})

adminRoutes.delete('/feedback/:feedbackId', async (c) => {
  const admin = c.get('user')!
  const feedbackId = Number(c.req.param('feedbackId'))
  const deleted = await deleteFeedback(c.env.DB, feedbackId)
  if (!deleted) return c.json({ detail: '反馈记录不存在' }, 404)
  await logAudit(c.env.DB, {
    action: 'admin_delete_feedback',
    userId: admin.id,
    username: admin.username,
    detail: `Deleted feedback #${feedbackId}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true })
})

// ---------------- Editorial Content & Heavy Scheduling ----------------

adminRoutes.get('/content', async (c) => {
  const eventsOut: Array<Record<string, unknown>> = []
  for (const cat of ['finance', 'global', 'tech', 'general']) {
    try {
      const obj = await c.env.R2_DATA.get(`analysis_${cat}.json`)
      if (!obj) continue
      const doc = (await obj.json()) as { events?: Array<Record<string, unknown>> }
      for (const ev of doc.events || []) {
        if (!ev || typeof ev !== 'object') continue
        const title = String(ev.title || '')
        eventsOut.push({
          event_id: ev.event_id,
          title,
          title_fingerprint: titleFingerprint(title),
          category: ev.category || cat,
          severity_tier: ev.severity_tier || 'B',
          heavy_reason_tag: ev.heavy_reason_tag ?? null,
          importance: ev.importance || 'normal',
          published_at: ev.latest_reported_at || ev.first_reported_at || ev.published_at || null,
          source_count: Array.isArray(ev.sources) ? ev.sources.length : 0,
        })
      }
    } catch {
      continue
    }
  }

  const wireDoc = await getWireLatestDoc(c.env)
  const wireItems = Array.isArray(wireDoc.items) ? (wireDoc.items as Array<Record<string, unknown>>) : []
  const wireOut = wireItems.slice(0, 80).map((w) => {
    const title = String(w.title || '')
    return {
      id: w.id,
      title,
      title_fingerprint: titleFingerprint(title),
      category: w.category || 'general',
      severity_tier: w.severity_tier || 'B',
      heavy_reason_tag: w.heavy_reason_tag ?? null,
      importance: w.importance || 'normal',
      source_name: w.source_name || '',
      published_at: w.published_at || null,
    }
  })

  const overrides = await getEditorialOverridesDoc(c.env.DB)
  return c.json({ events: eventsOut, wire: wireOut, overrides })
})

adminRoutes.put('/editorial-overrides', async (c) => {
  const admin = c.get('user')!
  const body = (await c.req.json().catch(() => ({}))) as {
    key?: string
    target_type?: string
    event_id?: string
    title?: string
    title_fingerprint?: string
    severity_override?: string | null
    heavy_reason_tag?: string | null
    pinned?: boolean
    hidden?: boolean
  }
  if (!body.key || !body.key.trim()) {
    return c.json({ detail: '无效的置顶/标注主键' }, 400)
  }
  const saved = await upsertEditorialOverride(c.env.DB, {
    key: body.key,
    targetType: body.target_type || 'event',
    eventId: body.event_id || '',
    title: body.title || '',
    titleFingerprint: body.title_fingerprint,
    severityOverride: body.severity_override,
    heavyReasonTag: body.heavy_reason_tag,
    pinned: body.pinned,
    hidden: body.hidden,
    updatedBy: admin.username,
  })
  await logAudit(c.env.DB, {
    action: 'admin_editorial_override',
    userId: admin.id,
    username: admin.username,
    detail: `Override key=${body.key} sev=${body.severity_override || '-'} pinned=${Boolean(body.pinned)} hidden=${Boolean(body.hidden)}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, overrides: saved })
})

adminRoutes.delete('/editorial-overrides/:key', async (c) => {
  const admin = c.get('user')!
  const key = decodeURIComponent(c.req.param('key'))
  const { removed, doc } = await deleteEditorialOverride(c.env.DB, key)
  if (removed) {
    await logAudit(c.env.DB, {
      action: 'admin_delete_editorial_override',
      userId: admin.id,
      username: admin.username,
      detail: `Cleared editorial override key=${key}`,
      ip: c.get('clientIp'),
    })
  }
  return c.json({ ok: true, overrides: doc })
})

adminRoutes.post('/sync-now', async (c) => {
  const admin = c.get('user')!
  const [wireRes, quotesDoc] = await Promise.all([
    runWireCron(c.env, { forcePublishR2: true }),
    fetchAndBuildMarketQuotes(c.env),
  ])

  if (quotesDoc.status === 'ok') {
    await publishMarketQuotesEdgeToR2(c.env, quotesDoc)
  }

  const cache = getDefaultEdgeCache()
  if (cache) {
    try {
      await cache.delete(new Request(QUOTES_CACHE_KEY))
    } catch {
      // Ignore
    }
  }

  let smartBatchId = ''
  let rawBatchId = ''
  try {
    const manObj = await c.env.R2_DATA.get('data/manifest.json')
    if (manObj) {
      const m = (await manObj.json()) as Record<string, unknown>
      smartBatchId = String((m.smart as Record<string, unknown> | undefined)?.latest_batch_id || '')
      rawBatchId = String((m.raw as Record<string, unknown> | undefined)?.latest_batch_id || '')
    }
  } catch {
    // Keep empty
  }

  const wireDoc = await getWireLatestDoc(c.env)
  const wireTotal = Array.isArray(wireDoc.items) ? wireDoc.items.length : 0
  const quotesCount = quotesDoc.quotes ? Object.keys(quotesDoc.quotes).length : 0

  await logAudit(c.env.DB, {
    action: 'admin_manual_sync',
    userId: admin.id,
    username: admin.username,
    detail: `边缘同步完成：快讯新增/刷新 ${wireRes.inserted} 条（当前 ${wireTotal} 条），行情 ${quotesCount} 项`,
    ip: c.get('clientIp'),
  })

  return c.json({
    ok: true,
    base: c.env.DATA_PUBLIC_BASE_URL || 'https://data.mirrorinfo.xyz',
    updated: wireRes.inserted,
    failed: [],
    forced: true,
    smart_batch_id: smartBatchId,
    raw_batch_id: rawBatchId,
    wire_updated_at: wireRes.updated_at,
    wire_total: wireTotal,
    quotes_count: quotesCount,
  })
})

// ---------------- Prediction Arena & User Proposals Admin ----------------

adminRoutes.get('/predictions/proposals', async (c) => {
  const statusFilter = (c.req.query('status') || '').trim()
  const items = await listPredictionProposals(c.env.DB, { statusFilter, limit: 100 })
  return c.json({ items }, 200, { 'Cache-Control': 'no-store' })
})

adminRoutes.post('/predictions/proposals/:id/approve', async (c) => {
  const admin = c.get('user')!
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id) || id <= 0) {
    return c.json({ detail: '无效的提案 ID' }, 400)
  }
  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  const rewardsEnabled = settings.prediction_rewards_enabled !== false
  const res = await approvePredictionProposal(c.env.DB, { proposalId: id, rewardsEnabled })
  if (!res.proposal) {
    return c.json({ detail: '预测提案不存在' }, 404)
  }
  if (!res.already_approved) {
    await purgePredictionArenaEdgeCache()
    await logAudit(c.env.DB, {
      action: 'admin_approve_prediction_proposal',
      userId: admin.id,
      username: admin.username,
      detail: `Approved proposal #${id} by @${res.proposal.username} -> ${res.prediction?.id || ''}`,
      ip: c.get('clientIp'),
    })
  }
  return c.json({ ok: true, ...res })
})

adminRoutes.post('/predictions/proposals/:id/reject', async (c) => {
  const admin = c.get('user')!
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id) || id <= 0) {
    return c.json({ detail: '无效的提案 ID' }, 400)
  }
  const updated = await rejectPredictionProposal(c.env.DB, id)
  if (!updated) {
    return c.json({ detail: '预测提案不存在' }, 404)
  }
  await logAudit(c.env.DB, {
    action: 'admin_reject_prediction_proposal',
    userId: admin.id,
    username: admin.username,
    detail: `Rejected proposal #${id} by @${updated.username}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, proposal: updated })
})

adminRoutes.get('/predictions/daily', async (c) => {
  const items = await listDailyPredictions(c.env.DB, 80)
  return c.json({ items }, 200, { 'Cache-Control': 'no-store' })
})

adminRoutes.post('/predictions/:predictionId/settle', async (c) => {
  const admin = c.get('user')!
  const predictionId = decodeURIComponent(c.req.param('predictionId') || '').trim()
  if (!predictionId) {
    return c.json({ detail: '无效的预测条目 ID' }, 400)
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    outcome?: string
    settled_value?: number | null
  }
  const outcome = String(body.outcome || '').trim().toLowerCase()
  if (outcome !== 'yes' && outcome !== 'no' && outcome !== 'void') {
    return c.json({ detail: '结算结果仅支持 yes / no / void' }, 400)
  }
  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  const res = await settleDailyPrediction(c.env.DB, {
    predictionId,
    outcome,
    settledValue: body.settled_value ?? null,
    rewardsEnabled: settings.prediction_rewards_enabled !== false,
  })
  await purgePredictionArenaEdgeCache()
  await logAudit(c.env.DB, {
    action: 'admin_settle_prediction',
    userId: admin.id,
    username: admin.username,
    detail: `Settled ${predictionId} outcome=${outcome} votes=${res.settled_votes}`,
    ip: c.get('clientIp'),
  })
  return c.json(res)
})

adminRoutes.post('/predictions/run-daily-cron', async (c) => {
  const admin = c.get('user')!
  const res = await runPredictionArenaCron(c.env, { forceTradingDay: true })
  await purgePredictionArenaEdgeCache()
  await logAudit(c.env.DB, {
    action: 'admin_run_prediction_cron',
    userId: admin.id,
    username: admin.username,
    detail: `Daily prediction cron: generated=${res.generated} locked=${res.locked} settled=${res.settled}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, ...res })
})

// ---------------- Live Online Presence & All-Time IP Intelligence Analytics ----------------

function extractCfMeta(c: { req: { header: (k: string) => string | undefined; raw: unknown } }) {
  const cf = (c.req.raw as {
    cf?: { country?: string; city?: string; region?: string; asn?: number | string; asOrganization?: string }
  }).cf
  const asnNum = Number(cf?.asn || 0)
  return {
    country: String(c.req.header('cf-ipcountry') || cf?.country || '').trim(),
    city: String(cf?.city || '').trim(),
    region: String(cf?.region || '').trim(),
    asn: Number.isFinite(asnNum) && asnNum > 0 ? Math.round(asnNum) : 0,
    asOrg: String(cf?.asOrganization || '').trim(),
  }
}

adminRoutes.get('/traffic', async (c) => {
  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  const cfMeta = extractCfMeta(c)
  const rawRange = (c.req.query('range') || '').trim().toLowerCase()
  const rawDay = (c.req.query('day') || '').trim()
  const range =
    rawRange === 'all' || rawRange === 'today' || rawRange === '7d' || rawRange === '30d' || rawRange === 'day'
      ? rawRange
      : undefined
  const rawCategory = (c.req.query('category') || '').trim().toLowerCase()
  const category =
    rawCategory === 'self' || rawCategory === 'proxy_node' || rawCategory === 'real_visitor' || rawCategory === 'bot'
      ? rawCategory
      : 'all'
  const rawDevHeader = (c.req.header('x-device-id') || '').trim()
  const viewerDeviceId =
    rawDevHeader.length >= 8 && rawDevHeader.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(rawDevHeader)
      ? rawDevHeader
      : c.get('deviceId') || ''
  const report = await getAdminTrafficReport(c.env.DB, settings, {
    range,
    category,
    day: rawDay || undefined,
    filter: c.req.query('filter') || 'all',
    country: c.req.query('country') || undefined,
    sort: c.req.query('sort') || (range === 'all' || (!range && !rawDay) ? 'visits' : 'period_visits'),
    q: c.req.query('q') || '',
    limit: Number(c.req.query('limit') || 200),
    viewer: {
      ip: c.get('clientIp'),
      country: cfMeta.country,
      city: cfMeta.city,
      asn: cfMeta.asn,
      asOrg: cfMeta.asOrg,
      deviceId: viewerDeviceId,
    },
  })
  return c.json(report, 200, { 'Cache-Control': 'no-store' })
})

adminRoutes.post('/traffic/ip-tag', async (c) => {
  const admin = c.get('user')!
  const body = (await c.req.json().catch(() => ({}))) as {
    ip?: string
    category?: string
    note?: string
  }
  const ip = String(body.ip || '').trim()
  if (!ip || ip.length > 64) {
    return c.json({ error: '无效的 IP 地址' }, 400)
  }
  const rawCat = String(body.category || '').trim().toLowerCase()
  if (rawCat !== '' && rawCat !== 'self' && rawCat !== 'proxy_node' && rawCat !== 'real_visitor' && rawCat !== 'bot') {
    return c.json({ error: '无效的身份分类标签' }, 400)
  }
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 80) : undefined
  await setAdminIpManualTag(c.env.DB, {
    ip,
    category: rawCat,
    note,
  })
  await logAudit(c.env.DB, {
    action: 'admin_tag_ip_profile',
    userId: admin.id,
    username: admin.username,
    detail: `Tagged IP ${ip} -> ${rawCat || 'auto'}${note !== undefined ? ` note="${note}"` : ''}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true }, 200, { 'Cache-Control': 'no-store' })
})

adminRoutes.post('/traffic/claim-device', async (c) => {
  const admin = c.get('user')!
  const body = (await c.req.json().catch(() => ({}))) as {
    device_id?: string
    label?: string
    platform?: string
  }
  const rawDev = String(body.device_id || c.req.header('x-device-id') || c.get('deviceId') || '').trim()
  if (!rawDev || rawDev.length < 4) {
    return c.json({ error: '无法识别当前设备 ID' }, 400)
  }
  const cfMeta = extractCfMeta(c)
  const selfDevices = await claimAdminSelfDevice(c.env.DB, {
    deviceId: rawDev,
    label: typeof body.label === 'string' ? body.label : undefined,
    ip: c.get('clientIp'),
    platform: typeof body.platform === 'string' ? body.platform : undefined,
    cfMeta,
  })
  await logAudit(c.env.DB, {
    action: 'admin_claim_self_device',
    userId: admin.id,
    username: admin.username,
    detail: `Claimed self device ${rawDev.slice(0, 24)} (${body.label || 'unnamed'}) ip=${c.get('clientIp')}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, self_devices: selfDevices }, 200, { 'Cache-Control': 'no-store' })
})

adminRoutes.delete('/traffic/claim-device', async (c) => {
  const admin = c.get('user')!
  let rawDev = (c.req.query('device_id') || '').trim()
  if (!rawDev) {
    const body = (await c.req.json().catch(() => ({}))) as { device_id?: string }
    rawDev = String(body.device_id || '').trim()
  }
  if (!rawDev) {
    return c.json({ error: '缺少 device_id 参数' }, 400)
  }
  const selfDevices = await unclaimAdminSelfDevice(c.env.DB, rawDev)
  await logAudit(c.env.DB, {
    action: 'admin_unclaim_self_device',
    userId: admin.id,
    username: admin.username,
    detail: `Removed claimed self device ${rawDev.slice(0, 24)}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, self_devices: selfDevices }, 200, { 'Cache-Control': 'no-store' })
})

// ---------------- 24h AI Token Metering, 21:00 CST Daily Settlement & Key Pool Telemetry ----------------

adminRoutes.get('/ai-usage', async (c) => {
  const report = await getAdminAiUsageReport(c.env, {
    mode: c.req.query('mode') || 'settled_21h',
    day: c.req.query('day') || undefined,
  })
  return c.json(report, 200, { 'Cache-Control': 'no-store' })
})

adminRoutes.post('/ai-usage/freeze-now', async (c) => {
  const admin = c.get('user')!
  const snapRes = await ensureLatest21hAiSnapshot(c.env, Date.now(), true)
  const report = await getAdminAiUsageReport(c.env, {
    mode: 'settled_21h',
    day: snapRes.settlement_day,
  })
  await logAudit(c.env.DB, {
    action: 'admin_freeze_ai_usage_21h',
    userId: admin.id,
    username: admin.username,
    detail: `Froze 21:00 CST AI usage 24h snapshot for ${snapRes.settlement_day}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, frozen_day: snapRes.settlement_day, report }, 200, { 'Cache-Control': 'no-store' })
})

// ---------------- Guest Email Digest Subscribers ----------------

adminRoutes.get('/subscribers', async (c) => {
  try {
    const [counts, listRes] = await Promise.all([
      c.env.DB.prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS total_active,
           COALESCE(SUM(CASE WHEN status != 'active' THEN 1 ELSE 0 END), 0) AS total_unsubscribed
         FROM email_subscribers`,
      ).first<{ total_active: number; total_unsubscribed: number }>(),
      c.env.DB.prepare(
        `SELECT id, email, lang, topics_json, status, utm_source, utm_medium, utm_campaign, created_at, updated_at
         FROM email_subscribers
         ORDER BY created_at DESC
         LIMIT 200`,
      ).all<{
        id: number
        email: string
        lang: string
        topics_json: string
        status: string
        utm_source: string
        utm_medium: string
        utm_campaign: string
        created_at: string
        updated_at: string
      }>(),
    ])
    const items = (listRes.results || []).map((r) => {
      let topics: string[] = []
      try {
        const parsed = JSON.parse(r.topics_json || '[]')
        if (Array.isArray(parsed)) topics = parsed.map(String)
      } catch {
        topics = []
      }
      return {
        id: r.id,
        email: r.email,
        lang: r.lang,
        topics,
        status: r.status,
        utm_source: r.utm_source || '',
        utm_medium: r.utm_medium || '',
        utm_campaign: r.utm_campaign || '',
        created_at: r.created_at,
        updated_at: r.updated_at,
      }
    })
    return c.json(
      {
        total_active: Number(counts?.total_active ?? 0),
        total_unsubscribed: Number(counts?.total_unsubscribed ?? 0),
        items,
      },
      200,
      { 'Cache-Control': 'no-store' },
    )
  } catch {
    return c.json({ total_active: 0, total_unsubscribed: 0, items: [] }, 200, { 'Cache-Control': 'no-store' })
  }
})

// ---------------- Muse & Dot Creator API Config & Token Rotation ----------------

function formatCreatorConfigPayload(token: string) {
  const origin = 'https://www.mirrorinfo.xyz'
  return {
    daily_pack_url: `${origin}/api/creator/daily-pack`,
    daily_pack_tech_url: `${origin}/api/creator/daily-pack?focus=tech&lang=both`,
    daily_pack_finance_url: `${origin}/api/creator/daily-pack?focus=finance&lang=zh`,
    metrics_base_url: `${origin}/api/creator/metrics`,
    metrics_url: `${origin}/api/creator/metrics?token=${token}&range=all`,
    metrics_token: token,
    zero_pii: true,
    short_link_templates: {
      muse: {
        xueqiu_finance: `${origin}/t/muse?s=xueqiu&tab=finance`,
        xhs_tech_daily: `${origin}/t/muse?s=xhs&tab=tech_daily`,
        douyin_tech_daily: `${origin}/t/muse?s=douyin&tab=tech_daily`,
        bili_tech_daily: `${origin}/t/muse?s=bili&tab=tech_daily`,
        weibo_today: `${origin}/t/muse?s=weibo&tab=today`,
      },
      dot: {
        medium_tech_en: `${origin}/t/dot?s=medium&tab=tech_daily&lang=en`,
        yt_shorts_en: `${origin}/t/dot?s=yt&tab=tech_daily&lang=en`,
        devto_tech_en: `${origin}/t/dot?s=devto&tab=tech_daily&lang=en`,
        hashnode_tech_en: `${origin}/t/dot?s=hashnode&tab=tech_daily&lang=en`,
        reddit_tech_en: `${origin}/t/dot?s=reddit&tab=tech_daily&lang=en`,
        xhs_infographic_zh: `${origin}/t/dot?s=xhs&tab=tech_daily&lang=zh`,
      },
    },
  }
}

adminRoutes.get('/creator-config', async (c) => {
  const token = await getOrCreateCreatorMetricsToken(c.env.DB, false)
  return c.json(formatCreatorConfigPayload(token), 200, { 'Cache-Control': 'no-store' })
})

adminRoutes.post('/creator-config/rotate-token', async (c) => {
  const admin = c.get('user')!
  const token = await getOrCreateCreatorMetricsToken(c.env.DB, true)
  await logAudit(c.env.DB, {
    action: 'admin_rotate_creator_token',
    userId: admin.id,
    username: admin.username,
    detail: 'Rotated creator_metrics_token for Muse & Dot zero-PII metrics API',
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, ...formatCreatorConfigPayload(token) }, 200, { 'Cache-Control': 'no-store' })
})
