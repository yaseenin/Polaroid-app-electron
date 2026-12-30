export type DocumentCorner = { x: number; y: number }

async function getOpenCv(): Promise<any> {
  const imported = await import('@techstark/opencv-js')
  const moduleValue: any = (imported as any).default ?? imported
  return moduleValue instanceof Promise
    ? await moduleValue
    : moduleValue.Mat
      ? moduleValue
      : await new Promise(resolve => { moduleValue.onRuntimeInitialized = () => resolve(moduleValue) })
}

function orderCorners(points: DocumentCorner[]): DocumentCorner[] {
  const sums = points.map(point => point.x + point.y)
  const differences = points.map(point => point.x - point.y)
  return [
    points[sums.indexOf(Math.min(...sums))],
    points[differences.indexOf(Math.max(...differences))],
    points[sums.indexOf(Math.max(...sums))],
    points[differences.indexOf(Math.min(...differences))],
  ]
}

export async function detectDocumentCorners(dataUrl: string): Promise<DocumentCorner[]> {
  const cv = await getOpenCv()
  const image = new Image()
  image.src = dataUrl
  await image.decode()
  const source = document.createElement('canvas')
  const scale = Math.min(1, 1800 / Math.max(image.naturalWidth, image.naturalHeight))
  source.width = Math.max(1, Math.round(image.naturalWidth * scale))
  source.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = source.getContext('2d')
  if (!context) throw new Error('Unable to prepare the image for edge detection.')
  context.drawImage(image, 0, 0, source.width, source.height)
  const src = cv.imread(source)
  const gray = new cv.Mat()
  const blurred = new cv.Mat()
  const edges = new cv.Mat()
  const contours = new cv.MatVector()
  const hierarchy = new cv.Mat()
  let best: any = null
  try {
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY)
    cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0)
    cv.Canny(blurred, edges, 45, 140)
    const kernel = cv.Mat.ones(3, 3, cv.CV_8U)
    try { cv.dilate(edges, edges, kernel) } finally { kernel.delete() }
    cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)
    let bestArea = 0
    for (let index = 0; index < contours.size(); index += 1) {
      const contour = contours.get(index)
      const approximation = new cv.Mat()
      try {
        const perimeter = cv.arcLength(contour, true)
        const area = Math.abs(cv.contourArea(contour))
        cv.approxPolyDP(contour, approximation, 0.02 * perimeter, true)
        if (approximation.rows === 4 && area > source.width * source.height * 0.04 && area > bestArea && cv.isContourConvex(approximation)) {
          if (best) best.delete()
          best = approximation.clone()
          bestArea = area
        }
      } finally {
        approximation.delete()
        contour.delete()
      }
    }
    if (!best) throw new Error('Could not confidently detect all four document edges. Adjust the corners manually.')
    const points: DocumentCorner[] = []
    for (let index = 0; index < 4; index += 1) {
      points.push({ x: best.data32S[index * 2] / source.width, y: best.data32S[index * 2 + 1] / source.height })
    }
    return orderCorners(points)
  } finally {
    if (best) best.delete()
    src.delete()
    gray.delete()
    blurred.delete()
    edges.delete()
    contours.delete()
    hierarchy.delete()
    source.width = 0
    source.height = 0
  }
}

export async function correctDocumentPerspective(dataUrl: string, points: DocumentCorner[]): Promise<{ dataUrl: string; width: number; height: number }> {
  if (points.length !== 4) throw new Error('Set all four document corners before correcting.')
  const image = new Image()
  image.src = dataUrl
  await image.decode()
  const width = image.naturalWidth
  const height = image.naturalHeight
  const pixelPoints = points.map(point => ({ x: point.x * width, y: point.y * height }))
  const distance = (a: DocumentCorner, b: DocumentCorner) => Math.hypot(a.x - b.x, a.y - b.y)
  const outputWidth = Math.max(1, Math.round(Math.max(distance(pixelPoints[0], pixelPoints[1]), distance(pixelPoints[3], pixelPoints[2]))))
  const outputHeight = Math.max(1, Math.round(Math.max(distance(pixelPoints[0], pixelPoints[3]), distance(pixelPoints[1], pixelPoints[2]))))
  if (outputWidth < 40 || outputHeight < 40) throw new Error('The selected document area is too small.')
  const cv = await getOpenCv()
  const source = document.createElement('canvas')
  source.width = width
  source.height = height
  const context = source.getContext('2d')
  if (!context) throw new Error('Unable to read the source image.')
  context.drawImage(image, 0, 0)
  const src = cv.imread(source)
  const srcPoints = cv.matFromArray(4, 1, cv.CV_32FC2, pixelPoints.flatMap(point => [point.x, point.y]))
  const dstPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outputWidth - 1, 0, outputWidth - 1, outputHeight - 1, 0, outputHeight - 1])
  const transform = cv.getPerspectiveTransform(srcPoints, dstPoints)
  const output = new cv.Mat()
  try {
    cv.warpPerspective(src, output, transform, new cv.Size(outputWidth, outputHeight), cv.INTER_CUBIC, cv.BORDER_REPLICATE)
    const canvas = document.createElement('canvas')
    canvas.width = outputWidth
    canvas.height = outputHeight
    cv.imshow(canvas, output)
    const result = canvas.toDataURL('image/png')
    canvas.width = 0
    canvas.height = 0
    return { dataUrl: result, width: outputWidth, height: outputHeight }
  } finally {
    src.delete()
    srcPoints.delete()
    dstPoints.delete()
    transform.delete()
    output.delete()
    source.width = 0
    source.height = 0
  }
}
