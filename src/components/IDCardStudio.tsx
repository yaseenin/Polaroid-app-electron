import { useEffect, useMemo, useRef, useState, type ChangeEvent, type PointerEvent } from 'react'
import { PDFDocument } from 'pdf-lib'
import type { Photo, CropApplied, CloneStampStroke } from '../types'
import { createCroppedCanvas } from '../lib/canvasUtils'
import { applyCloneStampStrokes } from '../lib/cloneStamp'
import type { AdjustmentSettings } from '../engine/polaroidEngine'
import { NEUTRAL_SETTINGS } from '../lib/editorConstants'
import { renderProcessedImageAsync } from '../engine/renderProcessed'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import QRCode from 'qrcode'
import { getBridge, type SheetPagePayload } from '../lib/bridge'
import './IDCardStudio.css'
import { ProgressBar } from './ProgressBar'

;(pdfjsLib as unknown as { GlobalWorkerOptions: { workerSrc: string } }).GlobalWorkerOptions.workerSrc =
  new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString()

type Side = { dataUrl: string; name: string; zoom: number; rotation: number; panX: number; panY: number; bleedMm?: number; bleedMode?: 'content-aware' | 'mirror' | 'stretch' }
type TextLayer = { id: string; text: string; x: number; y: number; size: number; color: string; bold: boolean }
type CardDesign = { textLayers: TextLayer[]; logo: string | null; qrText: string; barcodeText: string; borderColor: string; borderWidth: number; shape: 'none' | 'rectangle' | 'ellipse'; shapeColor: string }
type Card = { id: string; name: string; front: Side | null; back: Side | null; quantity: number; notes: string; frontDesign: CardDesign; backDesign: CardDesign; textLayers: TextLayer[]; logo: string | null; qrText: string; barcodeText: string; borderColor: string; borderWidth: number; shape: 'none' | 'rectangle' | 'ellipse'; shapeColor: string }
type Paper = 'a4' | '4x6'
type Mode = 'front' | 'back' | 'side' | 'duplex'
type Profile = { name: string; flip: 'longEdge' | 'shortEdge'; mirrorX: boolean; mirrorY: boolean; rotate: number; scale: number; offsetX: number; offsetY: number; paper: Paper }
const DPI = 300
const mmPx = (mm: number) => Math.round(mm / 25.4 * DPI)
const makeId = () => crypto.randomUUID()
const emptyDesign = (): CardDesign => ({ textLayers: [], logo: null, qrText: '', barcodeText: '', borderColor: '#111111', borderWidth: 0, shape: 'none', shapeColor: '#111111' })
const emptyCard = (): Card => ({ id: makeId(), name: 'Card', front: null, back: null, quantity: 1, notes: '', frontDesign: emptyDesign(), backDesign: emptyDesign(), textLayers: [], logo: null, qrText: '', barcodeText: '', borderColor: '#111111', borderWidth: 0, shape: 'none', shapeColor: '#111111' })
const paperSize = (paper: Paper) => paper === 'a4' ? { w: 210, h: 297 } : { w: 101.6, h: 152.4 }
const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = () => reject(new Error('Unable to load image')); image.src = src })
const fileDataUrl = (file: File) => new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error); reader.readAsDataURL(file) })
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))

const CODE39: Record<string, string> = {
  "0":"nnnwwnwnn","1":"wnnwnnnnw","2":"nnwwnnnnw","3":"wnwwnnnnn","4":"nnnwwnnnw","5":"wnnwwnnnn","6":"nnwwwnnnn","7":"nnnwnnwnw","8":"wnnwnnwnn","9":"nnwwnnwnn",
  "A":"wnnnnwnnw","B":"nnwnnwnnw","C":"wnwnnwnnn","D":"nnnnwwnnw","E":"wnnnwwnnn","F":"nnwnwwnnn","G":"nnnnnwwnw","H":"wnnnnwwnn","I":"nnwnnwwnn","J":"nnnnwwwnn",
  "K":"wnnnnnnww","L":"nnwnnnnww","M":"wnwnnnnwn","N":"nnnnwnnww","O":"wnnnwnnwn","P":"nnwnwnnwn","Q":"nnnnnnwww","R":"wnnnnnwwn","S":"nnwnnnwwn","T":"nnnnwnwwn",
  "U":"wwnnnnnnw","V":"nwwnnnnnw","W":"wwwnnnnnn","X":"nwnnwnnnw","Y":"wwnnwnnnn","Z":"nwwnwnnnn","-":"nwnnnnwnw",".":"wwnnnnwnn"," ":"nwwnnnwnn",
  "$":"nwnwnwnnn","/":"nwnwnnnwn","+":"nwnnnwnwn","%":"nnnwnwnwn","*":"nwnnwnwnn"
}
function drawCode39(ctx: CanvasRenderingContext2D, text: string, canvas: { width: number; height: number }) {
  const value = "*" + text.toUpperCase().split("").filter(char => char in CODE39 && char !== "*").join("") + "*"
  const pattern = value.split("").map(char => CODE39[char]).join("n")
  const units = pattern.split("").reduce((sum, unit) => sum + (unit === "w" ? 3 : 1), 0)
  const unitWidth = mmPx(25) / Math.max(1, units)
  let x = canvas.width * 0.43
  for (let index = 0; index < pattern.length; index++) {
    const width = unitWidth * (pattern[index] === "w" ? 3 : 1)
    if (index % 2 === 0) { ctx.fillStyle = "#000"; ctx.fillRect(x, canvas.height * 0.78, width, canvas.height * 0.12) }
    x += width
  }
}


async function pdfPages(file: File): Promise<Array<{ dataUrl: string; name: string }>> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const doc = await pdfjsLib.getDocument({ data: bytes, useSystemFonts: true }).promise
  const pages: Array<{ dataUrl: string; name: string }> = []
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n)
    const base = page.getViewport({ scale: DPI / 72 })
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(base.width); canvas.height = Math.round(base.height)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Unable to render PDF page.')
    await page.render({ canvasContext: context, viewport: base }).promise
    pages.push({ dataUrl: canvas.toDataURL('image/png'), name: file.name + ' · page ' + n })
    canvas.width = 0; canvas.height = 0
  }
  await doc.destroy()
  return pages
}

function drawFitted(ctx: CanvasRenderingContext2D, dataUrl: string, x: number, y: number, w: number, h: number, zoom = 1, rotation = 0, mirrorX = false, mirrorY = false, panX = 0, panY = 0) {
  return loadImage(dataUrl).then(image => {
    ctx.save(); ctx.translate(x + w / 2 + panX * w / 2, y + h / 2 + panY * h / 2); ctx.rotate(rotation * Math.PI / 180); ctx.scale(mirrorX ? -1 : 1, mirrorY ? -1 : 1)
    const radians = rotation * Math.PI / 180
    const rotatedWidth = Math.abs(image.width * Math.cos(radians)) + Math.abs(image.height * Math.sin(radians))
    const rotatedHeight = Math.abs(image.width * Math.sin(radians)) + Math.abs(image.height * Math.cos(radians))
    const scale = Math.max(w / rotatedWidth, h / rotatedHeight) * zoom
    const dw = image.width * scale, dh = image.height * scale
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image, -dw / 2, -dh / 2, dw, dh); ctx.restore()
  })
}

async function cropImage(side: Side | null, canvas: HTMLCanvasElement, x: number, y: number, w: number, h: number, backProfile?: Profile) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.fillStyle = '#fff'; ctx.fillRect(x, y, w, h)
  if (!side) return
  ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip()
  try {
    await drawFitted(ctx, side.dataUrl, x, y, w, h, side.zoom * (backProfile?.scale ?? 1), side.rotation + (backProfile?.rotate ?? 0), backProfile?.mirrorX, backProfile?.mirrorY, side.panX, side.panY)
  } finally { ctx.restore() }
}

async function extendCardImage(source: HTMLCanvasElement, bleedPx: number, mode: 'content-aware' | 'mirror' | 'stretch'): Promise<HTMLCanvasElement> {
  if (bleedPx <= 0) return source
  const output = document.createElement('canvas')
  output.width = source.width + bleedPx * 2; output.height = source.height + bleedPx * 2
  const context = output.getContext('2d')
  if (!context) throw new Error('Unable to create the bleed canvas.')
  context.drawImage(source, bleedPx, bleedPx)
  if (mode === 'stretch') {
    context.drawImage(source, 0, 0, source.width, 1, bleedPx, 0, source.width, bleedPx)
    context.drawImage(source, 0, source.height - 1, source.width, 1, bleedPx, bleedPx + source.height, source.width, bleedPx)
    context.drawImage(source, 0, 0, 1, source.height, 0, bleedPx, bleedPx, source.height)
    context.drawImage(source, source.width - 1, 0, 1, source.height, bleedPx + source.width, bleedPx, bleedPx, source.height)
    context.drawImage(source, 0, 0, 1, 1, 0, 0, bleedPx, bleedPx)
    context.drawImage(source, source.width - 1, 0, 1, 1, bleedPx + source.width, 0, bleedPx, bleedPx)
    context.drawImage(source, 0, source.height - 1, 1, 1, 0, bleedPx + source.height, bleedPx, bleedPx)
    context.drawImage(source, source.width - 1, source.height - 1, 1, 1, bleedPx + source.width, bleedPx + source.height, bleedPx, bleedPx)
    return output
  }
  if (mode === 'mirror') {
    context.save(); context.translate(0, bleedPx); context.scale(1, -1)
    context.drawImage(source, 0, 0, source.width, bleedPx, bleedPx, 0, source.width, bleedPx); context.restore()
    context.save(); context.translate(0, 2 * (source.height + bleedPx)); context.scale(1, -1)
    context.drawImage(source, 0, source.height - bleedPx, source.width, bleedPx, bleedPx, source.height, source.width, bleedPx); context.restore()
    context.save(); context.translate(bleedPx, 0); context.scale(-1, 1)
    context.drawImage(source, 0, 0, bleedPx, source.height, 0, bleedPx, bleedPx, source.height); context.restore()
    context.save(); context.translate(2 * (source.width + bleedPx), 0); context.scale(-1, 1)
    context.drawImage(source, source.width - bleedPx, 0, bleedPx, source.height, source.width, bleedPx, bleedPx, source.height); context.restore()
    context.drawImage(source, 0, 0, 1, 1, 0, 0, bleedPx, bleedPx)
    context.drawImage(source, source.width - 1, 0, 1, 1, source.width + bleedPx, 0, bleedPx, bleedPx)
    context.drawImage(source, 0, source.height - 1, 1, 1, 0, source.height + bleedPx, bleedPx, bleedPx)
    context.drawImage(source, source.width - 1, source.height - 1, 1, 1, source.width + bleedPx, source.height + bleedPx, bleedPx, bleedPx)
    return output
  }
  const imported = await import('@techstark/opencv-js')
  const moduleValue: any = (imported as any).default ?? imported
  const cv: any = moduleValue instanceof Promise ? await moduleValue : moduleValue.Mat ? moduleValue : await new Promise(resolve => { moduleValue.onRuntimeInitialized = () => resolve(moduleValue) })
  const maskCanvas = document.createElement('canvas')
  maskCanvas.width = output.width; maskCanvas.height = output.height
  const maskContext = maskCanvas.getContext('2d')
  if (!maskContext) throw new Error('Unable to prepare the content-aware bleed mask.')
  maskContext.fillStyle = '#fff'; maskContext.fillRect(0, 0, maskCanvas.width, maskCanvas.height)
  maskContext.fillStyle = '#000'; maskContext.fillRect(bleedPx, bleedPx, source.width, source.height)
  const rgba = cv.imread(output), maskRgba = cv.imread(maskCanvas), rgb = new cv.Mat(), mask = new cv.Mat(), result = new cv.Mat()
  try {
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB)
    cv.cvtColor(maskRgba, mask, cv.COLOR_RGBA2GRAY)
    cv.inpaint(rgb, mask, result, 5, cv.INPAINT_TELEA)
    cv.imshow(output, result)
  } catch (error) {
    output.width = 0; output.height = 0
    throw new Error('Content-aware bleed failed: ' + (error instanceof Error ? error.message : String(error)))
  } finally {
    rgba.delete(); maskRgba.delete(); rgb.delete(); mask.delete(); result.delete()
    maskCanvas.width = 0; maskCanvas.height = 0
  }
  return output
}

async function makeCardCanvas(card: Card, side: 'front' | 'back', profile: Profile, cardWidth: number, cardHeight: number): Promise<HTMLCanvasElement> {
  const contentWidth = mmPx(cardWidth), contentHeight = mmPx(cardHeight)
  const source = document.createElement('canvas'); source.width = contentWidth; source.height = contentHeight
  const sourceContext = source.getContext('2d')
  if (!sourceContext) throw new Error('Unable to create card canvas.')
  await cropImage(card[side], source, 0, 0, contentWidth, contentHeight, side === 'back' ? profile : undefined)
  const bleedMm = clamp(card[side]?.bleedMm ?? 0, 0, 10)
  const bleedPx = mmPx(bleedMm)
  const canvas = document.createElement('canvas'); canvas.width = contentWidth + bleedPx * 2; canvas.height = contentHeight + bleedPx * 2
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Unable to create card canvas.')
  const extended = await extendCardImage(source, bleedPx, card[side]?.bleedMode ?? 'content-aware')
  ctx.drawImage(extended, 0, 0)
  if (extended !== source) { extended.width = 0; extended.height = 0 }
  source.width = 0; source.height = 0
  ctx.save(); ctx.translate(bleedPx, bleedPx)
  const design = side === 'front' ? card.frontDesign : card.backDesign
  if (design.logo) {
    const logo = await loadImage(design.logo)
    const width = contentWidth * .18, height = width * logo.height / logo.width
    ctx.drawImage(logo, contentWidth - width - 24, 24, width, height)
  }
  for (const layer of design.textLayers) {
    ctx.save(); ctx.fillStyle = layer.color; ctx.font = (layer.bold ? 'bold ' : '') + Math.max(8, mmPx(layer.size)) + 'px Arial'
    ctx.fillText(layer.text, mmPx(layer.x), mmPx(layer.y)); ctx.restore()
  }
  if (design.barcodeText.trim()) drawCode39(ctx, design.barcodeText, { width: contentWidth, height: contentHeight })
  if (design.qrText.trim()) {
    const qr = await QRCode.toDataURL(design.qrText, { margin: 1, width: 256 })
    const image = await loadImage(qr); const size = mmPx(15)
    ctx.drawImage(image, contentWidth - size - 20, contentHeight - size - 20, size, size)
  }
  if (design.shape !== 'none') {
    ctx.save(); ctx.strokeStyle = design.shapeColor; ctx.lineWidth = mmPx(0.35)
    if (design.shape === 'ellipse') { ctx.beginPath(); ctx.ellipse(contentWidth / 2, contentHeight / 2, contentWidth * 0.44, contentHeight * 0.42, 0, 0, Math.PI * 2); ctx.stroke() }
    else ctx.strokeRect(contentWidth * 0.06, contentHeight * 0.06, contentWidth * 0.88, contentHeight * 0.88)
    ctx.restore()
  }
  if (design.borderWidth > 0) {
    ctx.strokeStyle = design.borderColor; ctx.lineWidth = mmPx(design.borderWidth)
    ctx.strokeRect(ctx.lineWidth / 2, ctx.lineWidth / 2, contentWidth - ctx.lineWidth, contentHeight - ctx.lineWidth)
  }
  ctx.restore()
  return canvas
}

function cardPositions(paper: Paper, orientation: 'portrait' | 'landscape', count: number, mode: Mode, gap: number, margin: number, cardWidth: number, cardHeight: number) {
  const p = paperSize(paper)
  const sw = orientation === 'portrait' ? p.w : p.h
  const sh = orientation === 'portrait' ? p.h : p.w
  const sideRotated = mode === 'side' && cardWidth * 2 + gap > sw - 2 * margin && cardHeight * 2 + gap <= sw - 2 * margin && cardWidth <= sh - 2 * margin
  const placedWidth = sideRotated ? cardHeight : cardWidth
  const placedHeight = sideRotated ? cardWidth : cardHeight
  const cardW = mode === 'side' ? placedWidth * 2 + gap : cardWidth
  const cols = Math.max(0, Math.floor((sw - 2 * margin + gap) / (cardW + gap)))
  const rows = Math.max(0, Math.floor((sh - 2 * margin + gap) / (placedHeight + gap)))
  const capacity = cols * rows
  const pages = capacity ? Math.ceil(count / capacity) : 0
  return { sw, sh, cols, rows, capacity, pages, cardW, sideRotated, placedWidth, placedHeight, positions: Array.from({ length: capacity }, (_, i) => ({ x: margin + (i % cols) * (cardW + gap), y: margin + Math.floor(i / cols) * (placedHeight + gap) })) }
}

async function canvasBuffer(canvas: HTMLCanvasElement) { const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('Unable to encode page')), 'image/png')); return blob.arrayBuffer() }


type CropPoint = { x: number; y: number }

async function detectCardCorners(dataUrl: string): Promise<CropPoint[]> {
  const imported = await import('@techstark/opencv-js')
  const moduleValue: any = (imported as any).default ?? imported
  const cv: any = moduleValue instanceof Promise ? await moduleValue : moduleValue.Mat ? moduleValue : await new Promise(resolve => { moduleValue.onRuntimeInitialized = () => resolve(moduleValue) })
  const image = await loadImage(dataUrl), source = document.createElement('canvas')
  const scale = Math.min(1, 1400 / Math.max(image.naturalWidth, image.naturalHeight))
  source.width = Math.max(1, Math.round(image.naturalWidth * scale)); source.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = source.getContext('2d'); if (!context) throw new Error('Unable to prepare image for edge detection.')
  context.drawImage(image, 0, 0, source.width, source.height)
  const src=cv.imread(source), gray=new cv.Mat(), blurred=new cv.Mat(), edges=new cv.Mat(), contours=new cv.MatVector(), hierarchy=new cv.Mat()
  try {
    cv.cvtColor(src,gray,cv.COLOR_RGBA2GRAY);cv.GaussianBlur(gray,blurred,new cv.Size(5,5),0);cv.Canny(blurred,edges,45,140)
    const kernel=cv.Mat.ones(3,3,cv.CV_8U);try{cv.dilate(edges,edges,kernel)}finally{kernel.delete()}
    cv.findContours(edges,contours,hierarchy,cv.RETR_LIST,cv.CHAIN_APPROX_SIMPLE)
    let best:any=null,bestArea=0
    for(let i=0;i<contours.size();i++){const contour=contours.get(i),perimeter=cv.arcLength(contour,true),approx=new cv.Mat(),area=Math.abs(cv.contourArea(contour));cv.approxPolyDP(contour,approx,.02*perimeter,true);if(approx.rows===4&&area>source.width*source.height*.04&&area>bestArea&&cv.isContourConvex(approx)){if(best)best.delete();best=approx;bestArea=area}else approx.delete();contour.delete()}
    if(!best)throw new Error('Could not confidently detect four card edges. Adjust the corners manually.')
    const raw:CropPoint[]=[];for(let i=0;i<4;i++)raw.push({x:best.data32S[i*2]/source.width,y:best.data32S[i*2+1]/source.height});best.delete()
    const sums=raw.map(p=>p.x+p.y),diffs=raw.map(p=>p.x-p.y)
    return [raw[sums.indexOf(Math.min(...sums))],raw[diffs.indexOf(Math.max(...diffs))],raw[sums.indexOf(Math.max(...sums))],raw[diffs.indexOf(Math.min(...diffs))]]
  } finally {src.delete();gray.delete();blurred.delete();edges.delete();contours.delete();hierarchy.delete();source.width=0;source.height=0}
}

async function enhanceSideImage(side: Side, mode: 'enhance'|'shadows'): Promise<string> {
  const image=await loadImage(side.dataUrl),canvas=document.createElement('canvas');canvas.width=image.naturalWidth;canvas.height=image.naturalHeight
  const ctx=canvas.getContext('2d',{willReadFrequently:true});if(!ctx)throw new Error('Unable to process image.')
  ctx.drawImage(image,0,0)
  const frame=ctx.getImageData(0,0,canvas.width,canvas.height),pixels=frame.data
  const histogram=new Uint32Array(256)
  for(let i=0;i<pixels.length;i+=4)histogram[Math.round(.299*pixels[i]+.587*pixels[i+1]+.114*pixels[i+2])]++
  const pixelCount=canvas.width*canvas.height
  let low=0,high=255,cumulative=0
  for(let value=0;value<256;value++){cumulative+=histogram[value];if(cumulative>=pixelCount*.01){low=value;break}}
  cumulative=0
  for(let value=0;value<256;value++){cumulative+=histogram[value];if(cumulative>=pixelCount*.99){high=value;break}}
  if(mode==='enhance'){
    const range=Math.max(32,high-low)
    for(let i=0;i<pixels.length;i+=4){
      const luminance=.299*pixels[i]+.587*pixels[i+1]+.114*pixels[i+2]
      const adjusted=clamp(4+(luminance-low)*248/range,0,255)
      const scale=adjusted/Math.max(1,luminance)
      for(let c=0;c<3;c++)pixels[i+c]=clamp(Math.round(pixels[i+c]*scale),0,255)
    }
    ctx.putImageData(frame,0,0)
    const blurredCanvas=document.createElement('canvas');blurredCanvas.width=canvas.width;blurredCanvas.height=canvas.height
    const blurredContext=blurredCanvas.getContext('2d',{willReadFrequently:true})
    if(blurredContext){
      blurredContext.filter='blur(1.1px)'
      blurredContext.drawImage(canvas,0,0)
      blurredContext.filter='none'
      const blurred=blurredContext.getImageData(0,0,canvas.width,canvas.height).data
      const corrected=ctx.getImageData(0,0,canvas.width,canvas.height),output=corrected.data
      for(let i=0;i<output.length;i+=4)for(let c=0;c<3;c++){
        const difference=output[i+c]-blurred[i+c]
        output[i+c]=clamp(Math.round(output[i+c]+(Math.abs(difference)>4?difference*.38:0)),0,255)
      }
      frame.data.set(output)
      ctx.putImageData(corrected,0,0)
    }
    blurredCanvas.width=0;blurredCanvas.height=0
  }else{
    const scale=Math.min(1,64/Math.max(canvas.width,canvas.height))
    const lightWidth=Math.max(1,Math.round(canvas.width*scale)),lightHeight=Math.max(1,Math.round(canvas.height*scale))
    const lightCanvas=document.createElement('canvas');lightCanvas.width=lightWidth;lightCanvas.height=lightHeight
    const lightContext=lightCanvas.getContext('2d',{willReadFrequently:true})
    const smoothCanvas=document.createElement('canvas');smoothCanvas.width=canvas.width;smoothCanvas.height=canvas.height
    const smoothContext=smoothCanvas.getContext('2d',{willReadFrequently:true})
    if(!lightContext||!smoothContext)throw new Error('Unable to calculate smooth shadow correction.')
    lightContext.drawImage(canvas,0,0,lightWidth,lightHeight)
    const blurRadius=Math.max(2,Math.round(Math.min(lightWidth,lightHeight)*.055))
    lightContext.filter='blur('+blurRadius+'px)'
    lightContext.drawImage(lightCanvas,0,0)
    lightContext.filter='none'
    smoothContext.imageSmoothingEnabled=true;smoothContext.imageSmoothingQuality='high'
    smoothContext.drawImage(lightCanvas,0,0,canvas.width,canvas.height)
    const illumination=smoothContext.getImageData(0,0,canvas.width,canvas.height).data
    const target=clamp(Array.from(histogram).reduce((sum,count,value)=>sum+(value>=0?count*value:0),0)/Math.max(1,pixelCount),90,190)
    for(let i=0;i<pixels.length;i+=4){
      const local=.299*illumination[i]+.587*illumination[i+1]+.114*illumination[i+2]
      const gain=clamp(Math.pow(target/Math.max(35,local),.42),1,1.3)
      const pixelLuminance=.299*pixels[i]+.587*pixels[i+1]+.114*pixels[i+2]
      const shadowWeight=clamp((220-pixelLuminance)/100,0,1)
      const correction=1+(gain-1)*.78*shadowWeight
      for(let c=0;c<3;c++)pixels[i+c]=clamp(Math.round(pixels[i+c]*correction),0,255)
    }
    lightCanvas.width=0;lightCanvas.height=0;smoothCanvas.width=0;smoothCanvas.height=0
  }
  ctx.putImageData(frame,0,0)
  const result=canvas.toDataURL('image/png');canvas.width=0;canvas.height=0;return result
}

function solvePerspective(points: CropPoint[], width: number, height: number) {
  const destination = [{x:0,y:0},{x:width,y:0},{x:width,y:height},{x:0,y:height}]
  const matrix: number[][] = []
  for (let i = 0; i < 4; i++) {
    const {x,y} = destination[i], u = points[i].x, v = points[i].y
    matrix.push([x,y,1,0,0,0,-u*x,-u*y,u])
    matrix.push([0,0,0,x,y,1,-v*x,-v*y,v])
  }
  for (let column = 0; column < 8; column++) {
    let pivot = column
    for (let row = column + 1; row < 8; row++) if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row
    if (Math.abs(matrix[pivot][column]) < 1e-10) throw new Error('The selected corners are too close together. Adjust the four corners.')
    ;[matrix[column], matrix[pivot]] = [matrix[pivot], matrix[column]]
    const divisor = matrix[column][column]
    for (let j = column; j <= 8; j++) matrix[column][j] /= divisor
    for (let row = 0; row < 8; row++) {
      if (row === column) continue
      const factor = matrix[row][column]
      for (let j = column; j <= 8; j++) matrix[row][j] -= factor * matrix[column][j]
    }
  }
  return matrix.map(row => row[8])
}

async function perspectiveCorrect(dataUrl: string, points: CropPoint[], cardWidthMm: number, cardHeightMm: number) {
  const image = await loadImage(dataUrl)
  const source = document.createElement('canvas')
  source.width = image.naturalWidth; source.height = image.naturalHeight
  const sourceContext = source.getContext('2d', { willReadFrequently: true })
  if (!sourceContext) throw new Error('Unable to read the source image.')
  sourceContext.drawImage(image, 0, 0)
  const input = sourceContext.getImageData(0, 0, source.width, source.height)
  const width = mmPx(cardWidthMm), height = mmPx(cardHeightMm)
  const output = document.createElement('canvas')
  output.width = width; output.height = height
  const outputContext = output.getContext('2d')
  if (!outputContext) throw new Error('Unable to create the corrected card image.')
  const srcPoints = points.map(point => ({x:point.x * source.width,y:point.y * source.height}))
  const h = solvePerspective(srcPoints, width, height)
  const pixels = outputContext.createImageData(width, height)
  const data = pixels.data, src = input.data, sw = source.width, sh = source.height
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const denominator = h[6] * x + h[7] * y + 1
      const sx = (h[0] * x + h[1] * y + h[2]) / denominator
      const sy = (h[3] * x + h[4] * y + h[5]) / denominator
      const target = (y * width + x) * 4
      if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue
      const sampleX = clamp(sx, 0, sw - 1), sampleY = clamp(sy, 0, sh - 1)
      const x0 = Math.floor(sampleX), y0 = Math.floor(sampleY)
      const x1 = Math.min(x0 + 1, sw - 1), y1 = Math.min(y0 + 1, sh - 1)
      const dx = sampleX - x0, dy = sampleY - y0
      const a = (y0 * sw + x0) * 4, b = (y0 * sw + x1) * 4, c = (y1 * sw + x0) * 4, d = (y1 * sw + x1) * 4
      for (let channel = 0; channel < 4; channel++) {
        const top = src[a + channel] * (1 - dx) + src[b + channel] * dx
        const bottom = src[c + channel] * (1 - dx) + src[d + channel] * dx
        data[target + channel] = top * (1 - dy) + bottom * dy
      }
    }
  }
  outputContext.putImageData(pixels, 0, 0)
  source.width = 0; source.height = 0
  return output.toDataURL('image/png')
}

async function rotateImageDataUrl(dataUrl: string, degrees: number): Promise<string> {
  const image = await loadImage(dataUrl)
  const radians = degrees * Math.PI / 180
  const width = Math.max(1, Math.ceil(Math.abs(image.naturalWidth * Math.cos(radians)) + Math.abs(image.naturalHeight * Math.sin(radians))))
  const height = Math.max(1, Math.ceil(Math.abs(image.naturalWidth * Math.sin(radians)) + Math.abs(image.naturalHeight * Math.cos(radians))))
  const canvas = document.createElement('canvas')
  canvas.width = width; canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Unable to rotate the crop image.')
  context.translate(width / 2, height / 2)
  context.rotate(radians)
  context.drawImage(image, -image.naturalWidth / 2, -image.naturalHeight / 2)
  const result = canvas.toDataURL('image/png')
  canvas.width = 0; canvas.height = 0
  return result
}

async function detectTwoCardCorners(dataUrl: string): Promise<[CropPoint[], CropPoint[]]> {
  const imported = await import('@techstark/opencv-js')
  const moduleValue: any = (imported as any).default ?? imported
  const cv: any = moduleValue instanceof Promise ? await moduleValue : moduleValue.Mat ? moduleValue : await new Promise(resolve => { moduleValue.onRuntimeInitialized = () => resolve(moduleValue) })
  const image = await loadImage(dataUrl), source = document.createElement('canvas')
  const scale = Math.min(1, 1800 / Math.max(image.naturalWidth, image.naturalHeight))
  source.width = Math.max(1, Math.round(image.naturalWidth * scale)); source.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = source.getContext('2d'); if (!context) throw new Error('Unable to prepare image for card detection.')
  context.drawImage(image, 0, 0, source.width, source.height)
  const src = cv.imread(source), gray = new cv.Mat(), blurred = new cv.Mat(), edges = new cv.Mat(), contours = new cv.MatVector(), hierarchy = new cv.Mat()
  try {
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY); cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0); cv.Canny(blurred, edges, 35, 120)
    const kernel = cv.Mat.ones(3, 3, cv.CV_8U); try { cv.dilate(edges, edges, kernel) } finally { kernel.delete() }
    cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)
    const candidates: Array<{ points: CropPoint[]; area: number; cx: number; cy: number }> = []
    for (let i = 0; i < contours.size(); i++) {
      const contour = contours.get(i), perimeter = cv.arcLength(contour, true), approx = new cv.Mat(), area = Math.abs(cv.contourArea(contour))
      cv.approxPolyDP(contour, approx, .02 * perimeter, true)
      const bounds = cv.boundingRect(approx)
      const aspect = bounds.height ? bounds.width / bounds.height : 0
      if (approx.rows === 4 && area > source.width * source.height * .018 && area < source.width * source.height * .85 && aspect > .4 && aspect < 2.5 && cv.isContourConvex(approx)) {
        const raw: CropPoint[] = []
        for (let j = 0; j < 4; j++) raw.push({ x: approx.data32S[j * 2] / source.width, y: approx.data32S[j * 2 + 1] / source.height })
        const sums = raw.map(p => p.x + p.y), diffs = raw.map(p => p.x - p.y)
        const points = [raw[sums.indexOf(Math.min(...sums))], raw[diffs.indexOf(Math.max(...diffs))], raw[sums.indexOf(Math.max(...sums))], raw[diffs.indexOf(Math.min(...diffs))]]
        const cx = points.reduce((v, p) => v + p.x, 0) / 4, cy = points.reduce((v, p) => v + p.y, 0) / 4
        if (!candidates.some(item => Math.hypot(item.cx - cx, item.cy - cy) < .07)) candidates.push({ points, area, cx, cy })
      }
      approx.delete(); contour.delete()
    }
    candidates.sort((a, b) => b.area - a.area)
    if (candidates.length < 2) throw new Error('Could not confidently find two separate card outlines. Adjust each crop manually or use the single-side crop.')
    const chosen = candidates.slice(0, 2).sort((a, b) => (a.cy - b.cy) || (a.cx - b.cx))
    return [chosen[0].points, chosen[1].points]
  } finally { src.delete(); gray.delete(); blurred.delete(); edges.delete(); contours.delete(); hierarchy.delete(); source.width = 0; source.height = 0 }
}

function DualSideCropDialog({ source, cardWidthMm, cardHeightMm, onCancel, onApply }: { source: { dataUrl: string; name: string }; cardWidthMm: number; cardHeightMm: number; onCancel: () => void; onApply: (front: string, back: string) => void }) {
  const initial = [{ x: .03, y: .03 }, { x: .47, y: .03 }, { x: .47, y: .97 }, { x: .03, y: .97 }]
  const [frontPoints, setFrontPoints] = useState<CropPoint[]>(initial)
  const [backPoints, setBackPoints] = useState<CropPoint[]>([{ x: .53, y: .03 }, { x: .97, y: .03 }, { x: .97, y: .97 }, { x: .53, y: .97 }])
  const [activeSide, setActiveSide] = useState<'front' | 'back'>('front')
  const [imageRatio, setImageRatio] = useState(1.5)
  const [working, setWorking] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [error, setError] = useState('')
  const activePoint = useRef<number | null>(null)
  useEffect(() => { const image = new Image(); image.onload = () => setImageRatio(image.naturalWidth / image.naturalHeight); image.src = source.dataUrl }, [source.dataUrl])
  const points = activeSide === 'front' ? frontPoints : backPoints
  const setPoints = activeSide === 'front' ? setFrontPoints : setBackPoints
  const movePoint = (event: PointerEvent<SVGSVGElement>) => {
    if (activePoint.current === null) return
    const rect = event.currentTarget.getBoundingClientRect()
    const next = { x: clamp((event.clientX - rect.left) / rect.width, 0, 1), y: clamp((event.clientY - rect.top) / rect.height, 0, 1) }
    setPoints(current => current.map((point, index) => index === activePoint.current ? next : point))
  }
  const autoDetect = async () => {
    setDetecting(true); setError('')
    try { const [front, back] = await detectTwoCardCorners(source.dataUrl); setFrontPoints(front); setBackPoints(back); setStatusMessage('Two card outlines detected. Check the front/back assignment before applying.') }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Automatic two-card detection failed.') }
    finally { setDetecting(false) }
  }
  const [statusMessage, setStatusMessage] = useState('')
  const apply = async () => {
    setWorking(true); setError('')
    try {
      const [front, back] = await Promise.all([perspectiveCorrect(source.dataUrl, frontPoints, cardWidthMm, cardHeightMm), perspectiveCorrect(source.dataUrl, backPoints, cardWidthMm, cardHeightMm)])
      onApply(front, back)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to apply both card crops.') }
    finally { setWorking(false) }
  }
  return <div className="idcard-crop-backdrop" role="dialog" aria-modal="true" aria-label="Crop front and back from one file">
    <section className="idcard-crop-dialog">
      <header><div><strong>Extract front and back</strong><small>{source.name} · Set two independent crops. Each is straightened to {cardWidthMm} × {cardHeightMm} mm.</small></div><button onClick={onCancel} disabled={working}>Close</button></header>
      <div className="idcard-dual-tabs"><button className={activeSide === 'front' ? 'active' : ''} onClick={() => setActiveSide('front')}>Front crop</button><button className={activeSide === 'back' ? 'active' : ''} onClick={() => setActiveSide('back')}>Back crop</button></div>
      <div className="idcard-crop-stage" style={{ aspectRatio: String(imageRatio) }}>
        <img src={source.dataUrl} draggable={false}/>
        <svg viewBox="0 0 1 1" preserveAspectRatio="none" onPointerMove={movePoint} onPointerUp={() => { activePoint.current = null }} onPointerCancel={() => { activePoint.current = null }}>
          <polygon points={frontPoints.map(point => point.x + ',' + point.y).join(' ')} className="idcard-front-crop"/>
          <polygon points={backPoints.map(point => point.x + ',' + point.y).join(' ')} className="idcard-back-crop"/>
          {points.map((point, index) => <circle key={index} cx={point.x} cy={point.y} r=".025" onPointerDown={event => { activePoint.current = index; event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId) }}/>)}
        </svg>
      </div>
      {statusMessage && <p className="idcard-crop-hint">{statusMessage}</p>}
      {error && <p className="idcard-crop-error">{error}</p>}
      <footer><button onClick={() => void autoDetect()} disabled={working || detecting}>{detecting ? 'Detecting…' : 'Auto detect both cards'}</button><button onClick={() => setPoints(activeSide === 'front' ? initial : [{ x: .53, y: .03 }, { x: .97, y: .03 }, { x: .97, y: .97 }, { x: .53, y: .97 }])} disabled={working || detecting}>Reset selected crop</button><span>Editing {activeSide}. Drag its four handles independently.</span><button onClick={() => void apply()} disabled={working || detecting}>{working ? 'Applying…' : 'Apply front + back'}</button></footer>
    </section>
  </div>
}

function PerspectiveCropDialog({ side, cardWidthMm, cardHeightMm, onCancel, onApply }: { side: Side; cardWidthMm: number; cardHeightMm: number; onCancel: () => void; onApply: (dataUrl: string) => void }) {
  const [points, setPoints] = useState<CropPoint[]>([{x:.04,y:.04},{x:.96,y:.04},{x:.96,y:.96},{x:.04,y:.96}])
  const [sourceDataUrl, setSourceDataUrl] = useState(side.dataUrl)
  useEffect(() => {
    let cancelled = false
    const initializeSource = async () => {
      try {
        const source = side.rotation ? await rotateImageDataUrl(side.dataUrl, side.rotation) : side.dataUrl
        if (!cancelled) setSourceDataUrl(source)
      } catch (reason) {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Unable to prepare the rotated crop image.')
      }
    }
    void initializeSource()
    return () => { cancelled = true }
  }, [side.dataUrl, side.rotation])
  const [imageRatio, setImageRatio] = useState(1.5)
  const [working, setWorking] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [error, setError] = useState('')
  const [detecting, setDetecting] = useState(false)
  const activePoint = useRef<number | null>(null)
  useEffect(() => { const image = new Image(); image.onload = () => setImageRatio(image.naturalWidth / image.naturalHeight); image.src = sourceDataUrl }, [sourceDataUrl])
  const rotateSource = async (degrees: 90 | -90) => {
    setRotating(true); setError('')
    try {
      setSourceDataUrl(await rotateImageDataUrl(sourceDataUrl, degrees))
      setPoints([{x:.04,y:.04},{x:.96,y:.04},{x:.96,y:.96},{x:.04,y:.96}])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Image rotation failed.')
    } finally { setRotating(false) }
  }
  const movePoint = (event: PointerEvent<SVGSVGElement>) => {
    if (activePoint.current === null) return
    const rect = event.currentTarget.getBoundingClientRect()
    const next = {x:clamp((event.clientX - rect.left) / rect.width, 0, 1),y:clamp((event.clientY - rect.top) / rect.height, 0, 1)}
    setPoints(current => current.map((point,index) => index === activePoint.current ? next : point))
  }
  const autoDetect = async () => { setDetecting(true); setError(''); try { setPoints(await detectCardCorners(sourceDataUrl)) } catch (reason) { setError(reason instanceof Error ? reason.message : 'Automatic edge detection failed.') } finally { setDetecting(false) } }
  const apply = async () => {
    setWorking(true); setError('')
    try { onApply(await perspectiveCorrect(sourceDataUrl, points, cardWidthMm, cardHeightMm)) }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Perspective correction failed.') }
    finally { setWorking(false) }
  }
  return <div className="idcard-crop-backdrop" role="dialog" aria-modal="true" aria-label="Perspective crop">
    <section className="idcard-crop-dialog">
      <header><div><strong>Perspective crop</strong><small>Drag each corner onto the card edges. The result is straightened to {cardWidthMm} × {cardHeightMm} mm.</small></div><button onClick={onCancel} disabled={working}>Close</button></header>
      <div className="idcard-crop-stage" style={{aspectRatio:String(imageRatio)}}>
        <img src={sourceDataUrl} draggable={false}/>
        <svg viewBox="0 0 1 1" preserveAspectRatio="none" onPointerMove={movePoint} onPointerUp={()=>{activePoint.current=null}} onPointerCancel={()=>{activePoint.current=null}}>
          <polygon points={points.map(point=>point.x+','+point.y).join(' ')} />
          {points.map((point,index)=><circle key={index} cx={point.x} cy={point.y} r=".025" onPointerDown={event=>{activePoint.current=index;event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId)}}/>)}
        </svg>
      </div>
      {error&&<p className="idcard-crop-error">{error}</p>}
      <footer><button onClick={()=>void rotateSource(-90)} disabled={working||detecting||rotating}>Rotate left 90°</button><button onClick={()=>void rotateSource(90)} disabled={working||detecting||rotating}>Rotate right 90°</button><button onClick={()=>void autoDetect()} disabled={working||detecting||rotating}>{detecting?'Detecting…':'Auto detect edges'}</button><button onClick={()=>setPoints([{x:.04,y:.04},{x:.96,y:.04},{x:.96,y:.96},{x:.04,y:.96}])} disabled={working||detecting||rotating}>Reset corners</button><span>Drag the four blue handles independently.</span><button onClick={()=>void apply()} disabled={working||detecting||rotating}>{working?'Correcting…':'Apply perspective crop'}</button></footer>
    </section>
  </div>
}

export function IDCardStudio({ photos, settingsByPhoto, cropAppliedByPhoto, cloneStrokesByPhoto, onClose }: { photos: Photo[]; settingsByPhoto: Record<number, AdjustmentSettings>; cropAppliedByPhoto: Record<number, CropApplied | null>; cloneStrokesByPhoto: Record<number, CloneStampStroke[]>; onClose: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const sideInputRef = useRef<HTMLInputElement>(null)
  const dualSideInputRef = useRef<HTMLInputElement>(null)
  const folderRef = useRef<HTMLInputElement>(null)
  const csvRef = useRef<HTMLInputElement>(null)
  const logoRef = useRef<HTMLInputElement>(null)
  const projectRef = useRef<HTMLInputElement>(null)
  const [cards, setCards] = useState<Card[]>([emptyCard()])
  const [selectedId, setSelectedId] = useState(cards[0].id)
  const [undoStack, setUndoStack] = useState<Card[][]>([])
  const [redoStack, setRedoStack] = useState<Card[][]>([])
  const previousCardsRef = useRef(cards)
  const importedMainPhotoIdsRef = useRef<Set<number>>(new Set())
  const [activeSide, setActiveSide] = useState<'front' | 'back'>('front')
  const [whitePointPicking, setWhitePointPicking] = useState(false)
  const [activePanel, setActivePanel] = useState<'cards' | 'layout' | 'design' | 'print'>('cards')
  const [paper, setPaper] = useState<Paper>('a4')
  const [cardPreset, setCardPreset] = useState<'standard'|'cr80'|'custom'>('standard')
  const [cardWidth, setCardWidth] = useState(84)
  const [cardHeight, setCardHeight] = useState(56)
  const [orientation, setOrientation] = useState<'portrait' | 'landscape'>('portrait')
  const [mode, setMode] = useState<Mode>('front')
  const [gap, setGap] = useState(4)
  const [margin, setMargin] = useState(5)
  const [arrayOffsetX, setArrayOffsetX] = useState(0)
  const [arrayOffsetY, setArrayOffsetY] = useState(0)
  const sheetDragRef = useRef<{ clientX: number; clientY: number; offsetX: number; offsetY: number } | null>(null)
  const [cutMarks, setCutMarks] = useState(true)
  const [page, setPage] = useState(0)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('Import card images or PDFs to begin.')
  const [profile, setProfile] = useState<Profile>({ name: 'Default printer', flip: 'longEdge', mirrorX: false, mirrorY: false, rotate: 0, scale: 1, offsetX: 0, offsetY: 0, paper: 'a4' })
  const [profiles, setProfiles] = useState<Profile[]>(() => { try { return JSON.parse(localStorage.getItem('polaroid-idcard-profiles') || '[]') } catch { return [] } })
  const [designerText, setDesignerText] = useState('Name')
  const [designerSize, setDesignerSize] = useState(4)
  const [designerColor, setDesignerColor] = useState('#111111')
  const [csvMap, setCsvMap] = useState<Array<{ filename: string; name: string; quantity: number }>>([])
  const [missingFiles, setMissingFiles] = useState<string[]>([])
  const [barcodeText, setBarcodeText] = useState('')
  const [projectName, setProjectName] = useState('Untitled ID card project')
  const [showCalibration, setShowCalibration] = useState(false)
  const [showPerspectiveCrop, setShowPerspectiveCrop] = useState(false)
  const [dualCropSource, setDualCropSource] = useState<{ dataUrl: string; name: string } | null>(null)
  const [bleedPreviewUrl, setBleedPreviewUrl] = useState('')
  const [recentJobs, setRecentJobs] = useState<Array<{ id: string; date: string; format: string; mode: Mode; paper: Paper; copies: number; pages: number }>>(() => { try { return JSON.parse(localStorage.getItem('polaroid-idcard-recent-jobs') || '[]') } catch { return [] } })
  useEffect(() => {
    const pendingPhotos = photos.filter(photo => !importedMainPhotoIdsRef.current.has(photo.id))
    if (!pendingPhotos.length) return
    let cancelled = false
    const importMainScreenPhotos = async () => {
      const additions: Card[] = []
      const failedNames: string[] = []
      for (const photo of pendingPhotos) {
        try {
          const image = new Image()
          image.decoding = 'async'
          await new Promise<void>((resolve, reject) => {
            image.onload = () => resolve()
            image.onerror = () => reject(new Error('Unable to load ' + photo.name))
            image.src = photo.url
          })
          const processed = await renderProcessedImageAsync(
            image,
            settingsByPhoto[photo.id] ?? NEUTRAL_SETTINGS,
            { channel: 'export' },
          )
          const appliedCrop = cropAppliedByPhoto[photo.id] ?? null
          const cropped = appliedCrop ? createCroppedCanvas(processed, appliedCrop) : processed
          const cloneStrokes = cloneStrokesByPhoto[photo.id] ?? []
          if (cloneStrokes.length) applyCloneStampStrokes(cropped, cloneStrokes)
          const dataUrl = cropped.toDataURL('image/png')
          if (cropped !== processed) {
            cropped.width = 0
            cropped.height = 0
          }
          processed.width = 0
          processed.height = 0
          const card = emptyCard()
          card.name = photo.name
          card.front = { dataUrl, name: photo.name, zoom: 1, rotation: 0, panX: 0, panY: 0 }
          additions.push(card)
          importedMainPhotoIdsRef.current.add(photo.id)
        } catch {
          failedNames.push(photo.name)
        }
      }
      if (cancelled || !additions.length) {
        if (!cancelled && failedNames.length) setStatus('Unable to import main-screen photos: ' + failedNames.slice(0, 5).join(', '))
        return
      }
      setCards(current => current.length === 1 && !current[0].front && !current[0].back ? additions : [...current, ...additions])
      setSelectedId(additions[0].id)
      setStatus('Imported ' + additions.length + ' main-screen photo(s) with their individual adjustments.' + (failedNames.length ? ' Failed: ' + failedNames.slice(0, 5).join(', ') : ''))
    }
    void importMainScreenPhotos()
    return () => { cancelled = true }
  }, [photos, settingsByPhoto, cropAppliedByPhoto, cloneStrokesByPhoto])

  useEffect(() => {
    if (previousCardsRef.current === cards) return
    const previous = previousCardsRef.current
    previousCardsRef.current = cards
    setUndoStack(current => [...current, previous].slice(-30))
    setRedoStack([])
  }, [cards])

  const undoCards = () => {
    const previous = undoStack[undoStack.length - 1]
    if (!previous) return
    setUndoStack(current => current.slice(0, -1))
    setRedoStack(current => [...current, cards].slice(-30))
    previousCardsRef.current = previous
    setCards(previous)
    setSelectedId(previous.some(card => card.id === selectedId) ? selectedId : previous[0]?.id ?? '')
  }
  const redoCards = () => {
    const next = redoStack[redoStack.length - 1]
    if (!next) return
    setRedoStack(current => current.slice(0, -1))
    setUndoStack(current => [...current, cards].slice(-30))
    previousCardsRef.current = next
    setCards(next)
    setSelectedId(next.some(card => card.id === selectedId) ? selectedId : next[0]?.id ?? '')
  }

  const selected = cards.find(card => card.id === selectedId) ?? cards[0]
  useEffect(() => {
    let cancelled = false
    const side = selected?.[activeSide]
    if (!side || !(side.bleedMm ?? 0)) { setBleedPreviewUrl(''); return }
    void makeCardCanvas(selected, activeSide, profile, cardWidth, cardHeight).then(canvas => {
      const url = canvas.toDataURL('image/png')
      canvas.width = 0; canvas.height = 0
      if (!cancelled) setBleedPreviewUrl(url)
    }).catch(() => { if (!cancelled) setBleedPreviewUrl('') })
    return () => { cancelled = true }
  }, [selected, activeSide, profile, cardWidth, cardHeight])
  const selectedDesign = selected ? (activeSide === 'front' ? selected.frontDesign : selected.backDesign) : emptyDesign()
  const updateDesign = (patch: Partial<CardDesign>) => { if (!selected) return; const key = activeSide === 'front' ? 'frontDesign' : 'backDesign'; updateCard(selected.id,{[key]:{...selectedDesign,...patch}} as Partial<Card>) }
  useEffect(() => { setBarcodeText(selectedDesign.barcodeText ?? '') }, [selectedId, activeSide, selectedDesign.barcodeText])
  const layout = useMemo(() => {
    const total = cards.reduce((sum, card) => sum + card.quantity, 0)
    return cardPositions(paper, orientation, total, mode, gap, margin, cardWidth, cardHeight)
  }, [cards, paper, orientation, mode, gap, margin, cardWidth, cardHeight])
  const updateCard = (id: string, patch: Partial<Card>) => setCards(current => current.map(card => card.id === id ? { ...card, ...patch } : card))
  const sheetCards = cards.flatMap(card => Array.from({ length: card.quantity }, () => card))
  const sheetIndex = mode === 'duplex' ? Math.floor(page / 2) : page
  const visibleSheetCards = sheetCards.slice(sheetIndex * layout.capacity, (sheetIndex + 1) * layout.capacity)
  const sheetPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    sheetDragRef.current = { clientX: event.clientX, clientY: event.clientY, offsetX: arrayOffsetX, offsetY: arrayOffsetY }
  }
  const sheetPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const drag = sheetDragRef.current
    if (!drag) return
    const bounds = event.currentTarget.getBoundingClientRect()
    const scale = Math.min(bounds.width / (layout.sw + 18), bounds.height / (layout.sh + 18))
    if (!scale) return
    const right = layout.positions.length ? Math.max(...layout.positions.map(pos => pos.x + layout.cardW)) : layout.sw
    const bottom = layout.positions.length ? Math.max(...layout.positions.map(pos => pos.y + layout.placedHeight)) : layout.sh
    const dx = (event.clientX - drag.clientX) / scale
    const dy = (event.clientY - drag.clientY) / scale
    setArrayOffsetX(clamp(drag.offsetX + dx, -margin, Math.max(-margin, layout.sw - right)))
    setArrayOffsetY(clamp(drag.offsetY + dy, -margin, Math.max(-margin, layout.sh - bottom)))
  }
  const sheetPointerUp = () => { sheetDragRef.current = null }
  const updateSide = (side: 'front' | 'back', patch: Partial<Side>) => {
    if (!selected) return
    const current = selected[side]
    if (!current) return
    updateCard(selected.id, { [side]: { ...current, ...patch } } as Partial<Card>)
  }

  const importFiles = async (files: File[]) => {
    if (!files.length) return
    setBusy(true)
    try {
      const additions: Card[] = []
      for (const file of files) {
        if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
          const pages = await pdfPages(file)
          for (let i = 0; i < pages.length; i += 2) {
            const mapping = csvMap.find(row => row.filename.toLowerCase() === file.name.toLowerCase()); const card = emptyCard(); card.name = mapping?.name ?? (file.name + (pages.length > 2 ? ' · ' + (Math.floor(i / 2) + 1) : '')); card.quantity = mapping?.quantity ?? 1
            card.front = { ...pages[i], zoom: 1, rotation: 0, panX: 0, panY: 0 }
            if (pages[i + 1]) card.back = { ...pages[i + 1], zoom: 1, rotation: 0, panX: 0, panY: 0 }
            additions.push(card)
          }
        } else if (file.type.startsWith('image/')) {
          const dataUrl = await fileDataUrl(file)
          const mapping = csvMap.find(row => row.filename.toLowerCase() === file.name.toLowerCase()); const card = emptyCard(); card.name = mapping?.name ?? file.name; card.quantity = mapping?.quantity ?? 1
          card[activeSide] = { dataUrl, name: file.name, zoom: 1, rotation: 0, panX: 0, panY: 0 }
          additions.push(card)
        }
      }
      if (!additions.length) throw new Error('Choose JPG, PNG, WebP or PDF files.')
      setCards(current => current.length === 1 && !current[0].front && !current[0].back ? additions : [...current, ...additions])
      setSelectedId(additions[0].id); const missing = csvMap.filter(row => { const target = row.filename.toLowerCase(); const alreadyAdded = cards.some(card => [card.front?.name, card.back?.name].some(name => { const value = (name ?? '').toLowerCase(); return value === target || value.startsWith(target + ' · page') })); return !alreadyAdded && !files.some(file => file.name.toLowerCase() === target) }).map(row => row.filename); setMissingFiles(missing); setStatus('Imported ' + additions.length + ' card record(s).' + (missing.length ? ' Missing files: ' + missing.slice(0, 5).join(', ') : ''))
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Import failed.') }
    finally { setBusy(false) }
  }

  const assignToSelectedSide = async (file?: File) => {
    if (!file || !selected) return
    setBusy(true)
    try {
      if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
        const pages = await pdfPages(file)
        if (pages.length === 1) updateCard(selected.id, { [activeSide]: { ...pages[0], zoom: 1, rotation: 0, panX: 0, panY: 0 } } as Partial<Card>)
        else updateCard(selected.id, { front: { ...pages[0], zoom: 1, rotation: 0, panX: 0, panY: 0 }, back: { ...pages[1], zoom: 1, rotation: 0, panX: 0, panY: 0 } })
      } else {
        const dataUrl = await fileDataUrl(file)
        updateCard(selected.id, { [activeSide]: { dataUrl, name: file.name, zoom: 1, rotation: 0, panX: 0, panY: 0 } } as Partial<Card>)
      }
      setMissingFiles(current => current.filter(name => name.toLowerCase() !== file.name.toLowerCase()))
      setStatus('Assigned ' + file.name + ' to card ' + selected.name)
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Unable to assign file.') }
    finally { setBusy(false) }
  }

  const importBothSidesFromFile = async (file?: File) => {
    if (!file || !selected) return
    setBusy(true); setStatus('Preparing source for front/back extraction…')
    try {
      let source: { dataUrl: string; name: string }
      if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
        const pages = await pdfPages(file)
        if (!pages.length) throw new Error('The PDF does not contain a readable page.')
        source = pages[0]
        if (pages.length > 1) setStatus('Using page 1 of ' + pages.length + '. Import another page separately if it also contains a card pair.')
      } else if (file.type.startsWith('image/')) {
        source = { dataUrl: await fileDataUrl(file), name: file.name }
      } else throw new Error('Choose an image or PDF file.')
      setDualCropSource(source)
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Unable to open source file.') }
    finally { setBusy(false) }
  }

  const onFiles = (event: ChangeEvent<HTMLInputElement>) => { void importFiles(Array.from(event.target.files ?? [])); event.target.value = '' }
  const updateQuantity = (value: number) => { if (selected) updateCard(selected.id, { quantity: clamp(Math.round(value || 1), 1, 500) }) }
  const addTextLayer = () => {
    if (!selected) return
    const layer: TextLayer = { id: makeId(), text: designerText, x: 5, y: 8 + selectedDesign.textLayers.length * 6, size: designerSize, color: designerColor, bold: false }
    updateDesign({ textLayers: [...selectedDesign.textLayers, layer] })
  }
  const importLogo = async (file?: File) => { if (file && selected) updateDesign({ logo: await fileDataUrl(file) }) }
  const enhanceActiveSide = async (kind:'enhance'|'shadows') => { if(!selected?.[activeSide]) return; setBusy(true); try { const dataUrl=await enhanceSideImage(selected[activeSide]!,kind); updateSide(activeSide,{dataUrl}); setStatus(kind==='enhance'?'Auto enhancement applied to '+activeSide+'.':'Shadow reduction applied to '+activeSide+'.') } catch(error) { setStatus(error instanceof Error?error.message:'Image enhancement failed.') } finally { setBusy(false) } }

  const applyWhitePoint = (event: { currentTarget: HTMLImageElement; clientX: number; clientY: number }) => {
    if (!whitePointPicking || !selected?.[activeSide]) return
    const image = event.currentTarget, rect = image.getBoundingClientRect()
    const scale = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight)
    const renderedWidth = image.naturalWidth * scale, renderedHeight = image.naturalHeight * scale
    const imageX = Math.floor((event.clientX - rect.left - (rect.width - renderedWidth) / 2) / scale)
    const imageY = Math.floor((event.clientY - rect.top - (rect.height - renderedHeight) / 2) / scale)
    if (imageX < 0 || imageY < 0 || imageX >= image.naturalWidth || imageY >= image.naturalHeight) return
    const sampleCanvas = document.createElement('canvas'); sampleCanvas.width = image.naturalWidth; sampleCanvas.height = image.naturalHeight
    const sampleContext = sampleCanvas.getContext('2d', { willReadFrequently: true })
    if (!sampleContext) return
    sampleContext.drawImage(image, 0, 0)
    const left = clamp(imageX - 2, 0, Math.max(0, image.naturalWidth - 5)), top = clamp(imageY - 2, 0, Math.max(0, image.naturalHeight - 5))
    const sample = sampleContext.getImageData(left, top, Math.min(5, image.naturalWidth), Math.min(5, image.naturalHeight)).data
    const average = [0, 0, 0]; let count = 0
    for (let i = 0; i < sample.length; i += 4) { for (let channel = 0; channel < 3; channel++) average[channel] += sample[i + channel]; count++ }
    for (let channel = 0; channel < 3; channel++) average[channel] /= Math.max(1, count)
    if (Math.min(...average) < 16) { setStatus('Choose a lighter grey or off-white area for the white point.'); sampleCanvas.width = 0; sampleCanvas.height = 0; return }
    const frame = sampleContext.getImageData(0, 0, image.naturalWidth, image.naturalHeight), pixels = frame.data
    for (let i = 0; i < pixels.length; i += 4) for (let channel = 0; channel < 3; channel++) pixels[i + channel] = clamp(Math.round(pixels[i + channel] * 255 / average[channel]), 0, 255)
    sampleContext.putImageData(frame, 0, 0)
    const dataUrl = sampleCanvas.toDataURL('image/png'); sampleCanvas.width = 0; sampleCanvas.height = 0
    updateSide(activeSide, { dataUrl }); setWhitePointPicking(false); setStatus('White point applied to ' + activeSide + ' side.')
  }

  const generatePages = async (): Promise<{ pages: HTMLCanvasElement[]; width: number; height: number }> => {
    if (missingFiles.length) throw new Error('Missing files from CSV list: ' + missingFiles.slice(0, 10).join(', '))
    if (!layout.capacity) throw new Error('The selected card size does not fit this paper with the selected margins and orientation.')
    if (layout.pages > 200) throw new Error('This job would create more than 200 sheets. Reduce quantities.')
    const bleedSides = mode === 'front' ? ['front'] as const : mode === 'back' ? ['back'] as const : ['front', 'back'] as const
    const maxBleed = Math.max(0, ...cards.flatMap(card => bleedSides.map(side => card[side]?.bleedMm ?? 0)))
    if (maxBleed > margin) throw new Error('Page margin must be at least as large as the maximum bleed (' + maxBleed.toFixed(1) + ' mm).')
    if (maxBleed * 2 > gap) throw new Error('Card gap must be at least twice the maximum bleed (' + (maxBleed * 2).toFixed(1) + ' mm) to prevent neighboring bleed areas from overlapping.')
    const expanded = cards.flatMap(card => Array.from({ length: card.quantity }, () => card))
    const widthMm = layout.sw, heightMm = layout.sh
    const output: HTMLCanvasElement[] = []
    for (let pageIndex = 0; pageIndex < layout.pages; pageIndex++) {
      const canvas = document.createElement('canvas'); canvas.width = mmPx(widthMm); canvas.height = mmPx(heightMm)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Unable to render output page.')
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
      const batch = expanded.slice(pageIndex * layout.capacity, (pageIndex + 1) * layout.capacity)
      for (let i = 0; i < batch.length; i++) {
        const card = batch[i], pos = layout.positions[i]
        const x = mmPx(pos.x + arrayOffsetX + (mode === 'back' ? profile.offsetX : 0)), y = mmPx(pos.y + arrayOffsetY + (mode === 'back' ? profile.offsetY : 0)), w = mmPx(layout.placedWidth), h = mmPx(layout.placedHeight)
        if (mode === 'front' || mode === 'duplex' || mode === 'side') {
          const front = await makeCardCanvas(card, 'front', profile, cardWidth, cardHeight)
          if (layout.sideRotated) { ctx.save(); ctx.translate(x + w / 2, y + h / 2); ctx.rotate(Math.PI / 2); ctx.drawImage(front, -front.width / 2, -front.height / 2); ctx.restore() }
          else ctx.drawImage(front, x - (front.width - mmPx(cardWidth)) / 2, y - (front.height - mmPx(cardHeight)) / 2)
          front.width = 0; front.height = 0
        }
        if (mode === 'back' || mode === 'side') {
          const back = await makeCardCanvas(card, 'back', profile, cardWidth, cardHeight)
          if (layout.sideRotated) { const bx = x + w + mmPx(gap); ctx.save(); ctx.translate(bx + w / 2, y + h / 2); ctx.rotate(Math.PI / 2); ctx.drawImage(back, -back.width / 2, -back.height / 2); ctx.restore() }
          else if (mode === 'side') ctx.drawImage(back, x + w + mmPx(gap) - (back.width - mmPx(cardWidth)) / 2, y - (back.height - mmPx(cardHeight)) / 2)
          else ctx.drawImage(back, x - (back.width - mmPx(cardWidth)) / 2, y - (back.height - mmPx(cardHeight)) / 2)
          back.width = 0; back.height = 0
        }
        if (cutMarks) {
          ctx.strokeStyle = '#333'; ctx.lineWidth = 1
          const right = mode === 'side' ? x + 2 * w + mmPx(gap) : x + w
          for (const [cx, cy, dx, dy] of [[x,y,-1,0],[x,y,0,-1],[right,y,1,0],[right,y,0,-1],[x,y+h,-1,0],[x,y+h,0,1],[right,y+h,1,0],[right,y+h,0,1]]) {
            ctx.beginPath(); ctx.moveTo(cx + dx * mmPx(1), cy + dy * mmPx(1)); ctx.lineTo(cx + dx * mmPx(3), cy + dy * mmPx(3)); ctx.stroke()
          }
        }
      }
      output.push(canvas)
    }
    if (mode === 'duplex') {
      const frontPages = output.slice()
      const backPages: HTMLCanvasElement[] = []
      for (let pageIndex = 0; pageIndex < layout.pages; pageIndex++) {
        const backCanvas = document.createElement('canvas'); backCanvas.width = mmPx(widthMm); backCanvas.height = mmPx(heightMm)
        const ctx = backCanvas.getContext('2d'); if (!ctx) throw new Error('Unable to render duplex back page.')
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, backCanvas.width, backCanvas.height)
        const batch = expanded.slice(pageIndex * layout.capacity, (pageIndex + 1) * layout.capacity)
        for (let i = 0; i < batch.length; i++) {
          const card = batch[i], pos = layout.positions[i]
          const x = mmPx(pos.x + arrayOffsetX + profile.offsetX), y = mmPx(pos.y + arrayOffsetY + profile.offsetY)
          const back = await makeCardCanvas(card, 'back', profile, cardWidth, cardHeight)
          ctx.drawImage(back, x - (back.width - mmPx(cardWidth)) / 2, y - (back.height - mmPx(cardHeight)) / 2); back.width = 0; back.height = 0
          if (cutMarks) {
            const right = x + mmPx(cardWidth), bottom = y + mmPx(cardHeight)
            ctx.strokeStyle = '#333'; ctx.lineWidth = 1
            for (const [cx, cy, dx, dy] of [[x,y,-1,0],[x,y,0,-1],[right,y,1,0],[right,y,0,-1],[x,bottom,-1,0],[x,bottom,0,1],[right,bottom,1,0],[right,bottom,0,1]]) {
              ctx.beginPath(); ctx.moveTo(cx + dx * mmPx(1), cy + dy * mmPx(1)); ctx.lineTo(cx + dx * mmPx(3), cy + dy * mmPx(3)); ctx.stroke()
            }
          }
        }
        backPages.push(backCanvas)
      }
      output.length = 0
      for (let index = 0; index < frontPages.length; index++) output.push(frontPages[index], backPages[index])
    }
    return { pages: output, width: widthMm, height: heightMm }
  }

  const savePdf = async () => {
    setBusy(true); setStatus('Building print-ready PDF…')
    try {
      const result = await generatePages()
      const pdf = await PDFDocument.create()
      for (const canvas of result.pages) {
        const png = await pdf.embedPng(await canvasBuffer(canvas))
        const page = pdf.addPage([result.width * 72 / 25.4, result.height * 72 / 25.4])
        page.drawImage(png, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() })
        canvas.width = 0; canvas.height = 0
      }
      const bytes = await pdf.save()
      const blob = new Blob([new Uint8Array(bytes).buffer], { type: 'application/pdf' })
      const url = URL.createObjectURL(blob); const anchor = document.createElement('a')
      anchor.href = url; anchor.download = 'id-card-sheets.pdf'; anchor.click(); URL.revokeObjectURL(url)
      recordRecentJob('PDF'); setStatus('PDF exported at 300 DPI with exact sheet dimensions.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'PDF export failed.') }
    finally { setBusy(false) }
  }

  const savePng = async () => {
    setBusy(true)
    try {
      const result = await generatePages()
      result.pages.forEach((canvas, index) => { const anchor = document.createElement('a'); anchor.href = canvas.toDataURL('image/png'); anchor.download = 'id-card-sheet-' + (index + 1) + '.png'; anchor.click(); canvas.width = 0; canvas.height = 0 })
      recordRecentJob('PNG'); setStatus('PNG sheet export complete.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'PNG export failed.') }
    finally { setBusy(false) }
  }

  const printSheets = async () => {
    const bridge = getBridge()
    if (!bridge?.openPrintPreview) { setStatus('Print preview is available in the desktop app.'); return }
    setBusy(true)
    try {
      const result = await generatePages()
      const pages: SheetPagePayload[] = []
      for (const canvas of result.pages) {
        const buffer = await canvasBuffer(canvas)
        pages.push({ width: canvas.width, height: canvas.height, images: [{ buffer, x: 0, y: 0, width: canvas.width, height: canvas.height }], lines: [] })
        canvas.width = 0; canvas.height = 0
      }
      const opened = await bridge.openPrintPreview({ pages, dpi: DPI, duplexMode: mode === 'duplex' ? profile.flip : 'simplex' })
      if (!opened.ok) throw new Error(opened.error || 'Unable to open print preview.')
      recordRecentJob('Print preview'); setStatus('Print preview opened. Select the printer and duplex option there.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Print preparation failed.') }
    finally { setBusy(false) }
  }

  const recordRecentJob = (format: string) => {
    const job = { id: makeId(), date: new Date().toLocaleString(), format, mode, paper, copies: totalCopies, pages: layout.pages }
    setRecentJobs(current => {
      const next = [job, ...current].slice(0, 10)
      localStorage.setItem('polaroid-idcard-recent-jobs', JSON.stringify(next))
      return next
    })
  }

  const saveProfile = () => {
    const next = [...profiles.filter(item => item.name !== profile.name), profile]
    setProfiles(next); localStorage.setItem('polaroid-idcard-profiles', JSON.stringify(next)); setStatus('Printer profile saved locally.')
  }
  const loadProfile = (name: string) => { const found = profiles.find(item => item.name === name); if (found) { setProfile(found); setPaper(found.paper) } }

  const makeCalibration = () => {
    const { w, h } = paperSize(profile.paper)
    const canvas = document.createElement('canvas'); canvas.width = mmPx(w); canvas.height = mmPx(h)
    const ctx = canvas.getContext('2d'); if (!ctx) return
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.strokeStyle = '#111'; ctx.lineWidth = 2
    ctx.strokeRect(mmPx(10), mmPx(10), mmPx(84), mmPx(56)); ctx.beginPath(); ctx.moveTo(mmPx(w/2), 0); ctx.lineTo(mmPx(w/2), canvas.height); ctx.moveTo(0, mmPx(h/2)); ctx.lineTo(canvas.width, mmPx(h/2)); ctx.stroke()
    const anchor = document.createElement('a'); anchor.href = canvas.toDataURL('image/png'); anchor.download = 'id-card-duplex-calibration.png'; anchor.click(); canvas.width = 0; canvas.height = 0
  }

  const importCsv = async (file?: File) => {
    if (!file) return
    const rows = (await file.text()).split(/\r?\n/).filter(Boolean).slice(1).map(row => {
      const [filename, name, quantity] = row.split(',').map(value => value.trim().replace(/^"|"$/g, ''))
      return { filename, name: name || filename, quantity: clamp(Math.round(Number(quantity) || 1), 1, 500) }
    }).filter(row => row.filename)
    setCsvMap(rows); setMissingFiles(rows.filter(row => !cards.some(card => { const filename = (card.front?.name ?? card.back?.name ?? '').toLowerCase(); return filename === row.filename.toLowerCase() || filename.startsWith(row.filename.toLowerCase() + ' · page') })).map(row => row.filename)); setCards(current => current.map(card => { const filename = card.front?.name ?? card.back?.name ?? ''; const match = rows.find(row => row.filename.toLowerCase() === filename.toLowerCase() || filename.toLowerCase().startsWith(row.filename.toLowerCase() + ' · page')); return match ? { ...card, name: match.name, quantity: match.quantity } : card })); setStatus('Loaded ' + rows.length + ' CSV row(s). Matching filenames will receive the CSV name and quantity.')
  }


async function readZipText(file: File, targetName: string): Promise<string> {
  const bytes=new Uint8Array(await file.arrayBuffer()),view=new DataView(bytes.buffer)
  let eocd=-1
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65558);i--)if(view.getUint32(i,true)===0x06054b50){eocd=i;break}
  if(eocd<0)throw new Error('This is not a valid .xlsx workbook.')
  const count=view.getUint16(eocd+10,true);let offset=view.getUint32(eocd+16,true)
  for(let i=0;i<count;i++){
    if(view.getUint32(offset,true)!==0x02014b50)throw new Error('Invalid Excel workbook directory.')
    const method=view.getUint16(offset+10,true),size=view.getUint32(offset+20,true),nameLength=view.getUint16(offset+28,true),extraLength=view.getUint16(offset+30,true),commentLength=view.getUint16(offset+32,true),localOffset=view.getUint32(offset+42,true)
    const name=new TextDecoder().decode(bytes.slice(offset+46,offset+46+nameLength))
    if(name===targetName){
      const localName=view.getUint16(localOffset+26,true),localExtra=view.getUint16(localOffset+28,true),start=localOffset+30+localName+localExtra,packed=bytes.slice(start,start+size)
      if(method===0)return new TextDecoder().decode(packed)
      if(method!==8)throw new Error('Unsupported Excel compression method.')
      return await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text()
    }
    offset+=46+nameLength+extraLength+commentLength
  }
  throw new Error('Excel workbook is missing '+targetName+'.')
}
async function parseXlsx(file: File): Promise<Array<{filename:string;name:string;quantity:number}>> {
  const workbook=new DOMParser().parseFromString(await readZipText(file,'xl/workbook.xml'),'application/xml'),first=workbook.getElementsByTagName('sheet')[0]
  if(!first)throw new Error('The Excel workbook has no worksheets.')
  const relId=first.getAttribute('r:id'),rels=new DOMParser().parseFromString(await readZipText(file,'xl/_rels/workbook.xml.rels'),'application/xml')
  const relation=Array.from(rels.getElementsByTagName('Relationship')).find(item=>item.getAttribute('Id')===relId)
  if(!relation)throw new Error('Unable to locate the first Excel worksheet.')
  const target=relation.getAttribute('Target')||'worksheets/sheet1.xml',sheetPath=target.startsWith('/')?target.slice(1):'xl/'+target.replace(/^\.\//,'')
  let shared:string[]=[]
  try{const xml=new DOMParser().parseFromString(await readZipText(file,'xl/sharedStrings.xml'),'application/xml');shared=Array.from(xml.getElementsByTagName('si')).map(item=>Array.from(item.getElementsByTagName('t')).map(t=>t.textContent||'').join(''))}catch{}
  const sheet=new DOMParser().parseFromString(await readZipText(file,sheetPath),'application/xml')
  const rows=Array.from(sheet.getElementsByTagName('row')).map(row=>{
    const values:string[]=[]
    for(const cell of Array.from(row.getElementsByTagName('c'))){
      const letters=(cell.getAttribute('r')||'A').match(/[A-Z]+/)?.[0]||'A',column=letters.split('').reduce((n,ch)=>n*26+ch.charCodeAt(0)-64,0)-1
      const type=cell.getAttribute('t'),value=cell.getElementsByTagName('v')[0]?.textContent||''
      values[column]=type==='s'?shared[Number(value)]||'':type==='inlineStr'?Array.from(cell.getElementsByTagName('t')).map(t=>t.textContent||'').join(''):value
    }
    return values
  }).filter(row=>row.some(value=>String(value||'').trim()))
  const headers=(rows.shift()||[]).map(value=>String(value||'').trim().toLowerCase()),find=(names:string[])=>headers.findIndex(header=>names.includes(header))
  const fi=find(['filename','file','image','photo','front']),ni=find(['name','card name','customer name']),qi=find(['quantity','qty','copies'])
  if(fi<0)throw new Error('Excel sheet needs a filename, file, image or photo column.')
  return rows.map(row=>({filename:String(row[fi]||'').trim(),name:ni>=0?String(row[ni]||'').trim():String(row[fi]||'').trim(),quantity:clamp(Math.round(Number(qi>=0?row[qi]:1)||1),1,500)})).filter(row=>row.filename)
}

  const importExcel = async (file?:File) => {
    if(!file)return
    setBusy(true)
    try{
      const rows=await parseXlsx(file);setCsvMap(rows)
      setMissingFiles(rows.filter(row=>!cards.some(card=>[card.front?.name,card.back?.name].some(name=>{const value=(name||'').toLowerCase();return value===row.filename.toLowerCase()||value.startsWith(row.filename.toLowerCase()+' · page')}))).map(row=>row.filename))
      setCards(current=>current.map(card=>{const filename=card.front?.name??card.back?.name??'',match=rows.find(row=>row.filename.toLowerCase()===filename.toLowerCase()||filename.toLowerCase().startsWith(row.filename.toLowerCase()+' · page'));return match?{...card,name:match.name,quantity:match.quantity}:card}))
      setStatus('Imported '+rows.length+' Excel records. Import the matching image folder to complete the batch.')
    }catch(error){setStatus(error instanceof Error?error.message:'Excel import failed.')}finally{setBusy(false)}
  }
  const saveProject = () => {
    const project={format:'polaroid-idcard-project',version:1,name:projectName,savedAt:new Date().toISOString(),cards,paper,cardPreset,cardWidth,cardHeight,orientation,mode,gap,margin,arrayOffsetX,arrayOffsetY,cutMarks,profile,profiles,selectedId,activeSide}
    const blob=new Blob([JSON.stringify(project)],{type:'application/json'}),url=URL.createObjectURL(blob),anchor=document.createElement('a')
    anchor.href=url;anchor.download=(projectName.trim()||'id-card-project').replace(/[^a-z0-9-_]+/gi,'-')+'.idcard.json';anchor.click();URL.revokeObjectURL(url)
    setStatus('Editable project saved. The project file contains imported ID images; store it securely.')
  }
  const openProject = async (file?:File) => {
    if(!file)return
    setBusy(true)
    try{
      const project=JSON.parse(await file.text())
      if(project.format!=='polaroid-idcard-project'||!Array.isArray(project.cards)||!project.cards.length)throw new Error('This is not a valid Polaroid ID Card project.')
      const restored=(project.cards as any[]).map(card=>{
        const legacy={textLayers:card.textLayers||[],logo:card.logo||null,qrText:card.qrText||'',barcodeText:card.barcodeText||'',borderColor:card.borderColor||'#111111',borderWidth:card.borderWidth||0,shape:card.shape||'none',shapeColor:card.shapeColor||'#111111'}
        return {...emptyCard(),...card,frontDesign:{...emptyDesign(),...legacy,...(card.frontDesign||{})},backDesign:{...emptyDesign(),...legacy,...(card.backDesign||{})}}
      }) as Card[]
      if(restored.some(card=>!card.id||!Number.isFinite(card.quantity)||card.quantity<1||card.quantity>500))throw new Error('The project contains invalid card records.')
      setCards(restored);previousCardsRef.current=restored;setUndoStack([]);setRedoStack([])
      setSelectedId(restored.some(card=>card.id===project.selectedId)?project.selectedId:restored[0].id)
      if(project.paper==='a4'||project.paper==='4x6')setPaper(project.paper)
      if(['standard','cr80','custom'].includes(project.cardPreset))setCardPreset(project.cardPreset)
      if(Number.isFinite(project.cardWidth))setCardWidth(clamp(project.cardWidth,20,200))
      if(Number.isFinite(project.cardHeight))setCardHeight(clamp(project.cardHeight,20,200))
      if(project.orientation==='portrait'||project.orientation==='landscape')setOrientation(project.orientation)
      if(['front','back','side','duplex'].includes(project.mode))setMode(project.mode)
      if(Number.isFinite(project.gap))setGap(clamp(project.gap,0,20))
      if(Number.isFinite(project.margin))setMargin(clamp(project.margin,0,30))
      if(Number.isFinite(project.arrayOffsetX))setArrayOffsetX(project.arrayOffsetX)
      else setArrayOffsetX(0)
      if(Number.isFinite(project.arrayOffsetY))setArrayOffsetY(project.arrayOffsetY)
      else setArrayOffsetY(0)
      if(typeof project.cutMarks==='boolean')setCutMarks(project.cutMarks)
      if(project.profile)setProfile(project.profile)
      if(Array.isArray(project.profiles))setProfiles(project.profiles)
      if(project.activeSide==='front'||project.activeSide==='back')setActiveSide(project.activeSide)
      setProjectName(String(project.name||file.name.replace(/\.idcard\.json$/i,'')))
      setMissingFiles([]);setCsvMap([]);setStatus('Opened '+restored.length+' editable card record(s).')
    }catch(error){setStatus(error instanceof Error?error.message:'Unable to open project.')}finally{setBusy(false)}
  }
  const outputPageCount = layout.pages * (mode === 'duplex' ? 2 : 1)
  useEffect(() => {
    setPage(current => Math.min(current, Math.max(0, outputPageCount - 1)))
  }, [outputPageCount])

  const preview = async () => {
    const popup = window.open('', '_blank', 'width=1000,height=800')
    if (!popup) { setStatus('Allow pop-ups to view the print sheet preview.'); return }
    popup.document.write('<title>ID Card Sheet Preview</title><body style="margin:0;background:#30343b;display:grid;place-items:center;min-height:100vh;color:#fff;font:14px Arial">Preparing preview…</body>')
    setBusy(true)
    try {
      const result = await generatePages()
      const canvas = result.pages[page]
      if (!canvas) throw new Error('No preview page available.')
      const url = canvas.toDataURL('image/png')
      popup.document.body.innerHTML = '<img style="max-width:95vw;max-height:95vh;object-fit:contain;background:white;box-shadow:0 4px 30px #0008" src="' + url + '"/>'
      result.pages.forEach(item => { item.width = 0; item.height = 0 })
      setStatus('Preview opened in a separate window.')
    } catch (error) { popup.close(); setStatus(error instanceof Error ? error.message : 'Preview failed.') }
    finally { setBusy(false) }
  }

  const totalCopies = cards.reduce((sum, card) => sum + card.quantity, 0)
  return <div className="idcard-studio">
    <header className="idcard-header"><div><strong>ID Card Studio</strong><small>84 × 56 mm · Local processing · Aadhaar / PAN / custom cards</small></div><div className="idcard-head-actions"><input className="idcard-project-name" aria-label="Project name" value={projectName} onChange={event=>setProjectName(event.target.value)} /><button onClick={() => inputRef.current?.click()}>＋ Import cards</button><button onClick={saveProject}>Save project</button><button onClick={()=>projectRef.current?.click()}>Open project</button><button className="idcard-close" onClick={onClose}>Close workspace</button></div></header>
    <input ref={inputRef} hidden multiple type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.pdf" onChange={onFiles}/>
    <input ref={sideInputRef} hidden type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.pdf" onChange={event=>{void assignToSelectedSide(event.target.files?.[0]);event.target.value=''}}/>
    <input ref={dualSideInputRef} hidden type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.pdf" onChange={event=>{void importBothSidesFromFile(event.target.files?.[0]);event.target.value=''}}/>
    <input ref={logoRef} hidden type="file" accept="image/*" onChange={event => { void importLogo(event.target.files?.[0]); event.target.value = '' }}/>
    <input ref={projectRef} hidden type="file" accept=".json,.idcard.json,application/json" onChange={event=>{void openProject(event.target.files?.[0]);event.target.value=''}}/>
    <input ref={csvRef} hidden type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={event => {const file=event.target.files?.[0];if(file){if(file.name.toLowerCase().endsWith('.xlsx'))void importExcel(file);else void importCsv(file)}event.target.value = '' }}/><input ref={folderRef} hidden multiple type="file" onChange={onFiles}/>
    <nav className="idcard-panel-nav" aria-label="ID card workspace sections">{([["cards","Cards"],["layout","Layout"],["design","Design"],["print","Print"]] as const).map(([key,label])=><button key={key} className={activePanel===key?"active":""} onClick={()=>setActivePanel(key)}>{label}</button>)}</nav>
    {activePanel === "layout" && <div className="idcard-toolbar">
      <label>Card size<select value={cardPreset} onChange={event=>{const value=event.target.value as 'standard'|'cr80'|'custom';setCardPreset(value);if(value==='standard'){setCardWidth(84);setCardHeight(56)}else if(value==='cr80'){setCardWidth(85.6);setCardHeight(54)}}}><option value="standard">84 × 56 mm</option><option value="cr80">CR80 · 85.6 × 54 mm</option><option value="custom">Custom</option></select></label>{cardPreset==='custom'&&<><label>W mm<input type="number" min="20" max="200" step="0.1" value={cardWidth} onChange={event=>setCardWidth(clamp(Number(event.target.value),20,200))}/></label><label>H mm<input type="number" min="20" max="200" step="0.1" value={cardHeight} onChange={event=>setCardHeight(clamp(Number(event.target.value),20,200))}/></label></>}<label>Paper<select value={paper} onChange={event => { const next = event.target.value as Paper; setPaper(next); setProfile(current => ({ ...current, paper: next })) }}><option value="a4">A4</option><option value="4x6">4 × 6 inch</option></select></label>
      <label>Orientation<select value={orientation} onChange={event => setOrientation(event.target.value as 'portrait'|'landscape')}><option value="portrait">Portrait</option><option value="landscape">Landscape</option></select></label>
      <label>Output<select value={mode} onChange={event => { setMode(event.target.value as Mode); setPage(0) }}><option value="front">Front only</option><option value="back">Back only</option><option value="side">Front + back side-by-side</option><option value="duplex">Duplex · separate aligned pages</option></select></label>
      <label>Gap (mm)<input type="number" min="0" max="20" value={gap} onChange={event => setGap(clamp(Number(event.target.value),0,20))}/></label>
      <label>Margin (mm)<input type="number" min="0" max="30" value={margin} onChange={event => setMargin(clamp(Number(event.target.value),0,30))}/></label>
      <label className="idcard-check"><input type="checkbox" checked={cutMarks} onChange={event => setCutMarks(event.target.checked)}/> Cut marks</label>
    </div>}
    <div className="idcard-workarea" data-panel={activePanel}>
      <aside className="idcard-records"><div className="idcard-section-title">Cards <span>{cards.length}</span></div>{cards.map((card,index)=><button key={card.id} className={card.id===selectedId?'selected':''} onClick={()=>setSelectedId(card.id)}><span>{index+1}. {card.name}</span><small>{card.front?'Front ✓':'Front —'} · {card.back?'Back ✓':'Back —'} · Qty {card.quantity}</small></button>)}<div className="idcard-history"><button disabled={!undoStack.length} onClick={undoCards}>↶ Undo</button><button disabled={!redoStack.length} onClick={redoCards}>↷ Redo</button></div><button className="idcard-add" onClick={()=>{const card=emptyCard();setCards(current=>[...current,card]);setSelectedId(card.id)}}>＋ Add blank card</button><button disabled={!selected} onClick={()=>{if(cards.length===1){const card=emptyCard();setCards([card]);setSelectedId(card.id)}else{const next=cards.filter(card=>card.id!==selectedId);setCards(next);setSelectedId(next[0].id)}}}>Remove selected card</button><button onClick={()=>csvRef.current?.click()}>Import CSV / Excel</button></aside>
      <main className="idcard-editor">
        <div className="idcard-side-tabs"><button className={activeSide==='front'?'active':''} onClick={()=>setActiveSide('front')}>Front</button><button className={activeSide==='back'?'active':''} onClick={()=>setActiveSide('back')}>Back</button></div>
        {activePanel === 'layout' ? <div className="idcard-sheet-preview">
          <div className="idcard-sheet-instructions">Drag the card array to reposition it. The rulers show millimetres.</div>
          <svg viewBox={`0 0 ${layout.sw + 18} ${layout.sh + 18}`} role="img" aria-label="Paper sheet preview with draggable card array" onPointerDown={sheetPointerDown} onPointerMove={sheetPointerMove} onPointerUp={sheetPointerUp} onPointerCancel={sheetPointerUp}>
            <rect x="18" y="18" width={layout.sw} height={layout.sh} fill="#fff" stroke="#8493a5" strokeWidth="0.35" />
            {Array.from({length:Math.floor(layout.sw/10)+1},(_,i)=><g key={'xt'+i}><line x1={18+i*10} y1="13" x2={18+i*10} y2="18" stroke="#aeb9c7" strokeWidth="0.25"/><text x={18+i*10} y="10" fontSize="2.5" fill="#aeb9c7" textAnchor="middle">{i*10}</text></g>)}
            {Array.from({length:Math.floor(layout.sh/10)+1},(_,i)=><g key={'yt'+i}><line x1="13" y1={18+i*10} x2="18" y2={18+i*10} stroke="#aeb9c7" strokeWidth="0.25"/><text x="10" y={19+i*10} fontSize="2.5" fill="#aeb9c7" textAnchor="end">{i*10}</text></g>)}
            <g transform={`translate(${18+arrayOffsetX},${18+arrayOffsetY})`} style={{cursor:'move'}}>
              <rect x={layout.positions[0]?.x ?? margin} y={layout.positions[0]?.y ?? margin} width={Math.max(0,Math.min(layout.sw,layout.cardW))} height="0.7" fill="#3186d5" opacity="0.8" />
              {visibleSheetCards.map((card,index)=>{
                const pos=layout.positions[index];if(!pos)return null
                const drawSide=(side:Side|null,x:number,width:number,label:string,color:string)=> <g key={label}>
                  <rect x={x} y={pos.y} width={width} height={layout.placedHeight} fill={color}/>
                  {side?.dataUrl ? <image href={side.dataUrl} x={x} y={pos.y} width={width} height={layout.placedHeight} preserveAspectRatio="xMidYMid slice"/> : <text x={x+width/2} y={pos.y+layout.placedHeight/2} fontSize="3" fill="#526477" textAnchor="middle">{label}</text>}
                  <rect x={x} y={pos.y} width={width} height={layout.placedHeight} fill="none" stroke="#2469a6" strokeWidth="0.5"/>
                </g>
                const singleSide=mode==='back'||(mode==='duplex'&&page%2===1)?card.back:card.front
                return <g key={`${card.id}-${index}`}>
                  {mode==='side' ? <>{drawSide(card.front,pos.x,layout.placedWidth,'FRONT','#dce8f4')}{drawSide(card.back,pos.x+layout.placedWidth+gap,layout.placedWidth,'BACK','#e9e1f3')}</> : drawSide(singleSide,pos.x,cardWidth,mode==='back'||(mode==='duplex'&&page%2===1)?'BACK':'FRONT','#dce8f4')}
                  <text x={pos.x+1.5} y={pos.y+3.5} fontSize="2.5" fill="#ffffff" stroke="#182331" strokeWidth="0.35" paintOrder="stroke">{index+1}</text>
                </g>
              })}
              <rect x={layout.positions[0]?.x ?? margin} y={layout.positions[0]?.y ?? margin} width={Math.max(0,(layout.positions.length?Math.max(...layout.positions.map(pos=>pos.x+layout.cardW)):margin)- (layout.positions[0]?.x ?? margin))} height={Math.max(0,(layout.positions.length?Math.max(...layout.positions.map(pos=>pos.y+layout.placedHeight)):margin)- (layout.positions[0]?.y ?? margin))} fill="transparent" stroke="#3186d5" strokeWidth="0.7" strokeDasharray="2 1" style={{cursor:'move',touchAction:'none'}}/>
            </g>
          </svg>
          <div className="idcard-sheet-offsets">
            <label>X (mm)<input type="number" step="0.1" value={Number(arrayOffsetX.toFixed(1))} onChange={event=>{const right=layout.positions.length?Math.max(...layout.positions.map(pos=>pos.x+layout.cardW)):layout.sw;setArrayOffsetX(clamp(Number(event.target.value)||0,-margin,Math.max(-margin,layout.sw-right)))}}/></label>
            <label>Y (mm)<input type="number" step="0.1" value={Number(arrayOffsetY.toFixed(1))} onChange={event=>{const bottom=layout.positions.length?Math.max(...layout.positions.map(pos=>pos.y+layout.placedHeight)):layout.sh;setArrayOffsetY(clamp(Number(event.target.value)||0,-margin,Math.max(-margin,layout.sh-bottom)))}}/></label>
            <button onClick={()=>{setArrayOffsetX(0);setArrayOffsetY(0)}}>Reset position</button>
          </div>
        </div> : <div className="idcard-card-preview">{selected?.[activeSide] ? (bleedPreviewUrl && !whitePointPicking && (selected[activeSide]!.bleedMm ?? 0) > 0 ? <div className="idcard-bleed-preview" style={{width:'min(90%, 650px)',maxHeight:'90%',aspectRatio:String((cardWidth+2*(selected[activeSide]!.bleedMm??0))/(cardHeight+2*(selected[activeSide]!.bleedMm??0)))}}><img src={bleedPreviewUrl}/><span style={{inset:(mmPx(selected[activeSide]!.bleedMm ?? 0)/(mmPx(cardHeight)+2*mmPx(selected[activeSide]!.bleedMm ?? 0))*100)+'% '+(mmPx(selected[activeSide]!.bleedMm ?? 0)/(mmPx(cardWidth)+2*mmPx(selected[activeSide]!.bleedMm ?? 0))*100)+'%'}}/></div> : <img src={selected[activeSide]!.dataUrl} onClick={applyWhitePoint} style={{cursor:whitePointPicking?'crosshair':'default',transform:whitePointPicking?'none':'translate('+selected[activeSide]!.panX*8+'%, '+selected[activeSide]!.panY*8+'%) rotate('+selected[activeSide]!.rotation+'deg) scale('+selected[activeSide]!.zoom+')'}}/>) : <div><strong>{activeSide.toUpperCase()}</strong><span>Import an image or PDF page</span></div>}</div>}
        {activePanel === "cards" && <>
        <div className="idcard-side-controls"><button disabled={!selected?.[activeSide]} onClick={()=>setShowPerspectiveCrop(true)}>Perspective crop</button><button disabled={!selected?.[activeSide]||busy} onClick={()=>void enhanceActiveSide('enhance')}>Auto enhance</button><button disabled={!selected?.[activeSide]||busy} onClick={()=>void enhanceActiveSide('shadows')}>Reduce shadows</button><button disabled={!selected?.[activeSide]||busy} className={whitePointPicking?'active':''} onClick={()=>setWhitePointPicking(value=>!value)}>{whitePointPicking?'Cancel white point':'White point picker'}</button><button onClick={()=>sideInputRef.current?.click()}>Assign file to this card</button><button disabled={busy} onClick={()=>dualSideInputRef.current?.click()}>Import & crop front + back from one file</button><button onClick={()=>inputRef.current?.click()}>Import {activeSide} as new cards</button><button disabled={!selected?.[activeSide]} onClick={()=>updateSide(activeSide,{rotation:((selected[activeSide]?.rotation??0)+90)%360})}>Rotate 90°</button><label>Zoom <input type="range" min="1" max="2.5" step="0.05" value={selected?.[activeSide]?.zoom??1} disabled={!selected?.[activeSide]} onChange={event=>updateSide(activeSide,{zoom:Number(event.target.value)})}/></label><label>Pan X <input type="range" min="-1" max="1" step="0.05" value={selected?.[activeSide]?.panX??0} disabled={!selected?.[activeSide]} onChange={event=>updateSide(activeSide,{panX:Number(event.target.value)})}/></label><label>Pan Y <input type="range" min="-1" max="1" step="0.05" value={selected?.[activeSide]?.panY??0} disabled={!selected?.[activeSide]} onChange={event=>updateSide(activeSide,{panY:Number(event.target.value)})}/></label><button disabled={!selected?.[activeSide]} onClick={()=>updateCard(selected.id,{[activeSide]:null})}>Clear side</button><label>Bleed mm <input type="number" min="0" max="10" step="0.1" value={selected?.[activeSide]?.bleedMm??0} disabled={!selected?.[activeSide]} onChange={event=>selected&&updateSide(activeSide,{bleedMm:clamp(Number(event.target.value)||0,0,10)})}/></label><label>Edge extension <select value={selected?.[activeSide]?.bleedMode??'content-aware'} disabled={!selected?.[activeSide]} onChange={event=>updateSide(activeSide,{bleedMode:event.target.value as NonNullable<Side['bleedMode']>})}><option value="content-aware">Content-aware</option><option value="mirror">Mirror</option><option value="stretch">Edge stretch</option></select></label></div>
        <div className="idcard-properties"><label>Card name<input value={selected?.name??''} onChange={event=>selected&&updateCard(selected.id,{name:event.target.value})}/></label><label>Copies<input type="number" min="1" max="500" value={selected?.quantity??1} onChange={event=>updateQuantity(Number(event.target.value))}/></label><label>Notes<input value={selected?.notes??''} onChange={event=>selected&&updateCard(selected.id,{notes:event.target.value})}/></label></div>
        </>}
        {activePanel === "design" && <section className="idcard-designer"><h3>{activeSide.toUpperCase()} side designer</h3><p className="idcard-designer-note">These overlays belong only to the selected {activeSide} side.</p><div className="idcard-designer-row"><input value={designerText} onChange={event=>setDesignerText(event.target.value)} placeholder="Text / name"/><input type="number" min="2" max="15" value={designerSize} onChange={event=>setDesignerSize(Number(event.target.value))}/><input type="color" value={designerColor} onChange={event=>setDesignerColor(event.target.value)}/><button onClick={addTextLayer}>Add text</button><button onClick={()=>logoRef.current?.click()}>Add logo</button></div><div className="idcard-designer-row"><label>Shape <select value={selectedDesign.shape} onChange={event=>updateDesign({shape:event.target.value as CardDesign['shape']})}><option value="none">None</option><option value="rectangle">Rectangle</option><option value="ellipse">Ellipse</option></select></label><label>Shape color <input type="color" value={selectedDesign.shapeColor} onChange={event=>updateDesign({shapeColor:event.target.value})}/></label></div><div className="idcard-designer-row"><label>Border <input type="color" value={selectedDesign.borderColor} onChange={event=>updateDesign({borderColor:event.target.value})}/></label><label>Width mm <input type="number" min="0" max="2" step="0.1" value={selectedDesign.borderWidth} onChange={event=>updateDesign({borderWidth:clamp(Number(event.target.value),0,2)})}/></label></div><div className="idcard-designer-row"><input value={selectedDesign.qrText} onChange={event=>updateDesign({qrText:event.target.value})} placeholder="QR code content"/><button onClick={()=>updateDesign({qrText:selectedDesign.qrText.trim()})}>Apply QR</button></div><div className="idcard-designer-row"><input value={barcodeText} onChange={event=>setBarcodeText(event.target.value)} placeholder="Code 39 barcode text"/><button onClick={()=>updateDesign({barcodeText:barcodeText.trim()})}>Apply barcode</button></div>{selectedDesign.textLayers.map(layer=><div className="idcard-layer" key={layer.id}><span>{layer.text}</span><label>X <input type="number" value={layer.x} onChange={event=>updateDesign({textLayers:selectedDesign.textLayers.map(item=>item.id===layer.id?{...item,x:Number(event.target.value)}:item)})}/></label><label>Y <input type="number" value={layer.y} onChange={event=>updateDesign({textLayers:selectedDesign.textLayers.map(item=>item.id===layer.id?{...item,y:Number(event.target.value)}:item)})}/></label><button onClick={()=>updateDesign({textLayers:selectedDesign.textLayers.filter(item=>item.id!==layer.id)})}>Remove</button></div>)}</section>}
      </main>
      {activePanel === "print" && <aside className="idcard-settings"><h3>Printer & duplex calibration</h3><label>Profile name<input value={profile.name} onChange={event=>setProfile(current=>({...current,name:event.target.value}))}/></label><label>Saved profiles<select value="" onChange={event=>loadProfile(event.target.value)}><option value="">Load profile…</option>{profiles.map(item=><option key={item.name} value={item.name}>{item.name}</option>)}</select></label><label>Flip edge<select value={profile.flip} onChange={event=>setProfile(current=>({...current,flip:event.target.value as Profile['flip']}))}><option value="longEdge">Long edge</option><option value="shortEdge">Short edge</option></select></label><label>Back rotation<select value={profile.rotate} onChange={event=>setProfile(current=>({...current,rotate:Number(event.target.value)}))}><option value="0">0°</option><option value="90">90°</option><option value="180">180°</option><option value="270">270°</option></select></label><label>Back scale<input type="number" min="0.9" max="1.1" step="0.001" value={profile.scale} onChange={event=>setProfile(current=>({...current,scale:clamp(Number(event.target.value),0.9,1.1)}))}/></label><label>X offset (mm)<input type="number" min="-20" max="20" step="0.1" value={profile.offsetX} onChange={event=>setProfile(current=>({...current,offsetX:Number(event.target.value)}))}/></label><label>Y offset (mm)<input type="number" min="-20" max="20" step="0.1" value={profile.offsetY} onChange={event=>setProfile(current=>({...current,offsetY:Number(event.target.value)}))}/></label><label className="idcard-check"><input type="checkbox" checked={profile.mirrorX} onChange={event=>setProfile(current=>({...current,mirrorX:event.target.checked}))}/> Mirror back horizontally</label><label className="idcard-check"><input type="checkbox" checked={profile.mirrorY} onChange={event=>setProfile(current=>({...current,mirrorY:event.target.checked}))}/> Mirror back vertically</label><button onClick={saveProfile}>Save printer profile</button><button onClick={()=>setShowCalibration(!showCalibration)}>Calibration sheet</button>{showCalibration&&<button onClick={makeCalibration}>Export calibration PNG</button>}<p>Duplex page order: all fronts, followed by matching backs. Confirm the printer driver’s flip-edge setting before production.</p><h3>Recent jobs</h3>{recentJobs.length ? recentJobs.slice(0,5).map(job=><p key={job.id}>{job.format} · {job.mode} · {job.copies} copies · {job.date}</p>) : <p>No recent ID card jobs.</p>}<h3>Bulk matching</h3><p>{csvMap.length?csvMap.length+' CSV records loaded':'CSV columns: filename,name,quantity'}</p>{missingFiles.length>0&&<p className="idcard-missing-files">Missing: {missingFiles.slice(0,8).join(', ')}</p>}<button onClick={()=>csvRef.current?.click()}>Load CSV</button><button onClick={()=>{folderRef.current?.setAttribute('webkitdirectory','');folderRef.current?.click()}}>Match image folder</button></aside>}
    </div>
    <footer className="idcard-footer"><span>{totalCopies} copies · {layout.pages} sheet(s) · {layout.capacity} cards per sheet</span>{busy?<ProgressBar message={status || 'Working…'} />:<span role="status">{status}</span>}<div><button disabled={busy} onClick={()=>setPage(Math.max(0,page-1))}>Previous</button><span>Page {Math.min(page+1,Math.max(1,outputPageCount))} / {Math.max(1,outputPageCount)}</span><button disabled={busy||page>=outputPageCount-1} onClick={()=>setPage(page+1)}>Next</button><button disabled={busy} onClick={()=>void preview()}>Preview</button><button disabled={busy} onClick={()=>void savePdf()}>Export PDF</button><button disabled={busy} onClick={()=>void savePng()}>Export PNG</button><button disabled={busy} onClick={()=>void printSheets()}>Print</button></div></footer>
    {showPerspectiveCrop && selected?.[activeSide] && <PerspectiveCropDialog side={selected[activeSide]} cardWidthMm={cardWidth} cardHeightMm={cardHeight} onCancel={()=>setShowPerspectiveCrop(false)} onApply={dataUrl=>{updateSide(activeSide,{dataUrl,zoom:1,rotation:0,panX:0,panY:0});setShowPerspectiveCrop(false);setStatus('Perspective corrected and applied to the '+activeSide+' side.')}}/>}
    {dualCropSource && selected && <DualSideCropDialog source={dualCropSource} cardWidthMm={cardWidth} cardHeightMm={cardHeight} onCancel={()=>setDualCropSource(null)} onApply={(front,back)=>{updateCard(selected.id,{front:{dataUrl:front,name:dualCropSource.name+' · front',zoom:1,rotation:0,panX:0,panY:0},back:{dataUrl:back,name:dualCropSource.name+' · back',zoom:1,rotation:0,panX:0,panY:0}});setDualCropSource(null);setActiveSide('front');setStatus('Front and back crops applied to '+selected.name+'.')}}/>}
  </div>
}
export default IDCardStudio
