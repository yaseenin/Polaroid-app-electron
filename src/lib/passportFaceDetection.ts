import { FaceDetector, FilesetResolver } from '@mediapipe/tasks-vision'

type Point = { x: number; y: number }
export type PupilCenters = { left: Point; right: Point }

let detectorPromise: Promise<FaceDetector> | null = null
let openCvPromise: Promise<any> | null = null

async function getDetector(): Promise<FaceDetector> {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      const wasmRoot = new URL('mediapipe/wasm/', window.location.href).toString()
      const modelUrl = new URL('mediapipe/models/blaze_face_short_range.tflite', window.location.href)
      const [fileset, response] = await Promise.all([
        FilesetResolver.forVisionTasks(wasmRoot),
        fetch(modelUrl),
      ])
      if (!response.ok) throw new Error('The face-detection model could not be loaded.')
      const model = new Uint8Array(await response.arrayBuffer())
      return FaceDetector.createFromModelBuffer(fileset, model)
    })().catch(error => {
      detectorPromise = null
      throw error
    })
  }
  return detectorPromise
}

async function getOpenCv(): Promise<any> {
  if (!openCvPromise) {
    openCvPromise = (async () => {
      const module = (await import('@techstark/opencv-js')).default as any
      if (module instanceof Promise) return module
      if (module.Mat) return module
      await new Promise<void>((resolve, reject) => {
        const previous = module.onRuntimeInitialized
        module.onRuntimeInitialized = () => {
          previous?.()
          resolve()
        }
        setTimeout(() => reject(new Error('OpenCV initialization timed out.')), 30000)
      })
      return module
    })().catch(error => {
      openCvPromise = null
      throw error
    })
  }
  return openCvPromise
}

function detectPupilInEye(cv: any, source: any, center: Point, eyeWidth: number, eyeHeight: number): Point | null {
  const x = Math.max(0, Math.round(center.x - eyeWidth / 2))
  const y = Math.max(0, Math.round(center.y - eyeHeight / 2))
  const width = Math.min(source.cols - x, Math.round(eyeWidth))
  const height = Math.min(source.rows - y, Math.round(eyeHeight))
  if (width < 12 || height < 10) return null

  const rect = new cv.Rect(x, y, width, height)
  const eye = source.roi(rect)
  const gray = new cv.Mat()
  const blurred = new cv.Mat()
  const binary = new cv.Mat()
  const contours = new cv.MatVector()
  const hierarchy = new cv.Mat()
  try {
    cv.cvtColor(eye, gray, cv.COLOR_RGBA2GRAY)
    cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0)
    cv.threshold(blurred, binary, 0, 255, cv.THRESH_BINARY_INV | cv.THRESH_OTSU)
    cv.findContours(binary, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)

    let best: { x: number; y: number; score: number } | null = null
    const minArea = Math.max(3, width * height * 0.004)
    const maxArea = width * height * 0.22
    for (let i = 0; i < contours.size(); i++) {
      const contour = contours.get(i)
      try {
        const area = cv.contourArea(contour)
        if (area < minArea || area > maxArea) continue
        const moments = cv.moments(contour)
        if (!moments.m00) continue
        const cx = moments.m10 / moments.m00
        const cy = moments.m01 / moments.m00
        const distance = Math.hypot((cx - width / 2) / width, (cy - height / 2) / height)
        if (distance > 0.42) continue
        const score = area / (1 + distance * 5)
        if (!best || score > best.score) best = { x: cx, y: cy, score }
      } finally {
        contour.delete()
      }
    }
    if (!best) return null
    return { x: x + best.x, y: y + best.y }
  } finally {
    eye.delete()
    gray.delete()
    blurred.delete()
    binary.delete()
    contours.delete()
    hierarchy.delete()
  }
}

export async function detectPupilCenters(image: HTMLImageElement): Promise<PupilCenters> {
  const detector = await getDetector()
  const detections = detector.detect(image).detections
  if (!detections.length) throw new Error('No face was detected. Try a clear, front-facing photo.')
  const keypoints = detections[0].keypoints
  if (!keypoints || keypoints.length < 2) throw new Error('The face detector could not locate both eyes.')

  const point = (keypoint: { x: number; y: number }): Point => ({
    x: keypoint.x <= 1.5 ? keypoint.x * image.naturalWidth : keypoint.x,
    y: keypoint.y <= 1.5 ? keypoint.y * image.naturalHeight : keypoint.y,
  })
  const eyeA = point(keypoints[0])
  const eyeB = point(keypoints[1])
  const eyeDistance = Math.hypot(eyeB.x - eyeA.x, eyeB.y - eyeA.y)
  if (!Number.isFinite(eyeDistance) || eyeDistance < 20) {
    throw new Error('Both eyes must be clearly visible and large enough to measure.')
  }

  const cv = await getOpenCv()
  const analysisScale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight))
  const analysis = document.createElement('canvas')
  analysis.width = Math.max(1, Math.round(image.naturalWidth * analysisScale))
  analysis.height = Math.max(1, Math.round(image.naturalHeight * analysisScale))
  const context = analysis.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Unable to prepare the photo for pupil detection.')
  context.drawImage(image, 0, 0, analysis.width, analysis.height)
  const source = cv.imread(analysis)
  try {
    const scaledA = { x: eyeA.x * analysisScale, y: eyeA.y * analysisScale }
    const scaledB = { x: eyeB.x * analysisScale, y: eyeB.y * analysisScale }
    const eyeWidth = eyeDistance * analysisScale * 0.48
    const eyeHeight = eyeDistance * analysisScale * 0.34
    const pupilA = detectPupilInEye(cv, source, scaledA, eyeWidth, eyeHeight)
    const pupilB = detectPupilInEye(cv, source, scaledB, eyeWidth, eyeHeight)
    if (!pupilA || !pupilB) {
      throw new Error('Pupil detection was unclear. Remove glare from glasses, improve lighting, or position the crop manually.')
    }
    return {
      left: { x: pupilA.x / analysisScale, y: pupilA.y / analysisScale },
      right: { x: pupilB.x / analysisScale, y: pupilB.y / analysisScale },
    }
  } finally {
    source.delete()
  }
}
