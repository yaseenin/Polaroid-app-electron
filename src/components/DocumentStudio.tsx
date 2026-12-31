import { useEffect, useRef, useState, type DragEvent, type PointerEvent } from 'react'
import { correctDocumentPerspective, detectDocumentCorners, enhanceDocumentImage, rotateDocumentImage, type DocumentCorner, type DocumentEnhancement } from '../lib/documentProcessing'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import './DocumentStudio.css'
import { ProgressBar } from './ProgressBar'
import { getBridge } from '../lib/bridge'
import { PDFMerge } from './PDFMerge'

;(pdfjsLib as unknown as { GlobalWorkerOptions: { workerSrc: string } }).GlobalWorkerOptions.workerSrc =
  new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString()

const enhancementModes: DocumentEnhancement[] = ['deskew', 'shadows', 'contrast', 'denoise', 'darken-text', 'grayscale', 'blackwhite']
const enhancementLabels: Record<DocumentEnhancement, string> = { deskew: 'Deskew', shadows: 'Reduce shadows', contrast: 'Improve contrast', denoise: 'Remove noise', 'darken-text': 'Darken light text', grayscale: 'Grayscale', blackwhite: 'Black & white' }
const defaultEnhancements: Record<DocumentEnhancement, boolean> = { deskew: true, shadows: false, contrast: false, denoise: false, grayscale: false, blackwhite: false }
const enhancementPresets: Record<string, DocumentEnhancement[]> = {
  'crisp-color': ['deskew', 'shadows', 'contrast'],
  'soft-copy': ['deskew', 'shadows', 'denoise'],
  'vivid-id': ['deskew', 'contrast'],
  'lighten-faded': ['shadows', 'contrast'],
  'darken-faded-text': ['darken-text'],
  grayscale: ['deskew', 'grayscale'],
  'high-contrast': ['deskew', 'blackwhite'],
}
type DocumentPage = {
  id: number
  name: string
  sourceName: string
  dataUrl: string
  width: number
  height: number
  paperWidthMm?: number
  paperHeightMm?: number
  originalDataUrl?: string
  corners?: DocumentCorner[]
  detectedCorners?: DocumentCorner[]
  batchStatus?: 'processing' | 'done' | 'failed'
  batchError?: string
  cropApplied?: boolean
}

async function readImage(file: File): Promise<DocumentPage> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Unable to read image.'))
    reader.onerror = () => reject(new Error('Unable to read ' + file.name + '.'))
    reader.readAsDataURL(file)
  })
  const image = new Image()
  image.src = dataUrl
  await image.decode()
  return { id: 0, name: file.name, sourceName: file.name, dataUrl, width: image.naturalWidth, height: image.naturalHeight }
}

async function readPdf(file: File): Promise<DocumentPage[]> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const pdfDocument = await pdfjsLib.getDocument({ data: bytes, useSystemFonts: true }).promise
  const pages: DocumentPage[] = []
  try {
    for (let number = 1; number <= pdfDocument.numPages; number += 1) {
      const page = await pdfDocument.getPage(number)
      const pageSize = page.getViewport({ scale: 1 })
      const viewport = page.getViewport({ scale: 2 })
      const canvas = window.document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(viewport.width))
      canvas.height = Math.max(1, Math.round(viewport.height))
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Unable to render page ' + number + ' from ' + file.name + '.')
      await page.render({ canvasContext: context, viewport }).promise
      pages.push({
        id: 0,
        name: file.name + ' · page ' + number,
        sourceName: file.name,
        dataUrl: canvas.toDataURL('image/png'),
        width: canvas.width,
        height: canvas.height,
        paperWidthMm: pageSize.width / 72 * 25.4,
        paperHeightMm: pageSize.height / 72 * 25.4,
      })
      canvas.width = 0
      canvas.height = 0
    }
  } finally {
    await pdfDocument.destroy()
  }
  return pages
}

export function DocumentStudio({ onClose }: { onClose: () => void }) {
  const [showPdfMerge, setShowPdfMerge] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const previewViewportRef = useRef<HTMLDivElement>(null)
  const lastPreviewWheel = useRef(0)
  const previewWheelDelta = useRef(0)
  const previewWheelDirection = useRef(0)
  const nextId = useRef(1)
  const [pages, setPages] = useState<DocumentPage[]>([])
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(0)
  const [status, setStatus] = useState('Import photos or scanned PDFs to begin.')
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [corners, setCorners] = useState<DocumentCorner[]>([{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.96, y: 0.96 }, { x: 0.04, y: 0.96 }])
  const [activeCorner, setActiveCorner] = useState<number | null>(null)
  const [previewZoom, setPreviewZoom] = useState(1)
  const [detectionSensitivity, setDetectionSensitivity] = useState(50)
  const [enhancementPreset, setEnhancementPreset] = useState('manual')
  const [previewFitScale, setPreviewFitScale] = useState(1)
  const [correcting, setCorrecting] = useState(false)
  const [enhancements, setEnhancements] = useState<Record<DocumentEnhancement, boolean>>(() => {
    try { const saved = window.localStorage.getItem('polaroid-document-enhancements'); return saved ? { ...defaultEnhancements, ...JSON.parse(saved) } : defaultEnhancements }
    catch { return defaultEnhancements }
  })
  const pageHistory = useRef(new Map<number, { undo: DocumentPage[]; redo: DocumentPage[] }>())
  const activeEnhancements = enhancementModes.filter(mode => enhancements[mode])
  const selectEnhancementPreset = (preset: string) => {
    setEnhancementPreset(preset)
    if (preset === 'manual') return
    const enabled = enhancementPresets[preset] ?? []
    setEnhancements(Object.fromEntries(enhancementModes.map(mode => [mode, enabled.includes(mode)])) as Record<DocumentEnhancement, boolean>)
  }
  const [batchSelectedIds, setBatchSelectedIds] = useState<number[]>([])
  const [exportFormat, setExportFormat] = useState<'png' | 'jpeg'>('png')
  const [exportDpi, setExportDpi] = useState(300)
  const [exportPaper, setExportPaper] = useState<'original' | 'a4' | 'letter' | 'legal' | 'custom'>('original')
  const [customWidth, setCustomWidth] = useState('210')
  const [customHeight, setCustomHeight] = useState('297')
  const [exportColor, setExportColor] = useState<'color' | 'grayscale' | 'blackwhite'>('color')
  const [exportMode, setExportMode] = useState<'images' | 'pdf' | 'both'>('both')
  const selected = pages.find(page => page.id === selectedId) ?? pages[0] ?? null

  useEffect(() => { try { window.localStorage.setItem('polaroid-document-enhancements', JSON.stringify(enhancements)) } catch { /* Keep settings for this session. */ } }, [enhancements])

  useEffect(() => {
    const viewport = previewViewportRef.current
    if (!viewport || !selected) return
    const updateFitScale = () => {
      const availableWidth = Math.max(1, viewport.clientWidth - 48)
      const availableHeight = Math.max(1, viewport.clientHeight - 48)
      setPreviewFitScale(Math.min(availableWidth / selected.width, availableHeight / selected.height, 1))
    }
    updateFitScale()
    const observer = new ResizeObserver(updateFitScale)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [selected?.id, selected?.width, selected?.height])

  useEffect(() => {
    setPreviewZoom(1)
  }, [selected?.id])

  const importFiles = async (files: FileList | File[]) => {
    const supported = Array.from(files).filter(file => /^image\/(jpeg|png|webp)$/i.test(file.type) || /\.pdf$/i.test(file.name))
    if (!supported.length) {
      setStatus('Choose JPG, PNG, WebP, or PDF files.')
      return
    }
    setBusy(true)
    setProgress(0)
    let imported = 0
    const errors: string[] = []
    for (let index = 0; index < supported.length; index += 1) {
      const file = supported[index]
      setStatus('Importing ' + file.name + ' (' + (index + 1) + ' of ' + supported.length + ')')
      try {
        const loaded = /\.pdf$/i.test(file.name) ? await readPdf(file) : [await readImage(file)]
        const identified: DocumentPage[] = []
        for (const page of loaded) {
          let detectedCorners: DocumentCorner[]
          try {
            detectedCorners = await detectDocumentCorners(page.dataUrl, detectionSensitivity)
          } catch {
            detectedCorners = [{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.96, y: 0.96 }, { x: 0.04, y: 0.96 }]
          }
          identified.push({ ...page, id: nextId.current++, corners: detectedCorners, detectedCorners })
        }
        setPages(current => [...current, ...identified])
        if (identified.length) {
          setSelectedId(current => current ?? identified[0].id)
          if (pages.length === 0 && imported === 0) setCorners(identified[0].corners ?? corners)
        }
        imported += identified.length
      } catch (error) {
        errors.push(file.name + ': ' + (error instanceof Error ? error.message : String(error)))
      }
      setProgress(Math.round(((index + 1) / supported.length) * 100))
    }
    setBusy(false)
    setStatus(errors.length
      ? 'Imported ' + imported + ' page(s). ' + errors.length + ' file(s) failed: ' + errors.join(' | ')
      : 'Imported ' + imported + ' page(s).')
  }


  const selectPage = (id: number) => {
    setSelectedId(id)
    const page = pages.find(item => item.id === id)
    setCorners(page?.corners ?? [{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.96, y: 0.96 }, { x: 0.04, y: 0.96 }])
    setActiveCorner(null)
  }

  const rememberPage = (page: DocumentPage) => {
    const history = pageHistory.current.get(page.id) ?? { undo: [], redo: [] }
    history.undo.push({ ...page })
    if (history.undo.length > 30) history.undo.shift()
    history.redo = []
    pageHistory.current.set(page.id, history)
  }

  const undoRedoPage = (direction: 'undo' | 'redo') => {
    if (!selected || busy || correcting) return
    const history = pageHistory.current.get(selected.id)
    if (!history) return
    const source = direction === 'undo' ? history.undo : history.redo
    const destination = direction === 'undo' ? history.redo : history.undo
    const previous = source.pop()
    if (!previous) return
    destination.push({ ...selected })
    setPages(current => current.map(page => page.id === selected.id ? { ...previous } : page))
    setCorners(previous.corners ?? [{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.96, y: 0.96 }, { x: 0.04, y: 0.96 }])
    setStatus(direction === 'undo' ? 'Last document edit undone.' : 'Document edit redone.')
  }

  const detectEdges = async () => {
    if (!selected || busy || correcting) return
    setCorrecting(true)
    setStatus('Detecting document edges…')
    try {
      const detected = await detectDocumentCorners(selected.dataUrl, detectionSensitivity)
      setCorners(detected)
      setPages(current => current.map(page => page.id === selected.id ? { ...page, corners: detected, detectedCorners: detected, cropApplied: false } : page))
      setStatus('Four document edges detected. Adjust any blue corner if needed, then apply correction.')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Automatic edge detection failed.')
    } finally {
      setCorrecting(false)
    }
  }

  const rotateSelectedPage = async (degrees: 90 | -90) => {
    if (!selected || busy || correcting) return
    setCorrecting(true)
    setStatus(degrees === 90 ? 'Rotating page clockwise…' : 'Rotating page counter-clockwise…')
    try {
      const rotated = await rotateDocumentImage(selected.dataUrl, degrees)
      rememberPage(selected)
      const resetCorners = [{ x: 0.02, y: 0.02 }, { x: 0.98, y: 0.02 }, { x: 0.98, y: 0.98 }, { x: 0.02, y: 0.98 }]
      setPages(current => current.map(page => page.id === selected.id ? { ...page, dataUrl: rotated.dataUrl, width: rotated.width, height: rotated.height, corners: resetCorners, detectedCorners: resetCorners, cropApplied: false } : page))
      setCorners(resetCorners)
      setStatus('Page rotated. Use Detect edges to find the document boundary again.')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Page rotation failed.')
    } finally { setCorrecting(false) }
  }

  const applyCorrection = async () => {
    if (!selected || busy || correcting) return
    setCorrecting(true)
    setStatus('Correcting perspective…')
    try {
      const corrected = await correctDocumentPerspective(selected.dataUrl, corners)
      rememberPage(selected)
      const resetCorners = [{ x: 0.02, y: 0.02 }, { x: 0.98, y: 0.02 }, { x: 0.98, y: 0.98 }, { x: 0.02, y: 0.98 }]
      setPages(current => current.map(page => page.id === selected.id ? { ...page, originalDataUrl: page.originalDataUrl ?? page.dataUrl, dataUrl: corrected.dataUrl, width: corrected.width, height: corrected.height, corners: resetCorners, detectedCorners: resetCorners, cropApplied: true, name: page.name.replace(/ · corrected$/, '') + ' · corrected' } : page))
      setCorners(resetCorners)
      setStatus('Perspective correction applied. Original page is retained and can be restored.')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Perspective correction failed.')
    } finally {
      setCorrecting(false)
    }
  }

  const applyCorrectionToAll = async () => {
    if (busy || correcting || pages.length === 0) return
    const pendingPages = pages.filter(page => !page.cropApplied)
    if (pendingPages.length === 0) {
      setStatus('All pages have already been corrected.')
      return
    }
    setCorrecting(true)
    setProgress(0)
    let completed = 0
    const errors: string[] = []
    for (const page of pendingPages) {
      const pageCorners = page.corners ?? page.detectedCorners ?? [{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.96, y: 0.96 }, { x: 0.04, y: 0.96 }]
      setStatus('Correcting ' + page.name + ' (' + (completed + errors.length + 1) + ' of ' + pendingPages.length + ')…')
      try {
        const corrected = await correctDocumentPerspective(page.dataUrl, pageCorners)
        rememberPage(page)
        setPages(current => current.map(item => item.id === page.id ? {
          ...item,
          originalDataUrl: item.originalDataUrl ?? item.dataUrl,
          dataUrl: corrected.dataUrl,
          width: corrected.width,
          height: corrected.height,
          cropApplied: true,
          name: item.name.replace(/ · corrected$/, '') + ' · corrected'
        } : item))
        completed += 1
      } catch (error) {
        errors.push(page.name + ': ' + (error instanceof Error ? error.message : String(error)))
      }
      setProgress(Math.round(((completed + errors.length) / pendingPages.length) * 100))
    }
    setCorrecting(false)
    setStatus(errors.length
      ? 'Corrected ' + completed + ' of ' + pendingPages.length + ' pages. Failed: ' + errors.join(' | ')
      : 'Perspective correction applied to all ' + completed + ' pages. Each page used its saved crop rectangle.')
  }

  const applyEnhancement = async (modes: DocumentEnhancement[]) => {
    if (!selected || busy || correcting || modes.length === 0) return
    setCorrecting(true)
    setStatus('Applying ' + modes.map(mode => enhancementLabels[mode]).join(' + ') + '…')
    try {
      let processed = { dataUrl: selected.dataUrl, width: selected.width, height: selected.height }
      for (const mode of modes) processed = await enhanceDocumentImage(processed.dataUrl, mode)
      rememberPage(selected)
      setPages(current => current.map(page => page.id === selected.id ? { ...page, originalDataUrl: page.originalDataUrl ?? page.dataUrl, dataUrl: processed.dataUrl, width: processed.width, height: processed.height } : page))
      setStatus('Enhancements applied. Original page is retained and can be restored.')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Document enhancement failed.')
    } finally {
      setCorrecting(false)
    }
  }

  const processBatch = async (modes: DocumentEnhancement[], targetIds: number[]) => {
    if (busy || correcting || modes.length === 0 || targetIds.length === 0) return
    const targets = pages.filter(page => targetIds.includes(page.id))
    if (!targets.length) return
    setBusy(true)
    setProgress(0)
    let completed = 0
    let failed = 0
    for (let index = 0; index < targets.length; index += 1) {
      const page = targets[index]
      rememberPage(page)
      setPages(current => current.map(item => item.id === page.id ? { ...item, batchStatus: 'processing', batchError: undefined } : item))
      setStatus('Processing ' + page.name + ' (' + (index + 1) + ' of ' + targets.length + ')')
      try {
        let processed = { dataUrl: page.dataUrl, width: page.width, height: page.height }
        for (const mode of modes) processed = await enhanceDocumentImage(processed.dataUrl, mode)
        setPages(current => current.map(item => item.id === page.id ? {
          ...item,
          originalDataUrl: item.originalDataUrl ?? item.dataUrl,
          dataUrl: processed.dataUrl,
          width: processed.width,
          height: processed.height,
          batchStatus: 'done',
          batchError: undefined,
        } : item))
        completed += 1
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setPages(current => current.map(item => item.id === page.id ? { ...item, batchStatus: 'failed', batchError: message } : item))
        failed += 1
      }
      setProgress(Math.round(((index + 1) / targets.length) * 100))
    }
    setBusy(false)
    setStatus('Batch finished: ' + completed + ' completed, ' + failed + ' failed. Failed pages can be retried.')
  }

  const exportDocuments = async () => {
    if (busy || correcting || pages.length === 0) return
    const bridge = getBridge()
    if (!bridge?.saveExport) {
      setStatus('Document export is unavailable in this app build.')
      return
    }
    const paperDimensions: Record<'a4' | 'letter' | 'legal', [number, number]> = {
      a4: [210, 297],
      letter: [215.9, 279.4],
      legal: [215.9, 355.6],
    }
    const customW = Number(customWidth)
    const customH = Number(customHeight)
    if (exportPaper === 'custom' && (!Number.isFinite(customW) || !Number.isFinite(customH) || customW <= 0 || customH <= 0 || customW > 2000 || customH > 2000)) {
      setStatus('Enter valid custom paper dimensions in millimetres (greater than 0 and no more than 2000).')
      return
    }
    setBusy(true)
    setProgress(0)
    const rendered: Array<{ buffer: ArrayBuffer; width: number; height: number; name: string }> = []
    try {
      for (let index = 0; index < pages.length; index += 1) {
        const page = pages[index]
        setStatus('Preparing export: ' + page.name + ' (' + (index + 1) + ' of ' + pages.length + ')')
        const image = new Image()
        image.src = page.dataUrl
        await image.decode()
        let width = image.naturalWidth
        let height = image.naturalHeight
        if (exportPaper === 'original' && page.paperWidthMm && page.paperHeightMm) {
          width = Math.max(1, Math.round(page.paperWidthMm / 25.4 * exportDpi))
          height = Math.max(1, Math.round(page.paperHeightMm / 25.4 * exportDpi))
        } else if (exportPaper !== 'original') {
          const [paperW, paperH] = exportPaper === 'custom'
            ? [customW, customH]
            : paperDimensions[exportPaper]
          const landscape = image.naturalWidth > image.naturalHeight
          const widthMm = landscape ? Math.max(paperW, paperH) : Math.min(paperW, paperH)
          const heightMm = landscape ? Math.min(paperW, paperH) : Math.max(paperW, paperH)
          width = Math.max(1, Math.round(widthMm / 25.4 * exportDpi))
          height = Math.max(1, Math.round(heightMm / 25.4 * exportDpi))
        }
        const canvas = window.document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const context = canvas.getContext('2d', { willReadFrequently: true })
        if (!context) throw new Error('Unable to prepare ' + page.name + ' for export.')
        context.fillStyle = '#ffffff'
        context.fillRect(0, 0, width, height)
        const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight)
        const drawWidth = image.naturalWidth * scale
        const drawHeight = image.naturalHeight * scale
        context.drawImage(image, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight)
        if (exportColor !== 'color') {
          const frame = context.getImageData(0, 0, width, height)
          const pixels = frame.data
          for (let pixel = 0; pixel < pixels.length; pixel += 4) {
            const luminance = Math.round(pixels[pixel] * 0.299 + pixels[pixel + 1] * 0.587 + pixels[pixel + 2] * 0.114)
            const value = exportColor === 'blackwhite' ? (luminance >= 160 ? 255 : 0) : luminance
            pixels[pixel] = value
            pixels[pixel + 1] = value
            pixels[pixel + 2] = value
            pixels[pixel + 3] = 255
          }
          context.putImageData(frame, 0, 0)
        }
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, exportFormat === 'png' ? 'image/png' : 'image/jpeg', 0.94))
        canvas.width = 0
        canvas.height = 0
        if (!blob) throw new Error('Unable to encode ' + page.name + '.')
        rendered.push({ buffer: await blob.arrayBuffer(), width, height, name: page.name })
        setProgress(Math.round(((index + 1) / pages.length) * 85))
      }

      const imageBuffers = rendered.map(item => item.buffer)
      if (exportMode === 'images' || exportMode === 'both') {
        setStatus('Saving individual document images…')
        const imageResult = await bridge.saveExport({
          mime: exportFormat === 'png' ? 'image/png' : 'image/jpeg',
          buffers: imageBuffers,
          defaultName: 'Document-pages.' + (exportFormat === 'png' ? 'png' : 'jpg'),
          format: exportFormat,
          dpi: exportDpi,
        })
        if (imageResult.canceled) {
          setStatus('Image export cancelled.')
          return
        }
        if (!imageResult.ok) throw new Error(imageResult.error || 'Unable to save individual document images.')
        if (exportMode === 'images') {
          setProgress(100)
          setStatus('Exported ' + rendered.length + ' individual document image(s).')
          return
        }
      }

      if (exportMode === 'pdf' || exportMode === 'both') {
        setStatus('Creating combined multi-page PDF…')
        const pdfResult = await bridge.saveExport({
          mime: 'image/png',
          defaultName: 'Corrected-documents.pdf',
          format: 'pdf',
          dpi: exportDpi,
          pdfPages: rendered.map(item => ({
            width: item.width,
            height: item.height,
            images: [{ buffer: item.buffer, x: 0, y: 0, width: item.width, height: item.height }],
            lines: [],
          })),
        })
        if (pdfResult.canceled) {
          setStatus(exportMode === 'both' ? 'Individual images were saved; PDF export was cancelled.' : 'PDF export cancelled.')
          return
        }
        if (!pdfResult.ok) throw new Error(pdfResult.error || 'Unable to save the combined PDF.')
      }
      setProgress(100)
      setStatus(exportMode === 'both'
        ? 'Exported ' + rendered.length + ' individual image(s) and one combined PDF.'
        : 'Exported one combined PDF with ' + rendered.length + ' page(s).')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Document export failed.')
    } finally {
      setBusy(false)
    }
  }

  const restoreOriginal = () => {
    if (!selected?.originalDataUrl || correcting) return
    const original = new Image()
    original.src = selected.originalDataUrl
    void original.decode().then(() => {
      const resetCorners = [{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.96, y: 0.96 }, { x: 0.04, y: 0.96 }]
      rememberPage(selected)
      setPages(current => current.map(page => page.id === selected.id ? { ...page, cropApplied: false, dataUrl: selected.originalDataUrl!, width: original.naturalWidth, height: original.naturalHeight, originalDataUrl: undefined, corners: resetCorners, detectedCorners: resetCorners, name: page.name.replace(/ · corrected$/, '') } : page))
      setCorners(resetCorners)
      setStatus('Original page restored.')
    }).catch(() => setStatus('Unable to restore the original page.'))
  }

  const updateCorner = (event: PointerEvent<SVGSVGElement>) => {
    if (activeCorner === null) return
    const bounds = event.currentTarget.getBoundingClientRect()
    const point = { x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)), y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)) }
    const updated = corners.map((corner, index) => index === activeCorner ? point : corner)
    setCorners(updated)
    if (selected) setPages(items => items.map(page => page.id === selected.id ? { ...page, corners: updated } : page))
  }

  const movePage = (id: number, direction: -1 | 1) => {
    setPages(current => {
      const index = current.findIndex(page => page.id === id)
      const target = index + direction
      if (index < 0 || target < 0 || target >= current.length) return current
      const next = [...current]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
  }

  const handlePreviewWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault()
    const direction = Math.sign(event.deltaY)
    if (!direction) return
    if (direction !== previewWheelDirection.current) previewWheelDelta.current = 0
    previewWheelDirection.current = direction
    previewWheelDelta.current += Math.abs(event.deltaY) * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1)
    if (previewWheelDelta.current < 70 || Date.now() - lastPreviewWheel.current < 90) return
    const currentIndex = pages.findIndex(page => page.id === selected?.id)
    const nextIndex = currentIndex + direction
    if (nextIndex < 0 || nextIndex >= pages.length) {
      previewWheelDelta.current = 0
      return
    }
    previewWheelDelta.current = 0
    lastPreviewWheel.current = Date.now()
    selectPage(pages[nextIndex].id)
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        if (event.key.toLowerCase() === 'z') { event.preventDefault(); undoRedoPage(event.shiftKey ? 'redo' : 'undo') }
        else if (event.key.toLowerCase() === 'y') { event.preventDefault(); undoRedoPage('redo') }
        return
      }
      if (event.altKey || busy || correcting || pages.length === 0) return
      const currentIndex = pages.findIndex(page => page.id === selected?.id)
      if (event.key === 'PageDown' || event.key === 'ArrowDown') {
        if (currentIndex < pages.length - 1) { event.preventDefault(); selectPage(pages[currentIndex + 1].id) }
      } else if (event.key === 'PageUp' || event.key === 'ArrowUp') {
        if (currentIndex > 0) { event.preventDefault(); selectPage(pages[currentIndex - 1].id) }
      } else if (event.key === 'Home') {
        if (currentIndex > 0) { event.preventDefault(); selectPage(pages[0].id) }
      } else if (event.key === 'End') {
        if (currentIndex < pages.length - 1) { event.preventDefault(); selectPage(pages[pages.length - 1].id) }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selected, pages, busy, correcting])

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(false)
    if (event.dataTransfer.files.length) void importFiles(event.dataTransfer.files)
  }

  if (showPdfMerge) return <PDFMerge onClose={() => setShowPdfMerge(false)} />

  return (
    <div className="document-studio">
      <header className="document-studio-header">
        <div><span className="document-studio-eyebrow">POLAROID WORKSPACE</span><h1>Document Correction &amp; Batch Processing</h1><p>Import photographed documents and scanned PDF pages into one ordered queue.</p></div>
        <div className="document-studio-header-actions"><button type="button" onClick={() => setShowPdfMerge(true)}>Merge PDFs</button><button type="button" className="document-studio-close" onClick={onClose}>Back to Editor</button></div>
      </header>
      <div className="document-studio-toolbar">
        <button type="button" onClick={() => inputRef.current?.click()} disabled={busy || correcting}>＋ Import files</button>
        <button type="button" onClick={() => { setPages([]); setSelectedId(null); setBatchSelectedIds([]); setStatus('Queue cleared. Import photos or scanned PDFs to begin.') }} disabled={busy || correcting || pages.length === 0}>Clear queue</button>
        <button type="button" onClick={() => setBatchSelectedIds(batchSelectedIds.length === pages.length ? [] : pages.map(page => page.id))} disabled={busy || correcting || pages.length === 0}>{batchSelectedIds.length === pages.length ? 'Deselect all' : 'Select all'}</button>
        <details className="document-studio-workflow-tools">
          <summary>Enhance &amp; batch process <span>{activeEnhancements.length} enhancement(s) · {batchSelectedIds.length} selected</span></summary>
          <div className="document-studio-workflow-panel">
            <div className="document-studio-enhancement-switches" aria-label="Enhancement settings">
              <strong>Enhancements</strong>
              <label className="document-studio-preset">Preset
                <select value={enhancementPreset} disabled={correcting || busy} onChange={event => selectEnhancementPreset(event.target.value)}>
                  <option value="manual">Manual</option>
                  <option value="crisp-color">Crisp colour document</option>
                  <option value="soft-copy">Soft photocopy</option>
                  <option value="vivid-id">Vivid ID / card</option>
                  <option value="lighten-faded">Lighten faded page</option>
                  <option value="darken-faded-text">Darken faded text</option>
                  <option value="grayscale">Grayscale document</option>
                  <option value="high-contrast">High-contrast B&amp;W</option>
                </select>
              </label>
              {enhancementModes.map(mode => <label key={mode} className="document-studio-switch"><input type="checkbox" role="switch" checked={enhancements[mode]} disabled={correcting || busy} onChange={event => { setEnhancementPreset('manual'); setEnhancements(current => ({ ...current, [mode]: event.target.checked })) }} /><span>{enhancementLabels[mode]}</span></label>)}
            </div>
            <div className="document-studio-batch-actions">
              <button type="button" onClick={() => void processBatch(activeEnhancements, batchSelectedIds)} disabled={busy || correcting || activeEnhancements.length === 0 || batchSelectedIds.length === 0}>Process selected ({batchSelectedIds.length})</button>
              <button type="button" onClick={() => void processBatch(activeEnhancements, pages.map(page => page.id))} disabled={busy || correcting || activeEnhancements.length === 0 || pages.length === 0}>Process all pages</button>
              <button type="button" onClick={() => void processBatch(activeEnhancements, pages.filter(page => page.batchStatus === 'failed').map(page => page.id))} disabled={busy || correcting || activeEnhancements.length === 0 || !pages.some(page => page.batchStatus === 'failed')}>Retry failed</button>
            </div>
          </div>
        </details>
        <span>{pages.length} page{pages.length === 1 ? '' : 's'} in queue</span>
        <input ref={inputRef} type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.pdf" multiple hidden onChange={event => { if (event.target.files?.length) void importFiles(event.target.files); event.target.value = '' }} />
      </div>
      <div className={'document-studio-dropzone' + (dragging ? ' is-dragging' : '')} onDragOver={event => { event.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)} onDrop={handleDrop}>
        {pages.length === 0 ? <div className="document-studio-empty"><strong>Drop documents here</strong><span>JPG · PNG · WebP · multi-page PDF</span><button type="button" onClick={() => inputRef.current?.click()} disabled={busy}>Browse files</button></div> : (
          <aside className="document-studio-queue">
            <div className="document-studio-queue-title">Page queue <small>Use arrows to change order</small></div>
            {pages.map((page, index) => <div key={page.id} className={'document-studio-page' + (selected?.id === page.id ? ' selected' : '')}>
              <input type="checkbox" aria-label={'Select ' + page.name + ' for batch processing'} checked={batchSelectedIds.includes(page.id)} disabled={busy || correcting} onChange={event => setBatchSelectedIds(current => event.target.checked ? [...current, page.id] : current.filter(id => id !== page.id))} />
              <button type="button" className="document-studio-page-select" onClick={() => selectPage(page.id)}><img src={page.dataUrl} alt="" /><span><strong>{index + 1}. {page.name}</strong><small>{page.width} × {page.height}px{page.batchStatus === 'processing' ? ' · Processing' : page.batchStatus === 'done' ? ' · Processed' : page.batchStatus === 'failed' ? ' · Failed: ' + page.batchError : ''}</small></span></button>
              <div className="document-studio-page-actions"><button type="button" title="Move up" aria-label={'Move ' + page.name + ' up'} disabled={busy || correcting || index === 0} onClick={() => movePage(page.id, -1)}>↑</button><button type="button" title="Move down" aria-label={'Move ' + page.name + ' down'} disabled={busy || correcting || index === pages.length - 1} onClick={() => movePage(page.id, 1)}>↓</button><button type="button" title="Remove page" aria-label={'Remove ' + page.name} disabled={busy || correcting} onClick={() => { setPages(current => current.filter(item => item.id !== page.id)); setBatchSelectedIds(current => current.filter(id => id !== page.id)); if (selectedId === page.id) setSelectedId(pages.find(item => item.id !== page.id)?.id ?? null) }}>×</button></div>
            </div>)}
          </aside>
        )}
        {selected && <main className="document-studio-preview">
          <div className="document-studio-preview-title">Page preview <span>{selected.name}</span></div>
          <div className="document-studio-edit-toolbar">
          <div className="document-studio-correction-tools" aria-label="Document correction actions">
            <button type="button" onClick={() => undoRedoPage('undo')} disabled={busy || correcting || !(pageHistory.current.get(selected.id)?.undo.length)} title="Undo (Ctrl+Z)">Undo</button>
            <button type="button" onClick={() => undoRedoPage('redo')} disabled={busy || correcting || !(pageHistory.current.get(selected.id)?.redo.length)} title="Redo (Ctrl+Y or Ctrl+Shift+Z)">Redo</button>
            <button type="button" onClick={() => void detectEdges()} disabled={correcting || busy}>Detect edges</button>
            <label className="document-studio-sensitivity">Edge sensitivity <input type="range" min="1" max="100" value={detectionSensitivity} disabled={correcting || busy} onChange={event => setDetectionSensitivity(Number(event.target.value))} /><span>{detectionSensitivity}</span></label>
            <button type="button" onClick={() => void rotateSelectedPage(-90)} disabled={correcting || busy} title="Rotate counter-clockwise">↶ 90°</button>
            <button type="button" onClick={() => void rotateSelectedPage(90)} disabled={correcting || busy} title="Rotate clockwise">↷ 90°</button>
            <button type="button" onClick={() => { const reset = selected.detectedCorners ?? [{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.96, y: 0.96 }, { x: 0.04, y: 0.96 }]; rememberPage(selected); setCorners(reset); setPages(current => current.map(page => page.id === selected.id ? { ...page, corners: reset, cropApplied: false } : page)) }} disabled={correcting || busy}>Reset corners</button>
            <button type="button" className="document-studio-primary-action" onClick={() => void applyCorrection()} disabled={correcting || busy}>Apply correction</button>
            <button type="button" className="document-studio-secondary-action" onClick={() => void applyCorrectionToAll()} disabled={correcting || busy || pages.length === 0 || pages.every(page => page.cropApplied)}>Apply correction to all pages ({pages.filter(page => !page.cropApplied).length})</button>
            <button type="button" onClick={restoreOriginal} disabled={!selected.originalDataUrl || correcting || busy}>Restore original</button>
          </div>
          <div className="document-studio-view-tools" aria-label="Preview zoom controls">
            <button type="button" onClick={() => setPreviewZoom(value => Math.max(0.25, Math.round((value - 0.25) * 100) / 100))} disabled={previewZoom <= 0.25} aria-label="Zoom out">−</button>
            <span>{Math.round(previewFitScale * previewZoom * 100)}% actual size</span>
            <button type="button" onClick={() => setPreviewZoom(value => Math.min(4, Math.round((value + 0.25) * 100) / 100))} disabled={previewZoom >= 4} aria-label="Zoom in">＋</button>
            <button type="button" onClick={() => setPreviewZoom(1)}>Fit</button>
          </div>
          </div>
          <div className="document-studio-enhancement-tools" aria-label="Selected page enhancement">
            <span>{activeEnhancements.length ? 'Apply enabled enhancements to this page:' : 'Turn on at least one enhancement in the toolbar.'}</span>
            <button type="button" onClick={() => void applyEnhancement(activeEnhancements)} disabled={correcting || busy || activeEnhancements.length === 0}>Apply to page</button>
          </div>
          <div className="document-studio-export-tools">
            <details className="document-studio-export-settings">
              <summary>Export settings</summary>
              <div className="document-studio-export-options">
                <strong>Batch export</strong>
            <label>Output
              <select value={exportMode} disabled={busy || correcting} onChange={event => setExportMode(event.target.value as 'images' | 'pdf' | 'both')}>
                <option value="images">Individual images</option>
                <option value="pdf">Combined PDF</option>
                <option value="both">Individual images + PDF</option>
              </select>
            </label>
            <label>Image format
              <select value={exportFormat} disabled={busy || correcting || exportMode === 'pdf'} onChange={event => setExportFormat(event.target.value as 'png' | 'jpeg')}>
                <option value="png">PNG</option>
                <option value="jpeg">JPEG</option>
              </select>
            </label>
            <label>Resolution
              <select value={exportDpi} disabled={busy || correcting} onChange={event => setExportDpi(Number(event.target.value))}>
                <option value={150}>150 DPI</option>
                <option value={300}>300 DPI</option>
                <option value={600}>600 DPI</option>
              </select>
            </label>
            <label>Paper size
              <select value={exportPaper} disabled={busy || correcting} onChange={event => setExportPaper(event.target.value as 'original' | 'a4' | 'letter' | 'legal' | 'custom')}>
                <option value="original">Original dimensions</option>
                <option value="a4">A4</option>
                <option value="letter">Letter</option>
                <option value="legal">Legal</option>
                <option value="custom">Custom (mm)</option>
              </select>
            </label>
            {exportPaper === 'custom' && <div className="document-studio-custom-paper">
              <label>Width mm <input type="number" min="1" max="2000" step="0.1" value={customWidth} disabled={busy || correcting} onChange={event => setCustomWidth(event.target.value)} /></label>
              <label>Height mm <input type="number" min="1" max="2000" step="0.1" value={customHeight} disabled={busy || correcting} onChange={event => setCustomHeight(event.target.value)} /></label>
            </div>}
            <label>Colour
              <select value={exportColor} disabled={busy || correcting} onChange={event => setExportColor(event.target.value as 'color' | 'grayscale' | 'blackwhite')}>
                <option value="color">Colour</option>
                <option value="grayscale">Grayscale</option>
                <option value="blackwhite">Black &amp; white</option>
              </select>
            </label>
              </div>
            </details>
            <div className="document-studio-export-actions">
              <button type="button" onClick={() => void exportDocuments()} disabled={busy || correcting || pages.length === 0}>Export {pages.length} page(s)</button>
              <small>Exports every page in the queue, in its current order.</small>
            </div>
          </div>
          <div className="document-studio-preview-image" ref={previewViewportRef} onWheel={handlePreviewWheel}>
            <div
              className="document-studio-corner-stage"
              style={{
                width: Math.round(selected.width * previewFitScale * previewZoom),
                height: Math.round(selected.height * previewFitScale * previewZoom),
              }}
            >
              <img src={selected.dataUrl} alt={selected.name} draggable={false} />
              <svg viewBox={`0 0 ${selected.width} ${selected.height}`} preserveAspectRatio="none" onPointerMove={updateCorner} onPointerUp={() => setActiveCorner(null)} onPointerCancel={() => setActiveCorner(null)}>
                {!selected.cropApplied && <>
                <polygon points={corners.map(point => (point.x * selected.width) + ',' + (point.y * selected.height)).join(' ')} />
                {corners.map((point, index) => <circle key={index} cx={point.x * selected.width} cy={point.y * selected.height} r={Math.max(12, Math.min(selected.width, selected.height) * 0.012)} onPointerDown={event => { event.preventDefault(); event.stopPropagation(); rememberPage(selected); event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId); setActiveCorner(index) }} />)}
              </>}
              </svg>
            </div>
          </div>
        </main>}
      </div>
      <footer className="document-studio-footer">{busy ? <ProgressBar message={status} value={progress} /> : correcting ? <ProgressBar message={status} /> : <span role="status">{status}</span>}<span>Phase 5 · Export</span></footer>
    </div>
  )
}
