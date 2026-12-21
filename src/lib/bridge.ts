/** Scheme registered in electron/main.ts. Photos are streamed from disk instead of sent as base64. */
export const APP_FILE_SCHEME = 'polaroid-file'

export function toAppFileUrl(filePath: string): string {
  return `${APP_FILE_SCHEME}://local/${encodeURIComponent(filePath)}`
}

/** Folder part of an absolute file path, or null when the path has no folder (e.g. only a file name). */
export function getFolderOf(filePath: string | undefined): string | null {
  if (!filePath || /^(blob|data|https?):/i.test(filePath) || filePath.startsWith(`${APP_FILE_SCHEME}:`)) return null
  const index = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  if (index <= 0) return null
  const dir = filePath.slice(0, index)
  return /^[A-Za-z]:$/.test(dir) ? dir + filePath[index] : dir
}

export type PickerResult = { canceled: boolean; filePaths: string[]; fileModifiedTimes?: Array<number | null> }
export type SaveResult = { ok: boolean; canceled?: boolean; filePath?: string; error?: string }
export type OpenProjectResult = { canceled: boolean; project?: unknown; filePath?: string; error?: string }
export type PdfVectorPayload = {
  path: string
  fill: string | null
  stroke: string | null
  strokeWidth: number
  dashArray?: number[]
}
export type PdfTextPayload = {
  text: string
  x: number
  y: number
  fontSize: number
  color: string
  rotationDeg: number
  centerX: number
  centerY: number
}
export type SheetPagePayload = {
  width: number
  height: number
  images: Array<{ buffer: ArrayBuffer; x: number; y: number; width: number; height: number; rotationDeg?: number }>
  lines: Array<{ x1: number; y1: number; x2: number; y2: number; width: number; color?: string; dashArray?: number[]; lineCap?: 'square' }>
  vectors?: PdfVectorPayload[]
  text?: PdfTextPayload[]
}
export type PrinterPaperSize = { name: string; width: number; height: number }
export type PrinterOption = { name: string; displayName: string; isDefault: boolean }
export type PrinterConfiguration = {
  paperSize?: string | null
  paperWidth?: number | null
  paperHeight?: number | null
  orientation?: 'portrait' | 'landscape' | null
  color?: boolean | null
  duplexMode?: 'simplex' | 'shortEdge' | 'longEdge' | null
}
export type PrintJobOptions = {
  printerName: string
  paperWidth: number
  paperHeight: number
  copies: number
  color: boolean
  duplexMode: 'simplex' | 'shortEdge' | 'longEdge'
}

export type ExportPayload = {
  /** One encoded image (PNG, JPEG, or WebP bytes) per sheet. */
  buffers?: ArrayBuffer[]
  mime: 'image/png' | 'image/jpeg' | 'image/webp'
  defaultName: string
  format: string
  dpi: number
  pdfPages?: SheetPagePayload[]
}

/** Everything the preload script exposes as `window.polaroidEngine`. */
export type Bridge = {
  openImagePicker?: () => Promise<PickerResult>
  openSkycutProject?: () => Promise<OpenProjectResult>
  saveSkycutProject?: (payload: { project: unknown; filePath?: string }) => Promise<SaveResult>
  saveSkycutPltBatch?: (files: Array<{ fileName: string; bytes: ArrayBuffer }>) => Promise<{ ok: boolean; canceled?: boolean; directory?: string; count?: number; error?: string }>
  selectSkycutHotFolder?: () => Promise<{ canceled?: boolean; directory?: string }>
  startSkycutHotFolder?: (directory: string) => Promise<{ ok: boolean; directory?: string; error?: string }>
  stopSkycutHotFolder?: () => Promise<{ ok: boolean }>
  readSkycutHotFolderFile?: (filePath: string) => Promise<{ ok: boolean; fileName?: string; dataUrl?: string; error?: string }>
  onSkycutHotFolderFile?: (callback: (file: { filePath: string; fileName: string; size: number; modifiedAt: number }) => void) => () => void
  onSkycutHotFolderError?: (callback: (message: string) => void) => () => void
  openProject?: () => Promise<OpenProjectResult>
  saveProject?: (project: unknown) => Promise<SaveResult>
  addRecentFile?: (filePath: string) => Promise<void>
  exportEditedImages?: (payload: { files: Array<{ fileName: string; dataUrl: string }> }) => Promise<{
    ok: boolean
    canceled?: boolean
    dir?: string
    count?: number
    error?: string
  }>
  saveBinaryFile?: (payload: { bytes: ArrayBuffer; defaultName: string; extension: 'plt'; filterName: string }) => Promise<SaveResult>
  saveBookletPdf?: (payload: { bytes: ArrayBuffer; defaultName: string; openAfterSave: boolean; additionalFiles?: Array<{ fileName: string; bytes: ArrayBuffer }> }) => Promise<SaveResult>
  saveExport?: (payload: ExportPayload) => Promise<SaveResult>
  openPrintPreview?: (payload: { pages: SheetPagePayload[]; dpi: number; duplexMode?: 'simplex' | 'shortEdge' | 'longEdge' }) => Promise<SaveResult>
  listPrinters?: () => Promise<{ printers: PrinterOption[]; error?: string }>
  getPrinterPaperSizes?: (printerName: string) => Promise<{
    paperSizes: PrinterPaperSize[]
    configuration?: PrinterConfiguration
    error?: string
  }>
  openPrinterPreferences?: (printerName: string, preferenceInput?: PrinterPaperSize & { orientation: 'portrait' | 'landscape' }) => Promise<{ ok: boolean; warning?: string; error?: string; configuration?: PrinterConfiguration }>
  printPreviewPage?: (options: PrintJobOptions) => Promise<SaveResult>
  autosaveProject?: (payload: { dir: string; fileName: string; project: unknown }) => Promise<SaveResult>
  getPathForFile?: (file: File) => string
  onMenuAction?: (callback: (action: string, payload?: unknown) => void) => () => void
}

export const getBridge = (): Bridge | undefined =>
  (window as unknown as { polaroidEngine?: Bridge }).polaroidEngine
