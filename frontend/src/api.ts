export type User = { id: string; username: string; is_admin: boolean }
export type Article = { id: string; title: string; body: string; facts: string; approved: boolean; asset_ids: string[]; exhibition_id?: string | null; status: string; created_at: string; updated_at: string }
export type Asset = { id: string; filename: string; content_type: string; size: number; sha256?: string; created_at: string }
export type AccountIdentity = { kind: string; value: string; display_name: string }
export type Account = { id: string; label: string; status: string; created_at: string; device_id: string | null; identity_verified: boolean; identity: AccountIdentity | null; identity_candidate: AccountIdentity | null; busy: boolean }
export type Device = { id: string; name: string; created_at: string; last_seen_at: string | null; revoked: boolean }
export type Job = { id: string; article_id: string; account_id?: string; status: string; scheduled_at?: string; created_at: string; error?: string | null }
export type Session = { access_token: string; token_type: string; user: User }

export class APIError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status } }
const appBase = new URL(import.meta.env.BASE_URL, window.location.href)
export async function request<T>(path: string, token = '', init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !(init.body instanceof FormData)) headers.set('Content-Type', 'application/json')
  const response = await fetch(new URL(`api${path}`, appBase), { ...init, headers })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    const detail = data?.detail
    throw new APIError(response.status, typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : `请求失败（${response.status}）`)
  }
  if (response.status === 204) return undefined as T
  return await response.json() as T
}
export const body = (data: unknown) => JSON.stringify(data)
