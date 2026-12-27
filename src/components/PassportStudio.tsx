import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type MouseEvent, type PointerEvent } from 'react'
import type { Photo, CloneStampStroke } from '../types'
import { applyCloneStampStrokes } from '../lib/cloneStamp'
import type { AdjustmentSettings } from '../engine/polaroidEngine'
import { NEUTRAL_SETTINGS } from '../lib/editorConstants'
import { renderProcessedImageAsync } from '../engine/renderProcessed'
import { getBridge, type SheetPagePayload } from '../lib/bridge'
import { detectPupilCenters, type PupilCenters } from '../lib/passportFaceDetection'
import { composePhotoWithBackground, createPersonMask, eraseConnectedColorFromMask } from '../lib/passportBackgroundRemoval'
import { refinePortraitMatte } from '../lib/passportHairRefinement'
import './PassportStudio.css'
import { ProgressBar } from './ProgressBar'

const PRESETS = [
  { id: 'india', label: 'India Passport · 35 × 45 mm', country: 'India', width: 35, height: 45, note: 'Physical-photo size for centres that request an attached photo. Passport Seva Kendra / POPSK applications generally capture the photo at the centre.', source: 'https://passportindia.gov.in/AppOnlineProject/pdf/ApplicationformInstructionBooklet-V3.0.pdf' },
  { id: 'uk', label: 'UK Passport · 35 × 45 mm', country: 'United Kingdom', width: 35, height: 45, note: 'Head height: 29–34 mm, crown to chin; plain light-coloured background.', source: 'https://www.gov.uk/photos-for-passports/photo-requirements' },
  { id: 'us', label: 'US Visa (printed) · 51 × 51 mm', country: 'United States', width: 51, height: 51, note: 'For visa categories / interview cases requesting a printed photo. Head height: 25–35 mm; white or off-white background.', source: 'https://travel.state.gov/content/travel/en/us-visas/visa-information-resources/photos.html' },
]
const PAPERS = [
  { id: '4x6', label: '4 × 6 inch', w: 101.6, h: 152.4 },
  { id: '5x7', label: '5 × 7 inch', w: 127, h: 177.8 },
  { id: 'a4', label: 'A4', w: 210, h: 297 },
]
const DPI = 300
const MARGIN = 5
const SAFE_MARGIN_X_4X6 = 42 / DPI * 25.4
const SAFE_MARGIN_Y_4X6 = 55 / DPI * 25.4
const GAP = 3

function px(mm: number) { return Math.round(mm / 25.4 * DPI) }

function cropRect(iw: number, ih: number, ratio: number, zoom: number, pan: {x:number;y:number}) {
  const baseW = iw / ih > ratio ? ih * ratio : iw
  const baseH = iw / ih > ratio ? ih : iw / ratio
  const w = baseW / zoom
  const h = baseH / zoom
  const cx = iw / 2 + pan.x * (iw - w) / 2
  const cy = ih / 2 + pan.y * (ih - h) / 2
  return { x: Math.max(0, Math.min(iw-w, cx-w/2)), y: Math.max(0, Math.min(ih-h, cy-h/2)), w, h }
}

function layoutFor(pw:number, ph:number, fw:number, fh:number, count:number, marginX:number, marginY:number, autoSpacing:boolean, requestedGap:number, edgeToEdge:boolean, direction:'rows'|'columns') {
  const usableW = pw - 2*marginX
  const usableH = ph - 2*marginY
  let cols = 0
  let rows = 0
  let gapX = requestedGap
  let gapY = requestedGap

  if (autoSpacing) {
    const maxCols = Math.floor(usableW / fw)
    const maxRows = Math.floor(usableH / fh)
    const target = Math.min(count, maxCols * maxRows)
    let bestExtra = Number.POSITIVE_INFINITY
    let bestRatioDifference = Number.POSITIVE_INFINITY
    const targetRatio = (usableW / usableH) / (fw / fh)
    for (let candidateCols=1; candidateCols<=maxCols; candidateCols++) {
      for (let candidateRows=1; candidateRows<=maxRows; candidateRows++) {
        const capacity = candidateCols * candidateRows
        if (capacity < target) continue
        const ratioDifference = Math.abs(candidateCols / candidateRows - targetRatio)
        if (capacity-target < bestExtra || (capacity-target === bestExtra && ratioDifference < bestRatioDifference)) {
          cols = candidateCols
          rows = candidateRows
          bestExtra = capacity-target
          bestRatioDifference = ratioDifference
        }
      }
    }
    gapX = edgeToEdge ? 0 : cols>1 ? Math.max(0,(usableW-cols*fw)/(cols-1)) : 0
    gapY = edgeToEdge ? 0 : rows>1 ? Math.max(0,(usableH-rows*fh)/(rows-1)) : 0
  } else {
    const effectiveGap = edgeToEdge ? 0 : requestedGap
    cols = Math.floor((usableW + effectiveGap) / (fw + effectiveGap))
    rows = Math.floor((usableH + effectiveGap) / (fh + effectiveGap))
    if(edgeToEdge){gapX=0;gapY=0}
  }

  const capacity = Math.max(0, cols) * Math.max(0, rows)
  const pages = capacity ? Math.ceil(count / capacity) : 0
  const offsetX = cols===1 ? marginX+(usableW-fw)/2 : marginX
  const offsetY = rows===1 ? marginY+(usableH-fh)/2 : marginY
  const positions: Array<Array<{x:number;y:number}>> = []
  for (let page=0; page<pages; page++) {
    const list = []
    const pageCount = Math.min(capacity, count - page*capacity)
    for (let i=0; i<pageCount; i++) {
      const col=direction==='rows'?i%cols:Math.floor(i/rows)
      const row=direction==='rows'?Math.floor(i/cols):i%rows
      list.push({x:offsetX+col*(fw+gapX),y:offsetY+row*(fh+gapY)})
    }
    positions.push(list)
  }
  return {cols, rows, capacity, pages, positions, gapX, gapY}
}

function createPhotoCanvas(photo:Photo,fw:number,fh:number,settings:AdjustmentSettings,cloneStrokes:CloneStampStroke[]=[],zoom=1,pan={x:0,y:0},mask?:HTMLCanvasElement,backgroundColor='#ffffff',edgeSoftness=0,maskContraction=0):Promise<HTMLCanvasElement> {
  return new Promise((resolve,reject)=>{
    const img=new Image();img.decoding='async'
    img.onload=async()=>{
      let processed:HTMLCanvasElement|null=null
      try{
        processed=await renderProcessedImageAsync(img,settings,{channel:'export'})
        if(cloneStrokes.length)applyCloneStampStrokes(processed,cloneStrokes)
        const composed=composePhotoWithBackground(processed,mask,backgroundColor,edgeSoftness,maskContraction)
        const canvas=document.createElement('canvas');canvas.width=px(fw);canvas.height=px(fh)
        const ctx=canvas.getContext('2d')
        if(!ctx){reject(new Error('Unable to prepare photo '+photo.name));return}
        ctx.fillStyle=backgroundColor==='transparent'?'#ffffff':backgroundColor;ctx.fillRect(0,0,canvas.width,canvas.height)
        const rect=cropRect(img.naturalWidth,img.naturalHeight,fw/fh,zoom,pan)
        ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high'
        ctx.drawImage(composed,rect.x,rect.y,rect.w,rect.h,0,0,canvas.width,canvas.height)
        composed.width=0;composed.height=0
        resolve(canvas)
      }catch(error){reject(error instanceof Error?error:new Error('Unable to process photo '+photo.name))}
      finally{if(processed){processed.width=0;processed.height=0}}
    }
    img.onerror=()=>reject(new Error('Unable to load photo '+photo.name))
    img.src=photo.url
  })
}

function cutMarks(ctx:CanvasRenderingContext2D,x:number,y:number,w:number,h:number,s:number) {
  const o=.8*s, l=2*s
  ctx.save(); ctx.strokeStyle='#555'; ctx.lineWidth=Math.max(1,.18*s); ctx.beginPath()
  ctx.moveTo(x-o-l,y);ctx.lineTo(x-o,y);ctx.moveTo(x,y-o-l);ctx.lineTo(x,y-o)
  ctx.moveTo(x+w+o,y);ctx.lineTo(x+w+o+l,y);ctx.moveTo(x+w,y-o-l);ctx.lineTo(x+w,y-o)
  ctx.moveTo(x-o-l,y+h);ctx.lineTo(x-o,y+h);ctx.moveTo(x,y+h+o);ctx.lineTo(x,y+h+o+l)
  ctx.moveTo(x+w+o,y+h);ctx.lineTo(x+w+o+l,y+h);ctx.moveTo(x+w,y+h+o);ctx.lineTo(x+w,y+h+o+l)
  ctx.stroke();ctx.restore()
}

function edgeToEdgeTickSegments(positions:Array<{x:number;y:number}>,fw:number,fh:number,pw:number,ph:number) {
  const segments:Array<{x1:number;y1:number;x2:number;y2:number}>=[]
  if(!positions.length)return segments
  const left=Math.min(...positions.map(({x})=>x))
  const top=Math.min(...positions.map(({y})=>y))
  const right=Math.max(...positions.map(({x})=>x+fw))
  const bottom=Math.max(...positions.map(({y})=>y+fh))
  const boundaries=(values:number[])=>values.sort((a,b)=>a-b).filter((value,index,sorted)=>index===0||Math.abs(value-sorted[index-1])>.05)
  const columns=boundaries(positions.flatMap(({x})=>[x,x+fw]))
  const rows=boundaries(positions.flatMap(({y})=>[y,y+fh]))
  const tickPlacement=(available:number)=>{
    const offset=Math.min(2,Math.max(0,available)*.35)
    return {offset,length:Math.min(4,Math.max(0,available-offset))}
  }
  const topTick=tickPlacement(top)
  const bottomTick=tickPlacement(ph-bottom)
  const leftTick=tickPlacement(left)
  const rightTick=tickPlacement(pw-right)
  for(const x of columns){
    if(topTick.length>0)segments.push({x1:x,y1:top-topTick.offset-topTick.length,x2:x,y2:top-topTick.offset})
    if(bottomTick.length>0)segments.push({x1:x,y1:bottom+bottomTick.offset,x2:x,y2:bottom+bottomTick.offset+bottomTick.length})
  }
  for(const y of rows){
    if(leftTick.length>0)segments.push({x1:left-leftTick.offset-leftTick.length,y1:y,x2:left-leftTick.offset,y2:y})
    if(rightTick.length>0)segments.push({x1:right+rightTick.offset,y1:y,x2:right+rightTick.offset+rightTick.length,y2:y})
  }
  return segments
}

function drawEdgeToEdgeTicks(ctx:CanvasRenderingContext2D,positions:Array<{x:number;y:number}>,fw:number,fh:number,pw:number,ph:number,s:number) {
  ctx.save();ctx.strokeStyle='#000';ctx.lineWidth=Math.max(1,.15*s);ctx.beginPath()
  edgeToEdgeTickSegments(positions,fw,fh,pw,ph).forEach(line=>{ctx.moveTo(line.x1*s,line.y1*s);ctx.lineTo(line.x2*s,line.y2*s)})
  ctx.stroke();ctx.restore()
}

export function PassportStudio({photos,settingsByPhoto,cloneStrokesByPhoto,onAddPhotos,onClose}:{photos:Photo[];settingsByPhoto:Record<number,AdjustmentSettings>;cloneStrokesByPhoto:Record<number,CloneStampStroke[]>;onAddPhotos:(files:File[])=>void;onClose:()=>void}) {
  const fileRef=useRef<HTMLInputElement>(null)
  const cropStageRef=useRef<HTMLDivElement>(null)
  const cropRef=useRef<HTMLCanvasElement>(null)
  const sheetRef=useRef<HTMLCanvasElement>(null)
  const dragRef=useRef<{id:number;x:number;y:number;pan:{x:number;y:number}}|null>(null)
  const maskBrushRef=useRef<{pointerId:number;photoId:number;lastX:number;lastY:number}|null>(null)
  const previousPhotoCountRef=useRef(photos.length)
  const [photoId,setPhotoId]=useState<number|null>(photos[0]?.id??null)
  const [presetId,setPresetId]=useState('india')
  const [customW,setCustomW]=useState('35')
  const [customH,setCustomH]=useState('45')
  const [paperId,setPaperId]=useState('4x6')
  const [orientation,setOrientation]=useState<'portrait'|'landscape'>('portrait')
  const [count,setCount]=useState('8')
  const [customCount,setCustomCount]=useState('8')
  const [quantityMode,setQuantityMode]=useState<'global'|'individual'>('global')
  const [individualCounts,setIndividualCounts]=useState<Record<number,string>>({})
  const [photoCanvases,setPhotoCanvases]=useState<Map<number,HTMLCanvasElement>>(new Map())
  const [cropSettings,setCropSettings]=useState<Record<number,{zoom:number;pan:{x:number;y:number}}>>({})
  const previousPhotoIdRef=useRef<number|null>(photos[0]?.id??null)
  const [zoom,setZoom]=useState(1)
  const [pan,setPan]=useState({x:0,y:0})
  const [pupilTargets,setPupilTargets]=useState<Record<number,number>>({})
  const [pupilPointsByPhoto,setPupilPointsByPhoto]=useState<Record<number,PupilCenters>>({})
  const [detectingPupils,setDetectingPupils]=useState(false)
  const [manualPupilSelection,setManualPupilSelection]=useState(false)
  const [manualPupilPoints,setManualPupilPoints]=useState<Array<{x:number;y:number}>>([])
  const [image,setImage]=useState<HTMLImageElement|null>(null)
  const [cropFrameSize,setCropFrameSize]=useState<{width:number;height:number}|null>(null)
  const [processedImage,setProcessedImage]=useState<HTMLCanvasElement|null>(null)
  const [backgroundMasks,setBackgroundMasks]=useState<Map<number,HTMLCanvasElement>>(new Map())
  const [backgroundHistory,setBackgroundHistory]=useState<Map<number,HTMLCanvasElement[]>>(new Map())
  const [backgroundBusy,setBackgroundBusy]=useState(false)
  const [backgroundColor,setBackgroundColor]=useState('#ffffff')
  const [edgeSoftness,setEdgeSoftness]=useState(1)
  const [maskContraction,setMaskContraction]=useState(0)
  const [maskBrushMode,setMaskBrushMode]=useState<'restore'|'erase'|null>(null)
  const [maskBrushSize,setMaskBrushSize]=useState(35)
  const [maskBrushCursor,setMaskBrushCursor]=useState<{x:number;y:number}|null>(null)
  const [maskBucketMode,setMaskBucketMode]=useState(false)
  const [maskColorTolerance,setMaskColorTolerance]=useState(32)
  const [loading,setLoading]=useState(false)
  const [busy,setBusy]=useState(false)
  const [status,setStatus]=useState('Choose a photo to begin.')
  const [page,setPage]=useState(0)
  const [showCutMarks,setShowCutMarks]=useState(true)
  const [cutMarkStyle,setCutMarkStyle]=useState<'corner'|'edge'>('corner')
  const [autoSpacing,setAutoSpacing]=useState(true)
  const [manualGap,setManualGap]=useState('3')
  const [selectedSheetPhoto,setSelectedSheetPhoto]=useState(0)
  const [selectedSheetPhotos,setSelectedSheetPhotos]=useState<Set<number>>(new Set([0]))
  const [customSheetPositions,setCustomSheetPositions]=useState<Record<number,{x:number;y:number}>>({})
  const [arrangeDirection,setArrangeDirection]=useState<'rows'|'columns'>('rows')
  const [arrangeGap,setArrangeGap]=useState('3')
  const [outlinedPhotos,setOutlinedPhotos]=useState<Set<number>>(new Set())
  const [outlineAllCopies,setOutlineAllCopies]=useState(false)
  const photo=photos.find(p=>p.id===photoId)
  const pupilTargetMm=photoId!==null?(pupilTargets[photoId]??10):10
  const pupilPoints=photoId!==null?pupilPointsByPhoto[photoId]:undefined
  const preset=PRESETS.find(p=>p.id===presetId)
  const fw=presetId==='custom'?Number(customW):(preset?.width??35)
  const fh=presetId==='custom'?Number(customH):(preset?.height??45)
  const validSize=Number.isFinite(fw)&&Number.isFinite(fh)&&fw>=10&&fh>=10&&fw<=100&&fh<=100
  const qty=count==='custom'?Number(customCount):Number(count)
  const copyCounts=photos.map(p=>quantityMode==='global'?qty:Number(individualCounts[p.id]??'1'))
  const validQty=photos.length>0&&copyCounts.every(n=>Number.isInteger(n)&&n>=1&&n<=500)&&copyCounts.reduce((sum,n)=>sum+n,0)<=10000
  const totalCopies=validQty?copyCounts.reduce((sum,n)=>sum+n,0):0
  const flatCopies=useMemo(()=>{
    if(!validQty)return []
    const copies:Array<{photoId:number;photoIndex:number;copyIndex:number}>=[]
    let copyIndex=0
    photos.forEach((p,photoIndex)=>{
      for(let copy=0;copy<copyCounts[photoIndex];copy++)copies.push({photoId:p.id,photoIndex,copyIndex:copyIndex++})
    })
    return copies
  },[photos,quantityMode,qty,individualCounts,validQty])
  const copyLayoutKey=flatCopies.map(copy=>copy.photoId).join(',')
  const selectedPaper=PAPERS.find(p=>p.id===paperId)??PAPERS[0]
  const pw=orientation==='portrait'?selectedPaper.w:selectedPaper.h
  const ph=orientation==='portrait'?selectedPaper.h:selectedPaper.w
  const marginX=paperId==='4x6'?SAFE_MARGIN_X_4X6:MARGIN
  const marginY=paperId==='4x6'?SAFE_MARGIN_Y_4X6:MARGIN
  const requestedGap=Number(manualGap)
  const validGap=Number.isFinite(requestedGap)&&requestedGap>=0&&requestedGap<=20
  const edgeToEdge=showCutMarks&&cutMarkStyle==='edge'
  const layout=useMemo(()=>layoutFor(pw,ph,validSize?fw:35,validSize?fh:45,totalCopies,marginX,marginY,autoSpacing,validGap?requestedGap:GAP,edgeToEdge,arrangeDirection),[pw,ph,fw,fh,totalCopies,validSize,validQty,marginX,marginY,autoSpacing,validGap,requestedGap,edgeToEdge,arrangeDirection])
  const currentPage=Math.max(0,Math.min(page,layout.pages-1))
  const positionsForPage=(pageIndex:number)=>(layout.positions[pageIndex]??[]).map((pos,index)=>customSheetPositions[pageIndex*layout.capacity+index]??pos)
  const ratio=validSize?fw/fh:35/45
  const visibleCrop=image?cropRect(image.naturalWidth,image.naturalHeight,ratio,zoom,pan):null
  const brushCursorDiameter=visibleCrop&&cropFrameSize?maskBrushSize*cropFrameSize.width/visibleCrop.w:0

  useLayoutEffect(()=>{
    const stage=cropStageRef.current
    if(!stage||!validSize){setCropFrameSize(null);return}
    const updateSize=()=>{
      const availableWidth=Math.max(0,Math.min(420,stage.clientWidth-36))
      const availableHeight=Math.max(0,stage.clientHeight-36)
      const scale=Math.min(availableWidth/fw,availableHeight/fh)
      if(!Number.isFinite(scale)||scale<=0)return
      const next={width:fw*scale,height:fh*scale}
      setCropFrameSize(current=>current&&Math.abs(current.width-next.width)<.5&&Math.abs(current.height-next.height)<.5?current:next)
    }
    updateSize()
    const observer=new ResizeObserver(updateSize)
    observer.observe(stage)
    return()=>observer.disconnect()
  },[fw,fh,validSize])

  useEffect(()=>{
    setCustomSheetPositions({})
  },[copyLayoutKey,pw,ph,fw,fh,layout.capacity])

  useEffect(()=>{
    if(!layout.capacity||!totalCopies)return
    const pageStart=currentPage*layout.capacity
    const pageEnd=Math.min(totalCopies,pageStart+layout.capacity)
    if(selectedSheetPhoto<pageStart||selectedSheetPhoto>=pageEnd)setSelectedSheetPhoto(pageStart)
    setSelectedSheetPhotos(current=>{const next=new Set(Array.from(current).filter(index=>index>=pageStart&&index<pageEnd));return next.size?next:new Set([pageStart])})
  },[currentPage,layout.capacity,totalCopies,selectedSheetPhoto])

  useEffect(()=>{
    if(photoId===null&&photos.length)setPhotoId(photos[0].id)
    else if(photoId!==null&&!photos.some(p=>p.id===photoId))setPhotoId(photos[0]?.id??null)
  },[photos,photoId])

  useEffect(()=>{
    if(photoId!==previousPhotoIdRef.current){
      if(previousPhotoIdRef.current!==null)setCropSettings(current=>({...current,[previousPhotoIdRef.current as number]:{zoom,pan}}))
      previousPhotoIdRef.current=photoId
      dragRef.current=null
      maskBrushRef.current=null
      setMaskBrushMode(null)
      setMaskBucketMode(false)
      setMaskBrushCursor(null)
      setManualPupilSelection(false)
      setManualPupilPoints([])
      const saved=photoId===null?undefined:cropSettings[photoId]
      setZoom(saved?.zoom??1);setPan(saved?.pan??{x:0,y:0})
    }
  },[photoId])

  useEffect(()=>{
    if(photos.length>previousPhotoCountRef.current&&photos.length>0)setPhotoId(photos[photos.length-1].id)
    previousPhotoCountRef.current=photos.length
  },[photos])

  useEffect(()=>{
    setImage(null)
    if(!photo)return
    let cancelled=false
    const img=new Image();img.decoding='async'
    img.onload=()=>{if(!cancelled){setImage(img);setLoading(false);setStatus('Photo loaded. Drag to reposition and adjust zoom.')}}
    img.onerror=()=>{if(!cancelled){setLoading(false);setStatus('Unable to load this photo.')}}
    setLoading(true);img.src=photo.url
    return()=>{cancelled=true}
  },[photo?.id,photo?.url])

  useEffect(()=>{
    if(!validSize)return
    let cancelled=false
    Promise.all(photos.map(async p=>[p.id,await createPhotoCanvas(p,fw,fh,settingsByPhoto[p.id]??NEUTRAL_SETTINGS,cloneStrokesByPhoto[p.id]??[],cropSettings[p.id]?.zoom??1,cropSettings[p.id]?.pan??{x:0,y:0},backgroundMasks.get(p.id),backgroundColor,edgeSoftness,maskContraction)] as const))
      .then(entries=>{if(!cancelled)setPhotoCanvases(new Map(entries))})
      .catch(error=>{if(!cancelled)setStatus(error instanceof Error?error.message:'Unable to prepare imported photos.')})
    return()=>{cancelled=true}
  },[photos,fw,fh,validSize,cropSettings,settingsByPhoto,cloneStrokesByPhoto,backgroundMasks,backgroundColor,edgeSoftness,maskContraction])

  useEffect(()=>{
    if(!image){setProcessedImage(null);return}
    let cancelled=false
    const settings=photoId===null?NEUTRAL_SETTINGS:(settingsByPhoto[photoId]??NEUTRAL_SETTINGS)
    renderProcessedImageAsync(image,settings,{channel:'export'}).then(canvas=>{
      if(cancelled){canvas.width=0;canvas.height=0;return}
      if(photoId!==null&&cloneStrokesByPhoto[photoId]?.length)applyCloneStampStrokes(canvas,cloneStrokesByPhoto[photoId])
      setProcessedImage(canvas)
    }).catch(error=>{if(!cancelled)setStatus(error instanceof Error?error.message:'Unable to apply editor adjustments.')})
    return()=>{cancelled=true}
  },[image,photoId,settingsByPhoto,cloneStrokesByPhoto])

  useEffect(()=>{
    const canvas=cropRef.current
    if(!canvas||!image||!processedImage||!validSize)return
    canvas.width=px(fw);canvas.height=px(fh)
    const ctx=canvas.getContext('2d');if(!ctx)return
    const composed=composePhotoWithBackground(processedImage,photoId===null?undefined:backgroundMasks.get(photoId),backgroundColor,edgeSoftness,maskContraction)
    ctx.fillStyle=backgroundColor==='transparent'?'#ffffff':backgroundColor;ctx.fillRect(0,0,canvas.width,canvas.height)
    const r=cropRect(image.naturalWidth,image.naturalHeight,ratio,zoom,pan)
    ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high'
    ctx.drawImage(composed,r.x,r.y,r.w,r.h,0,0,canvas.width,canvas.height)
    composed.width=0;composed.height=0
  },[image,processedImage,photoId,backgroundMasks,backgroundColor,edgeSoftness,maskContraction,fw,fh,ratio,zoom,pan,validSize])

  useEffect(()=>{
    const canvas=sheetRef.current,photoCanvas=cropRef.current
    if(!canvas||!photoCanvas||!validSize||!validQty||!layout.capacity)return
    const scale=900/Math.max(pw,ph)
    canvas.width=Math.round(pw*scale);canvas.height=Math.round(ph*scale)
    const ctx=canvas.getContext('2d');if(!ctx)return
    ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height)
    const pageItems=positionsForPage(currentPage).map((pos,index)=>({pos,copy:flatCopies[currentPage*layout.capacity+index],index}))
    pageItems.forEach(({pos,copy,index})=>{
      if(!copy)return
      const x=pos.x*scale,y=pos.y*scale,w=fw*scale,h=fh*scale
      const source=copy.photoId===photoId?cropRef.current:photoCanvases.get(copy.photoId)
      if(source)ctx.drawImage(source,x,y,w,h)
      if(outlineAllCopies||outlinedPhotos.has(currentPage*layout.capacity+index)){ctx.save();ctx.strokeStyle='#222';ctx.lineWidth=Math.max(1,.18*scale);ctx.strokeRect(x,y,w,h);ctx.restore()}
      if(selectedSheetPhotos.has(currentPage*layout.capacity+index)){ctx.save();ctx.strokeStyle=currentPage*layout.capacity+index===selectedSheetPhoto?'#4c9ffe':'#e5a34b';ctx.lineWidth=Math.max(2,1.5*scale);ctx.strokeRect(x,y,w,h);ctx.restore()}
      if(showCutMarks&&cutMarkStyle==='corner')cutMarks(ctx,x,y,w,h,scale)
    })
    if(showCutMarks&&cutMarkStyle==='edge')drawEdgeToEdgeTicks(ctx,positionsForPage(currentPage),fw,fh,pw,ph,scale)
  },[image,processedImage,photoId,photoCanvases,flatCopies,fw,fh,pw,ph,layout,currentPage,validSize,validQty,zoom,pan,showCutMarks,cutMarkStyle,outlinedPhotos,outlineAllCopies,selectedSheetPhoto,selectedSheetPhotos,customSheetPositions])

  const removeActiveBackground=async()=>{
    if(!image||photoId===null||backgroundBusy)return
    const sourcePhotoId=photoId
    setBackgroundBusy(true)
    setStatus('Removing background locally…')
    try{
      const mask=await createPersonMask(image)
      if(previousPhotoIdRef.current!==sourcePhotoId){mask.width=0;mask.height=0;return}
      setBackgroundMasks(current=>new Map(current).set(sourcePhotoId,mask))
      setBackgroundHistory(current=>{const next=new Map(current);next.delete(sourcePhotoId);return next})
      setMaskBrushMode(null)
      setMaskBucketMode(false)
      setMaskBrushCursor(null)
      setStatus('Background removed. Choose a background colour or refine the mask.')
    }catch(error){
      setStatus(error instanceof Error?error.message:'Unable to remove the background.')
    }finally{setBackgroundBusy(false)}
  }
  const improveActiveMask=async()=>{
    if(!image||photoId===null||backgroundBusy)return
    const sourcePhotoId=photoId
    const existingMask=backgroundMasks.get(sourcePhotoId)
    if(!existingMask)return
    setBackgroundBusy(true)
    setStatus('Loading portrait refinement models. First use requires an internet connection and downloads approximately 500 MB…')
    try{
      const refinedMask=await refinePortraitMatte(image)
      if(previousPhotoIdRef.current!==sourcePhotoId){refinedMask.width=0;refinedMask.height=0;return}
      saveMaskHistory(sourcePhotoId,existingMask)
      setBackgroundMasks(current=>new Map(current).set(sourcePhotoId,refinedMask))
      setMaskBrushMode(null)
      setMaskBucketMode(false)
      setMaskBrushCursor(null)
      setStatus('Mask refinement applied. Use Undo last stroke to restore the previous mask.')
    }catch(error){
      setStatus(error instanceof Error?error.message:'Unable to improve the background mask.')
    }finally{setBackgroundBusy(false)}
  }
  const resetActiveBackground=()=>{
    if(photoId===null)return
    setBackgroundMasks(current=>{const next=new Map(current);next.delete(photoId);return next})
    setBackgroundHistory(current=>{const next=new Map(current);next.delete(photoId);return next})
    setMaskBrushMode(null)
    setMaskBucketMode(false)
    setMaskBrushCursor(null)
    setStatus('Original photo background restored.')
  }
  const undoMaskBrush=()=>{
    if(photoId===null)return
    const history=backgroundHistory.get(photoId)??[]
    if(!history.length)return
    const previous=history[history.length-1]
    setBackgroundMasks(current=>new Map(current).set(photoId,previous))
    setBackgroundHistory(current=>{const next=new Map(current);next.set(photoId,history.slice(0,-1));return next})
    setStatus('Last mask-brush stroke undone.')
  }
  const getMaskBrushPosition=(event:PointerEvent<HTMLDivElement>)=>{
    if(!visibleCrop)return null
    const bounds=event.currentTarget.getBoundingClientRect()
    const xRatio=Math.max(0,Math.min(1,(event.clientX-bounds.left)/Math.max(1,bounds.width)))
    const yRatio=Math.max(0,Math.min(1,(event.clientY-bounds.top)/Math.max(1,bounds.height)))
    return {xRatio,yRatio,x:visibleCrop.x+xRatio*visibleCrop.w,y:visibleCrop.y+yRatio*visibleCrop.h}
  }
  const saveMaskHistory=(sourcePhotoId:number,mask:HTMLCanvasElement)=>{
    const snapshot=document.createElement('canvas')
    snapshot.width=mask.width
    snapshot.height=mask.height
    snapshot.getContext('2d')?.drawImage(mask,0,0)
    setBackgroundHistory(current=>{const next=new Map(current);next.set(sourcePhotoId,[...(next.get(sourcePhotoId)??[]),snapshot].slice(-20));return next})
  }
  const eraseColorFillAt=(event:PointerEvent<HTMLDivElement>)=>{
    if(!image||photoId===null)return
    const position=getMaskBrushPosition(event)
    const mask=backgroundMasks.get(photoId)
    if(!position||!mask)return
    saveMaskHistory(photoId,mask)
    try{
      eraseConnectedColorFromMask(image,mask,position.x,position.y,maskColorTolerance)
      setBackgroundMasks(current=>new Map(current))
      setStatus('Connected color region erased. Undo the last stroke to restore it.')
    }catch(error){
      setStatus(error instanceof Error?error.message:'Unable to erase the color region.')
    }
  }
  const brushMaskAt=(event:PointerEvent<HTMLDivElement>,continueStroke:boolean)=>{
    const active=maskBrushRef.current
    const mask=active?backgroundMasks.get(active.photoId):undefined
    const position=getMaskBrushPosition(event)
    if(!active||!mask||!position)return
    const context=mask.getContext('2d')
    if(!context)return
    context.save()
    context.globalCompositeOperation=maskBrushMode==='erase'?'destination-out':'source-over'
    context.strokeStyle='rgba(255,255,255,1)'
    context.fillStyle='rgba(255,255,255,1)'
    context.lineWidth=maskBrushSize
    context.lineCap='round'
    context.lineJoin='round'
    context.beginPath()
    if(continueStroke){context.moveTo(active.lastX,active.lastY);context.lineTo(position.x,position.y)}
    else{context.moveTo(position.x,position.y);context.lineTo(position.x+.01,position.y)}
    context.stroke()
    context.restore()
    active.lastX=position.x;active.lastY=position.y
  }
  const updateActiveCrop=(nextZoom:number,nextPan:{x:number;y:number})=>{
    setZoom(nextZoom)
    setPan(nextPan)
    if(photoId!==null)setCropSettings(current=>({...current,[photoId]:{zoom:nextZoom,pan:nextPan}}))
  }

  const applyPupilDistance=(points:PupilCenters,targetMm:number)=>{
    if(!image||!validSize||!photoId)return
    const distance=Math.hypot(points.right.x-points.left.x,points.right.y-points.left.y)
    if(!Number.isFinite(distance)||distance<1){setStatus('Unable to calculate the pupil distance.');return}
    const baseW=image.naturalWidth/image.naturalHeight>ratio?image.naturalHeight*ratio:image.naturalWidth
    const nextZoom=targetMm*baseW/(distance*fw)
    if(nextZoom<1||nextZoom>3){
      setStatus('The selected photo cannot achieve '+targetMm+' mm pupil spacing within the current 1×–3× crop range. Adjust the photo size or use manual crop.')
      return
    }
    const midpoint={x:(points.left.x+points.right.x)/2,y:(points.left.y+points.right.y)/2}
    const cropW=baseW/nextZoom
    const baseH=image.naturalWidth/image.naturalHeight>ratio?image.naturalHeight:image.naturalWidth/ratio
    const cropH=baseH/nextZoom
    const nextPan={
      x:Math.max(-1,Math.min(1,2*(midpoint.x-image.naturalWidth/2)/(image.naturalWidth-cropW||1))),
      y:Math.max(-1,Math.min(1,2*(midpoint.y-image.naturalHeight/2)/(image.naturalHeight-cropH||1))),
    }
    updateActiveCrop(nextZoom,nextPan)
    setStatus('Pupil centres aligned to '+targetMm.toFixed(1)+' mm. You can still fine-tune the crop manually.')
  }

  const autoAlignPupils=async()=>{
    if(!image||photoId===null||detectingPupils)return
    const sourcePhotoId=photoId
    const sourceImage=image
    const targetMm=pupilTargetMm
    setDetectingPupils(true)
    setStatus('Detecting face and estimating pupil centres…')
    try{
      const points=await detectPupilCenters(sourceImage)
      if(previousPhotoIdRef.current!==sourcePhotoId)return
      setPupilPointsByPhoto(current=>({...current,[sourcePhotoId]:points}))
      applyPupilDistance(points,targetMm)
    }catch(error){
      setManualPupilPoints([])
      setManualPupilSelection(true)
      setStatus((error instanceof Error?error.message:'Automatic pupil detection failed.')+' Select the centre of the left pupil, then the right pupil on the photo.')
    }finally{
      setDetectingPupils(false)
    }
  }

  const selectManualPupil=(event:MouseEvent<HTMLDivElement>)=>{
    if(!manualPupilSelection||!image||!visibleCrop||!photoId)return
    const bounds=event.currentTarget.getBoundingClientRect()
    const px=Math.max(0,Math.min(1,(event.clientX-bounds.left)/Math.max(1,bounds.width)))
    const py=Math.max(0,Math.min(1,(event.clientY-bounds.top)/Math.max(1,bounds.height)))
    const point={x:visibleCrop.x+px*visibleCrop.w,y:visibleCrop.y+py*visibleCrop.h}
    if(manualPupilPoints.length===0){
      setManualPupilPoints([point])
      setStatus('First pupil selected. Now click the centre of the other pupil.')
      return
    }
    const points={left:manualPupilPoints[0],right:point}
    setManualPupilPoints([points.left,points.right])
    setPupilPointsByPhoto(current=>({...current,[photoId]:points}))
    setManualPupilSelection(false)
    applyPupilDistance(points,pupilTargetMm)
  }
  const onFiles=(event:ChangeEvent<HTMLInputElement>)=>{onAddPhotos(Array.from(event.target.files??[]));event.target.value=''}
  const pointerDown=(event:PointerEvent<HTMLDivElement>)=>{
    if(!image||manualPupilSelection)return
    if(maskBucketMode&&photoId!==null&&backgroundMasks.has(photoId)){
      eraseColorFillAt(event)
      return
    }
    if(maskBrushMode&&photoId!==null&&backgroundMasks.has(photoId)){
      const position=getMaskBrushPosition(event)
      if(!position)return
      event.currentTarget.setPointerCapture(event.pointerId)
      const mask=backgroundMasks.get(photoId)!
      saveMaskHistory(photoId,mask)
      setMaskBrushCursor({x:position.xRatio,y:position.yRatio})
      maskBrushRef.current={pointerId:event.pointerId,photoId,lastX:position.x,lastY:position.y}
      brushMaskAt(event,false)
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current={id:event.pointerId,x:event.clientX,y:event.clientY,pan}
  }
  const pointerMove=(event:PointerEvent<HTMLDivElement>)=>{
    if(maskBrushMode&&photoId!==null&&backgroundMasks.has(photoId)){
      const position=getMaskBrushPosition(event)
      setMaskBrushCursor(position?{x:position.xRatio,y:position.yRatio}:null)
    }else if(!maskBrushRef.current){
      setMaskBrushCursor(null)
    }
    if(maskBrushRef.current?.pointerId===event.pointerId){brushMaskAt(event,true);return}
    const d=dragRef.current;if(!d||d.id!==event.pointerId)return
    const b=event.currentTarget.getBoundingClientRect()
    setPan({x:Math.max(-1,Math.min(1,d.pan.x-(event.clientX-d.x)/Math.max(1,b.width)*2)),y:Math.max(-1,Math.min(1,d.pan.y-(event.clientY-d.y)/Math.max(1,b.height)*2))})
  }
  const pointerUp=(event:PointerEvent<HTMLDivElement>)=>{
    if(maskBrushRef.current?.pointerId===event.pointerId){
      const brushedPhotoId=maskBrushRef.current.photoId
      maskBrushRef.current=null
      setBackgroundMasks(current=>new Map(current))
      setStatus('Mask updated. Continue refining or undo the last stroke.')
      if(brushedPhotoId!==photoId)setMaskBrushMode(null)
      return
    }
    const d=dragRef.current
    if(d?.id===event.pointerId){
      const bounds=event.currentTarget.getBoundingClientRect()
      const finalPan={x:Math.max(-1,Math.min(1,d.pan.x-(event.clientX-d.x)/Math.max(1,bounds.width)*2)),y:Math.max(-1,Math.min(1,d.pan.y-(event.clientY-d.y)/Math.max(1,bounds.height)*2))}
      dragRef.current=null
      setPan(finalPan)
      if(photoId!==null)setCropSettings(current=>({...current,[photoId]:{zoom,pan:finalPan}}))
    }
  }
  const selectSheetPhoto=(event:MouseEvent<HTMLCanvasElement>)=>{
    const canvas=sheetRef.current
    if(!canvas||!layout.capacity)return
    const bounds=canvas.getBoundingClientRect()
    const x=(event.clientX-bounds.left)*canvas.width/Math.max(1,bounds.width)
    const y=(event.clientY-bounds.top)*canvas.height/Math.max(1,bounds.height)
    const scale=900/Math.max(pw,ph)
    const index=positionsForPage(currentPage).findIndex(pos=>x>=pos.x*scale&&x<=(pos.x+fw)*scale&&y>=pos.y*scale&&y<=(pos.y+fh)*scale)
    if(index>=0){
      const placementIndex=currentPage*layout.capacity+index
      setSelectedSheetPhoto(placementIndex)
      setSelectedSheetPhotos(current=>{
        if(event.ctrlKey||event.metaKey){const next=new Set(current);if(next.has(placementIndex))next.delete(placementIndex);else next.add(placementIndex);return next}
        return new Set([placementIndex])
      })
      const copy=flatCopies[placementIndex]
      if(copy)setPhotoId(copy.photoId)
    }
  }

  const alignSelectedPhotos=(alignment:'top'|'vertical-center'|'bottom'|'left'|'horizontal-center'|'right'|'center')=>{
    const pageStart=currentPage*layout.capacity
    const items=Array.from(selectedSheetPhotos).filter(index=>index>=pageStart&&index<pageStart+layout.capacity).map(index=>({index,pos:positionsForPage(currentPage)[index-pageStart]})).filter((item):item is {index:number;pos:{x:number;y:number}}=>!!item.pos)
    if(items.length<2){setStatus('Select at least two photos on this sheet. Hold Ctrl while clicking to select multiple photos.');return}
    const minX=Math.min(...items.map(item=>item.pos.x)),maxX=Math.max(...items.map(item=>item.pos.x+fw))
    const minY=Math.min(...items.map(item=>item.pos.y)),maxY=Math.max(...items.map(item=>item.pos.y+fh))
    setCustomSheetPositions(current=>{const next={...current};items.forEach(({index,pos})=>{next[index]={x:alignment==='left'?minX:alignment==='right'?maxX-fw:alignment==='horizontal-center'||alignment==='center'?(minX+maxX)/2-fw/2:pos.x,y:alignment==='top'?minY:alignment==='bottom'?maxY-fh:alignment==='vertical-center'||alignment==='center'?(minY+maxY)/2-fh/2:pos.y}});return next})
    setStatus('Aligned '+items.length+' selected photos.')
  }

  const arrangeSelectedPhotos=(direction: 'rows'|'columns'=arrangeDirection)=>{
    const pageStart=currentPage*layout.capacity
    const items=Array.from(selectedSheetPhotos).filter(index=>index>=pageStart&&index<pageStart+layout.capacity).sort((a,b)=>{const copyA=flatCopies[a],copyB=flatCopies[b];if(!copyA||!copyB)return a-b;return direction==='rows'?(copyA.copyIndex-copyB.copyIndex||copyA.photoIndex-copyB.photoIndex):(copyA.photoIndex-copyB.photoIndex||copyA.copyIndex-copyB.copyIndex)})
    const gap=Number(arrangeGap)
    if(items.length<2){setStatus('Select at least two photos on this sheet. Hold Ctrl while clicking to select multiple photos.');return}
    if(!Number.isFinite(gap)||gap<0||gap>20){setStatus('Arrangement spacing must be between 0 and 20 mm.');return}
    const maxCols=Math.max(1,Math.floor((pw-2*marginX+gap)/(fw+gap)))
    const maxRows=Math.max(1,Math.floor((ph-2*marginY+gap)/(fh+gap)))
    if(maxCols*maxRows<items.length){setStatus('The selected spacing is too large to fit all selected photos on this sheet. Reduce spacing or select fewer photos.');return}
    const columns=direction==='rows'?Math.min(maxCols,items.length):Math.ceil(items.length/Math.min(maxRows,items.length))
    const rows=direction==='rows'?Math.ceil(items.length/columns):Math.min(maxRows,items.length)
    const gridW=columns*fw+(columns-1)*gap,gridH=rows*fh+(rows-1)*gap
    // Centre the complete arranged grid on the physical sheet, not at the first selected photo.
    const startX=(pw-gridW)/2,startY=(ph-gridH)/2
    setCustomSheetPositions(current=>{const next={...current};items.forEach((index,i)=>{const col=direction==='rows'?i%columns:Math.floor(i/rows),row=direction==='rows'?Math.floor(i/columns):i%rows;next[index]={x:startX+col*(fw+gap),y:startY+row*(fh+gap)}});return next})
    setStatus('Arranged '+items.length+' selected photos '+(direction==='rows'?'left to right, then top to bottom':'top to bottom, then left to right')+' and centred on the sheet.')
  }

  const buildPages=async():Promise<SheetPagePayload[]>=>{
    if(!validSize||!validQty||!layout.capacity)throw new Error('The photo dimensions or sheet layout are invalid.')
    const canvases=new Map(photoCanvases)
    for(const p of photos)if(p.id===photoId&&cropRef.current)canvases.set(p.id,cropRef.current)
    const buffers=new Map<number,ArrayBuffer>()
    for(const p of photos){
      const source=canvases.get(p.id)
      if(!source)throw new Error('Photo is still loading: '+p.name)
      const blob=await new Promise<Blob|null>(resolve=>source.toBlob(resolve,'image/jpeg',.96))
      if(!blob)throw new Error('Unable to encode '+p.name)
      buffers.set(p.id,await blob.arrayBuffer())
    }
    return layout.positions.map((_,pageIndex)=>{
      const positions=positionsForPage(pageIndex)
      const scale=DPI/25.4
      const images=positions.map((pos,index)=>{
        const copy=flatCopies[pageIndex*layout.capacity+index]
        if(!copy)throw new Error('A sheet photo is missing.')
        return {buffer:buffers.get(copy.photoId)!,x:px(pos.x),y:px(pos.y),width:px(fw),height:px(fh)}
      })
      const lines:SheetPagePayload['lines']=[]
      positions.forEach((pos,index)=>{
        const photoIndex=pageIndex*layout.capacity+index
        const x=pos.x*scale,y=pos.y*scale,w=fw*scale,h=fh*scale,o=.8*scale,l=2*scale
        const add=(x1:number,y1:number,x2:number,y2:number,width=.18*scale,color='#555555')=>lines.push({x1,y1,x2,y2,width,color})
        if(showCutMarks&&cutMarkStyle==='corner'){
          add(x-o-l,y,x-o,y);add(x,y-o-l,x,y-o);add(x+w+o,y,x+w+o+l,y);add(x+w,y-o-l,x+w,y-o)
          add(x-o-l,y+h,x-o,y+h);add(x,y+h+o,x,y+h+o+l);add(x+w+o,y+h,x+w+o+l,y+h);add(x+w,y+h+o,x+w,y+h+o+l)
        }
        if(outlineAllCopies||outlinedPhotos.has(photoIndex)){add(x,y,x+w,y,.18*scale,'#222222');add(x+w,y,x+w,y+h,.18*scale,'#222222');add(x+w,y+h,x,y+h,.18*scale,'#222222');add(x,y+h,x,y,.18*scale,'#222222')}
      })
      if(showCutMarks&&cutMarkStyle==='edge'){
        edgeToEdgeTickSegments(positions,fw,fh,pw,ph).forEach(line=>lines.push({x1:line.x1*scale,y1:line.y1*scale,x2:line.x2*scale,y2:line.y2*scale,width:.15*scale,color:'#000000'}))
      }
      return {width:px(pw),height:px(ph),images,lines}
    })
  }

  const savePng=async()=>{
    if(!photos.length||busy||!validSize||!validQty||!layout.capacity)return
    setBusy(true);setStatus('Rendering print-ready PNG sheet(s)…')
    try{
      const canvases=new Map(photoCanvases)
      for(const p of photos)if(p.id===photoId&&cropRef.current)canvases.set(p.id,cropRef.current)
      const buffers:ArrayBuffer[]=[]
      for(let pageIndex=0;pageIndex<layout.positions.length;pageIndex++){
        const positions=positionsForPage(pageIndex)
        const canvas=document.createElement('canvas');canvas.width=px(pw);canvas.height=px(ph)
        const ctx=canvas.getContext('2d');if(!ctx)throw new Error('Unable to create the print sheet.')
        ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height)
        const scale=DPI/25.4
        positions.forEach((pos,index)=>{
          const x=pos.x*scale,y=pos.y*scale,w=fw*scale,h=fh*scale
          const photoIndex=pageIndex*layout.capacity+index
          const copy=flatCopies[photoIndex]
          const source=copy?.photoId===photoId?cropRef.current:copy?canvases.get(copy.photoId):undefined
          if(!source)throw new Error('A source photo is still loading.')
          ctx.drawImage(source,x,y,w,h)
          if(outlineAllCopies||outlinedPhotos.has(photoIndex)){ctx.save();ctx.strokeStyle='#222';ctx.lineWidth=Math.max(1,.18*scale);ctx.strokeRect(x,y,w,h);ctx.restore()}
          if(showCutMarks&&cutMarkStyle==='corner')cutMarks(ctx,x,y,w,h,scale)
        })
        if(showCutMarks&&cutMarkStyle==='edge')drawEdgeToEdgeTicks(ctx,positions,fw,fh,pw,ph,scale)
        const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/png'))
        canvas.width=0;canvas.height=0
        if(!blob)throw new Error('Unable to encode a PNG sheet.')
        buffers.push(await blob.arrayBuffer())
      }
      const result=await getBridge()?.saveExport?.({buffers,mime:'image/png',defaultName:'photo-sheet.png',format:'png',dpi:DPI})
      if(!result)throw new Error('Image export service is unavailable.')
      if(result.canceled)setStatus('PNG export canceled.')
      else if(!result.ok)throw new Error(result.error??'Unable to save PNG sheets.')
      else setStatus('PNG sheet(s) saved: '+(result.filePath??'complete'))
    }catch(error){setStatus(error instanceof Error?error.message:'Unable to save PNG sheets.')}
    finally{setBusy(false)}
  }

  const savePdf=async()=>{
    if(!photos.length||busy)return
    setBusy(true);setStatus('Preparing print-ready PDF…')
    try{
      const pages=await buildPages()
      const result=await getBridge()?.saveExport?.({mime:'image/jpeg',defaultName:'photo-sheet.pdf',format:'pdf',dpi:DPI,pdfPages:pages})
      if(!result)throw new Error('PDF export service is unavailable.')
      if(result.canceled)setStatus('PDF export canceled.')
      else if(!result.ok)throw new Error(result.error??'Unable to save PDF.')
      else setStatus('PDF saved: '+(result.filePath??'complete'))
    }catch(error){setStatus(error instanceof Error?error.message:'Unable to save PDF.')}
    finally{setBusy(false)}
  }
  const print=async()=>{
    if(!photos.length||busy)return
    setBusy(true);setStatus('Preparing print preview…')
    try{
      const pages=await buildPages()
      const result=await getBridge()?.openPrintPreview?.({pages,dpi:DPI})
      if(!result)throw new Error('Print preview service is unavailable.')
      if(!result.ok)throw new Error(result.error??'Unable to open print preview.')
      setStatus('Print preview opened.')
    }catch(error){setStatus(error instanceof Error?error.message:'Unable to open print preview.')}
    finally{setBusy(false)}
  }
  const changePreset=(id:string)=>{
    setPresetId(id);setPage(0);updateActiveCrop(1,{x:0,y:0})
    const p=PRESETS.find(item=>item.id===id)
    if(p){setCustomW(String(p.width));setCustomH(String(p.height))}
  }

  return <div className="passport-studio">
    <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif" multiple hidden onChange={onFiles}/>
    <header className="passport-header">
      <div className="passport-title"><button onClick={onClose} aria-label="Back">←</button><div><small>PHOTO PRODUCTION</small><h1>Passport &amp; Visa Studio</h1><p>Prepare ID photos and print multiple copies on one sheet.</p></div></div>
      <div className="passport-header-actions"><button className="passport-secondary" onClick={()=>fileRef.current?.click()}>+ Add photos</button><button className="passport-secondary" onClick={onClose}>Close studio</button></div>
    </header>
    <div className="passport-workspace">
      <aside className="passport-settings">
        <section><h2><span>01</span> Photo &amp; format</h2>
          <label>Source photo<select value={photoId??''} disabled={!photos.length} onChange={e=>setPhotoId(Number(e.target.value))}>{photos.length?photos.map(p=><option key={p.id} value={p.id}>{p.name}</option>):<option value="">No photos loaded</option>}</select></label>
          <label>Country / document preset<select value={presetId} onChange={e=>changePreset(e.target.value)}><optgroup label="Verified common presets">{PRESETS.map(p=><option key={p.id} value={p.id}>{p.label}</option>)}</optgroup><option value="custom">Custom dimensions</option></select></label>
          {presetId==='custom'?<div className="passport-dimensions"><label>Width (mm)<input type="number" min="10" max="100" step=".1" value={customW} onChange={e=>setCustomW(e.target.value)}/></label><label>Height (mm)<input type="number" min="10" max="100" step=".1" value={customH} onChange={e=>setCustomH(e.target.value)}/></label></div>:<div className="passport-spec"><strong>{fw} × {fh} mm</strong><span>{preset?.country} · {preset?.label.split('·')[0]}</span></div>}
          <div className="passport-guidance"><strong>Photo guidance</strong><p>{preset?.note??'Enter the exact dimensions required by the issuing authority.'}</p>{preset&&<a href={preset.source} target="_blank" rel="noreferrer">Official requirements ↗</a>}</div>
        </section>
        <section><h2><span>02</span> Crop &amp; position</h2><div className="passport-pupil-tools"><div className="passport-zoom-label"><label htmlFor="passport-pupil-distance">Pupil-to-pupil distance</label><output>{pupilTargetMm.toFixed(1)} mm</output></div><input id="passport-pupil-distance" type="range" min="5" max="20" step=".5" value={pupilTargetMm} onChange={e=>{const value=Number(e.target.value);if(photoId!==null)setPupilTargets(current=>({...current,[photoId]:value}));if(pupilPoints&&photoId!==null)applyPupilDistance(pupilPoints,value)}}/><button className="passport-secondary" disabled={!image||detectingPupils||!validSize} onClick={()=>void autoAlignPupils()}>{detectingPupils?"Detecting eyes…":"Detect pupils & auto-align"}</button><p className="passport-help">10 mm default. Face detection locates the eyes; OpenCV estimates pupil centres. Results depend on lighting, eye visibility and glasses.</p>{manualPupilSelection&&<div className="passport-manual-prompt"><strong>Select pupils on the photo</strong><p>Click the centre of the first pupil, then the centre of the second pupil.</p><button className="passport-secondary" onClick={()=>{setManualPupilSelection(false);setManualPupilPoints([]);setStatus('Manual pupil selection canceled.')}}>Cancel manual selection</button></div>}{pupilPoints&&<button className="passport-secondary" onClick={()=>{if(photoId!==null)setPupilPointsByPhoto(current=>{const next={...current};delete next[photoId];return next});setManualPupilPoints([]);setManualPupilSelection(true);setStatus('Click the centre of the first pupil, then the second pupil.')}}>Select pupils manually / adjust points</button>}</div><div className="passport-zoom-label"><label htmlFor="passport-zoom">Zoom</label><output>{zoom.toFixed(2)}×</output></div><input id="passport-zoom" type="range" min="1" max="3" step=".01" value={zoom} onChange={e=>updateActiveCrop(Number(e.target.value),pan)}/><p className="passport-help">Drag the photo to reposition it. The crop keeps the selected physical aspect ratio.</p><button className="passport-link" onClick={()=>updateActiveCrop(1,{x:0,y:0})}>Reset crop position</button></section>
        <section className="passport-background-tools">
          <h2><span>03</span> Background removal</h2>
          <button className="passport-primary" disabled={!image||backgroundBusy} onClick={()=>void removeActiveBackground()}>{backgroundBusy?'Removing background…':'Remove background'}</button>
          {backgroundBusy&&<ProgressBar message="Removing background…" showMessage={false} />}
          <button className="passport-secondary" disabled={!image||!backgroundMasks.has(photoId??-1)} onClick={resetActiveBackground}>Restore original background</button>
          {backgroundMasks.has(photoId??-1)&&<>
            <button className="passport-secondary" disabled={backgroundBusy} onClick={()=>void improveActiveMask()}>Improve mask</button>
            <p className="passport-help">Optional AI refinement combines BiRefNet portrait segmentation with MODNet hair matting to improve shadows, holes, hair and subject edges. Models download on first use and run locally afterward.</p>
            <label>Background colour
              <select value={backgroundColor} onChange={e=>setBackgroundColor(e.target.value)}>
                <option value="#ffffff">White</option><option value="#eaf4ff">Light blue</option><option value="#f2f2f2">Light grey</option><option value="transparent">Transparent preview</option>
              </select>
            </label>
            <label className="passport-color-control">Custom colour <input type="color" value={backgroundColor.startsWith('#')?backgroundColor:'#ffffff'} onChange={e=>setBackgroundColor(e.target.value)}/></label>
            <label>Edge softness <output>{edgeSoftness.toFixed(1)} px</output><input type="range" min="0" max="6" step=".5" value={edgeSoftness} onChange={e=>setEdgeSoftness(Number(e.target.value))}/></label>
            <div className="passport-mask-brush">
              <strong>Mask refinement</strong>
              <div>
                <button type="button" className={maskBrushMode==='restore'?'passport-primary':'passport-secondary'} onClick={()=>{setMaskBucketMode(false);setMaskBrushCursor(null);setMaskBrushMode(maskBrushMode==='restore'?null:'restore')}}>Restore subject</button>
                <button type="button" className={maskBrushMode==='erase'?'passport-primary':'passport-secondary'} onClick={()=>{setMaskBucketMode(false);setMaskBrushCursor(null);setMaskBrushMode(maskBrushMode==='erase'?null:'erase')}}>Erase subject</button>
                <button type="button" className={maskBucketMode?'passport-primary':'passport-secondary'} onClick={()=>{setMaskBrushMode(null);setMaskBrushCursor(null);setMaskBucketMode(current=>!current)}}>Bucket erase</button>
              </div>
              <label>Brush size <output>{maskBrushSize} px</output><input type="range" min="5" max="150" step="1" value={maskBrushSize} onChange={e=>setMaskBrushSize(Number(e.target.value))}/></label>
              {maskBucketMode&&<label>Color tolerance <output>{maskColorTolerance}</output><input type="range" min="0" max="100" step="1" value={maskColorTolerance} onChange={e=>setMaskColorTolerance(Number(e.target.value))}/></label>}
              <label>Mask contraction <output>{maskContraction} px</output><input type="range" min="0" max="10" step="1" value={maskContraction} onChange={e=>setMaskContraction(Number(e.target.value))}/></label>
              <button type="button" className="passport-secondary" disabled={!(backgroundHistory.get(photoId??-1)?.length)} onClick={undoMaskBrush}>Undo last stroke</button>
              <p className="passport-help">{maskBucketMode?'Click a color to erase its connected region. Increase tolerance to include nearby shades.':maskBrushMode?'Paint directly on the photo. '+(maskBrushMode==='restore'?'Restore missed subject areas.':'Erase leftover background areas.'):'Choose a brush or bucket erase to refine the selection. Contract the mask to remove background fringe.'}</p>
            </div>
          </>}
          <p className="passport-help">Runs locally on this device. Your original photo is preserved. The edited background is included in the sheet, PDF, PNG and print preview.</p>
        </section>
      </aside>
      <main className="passport-photo">
        <div className="passport-panel-title"><div><h2>Photo preparation</h2><p>Crop preview · Manual face positioning</p></div>{image&&<span className="passport-loaded">● Photo loaded</span>}</div>
        <div className="passport-crop-stage" ref={cropStageRef}>
          {loading ? (
            <div className="passport-empty"><ProgressBar message="Loading photo…" /></div>
          ) : image ? (
            <div
              className="passport-crop-frame"
              style={{
                width: cropFrameSize ? `${cropFrameSize.width}px` : undefined,
                height: cropFrameSize ? `${cropFrameSize.height}px` : undefined,
                aspectRatio: `${fw} / ${fh}`,
                cursor: manualPupilSelection || maskBrushMode || maskBucketMode ? 'crosshair' : undefined,
              }}
              onPointerDown={pointerDown}
              onPointerMove={pointerMove}
              onPointerUp={pointerUp}
              onPointerCancel={pointerUp}
              onPointerLeave={() => setMaskBrushCursor(null)}
              onClick={selectManualPupil}
            >
              <canvas ref={cropRef}/>
              {visibleCrop&&manualPupilPoints.map((point,index)=><span key={index} className="passport-pupil-marker" style={{left:((point.x-visibleCrop.x)/visibleCrop.w*100)+'%',top:((point.y-visibleCrop.y)/visibleCrop.h*100)+'%'}}>{index+1}</span>)}
              {maskBrushMode&&photoId!==null&&backgroundMasks.has(photoId)&&maskBrushCursor&&brushCursorDiameter>0&&(
                <span
                  aria-hidden="true"
                  className="passport-mask-brush-cursor"
                  style={{
                    left: `${maskBrushCursor.x*100}%`,
                    top: `${maskBrushCursor.y*100}%`,
                    width: `${brushCursorDiameter}px`,
                    height: `${brushCursorDiameter}px`,
                  }}
                />
              )}
              <div className="passport-guides"><i/><i/><b/><b/></div>
            </div>
          ) : (
            <div className="passport-empty"><strong>Choose a photo to get started</strong><p>Import a portrait or select one from your existing photo library.</p><button className="passport-primary" onClick={()=>fileRef.current?.click()}>Import photo</button></div>
          )}
        </div>
        <div className="passport-photo-meta"><span>{photo?.name??'No photo selected'}</span><span>{validSize?fw+' × '+fh+' mm · 300 DPI output':'Enter valid dimensions'}</span></div>
        <p className="passport-disclaimer">Automatic pupil alignment is an estimate, not a document-authority certification. Review the crop before printing.</p>
      </main>
      <aside className="passport-sheet">
        <div className="passport-panel-title"><div><h2>Print sheet</h2><p>Arrange and preview copies</p></div></div>
        <label>Paper size<select value={paperId} onChange={e=>{setPaperId(e.target.value);setPage(0)}}>{PAPERS.map(p=><option key={p.id} value={p.id}>{p.label}</option>)}</select></label>
        <label>Orientation<select value={orientation} onChange={e=>{setOrientation(e.target.value as 'portrait'|'landscape');setPage(0)}}><option value="portrait">Portrait</option><option value="landscape">Landscape</option></select></label>
        <label>Copy quantity mode<select value={quantityMode} onChange={e=>{setQuantityMode(e.target.value as 'global'|'individual');setPage(0);setSelectedSheetPhoto(0)}}><option value="global">Global — same copies for every photo</option><option value="individual">Individual — set each photo</option></select></label>
        {quantityMode === 'global' ? (
          <>
            <label>Copies per photo<select value={count} onChange={e=>{setCount(e.target.value);setPage(0)}}>{[1,2,4,6,8,10,12,16,20,24].map(n=><option key={n} value={n}>{n} copies each</option>)}<option value="custom">Custom number…</option></select></label>
            {count==='custom'&&<label>Custom copies per photo (1–500)<input type="number" min="1" max="500" value={customCount} onChange={e=>{setCustomCount(e.target.value);setPage(0)}}/></label>}
          </>
        ) : (
          <div className="passport-photo-quantities"><strong>Copies for each imported photo</strong>{photos.map(p=><label key={p.id}>{p.name}<input type="number" min="1" max="500" value={individualCounts[p.id]??'1'} onChange={e=>{setIndividualCounts(current=>({...current,[p.id]:e.target.value}));setPage(0)}}/></label>)}</div>
        )}
        <div className="passport-sheet-options"><label><input type="checkbox" checked={autoSpacing} onChange={e=>setAutoSpacing(e.target.checked)}/> Auto spacing (fit photos to sheet)</label></div>
        {!autoSpacing&&<label>Photo spacing (mm)<input type="number" min="0" max="20" step=".1" value={manualGap} onChange={e=>setManualGap(e.target.value)}/></label>}
        <div className="passport-sheet-options">
          <label><input type="checkbox" checked={showCutMarks} onChange={e=>setShowCutMarks(e.target.checked)}/> Cut marks</label>
        </div>
        {showCutMarks&&<label>Cut mark style<select value={cutMarkStyle} onChange={e=>setCutMarkStyle(e.target.value as 'corner'|'edge')}><option value="corner">Corner marks</option><option value="edge">Edge-to-edge (imposition)</option></select></label>}
        <div className="passport-sheet-options">
          <label><input type="checkbox" checked={outlineAllCopies} onChange={e=>setOutlineAllCopies(e.target.checked)}/> Outline all copies</label>
          <label><input type="checkbox" checked={outlinedPhotos.has(selectedSheetPhoto)} disabled={selectedSheetPhoto>=totalCopies||!layout.capacity} onChange={e=>setOutlinedPhotos(current=>{const next=new Set(current);if(e.target.checked)next.add(selectedSheetPhoto);else next.delete(selectedSheetPhoto);return next})}/> Outline selected photo {Math.min(selectedSheetPhoto+1,Math.max(1,totalCopies))}</label>
        </div>
        <p className="passport-help">Click to select one photo. Hold Ctrl and click to add or remove photos from the selection. Selected: {selectedSheetPhotos.size}</p>
        {paperId==='4x6'&&<p className="passport-help">4×6 safe margins: 42 px left/right · 55 px top/bottom at 300 DPI.</p>}
        <div className="passport-sheet-preview">{photos.length>0&&validSize&&validQty&&layout.capacity>0?<canvas ref={sheetRef} onClick={selectSheetPhoto} style={{cursor:'pointer'}}/>:<span>{layout.capacity===0?'This photo size does not fit on the selected paper.':'Import photos and set valid copy quantities.'}</span>}</div>
        <div className="passport-align-toolbar" aria-label="Align selected photos">
          <button type="button" title="Align top edges" aria-label="Align top edges" disabled={selectedSheetPhotos.size<2} onClick={()=>alignSelectedPhotos('top')}><span>↥</span></button>
          <button type="button" title="Align vertical centers" aria-label="Align vertical centers" disabled={selectedSheetPhotos.size<2} onClick={()=>alignSelectedPhotos('vertical-center')}><span>↕</span></button>
          <button type="button" title="Align bottom edges" aria-label="Align bottom edges" disabled={selectedSheetPhotos.size<2} onClick={()=>alignSelectedPhotos('bottom')}><span>↧</span></button>
          <button type="button" title="Align left edges" aria-label="Align left edges" disabled={selectedSheetPhotos.size<2} onClick={()=>alignSelectedPhotos('left')}><span>↤</span></button>
          <button type="button" title="Align horizontal centers" aria-label="Align horizontal centers" disabled={selectedSheetPhotos.size<2} onClick={()=>alignSelectedPhotos('horizontal-center')}><span>↔</span></button>
          <button type="button" title="Align right edges" aria-label="Align right edges" disabled={selectedSheetPhotos.size<2} onClick={()=>alignSelectedPhotos('right')}><span>↦</span></button>
          <button type="button" title="Align centers on both axes" aria-label="Align centers on both axes" disabled={selectedSheetPhotos.size<2} onClick={()=>alignSelectedPhotos('center')}><span>⊙</span></button>
        </div>
        <div className="passport-arrange-controls"><label>Arrange<select value={arrangeDirection} onChange={e=>{setArrangeDirection(e.target.value as 'rows'|'columns');setCustomSheetPositions({})}}><option value="rows">Left to right, then top to bottom</option><option value="columns">Top to bottom, then left to right</option></select></label><label>Spacing (mm)<input type="number" min="0" max="20" step=".1" value={arrangeGap} onChange={e=>setArrangeGap(e.target.value)}/></label><button className="passport-secondary" disabled={selectedSheetPhotos.size<2} onClick={()=>arrangeSelectedPhotos()}>Arrange selected</button></div>
        <div className="passport-stats"><div><span>Photos per sheet</span><strong>{layout.capacity||'—'}</strong></div><div><span>Total copies / pages</span><strong>{totalCopies||'—'} / {layout.pages||'—'}</strong></div></div>
        {layout.pages>1&&<div className="passport-page-nav"><button disabled={currentPage===0} onClick={()=>setPage(p=>Math.max(0,p-1))}>‹</button><span>Page {currentPage+1} of {layout.pages}</span><button disabled={currentPage>=layout.pages-1} onClick={()=>setPage(p=>Math.min(layout.pages-1,p+1))}>›</button></div>}
        <div className="passport-actions"><button className="passport-secondary" disabled={!image||!validSize||!validQty||!layout.capacity||busy} onClick={()=>void savePdf()}>Save PDF</button><button className="passport-secondary" disabled={!image||!validSize||!validQty||!layout.capacity||busy} onClick={()=>void savePng()}>Save PNG</button><button className="passport-primary" disabled={!image||!validSize||!validQty||!layout.capacity||busy} onClick={()=>void print()}>{busy?'Preparing…':'Print sheet'}</button></div>
        <p className="passport-help">Copies are grouped by source photo (111, 222, 333). Edge-to-edge keeps photos touching and places short crop marks only around the outside of the photo array. Remaining copies continue onto additional pages automatically.</p>
      </aside>
    </div>
    <footer className="passport-status">{busy?<ProgressBar message={status || 'Working…'} />:<span>{status}</span>}<span>Passport &amp; Visa Studio</span></footer>
  </div>
}
