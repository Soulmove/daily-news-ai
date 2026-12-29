import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MODEL_CATALOG, canonicalizeModelSlug, ensureLatest21hAiSnapshot, resolve21hSettlementWindow } from '../src/aiTelemetry'
import { decryptJson, encryptJson, hashPassword, signJwt, verifyJwt, verifyPassword } from '../src/crypto'
import { purgeAccessModeCache, resetBootstrapCacheForTests } from '../src/db'
import { createWorkerApp } from '../src/index'
import { ARENA_ANON_FULL_CACHE_KEY, ARENA_ANON_SLIM_CACHE_KEY, buildDailyPredictionProgress } from '../src/predictionArena'
import {
  classifyIpIdentity,
  computeIpPrefix,
  computeSimulatedOnlineCount,
  isProxyOrDatacenterNetwork,
  recordPresencePing,
} from '../src/presence'
import { QUOTES_R2_EDGE_KEY, publishMarketQuotesEdgeToR2 } from '../src/quotes'
import { buildMirrorCacheKey, extractRawMirrorKeyFromUrl, parseAndValidateR2MirrorKey } from '../src/r2Mirror'
import type { Env } from '../src/types'
import {
  WIRE_EN_CACHE_KEY,
  WIRE_R2_EDGE_KEY,
  archiveDailyWireSnapshotsToR2,
  cleanupOldWireItems,
  enrichWireItemsWithEnglish,
  getWireLatestDoc,
  inferSeverityAndTag,
  mergeWireClusterItems,
  runWireCron,
} from '../src/wireCron'

class MockD1PreparedStatement {
  private bound: unknown[] = []
  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly sql: string,
  ) {}

  bind(...values: unknown[]) {
    this.bound = values
    return this
  }

  private execArgs() {
    // Convert SQLite `?N` numbered placeholders with possible sparse/reused indices if needed;
    // node:sqlite supports `?1`, `?2` natively, just normalize undefined -> null.
    return this.bound.map((v) => (v === undefined ? null : v)) as Array<string | number | bigint | Uint8Array | null>
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.sqlite.prepare(this.sql)
    const row = stmt.get(...this.execArgs()) as Record<string, unknown> | undefined
    if (!row) return null
    if (colName) return (row[colName] as T) ?? null
    return { ...row } as T
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
    const stmt = this.sqlite.prepare(this.sql)
    const rows = stmt.all(...this.execArgs()) as Array<Record<string, unknown>>
    return {
      results: rows.map((r) => ({ ...r }) as T),
      success: true,
      meta: {},
    }
  }

  async run(): Promise<{ success: boolean; meta: { changes: number; last_row_id: number } }> {
    const stmt = this.sqlite.prepare(this.sql)
    const res = stmt.run(...this.execArgs())
    return {
      success: true,
      meta: {
        changes: Number(res.changes ?? 0),
        last_row_id: Number(res.lastInsertRowid ?? 0),
      },
    }
  }
}

class MockD1Database {
  public sqlite: DatabaseSync
  constructor(schemaSql: string) {
    this.sqlite = new DatabaseSync(':memory:')
    this.sqlite.exec('PRAGMA foreign_keys = ON;')
    this.sqlite.exec(schemaSql)
  }

  prepare(sql: string) {
    return new MockD1PreparedStatement(this.sqlite, sql)
  }

  async batch(stmts: Array<MockD1PreparedStatement>) {
    const results = []
    for (const st of stmts) {
      if (/\bSELECT\b|\bRETURNING\b/i.test((st as unknown as { sql: string }).sql)) {
        results.push(await st.all())
      } else {
        const r = await st.run()
        results.push({ results: [], ...r })
      }
    }
    return results
  }
}

class MockR2Bucket {
  public store = new Map<string, string>()
  public metadata = new Map<string, unknown>()

  private etagFor(key: string, raw: string): string {
    let h = 2166136261
    const s = `${key}:${raw}`
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 16777619)
    }
    return (h >>> 0).toString(16).padStart(8, '0')
  }

  put(key: string, val: unknown, opts?: unknown) {
    this.store.set(key, typeof val === 'string' ? val : JSON.stringify(val))
    if (opts !== undefined) this.metadata.set(key, opts)
    return Promise.resolve({ key })
  }

  async get(key: string) {
    const raw = this.store.get(key)
    if (raw === undefined) return null
    const etag = this.etagFor(key, raw)
    const size = new TextEncoder().encode(raw).length
    return {
      key,
      etag,
      httpEtag: `"${etag}"`,
      size,
      text: async () => raw,
      json: async () => JSON.parse(raw),
      body: raw,
    }
  }

  async head(key: string) {
    const raw = this.store.get(key)
    if (raw === undefined) return null
    const etag = this.etagFor(key, raw)
    const size = new TextEncoder().encode(raw).length
    return {
      key,
      etag,
      httpEtag: `"${etag}"`,
      size,
    }
  }

  async delete(key: string) {
    this.store.delete(key)
    this.metadata.delete(key)
  }
}

class MockEdgeCache {
  public store = new Map<string, { status: number; headers: Array<[string, string]>; body: ArrayBuffer }>()

  private keyOf(req: RequestInfo | URL): string {
    if (typeof req === 'string') return req
    if (req instanceof URL) return req.toString()
    return req.url
  }

  async match(req: RequestInfo | URL): Promise<Response | undefined> {
    const entry = this.store.get(this.keyOf(req))
    if (!entry) return undefined
    return new Response(entry.body.slice(0), {
      status: entry.status,
      headers: new Headers(entry.headers),
    })
  }

  async put(req: RequestInfo | URL, resp: Response): Promise<void> {
    const body = await resp.arrayBuffer()
    this.store.set(this.keyOf(req), {
      status: resp.status,
      headers: Array.from(resp.headers.entries()),
      body,
    })
  }

  async delete(req: RequestInfo | URL): Promise<boolean> {
    return this.store.delete(this.keyOf(req))
  }
}

function createTestEnv(overrides: Partial<Env> = {}): { env: Env; r2: MockR2Bucket; db: MockD1Database } {
  const schemaPath1 = resolve(__dirname, '../migrations/0001_init.sql')
  const schemaPath2 = resolve(__dirname, '../migrations/0002_growth_and_interactions.sql')
  const schemaPath3 = resolve(__dirname, '../migrations/0003_prediction_arena.sql')
  const schemaPath4 = resolve(__dirname, '../migrations/0004_presence_and_traffic.sql')
  const schemaPath5 = resolve(__dirname, '../migrations/0005_ai_usage_telemetry.sql')
  const schemaPath6 = resolve(__dirname, '../migrations/0006_drop_redundant_indexes.sql')
  const schemaPath7 = resolve(__dirname, '../migrations/0007_user_preferred_lang.sql')
  const schemaPath8 = resolve(__dirname, '../migrations/0008_ip_intelligence.sql')
  const schemaPath9 = resolve(__dirname, '../migrations/0009_utm_and_subscribers.sql')
  const schemaSql = `${readFileSync(schemaPath1, 'utf-8')}\n${readFileSync(schemaPath2, 'utf-8')}\n${readFileSync(schemaPath3, 'utf-8')}\n${readFileSync(schemaPath4, 'utf-8')}\n${readFileSync(schemaPath5, 'utf-8')}\n${readFileSync(schemaPath6, 'utf-8')}\n${readFileSync(schemaPath7, 'utf-8')}\n${readFileSync(schemaPath8, 'utf-8')}\n${readFileSync(schemaPath9, 'utf-8')}`
  const db = new MockD1Database(schemaSql)
  const r2 = new MockR2Bucket()
  const env: Env = {
    DB: db as unknown as D1Database,
    R2_DATA: r2 as unknown as R2Bucket,
    SITE_ACCESS_MODE: 'invite_only',
    SITE_PUBLIC_URL: 'https://mirrorinfo.xyz',
    DATA_PUBLIC_BASE_URL: 'https://data.mirrorinfo.xyz',
    ALLOWED_ORIGINS: 'https://mirrorinfo.xyz,https://www.mirrorinfo.xyz',
    GEMINI_MODEL: 'gemini-2.5-flash',
    JWT_SECRET: 'test-jwt-secret-key-for-mirrorbrief-2026-ci',
    DATA_ENCRYPTION_KEY: 'test-data-encryption-key-for-mirrorbrief-2026-ci',
    ADMIN_BOOTSTRAP_USER: 'admin',
    ADMIN_BOOTSTRAP_PASS: 'AdminPass123!',
    ...overrides,
  }
  return { env, r2, db }
}

describe('MirrorBrief Worker Crypto & API Suite', () => {
  beforeEach(async () => {
    resetBootstrapCacheForTests()
    await purgeAccessModeCache()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('uses native Web Crypto PBKDF2-SHA256, AES-256-GCM, and HS256 JWT cleanly within CPU budget', async () => {
    const t0 = performance.now()
    const hash = await hashPassword('MirrorPass99!')
    expect(hash.startsWith('pbkdf2_sha256$65000$')).toBe(true)
    expect(await verifyPassword('MirrorPass99!', hash)).toBe(true)
    expect(await verifyPassword('WrongPass99!', hash)).toBe(false)
    // Legacy pure-JS scrypt hashes must be rejected instantaneously without burning CPU
    expect(await verifyPassword('anything', 'scrypt$salt$hash')).toBe(false)

    const enc = await encryptJson({ notes: ['测试笔记'], muted: ['ev_1', 'ev_2'] }, 'secret-key-abc')
    expect(enc.startsWith('aes256gcm$')).toBe(true)
    const dec = await decryptJson<{ notes: string[]; muted: string[] }>(enc, 'secret-key-abc', {
      notes: [],
      muted: [],
    })
    expect(dec).toEqual({ notes: ['测试笔记'], muted: ['ev_1', 'ev_2'] })

    const token = await signJwt({ sub: 7, username: 'alice', role: 'user', ver: 1 }, 'jwt-secret-xyz')
    const claims = await verifyJwt(token, 'jwt-secret-xyz')
    expect(claims?.username).toBe('alice')
    expect(await verifyJwt(`${token}x`, 'jwt-secret-xyz')).toBeNull()
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(1500)
  })

  it('enforces invite_only one-time invite codes, admin creation/revocation, and user state sync with counts.muted', async () => {
    const { env } = createTestEnv({ SITE_ACCESS_MODE: 'invite_only' })
    const app = createWorkerApp()

    // 1. Register without invite code -> rejected (422)
    const noInvResp = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'test-device-1001' },
        body: JSON.stringify({ username: 'alice01', password: 'Password123' }),
      },
      env,
    )
    expect(noInvResp.status).toBe(422)

    // 2. Admin login (auto-bootstrapped super_admin)
    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    expect(adminLogin.status).toBe(200)
    const adminSess = (await adminLogin.json()) as { token: string; user: { role: string } }
    expect(adminSess.user.role).toBe('super_admin')

    // 3. Create 2 invite codes, revoke 1
    const invCreate = await app.request(
      'https://mirrorinfo.xyz/api/admin/invite-codes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminSess.token}`,
        },
        body: JSON.stringify({ count: 2, note: 'vip-batch', expires_days: 7 }),
      },
      env,
    )
    expect(invCreate.status).toBe(200)
    const { items: invs } = (await invCreate.json()) as { items: Array<{ code: string }> }
    expect(invs.length).toBe(2)

    const revokeResp = await app.request(
      `https://mirrorinfo.xyz/api/admin/invite-codes/${encodeURIComponent(invs[1].code)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminSess.token}` },
      },
      env,
    )
    expect(revokeResp.status).toBe(200)

    // 4. Register using valid invite code[0]
    const regOk = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'test-device-1002' },
        body: JSON.stringify({
          username: 'alice01',
          password: 'Password123',
          invite_code: invs[0].code,
        }),
      },
      env,
    )
    expect(regOk.status).toBe(200)
    const aliceSess = (await regOk.json()) as { token: string; user: { username: string } }
    expect(aliceSess.user.username).toBe('alice01')

    // 5. Reusing same code[0] or revoked code[1] must fail (403)
    const reuseResp = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'test-device-1003' },
        body: JSON.stringify({
          username: 'bob0001',
          password: 'Password123',
          invite_code: invs[0].code,
        }),
      },
      env,
    )
    expect(reuseResp.status).toBe(403)

    // 6. Cloud sync preserves counts.muted & strips ai_client_config
    const putState = await app.request(
      'https://mirrorinfo.xyz/api/user/state',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceSess.token}`,
        },
        body: JSON.stringify({
          state: {
            watchlist: [{ id: 'nvda', label: '英伟达' }],
            muted: ['ev_spam_1', 'ev_spam_2'],
            ai_client_config: { apiKey: 'should-not-persist' },
          },
        }),
      },
      env,
    )
    expect(putState.status).toBe(200)
    const putData = (await putState.json()) as { ok: boolean; counts: { watchlist: number; muted: number } }
    expect(putData.counts.watchlist).toBe(1)
    expect(putData.counts.muted).toBe(2)

    const getState = await app.request(
      'https://mirrorinfo.xyz/api/user/state',
      { headers: { Authorization: `Bearer ${aliceSess.token}` } },
      env,
    )
    expect(getState.status).toBe(200)
    const got = (await getState.json()) as { has_state: boolean; state: Record<string, unknown>; counts: { muted: number } }
    expect(got.has_state).toBe(true)
    expect(got.counts.muted).toBe(2)
    expect(got.state.ai_client_config).toBeUndefined()
  })

  it('gates protected endpoints in private_gate mode until authenticated', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'private_gate' })
    r2.put('data/live_wire.json', { status: 'ok', items: [{ id: 'w1', title: 'Test wire' }] })
    const app = createWorkerApp()

    const accessCfg = await app.request('https://mirrorinfo.xyz/api/public/access-config', {}, env)
    expect(accessCfg.status).toBe(200)
    const cfgJson = (await accessCfg.json()) as { access_mode: string; login_required: boolean }
    expect(cfgJson.access_mode).toBe('private_gate')
    expect(cfgJson.login_required).toBe(true)

    // Unauthenticated call to /api/wire/latest or /api/market/quotes must be gated (401)
    const gatedWire = await app.request('https://mirrorinfo.xyz/api/wire/latest', {}, env)
    expect(gatedWire.status).toBe(401)

    // Login as admin unlocks /api/wire/latest
    const loginResp = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const { token } = (await loginResp.json()) as { token: string }
    const authedWire = await app.request(
      'https://mirrorinfo.xyz/api/wire/latest',
      { headers: { Authorization: `Bearer ${token}` } },
      env,
    )
    expect(authedWire.status).toBe(200)
  })

  it('never returns 500 on /api/market/quotes and falls back to R2 market_quotes.json when upstream fails', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    r2.put('data/market_quotes.json', {
      schema_version: '5.2',
      updated_at: '2026-11-25T15:00:00+08:00',
      quote_time_hhmm: '15:00',
      session_status: 'closed',
      status: 'ok',
      indices: [{ ticker: '000001.SH', name: '上证指数', price: 3350.12, pct_change: 0.45, role: 'index' }],
      quotes: {
        '000001.SH': {
          symbol: 'sh000001',
          ticker: '000001.SH',
          name: '上证指数',
          market: 'A股',
          role: 'index',
          price: 3350.12,
          pct_change: 0.45,
          atr_20d_pct: 1.2,
        },
      },
    })
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Upstream timeout'))

    const app = createWorkerApp()
    const resp = await app.request('https://mirrorinfo.xyz/api/market/quotes', {}, env)
    expect(resp.status).toBe(200)
    const body = (await resp.json()) as { status: string; quotes: Record<string, { price: number }> }
    expect(body.quotes['000001.SH'].price).toBe(3350.12)
  })

  it('falls back to env.SITE_ACCESS_MODE (and invite_only default) when D1 site_settings.access_mode is unset', async () => {
    const publicSetup = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const appPublic = createWorkerApp()

    const pubSettings = await appPublic.request('https://mirrorinfo.xyz/api/public/settings', {}, publicSetup.env)
    expect(pubSettings.status).toBe(200)
    expect(pubSettings.headers.get('cache-control')).toBe('no-store')
    expect(await pubSettings.json()).toMatchObject({
      access_mode: 'public',
      invite_required: false,
      login_required: false,
    })

    const pubAccess = await appPublic.request('https://mirrorinfo.xyz/api/public/access-config', {}, publicSetup.env)
    expect(pubAccess.status).toBe(200)
    expect(pubAccess.headers.get('cache-control')).toBe('no-store')
    expect(await pubAccess.json()).toMatchObject({
      access_mode: 'public',
      invite_required: false,
      login_required: false,
    })

    const defaultSetup = createTestEnv({ SITE_ACCESS_MODE: undefined })
    const appDefault = createWorkerApp()
    const defSettings = await appDefault.request('https://mirrorinfo.xyz/api/public/settings', {}, defaultSetup.env)
    expect(defSettings.status).toBe(200)
    expect(await defSettings.json()).toMatchObject({
      access_mode: 'invite_only',
      invite_required: true,
      login_required: false,
    })

    const defAccess = await appDefault.request('https://mirrorinfo.xyz/api/public/access-config', {}, defaultSetup.env)
    expect(defAccess.status).toBe(200)
    expect(await defAccess.json()).toMatchObject({
      access_mode: 'invite_only',
      invite_required: true,
      login_required: false,
    })
  })

  it('allows super_admin to dynamically switch access_mode in D1 with live enforcement, RBAC/validation guards, and audit logs', async () => {
    const { env, r2, db } = createTestEnv({ SITE_ACCESS_MODE: 'invite_only' })
    await r2.put('data/live_wire.json', { status: 'ok', items: [{ id: 'w1', title: 'Live wire item' }] })
    const app = createWorkerApp()

    // 1. Login as super_admin
    const superLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    expect(superLogin.status).toBe(200)
    const superSess = (await superLogin.json()) as { token: string }

    // 2. Create Level-2 admin and login
    const createOps = await app.request(
      'https://mirrorinfo.xyz/api/admin/users',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superSess.token}`,
        },
        body: JSON.stringify({ username: 'opsadmin', password: 'OpsPass123!', role: 'admin' }),
      },
      env,
    )
    expect(createOps.status).toBe(200)

    const opsLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'opsadmin', password: 'OpsPass123!' }),
      },
      env,
    )
    expect(opsLogin.status).toBe(200)
    const opsSess = (await opsLogin.json()) as { token: string }

    // 3. Level-2 admin cannot change access_mode -> 403
    const opsForbidden = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${opsSess.token}`,
        },
        body: JSON.stringify({ access_mode: 'public' }),
      },
      env,
    )
    expect(opsForbidden.status).toBe(403)
    const opsErr = (await opsForbidden.json()) as { detail: string }
    expect(opsErr.detail).toContain('仅一级最高管理员可修改全站访问门禁模式')

    // 4. Invalid mode or empty mode returns 400
    for (const badVal of ['invalid_mode', '']) {
      const badResp = await app.request(
        'https://mirrorinfo.xyz/api/admin/site-settings',
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${superSess.token}`,
          },
          body: JSON.stringify({ access_mode: badVal }),
        },
        env,
      )
      expect(badResp.status).toBe(400)
    }

    // 5. Initial mode (invite_only): register without invite code returns 422
    const initRegNoInv = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.1',
          'X-Device-ID': 'mode-test-dev-1',
        },
        body: JSON.stringify({ username: 'guest_inv_1', password: 'Password123' }),
      },
      env,
    )
    expect(initRegNoInv.status).toBe(422)

    // 6. Switch to 'public' -> live immediately without rebuilding Worker
    const toPublic = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superSess.token}`,
        },
        body: JSON.stringify({ access_mode: 'public' }),
      },
      env,
    )
    expect(toPublic.status).toBe(200)
    expect(await toPublic.json()).toMatchObject({
      ok: true,
      access_mode: 'public',
      invite_required: false,
      login_required: false,
    })

    for (const path of ['/api/public/settings', '/api/public/access-config']) {
      const r = await app.request(`https://mirrorinfo.xyz${path}`, {}, env)
      expect(r.status).toBe(200)
      expect(await r.json()).toMatchObject({
        access_mode: 'public',
        invite_required: false,
        login_required: false,
      })
    }
    const adminCheckPub = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      { headers: { Authorization: `Bearer ${superSess.token}` } },
      env,
    )
    expect(adminCheckPub.status).toBe(200)
    expect(await adminCheckPub.json()).toMatchObject({
      access_mode: 'public',
      invite_required: false,
      login_required: false,
    })

    // Register without invite code succeeds immediately under 'public'
    const pubReg = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.2',
          'X-Device-ID': 'mode-test-dev-2',
        },
        body: JSON.stringify({ username: 'open_user_1', password: 'Password123' }),
      },
      env,
    )
    expect(pubReg.status).toBe(200)

    // 7. Switch to 'private_gate' -> live immediately
    const toPrivate = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superSess.token}`,
        },
        body: JSON.stringify({ access_mode: 'private_gate' }),
      },
      env,
    )
    expect(toPrivate.status).toBe(200)
    expect(await toPrivate.json()).toMatchObject({
      ok: true,
      access_mode: 'private_gate',
      invite_required: true,
      login_required: true,
    })

    for (const path of ['/api/public/settings', '/api/public/access-config']) {
      const r = await app.request(`https://mirrorinfo.xyz${path}`, {}, env)
      expect(r.status).toBe(200)
      expect(await r.json()).toMatchObject({
        access_mode: 'private_gate',
        invite_required: true,
        login_required: true,
      })
    }

    const gatedWire = await app.request('https://mirrorinfo.xyz/api/wire/latest', {}, env)
    expect(gatedWire.status).toBe(401)
    const authedWire = await app.request(
      'https://mirrorinfo.xyz/api/wire/latest',
      { headers: { Authorization: `Bearer ${superSess.token}` } },
      env,
    )
    expect(authedWire.status).toBe(200)

    const privRegNoInv = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.3',
          'X-Device-ID': 'mode-test-dev-3',
        },
        body: JSON.stringify({ username: 'guest_priv_1', password: 'Password123' }),
      },
      env,
    )
    expect(privRegNoInv.status).toBe(422)

    // 8. Updating another setting preserves D1 access_mode and never stores derived keys
    const patchOther = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superSess.token}`,
        },
        body: JSON.stringify({ monitor_public: true }),
      },
      env,
    )
    expect(patchOther.status).toBe(200)
    expect(await patchOther.json()).toMatchObject({
      monitor_public: true,
      access_mode: 'private_gate',
      invite_required: true,
      login_required: true,
    })
    const derivedRows = db.sqlite
      .prepare("SELECT key FROM site_settings WHERE key IN ('invite_required', 'login_required')")
      .all() as Array<{ key: string }>
    expect(derivedRows).toHaveLength(0)

    // 9. Switch back to 'invite_only' -> unauthenticated wire opens again, register requires invite
    const toInvite = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superSess.token}`,
        },
        body: JSON.stringify({ access_mode: 'invite_only' }),
      },
      env,
    )
    expect(toInvite.status).toBe(200)

    const openWire = await app.request('https://mirrorinfo.xyz/api/wire/latest', {}, env)
    expect(openWire.status).toBe(200)
    const invRegNoCode = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.4',
          'X-Device-ID': 'mode-test-dev-4',
        },
        body: JSON.stringify({ username: 'guest_inv_2', password: 'Password123' }),
      },
      env,
    )
    expect(invRegNoCode.status).toBe(422)

    // 10. Audit logs contain clear access_mode transition records
    const auditResp = await app.request(
      'https://mirrorinfo.xyz/api/admin/audit-logs?limit=50',
      { headers: { Authorization: `Bearer ${superSess.token}` } },
      env,
    )
    expect(auditResp.status).toBe(200)
    const { logs } = (await auditResp.json()) as { logs: Array<{ action: string; detail: string }> }
    const modeLogs = logs.filter((l) => l.action === 'admin_change_access_mode').map((l) => l.detail)
    expect(modeLogs.some((d) => d.includes('invite_only -> public'))).toBe(true)
    expect(modeLogs.some((d) => d.includes('public -> private_gate'))).toBe(true)
    expect(modeLogs.some((d) => d.includes('private_gate -> invite_only'))).toBe(true)
  })

  it('supports 4-stage growth presets, RBAC 403, dynamic QA & crowd thresholds, referrals, waitlist & reactions', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const app = createWorkerApp()

    await r2.put(
      'data/manifest.json',
      JSON.stringify({
        generated_at: '2026-11-25T10:00:00+08:00',
        smart: { generated_at: '2026-11-25T10:00:00+08:00' },
      }),
    )
    await r2.put(
      'analysis_finance.json',
      JSON.stringify({
        events: [
          {
            event_id: 'ev_fomc_1',
            title: '美联储维持基准利率不变并释放年内降息信号',
            fact_summary: 'FOMC 声明称通胀继续朝 2% 回落。',
            sources: [{ source_name: '路透社', url: 'https://example.com/fomc' }],
            latest_reported_at: '2026-11-25T09:00:00+08:00',
          },
        ],
      }),
    )

    // Seed super_admin & sub-admin ('admin')
    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    expect(adminLogin.status).toBe(200)
    const superSess = (await adminLogin.json()) as { token: string }

    const createSub = await app.request(
      'https://mirrorinfo.xyz/api/admin/users',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superSess.token}`,
        },
        body: JSON.stringify({ username: 'ops_mgr', password: 'OpsPassword123', role: 'admin' }),
      },
      env,
    )
    expect(createSub.status).toBe(200)

    const opsLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'ops_mgr', password: 'OpsPassword123' }),
      },
      env,
    )
    const opsSess = (await opsLogin.json()) as { token: string }

    // 1. Sub-admin gets 403 when touching growth settings; super_admin succeeds & public/settings updates live
    const subDenied = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${opsSess.token}`,
        },
        body: JSON.stringify({ guest_qa_daily_limit: 9 }),
      },
      env,
    )
    expect(subDenied.status).toBe(403)

    // Configure Stage 1 with tight QA limit = 2 and crowd unlock = 2
    const saveStage1 = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superSess.token}`,
        },
        body: JSON.stringify({
          growth_stage: 'stage_1_cold_start',
          access_mode: 'public',
          welcome_hero_enabled: true,
          soft_auth_prompts_enabled: true,
          guest_qa_daily_limit: 2,
          crowd_vote_min_unlock: 2,
          user_referral_enabled: false,
          invite_waitlist_enabled: false,
        }),
      },
      env,
    )
    expect(saveStage1.status).toBe(200)
    const pubSettingsRes = await app.request('https://mirrorinfo.xyz/api/public/settings', {}, env)
    expect(pubSettingsRes.status).toBe(200)
    expect(await pubSettingsRes.json()).toMatchObject({
      growth_stage: 'stage_1_cold_start',
      guest_qa_daily_limit: 2,
      crowd_vote_min_unlock: 2,
      user_referral_enabled: false,
    })

    // 2. Dynamic guest_qa_daily_limit = 2 -> 2 succeed with decreasing remaining_quota, 3rd returns 429 quota_exhausted
    for (const expectedRemaining of [1, 0]) {
      const qaOk = await app.request(
        'https://mirrorinfo.xyz/api/qa/ask',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'cf-connecting-ip': '203.0.113.10',
            'X-Device-ID': 'guest-qa-dev-1',
          },
          body: JSON.stringify({ question: '美联储最新利率与通胀判断是什么？', lang: 'zh' }),
        },
        env,
      )
      expect(qaOk.status).toBe(200)
      expect(await qaOk.json()).toMatchObject({
        remaining_quota: expectedRemaining,
        daily_limit: 2,
      })
    }

    const qaBlocked = await app.request(
      'https://mirrorinfo.xyz/api/qa/ask',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.10',
          'X-Device-ID': 'guest-qa-dev-1',
        },
        body: JSON.stringify({ question: '第三次追问超限测试', lang: 'zh' }),
      },
      env,
    )
    expect(qaBlocked.status).toBe(429)
    expect(await qaBlocked.json()).toMatchObject({
      quota_exhausted: true,
      remaining_quota: 0,
      daily_limit: 2,
    })

    // 3. Stage 2 Soft Invite + Dual Quota Bonus + No-code registration still open + dynamic crowd_vote_min_unlock=2
    const saveStage2 = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superSess.token}`,
        },
        body: JSON.stringify({
          growth_stage: 'stage_2_soft_invite',
          access_mode: 'public',
          crowd_vote_min_unlock: 2,
          user_referral_enabled: true,
          user_invite_quota: 1,
          referral_bonus_qa_quota: 15,
        }),
      },
      env,
    )
    expect(saveStage2.status).toBe(200)

    // Register User A without code (public mode allows optional)
    const regUserA = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.21',
          'X-Device-ID': 'ref-dev-a',
        },
        body: JSON.stringify({ username: 'alpha_user', password: 'Password123' }),
      },
      env,
    )
    expect(regUserA.status).toBe(200)
    const sessA = (await regUserA.json()) as { token: string; user: { id: number; member_number: number } }
    expect(sessA.user.member_number).toBe(sessA.user.id)

    // User A creates 1 referral invite code (quota=1); 2nd attempt hits quota error
    const mkInv1 = await app.request(
      'https://mirrorinfo.xyz/api/auth/my-invites',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sessA.token}` },
      },
      env,
    )
    expect(mkInv1.status).toBe(200)
    const inv1Body = (await mkInv1.json()) as { item: { code: string }; remaining_quota: number }
    expect(inv1Body.remaining_quota).toBe(0)
    const refCode = inv1Body.item.code

    const mkInv2 = await app.request(
      'https://mirrorinfo.xyz/api/auth/my-invites',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sessA.token}` },
      },
      env,
    )
    expect(mkInv2.status).toBe(400)

    // User B registers in Stage 2 WITH optional referral code -> BOTH A & B gain +15 extra_qa_quota
    const regUserB = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.22',
          'X-Device-ID': 'ref-dev-b',
        },
        body: JSON.stringify({ username: 'beta_user', password: 'Password123', invite_code: refCode }),
      },
      env,
    )
    expect(regUserB.status).toBe(200)
    const sessB = (await regUserB.json()) as {
      token: string
      referral_bonus_granted: number
      user: { extra_qa_quota: number; invited_by_code: string }
    }
    expect(sessB.referral_bonus_granted).toBe(15)
    expect(sessB.user.extra_qa_quota).toBe(15)
    expect(sessB.user.invited_by_code).toBe(refCode)

    const meA = await app.request(
      'https://mirrorinfo.xyz/api/auth/me',
      { headers: { Authorization: `Bearer ${sessA.token}` } },
      env,
    )
    const meABody = (await meA.json()) as { user: { extra_qa_quota: number } }
    expect(meABody.user.extra_qa_quota).toBe(15)

    // Test crowd consensus threshold = 2: 1st vote keeps locked, 2nd vote unlocks crowd_avg_pct
    const voteA = await app.request(
      'https://mirrorinfo.xyz/api/predictions/pred_test_1/vote',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessA.token}`,
        },
        body: JSON.stringify({ prob_pct: 70 }),
      },
      env,
    )
    expect(voteA.status).toBe(200)
    expect(((await voteA.json()) as { item: { unlocked: boolean; crowd_avg_pct: number | null } }).item).toMatchObject({
      unlocked: false,
      crowd_avg_pct: null,
    })

    const voteB = await app.request(
      'https://mirrorinfo.xyz/api/predictions/pred_test_1/vote',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessB.token}`,
        },
        body: JSON.stringify({ prob_pct: 80 }),
      },
      env,
    )
    expect(voteB.status).toBe(200)
    expect(((await voteB.json()) as { item: { unlocked: boolean; crowd_avg_pct: number } }).item).toMatchObject({
      unlocked: true,
      crowd_avg_pct: 75,
    })

    // 4. Stage 3 invite_only + waitlist submit -> admin approve -> applicant registers with assigned code
    const saveStage3 = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superSess.token}`,
        },
        body: JSON.stringify({
          growth_stage: 'stage_3_scarcity_invite',
          access_mode: 'invite_only',
          invite_waitlist_enabled: true,
        }),
      },
      env,
    )
    expect(saveStage3.status).toBe(200)

    const submitWl = await app.request(
      'https://mirrorinfo.xyz/api/public/waitlist',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.30',
        },
        body: JSON.stringify({
          contact: 'gamma@mirrorinfo.xyz',
          focus_areas: ['宏观央行', 'AI前沿'],
          note: '关注利率与半导体传导',
        }),
      },
      env,
    )
    expect(submitWl.status).toBe(200)
    const wlBody = (await submitWl.json()) as { ok: boolean; id: number }

    const approveWl = await app.request(
      `https://mirrorinfo.xyz/api/admin/waitlist/${wlBody.id}/approve`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${superSess.token}` },
      },
      env,
    )
    expect(approveWl.status).toBe(200)
    const approvedData = (await approveWl.json()) as { code: string }
    expect(approvedData.code).toMatch(/^MB-/)

    const regFromWaitlist = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.31',
          'X-Device-ID': 'ref-dev-gamma',
        },
        body: JSON.stringify({
          username: 'gamma_user',
          password: 'Password123',
          invite_code: approvedData.code,
        }),
      },
      env,
    )
    expect(regFromWaitlist.status).toBe(200)

    // 5. Reactions: guest dedup/switch, user dedup, invalid key -> 400
    const badReact = await app.request(
      'https://mirrorinfo.xyz/api/reactions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'react-dev-1' },
        body: JSON.stringify({ target_type: 'event', target_id: 'ev_fomc_1', reaction_key: 'invalid_key' }),
      },
      env,
    )
    expect(badReact.status).toBe(400)

    const r1 = await app.request(
      'https://mirrorinfo.xyz/api/reactions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'react-dev-1' },
        body: JSON.stringify({ target_type: 'event', target_id: 'ev_fomc_1', reaction_key: 'heavy' }),
      },
      env,
    )
    expect(r1.status).toBe(200)
    expect(((await r1.json()) as { item: { counts: Record<string, number>; my_reaction: string } }).item).toMatchObject({
      counts: { heavy: 1, track: 0, noise: 0 },
      my_reaction: 'heavy',
    })

    // Same guest switches from 'heavy' to 'track' -> heavy decrements to 0, track becomes 1
    const rSwitch = await app.request(
      'https://mirrorinfo.xyz/api/reactions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'react-dev-1' },
        body: JSON.stringify({ target_type: 'event', target_id: 'ev_fomc_1', reaction_key: 'track' }),
      },
      env,
    )
    expect(((await rSwitch.json()) as { item: { counts: Record<string, number>; total: number } }).item).toMatchObject({
      counts: { heavy: 0, track: 1, noise: 0 },
      total: 1,
    })

    // Authenticated user A votes 'heavy', then batch fetch sees both
    const rUserA = await app.request(
      'https://mirrorinfo.xyz/api/reactions',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessA.token}`,
        },
        body: JSON.stringify({ target_type: 'event', target_id: 'ev_fomc_1', reaction_key: 'heavy' }),
      },
      env,
    )
    expect(rUserA.status).toBe(200)

    const rBatch = await app.request(
      'https://mirrorinfo.xyz/api/reactions/batch?target_type=event&ids=ev_fomc_1',
      {
        headers: { Authorization: `Bearer ${sessA.token}` },
      },
      env,
    )
    expect(rBatch.status).toBe(200)
    expect(((await rBatch.json()) as { items: Record<string, { counts: Record<string, number>; total: number; my_reaction: string }> }).items.ev_fomc_1).toMatchObject({
      counts: { heavy: 1, track: 1, noise: 0 },
      total: 2,
      my_reaction: 'heavy',
    })
  })

  it('runs Prediction Arena lifecycle: daily market gen, 30-min lock, proposals, objective auto-settlement & stacked perks', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const app = createWorkerApp()
    await r2.put(
      'data/market_quotes.json',
      JSON.stringify({
        generated_at: new Date().toISOString(),
        quotes: {
          '000001.SH': { ticker: '000001.SH', name: '上证指数', price: 3350.0, pct_change: 0.6 },
          NVDA: { ticker: 'NVDA', name: '英伟达', price: 145.0, pct_change: 1.1 },
          XAUUSD: { ticker: 'XAUUSD', name: '伦敦金现', price: 2742.0, pct_change: 0.4 },
        },
      }),
    )

    // Bootstrap super_admin and sub_admin
    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    expect(adminLogin.status).toBe(200)
    const superSess = (await adminLogin.json()) as { token: string }

    await app.request(
      'https://mirrorinfo.xyz/api/admin/users',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superSess.token}` },
        body: JSON.stringify({ username: 'sub_ops', password: 'SubPassword123', role: 'admin' }),
      },
      env,
    )
    const subLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'sub_ops', password: 'SubPassword123' }),
      },
      env,
    )
    const subSess = (await subLogin.json()) as { token: string }

    // Hot toggle check: sub_admin gets 403, super_admin succeeds
    const subBlocked = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${subSess.token}` },
        body: JSON.stringify({ prediction_rewards_enabled: false }),
      },
      env,
    )
    expect(subBlocked.status).toBe(403)

    const superSettingsRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superSess.token}` },
        body: JSON.stringify({
          access_mode: 'public',
          auth_qa_daily_limit: 1,
          user_referral_enabled: true,
          user_invite_quota: 2,
          prediction_daily_market_enabled: true,
          prediction_rewards_enabled: true,
          prediction_proposals_enabled: true,
        }),
      },
      env,
    )
    expect(superSettingsRes.status).toBe(200)

    // Register normal user alice
    const regAlice = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.31', 'X-Device-ID': 'arena-dev-a' },
        body: JSON.stringify({ username: 'alice_arena', password: 'AlicePassword123' }),
      },
      env,
    )
    expect(regAlice.status).toBe(200)
    const aliceSess = (await regAlice.json()) as { token: string }

    // Trigger daily cron twice -> idempotent 3 created on first run, 0 on second
    const cron1 = await app.request(
      'https://mirrorinfo.xyz/api/admin/predictions/run-daily-cron',
      { method: 'POST', headers: { Authorization: `Bearer ${superSess.token}` } },
      env,
    )
    expect(cron1.status).toBe(200)
    const cron1Json = (await cron1.json()) as { ok: boolean; generated: number }
    expect(cron1Json.generated).toBe(3)

    const cron2 = await app.request(
      'https://mirrorinfo.xyz/api/admin/predictions/run-daily-cron',
      { method: 'POST', headers: { Authorization: `Bearer ${superSess.token}` } },
      env,
    )
    expect(((await cron2.json()) as { generated: number }).generated).toBe(0)

    const arenaRes1 = await app.request('https://mirrorinfo.xyz/api/predictions/arena', {}, env)
    expect(arenaRes1.status).toBe(200)
    const arenaData1 = (await arenaRes1.json()) as {
      daily_predictions: Array<{ id: string; due_at: string; lock_at: string; source_type: string }>
      allowed_reason_tags: string[]
    }
    expect(arenaData1.daily_predictions).toHaveLength(3)
    expect(arenaData1.allowed_reason_tags).toContain('流动性驱动')

    const sseItem = arenaData1.daily_predictions.find((d) => d.id.endsWith('_sse'))!
    const nvdaItem = arenaData1.daily_predictions.find((d) => d.id.endsWith('_nvda'))!
    const goldItem = arenaData1.daily_predictions.find((d) => d.id.endsWith('_gold'))!
    expect(sseItem).toBeTruthy()
    expect(nvdaItem).toBeTruthy()
    expect(goldItem).toBeTruthy()

    // Test 30-min lock guard on nvdaItem temporarily, then restore nvdaItem to open for voting
    const origLock = nvdaItem.lock_at
    const pastLock = new Date(Date.now() - 5 * 60_000).toISOString()
    await env.DB.prepare('UPDATE daily_predictions SET lock_at = ?1 WHERE id = ?2').bind(pastLock, nvdaItem.id).run()

    const lockedVoteRes = await app.request(
      `https://mirrorinfo.xyz/api/predictions/${nvdaItem.id}/vote`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceSess.token}` },
        body: JSON.stringify({ prob_pct: 75, reason_tag: '流动性驱动' }),
      },
      env,
    )
    expect(lockedVoteRes.status).toBe(400)
    expect(await lockedVoteRes.json()).toMatchObject({ locked: true })

    await env.DB.prepare('UPDATE daily_predictions SET lock_at = ?1 WHERE id = ?2').bind(origLock, nvdaItem.id).run()

    // Alice votes >= 55% with reason_tag on all 3 daily predictions
    for (const pid of [sseItem.id, nvdaItem.id, goldItem.id]) {
      const voteRes = await app.request(
        `https://mirrorinfo.xyz/api/predictions/${pid}/vote`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceSess.token}` },
          body: JSON.stringify({ prob_pct: 80, reason_tag: '流动性驱动' }),
        },
        env,
      )
      expect(voteRes.status).toBe(200)
    }

    // Objective auto-settlement: move sseItem due_at to past and set higher 000001.SH in R2, then run cron
    const pastDue = new Date(Date.now() - 2 * 60_000).toISOString()
    await env.DB.prepare('UPDATE daily_predictions SET due_at = ?1, lock_at = ?2 WHERE id = ?3').bind(pastDue, pastDue, sseItem.id).run()
    await r2.put(
      'data/market_quotes.json',
      JSON.stringify({
        generated_at: new Date().toISOString(),
        quotes: {
          '000001.SH': { ticker: '000001.SH', name: '上证指数', price: 3388.5, pct_change: 1.15 },
          NVDA: { ticker: 'NVDA', name: '英伟达', price: 148.2, pct_change: 2.2 },
          XAUUSD: { ticker: 'XAUUSD', name: '伦敦金现', price: 2760.0, pct_change: 0.7 },
        },
      }),
    )
    const cronAutoSettle = await app.request(
      'https://mirrorinfo.xyz/api/admin/predictions/run-daily-cron',
      { method: 'POST', headers: { Authorization: `Bearer ${superSess.token}` } },
      env,
    )
    expect(((await cronAutoSettle.json()) as { settled: number }).settled).toBe(1)

    // Manually settle remaining 2 items as 'yes' to build a 3-hit streak
    for (const pid of [nvdaItem.id, goldItem.id]) {
      const sRes = await app.request(
        `https://mirrorinfo.xyz/api/admin/predictions/${pid}/settle`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superSess.token}` },
          body: JSON.stringify({ outcome: 'yes', settled_value: 999 }),
        },
        env,
      )
      expect(sRes.status).toBe(200)
    }

    // Alice submits a user prediction proposal & admin approves (+100 pts, +1 invite bonus)
    const propFutureDue = new Date(Date.now() + 72 * 3600_000).toISOString()
    const propCreate = await app.request(
      'https://mirrorinfo.xyz/api/predictions/proposals',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceSess.token}` },
        body: JSON.stringify({
          category: 'macro',
          title: 'FOMC 纪要鹰派措辞预测',
          question: '下周公布的 FOMC 会议纪要是否提及暂缓降息路径？',
          win_rule: '美联储官网全文出现暂缓降息相关表态',
          lose_rule: '纪要仅重申按期降息路线',
          due_at: propFutureDue,
        }),
      },
      env,
    )
    expect(propCreate.status).toBe(200)
    const propJson = (await propCreate.json()) as { proposal: { id: number } }

    const propApprove = await app.request(
      `https://mirrorinfo.xyz/api/admin/predictions/proposals/${propJson.proposal.id}/approve`,
      { method: 'POST', headers: { Authorization: `Bearer ${superSess.token}` } },
      env,
    )
    expect(propApprove.status).toBe(200)

    // Verify rewards profile, rank tier, bonus QA quota, and unlocked invite quota
    const arenaAfter = await app.request(
      'https://mirrorinfo.xyz/api/predictions/arena',
      { headers: { Authorization: `Bearer ${aliceSess.token}` } },
      env,
    )
    expect(arenaAfter.status).toBe(200)
    const arenaAfterData = (await arenaAfter.json()) as {
      my_profile: {
        settled_count: number
        hit_count: number
        current_streak: number
        insight_points: number
        rank_tier: string
        bonus_qa_quota: number
        unlocked_referral_bonus: number
      }
      leaderboard: Array<{ username: string; rank: number }>
    }
    expect(arenaAfterData.my_profile.settled_count).toBe(3)
    expect(arenaAfterData.my_profile.hit_count).toBe(3)
    expect(arenaAfterData.my_profile.current_streak).toBe(3)
    expect(arenaAfterData.my_profile.insight_points).toBeGreaterThanOrEqual(200)
    expect(arenaAfterData.my_profile.rank_tier).toBe('趋势捕手')
    expect(arenaAfterData.my_profile.bonus_qa_quota).toBe(10)
    expect(arenaAfterData.my_profile.unlocked_referral_bonus).toBe(3) // +2 streak +1 approved proposal
    expect(arenaAfterData.leaderboard[0]?.username).toBe('alice_arena')

    const meRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/me',
      { headers: { Authorization: `Bearer ${aliceSess.token}` } },
      env,
    )
    expect(((await meRes.json()) as { prediction_bonus_qa_quota: number }).prediction_bonus_qa_quota).toBe(10)

    const invRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/my-invites',
      { headers: { Authorization: `Bearer ${aliceSess.token}` } },
      env,
    )
    expect(((await invRes.json()) as { quota: number }).quota).toBe(5) // base 2 + unlocked 3

    // auth_qa_daily_limit was set to 1, but bonus_qa_quota=10 stacks -> 2nd QA call STILL succeeds!
    for (const qText of ['第一问验证配额', '第二问验证连胜加赠叠加上限']) {
      const qaRes = await app.request(
        'https://mirrorinfo.xyz/api/qa/ask',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceSess.token}` },
          body: JSON.stringify({ question: qText, lang: 'zh' }),
        },
        env,
      )
      expect(qaRes.status).toBe(200)
    }

    // Disabling proposals blocks new proposal submission with 403
    await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superSess.token}` },
        body: JSON.stringify({ prediction_proposals_enabled: false }),
      },
      env,
    )
    const propBlocked = await app.request(
      'https://mirrorinfo.xyz/api/predictions/proposals',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceSess.token}` },
        body: JSON.stringify({
          category: 'macro',
          title: '关闭投稿拦截测试',
          question: '测试关闭开关是否实时拦截？',
          due_at: propFutureDue,
        }),
      },
      env,
    )
    expect(propBlocked.status).toBe(403)
  })

  it('serves dynamic OG HTML to crawlers and 302 deep-link redirects to browsers on /s/pred/* and /s/event/*', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const app = createWorkerApp()
    await r2.put(
      'data/market_quotes.json',
      JSON.stringify({
        generated_at: new Date().toISOString(),
        quotes: {
          '000001.SH': { ticker: '000001.SH', name: '上证指数', price: 3350.0, pct_change: 0.6 },
        },
      }),
    )
    await r2.put(
      'analysis_finance.json',
      JSON.stringify({
        events: [
          {
            event_id: 'ev_share_og_1',
            title: '央行宣布降准 25 个基点',
            fact_summary: '释放长期流动性约 5000 亿元。',
            sources: [{ source_name: '中国人民银行' }, { source_name: '新华社' }],
          },
        ],
      }),
    )
    await r2.put(
      'data/weekly_digests/2026-W48.json',
      JSON.stringify({
        week_id: '2026-W48',
        date_range_label: '11.23 - 11.29',
        week_theme: '大资金稳字当头，AI 开始拼真成本落地',
        executive_thesis: ['央行放水稳住年末资金。', 'AI 龙头估值进入实测检验期。'],
        stats: { selected_items: 24, p0_count: 6 },
      }),
    )

    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const superSess = (await adminLogin.json()) as { token: string }
    await app.request(
      'https://mirrorinfo.xyz/api/admin/predictions/run-daily-cron',
      { method: 'POST', headers: { Authorization: `Bearer ${superSess.token}` } },
      env,
    )
    const arenaData = (await (
      await app.request('https://mirrorinfo.xyz/api/predictions/arena', {}, env)
    ).json()) as { daily_predictions: Array<{ id: string; title: string }> }
    const predId = arenaData.daily_predictions[0].id

    // Bot UA gets HTTP 200 HTML with dynamic og:title
    const predBot = await app.request(
      `https://mirrorinfo.xyz/s/pred/${encodeURIComponent(predId)}?p=78&ref=ALICE`,
      { headers: { 'User-Agent': 'TelegramBot (like TwitterBot)' } },
      env,
    )
    expect(predBot.status).toBe(200)
    const predHtml = await predBot.text()
    expect(predHtml).toContain('og:title')
    expect(predHtml).toContain('我押 78%')
    expect(predHtml).toContain('上证指数')

    // Regular browser gets 302 redirect preserving tab/pred/p/ref
    const predBrowser = await app.request(
      `https://mirrorinfo.xyz/s/pred/${encodeURIComponent(predId)}?p=78&ref=ALICE`,
      { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } },
      env,
    )
    expect(predBrowser.status).toBe(302)
    const locPred = predBrowser.headers.get('location') || ''
    expect(locPred).toContain('tab=calendar')
    expect(locPred).toContain(`pred=${predId}`)
    expect(locPred).toContain('p=78')
    expect(locPred).toContain('ref=ALICE')

    // Event OG HTML & redirect
    const evBot = await app.request(
      'https://mirrorinfo.xyz/s/event/ev_share_og_1',
      { headers: { 'User-Agent': 'MicroMessenger/8.0' } },
      env,
    )
    expect(evBot.status).toBe(200)
    expect(await evBot.text()).toContain('央行宣布降准 25 个基点')

    const evBrowser = await app.request(
      'https://mirrorinfo.xyz/s/event/ev_share_og_1',
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
      env,
    )
    expect(evBrowser.status).toBe(302)
    expect(evBrowser.headers.get('location')).toBe('https://mirrorinfo.xyz/?event=ev_share_og_1')

    // Weekly digest OG HTML & deep-link redirect
    const wkBot = await app.request(
      'https://mirrorinfo.xyz/s/weekly/2026-W48',
      { headers: { 'User-Agent': 'MicroMessenger/8.0' } },
      env,
    )
    expect(wkBot.status).toBe(200)
    const wkHtml = await wkBot.text()
    expect(wkHtml).toContain('2026-W48 一周大事：大资金稳字当头')
    expect(wkHtml).toContain('精选 24 件本周真大事')

    const wkBrowser = await app.request(
      'https://mirrorinfo.xyz/s/weekly/2026-W48',
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
      env,
    )
    expect(wkBrowser.status).toBe(302)
    expect(wkBrowser.headers.get('location')).toBe('https://mirrorinfo.xyz/?tab=weekly&week=2026-W48')

    // Under private_gate, OG HTML must NOT expose internal titles
    await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superSess.token}` },
        body: JSON.stringify({ access_mode: 'private_gate' }),
      },
      env,
    )
    const privateBot = await app.request(
      'https://mirrorinfo.xyz/s/event/ev_share_og_1?preview=1',
      {},
      env,
    )
    expect(privateBot.status).toBe(200)
    const privHtml = await privateBot.text()
    expect(privHtml).toContain('镜信 MirrorBrief')
    expect(privHtml).not.toContain('释放长期流动性')
  })

  it('exposes and persists dynamic weekly_digest schedule settings with super_admin RBAC protection', async () => {
    const { env } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const app = createWorkerApp()

    const pubDefault = await app.request('https://mirrorinfo.xyz/api/public/settings', {}, env)
    expect(pubDefault.status).toBe(200)
    expect(await pubDefault.json()).toMatchObject({
      weekly_digest_enabled: true,
      weekly_digest_day: 0,
      weekly_digest_hour: 18,
      weekly_digest_minute: 0,
    })

    const superLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const superSess = (await superLogin.json()) as { token: string }

    await app.request(
      'https://mirrorinfo.xyz/api/admin/users',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superSess.token}` },
        body: JSON.stringify({ username: 'weekly_sub_ops', password: 'SubPassword123', role: 'admin' }),
      },
      env,
    )
    const subLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'weekly_sub_ops', password: 'SubPassword123' }),
      },
      env,
    )
    const subSess = (await subLogin.json()) as { token: string }

    const subAttempt = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${subSess.token}` },
        body: JSON.stringify({ weekly_digest_hour: 21 }),
      },
      env,
    )
    expect(subAttempt.status).toBe(403)

    const superSave = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superSess.token}` },
        body: JSON.stringify({
          weekly_digest_enabled: false,
          weekly_digest_day: 5,
          weekly_digest_hour: 21,
          weekly_digest_minute: 30,
        }),
      },
      env,
    )
    expect(superSave.status).toBe(200)

    const pubUpdated = await app.request('https://mirrorinfo.xyz/api/public/settings', {}, env)
    expect(await pubUpdated.json()).toMatchObject({
      weekly_digest_enabled: false,
      weekly_digest_day: 5,
      weekly_digest_hour: 21,
      weekly_digest_minute: 30,
    })
  })

  it('tracks live online presence scopes, simulated drift, revert-to-real, daily IP visits, and avoids corporate signing geo false positives', async () => {
    const { env } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const app = createWorkerApp()

    // Public settings must NOT leak internal simulation knobs
    const pubSettingsRes = await app.request('https://mirrorinfo.xyz/api/public/settings', {}, env)
    expect(pubSettingsRes.status).toBe(200)
    const pubSettings = (await pubSettingsRes.json()) as Record<string, unknown>
    expect(pubSettings.online_counter_enabled).toBe(true)
    expect(pubSettings.online_counter_mode).toBeUndefined()
    expect(pubSettings.online_sim_base).toBeUndefined()

    // Admin login + register 1 member user
    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const adminSess = (await adminLogin.json()) as { token: string }

    const userReg = await app.request(
      'https://mirrorinfo.xyz/api/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify({ username: 'presence_user', password: 'Password123', display_name: 'Tester' }),
      },
      env,
    )
    const userSess = (await userReg.json()) as { token: string }

    // Same IP sends 2 visits logged in (desktop + android deviceId -> deduped to 1 logged_in user, 2 visits on IP)
    const p1 = await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userSess.token}`,
          'cf-connecting-ip': '203.0.113.10',
          'cf-ipcountry': 'CN',
          'X-Device-ID': 'dev_web_000001',
        },
        body: JSON.stringify({ is_visit: true, platform: 'desktop', tab: 'today' }),
      },
      env,
    )
    expect(p1.status).toBe(200)

    const p2 = await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userSess.token}`,
          'cf-connecting-ip': '203.0.113.10',
          'cf-ipcountry': 'CN',
          'X-Device-ID': 'dev_android_001',
        },
        body: JSON.stringify({ is_visit: true, platform: 'android', tab: 'finance' }),
      },
      env,
    )
    expect(p2.status).toBe(200)

    // Guest device on another IP: 1 visit + 1 heartbeat (visit_count stays 1, heartbeat_count becomes 2)
    await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.25',
          'cf-ipcountry': 'US',
          'X-Device-ID': 'dev_guest_0001',
        },
        body: JSON.stringify({ is_visit: true, platform: 'mobile', tab: 'weekly' }),
      },
      env,
    )
    const pGuestBeat = await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.25',
          'X-Device-ID': 'dev_guest_0001',
        },
        body: JSON.stringify({ is_visit: false, platform: 'mobile', tab: 'weekly' }),
      },
      env,
    )
    const guestBeatData = (await pGuestBeat.json()) as { count: number; mode: string }
    // 1 logged-in IP (203.0.113.10 across 2 devices) + 1 guest IP (198.51.100.25) = 2 total online
    expect(guestBeatData).toMatchObject({ count: 2, mode: 'real' })

    // Second browser on SAME guest IP 198.51.100.25 must still count as 1 person (total stays 2)
    await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.25',
          'X-Device-ID': 'dev_guest_0002',
        },
        body: JSON.stringify({ is_visit: true, platform: 'desktop', tab: 'today' }),
      },
      env,
    )

    // Guest/incognito browser on SAME IP 203.0.113.10 where user is already logged in must merge into 1 logged-in IP
    const sameIpMixed = await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.10',
          'X-Device-ID': 'dev_sameip_guest',
        },
        body: JSON.stringify({ is_visit: true, platform: 'desktop', tab: 'wire' }),
      },
      env,
    )
    expect(await sameIpMixed.json()).toMatchObject({ count: 2, mode: 'real' })

    // Switch real_scope = 'logged_in' -> displays 1
    await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminSess.token}` },
        body: JSON.stringify({ online_counter_mode: 'real', online_real_scope: 'logged_in' }),
      },
      env,
    )
    const onlyAuth = (await (await app.request('https://mirrorinfo.xyz/api/presence/status', {}, env)).json()) as {
      count: number
      real_scope: string
    }
    expect(onlyAuth.real_scope).toBe('logged_in')
    expect(onlyAuth.count).toBe(1)

    // Switch real_scope = 'guest' -> displays 1
    await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminSess.token}` },
        body: JSON.stringify({ online_real_scope: 'guest' }),
      },
      env,
    )
    const onlyGuest = (await (await app.request('https://mirrorinfo.xyz/api/presence/status', {}, env)).json()) as {
      count: number
      real_scope: string
    }
    expect(onlyGuest.real_scope).toBe('guest')
    expect(onlyGuest.count).toBe(1)

    // Enable simulated count (base=200, delta=30, interval=10s) -> bounded [170, 230]
    await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminSess.token}` },
        body: JSON.stringify({
          online_counter_mode: 'simulated',
          online_sim_base: 200,
          online_sim_delta: 30,
          online_sim_interval_sec: 10,
        }),
      },
      env,
    )
    const simStatus = (await (await app.request('https://mirrorinfo.xyz/api/presence/status', {}, env)).json()) as {
      count: number
      mode: string
      sim_drift: { base: number; delta: number; interval_sec: number } | null
    }
    expect(simStatus.mode).toBe('simulated')
    expect(simStatus.sim_drift).toEqual({ base: 200, delta: 30, interval_sec: 10 })
    expect(simStatus.count).toBeGreaterThanOrEqual(170)
    expect(simStatus.count).toBeLessThanOrEqual(230)
    expect(computeSimulatedOnlineCount(50, 0, 10, Date.now())).toBe(50)

    // While simulated fake count is active, Admin traffic API still reports exact real IP-deduplicated online counts
    const simTrafficRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/traffic',
      { headers: { Authorization: `Bearer ${adminSess.token}` } },
      env,
    )
    expect(simTrafficRes.status).toBe(200)
    const simTraffic = (await simTrafficRes.json()) as {
      online: {
        real_total: number
        real_logged_in: number
        real_guest: number
        display_count: number
        mode: string
      }
    }
    expect(simTraffic.online.mode).toBe('simulated')
    expect(simTraffic.online.real_total).toBe(2)
    expect(simTraffic.online.real_logged_in).toBe(1)
    expect(simTraffic.online.real_guest).toBe(1)
    expect(simTraffic.online.display_count).toBeGreaterThanOrEqual(170)
    expect(simTraffic.online.display_count).toBeLessThanOrEqual(230)

    // Revert back to real 'all'
    await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminSess.token}` },
        body: JSON.stringify({ online_counter_mode: 'real', online_real_scope: 'all' }),
      },
      env,
    )
    const revertedStatus = (await (await app.request('https://mirrorinfo.xyz/api/presence/status', {}, env)).json()) as {
      count: number
      mode: string
      poll_interval_sec: number
    }
    expect(revertedStatus).toMatchObject({ mode: 'real', count: 2, poll_interval_sec: 90 })

    // Verify Admin IP traffic report & 24h hourly breakdown before/after leave
    const trRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/traffic',
      { headers: { Authorization: `Bearer ${adminSess.token}` } },
      env,
    )
    expect(trRes.status).toBe(200)
    const tr = (await trRes.json()) as {
      online: { real_total: number; real_logged_in: number; real_guest: number; window_sec: number }
      summary: { total_visits: number; auth_visits: number; guest_visits: number; unique_ips: number }
      hourly: Array<{ hour: number; total_visits: number }>
      ip_rows: Array<{
        ip: string
        visit_count: number
        auth_visit_count: number
        guest_visit_count: number
        heartbeat_count: number
        usernames: string[]
        platforms: string[]
      }>
    }
    expect(tr.online).toMatchObject({ real_total: 2, real_logged_in: 1, real_guest: 1, window_sec: 180 })
    expect(tr.summary).toMatchObject({ total_visits: 5, auth_visits: 2, guest_visits: 3, unique_ips: 2 })
    expect(tr.hourly).toHaveLength(24)
    const ipAuth = tr.ip_rows.find((r) => r.ip === '203.0.113.10')
    const ipGuest = tr.ip_rows.find((r) => r.ip === '198.51.100.25')
    expect(ipAuth?.visit_count).toBe(3)
    expect(ipAuth?.auth_visit_count).toBe(2)
    expect(ipAuth?.guest_visit_count).toBe(1)
    expect(ipAuth?.usernames).toContain('presence_user')
    expect(ipAuth?.platforms).toContain('android')
    expect(ipGuest?.visit_count).toBe(2)
    expect(ipGuest?.heartbeat_count).toBe(2)

    // Leaving ONE browser on 198.51.100.25 keeps the IP online because dev_guest_0002 is still open
    await app.request(
      'https://mirrorinfo.xyz/api/presence/leave',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: 'dev_guest_0001' }),
      },
      env,
    )
    const afterOneLeave = (await (await app.request('https://mirrorinfo.xyz/api/presence/status', {}, env)).json()) as {
      count: number
    }
    expect(afterOneLeave.count).toBe(2)

    // Leaving the second browser on 198.51.100.25 drops online count to 1
    await app.request(
      'https://mirrorinfo.xyz/api/presence/leave',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: 'dev_guest_0002' }),
      },
      env,
    )
    const afterBothLeave = (await (await app.request('https://mirrorinfo.xyz/api/presence/status', {}, env)).json()) as {
      count: number
    }
    expect(afterBothLeave.count).toBe(1)

    // Corporate debt restructuring agreement must NOT be tagged '地缘与军事突发'
    const corp = inferSeverityAndTag('荣盛发展：拟与平安信托进行债务重组 涉及债务本金9.29亿元', '双方已签署协议推进债务化解', false)
    expect(corp.reasonTag).not.toBe('地缘与军事突发')
    const cease = inferSeverityAndTag('美俄代表日内瓦签署和平协议', '双方正式达成停火', true)
    expect(cease.reasonTag).toBe('地缘与军事突发')
  })

  it('clusters cross-source and same-source wire duplicates into multi_source items and publishes edge R2 snapshot', async () => {
    const merged = mergeWireClusterItems([
      {
        id: 'air1',
        title: '墨西哥总统辛鲍姆表示，正寻求与美国空域管理部门会面，讨论SpaceX使用墨西哥空域的许可事宜。',
        source_name: '新浪财经 7×24',
        url: 'https://finance.sina.com.cn/7x24/air1',
        published_at: '2026-11-26T22:30:00+08:00',
        severity_tier: 'B',
        importance: 'normal',
      },
      {
        id: 'bank_wscn',
        title: '四大商业银行已与上市公司签订股票回购增持贷款合同超6000亿元',
        source_name: '华尔街见闻 7×24',
        url: 'https://wallstreetcn.com/livenews/bank1',
        published_at: '2026-11-26T22:29:00+08:00',
        severity_tier: 'A',
        heavy_reason_tag: '元首/央行表态',
        importance: 'high',
      },
      {
        id: 'bank_sina',
        title: '四大商业银行已与上市公司签订股票回购增持贷款合同超6000亿元',
        source_name: '新浪财经 7×24',
        url: 'https://finance.sina.com.cn/7x24/bank2',
        published_at: '2026-11-26T22:28:00+08:00',
        severity_tier: 'A',
        heavy_reason_tag: '元首/央行表态',
        importance: 'high',
      },
      {
        id: 'emb_wscn',
        title: '墨西哥总统辛鲍姆表示，他与美国大使会谈，讨论SpaceX项目。',
        source_name: '华尔街见闻 7×24',
        url: 'https://wallstreetcn.com/livenews/emb1',
        published_at: '2026-11-26T22:25:00+08:00',
      },
      {
        id: 'emb_sina',
        title: '墨西哥总统辛鲍姆表示，已就SpaceX事宜与美国大使馆会面。',
        source_name: '新浪财经 7×24',
        url: 'https://finance.sina.com.cn/7x24/emb2',
        published_at: '2026-11-26T22:25:00+08:00',
      },
      {
        id: 'trump_1',
        title: '特朗普：美国的军火库很快就会装满',
        source_name: '新浪财经 7×24',
        url: 'https://finance.sina.com.cn/7x24/tr1',
        published_at: '2026-11-26T22:22:00+08:00',
      },
      {
        id: 'trump_2',
        title: '特朗普：美国的军火库很快就会装满。',
        source_name: '新浪财经 7×24',
        url: 'https://finance.sina.com.cn/7x24/tr2',
        published_at: '2026-11-26T22:20:00+08:00',
      },
      {
        id: 'meloni_wscn',
        title: '意大利总理梅洛尼：我认为，（美国+以色列发动的）这场战争不应也不能蔓延至地中海。',
        source_name: '华尔街见闻 7×24',
        url: 'https://wallstreetcn.com/livenews/mel1',
        published_at: '2026-11-26T22:17:00+08:00',
      },
      {
        id: 'meloni_sina',
        title: '意大利总理梅洛尼：我认为，这场战争不应也不能蔓延至地中海。',
        source_name: '新浪财经 7×24',
        url: 'https://finance.sina.com.cn/7x24/mel2',
        published_at: '2026-11-26T22:16:00+08:00',
      },
      {
        id: 'kuwait_wscn',
        title: '科威特军方证实两名意大利公民在袭击中丧生。（彭博）',
        source_name: '华尔街见闻 7×24',
        url: 'https://wallstreetcn.com/livenews/kw1',
        published_at: '2026-11-26T22:17:00+08:00',
      },
      {
        id: 'kuwait_sina',
        title: '科威特军方证实两名意大利公民在袭击中身亡。',
        source_name: '新浪财经 7×24',
        url: 'https://finance.sina.com.cn/7x24/kw2',
        published_at: '2026-11-26T22:14:00+08:00',
      },
    ])

    // 11 rows compress cleanly to 6 unique stories (airspace distinct; 4 cross-source multi_source + 1 same-source single_source)
    expect(merged).toHaveLength(6)
    const bankCluster = merged.find((m) => m.title.includes('6000亿元'))
    expect(bankCluster?.source_count).toBe(2)
    expect(bankCluster?.evidence_status).toBe('multi_source')
    expect(bankCluster?.merged_sources.map((s) => s.source_name)).toEqual(['华尔街见闻 7×24', '新浪财经 7×24'])

    const embCluster = merged.find((m) => m.title.includes('大使'))
    expect(embCluster?.source_count).toBe(2)
    expect(embCluster?.evidence_status).toBe('multi_source')
    expect(merged.some((m) => m.title.includes('空域管理部门'))).toBe(true)

    const trumpCluster = merged.find((m) => m.title.includes('军火库'))
    expect(trumpCluster?.source_count).toBe(1)
    expect(trumpCluster?.merged_count).toBe(2)
    expect(trumpCluster?.evidence_status).toBe('single_source')

    expect(merged.find((m) => m.title.includes('地中海'))?.source_count).toBe(2)
    expect(merged.find((m) => m.title.includes('科威特'))?.source_count).toBe(2)

    // Verify runWireCron fetches, inserts both sources into D1, deduplicates on read, and writes live_wire_edge.json to R2
    const { env, r2, db } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const epochSec = Math.floor(Date.now() / 1000) - 60
    const cstIsoNow = new Date(epochSec * 1000 + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('global-channel')) {
          return new Response(
            JSON.stringify({
              data: {
                items: [
                  {
                    id: 1001,
                    title: '四大商业银行已与上市公司签订股票回购增持贷款合同超6000亿元',
                    content_text: '四大商业银行已与上市公司签订股票回购增持贷款合同超6000亿元。',
                    display_time: epochSec,
                    score: 2,
                    uri: 'https://wallstreetcn.com/livenews/wscn-bank',
                  },
                ],
              },
            }),
            { status: 200 },
          )
        }
        if (url.includes('tech-channel')) {
          return new Response(JSON.stringify({ data: { items: [] } }), { status: 200 })
        }
        if (url.includes('zhibo.sina.com.cn')) {
          return new Response(
            JSON.stringify({
              result: {
                data: {
                  feed: {
                    list: [
                      {
                        id: 2001,
                        rich_text: '【四大商业银行已与上市公司签订股票回购增持贷款合同超6000亿元】各大行推进落地。',
                        create_time: cstIsoNow,
                        is_focus: 1,
                        docurl: 'https://finance.sina.com.cn/7x24/sina-bank',
                      },
                    ],
                  },
                },
              },
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      }),
    )

    try {
      const cronRes = await runWireCron(env)
      expect(cronRes.inserted).toBe(2)
      expect(cronRes.skipped_existing).toBe(0)
      const edgeRaw = await r2.get(WIRE_R2_EDGE_KEY)
      expect(edgeRaw).not.toBeNull()
      const edgeDoc = (await edgeRaw!.json()) as {
        status: string
        items: Array<{ title: string; source_count: number; evidence_status: string }>
      }
      expect(edgeDoc.status).toBe('ok')
      expect(edgeDoc.items).toHaveLength(1)
      expect(edgeDoc.items[0].source_count).toBe(2)
      expect(edgeDoc.items[0].evidence_status).toBe('multi_source')
      expect(r2.metadata.get(WIRE_R2_EDGE_KEY)).toMatchObject({
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'public, max-age=30',
        },
      })

      const docLatest = (await getWireLatestDoc(env)) as { items: Array<{ source_count: number }> }
      expect(docLatest.items).toHaveLength(1)
      expect(docLatest.items[0].source_count).toBe(2)

      // Verify second run with identical upstream items executes ZERO D1 batch writes and ZERO redundant R2 puts
      const batchSpy = vi.spyOn(db, 'batch')
      const putSpy = vi.spyOn(r2, 'put')
      const secondRes = await runWireCron(env)
      expect(secondRes).toMatchObject({ inserted: 0, skipped_existing: 2 })
      expect(batchSpy).not.toHaveBeenCalled()
      expect(putSpy).not.toHaveBeenCalled()
      batchSpy.mockRestore()
      putSpy.mockRestore()

      // Verify missing R2 edge snapshot self-heals even when zero new wire items arrive
      r2.store.delete(WIRE_R2_EDGE_KEY)
      const healRes = await runWireCron(env)
      expect(healRes).toMatchObject({ inserted: 0, skipped_existing: 2 })
      expect(await r2.get(WIRE_R2_EDGE_KEY)).not.toBeNull()

      // Verify migration 0006 dropped redundant secondary indexes
      const idxRows = await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_wire_dedup', 'idx_presence_logged_seen', 'idx_daily_ip_day_visits', 'idx_daily_ip_day_seen')")
        .all<{ name: string }>()
      expect(idxRows.results).toHaveLength(0)

      // Verify 30-minute cleanupOldWireItems deletes >72h rows while preserving fresh items
      await db
        .prepare(
          `INSERT INTO live_wire_items (id, dedup_key, source_id, source_name, category, title, excerpt, url, published_at, fetched_at, importance, severity_tier)
           VALUES ('old_wire_1', 'oldkey', 'sina-7x24', '新浪财经', 'finance', '过期快讯', '', 'https://example.com', '2020-01-01T00:00:00+08:00', '2020-01-01T00:00:00+08:00', 'normal', 'B')`,
        )
        .run()
      await cleanupOldWireItems(env.DB)
      const remainingWire = await db.prepare('SELECT id FROM live_wire_items').all<{ id: string }>()
      expect(remainingWire.results.map((r) => r.id)).not.toContain('old_wire_1')
      expect(remainingWire.results).toHaveLength(2)

      // Even if R2 put throws transiently on forced publish, runWireCron still succeeds
      const origPut = r2.put.bind(r2)
      r2.put = () => Promise.reject(new Error('R2 temporarily unavailable'))
      await expect(runWireCron(env, { forcePublishR2: true })).resolves.toMatchObject({ inserted: 0, skipped_existing: 2 })
      r2.put = origPut
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('tracks 24h AI tokens & 13-key rotation with fixed 21:00 CST daily settlement and bootstrap ledger support', async () => {
    // 1. Verify exact 21:00 CST settlement boundaries before & after 21:00
    const before21h = Date.parse('2026-11-26T20:30:00+08:00')
    const wBefore = resolve21hSettlementWindow('settled_21h', undefined, before21h)
    expect(wBefore.settlement_day).toBe('2026-11-25')
    expect(wBefore.start_cst).toBe('2026-11-24T21:00:00+08:00')
    expect(wBefore.end_cst).toBe('2026-11-25T21:00:00+08:00')

    const after21h = Date.parse('2026-11-26T21:15:00+08:00')
    const wAfter = resolve21hSettlementWindow('settled_21h', undefined, after21h)
    expect(wAfter.settlement_day).toBe('2026-11-26')
    expect(wAfter.start_cst).toBe('2026-11-25T21:00:00+08:00')
    expect(wAfter.end_cst).toBe('2026-11-26T21:00:00+08:00')

    const { env, r2 } = createTestEnv({
      SITE_ACCESS_MODE: 'public',
      GEMINI_API_KEY: 'worker-gemini-secret-test',
      GEMINI_MODEL: 'gemini-2.5-flash',
    })
    const app = createWorkerApp()

    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const { token: adminToken } = (await adminLogin.json()) as { token: string }

    // 2. Day-1 Bootstrap check: only gemini_quota_state.json exists on R2 (no ai_usage_telemetry.json yet)
    await r2.put('data/gemini_quota_state.json', {
      schema_version: '4.2',
      date_utc: '2026-11-26',
      updated_at: new Date().toISOString(),
      resolved_models: { 'gemini-3-flash': 'gemini-3-flash-preview' },
      keys: {
        KEY_TECH: {
          slot: 'KEY_TECH',
          fingerprint: '09c80db8',
          daily_calls: 7,
          daily_tokens: 0,
          model_daily_calls: { 'gemini-3.6-flash': 2, 'gemini-3.5-flash-lite': 5 },
          last_success_at: new Date().toISOString(),
        },
      },
    })

    const bootRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/ai-usage?mode=settled_21h',
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    expect(bootRes.status).toBe(200)
    const bootJson = (await bootRes.json()) as {
      telemetry_status: { bootstrap_from_quota_ledger: boolean }
      summary: { total_calls: number }
      keys: Array<{ slot: string; window_calls: number }>
      model_routing_guide: { modules: Array<unknown>; switch_rules: Array<unknown> }
    }
    expect(bootJson.telemetry_status.bootstrap_from_quota_ledger).toBe(true)
    expect(bootJson.summary.total_calls).toBe(7)
    expect(bootJson.keys.find((k) => k.slot === 'KEY_TECH')?.window_calls).toBe(7)
    expect(bootJson.model_routing_guide.modules.length).toBeGreaterThanOrEqual(6)
    expect(bootJson.model_routing_guide.switch_rules.length).toBeGreaterThanOrEqual(5)

    // 3. Seed R2 ai_usage_telemetry.json inside latest settled window + hit /api/qa/ask with mocked Gemini usageMetadata
    await r2.put('analysis_finance.json', {
      events: [
        {
          event_id: 'ev_qa_1',
          title: '美联储维持利率不变',
          fact_summary: '美联储FOMC宣布维持基准利率。',
          ai_analysis: '关注后续点阵图变化。',
          evidence_status: 'official_confirmed',
          sources: [{ source_name: '华尔街见闻', published_at: '2026-11-26T08:00:00+08:00', url: 'https://wscn.com/1' }],
        },
      ],
    })
    const settledNowWin = resolve21hSettlementWindow('settled_21h')
    const sampleEvMs = settledNowWin.end_ms - 1_000
    await r2.put('data/ai_usage_telemetry.json', {
      schema_version: '1.0',
      updated_at: new Date().toISOString(),
      events: [
        {
          id: 'pl_ev_1',
          ts_utc: new Date(sampleEvMs).toISOString(),
          ts_cst: new Date(sampleEvMs + 8 * 3600_000).toISOString().slice(0, 19) + '+08:00',
          ts_ms: sampleEvMs,
          source: 'pipeline',
          scope: 'briefing:finance',
          tier: 'tier1',
          primary_model: 'gemini-4-hydrogen',
          model: 'gemini-3.8-flash',
          model_actual: 'gemini-3.8-flash',
          is_fallback: true,
          key_slot: 'KEY_FINANCE',
          key_fingerprint: 'fin12345',
          ok: true,
          error_code: null,
          prompt_tokens: 1500,
          output_tokens: 500,
          total_tokens: 2000,
          token_source: 'exact',
          latency_ms: 820,
        },
      ],
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '美联储维持利率不变，市场关注后续表态。' }] } }],
            usageMetadata: { promptTokenCount: 210, candidatesTokenCount: 90, totalTokenCount: 300 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    )

    try {
      const qaResp = await app.request(
        'https://mirrorinfo.xyz/api/qa/ask',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ question: '美联储利率决议情况如何？', lang: 'zh' }),
        },
        env,
      )
      expect(qaResp.status).toBe(200)
    } finally {
      vi.unstubAllGlobals()
    }

    // Freeze latest 21:00 settlement snapshot & verify settled_21h + rolling_24h totals
    const freezeRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/ai-usage/freeze-now',
      { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    expect(freezeRes.status).toBe(200)
    const frozenBody = (await freezeRes.json()) as {
      ok: boolean
      frozen_day: string
      report: {
        window: { is_frozen: boolean; settlement_day: string }
        summary: { total_tokens: number; fallback_calls: number; total_calls: number }
        hourly: Array<{ total_tokens: number; hour: number }>
        models: Array<{ model: string; total_tokens: number; fallback_calls: number }>
      }
    }
    expect(frozenBody.ok).toBe(true)
    expect(frozenBody.report.window.is_frozen).toBe(true)
    expect(frozenBody.report.summary.total_tokens).toBe(2000)
    expect(frozenBody.report.summary.fallback_calls).toBe(1)
    expect(frozenBody.report.hourly).toHaveLength(24)
    expect(frozenBody.report.hourly[0].hour).toBe(21)
    expect(frozenBody.report.models.find((m) => m.model === 'gemini-3.8-flash')?.fallback_calls).toBe(1)

    await ensureLatest21hAiSnapshot(env, Date.now(), false)

    // Rolling 24h includes BOTH the R2 pipeline event (2000) and the just-executed Worker QA event (300)
    const rollRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/ai-usage?mode=rolling_24h',
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    expect(rollRes.status).toBe(200)
    const rollJson = (await rollRes.json()) as {
      summary: { total_tokens: number; worker_calls: number; pipeline_calls: number }
    }
    expect(rollJson.summary.total_tokens).toBe(2300)
    expect(rollJson.summary.worker_calls).toBe(1)
    expect(rollJson.summary.pipeline_calls).toBe(1)
  })

  it('serves whitelisted R2 mirror paths with accurate MIME types, HEAD metadata, and 404 for missing keys', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const mockCache = new MockEdgeCache()
    vi.stubGlobal('caches', { default: mockCache })

    await r2.put('data/manifest.json', { ok: true, kind: 'manifest' })
    await r2.put('data/weekly_digests/2026-W48.json', { week_id: '2026-W48' })
    await r2.put('data/calendar.ics', 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n')
    await r2.put('analysis_finance.json', { events: [{ event_id: 'f1' }] })
    await r2.put('comments_tech.json', { summary: 'tech comments' })
    await r2.put('data_global.json', { items: [1, 2] })
    await r2.put('feed.xml', '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"></rss>')
    await r2.put('archives/smart/2026-12-08/16-13/analysis_finance.json', { archived: 'smart' })
    await r2.put('archives/raw/2026-12-08/19-19/meta.json', { archived: 'raw' })
    await r2.put('history/2026-12-08.json', { history: true })

    const app = createWorkerApp()

    const cases: Array<{ path: string; expectedMime: string; snippet: string }> = [
      { path: 'data/manifest.json', expectedMime: 'application/json; charset=utf-8', snippet: '"manifest"' },
      { path: 'data/weekly_digests/2026-W48.json', expectedMime: 'application/json; charset=utf-8', snippet: '2026-W48' },
      { path: 'data/calendar.ics', expectedMime: 'text/calendar; charset=utf-8', snippet: 'BEGIN:VCALENDAR' },
      { path: 'analysis_finance.json', expectedMime: 'application/json; charset=utf-8', snippet: '"f1"' },
      { path: 'comments_tech.json', expectedMime: 'application/json; charset=utf-8', snippet: 'tech comments' },
      { path: 'data_global.json', expectedMime: 'application/json; charset=utf-8', snippet: '[1,2]' },
      { path: 'feed.xml', expectedMime: 'application/xml; charset=utf-8', snippet: '<rss version="2.0">' },
      { path: 'archives/smart/2026-12-08/16-13/analysis_finance.json', expectedMime: 'application/json; charset=utf-8', snippet: '"smart"' },
      { path: 'archives/raw/2026-12-08/19-19/meta.json', expectedMime: 'application/json; charset=utf-8', snippet: '"raw"' },
      { path: 'history/2026-12-08.json', expectedMime: 'application/json; charset=utf-8', snippet: '"history"' },
    ]

    for (const tc of cases) {
      const resp = await app.request(`https://mirrorinfo.xyz/api/r2-mirror/${tc.path}`, {}, env)
      expect(resp.status).toBe(200)
      expect(resp.headers.get('content-type')).toBe(tc.expectedMime)
      expect(resp.headers.get('etag')).toMatch(/^"[0-9a-f]+"$/)
      expect(resp.headers.get('x-mirrorbrief-source')).toBe('r2-mirror')
      expect(resp.headers.get('x-content-type-options')).toBe('nosniff')
      expect(await resp.text()).toContain(tc.snippet)
    }

    // Clear cache and test HEAD without invoking r2.get or polluting GET cache
    mockCache.store.clear()
    const getSpy = vi.spyOn(r2, 'get')
    const headSpy = vi.spyOn(r2, 'head')
    const headResp = await app.request(
      'https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json',
      { method: 'HEAD' },
      env,
    )
    expect(headResp.status).toBe(200)
    expect(headResp.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(headResp.headers.get('etag')).toMatch(/^"[0-9a-f]+"$/)
    expect(Number(headResp.headers.get('content-length'))).toBeGreaterThan(0)
    expect(await headResp.text()).toBe('')
    expect(headSpy).toHaveBeenCalledTimes(1)
    expect(getSpy).not.toHaveBeenCalled()
    expect(mockCache.store.size).toBe(0)
    getSpy.mockRestore()
    headSpy.mockRestore()

    const missResp = await app.request('https://mirrorinfo.xyz/api/r2-mirror/data/not_created_yet.json', {}, env)
    expect(missResp.status).toBe(404)
    expect(await missResp.json()).toEqual({ detail: 'Object not found', key: 'data/not_created_yet.json' })
  })

  it('blocks path traversal (400) and unauthorized or blocklisted keys (403) on /api/r2-mirror/*', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    await r2.put('data/gemini_quota_state.json', { keys: { KEY_1: { secret: true } } })
    await r2.put('data/ai_usage_telemetry.json', { events: [] })
    await r2.put('data/secret.txt', 'secret-text')
    await r2.put('secret.json', { top_secret: true })
    await r2.put('analysis_admin.json', { admin: true })
    await r2.put('archives/other/2026-12-08.json', { other: true })

    // Direct validation unit assertions (including unnormalized URL paths)
    const bad400RawKeys = [
      '',
      '../secret.json',
      'data/../manifest.json',
      'data/%2e%2e/secret.json',
      'data/%252e%252e/secret.json',
      'data\\manifest.json',
      'data%5cmanifest.json',
      'data//manifest.json',
      'data/manifest.json%00',
      '%E0%A4%A',
      '.hidden.json',
      `data/${'a'.repeat(180)}.json`,
      'data/./manifest.json',
    ]
    for (const rawKey of bad400RawKeys) {
      expect(parseAndValidateR2MirrorKey(rawKey)).toMatchObject({ ok: false, status: 400 })
    }
    expect(extractRawMirrorKeyFromUrl('https://mirrorinfo.xyz/api/r2-mirror/data/../manifest.json')).toBe(
      'data/../manifest.json',
    )

    const forbidden403Keys = [
      'data/gemini_quota_state.json',
      'data/ai_usage_telemetry.json',
      'data/secret.txt',
      'secret.json',
      'analysis_admin.json',
      'archives/other/2026-12-08.json',
    ]
    for (const key of forbidden403Keys) {
      expect(parseAndValidateR2MirrorKey(key)).toMatchObject({ ok: false, status: 403 })
    }

    const app = createWorkerApp()

    const http400Urls = [
      'https://mirrorinfo.xyz/api/r2-mirror/',
      'https://mirrorinfo.xyz/api/r2-mirror',
      'https://mirrorinfo.xyz/api/r2-mirror/data/%2e%2e%2fsecret.json',
      'https://mirrorinfo.xyz/api/r2-mirror/data/%252e%252e/secret.json',
      'https://mirrorinfo.xyz/api/r2-mirror/data%5cmanifest.json',
      'https://mirrorinfo.xyz/api/r2-mirror/data//manifest.json',
      'https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json%00',
      'https://mirrorinfo.xyz/api/r2-mirror/%E0%A4%A',
      'https://mirrorinfo.xyz/api/r2-mirror/.hidden.json',
      `https://mirrorinfo.xyz/api/r2-mirror/data/${'a'.repeat(180)}.json`,
      'https://mirrorinfo.xyz/api/r2-mirror/data/%2e%2fmanifest.json',
    ]
    for (const url of http400Urls) {
      const resp = await app.request(url, {}, env)
      expect(resp.status).toBe(400)
      expect(resp.headers.get('x-mirrorbrief-source')).toBe('r2-mirror')
    }

    // WHATWG URL parser normalizes /data/%2e%2e/secret.json -> /secret.json before reaching Worker, which is still blocked (403)
    const normalizedTraversal = await app.request(
      'https://mirrorinfo.xyz/api/r2-mirror/data/%2e%2e/secret.json',
      {},
      env,
    )
    expect(normalizedTraversal.status).toBe(403)

    for (const key of forbidden403Keys) {
      const resp = await app.request(`https://mirrorinfo.xyz/api/r2-mirror/${key}`, {}, env)
      expect(resp.status).toBe(403)
      expect(resp.headers.get('x-mirrorbrief-source')).toBe('r2-mirror')
    }
  })

  it('caches R2 mirror responses with tiered Cache-Control, canonical _v refresh, and ETag 304 validation', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const mockCache = new MockEdgeCache()
    vi.stubGlobal('caches', { default: mockCache })

    await r2.put('data/manifest.json', { version: 1 })
    await r2.put('data/live_wire_edge.json', { items: [{ id: 'w1' }] })
    await r2.put('archives/smart/2026-12-08/16-13/analysis_finance.json', { events: [] })

    const app = createWorkerApp()
    const getSpy = vi.spyOn(r2, 'get')

    // 1. First read -> MISS & populates canonical parameter-less cache key
    const r1 = await app.request('https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json', {}, env)
    expect(r1.status).toBe(200)
    expect(r1.headers.get('x-mirrorbrief-cache')).toBe('MISS')
    expect(r1.headers.get('cache-control')).toBe('public, max-age=30')
    expect(await r1.json()).toEqual({ version: 1 })
    expect(getSpy).toHaveBeenCalledTimes(1)
    const canonicalKey = buildMirrorCacheKey('data/manifest.json')
    expect(canonicalKey).toBe('https://mirrorinfo.xyz/__edge_cache/r2_mirror_v1/data/manifest.json')
    const canonicalUrl = new URL(canonicalKey)
    expect(canonicalUrl.hostname).toBe('mirrorinfo.xyz')
    expect(canonicalUrl.search).toBe('')
    expect(mockCache.store.has(canonicalKey)).toBe(true)

    // 2. Second read -> HIT without calling r2.get again
    const r2Hit = await app.request('https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json', {}, env)
    expect(r2Hit.status).toBe(200)
    expect(r2Hit.headers.get('x-mirrorbrief-cache')).toBe('HIT')
    expect(getSpy).toHaveBeenCalledTimes(1)
    const etagV1 = r2Hit.headers.get('etag') || ''
    expect(etagV1).toMatch(/^"[0-9a-f]+"$/)

    // 3. ETag 304 on cache HIT (exact match)
    const r304Hit = await app.request(
      'https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json',
      { headers: { 'If-None-Match': etagV1 } },
      env,
    )
    expect(r304Hit.status).toBe(304)
    expect(r304Hit.headers.get('x-mirrorbrief-cache')).toBe('HIT')
    expect(r304Hit.headers.get('etag')).toBe(etagV1)
    expect(await r304Hit.text()).toBe('')

    // 4. Tiered Cache-Control for immutable archive and live_wire_edge
    const archResp = await app.request(
      'https://mirrorinfo.xyz/api/r2-mirror/archives/smart/2026-12-08/16-13/analysis_finance.json',
      {},
      env,
    )
    expect(archResp.status).toBe(200)
    expect(archResp.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    const wireResp = await app.request('https://mirrorinfo.xyz/api/r2-mirror/data/live_wire_edge.json', {}, env)
    expect(wireResp.status).toBe(200)
    expect(wireResp.headers.get('cache-control')).toBe('public, max-age=20')

    // 5. Update R2 object and request with ?_v=... -> BYPASS, returns v2, refreshes canonical cache key without fragmentation
    const cacheSizeBeforeV = mockCache.store.size
    await r2.put('data/manifest.json', { version: 2 })
    const rBypass = await app.request('https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json?_v=17000001', {}, env)
    expect(rBypass.status).toBe(200)
    expect(rBypass.headers.get('x-mirrorbrief-cache')).toBe('BYPASS')
    expect(await rBypass.json()).toEqual({ version: 2 })
    expect(mockCache.store.size).toBe(cacheSizeBeforeV)
    const etagV2 = rBypass.headers.get('etag') || ''
    expect(etagV2).not.toBe(etagV1)

    // Subsequent plain request receives updated v2 from cache HIT
    const rHitV2 = await app.request('https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json', {}, env)
    expect(rHitV2.status).toBe(200)
    expect(rHitV2.headers.get('x-mirrorbrief-cache')).toBe('HIT')
    expect(await rHitV2.json()).toEqual({ version: 2 })

    // 6. ETag 304 with weak tag and comma-separated list on BYPASS refresh
    const r304Bypass = await app.request(
      'https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json?_v=17000002',
      { headers: { 'If-None-Match': `"other-etag", W/${etagV2}` } },
      env,
    )
    expect(r304Bypass.status).toBe(304)
    expect(r304Bypass.headers.get('x-mirrorbrief-cache')).toBe('BYPASS')
    expect(r304Bypass.headers.get('etag')).toBe(etagV2)
    expect(await r304Bypass.text()).toBe('')
  })

  it('enforces public/invite_only/private_gate access modes and executes zero D1 queries on warm R2 mirror hits', async () => {
    // 1. Public mode allows anonymous mirror & advertises data_fallback_base_url
    const pubSetup = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    await pubSetup.r2.put('data/manifest.json', { mode: 'public' })
    const pubApp = createWorkerApp()

    const pubCfg = await pubApp.request('https://mirrorinfo.xyz/api/public/access-config', {}, pubSetup.env)
    expect(pubCfg.status).toBe(200)
    expect(await pubCfg.json()).toMatchObject({
      access_mode: 'public',
      data_fallback_base_url: '/api/r2-mirror',
    })

    const pubMirror = await pubApp.request('https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json', {}, pubSetup.env)
    expect(pubMirror.status).toBe(200)
    expect(await pubMirror.json()).toEqual({ mode: 'public' })

    // 2. Invite-only mode allows anonymous mirror with ZERO D1 calls on warm hits (even with Authorization header)
    const { env, r2, db } = createTestEnv({ SITE_ACCESS_MODE: 'invite_only' })
    await r2.put('data/manifest.json', { mode: 'invite_only' })
    const mockCache = new MockEdgeCache()
    vi.stubGlobal('caches', { default: mockCache })

    const app = createWorkerApp()
    const warmUp = await app.request('https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json', {}, env)
    expect(warmUp.status).toBe(200)

    const prepareSpy = vi.spyOn(db, 'prepare')
    const warmAnon = await app.request('https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json', {}, env)
    expect(warmAnon.status).toBe(200)
    expect(warmAnon.headers.get('x-mirrorbrief-cache')).toBe('HIT')

    const warmWithAuth = await app.request(
      'https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json',
      { headers: { Authorization: 'Bearer some.fake.token' } },
      env,
    )
    expect(warmWithAuth.status).toBe(200)
    expect(prepareSpy).not.toHaveBeenCalled()
    prepareSpy.mockRestore()

    // 3. Login as super_admin and switch dynamically to private_gate
    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    expect(adminLogin.status).toBe(200)
    const { token } = (await adminLogin.json()) as { token: string }

    const toPrivate = await app.request(
      'https://mirrorinfo.xyz/api/admin/site-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ access_mode: 'private_gate' }),
      },
      env,
    )
    expect(toPrivate.status).toBe(200)

    // Unauthenticated mirror request is immediately blocked with 401
    const unauthPriv = await app.request('https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json', {}, env)
    expect(unauthPriv.status).toBe(401)
    expect(await unauthPriv.json()).toMatchObject({ access_mode: 'private_gate', login_required: true })

    // Authenticated mirror request succeeds with private, no-store and BYPASS without touching MockEdgeCache
    const matchSpy = vi.spyOn(mockCache, 'match')
    const putSpy = vi.spyOn(mockCache, 'put')
    const authPriv = await app.request(
      'https://mirrorinfo.xyz/api/r2-mirror/data/manifest.json',
      { headers: { Authorization: `Bearer ${token}` } },
      env,
    )
    expect(authPriv.status).toBe(200)
    expect(authPriv.headers.get('cache-control')).toBe('private, no-store')
    expect(authPriv.headers.get('x-mirrorbrief-cache')).toBe('BYPASS')
    expect(await authPriv.json()).toEqual({ mode: 'invite_only' })
    expect(matchSpy).not.toHaveBeenCalled()
    expect(putSpy).not.toHaveBeenCalled()
  })

  it('enriches daily_predictions with latest_progress, caches anon arena responses, refreshes edge R2 quotes, and handles sendBeacon/aborted presence pings', async () => {
    const { env, r2, db } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const mockCache = new MockEdgeCache()
    vi.stubGlobal('caches', { default: mockCache })

    // 1. Fresher data/market_quotes_edge.json beats older data/market_quotes.json with zero D1 calls
    const dbPrepSpy = vi.spyOn(db, 'prepare')
    const okPublish = await publishMarketQuotesEdgeToR2(env, {
      schema_version: '5.2',
      updated_at: '2026-12-08T23:05:00+08:00',
      quote_time_hhmm: '23:05',
      session_status: 'trading',
      status: 'ok',
      source_note: 'edge',
      source_note_en: 'edge',
      indices: [],
      quotes: {
        '000001.SH': {
          symbol: 'sh000001',
          ticker: '000001.SH',
          name: '上证指数',
          name_en: 'SSE',
          market: 'A股',
          role: 'index',
          price: 3412.5,
          change: 22.1,
          pct_change: 0.65,
          atr_20d_pct: 1.1,
          quote_time_hhmm: '23:05',
          source: 'Edge',
        },
      },
    })
    expect(okPublish).toBe(true)
    expect(dbPrepSpy).not.toHaveBeenCalled()
    dbPrepSpy.mockRestore()

    await r2.put('data/market_quotes.json', {
      schema_version: '5.2',
      updated_at: '2026-12-08T16:15:00+08:00',
      quote_time_hhmm: '16:15',
      session_status: 'closed',
      status: 'ok',
      indices: [],
      quotes: {
        '000001.SH': {
          symbol: 'sh000001',
          ticker: '000001.SH',
          name: '上证指数',
          name_en: 'SSE',
          market: 'A股',
          role: 'index',
          price: 3350.0,
          change: 0,
          pct_change: 0.1,
          atr_20d_pct: 1.1,
          quote_time_hhmm: '16:15',
          source: 'Static',
        },
        NVDA: {
          symbol: 'usNVDA',
          ticker: 'NVDA',
          name: '英伟达',
          name_en: 'NVIDIA',
          market: '美股',
          role: 'stock',
          price: 145.0,
          change: 1.2,
          pct_change: 0.8,
          atr_20d_pct: 2.5,
          quote_time_hhmm: '16:15',
          source: 'Static',
        },
      },
    })
    await r2.put('data/predictions_public.json', {
      predictions: [{ prediction_id: 'pub_1', title: 'Public seed prediction', status: 'open' }],
    })

    // Verify /api/market/quotes falls back to fresher market_quotes_edge.json when upstream fails
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Upstream timeout')))
    const app = createWorkerApp()
    const qResp = await app.request('https://mirrorinfo.xyz/api/market/quotes', {}, env)
    expect(qResp.status).toBe(200)
    const qJson = (await qResp.json()) as { quotes: Record<string, { price: number }> }
    expect(qJson.quotes['000001.SH'].price).toBe(3412.5)
    expect(r2.store.has(QUOTES_R2_EDGE_KEY)).toBe(true)

    // 2. Seed daily_predictions and verify arena progress enrichment, anon cache, include_public=0, and invalidation
    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const { token: adminToken } = (await adminLogin.json()) as { token: string }

    await app.request(
      'https://mirrorinfo.xyz/api/admin/predictions/run-daily-cron',
      { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )

    // Update edge quote so sse shows measurable progress delta against target_price
    await r2.put('data/market_quotes_edge.json', {
      schema_version: '5.2',
      updated_at: new Date().toISOString(),
      quote_time_hhmm: '23:08',
      session_status: 'trading',
      status: 'ok',
      indices: [],
      quotes: {
        '000001.SH': {
          symbol: 'sh000001',
          ticker: '000001.SH',
          name: '上证指数',
          name_en: 'SSE',
          market: 'A股',
          role: 'index',
          price: 3446.63,
          change: 34.13,
          pct_change: 1.0,
          atr_20d_pct: 1.1,
          quote_time_hhmm: '23:08',
          source: 'Edge',
        },
      },
    })
    await mockCache.delete(new Request('https://mirrorinfo.xyz/__edge_cache/market_quotes_v1'))

    const arenaMiss = await app.request('https://mirrorinfo.xyz/api/predictions/arena', {}, env)
    expect(arenaMiss.status).toBe(200)
    expect(arenaMiss.headers.get('x-mirrorbrief-cache')).toBe('MISS')
    expect(arenaMiss.headers.get('cache-control')).toBe('public, max-age=15')
    const arenaData1 = (await arenaMiss.json()) as {
      daily_predictions: Array<{
        id: string
        win_rule: string
        latest_progress: string
        current_price: number | null
        quote_time_hhmm: string | null
        distance_to_target_pct: number | null
      }>
      public_predictions: Array<Record<string, unknown>>
    }
    expect(arenaData1.public_predictions).toHaveLength(1)
    const sseRow = arenaData1.daily_predictions.find((d) => d.id.endsWith('_sse'))!
    expect(sseRow.latest_progress).toContain('3446.63')
    expect(sseRow.latest_progress).not.toBe(sseRow.win_rule)
    expect(sseRow.current_price).toBe(3446.63)
    expect(sseRow.quote_time_hhmm).toBe('23:08')
    expect(typeof sseRow.distance_to_target_pct).toBe('number')
    expect(mockCache.store.has(ARENA_ANON_FULL_CACHE_KEY)).toBe(true)

    const arenaHit = await app.request('https://mirrorinfo.xyz/api/predictions/arena', {}, env)
    expect(arenaHit.status).toBe(200)
    expect(arenaHit.headers.get('x-mirrorbrief-cache')).toBe('HIT')

    const arenaSlim = await app.request('https://mirrorinfo.xyz/api/predictions/arena?include_public=0', {}, env)
    expect(arenaSlim.status).toBe(200)
    expect(arenaSlim.headers.get('x-mirrorbrief-cache')).toBe('MISS')
    const slimData = (await arenaSlim.json()) as { public_predictions: unknown[]; daily_predictions: unknown[] }
    expect(slimData.public_predictions).toHaveLength(0)
    expect(slimData.daily_predictions.length).toBeGreaterThanOrEqual(1)
    expect(mockCache.store.has(ARENA_ANON_SLIM_CACHE_KEY)).toBe(true)

    // Vote invalidates anon arena cache
    const voteRes = await app.request(
      `https://mirrorinfo.xyz/api/predictions/${sseRow.id}/vote`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ prob_pct: 72, reason_tag: '流动性驱动' }),
      },
      env,
    )
    expect(voteRes.status).toBe(200)
    expect(mockCache.store.has(ARENA_ANON_FULL_CACHE_KEY)).toBe(false)
    expect(mockCache.store.has(ARENA_ANON_SLIM_CACHE_KEY)).toBe(false)

    // Settle updates latest_progress to settled outcome and purges arena cache
    await app.request('https://mirrorinfo.xyz/api/predictions/arena', {}, env)
    expect(mockCache.store.has(ARENA_ANON_FULL_CACHE_KEY)).toBe(true)
    const settleRes = await app.request(
      `https://mirrorinfo.xyz/api/admin/predictions/${sseRow.id}/settle`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ outcome: 'yes', settled_value: 3450 }),
      },
      env,
    )
    expect(settleRes.status).toBe(200)
    expect(mockCache.store.has(ARENA_ANON_FULL_CACHE_KEY)).toBe(false)

    const afterSettle = (await (
      await app.request('https://mirrorinfo.xyz/api/predictions/arena', {}, env)
    ).json()) as { daily_predictions: Array<{ id: string; latest_progress: string }> }
    expect(afterSettle.daily_predictions.find((d) => d.id === sseRow.id)?.latest_progress).toContain('3450')

    // Unit-check buildDailyPredictionProgress for user_proposal without ticker
    const propProgress = buildDailyPredictionProgress(
      {
        id: 'pred_co_1',
        source_type: 'user_proposal',
        category: 'macro',
        title: 'Test proposal',
        question: 'Q',
        win_rule: 'W',
        lose_rule: 'L',
        ticker: '',
        base_price: null,
        target_price: null,
        ai_prob_pct: 50,
        created_at: new Date(Date.now() - 3600_000).toISOString(),
        lock_at: new Date(Date.now() + 3600_000).toISOString(),
        due_at: new Date(Date.now() + 7200_000).toISOString(),
        status: 'open',
        outcome: null,
        settled_value: null,
        settled_at: null,
        proposer_user_id: 1,
        proposer_username: 'admin',
      },
      {},
    )
    expect(propProgress.latest_progress).toBe('开放投票中 · 待到期后依据一手信源核验')
    expect(propProgress.current_price).toBeNull()

    // 3. sendBeacon text/plain presence ping & aborted ping zero-D1-write guard
    const beaconPing = await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'cf-connecting-ip': '198.51.100.77' },
        body: JSON.stringify({ is_visit: true, device_id: 'beacon-dev-0001', platform: 'mobile', tab: 'wire' }),
      },
      env,
    )
    expect(beaconPing.status).toBe(200)
    const sessRow = await db
      .prepare('SELECT session_key, platform, current_tab FROM presence_sessions WHERE session_key = ?1')
      .bind('dev:beacon-dev-0001')
      .first<{ session_key: string; platform: string; current_tab: string }>()
    expect(sessRow).toEqual({ session_key: 'dev:beacon-dev-0001', platform: 'mobile', current_tab: 'wire' })

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const ac = new AbortController()
    ac.abort()
    const abortedReq = new Request('https://mirrorinfo.xyz/api/presence/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.78' },
      body: JSON.stringify({ is_visit: true, device_id: 'aborted-dev-0002' }),
      signal: ac.signal,
    })
    const abortedResp = await app.fetch(abortedReq, env)
    expect(abortedResp.status).toBe(204)
    const abortedSession = await db
      .prepare('SELECT session_key FROM presence_sessions WHERE session_key = ?1')
      .bind('dev:aborted-dev-0002')
      .first()
    expect(abortedSession).toBeNull()
    expect(errSpy).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it('supports v3.1.0 access-config visitor_country/suggested_lang, wire history archive + R2 fallback, traffic country_stats, and gemini-4-helium catalog', async () => {
    const { env, r2, db } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const app = createWorkerApp()

    // 1. Visitor IP country -> suggested_lang mapping
    for (const [country, expectedLang, expectedCountry] of [
      ['CN', 'zh', 'CN'],
      ['HK', 'zh', 'HK'],
      ['TW', 'zh', 'TW'],
      ['US', 'en', 'US'],
      ['JP', 'en', 'JP'],
      ['', null, ''],
    ] as const) {
      const headers: Record<string, string> = country ? { 'cf-ipcountry': country } : {}
      const cfgResp = await app.request('https://mirrorinfo.xyz/api/public/access-config', { headers }, env)
      expect(cfgResp.status).toBe(200)
      const cfgJson = (await cfgResp.json()) as { visitor_country: string; suggested_lang: string | null }
      expect(cfgJson.suggested_lang).toBe(expectedLang)
      expect(cfgJson.visitor_country).toBe(expectedCountry)
    }

    // 2. Wire daily R2 archiving, 90d pruning, and /api/wire/history (D1 + cursor + R2 fallback)
    const nowMs = Date.parse('2026-12-22T12:00:00+08:00')
    await r2.put('data/wire_archive/index.json', {
      schema_version: '1.0',
      updated_at: '2026-12-21T23:00:00+08:00',
      days: [
        { day: '2026-08-01', total: 2, high_count: 1, updated_at: '2026-08-01T23:00:00+08:00' },
        { day: '2026-11-15', total: 1, high_count: 1, updated_at: '2026-11-15T23:00:00+08:00' },
      ],
    })
    await r2.put('data/wire_archive/2026-08-01.json', { day: '2026-08-01', items: [] })
    await r2.put('data/wire_archive/2026-11-15.json', {
      day: '2026-11-15',
      items: [
        {
          id: 'arch_1',
          source_id: 'wscn-global-channel',
          source_name: '华尔街见闻',
          category: 'finance',
          title: 'Archive high flash alert',
          excerpt: 'From R2 archive',
          url: 'https://example.com/arch1',
          published_at: '2026-11-15T10:00:00+08:00',
          fetched_at: '2026-11-15T10:01:00+08:00',
          severity_tier: 'S',
          heavy_reason_tag: '重磅',
          importance: 'high',
          tag: '宏观',
        },
      ],
    })

    for (const row of [
      { id: 'w_today_h1', title: '央行宣布降准0.5个百分点', imp: 'high', tier: 'S', pub: '2026-12-22T11:30:00+08:00' },
      { id: 'w_today_h2', title: '美联储发布紧急流动性声明', imp: 'high', tier: 'S', pub: '2026-12-22T10:15:00+08:00' },
      { id: 'w_today_n1', title: '常规行业小动态', imp: 'normal', tier: 'B', pub: '2026-12-22T09:45:00+08:00' },
      { id: 'w_yday_h1', title: '昨日重磅芯片出口细则落地', imp: 'high', tier: 'S', pub: '2026-12-21T16:00:00+08:00' },
    ]) {
      await db
        .prepare(
          'INSERT INTO live_wire_items (id, dedup_key, source_id, source_name, category, title, excerpt, url, published_at, fetched_at, severity_tier, heavy_reason_tag, importance, metric_label) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)',
        )
        .bind(
          row.id,
          row.id,
          'wscn-global-channel',
          '华尔街见闻 7×24',
          'finance',
          row.title,
          row.title,
          `https://example.com/${row.id}`,
          row.pub,
          row.pub,
          row.tier,
          row.imp === 'high' ? '重磅' : null,
          row.imp,
          '宏观',
        )
        .run()
    }

    const archRes = await archiveDailyWireSnapshotsToR2(env, nowMs)
    expect(archRes.archived_days).toEqual(['2026-12-21', '2026-12-22'])
    expect(r2.store.has('data/wire_archive/2026-12-22.json')).toBe(true)
    expect(r2.store.has('data/wire_archive/2026-12-21.json')).toBe(true)
    expect(r2.store.has('data/wire_archive/2026-08-01.json')).toBe(false)

    // D1 high-importance pagination with cursor (pin clock to nowMs so days=3 never drifts)
    vi.useFakeTimers()
    vi.setSystemTime(nowMs)
    try {
      const hPage1 = await app.request('https://mirrorinfo.xyz/api/wire/history?importance=high&days=3&limit=1', {}, env)
      expect(hPage1.status).toBe(200)
      const p1Json = (await hPage1.json()) as {
        source: string
        has_more: boolean
        next_before: string | null
        available_days: string[]
        items: Array<{ id: string; importance: string }>
      }
      expect(p1Json.source).toBe('d1')
      expect(p1Json.items).toHaveLength(1)
      expect(p1Json.items[0].importance).toBe('high')
      expect(p1Json.has_more).toBe(true)
      expect(p1Json.next_before).toBe('2026-12-22T11:30:00+08:00')
      expect(p1Json.available_days).toContain('2026-12-22')
      expect(p1Json.available_days).toContain('2026-11-15')

      const hPage2 = await app.request(
        `https://mirrorinfo.xyz/api/wire/history?importance=high&days=3&limit=1&before=${encodeURIComponent(p1Json.next_before!)}`,
        {},
        env,
      )
      const p2Json = (await hPage2.json()) as { items: Array<{ id: string }> }
      expect(p2Json.items[0].id).toBe('w_today_h2')

      // R2 archive fallback for day absent from D1
      const r2Hist = await app.request('https://mirrorinfo.xyz/api/wire/history?day=2026-11-15&importance=high', {}, env)
      expect(r2Hist.status).toBe(200)
      const r2Json = (await r2Hist.json()) as { source: string; items: Array<{ id: string }> }
      expect(r2Json.source).toBe('r2_archive')
      expect(r2Json.items.map((x) => x.id)).toEqual(['arch_1'])
    } finally {
      vi.useRealTimers()
    }

    // 3. Admin traffic country_stats aggregation + ?country= filter
    await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.10', 'cf-ipcountry': 'US' },
        body: JSON.stringify({ is_visit: true, device_id: 'country-us-dev-1', platform: 'desktop', tab: 'today' }),
      },
      env,
    )
    await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.20', 'cf-ipcountry': 'CN' },
        body: JSON.stringify({ is_visit: true, device_id: 'country-cn-dev-2', platform: 'mobile', tab: 'wire' }),
      },
      env,
    )
    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const { token: adminToken } = (await adminLogin.json()) as { token: string }
    const trafficAll = await app.request('https://mirrorinfo.xyz/api/admin/traffic', { headers: { Authorization: `Bearer ${adminToken}` } }, env)
    expect(trafficAll.status).toBe(200)
    const tAllJson = (await trafficAll.json()) as {
      country_stats: Array<{ country: string; unique_ips: number; total_visits: number }>
      ip_rows: Array<{ country: string }>
    }
    expect(tAllJson.country_stats.map((c) => c.country).sort()).toEqual(['CN', 'US'])

    const trafficUs = await app.request(
      'https://mirrorinfo.xyz/api/admin/traffic?country=US',
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    const tUsJson = (await trafficUs.json()) as { ip_rows: Array<{ country: string }> }
    expect(tUsJson.ip_rows.length).toBeGreaterThanOrEqual(1)
    expect(tUsJson.ip_rows.every((r) => r.country === 'US')).toBe(true)

    // 4. AI Telemetry MODEL_CATALOG includes gemini-4-helium & retires gemini-2.5-flash-lite
    const helium = MODEL_CATALOG.find((m) => m.model === 'gemini-4-helium')
    expect(helium).toBeDefined()
    expect(helium?.tier).toBe('tier1')
    expect(helium?.rpd_per_key).toBe(20)
    expect(canonicalizeModelSlug('gemini-4-helium-preview')).toBe('gemini-4-helium')

    const retiredLite = MODEL_CATALOG.find((m) => m.model === 'gemini-2.5-flash-lite')
    expect(retiredLite).toBeDefined()
    expect(retiredLite?.rpd_per_key).toBe(0)
  })

  it('v3.2.0: enriches wire items with cached English titles and attaches deterministic EN fields to arena daily_predictions', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public', GEMINI_API_KEY: 'test-key-v320' })
    const app = createWorkerApp()

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(['OpenAI unveils GPT-Live-1.2 real-time model']) }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    try {
      const firstItems = [{ id: 'w_en_1', title: 'OpenAI放出实时对话模型「GPT-Live-1.2」', importance: 'high' }]
      await enrichWireItemsWithEnglish(env, firstItems, { allowLlm: true })
      expect(firstItems[0]).toHaveProperty('title_en', 'OpenAI unveils GPT-Live-1.2 real-time model')
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const cacheObj = await r2.get(WIRE_EN_CACHE_KEY)
      expect(cacheObj).not.toBeNull()

      // Second pass must hit R2 cache without calling Gemini again
      const secondItems = [{ id: 'w_en_1', title: 'OpenAI放出实时对话模型「GPT-Live-1.2」', importance: 'high' }]
      await enrichWireItemsWithEnglish(env, secondItems, { allowLlm: false })
      expect(secondItems[0]).toHaveProperty('title_en', 'OpenAI unveils GPT-Live-1.2 real-time model')
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally {
      fetchSpy.mockRestore()
    }

    // Daily predictions arena returns deterministic EN fields
    await r2.put(
      'data/market_quotes.json',
      JSON.stringify({
        generated_at: new Date().toISOString(),
        quotes: {
          '000001.SH': { ticker: '000001.SH', name: '上证指数', price: 3350.0, pct_change: 0.6 },
        },
      }),
    )
    const adminLogin = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const superSess = (await adminLogin.json()) as { token: string }
    await app.request(
      'https://mirrorinfo.xyz/api/admin/predictions/run-daily-cron',
      { method: 'POST', headers: { Authorization: `Bearer ${superSess.token}` } },
      env,
    )
    const arenaRes = await app.request('https://mirrorinfo.xyz/api/predictions/arena', {}, env)
    expect(arenaRes.status).toBe(200)
    const arenaJson = (await arenaRes.json()) as {
      daily_predictions: Array<{
        title_en?: string
        question_en?: string
        win_rule_en?: string
        lose_rule_en?: string
        latest_progress_en?: string
      }>
    }
    expect(arenaJson.daily_predictions.length).toBeGreaterThan(0)
    const firstPred = arenaJson.daily_predictions[0]
    expect(firstPred.title_en).toBeTruthy()
    expect(firstPred.question_en).toBeTruthy()
    expect(firstPred.win_rule_en).toBeTruthy()
    expect(firstPred.lose_rule_en).toBeTruthy()
    expect(firstPred.latest_progress_en).toBeTruthy()
  })

  it('v3.3.0: persists account-locked preferred_lang without clobbering email_digest_enabled and self-heals untranslated wire edge snapshots', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public', GEMINI_API_KEY: 'test-key-v330' })
    const app = createWorkerApp()

    const loginRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const { token } = (await loginRes.json()) as { token: string }

    // Turn off email digest first
    const digestRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/preferences',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ email_digest_enabled: false }),
      },
      env,
    )
    expect(digestRes.status).toBe(200)
    expect(((await digestRes.json()) as { user: { email_digest_enabled: boolean } }).user.email_digest_enabled).toBe(false)

    // Update preferred_lang only -> must NOT clobber email_digest_enabled
    const langRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/preferences',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ preferred_lang: 'zh' }),
      },
      env,
    )
    expect(langRes.status).toBe(200)
    const langBody = (await langRes.json()) as { user: { preferred_lang: string; email_digest_enabled: boolean } }
    expect(langBody.user.preferred_lang).toBe('zh')
    expect(langBody.user.email_digest_enabled).toBe(false)

    // Invalid preferred_lang rejected with 400
    const badRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/preferences',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ preferred_lang: 'fr' }),
      },
      env,
    )
    expect(badRes.status).toBe(400)

    // /api/auth/me returns preferred_lang
    const meRes = await app.request('https://mirrorinfo.xyz/api/auth/me', { headers: { Authorization: `Bearer ${token}` } }, env)
    expect(((await meRes.json()) as { user: { preferred_lang: string } }).user.preferred_lang).toBe('zh')

    // Self-heal untranslated R2 wire edge snapshot during runWireCron even with 0 new items
    const nowIso = new Date().toISOString()
    await env.DB.prepare(
      `INSERT INTO live_wire_items (id, dedup_key, source_id, source_name, category, title, excerpt, url, published_at, fetched_at, importance, severity_tier)
       VALUES ('w_heal_1', 'dk_heal_1', 'cls-telegraph', '财联社', 'finance', '央行宣布开展公开市场逆回购操作', '', 'https://cls.cn/heal1', ?1, ?1, 'high', 'S')`,
    )
      .bind(nowIso)
      .run()
    await r2.put(
      WIRE_R2_EDGE_KEY,
      JSON.stringify({
        status: 'ok',
        items: [{ id: 'w_heal_1', title: '央行宣布开展公开市场逆回购操作', importance: 'high' }],
      }),
    )

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const urlStr = String(input)
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(['PBOC launches open market reverse repo']) }] } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ data: { items: [] } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    try {
      await runWireCron(env)
      const healedObj = await r2.get(WIRE_R2_EDGE_KEY)
      const healed = (await healedObj?.json()) as { items: Array<{ title_en?: string }> }
      expect(healed.items[0]?.title_en).toBe('PBOC launches open market reverse repo')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('v3.4.0: computes IPv4/IPv6 prefixes, classifies IP identities, accumulates all-time profiles without heartbeat writes, and supports claim/tag/grouping', async () => {
    // 1. Prefix normalization
    expect(computeIpPrefix('38.182.108.60')).toBe('38.182.108.0/24')
    expect(computeIpPrefix('::ffff:1.2.3.4')).toBe('1.2.3.0/24')
    expect(computeIpPrefix('2605:e000:4fc0:45::1a2b')).toBe('2605:e000:4fc0:45::/64')
    expect(computeIpPrefix('2605:E000:4FC0:0045:abcd::9')).toBe('2605:e000:4fc0:45::/64')
    expect(computeIpPrefix('unknown')).toBe('')

    // 2. Datacenter / VPN vs residential ISP detection
    expect(isProxyOrDatacenterNetwork(25820, 'IT7 Networks Inc').matched).toBe(true)
    expect(isProxyOrDatacenterNetwork(14061, 'DigitalOcean LLC').matched).toBe(true)
    expect(isProxyOrDatacenterNetwork(4134, 'Chinanet').matched).toBe(false)

    // 3. Identity classification priority: manual > self (with via_proxy flag) > bot > proxy_node > real_visitor
    const selfMap = new Map([
      ['my-pc-1234', { device_id: 'my-pc-1234', label: '家里台式机', claimed_at: '2026-12-23T12:00:00+08:00', last_ip: '38.182.108.60' }],
    ])
    const adminSet = new Set(['admin'])
    const selfViaProxy = classifyIpIdentity(
      { ip: '38.182.108.60', asn: 25820, asOrg: 'IT7 Networks', usernames: ['admin'], deviceIds: ['my-pc-1234'], hasAdminLogin: true },
      { selfDeviceMap: selfMap, adminUsernames: adminSet },
    )
    expect(selfViaProxy.category).toBe('self')
    expect(selfViaProxy.is_via_proxy).toBe(true)
    expect(selfViaProxy.auto_reason).toContain('家里台式机')
    expect(selfViaProxy.auto_reason).toContain('经代理节点')

    const proxyOnly = classifyIpIdentity(
      { ip: '104.20.1.1', asn: 14061, asOrg: 'DigitalOcean', usernames: ['guest1'], deviceIds: ['d_x'], hasAdminLogin: false },
      { selfDeviceMap: selfMap, adminUsernames: adminSet },
    )
    expect(proxyOnly.category).toBe('proxy_node')

    const manualOverride = classifyIpIdentity(
      { ip: '104.20.1.1', asn: 14061, asOrg: 'DigitalOcean', usernames: [], deviceIds: [], hasAdminLogin: false, manualCategory: 'real_visitor' },
      { selfDeviceMap: selfMap, adminUsernames: adminSet },
    )
    expect(manualOverride.category).toBe('real_visitor')
    expect(manualOverride.auto_category).toBe('proxy_node')
    expect(manualOverride.is_manual).toBe(true)

    // 4. End-to-end DB + Worker routes: backfill, keepalive zero-write, rotating IPv6 grouping, claim-device, ip-tag
    const { env } = createTestEnv()
    const app = createWorkerApp()

    const loginRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    expect(loginRes.status).toBe(200)
    const adminToken = ((await loginRes.json()) as { token: string }).token

    // Seed two days of visits + rotating IPv6 subnet + keepalive heartbeat
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:dott-phone-001',
      ip: '2605:e000:4fc0:45::11',
      country: 'US',
      city: 'Los Angeles',
      asn: 7922,
      asOrg: 'Comcast Cable',
      user: null,
      platform: 'mobile',
      tab: 'today',
      isVisit: true,
      nowMs: Date.parse('2026-12-22T02:00:00Z'),
    })
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:dott-phone-001',
      ip: '2605:e000:4fc0:45::22',
      country: 'US',
      city: 'Los Angeles',
      asn: 7922,
      asOrg: 'Comcast Cable',
      user: null,
      platform: 'mobile',
      tab: 'today',
      isVisit: true,
      nowMs: Date.parse('2026-12-23T02:00:00Z'),
    })
    // Plain 90s keepalive heartbeat must NOT increment total_visits or total_heartbeats on ip_profiles
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:dott-phone-001',
      ip: '2605:e000:4fc0:45::22',
      country: 'US',
      asn: 7922,
      asOrg: 'Comcast Cable',
      user: null,
      platform: 'mobile',
      tab: 'wire',
      isVisit: false,
      nowMs: Date.parse('2026-12-23T02:01:30Z'),
    })
    const prof22 = await env.DB.prepare('SELECT total_visits, total_heartbeats FROM ip_profiles WHERE ip = ?1')
      .bind('2605:e000:4fc0:45::22')
      .first<{ total_visits: number; total_heartbeats: number }>()
    expect(prof22?.total_visits).toBe(1)
    expect(prof22?.total_heartbeats).toBe(1)

    // Claim admin device via API
    const claimRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/traffic/claim-device',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
          'X-Device-ID': 'admin-pc-9999',
        },
        body: JSON.stringify({ label: '主力办公电脑', platform: 'desktop' }),
      },
      env,
    )
    expect(claimRes.status).toBe(200)
    const claimBody = (await claimRes.json()) as { self_devices: Array<{ device_id: string; label: string }> }
    expect(claimBody.self_devices[0]?.label).toBe('主力办公电脑')

    // Tag one IP manually
    const tagRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/traffic/ip-tag',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ ip: '203.0.113.55', category: 'proxy_node', note: '香港节点A' }),
      },
      env,
    )
    expect(tagRes.status).toBe(200)

    // Default GET /api/admin/traffic uses Option A (range='all') and collapses IPv6 /64
    const trRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/traffic',
      { headers: { Authorization: `Bearer ${adminToken}`, 'X-Device-ID': 'admin-pc-9999' } },
      env,
    )
    expect(trRes.status).toBe(200)
    const tr = (await trRes.json()) as {
      range: string
      viewer: { is_claimed: boolean }
      all_time_summary: {
        unique_ips: number
        unique_entities: number
        by_category: { real_visitor: { unique_ips: number; unique_entities: number; visits: number }; proxy_node: { unique_ips: number } }
      }
      ip_rows: Array<{ ip: string; category: string; manual_note: string }>
      grouped_entities: Array<{ entity_type: string; ip_count: number; total_visits: number }>
    }
    expect(tr.range).toBe('all')
    expect(tr.viewer.is_claimed).toBe(true)
    expect(tr.all_time_summary.by_category.real_visitor.unique_ips).toBe(2)
    expect(tr.all_time_summary.by_category.real_visitor.unique_entities).toBe(1)
    expect(tr.all_time_summary.by_category.real_visitor.visits).toBe(2)
    expect(tr.all_time_summary.by_category.proxy_node.unique_ips).toBe(1)
    const taggedRow = tr.ip_rows.find((r) => r.ip === '203.0.113.55')
    expect(taggedRow?.category).toBe('proxy_node')
    expect(taggedRow?.manual_note).toBe('香港节点A')
    expect(tr.grouped_entities.some((g) => g.entity_type === 'ipv6_subnet' && g.ip_count === 2 && g.total_visits === 2)).toBe(true)

    // Unclaim device cleans up
    const unclaimRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/traffic/claim-device?device_id=admin-pc-9999',
      { method: 'DELETE', headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    expect(unclaimRes.status).toBe(200)
    expect(((await unclaimRes.json()) as { self_devices: unknown[] }).self_devices).toHaveLength(0)
  })

  it('v3.5.0: serves sitemap.xml, RSS feed fallback, /s/tech-daily OG HTML, /t short redirect, UTM attribution (0 heartbeat writes), and email subscribe/unsubscribe', async () => {
    const { env, r2 } = createTestEnv()
    const app = createWorkerApp()

    await r2.put(
      'data/tech_daily.json',
      JSON.stringify({
        items: [
          {
            id: 'td_1',
            headline_zh: 'DeepSeek 发布开源推理引擎新版本',
            detail_zh: '推理延迟下降 40%。',
            occurred_at: '2026-12-27T14:00:00+08:00',
          },
        ],
      }),
    )

    // 1. sitemap.xml
    const smRes = await app.request('https://www.mirrorinfo.xyz/sitemap.xml', {}, env)
    expect(smRes.status).toBe(200)
    expect(smRes.headers.get('content-type')).toContain('xml')
    const smText = await smRes.text()
    expect(smText).toContain('https://www.mirrorinfo.xyz/s/tech-daily')

    // 2. RSS /feed.xml & /data/feed.xml fallback synthesis from tech_daily
    const rssRes = await app.request('https://www.mirrorinfo.xyz/feed.xml', {}, env)
    expect(rssRes.status).toBe(200)
    expect(rssRes.headers.get('content-type')).toContain('rss+xml')
    expect(await rssRes.text()).toContain('DeepSeek 发布开源推理引擎新版本')

    const rss2Res = await app.request('https://www.mirrorinfo.xyz/data/feed.xml', {}, env)
    expect(rss2Res.status).toBe(200)

    // 3. /s/tech-daily crawler OG HTML vs human redirect
    const botRes = await app.request(
      'https://www.mirrorinfo.xyz/s/tech-daily',
      { headers: { 'User-Agent': 'Googlebot/2.1' } },
      env,
    )
    expect(botRes.status).toBe(200)
    const botHtml = await botRes.text()
    expect(botHtml).toContain('og-cover.png')
    expect(botHtml).toContain('DeepSeek 发布开源推理引擎新版本')

    const humanRes = await app.request(
      'https://www.mirrorinfo.xyz/s/tech-daily?utm_source=xhs',
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
      env,
    )
    expect(humanRes.status).toBe(302)
    expect(humanRes.headers.get('location')).toBe('https://mirrorinfo.xyz/?tab=tech_daily&utm_source=xhs')

    // 4. Short-link attribution redirector /t & /t/:slug
    const shortRes = await app.request('https://www.mirrorinfo.xyz/t?s=xhs&a=dot&c=tech_1227&tab=tech_daily', {}, env)
    expect(shortRes.status).toBe(302)
    expect(shortRes.headers.get('location')).toBe(
      'https://www.mirrorinfo.xyz/?tab=tech_daily&utm_source=xhs&utm_medium=dot&utm_campaign=tech_1227',
    )
    const museSlug = await app.request('https://www.mirrorinfo.xyz/t/muse?s=douyin', {}, env)
    expect(museSlug.status).toBe(302)
    expect(museSlug.headers.get('location')).toBe(
      'https://www.mirrorinfo.xyz/?tab=tech_daily&utm_source=douyin&utm_medium=muse',
    )

    // 5. UTM channel attribution recorded on is_visit=true ONLY (0 writes on heartbeat)
    await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10', 'X-Device-ID': 'visitor-dev-100' },
        body: JSON.stringify({
          is_visit: true,
          platform: 'mobile',
          tab: 'tech_daily',
          utm_source: 'xhs',
          utm_medium: 'dot',
          utm_campaign: 'tech_1227',
          referrer: 'https://www.xiaohongshu.com/explore/123',
        }),
      },
      env,
    )
    await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10', 'X-Device-ID': 'visitor-dev-100' },
        body: JSON.stringify({
          is_visit: false,
          platform: 'mobile',
          tab: 'wire',
          utm_source: 'xhs',
          utm_medium: 'dot',
        }),
      },
      env,
    )

    const loginRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const adminToken = ((await loginRes.json()) as { token: string }).token
    const trafficRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/traffic?range=all',
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    const trBody = (await trafficRes.json()) as {
      channel_stats: {
        total_attributed_visits: number
        by_source: Array<{ utm_source: string; utm_medium: string; visits: number; referrer_host: string }>
        by_agent: Array<{ agent: string; visits: number }>
      }
    }
    expect(trBody.channel_stats.total_attributed_visits).toBe(1)
    expect(trBody.channel_stats.by_source[0]?.utm_source).toBe('xhs')
    expect(trBody.channel_stats.by_source[0]?.utm_medium).toBe('dot')
    expect(trBody.channel_stats.by_source[0]?.referrer_host).toBe('xiaohongshu.com')
    expect(trBody.channel_stats.by_agent[0]?.agent).toBe('dot')

    // 6. Guest email subscribe + admin list + unsubscribe
    const subRes = await app.request(
      'https://mirrorinfo.xyz/api/public/subscribe',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.11' },
        body: JSON.stringify({
          email: 'reader@example.com',
          lang: 'zh',
          topics: ['tech_daily', 'weekly'],
          utm_source: 'douyin',
          utm_medium: 'muse',
        }),
      },
      env,
    )
    expect(subRes.status).toBe(200)
    const badEmail = await app.request(
      'https://mirrorinfo.xyz/api/public/subscribe',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'not-an-email' }) },
      env,
    )
    expect(badEmail.status).toBe(400)

    const adminSubsRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/subscribers',
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    expect(adminSubsRes.status).toBe(200)
    const adminSubs = (await adminSubsRes.json()) as {
      total_active: number
      items: Array<{ email: string; utm_source: string; utm_medium: string }>
    }
    expect(adminSubs.total_active).toBe(1)
    expect(adminSubs.items[0]?.email).toBe('reader@example.com')
    expect(adminSubs.items[0]?.utm_medium).toBe('muse')

    const tokRow = await env.DB.prepare('SELECT unsubscribe_token FROM email_subscribers WHERE email = ?1')
      .bind('reader@example.com')
      .first<{ unsubscribe_token: string }>()
    const unsubRes = await app.request(
      `https://mirrorinfo.xyz/api/public/unsubscribe?token=${tokRow?.unsubscribe_token}`,
      {},
      env,
    )
    expect(unsubRes.status).toBe(200)
    const afterRow = await env.DB.prepare('SELECT status FROM email_subscribers WHERE email = ?1')
      .bind('reader@example.com')
      .first<{ status: string }>()
    expect(afterRow?.status).toBe('unsubscribed')
  })

  it('v3.6.0 Stage 2: serves creator daily-pack with questions-only hooks, protects creator metrics with rotatable zero-PII token', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'private_gate' })
    const app = createWorkerApp()

    const futureIso = new Date(Date.now() + 2 * 86_400_000).toISOString()
    const pastIso = new Date(Date.now() - 2 * 86_400_000).toISOString()

    await r2.put(
      'data/tech_daily.json',
      JSON.stringify({
        generated_at: '2026-12-27T12:00:00+08:00',
        items: [
          {
            id: 'td_1',
            event_id: 'ev_tech_1',
            occurred_at: '2026-12-27T10:30:00+08:00',
            entity: 'Anthropic',
            region: 'global',
            domain: 'ai_model',
            importance: 'milestone',
            headline_zh: 'Anthropic 发布「Claude 5.6」同价提速',
            headline_en: 'Anthropic ships Claude 5.6 at same price',
            detail_zh: '推理效率提升并降低单任务调用成本',
            detail_en: 'Faster reasoning with lower cost per task',
            source_count: 3,
            sources: [{ name: 'Official Blog', url: 'https://anthropic.com/news' }],
          },
        ],
      }),
    )
    await r2.put(
      'analysis_tech.json',
      JSON.stringify({
        events: [
          {
            event_id: 'ev_tech_1',
            category: 'tech',
            severity_tier: 'S',
            importance: 'high',
            title_zh: 'Claude 5.6 同价升级',
            title_en: 'Claude 5.6 same-price upgrade',
            summary_zh: '单次复杂任务消耗 token 下降',
            summary_en: 'Lower tokens per complex task',
            source_count: 4,
            radar_score: 92,
            deep_qa: [
              {
                question: '为什么同价升级反而降低了单任务总成本',
                question_en: 'Why does a same-price upgrade cut total cost per task',
              },
            ],
          },
        ],
      }),
    )
    await r2.put(
      'data/finance_impact.json',
      JSON.stringify({
        generated_at: '2026-12-27T12:00:00+08:00',
        event_impacts: [
          {
            id: 'imp_empty',
            event_id: 'ev_empty',
            validation_status: 'insufficient_evidence',
            event_title: '占位无数据事件',
            bars: [],
            transmission_layers: [],
          },
          {
            id: 'imp_real',
            event_id: 'ev_tech_1',
            validation_status: 'verified',
            event_title: 'Claude 5.6 同价升级',
            category: 'tech',
            tag: 'AI 算力',
            polarity: 'bullish',
            intensity: 4,
            one_liner: '推理吞吐提升利好云厂商毛利',
            bars: [{ market: 'US', sector: 'Cloud AI', pct_low: 1.5, pct_high: 3.5, direction: 'positive' }],
            transmission_layers: [
              { tier: 1, tier_label: '核心受益', stocks: [{ name: 'Amazon', code: 'AMZN', market: 'US', direction: 'positive' }] },
            ],
          },
        ],
        event_impact_map: {
          ev_tech_1: {
            event_id: 'ev_tech_1',
            validation_status: 'verified',
            tag: 'AI 算力',
            polarity: 'bullish',
            one_liner: '推理吞吐提升利好云厂商毛利',
            bars: [{ market: 'US', sector: 'Cloud AI', pct_low: 1.5, pct_high: 3.5, direction: 'positive' }],
          },
        },
      }),
    )
    await r2.put(
      'data/calendar.json',
      JSON.stringify({
        generated_at: '2026-12-27T12:00:00+08:00',
        events: [
          { calendar_id: 'cal_past', title: '已过去事件', scheduled_at: pastIso, is_past: true },
          { calendar_id: 'cal_future', title: '即将公布 CPI', title_en: 'Upcoming CPI print', scheduled_at: futureIso, is_past: false, region: 'US' },
        ],
      }),
    )

    // 1. daily-pack works even under private_gate (allowlisted) & enforces questions-only hooks
    const packRes = await app.request('https://www.mirrorinfo.xyz/api/creator/daily-pack?focus=tech&lang=both', {}, env)
    expect(packRes.status).toBe(200)
    const pack = (await packRes.json()) as {
      schema_version: string
      hot_tech_breakthroughs: Array<{ deep_link_muse: string; deep_link_dot: string; share_url: string }>
      top_stories: Array<{
        event_id: string
        has_market_impact: boolean
        curiosity_hooks: { zh: string[]; en: string[] }
      }>
      market_impacts: Array<{ event_id: string }>
      upcoming_catalysts: Array<{ calendar_id: string }>
      ready_short_links: { muse: Record<string, string>; dot: Record<string, string> }
    }
    expect(pack.schema_version).toBe('1.0')
    expect(pack.hot_tech_breakthroughs).toHaveLength(1)
    expect(pack.hot_tech_breakthroughs[0].deep_link_muse).toContain('/t/muse?')
    expect(pack.hot_tech_breakthroughs[0].deep_link_dot).toContain('/t/dot?')
    expect(pack.top_stories).toHaveLength(1)
    expect(pack.top_stories[0].has_market_impact).toBe(true)
    expect(pack.top_stories[0].curiosity_hooks.zh[0]).toMatch(/[？?]$/)
    expect(pack.top_stories[0].curiosity_hooks.en[0]).toMatch(/[？?]$/)
    expect(pack.market_impacts.map((m) => m.event_id)).toEqual(['ev_tech_1'])
    expect(pack.upcoming_catalysts.map((c) => c.calendar_id)).toEqual(['cal_future'])
    expect(Object.values(pack.ready_short_links.muse).every((u) => u.includes('/t/muse?'))).toBe(true)
    expect(Object.values(pack.ready_short_links.dot).every((u) => u.includes('/t/dot?'))).toBe(true)

    // 2. /api/creator/metrics returns 401 without token/admin
    const unauthMetrics = await app.request('https://www.mirrorinfo.xyz/api/creator/metrics', {}, env)
    expect(unauthMetrics.status).toBe(401)

    // Seed a visitor IP and a subscriber to confirm zero PII leakage
    await app.request(
      'https://mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.77', 'X-Device-ID': 'ext-dev-77' },
        body: JSON.stringify({ is_visit: true, platform: 'mobile', tab: 'tech_daily', utm_source: 'medium', utm_medium: 'dot' }),
      },
      env,
    )
    await app.request(
      'https://mirrorinfo.xyz/api/public/subscribe',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.78' },
        body: JSON.stringify({ email: 'secret-reader@example.com', lang: 'en', topics: ['tech_daily'], utm_medium: 'dot' }),
      },
      env,
    )

    // 3. Admin creator-config returns token & valid metrics URL
    const loginRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const adminToken = ((await loginRes.json()) as { token: string }).token
    const cfgRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/creator-config',
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    expect(cfgRes.status).toBe(200)
    const cfg = (await cfgRes.json()) as { metrics_token: string; zero_pii: boolean }
    expect(cfg.metrics_token).toMatch(/^mb_cr_[a-f0-9]{32}$/)
    expect(cfg.zero_pii).toBe(true)

    // 4. Token-authenticated /api/creator/metrics returns 200 with zero raw IP/email/username
    const metricsRes = await app.request(
      `https://www.mirrorinfo.xyz/api/creator/metrics?token=${cfg.metrics_token}&range=all`,
      {},
      env,
    )
    expect(metricsRes.status).toBe(200)
    const rawMetricsText = await metricsRes.text()
    expect(rawMetricsText).not.toContain('203.0.113.77')
    expect(rawMetricsText).not.toContain('secret-reader@example.com')
    expect(rawMetricsText).not.toContain('ext-dev-77')
    const metricsJson = JSON.parse(rawMetricsText) as {
      zero_pii: boolean
      subscribers: { total_active: number }
      channel_stats: { total_attributed_visits: number }
    }
    expect(metricsJson.zero_pii).toBe(true)
    expect(metricsJson.subscribers.total_active).toBe(1)
    expect(metricsJson.channel_stats.total_attributed_visits).toBe(1)

    // 5. Public settings must NOT expose creator_metrics_token
    const pubSettingsText = await (await app.request('https://mirrorinfo.xyz/api/public/settings', {}, env)).text()
    expect(pubSettingsText).not.toContain(cfg.metrics_token)

    // 6. Rotating token immediately invalidates old token and validates new token
    const rotRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/creator-config/rotate-token',
      { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    expect(rotRes.status).toBe(200)
    const rotCfg = (await rotRes.json()) as { ok: boolean; metrics_token: string }
    expect(rotCfg.metrics_token).not.toBe(cfg.metrics_token)

    const oldTokRes = await app.request(
      `https://www.mirrorinfo.xyz/api/creator/metrics?token=${cfg.metrics_token}`,
      {},
      env,
    )
    expect(oldTokRes.status).toBe(401)
    const newTokRes = await app.request(
      'https://www.mirrorinfo.xyz/api/creator/metrics?range=today',
      { headers: { 'X-Creator-Token': rotCfg.metrics_token } },
      env,
    )
    expect(newTokRes.status).toBe(200)
  })

  it('v3.6.1: short-circuits bot/crawler presence pings with zero D1 writes and sets edge-cache headers on sitemap/feed', async () => {
    const { env, r2 } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const app = createWorkerApp()

    // Seed one real visitor session first
    const realRes = await app.request(
      'https://www.mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '198.51.100.42',
          'X-Device-ID': 'real-user-dev-42',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        },
        body: JSON.stringify({ is_visit: true, platform: 'desktop', tab: 'today' }),
      },
      env,
    )
    expect(realRes.status).toBe(200)

    // Bot ping must return skipped_bot: true and write 0 rows to presence_sessions / daily_ip_visits / ip_profiles
    const botPing = await app.request(
      'https://www.mirrorinfo.xyz/api/presence/ping',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '66.249.66.1',
          'X-Device-ID': 'googlebot-dev-1',
          'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        },
        body: JSON.stringify({ is_visit: true, platform: 'desktop', tab: 'tech_daily' }),
      },
      env,
    )
    expect(botPing.status).toBe(200)
    const botPingJson = (await botPing.json()) as { ok: boolean; skipped_bot?: boolean }
    expect(botPingJson.ok).toBe(true)
    expect(botPingJson.skipped_bot).toBe(true)

    const [sessCnt, dailyCnt, profCnt] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS cnt FROM presence_sessions').first<{ cnt: number }>(),
      env.DB.prepare('SELECT COUNT(*) AS cnt FROM daily_ip_visits').first<{ cnt: number }>(),
      env.DB.prepare('SELECT COUNT(*) AS cnt FROM ip_profiles').first<{ cnt: number }>(),
    ])
    expect(sessCnt?.cnt).toBe(1)
    expect(dailyCnt?.cnt).toBe(1)
    expect(profCnt?.cnt).toBe(1)

    // Bot leave must return skipped_bot: true without deleting real user session
    const botLeave = await app.request(
      'https://www.mirrorinfo.xyz/api/presence/leave',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-ID': 'real-user-dev-42',
          'User-Agent': 'GPTBot/1.0 (+https://openai.com/gptbot)',
        },
        body: JSON.stringify({ device_id: 'real-user-dev-42' }),
      },
      env,
    )
    expect(botLeave.status).toBe(200)
    expect(((await botLeave.json()) as { skipped_bot?: boolean }).skipped_bot).toBe(true)
    const sessAfter = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM presence_sessions').first<{ cnt: number }>()
    expect(sessAfter?.cnt).toBe(1)

    // /sitemap.xml and /feed.xml return valid XML with X-MirrorBrief-Cache header
    await r2.put(
      'data/tech_daily.json',
      JSON.stringify({
        items: [{ id: 'td_c1', headline_zh: '测试科技突破条目', detail_zh: '详情', occurred_at: '2026-12-28T08:00:00+08:00' }],
      }),
    )
    const smRes = await app.request('https://www.mirrorinfo.xyz/sitemap.xml', {}, env)
    expect(smRes.status).toBe(200)
    expect(smRes.headers.get('X-MirrorBrief-Cache')).toMatch(/^(HIT|MISS)$/)
    expect(await smRes.text()).toContain('<urlset')

    const rssRes = await app.request('https://www.mirrorinfo.xyz/feed.xml', {}, env)
    expect(rssRes.status).toBe(200)
    expect(rssRes.headers.get('X-MirrorBrief-Cache')).toMatch(/^(HIT|MISS)$/)
    expect(await rssRes.text()).toContain('<rss')
  })

  it('v3.6.2: inherits admin IPv6 /64 prefix as self, detects hosting/security ASNs and legacy cloud prefixes, and scopes day/country/entity stats', async () => {
    const { env } = createTestEnv({ SITE_ACCESS_MODE: 'public' })
    const app = createWorkerApp()

    const loginRes = await app.request(
      'https://mirrorinfo.xyz/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
      },
      env,
    )
    const adminToken = ((await loginRes.json()) as { token: string }).token
    const adminRow = await env.DB.prepare("SELECT * FROM users WHERE username = 'admin'").first<Record<string, unknown>>()

    // 1. Admin home residential IPv6 /64 prefix (logged in once on ::aa, guest on ::bb)
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:admin-home-v6',
      ip: '2605:e000:4fc0:45::aa',
      country: 'US',
      asn: 20001,
      asOrg: 'Charter Communications LLC',
      user: adminRow as never,
      platform: 'desktop',
      tab: 'today',
      isVisit: true,
      nowMs: Date.parse('2026-12-22T02:00:00Z'),
    })
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:admin-home-v6-rotated',
      ip: '2605:e000:4fc0:45::bb',
      country: 'US',
      asn: 20001,
      asOrg: 'Charter Communications LLC',
      user: null,
      platform: 'mobile',
      tab: 'today',
      isVisit: true,
      nowMs: Date.parse('2026-12-28T02:00:00Z'),
    })

    // 2. Hosting/security ASNs & legacy asn=0 cloud prefixes
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:host-nj',
      ip: '205.209.122.10',
      country: 'US',
      asn: 19318,
      asOrg: 'Host Department NJ, LLC',
      user: null,
      platform: 'desktop',
      tab: 'today',
      isVisit: true,
      nowMs: Date.parse('2026-12-28T03:00:00Z'),
    })
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:palo-alto',
      ip: '205.169.39.8',
      country: 'US',
      asn: 3356,
      asOrg: 'Palo Alto Networks, Inc',
      user: null,
      platform: 'desktop',
      tab: 'today',
      isVisit: true,
      nowMs: Date.parse('2026-12-28T03:10:00Z'),
    })
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:ovh-legacy',
      ip: '2001:41d0:1:2::3',
      country: 'FR',
      asn: 0,
      asOrg: '',
      user: null,
      platform: 'desktop',
      tab: 'today',
      isVisit: true,
      nowMs: Date.parse('2026-12-28T03:20:00Z'),
    })
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:aws-legacy',
      ip: '44.227.127.2',
      country: 'US',
      asn: 0,
      asOrg: '',
      user: null,
      platform: 'desktop',
      tab: 'today',
      isVisit: true,
      nowMs: Date.parse('2026-12-28T03:30:00Z'),
    })

    // 3. One genuine residential real visitor in CN
    await recordPresencePing(env.DB, {
      sessionKey: 'dev:cn-real',
      ip: '111.196.56.149',
      country: 'CN',
      asn: 4808,
      asOrg: 'China Unicom Beijing',
      user: null,
      platform: 'mobile',
      tab: 'tech_daily',
      isVisit: true,
      nowMs: Date.parse('2026-12-28T04:00:00Z'),
    })

    // range=all + day=2026-12-22 keeps range=all while serving day=2026-12-22 chart
    const allWithDayRes = await app.request(
      'https://mirrorinfo.xyz/api/admin/traffic?range=all&day=2026-12-22&category=real_visitor',
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    )
    expect(allWithDayRes.status).toBe(200)
    const body = (await allWithDayRes.json()) as {
      range: string
      day: string
      filtered_total: number
      filtered_entities_total: number
      summary: { total_visits: number }
      all_time_summary: {
        period_unique_ips: number
        period_unique_entities: number
        by_category: Record<string, { visits: number; unique_ips: number }>
      }
      country_stats: Array<{ country: string; unique_ips: number }>
      ip_rows: Array<{ ip: string; category: string }>
      grouped_entities: Array<{ category: string; period_ip_count: number }>
    }
    expect(body.range).toBe('all')
    expect(body.day).toBe('2026-12-22')
    expect(body.summary.total_visits).toBe(1)

    // Sibling ::bb inherited self; AS19318, AS3356, OVH, AWS all classified proxy_node; only 111.196.56.149 is real_visitor
    expect(body.ip_rows.map((r) => r.ip)).toEqual(['111.196.56.149'])
    expect(body.country_stats).toEqual([{ country: 'CN', unique_ips: 1, total_visits: 1, online_ips: 0 }])
    expect(body.all_time_summary.by_category.self.unique_ips).toBe(2)
    expect(body.all_time_summary.by_category.proxy_node.unique_ips).toBe(4)
    expect(body.filtered_entities_total).toBe(1)
    expect(body.grouped_entities[0]?.period_ip_count).toBe(1)
    expect(body.all_time_summary.period_unique_ips).toBe(7)
    expect(body.all_time_summary.period_unique_entities).toBeGreaterThanOrEqual(5)
  })
})
