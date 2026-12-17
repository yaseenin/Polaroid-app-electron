import { useCallback, useEffect, useMemo, useState } from 'react'
import { getBridge } from '../lib/bridge'
import './SkycutCameraCut.css'

type PaperKey = 'a4' | '4x6'
const PAPERS: Record<PaperKey, { label: string; width: number; height: number }> = {
  a4: { label: 'A4', width: 210, height: 297 },
  '4x6': { label: '4 × 6 in', width: 101.6, height: 152.4 },
}
const DPI = 300
const px = (mm: number) => Math.round(mm * DPI / 25.4)
const pxToMm = 25.4 / DPI

type Point = { x: number; y: number }
type Placement = { x: number; y: number; width: number; height: number }
type CutPath = { points: Point[] }

function buildPlacements(sheetW: number, sheetH: number, stickerW: number, stickerH: number, gap: number, margin: number): Placement[] {
  const placements: Placement[] = []
  const cols = Math.max(0, Math.floor((sheetW - margin * 2 + gap) / (stickerW + gap)))
  const rows = Math.max(0, Math.floor((sheetH - margin * 2 + gap) / (stickerH + gap)))
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      placements.push({ x: margin + col * (stickerW + gap), y: margin + row * (stickerH + gap), width: stickerW, height: stickerH })
    }
  }
  return placements
}

function simplifyLoop(points: Point[]): Point[] {
  if (points.length < 4) return points
  const result: Point[] = []
  for (let i = 0; i < points.length; i += 1) {
    const previous = points[(i + points.length - 1) % points.length]
    const current = points[i]
    const next = points[(i + 1) % points.length]
    const cross = (current.x - previous.x) * (next.y - current.y) - (current.y - previous.y) * (next.x - current.x)
    if (Math.abs(cross) > 1e-8) result.push(current)
  }
  return result
}

function extractAlphaContours(canvas: HTMLCanvasElement): Point[][] {
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Canvas is unavailable for contour detection.')
  const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height)
  const filled = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height && data[(y * width + x) * 4 + 3] >= 16
  type Edge = { a: Point; b: Point; used: boolean }
  const edges: Edge[] = []
  const outgoing = new Map<string, number[]>()
  const key = (p: Point) => p.x + ',' + p.y
  const add = (a: Point, b: Point) => {
    const index = edges.length
    edges.push({ a, b, used: false })
    const k = key(a)
    const list = outgoing.get(k) || []
    list.push(index)
    outgoing.set(k, list)
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!filled(x, y)) continue
      if (!filled(x, y - 1)) add({ x, y }, { x: x + 1, y })
      if (!filled(x + 1, y)) add({ x: x + 1, y }, { x: x + 1, y: y + 1 })
      if (!filled(x, y + 1)) add({ x: x + 1, y: y + 1 }, { x, y: y + 1 })
      if (!filled(x - 1, y)) add({ x, y: y + 1 }, { x, y })
    }
  }
  const loops: Point[][] = []
  for (let startIndex = 0; startIndex < edges.length; startIndex += 1) {
    if (edges[startIndex].used) continue
    const loop: Point[] = []
    let index = startIndex
    let guard = 0
    while (!edges[index].used && guard <= edges.length + 1) {
      const edge = edges[index]
      edge.used = true
      loop.push(edge.a)
      const candidates = (outgoing.get(key(edge.b)) || []).filter(candidate => !edges[candidate].used)
      if (!candidates.length) break
      const dx = edge.b.x - edge.a.x
      const dy = edge.b.y - edge.a.y
      const turnRank = (candidate: number) => {
        const next = edges[candidate]
        const ndx = next.b.x - next.a.x
        const ndy = next.b.y - next.a.y
        const cross = dx * ndy - dy * ndx
        const dot = dx * ndx + dy * ndy
        return cross > 0 ? 0 : dot > 0 ? 1 : cross < 0 ? 2 : 3
      }
      candidates.sort((a, b) => turnRank(a) - turnRank(b))
      index = candidates[0]
      guard += 1
      if (key(edges[index].a) === key(loop[0]) && edges[index].used) break
    }
    const clean = simplifyLoop(loop)
    if (clean.length >= 3) loops.push(clean)
  }
  return loops
}

function polygonArea(points: Point[]): number {
  return points.reduce((sum, point, index) => {
    const next = points[(index + 1) % points.length]
    return sum + point.x * next.y - next.x * point.y
  }, 0) / 2
}

function offsetPolygon(points: Point[], distance: number): Point[] {
  if (Math.abs(distance) < 1e-6) return points
  const result: Point[] = []
  for (let i = 0; i < points.length; i += 1) {
    const previous = points[(i + points.length - 1) % points.length]
    const current = points[i]
    const next = points[(i + 1) % points.length]
    const d1 = { x: current.x - previous.x, y: current.y - previous.y }
    const d2 = { x: next.x - current.x, y: next.y - current.y }
    const l1 = Math.hypot(d1.x, d1.y)
    const l2 = Math.hypot(d2.x, d2.y)
    if (!l1 || !l2) continue
    const n1 = { x: d1.y / l1, y: -d1.x / l1 }
    const n2 = { x: d2.y / l2, y: -d2.x / l2 }
    const p1 = { x: current.x + n1.x * distance, y: current.y + n1.y * distance }
    const p2 = { x: current.x + n2.x * distance, y: current.y + n2.y * distance }
    const cross = d1.x * d2.y - d1.y * d2.x
    if (Math.abs(cross) < 1e-8) {
      result.push({ x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 })
      continue
    }
    const t = ((p2.x - p1.x) * d2.y - (p2.y - p1.y) * d2.x) / cross
    const intersection = { x: p1.x + d1.x * t, y: p1.y + d1.y * t }
    const miter = Math.hypot(intersection.x - current.x, intersection.y - current.y)
    if (miter <= Math.abs(distance) * 8 + 0.01) result.push(intersection)
    else result.push(p1, p2)
  }
  return result.length >= 3 ? result : points
}

function buildCutPaths(contours: Point[][], placements: Placement[], offsetMm: number, scaleX: number, scaleY: number, offsetX: number, offsetY: number): CutPath[] {
  const paths: CutPath[] = []
  for (const placement of placements) {
    for (const contour of contours) {
      const localMm = contour.map(point => ({ x: point.x * pxToMm, y: point.y * pxToMm }))
      const adjusted = offsetPolygon(localMm, offsetMm)
      const points = adjusted.map(point => ({
        x: placement.x + placement.width / 2 + (point.x - placement.width / 2) * scaleX + offsetX,
        y: placement.y + placement.height / 2 + (point.y - placement.height / 2) * scaleY + offsetY,
      }))
      if (points.length >= 3 && Math.abs(polygonArea(points)) > 0.01) paths.push({ points })
    }
  }
  return paths
}

function buildHpgl(paths: CutPath[], sheetHeightMm: number, pen = 1): string {
  const unitsPerMm = 40
  const height = Math.round(sheetHeightMm * unitsPerMm)
  const commands = ['IN;', `SP${pen};`]
  for (const path of paths) {
    if (path.points.length < 3) continue
    const first = path.points[0]
    const x = Math.round(first.x * unitsPerMm)
    const y = height - Math.round(first.y * unitsPerMm)
    commands.push(\`PU\${x},\${y};\`)
    const coordinates = path.points.slice(1).map(point => \`\${Math.round(point.x * unitsPerMm)},\${height - Math.round(point.y * unitsPerMm)}\`)
    coordinates.push(\`\${x},\${y}\`)
    commands.push(\`PD\${coordinates.join(',')};\`, 'PU;')
  }
  commands.push('SP0;', 'IN;')
  return commands.join('\\n') + '\\n'
}

export function SkycutCameraCut({ onClose }: { onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null)
  const [imageUrl, setImageUrl] = useState('')
  const [paper, setPaper] = useState<PaperKey>('a4')
  const [stickerWidth, setStickerWidth] = useState('40')
  const [stickerHeight, setStickerHeight] = useState('40')
  const [gap, setGap] = useState('3')
  const [margin, setMargin] = useState('8')
  const [contourOffset, setContourOffset] = useState('0.5')
  const [dieCutOffset, setDieCutOffset] = useState('2')
  const [kissCutEnabled, setKissCutEnabled] = useState(true)
  const [dieCutEnabled, setDieCutEnabled] = useState(false)
  const [previewMode, setPreviewMode] = useState<'print' | 'cut'>('print')
  const [showArtwork, setShowArtwork] = useState(true)
  const [showOutline, setShowOutline] = useState(true)
  const [showRegistrationMarks, setShowRegistrationMarks] = useState(true)
  const [showKissCut, setShowKissCut] = useState(true)
  const [showDieCut, setShowDieCut] = useState(true)
  const [scaleX, setScaleX] = useState('100')
  const [scaleY, setScaleY] = useState('100')
  const [offsetX, setOffsetX] = useState('0')
  const [offsetY, setOffsetY] = useState('0')
  const [contours, setContours] = useState<Point[][]>([])
  const [contourError, setContourError] = useState('')
  const [status, setStatus] = useState('Import an image to begin.')
  const [busy, setBusy] = useState(false)

  const dimensions = PAPERS[paper]
  const w = Number(stickerWidth)
  const h = Number(stickerHeight)
  const g = Number(gap)
  const m = Number(margin)
  const border = Number(contourOffset)
  const dieBorder = Number(dieCutOffset)
  const sx = Number(scaleX) / 100
  const sy = Number(scaleY) / 100
  const ox = Number(offsetX)
  const oy = Number(offsetY)
  const valid = [w, h, g, m, border, dieBorder, sx, sy, ox, oy].every(Number.isFinite) && w > 0 && h > 0 && g >= 0 && m >= 0 && sx > 0 && sy > 0
  const placements = useMemo(() => valid ? buildPlacements(dimensions.width, dimensions.height, w, h, g, m) : [], [dimensions, w, h, g, m, valid])
  const outlinePaths = useMemo(() => contours.length && valid ? buildCutPaths(contours, placements, 0, sx, sy, ox, oy) : [], [contours, placements, sx, sy, ox, oy, valid])
  const kissCutPaths = useMemo(() => contours.length && valid ? buildCutPaths(contours, placements, border, sx, sy, ox, oy) : [], [contours, placements, border, sx, sy, ox, oy, valid])
  const dieCutPaths = useMemo(() => contours.length && valid ? buildCutPaths(contours, placements, dieBorder, sx, sy, ox, oy) : [], [contours, placements, dieBorder, sx, sy, ox, oy, valid])
  const previewScale = Math.min(420 / dimensions.width, 520 / dimensions.height)
  const sheetStyle = { width: dimensions.width * previewScale, height: dimensions.height * previewScale }

  const handleFile = (selected: File | undefined) => {
    if (!selected) return
    if (imageUrl) URL.revokeObjectURL(imageUrl)
    const url = URL.createObjectURL(selected)
    setFile(selected)
    setImageUrl(url)
    setContours([])
    setContourError('')
    setStatus(\`Loaded \${selected.name}\`)
  }

  const loadCanvas = useCallback(async () => {
    if (!imageUrl) throw new Error('Import an image first.')
    const image = new Image()
    image.src = imageUrl
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = px(w)
    canvas.height = px(h)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas is unavailable.')
    const scale = Math.min(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight)
    const drawW = image.naturalWidth * scale
    const drawH = image.naturalHeight * scale
    context.drawImage(image, (canvas.width - drawW) / 2, (canvas.height - drawH) / 2, drawW, drawH)
    return canvas
  }, [imageUrl, w, h])

  useEffect(() => {
    let cancelled = false
    if (!imageUrl || !valid) {
      setContours([])
      setContourError('')
      return
    }
    setContours([])
    setContourError('')
    loadCanvas().then(canvas => {
      const detected = extractAlphaContours(canvas)
      if (!detected.length) throw new Error('No visible artwork pixels were found.')
      if (!cancelled) setContours(detected)
    }).catch(error => {
      if (!cancelled) setContourError(error instanceof Error ? error.message : String(error))
    })
    return () => { cancelled = true }
  }, [loadCanvas, valid])

  const buildPrintPage = async () => {
    if (!valid || !placements.length) throw new Error('The sticker size and sheet settings do not fit any stickers on this page.')
    const stickerCanvas = await loadCanvas()
    const blob = await new Promise<Blob | null>(resolve => stickerCanvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('Could not encode the sticker image.')
    const buffer = await blob.arrayBuffer()
    const sheetWidth = px(dimensions.width)
    const sheetHeight = px(dimensions.height)
    const images = placements.map(p => ({ buffer, x: px(p.x), y: px(p.y), width: px(p.width), height: px(p.height) }))
    const lines: Array<{ x1: number; y1: number; x2: number; y2: number; width: number; color?: string }> = []
    const exportContours = extractAlphaContours(stickerCanvas)
    const exportPaths = buildCutPaths(exportContours, placements, border, sx, sy, ox, oy)
    // Print PDF keeps cut paths separate; it contains artwork and registration guides only.
    // Experimental generic crosshair marks. These are NOT confirmed Skycut camera marks.
    const mark = px(3)
    const inset = px(4)
    const centers = [
      { x: inset, y: inset },
      { x: sheetWidth - inset, y: inset },
      { x: inset, y: sheetHeight - inset },
      { x: sheetWidth - inset, y: sheetHeight - inset },
    ]
    if (showRegistrationMarks) {
      for (const point of centers) {
        lines.push(
          { x1: point.x - mark, y1: point.y, x2: point.x + mark, y2: point.y, width: 1, color: '#000000' },
          { x1: point.x, y1: point.y - mark, x2: point.x, y2: point.y + mark, width: 1, color: '#000000' },
        )
      }
    }

    return { width: sheetWidth, height: sheetHeight, images, lines }
  }

  const exportPdf = async () => {
    setBusy(true)
    try {
      const page = await buildPrintPage()
      const result = await getBridge()?.saveExport?.({ defaultName: 'Skycut-Print-Sheet.pdf', format: 'pdf', dpi: DPI, pdfPages: [page] })
      if (!result?.ok && !result?.canceled) throw new Error(result?.error || 'PDF export is unavailable.')
      setStatus(result.canceled ? 'PDF export cancelled.' : \`Print PDF saved. \${placements.length} stickers, \${cutPaths.length} contour paths.\`)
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
      const stickerCanvas = await loadCanvas()
      const exportContours = extractAlphaContours(stickerCanvas)
      const exportKissPaths = kissCutEnabled ? buildCutPaths(exportContours, placements, border, sx, sy, ox, oy) : []
      const exportDiePaths = dieCutEnabled ? buildCutPaths(exportContours, placements, dieBorder, sx, sy, ox, oy) : []
      if (!exportKissPaths.length && !exportDiePaths.length) throw new Error('Enable at least one cut layer and ensure valid contour paths are detected.')
      const content = [
        ...(exportKissPaths.length ? [buildHpgl(exportKissPaths, dimensions.height, 1)] : []),
        ...(exportDiePaths.length ? [buildHpgl(exportDiePaths, dimensions.height, 2)] : []),
      ].join('')
      const encoded = new TextEncoder().encode(content)
      const bytes = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer
      const result = await getBridge()?.saveBinaryFile?.({ bytes, defaultName: 'Skycut-Cut-Paths.plt', extension: 'plt', filterName: 'Skycut PLT Plotter File' })
      if (!result?.ok && !result?.canceled) throw new Error(result?.error || 'PLT export is unavailable.')
      setStatus(result.canceled ? 'PLT export cancelled.' : \`PLT cutting paths saved. \${exportPaths.length} contour paths.\`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="skycut-studio">
      <header className="skycut-header">
        <div><strong>Skycut Camera Cut · Test Module</strong><small>Software contour / PDF / HPGL prototype</small></div>
        <button onClick={onClose}>Close</button>
      </header>
      <div className="skycut-layout">
        <aside className="skycut-controls">
          <label className="skycut-file">Sticker artwork<input type="file" accept="image/png,image/jpeg,image/webp" onChange={event => handleFile(event.target.files?.[0])} /></label>
          {file && <small>{file.name}</small>}
          <label>Paper<select value={paper} onChange={event => setPaper(event.target.value as PaperKey)}><option value="a4">A4</option><option value="4x6">4 × 6 inch</option></select></label>
          <label>Preview mode<select value={previewMode} onChange={event => setPreviewMode(event.target.value as 'print' | 'cut')}><option value="print">Print Preview</option><option value="cut">Cut Preview</option></select></label>
          <div className="skycut-layer-panel">
            <strong>Layer visibility</strong>
            <label><input type="checkbox" checked={showArtwork} onChange={event => setShowArtwork(event.target.checked)} /> Artwork</label>
            <label><input type="checkbox" checked={showOutline} onChange={event => setShowOutline(event.target.checked)} /> Detected outline</label>
            <label><input type="checkbox" checked={showRegistrationMarks} onChange={event => setShowRegistrationMarks(event.target.checked)} /> Registration mark guides</label>
            <label><input type="checkbox" checked={showKissCut} onChange={event => setShowKissCut(event.target.checked)} /> Show Kiss Cut path</label>
            <label><input type="checkbox" checked={showDieCut} onChange={event => setShowDieCut(event.target.checked)} /> Show Die Cut path</label>
          </div>
          <div className="skycut-layer-panel">
            <strong>Cut operations</strong>
            <label><input type="checkbox" checked={kissCutEnabled} onChange={event => setKissCutEnabled(event.target.checked)} /> Enable Kiss Cut</label>
            <label><input type="checkbox" checked={dieCutEnabled} onChange={event => setDieCutEnabled(event.target.checked)} /> Enable Die Cut</label>
          </div>
          <div className="skycut-fields">
            <label>Sticker width (mm)<input type="number" min="1" step="0.5" value={stickerWidth} onChange={event => setStickerWidth(event.target.value)} /></label>
            <label>Sticker height (mm)<input type="number" min="1" step="0.5" value={stickerHeight} onChange={event => setStickerHeight(event.target.value)} /></label>
            <label>Gap (mm)<input type="number" min="0" step="0.5" value={gap} onChange={event => setGap(event.target.value)} /></label>
            <label>Margin (mm)<input type="number" min="0" step="0.5" value={margin} onChange={event => setMargin(event.target.value)} /></label>
            <label>Kiss Cut offset (mm)<input type="number" step="0.1" value={contourOffset} onChange={event => setContourOffset(event.target.value)} /></label>
            <label>Die Cut offset (mm)<input type="number" step="0.1" value={dieCutOffset} onChange={event => setDieCutOffset(event.target.value)} /></label>
            <label>X scale (%)<input type="number" min="1" step="0.1" value={scaleX} onChange={event => setScaleX(event.target.value)} /></label>
            <label>Y scale (%)<input type="number" min="1" step="0.1" value={scaleY} onChange={event => setScaleY(event.target.value)} /></label>
            <label>X cut offset (mm)<input type="number" step="0.1" value={offsetX} onChange={event => setOffsetX(event.target.value)} /></label>
            <label>Y cut offset (mm)<input type="number" step="0.1" value={offsetY} onChange={event => setOffsetY(event.target.value)} /></label>
          </div>
          <p className="skycut-count">Fits on sheet: <b>{placements.length}</b></p>
          <button disabled={!file || busy || !valid || !placements.length || !!contourError || !contours.length} onClick={exportPdf}>Export print PDF</button>
          <button disabled={!file || busy || !valid || !placements.length || !!contourError || !contours.length} onClick={exportPlt}>Export cut PLT</button>
          <p className="skycut-status">{contourError || status}</p>
          <p className="skycut-warning">Alpha-transparent artwork is cut around its visible pixels, including enclosed transparent areas. Opaque JPGs produce a rectangular outline. Positive contour offset expands the path; negative offset insets it. X/Y scale is applied around each sticker centre, and X/Y offsets shift the cut only. Print PDF contains artwork and registration guides; Cut Preview displays independent Kiss Cut and Die Cut paths. PLT uses HPGL pen 1 for Kiss Cut and pen 2 for Die Cut; Skycut/SCAL layer interpretation is not yet verified. The four crosshair marks remain experimental and are not confirmed Skycut registration marks. HPGL scale (40 units/mm) is an unverified assumption; machine registration and blade settings are not verified.</p>
        </aside>
        <section className="skycut-preview-area">
          <div className="skycut-sheet" style={sheetStyle}>
            {imageUrl && showArtwork && placements.map((p, index) => <div key={index} className="skycut-sticker" style={{ left: p.x / dimensions.width * sheetStyle.width, top: p.y / dimensions.height * sheetStyle.height, width: p.width / dimensions.width * sheetStyle.width, height: p.height / dimensions.height * sheetStyle.height, backgroundImage: 'url("' + imageUrl + '")', backgroundSize: 'contain', backgroundPosition: 'center', backgroundColor: 'transparent' }} />)}
            {imageUrl && previewMode === 'cut' && <svg className="skycut-cut-overlay" viewBox={'0 0 ' + dimensions.width + ' ' + dimensions.height} preserveAspectRatio="none">
              {showOutline && outlinePaths.map((path, index) => <polygon key={'outline-' + index} points={path.points.map(point => point.x + ',' + point.y).join(' ')} fill="none" stroke="#64748b" strokeWidth="0.16" strokeDasharray="0.7 0.5" vectorEffect="non-scaling-stroke" />)}
              {showKissCut && kissCutPaths.map((path, index) => <polygon key={'kiss-' + index} points={path.points.map(point => point.x + ',' + point.y).join(' ')} fill="none" stroke="#e11d48" strokeWidth="0.2" vectorEffect="non-scaling-stroke" />)}
              {showDieCut && dieCutPaths.map((path, index) => <polygon key={'die-' + index} points={path.points.map(point => point.x + ',' + point.y).join(' ')} fill="none" stroke="#2563eb" strokeWidth="0.2" vectorEffect="non-scaling-stroke" />)}
            </svg>}
            {imageUrl && showRegistrationMarks && <div className="skycut-marks"><i /><i /><i /><i /></div>}
          </div>
          <small>{dimensions.label} · {placements.length} copies · {contours.length} artwork contours · {kissCutPaths.length} kiss paths · {dieCutPaths.length} die paths · 300 DPI</small>
        </section>
      </div>
    </div>
  )
}
