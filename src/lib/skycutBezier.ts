type Point = { x: number; y: number }

type CubicBezier = { p0: Point; p1: Point; p2: Point; p3: Point }

const add = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y })
const subtract = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y })
const multiply = (point: Point, amount: number): Point => ({ x: point.x * amount, y: point.y * amount })
const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y
const length = (point: Point) => Math.hypot(point.x, point.y)
const normalize = (point: Point): Point => {
  const size = length(point)
  return size > 1e-9 ? multiply(point, 1 / size) : { x: 0, y: 0 }
}

function pointLineDistance(point: Point, start: Point, end: Point): number {
  const line = subtract(end, start)
  const lineLength = length(line)
  if (lineLength < 1e-9) return length(subtract(point, start))
  return Math.abs(line.x * (start.y - point.y) - (start.x - point.x) * line.y) / lineLength
}


function simplifyOpenContour(points: Point[], tolerance: number): Point[] {
  if (points.length <= 2) return points
  let maximumDistance = 0
  let splitIndex = 0
  for (let index = 1; index < points.length - 1; index += 1) {
    const distance = pointLineDistance(points[index], points[0], points[points.length - 1])
    if (distance > maximumDistance) {
      maximumDistance = distance
      splitIndex = index
    }
  }
  if (maximumDistance <= tolerance || splitIndex === 0) return [points[0], points[points.length - 1]]
  return [
    ...simplifyOpenContour(points.slice(0, splitIndex + 1), tolerance).slice(0, -1),
    ...simplifyOpenContour(points.slice(splitIndex), tolerance),
  ]
}

/** Removes sub-pixel contour chatter before offsetting while retaining silhouette corners. */
export function simplifyClosedCutContour(points: Point[], tolerance = 0.12): Point[] {
  if (points.length < 5) return points
  let farthestIndex = 1
  let farthestDistance = 0
  for (let index = 1; index < points.length; index += 1) {
    const distance = length(subtract(points[index], points[0]))
    if (distance > farthestDistance) {
      farthestDistance = distance
      farthestIndex = index
    }
  }
  const firstArc = points.slice(0, farthestIndex + 1)
  const secondArc = [...points.slice(farthestIndex), points[0]]
  const first = simplifyOpenContour(firstArc, tolerance)
  const second = simplifyOpenContour(secondArc, tolerance)
  const result = [...first.slice(0, -1), ...second.slice(0, -1)]
  return result.length >= 3 ? result : points
}

function polygonCentroid(points: Point[]): Point {
  let twiceArea = 0
  let x = 0
  let y = 0
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index]
    const next = points[(index + 1) % points.length]
    const cross = current.x * next.y - next.x * current.y
    twiceArea += cross
    x += (current.x + next.x) * cross
    y += (current.y + next.y) * cross
  }
  if (Math.abs(twiceArea) < 1e-9) {
    return points.reduce((centre, point) => ({ x: centre.x + point.x / points.length, y: centre.y + point.y / points.length }), { x: 0, y: 0 })
  }
  return { x: x / (3 * twiceArea), y: y / (3 * twiceArea) }
}

function chordParameters(points: Point[]): number[] {
  const parameters = [0]
  let total = 0
  for (let index = 1; index < points.length; index += 1) {
    total += length(subtract(points[index], points[index - 1]))
    parameters.push(total)
  }
  if (total < 1e-9) return points.map((_, index) => index / Math.max(1, points.length - 1))
  return parameters.map(value => value / total)
}

function evaluateBezier(curve: CubicBezier, t: number): Point {
  const inverse = 1 - t
  const a = inverse * inverse * inverse
  const b = 3 * inverse * inverse * t
  const c = 3 * inverse * t * t
  const d = t * t * t
  return {
    x: curve.p0.x * a + curve.p1.x * b + curve.p2.x * c + curve.p3.x * d,
    y: curve.p0.y * a + curve.p1.y * b + curve.p2.y * c + curve.p3.y * d,
  }
}

function lineBezier(start: Point, end: Point): CubicBezier {
  const delta = subtract(end, start)
  return {
    p0: start,
    p1: add(start, multiply(delta, 1 / 3)),
    p2: add(start, multiply(delta, 2 / 3)),
    p3: end,
  }
}

function fitBezierSegment(
  points: Point[],
  startTangent: Point,
  endTangent: Point,
  toleranceSquared: number,
  depth = 0,
): CubicBezier[] {
  if (points.length < 2) return []
  if (points.length === 2) return [lineBezier(points[0], points[1])]

  const start = points[0]
  const end = points[points.length - 1]
  const chordLength = length(subtract(end, start))
  if (chordLength < 1e-8) {
    const middle = Math.floor(points.length / 2)
    if (middle <= 0 || middle >= points.length - 1 || depth >= 12) {
      return points.slice(1).map((point, index) => lineBezier(points[index], point))
    }
    const centreTangent = normalize(subtract(points[middle - 1], points[middle + 1]))
    return [
      ...fitBezierSegment(points.slice(0, middle + 1), startTangent, centreTangent, toleranceSquared, depth + 1),
      ...fitBezierSegment(points.slice(middle), multiply(centreTangent, -1), endTangent, toleranceSquared, depth + 1),
    ]
  }

  const parameters = chordParameters(points)
  let c00 = 0
  let c01 = 0
  let c11 = 0
  let x0 = 0
  let x1 = 0

  for (let index = 0; index < points.length; index += 1) {
    const t = parameters[index]
    const inverse = 1 - t
    const b0 = inverse * inverse * inverse
    const b1 = 3 * inverse * inverse * t
    const b2 = 3 * inverse * t * t
    const b3 = t * t * t
    const a1 = multiply(startTangent, b1)
    const a2 = multiply(endTangent, b2)
    const base = add(multiply(start, b0 + b1), multiply(end, b2 + b3))
    const residual = subtract(points[index], base)
    c00 += dot(a1, a1)
    c01 += dot(a1, a2)
    c11 += dot(a2, a2)
    x0 += dot(a1, residual)
    x1 += dot(a2, residual)
  }

  const determinant = c00 * c11 - c01 * c01
  let alphaStart = determinant > 1e-12 ? (x0 * c11 - x1 * c01) / determinant : 0
  let alphaEnd = determinant > 1e-12 ? (c00 * x1 - c01 * x0) / determinant : 0
  const minimumHandle = chordLength * 1e-4
  if (!Number.isFinite(alphaStart) || alphaStart < minimumHandle) alphaStart = chordLength / 3
  if (!Number.isFinite(alphaEnd) || alphaEnd < minimumHandle) alphaEnd = chordLength / 3

  const curve: CubicBezier = {
    p0: start,
    p1: add(start, multiply(startTangent, alphaStart)),
    p2: add(end, multiply(endTangent, alphaEnd)),
    p3: end,
  }

  let maximumError = 0
  let splitIndex = Math.floor(points.length / 2)
  for (let index = 1; index < points.length - 1; index += 1) {
    const error = dot(subtract(evaluateBezier(curve, parameters[index]), points[index]), subtract(evaluateBezier(curve, parameters[index]), points[index]))
    if (error > maximumError) {
      maximumError = error
      splitIndex = index
    }
  }
  if (maximumError <= toleranceSquared) return [curve]

  if (depth >= 12) return [curve]
  if (splitIndex <= 0 || splitIndex >= points.length - 1) {
    return points.slice(1).map((point, index) => lineBezier(points[index], point))
  }

  const centreTangent = normalize(subtract(points[splitIndex - 1], points[splitIndex + 1]))
  if (length(centreTangent) < 1e-8) {
    return points.slice(1).map((point, index) => lineBezier(points[index], point))
  }
  return [
    ...fitBezierSegment(points.slice(0, splitIndex + 1), startTangent, centreTangent, toleranceSquared, depth + 1),
    ...fitBezierSegment(points.slice(splitIndex), multiply(centreTangent, -1), endTangent, toleranceSquared, depth + 1),
  ]
}

function splitBezier(curve: CubicBezier): [CubicBezier, CubicBezier] {
  const p01 = multiply(add(curve.p0, curve.p1), 0.5)
  const p12 = multiply(add(curve.p1, curve.p2), 0.5)
  const p23 = multiply(add(curve.p2, curve.p3), 0.5)
  const p012 = multiply(add(p01, p12), 0.5)
  const p123 = multiply(add(p12, p23), 0.5)
  const middle = multiply(add(p012, p123), 0.5)
  return [
    { p0: curve.p0, p1: p01, p2: p012, p3: middle },
    { p0: middle, p1: p123, p2: p23, p3: curve.p3 },
  ]
}

function flattenBezier(curve: CubicBezier, tolerance: number, output: Point[], depth = 0): void {
  const flatness = Math.max(
    pointLineDistance(curve.p1, curve.p0, curve.p3),
    pointLineDistance(curve.p2, curve.p0, curve.p3),
  )
  if (flatness <= tolerance || depth >= 12) {
    output.push(curve.p3)
    return
  }
  const [left, right] = splitBezier(curve)
  flattenBezier(left, tolerance, output, depth + 1)
  flattenBezier(right, tolerance, output, depth + 1)
}

function smoothContourSegment(points: Point[]): Point[] {
  if (points.length < 7) return points
  let smoothed = points
  for (let pass = 0; pass < 2; pass += 1) {
    smoothed = smoothed.map((point, index) => {
      if (index < 2 || index >= smoothed.length - 2) return point
      const beforeTwo = smoothed[index - 2]
      const before = smoothed[index - 1]
      const after = smoothed[index + 1]
      const afterTwo = smoothed[index + 2]
      return {
        x: (beforeTwo.x + 4 * before.x + 6 * point.x + 4 * after.x + afterTwo.x) / 16,
        y: (beforeTwo.y + 4 * before.y + 6 * point.y + 4 * after.y + afterTwo.y) / 16,
      }
    })
  }
  return smoothed
}

function getCornerAnchors(points: Point[]): number[] {
  const count = points.length
  // Use a wider neighbourhood so small raster-edge fluctuations are not
  // mistaken for real corners. Only sustained, pronounced turns become anchors.
  const window = Math.max(4, Math.min(10, Math.floor(count / 40) || 4))
  const threshold = 1.25
  const candidates: Array<{ index: number; angle: number }> = []

  for (let index = 0; index < count; index += 1) {
    const before = points[(index - window + count) % count]
    const current = points[index]
    const after = points[(index + window) % count]
    const incoming = normalize(subtract(current, before))
    const outgoing = normalize(subtract(after, current))
    const angle = Math.acos(Math.max(-1, Math.min(1, dot(incoming, outgoing))))
    if (angle >= threshold) candidates.push({ index, angle })
  }

  candidates.sort((a, b) => b.angle - a.angle)
  const selected: number[] = []
  for (const candidate of candidates) {
    const separated = selected.every(index => {
      const distance = Math.abs(index - candidate.index)
      return Math.min(distance, count - distance) > window * 2
    })
    if (separated) selected.push(candidate.index)
  }
  return selected.sort((a, b) => a - b)
}

function getQuarterAnchors(points: Point[]): number[] {
  const cumulative = [0]
  for (let index = 1; index < points.length; index += 1) {
    cumulative.push(cumulative[index - 1] + length(subtract(points[index], points[index - 1])))
  }
  const perimeter = cumulative[cumulative.length - 1]
  if (perimeter < 1e-8) return [0, Math.floor(points.length / 4), Math.floor(points.length / 2), Math.floor(points.length * 3 / 4)]
  return [0.25, 0.5, 0.75].map(fraction => {
    const target = perimeter * fraction
    let index = cumulative.findIndex(value => value >= target)
    if (index < 1) index = 1
    return index
  }).concat(0).sort((a, b) => a - b)
}

function collectClosedSegment(points: Point[], start: number, end: number): Point[] {
  const result = [points[start]]
  let index = start
  while (index !== end) {
    index = (index + 1) % points.length
    result.push(points[index])
    if (result.length > points.length + 1) break
  }
  return result
}

/**
 * Fits closed cut contours with cubic Bezier segments, then adaptively flattens
 * them to the straight-line PLT commands used by the supplied SCAL/SkyCut files.
 * Coordinates are millimetres. Corners are kept as segment boundaries.
 */
export function fitClosedCutContour(points: Point[]): Point[] {
  if (points.length < 8) return points

  const corners = getCornerAnchors(points)
  const anchors = corners.length >= 2 ? corners : getQuarterAnchors(points)
  if (anchors.length < 2) return points

  const fittedPoints: Point[] = [points[anchors[0]]]
  for (let segmentIndex = 0; segmentIndex < anchors.length; segmentIndex += 1) {
    const startIndex = anchors[segmentIndex]
    const endIndex = anchors[(segmentIndex + 1) % anchors.length]
    const rawSegment = collectClosedSegment(points, startIndex, endIndex)
    if (rawSegment.length < 2) continue
    const segment = smoothContourSegment(rawSegment)

    // Estimate tangents from a short run of contour points instead of a
    // single pixel-to-pixel edge; this rounds curves without crossing corners.
    const tangentSpan = Math.min(4, Math.max(2, Math.floor(segment.length / 8)))
    const startTangent = normalize(subtract(segment[tangentSpan], segment[0]))
    const endTangent = normalize(subtract(segment[segment.length - 1 - tangentSpan], segment[segment.length - 1]))
    const curves = fitBezierSegment(segment, startTangent, endTangent, 0.24 * 0.24)
    const flattened: Point[] = []
    curves.forEach(curve => flattenBezier(curve, 0.08, flattened))

    const isFinalSegment = segmentIndex === anchors.length - 1
    for (let index = 0; index < flattened.length; index += 1) {
      if (isFinalSegment && index === flattened.length - 1) continue
      const point = flattened[index]
      const previous = fittedPoints[fittedPoints.length - 1]
      if (Math.hypot(point.x - previous.x, point.y - previous.y) > 1e-5) fittedPoints.push(point)
    }
  }

  if (fittedPoints.length < 3) return points

  // Curve fitting may slightly alter the polygon's area centroid. Restore the
  // original centroid so smoothing cannot shift a symmetric cut path sideways.
  const sourceCentre = polygonCentroid(points)
  const fittedCentre = polygonCentroid(fittedPoints)
  const correction = subtract(sourceCentre, fittedCentre)
  return fittedPoints.map(point => add(point, correction))
}
