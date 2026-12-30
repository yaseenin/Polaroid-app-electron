import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { PDFDocument, degrees } from 'pdf-lib'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import { getBridge } from '../lib/bridge'
import './PDFMerge.css'

;(pdfjsLib as unknown as { GlobalWorkerOptions: { workerSrc: string } }).GlobalWorkerOptions.workerSrc =
  new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString()

type QueueFile = {
  id: string
  file: File
  pageCount: number
  password: string
  passwordProtected: boolean
  signed: boolean
  thumbnail: string
  removedPages: number[]
  rotations: Record<number, number>
}
type PreviewPage = { index: number; image: string; width: number; height: number }
type MergeMode = 'native' | 'raster'

const makeId = () => `pdf-${Date.now()}-${Math.random().toString(36).slice(2)}`
const formatBytes = (value: number) => {
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  return (value / 1024 / 1024).toFixed(2) + ' MB'
}
const formatTime = (value: number) => {
  if (!Number.isFinite(value) || value < 0) return '00:00:00'
  const seconds = Math.floor(value)
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map(part => String(part).padStart(2, '0')).join(':')
}
const containsAscii = (bytes: Uint8Array, marker: string) => {
  const firstByte = marker.charCodeAt(0)
  for (let start = 0; start <= bytes.length - marker.length; start += 1) {
    if (bytes[start] !== firstByte) continue
    let matched = true
    for (let offset = 0; offset < marker.length; offset += 1) {
      if (bytes[start + offset] !== marker.charCodeAt(offset)) { matched = false; break }
    }
    if (matched) return true
  }
  return false
}
const signedPdf = (bytes: Uint8Array) =>
  containsAscii(bytes, '/ByteRange') || (containsAscii(bytes, '/FT') && containsAscii(bytes, '/Sig'))
const encryptedPdf = (bytes: Uint8Array) => containsAscii(bytes, '/Encrypt')
const fileAsBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => {
    const result = String(reader.result || '')
    resolve(result.slice(result.indexOf(',') + 1))
  }
  reader.onerror = () => reject(new Error('Unable to read ' + file.name))
  reader.readAsDataURL(file)
})
const fileFromBase64 = (name: string, base64: string) => {
  const raw = atob(base64)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  return new File([bytes], name, { type: 'application/pdf' })
}
async function openPdf(file: File, password: string) {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const loading = pdfjsLib.getDocument({ data: bytes.slice(), password: password || undefined, useSystemFonts: true })
  return { bytes, document: await loading.promise }
}
async function renderPage(document: Awaited<ReturnType<typeof openPdf>>['document'], pageNumber: number, scale: number, rotation = 0, jpegQuality = 0.96) {
  const page = await document.getPage(pageNumber)
  const viewport = page.getViewport({ scale, rotation })
  const canvas = window.document.createElement('canvas')
  canvas.width = Math.max(1, Math.ceil(viewport.width))
  canvas.height = Math.max(1, Math.ceil(viewport.height))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Unable to create PDF preview canvas.')
  await page.render({ canvasContext: context, viewport }).promise
  const image = canvas.toDataURL('image/jpeg', jpegQuality)
  const pageSize = page.getViewport({ scale: 1, rotation })
  const result = { image, width: pageSize.width, height: pageSize.height }
  canvas.width = 0
  canvas.height = 0
  return result
}
async function getPassword(file: File, initial = ''): Promise<{ password: string; protected: boolean }> {
  let password = initial
  const bytes = new Uint8Array(await file.arrayBuffer())
  const protectedPdf = encryptedPdf(bytes)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const task = pdfjsLib.getDocument({ data: bytes.slice(), password: password || undefined, useSystemFonts: true })
      const doc = await task.promise
      const count = doc.numPages
      await doc.destroy()
      if (count > 0) return { password, protected: protectedPdf }
    } catch (error) {
      const code = (error as { name?: string }).name
      if (code !== 'PasswordException') throw error
      const entered = window.prompt(`Enter the password for "${file.name}" (attempt ${attempt + 1} of 3):`)
      if (entered === null) throw new Error('Password entry cancelled.')
      password = entered
    }
  }
  throw new Error('Unable to open ' + file.name + ': incorrect password.')
}

export function PDFMerge({ onClose }: { onClose: () => void }) {
  const filesInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const queueInput = useRef<HTMLInputElement>(null)
  const draggedQueueId = useRef<string | null>(null)
  const [queue, setQueue] = useState<QueueFile[]>([])
  const [viewMode, setViewMode] = useState<'thumbnails' | 'list'>('thumbnails')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [checkedIds, setCheckedIds] = useState<string[]>([])
  const [previewPages, setPreviewPages] = useState<PreviewPage[]>([])
  const [previewBusy, setPreviewBusy] = useState(false)
  const [busy, setBusy] = useState(false)
  const cancelRef = useRef(false)
  const [progress, setProgress] = useState(0)
  const [status, setStatus] = useState('Add PDF files or a folder to begin.')
  const [logs, setLogs] = useState<string[]>([])
  const [showLog, setShowLog] = useState(false)
  const [recursive, setRecursive] = useState(false)
  const [mode, setMode] = useState<MergeMode>('native')
  const [dpi, setDpi] = useState(300)
  const [quality, setQuality] = useState(95)
  const [autoRasterSigned, setAutoRasterSigned] = useState(true)
  const [forceRaster, setForceRaster] = useState(false)
  const [addBlank, setAddBlank] = useState(true)
  const [rotateAlternating, setRotateAlternating] = useState(true)
  const [embedOriginals, setEmbedOriginals] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [lastOutput, setLastOutput] = useState('')

  const selected = queue.find(item => item.id === selectedId) || null
  const totalPages = useMemo(() => queue.reduce((sum, item) => sum + Math.max(0, item.pageCount - item.removedPages.length) + (addBlank && (item.pageCount - item.removedPages.length) % 2 ? 1 : 0), 0), [queue, addBlank])
  const log = useCallback((message: string) => setLogs(current => [...current.slice(-299), `${new Date().toLocaleTimeString()}  ${message}`]), [])

  useEffect(() => {
    folderInput.current?.setAttribute('webkitdirectory', '')
    folderInput.current?.setAttribute('directory', '')
  }, [])

  useEffect(() => {
    if (!selected) { setPreviewPages([]); return }
    let active = true
    setPreviewBusy(true)
    setPreviewPages([])
    ;(async () => {
      try {
        const { document } = await openPdf(selected.file, selected.password)
        const pages: PreviewPage[] = []
        for (let i = 1; i <= document.numPages; i += 1) {
          if (!active) break
          const rendered = await renderPage(document, i, 0.32, selected.rotations[i - 1] || 0)
          pages.push({ index: i - 1, ...rendered })
          if (active) setPreviewPages([...pages])
        }
        await document.destroy()
      } catch (error) {
        if (active) log(`Preview failed for ${selected.file.name}: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        if (active) setPreviewBusy(false)
      }
    })()
    return () => { active = false }
  }, [selectedId, queue])

  const addFiles = useCallback(async (incoming: File[]) => {
    const pdfs = incoming.filter(file => file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf')
    const candidates = recursive ? pdfs : pdfs.filter(file => {
      const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || ''
      return !relative || relative.split('/').length <= 2
    })
    let added = 0
    for (const file of candidates) {
      if (queue.some(item => item.file.name === file.name && item.file.size === file.size && item.file.lastModified === file.lastModified)) continue
      try {
        const auth = await getPassword(file)
        const password = auth.password
        const { bytes, document } = await openPdf(file, password)
        if (!document.numPages) { await document.destroy(); continue }
        const first = await renderPage(document, 1, 0.22)
        const item: QueueFile = {
          id: makeId(), file, pageCount: document.numPages, password, passwordProtected: auth.protected,
          signed: signedPdf(bytes), thumbnail: first.image, removedPages: [], rotations: {},
        }
        await document.destroy()
        setQueue(current => [...current, item])
        setSelectedId(current => current || item.id)
        added += 1
        log(`Added ${file.name} (${item.pageCount} pages)${item.signed ? ' — signature field detected' : ''}`)
      } catch (error) {
        log(`Skipped ${file.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (added) setStatus(`Added ${added} PDF file${added === 1 ? '' : 's'}.`)
    else if (!pdfs.length) setStatus('No PDF files found in the selection.')
  }, [queue, recursive, log])

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(false)
    void addFiles(Array.from(event.dataTransfer.files))
  }
  const removeFile = (id: string) => {
    setQueue(current => current.filter(item => item.id !== id))
    if (selectedId === id) setSelectedId(queue.find(item => item.id !== id)?.id || null)
  }
  const reorderFile = (sourceId: string, targetId: string) => setQueue(current => {
    const from = current.findIndex(item => item.id === sourceId)
    const to = current.findIndex(item => item.id === targetId)
    if (from < 0 || to < 0 || from === to) return current
    const next = [...current]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    return next
  })
  const moveFile = (id: string, offset: number) => setQueue(current => {
    const index = current.findIndex(item => item.id === id)
    const target = index + offset
    if (index < 0 || target < 0 || target >= current.length) return current
    const next = [...current]
    ;[next[index], next[target]] = [next[target], next[index]]
    return next
  })
  const updatePage = (fileId: string, pageIndex: number, action: 'delete' | 'rotate') => {
    setQueue(current => current.map(item => {
      if (item.id !== fileId) return item
      if (action === 'delete') return { ...item, removedPages: item.removedPages.includes(pageIndex) ? item.removedPages : [...item.removedPages, pageIndex] }
      return { ...item, rotations: { ...item.rotations, [pageIndex]: ((item.rotations[pageIndex] || 0) + 90) % 360 } }
    }))
  }
  const savePage = async (item: QueueFile, pageIndex: number) => {
    try {
      const output = await PDFDocument.create()
      if (item.passwordProtected) {
        const { document } = await openPdf(item.file, item.password)
        const rotation = item.rotations[pageIndex] || 0
        const rendered = await renderPage(document, pageIndex + 1, dpi / 72, rotation, quality / 100)
        const raw = atob(rendered.image.split(',')[1])
        const jpg = new Uint8Array(raw.length)
        for (let i = 0; i < raw.length; i += 1) jpg[i] = raw.charCodeAt(i)
        const image = await output.embedJpg(jpg)
        const page = output.addPage([rendered.width, rendered.height])
        page.drawImage(image, { x: 0, y: 0, width: rendered.width, height: rendered.height })
        await document.destroy()
      } else {
        const bytes = new Uint8Array(await item.file.arrayBuffer())
        const source = await PDFDocument.load(bytes, { ignoreEncryption: false })
        const [page] = await output.copyPages(source, [pageIndex])
        const rotation = item.rotations[pageIndex] || 0
        if (rotation) page.setRotation(degrees((page.getRotation().angle + rotation) % 360))
        output.addPage(page)
      }
      const bridge = getBridge()
      if (!bridge?.saveBookletPdf) throw new Error('PDF save dialog is not available in this app build.')
      const result = await bridge.saveBookletPdf({ bytes: await output.save(), defaultName: `${item.file.name.replace(/\.pdf$/i, '')}-page-${pageIndex + 1}.pdf`, openAfterSave: false })
      if (!result.ok && !result.canceled) throw new Error(result.error || 'Unable to save page.')
      if (result.ok) setStatus(`Saved page ${pageIndex + 1}.`)
    } catch (error) { setStatus(`Save page failed: ${error instanceof Error ? error.message : String(error)}`) }
  }

  const saveQueue = async (includePasswords: boolean) => {
    try {
      const records = await Promise.all(queue.map(async item => ({
        name: item.file.name, size: item.file.size, lastModified: item.file.lastModified,
        password: includePasswords ? item.password : undefined,
        pageCount: item.pageCount, signed: item.signed,
        removedPages: item.removedPages, rotations: item.rotations,
        data: await fileAsBase64(item.file),
      })))
      const payload = {
        app: 'PolaroidPDFMerge', version: 1,
        settings: { recursive, mode, dpi, quality, autoRasterSigned, forceRaster, addBlank, rotateAlternating, embedOriginals },
        files: records,
      }
      const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = window.document.createElement('a')
      anchor.href = url
      anchor.download = includePasswords ? 'PDF-Merge-Queue.json' : 'PDF-Merge-Queue-Export.json'
      anchor.click()
      URL.revokeObjectURL(url)
      setStatus(includePasswords ? 'Queue saved with its PDF data and passwords.' : 'Queue exported without passwords; original PDF data is included for portable restore.')
    } catch (error) { setStatus(`Queue save failed: ${error instanceof Error ? error.message : String(error)}`) }
  }
  const loadQueue = async (file?: File) => {
    if (!file) return
    try {
      const payload = JSON.parse(await file.text()) as {
        app?: string; settings?: Record<string, unknown>;
        files?: Array<{ name: string; data?: string; password?: string; pageCount?: number; removedPages?: number[]; rotations?: Record<number, number> }>
      }
      if (payload.app !== 'PolaroidPDFMerge' || !Array.isArray(payload.files)) throw new Error('This is not a compatible PDF Merge queue.')
      const restored: QueueFile[] = []
      for (const record of payload.files) {
        if (!record.data) { log(`Queue entry ${record.name} has no embedded PDF data; re-add that file manually.`); continue }
        const pdf = fileFromBase64(record.name, record.data)
        const password = record.password || ''
        const bytes = new Uint8Array(await pdf.arrayBuffer())
        const passwordProtected = encryptedPdf(bytes)
        const { document } = await openPdf(pdf, password)
        const first = await renderPage(document, 1, 0.22)
        restored.push({
          id: makeId(), file: pdf, password, passwordProtected, pageCount: document.numPages,
          signed: signedPdf(bytes), thumbnail: first.image,
          removedPages: record.removedPages || [], rotations: record.rotations || {},
        })
        await document.destroy()
      }
      setQueue(restored)
      setSelectedId(restored[0]?.id || null)
      setCheckedIds([])
      const s = payload.settings || {}
      if (typeof s.recursive === 'boolean') setRecursive(s.recursive)
      if (s.mode === 'native' || s.mode === 'raster') setMode(s.mode)
      if (typeof s.dpi === 'number') setDpi(s.dpi)
      if (typeof s.quality === 'number') setQuality(s.quality)
      if (typeof s.autoRasterSigned === 'boolean') setAutoRasterSigned(s.autoRasterSigned)
      if (typeof s.forceRaster === 'boolean') setForceRaster(s.forceRaster)
      if (typeof s.addBlank === 'boolean') setAddBlank(s.addBlank)
      if (typeof s.rotateAlternating === 'boolean') setRotateAlternating(s.rotateAlternating)
      if (typeof s.embedOriginals === 'boolean') setEmbedOriginals(s.embedOriginals)
      setStatus(`Restored ${restored.length} queued PDF file(s).`)
    } catch (error) { setStatus(`Queue load failed: ${error instanceof Error ? error.message : String(error)}`) }
    if (queueInput.current) queueInput.current.value = ''
  }

  const combine = async () => {
    if (!queue.length || busy) return
    setBusy(true); cancelRef.current = false; setProgress(0); setElapsed(0)
    const started = Date.now()
    const errors: string[] = []
    let processed = 0
    let output: PDFDocument | null = null
    try {
      output = await PDFDocument.create()
      const total = queue.reduce((sum, item) => sum + item.pageCount - item.removedPages.length + (addBlank && (item.pageCount - item.removedPages.length) % 2 ? 1 : 0), 0)
      for (let fileIndex = 0; fileIndex < queue.length; fileIndex += 1) {
        const item = queue[fileIndex]
        try {
        if (cancelRef.current) throw new Error('Cancelled by user.')
        const bytes = new Uint8Array(await item.file.arrayBuffer())
        const shouldRaster = forceRaster || mode === 'raster' || (autoRasterSigned && item.signed) || item.passwordProtected
        const rotation = rotateAlternating && fileIndex % 2 === 1 ? 180 : 0
        if (shouldRaster) {
          const { document } = await openPdf(item.file, item.password)
          let lastWidth = 595.28, lastHeight = 841.89
          for (let pageIndex = 0; pageIndex < document.numPages; pageIndex += 1) {
            if (cancelRef.current) { await document.destroy(); throw new Error('Cancelled by user.') }
            if (item.removedPages.includes(pageIndex)) continue
            const pageRotation = ((item.rotations[pageIndex] || 0) + rotation) % 360
            const rendered = await renderPage(document, pageIndex + 1, dpi / 72, pageRotation, quality / 100)
            lastWidth = rendered.width; lastHeight = rendered.height
            const raw = atob(rendered.image.split(',')[1])
            const jpg = new Uint8Array(raw.length)
            for (let i = 0; i < raw.length; i += 1) jpg[i] = raw.charCodeAt(i)
            const image = await output.embedJpg(jpg)
            const page = output.addPage([lastWidth, lastHeight])
            page.drawImage(image, { x: 0, y: 0, width: lastWidth, height: lastHeight })
            processed += 1
            const elapsedSeconds = (Date.now() - started) / 1000
            setProgress(total ? Math.round(processed / total * 100) : 100)
            setElapsed(elapsedSeconds)
            setStatus(`Rasterizing ${item.file.name} · page ${pageIndex + 1}/${item.pageCount} · ETA ${formatTime((total - processed) / Math.max(processed / Math.max(elapsedSeconds, 0.001), 0.001))}`)
          }
          if (addBlank && (item.pageCount - item.removedPages.length) % 2 === 1) { output.addPage([lastWidth, lastHeight]); processed += 1 }
          await document.destroy()
        } else {
          const source = await PDFDocument.load(bytes)
          const indexes = Array.from({ length: source.getPageCount() }, (_, index) => index).filter(index => !item.removedPages.includes(index))
          let lastWidth = 595.28
          let lastHeight = 841.89
          for (const originalIndex of indexes) {
            if (cancelRef.current) throw new Error('Cancelled by user.')
            const [page] = await output.copyPages(source, [originalIndex])
            const extraRotation = ((item.rotations[originalIndex] || 0) + rotation) % 360
            if (extraRotation) page.setRotation(degrees((page.getRotation().angle + extraRotation) % 360))
            lastWidth = page.getWidth()
            lastHeight = page.getHeight()
            output.addPage(page)
            processed += 1
            const elapsedSeconds = (Date.now() - started) / 1000
            const speed = processed / Math.max(elapsedSeconds, 0.001)
            setProgress(total ? Math.round(processed / total * 100) : 100)
            setElapsed(elapsedSeconds)
            setStatus(`Merging ${item.file.name} · page ${processed}/${total} · ${speed.toFixed(1)} pages/s · ETA ${formatTime((total - processed) / Math.max(speed, 0.001))}`)
          }
          if (addBlank && indexes.length % 2 === 1) { output.addPage([lastWidth, lastHeight]); processed += 1 }
        }
        if (embedOriginals) {
          try { await output.attach(bytes, item.file.name, { mimeType: 'application/pdf' }) }
          catch (error) { errors.push(`Attachment failed for ${item.file.name}: ${String(error)}`) }
        }
        } catch (error) {
          if (cancelRef.current) throw error
          const detail = error instanceof Error ? error.message : String(error)
          errors.push(`${item.file.name}: ${detail}`)
          log(`Skipped ${item.file.name}: ${detail}`)
        }
      }
      if (cancelRef.current) throw new Error('Cancelled by user.')
      if (processed === 0) throw new Error('No PDF pages were successfully merged. Check the error log.')
      const resultBytes = await output.save({ useObjectStreams: false })
      const bridge = getBridge()
      if (!bridge?.saveBookletPdf) throw new Error('PDF save dialog is not available in this app build.')
      const saved = await bridge.saveBookletPdf({
        bytes: resultBytes, defaultName: 'Merged.pdf', openAfterSave: true,
      })
      if (!saved.ok) {
        if (saved.canceled) setStatus('Save cancelled. The merged PDF was not written.')
        else throw new Error(saved.error || 'Unable to save merged PDF.')
      } else {
        setLastOutput(saved.filePath || '')
        setStatus(`Merged ${queue.length} PDF file(s) into ${processed} page(s) in ${formatTime((Date.now() - started) / 1000)}.`)
        log(`Merge complete: ${saved.filePath || 'PDF saved'}`)
      }
      if (errors.length) {
        const blob = new Blob([errors.join('\n')], { type: 'text/plain' })
        const url = URL.createObjectURL(blob)
        const anchor = window.document.createElement('a')
        anchor.href = url; anchor.download = 'error_log.txt'; anchor.click()
        URL.revokeObjectURL(url)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setStatus(message.includes('Cancelled') ? 'Merge cancelled.' : `Merge failed: ${message}`)
      log(`Merge failed: ${message}`)
      const report = [...errors, message].join('\n')
      const blob = new Blob([report], { type: 'text/plain' })
      const url = URL.createObjectURL(blob)
      const anchor = window.document.createElement('a')
      anchor.href = url; anchor.download = 'error_log.txt'; anchor.click()
      URL.revokeObjectURL(url)
    } finally {
      setBusy(false); cancelRef.current = false; setProgress(0)
    }
  }

  return (
    <section className="pdf-merge">
      <header className="pdf-merge-header">
        <div><span className="pdf-merge-eyebrow">POLAROID · DOCUMENT TOOLS</span><h1>PDF Merge</h1><p>Combine, inspect and prepare PDF files for print.</p></div>
        <button className="pdf-merge-close" disabled={busy} onClick={onClose}>✕ Close</button>
      </header>
      <div className="pdf-merge-toolbar">
        <button onClick={() => filesInput.current?.click()} disabled={busy}>＋ Add PDFs</button>
        <button onClick={() => folderInput.current?.click()} disabled={busy}>▣ Add Folder</button>
        <button className={viewMode === 'thumbnails' ? 'active' : ''} onClick={() => setViewMode('thumbnails')}>▦ Thumbnails</button>
        <button className={viewMode === 'list' ? 'active' : ''} onClick={() => setViewMode('list')}>≡ List</button>
        <button onClick={() => saveQueue(true)} disabled={!queue.length || busy}>Save Queue</button>
        <button onClick={() => queueInput.current?.click()} disabled={busy}>Load Queue</button>
        <button onClick={() => saveQueue(false)} disabled={!queue.length || busy}>Export Queue (no passwords)</button>
        <button onClick={() => setShowLog(value => !value)}>Log</button>
        <span className="pdf-merge-count">{queue.length} files · {totalPages} output pages</span>
        <input ref={filesInput} type="file" accept="application/pdf,.pdf" multiple hidden onChange={event => { void addFiles(Array.from(event.target.files || [])); event.target.value = '' }} />
        <input ref={folderInput} type="file" accept="application/pdf,.pdf" multiple hidden onChange={event => { void addFiles(Array.from(event.target.files || [])); event.target.value = '' }} />
        <input ref={queueInput} type="file" accept=".json,application/json" hidden onChange={event => { void loadQueue(event.target.files?.[0]); }} />
      </div>
      <div className={`pdf-merge-workspace ${dragging ? 'is-dragging' : ''}`}
        onDragOver={event => { event.preventDefault(); setDragging(true) }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false) }}
        onDrop={handleDrop}>
        <aside className="pdf-merge-queue">
          <div className="pdf-merge-panel-title"><strong>PDF Queue</strong><span>{queue.length} files</span></div>
          {queue.length === 0 ? <div className="pdf-merge-empty"><strong>Drop PDF files here</strong><span>or use Add PDFs / Add Folder</span></div> : queue.map((item, index) => (
            <article key={item.id} draggable={!busy} onDragStart={event => { draggedQueueId.current = item.id; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', item.id) }} onDragOver={event => { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move' }} onDrop={event => { event.preventDefault(); event.stopPropagation(); if (draggedQueueId.current) reorderFile(draggedQueueId.current, item.id); draggedQueueId.current = null }} onDragEnd={() => { draggedQueueId.current = null }} className={`pdf-merge-file ${viewMode === 'thumbnails' ? 'thumbnail-view' : 'list-view'} ${selectedId === item.id ? 'selected' : ''}`}>
              <label className="pdf-merge-select"><input type="checkbox" aria-label={`Select ${item.file.name} for password actions`} checked={checkedIds.includes(item.id)} onChange={event => setCheckedIds(current => event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))} /></label>
              <button className="pdf-merge-file-main" onClick={() => setSelectedId(item.id)}>
                <img src={item.thumbnail} alt="" />
                <span><strong title={item.file.name}>{item.file.name}</strong><small>{item.pageCount} pages · {formatBytes(item.file.size)}{item.signed ? ' · Signature' : ''}</small></span>
              </button>
              <div className="pdf-merge-file-actions">
                <button title="Move up" disabled={index === 0 || busy} onClick={() => moveFile(item.id, -1)}>↑</button>
                <button title="Move down" disabled={index === queue.length - 1 || busy} onClick={() => moveFile(item.id, 1)}>↓</button>
                <button title="Remove" disabled={busy} onClick={() => removeFile(item.id)}>×</button>
              </div>
            </article>
          ))}
          <div className="pdf-merge-queue-footer">
            <button disabled={!queue.length || busy} onClick={() => { setQueue([]); setSelectedId(null); setCheckedIds([]); setStatus('Queue cleared.') }}>Clear Queue</button>
            <label><input type="checkbox" checked={recursive} onChange={event => setRecursive(event.target.checked)} /> Scan subfolders</label>
          </div>
          <div className="pdf-merge-password-actions">
            <button disabled={(!selected && !checkedIds.length) || busy} onClick={async () => {
              const target = queue.find(item => item.id === (checkedIds[0] || selected?.id))
              if (!target) return
              const entered = window.prompt('Password for ' + target.file.name + ':', target.password)
              if (entered === null) return
              try { const auth = await getPassword(target.file, entered); setQueue(current => current.map(item => item.id === target.id ? { ...item, password: auth.password, passwordProtected: auth.protected } : item)); setStatus('Password updated for ' + target.file.name) }
              catch (error) { setStatus(error instanceof Error ? error.message : String(error)) }
            }}>Edit Password</button>
            <button disabled={(!selected && !checkedIds.length) || busy} onClick={() => {
              const targets = checkedIds.length ? checkedIds : selected ? [selected.id] : []
              setQueue(current => current.map(item => targets.includes(item.id) ? { ...item, password: '' } : item))
              setStatus('Stored passwords cleared for ' + targets.length + ' selected PDF(s).')
            }}>Remove Password</button>
            <button disabled={(!selected && !checkedIds.length) || busy} onClick={() => {
              const entered = window.prompt('Apply this password to the selected PDFs:')
              if (entered === null) return
              const targets = checkedIds.length ? checkedIds : selected ? [selected.id] : []
              setQueue(current => current.map(item => targets.includes(item.id) ? { ...item, password: entered } : item))
              setStatus('Password applied to ' + targets.length + ' selected PDF(s).')
            }}>Set Password for Selected</button>
          </div>
        </aside>
        <main className="pdf-merge-preview">
          <div className="pdf-merge-panel-title"><strong>{selected ? selected.file.name : 'Page Preview'}</strong><span>{selected ? `${selected.pageCount} pages · ${selected.removedPages.length} marked for deletion` : 'Select a PDF to preview pages'}</span></div>
          {previewBusy ? <div className="pdf-merge-empty">Rendering PDF pages…</div> : selected ? (
            <div className="pdf-merge-pages">
              {previewPages.map(page => {
                const removed = selected.removedPages.includes(page.index)
                return <article key={page.index} className={`pdf-merge-page ${removed ? 'removed' : ''}`}>
                  <img src={page.image} alt={`Page ${page.index + 1}`} />
                  <div><strong>Page {page.index + 1}</strong>{removed ? <small>Marked for deletion</small> : null}</div>
                  <footer>
                    <button disabled={busy} title="Rotate page 90°" onClick={() => updatePage(selected.id, page.index, 'rotate')}>↻</button>
                    <button disabled={busy} title={removed ? 'Restore page' : 'Delete page'} onClick={() => updatePage(selected.id, page.index, 'delete')}>{removed ? 'Restore' : 'Delete'}</button>
                    <button disabled={busy || removed} title="Save this page as a PDF" onClick={() => void savePage(selected, page.index)}>Save</button>
                  </footer>
                </article>
              })}
            </div>
          ) : <div className="pdf-merge-empty">Page thumbnails and page actions appear here.</div>}
        </main>
        <aside className="pdf-merge-options">
          <div className="pdf-merge-panel-title"><strong>Processing Options</strong></div>
          <label className="pdf-merge-check"><input type="checkbox" checked={autoRasterSigned} onChange={event => setAutoRasterSigned(event.target.checked)} /> <span><strong>Auto-detect digitally signed PDFs</strong><small>Rasterize detected signed PDFs to preserve their visible appearance. Encrypted PDFs are also rasterized for password-safe processing. Cryptographic signature validity is not retained.</small></span></label>
          <label className="pdf-merge-check"><input type="checkbox" checked={forceRaster} onChange={event => setForceRaster(event.target.checked)} /> <span><strong>Always rasterize</strong><small>Flatten every page into an image.</small></span></label>
          <label className="pdf-merge-field">Merge mode<select value={mode} onChange={event => setMode(event.target.value as MergeMode)}><option value="native">Native (keep PDF pages)</option><option value="raster">Rasterize (flatten pages)</option></select></label>
          <label className="pdf-merge-field">Raster DPI<select value={dpi} onChange={event => setDpi(Number(event.target.value))}><option value={300}>300 DPI</option><option value={600}>600 DPI</option></select></label>
          <label className="pdf-merge-field">JPEG quality <output>{quality}</output><input type="range" min="50" max="100" value={quality} onChange={event => setQuality(Number(event.target.value))} /></label>
          <label className="pdf-merge-check"><input type="checkbox" checked={addBlank} onChange={event => setAddBlank(event.target.checked)} /> <span><strong>Add blank page if odd</strong><small>Keep each source file aligned for duplex printing.</small></span></label>
          <label className="pdf-merge-check"><input type="checkbox" checked={rotateAlternating} onChange={event => setRotateAlternating(event.target.checked)} /> <span><strong>Rotate alternating files 180°</strong><small>Rotate every second source PDF.</small></span></label>
          <label className="pdf-merge-check"><input type="checkbox" checked={embedOriginals} onChange={event => setEmbedOriginals(event.target.checked)} /> <span><strong>Embed originals as attachments</strong><small>Attach each original PDF to the merged file.</small></span></label>
        </aside>
      </div>
      {showLog ? <div className="pdf-merge-log">{logs.map((line, index) => <div key={index}>{line}</div>)}</div> : null}
      <footer className="pdf-merge-footer">
        <div className="pdf-merge-progress"><div><span>{status}</span><span>{elapsed ? formatTime(elapsed) : ''}</span></div><div className="pdf-merge-progress-track"><i style={{ width: `${progress}%` }} /></div>{lastOutput ? <small>{lastOutput}</small> : null}</div>
        <button className="pdf-merge-cancel" disabled={!busy} onClick={() => { cancelRef.current = true }}>Cancel</button>
        <button className="pdf-merge-combine" disabled={!queue.length || busy} onClick={() => void combine()}>{busy ? 'Combining…' : 'Combine PDFs'}</button>
      </footer>
    </section>
  )
}
