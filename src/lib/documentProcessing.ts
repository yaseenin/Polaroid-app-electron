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

export async function detectDocumentCorners(dataUrl: string, sensitivity = 50): Promise<DocumentCorner[]> {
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
    const normalizedSensitivity = Math.max(1, Math.min(100, sensitivity))
    const lowThreshold = Math.round(90 - normalizedSensitivity * 0.65)
    const highThreshold = Math.round(220 - normalizedSensitivity * 0.8)
    cv.Canny(blurred, edges, lowThreshold, Math.max(lowThreshold + 20, highThreshold))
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
        if (approximation.rows === 4 && area > source.width * source.height * (0.02 + (100 - normalizedSensitivity) * 0.0004) && area > bestArea && cv.isContourConvex(approximation)) {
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

export type DocumentEnhancement = 'deskew' | 'shadows' | 'contrast' | 'denoise' | 'darken-text' | 'grayscale' | 'blackwhite'

export async function enhanceDocumentImage(dataUrl: string, mode: DocumentEnhancement): Promise<{ dataUrl: string; width: number; height: number }> {
  const image = new Image()
  image.src = dataUrl
  await image.decode()
  const width = image.naturalWidth
  const height = image.naturalHeight
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Unable to prepare the document image.')
  context.drawImage(image, 0, 0)
  const cv = await getOpenCv()
  const src = cv.imread(canvas)
  const output = new cv.Mat()
  let gray: any = null
  let mask: any = null
  try {
    if (mode === 'deskew') {
      gray = new cv.Mat()
      mask = new cv.Mat()
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY)
      cv.threshold(gray, mask, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU)
      const moments = cv.moments(mask, true)
      if (moments.m00 < 20) throw new Error('Not enough document detail to calculate its rotation.')
      let angle = 0.5 * Math.atan2(2 * moments.mu11, moments.mu20 - moments.mu02) * (180 / Math.PI)
      if (angle < -45) angle += 90
      if (angle > 45) angle -= 90
      if (Math.abs(angle) < 0.15) src.copyTo(output)
      else {
        const matrix = cv.getRotationMatrix2D(new cv.Point(width / 2, height / 2), angle, 1)
        try { cv.warpAffine(src, output, matrix, new cv.Size(width, height), cv.INTER_CUBIC, cv.BORDER_REPLICATE) }
        finally { matrix.delete() }
      }
    } else if (mode === 'shadows') {
      gray = new cv.Mat()
      const equalized = new cv.Mat()
      try {
        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY)
        if (typeof cv.createCLAHE === 'function') {
          const clahe = cv.createCLAHE(2.5, new cv.Size(8, 8))
          try { clahe.apply(gray, equalized) } finally { clahe.delete() }
        } else {
          cv.equalizeHist(gray, equalized)
        }
        cv.cvtColor(equalized, output, cv.COLOR_GRAY2RGBA)
      } finally { equalized.delete() }
    } else if (mode === 'contrast') {
      cv.convertScaleAbs(src, output, 1.25, 8)
    } else if (mode === 'denoise') {
      if (typeof cv.fastNlMeansDenoisingColored === 'function') {
        cv.fastNlMeansDenoisingColored(src, output, 7, 7, 7, 21)
      } else {
        cv.medianBlur(src, output, 3)
      }
    } else if (mode === 'darken-text') {
      gray = new cv.Mat()
      mask = new cv.Mat()
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY)
      // Find faint, locally darker text and deepen only those pixels.
      cv.adaptiveThreshold(gray, mask, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, 31, 9)
      const pixels = src.data
      const textMask = mask.data
      for (let index = 0; index < textMask.length; index += 1) {
        if (textMask[index] > 0) {
          const offset = index * 4
          pixels[offset] = Math.round(pixels[offset] * 0.58)
          pixels[offset + 1] = Math.round(pixels[offset + 1] * 0.58)
          pixels[offset + 2] = Math.round(pixels[offset + 2] * 0.58)
        }
      }
      src.copyTo(output)
    } else if (mode === 'grayscale') {
      gray = new cv.Mat()
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY)
      cv.cvtColor(gray, output, cv.COLOR_GRAY2RGBA)
    } else {
      gray = new cv.Mat()
      mask = new cv.Mat()
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY)
      cv.adaptiveThreshold(gray, mask, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, 31, 12)
      cv.cvtColor(mask, output, cv.COLOR_GRAY2RGBA)
    }
    const resultCanvas = document.createElement('canvas')
    resultCanvas.width = width
    resultCanvas.height = height
    cv.imshow(resultCanvas, output)
    const result = resultCanvas.toDataURL('image/png')
    resultCanvas.width = 0
    resultCanvas.height = 0
    return { dataUrl: result, width, height }
  } finally {
    src.delete()
    output.delete()
    if (gray) gray.delete()
    if (mask) mask.delete()
    canvas.width = 0
    canvas.height = 0
  }
}


export async function rotateDocumentImage(dataUrl: string, degrees: 90 | -90): Promise<{ dataUrl: string; width: number; height: number }> {
  const image = new Image()
  image.src = dataUrl
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.naturalHeight
  canvas.height = image.naturalWidth
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Unable to prepare the document for rotation.')
  context.translate(canvas.width / 2, canvas.height / 2)
  context.rotate(degrees * Math.PI / 180)
  context.drawImage(image, -image.naturalWidth / 2, -image.naturalHeight / 2)
  const result = { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height }
  canvas.width = 0
  canvas.height = 0
  return result
}
