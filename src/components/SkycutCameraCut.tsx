import { useMemo, useState } from 'react'
import { getBridge } from '../lib/bridge'
import './SkycutCameraCut.css'

type PaperKey = 'a4' | '4x6'
const PAPERS: Record<PaperKey, { label: string; width: number; height: number }> = {
  a4: { label: 'A4', width: 210, height: 297 },
  '4x6': { label: '4 × 6 in', width: 101.6, height: 152.4 },
}
const DPI = 300
const px = (mm: number) => Math.round(mm * DPI / 25.4)

type Placement = { x: number; y: number; width: number; height: number }

function buildPlacements(sheetW: number, sheetH: number, stickerW: number, stickerH: number, gap: number, margin: number) {
  const placements: Placement[] = []
  const cols = Math.max(0, Math.floor((sheetW - margin * 2 + gap) / (stickerW + gap)))
  const rows = Math.max(0, Math.floor((sheetH - margin * 2 + gap) / (stickerH + gap)))
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      placements.push({ x: px(margin + col * (stickerW + gap)), y: px(margin + row * (stickerH + gap)), width: px(stickerW), height: px(stickerH) })
    }
  }
  return placements
}

function buildHpgl(paths: Placement[], sheetHeightMm: number): string {
  const unitsPerMm = 40
  const height = Math.round(sheetHeightMm * unitsPerMm)
  const commands = ['IN;', 'SP1;']
  for (const path of paths) {
    const x1 = Math.round(path.x / DPI * 25.4 * unitsPerMm)
    const y1 = height - Math.round(path.y / DPI * 25.4 * unitsPerMm)
    const x2 = x1 + Math.round(path.width / DPI * 25.4 * unitsPerMm)
    const y2 = y1 - Math.round(path.height / DPI * 25.4 * unitsPerMm)
    commands.push(`PU${x1},${y1};`, `PD${x2},${y1},${x2},${y2},${x1},${y2},${x1},${y1};`, 'PU;')
  }
  commands.push('SP0;', 'IN;')
  return commands.join('\n') + '\n'
}

export function SkycutCameraCut({ onClose }: { onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null)
  const [imageUrl, setImageUrl] = useState('')
  const [paper, setPaper] = useState<PaperKey>('a4')
  const [stickerWidth, setStickerWidth] = useState('40')
  const [stickerHeight, setStickerHeight] = useState('40')
  const [gap, setGap] = useState('3')
  const [margin, setMargin] = useState('8')
  const [status, setStatus] = useState('Import an image to begin.')
  const [busy, setBusy] = useState(false)

  const dimensions = PAPERS[paper]
  const w = Number(stickerWidth)
  const h = Number(stickerHeight)
  const g = Number(gap)
  const m = Number(margin)
  const valid = [w, h, g, m].every(Number.isFinite) && w > 0 && h > 0 && g >= 0 && m >= 0
  const placements = useMemo(() => valid ? buildPlacements(dimensions.width, dimensions.height, w, h, g, m) : [], [dimensions, w, h, g, m, valid])
  const previewScale = Math.min(420 / dimensions.width, 520 / dimensions.height)
  const sheetStyle = { width: dimensions.width * previewScale, height: dimensions.height * previewScale }

  const handleFile = (selected: File | undefined) => {
    if (!selected) return
    if (imageUrl) URL.revokeObjectURL(imageUrl)
    const url = URL.createObjectURL(selected)
    setFile(selected)
    setImageUrl(url)
    setStatus(`Loaded ${selected.name}`)
  }

  const loadCanvas = async () => {
    if (!imageUrl) throw new Error('Import an image first.')
    const image = new Image()
    image.src = imageUrl
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = px(w)
    canvas.height = px(h)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas is unavailable.')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    const scale = Math.min(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight)
    const drawW = image.naturalWidth * scale
    const drawH = image.naturalHeight * scale
    context.drawImage(image, (canvas.width - drawW) / 2, (canvas.height - drawH) / 2, drawW, drawH)
    return canvas
  }

  const buildPrintPage = async () => {
    if (!valid || !placements.length) throw new Error('The sticker size and sheet settings do not fit any stickers on this page.')
    const stickerCanvas = await loadCanvas()
    const blob = await new Promise<Blob | null>(resolve => stickerCanvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('Could not encode the sticker image.')
    const buffer = await blob.arrayBuffer()
    const sheetWidth = px(dimensions.width)
    const sheetHeight = px(dimensions.height)
    const images = placements.map(p => ({ buffer, x: p.x, y: p.y, width: p.width, height: p.height }))
    const lines: Array<{ x1: number; y1: number; x2: number; y2: number; width: number; color?: string }> = []
    // Experimental generic crosshair marks. These are NOT confirmed Skycut camera marks.
    const mark = px(3)
    const inset = px(4)
    const centers = [
      { x: inset, y: inset },
      { x: sheetWidth - inset, y: inset },
      { x: inset, y: sheetHeight - inset },
      { x: sheetWidth - inset, y: sheetHeight - inset },
    ]
    for (const point of centers) {
      lines.push(
        { x1: point.x - mark, y1: point.y, x2: point.x + mark, y2: point.y, width: 1, color: '#000000' },
        { x1: point.x, y1: point.y - mark, x2: point.x, y2: point.y + mark, width: 1, color: '#000000' },
      )
    }
    return { width: sheetWidth, height: sheetHeight, images, lines }
  }

  const exportPdf = async () => {
    setBusy(true)
    try {
      const page = await buildPrintPage()
      const result = await getBridge()?.saveExport?.({ defaultName: 'Skycut-Print-Sheet.pdf', format: 'pdf', dpi: DPI, pdfPages: [page] })
      if (!result?.ok && !result?.canceled) throw new Error(result?.error || 'PDF export is unavailable.')
      setStatus(result.canceled ? 'PDF export cancelled.' : `Print PDF saved. ${placements.length} stickers.`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const exportPlt = async () => {
    setBusy(true)
    try {
      if (!valid || !placements.length) throw new Error('The sticker size and sheet settings do not fit any stickers on this page.')
      const content = buildHpgl(placements, dimensions.height)
      const encoded = new TextEncoder().encode(content)
      const bytes = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer
      const result = await getBridge()?.saveBinaryFile?.({ bytes: bytes.buffer, defaultName: 'Skycut-Cut-Paths.plt', extension: 'plt', filterName: 'Skycut PLT Plotter File' })
      if (!result?.ok && !result?.canceled) throw new Error(result?.error || 'PLT export is unavailable.')
      setStatus(result.canceled ? 'PLT export cancelled.' : `PLT cutting paths saved. ${placements.length} rectangular paths.`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="skycut-studio">
      <header className="skycut-header">
        <div><strong>Skycut Camera Cut · Test Module</strong><small>Experimental PDF + HPGL/PLT exporter</small></div>
        <button onClick={onClose}>Close</button>
      </header>
      <div className="skycut-layout">
        <aside className="skycut-controls">
          <label className="skycut-file">Sticker artwork<input type="file" accept="image/png,image/jpeg,image/webp" onChange={event => handleFile(event.target.files?.[0])} /></label>
          {file && <small>{file.name}</small>}
          <label>Paper<select value={paper} onChange={event => setPaper(event.target.value as PaperKey)}><option value="a4">A4</option><option value="4x6">4 × 6 inch</option></select></label>
          <div className="skycut-fields">
            <label>Sticker width (mm)<input type="number" min="1" step="0.5" value={stickerWidth} onChange={event => setStickerWidth(event.target.value)} /></label>
            <label>Sticker height (mm)<input type="number" min="1" step="0.5" value={stickerHeight} onChange={event => setStickerHeight(event.target.value)} /></label>
            <label>Gap (mm)<input type="number" min="0" step="0.5" value={gap} onChange={event => setGap(event.target.value)} /></label>
            <label>Margin (mm)<input type="number" min="0" step="0.5" value={margin} onChange={event => setMargin(event.target.value)} /></label>
          </div>
          <p className="skycut-count">Fits on sheet: <b>{placements.length}</b></p>
          <button disabled={!file || busy || !valid || !placements.length} onClick={exportPdf}>Export print PDF</button>
          <button disabled={!file || busy || !valid || !placements.length} onClick={exportPlt}>Export cut PLT</button>
          <p className="skycut-status">{status}</p>
          <p className="skycut-warning">Important: the four printed crosshair marks are experimental generic marks, not confirmed Skycut registration marks. PLT output currently contains rectangular cut paths only. Camera registration, contour tracing and blade/pressure commands are not yet verified.</p>
        </aside>
        <section className="skycut-preview-area">
          <div className="skycut-sheet" style={sheetStyle}>
            {imageUrl && placements.map((p, index) => <div key={index} className="skycut-sticker" style={{ left: p.x / px(dimensions.width) * sheetStyle.width, top: p.y / px(dimensions.height) * sheetStyle.height, width: p.width / px(dimensions.width) * sheetStyle.width, height: p.height / px(dimensions.height) * sheetStyle.height, backgroundImage: `url("${imageUrl}")`, backgroundSize: 'contain', backgroundPosition: 'center', backgroundColor: '#ffffff' }} />)}
            {imageUrl && <div className="skycut-marks"><i /><i /><i /><i /></div>}
          </div>
          <small>{dimensions.label} · {placements.length} copies · 300 DPI</small>
        </section>
      </div>
    </div>
  )
}
