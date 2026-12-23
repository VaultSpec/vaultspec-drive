// Sample files for the prototype. Made-up names and people; the app labels them as samples wherever they show.

export type Kind = 'folder' | 'file'
export interface Person { name: string; email: string }
export interface Share { person: Person; role: 'view' | 'edit' }
export interface Link { id: string; secret: string; password: boolean; expires: string | null; downloads: number | null; opened: number }

export interface Node {
  id: string
  /** null: shared with you (it has no folder in your tree) */
  parent: string | null
  kind: Kind
  name: string
  /** Media type, files only. */
  type?: string
  /** Bytes before encryption. */
  size?: number
  modified: string
  starred?: boolean
  shares?: Share[]
  link?: Link | null
  /** When it went to Trash. */
  trashed?: string | null
  /** Who shared it with you (Shared with me): on the shared item itself. */
  from?: Person
  /** Inside something shared with you: what you can do there. */
  role?: 'view' | 'edit'
  /** Sample art for image previews: two colours. */
  art?: [string, string]
  /** Sample text for text previews. */
  text?: string
  /** Uploaded in this tab: the real file, kept in memory only. */
  blob?: Blob
  /** How many encrypted chunks the current version is. */
  chunks?: number
  /** Live: the current version, and whether it has a sealed thumbnail. */
  revisionId?: string
  thumb?: boolean
}

export const ME: Person = { name: 'Asha Verma', email: 'asha@vaultspecmail.com' }
export const ROOT = 'root'
export const FREE_BYTES = 5 * 1024 ** 3
/** The sample account's Mail storage, counted in the same pool. */
export const MAIL_BYTES = 412 * 1024 ** 2

const day = (n: number, h = 10) => new Date(Date.UTC(2026, 11, 23 - n, h, 15)).toISOString()
const MB = 1024 ** 2
const ravi = { name: 'Ravi Menon', email: 'ravi@vaultspec.me' }
const meera = { name: 'Meera Nair', email: 'meera@vaultspecmail.com' }
const kabir = { name: 'Kabir Shah', email: 'kabir@vaultspecmail.com' }

export const SAMPLE: Node[] = [
  { id: 'f-docs', parent: ROOT, kind: 'folder', name: 'Documents', modified: day(1) },
  { id: 'f-photos', parent: ROOT, kind: 'folder', name: 'Photos', modified: day(0, 8) },
  { id: 'f-taxes', parent: ROOT, kind: 'folder', name: 'Taxes 2026', modified: day(6), starred: true },
  { id: 'f-goa', parent: ROOT, kind: 'folder', name: 'Goa trip', modified: day(2), shares: [{ person: ravi, role: 'edit' }, { person: meera, role: 'view' }] },
  { id: 'n-passport', parent: ROOT, kind: 'file', name: 'Passport scan.pdf', type: 'application/pdf', size: 2.4 * MB, modified: day(12), starred: true },
  { id: 'n-budget', parent: ROOT, kind: 'file', name: 'Home budget.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 86 * 1024, modified: day(3) },
  { id: 'n-notes', parent: ROOT, kind: 'file', name: 'Ideas.txt', type: 'text/plain', size: 1.2 * 1024, modified: day(0, 7),
    text: 'Things to try in January\n\n- Pottery class on Saturdays\n- Finish the bookshelf\n- Call the bank about the fixed deposit\n- Plan Mum\'s birthday dinner' },

  { id: 'n-lease', parent: 'f-docs', kind: 'file', name: 'Rental agreement 2026.pdf', type: 'application/pdf', size: 1.1 * MB, modified: day(40) },
  { id: 'n-offer', parent: 'f-docs', kind: 'file', name: 'Offer letter.pdf', type: 'application/pdf', size: 380 * 1024, modified: day(95) },
  { id: 'n-cv', parent: 'f-docs', kind: 'file', name: 'Résumé – final.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 54 * 1024, modified: day(21),
    link: { id: 'b1c2d3e4-0000-4000-8000-000000000001', secret: 'sample', password: false, expires: day(-7), downloads: null, opened: 3 } },

  { id: 'n-p1', parent: 'f-photos', kind: 'file', name: 'Sunrise at Baga.jpg', type: 'image/jpeg', size: 4.8 * MB, modified: day(0, 8), art: ['#ff9a5a', '#5a3cc8'] },
  { id: 'n-p2', parent: 'f-photos', kind: 'file', name: 'Fort Aguada.jpg', type: 'image/jpeg', size: 5.6 * MB, modified: day(2), art: ['#2bb3a3', '#14324f'] },
  { id: 'n-p3', parent: 'f-photos', kind: 'file', name: 'Market colours.jpg', type: 'image/jpeg', size: 3.9 * MB, modified: day(2, 15), art: ['#ffd23f', '#e2445c'] },
  { id: 'n-p4', parent: 'f-photos', kind: 'file', name: 'Monsoon window.jpg', type: 'image/jpeg', size: 4.1 * MB, modified: day(30), art: ['#7aa2c8', '#1e2a3a'] },
  { id: 'n-v1', parent: 'f-photos', kind: 'file', name: 'Waves.mp4', type: 'video/mp4', size: 148 * MB, modified: day(2, 17) },

  { id: 'n-form16', parent: 'f-taxes', kind: 'file', name: 'Form 16.pdf', type: 'application/pdf', size: 640 * 1024, modified: day(6) },
  { id: 'n-rent', parent: 'f-taxes', kind: 'file', name: 'Rent receipts.zip', type: 'application/zip', size: 12 * MB, modified: day(6, 12) },

  { id: 'n-itin', parent: 'f-goa', kind: 'file', name: 'Itinerary.txt', type: 'text/plain', size: 900, modified: day(2),
    text: 'Day 1: Fly HYD to GOI, 09:40. Check in at the guesthouse.\nDay 2: Fort Aguada in the morning, Baga in the evening.\nDay 3: Market, then back home.' },
  { id: 'n-tickets', parent: 'f-goa', kind: 'file', name: 'Flight tickets.pdf', type: 'application/pdf', size: 210 * 1024, modified: day(9) },

  { id: 'n-old', parent: ROOT, kind: 'file', name: 'Old scan 003.png', type: 'image/png', size: 7.2 * MB, modified: day(50), trashed: day(4), art: ['#9a9aa3', '#2e2e33'] },

  { id: 's-deck', parent: null, kind: 'file', name: 'Wedding playlist.txt', type: 'text/plain', size: 2.1 * 1024, modified: day(5), from: kabir,
    text: 'Songs for the sangeet, in order. Add yours at the bottom.' },
  { id: 's-plans', parent: null, kind: 'folder', name: 'Flat renovation', modified: day(8), from: ravi },
]
