// What the Drive screens need from where files live: the sample files in this tab, or your drive on the server.
import type { Node, Person } from './data'

export interface Usage { drive: number; mail: number; reserved: number; limit: number }
export interface Version { id: string; size: number; author: string | null; committedAt: string; current: boolean }

export interface Backend {
  readonly live: boolean
  readonly me: Person
  nodes(): Node[]
  usage(): Usage
  /** Called whenever nodes or usage change. */
  subscribe(fn: () => void): () => void
  /** Fetch what changed elsewhere (another device). */
  refresh(): Promise<void>

  createFolder(parent: string, name: string): Promise<string>
  /** The folder at `path` under `parent`, made where missing (uploading a folder). */
  ensureFolders(parent: string, path: string[]): Promise<string>
  rename(id: string, name: string): Promise<void>
  move(ids: string[], to: string): Promise<void>
  trash(ids: string[]): Promise<void>
  restore(ids: string[]): Promise<void>
  erase(ids: string[]): Promise<void>
  emptyTrash(): Promise<void>
  star?(id: string, on: boolean): Promise<void>

  /** Encrypts and uploads a file into a folder; a file of the same name there gets a new version. Returns chunk count. */
  upload(file: File, parent: string, progress: (bytes: number) => void, signal?: AbortSignal): Promise<number>
  /** Free space for an upload, as the server would count it. */
  free(): number
  /** The file, decrypted on this device. */
  open(id: string, progress?: (bytes: number) => void): Promise<Blob>
  thumbnail(id: string): Promise<Blob | null>
  versions?(id: string): Promise<Version[]>
  restoreVersion?(id: string, revisionId: string): Promise<void>
  deleteVersion?(id: string, revisionId: string): Promise<void>
  signOut?(): Promise<void>
  /** Sharing with people and by link (owner only). */
  sharing?: Sharer
}

export interface LinkOptions { password?: string; expiresAt?: string | null; maxDownloads?: number | null }

export interface Sharer {
  /** Wraps the item's key to their published address key, checked against its signature. */
  shareWith(id: string, address: string, role: 'view' | 'edit'): Promise<void>
  setRole(id: string, address: string, role: 'view' | 'edit'): Promise<void>
  /** Stops sharing, then gives the item and everything inside new keys. */
  unshare(id: string, address: string): Promise<void>
  /** Returns the link to copy. A password can only be set when the link is made. */
  makeLink(id: string, options: LinkOptions): Promise<string>
  linkUrl(id: string): Promise<string>
  updateLink(id: string, options: Omit<LinkOptions, 'password'>): Promise<void>
  removeLink(id: string): Promise<void>
}

/** Things inside a trashed folder are in Trash too. */
export function inTrash(n: Node, byId: Map<string, Node>): boolean {
  for (let at: Node | undefined = n; at; at = at.parent ? byId.get(at.parent) : undefined) if (at.trashed) return true
  return false
}
