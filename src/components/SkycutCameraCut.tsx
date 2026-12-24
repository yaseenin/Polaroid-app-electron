import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { getBridge } from '../lib/bridge'
import { fitClosedCutContourWithStats, simplifyClosedCutContour } from '../lib/skycutBezier'
import ClipperLib from 'clipper-lib'
import { buildSkycutWeedingPaths, clipSkycutPathsToTile, createSkycutTiles, perforateSkycutPaths, repeatSkycutPaths, sortSkycutPaths, type CutSortMode, type SkycutPath } from '../lib/skycutProduction'
import './SkycutCameraCut.css'

type PaperKey = 'a4' | 'a3' | '4x6' | '12x18' | '13x19'
const PAPERS: Record<PaperKey, { label: string; width: number; height: number }> = {
  a4: { label: 'A4', width: 210, height: 297 },
  a3: { label: 'A3', width: 297, height: 420 },
  '4x6': { label: '4 × 6 in', width: 101.6, height: 152.4 },
  '12x18': { label: '12 × 18 in', width: 304.8, height: 457.2 },
  '13x19': { label: '13 × 19 in', width: 330.2, height: 482.6 },
}
const DPI = 300
// Recent C24/SCAL references use 1041 plotter units/inch; the older v2 sample uses 600.
const PLT_UNITS_PER_INCH = 1041
const PLT_UNITS_PER_MM = PLT_UNITS_PER_INCH / 25.4
const px = (mm: number) => Math.round(mm * DPI / 25.4)
const mmToPltUnits = (mm: number) => Math.round(mm * PLT_UNITS_PER_MM)

type Point = { x: number; y: number }
type Placement = { x: number; y: number; width: number; height: number; rotationDeg?: number; id?: number; artworkId?: number }
type ObjectCutSettings = { operation: 'both' | 'kiss' | 'die' | 'none'; passes: string; speed: string; pressure: string; bladeOffset: string }
type SkycutQueueJob = { id: number; name: string; content: string; pathCount: number; createdAt: string }
type ColorCutOperation = 'both' | 'kiss' | 'die' | 'none'
// SCAL stores each print image and its cut shape as one grouped pair with a shared transform.
type PrintCutPair = { id: number; print: Placement; cut: Placement }
type CutPath = SkycutPath & { bezierCurveCount?: number }
type RegistrationLine = { x1: number; y1: number; x2: number; y2: number }

const getPlacementId = (placement: Placement, index: number) => placement.id ?? index + 1

async function readEmbeddedDpi(file: File): Promise<{ x: number; y: number }> {
  const buffer = await file.arrayBuffer()
  const view = new DataView(buffer)
  const fallback = { x: 300, y: 300 }
  const readTiff = (start: number, length: number): { x: number; y: number } | null => {
    if (start < 0 || start + 8 > buffer.byteLength || length < 8) return null
    const little = view.getUint16(start, false) === 0x4949
    if (!little && view.getUint16(start, false) !== 0x4d4d) return null
    const u16 = (offset: number) => view.getUint16(offset, little)
    const u32 = (offset: number) => view.getUint32(offset, little)
    if (u16(start + 2) !== 42) return null
    const ifd = start + u32(start + 4)
    if (ifd + 2 > start + length) return null
    const count = u16(ifd)
    let x: number | null = null
    let y: number | null = null
    let unit = 2
    for (let index = 0; index < count; index += 1) {
      const entry = ifd + 2 + index * 12
      if (entry + 12 > start + length) break
      const tag = u16(entry)
      const type = u16(entry + 2)
      const values = u32(entry + 4)
      const valueOffset = values === 1 ? entry + 8 : start + u32(entry + 8)
      if (tag === 0x0128) unit = u16(entry + 8)
      if ((tag === 0x011a || tag === 0x011b) && type === 5 && valueOffset + 8 <= start + length) {
        const numerator = u32(valueOffset)
        const denominator = u32(valueOffset + 4)
        if (denominator) { if (tag === 0x011a) x = numerator / denominator; else y = numerator / denominator }
      }
    }
    if (x && y) return unit === 3 ? { x: x * 2.54, y: y * 2.54 } : { x, y }
    return null
  }
  if (file.type === 'image/png' && view.getUint32(0, false) === 0x89504e47) {
    for (let offset = 8; offset + 12 <= buffer.byteLength;) {
      const size = view.getUint32(offset, false)
      const type = view.getUint32(offset + 4, false)
      if (type === 0x70485973 && size >= 9 && offset + 8 + size <= buffer.byteLength) {
        const unit = view.getUint8(offset + 16)
        if (unit === 1) return { x: view.getUint32(offset + 8, false) * 0.0254, y: view.getUint32(offset + 12, false) * 0.0254 }
        break
      }
      offset += size + 12
    }
  }
  if (file.type === 'image/jpeg' && view.getUint16(0, false) === 0xffd8) {
    for (let offset = 2; offset + 4 <= buffer.byteLength;) {
      if (view.getUint8(offset) !== 0xff) break
      const marker = view.getUint8(offset + 1)
      const size = view.getUint16(offset + 2, false)
      if (size < 2 || offset + 2 + size > buffer.byteLength) break
      const data = offset + 4
      if (marker === 0xe0 && size >= 14 && view.getUint32(data, false) === 0x4a464946) {
        const units = view.getUint8(data + 7)
        const dx = view.getUint16(data + 8, false)
        const dy = view.getUint16(data + 10, false)
        if (dx && dy && units) return units === 2 ? { x: dx * 2.54, y: dy * 2.54 } : { x: dx, y: dy }
      }
      if (marker === 0xe1 && size >= 10 && view.getUint32(data, false) === 0x45786966 && view.getUint16(data + 4, false) === 0) {
        const dpi = readTiff(data + 6, size - 8)
        if (dpi) return dpi
      }
      offset += size + 2
    }
  }
  if (file.type === 'image/webp' && view.getUint32(0, false) === 0x52494646) {
    for (let offset = 12; offset + 8 <= buffer.byteLength;) {
      const type = view.getUint32(offset, false)
      const size = view.getUint32(offset + 4, true)
      const data = offset + 8
      if (type === 0x45584946 && data + size <= buffer.byteLength) {
        const hasExifHeader = size >= 6 && view.getUint32(data, false) === 0x45786966 && view.getUint16(data + 4, false) === 0
        const dpi = readTiff(hasExifHeader ? data + 6 : data, hasExifHeader ? size - 6 : size)
        if (dpi) return dpi
      }
      offset = data + size + (size & 1)
    }
  }
  return fallback
}

function getRegistrationBounds(
  sheetW: number,
  sheetH: number,
  placements: Placement[],
  reference: 'design' | 'page',
  sizeMm: number,
  offsetMm: number,
): { left: number; top: number; right: number; bottom: number } | null {
  if (!(sizeMm > 0) || !(offsetMm >= 0)) return null
  let left = offsetMm
  let top = offsetMm
  let right = sheetW - offsetMm
  let bottom = sheetH - offsetMm
  if (reference === 'design') {
    if (!placements.length) return null
    const boxes = placements.map(item => {
      const angle = (item.rotationDeg || 0) * Math.PI / 180
      const rotW = Math.abs(Math.cos(angle)) * item.width + Math.abs(Math.sin(angle)) * item.height
      const rotH = Math.abs(Math.sin(angle)) * item.width + Math.abs(Math.cos(angle)) * item.height
      const cx = item.x + item.width / 2
      const cy = item.y + item.height / 2
      return { left: cx - rotW / 2, top: cy - rotH / 2, right: cx + rotW / 2, bottom: cy + rotH / 2 }
    })
    left = Math.min(...boxes.map(b => b.left)) - offsetMm
    top = Math.min(...boxes.map(b => b.top)) - offsetMm
    right = Math.max(...boxes.map(b => b.right)) + offsetMm
    bottom = Math.max(...boxes.map(b => b.bottom)) + offsetMm
  }
  if (left < 0 || top < 0 || right > sheetW || bottom > sheetH || right <= left || bottom <= top) return null
  return { left, top, right, bottom }
}

function buildRegistrationMarks(sheetW: number, sheetH: number, placements: Placement[], reference: 'design' | 'page', sizeMm: number, offsetMm: number): RegistrationLine[] {
  const bounds = getRegistrationBounds(sheetW, sheetH, placements, reference, sizeMm, offsetMm)
  if (!bounds) return []
  const { left, top, right, bottom } = bounds
  const marks: RegistrationLine[] = []
  const addL = (x: number, y: number, horizontal: number, vertical: number) => {
    marks.push({ x1: x, y1: y, x2: x + horizontal * sizeMm, y2: y })
    marks.push({ x1: x, y1: y, x2: x, y2: y + vertical * sizeMm })
  }
  // Four inward-facing L marks: top-left, top-right, bottom-left, bottom-right.
  addL(left, top, 1, 1)
  addL(right, top, -1, 1)
  addL(left, bottom, 1, -1)
  addL(right, bottom, -1, -1)
  return marks
}

function buildPrintCutPairs(placements: Placement[]): PrintCutPair[] {
  return placements.map((placement, id) => ({ id: placement.id ?? id + 1, print: placement, cut: placement }))
}

function buildCutBoundsPlacement(paths: CutPath[]): Placement[] {
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const path of paths) {
    for (const point of path.points) {
      left = Math.min(left, point.x)
      top = Math.min(top, point.y)
      right = Math.max(right, point.x)
      bottom = Math.max(bottom, point.y)
    }
  }
  if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) return []
  return [{ x: left, y: top, width: right - left, height: bottom - top }]
}

function buildPlacements(
  sheetW: number, sheetH: number, stickerW: number, stickerH: number, gap: number,
  marginTop: number, marginRight: number, marginBottom: number, marginLeft: number, rows: number, cols: number,
): Placement[] {
  const placements: Placement[] = []
  const availableW = sheetW - marginLeft - marginRight
  const availableH = sheetH - marginTop - marginBottom
  const maxCols = stickerW > 0 && gap >= 0 ? Math.max(0, Math.floor((availableW + gap) / (stickerW + gap))) : 0
  const maxRows = stickerH > 0 && gap >= 0 ? Math.max(0, Math.floor((availableH + gap) / (stickerH + gap))) : 0
  const fittedCols = Math.min(cols, maxCols)
  const fittedRows = Math.min(rows, maxRows)
  for (let row = 0; row < fittedRows; row += 1) {
    for (let col = 0; col < fittedCols; col += 1) {
      placements.push({ id: placements.length + 1, x: marginLeft + col * (stickerW + gap), y: marginTop + row * (stickerH + gap), width: stickerW, height: stickerH, rotationDeg: 0 })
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

function extractAlphaContours(canvas: HTMLCanvasElement, threshold = 16, thresholdMode: 'alpha' | 'brightness' = 'alpha'): Point[][] {
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Canvas is unavailable for contour detection.')
  const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height)
  const sampleAt = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return 0
    const index = (y * width + x) * 4
    const alpha = data[index + 3]
    if (thresholdMode === 'alpha') return alpha
    const luminance = data[index] * 0.2126 + data[index + 1] * 0.7152 + data[index + 2] * 0.0722
    return alpha * (255 - luminance) / 255
  }
  type Segment = { a: Point; b: Point; used: boolean }
  const segments: Segment[] = []
  const pointKey = (point: Point) => point.x.toFixed(4) + ',' + point.y.toFixed(4)
  const addSegment = (a: Point, b: Point) => {
    if (Math.hypot(a.x - b.x, a.y - b.y) > 1e-8) segments.push({ a, b, used: false })
  }
  const interpolate = (a: Point, b: Point, va: number, vb: number): Point => {
    const amount = Math.max(0, Math.min(1, (threshold - va) / (vb - va)))
    return { x: a.x + (b.x - a.x) * amount, y: a.y + (b.y - a.y) * amount }
  }

  for (let y = -1; y < height; y += 1) {
    for (let x = -1; x < width; x += 1) {
      const values = [sampleAt(x, y), sampleAt(x + 1, y), sampleAt(x + 1, y + 1), sampleAt(x, y + 1)]
      const high = values.map(value => value >= threshold)
      const code = (high[0] ? 1 : 0) | (high[1] ? 2 : 0) | (high[2] ? 4 : 0) | (high[3] ? 8 : 0)
      if (code === 0 || code === 15) continue

      const corners: Point[] = [
        { x: x + 0.5, y: y + 0.5 },
        { x: x + 1.5, y: y + 0.5 },
        { x: x + 1.5, y: y + 1.5 },
        { x: x + 0.5, y: y + 1.5 },
      ]
      const edgePoints: Array<Point | null> = [null, null, null, null]
      const edgeCorners: Array<[number, number]> = [[0, 1], [1, 2], [2, 3], [3, 0]]
      for (let edge = 0; edge < edgeCorners.length; edge += 1) {
        const [first, second] = edgeCorners[edge]
        if (high[first] !== high[second]) {
          edgePoints[edge] = interpolate(corners[first], corners[second], values[first], values[second])
        }
      }
      const pairs: Array<[number, number]> = []
      const crossed = edgePoints.map((point, index) => point ? index : -1).filter(index => index >= 0)
      if (crossed.length === 2) {
        pairs.push([crossed[0], crossed[1]])
      } else if (crossed.length === 4) {
        const centreHigh = values.reduce((sum, value) => sum + value, 0) / 4 >= threshold
        if (code === 5) {
          if (centreHigh) pairs.push([0, 1], [2, 3])
          else pairs.push([0, 3], [1, 2])
        } else {
          if (centreHigh) pairs.push([0, 3], [1, 2])
          else pairs.push([0, 1], [2, 3])
        }
      }
      for (const [first, second] of pairs) {
        const a = edgePoints[first]
        const b = edgePoints[second]
        if (a && b) addSegment(a, b)
      }
    }
  }

  const outgoing = new Map<string, number[]>()
  segments.forEach((segment, index) => {
    for (const point of [segment.a, segment.b]) {
      const key = pointKey(point)
      const connected = outgoing.get(key) || []
      connected.push(index)
      outgoing.set(key, connected)
    }
  })

  const loops: Point[][] = []
  for (let startIndex = 0; startIndex < segments.length; startIndex += 1) {
    if (segments[startIndex].used) continue
    const first = segments[startIndex]
    const startPoint = first.a
    const loop: Point[] = [startPoint]
    let currentPoint = first.b
    let currentKey = pointKey(currentPoint)
    first.used = true
    let closed = currentKey === pointKey(startPoint)
    let guard = 0
    while (!closed && guard <= segments.length) {
      const previousPoint = loop[loop.length - 1]
      loop.push(currentPoint)
      const candidates = (outgoing.get(currentKey) || []).filter(index => !segments[index].used)
      if (!candidates.length) break
      const incoming = { x: currentPoint.x - previousPoint.x, y: currentPoint.y - previousPoint.y }
      const incomingLength = Math.hypot(incoming.x, incoming.y) || 1
      let bestIndex = -1
      let bestContinuity = -Infinity
      for (const candidate of candidates) {
        const segment = segments[candidate]
        const endpoint = pointKey(segment.a) === currentKey ? segment.b : segment.a
        const outgoingVector = { x: endpoint.x - currentPoint.x, y: endpoint.y - currentPoint.y }
        const outgoingLength = Math.hypot(outgoingVector.x, outgoingVector.y) || 1
        const continuity = (incoming.x * outgoingVector.x + incoming.y * outgoingVector.y) / (incomingLength * outgoingLength)
        if (continuity > bestContinuity) {
          bestContinuity = continuity
          bestIndex = candidate
        }
      }
      if (bestIndex < 0) break
      const next = segments[bestIndex]
      next.used = true
      currentPoint = pointKey(next.a) === currentKey ? next.b : next.a
      currentKey = pointKey(currentPoint)
      closed = currentKey === pointKey(startPoint)
      guard += 1
    }
    if (closed) {
      const clean = simplifyLoop(loop)
      if (clean.length >= 3) {
        const scale = 10000
        const integerPath = clean.map(point => ({ X: Math.round(point.x * scale), Y: Math.round(point.y * scale) }))
        const simplePaths = ClipperLib.Clipper.SimplifyPolygon(integerPath, ClipperLib.PolyFillType.pftEvenOdd)
        for (const simplePath of simplePaths) {
          const normalized = simplePath.map((point: { X: number; Y: number }) => ({ x: point.X / scale, y: point.Y / scale }))
          if (normalized.length >= 3 && Math.abs(polygonArea(normalized)) > 1e-6) loops.push(normalized)
        }
      }
    }
  }
  return loops
}

function extractColorRegions(canvas: HTMLCanvasElement): Array<{ id: number; color: string; contours: Point[][]; touchesEdge: boolean }> {
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Canvas is unavailable for color separation.')
  const image = context.getImageData(0, 0, canvas.width, canvas.height)
  const bins = new Map<number, { count: number; r: number; g: number; b: number }>()
  for (let y = 0; y < canvas.height; y += 6) for (let x = 0; x < canvas.width; x += 6) {
    const index = (y * canvas.width + x) * 4
    if (image.data[index + 3] < 16) continue
    const r = image.data[index] >> 3
    const g = image.data[index + 1] >> 3
    const b = image.data[index + 2] >> 3
    const key = (r << 10) | (g << 5) | b
    const bin = bins.get(key) || { count: 0, r: 0, g: 0, b: 0 }
    bin.count += 1; bin.r += image.data[index]; bin.g += image.data[index + 1]; bin.b += image.data[index + 2]
    bins.set(key, bin)
  }
  const palette = [...bins.values()].sort((a, b) => b.count - a.count).slice(0, 6).map((bin, index) => ({
    id: index + 1, r: bin.r / bin.count, g: bin.g / bin.count, b: bin.b / bin.count,
    color: '#' + [bin.r / bin.count, bin.g / bin.count, bin.b / bin.count].map(value => Math.round(value).toString(16).padStart(2, '0')).join(''),
    touchesEdge: false,
  }))
  if (!palette.length) return []
  const nearestPalette = (r: number, g: number, b: number) => {
    let best = 0
    let distance = Infinity
    palette.forEach((entry, index) => {
      const current = (r - entry.r) ** 2 + (g - entry.g) ** 2 + (b - entry.b) ** 2
      if (current < distance) { distance = current; best = index }
    })
    return best
  }
  const maskCanvas = document.createElement('canvas')
  maskCanvas.width = canvas.width; maskCanvas.height = canvas.height
  const maskContext = maskCanvas.getContext('2d', { willReadFrequently: true })
  if (!maskContext) return []
  const regions: Array<{ id: number; color: string; contours: Point[][]; touchesEdge: boolean }> = []
  for (let paletteIndex = 0; paletteIndex < palette.length; paletteIndex += 1) {
    const mask = maskContext.createImageData(canvas.width, canvas.height)
    let touchesEdge = false
    for (let y = 0; y < canvas.height; y += 1) for (let x = 0; x < canvas.width; x += 1) {
      const index = (y * canvas.width + x) * 4
      const alpha = image.data[index + 3]
      if (alpha < 16 || nearestPalette(image.data[index], image.data[index + 1], image.data[index + 2]) !== paletteIndex) continue
      mask.data[index] = 255; mask.data[index + 1] = 255; mask.data[index + 2] = 255; mask.data[index + 3] = alpha
      if (x === 0 || y === 0 || x === canvas.width - 1 || y === canvas.height - 1) touchesEdge = true
    }
    maskContext.putImageData(mask, 0, 0)
    const contours = extractAlphaContours(maskCanvas)
    if (contours.length) regions.push({ id: palette[paletteIndex].id, color: palette[paletteIndex].color, contours, touchesEdge })
  }
  return regions
}

function polygonArea(points: Point[]): number {
  return points.reduce((sum, point, index) => {
    const next = points[(index + 1) % points.length]
    return sum + point.x * next.y - next.x * point.y
  }, 0) / 2
}

function offsetPolygon(points: Point[], distance: number): Point[][] {
  if (points.length < 3) return []
  if (Math.abs(distance) < 1e-6) return [points]
  const scale = 10000
  const path: Array<{ X: number; Y: number }> = []
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return []
    const next = { X: Math.round(point.x * scale), Y: Math.round(point.y * scale) }
    const previous = path[path.length - 1]
    if (!previous || previous.X !== next.X || previous.Y !== next.Y) path.push(next)
  }
  if (path.length > 1 && path[0].X === path[path.length - 1].X && path[0].Y === path[path.length - 1].Y) path.pop()
  if (path.length < 3) return []
  try {
    const offsetter = new ClipperLib.ClipperOffset(2, 0.05 * scale)
    offsetter.AddPath(path, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon)
    const solution: Array<Array<{ X: number; Y: number }>> = []
    offsetter.Execute(solution, distance * scale)
    return solution
      .filter(contour => contour.length >= 3)
      .map(contour => contour.map(point => ({ x: point.X / scale, y: point.Y / scale })))
      .filter(contour => Math.abs(polygonArea(contour)) > 1e-6)
  } catch {
    return []
  }
}

function buildCutPaths(contours: Point[][], pairs: PrintCutPair[], offsetMm: number, scaleX: number, scaleY: number, offsetX: number, offsetY: number, sourceWidthPx: number, sourceHeightPx: number, colorId?: number): CutPath[] {
  const paths: CutPath[] = []
  for (const pair of pairs) {
    const placement = pair.cut
    const angle = (placement.rotationDeg || 0) * Math.PI / 180
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    const cx = placement.x + placement.width / 2
    const cy = placement.y + placement.height / 2
    for (const contour of contours) {
      const localMm = contour.map(point => ({ x: point.x / sourceWidthPx * placement.width, y: point.y / sourceHeightPx * placement.height }))
      const cleaned = simplifyClosedCutContour(localMm, 0.06)
      const fitted = fitClosedCutContourWithStats(cleaned)
      const smoothed = fitted.points
      const scaled = smoothed.map(point => ({
        x: placement.width / 2 + (point.x - placement.width / 2) * scaleX,
        y: placement.height / 2 + (point.y - placement.height / 2) * scaleY,
      }))
      const adjustedContours = offsetPolygon(scaled, offsetMm)
      for (const adjusted of adjustedContours) {
        const points = adjusted.map(point => ({
          x: cx + (point.x - placement.width / 2) * cos - (point.y - placement.height / 2) * sin + offsetX,
          y: cy + (point.x - placement.width / 2) * sin + (point.y - placement.height / 2) * cos + offsetY,
        }))
        if (points.length >= 3 && Math.abs(polygonArea(points)) > 0.01) paths.push({ points, placementId: pair.id, closed: true, colorId, bezierCurveCount: fitted.curveCount })
      }
    }
  }
  return paths
}

function buildScalPlt(
  paths: CutPath[],
  sheetW: number,
  sheetH: number,
): string {
  const margin = 72
  const pltPaths = paths
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const path of pltPaths) {
    if (path.points.length < 2) continue
    for (const point of path.points) {
      minX = Math.min(minX, point.x)
      minY = Math.min(minY, point.y)
      maxX = Math.max(maxX, point.x)
      maxY = Math.max(maxY, point.y)
    }
  }
  const hasPaths = Number.isFinite(minX) && Number.isFinite(minY) && Number.isFinite(maxX) && Number.isFinite(maxY)
  const width = hasPaths ? mmToPltUnits(maxY - minY) + margin * 2 : mmToPltUnits(sheetH)
  const height = hasPaths ? mmToPltUnits(maxX - minX) + margin * 2 : mmToPltUnits(sheetW)
  const commands = ['IN;', `TB25,${width},${height};`, 'CT1;', 'PA;', 'P0;']
  for (const path of pltPaths) {
    if (path.points.length < 2) continue
    const first = path.points[0]
    const x = mmToPltUnits(first.y - minY) + margin
    const y = mmToPltUnits(first.x - minX) + margin
    commands.push(`U${x},${y};`)
    for (const point of path.points.slice(1)) {
      commands.push(`D${mmToPltUnits(point.y - minY) + margin},${mmToPltUnits(point.x - minX) + margin};`)
    }
    if (path.closed !== false) commands.push(`D${x},${y};`)
  }
  commands.push('U0,0;', '@;', '@;')
  return commands.join('')
}

export function SkycutCameraCut({ onClose }: { onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null)
  const [imageUrl, setImageUrl] = useState('')
  const [sourceDataUrl, setSourceDataUrl] = useState('')
  const [artworks, setArtworks] = useState<Array<{ id: number; name: string; dataUrl: string; pixelWidth?: number; pixelHeight?: number; dpiX?: number; dpiY?: number; widthMm?: number; heightMm?: number }>>([])
  const multiArtworkMode = artworks.length > 1
  const [layoutMode, setLayoutMode] = useState<'single' | 'array' | 'custom'>('single')
  const [arrayRows, setArrayRows] = useState('1')
  const [arrayColumns, setArrayColumns] = useState('1')
  const [customPlacements, setCustomPlacements] = useState<Placement[]>([])
  const [selectedPlacementId, setSelectedPlacementId] = useState<number | null>(null)
  const [linkedMargins, setLinkedMargins] = useState(true)
  const dragRef = useRef<{ id: number; pointerX: number; pointerY: number; startX: number; startY: number; currentX: number; currentY: number; element: HTMLDivElement } | null>(null)
  const [projectPath, setProjectPath] = useState('')
  const [hotFolderPath, setHotFolderPath] = useState('')
  const [hotFolderWatching, setHotFolderWatching] = useState(false)
  const [hotFolderFiles, setHotFolderFiles] = useState<Array<{ filePath: string; fileName: string; size: number; modifiedAt: number }>>([])
  const [jobQueue, setJobQueue] = useState<SkycutQueueJob[]>([])
  const [paper, setPaper] = useState<PaperKey>('a4')
  const [stickerWidth, setStickerWidth] = useState('40')
  const [stickerHeight, setStickerHeight] = useState('40')
  const [gap, setGap] = useState('3')
  const [marginTop, setMarginTop] = useState('20')
  const [marginRight, setMarginRight] = useState('20')
  const [marginBottom, setMarginBottom] = useState('20')
  const [marginLeft, setMarginLeft] = useState('20')
  const [contourOffset, setContourOffset] = useState('0.5')
  const [kissCutEnabled, setKissCutEnabled] = useState(true)
  const [dieCutEnabled, setDieCutEnabled] = useState(false)
  const [cutSortMode, setCutSortMode] = useState<CutSortMode>('manual')
  const [cutPasses, setCutPasses] = useState('1')
  const [perforationEnabled, setPerforationEnabled] = useState(false)
  const [perforationCutLength, setPerforationCutLength] = useState('5')
  const [perforationGapLength, setPerforationGapLength] = useState('2')
  const [weedingEnabled, setWeedingEnabled] = useState(false)
  const [weedingHorizontal, setWeedingHorizontal] = useState('0')
  const [weedingVertical, setWeedingVertical] = useState('0')
  const [customWeedingX, setCustomWeedingX] = useState('')
  const [customWeedingY, setCustomWeedingY] = useState('')
  const [customWeedingLinesX, setCustomWeedingLinesX] = useState<number[]>([])
  const [customWeedingLinesY, setCustomWeedingLinesY] = useState<number[]>([])
  const [tilingEnabled, setTilingEnabled] = useState(false)
  const [tileWidth, setTileWidth] = useState('300')
  const [tileHeight, setTileHeight] = useState('450')
  const [tileOverlap, setTileOverlap] = useState('5')
  const [selectedTile, setSelectedTile] = useState('1')
  const [previewMode, setPreviewMode] = useState<'print' | 'cut'>('print')
  const [sheetZoom, setSheetZoom] = useState(100)
  const [showArtwork, setShowArtwork] = useState(true)
  const [showOutline, setShowOutline] = useState(true)
  const [showRegistrationMarks, setShowRegistrationMarks] = useState(true)
  const [registrationMarksEnabled, setRegistrationMarksEnabled] = useState(true)
  const [registrationMarkSize, setRegistrationMarkSize] = useState('15')
  const [registrationMarkThickness, setRegistrationMarkThickness] = useState('1')
  const [registrationMarkOffset, setRegistrationMarkOffset] = useState('5')
  const [registrationMarkReference, setRegistrationMarkReference] = useState<'design' | 'page'>('design')
  const [showKissCut, setShowKissCut] = useState(true)
  const [showDieCut, setShowDieCut] = useState(true)
  const [layerOrder, setLayerOrder] = useState(['artwork', 'outline', 'registration', 'kiss', 'die'])
  const [objectOrder, setObjectOrder] = useState<number[]>([])
  const [objectCutSettings, setObjectCutSettings] = useState<Record<number, ObjectCutSettings>>({})
  const [colorSeparationEnabled, setColorSeparationEnabled] = useState(false)
  const [colorRegions, setColorRegions] = useState<Array<{ id: number; color: string; contours: Point[][]; touchesEdge: boolean }>>([])
  const [colorOperations, setColorOperations] = useState<Record<number, ColorCutOperation>>({})
  const [lockedLayers, setLockedLayers] = useState<string[]>([])
  const [lockedObjects, setLockedObjects] = useState<number[]>([])
  const [collapsedLayers, setCollapsedLayers] = useState<string[]>([])
  const [layerNames, setLayerNames] = useState<Record<string, string>>({ artwork: 'Artwork', outline: 'Detected Outline', registration: 'Registration Marks', kiss: 'Kiss Cut', die: 'Die Cut' })
  const [draggedLayer, setDraggedLayer] = useState<string | null>(null)
  const [draggedObject, setDraggedObject] = useState<number | null>(null)
  const [scaleX, setScaleX] = useState('100')
  const [scaleY, setScaleY] = useState('100')
  const [offsetX, setOffsetX] = useState('0')
  const [offsetY, setOffsetY] = useState('0')
  const [tracingEngine, setTracingEngine] = useState<'current' | 'advanced'>('current')
  const [tracingMode, setTracingMode] = useState<'alpha' | 'brightness'>('alpha')
  const [tracingThreshold, setTracingThreshold] = useState(16)
  const [contours, setContours] = useState<Point[][]>([])
  const [contourError, setContourError] = useState('')
  const [status, setStatus] = useState('Import an image to begin.')
  const [busy, setBusy] = useState(false)
  const [previewStarted, setPreviewStarted] = useState(false)
  const [previewPlaying, setPreviewPlaying] = useState(false)
  const [previewRun, setPreviewRun] = useState(0)
  const playbackSvgRef = useRef<SVGSVGElement | null>(null)

  const dimensions = PAPERS[paper]
  const tiles = useMemo(() => tilingEnabled
    ? createSkycutTiles(dimensions.width, dimensions.height, Number(tileWidth), Number(tileHeight), Number(tileOverlap))
    : [], [tilingEnabled, dimensions.width, dimensions.height, tileWidth, tileHeight, tileOverlap])
  const activeTile = tiles.find(tile => tile.index === Number(selectedTile)) || tiles[0]
  const w = Number(stickerWidth)
  const h = Number(stickerHeight)
  const g = Number(gap)
  const mTop = Number(marginTop)
  const mRight = Number(marginRight)
  const mBottom = Number(marginBottom)
  const mLeft = Number(marginLeft)
  const border = Number(contourOffset)
  const sx = Number(scaleX) / 100
  const sy = Number(scaleY) / 100
  const ox = Number(offsetX)
  const oy = Number(offsetY)
  const markSize = Number(registrationMarkSize)
  const markThickness = Number(registrationMarkThickness)
  const markOffset = Number(registrationMarkOffset)
  const valid = [w, h, g, mTop, mRight, mBottom, mLeft, border, sx, sy, ox, oy].every(Number.isFinite) && w > 0 && h > 0 && g >= 0 && mTop >= 0 && mRight >= 0 && mBottom >= 0 && mLeft >= 0 && sx > 0 && sy > 0
  const rows = Math.max(1, Math.min(100, Math.floor(Number(arrayRows) || 1)))
  const columns = Math.max(1, Math.min(100, Math.floor(Number(arrayColumns) || 1)))
  const placements = useMemo(() => {
    if (!valid) return []
    if (layoutMode === 'custom') return customPlacements.map((item, index) => ({ ...item, id: getPlacementId(item, index) }))
    return buildPlacements(dimensions.width, dimensions.height, w, h, g, mTop, mRight, mBottom, mLeft, layoutMode === 'array' ? rows : 1, layoutMode === 'array' ? columns : 1)
  }, [valid, layoutMode, customPlacements, dimensions.width, dimensions.height, w, h, g, mTop, mRight, mBottom, mLeft, rows, columns])
  const placementsRef = useRef<Placement[]>(placements)
  placementsRef.current = placements
  const placementsFit = placements.length > 0 && placements.every(item => {
    const angle = (item.rotationDeg || 0) * Math.PI / 180
    const rotatedW = Math.abs(Math.cos(angle)) * item.width + Math.abs(Math.sin(angle)) * item.height
    const rotatedH = Math.abs(Math.sin(angle)) * item.width + Math.abs(Math.cos(angle)) * item.height
    const centreX = item.x + item.width / 2
    const centreY = item.y + item.height / 2
    return centreX - rotatedW / 2 >= mLeft && centreY - rotatedH / 2 >= mTop && centreX + rotatedW / 2 <= dimensions.width - mRight && centreY + rotatedH / 2 <= dimensions.height - mBottom
  })
  const orderedPlacements = useMemo(() => {
    if (!objectOrder.length) return placements
    const rank = new Map(objectOrder.map((id, index) => [id, index]))
    return [...placements].sort((a, b) => (rank.get(a.id ?? 0) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id ?? 0) ?? Number.MAX_SAFE_INTEGER))
  }, [placements, objectOrder])
  const printCutPairs = useMemo(() => multiArtworkMode ? [{ id: 0, print: { x: 0, y: 0, width: dimensions.width, height: dimensions.height }, cut: { x: 0, y: 0, width: dimensions.width, height: dimensions.height } }] : buildPrintCutPairs(orderedPlacements), [orderedPlacements, multiArtworkMode, dimensions.width, dimensions.height])
  const repeatByObject = (paths: CutPath[]) => paths.flatMap(path => {
    const objectPasses = Math.max(1, Math.min(10, Math.floor(Number(objectCutSettings[path.placementId || 0]?.passes) || 1)))
    return Array.from({ length: objectPasses }, () => path)
  })
  const contourCanvasWidth = multiArtworkMode ? px(dimensions.width) : px(w)
  const contourCanvasHeight = multiArtworkMode ? px(dimensions.height) : px(h)
  const buildArtworkPaths = (sourceContours: Point[][], offset: number, colorId?: number) => {
    const paths = buildCutPaths(sourceContours, printCutPairs, multiArtworkMode ? 0 : offset, multiArtworkMode ? 1 : sx, multiArtworkMode ? 1 : sy, multiArtworkMode ? 0 : ox, multiArtworkMode ? 0 : oy, contourCanvasWidth, contourCanvasHeight, colorId)
    if (!multiArtworkMode) return paths
    return paths.flatMap(path => {
      const centreX = path.points.reduce((sum, point) => sum + point.x, 0) / path.points.length
      const centreY = path.points.reduce((sum, point) => sum + point.y, 0) / path.points.length
      const owner = orderedPlacements.find(item => {
        const angle = (item.rotationDeg || 0) * Math.PI / 180
        const dx = centreX - (item.x + item.width / 2)
        const dy = centreY - (item.y + item.height / 2)
        const localX = dx * Math.cos(angle) + dy * Math.sin(angle)
        const localY = -dx * Math.sin(angle) + dy * Math.cos(angle)
        return Math.abs(localX) <= item.width / 2 && Math.abs(localY) <= item.height / 2
      })
      if (!owner) {
        return offsetPolygon(path.points, offset).map(points => ({ ...path, points }))
      }
      const angle = (owner.rotationDeg || 0) * Math.PI / 180
      const anchorX = owner.x + owner.width / 2
      const anchorY = owner.y + owner.height / 2
      const transformed = path.points.map(point => {
        const dx = point.x - anchorX
        const dy = point.y - anchorY
        const localX = dx * Math.cos(angle) + dy * Math.sin(angle)
        const localY = -dx * Math.sin(angle) + dy * Math.cos(angle)
        const scaledX = localX * sx
        const scaledY = localY * sy
        return { x: anchorX + scaledX * Math.cos(angle) - scaledY * Math.sin(angle), y: anchorY + scaledX * Math.sin(angle) + scaledY * Math.cos(angle) }
      })
      return offsetPolygon(transformed, offset).map(points => ({
        ...path,
        placementId: owner.id ?? path.placementId,
        points: points.map(point => ({ x: point.x + ox, y: point.y + oy })),
      }))
    })
  }
  const outlinePaths = useMemo(() => contours.length && valid ? buildArtworkPaths(contours, 0) : [], [contours, printCutPairs, sx, sy, ox, oy, contourCanvasWidth, contourCanvasHeight, valid, multiArtworkMode, orderedPlacements])
  const colorPaths = (offset: number) => colorRegions.flatMap(region => buildArtworkPaths(region.contours, offset, region.id))
  const kissCutPaths = useMemo(() => {
    const paths = colorSeparationEnabled ? colorPaths(border) : contours.length && valid ? buildArtworkPaths(contours, border) : []
    return paths.filter(path => {
      const objectOperation = objectCutSettings[path.placementId || 0]?.operation || 'both'
      const colorRegion = colorRegions.find(region => region.id === path.colorId)
      const colorOperation = colorOperations[path.colorId || 0] || (colorRegion?.touchesEdge ? 'none' : 'both')
      return (objectOperation === 'both' || objectOperation === 'kiss') && (!colorSeparationEnabled || colorOperation === 'both' || colorOperation === 'kiss')
    })
  }, [colorSeparationEnabled, colorRegions, colorOperations, contours, valid, printCutPairs, border, sx, sy, ox, oy, contourCanvasWidth, contourCanvasHeight, objectCutSettings])
  const dieCutPaths = useMemo(() => {
    const paths = colorSeparationEnabled ? colorPaths(border) : contours.length && valid ? buildArtworkPaths(contours, border) : []
    return paths.filter(path => {
      const objectOperation = objectCutSettings[path.placementId || 0]?.operation || 'both'
      const colorRegion = colorRegions.find(region => region.id === path.colorId)
      const colorOperation = colorOperations[path.colorId || 0] || (colorRegion?.touchesEdge ? 'none' : 'both')
      return (objectOperation === 'both' || objectOperation === 'die') && (!colorSeparationEnabled || colorOperation === 'both' || colorOperation === 'die')
    })
  }, [colorSeparationEnabled, colorRegions, colorOperations, contours, valid, printCutPairs, border, sx, sy, ox, oy, contourCanvasWidth, contourCanvasHeight, objectCutSettings])
  const activeCutPaths = useMemo(() => {
    const rawPaths: SkycutPath[] = layerOrder.flatMap<SkycutPath>(layer => {
      if (layer === 'kiss' && kissCutEnabled) return kissCutPaths.map(path => ({ ...path, operation: 'kiss' as const }))
      if (layer === 'die' && dieCutEnabled) return dieCutPaths.map(path => ({ ...path, operation: 'die' as const }))
      return []
    })
    let processed = sortSkycutPaths(rawPaths, cutSortMode)
    if (perforationEnabled) processed = perforateSkycutPaths(processed, Number(perforationCutLength), Number(perforationGapLength))
    processed = repeatSkycutPaths(repeatByObject(processed), Number(cutPasses))
    if (weedingEnabled && rawPaths.length) {
      const bounds = buildCutBoundsPlacement(rawPaths)[0]
      if (bounds) processed = [...processed, ...buildSkycutWeedingPaths({ left: bounds.x, top: bounds.y, right: bounds.x + bounds.width, bottom: bounds.y + bounds.height }, Number(weedingHorizontal), Number(weedingVertical), customWeedingLinesY, customWeedingLinesX)]
    }
    return processed
  }, [layerOrder, kissCutEnabled, kissCutPaths, dieCutEnabled, dieCutPaths, cutSortMode, cutPasses, perforationEnabled, perforationCutLength, perforationGapLength, weedingEnabled, weedingHorizontal, weedingVertical, customWeedingLinesX, customWeedingLinesY, objectCutSettings])
  const registrationPlacements = useMemo(() => {
    const cutBounds = buildCutBoundsPlacement(activeCutPaths)
    return cutBounds.length ? cutBounds : placements
  }, [activeCutPaths, placements])
  const registrationLines = useMemo(() => {
    const markSettingsValid = valid && Number.isFinite(markSize) && markSize > 0 && Number.isFinite(markThickness) && markThickness >= 0.75 && Number.isFinite(markOffset) && markOffset >= 0
    return markSettingsValid
      ? buildRegistrationMarks(dimensions.width, dimensions.height, registrationPlacements, registrationMarkReference, markSize, markOffset)
      : []
  }, [dimensions, registrationPlacements, registrationMarkReference, markSize, markThickness, markOffset, valid])
  const cutPointCount = activeCutPaths.reduce((sum, path) => sum + path.points.length + (path.closed === false ? 0 : 1), 0)
  const bezierSegmentCount = [
    ...(kissCutEnabled ? kissCutPaths : []),
    ...(dieCutEnabled ? dieCutPaths : []),
  ].reduce((sum, path) => sum + (path.bezierCurveCount || 0), 0)
  const objectCutStats = useMemo(() => {
    const stats = new Map<number, { points: number; bezierSegments: number }>()
    for (const path of [...kissCutPaths, ...dieCutPaths]) {
      if (path.placementId == null) continue
      const current = stats.get(path.placementId) || { points: 0, bezierSegments: 0 }
      current.points += path.points.length + (path.closed === false ? 0 : 1)
      current.bezierSegments += path.bezierCurveCount || 0
      stats.set(path.placementId, current)
    }
    return stats
  }, [kissCutPaths, dieCutPaths])
  const fitPreviewScale = Math.min(420 / dimensions.width, 520 / dimensions.height)
  const previewScale = fitPreviewScale * sheetZoom / 100
  const sheetStyle = { width: dimensions.width * previewScale, height: dimensions.height * previewScale }
  const playbackSegments = useMemo(() => {
    const paths = activeCutPaths.map(path => ({ path, color: path.operation === 'die' ? '#2563eb' : path.operation === 'weeding' ? '#16a34a' : '#ff2020' }))
    let elapsed = 0.15
    let current = { x: 0, y: 0 }
    return paths.filter(item => item.path.points.length > 1).map(item => {
      const points = item.path.closed === false ? item.path.points : [...item.path.points, item.path.points[0]]
      const start = points[0]
      const travelStart = current
      const travelLength = Math.hypot(start.x - travelStart.x, start.y - travelStart.y)
      const travelDuration = Math.max(0.12, travelLength * 0.012)
      const travelDelay = elapsed
      elapsed += travelDuration
      let length = 0
      for (let index = 1; index < points.length; index += 1) {
        length += Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y)
      }
      const duration = Math.max(0.25, length * 0.012)
      const delay = elapsed
      elapsed += duration
      current = points[points.length - 1]
      return {
        color: item.color,
        d: points.map((point, index) => (index === 0 ? 'M ' : 'L ') + point.x + ' ' + point.y).join(' '),
        travelD: `M ${travelStart.x} ${travelStart.y} L ${start.x} ${start.y}`,
        travelDelay,
        travelDuration,
        delay,
        duration,
      }
    })
  }, [activeCutPaths])

  const fileToDataUrl = (selected: File) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error(`Unable to read ${selected.name}.`))
    reader.readAsDataURL(selected)
  })

  const handleFiles = async (selectedFiles: FileList | File[]) => {
    const selected = Array.from(selectedFiles).filter(item => /^image\/(png|jpeg|webp)$/.test(item.type))
    if (!selected.length) return
    try {
      const dataUrls = await Promise.all(selected.map(fileToDataUrl))
      const nextArtworks = await Promise.all(dataUrls.map(async (dataUrl, index) => {
        const image = new Image()
        image.src = dataUrl
        await image.decode()
        const dpi = await readEmbeddedDpi(selected[index])
        return { id: index + 1, name: selected[index].name, dataUrl, pixelWidth: image.naturalWidth, pixelHeight: image.naturalHeight, dpiX: dpi.x, dpiY: dpi.y, widthMm: image.naturalWidth / dpi.x * 25.4, heightMm: image.naturalHeight / dpi.y * 25.4 }
      }))
      if (imageUrl) URL.revokeObjectURL(imageUrl)
      let cursorX = mLeft
      let cursorY = mTop
      let rowHeight = 0
      const nextPlacements = nextArtworks.map(artwork => {
        if (cursorX > mLeft && cursorX + artwork.widthMm > dimensions.width - mRight) { cursorX = mLeft; cursorY += rowHeight + g; rowHeight = 0 }
        const placement = { id: artwork.id, artworkId: artwork.id, x: cursorX, y: cursorY, width: artwork.widthMm, height: artwork.heightMm, rotationDeg: 0 }
        cursorX += artwork.widthMm + g
        rowHeight = Math.max(rowHeight, artwork.heightMm)
        return placement
      })
      setFile(selected[0])
      setStickerWidth(nextArtworks[0].widthMm.toFixed(2))
      setStickerHeight(nextArtworks[0].heightMm.toFixed(2))
      setArtworks(nextArtworks)
      setSourceDataUrl(dataUrls[0])
      setColorRegions([])
      setColorOperations({})
      setImageUrl(URL.createObjectURL(selected[0]))
      setLayoutMode(nextArtworks.length > 1 ? 'custom' : 'single')
      setCustomPlacements(nextArtworks.length > 1 ? nextPlacements : [])
      setObjectOrder([])
      setLockedObjects([])
      setSelectedPlacementId(null)
      setContours([])
      setContourError('')
      setStatus(nextArtworks.length > 1 ? `Loaded ${nextArtworks.length} artworks on the sheet` : `Loaded ${selected[0].name}`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    }
  }

  const handleFile = (selected: File | undefined) => (selected ? handleFiles([selected]) : Promise.resolve())

  const selectAndStartHotFolder = async () => {
    const bridge = getBridge()
    const selected = await bridge?.selectSkycutHotFolder?.()
    if (!selected || selected.canceled || !selected.directory) return
    setHotFolderPath(selected.directory)
    setHotFolderFiles([])
    const result = await bridge?.startSkycutHotFolder?.(selected.directory)
    if (!result?.ok) { setHotFolderWatching(false); setStatus(result?.error || 'Unable to start Hot Folder.'); return }
    setHotFolderWatching(true)
    setStatus('Hot Folder is watching: ' + selected.directory)
  }
  const stopHotFolder = async () => {
    await getBridge()?.stopSkycutHotFolder?.()
    setHotFolderWatching(false)
    setStatus('Hot Folder stopped.')
  }
  const loadHotFolderArtwork = async (filePath: string) => {
    const result = await getBridge()?.readSkycutHotFolderFile?.(filePath)
    if (!result?.ok || !result.dataUrl) { setStatus(result?.error || 'Unable to load Hot Folder artwork.'); return }
    const response = await fetch(result.dataUrl)
    const blob = await response.blob()
    await handleFile(new File([blob], result.fileName || 'Hot-Folder-Artwork.png', { type: blob.type || 'image/png' }))
    setHotFolderFiles(current => current.filter(item => item.filePath !== filePath))
  }

  const loadCanvas = useCallback(async () => {
    if (!imageUrl) throw new Error('Import an image first.')
    const canvas = document.createElement('canvas')
    canvas.width = multiArtworkMode ? px(dimensions.width) : px(w)
    canvas.height = multiArtworkMode ? px(dimensions.height) : px(h)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas is unavailable.')
    if (multiArtworkMode) {
      const currentPlacements = placementsRef.current
      for (const artwork of artworks) {
        const placement = currentPlacements.find(item => item.artworkId === artwork.id)
        if (!placement) continue
        const image = new Image()
        image.src = artwork.dataUrl
        await image.decode()
        const boxW = px(placement.width)
        const boxH = px(placement.height)
        const scale = Math.min(boxW / image.naturalWidth, boxH / image.naturalHeight)
        context.save()
        context.translate(px(placement.x + placement.width / 2), px(placement.y + placement.height / 2))
        context.rotate((placement.rotationDeg || 0) * Math.PI / 180)
        context.drawImage(image, -image.naturalWidth * scale / 2, -image.naturalHeight * scale / 2, image.naturalWidth * scale, image.naturalHeight * scale)
        context.restore()
      }
      return canvas
    }
    const image = new Image()
    image.src = imageUrl
    await image.decode()
    const scale = Math.min(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight)
    const drawW = image.naturalWidth * scale
    const drawH = image.naturalHeight * scale
    context.drawImage(image, (canvas.width - drawW) / 2, (canvas.height - drawH) / 2, drawW, drawH)
    return canvas
  }, [imageUrl, w, h, multiArtworkMode, artworks, placements, dimensions.width, dimensions.height])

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
      const detected = tracingEngine === 'current'
        ? extractAlphaContours(canvas)
        : extractAlphaContours(canvas, tracingThreshold, tracingMode)
      if (!detected.length) throw new Error('No visible artwork pixels were found.')
      if (!cancelled) setContours(detected)
    }).catch(error => {
      if (!cancelled) setContourError(error instanceof Error ? error.message : String(error))
    })
    return () => { cancelled = true }
  }, [imageUrl, loadCanvas, valid, tracingEngine, tracingMode, tracingThreshold])

  useEffect(() => {
    let cancelled = false
    if (!imageUrl || !valid || !colorSeparationEnabled) {
      setColorRegions([])
      return
    }
    loadCanvas().then(canvas => {
      const regions = extractColorRegions(canvas)
      if (!cancelled) setColorRegions(regions)
    }).catch(error => {
      if (!cancelled) setStatus(error instanceof Error ? error.message : String(error))
    })
    return () => { cancelled = true }
  }, [imageUrl, loadCanvas, valid, colorSeparationEnabled])

  useEffect(() => {
    const svg = playbackSvgRef.current
    if (!svg || !previewStarted) return
    if (previewPlaying) svg.unpauseAnimations()
    else svg.pauseAnimations()
  }, [previewPlaying, previewStarted, previewRun])

  useEffect(() => {
    const bridge = getBridge()
    const removeFileListener = bridge?.onSkycutHotFolderFile?.(file => {
      setHotFolderFiles(current => current.some(item => item.filePath === file.filePath) ? current : [...current, file])
      setStatus(`Hot Folder received ${file.fileName}`)
    })
    const removeErrorListener = bridge?.onSkycutHotFolderError?.(message => {
      setHotFolderWatching(false)
      setStatus('Hot Folder error: ' + message)
    })
    return () => {
      removeFileListener?.()
      removeErrorListener?.()
      void bridge?.stopSkycutHotFolder?.()
    }
  }, [])

  const updatePlacement = (id: number, patch: Partial<Placement>) => {
    const base = layoutMode === 'custom' ? customPlacements : placements.map((item, index) => ({ ...item, id: getPlacementId(item, index) }))
    setCustomPlacements(base.map((item, index) => getPlacementId(item, index) === id ? { ...item, id: getPlacementId(item, index), ...patch } : item))
    if (layoutMode !== 'custom') setLayoutMode('custom')
  }

  const duplicateSelected = () => {
    const source = placements.find((item, index) => getPlacementId(item, index) === selectedPlacementId) || placements[placements.length - 1]
    if (!source) return
    const id = Math.max(0, ...placements.map((item, index) => getPlacementId(item, index)), ...customPlacements.map((item, index) => getPlacementId(item, index))) + 1
    const copy = { ...source, id, x: source.x + 5, y: source.y + 5 }
    setCustomPlacements(current => current.length ? [...current, copy] : [...placements.map((item, index) => ({ ...item, id: getPlacementId(item, index) })), copy])
    setLayoutMode('custom')
    setSelectedPlacementId(id)
  }

  const handlePlacementPointerDown = (event: PointerEvent<HTMLDivElement>, id: number) => {
    if (layoutMode !== 'custom' || lockedLayers.includes('artwork') || lockedObjects.includes(id)) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    const current = placements.find((item, index) => getPlacementId(item, index) === id)
    if (!current) return
    dragRef.current = { id, pointerX: event.clientX, pointerY: event.clientY, startX: current.x, startY: current.y, currentX: current.x, currentY: current.y, element: event.currentTarget }
    setSelectedPlacementId(id)
  }
  const handlePlacementPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || !sheetStyle.width || !sheetStyle.height) return
    const nextX = drag.startX + (event.clientX - drag.pointerX) / previewScale
    const nextY = drag.startY + (event.clientY - drag.pointerY) / previewScale
    drag.currentX = nextX
    drag.currentY = nextY
    drag.element.style.left = `${nextX * previewScale}px`
    drag.element.style.top = `${nextY * previewScale}px`
    const sheet = drag.element.closest('.skycut-sheet')
    const shiftX = nextX - drag.startX
    const shiftY = nextY - drag.startY
    sheet?.querySelectorAll<SVGElement>(`[data-placement-id="${drag.id}"]`).forEach(path => {
      path.setAttribute('transform', `translate(${shiftX} ${shiftY})`)
    })
  }
  const handlePlacementPointerUp = () => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    const sheet = drag.element.closest('.skycut-sheet')
    sheet?.querySelectorAll<SVGElement>(`[data-placement-id="${drag.id}"]`).forEach(path => path.removeAttribute('transform'))
    if (drag.currentX === drag.startX && drag.currentY === drag.startY) return
    const base = layoutMode === 'custom' ? customPlacements : placements.map((item, index) => ({ ...item, id: getPlacementId(item, index) }))
    setCustomPlacements(base.map((item, index) => getPlacementId(item, index) === drag.id ? { ...item, x: drag.currentX, y: drag.currentY } : item))
    if (layoutMode !== 'custom') setLayoutMode('custom')
  }

  const moveItem = <T,>(items: T[], from: number, to: number): T[] => {
    if (from < 0 || to < 0 || from >= items.length || to >= items.length || from === to) return items
    const next = [...items]
    const [item] = next.splice(from, 1)
    next.splice(to, 0, item)
    return next
  }
  const reorderLayer = (target: string) => {
    if (!draggedLayer || draggedLayer === target || lockedLayers.includes(draggedLayer) || lockedLayers.includes(target)) return
    setLayerOrder(current => moveItem(current, current.indexOf(draggedLayer), current.indexOf(target)))
    setDraggedLayer(null)
  }
  const reorderObject = (target: number) => {
    if (draggedObject === null || draggedObject === target || lockedLayers.includes('artwork') || lockedObjects.includes(draggedObject) || lockedObjects.includes(target)) return
    const ids = orderedPlacements.map((item, index) => getPlacementId(item, index))
    setObjectOrder(moveItem(ids, ids.indexOf(draggedObject), ids.indexOf(target)))
    setDraggedObject(null)
  }
  const duplicateLayerObject = (id: number) => {
    if (lockedLayers.includes('artwork') || lockedObjects.includes(id)) return
    const source = orderedPlacements.find((item, index) => getPlacementId(item, index) === id)
    if (!source) return
    const nextId = Math.max(0, ...orderedPlacements.map((item, index) => getPlacementId(item, index))) + 1
    const copy = { ...source, id: nextId, x: source.x + 5, y: source.y + 5 }
    setCustomPlacements(current => [...(layoutMode === 'custom' ? current : orderedPlacements), copy])
    setLayoutMode('custom')
    setSelectedPlacementId(nextId)
  }
  const deleteLayerObject = (id: number) => {
    if (orderedPlacements.length <= 1 || lockedLayers.includes('artwork') || lockedObjects.includes(id)) return
    setCustomPlacements(current => (layoutMode === 'custom' ? current : orderedPlacements).filter((item, index) => getPlacementId(item, index) !== id))
    setLayoutMode('custom')
    setSelectedPlacementId(null)
  }
  const toggleLayerLock = (id: string) => setLockedLayers(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])
  const toggleObjectLock = (id: number) => setLockedObjects(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])
  const toggleLayerCollapsed = (id: string) => setCollapsedLayers(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])

  const saveSkycutProject = async () => {
    if (!file || !sourceDataUrl) { setStatus('Import an image before saving the project.'); return }
    const project = { app: 'SkycutCameraCut', version: 2, fileName: file.name, sourceDataUrl, artworks, settings: { jobQueue, selectedTile, objectCutSettings, colorSeparationEnabled, colorOperations, cutSortMode, cutPasses, perforationEnabled, perforationCutLength, perforationGapLength, weedingEnabled, weedingHorizontal, weedingVertical, customWeedingLinesX, customWeedingLinesY, tilingEnabled, tileWidth, tileHeight, tileOverlap, paper, stickerWidth, stickerHeight, gap, marginTop, marginRight, marginBottom, marginLeft, linkedMargins, contourOffset, kissCutEnabled, dieCutEnabled, previewMode, showArtwork, showOutline, showRegistrationMarks, registrationMarksEnabled, registrationMarkSize, registrationMarkThickness, registrationMarkOffset, registrationMarkReference, showKissCut, showDieCut, scaleX, scaleY, offsetX, offsetY, layoutMode, arrayRows, arrayColumns, customPlacements, layerOrder, objectOrder, lockedLayers, lockedObjects, collapsedLayers, layerNames } }
    const result = await getBridge()?.saveSkycutProject?.({ project, filePath: projectPath || undefined })
    if (result?.ok) { setProjectPath(result.filePath || ''); setStatus('Skycut project saved.') }
    else if (!result?.canceled) setStatus('Unable to save project: ' + (result?.error || 'Project saving is unavailable.'))
  }

  const openSkycutProject = async () => {
    const result = await getBridge()?.openSkycutProject?.()
    if (!result || result.canceled) return
    if (result.error) { setStatus(result.error); return }
    const project = result.project as { app?: string; fileName?: string; sourceDataUrl?: string; artworks?: Array<{ id: number; name: string; dataUrl: string; pixelWidth?: number; pixelHeight?: number; dpiX?: number; dpiY?: number; widthMm?: number; heightMm?: number }>; settings?: Record<string, unknown> } | undefined
    if (!project || project.app !== 'SkycutCameraCut' || !project.sourceDataUrl || !project.settings) { setStatus('This file is not a valid Skycut Camera Cut project.'); return }
    let blob: Blob
    try {
      const response = await fetch(project.sourceDataUrl)
      if (!response.ok) throw new Error('Failed to decode project artwork.')
      blob = await response.blob()
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to restore project artwork.')
      return
    }
    const settings = project.settings
    const setString = (key: string, setter: (value: string) => void) => { if (typeof settings[key] === 'string') setter(settings[key] as string) }
    const setBool = (key: string, setter: (value: boolean) => void) => { if (typeof settings[key] === 'boolean') setter(settings[key] as boolean) }
    setString('paper', value => setPaper(value as PaperKey)); setString('stickerWidth', setStickerWidth); setString('stickerHeight', setStickerHeight); setString('gap', setGap)
    setString('marginTop', setMarginTop); setString('marginRight', setMarginRight); setString('marginBottom', setMarginBottom); setString('marginLeft', setMarginLeft); setBool('linkedMargins', setLinkedMargins)
    if (Array.isArray(settings.jobQueue)) setJobQueue(settings.jobQueue.filter((job): job is SkycutQueueJob => !!job && typeof job === 'object' && typeof (job as SkycutQueueJob).content === 'string' && typeof (job as SkycutQueueJob).name === 'string'))
    setBool('colorSeparationEnabled', setColorSeparationEnabled); if (settings.colorOperations && typeof settings.colorOperations === 'object') setColorOperations(settings.colorOperations as Record<number, ColorCutOperation>)
    setString('selectedTile', setSelectedTile); if (settings.objectCutSettings && typeof settings.objectCutSettings === 'object') setObjectCutSettings(settings.objectCutSettings as Record<number, ObjectCutSettings>)
    setString('cutSortMode', value => setCutSortMode(value as CutSortMode)); setString('cutPasses', setCutPasses); setBool('perforationEnabled', setPerforationEnabled); setString('perforationCutLength', setPerforationCutLength); setString('perforationGapLength', setPerforationGapLength); setBool('weedingEnabled', setWeedingEnabled); setString('weedingHorizontal', setWeedingHorizontal); setString('weedingVertical', setWeedingVertical); setString('customWeedingX', setCustomWeedingX); setString('customWeedingY', setCustomWeedingY); if (Array.isArray(settings.customWeedingLinesX)) setCustomWeedingLinesX(settings.customWeedingLinesX.filter((item): item is number => Number.isFinite(item))); if (Array.isArray(settings.customWeedingLinesY)) setCustomWeedingLinesY(settings.customWeedingLinesY.filter((item): item is number => Number.isFinite(item))); setBool('tilingEnabled', setTilingEnabled); setString('tileWidth', setTileWidth); setString('tileHeight', setTileHeight); setString('tileOverlap', setTileOverlap)
    setString('contourOffset', setContourOffset); setBool('kissCutEnabled', setKissCutEnabled); setBool('dieCutEnabled', setDieCutEnabled); setString('previewMode', value => setPreviewMode(value as 'print' | 'cut'))
    setBool('showArtwork', setShowArtwork); setBool('showOutline', setShowOutline); setBool('showRegistrationMarks', setShowRegistrationMarks); setBool('registrationMarksEnabled', setRegistrationMarksEnabled)
    setString('registrationMarkSize', setRegistrationMarkSize); setString('registrationMarkThickness', setRegistrationMarkThickness); setString('registrationMarkOffset', setRegistrationMarkOffset); setString('registrationMarkReference', value => setRegistrationMarkReference(value as 'design' | 'page'))
    setBool('showKissCut', setShowKissCut); setBool('showDieCut', setShowDieCut); setString('scaleX', setScaleX); setString('scaleY', setScaleY); setString('offsetX', setOffsetX); setString('offsetY', setOffsetY)
    setString('layoutMode', value => setLayoutMode(value as 'single' | 'array' | 'custom')); setString('arrayRows', setArrayRows); setString('arrayColumns', setArrayColumns)
    if (Array.isArray(settings.customPlacements)) setCustomPlacements(settings.customPlacements as Placement[])
    if (Array.isArray(settings.layerOrder)) { const savedOrder = settings.layerOrder.filter((item): item is string => ['artwork', 'outline', 'registration', 'kiss', 'die'].includes(String(item))); setLayerOrder([...savedOrder, ...['artwork', 'outline', 'registration', 'kiss', 'die'].filter(layer => !savedOrder.includes(layer))]) }
    if (Array.isArray(settings.objectOrder)) setObjectOrder(settings.objectOrder.filter((item): item is number => Number.isFinite(item)))
    if (Array.isArray(settings.lockedLayers)) setLockedLayers(settings.lockedLayers.filter((item): item is string => typeof item === 'string'))
    if (Array.isArray(settings.lockedObjects)) setLockedObjects(settings.lockedObjects.filter((item): item is number => Number.isFinite(item)))
    if (Array.isArray(settings.collapsedLayers)) setCollapsedLayers(settings.collapsedLayers.filter((item): item is string => typeof item === 'string'))
    if (settings.layerNames && typeof settings.layerNames === 'object') setLayerNames(settings.layerNames as Record<string, string>)
    const restored = new File([blob], project.fileName || 'Skycut-artwork.png', { type: blob.type || 'image/png' })
    if (imageUrl) URL.revokeObjectURL(imageUrl)
    setFile(restored); setSourceDataUrl(project.sourceDataUrl); setArtworks(Array.isArray(project.artworks) && project.artworks.length ? project.artworks : [{ id: 1, name: restored.name, dataUrl: project.sourceDataUrl }]); setImageUrl(URL.createObjectURL(restored)); setSelectedPlacementId(null); setProjectPath(result.filePath || '')
    setStatus('Skycut project reopened.')
  }

  const togglePlaybackPreview = () => {
    if (!previewStarted) {
      setPreviewRun(run => run + 1)
      setPreviewStarted(true)
    }
    setPreviewPlaying(playing => !playing)
  }

  const restartPlaybackPreview = () => {
    setPreviewRun(run => run + 1)
    setPreviewStarted(true)
    setPreviewPlaying(true)
  }

  const buildPrintPage = async () => {
    if (!valid || !placements.length || !placementsFit) throw new Error('The artwork must fit inside the sheet margins. Adjust the layout or margins.')
    if (tilingEnabled && !activeTile) throw new Error('Tile settings are invalid. Check tile width, height and overlap.')
    const stickerCanvas = await loadCanvas()
    const blob = await new Promise<Blob | null>(resolve => stickerCanvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('Could not encode the sticker image.')
    const buffer = await blob.arrayBuffer()
    if (tilingEnabled && activeTile) {
      const tileCanvas = document.createElement('canvas')
      tileCanvas.width = px(activeTile.width)
      tileCanvas.height = px(activeTile.height)
      const tileContext = tileCanvas.getContext('2d')
      if (!tileContext) throw new Error('Canvas is unavailable for tile PDF export.')
      if (multiArtworkMode) tileContext.drawImage(stickerCanvas, -px(activeTile.left), -px(activeTile.top))
      else for (const pair of printCutPairs) {
        const placement = pair.print
        tileContext.save()
        tileContext.translate(px(placement.x - activeTile.left + placement.width / 2), px(placement.y - activeTile.top + placement.height / 2))
        tileContext.rotate((placement.rotationDeg || 0) * Math.PI / 180)
        tileContext.drawImage(stickerCanvas, -px(placement.width) / 2, -px(placement.height) / 2, px(placement.width), px(placement.height))
        tileContext.restore()
      }
      if (registrationMarksEnabled && showRegistrationMarks) {
        const tileCutBounds = buildCutBoundsPlacement(clipSkycutPathsToTile(activeCutPaths, activeTile))
        const tileRegistrationLines = buildRegistrationMarks(activeTile.width, activeTile.height, tileCutBounds, registrationMarkReference, markSize, markOffset)
        tileContext.strokeStyle = '#000000'
        tileContext.lineWidth = Math.max(1, px(markThickness))
        tileContext.lineCap = 'square'
        for (const line of tileRegistrationLines) {
          tileContext.beginPath()
          tileContext.moveTo(px(line.x1), px(line.y1))
          tileContext.lineTo(px(line.x2), px(line.y2))
          tileContext.stroke()
        }
      }
      const tileBlob = await new Promise<Blob | null>(resolve => tileCanvas.toBlob(resolve, 'image/png'))
      if (!tileBlob) throw new Error('Could not encode the tile print image.')
      const tileBuffer = await tileBlob.arrayBuffer()
      return { width: tileCanvas.width, height: tileCanvas.height, images: [{ buffer: tileBuffer, x: 0, y: 0, width: tileCanvas.width, height: tileCanvas.height }], lines: [] }
    }
    const sheetWidth = px(dimensions.width)
    const sheetHeight = px(dimensions.height)
    const images = multiArtworkMode ? [{ buffer, x: 0, y: 0, width: sheetWidth, height: sheetHeight }] : printCutPairs.map(pair => pair.print).map(p => ({ buffer, x: px(p.x), y: px(p.y), width: px(p.width), height: px(p.height), rotationDeg: p.rotationDeg || 0 }))
    const lines: Array<{ x1: number; y1: number; x2: number; y2: number; width: number; color?: string; lineCap?: 'square' }> = []
    if (registrationMarksEnabled && showRegistrationMarks) {
      for (const line of registrationLines) {
        lines.push({ x1: px(line.x1), y1: px(line.y1), x2: px(line.x2), y2: px(line.y2), width: Math.max(1, px(markThickness)), color: '#000000', lineCap: 'square' })
      }
    }
    return { width: sheetWidth, height: sheetHeight, images, lines }
  }

  const exportPdf = async () => {
    setBusy(true)
    try {
      const page = await buildPrintPage()
      const result = await getBridge()?.saveExport?.({ mime: 'image/jpeg', defaultName: `Skycut-Print-Sheet${tilingEnabled && activeTile ? `-Tile-${activeTile.index}` : ''}.pdf`, format: 'pdf', dpi: DPI, pdfPages: [page] })
      if (!result?.ok && !result?.canceled) throw new Error(result?.error || 'PDF export is unavailable.')
      setStatus(result.canceled ? 'PDF export cancelled.' : `Print PDF saved${tilingEnabled && activeTile ? ` for tile ${activeTile.index}/${tiles.length}` : ''}. ${placements.length} stickers.`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const addPltJobToQueue = () => {
    if (!valid || !placements.length || !placementsFit || !activeCutPaths.length) { setStatus('Create valid cutting paths before adding a job.'); return }
    if (tilingEnabled && !activeTile) { setStatus('Tile settings are invalid.'); return }
    const paths = tilingEnabled && activeTile ? clipSkycutPathsToTile(activeCutPaths, activeTile) : activeCutPaths
    if (!paths.length) { setStatus('The selected tile contains no cutting paths.'); return }
    const content = buildScalPlt(paths, tilingEnabled && activeTile ? activeTile.width : dimensions.width, tilingEnabled && activeTile ? activeTile.height : dimensions.height)
    const name = `Skycut-${tilingEnabled && activeTile ? `Tile-${activeTile.index}` : 'Cut-Job'}-${new Date().toISOString().replace(/[:.]/g, '-')}.plt`
    setJobQueue(current => [...current, { id: Date.now() + Math.floor(Math.random() * 1000), name, content, pathCount: paths.length, createdAt: new Date().toLocaleString() }])
    setStatus('PLT job added to the local spooler queue.')
  }
  const exportQueuedJob = async (job: SkycutQueueJob) => {
    const encoded = new TextEncoder().encode(job.content)
    const bytes = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer
    const result = await getBridge()?.saveBinaryFile?.({ bytes, defaultName: job.name, extension: 'plt', filterName: 'Skycut PLT Plotter File' })
    if (result?.ok) setStatus('Queued PLT job saved: ' + result.filePath)
    else if (!result?.canceled) setStatus(result?.error || 'Unable to export queued PLT job.')
  }

  const exportAllQueuedJobs = async () => {
    if (!jobQueue.length) return
    const files = jobQueue.map(job => {
      const encoded = new TextEncoder().encode(job.content)
      const bytes = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer
      return { fileName: job.name, bytes }
    })
    const result = await getBridge()?.saveSkycutPltBatch?.(files)
    if (result?.ok) setStatus(`Saved ${result.count || files.length} queued PLT jobs to ${result.directory}.`)
    else if (!result?.canceled) setStatus(result?.error || 'Unable to export the queued PLT jobs.')
  }

  const exportAllTilePlts = async () => {
    setBusy(true)
    try {
      if (!tilingEnabled || !tiles.length || !activeCutPaths.length) throw new Error('Enable valid tile planning and create cutting paths first.')
      const files = tiles.map(tile => {
        const paths = clipSkycutPathsToTile(activeCutPaths, tile)
        if (!paths.length) return null
        const content = buildScalPlt(paths, tile.width, tile.height)
        const encoded = new TextEncoder().encode(content)
        const bytes = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer
        return { fileName: `Skycut-Tile-${String(tile.index).padStart(3, '0')}-of-${String(tiles.length).padStart(3, '0')}.plt`, bytes }
      }).filter((file): file is { fileName: string; bytes: ArrayBuffer } => !!file)
      if (!files.length) throw new Error('No cutting paths intersect the planned tiles.')
      const result = await getBridge()?.saveSkycutPltBatch?.(files)
      if (!result?.ok && !result?.canceled) throw new Error(result?.error || 'Tile batch export is unavailable.')
      setStatus(result.canceled ? 'Tile batch export cancelled.' : `Saved ${result.count || files.length} tile PLT files to ${result.directory}.`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const exportPlt = async () => {
    setBusy(true)
    try {
      if (!valid || !placements.length || !placementsFit) throw new Error('The artwork must fit inside the sheet margins. Adjust the layout or margins.')
      if (tilingEnabled && !activeTile) throw new Error('Tile settings are invalid. Check tile width, height and overlap.')
      const exportKissPaths = activeCutPaths.filter(path => path.operation === 'kiss')
      const exportDiePaths = activeCutPaths.filter(path => path.operation === 'die')
      if (!exportKissPaths.length && !exportDiePaths.length) throw new Error('Enable at least one cut layer and ensure valid contour paths are detected.')
      const tilePaths = tilingEnabled && activeTile ? clipSkycutPathsToTile(activeCutPaths, activeTile) : activeCutPaths
      const content = buildScalPlt(tilePaths, tilingEnabled && activeTile ? activeTile.width : dimensions.width, tilingEnabled && activeTile ? activeTile.height : dimensions.height)
      const encoded = new TextEncoder().encode(content)
      const bytes = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer
      const baseName = kissCutEnabled && dieCutEnabled ? 'Skycut-Cut-Paths' : kissCutEnabled ? 'Skycut-Kiss-Cut' : 'Skycut-Die-Cut'
      const defaultName = `${baseName}${tilingEnabled && activeTile ? `-Tile-${activeTile.index}` : ''}.plt`
      const result = await getBridge()?.saveBinaryFile?.({ bytes, defaultName, extension: 'plt', filterName: 'Skycut PLT Plotter File' })
      if (!result?.ok && !result?.canceled) throw new Error(result?.error || 'PLT export is unavailable.')
      setStatus(result.canceled ? 'PLT export cancelled.' : `PLT cutting paths saved${tilingEnabled && activeTile ? ` for tile ${activeTile.index}/${tiles.length}` : ''}. Kiss: ${exportKissPaths.length}, Die: ${exportDiePaths.length}.`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="skycut-studio">
      <header className="skycut-header">
        <div><strong>Skycut Camera Cut</strong><small>{projectPath ? projectPath.split(/[\\/]/).pop() : 'One artwork · array or custom imposition'}</small></div>
        <nav className="skycut-project-actions"><button onClick={openSkycutProject}>Open Project</button><button onClick={saveSkycutProject} disabled={!file || busy}>Save Project</button><button onClick={onClose}>Close</button></nav>
      </header>
      <div className="skycut-layout">
        <aside className="skycut-controls">
          <label className="skycut-file">Sticker artwork<input type="file" multiple accept="image/png,image/jpeg,image/webp" onChange={event => { if (event.target.files?.length) void handleFiles(event.target.files); event.target.value = '' }} /></label>
          {artworks.length > 0 && <small>{artworks.length} artwork(s): {artworks.map(item => item.name).join(', ')}</small>}
          <div className="skycut-layer-panel">
            <strong>Hot Folder · automated artwork intake</strong>
            <small>{hotFolderPath || 'No folder selected'}</small>
            <div className="skycut-fields"><button onClick={selectAndStartHotFolder} disabled={hotFolderWatching}>Select &amp; Start</button><button onClick={stopHotFolder} disabled={!hotFolderWatching}>Stop</button></div>
            <small>{hotFolderWatching ? 'Watching for PNG, JPG, JPEG and WebP files.' : 'Folder watcher is stopped.'} · {hotFolderFiles.length} pending file(s)</small>
            {hotFolderFiles.map(item => <div className="skycut-hotfolder-file" key={item.filePath}><span>{item.fileName}</span><button onClick={() => void loadHotFolderArtwork(item.filePath)}>Load</button></div>)}
          </div>
          <div className="skycut-layer-panel skycut-sheet-panel">
            <strong>Sheet &amp; preview</strong>
            <label>Paper size<select value={paper} onChange={event => setPaper(event.target.value as PaperKey)}><option value="a4">A4 · 210 × 297 mm</option><option value="a3">A3 · 297 × 420 mm</option><option value="4x6">4 × 6 in · 101.6 × 152.4 mm</option><option value="12x18">12 × 18 in · 304.8 × 457.2 mm</option><option value="13x19">13 × 19 in · 330.2 × 482.6 mm</option></select></label>
            <label>Preview<select value={previewMode} onChange={event => setPreviewMode(event.target.value as 'print' | 'cut')}><option value="print">Print artwork</option><option value="cut">Cut paths</option></select></label>
            <small>Choose the physical sheet used for layout, registration marks and export.</small>
          </div>
          <div className="skycut-layer-panel skycut-size-panel">
            <strong>Artwork size &amp; spacing</strong>
            <div className="skycut-fields">
              <label>Width (mm)<input type="number" min="1" step="0.5" value={stickerWidth} onChange={event => setStickerWidth(event.target.value)} /></label>
              <label>Height (mm)<input type="number" min="1" step="0.5" value={stickerHeight} onChange={event => setStickerHeight(event.target.value)} /></label>
              <label>Gap between copies (mm)<input type="number" min="0" step="0.5" value={gap} onChange={event => setGap(event.target.value)} /></label>
            </div>
            <label className="skycut-margin-link"><input type="checkbox" checked={linkedMargins} onChange={event => { const enabled = event.target.checked; setLinkedMargins(enabled); if (enabled) { setMarginRight(marginTop); setMarginBottom(marginTop); setMarginLeft(marginTop) } }} /> Link all four margins</label>
            {linkedMargins ? (
              <label className="skycut-margin-master">
                All margins (mm)
                <input type="number" min="0" step="0.5" value={marginTop} onChange={event => {
                  setMarginTop(event.target.value)
                  setMarginRight(event.target.value)
                  setMarginBottom(event.target.value)
                  setMarginLeft(event.target.value)
                }} />
              </label>
            ) : (
              <div className="skycut-fields">
                <label>Top (mm)<input type="number" min="0" step="0.5" value={marginTop} onChange={event => setMarginTop(event.target.value)} /></label>
                <label>Right (mm)<input type="number" min="0" step="0.5" value={marginRight} onChange={event => setMarginRight(event.target.value)} /></label>
                <label>Bottom (mm)<input type="number" min="0" step="0.5" value={marginBottom} onChange={event => setMarginBottom(event.target.value)} /></label>
                <label>Left (mm)<input type="number" min="0" step="0.5" value={marginLeft} onChange={event => setMarginLeft(event.target.value)} /></label>
              </div>
            )}
            <small>Artwork dimensions control its physical print size. Margins define the safe layout area on the sheet.</small>
          </div>
          <div className="skycut-layer-panel">
            <strong>Bitmap tracing · experimental</strong>
            <label>Tracing engine<select value={tracingEngine} onChange={event => setTracingEngine(event.target.value as 'current' | 'advanced')}><option value="current">Current · fixed alpha threshold</option><option value="advanced">Advanced · adjustable bitmap threshold</option></select></label>
            {tracingEngine === 'advanced' && <>
              <label>Boundary source<select value={tracingMode} onChange={event => { const mode = event.target.value as 'alpha' | 'brightness'; setTracingMode(mode); setTracingThreshold(mode === 'alpha' ? 16 : 128) }}><option value="alpha">Transparency / alpha</option><option value="brightness">Brightness · dark artwork on light background</option></select></label>
              <label>Threshold · {tracingThreshold}<input type="range" min="1" max="255" step="1" value={tracingThreshold} onChange={event => setTracingThreshold(Number(event.target.value))} /></label>
              <small>Advanced mode traces the selected pixel boundary with sub-pixel interpolation, then uses the existing cubic Bézier fitting and PLT point conversion. Brightness mode is intended for dark artwork on a light background.</small>
            </>}
          </div>
          <div className="skycut-layer-panel">
            <strong>Skycut C24 registration marks</strong>
            <label><input type="checkbox" checked={registrationMarksEnabled} onChange={event => setRegistrationMarksEnabled(event.target.checked)} /> Enable registration marks on this page</label>
            <label>Mark reference<select value={registrationMarkReference} onChange={event => setRegistrationMarkReference(event.target.value as 'design' | 'page')}><option value="design">Offset around cut paths</option><option value="page">Inset from paper/page bounds</option></select></label>
            <label>Mark size (mm)<input type="number" min="5" max="30" step="0.5" value={registrationMarkSize} onChange={event => setRegistrationMarkSize(event.target.value)} /></label>
            <label>Mark thickness (mm)<input type="number" min="0.75" step="0.05" value={registrationMarkThickness} onChange={event => setRegistrationMarkThickness(event.target.value)} /></label>
            <label>Mark offset / inset (mm)<input type="number" min="0" step="0.5" value={registrationMarkOffset} onChange={event => setRegistrationMarkOffset(event.target.value)} /></label>
          </div>
          <div className="skycut-layer-panel">
            <strong>Colour separation</strong>
            <label><input type="checkbox" checked={colorSeparationEnabled} onChange={event => setColorSeparationEnabled(event.target.checked)} /> Separate cutting paths by dominant artwork colours</label>
            {colorSeparationEnabled && (colorRegions.length ? colorRegions.map(region => <label className="skycut-color-row" key={region.id}><span><i style={{ background: region.color }} />{region.color}{region.touchesEdge ? ' · touches image edge' : ''}</span><select value={colorOperations[region.id] || (region.touchesEdge ? 'none' : 'both')} onChange={event => setColorOperations(current => ({ ...current, [region.id]: event.target.value as ColorCutOperation }))}><option value="both">Kiss + Die</option><option value="kiss">Kiss Cut</option><option value="die">Die Cut</option><option value="none">No cut</option></select></label>) : <small>Analysing artwork colours…</small>)}
            <small>Up to six dominant colour regions are extracted. Edge-touching regions default to No cut to avoid cutting opaque image backgrounds.</small>
          </div>
          <div className="skycut-layer-panel">
            <strong>Cut operations</strong>
            <label><input type="checkbox" checked={kissCutEnabled} onChange={event => setKissCutEnabled(event.target.checked)} /> Enable Kiss Cut</label>
            <label><input type="checkbox" checked={dieCutEnabled} onChange={event => setDieCutEnabled(event.target.checked)} /> Enable Die Cut</label>
          </div>
          <div className="skycut-layer-panel">
            <strong>Production cutting sequence</strong>
            <label>Path order<select value={cutSortMode} onChange={event => setCutSortMode(event.target.value as CutSortMode)}><option value="manual">Manual / layer order</option><option value="nearest">Nearest object first</option><option value="left-right">Left to right</option><option value="right-left">Right to left</option><option value="top-bottom">Top to bottom</option><option value="bottom-top">Bottom to top</option><option value="zigzag">Zigzag rows</option><option value="inside-first">Smallest / inner contours first</option></select></label>
            <label>Cut passes<input type="number" min="1" max="10" value={cutPasses} onChange={event => setCutPasses(event.target.value)} /></label>
            <label><input type="checkbox" checked={perforationEnabled} onChange={event => setPerforationEnabled(event.target.checked)} /> Perforated cutting</label>
            {perforationEnabled && <div className="skycut-fields"><label>Cut length (mm)<input type="number" min="0.1" step="0.1" value={perforationCutLength} onChange={event => setPerforationCutLength(event.target.value)} /></label><label>Gap length (mm)<input type="number" min="0.1" step="0.1" value={perforationGapLength} onChange={event => setPerforationGapLength(event.target.value)} /></label></div>}
            <label><input type="checkbox" checked={weedingEnabled} onChange={event => setWeedingEnabled(event.target.checked)} /> Add weeding lines</label>
            {weedingEnabled && <>
              <div className="skycut-fields"><label>Horizontal spacing (mm)<input type="number" min="0" step="1" value={weedingHorizontal} onChange={event => setWeedingHorizontal(event.target.value)} /></label><label>Vertical spacing (mm)<input type="number" min="0" step="1" value={weedingVertical} onChange={event => setWeedingVertical(event.target.value)} /></label></div>
              <div className="skycut-fields"><label>Custom horizontal Y (mm)<input type="number" step="0.5" value={customWeedingY} onChange={event => setCustomWeedingY(event.target.value)} /></label><button onClick={() => { const value = Number(customWeedingY); if (customWeedingY.trim() && Number.isFinite(value)) setCustomWeedingLinesY(current => [...current, value]); setCustomWeedingY('') }}>Add Y line</button><label>Custom vertical X (mm)<input type="number" step="0.5" value={customWeedingX} onChange={event => setCustomWeedingX(event.target.value)} /></label><button onClick={() => { const value = Number(customWeedingX); if (customWeedingX.trim() && Number.isFinite(value)) setCustomWeedingLinesX(current => [...current, value]); setCustomWeedingX('') }}>Add X line</button></div>
              {[...customWeedingLinesY.map((value, index) => ({ axis: 'Y', value, index })), ...customWeedingLinesX.map((value, index) => ({ axis: 'X', value, index }))].map(item => <div className="skycut-hotfolder-file" key={item.axis + item.index}><span>Custom {item.axis}: {item.value} mm</span><button onClick={() => item.axis === 'Y' ? setCustomWeedingLinesY(current => current.filter((_, index) => index !== item.index)) : setCustomWeedingLinesX(current => current.filter((_, index) => index !== item.index))}>Remove</button></div>)}
            </>}
          </div>
          <div className="skycut-layer-panel">
            <strong>PLT Job Spooler · local queue</strong>
            <button onClick={addPltJobToQueue} disabled={!file || busy || !activeCutPaths.length || !placementsFit}>Add current cut job to queue</button>
            <button onClick={exportAllQueuedJobs} disabled={!jobQueue.length || busy}>Export all queued jobs to folder</button>
            <small>{jobQueue.length} queued job(s). Jobs are staged locally; this does not send commands directly to the C24.</small>
            {jobQueue.map(job => <div className="skycut-hotfolder-file" key={job.id}><span title={job.name}>{job.name} · {job.pathCount} paths</span><button onClick={() => void exportQueuedJob(job)}>Save PLT</button><button onClick={() => setJobQueue(current => current.filter(item => item.id !== job.id))}>×</button></div>)}
          </div>
          <div className="skycut-layer-panel">
            <strong>Tile planning</strong>
            <label><input type="checkbox" checked={tilingEnabled} onChange={event => setTilingEnabled(event.target.checked)} /> Enable tile planning</label>
            {tilingEnabled && <div className="skycut-fields"><label>Tile width (mm)<input type="number" min="1" step="1" value={tileWidth} onChange={event => setTileWidth(event.target.value)} /></label><label>Tile height (mm)<input type="number" min="1" step="1" value={tileHeight} onChange={event => setTileHeight(event.target.value)} /></label><label>Overlap (mm)<input type="number" min="0" step="0.5" value={tileOverlap} onChange={event => setTileOverlap(event.target.value)} /></label></div>}
            {tilingEnabled && <label>Export tile<select value={activeTile?.index || ''} onChange={event => setSelectedTile(event.target.value)}>{tiles.map(tile => <option key={tile.index} value={tile.index}>Tile {tile.index} · row {tile.row}, column {tile.column} · {tile.width.toFixed(1)} × {tile.height.toFixed(1)} mm</option>)}</select></label>}
            <small>{tilingEnabled ? tiles.length + ' planned tile(s). PLT export clips paths to the selected tile and uses its local origin.' : 'Tile planning is off.'}</small>
            {tilingEnabled && <button onClick={exportAllTilePlts} disabled={!file || busy || !tiles.length || !activeCutPaths.length || !placementsFit}>Export all tile PLT files</button>}
          </div>
          <div className="skycut-layer-panel">
            <strong>Imposition</strong>
            <label>Layout mode<select value={layoutMode} onChange={event => { const mode = event.target.value as 'single' | 'array' | 'custom'; if (mode === 'custom' && !customPlacements.length) setCustomPlacements(placements.map((item, index) => ({ ...item, id: getPlacementId(item, index) }))); setLayoutMode(mode) }}><option value="single">Single artwork</option><option value="array">Array</option><option value="custom">Custom layout</option></select></label>
            {layoutMode === 'array' && <div className="skycut-fields"><label>Rows<input type="number" min="1" max="100" value={arrayRows} onChange={event => setArrayRows(event.target.value)} /></label><label>Columns<input type="number" min="1" max="100" value={arrayColumns} onChange={event => setArrayColumns(event.target.value)} /></label></div>}
            {layoutMode === 'custom' && <><button onClick={duplicateSelected} disabled={!placements.length || selectedPlacementId === null}>Duplicate selected</button><button onClick={() => { if (selectedPlacementId === null || lockedLayers.includes('artwork') || lockedObjects.includes(selectedPlacementId)) return; setCustomPlacements(items => items.filter((item, index) => getPlacementId(item, index) !== selectedPlacementId)); setSelectedPlacementId(null) }} disabled={customPlacements.length <= 1 || selectedPlacementId === null || lockedLayers.includes('artwork') || lockedObjects.includes(selectedPlacementId)}>Delete selected</button></>}
          </div>
          <div className="skycut-layer-panel skycut-cut-alignment-panel">
            <strong>Cut alignment &amp; offset</strong>
            <div className="skycut-fields">
              <label>Contour offset (mm)<input type="number" step="0.1" value={contourOffset} onChange={event => setContourOffset(event.target.value)} /></label>
              <div className={`skycut-offset-indicator ${Number(contourOffset) > 0 ? 'outward' : Number(contourOffset) < 0 ? 'inward' : 'neutral'}`} aria-live="polite">
                <span className="skycut-offset-indicator-mark">{Number(contourOffset) > 0 ? '↗' : Number(contourOffset) < 0 ? '↙' : '•'}</span>
                <span>{Number(contourOffset) > 0 ? 'Outward' : Number(contourOffset) < 0 ? 'Inward' : 'On traced edge'}</span>
              </div>
              <label>Horizontal cut shift (mm)<input type="number" step="0.1" value={offsetX} onChange={event => setOffsetX(event.target.value)} /></label>
              <label>Vertical cut shift (mm)<input type="number" step="0.1" value={offsetY} onChange={event => setOffsetY(event.target.value)} /></label>
            </div>
            <div className="skycut-fields">
              <label>Cut width scale (%)<input type="number" min="1" step="0.1" value={scaleX} onChange={event => setScaleX(event.target.value)} /></label>
              <label>Cut height scale (%)<input type="number" min="1" step="0.1" value={scaleY} onChange={event => setScaleY(event.target.value)} /></label>
            </div>
            <small>Contour offset changes the traced boundary size. Positive values move outer contours outward; negative values move them inward. Horizontal/vertical shift moves the whole cut path. Width/height scale changes its size around each artwork centre. 100% = original size.</small>
          </div>
          <p className="skycut-count">Placed objects: <b>{placements.length}</b></p>
          {!placementsFit && <p className="skycut-status skycut-fit-warning">One or more objects cross the sheet margin guides. Move or resize them before exporting.</p>}
          <button disabled={!file || busy || !valid || !placements.length || !placementsFit || !!contourError || !contours.length} onClick={exportPdf}>Export print PDF</button>
          <button disabled={!file || busy || !valid || !placements.length || !placementsFit || !!contourError || !contours.length || (!kissCutEnabled && !dieCutEnabled)} onClick={exportPlt}>Export cut PLT</button>
          <p className="skycut-status">{contourError || status}</p>
          <p className="skycut-warning">Alpha-transparent artwork is cut around its visible pixels, including enclosed transparent areas. Opaque JPGs produce a rectangular outline. Positive contour offset expands the path; negative offset insets it. X/Y scale is applied around each sticker centre, and X/Y offsets shift the cut only. Print PDF contains artwork and four inward-facing L registration marks. The C24 manual specifies four corner marks, 15 mm default size, 1 mm thickness and a 0.75 mm minimum; the default 40 mm A4 layout uses 15 mm marks, 1 mm thickness, a 5 mm offset and 20 mm sheet margins; this preserves 24 stickers and places the marks 15 mm from the paper edge. Mark size and offset remain adjustable. Design-reference marks follow the actual enabled cut-path bounds; mark size and offset are independent settings. Page-bound marks use the paper dimensions; the app does not yet read a printer driver's printable-area bounds. Cut Preview displays independent Kiss Cut and Die Cut paths. PLT uses the SCAL command structure (TB25, CT1, PA, P0, U/D, @) and 1041 units/inch, matching the newer A4 reference header (8607 × 12172) and the SCUT6 mat_f value; the older v2 PLT reference uses 600 units/inch. PLT coordinates use the SCAL top-left origin, matching the print PDF and preview. Both enabled cut layers are combined into one single-tool PLT; enable only one layer to export it separately, and the filename identifies Kiss or Die. Separate blade-force/depth commands are not encoded. Camera recognition and physical cutting still require a controlled C24 test.</p>
        </aside>
        <section className="skycut-preview-area">
          <div className="skycut-zoom-controls">
            <button type="button" aria-label="Zoom out" disabled={sheetZoom <= 25} onClick={() => setSheetZoom(current => Math.max(25, current - 25))}>−</button>
            <input aria-label="Sheet zoom" type="range" min="25" max="400" step="25" value={sheetZoom} onChange={event => setSheetZoom(Number(event.target.value))} />
            <button type="button" aria-label="Zoom in" disabled={sheetZoom >= 400} onClick={() => setSheetZoom(current => Math.min(400, current + 25))}>+</button>
            <span>{sheetZoom}%</span>
            <button type="button" onClick={() => setSheetZoom(100)}>Fit</button>
          </div>
          <div className="skycut-sheet" style={sheetStyle} onPointerMove={handlePlacementPointerMove} onPointerUp={handlePlacementPointerUp} onPointerCancel={handlePlacementPointerUp}>
            <div className="skycut-margin-guide" style={{ left: `${mLeft / dimensions.width * 100}%`, top: `${mTop / dimensions.height * 100}%`, width: `${(dimensions.width - mLeft - mRight) / dimensions.width * 100}%`, height: `${(dimensions.height - mTop - mBottom) / dimensions.height * 100}%` }} />
            {tilingEnabled && activeTile && <div className="skycut-tile-guide" style={{ left: `${activeTile.left / dimensions.width * 100}%`, top: `${activeTile.top / dimensions.height * 100}%`, width: `${activeTile.width / dimensions.width * 100}%`, height: `${activeTile.height / dimensions.height * 100}%` }}><span>Tile {activeTile.index}</span></div>}
            {imageUrl && showArtwork && (multiArtworkMode ? orderedPlacements.map((p, index) => { const id = getPlacementId(p, index); const artwork = artworks.find(item => item.id === p.artworkId); const stats = objectCutStats.get(id) || { points: 0, bezierSegments: 0 }; const name = artwork?.name || 'Artwork'; return <div key={id} title={`${name}\n${stats.bezierSegments.toLocaleString()} cubic Bézier segments\n${stats.points.toLocaleString()} cut points`} onPointerDown={event => handlePlacementPointerDown(event, id)} className={`skycut-sticker draggable ${selectedPlacementId === id ? 'selected' : ''}`} style={{ left: p.x / dimensions.width * sheetStyle.width, top: p.y / dimensions.height * sheetStyle.height, width: p.width / dimensions.width * sheetStyle.width, height: p.height / dimensions.height * sheetStyle.height, backgroundImage: artwork ? 'url("' + artwork.dataUrl + '")' : 'none', backgroundSize: 'contain', backgroundPosition: 'center', backgroundColor: 'transparent', transform: `rotate(${p.rotationDeg || 0}deg)` }} /> }) : printCutPairs.map((pair, index) => { const p = pair.print; const id = getPlacementId(p, index); const stats = objectCutStats.get(id) || { points: 0, bezierSegments: 0 }; const name = file?.name || 'Artwork'; return <div key={id} title={`${name}\n${stats.bezierSegments.toLocaleString()} cubic Bézier segments\n${stats.points.toLocaleString()} cut points`} onPointerDown={event => handlePlacementPointerDown(event, id)} className={`skycut-sticker ${layoutMode === 'custom' ? 'draggable' : ''} ${selectedPlacementId === id ? 'selected' : ''}`} style={{ left: p.x / dimensions.width * sheetStyle.width, top: p.y / dimensions.height * sheetStyle.height, width: p.width / dimensions.width * sheetStyle.width, height: p.height / dimensions.height * sheetStyle.height, backgroundImage: 'url("' + imageUrl + '")', backgroundSize: 'contain', backgroundPosition: 'center', backgroundColor: 'transparent', transform: `rotate(${p.rotationDeg || 0}deg)` }} /> }))}
            {imageUrl && previewMode === 'cut' && <svg className="skycut-cut-overlay" viewBox={'0 0 ' + dimensions.width + ' ' + dimensions.height} preserveAspectRatio="none">
              {showOutline && outlinePaths.map((path, index) => <polygon key={'outline-' + index} data-placement-id={path.placementId} points={path.points.map(point => point.x + ',' + point.y).join(' ')} fill="none" stroke="#64748b" strokeWidth="0.16" strokeDasharray="0.7 0.5" vectorEffect="non-scaling-stroke" />)}
              {showKissCut && kissCutPaths.map((path, index) => <polygon key={'kiss-' + index} data-placement-id={path.placementId} points={path.points.map(point => point.x + ',' + point.y).join(' ')} fill="none" stroke={colorSeparationEnabled && path.colorId ? colorRegions.find(region => region.id === path.colorId)?.color || '#ff0000' : '#ff0000'} strokeWidth="0.6" vectorEffect="non-scaling-stroke" />)}
              {showDieCut && dieCutPaths.map((path, index) => <polygon key={'die-' + index} data-placement-id={path.placementId} points={path.points.map(point => point.x + ',' + point.y).join(' ')} fill="none" stroke={colorSeparationEnabled && path.colorId ? colorRegions.find(region => region.id === path.colorId)?.color || '#2563eb' : '#2563eb'} strokeWidth="0.2" vectorEffect="non-scaling-stroke" />)}
              {activeCutPaths.filter(path => path.operation === 'weeding').map((path, index) => <polyline key={'weed-' + index} points={path.points.map(point => point.x + ',' + point.y).join(' ')} fill="none" stroke="#16a34a" strokeWidth="0.35" strokeDasharray="1 0.5" vectorEffect="non-scaling-stroke" />)}
            </svg>}
            {imageUrl && registrationMarksEnabled && showRegistrationMarks && <svg className="skycut-registration-overlay" viewBox={'0 0 ' + dimensions.width + ' ' + dimensions.height} preserveAspectRatio="none">{registrationLines.map((line, index) => <line key={'reg-' + index} x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} stroke="#000000" strokeWidth={markThickness} strokeLinecap="square" />)}</svg>}
            {previewStarted && <div key={previewRun} className={`skycut-playback-overlay ${previewPlaying ? 'is-playing' : 'is-paused'}`}>
              <svg ref={playbackSvgRef} className="skycut-playback-paths" viewBox={`0 0 ${dimensions.width} ${dimensions.height}`} preserveAspectRatio="none">
                {playbackSegments.map((segment, index) => <path key={`play-cut-${index}`} d={segment.d} fill="none" stroke={segment.color} strokeWidth="0.55" pathLength="1" strokeDasharray="1" strokeDashoffset="1" className="skycut-playback-cut-line" style={{ animationDelay: `${segment.delay}s`, animationDuration: `${segment.duration}s` }} />)}
                <circle cx="0" cy="0" r="2.2" fill="#facc15" stroke="#111827" strokeWidth="0.8">
                  {playbackSegments.map((segment, index) => <animateMotion key={`pen-up-${index}`} path={segment.travelD} dur={`${segment.travelDuration}s`} begin={`${segment.travelDelay}s`} fill="freeze" calcMode="linear" />)}
                  {playbackSegments.map((segment, index) => <animateMotion key={`pen-down-${index}`} path={segment.d} dur={`${segment.duration}s`} begin={`${segment.delay}s`} fill="freeze" calcMode="linear" />)}
                </circle>
              </svg>
            </div>}
          </div>
          <div className="skycut-playback-controls">
            <button disabled={!file || !valid || !placements.length || !placementsFit || !activeCutPaths.length} onClick={togglePlaybackPreview}>{previewPlaying ? 'Pause preview' : previewStarted ? 'Resume preview' : 'Play cut preview'}</button>
            <button disabled={!file || !valid || !placements.length || !placementsFit || !activeCutPaths.length} onClick={restartPlaybackPreview}>Restart</button>
            <small>Preview follows the generated PLT cutting-path order, showing pen-up travel between contours and pen-down cutting movements. Registration scanning is not shown.</small>
          </div>
          <small>{dimensions.label} · {placements.length} placed object(s) · {contours.length} artwork contours · {kissCutPaths.length} kiss paths · {dieCutPaths.length} die paths · {cutPointCount.toLocaleString()} cut points · {bezierSegmentCount.toLocaleString()} cubic Bézier segments (flattened for PLT) · {registrationLines.length / 2} registration marks · 300 DPI</small>
        </section>
        <aside className="skycut-layers-dock">
          <div className="skycut-layers-title"><strong>Layers</strong><small>{placements.length} object(s) · {layerOrder.length} layers</small></div>
          <div className="skycut-layer-tree">
            {layerOrder.map(layer => {
              const visible = layer === 'artwork' ? showArtwork : layer === 'outline' ? showOutline : layer === 'registration' ? showRegistrationMarks : layer === 'kiss' ? showKissCut : showDieCut
              const setVisible = layer === 'artwork' ? setShowArtwork : layer === 'outline' ? setShowOutline : layer === 'registration' ? setShowRegistrationMarks : layer === 'kiss' ? setShowKissCut : setShowDieCut
              const count = layer === 'artwork' ? placements.length : layer === 'outline' ? outlinePaths.length : layer === 'registration' ? registrationLines.length / 2 : layer === 'kiss' ? kissCutPaths.length : dieCutPaths.length
              const isCollapsed = collapsedLayers.includes(layer)
              return <div className="skycut-layer-group" key={layer}
                draggable={!lockedLayers.includes(layer)}
                onDragStart={() => setDraggedLayer(layer)}
                onDragOver={event => event.preventDefault()}
                onDrop={event => { event.preventDefault(); reorderLayer(layer) }}
                onDragEnd={() => setDraggedLayer(null)}>
                <div className="skycut-layer-row">
                  <button className="skycut-layer-disclosure" title={isCollapsed ? 'Expand layer' : 'Collapse layer'} onClick={() => toggleLayerCollapsed(layer)}>{isCollapsed ? '▸' : '▾'}</button>
                  <button className="skycut-layer-eye" title={visible ? 'Hide layer' : 'Show layer'} onClick={() => setVisible(!visible)}>{visible ? '◉' : '○'}</button>
                  <input className="skycut-layer-name" aria-label="Layer name" value={layerNames[layer] || layer} onChange={event => setLayerNames(current => ({ ...current, [layer]: event.target.value }))} />
                  <small>{count}</small>
                  <button className={lockedLayers.includes(layer) ? 'is-locked' : 'skycut-layer-lock'} title={lockedLayers.includes(layer) ? 'Unlock layer' : 'Lock layer'} onClick={() => toggleLayerLock(layer)}>{lockedLayers.includes(layer) ? '🔒' : '🔓'}</button>
                </div>
                {!isCollapsed && layer === 'artwork' && orderedPlacements.map((item, index) => {
                  const id = getPlacementId(item, index)
                  return <div key={id} className={`skycut-object-row ${selectedPlacementId === id ? 'selected' : ''}`}
                    draggable={!lockedLayers.includes('artwork') && !lockedObjects.includes(id)}
                    onDragStart={event => { event.stopPropagation(); setDraggedObject(id) }}
                    onDragOver={event => { event.preventDefault(); event.stopPropagation() }}
                    onDrop={event => { event.preventDefault(); event.stopPropagation(); reorderObject(id) }}
                    onDragEnd={() => setDraggedObject(null)}>
                    <button onClick={() => setSelectedPlacementId(id)} title="Select object">▧</button>
                    <span onClick={() => setSelectedPlacementId(id)}>{artworks.find(artwork => artwork.id === item.artworkId)?.name || file?.name || 'Artwork'}</span>
                    <button title="Duplicate object" disabled={lockedLayers.includes('artwork') || lockedObjects.includes(id)} onClick={() => duplicateLayerObject(id)}>＋</button>
                    <button title="Delete object" disabled={orderedPlacements.length <= 1 || lockedLayers.includes('artwork') || lockedObjects.includes(id)} onClick={() => deleteLayerObject(id)}>×</button>
                    <button title={lockedObjects.includes(id) ? 'Unlock object' : 'Lock object'} onClick={() => toggleObjectLock(id)}>{lockedObjects.includes(id) ? '🔒' : '🔓'}</button>
                  </div>
                })}
                {!isCollapsed && layer === 'artwork' && selectedPlacementId !== null && (() => {
                  const settings = objectCutSettings[selectedPlacementId] || { operation: 'both' as const, passes: '1', speed: '300', pressure: '100', bladeOffset: '0' }
                  const updateSettings = (patch: Partial<ObjectCutSettings>) => setObjectCutSettings(current => ({ ...current, [selectedPlacementId]: { ...settings, ...patch } }))
                  const selected = orderedPlacements.find((item, index) => getPlacementId(item, index) === selectedPlacementId)
                  return <div className="skycut-object-settings">
                    <strong>Selected artwork</strong>
                    {selected && <div className="skycut-fields">
                      <label>X (mm)<input type="number" step="0.5" value={selected.x} onChange={event => updatePlacement(selectedPlacementId, { x: Number(event.target.value) })} /></label>
                      <label>Y (mm)<input type="number" step="0.5" value={selected.y} onChange={event => updatePlacement(selectedPlacementId, { y: Number(event.target.value) })} /></label>
                      <label>Width (mm)<input type="number" min="1" step="0.5" value={selected.width} onChange={event => updatePlacement(selectedPlacementId, { width: Number(event.target.value) })} /></label>
                      <label>Height (mm)<input type="number" min="1" step="0.5" value={selected.height} onChange={event => updatePlacement(selectedPlacementId, { height: Number(event.target.value) })} /></label>
                      <label>Rotation (°)<input type="number" step="1" value={selected.rotationDeg || 0} onChange={event => updatePlacement(selectedPlacementId, { rotationDeg: Number(event.target.value) })} /></label>
                    </div>}
                    <label>Cut operation<select value={settings.operation} onChange={event => updateSettings({ operation: event.target.value as ObjectCutSettings['operation'] })}><option value="both">Kiss + Die</option><option value="kiss">Kiss Cut only</option><option value="die">Die Cut only</option><option value="none">No cutting</option></select></label>
                    <div className="skycut-fields"><label>Passes<input type="number" min="1" max="10" value={settings.passes} onChange={event => updateSettings({ passes: event.target.value })} /></label><label>Speed note<input type="number" min="1" value={settings.speed} onChange={event => updateSettings({ speed: event.target.value })} /></label><label>Pressure note<input type="number" min="1" value={settings.pressure} onChange={event => updateSettings({ pressure: event.target.value })} /></label><label>Blade offset (mm)<input type="number" min="0" step="0.01" value={settings.bladeOffset} onChange={event => updateSettings({ bladeOffset: event.target.value })} /></label></div>
                    <small>Pass count affects generated paths. Speed, pressure and blade offset are saved as object settings only; no verified C24 command mapping is available yet.</small>
                  </div>
                })()}
                {!isCollapsed && layer !== 'artwork' && <div className="skycut-layer-detail">{layer === 'outline' ? 'Detected artwork contours' : layer === 'registration' ? 'Four camera registration marks' : layer === 'kiss' ? 'Kiss-cut tool paths · red' : 'Die-cut tool paths · blue'}</div>}
              </div>
            })}
          </div>
          <small className="skycut-layer-help">Drag layers to change operation order. Drag artwork objects to change their cutting sequence. Locked items cannot be moved.</small>
        </aside>
      </div>
    </div>
  )
}
