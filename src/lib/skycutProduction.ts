export type SkycutPoint = { x: number; y: number }
export type SkycutPath = { points: SkycutPoint[]; placementId?: number; closed?: boolean; operation?: 'kiss' | 'die' | 'weeding'; colorId?: number }

export type CutSortMode = 'manual' | 'left-right' | 'right-left' | 'top-bottom' | 'bottom-top' | 'nearest' | 'zigzag' | 'inside-first'

const centre = (path: SkycutPath) => {
  const points = path.points
  return points.reduce((sum, point) => ({ x: sum.x + point.x / points.length, y: sum.y + point.y / points.length }), { x: 0, y: 0 })
}
const area = (path: SkycutPath) => Math.abs(path.points.reduce((sum, point, index) => {
  const next = path.points[(index + 1) % path.points.length]
  return sum + point.x * next.y - next.x * point.y
}, 0) / 2)

export function sortSkycutPaths(paths: SkycutPath[], mode: CutSortMode): SkycutPath[] {
  if (mode === 'manual' || paths.length < 2) return [...paths]
  if (mode === 'inside-first') return [...paths].sort((a, b) => area(a) - area(b))
  if (mode === 'left-right') return [...paths].sort((a, b) => centre(a).x - centre(b).x)
  if (mode === 'right-left') return [...paths].sort((a, b) => centre(b).x - centre(a).x)
  if (mode === 'top-bottom') return [...paths].sort((a, b) => centre(a).y - centre(b).y)
  if (mode === 'bottom-top') return [...paths].sort((a, b) => centre(b).y - centre(a).y)
  if (mode === 'zigzag') {
    const rows = new Map<number, SkycutPath[]>()
    for (const path of paths) {
      const row = Math.round(centre(path).y * 2) / 2
      rows.set(row, [...(rows.get(row) || []), path])
    }
    return [...rows.entries()].sort((a, b) => a[0] - b[0]).flatMap(([row, items], index) =>
      items.sort((a, b) => centre(a).x - centre(b).x).map((item, itemIndex) => ({ item, row, itemIndex, reverse: index % 2 === 1 }))
    ).sort((a, b) => a.row - b.row || (a.reverse ? b.itemIndex - a.itemIndex : a.itemIndex - b.itemIndex)).map(entry => entry.item)
  }
  const remaining = [...paths]
  const ordered: SkycutPath[] = []
  let cursor = { x: 0, y: 0 }
  while (remaining.length) {
    let best = 0
    let bestDistance = Infinity
    remaining.forEach((path, index) => {
      const point = centre(path)
      const distance = Math.hypot(point.x - cursor.x, point.y - cursor.y)
      if (distance < bestDistance) { bestDistance = distance; best = index }
    })
    const [next] = remaining.splice(best, 1)
    ordered.push(next)
    cursor = next.points[0] || centre(next)
  }
  return ordered
}

export function repeatSkycutPaths(paths: SkycutPath[], passes: number): SkycutPath[] {
  const count = Math.max(1, Math.min(10, Math.floor(passes) || 1))
  return Array.from({ length: count }, () => paths).flat()
}

export function perforateSkycutPaths(paths: SkycutPath[], cutLength: number, gapLength: number): SkycutPath[] {
  if (!(cutLength > 0) || !(gapLength > 0)) return paths
  const output: SkycutPath[] = []
  const period = cutLength + gapLength
  for (const path of paths) {
    const points = path.closed === false ? path.points : [...path.points, path.points[0]]
    let distanceOn = 0
    let drawing = false
    let current: SkycutPoint[] = []
    for (let index = 1; index < points.length; index += 1) {
      const start = points[index - 1]
      const end = points[index]
      const length = Math.hypot(end.x - start.x, end.y - start.y)
      if (!length) continue
      let travelled = 0
      while (travelled < length - 1e-8) {
        const phase = distanceOn % period
        const isCut = phase < cutLength
        const segmentRemaining = isCut ? cutLength - phase : period - phase
        const step = Math.min(length - travelled, segmentRemaining)
        const from = { x: start.x + (end.x - start.x) * travelled / length, y: start.y + (end.y - start.y) * travelled / length }
        const to = { x: start.x + (end.x - start.x) * (travelled + step) / length, y: start.y + (end.y - start.y) * (travelled + step) / length }
        if (isCut) {
          if (!drawing) current = [from]
          current.push(to)
          drawing = true
        } else if (drawing) {
          if (current.length > 1) output.push({ points: current, placementId: path.placementId, closed: false, operation: path.operation, colorId: path.colorId })
          current = []
          drawing = false
        }
        travelled += step
        distanceOn += step
      }
    }
    if (drawing && current.length > 1) output.push({ points: current, placementId: path.placementId, closed: false, operation: path.operation, colorId: path.colorId })
  }
  return output
}

export function buildSkycutWeedingPaths(bounds: { left: number; top: number; right: number; bottom: number }, horizontal: number, vertical: number, customHorizontal: number[] = [], customVertical: number[] = []): SkycutPath[] {
  const paths: SkycutPath[] = []
  if (horizontal > 0) for (let y = bounds.top + horizontal; y < bounds.bottom - 0.01; y += horizontal) {
    paths.push({ points: [{ x: bounds.left, y }, { x: bounds.right, y }], closed: false, operation: 'weeding' })
  }
  if (vertical > 0) for (let x = bounds.left + vertical; x < bounds.right - 0.01; x += vertical) {
    paths.push({ points: [{ x, y: bounds.top }, { x, y: bounds.bottom }], closed: false, operation: 'weeding' })
  }
  for (const y of customHorizontal) if (Number.isFinite(y) && y > bounds.top && y < bounds.bottom) {
    paths.push({ points: [{ x: bounds.left, y }, { x: bounds.right, y }], closed: false, operation: 'weeding' })
  }
  for (const x of customVertical) if (Number.isFinite(x) && x > bounds.left && x < bounds.right) {
    paths.push({ points: [{ x, y: bounds.top }, { x, y: bounds.bottom }], closed: false, operation: 'weeding' })
  }
  return paths
}

export type SkycutTile = { index: number; row: number; column: number; left: number; top: number; width: number; height: number }
export function createSkycutTiles(width: number, height: number, tileWidth: number, tileHeight: number, overlap: number): SkycutTile[] {
  if (!(width > 0 && height > 0 && tileWidth > 0 && tileHeight > 0) || overlap < 0 || overlap >= Math.min(tileWidth, tileHeight)) return []
  const stepX = tileWidth - overlap
  const stepY = tileHeight - overlap
  const columns = Math.max(1, Math.ceil((width - overlap) / stepX))
  const rows = Math.max(1, Math.ceil((height - overlap) / stepY))
  const tiles: SkycutTile[] = []
  for (let row = 0; row < rows; row += 1) for (let column = 0; column < columns; column += 1) {
    const left = column * stepX
    const top = row * stepY
    tiles.push({ index: tiles.length + 1, row: row + 1, column: column + 1, left, top, width: Math.min(tileWidth, width - left), height: Math.min(tileHeight, height - top) })
  }
  return tiles
}

export function clipSkycutPathsToTile(paths: SkycutPath[], tile: SkycutTile): SkycutPath[] {
  const left = tile.left
  const top = tile.top
  const right = tile.left + tile.width
  const bottom = tile.top + tile.height
  const translate = (points: SkycutPoint[]) => points.map(point => ({ x: point.x - left, y: point.y - top }))
  const inside = (point: SkycutPoint, edge: 'left' | 'right' | 'top' | 'bottom') =>
    edge === 'left' ? point.x >= left : edge === 'right' ? point.x <= right : edge === 'top' ? point.y >= top : point.y <= bottom
  const intersect = (a: SkycutPoint, b: SkycutPoint, edge: 'left' | 'right' | 'top' | 'bottom'): SkycutPoint => {
    if (edge === 'left' || edge === 'right') {
      const x = edge === 'left' ? left : right
      const amount = (x - a.x) / (b.x - a.x)
      return { x, y: a.y + (b.y - a.y) * amount }
    }
    const y = edge === 'top' ? top : bottom
    const amount = (y - a.y) / (b.y - a.y)
    return { x: a.x + (b.x - a.x) * amount, y }
  }
  const output: SkycutPath[] = []
  for (const path of paths) {
    if (path.closed === false) {
      for (let index = 1; index < path.points.length; index += 1) {
        let a = path.points[index - 1]
        let b = path.points[index]
        let accepted = true
        for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
          const aInside = inside(a, edge)
          const bInside = inside(b, edge)
          if (!aInside && !bInside) { accepted = false; break }
          if (aInside !== bInside) {
            const point = intersect(a, b, edge)
            if (!aInside) a = point
            else b = point
          }
        }
        if (accepted && Math.hypot(b.x - a.x, b.y - a.y) > 1e-6) output.push({ points: translate([a, b]), placementId: path.placementId, closed: false, operation: path.operation, colorId: path.colorId })
      }
      continue
    }
    let polygon = path.points
    for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
      const input = polygon
      polygon = []
      if (!input.length) break
      let previous = input[input.length - 1]
      for (const current of input) {
        const previousInside = inside(previous, edge)
        const currentInside = inside(current, edge)
        if (currentInside) {
          if (!previousInside) polygon.push(intersect(previous, current, edge))
          polygon.push(current)
        } else if (previousInside) polygon.push(intersect(previous, current, edge))
        previous = current
      }
    }
    if (polygon.length >= 3) output.push({ points: translate(polygon), placementId: path.placementId, closed: true, operation: path.operation, colorId: path.colorId })
  }
  return output
}
