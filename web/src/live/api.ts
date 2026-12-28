// Talks to the Drive and Mail APIs with the account's session, refreshing it once when Cloud says it expired.
import { AccountClient, type Session } from '../account'

/** Behind the dev server's proxy locally; same-origin paths in production too. Cloud has no "drive" app name yet. */
export const accounts = new AccountClient({ baseUrl: '/cloud', app: 'drive', device: 'web' })

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public body: Record<string, unknown> = {}) { super(message) }
}

export class Api {
  constructor(private base: string, private session: () => Session, private renewed: (s: Session) => void) {}

  private send(method: string, path: string, body?: unknown) {
    return fetch(this.base + path, {
      method,
      headers: { authorization: `Bearer ${this.session().accessToken}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  }

  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res = await this.send(method, path, body)
    if (res.status === 401) {
      this.renewed(await accounts.refresh(this.session()))
      res = await this.send(method, path, body)
    }
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { error?: string; message?: string }
      throw new ApiError(res.status, e.error ?? 'error', e.message ?? `The server returned ${res.status}`, e as Record<string, unknown>)
    }
    return res.json() as Promise<T>
  }
}
