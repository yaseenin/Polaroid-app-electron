import { ipcRenderer, contextBridge, webUtils } from 'electron'

contextBridge.exposeInMainWorld('ipcRenderer', {
  on(...args: Parameters<typeof ipcRenderer.on>) {
    const [channel, listener] = args
    return ipcRenderer.on(channel, (event, ...rest) => listener(event, ...rest))
  },
  off(...args: Parameters<typeof ipcRenderer.off>) {
    const [channel, ...omit] = args
    return ipcRenderer.off(channel, ...omit)
  },
  send(...args: Parameters<typeof ipcRenderer.send>) {
    const [channel, ...omit] = args
    return ipcRenderer.send(channel, ...omit)
  },
  invoke(...args: Parameters<typeof ipcRenderer.invoke>) {
    const [channel, ...omit] = args
    return ipcRenderer.invoke(channel, ...omit)
  },
})

contextBridge.exposeInMainWorld('polaroidEngine', {
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return (file as File & { path?: string }).path || ''
    }
  },
  onMenuAction: (callback: (action: string, payload?: unknown) => void) => {
    const handler = (_event: unknown, action: string, payload?: unknown) => callback(action, payload)
    ipcRenderer.on('menu-action', handler)
    return () => {
      ipcRenderer.removeListener('menu-action', handler)
    }
  },
  openImagePicker: () => ipcRenderer.invoke('open-image-dialog') as Promise<{
    canceled: boolean
    filePaths: string[]
    fileModifiedTimes?: Array<number | null>
    dataUrls?: string[]
  }>,
  openProject: () => ipcRenderer.invoke('open-project') as Promise<{
    canceled: boolean
    project?: {
      photos?: Array<{ name?: string; path?: string; dataUrl?: string; cropApplied?: unknown }>
      [key: string]: unknown
    }
    error?: string
  }>,
  openSkycutProject: () => ipcRenderer.invoke('open-skycut-project') as Promise<{ canceled: boolean; project?: unknown; filePath?: string; error?: string }>,
  saveSkycutProject: (payload: { project: unknown; filePath?: string }) => ipcRenderer.invoke('save-skycut-project', payload) as Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }>,
  saveSkycutPltBatch: (files: Array<{ fileName: string; bytes: ArrayBuffer }>) => ipcRenderer.invoke('save-skycut-plt-batch', { files }) as Promise<{ ok: boolean; canceled?: boolean; directory?: string; count?: number; error?: string }>,
  selectSkycutHotFolder: () => ipcRenderer.invoke('skycut-select-hotfolder') as Promise<{ canceled?: boolean; directory?: string }>,
  startSkycutHotFolder: (directory: string) => ipcRenderer.invoke('skycut-start-hotfolder', directory) as Promise<{ ok: boolean; directory?: string; error?: string }>,
  stopSkycutHotFolder: () => ipcRenderer.invoke('skycut-stop-hotfolder') as Promise<{ ok: boolean }>,
  readSkycutHotFolderFile: (filePath: string) => ipcRenderer.invoke('skycut-read-hotfolder-file', filePath) as Promise<{ ok: boolean; fileName?: string; dataUrl?: string; error?: string }>,
  onSkycutHotFolderFile: (callback: (file: { filePath: string; fileName: string; size: number; modifiedAt: number }) => void) => {
    const handler = (_event: unknown, file: { filePath: string; fileName: string; size: number; modifiedAt: number }) => callback(file)
    ipcRenderer.on('skycut-hotfolder-file', handler)
    return () => ipcRenderer.removeListener('skycut-hotfolder-file', handler)
  },
  onSkycutHotFolderError: (callback: (message: string) => void) => {
    const handler = (_event: unknown, message: string) => callback(message)
    ipcRenderer.on('skycut-hotfolder-error', handler)
    return () => ipcRenderer.removeListener('skycut-hotfolder-error', handler)
  },
  saveProject: (project: unknown) => ipcRenderer.invoke('save-project', project) as Promise<{
    ok: boolean
    canceled?: boolean
    filePath?: string
  }>,
  addRecentFile: (filePath: string) => ipcRenderer.invoke('add-recent-file', filePath) as Promise<void>,
  exportEditedImages: (payload: { files: Array<{ fileName: string; dataUrl: string }> }) =>
    ipcRenderer.invoke('export-edited-images', payload) as Promise<{
      ok: boolean
      canceled?: boolean
      dir?: string
      count?: number
      error?: string
    }>,
  autosaveProject: (payload: { dir: string; fileName: string; project: unknown }) =>
    ipcRenderer.invoke('autosave-project', payload) as Promise<{
      ok: boolean
      filePath?: string
      error?: string
    }>,
  saveBinaryFile: (payload: { bytes: ArrayBuffer; defaultName: string; extension: 'plt'; filterName: string }) =>
    ipcRenderer.invoke('save-binary-file', payload) as Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }>,
  saveBookletPdf: (payload: { bytes: ArrayBuffer; defaultName: string; openAfterSave: boolean; additionalFiles?: Array<{ fileName: string; bytes: ArrayBuffer }> }) =>
    ipcRenderer.invoke('save-booklet-pdf', payload) as Promise<{
      ok: boolean
      canceled?: boolean
      filePath?: string
      error?: string
    }>,
  saveExport: (payload: {
    buffers?: ArrayBuffer[]
    dataUrls?: string[]
    defaultName: string
    format?: string
    dpi?: number
    pdfPages?: Array<{
      width: number
      height: number
      images: Array<{ buffer: ArrayBuffer; x: number; y: number; width: number; height: number; rotationDeg?: number }>
      lines: Array<{ x1: number; y1: number; x2: number; y2: number; width: number; color?: string; dashArray?: number[]; lineCap?: 'square' }>
      vectors?: Array<{ path: string; fill: string | null; stroke: string | null; strokeWidth: number; dashArray?: number[] }>
      text?: Array<{ text: string; x: number; y: number; fontSize: number; color: string; rotationDeg: number; centerX: number; centerY: number }>
    }>
  }) =>
    ipcRenderer.invoke('save-export', payload) as Promise<{
      ok: boolean
      canceled?: boolean
      filePath?: string
      error?: string
    }>,
  openPrintPreview: (payload: {
    pages: Array<{
      width: number
      height: number
      images: Array<{ buffer: ArrayBuffer; x: number; y: number; width: number; height: number; rotationDeg?: number }>
      lines: Array<{ x1: number; y1: number; x2: number; y2: number; width: number; color?: string; dashArray?: number[]; lineCap?: 'square' }>
      vectors?: Array<{ path: string; fill: string | null; stroke: string | null; strokeWidth: number; dashArray?: number[] }>
      text?: Array<{ text: string; x: number; y: number; fontSize: number; color: string; rotationDeg: number; centerX: number; centerY: number }>
    }>
    dpi: number
  }) => ipcRenderer.invoke('open-print-preview', payload) as Promise<{
    ok: boolean
    error?: string
  }>,
  getLastSelectedPrinter: () => ipcRenderer.invoke('get-last-selected-printer') as Promise<string | null>,
  setLastSelectedPrinter: (printerName: string) => ipcRenderer.invoke('set-last-selected-printer', printerName) as Promise<{
    ok: boolean
    error?: string
  }>,
  listPrinters: () => ipcRenderer.invoke('list-printers') as Promise<{
    printers: Array<{ name: string; displayName: string; isDefault: boolean }>
    error?: string
  }>,
  getPrinterPaperSizes: (printerName: string) => ipcRenderer.invoke('get-printer-paper-sizes', printerName) as Promise<{
    paperSizes: Array<{ name: string; width: number; height: number }>
    configuration?: {
        paperSize?: string | null
        paperWidth?: number | null
        paperHeight?: number | null
        orientation?: 'portrait' | 'landscape' | null
        color?: boolean | null
        duplexMode?: 'simplex' | 'shortEdge' | 'longEdge' | null
      }
      error?: string
  }>,
  openPrinterPreferences: (printerName: string, preferenceInput?: {
    name: string
    width: number
    height: number
    orientation: 'portrait' | 'landscape'
  }) => ipcRenderer.invoke('open-printer-preferences', printerName, preferenceInput) as Promise<{
    ok: boolean
    warning?: string
    error?: string
    configuration?: {
      paperSize?: string | null
      paperWidth?: number | null
      paperHeight?: number | null
      orientation?: 'portrait' | 'landscape' | null
      color?: boolean | null
      duplexMode?: 'simplex' | 'shortEdge' | 'longEdge' | null
    }
  }>,
  printPreviewPage: (options: {
    printerName: string
    paperWidth: number
    paperHeight: number
    copies: number
    color: boolean
    collate: boolean
    duplexMode: 'simplex' | 'shortEdge' | 'longEdge'
  }) => ipcRenderer.invoke('print-preview-page', options) as Promise<{
    ok: boolean
    error?: string
  }>,
  closePrintPreview: () => ipcRenderer.invoke('close-print-preview') as Promise<void>,
})
