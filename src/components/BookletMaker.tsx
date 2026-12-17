import { useEffect, useMemo, useRef, useState } from 'react'
import { PDFDocument, degrees } from 'pdf-lib'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import { getBridge } from '../lib/bridge'
import './BookletMaker.css'

;(pdfjsLib as unknown as { GlobalWorkerOptions: { workerSrc: string } }).GlobalWorkerOptions.workerSrc =
  new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString()

type PreviewPage = { number: number; image: string }
type SheetPair = { front: [number, number]; back: [number, number] }
type PaperSize = 'A4' | 'A3'

const POINTS: Record<PaperSize, [number, number]> = {
  A4: [841.8898, 595.2756],
  A3: [1190.551, 841.8898],
}

function getSheetPairs(pageCount: number): { paddedCount: number; pairs: SheetPair[] } {
  const paddedCount = Math.ceil(pageCount / 4) * 4
  const pairs: SheetPair[] = []
  for (let sheet = 0; sheet < paddedCount / 4; sheet++) {
    const first = sheet * 2
    const last = paddedCount - 1 - sheet * 2
    pairs.push({
      front: [last, first],
      back: [first + 1, last - 1],
    })
  }
  return { paddedCount, pairs }
}

type FitMode = 'contain' | 'cover'
type FitPosition = 'left' | 'right' | 'center'

function fitPage(
  width: number,
  height: number,
  x: number,
  y: number,
  boxWidth: number,
  boxHeight: number,
  { mode = 'contain', position = 'center' }: { mode?: FitMode; position?: FitPosition } = {},
) {
  const scale = mode === 'cover' ? Math.max(boxWidth / width, boxHeight / height) : Math.min(boxWidth / width, boxHeight / height)
  const drawWidth = width * scale
  const drawHeight = height * scale
  const drawY = y + (boxHeight - drawHeight) / 2
  let drawX: number
  if (position === 'left') drawX = x + boxWidth - drawWidth
  else if (position === 'right') drawX = x
  else drawX = x + (boxWidth - drawWidth) / 2
  return { x: drawX, y: drawY, width: drawWidth, height: drawHeight }
}

export function BookletMaker({ onClose }: { onClose: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const turnTimerRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)
  const [sourceBytes, setSourceBytes] = useState<Uint8Array | null>(null)
  const [fileName, setFileName] = useState('')
  const [pageCount, setPageCount] = useState(0)
  const [previews, setPreviews] = useState<PreviewPage[]>([])
  const [pageSourceIndexes, setPageSourceIndexes] = useState<Array<number | null>>([])
  const [draggedPageIndex, setDraggedPageIndex] = useState<number | null>(null)
  const [paperSize, setPaperSize] = useState<PaperSize>('A4')
  const [edgeToEdge, setEdgeToEdge] = useState(false)
  const [rotateBackSides, setRotateBackSides] = useState(false)
  const [separateSidePdfs, setSeparateSidePdfs] = useState(false)
  const [activeTab, setActiveTab] = useState<'book' | 'sheets'>('book')
  const [spread, setSpread] = useState(0)
  const [sheetIndex, setSheetIndex] = useState(0)
  const [turning, setTurning] = useState(false)
  const [turnActive, setTurnActive] = useState(false)
  const [turnDirection, setTurnDirection] = useState<-1 | 1>(1)
  const [busy, setBusy] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [importProgress, setImportProgress] = useState<number | null>(null)
  const [status, setStatus] = useState('Import a PDF to create a saddle-stitched booklet.')

  const { paddedCount, pairs } = useMemo(() => getSheetPairs(pageCount), [pageCount])
  const spreadCount = pageCount <= 1 ? 1 : 2 + Math.ceil(Math.max(0, pageCount - 2) / 2)

  const getSpreadPages = (spreadIndex: number): { left: number | null; right: number | null } => {
    if (spreadIndex === 0) return { left: null, right: pageCount > 0 ? 0 : null }
    if (spreadIndex === spreadCount - 1) return { left: pageCount - 1, right: null }
    const leftIndex = 1 + (spreadIndex - 1) * 2
    const rightIndex = leftIndex + 1
    return { left: leftIndex < pageCount - 1 ? leftIndex : null, right: rightIndex < pageCount - 1 ? rightIndex : null }
  }

  useEffect(() => {
    return () => {
      if (turnTimerRef.current !== null) window.clearTimeout(turnTimerRef.current)
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)
    }
  }, [])

  const importPdf = async (file?: File) => {
    if (!file) return
    if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
      setStatus('Please select a PDF file.')
      return
    }
    setBusy(true)
    setIsImporting(true)
    setImportProgress(null)
    setStatus('Reading PDF and preparing page previews…')
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const loading = pdfjsLib.getDocument({ data: bytes.slice(), useSystemFonts: true })
      const pdfDocument = await loading.promise
      const nextPreviews: PreviewPage[] = []
      setImportProgress(0)
      for (let number = 1; number <= pdfDocument.numPages; number++) {
        const page = await pdfDocument.getPage(number)
        const viewport = page.getViewport({ scale: 0.42 })
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(viewport.width))
        canvas.height = Math.max(1, Math.round(viewport.height))
        const context = canvas.getContext('2d')
        if (!context) throw new Error('Unable to create the PDF preview.')
        await page.render({ canvasContext: context, viewport }).promise
        nextPreviews.push({ number, image: canvas.toDataURL('image/jpeg', 0.82) })
        setImportProgress(Math.round((number / pdfDocument.numPages) * 100))
        canvas.width = 0
        canvas.height = 0
      }
      await pdfDocument.destroy()
      setPreviews(nextPreviews)
      setPageSourceIndexes(nextPreviews.map((_, index) => index))
      setSourceBytes(bytes)
      setFileName(file.name)
      setPageCount(nextPreviews.length)
      setSpread(0)
      setSheetIndex(0)
      setTurning(false)
      setTurnActive(false)
      setActiveTab('book')
      setStatus(
        `${nextPreviews.length} PDF pages imported. ${Math.ceil(nextPreviews.length / 4) * 4} pages will be imposed across ${Math.ceil(nextPreviews.length / 4)} sheet(s).`,
      )
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to read this PDF.')
    } finally {
      setBusy(false)
      setIsImporting(false)
      setImportProgress(null)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  const insertBlankPage = (index: number) => {
    setPreviews(current => {
      const next = [...current]
      next.splice(index, 0, { number: 0, image: '' })
      return next
    })
    setPageCount(current => current + 1)
    setPageSourceIndexes(current => {
      const next = [...current]
      next.splice(index, 0, null)
      return next
    })
    setSpread(0)
    setSheetIndex(0)
    setStatus('Blank page inserted. Booklet imposition and previews have been recalculated.')
  }

  const removePage = (index: number) => {
    setPreviews(current => {
      const next = [...current]
      next.splice(index, 1)
      return next
    })
    setPageCount(current => Math.max(0, current - 1))
    setPageSourceIndexes(current => {
      const next = [...current]
      next.splice(index, 1)
      return next
    })
    setSpread(0)
    setSheetIndex(0)
    setStatus('Page removed from the booklet sequence. Original PDF content remains unchanged.')
  }

  const movePage = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= pageCount || to >= pageCount) return
    setPreviews(current => {
      const next = [...current]
      const [item] = next.splice(from, 1)
      next.splice(to, 0, item)
      return next
    })
    setPageSourceIndexes(current => {
      const next = [...current]
      const [item] = next.splice(from, 1)
      next.splice(to, 0, item)
      return next
    })
    setSpread(0)
    setSheetIndex(0)
    setStatus('Page order updated. Booklet imposition and previews have been recalculated.')
  }

  const buildBookletPdf = async (sideSelection: 'all' | 'front' | 'back' = 'all') => {
    if (!sourceBytes || !pageCount) throw new Error('Import a PDF first.')
    const output = await PDFDocument.create()
    const [sheetWidth, sheetHeight] = POINTS[paperSize]
    const halfWidth = sheetWidth / 2
    const contentWidth = halfWidth
    const { pairs: sheetPairs } = getSheetPairs(pageCount)
    const indices = [...new Set(pageSourceIndexes.filter((index): index is number => index !== null))]
    const embeddedPages = await output.embedPdf(sourceBytes, indices)
    const embeddedBySourceIndex = new Map(indices.map((sourceIndex, index) => [sourceIndex, embeddedPages[index]]))

    for (const pair of sheetPairs) {
      const outputSides = [{ pages: pair.front, side: 'front' as const }, { pages: pair.back, side: 'back' as const }]
        .filter(item => sideSelection === 'all' || item.side === sideSelection)
      for (const outputSide of outputSides) {
        const sheet = output.addPage([sheetWidth, sheetHeight])
        const side = outputSide.pages
        side.forEach((sourceIndex, position) => {
          if (sourceIndex < 0 || sourceIndex >= pageCount) return
          const originalSourceIndex = pageSourceIndexes[sourceIndex]
          if (originalSourceIndex === null || originalSourceIndex === undefined) return
          const page = embeddedBySourceIndex.get(originalSourceIndex)
          if (!page) return
          const x = position === 0 ? 0 : halfWidth
          const box = fitPage(page.width, page.height, x, 0, contentWidth, sheetHeight, {
            mode: edgeToEdge ? 'cover' : 'contain',
            position: position === 0 ? 'left' : 'right',
          })
          sheet.drawPage(page, box)
        })
        if (rotateBackSides && outputSide.side === 'back') sheet.setRotation(degrees(180))
      }
    }
    output.setTitle(`${fileName.replace(/\.pdf$/i, '')} - Booklet`)
    output.setSubject('Saddle-stitched booklet imposition')
    output.setCreator('Polaroid Booklet Maker')
    return await output.save({ useObjectStreams: true })
  }

  const exportPdf = async (openAfterSave: boolean) => {
    if (!sourceBytes || busy) return
    setBusy(true)
    setStatus(openAfterSave ? 'Preparing booklet for printing…' : 'Creating high-quality imposed PDF…')
    try {
      const bridge = getBridge()
      if (!bridge?.saveBookletPdf) throw new Error('Booklet PDF saving is not available. Update the app bridge first.')
      const baseName = fileName.replace(/\.pdf$/i, '') || 'Booklet'
      const bytes = await buildBookletPdf(separateSidePdfs ? 'front' : 'all')
      const additionalFiles = separateSidePdfs
        ? [{
            fileName: `${baseName}-back.pdf`,
            bytes: (await buildBookletPdf('back')).slice().buffer as ArrayBuffer,
          }]
        : undefined
      const result = await bridge.saveBookletPdf({
        bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        defaultName: `${baseName}${separateSidePdfs ? '-front' : ''}-booklet.pdf`,
        openAfterSave,
        additionalFiles,
      })
      if (!result.ok && !result.canceled) throw new Error(result.error || 'Unable to save the booklet PDF.')
      if (result.ok) {
        setStatus(
          openAfterSave
            ? separateSidePdfs
              ? 'Front-side PDF opened. The separate back-side PDF is saved in the same folder.'
              : 'Booklet PDF opened in your default PDF viewer. Print it using duplex, flip on short edge.'
            : separateSidePdfs
              ? `Front and back PDFs saved in the selected folder: ${result.filePath || ''}`
              : `High-quality booklet PDF saved: ${result.filePath || ''}`,
        )
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to create the booklet PDF.')
    } finally {
      setBusy(false)
    }
  }

  const turnPage = (direction: -1 | 1) => {
    if (turning) return
    const targetSpread = Math.max(0, Math.min(spreadCount - 1, spread + direction))
    if (targetSpread === spread) return

    if (turnTimerRef.current !== null) window.clearTimeout(turnTimerRef.current)
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)

    setTurnDirection(direction)
    setTurning(true)
    setTurnActive(false)

    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = window.requestAnimationFrame(() => {
        setTurnActive(true)
      })
    })

    turnTimerRef.current = window.setTimeout(() => {
      setSpread(targetSpread)
      setTurning(false)
      setTurnActive(false)
      turnTimerRef.current = null
    }, 260)
  }

  const { left: leftPageIndex, right: rightPageIndex } = getSpreadPages(spread)
  const leftPreview = leftPageIndex !== null ? previews[leftPageIndex] : null
  const rightPreview = rightPageIndex !== null ? previews[rightPageIndex] : null

  const nextSpread = Math.min(spreadCount - 1, spread + 1)
  const prevSpread = Math.max(0, spread - 1)
  const { left: nextLeftIndex, right: nextRightIndex } = getSpreadPages(nextSpread)
  const { left: prevLeftIndex, right: prevRightIndex } = getSpreadPages(prevSpread)

  // Underlay pages revealed beneath the turning leaf during the flip
  const underlayLeftPreview =
    turning && turnDirection === -1
      ? prevLeftIndex !== null
        ? previews[prevLeftIndex]
        : null
      : leftPreview

  const underlayRightPreview =
    turning && turnDirection === 1
      ? nextRightIndex !== null
        ? previews[nextRightIndex]
        : null
      : rightPreview

  const turnFront = turnDirection === 1 ? rightPreview : leftPreview
  const turnBackIndex = turnDirection === 1 ? nextLeftIndex : prevRightIndex
  const turnBack = turnBackIndex !== null ? previews[turnBackIndex] : null

  const sheetPreview = pairs[sheetIndex]
  const finishedSize = paperSize === 'A4' ? 'A5' : 'A4'

  return (
    <div className="booklet-maker">
      <header className="booklet-header">
        <div>
          <strong>Booklet Maker</strong>
          <small>Saddle stitch · PDF imposition · {paperSize} → {finishedSize}</small>
        </div>
        <div className="booklet-header-actions">
          <button onClick={() => inputRef.current?.click()} disabled={busy}>Import PDF</button>
          <button className="booklet-close" onClick={onClose}>Close workspace</button>
        </div>
      </header>
      <input
        ref={inputRef}
        type="file"
        accept="application/pdf,.pdf"
        hidden
        onChange={event => void importPdf(event.target.files?.[0])}
      />
      <div className="booklet-toolbar">
        <label>
          Print sheet
          <select value={paperSize} onChange={event => setPaperSize(event.target.value as PaperSize)}>
            <option value="A4">A4 landscape (A5 booklet)</option>
            <option value="A3">A3 landscape (A4 booklet)</option>
          </select>
        </label>
        <label className="booklet-check">
          <input type="checkbox" checked={edgeToEdge} onChange={event => setEdgeToEdge(event.target.checked)} />
          Edge-to-edge pages (trim outer edges after print)
        </label>
        <span className="booklet-file-name">{fileName || 'No PDF selected'}</span>
      </div>
      <nav className="booklet-tabs">
        <button
          className={activeTab === 'book' ? 'active' : ''}
          onClick={() => {
            setSpread(0)
            setActiveTab('book')
          }}
        >
          3D Book Preview
        </button>
        <button
          className={activeTab === 'sheets' ? 'active' : ''}
          onClick={() => {
            setSheetIndex(0)
            setActiveTab('sheets')
          }}
        >
          Print Sheet Preview
        </button>
      </nav>
      <main className={`booklet-workspace${pageCount ? ' booklet-workspace-editing' : ''}`}>
        {pageCount > 0 && (
          <aside className="booklet-page-rail">
            <div className="booklet-page-rail-heading">
              <strong>PDF pages</strong>
              <button onClick={() => insertBlankPage(pageCount)} disabled={busy}>＋ Blank page</button>
            </div>
            <div className="booklet-page-carousel">
              {previews.map((preview, index) => (
                <div className="booklet-page-carousel-item" key={`${pageSourceIndexes[index] ?? 'blank'}-${index}`}>
                  <button className="booklet-insert-page" onClick={() => insertBlankPage(index)} disabled={busy} title={`Insert blank page before position ${index + 1}`}>＋ Insert blank page here</button>
                  <div
                    className={`booklet-page-thumb${draggedPageIndex === index ? ' dragging' : ''}${pageSourceIndexes[index] === null ? ' blank' : ''}`}
                    draggable={!busy}
                    onDragStart={() => setDraggedPageIndex(index)}
                    onDragOver={event => event.preventDefault()}
                    onDrop={event => {
                      event.preventDefault()
                      if (draggedPageIndex !== null) movePage(draggedPageIndex, index)
                      setDraggedPageIndex(null)
                    }}
                    onDragEnd={() => setDraggedPageIndex(null)}
                    title="Drag to rearrange pages"
                  >
                    {preview.image ? <img src={preview.image} alt={pageSourceIndexes[index] === null ? 'Blank page' : `Original PDF page ${preview.number}`} /> : <span>Blank</span>}
                    <strong>{index + 1}</strong>
                    <button className="booklet-remove-page" onClick={() => removePage(index)} disabled={busy} title="Remove this page">×</button>
                  </div>
                  <button className="booklet-insert-page" onClick={() => insertBlankPage(index + 1)} disabled={busy} title={`Insert blank page after position ${index + 1}`}>＋ Insert blank page here</button>
                </div>
              ))}
            </div>
            <small>Drag thumbnails to rearrange. Blank pages are included in the exported booklet.</small>
          </aside>
        )}
        {!pageCount ? (
          <button className="booklet-empty" onClick={() => inputRef.current?.click()} disabled={busy}>
            <span>＋</span>
            <strong>Import a PDF</strong>
            <small>Your pages will be arranged automatically for saddle stitching.</small>
          </button>
        ) : activeTab === 'book' ? (
          <section className="booklet-book-panel">
            <div className="booklet-book-stage">
              <div className={`booklet-book ${turnActive ? 'turning' : ''}${spreadCount === 1 || spread === 0 || spread === spreadCount - 1 ? ` booklet-book-single ${spread === 0 ? 'booklet-book-front' : 'booklet-book-back'}` : ''}`}>
                <div className="booklet-cover-edge" />
                <div className="booklet-spine" />
                <div className="booklet-page booklet-left">
                  {underlayLeftPreview?.image ? (
                    <img src={underlayLeftPreview.image} alt={`Page ${underlayLeftPreview.number}`} />
                  ) : (
                    <span>{leftPageIndex !== null ? 'Blank page' : 'Inside cover'}</span>
                  )}
                </div>
                <div className="booklet-page booklet-right">
                  {underlayRightPreview?.image ? (
                    <img src={underlayRightPreview.image} alt={`Page ${underlayRightPreview.number}`} />
                  ) : (
                    <span>Blank page</span>
                  )}
                </div>

                {turning && turnFront && (
                  <div className={`booklet-turn-leaf ${turnDirection === 1 ? 'forward' : 'backward'}`}>
                    {turnFront.image && <img src={turnFront.image} alt="Turning page" />}
                    <div className="booklet-turn-back">
                      {turnBack?.image && <img src={turnBack.image} alt="Reverse of turning page" />}
                    </div>
                  </div>
                )}
                <div className="booklet-page-thickness" />
              </div>
            </div>
            <div className="booklet-page-controls">
              <button onClick={() => turnPage(-1)} disabled={spread === 0 || turning}>‹ Previous</button>
              <span>
                {leftPageIndex !== null && rightPageIndex !== null
                  ? `Pages ${leftPageIndex + 1}–${rightPageIndex + 1}`
                  : leftPageIndex !== null
                    ? `Back cover · Page ${leftPageIndex + 1}`
                    : rightPageIndex !== null
                      ? `Front cover · Page ${rightPageIndex + 1}`
                      : ''}{' '}
                of {pageCount}
              </span>
              <button onClick={() => turnPage(1)} disabled={spread >= spreadCount - 1 || turning}>Next ›</button>
            </div>
            <small className="booklet-hint">
              Drag-style page turning is simulated with a physical-book animation. This preview is for appearance; print output uses the original PDF page content.
            </small>
          </section>
        ) : (
          <section className="booklet-sheet-panel">
            <div className="booklet-sheet-info">
              <strong>Sheet {sheetIndex + 1} of {pairs.length}</strong>
              <span>Landscape {paperSize} · Front and back · Fold at center</span>
            </div>
            <div className={`booklet-sheet${edgeToEdge ? ' booklet-edge-to-edge' : ''}`} key={sheetIndex}>
              {(['front', 'back'] as const).map(side => (
                <div className="booklet-sheet-side" key={side}>
                  <strong>{side.toUpperCase()}</strong>
                  <div className="booklet-sheet-pages">
                    {(sheetPreview?.[side] ?? [-1, -1]).map((pageNumber, position) => (
                      <div className="booklet-sheet-page" key={position}>
                        {pageNumber >= 0 && pageNumber < pageCount && previews[pageNumber]?.image ? (
                          <img src={previews[pageNumber]?.image} alt={`Page ${pageNumber + 1}`} />
                        ) : (
                          <span>Blank</span>
                        )}
                        <small>{pageNumber >= 0 && pageNumber < pageCount ? (pageSourceIndexes[pageNumber] === null ? 'Blank page' : `Page ${pageNumber + 1}`) : 'Blank page'}</small>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div className="booklet-page-controls">
              <button onClick={() => setSheetIndex(value => Math.max(0, value - 1))} disabled={sheetIndex === 0}>‹ Previous sheet</button>
              <span>Sheet {sheetIndex + 1} / {pairs.length}</span>
              <button onClick={() => setSheetIndex(value => Math.min(pairs.length - 1, value + 1))} disabled={sheetIndex >= pairs.length - 1}>Next sheet ›</button>
            </div>
          </section>
        )}
        <aside className="booklet-summary">
          <h3>Booklet details</h3>
          <div><span>Original pages</span><strong>{pageCount}</strong></div>
          <div><span>Pages after padding</span><strong>{paddedCount}</strong></div>
          <div><span>Physical sheets</span><strong>{pairs.length}</strong></div>
          <div><span>Finished size</span><strong>{finishedSize}</strong></div>
          <p>
            Print double-sided, flip on the short edge, then fold the sheets in half and staple along the crease. For printers without duplex, print front sides first and then re-feed the stack for the backs.
          </p>
        </aside>
      </main>
      <footer className="booklet-footer">
        {isImporting ? (
          <div className="booklet-progress" role="status" aria-label="PDF import progress">
            <small>{importProgress === null ? 'Reading PDF…' : `Importing pages… ${importProgress}%`}</small>
            <div className="booklet-progress-track">
              <div
                className={`booklet-progress-fill${importProgress === null ? ' indeterminate' : ''}`}
                style={importProgress === null ? undefined : { width: `${importProgress}%` }}
              />
            </div>
          </div>
        ) : (
          <span role="status">{busy ? 'Working…' : status}</span>
        )}
        <div className="booklet-export-options">
          <label className="booklet-export-switch">
            <input type="checkbox" checked={rotateBackSides} onChange={event => setRotateBackSides(event.target.checked)} disabled={busy} />
            Rotate back sides 180°
          </label>
          <label className="booklet-export-switch">
            <input type="checkbox" checked={separateSidePdfs} onChange={event => setSeparateSidePdfs(event.target.checked)} disabled={busy} />
            Save front/back separately
          </label>
          <button disabled={!pageCount || busy} onClick={() => void exportPdf(false)}>Export high-quality PDF</button>
          <button className="booklet-print" disabled={!pageCount || busy} onClick={() => void exportPdf(true)}>Print booklet</button>
        </div>
      </footer>
    </div>
  )
}

export default BookletMaker
