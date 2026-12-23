import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, ArrowLeft, Check, ChevronRight, Download, FolderInput, FolderPlus, FolderUp, Grid2x2, History, Link2, List, Lock, Menu as MenuIcon, MoreHorizontal, Pencil, RotateCcw, Search, Share2, Star, Trash2, Upload, Users, X } from 'lucide-react'
import { inTrash as trashed, type Backend } from './backend'
import { ROOT, type Node } from './data'
import { VersionsDialog } from './ui/Versions'
import { Sidebar, type View } from './ui/Sidebar'
import { FileIcon, Thumb, bytes, when } from './ui/bits'
import { ShareDialog } from './ui/Share'
import { PlansDialog } from './ui/Plans'
import { Preview } from './ui/Preview'
import { Uploads, useUploads } from './ui/Uploads'
import { Dialog, MoveDialog } from './ui/Dialogs'

type Sort = 'name' | 'modified' | 'size'
interface Toast { text: string; undo?: () => void; bad?: boolean }

export function App({ backend, onSignOut }: { backend: Backend; onSignOut?: () => void }) {
  const [nodes, setNodes] = useState<Node[]>(backend.nodes())
  const [usage, setUsage] = useState(backend.usage())
  const [versionsOf, setVersionsOf] = useState<string | null>(null)
  const [view, setView] = useState<View>({ kind: 'files', folder: ROOT })
  const [layout, setLayout] = useState<'list' | 'grid'>('list')
  const [sort, setSort] = useState<Sort>('name')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [newMenu, setNewMenu] = useState<{ x: number; y: number } | null>(null)
  const [sharing, setSharing] = useState<string | null>(null)
  // Plans can be bought only once VaultSpec switches them on; the limits apply either way
  const [plansOn, setPlansOn] = useState(false)
  const [plansOpen, setPlansOpen] = useState(false)
  useEffect(() => { backend.billing?.load().then((b) => setPlansOn(b.enabled), () => {}) }, [backend])
  const [previewing, setPreviewing] = useState<string | null>(null)
  const [naming, setNaming] = useState<{ id?: string; name: string } | null>(null)
  const [moving, setMoving] = useState<string[] | null>(null)
  const [confirmErase, setConfirmErase] = useState<string[] | null>(null)
  const [toast, setToast] = useState<Toast | null>(null)
  const [drawer, setDrawer] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [theme, setTheme] = useState<'system' | 'light' | 'dark'>('system')
  const picker = useRef<HTMLInputElement>(null)
  const folderPicker = useRef<HTMLInputElement>(null)

  useEffect(() => backend.subscribe(() => { setNodes(backend.nodes()); setUsage(backend.usage()) }), [backend])
  // Changes from your other devices: on coming back to the tab, and every 20 seconds while it's open
  useEffect(() => {
    if (!backend.live) return
    const pull = () => { if (document.visibilityState === 'visible') backend.refresh().catch(() => {}) }
    const t = setInterval(pull, 20_000)
    addEventListener('focus', pull)
    return () => { clearInterval(t); removeEventListener('focus', pull) }
  }, [backend])

  useEffect(() => { if (theme === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme }, [theme])
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 5000); return () => clearTimeout(t) }, [toast])

  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const live = useMemo(() => nodes.filter((n) => !trashed(n, byId)), [nodes, byId])
  const folder = view.kind === 'files' ? view.folder : null
  // Inside something shared with you, adding needs edit access
  const here = folder && folder !== ROOT ? byId.get(folder) : undefined
  const canAdd = !here || !theirs(here) || here.role === 'edit'

  const uploads = useUploads(backend)
  // Dev only: lets a test script add files the way the folder picker does, and read them back (stripped from builds)
  if (import.meta.env.DEV) Object.assign(window, { __uploads: uploads, __drive: backend })
  /** Runs a change; if it fails, says why. */
  const run = async (work: () => Promise<unknown>, ok?: Toast) => {
    try { await work(); if (ok) setToast(ok) }
    catch (e) { setToast({ text: (e as Error).message || 'Something went wrong. Try again.', bad: true }) }
  }

  const path = useMemo(() => {
    const out: Node[] = []
    let at = folder && folder !== ROOT ? byId.get(folder) : undefined
    while (at) { out.unshift(at); at = at.parent && at.parent !== ROOT ? byId.get(at.parent) : undefined }
    return out
  }, [folder, byId])

  const shown = useMemo(() => {
    let list: Node[]
    switch (view.kind) {
      case 'files': list = live.filter((n) => n.parent === view.folder); break
      case 'recent': list = live.filter((n) => n.kind === 'file' && !n.from && !n.role).sort((a, b) => b.modified.localeCompare(a.modified)).slice(0, 12); break
      case 'starred': list = live.filter((n) => n.starred); break
      case 'shared': list = live.filter((n) => n.from); break
      case 'links': list = live.filter((n) => !n.from && (n.link || n.shares?.length)); break
      case 'trash': list = nodes.filter((n) => n.trashed); break
    }
    const q = query.trim().toLowerCase()
    // Search runs over names decrypted on this device, across everything you can open
    if (q) list = live.filter((n) => n.name.toLowerCase().includes(q))
    if (view.kind === 'recent' && !q) return list
    const dir = sort === 'name' ? 1 : -1
    return [...list].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'folder' ? -1 : 1)
      || (sort === 'name' ? a.name.localeCompare(b.name, undefined, { numeric: true }) * dir
        : sort === 'size' ? ((b.size ?? 0) - (a.size ?? 0)) : b.modified.localeCompare(a.modified)))
  }, [view, nodes, live, query, sort])

  const go = (v: View) => { setView(v); setSelected(new Set()); setQuery(''); setDrawer(false) }

  const open = (n: Node) => {
    if (n.kind === 'folder') { if (n.trashed) return; go({ kind: 'files', folder: n.id }) }
    else setPreviewing(n.id)
  }
  const trash = (ids: string[]) => {
    setSelected(new Set())
    run(() => backend.trash(ids), { text: ids.length === 1 ? `“${byId.get(ids[0])?.name}” moved to Trash` : `${ids.length} items moved to Trash`, undo: () => run(() => backend.restore(ids)) })
  }
  const restore = (ids: string[]) => { setSelected(new Set()); run(() => backend.restore(ids), { text: ids.length === 1 ? 'Restored' : `${ids.length} items restored` }) }
  const erase = (ids: string[], all = false) => {
    setSelected(new Set()); setConfirmErase(null)
    run(() => (all ? backend.emptyTrash() : backend.erase(ids)), { text: ids.length === 1 ? 'Deleted forever' : `${ids.length} items deleted forever` })
  }
  const download = (n: Node) => run(async () => {
    setToast({ text: `Decrypting “${n.name}”…` })
    const blob = await backend.open(n.id)
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = n.name; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
    setToast(null)
  })
  const toggle = (id: string) => setSelected((s) => { const t = new Set(s); if (t.has(id)) t.delete(id); else t.add(id); return t })

  const inTrash = view.kind === 'trash'
  const titles: Record<Exclude<View['kind'], 'files'>, [string, string]> = {
    recent: ['Recent', 'Files you changed lately.'],
    starred: ['Starred', 'Files and folders you starred.'],
    shared: ['Shared with me', 'Opened with keys people shared with your address.'],
    links: ['Shared by me', 'Files and folders you shared with people or by link.'],
    trash: ['Trash', 'Kept for 30 days, then deleted for good. Still counts towards your storage.'],
  }
  const sel = [...selected].filter((id) => byId.has(id))
  const selNodes = sel.map((id) => byId.get(id)!)

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault(); setDragging(false)
    const items = await dropped(e.dataTransfer)
    if (items.length) uploads.add(items, folder ?? ROOT)
  }
  const used = usage.drive + usage.reserved
  const stored = usage.drive + usage.mail
  const fill = usage.limit ? stored / usage.limit : 0
  const planName = PLAN_NAMES[usage.plan ?? 'free'] ?? 'Free'
  const openPlans = plansOn ? () => setPlansOpen(true) : undefined

  return (
    <div className={`shell${drawer ? ' drawer' : ''}`}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files') && !inTrash && canAdd) { e.preventDefault(); setDragging(true) } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target || !e.relatedTarget) setDragging(false) }} onDrop={onDrop}>
      <Sidebar view={view} go={go} used={used} mail={usage.mail} total={usage.limit} plan={planName} onPlans={openPlans} theme={theme} setTheme={setTheme} live={backend.live} me={backend.me} onSignOut={onSignOut}
        onNew={(r) => setNewMenu({ x: r.left, y: r.bottom + 6 })} counts={{ shared: live.filter((n) => n.from).length, trash: nodes.filter((n) => n.trashed).length }} />
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} />}

      <main className="main">
        {fill >= 0.8 && <StorageBar fill={fill} bouncesFrom={usage.mailBouncesFrom ?? null} onPlans={openPlans} />}
        {!backend.live && <div className="sample-bar"><span className="tag">Sample files</span> A preview with made-up files. Files you add are encrypted in this tab and stay in this tab; nothing is uploaded.</div>}
        <header className="head">
          <div className="head-row">
            <button className="icon-btn drawer-btn" aria-label="Open menu" onClick={() => setDrawer(true)}><MenuIcon size={18} /></button>
            {view.kind === 'files' ? (
              <nav className="crumbs" aria-label="Folder path">
                {path.length > 0 && <button className="icon-btn back" aria-label="Up one folder" onClick={() => go({ kind: 'files', folder: path[path.length - 2]?.id ?? ROOT })}><ArrowLeft size={17} /></button>}
                {path[0]?.from
                  ? <button className="crumb" onClick={() => go({ kind: 'shared' })}>Shared with me</button>
                  : <button className={path.length ? 'crumb' : 'crumb here'} onClick={() => go({ kind: 'files', folder: ROOT })} aria-current={path.length ? undefined : 'page'}>My files</button>}
                {path.map((p, i) => (
                  <span key={p.id} className="crumb-wrap"><ChevronRight size={15} className="faint" />
                    <button className={i === path.length - 1 ? 'crumb here' : 'crumb'} aria-current={i === path.length - 1 ? 'page' : undefined} onClick={() => go({ kind: 'files', folder: p.id })}>{p.name}</button>
                  </span>
                ))}
              </nav>
            ) : <h1 className="title">{titles[view.kind][0]}</h1>}
            <div className="grow" />
            <label className="search"><Search size={15} className="faint" /><span className="sr">Search your files</span>
              <input type="search" placeholder="Search your files" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
          </div>
          <div className="head-row sub">
            {view.kind === 'files'
              ? <p className="desc"><Lock size={12} /> Names and contents are encrypted on this device before they leave it.</p>
              : <p className="desc">{titles[view.kind][1]}</p>}
            <div className="grow" />
            {inTrash && shown.length > 0 && <button className="btn btn-sm btn-secondary" onClick={() => setConfirmErase(['*'])}>Empty Trash</button>}
            <select className="input sort" aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
              <option value="name">Name</option><option value="modified">Last changed</option><option value="size">Size</option>
            </select>
            <div className="seg" role="group" aria-label="Layout">
              <button aria-pressed={layout === 'list'} aria-label="List" onClick={() => setLayout('list')}><List size={15} /></button>
              <button aria-pressed={layout === 'grid'} aria-label="Grid" onClick={() => setLayout('grid')}><Grid2x2 size={15} /></button>
            </div>
          </div>
        </header>

        {sel.length > 0 && (
          <div className="selbar" role="toolbar" aria-label="Selected items">
            <button className="icon-btn" aria-label="Clear selection" onClick={() => setSelected(new Set())}><X size={16} /></button>
            <b>{sel.length} selected</b>
            <div className="grow" />
            {inTrash ? <>
              <button className="pill" onClick={() => restore(sel)}><RotateCcw size={15} />Restore</button>
              <button className="pill danger" onClick={() => setConfirmErase(sel)}><Trash2 size={15} />Delete forever</button>
            </> : <>
              {backend.sharing && sel.length === 1 && !theirs(selNodes[0]) && <button className="pill" onClick={() => setSharing(sel[0])}><Share2 size={15} />Share</button>}
              {!selNodes.some(theirs) && <button className="pill" onClick={() => setMoving(sel)}><FolderInput size={15} />Move</button>}
              {!selNodes.some(theirs) && <button className="pill" onClick={() => trash(sel)}><Trash2 size={15} />Move to Trash</button>}
            </>}
          </div>
        )}

        <div className="files" onClick={(e) => { if (e.target === e.currentTarget) setSelected(new Set()) }}>
          {shown.length === 0 ? <Empty view={view} query={query} onUpload={canAdd ? () => picker.current?.click() : undefined} /> : layout === 'list' ? (
            <div role="grid" aria-label="Files" className="table">
              <div role="row" className="tr th">
                <span role="columnheader" className="c-check"><span className="sr">Select</span></span>
                <span role="columnheader">Name</span>
                <span role="columnheader" className="c-mod">{view.kind === 'shared' ? 'Shared by' : inTrash ? 'Deleted' : 'Last changed'}</span>
                <span role="columnheader" className="c-size">Size</span>
                <span role="columnheader" className="c-act"><span className="sr">Actions</span></span>
              </div>
              {shown.map((n) => (
                <div role="row" key={n.id} className={`tr${selected.has(n.id) ? ' on' : ''}`} aria-selected={selected.has(n.id)}
                  onDoubleClick={() => open(n)} onContextMenu={(e) => { e.preventDefault(); setMenu({ id: n.id, x: e.clientX, y: e.clientY }) }}>
                  <span role="gridcell" className="c-check"><input type="checkbox" aria-label={`Select ${n.name}`} checked={selected.has(n.id)} onChange={() => toggle(n.id)} /></span>
                  <span role="gridcell" className="c-name">
                    <FileIcon node={n} />
                    <button className="name truncate" onClick={() => open(n)}>{n.name}</button>
                    {n.starred && <Star size={13} className="star" aria-label="Starred" fill="currentColor" />}
                    {(n.shares?.length || n.link) && !n.from && <span className="shared" title={sharedText(n)}>{n.link ? <Link2 size={13} /> : <Users size={13} />}<span className="sr">{sharedText(n)}</span></span>}
                    {query && <span className="where faint truncate">{n.parent === null ? `from ${n.from?.name ?? 'someone'}` : `in ${n.parent === ROOT ? 'My files' : byId.get(n.parent)?.name}`}</span>}
                  </span>
                  <span role="gridcell" className="c-mod muted">{view.kind === 'shared' ? n.from?.name : when(inTrash ? n.trashed! : n.modified)}</span>
                  <span role="gridcell" className="c-size muted num">{n.kind === 'file' ? bytes(n.size ?? 0) : '—'}</span>
                  <span role="gridcell" className="c-act">
                    <button className="icon-btn" aria-label={`More for ${n.name}`} aria-haspopup="menu" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ id: n.id, x: r.right - 220, y: r.bottom + 4 }) }}><MoreHorizontal size={17} /></button>
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="grid" role="list" aria-label="Files">
              {shown.map((n) => (
                <div role="listitem" key={n.id} className={`card${selected.has(n.id) ? ' on' : ''}`} onContextMenu={(e) => { e.preventDefault(); setMenu({ id: n.id, x: e.clientX, y: e.clientY }) }}>
                  <button className="card-open" onClick={() => open(n)} aria-label={`Open ${n.name}`}><Thumb node={n} load={backend.thumbnail.bind(backend)} /></button>
                  <div className="card-foot">
                    <input type="checkbox" aria-label={`Select ${n.name}`} checked={selected.has(n.id)} onChange={() => toggle(n.id)} />
                    <span className="truncate grow">{n.name}</span>
                    <button className="icon-btn" aria-label={`More for ${n.name}`} aria-haspopup="menu" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ id: n.id, x: r.right - 220, y: r.bottom + 4 }) }}><MoreHorizontal size={16} /></button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </main>

      <input ref={picker} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) uploads.add([...e.target.files].map((file) => ({ file, path: [] })), folder ?? ROOT); e.target.value = '' }} />
      {/* A whole folder: each file comes with its path inside it, and the folders are made as needed */}
      <input ref={folderPicker} type="file" multiple hidden {...{ webkitdirectory: '' }} onChange={(e) => {
        if (e.target.files?.length) uploads.add([...e.target.files].map((file) => ({ file, path: file.webkitRelativePath.split('/').slice(0, -1) })), folder ?? ROOT)
        e.target.value = ''
      }} />

      {newMenu && (
        <Popover x={newMenu.x} y={newMenu.y} onClose={() => setNewMenu(null)} label="New">
          {!canAdd && <p className="mi-note">You can view this folder, not add to it.</p>}
          <button role="menuitem" className="mi" disabled={!canAdd} onClick={() => { setNewMenu(null); picker.current?.click() }}><Upload size={16} />Upload files</button>
          <button role="menuitem" className="mi" disabled={!canAdd} onClick={() => { setNewMenu(null); folderPicker.current?.click() }}><FolderUp size={16} />Upload a folder</button>
          <button role="menuitem" className="mi" disabled={!canAdd} onClick={() => { setNewMenu(null); if (view.kind !== 'files') go({ kind: 'files', folder: ROOT }); setNaming({ name: '' }) }}><FolderPlus size={16} />New folder</button>
        </Popover>
      )}

      {menu && (() => {
        const n = byId.get(menu.id)
        if (!n) return null
        const close = () => setMenu(null)
        return (
          <Popover x={menu.x} y={menu.y} onClose={close} label={`Actions for ${n.name}`}>
            {n.trashed ? <>
              <button role="menuitem" className="mi" onClick={() => { close(); restore([n.id]) }}><RotateCcw size={16} />Restore</button>
              <button role="menuitem" className="mi danger" onClick={() => { close(); setConfirmErase([n.id]) }}><Trash2 size={16} />Delete forever</button>
            </> : <>
              {n.kind === 'file' && <button role="menuitem" className="mi" onClick={() => { close(); setPreviewing(n.id) }}>Open</button>}
              {n.kind === 'file' && <button role="menuitem" className="mi" onClick={() => { close(); download(n) }}><Download size={16} />Download</button>}
              {backend.sharing && !theirs(n) && <button role="menuitem" className="mi" onClick={() => { close(); setSharing(n.id) }}><Share2 size={16} />Share</button>}
              {backend.star && <button role="menuitem" className="mi" onClick={() => { close(); run(() => backend.star!(n.id, !n.starred)) }}><Star size={16} />{n.starred ? 'Remove star' : 'Star'}</button>}
              {backend.versions && n.kind === 'file' && <button role="menuitem" className="mi" onClick={() => { close(); setVersionsOf(n.id) }}><History size={16} />Versions</button>}
              {(!theirs(n) || (n.role === 'edit' && !n.from)) && <>
                <div className="sep" />
                <button role="menuitem" className="mi" onClick={() => { close(); setNaming({ id: n.id, name: n.name }) }}><Pencil size={16} />Rename</button>
                {!theirs(n) && <button role="menuitem" className="mi" onClick={() => { close(); setMoving([n.id]) }}><FolderInput size={16} />Move</button>}
                {!theirs(n) && <button role="menuitem" className="mi danger" onClick={() => { close(); trash([n.id]) }}><Trash2 size={16} />Move to Trash</button>}
              </>}
            </>}
          </Popover>
        )
      })()}

      {naming && (
        <Dialog title={naming.id ? 'Rename' : 'New folder'} onClose={() => setNaming(null)}>
          <form onSubmit={(e) => {
            e.preventDefault()
            const name = naming.name.trim()
            if (!name) return
            const id = naming.id
            setNaming(null)
            run(() => (id ? backend.rename(id, name) : backend.createFolder(folder ?? ROOT, name)))
          }}>
            <label className="field"><span>Name</span>
              <input className="input" autoFocus value={naming.name} onChange={(e) => setNaming({ ...naming, name: e.target.value })} onFocus={(e) => { const dot = e.target.value.lastIndexOf('.'); e.target.setSelectionRange(0, dot > 0 && naming.id && byId.get(naming.id)?.kind === 'file' ? dot : e.target.value.length) }} /></label>
            <p className="hint"><Lock size={12} /> The name is encrypted on this device; the server never sees it.</p>
            <div className="dialog-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setNaming(null)}>Cancel</button>
              <button className="btn btn-primary" disabled={!naming.name.trim()}>{naming.id ? 'Rename' : 'Create folder'}</button>
            </div>
          </form>
        </Dialog>
      )}

      {moving && <MoveDialog nodes={nodes} moving={moving} onClose={() => setMoving(null)} onMove={(to) => {
        const names = moving.length === 1 ? `“${byId.get(moving[0])?.name}”` : `${moving.length} items`
        const ids = moving
        const before = new Map(ids.map((id) => [id, byId.get(id)?.parent ?? ROOT]))
        setMoving(null); setSelected(new Set())
        run(() => backend.move(ids, to), { text: `${names} moved to ${to === ROOT ? 'My files' : byId.get(to)?.name}`, undo: () => run(async () => {
          for (const [id, parent] of before) await backend.move([id], parent)
        }) })
      }} />}

      {confirmErase && (
        <Dialog title="Delete forever?" onClose={() => setConfirmErase(null)}>
          <p className="dialog-text">{confirmErase[0] === '*' ? 'Everything in Trash' : confirmErase.length === 1 ? `“${byId.get(confirmErase[0])?.name}” and everything inside it` : `${confirmErase.length} items and everything inside them`} will be removed from every device and from the server. This can’t be undone.</p>
          <div className="dialog-actions">
            <button className="btn btn-secondary" onClick={() => setConfirmErase(null)}>Cancel</button>
            <button className="btn btn-danger" onClick={() => erase(confirmErase[0] === '*' ? nodes.filter((n) => n.trashed).map((n) => n.id) : confirmErase, confirmErase[0] === '*')}>Delete forever</button>
          </div>
        </Dialog>
      )}

      {plansOpen && backend.billing && <PlansDialog biller={backend.billing} freeBytes={FREE_PLAN_BYTES} onClose={() => setPlansOpen(false)} />}
      {sharing && byId.get(sharing) && backend.sharing && <ShareDialog node={byId.get(sharing)!} sharer={backend.sharing} live={backend.live} onClose={() => setSharing(null)}
        onCopied={() => setToast({ text: 'Link copied. The key is the part after #, so keep the whole link together.' })} />}

      {previewing && byId.get(previewing) && <Preview node={byId.get(previewing)!} siblings={shown.filter((n) => n.kind === 'file')}
        onClose={() => setPreviewing(null)} onGo={setPreviewing} onDownload={download} onShare={backend.sharing ? (n) => { if (!theirs(n)) setSharing(n.id) } : undefined}
        load={(n) => backend.open(n.id)} />}
      {versionsOf && byId.get(versionsOf) && backend.versions && <VersionsDialog node={byId.get(versionsOf)!} backend={backend} onClose={() => setVersionsOf(null)}
        onError={(e) => setToast({ text: e.message, bad: true })} />}

      <Uploads state={uploads} />
      {dragging && <div className="drop" aria-hidden><div><Upload size={28} /><b>Drop to encrypt and add to {view.kind === 'files' && path.length ? path[path.length - 1].name : 'My files'}</b><span>{backend.live ? 'Files are encrypted on this device before they’re uploaded.' : 'Files are encrypted in this tab before anything else happens.'}</span></div></div>}
      {toast && (
        <div className="toast" role="status">
          <span className="msg">{toast.bad ? <AlertCircle size={15} className="bad" /> : <Check size={15} className="ok" />}{toast.text}</span>
          {toast.undo && <button className="btn btn-sm btn-secondary" onClick={() => { toast.undo!(); setToast(null) }}>Undo</button>}
        </div>
      )}
    </div>
  )
}

/** Files dropped onto the page, with folders walked so their files keep their paths. */
async function dropped(dt: DataTransfer): Promise<{ file: File; path: string[] }[]> {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e)
  if (!entries.length) return [...dt.files].map((file) => ({ file, path: [] }))
  const out: { file: File; path: string[] }[] = []
  const walk = async (entry: FileSystemEntry, path: string[]): Promise<void> => {
    if (entry.isFile) {
      out.push({ file: await new Promise<File>((ok, bad) => (entry as FileSystemFileEntry).file(ok, bad)), path })
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((ok, bad) => reader.readEntries(ok, bad))
        if (!batch.length) break
        for (const child of batch) await walk(child, [...path, entry.name])
      }
    }
  }
  for (const e of entries) await walk(e, [])
  return out
}

/** Someone else's: shared with you, or inside something that is. */
const theirs = (n: Node) => !!(n.from || n.role)

function sharedText(n: Node) {
  const people = n.shares?.length ? `Shared with ${n.shares.map((s) => s.person.name).join(', ')}` : ''
  const link = n.link ? 'Anyone with the link can open it' : ''
  return [people, link].filter(Boolean).join('. ')
}

function Empty({ view, query, onUpload }: { view: View; query: string; onUpload?: () => void }) {
  if (query) return <div className="empty"><Search size={28} /><h3>Nothing called “{query}”</h3><p>Search looks at names decrypted on this device, across all your folders.</p></div>
  switch (view.kind) {
    case 'files': return onUpload
      ? <div className="empty"><Upload size={28} /><h3>This folder is empty</h3><p>Drop files here or upload them. They’re encrypted on this device first.</p><button className="btn btn-primary" onClick={onUpload}><Upload size={16} />Upload files</button></div>
      : <div className="empty"><Users size={28} /><h3>This folder is empty</h3><p>You can view this shared folder. Only people who can edit it can add files.</p></div>
    case 'trash': return <div className="empty"><Trash2 size={28} /><h3>Trash is empty</h3><p>Things you delete stay here for 30 days.</p></div>
    case 'starred': return <div className="empty"><Star size={28} /><h3>No stars yet</h3><p>Star files and folders to find them here.</p></div>
    case 'shared': return <div className="empty"><Users size={28} /><h3>Nothing shared with you yet</h3><p>When someone shares with your address, it shows up here.</p></div>
    case 'links': return <div className="empty"><Link2 size={28} /><h3>You haven’t shared anything</h3><p>Share with VaultSpec addresses or make a link from any file’s menu.</p></div>
    default: return <div className="empty"><h3>Nothing here yet</h3></div>
  }
}

export function Popover({ x, y, onClose, label, children }: { x: number; y: number; onClose: () => void; label: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    el?.querySelector<HTMLElement>('[role=menuitem]')?.focus()
    const down = (e: MouseEvent) => { if (el && !el.contains(e.target as globalThis.Node)) onClose() }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const items = [...(el?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])]
        const i = items.indexOf(document.activeElement as HTMLElement)
        items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
      }
    }
    addEventListener('mousedown', down); addEventListener('keydown', key)
    return () => { removeEventListener('mousedown', down); removeEventListener('keydown', key) }
  }, [onClose])
  const left = Math.max(8, Math.min(x, innerWidth - 236)), top = Math.min(y, innerHeight - 320)
  return <div ref={ref} role="menu" aria-label={label} className="menu" style={{ left, top, width: 228 }}>{children}</div>
}

const PLAN_NAMES: Record<string, string> = { free: 'Free', '500gb': '500 GB', '1tb': '1 TB', '2tb': '2 TB' }
const FREE_PLAN_BYTES = 5 * 1024 ** 3

/** At 80% and when full: what stops, what doesn't, and for Mail, from when */
function StorageBar({ fill, bouncesFrom, onPlans }: { fill: number; bouncesFrom: string | null; onPlans?: () => void }) {
  const full = fill >= 1
  const when = bouncesFrom && new Date(bouncesFrom) > new Date() ? new Date(bouncesFrom).toLocaleDateString(undefined, { day: 'numeric', month: 'long' }) : null
  return (
    <div className={`storage-bar${full ? ' full' : ''}`} role={full ? 'alert' : 'status'}>
      <span className="grow">
        {full
          ? <><b>Storage is full.</b> New uploads and versions are paused; your files stay readable. {bouncesFrom ? (when ? `Mail keeps receiving until ${when}, then bounces new messages.` : 'Mail is bouncing new messages.') : ''} Free space by emptying Trash or deleting older versions{onPlans ? ', or get more storage' : ''}.</>
          : <><b>Storage is {Math.floor(fill * 100)}% full.</b> When it’s full, new uploads and versions stop, and Mail bounces new messages 14 days later.</>}
      </span>
      {onPlans && <button className="btn btn-sm btn-secondary" onClick={onPlans}>Get more storage</button>}
    </div>
  )
}
