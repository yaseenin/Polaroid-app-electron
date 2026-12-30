import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'

import './App.css'
import undoIcon from '../assets/undo.png'
import redoIcon from '../assets/redo.png'
import resetIcon from '../assets/reset.png'
import importIcon from '../assets/import.png'
import cropIcon from '../assets/crop.png'
import polaroidIcon from '../assets/polaroid.png'
import idIcon from '../assets/id.png'
import passportIcon from '../assets/passport.png'
import imposeIcon from '../assets/impose.png'
import bookletIcon from '../assets/booklet.png'
import collageIcon from '../assets/collage.png'
import deleteIcon from '../assets/delete.png'
import clearAllIcon from '../assets/clearall.png'

import {
  PRESETS,
  buildAdjustmentOperations,
  buildSheetLayout,
  createExportJobCard,
  createExportJobCardQr,
  getSheetCell,
  getSheetGridDimensions,
  getSheetPhotoRange,
  renderSheet,
  type AdjustmentSettings,
  type ExportFillOrder,
  type PaperSizeKey,
  type PresetKey,
} from './engine/polaroidEngine'
import { isSuperseded, renderProcessedImageAsync } from './engine/renderProcessed'
import { createWorkerPool } from 'flashraw/worker'

import { CollageEditor } from './components/CollageEditor'
import { ExportDialog } from './components/ExportDialog'
import { ImpositionBuilder } from './components/ImpositionBuilder'
import { PassportStudio } from './components/PassportStudio'
import { IDCardStudio } from './components/IDCardStudio'
import { BookletMaker } from './components/BookletMaker'
import { SkycutCameraCut } from './components/SkycutCameraCut'
import { DocumentStudio } from './components/DocumentStudio'
import { PDFMerge } from './components/PDFMerge'
import { SliderControl } from './components/SliderControl'
import { ProgressBar } from './components/ProgressBar'

import { useAutosave } from './hooks/useAutosave'
import { useCrop } from './hooks/useCrop'
import { useProject, type RestoredProject } from './hooks/useProject'
import { useZoomPan } from './hooks/useZoomPan'

import { getBridge, getFolderOf, toAppFileUrl, type SheetPagePayload } from './lib/bridge'
import {
  clamp,
  createBlurFillCanvas,
  createCroppedCanvas,
  createFitCanvas,
  createRotatedCanvas,
  drawCropOverlay,
  fitCropRectToAspect,
  getAspectValue,
  getCroppedCanvasDimensions,
  getHistogram,
} from './lib/canvasUtils'
import {
  CROP_ASPECTS,
  EMPTY_HISTOGRAM,
  MAX_PREVIEW_CANVAS,
  MAX_PREVIEW_DIM,
  MAX_ZOOM,
  MIN_ZOOM,
  NEUTRAL_SETTINGS,
  SLIDERS,
  type SliderKey,
} from './lib/editorConstants'
import { analyzeForPrint } from './lib/printAnalysis'
import { applyCloneStampStrokes } from './lib/cloneStamp'
import {
  analyzeWhiteBalance,
  analyzeWhiteBalanceSample,
  combineWhiteBalance,
  WHITE_BALANCE_PRESETS,
  type WhiteBalancePreset,
} from './lib/whiteBalance'
import { readImpositionAutosave, writeImpositionAutosave } from './lib/autosaveStore'
import { formatDateTimeForFilename } from './lib/fileTimestamp'
import {
  createNewImpositionDocument,
  parseImpositionDocument,
  resolveSheetDimensionsMm,
  type ImpositionDocument,
} from './lib/impositionDocument'

import type {
  BuildCard,
  CloneStampStroke,
  CropApplied,
  EditorSnapshot,
  ExportFormat,
  ExportOrientation,
  Photo,
} from './types'

import { Component, type ReactNode } from 'react'

class CollageBoundary extends Component<
  { children: ReactNode; onClose: () => void },
  { error: Error | null }
> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, color: '#fff', background: '#222', height: '100%', overflow: 'auto' }}>
          <h3>Collage Editor crashed</h3>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{this.state.error.stack ?? this.state.error.message}</pre>
          <button onClick={this.props.onClose}>Close</button>
        </div>
      )
    }
    return this.props.children
  }
}

/** Undo entry. `allSettings` is set by bulk operations (Auto All) so one Undo restores every photo. */
type HistoryEntry = EditorSnapshot & { allSettings?: Record<number, AdjustmentSettings>; cloneStrokesByPhoto: Record<number, CloneStampStroke[]> }

const MAX_CACHED_SOURCE_IMAGES = 3
const MAX_CACHED_PREVIEW_PROXIES = 3

function buildHistogramAreaPath(values: number[]): string {
  if (values.length === 0) return ''
  const last = Math.max(1, values.length - 1)
  const points = values.map((value, index) => {
    const x = (index / last) * 100
    const y = 100 - value
    return `${x.toFixed(2)},${y.toFixed(2)}`
  })
  return `M0 100 L${points.join(' L')} L100 100 Z`
}

function releaseCanvases(canvases: HTMLCanvasElement[]): void {
  for (const canvas of canvases) {
    canvas.width = 0
    canvas.height = 0
  }
}

const ADJUSTMENT_GROUPS: Array<{ label: string; keys: SliderKey[] }> = [
  {
    label: 'Light & Tone',
    keys: ['exposure', 'brightness', 'contrast', 'levelsBlack', 'levelsMid', 'levelsWhite', 'highlights', 'shadows'],
  },
  {
    label: 'Color',
    keys: ['temperature', 'tint', 'vibrance', 'saturation', 'hue'],
  },
  {
    label: 'Detail',
    keys: ['sharpen', 'noiseReduction', 'vignette'],
  },
]

async function canvasToBytes(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<ArrayBuffer> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, quality))
  if (!blob) throw new Error('Unable to encode the export sheet.')
  return blob.arrayBuffer()
}

function getCroppedArtworkAspectRatio(widthPx: number, heightPx: number, crop: CropApplied | null): number {
  const dimensions = crop
    ? getCroppedCanvasDimensions(widthPx, heightPx, crop)
    : { width: widthPx, height: heightPx }
  return dimensions.width / dimensions.height
}

/**
 * `images` are the finished cards from `buildCard` (already adjusted, cropped and fitted to the photo opening),
 * so they are encoded as-is here; applying the edits again would process every photo twice.
 */
async function buildSheetPages(
  images: HTMLCanvasElement[],
  receivedAt: Array<number | undefined>,
  presetKey: PresetKey,
  paperSize: PaperSizeKey,
  offset: { offsetX: number; offsetY: number },
  pageCapacity: number,
  orientation: ExportOrientation,
  processedAt: Date,
  fillOrder: ExportFillOrder,
  includeJobCard: boolean,
  customerPhoneNumber: string,
): Promise<SheetPagePayload[]> {
  const preset = PRESETS[presetKey]
  const pages: SheetPagePayload[] = []

  for (let start = 0; start < images.length; start += pageCapacity) {
    const pageImages = images.slice(start, start + pageCapacity)
    const pageReceivedAt = receivedAt.slice(start, start + pageCapacity)
    const layout = buildSheetLayout(preset, pageImages.length, paperSize, offset, orientation, includeJobCard)
    const { cols: usedCols, rows: usedRows } = getSheetGridDimensions(pageImages.length, layout, fillOrder)
    const gridW = usedCols * preset.frameW
    const gridH = usedRows * preset.frameH
    const placedImages = await Promise.all(
      pageImages.map(async (image, index) => {
        const { col, row } = getSheetCell(index, { cols: usedCols, rows: usedRows }, fillOrder)
        return {
          buffer: await canvasToBytes(image, 'image/jpeg', 0.95),
          x: layout.marginX + col * preset.frameW + preset.offsetX,
          y: layout.marginY + row * preset.frameH + preset.offsetY,
          width: preset.photoW,
          height: preset.photoH,
        }
      }),
    )
    const lines: SheetPagePayload['lines'] = []

    for (let mark = 0; mark <= usedCols; mark += 1) {
      const x = layout.marginX + mark * preset.frameW
      lines.push(
        { x1: x, y1: layout.marginY - layout.markLength, x2: x, y2: layout.marginY, width: 2 },
        { x1: x, y1: layout.marginY + gridH, x2: x, y2: layout.marginY + gridH + layout.markLength, width: 2 },
      )
    }
    for (let mark = 0; mark <= usedRows; mark += 1) {
      const y = layout.marginY + mark * preset.frameH
      lines.push(
        { x1: layout.marginX - layout.markLength, y1: y, x2: layout.marginX, y2: y, width: 2 },
        { x1: layout.marginX + gridW, y1: y, x2: layout.marginX + gridW + layout.markLength, y2: y, width: 2 },
      )
    }

    let text: SheetPagePayload['text']
    if (includeJobCard) {
      const jobCard = createExportJobCard(presetKey, layout, processedAt, pageReceivedAt, customerPhoneNumber)
      const qr = await createExportJobCardQr()
      placedImages.push({
        buffer: await canvasToBytes(qr, 'image/png', 1),
        x: jobCard.qr.x,
        y: jobCard.qr.y,
        width: jobCard.qr.width,
        height: jobCard.qr.height,
      })
      lines.push(
        { x1: jobCard.x, y1: jobCard.y, x2: jobCard.x + jobCard.width, y2: jobCard.y, width: 2 },
        { x1: jobCard.x + jobCard.width, y1: jobCard.y, x2: jobCard.x + jobCard.width, y2: jobCard.y + jobCard.height, width: 2 },
        { x1: jobCard.x + jobCard.width, y1: jobCard.y + jobCard.height, x2: jobCard.x, y2: jobCard.y + jobCard.height, width: 2 },
        { x1: jobCard.x, y1: jobCard.y + jobCard.height, x2: jobCard.x, y2: jobCard.y, width: 2 },
      )
      text = jobCard.lines.map((line) => ({
        text: line.text,
        x: line.x,
        y: line.y,
        fontSize: line.fontSize,
        color: '#000000',
        rotationDeg: 0,
        centerX: line.x,
        centerY: line.y,
      }))
    }

    pages.push({
      width: layout.sheetW,
      height: layout.sheetH,
      images: placedImages,
      lines,
      ...(text ? { text } : {}),
    })
  }

  return pages
}

function App() {
  /* ---- Library / project state ---- */
  const [photos, setPhotos] = useState<Photo[]>([])
  const [selectedPhotoIndex, setSelectedPhotoIndex] = useState(0)
  const [settingsByPhoto, setSettingsByPhoto] = useState<Record<number, AdjustmentSettings>>({})
  const [cropAppliedByPhoto, setCropAppliedByPhoto] = useState<Record<number, CropApplied | null>>({})
  const [cloneStrokesByPhoto, setCloneStrokesByPhoto] = useState<Record<number, CloneStampStroke[]>>({})
  const [cloneStampActive, setCloneStampActive] = useState(false)
  const [cloneBrushSize, setCloneBrushSize] = useState(80)
  const [cloneBrushHardness, setCloneBrushHardness] = useState(80)
  const [cloneBrushOpacity, setCloneBrushOpacity] = useState(100)
  const [cloneSource, setCloneSource] = useState<{x:number;y:number}|null>(null)
  const [clonePointer, setClonePointer] = useState<{left:number;top:number;diameter:number;sourceLeft:number;sourceTop:number;hardness:number}|null>(null)
  const [cloneBrushAdjusting, setCloneBrushAdjusting] = useState(false)
  const [adjustmentClipboard, setAdjustmentClipboard] = useState<{
    settings: AdjustmentSettings
    cropApplied: CropApplied | null
  } | null>(null)

  /* ---- Import behavior (toggled from the native File menu) ---- */
  const [applyAutoCorrectionOnImport, setApplyAutoCorrectionOnImport] = useState(false)

  /* ---- Export state ---- */
  const [preset, setPreset] = useState<PresetKey>('mini')
  const [paperSize, setPaperSize] = useState<PaperSizeKey>('13x19')
  const [exportFormat, setExportFormat] = useState<ExportFormat>('pdf')
  const [exportPageCount, setExportPageCount] = useState(1)
  const [exportOrientation, setExportOrientation] = useState<ExportOrientation>('portrait')
  const [exportAutoRotate, setExportAutoRotate] = useState(true)
  const [exportFillOrder, setExportFillOrder] = useState<ExportFillOrder>('columns-first')
  const [exportJobCard, setExportJobCard] = useState(true)
  const [customerPhoneNumber, setCustomerPhoneNumber] = useState('')
  const [fillBlur, setFillBlur] = useState(true)
  const [exportGridOffsetX, setExportGridOffsetX] = useState(0)
  const [exportGridOffsetY, setExportGridOffsetY] = useState(0)
  const [showExportDialog, setShowExportDialog] = useState(false)
  const [exportPreviewPage, setExportPreviewPage] = useState(0)
  const [impositionDocument, setImpositionDocument] = useState<ImpositionDocument | null>(null)
  const [showImpositionBuilder, setShowImpositionBuilder] = useState(false)
  const [showCollageEditor, setShowCollageEditor] = useState(false)
  const [showPassportStudio, setShowPassportStudio] = useState(false)
  const [showIDCardStudio, setShowIDCardStudio] = useState(false)
  const [showBookletMaker, setShowBookletMaker] = useState(false)
  const [showSkycutCameraCut, setShowSkycutCameraCut] = useState(false)
  const [showDocumentStudio, setShowDocumentStudio] = useState(false)
  const [showPDFMerge, setShowPDFMerge] = useState(false)

  /* ---- Editor UI state ---- */
  const [showOriginalPreview, setShowOriginalPreview] = useState(false)
  const [status, setStatus] = useState('No photos added yet')
  const [processing, setProcessing] = useState(false)
  const [lastOutputDir, setLastOutputDir] = useState<string | null>(null)
  const [undoStack, setUndoStack] = useState<HistoryEntry[]>([])
  const [redoStack, setRedoStack] = useState<HistoryEntry[]>([])
  const [histogram, setHistogram] = useState(EMPTY_HISTOGRAM)
  const [whiteBalancePicking, setWhiteBalancePicking] = useState(false)
  const [cropContextMenu, setCropContextMenu] = useState<{ x: number; y: number } | null>(null)
  const [photoContextMenu, setPhotoContextMenu] = useState<{ x: number; y: number; photoId: number } | null>(null)
  const [customAspectWidth, setCustomAspectWidth] = useState('4')
  const [customAspectHeight, setCustomAspectHeight] = useState('3')
  const parsedCustomAspectWidth = Number(customAspectWidth)
  const parsedCustomAspectHeight = Number(customAspectHeight)
  const customAspectValid =
    Number.isFinite(parsedCustomAspectWidth) &&
    Number.isFinite(parsedCustomAspectHeight) &&
    parsedCustomAspectWidth > 0 &&
    parsedCustomAspectHeight > 0
  const customAspectRatio = customAspectValid
    ? parsedCustomAspectWidth / parsedCustomAspectHeight
    : 4 / 3

  /* ---- Refs ---- */
  const fileInputRef = useRef<HTMLInputElement>(null)
  const rawWorkerPoolRef = useRef<ReturnType<typeof createWorkerPool> | null>(null)
  const canvasPanelRef = useRef<HTMLDivElement>(null)
  const previewCanvasRef = useRef<HTMLCanvasElement>(null)
  const processedPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const clonePreviewCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const cloneStrokeRef = useRef<{photoId:number;pointerId:number;points:CloneStampStroke['points'];offsetX:number;offsetY:number}|null>(null)
  const cloneBrushAdjustRef = useRef<{pointerId:number;startX:number;startY:number;startSize:number;startHardness:number}|null>(null)
  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map())
  const imageLoadInFlightRef = useRef<Map<string, Promise<HTMLImageElement>>>(new Map())
  const previewProxyRef = useRef<Map<number, HTMLCanvasElement>>(new Map())
  const renderRafRef = useRef<number | null>(null)
  const nextPhotoIdRef = useRef(1)
  const shortcutRef = useRef<(event: KeyboardEvent) => void>(() => {})
  const menuActionRef = useRef<(action: string, payload?: unknown) => void>(() => {})
  const recordHistoryRef = useRef<(full?: boolean) => void>(() => {})

  /* ---- Derived values ---- */
  const activePhoto: Photo | undefined = selectedPhotoIndex >= 0 ? photos[selectedPhotoIndex] : undefined
  const printPhotos = photos.flatMap((photo) => Array.from({ length: Math.max(1, Math.min(99, Math.floor(Number(photo.copies) || 1))) }, () => photo))
  const activeSettings = activePhoto ? settingsByPhoto[activePhoto.id] ?? NEUTRAL_SETTINGS : NEUTRAL_SETTINGS

  const nextPhotoId = () => nextPhotoIdRef.current++

  const decodeRawImage = async (file: Blob): Promise<string> => {
    const pool = rawWorkerPoolRef.current ?? (rawWorkerPoolRef.current = createWorkerPool({ size: 2 }))
    try {
      const frame = await pool.decode(file, { output: 'rgba8' })
      const canvas = document.createElement('canvas')
      canvas.width = frame.width
      canvas.height = frame.height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Unable to prepare the RAW image preview.')
      context.putImageData(new ImageData(frame.data, frame.width, frame.height), 0, 0)
      const jpeg = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob)
          else reject(new Error('Unable to encode the RAW image preview.'))
        }, 'image/jpeg', 0.95)
      })
      canvas.width = 0
      canvas.height = 0
      return URL.createObjectURL(jpeg)
    } catch (decodeError) {
      console.error('FlashRaw sensor decode failed; trying embedded camera preview:', decodeError)
      const raw = await pool.open(file)
      try {
        const preview = await raw.preview()
        if (!preview) throw decodeError
        const previewBytes = new Uint8Array(preview.data).buffer as ArrayBuffer
        return URL.createObjectURL(new Blob([previewBytes], { type: preview.mimeType || 'image/jpeg' }))
      } catch (previewError) {
        console.error('FlashRaw embedded preview extraction failed:', previewError)
        throw decodeError
      } finally {
        await raw.close()
      }
    }
  }

  /* ---- Image loading / caches ---- */
  const loadImageResource = useCallback((src: string) => {
    const cached = imageCacheRef.current.get(src)
    if (cached && (cached.complete || cached.naturalWidth > 0)) {
      imageCacheRef.current.delete(src)
      imageCacheRef.current.set(src, cached)
      return Promise.resolve(cached)
    }

    const inFlight = imageLoadInFlightRef.current.get(src)
    if (inFlight) return inFlight

    const loading = new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image()
      image.crossOrigin = 'anonymous'
      image.decoding = 'async'
      image.onload = () => {
        imageLoadInFlightRef.current.delete(src)
        imageCacheRef.current.delete(src)
        imageCacheRef.current.set(src, image)
        while (imageCacheRef.current.size > MAX_CACHED_SOURCE_IMAGES) {
          const oldestSrc = imageCacheRef.current.keys().next().value
          if (oldestSrc === undefined) break
          imageCacheRef.current.delete(oldestSrc)
        }
        resolve(image)
      }
      image.onerror = () => {
        imageLoadInFlightRef.current.delete(src)
        reject(new Error(`Unable to load image: ${src}`))
      }
      image.src = src
    })
    imageLoadInFlightRef.current.set(src, loading)
    return loading
  }, [])

  const getOrCreateProxy = useCallback((photo: Photo, image: HTMLImageElement): HTMLCanvasElement => {
    const existing = previewProxyRef.current.get(photo.id)
    if (existing) {
      previewProxyRef.current.delete(photo.id)
      previewProxyRef.current.set(photo.id, existing)
      return existing
    }

    const naturalW = image.naturalWidth || image.width
    const naturalH = image.naturalHeight || image.height
    const scale = Math.min(1, MAX_PREVIEW_DIM / Math.max(naturalW, naturalH))
    const proxy = document.createElement('canvas')
    proxy.width = Math.max(1, Math.round(naturalW * scale))
    proxy.height = Math.max(1, Math.round(naturalH * scale))
    const context = proxy.getContext('2d')
    if (context) {
      context.imageSmoothingEnabled = true
      context.imageSmoothingQuality = 'high'
      context.drawImage(image, 0, 0, proxy.width, proxy.height)
    }
    previewProxyRef.current.set(photo.id, proxy)
    while (previewProxyRef.current.size > MAX_CACHED_PREVIEW_PROXIES) {
      const oldestId = previewProxyRef.current.keys().next().value
      if (oldestId === undefined) break
      const oldestProxy = previewProxyRef.current.get(oldestId)
      if (oldestProxy) releaseCanvases([oldestProxy])
      previewProxyRef.current.delete(oldestId)
    }
    return proxy
  }, [])

  /* ---- Feature hooks ---- */
  const crop = useCrop({
    activePhotoId: activePhoto?.id,
    previewCanvasRef,
    processedPreviewCanvasRef,
    cropAppliedByPhoto,
    setCropAppliedByPhoto,
    customAspectRatio,
    recordHistory: () => recordHistoryRef.current(),
    setStatus,
  })
  const {
    cropMode,
    setCropMode,
    toggleCropMode,
    cropAspect,
    setCropAspect,
    cropRotation,
    setCropRotation,
    cropStraighten,
    setCropStraighten,
    cropGuide,
    setCropGuide,
    cropCursor,
    cropRect,
    cropRectRef,
    cropApplied,
    setCropRectByPhoto,
    setCropRectFor,
    setCropAppliedFor,
    canvasHandlers,
    handleCropRotate,
    handleRotatePhoto,
    handleCropApply,
    handleCropClear,
  } = crop
  const cropAspectRef = useRef(cropAspect)
  cropAspectRef.current = cropAspect
  const cropStraightenRef = useRef(cropStraighten)
  cropStraightenRef.current = cropStraighten
  const cropGuideRef = useRef(cropGuide)
  cropGuideRef.current = cropGuide
  const customAspectRatioRef = useRef(customAspectRatio)
  customAspectRatioRef.current = customAspectRatio

  const { zoom, panOffset, isPanning, applyZoom, fitPreview, setZoomLevel, panHandlers } = useZoomPan(canvasPanelRef, {
    cropMode,
    resetKey: activePhoto?.id,
  })

  /* ---- Setting writers ---- */
  const commitSettings = (next: AdjustmentSettings) => {
    if (!activePhoto) return
    setSettingsByPhoto((current) => ({ ...current, [activePhoto.id]: next }))
  }

  const updateSetting = (key: SliderKey, value: number) => commitSettings({ ...activeSettings, [key]: value })

  /* ---- History ---- */
  const captureSnapshot = (photoId: number | null = activePhoto?.id ?? null, full = false): HistoryEntry => ({
    photoId,
    settings: photoId !== null ? settingsByPhoto[photoId] ?? NEUTRAL_SETTINGS : NEUTRAL_SETTINGS,
    cropAppliedByPhoto,
    cropRotation,
    cloneStrokesByPhoto,
    ...(full ? { allSettings: settingsByPhoto } : {}),
  })

  const recordHistory = (full = false) => {
    setUndoStack((current) => [...current.slice(-49), captureSnapshot(undefined, full)])
    setRedoStack([])
  }
  recordHistoryRef.current = recordHistory

  const restoreSnapshot = (snapshot: HistoryEntry) => {
    const { photoId } = snapshot
    const existingIds = new Set(photos.map((photo) => photo.id))

    if (snapshot.allSettings) {
      const all = snapshot.allSettings
      setSettingsByPhoto((current) => ({
        ...current,
        ...Object.fromEntries(Object.entries(all).filter(([id]) => existingIds.has(Number(id)))),
      }))
    }

    if (photoId !== null) {
      const index = photos.findIndex((photo) => photo.id === photoId)
      if (index >= 0) {
        setSettingsByPhoto((current) => ({ ...current, [photoId]: snapshot.settings }))
        setSelectedPhotoIndex(index)
      }
    }
    setCropAppliedByPhoto(
      Object.fromEntries(Object.entries(snapshot.cropAppliedByPhoto).filter(([id]) => existingIds.has(Number(id)))),
    )
    setCropRotation(snapshot.cropRotation)
    setCloneStrokesByPhoto(Object.fromEntries(Object.entries(snapshot.cloneStrokesByPhoto).filter(([id]) => existingIds.has(Number(id)))))
    setCropRectByPhoto({})
    setCropMode(false)
  }

  const handleUndo = () => {
    const previous = undoStack[undoStack.length - 1]
    if (!previous) return
    setUndoStack((current) => current.slice(0, -1))
    setRedoStack((current) => [...current, captureSnapshot(previous.photoId, Boolean(previous.allSettings))])
    restoreSnapshot(previous)
    setStatus('Change undone')
  }

  const handleRedo = () => {
    const next = redoStack[redoStack.length - 1]
    if (!next) return
    setRedoStack((current) => current.slice(0, -1))
    setUndoStack((current) => [...current, captureSnapshot(next.photoId, Boolean(next.allSettings))])
    restoreSnapshot(next)
    setStatus('Change redone')
  }

  /* ---- Thumbnails / resource cleanup ---- */
  const generateThumbnails = (photoList: Photo[]) => {
    const generateThumbnail = async (photo: Photo) => {
      try {
        const image = await loadImageResource(photo.url)
        const targetSize = 160
        const scale = Math.min(targetSize / image.naturalWidth, targetSize / image.naturalHeight, 1)
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
        const context = canvas.getContext('2d')
        if (!context) return
        context.drawImage(image, 0, 0, canvas.width, canvas.height)
        const thumbnailUrl = canvas.toDataURL('image/jpeg', 0.75)
        setPhotos((current) =>
          current.map((p) =>
            p.id === photo.id ? { ...p, thumbnailUrl, width: image.naturalWidth, height: image.naturalHeight } : p,
          ),
        )
      } catch {
        // fall back to the full-size url
      }
    }

    let nextIndex = 0
    const workerCount = Math.min(2, photoList.length)
    void Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < photoList.length) {
          const photo = photoList[nextIndex++]
          await generateThumbnail(photo)
        }
      }),
    )
  }

  /** Frees only the given photos' resources (the other photos keep their caches). */
  const releasePhotos = (list: Photo[]) => {
    list.forEach((photo) => {
      imageCacheRef.current.delete(photo.url)
      const proxy = previewProxyRef.current.get(photo.id)
      if (proxy) releaseCanvases([proxy])
      previewProxyRef.current.delete(photo.id)
      if (photo.url.startsWith('blob:')) URL.revokeObjectURL(photo.url)
    })
  }

  /* ---- Importing photos ---- */
  const addPhotos = (incoming: Photo[], sourceLabel: string, skipped = 0) => {
    if (incoming.length === 0) return
    setPhotos((current) => [...current, ...incoming])
    setSelectedPhotoIndex(photos.length + incoming.length - 1)
    setSettingsByPhoto((current) => ({
      ...current,
      ...Object.fromEntries(incoming.map((photo) => [photo.id, NEUTRAL_SETTINGS])),
    }))

    if (applyAutoCorrectionOnImport) {
      incoming.forEach(async (photo) => {
        try {
          const image = await loadImageResource(photo.url)
          const corrected = analyzeForPrint(image, NEUTRAL_SETTINGS)
          setSettingsByPhoto((current) => ({ ...current, [photo.id]: corrected }))
        } catch {
          // leave the photo neutral if analysis fails
        }
      })
    }

    generateThumbnails(incoming)
    setStatus(
      `${incoming.length} photo(s) loaded${sourceLabel}${skipped > 0 ? ` (${skipped} non-image file(s) skipped)` : ''}`,
    )
  }

  const appendFiles = async (files: File[]) => {
    const images = files.filter(
      (file) =>
        file.type.startsWith('image/') ||
        /\.(jpe?g|png|webp|heic|heif|crw|cr2|cr3|nef|nrw|arw|srf|sr2|raf|rw2|rwl|orf|ori|pef|srw|dng|iiq|3fr|fff|mos|mrw|kdc|dcr|dcs|erf|mef|x3f|ari)$/i.test(file.name),
    )

    if (images.length === 0) {
      if (files.length > 0) setStatus('No image files found in the selection.')
      return
    }

    const bridge = getBridge()
    const incoming: Photo[] = []
    let heicWithoutPath = 0
    let rawDecodeFailed = 0

    for (const file of images) {
      let filePath = ''
      try {
        filePath = bridge?.getPathForFile?.(file) || (file as File & { path?: string }).path || ''
      } catch {
        // path lookup failed; fall back to the file name below
      }

      const isHeic = /\.(heic|heif)$/i.test(file.name)
      const isRaw = /\.(crw|cr2|cr3|nef|nrw|arw|srf|sr2|raf|rw2|rwl|orf|ori|pef|srw|dng|iiq|3fr|fff|mos|mrw|kdc|dcr|dcs|erf|mef|x3f|ari)$/i.test(file.name)
      if (isHeic && !filePath) {
        heicWithoutPath++
        continue
      }

      let url = filePath ? toAppFileUrl(filePath) : URL.createObjectURL(file)
      if (isRaw) {
        try {
          url = await decodeRawImage(file)
        } catch {
          rawDecodeFailed++
          continue
        }
      }

      incoming.push({ id: nextPhotoId(), name: file.name, url, path: filePath || file.name, receivedAt: file.lastModified })
    }

    addPhotos(incoming, ' into the pipeline', files.length - images.length + heicWithoutPath)
    if (heicWithoutPath > 0 || rawDecodeFailed > 0) {
      setStatus(incoming.length + ' photo(s) loaded; ' + heicWithoutPath + ' HEIC/HEIF file(s) skipped because their original file paths could not be accessed; ' + rawDecodeFailed + ' RAW file(s) could not be decoded.')
    }
  }

  const handleFilesSelected = (event: React.ChangeEvent<HTMLInputElement>) => {
    void appendFiles(Array.from(event.target.files ?? []))
    event.target.value = ''
  }

  const handleAddPhotos = () => fileInputRef.current?.click()

  const handleOpenNativeDialog = async () => {
    const bridge = getBridge()
    if (!bridge?.openImagePicker) {
      fileInputRef.current?.click()
      return
    }

    try {
      const result = await bridge.openImagePicker()
      if (!result || result.canceled || !Array.isArray(result.filePaths)) return

      // Pixels are streamed from disk through the polaroid-file:// protocol (no base64 over IPC).
      const incoming: Photo[] = []
      let rawDecodeFailed = 0
      for (let index = 0; index < result.filePaths.length; index++) {
        const filePath = result.filePaths[index]
        const name = filePath.split(/[\\/]/).pop() ?? 'photo'
        let url = toAppFileUrl(filePath)
        if (/\.(crw|cr2|cr3|nef|nrw|arw|srf|sr2|raf|rw2|rwl|orf|ori|pef|srw|dng|iiq|3fr|fff|mos|mrw|kdc|dcr|dcs|erf|mef|x3f|ari)$/i.test(name)) {
          try {
            const response = await fetch(url)
            if (!response.ok) throw new Error('Unable to read the selected RAW file.')
            url = await decodeRawImage(await response.blob())
          } catch {
            rawDecodeFailed++
            continue
          }
        }
        incoming.push({ id: nextPhotoId(), name, url, path: filePath, receivedAt: result.fileModifiedTimes?.[index] ?? undefined })
      }
      addPhotos(incoming, ' from the native dialog')
      if (rawDecodeFailed > 0) setStatus(incoming.length + ' photo(s) loaded; ' + rawDecodeFailed + ' RAW file(s) could not be decoded.')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to open the image picker.')
    }
  }

  const resetWorkspace = () => {
    releasePhotos(photos)
    setPhotos([])
    setSettingsByPhoto({})
    setCropAppliedByPhoto({})
    setCloneStrokesByPhoto({})
    setCropRectByPhoto({})
    setCropMode(false)
    setCropRotation(0)
    setSelectedPhotoIndex(0)
    setUndoStack([])
    setRedoStack([])
  }

  const handleDeleteSelectedImage = () => {
    const target = activePhoto
    if (!target) return
    const id = target.id
    releasePhotos([target])
    setPhotos(photos.filter((photo) => photo.id !== id))
    setSettingsByPhoto(Object.fromEntries(Object.entries(settingsByPhoto).filter(([k]) => k !== String(id))))
    setCropAppliedByPhoto(Object.fromEntries(Object.entries(cropAppliedByPhoto).filter(([k]) => k !== String(id))))
    setCloneStrokesByPhoto((current) => Object.fromEntries(Object.entries(current).filter(([k]) => k !== String(id))))
    setCropRectByPhoto((current) => Object.fromEntries(Object.entries(current).filter(([k]) => k !== String(id))))
    setUndoStack((current) => current.filter((entry) => entry.photoId !== id))
    setRedoStack((current) => current.filter((entry) => entry.photoId !== id))
    setSelectedPhotoIndex(Math.max(0, selectedPhotoIndex - 1))
    setStatus('Image deleted')
  }

  const handleImpositionBuilder = () => {
    setImpositionDocument((current) => current ?? createNewImpositionDocument())
    setShowImpositionBuilder(true)
  }

  const handleCloseImpositionBuilder = () => {
    setSelectedPhotoIndex(-1)
    setShowImpositionBuilder(false)
  }

  const handleOpenCollageEditor = () => {
    setShowCollageEditor(true)
  }

  const handleCloseCollageEditor = () => {
    setSelectedPhotoIndex(-1)
    setShowCollageEditor(false)
  }

  const handlePlacePhotoOnImposition = async (photo: Photo, sheetId: string) => {
    try {
      const image = await loadImageResource(photo.url)
      const sourcePath = photo.url.startsWith('data:') ? null : getFolderOf(photo.path) ? photo.path : null
      let dataUrl: string | null = photo.url.startsWith('data:') ? photo.url : null
      if (!sourcePath && !dataUrl) {
        const response = await fetch(photo.url)
        if (!response.ok) throw new Error(`Unable to read ${photo.name}.`)
        const blob = await response.blob()
        dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(reader.error ?? new Error(`Unable to read ${photo.name}.`))
          reader.readAsDataURL(blob)
        })
      }

      const assetId = crypto.randomUUID()
      const designId = crypto.randomUUID()
      const objectId = crypto.randomUUID()
      setImpositionDocument((current) => {
        if (!current) return current
        const sheet = current.sheets.find((item) => item.id === sheetId)
        if (!sheet) throw new Error('The selected imposition sheet no longer exists.')
        const sheetDimensions = resolveSheetDimensionsMm(sheet)
        const availableWidth = Math.max(10, sheetDimensions.widthMm - sheet.marginsMm.left - sheet.marginsMm.right)
        const availableHeight = Math.max(10, sheetDimensions.heightMm - sheet.marginsMm.top - sheet.marginsMm.bottom)
        const crop = cropAppliedByPhoto[photo.id] ?? null
        const aspectRatio = getCroppedArtworkAspectRatio(image.naturalWidth, image.naturalHeight, crop)
        const widthMm = Math.min(60, availableWidth)
        const heightMm = Math.min(widthMm / aspectRatio, availableHeight)
        const actualWidthMm = Math.min(widthMm, heightMm * aspectRatio)
        const index = current.designs.length
        const columns = Math.max(1, Math.floor(availableWidth / (actualWidthMm + sheet.layout.horizontalGapMm)))
        const xMm = sheet.marginsMm.left + (index % columns) * (actualWidthMm + sheet.layout.horizontalGapMm)
        const yMm = sheet.marginsMm.top + Math.floor(index / columns) * (heightMm + sheet.layout.verticalGapMm)
        const layer = sheet.layers.find((item) => !item.locked) ?? sheet.layers[0]
        if (!layer) throw new Error('Add an unlocked layer before placing artwork.')
        const asset = {
          id: assetId,
          name: photo.name,
          mimeType: photo.url.startsWith('data:') ? photo.url.slice(5, photo.url.indexOf(';')) : 'image/*',
          sourcePath,
          dataUrl,
          widthPx: image.naturalWidth,
          heightPx: image.naturalHeight,
        }
        const design = {
          id: designId,
          name: photo.name,
          assetId,
          widthMm: actualWidthMm,
          heightMm,
          quantity: 1,
          allowRotation: true,
          settings: settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS,
          crop: crop ? { ...crop } : null,
        }
        const object = {
          id: objectId,
          layerId: layer.id,
          name: photo.name,
          type: 'image' as const,
          designId,
          fit: 'contain' as const,
          flipX: false,
          flipY: false,
          xMm,
          yMm,
          widthMm: actualWidthMm,
          heightMm,
          rotationDeg: 0,
          scaleX: 1,
          scaleY: 1,
          locked: false,
          visible: true,
        }
        return {
          ...current,
          assets: [...current.assets, asset],
          designs: [...current.designs, design],
          sheets: current.sheets.map((item) => (
            item.id === sheet.id ? { ...item, objects: [...item.objects, object] } : item
          )),
        }
      })
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to place artwork.')
    }
  }

  const handlePrepareAllPhotosForImposition = async (
    targetPhotos: Photo[],
    sourceDocument: ImpositionDocument,
    sheetId: string,
  ): Promise<ImpositionDocument> => {
    const sheet = sourceDocument.sheets.find((item) => item.id === sheetId)
    if (!sheet) throw new Error('The selected imposition sheet no longer exists.')
    const dimensions = resolveSheetDimensionsMm(sheet)
    const availableWidth = Math.max(10, dimensions.widthMm - sheet.marginsMm.left - sheet.marginsMm.right)
    const availableHeight = Math.max(10, dimensions.heightMm - sheet.marginsMm.top - sheet.marginsMm.bottom)
    const assets = [...sourceDocument.assets]
    const designs = [...sourceDocument.designs]

    for (const photo of targetPhotos) {
      const sourcePath = photo.url.startsWith('data:') || !getFolderOf(photo.path) ? null : photo.path
      if (assets.some((asset) => (
        sourcePath ? asset.sourcePath === sourcePath : photo.url.startsWith('data:') && asset.dataUrl === photo.url
      ))) continue

      const image = await loadImageResource(photo.url)
      let dataUrl: string | null = photo.url.startsWith('data:') ? photo.url : null
      if (!sourcePath && !dataUrl) {
        const response = await fetch(photo.url)
        if (!response.ok) throw new Error(`Unable to read ${photo.name}.`)
        const blob = await response.blob()
        dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(reader.error ?? new Error(`Unable to read ${photo.name}.`))
          reader.readAsDataURL(blob)
        })
      }
      if (assets.some((asset) => (
        (sourcePath && asset.sourcePath === sourcePath) || (dataUrl && asset.dataUrl === dataUrl)
      ))) continue

      const crop = cropAppliedByPhoto[photo.id] ?? null
      const aspectRatio = getCroppedArtworkAspectRatio(image.naturalWidth, image.naturalHeight, crop)
      const widthMm = Math.min(60, availableWidth)
      const heightMm = Math.min(widthMm / aspectRatio, availableHeight)
      const actualWidthMm = Math.min(widthMm, heightMm * aspectRatio)
      const assetId = crypto.randomUUID()
      assets.push({
        id: assetId,
        name: photo.name,
        mimeType: photo.url.startsWith('data:') ? photo.url.slice(5, photo.url.indexOf(';')) : 'image/*',
        sourcePath,
        dataUrl,
        widthPx: image.naturalWidth,
        heightPx: image.naturalHeight,
      })
      designs.push({
        id: crypto.randomUUID(),
        name: photo.name,
        assetId,
        widthMm: actualWidthMm,
        heightMm,
        quantity: 1,
        allowRotation: true,
        settings: settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS,
        crop: crop ? { ...crop } : null,
      })
    }

    return { ...sourceDocument, assets, designs }
  }

  const handleRemoveAllImages = () => {
    if (photos.length === 0) return
    if (!window.confirm('Remove all images?')) return
    resetWorkspace()
    setStatus('All images removed')
  }

  const selectPhoto = (index: number) => {
    if (!photos[index]) return
    setSelectedPhotoIndex(index)
  }

  /* ---- Projects (build / save / open live in useProject) ---- */
  const applyRestored = ({ project, entries }: RestoredProject, label: string) => {
    releasePhotos(photos)
    const restoredPhotos = entries.map((entry) => entry.photo)
    setPhotos(restoredPhotos)
    setSettingsByPhoto(
      Object.fromEntries(
        entries.map(({ saved, photo }) => [
          photo.id,
          { ...NEUTRAL_SETTINGS, ...(saved.settings ?? project.settings ?? {}) },
        ]),
      ),
    )
    setCropAppliedByPhoto(Object.fromEntries(entries.map(({ saved, photo }) => [photo.id, saved.cropApplied ?? null])))
    setCloneStrokesByPhoto(Object.fromEntries(entries.map(({ saved, photo }) => [photo.id, saved.cloneStrokes ?? []])))
    setCropRectByPhoto({})
    setPreset(project.preset ?? 'mini')
    setPaperSize(project.paperSize ?? '13x19')
    setSelectedPhotoIndex(Math.min(project.selectedPhotoIndex ?? 0, Math.max(0, restoredPhotos.length - 1)))
    setExportFormat(project.exportFormat ?? 'pdf')
    setExportPageCount(project.exportPageCount ?? 1)
    setExportOrientation(project.exportOrientation ?? 'portrait')
    setExportAutoRotate(project.exportAutoRotate ?? true)
    setExportFillOrder(project.exportFillOrder ?? 'columns-first')
    setExportJobCard(project.exportJobCard ?? true)
    setFillBlur(project.fillBlur ?? true)
    setExportGridOffsetX(project.exportGridOffsetX ?? 0)
    setExportGridOffsetY(project.exportGridOffsetY ?? 0)
    setCropMode(false)
    setCropRotation(0)
    setUndoStack([])
    setRedoStack([])
    setLastOutputDir(null)
    generateThumbnails(restoredPhotos)
    setStatus(`${label} ${restoredPhotos.length} photo(s)`)
  }

  const {
    projectInputRef,
    buildProject,
    restoreProject,
    handleSaveProject,
    handleOpenProject,
    handleProjectFileSelected,
    handleDroppedProjectFile,
  } = useProject({
    photos,
    snapshot: {
      settingsByPhoto,
      cropAppliedByPhoto,
      cloneStrokesByPhoto,
      activeSettings,
      selectedPhotoIndex,
      preset,
      paperSize,
      exportFormat,
      exportPageCount,
      exportOrientation,
      exportAutoRotate,
      exportFillOrder,
      exportJobCard,
      exportGridOffsetX,
      exportGridOffsetY,
      fillBlur,
    },
    nextPhotoId,
    loadImageResource,
    applyRestored,
    setStatus,
    setLastOutputDir,
  })

  const handleDroppedFiles = (files: File[]) => {
    const projectFiles = files.filter((file) => /\.(json|polaroid)$/i.test(file.name))
    if (projectFiles.length > 1 || (projectFiles.length === 1 && files.length > 1)) {
      setStatus('Drop one project file by itself, or drop image files separately.')
      return
    }
    if (projectFiles.length === 1) {
      void handleDroppedProjectFile(projectFiles[0])
      return
    }
    void appendFiles(files)
  }

  const { lastAutosave, markDirty, recoverAutosave } = useAutosave({
    photos,
    buildProject,
    restoreProject,
    openProject: handleOpenProject,
    setStatus,
  })

  useEffect(() => {
    if (!impositionDocument) return
    const timer = window.setTimeout(() => {
      void writeImpositionAutosave({ savedAt: Date.now(), document: impositionDocument }).catch((error) => {
        setStatus(`Imposition autosave failed: ${error instanceof Error ? error.message : 'unknown error'}`)
      })
    }, 1500)
    return () => window.clearTimeout(timer)
  }, [impositionDocument])

  const handleRecoverAutosave = useCallback(async () => {
    try {
      const record = await readImpositionAutosave()
      if (record?.document) {
        const recoveredDocument = parseImpositionDocument(record.document)
        if (!window.confirm(`Recover imposition autosave from ${new Date(record.savedAt).toLocaleString()}?`)) return
        setImpositionDocument(recoveredDocument)
        setShowImpositionBuilder(true)
        setStatus('Recovered imposition autosave.')
        return
      }
    } catch (error) {
      setStatus(`Unable to recover imposition autosave: ${error instanceof Error ? error.message : 'unknown error'}`)
      return
    }
    void recoverAutosave()
  }, [recoverAutosave, setStatus])

  useEffect(() => {
    markDirty()
  }, [
    markDirty,
    photos,
    settingsByPhoto,
    cropAppliedByPhoto,
    cloneStrokesByPhoto,
    preset,
    paperSize,
    exportFormat,
    exportPageCount,
    exportOrientation,
    exportAutoRotate,
    exportFillOrder,
    exportJobCard,
    exportGridOffsetX,
    exportGridOffsetY,
    fillBlur,
  ])

  /* ---- Adjustments: copy / paste / reset / auto ---- */
  const handleCopyAdjustments = () => {
    if (!activePhoto) return
    const currentCrop = cropAppliedByPhoto[activePhoto.id] ?? null
    setAdjustmentClipboard({
      settings: { ...activeSettings },
      cropApplied: currentCrop ? { ...currentCrop } : null,
    })
    setStatus(`Copied adjustments${currentCrop ? ' & crop' : ''} from ${activePhoto.name}`)
  }

  const handlePasteAdjustments = (includeCrop: boolean) => {
    if (!activePhoto || !adjustmentClipboard) return
    recordHistory()
    commitSettings({ ...adjustmentClipboard.settings })

    if (includeCrop && adjustmentClipboard.cropApplied) {
      setCropAppliedFor(activePhoto.id, { ...adjustmentClipboard.cropApplied })
      setCropRectFor(activePhoto.id, null)
      setCropRotation(adjustmentClipboard.cropApplied.rotation ?? 0)
      setStatus(`Pasted adjustments with crop to ${activePhoto.name}`)
    } else {
      setStatus(`Pasted adjustments to ${activePhoto.name}`)
    }
  }

  const handleResetAdjustments = () => {
    if (!activePhoto) return
    recordHistory()
    commitSettings({ ...NEUTRAL_SETTINGS })
    setStatus(`Restored original appearance for ${activePhoto.name}`)
  }

  const handleAutoCorrect = async () => {
    if (!activePhoto) return
    const photo = activePhoto
    setStatus(`Analyzing ${photo.name} for print…`)

    try {
      const image = await loadImageResource(photo.url)
      const corrected = analyzeForPrint(image, settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS)
      recordHistory()
      setSettingsByPhoto((current) => ({ ...current, [photo.id]: corrected }))
      setStatus(`Print auto-correction applied to ${photo.name}`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Auto correction failed.')
    }
  }

  const handleAutoCorrectAll = async () => {
    if (photos.length === 0) return
    setStatus('Analyzing all photos for print…')

    try {
      const entries = await Promise.all(
        photos.map(async (photo) => {
          const image = await loadImageResource(photo.url)
          try {
            const corrected = analyzeForPrint(image, settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS)
            return [photo.id, corrected] as const
          } catch (e) {
            // Stop silent fallback: throw error instead of silently using original photo
            throw new Error(`Image processing failed for ${photo.name}: ${e instanceof Error ? e.message : String(e)}`)
          }
        }),
      )
      recordHistory(true) // full snapshot so one Undo reverts every photo
      setSettingsByPhoto((current) => ({ ...current, ...Object.fromEntries(entries) }))
      setStatus(`Print auto-correction applied to ${entries.length} photo(s)`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Auto correction failed.')
    }
  }

  const handleAutoWhiteBalance = async () => {
    if (!activePhoto) return
    const photo = activePhoto
    setStatus(`Analyzing white balance for ${photo.name}…`)

    try {
      const image = await loadImageResource(photo.url)
      const whiteBalance = analyzeWhiteBalance(image)
      recordHistory()
      setSettingsByPhoto((settings) => ({
        ...settings,
        [photo.id]: { ...(settings[photo.id] ?? NEUTRAL_SETTINGS), ...whiteBalance },
      }))
      setStatus(`Auto white balance applied to ${photo.name}`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Auto white balance failed.')
    }
  }

  const handleWhiteBalancePreset = (presetId: WhiteBalancePreset) => {
    setWhiteBalancePicking(false)
    if (presetId === 'auto') {
      void handleAutoWhiteBalance()
      return
    }

    const preset = WHITE_BALANCE_PRESETS.find(({ id }) => id === presetId)
    if (!activePhoto || !preset || !('temperature' in preset)) return

    recordHistory()
    setSettingsByPhoto((settings) => ({
      ...settings,
      [activePhoto.id]: {
        ...(settings[activePhoto.id] ?? NEUTRAL_SETTINGS),
        temperature: preset.temperature,
        tint: preset.tint,
      },
    }))
    setStatus(`${preset.label} white balance applied to ${activePhoto.name}`)
  }

  const toggleWhiteBalancePicker = () => {
    if (!activePhoto) return
    if (cropMode) {
      setStatus('Exit crop mode before using the white-balance eyedropper.')
      return
    }
    const next = !whiteBalancePicking
    setCloneStampActive(false);setCloneSource(null);setClonePointer(null)
    setWhiteBalancePicking(next)
    setStatus(next ? 'Click a neutral gray or white midtone in the photo.' : 'White-balance eyedropper cancelled.')
  }

  const handleToggleCropMode = () => {
    setCloneStampActive(false);setCloneSource(null);setClonePointer(null)
    setWhiteBalancePicking(false)
    setCropContextMenu(null)
    toggleCropMode()
  }

  const updateClonePointer = (event: ReactPointerEvent<HTMLCanvasElement>, source?: {x:number;y:number}, brushSize = cloneBrushSize, hardness = cloneBrushHardness) => {
    const canvas=event.currentTarget,panel=canvasPanelRef.current;if(!panel)return null
    const bounds=canvas.getBoundingClientRect(),panelBounds=panel.getBoundingClientRect()
    const position={x:clamp((event.clientX-bounds.left)/bounds.width,0,1),y:clamp((event.clientY-bounds.top)/bounds.height,0,1)}
    const activeStroke=cloneStrokeRef.current
    const marker=source??(activeStroke?{x:position.x+activeStroke.offsetX,y:position.y+activeStroke.offsetY}:cloneSource)
    setClonePointer({left:event.clientX-panelBounds.left,top:event.clientY-panelBounds.top,diameter:brushSize*bounds.width/Math.max(1,canvas.width),sourceLeft:marker?bounds.left-panelBounds.left+marker.x*bounds.width:-1000,sourceTop:marker?bounds.top-panelBounds.top+marker.y*bounds.height:-1000,hardness})
    return position
  }
  const renderClonePreview=(strokes:CloneStampStroke[])=>{
    const base=processedPreviewCanvasRef.current,target=previewCanvasRef.current;if(!base||!target)return
    const scratch=clonePreviewCanvasRef.current??(clonePreviewCanvasRef.current=document.createElement('canvas'))
    if(scratch.width!==target.width)scratch.width=target.width;if(scratch.height!==target.height)scratch.height=target.height
    const context=scratch.getContext('2d');if(!context)return
    context.clearRect(0,0,scratch.width,scratch.height);context.imageSmoothingEnabled=true;context.imageSmoothingQuality='high';context.drawImage(base,0,0,scratch.width,scratch.height)
    applyCloneStampStrokes(scratch,strokes)
    const output=target.getContext('2d');if(output){output.clearRect(0,0,target.width,target.height);output.drawImage(scratch,0,0)}
  }
  const handleCloneStampPointerDown=(event:ReactPointerEvent<HTMLCanvasElement>)=>{
    if(!cloneStampActive||cropMode||whiteBalancePicking||!activePhoto)return
    if(event.button===2&&event.altKey){
      event.preventDefault();event.stopPropagation()
      cloneBrushAdjustRef.current={pointerId:event.pointerId,startX:event.clientX,startY:event.clientY,startSize:cloneBrushSize,startHardness:cloneBrushHardness}
      event.currentTarget.setPointerCapture(event.pointerId)
      updateClonePointer(event)
      setCloneBrushAdjusting(true)
      setStatus('Adjust Clone Stamp: drag horizontally for size and vertically for hardness.')
      return
    }
    if(event.button!==0)return
    event.preventDefault();event.stopPropagation();const pos=updateClonePointer(event);if(!pos)return
    if(event.altKey){const source={x:pos.x,y:pos.y};setCloneSource(source);updateClonePointer(event,source);setStatus('Clone source selected. Paint over the area to retouch.');return}
    if(!cloneSource){setStatus('Hold Alt and click the photo to select a Clone Stamp source.');return}
    const ox=cloneSource.x-pos.x,oy=cloneSource.y-pos.y,point={x:pos.x,y:pos.y,sourceX:pos.x+ox,sourceY:pos.y+oy}
    cloneStrokeRef.current={photoId:activePhoto.id,pointerId:event.pointerId,points:[point],offsetX:ox,offsetY:oy};event.currentTarget.setPointerCapture(event.pointerId)
    const stroke:CloneStampStroke={points:[point],radius:cloneBrushSize/(2*Math.max(event.currentTarget.width,event.currentTarget.height)),hardness:cloneBrushHardness/100,opacity:cloneBrushOpacity/100}
    renderClonePreview([...(cloneStrokesByPhoto[activePhoto.id]??[]),stroke])
  }
  const handleCloneStampPointerMove=(event:ReactPointerEvent<HTMLCanvasElement>)=>{
    if(!cloneStampActive)return
    const adjusting=cloneBrushAdjustRef.current
    if(adjusting&&adjusting.pointerId===event.pointerId){
      event.preventDefault();event.stopPropagation()
      const nextSize=clamp(Math.round(adjusting.startSize+event.clientX-adjusting.startX),4,500)
      const nextHardness=clamp(Math.round(adjusting.startHardness+adjusting.startY-event.clientY),0,100)
      setCloneBrushSize(nextSize)
      setCloneBrushHardness(nextHardness)
      const canvasBounds=event.currentTarget.getBoundingClientRect()
      const canvasWidth=event.currentTarget.width
      setClonePointer(current=>current?{...current,diameter:nextSize*canvasBounds.width/Math.max(1,canvasWidth),hardness:nextHardness}:current)
      return
    }
    const pos=updateClonePointer(event),active=cloneStrokeRef.current;if(!active||active.pointerId!==event.pointerId||!pos)return
    event.preventDefault();event.stopPropagation();const points=active.points,prev=points[points.length-1],w=event.currentTarget.width,h=event.currentTarget.height
    const distance=Math.hypot((pos.x-prev.x)*w,(pos.y-prev.y)*h),steps=Math.max(1,Math.ceil(distance/Math.max(1,cloneBrushSize*.3)))
    for(let i=1;i<=steps;i++){const t=i/steps,x=prev.x+(pos.x-prev.x)*t,y=prev.y+(pos.y-prev.y)*t;points.push({x,y,sourceX:x+active.offsetX,sourceY:y+active.offsetY})}
    const stroke:CloneStampStroke={points,radius:cloneBrushSize/(2*Math.max(w,h)),hardness:cloneBrushHardness/100,opacity:cloneBrushOpacity/100}
    renderClonePreview([...(cloneStrokesByPhoto[active.photoId]??[]),stroke])
  }
  const finishCloneStampStroke=(event:ReactPointerEvent<HTMLCanvasElement>)=>{
    const adjusting=cloneBrushAdjustRef.current
    if(adjusting&&adjusting.pointerId===event.pointerId){
      event.preventDefault();event.stopPropagation();cloneBrushAdjustRef.current=null
      setCloneBrushAdjusting(false)
      if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId)
      setStatus(`Clone Stamp: ${cloneBrushSize}px size, ${cloneBrushHardness}% hardness.`)
      return
    }
    const active=cloneStrokeRef.current;if(!active||active.pointerId!==event.pointerId)return
    event.preventDefault();event.stopPropagation();cloneStrokeRef.current=null
    if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId)
    if(active.points.length){recordHistory();const stroke:CloneStampStroke={points:active.points,radius:cloneBrushSize/(2*Math.max(event.currentTarget.width,event.currentTarget.height)),hardness:cloneBrushHardness/100,opacity:cloneBrushOpacity/100};setCloneStrokesByPhoto(current=>({...current,[active.photoId]:[...(current[active.photoId]??[]),stroke]}))}
  }
  const toggleCloneStamp=()=>{const next=!cloneStampActive;setCloneStampActive(next);setCloneSource(null);setClonePointer(null);cloneStrokeRef.current=null;if(next){setCropMode(false);setWhiteBalancePicking(false);setShowOriginalPreview(false);setCropContextMenu(null);setStatus('Clone Stamp: Alt+click to sample; Alt+right-drag to adjust size and hardness; paint to clone.')}else setStatus('Clone Stamp tool closed.')}
  const handleWhiteBalancePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!whiteBalancePicking || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()

    const photo = activePhoto
    if (!photo) return
    const canvas = event.currentTarget
    const bounds = canvas.getBoundingClientRect()
    const x = Math.floor((event.clientX - bounds.left) * canvas.width / bounds.width)
    const y = Math.floor((event.clientY - bounds.top) * canvas.height / bounds.height)

    try {
      const pixel = canvas.getContext('2d')?.getImageData(
        clamp(x, 0, canvas.width - 1),
        clamp(y, 0, canvas.height - 1),
        1,
        1,
      ).data
      if (!pixel) throw new Error('Unable to sample the selected pixel.')

      const correction = analyzeWhiteBalanceSample(pixel[0], pixel[1], pixel[2])
      const current = settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS
      const whiteBalance = combineWhiteBalance(
        { temperature: current.temperature, tint: current.tint ?? 0 },
        correction,
      )
      recordHistory()
      setSettingsByPhoto((settings) => ({
        ...settings,
        [photo.id]: { ...(settings[photo.id] ?? NEUTRAL_SETTINGS), ...whiteBalance },
      }))
      setWhiteBalancePicking(false)
      setStatus(`White balance sampled from ${photo.name}`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to sample white balance.')
    }
  }

  useEffect(() => {
    setWhiteBalancePicking(false);setCloneSource(null);setClonePointer(null);cloneStrokeRef.current=null;setCloneStampActive(false)
  }, [activePhoto?.id])

  /* ---- Preview rendering ---- */
  useEffect(() => {
    if (!photos.length) {
      setSelectedPhotoIndex(0)
      return
    }
    setSelectedPhotoIndex((current) => Math.min(current, photos.length - 1))
  }, [photos.length])

  useEffect(() => {
    const canvas = previewCanvasRef.current
    if (!canvas) return

    if (!activePhoto) {
      canvas.width = 720
      canvas.height = 420
      const context = canvas.getContext('2d')
      if (!context) return
      context.clearRect(0, 0, canvas.width, canvas.height)
      context.fillStyle = '#e7e7e7'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.fillStyle = '#7a7a7a'
      context.font = '300 22px Arial'
      context.textAlign = 'center'
      context.fillText('No photo loaded yet', canvas.width / 2, canvas.height / 2)
      setHistogram(EMPTY_HISTOGRAM)
      return
    }

    let cancelled = false
    if (renderRafRef.current) cancelAnimationFrame(renderRafRef.current)

    renderRafRef.current = requestAnimationFrame(() => {
      loadImageResource(activePhoto.url)
        .then(async (image) => {
          if (cancelled) return

          const proxy = getOrCreateProxy(activePhoto, image)
          // Per-pixel work runs in a worker; only the newest slider value is ever processed.
          const processed = showOriginalPreview
            ? proxy
            : await renderProcessedImageAsync(proxy, activeSettings, { channel: 'preview' })
          if (cancelled) return

          const target = previewCanvasRef.current
          if (!target) return
          const display = cropApplied ? createCroppedCanvas(processed, cropApplied) : processed
          processedPreviewCanvasRef.current = display
          const cropDisplay = cropMode
            ? createRotatedCanvas(display, cropStraightenRef.current, true)
            : display

          const scale = Math.min(MAX_PREVIEW_CANVAS / cropDisplay.width, MAX_PREVIEW_CANVAS / cropDisplay.height, 1)
          target.width = Math.max(1, Math.round(cropDisplay.width * scale))
          target.height = Math.max(1, Math.round(cropDisplay.height * scale))

          const context = target.getContext('2d')
          if (!context) return
          context.clearRect(0, 0, target.width, target.height)
          context.imageSmoothingEnabled = true
          context.imageSmoothingQuality = 'high'
          context.drawImage(cropDisplay, 0, 0, target.width, target.height)
          if (!showOriginalPreview && cloneStrokesByPhoto[activePhoto.id]?.length) {
            applyCloneStampStrokes(target, cloneStrokesByPhoto[activePhoto.id])
          }

          if (cropMode) {
            const activeCropAspect = cropAspectRef.current
            const fullRect = { x: 0, y: 0, width: target.width, height: target.height }
            const rect = cropRectRef.current ?? fitCropRectToAspect(
              fullRect,
              getAspectValue(activeCropAspect, customAspectRatioRef.current),
            )
            if (!cropRectRef.current) setCropRectFor(activePhoto.id, rect, fullRect)
            drawCropOverlay(
              target,
              cropDisplay,
              rect,
              true,
              activeCropAspect,
              customAspectRatioRef.current,
              cropGuideRef.current,
            )
          }

          setHistogram(getHistogram(display))
        })
        .catch((error) => {
          if (cancelled || isSuperseded(error)) return
          setStatus(error instanceof Error ? error.message : 'Unable to render the selected photo.')
        })
    })

    return () => {
      cancelled = true
      if (renderRafRef.current) cancelAnimationFrame(renderRafRef.current)
    }
    // Keyed on the photo id (not the object) so a finished thumbnail doesn't trigger a re-render of the preview.
    // cropAspect / crop rect changes are handled by the overlay effect inside useCrop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePhoto?.id, activeSettings, cropApplied, showOriginalPreview, cropMode, cloneStrokesByPhoto])

  /* ---- Export ---- */
  /** Builds one photo "card" (processed, cropped, fitted to the photo opening).
   *  Used by both the real export and the export preview, so they always match. */
  const buildCard: BuildCard = useCallback(
    async (photo, targetWidth, targetHeight, { preview, blurRadius }) => {
      let processed: HTMLCanvasElement | null = null
      let cropped: HTMLCanvasElement | null = null
      let card: HTMLCanvasElement | null = null
      let scaledSource: HTMLCanvasElement | null = null
      try {
        const appliedCrop = cropAppliedByPhoto[photo.id] ?? null
        let source: HTMLImageElement | HTMLCanvasElement
        if (preview) {
          const cachedProxy = previewProxyRef.current.get(photo.id)
          if (cachedProxy) {
            previewProxyRef.current.delete(photo.id)
            previewProxyRef.current.set(photo.id, cachedProxy)
            source = cachedProxy
          } else {
            const image = await loadImageResource(photo.url)
            source = getOrCreateProxy(photo, image)
          }
          const previewScale = Math.min(
            1,
            Math.max(targetWidth, targetHeight) / Math.max(source.width, source.height),
          )
          if (previewScale < 1) {
            scaledSource = document.createElement('canvas')
            scaledSource.width = Math.max(1, Math.round(source.width * previewScale))
            scaledSource.height = Math.max(1, Math.round(source.height * previewScale))
            const context = scaledSource.getContext('2d')
            if (!context) throw new Error('Unable to downsample source image for preview.')
            context.imageSmoothingQuality = 'high'
            context.drawImage(source, 0, 0, scaledSource.width, scaledSource.height)
            source = scaledSource
          }
        } else {
          const image = await loadImageResource(photo.url)
          const sourceWidth = image.naturalWidth || image.width
          const sourceHeight = image.naturalHeight || image.height
          const cropDimensions = appliedCrop
            ? getCroppedCanvasDimensions(sourceWidth, sourceHeight, appliedCrop)
            : { width: sourceWidth, height: sourceHeight }
          const maxProcessingDimension = Math.max(targetWidth, targetHeight) * 3
          const processingScale = Math.min(
            1,
            maxProcessingDimension / Math.max(cropDimensions.width, cropDimensions.height),
          )
          if (processingScale < 1) {
            scaledSource = document.createElement('canvas')
            scaledSource.width = Math.max(1, Math.round(sourceWidth * processingScale))
            scaledSource.height = Math.max(1, Math.round(sourceHeight * processingScale))
            const context = scaledSource.getContext('2d')
            if (!context) throw new Error('Unable to downsample source image for export.')
            context.imageSmoothingQuality = 'high'
            context.drawImage(image, 0, 0, scaledSource.width, scaledSource.height)
            source = scaledSource
          } else {
            source = image
          }
        }
        processed = await renderProcessedImageAsync(source, settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS, {
          channel: preview ? 'preview' : 'export',
        })
        cropped = appliedCrop ? createCroppedCanvas(processed, appliedCrop) : processed
        if (cloneStrokesByPhoto[photo.id]?.length) {
          applyCloneStampStrokes(cropped, cloneStrokesByPhoto[photo.id])
        }

        // Every photo is fitted to the photo opening so it can never be stretched.
        // Change 'contain' to 'cover' to fill the whole opening (edges get trimmed).
        card = fillBlur
          ? createBlurFillCanvas(cropped, targetWidth, targetHeight, exportAutoRotate, blurRadius)
          : createFitCanvas(cropped, targetWidth, targetHeight, exportAutoRotate, 'contain')
        return card
      } finally {
        imageCacheRef.current.delete(photo.url)
        if (scaledSource) releaseCanvases([scaledSource])
        if (processed && processed !== card) {
          processed.width = 0
          processed.height = 0
        }
        if (cropped && cropped !== processed && cropped !== card) {
          cropped.width = 0
          cropped.height = 0
        }
      }
    },
    [loadImageResource, getOrCreateProxy, settingsByPhoto, cropAppliedByPhoto, cloneStrokesByPhoto, fillBlur, exportAutoRotate],
  )

  const buildExportPageCards = async (
    startIndex: number,
    pageCapacity: number,
    photoW: number,
    photoH: number,
  ): Promise<HTMLCanvasElement[]> => {
    const cards: HTMLCanvasElement[] = []
    try {
      for (const photo of printPhotos.slice(startIndex, startIndex + pageCapacity)) {
        cards.push(await buildCard(photo, photoW, photoH, { preview: false }))
      }
    } catch (error) {
      releaseCanvases(cards)
      throw error
    }
    return cards
  }

  const handleExportSheet = async () => {
    if (printPhotos.length === 0) {
      setStatus('Select at least one photo before exporting.')
      return
    }

    setProcessing(true)
    setStatus('Processing images and building export sheet…')

    try {
      const processedAt = new Date()
      const { photoW, photoH } = PRESETS[preset]
      const layout = buildSheetLayout(PRESETS[preset], 1, paperSize, undefined, exportOrientation, exportJobCard)
      const maxImagesPerPage = layout.cols * layout.rows
      const minimumPages = Math.ceil(printPhotos.length / maxImagesPerPage)
      const pageCount = minimumPages
      const fillToCapacity = true
      // PDF pages use JPEG: embedding is a straight copy (PNG must be decoded) and the file stays far smaller.
      const mime = exportFormat === 'png' ? 'image/png' : exportFormat === 'webp' ? 'image/webp' : 'image/jpeg'
      const fileName = `${PRESETS[preset].label.toLowerCase().replace(/\s+/g, '-')}-sheet-${formatDateTimeForFilename(processedAt)}.${exportFormat}`
      const bridge = getBridge()

      if (exportFormat === 'pdf' && bridge?.saveExport) {
        const pdfPages: SheetPagePayload[] = []
        for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
          const { start: startIndex, end: endIndex } = getSheetPhotoRange(
            pageIndex,
            printPhotos.length,
            pageCount,
            maxImagesPerPage,
            fillToCapacity,
          )
          const pageCapacity = endIndex - startIndex
          setStatus(`Processing page ${pageIndex + 1} of ${pageCount}…`)
          const pageImages = await buildExportPageCards(startIndex, pageCapacity, photoW, photoH)
          try {
            pdfPages.push(...await buildSheetPages(
              pageImages,
              printPhotos.slice(startIndex, endIndex).map((photo) => photo.receivedAt),
              preset,
              paperSize,
              { offsetX: exportGridOffsetX, offsetY: exportGridOffsetY },
              pageCapacity,
              exportOrientation,
              processedAt,
              exportFillOrder,
              exportJobCard,
              customerPhoneNumber,
            ))
          } finally {
            releaseCanvases(pageImages)
          }
        }

        const result = await bridge.saveExport({
          mime: 'image/jpeg',
          defaultName: fileName,
          format: 'pdf',
          dpi: 300,
          pdfPages,
        })
        if (result.canceled) {
          setStatus('Export cancelled.')
          return
        }
        if (!result.ok) throw new Error(result.error ?? 'Export failed.')

        setLastOutputDir(result.filePath ?? null)
        setStatus(`Exported ${printPhotos.length} image(s) to ${result.filePath ?? 'a printable sheet'}.`)
        return
      }

      const buffers: ArrayBuffer[] = []
      for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
        const { start: startIndex, end: endIndex } = getSheetPhotoRange(
          pageIndex,
          printPhotos.length,
          pageCount,
          maxImagesPerPage,
          fillToCapacity,
        )
        const pageCapacity = endIndex - startIndex
        setStatus(`Processing page ${pageIndex + 1} of ${pageCount}…`)
        const pageImages = await buildExportPageCards(startIndex, pageCapacity, photoW, photoH)
        let sheet: HTMLCanvasElement | null = null
        try {
          // Cards are already processed by buildCard, so render the sheet with neutral settings.
          sheet = await renderSheet(
            pageImages,
            preset,
            NEUTRAL_SETTINGS,
            paperSize,
            exportAutoRotate,
            { offsetX: exportGridOffsetX, offsetY: exportGridOffsetY },
            exportOrientation,
            processedAt,
            exportFillOrder,
            exportJobCard,
            printPhotos.slice(startIndex, endIndex).map((photo) => photo.receivedAt),
            customerPhoneNumber,
          )
          buffers.push(await canvasToBytes(sheet, mime, 0.95))
        } finally {
          releaseCanvases(pageImages)
          if (sheet) releaseCanvases([sheet])
        }
      }

      if (bridge?.saveExport) {
        const result = await bridge.saveExport({
          buffers,
          mime,
          defaultName: fileName,
          format: exportFormat,
          dpi: 300,
        })

        if (result.canceled) {
          setStatus('Export cancelled.')
          return
        }
        if (!result.ok) throw new Error(result.error ?? 'Export failed.')

        setLastOutputDir(result.filePath ?? null)
        setStatus(`Exported ${printPhotos.length} image(s) to ${result.filePath ?? 'a printable sheet'}.`)
        return
      }

      // Browser fallback: download each sheet as an image (PDF needs the desktop app).
      const extension = mime === 'image/png' ? 'png' : 'jpg'
      const baseName = fileName.replace(/\.[^.]+$/, '')
      buffers.forEach((bytes, idx) => {
        const anchor = document.createElement('a')
        anchor.href = URL.createObjectURL(new Blob([bytes], { type: mime }))
        anchor.download = buffers.length === 1 ? `${baseName}.${extension}` : `${baseName}-${idx + 1}.${extension}`
        anchor.click()
        setTimeout(() => URL.revokeObjectURL(anchor.href), 1000)
      })
      setLastOutputDir('browser-download')
      setStatus(`Browser export created: ${baseName}.${extension}`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Export failed.')
    } finally {
      setProcessing(false)
    }
  }

  const handlePrintSheet = async () => {
    if (printPhotos.length === 0) {
      setStatus('Select at least one photo before printing.')
      return
    }

    const bridge = getBridge()
    if (!bridge?.openPrintPreview) {
      setStatus('Printing is available in the desktop app.')
      return
    }

    setProcessing(true)
    setStatus('Preparing print preview…')

    try {
      const processedAt = new Date()
      const { photoW, photoH } = PRESETS[preset]
      const layout = buildSheetLayout(PRESETS[preset], 1, paperSize, undefined, exportOrientation, exportJobCard)
      const maxImagesPerPage = layout.cols * layout.rows
      const minimumPages = Math.ceil(printPhotos.length / maxImagesPerPage)
      const pageCount = minimumPages
      const fillToCapacity = true
      const pages: SheetPagePayload[] = []
      for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
        const { start: startIndex, end: endIndex } = getSheetPhotoRange(
          pageIndex,
          printPhotos.length,
          pageCount,
          maxImagesPerPage,
          fillToCapacity,
        )
        const pageCapacity = endIndex - startIndex
        setStatus(`Preparing print page ${pageIndex + 1} of ${pageCount}…`)
        const pageImages = await buildExportPageCards(startIndex, pageCapacity, photoW, photoH)
        try {
          pages.push(...await buildSheetPages(
            pageImages,
            printPhotos.slice(startIndex, endIndex).map((photo) => photo.receivedAt),
            preset,
            paperSize,
            { offsetX: exportGridOffsetX, offsetY: exportGridOffsetY },
            pageCapacity,
            exportOrientation,
            processedAt,
            exportFillOrder,
            exportJobCard,
            customerPhoneNumber,
          ))
        } finally {
          releaseCanvases(pageImages)
        }
      }
      const result = await bridge.openPrintPreview({ pages, dpi: 300 })
      if (!result.ok) throw new Error(result.error ?? 'Unable to open print preview.')

      setStatus('Print preview opened. Choose Print to select a printer and print options.')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to prepare print preview.')
    } finally {
      setProcessing(false)
    }
  }

  const openExportDialog = () => {
    if (photos.length === 0) {
      setStatus('Select at least one photo before exporting.')
      return
    }
    setShowExportDialog(true)
    setExportPreviewPage(0)
  }

  const finalizeExport = async () => {
    setShowExportDialog(false)
    await handleExportSheet()
  }

  /* ---- Keyboard shortcuts ---- */
  shortcutRef.current = (event) => {
    const target = event.target as HTMLElement | null
    const tag = target?.tagName
    const inputType = (target as HTMLInputElement | null)?.type
    const isRange = tag === 'INPUT' && inputType === 'range'
    const isTyping = tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && !isRange && inputType !== 'checkbox')
    const mod = event.ctrlKey || event.metaKey
    const key = event.key.toLowerCase()

    if (mod && key === 's' && !showExportDialog) {
      event.preventDefault()
      void handleSaveProject()
      return
    }

    if (mod && key === 'o' && !showExportDialog) {
      event.preventDefault()
      void handleOpenProject()
      return
    }

    if (mod && key === 'p') {
      event.preventDefault()
      if (!isTyping) {
        if (showExportDialog) void handlePrintSheet()
        else openExportDialog()
      }
      return
    }

    if (mod && (key === 'z' || key === 'y')) {
      if (isTyping || showExportDialog) return
      event.preventDefault()
      if (key === 'y' || event.shiftKey) handleRedo()
      else handleUndo()
      return
    }

    if (event.key === 'Escape') {
      if (showExportDialog) {
        setShowExportDialog(false)
      } else if (cropContextMenu) {
        setCropContextMenu(null)
      } else if (cloneStampActive) {
        setCloneStampActive(false); setCloneSource(null); setClonePointer(null); cloneStrokeRef.current=null
        setStatus('Clone Stamp tool closed.')
      } else if (whiteBalancePicking) {
        setWhiteBalancePicking(false)
        setStatus('White-balance eyedropper cancelled.')
      } else if (cropMode) {
        setCropMode(false)
        if (activePhoto) setCropRectFor(activePhoto.id, null)
      }
      return
    }

    if (
      event.key === 'Enter' &&
      cropMode &&
      cropRect &&
      !cropContextMenu &&
      !mod &&
      !event.repeat &&
      !showExportDialog &&
      (cropAspect !== 'Custom' || customAspectValid)
    ) {
      event.preventDefault()
      handleCropApply()
      return
    }

    if (
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      !mod &&
      !isTyping &&
      !isRange &&
      !showExportDialog &&
      photos.length > 0
    ) {
      event.preventDefault()
      selectPhoto(clamp(selectedPhotoIndex + (event.key === 'ArrowLeft' ? -1 : 1), 0, photos.length - 1))
    }

    if (!mod && !isTyping && !isRange && !showExportDialog) {
      if (key === 'i') {
        event.preventDefault()
        if (event.shiftKey) void handleOpenNativeDialog()
        else toggleWhiteBalancePicker()
        return
      }
      if (key === 'c') {
        event.preventDefault()
        handleToggleCropMode()
        return
      }
      if (key === 'r') {
        event.preventDefault()
        handleResetAdjustments()
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (photos.length > 0) {
          event.preventDefault()
          handleDeleteSelectedImage()
        }
        return
      }
    }
  }

  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcutRef.current(event)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  const handleExportEditedImages = async (format: 'jpg' | 'png' = 'jpg') => {
    if (photos.length === 0) {
      setStatus('Add at least one photo before exporting.')
      return
    }

    setStatus(`Exporting ${photos.length} edited image(s) as ${format.toUpperCase()}…`)
    try {
      const mime = format === 'png' ? 'image/png' : 'image/jpeg'
      const ext = format === 'png' ? 'png' : 'jpg'
      const exportedAt = formatDateTimeForFilename()
      const files: Array<{ fileName: string; dataUrl: string }> = []

      for (const photo of photos) {
        let processed: HTMLCanvasElement | null = null
        let cropped: HTMLCanvasElement | null = null
        try {
          const image = await loadImageResource(photo.url)
          const appliedCrop = cropAppliedByPhoto[photo.id] ?? null
          const settings = settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS
          processed = await renderProcessedImageAsync(image, settings, { channel: 'export' })
          cropped = appliedCrop ? createCroppedCanvas(processed, appliedCrop) : processed
          if (cloneStrokesByPhoto[photo.id]?.length) applyCloneStampStrokes(cropped, cloneStrokesByPhoto[photo.id])
          const dataUrl = format === 'png' ? cropped.toDataURL(mime) : cropped.toDataURL(mime, 0.95)
          const baseName = photo.name.replace(/\.[^.]+$/, '') || 'photo'
          files.push({ fileName: `${baseName}_edited-${exportedAt}.${ext}`, dataUrl })
        } finally {
          if (cropped) releaseCanvases([cropped])
          if (processed && processed !== cropped) releaseCanvases([processed])
        }
      }

      const bridge = getBridge()
      if (bridge?.exportEditedImages) {
        const result = await bridge.exportEditedImages({ files })
        if (result.canceled) {
          setStatus('Export canceled.')
          return
        }
        if (!result.ok) {
          throw new Error(result.error ?? 'Unable to export edited images.')
        }
        setStatus(`Exported ${result.count ?? files.length} edited image(s) to ${result.dir ?? 'folder'}`)
        return
      }

      for (const file of files) {
        const anchor = document.createElement('a')
        anchor.href = file.dataUrl
        anchor.download = file.fileName
        anchor.click()
      }
      setStatus(`Downloaded ${files.length} edited image(s).`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to export edited images.')
    }
  }

  const handleSaveSinglePhoto = async (photo: Photo) => {
    let processed: HTMLCanvasElement | null = null
    let cropped: HTMLCanvasElement | null = null
    try {
      setStatus(`Preparing edited photo: ${photo.name}…`)
      const image = await loadImageResource(photo.url)
      processed = await renderProcessedImageAsync(image, settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS, { channel: 'export' })
      cropped = cropAppliedByPhoto[photo.id] ? createCroppedCanvas(processed, cropAppliedByPhoto[photo.id]!) : processed
      if (cloneStrokesByPhoto[photo.id]?.length) applyCloneStampStrokes(cropped, cloneStrokesByPhoto[photo.id])
      const dataUrl = cropped.toDataURL('image/png')
      const baseName = photo.name.replace(/\\.[^.]+$/, '') || 'photo'
      const fileName = `${baseName}_edited-${formatDateTimeForFilename()}.png`
      const bridge = getBridge()
      if (bridge?.exportEditedImages) {
        const result = await bridge.exportEditedImages({ files: [{ fileName, dataUrl }] })
        if (result.canceled) return
        if (!result.ok) throw new Error(result.error ?? 'Unable to save edited photo.')
        setStatus(`Saved edited photo to ${result.dir ?? 'folder'}`)
      } else {
        const anchor = document.createElement('a')
        anchor.href = dataUrl
        anchor.download = fileName
        anchor.click()
        setStatus(`Downloaded ${fileName}`)
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to save edited photo.')
    } finally {
      if (cropped) releaseCanvases([cropped])
      if (processed && processed !== cropped) releaseCanvases([processed])
    }
  }

  /* ---- Native menu bar actions (File / Edit menus are built in electron/main.ts) ---- */
  menuActionRef.current = (action, payload) => {
    switch (action) {
      case 'add-photos':
        void handleOpenNativeDialog()
        break
      case 'toggle-auto-import':
        setApplyAutoCorrectionOnImport(Boolean(payload))
        break
      case 'open-project':
        void handleOpenProject()
        break
      case 'open-recent-project': {
        const recent = payload as { project?: unknown; error?: string } | undefined
        if (recent?.error) {
          setStatus(recent.error)
        } else if (recent?.project) {
          try {
            restoreProject(recent.project as Parameters<typeof restoreProject>[0], 'Opened project with')
          } catch (error) {
            setStatus(error instanceof Error ? error.message : 'Unable to open the project.')
          }
        }
        break
      }
      case 'save-project':
        void handleSaveProject()
        break
      case 'recover':
        void handleRecoverAutosave()
        break
      case 'export':
      case 'print-preview':
        openExportDialog()
        break
      case 'export-edited-images':
        void handleExportEditedImages((payload as 'jpg' | 'png') || 'jpg')
        break
      case 'undo':
        handleUndo()
        break
      case 'redo':
        handleRedo()
        break
      case 'open-collage-editor':
        handleOpenCollageEditor()
        break
    }
  }

  useEffect(() => {
    return getBridge()?.onMenuAction?.((action, payload) => menuActionRef.current(action, payload))
  }, [])

  /* ---- "Hold to compare" handlers (pointer capture so releasing outside the button still ends it) ---- */
  const compareHandlers = {
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
      event.currentTarget.setPointerCapture(event.pointerId)
      setShowOriginalPreview(true)
    },
    onPointerUp: () => setShowOriginalPreview(false),
    onPointerCancel: () => setShowOriginalPreview(false),
    onLostPointerCapture: () => setShowOriginalPreview(false),
  }

  /* ---- Render ---- */
  const operationSummary = buildAdjustmentOperations(activeSettings)
  const stageLabel = activePhoto ? `${photos.length} photo${photos.length === 1 ? '' : 's'} | ${activePhoto.name}` : ''

  return showPDFMerge ? (
    <PDFMerge onClose={() => setShowPDFMerge(false)} />
  ) : showDocumentStudio ? (
    <DocumentStudio onClose={() => setShowDocumentStudio(false)} />
  ) : showSkycutCameraCut ? (
    <SkycutCameraCut onClose={() => setShowSkycutCameraCut(false)} />
  ) : showBookletMaker ? (
    <BookletMaker onClose={() => setShowBookletMaker(false)} />
  ) : showIDCardStudio ? (
    <IDCardStudio photos={photos} settingsByPhoto={settingsByPhoto} cropAppliedByPhoto={cropAppliedByPhoto} cloneStrokesByPhoto={cloneStrokesByPhoto} onClose={() => setShowIDCardStudio(false)} />
  ) : showPassportStudio ? (
    <PassportStudio photos={photos} settingsByPhoto={settingsByPhoto} cloneStrokesByPhoto={cloneStrokesByPhoto} onAddPhotos={appendFiles} onClose={() => setShowPassportStudio(false)} />
  ) : showCollageEditor ? (
    <CollageBoundary onClose={handleCloseCollageEditor}>
      <CollageEditor
        photos={photos}
        settingsByPhoto={settingsByPhoto}
        cropAppliedByPhoto={cropAppliedByPhoto}
        onAddPhotos={appendFiles}
        onClose={handleCloseCollageEditor}
      />
    </CollageBoundary>
  ) : showImpositionBuilder && impositionDocument ? (
    <ImpositionBuilder
      document={impositionDocument}
      onDocumentChange={setImpositionDocument}
      photos={photos}
      onAddPhoto={handlePlacePhotoOnImposition}
      onPrepareAllPhotos={handlePrepareAllPhotosForImposition}
      onNew={() => {
        if (window.confirm('Start a new imposition? Unsaved changes in this document will be lost.')) {
          setImpositionDocument(createNewImpositionDocument())
        }
      }}
      onClose={handleCloseImpositionBuilder}
    />
  ) : (
    <div className="app dark" onClick={() => cropContextMenu && setCropContextMenu(null)}>
      <input
        ref={fileInputRef}
        title="Choose image files to add to the editor"
        type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif,.crw,.cr2,.cr3,.nef,.nrw,.arw,.srf,.sr2,.raf,.rw2,.rwl,.orf,.ori,.pef,.srw,.dng,.iiq,.3fr,.fff,.mos,.mrw,.kdc,.dcr,.dcs,.erf,.mef,.x3f,.ari"
        multiple
        hidden
        onChange={handleFilesSelected}
      />
      <input
        ref={projectInputRef}
        title="Choose a saved Polaroid project to open"
        type="file"
        accept=".json,.polaroid,application/json"
        hidden
        onChange={handleProjectFileSelected}
      />

      <div className="window-shell">
        <div className="workspace-shell">
          <aside className="tool-rail">
            <div className="tool-group">
              <button title="Open Images (Shift+I)" className="tool-button" aria-label="Open Images" onClick={handleOpenNativeDialog}>
                <img className="tool-icon" src={importIcon} alt="" />
              </button>
              <button title="Crop (Esc to leave)" className={`tool-button ${cropMode ? 'active' : ''}`} aria-label="Crop" aria-pressed={cropMode} onClick={handleToggleCropMode}>
                <img className="tool-icon" src={cropIcon} alt="" />
              </button>
              <button title="Clone Stamp (Alt+click to sample; Alt+right-drag to adjust brush)" className={`tool-button ${cloneStampActive ? 'active' : ''}`} aria-label="Clone Stamp" aria-pressed={cloneStampActive} onClick={toggleCloneStamp} disabled={!activePhoto}><span aria-hidden="true">◉</span></button>
              <div className="tool-separator"></div>
              <button title="Undo (Ctrl+Z)" className="tool-button" aria-label="Undo" onClick={handleUndo} disabled={undoStack.length === 0}>
                <img className="tool-icon" src={undoIcon} alt="" />
              </button>
              <button title="Redo (Ctrl+Shift+Z)" className="tool-button" aria-label="Redo" onClick={handleRedo} disabled={redoStack.length === 0}>
                <img className="tool-icon" src={redoIcon} alt="" />
              </button>
              <button title="Reset Adjustments" className="tool-button" aria-label="Reset Adjustments" onClick={handleResetAdjustments}>
                <img className="tool-icon" src={resetIcon} alt="" />
              </button>
              <div className="tool-separator"></div>
              <button title="Polaroid Builder" className="tool-button" aria-label="Polaroid Builder" onClick={openExportDialog}>
                <img className="tool-icon" src={polaroidIcon} alt="" />
              </button>
              <button title="Passport & Visa Studio" className="tool-button" aria-label="Passport & Visa Studio" onClick={() => setShowPassportStudio(true)}>
                <img className="tool-icon" src={passportIcon} alt="" />
              </button>
              <button title="ID Card Studio" className="tool-button" aria-label="ID Card Studio" onClick={() => setShowIDCardStudio(true)}>
                <img className="tool-icon" src={idIcon} alt="" />
              </button>
              <button title="PDF Merge" className="tool-button" aria-label="PDF Merge" onClick={() => setShowPDFMerge(true)}>
                <span aria-hidden="true">▧</span>
              </button>
              <button title="Document Correction & Batch Processing" className="tool-button" aria-label="Document Correction & Batch Processing" onClick={() => setShowDocumentStudio(true)}>
                <span aria-hidden="true">▤</span>
              </button>
              <button title="Skycut Camera Cut (test)" className="tool-button" aria-label="Skycut Camera Cut" onClick={() => setShowSkycutCameraCut(true)}>
                <span aria-hidden="true">✂</span>
              </button>
              <button title="Booklet Maker" className="tool-button" aria-label="Booklet Maker" onClick={() => setShowBookletMaker(true)}>
                <img className="tool-icon" src={bookletIcon} alt="" />
              </button>
              <button title="Imposition Builder" className="tool-button" aria-label="Imposition Builder" onClick={handleImpositionBuilder}>
                <img className="tool-icon" src={imposeIcon} alt="" />
              </button>
              <button title="Export to Collage" className="tool-button" aria-label="Export to Collage" onClick={handleOpenCollageEditor}>
                <img className="tool-icon" src={collageIcon} alt="" />
              </button>
              <button title="Delete Selected Image" className="tool-button" aria-label="Delete Selected Image" onClick={handleDeleteSelectedImage}>
                <img className="tool-icon" src={deleteIcon} alt="" />
              </button>
              <button title="Remove All Images" className="tool-button" aria-label="Remove All Images" onClick={handleRemoveAllImages}>
                <img className="tool-icon" src={clearAllIcon} alt="" />
              </button>
            </div>
          </aside>

          <main className="main-stage">
            <div className="stage-toolbar">
              <div className="stage-label">{stageLabel}</div>
              <label className="customer-phone-field">
                Customer phone number
                <input type="tel" inputMode="tel" maxLength={30} placeholder="Optional" aria-label="Customer phone number for job card" value={customerPhoneNumber} onChange={(event) => setCustomerPhoneNumber(event.target.value)} />
              </label>
              {cloneStampActive ? <div className="clone-toolbar" aria-label="Clone Stamp brush settings">
                <label>Size <input type="range" min="4" max="500" value={cloneBrushSize} onChange={event=>setCloneBrushSize(Number(event.target.value))}/><output>{cloneBrushSize}px</output></label>
                <label>Hardness <input type="range" min="0" max="100" value={cloneBrushHardness} onChange={event=>setCloneBrushHardness(Number(event.target.value))}/><output>{cloneBrushHardness}%</output></label>
                <label>Opacity <input type="range" min="1" max="100" value={cloneBrushOpacity} onChange={event=>setCloneBrushOpacity(Number(event.target.value))}/><output>{cloneBrushOpacity}%</output></label>
                <span>Alt + click: sample · Alt + right-drag: size / hardness</span>
              </div> : null}
              {cropMode ? (
                <div className="crop-toolbar">
                  <div className="crop-aspect-list" aria-label="Crop aspect ratio">
                    {CROP_ASPECTS.map((aspect) => (
                      <button
                        key={aspect}
                        type="button"
                        className={`crop-chip ${cropAspect === aspect ? 'active' : ''}`}
                        onClick={() => setCropAspect(aspect)}
                        title={`Set ${aspect} crop ratio`}
                      >
                        {aspect}
                      </button>
                    ))}
                  </div>
                  {cropAspect === 'Custom' ? (
                    <div className="crop-custom-aspect">
                      <label>
                        W
                        <input
                          title="Set the custom crop ratio width"
                          type="number"
                          min="1"
                          step="any"
                          aria-label="Custom crop ratio width"
                          aria-invalid={!customAspectValid}
                          value={customAspectWidth}
                          onChange={(event) => setCustomAspectWidth(event.target.value)}
                        />
                      </label>
                      <span>:</span>
                      <label>
                        H
                        <input
                          title="Set the custom crop ratio height"
                          type="number"
                          min="1"
                          step="any"
                          aria-label="Custom crop ratio height"
                          aria-invalid={!customAspectValid}
                          value={customAspectHeight}
                          onChange={(event) => setCustomAspectHeight(event.target.value)}
                        />
                      </label>
                    </div>
                  ) : null}
                  <label className="crop-guide-control">
                    Guides
                    <select title="Choose the crop composition guide" aria-label="Crop guide" value={cropGuide} onChange={(event) => setCropGuide(event.target.value as typeof cropGuide)}>
                      <option value="Thirds">Thirds</option>
                      <option value="Center">Center</option>
                      <option value="Golden Ratio">Golden Ratio</option>
                      <option value="None">None</option>
                    </select>
                  </label>
                  <div className="crop-rotate-row">
                    <button type="button" title="Rotate left" className="ghost-button" onClick={() => handleCropRotate(-90)}>↺</button>
                    <button type="button" title="Rotate right" className="ghost-button" onClick={() => handleCropRotate(90)}>↻</button>
                    <span title="Rotation is shown after you press Apply">{cropRotation}°</span>
                  </div>
                  <label className="crop-straighten-control">
                    Straighten
                    <input
                      title="Straighten the crop between -45° and 45°"
                      type="range"
                      min="-45"
                      max="45"
                      step="0.1"
                      aria-label="Straighten crop"
                      value={cropStraighten}
                      onChange={(event) => setCropStraighten(Number(event.target.value))}
                    />
                    <output>{cropStraighten.toFixed(1)}°</output>
                  </label>
                  {cropRect ? (
                    <button
                      type="button"
                      title="Apply crop"
                      className="ghost-button"
                      onClick={handleCropApply}
                      disabled={cropAspect === 'Custom' && !customAspectValid}
                    >
                      Apply
                    </button>
                  ) : null}
                  {cropRect || cropApplied ? <button type="button" title="Clear crop" className="ghost-button" onClick={handleCropClear}>Clear</button> : null}
                </div>
              ) : null}
              <div className="stage-actions">
                <button title="Previous photo" aria-label="Previous photo" onClick={() => selectPhoto(Math.max(0, selectedPhotoIndex - 1))} disabled={selectedPhotoIndex === 0}>‹</button>
                <button title="Next photo" aria-label="Next photo" onClick={() => selectPhoto(Math.min(photos.length - 1, selectedPhotoIndex + 1))} disabled={selectedPhotoIndex >= photos.length - 1}>›</button>
                <button title="Zoom out" aria-label="Zoom out" onClick={() => applyZoom(0.9)} disabled={zoom <= MIN_ZOOM}>−</button>
                <span className="zoom-level">{Math.round(zoom * 100)}%</span>
                <button title="Zoom in" aria-label="Zoom in" onClick={() => applyZoom(1.1)} disabled={zoom >= MAX_ZOOM}>+</button>
                <button title="Fit preview" onClick={fitPreview}>Fit</button>
                <button title="Add photos" onClick={handleAddPhotos}>⤢</button>
              </div>
            </div>

            <div
              className="canvas-panel"
              ref={canvasPanelRef}
              style={{
                cursor: whiteBalancePicking
                  ? 'crosshair'
                  : cloneStampActive
                    ? 'crosshair'
                    : cropMode
                    ? 'crosshair'
                    : isPanning
                      ? 'grabbing'
                      : zoom > 1
                        ? 'grab'
                        : 'default',
              }}
              {...panHandlers}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault()
                handleDroppedFiles(Array.from(event.dataTransfer?.files ?? []))
              }}
            >
              <canvas
                ref={previewCanvasRef}
                className={`preview-canvas ${cropMode ? 'crop-enabled' : ''} ${whiteBalancePicking ? 'white-balance-picker' : ''}`}
                style={{
                  cursor: whiteBalancePicking
                    ? 'crosshair'
                    : cloneStampActive
                      ? (cloneBrushAdjusting ? 'none' : 'crosshair')
                      : cropMode
                      ? cropCursor
                      : isPanning
                        ? 'grabbing'
                        : zoom > 1
                          ? 'grab'
                          : 'default',
                  transform: `translate(calc(-50% + ${panOffset.x}px), calc(-50% + ${panOffset.y}px)) scale(${zoom})`,
                }}
                onPointerDown={(event)=>cloneStampActive?handleCloneStampPointerDown(event):handleWhiteBalancePointerDown(event)}
                onPointerMove={handleCloneStampPointerMove}
                onPointerUp={finishCloneStampStroke}
                onPointerCancel={finishCloneStampStroke}
                onPointerLeave={() => { if (!cloneStrokeRef.current && !cloneBrushAdjustRef.current) setClonePointer(null) }}
                onContextMenu={(event) => {
                  if (cloneStampActive) {
                    event.preventDefault()
                    return
                  }
                  if (!cropMode || !activePhoto) return
                  event.preventDefault()
                  const menuWidth = 176
                  const menuHeight = 190
                  const x = Number.isFinite(event.clientX) ? event.clientX : window.innerWidth / 2
                  const y = Number.isFinite(event.clientY) ? event.clientY : window.innerHeight / 2
                  setCropContextMenu({
                    x: Math.max(8, Math.min(x, window.innerWidth - menuWidth - 8)),
                    y: Math.max(8, Math.min(y, window.innerHeight - menuHeight - 8)),
                  })
                }}
                {...canvasHandlers}
              />
              {cloneStampActive && clonePointer ? <><div className={`clone-brush-cursor${cloneBrushAdjusting ? ' adjusting' : ''}`} style={{left:clonePointer.left,top:clonePointer.top,width:clonePointer.diameter,height:clonePointer.diameter,background:cloneBrushAdjusting?`radial-gradient(circle, rgba(255,35,35,0.34) 0%, rgba(255,35,35,0.34) ${clonePointer.hardness}%, rgba(255,35,35,0.10) ${clonePointer.hardness}%, rgba(255,35,35,0.10) 100%)`:`radial-gradient(circle, transparent 0%, transparent ${clonePointer.hardness}%, rgba(255,255,255,0.18) 100%)`}}/>{cloneSource?<div className="clone-source-marker" style={{left:clonePointer.sourceLeft,top:clonePointer.sourceTop}}/>:null}</> : null}
            </div>

            {cropMode && cropContextMenu ? (
              <div
                className="crop-context-menu"
                role="menu"
                aria-label="Crop aspect ratio"
                style={{ left: cropContextMenu.x, top: cropContextMenu.y }}
                onClick={(event) => event.stopPropagation()}
              >
                <span className="crop-context-menu-title">Crop ratio</span>
                {CROP_ASPECTS.map((aspect) => (
                  <button
                    key={aspect}
                    type="button"
                    role="menuitemradio"
                    aria-checked={cropAspect === aspect}
                    className={cropAspect === aspect ? 'active' : ''}
                    title={`Set ${aspect} crop ratio`}
                    onClick={() => {
                      setCropAspect(aspect)
                      setCropContextMenu(null)
                    }}
                  >
                    {aspect}
                  </button>
                ))}
              </div>
            ) : null}

            {photoContextMenu ? (
              <>
                <button
                  type="button"
                  className="photo-context-backdrop"
                  aria-label="Close photo menu"
                  onClick={() => setPhotoContextMenu(null)}
                />
                <div
                  className="photo-context-menu"
                  role="menu"
                  aria-label="Photo actions"
                  style={{ left: photoContextMenu.x, top: photoContextMenu.y }}
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="photo-context-title">{photos.find((photo) => photo.id === photoContextMenu.photoId)?.name ?? 'Photo'}</div>
                  <button type="button" role="menuitem" onClick={() => {
                    const index = photos.findIndex((photo) => photo.id === photoContextMenu.photoId)
                    if (index >= 0) setSelectedPhotoIndex(index)
                    setPhotoContextMenu(null)
                    handleToggleCropMode()
                  }}>Crop</button>
                  <button type="button" role="menuitem" onClick={() => {
                    const target = photos.find((photo) => photo.id === photoContextMenu.photoId)
                    setPhotoContextMenu(null)
                    if (target) void handleSaveSinglePhoto(target)
                  }}>Save edited photo…</button>
                  <label className="photo-context-copies">
                    <span>Copies to print</span>
                    <input
                      type="number"
                      min="1"
                      max="99"
                      step="1"
                      value={photos.find((photo) => photo.id === photoContextMenu.photoId)?.copies ?? 1}
                      onChange={(event) => {
                        const value = Math.max(1, Math.min(99, Math.floor(Number(event.target.value) || 1)))
                        setPhotos((current) => current.map((photo) => photo.id === photoContextMenu.photoId ? { ...photo, copies: value } : photo))
                      }}
                    />
                  </label>
                  <button type="button" role="menuitem" className="danger" onClick={() => {
                    const index = photos.findIndex((photo) => photo.id === photoContextMenu.photoId)
                    if (index >= 0) setSelectedPhotoIndex(index)
                    setPhotoContextMenu(null)
                    handleDeleteSelectedImage()
                  }}>Delete photo</button>
                </div>
              </>
            ) : null}

            <div className="preview-controls">
              <button title="Rotate Left" className="preview-btn" aria-label="Rotate Left" onClick={() => handleRotatePhoto(-90)} disabled={!activePhoto}>↺</button>
              <button title="Rotate Right" className="preview-btn" aria-label="Rotate Right" onClick={() => handleRotatePhoto(90)} disabled={!activePhoto}>↻</button>
              <div className="preview-spacer"></div>
              <button title="Fit to Window" className="preview-btn" aria-label="Fit to Window" onClick={fitPreview}>Fit to Window</button>
              <button title="Zoom 100%" className="preview-btn" aria-label="Zoom 100%" onClick={() => setZoomLevel(1)}>Zoom 100%</button>
              <button title="Zoom 50%" className="preview-btn" aria-label="Zoom 50%" onClick={() => setZoomLevel(0.5)}>Zoom 50%</button>
              <div className="preview-spacer"></div>
              <button
                title="Hold to compare with the original"
                className={`preview-btn compare-button ${showOriginalPreview ? 'active' : ''}`}
                aria-label="Compare Original"
                aria-pressed={showOriginalPreview}
                disabled={!activePhoto}
                {...compareHandlers}
              >
                Compare Original
              </button>
            </div>

            <div className="thumbnail-strip">
              {photos.length === 0 ? (
                <button title="Add more photos" className="thumb empty-thumb" onClick={handleAddPhotos}>+ Add</button>
              ) : (
                photos.map((photo, index) => {
                  const isAdjusted = buildAdjustmentOperations(settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS).length > 0
                  return (
                    <button
                      key={photo.id}
                      className={`thumb-card ${selectedPhotoIndex === index ? 'selected' : ''}`}
                      type="button"
                      title={`Select ${photo.name}${isAdjusted ? ' (adjusted)' : ''} · Right-click for photo actions`}
                      onClick={() => selectPhoto(index)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        setSelectedPhotoIndex(index)
                        const menuWidth = 208
                        const menuHeight = 250
                        setPhotoContextMenu({
                          photoId: photo.id,
                          x: Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8)),
                          y: Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8)),
                        })
                      }}
                    >
                      <img src={photo.thumbnailUrl ?? photo.url} alt={photo.name} loading="lazy" />
                      {photo.copies && photo.copies > 1 ? <span className="thumb-copy-count">{photo.copies}×</span> : null}
                      {isAdjusted && <span className="thumb-adjusted-indicator" aria-hidden="true" />}
                    </button>
                  )
                })
              )}
            </div>
          </main>

          <aside className="adjustments-panel">
            <div className="panel-header-block">
              <h3>Adjustments</h3>
              <div className="meta-row">
                <span>{operationSummary.length} active</span>
              </div>
              <div className="histogram-title-row">
                <span>Histogram</span>
                <div className="histogram-legend" aria-hidden="true">
                  <span className="histogram-legend-red">R</span>
                  <span className="histogram-legend-green">G</span>
                  <span className="histogram-legend-blue">B</span>
                </div>
              </div>
              <div
                className="histogram"
                role="img"
                aria-label="RGB histogram showing shadow, midtone, and highlight distribution"
              >
                <svg
                  className="histogram-chart"
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <path className="histogram-grid" d="M0 25H100 M0 50H100 M0 75H100 M25 0V100 M50 0V100 M75 0V100" />
                  <path className="histogram-area histogram-red" d={buildHistogramAreaPath(histogram.red)} />
                  <path className="histogram-area histogram-green" d={buildHistogramAreaPath(histogram.green)} />
                  <path className="histogram-area histogram-blue" d={buildHistogramAreaPath(histogram.blue)} />
                </svg>
                <div className="histogram-axis" aria-hidden="true">
                  <span>0</span>
                  <span>128</span>
                  <span>255</span>
                </div>
              </div>
              <div className="histogram-actions">
                <button
                  type="button"
                  className="auto-correct-button"
                  onClick={handleAutoCorrect}
                  disabled={!activePhoto}
                  title="Analyze this photo and correct it for printing"
                >
                  Auto
                </button>
                <button
                  type="button"
                  className="auto-correct-button"
                  onClick={handleAutoCorrectAll}
                  disabled={photos.length === 0}
                  title="Analyze every photo and correct each one for printing"
                >
                  Auto All
                </button>
                <button
                  type="button"
                  className="reset-adjustments-btn"
                  onClick={handleResetAdjustments}
                  disabled={!activePhoto}
                  title="Reset Adjustments"
                  aria-label="Reset Adjustments"
                >
                  ↺ Reset
                </button>
              </div>

              <div className="adjustments-clipboard-toolbar">
                <button
                  type="button"
                  className="clipboard-action-btn copy-btn"
                  onClick={handleCopyAdjustments}
                  disabled={!activePhoto}
                  title={activePhoto ? (cropApplied ? 'Copy settings and crop from active photo' : 'Copy settings from active photo') : 'Select a photo first'}
                >
                  <span className="clipboard-icon">📋</span> Copy
                </button>
                <button
                  type="button"
                  className="clipboard-action-btn paste-btn"
                  onClick={() => handlePasteAdjustments(false)}
                  disabled={!activePhoto || !adjustmentClipboard}
                  title={adjustmentClipboard ? 'Paste settings only (preserve current crop)' : 'Copy adjustments first'}
                >
                  <span className="clipboard-icon">📥</span> Paste
                </button>
                <button
                  type="button"
                  className="clipboard-action-btn paste-btn paste-crop-btn"
                  onClick={() => handlePasteAdjustments(true)}
                  disabled={!activePhoto || !adjustmentClipboard || !adjustmentClipboard.cropApplied}
                  title={
                    !adjustmentClipboard
                      ? 'Copy adjustments first'
                      : adjustmentClipboard.cropApplied
                        ? 'Paste settings including copied crop'
                        : 'Copied adjustments have no crop'
                  }
                >
                  <span className="clipboard-icon">✂️</span> Paste + Crop
                </button>
              </div>
            </div>

            <div className="slider-stack">
              {ADJUSTMENT_GROUPS.map((group) => (
                <details className="adjustment-group" key={group.label} open={group.label !== 'Detail'}>
                  <summary title={`Show or hide ${group.label.toLowerCase()} adjustment controls`}>{group.label}</summary>
                  <div className="adjustment-group-controls">
                    {SLIDERS.filter(({ key }) => group.keys.includes(key)).map(({ key, label, min, max }) => (
                      <Fragment key={key}>
                        {key === 'temperature' ? (
                          <div className="white-balance-toolbar">
                            <span>White Balance</span>
                            <select
                              title="Choose a white balance preset"
                              aria-label="White balance preset"
                              value=""
                              disabled={!activePhoto}
                              onChange={(event) => {
                                const preset = WHITE_BALANCE_PRESETS.find(({ id }) => id === event.target.value)
                                if (preset) handleWhiteBalancePreset(preset.id)
                              }}
                            >
                              <option value="" disabled>Presets</option>
                              {WHITE_BALANCE_PRESETS.map(({ id, label }) => (
                                <option key={id} value={id}>{label}</option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className={`auto-correct-button ${whiteBalancePicking ? 'active' : ''}`}
                              onClick={toggleWhiteBalancePicker}
                              disabled={!activePhoto}
                              aria-pressed={whiteBalancePicking}
                              title="Pick a neutral gray or white point (I)"
                            >
                              Eyedropper
                            </button>
                          </div>
                        ) : null}
                        <SliderControl
                          label={label}
                          min={min}
                          max={max}
                          step={0.01}
                          value={activeSettings[key]}
                          defaultValue={NEUTRAL_SETTINGS[key]}
                          onChange={(value) => updateSetting(key, value)}
                          onInteractionStart={() => recordHistory()}
                        />
                      </Fragment>
                    ))}
                  </div>
                </details>
              ))}
            </div>
          </aside>
        </div>

        <footer className="status-bar" role="status" aria-live="polite">
          <span>Status</span>
          <strong>{status}</strong>
          <span className="status-divider">|</span>
          <span>{photos.length} photo{photos.length === 1 ? '' : 's'}</span>
          {activePhoto ? (
            <>
              <span className="status-divider">|</span>
              <span>{activePhoto.name}</span>
              {activePhoto.width && activePhoto.height ? <span className="status-divider">|</span> : null}
              {activePhoto.width && activePhoto.height ? <span>{activePhoto.width} × {activePhoto.height}</span> : null}
            </>
          ) : null}
          {lastAutosave ? (
            <>
              <span className="status-divider">|</span>
              <span title={lastAutosave.target}>Autosaved {lastAutosave.time}</span>
            </>
          ) : null}
          {lastOutputDir ? <small title={lastOutputDir}>{lastOutputDir}</small> : null}
        </footer>
      </div>

      {showExportDialog ? (
        <ExportDialog
          photos={printPhotos}
          preset={preset}
          onPresetChange={setPreset}
          paperSize={paperSize}
          onPaperSizeChange={setPaperSize}
          orientation={exportOrientation}
          onOrientationChange={setExportOrientation}
          pageCount={exportPageCount}
          onPageCountChange={setExportPageCount}
          autoRotate={exportAutoRotate}
          onAutoRotateChange={setExportAutoRotate}
          fillOrder={exportFillOrder}
          onFillOrderChange={setExportFillOrder}
          includeJobCard={exportJobCard}
          onIncludeJobCardChange={setExportJobCard}
          customerPhoneNumber={customerPhoneNumber}
          fillBlur={fillBlur}
          onFillBlurChange={setFillBlur}
          gridOffsetX={exportGridOffsetX}
          gridOffsetY={exportGridOffsetY}
          onGridOffsetChange={(x, y) => {
            setExportGridOffsetX(x)
            setExportGridOffsetY(y)
          }}
          format={exportFormat}
          onFormatChange={setExportFormat}
          previewPage={exportPreviewPage}
          onPreviewPageChange={setExportPreviewPage}
          buildCard={buildCard}
          onClose={() => setShowExportDialog(false)}
          onSave={finalizeExport}
          onPrint={() => void handlePrintSheet()}
          onPreviewError={setStatus}
        />
      ) : null}

      {processing ? (
        <div className="export-dialog-backdrop">
          <div className="processing-dialog">
            <h3>Processing...</h3>
            <p>{status}</p>
            <ProgressBar message={status} showMessage={false} />
          </div>
        </div>
      ) : null}
    </div>
  )
}

export default App