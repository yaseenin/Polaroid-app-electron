import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { PDFDocument } from 'pdf-lib'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import QRCode from 'qrcode'
import { getBridge, type SheetPagePayload } from '../lib/bridge'
import './IDCardStudio.css'

;(pdfjsLib as unknown as { GlobalWorkerOptions: { workerSrc: string } }).GlobalWorkerOptions.workerSrc =
  new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString()

type Side = { dataUrl: string; name: string; zoom: number; rotation: number }
type TextLayer = { id: string; text: string; x: number; y: number; size: number; color: string; bold: boolean }
type Card = { id: string; name: string; front: Side | null; back: Side | null; quantity: number; notes: string; textLayers: TextLayer[]; logo: string | null; qrText: string; barcodeText: string }
type Paper = 'a4' | '4x6'
type Mode = 'front' | 'back' | 'side' | 'duplex'
type Profile = { name: string; flip: 'longEdge' | 'shortEdge'; mirrorX: boolean; mirrorY: boolean; rotate: number; scale: number; offsetX: number; offsetY: number; paper: Paper }
const cardWidth = 84
const cardHeight = 56
const DPI = 300
const mmPx = (mm: number) => Math.round(mm / 25.4 * DPI)
const makeId = () => crypto.randomUUID()
const emptyCard = (): Card => ({ id: makeId(), name: 'Card', front: null, back: null, quantity: 1, notes: '', textLayers: [], logo: null, qrText: '', barcodeText: '' })
const paperSize = (paper: Paper) => paper === 'a4' ? { w: 210, h: 297 } : { w: 152.4, h: 101.6 }
const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = () => reject(new Error('Unable to load image')); image.src = src })
const fileDataUrl = (file: File) => new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error); reader.readAsDataURL(file) })
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))

async function pdfPages(file: File): Promise<Array<{ dataUrl: string; name: string }>> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const doc = await pdfjsLib.getDocument({ data: bytes, useSystemFonts: true }).promise
  const pages: Array<{ dataUrl: string; name: string }> = []
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n)
    const base = page.getViewport({ scale: 2 })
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

function drawFitted(ctx: CanvasRenderingContext2D, dataUrl: string, x: number, y: number, w: number, h: number, zoom = 1, rotation = 0, mirrorX = false, mirrorY = false) {
  return loadImage(dataUrl).then(image => {
    ctx.save(); ctx.translate(x + w / 2, y + h / 2); ctx.rotate(rotation * Math.PI / 180); ctx.scale(mirrorX ? -1 : 1, mirrorY ? -1 : 1)
    const scale = Math.max(w / image.width, h / image.height) * zoom
    const dw = image.width * scale, dh = image.height * scale
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image, -dw / 2, -dh / 2, dw, dh); ctx.restore()
  })
}

function cropImage(side: Side | null, canvas: HTMLCanvasElement, x: number, y: number, w: number, h: number, backProfile?: Profile) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return Promise.resolve()
  ctx.fillStyle = '#fff'; ctx.fillRect(x, y, w, h)
  if (!side) return Promise.resolve()
  return drawFitted(ctx, side.dataUrl, x, y, w, h, side.zoom * (backProfile?.scale ?? 1), side.rotation + (backProfile?.rotate ?? 0), backProfile?.mirrorX, backProfile?.mirrorY)
}

async function makeCardCanvas(card: Card, side: 'front' | 'back', profile: Profile, cardWidth: number, cardHeight: number): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas'); canvas.width = mmPx(cardWidth); canvas.height = mmPx(cardHeight)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Unable to create card canvas.')
  await cropImage(card[side], canvas, 0, 0, canvas.width, canvas.height, side === 'back' ? profile : undefined)
  if (card.logo) {
    const logo = await loadImage(card.logo)
    const width = canvas.width * .18, height = width * logo.height / logo.width
    ctx.drawImage(logo, canvas.width - width - 24, 24, width, height)
  }
  for (const layer of card.textLayers) {
    ctx.save(); ctx.fillStyle = layer.color; ctx.font = (layer.bold ? 'bold ' : '') + Math.max(8, mmPx(layer.size)) + 'px Arial'
    ctx.fillText(layer.text, mmPx(layer.x), mmPx(layer.y)); ctx.restore()
  }
  if (card.barcodeText.trim()) {
    const patterns: Record<string, string> = { '0':'nnnwwnwnn','1':'wnnwnnnnw','2':'nnwwnnnnw','3':'wnwwnnnnn','4':'nnnwwnnnw','5':'wnnwwnnnn','6':'nnwwwnnnn','7':'nnnwnnwnw','8':'wnnwnnwnn','9':'nnwwnnwnn','A':'wnnnnwnnw','B':'nnwnnwnnw','C':'wnwnnwnnn','D':'nnnnwwnnw','E':'wnnnwwnnn','F':'nnwnwwnnn','G':'nnnnnwwnw','H':'wnnnnwwnn','I':'nnwnnwwnn','J':'nnnnwwwnn','K':'wnnnnnnww','L':'nnwnnnnww','M':'wnwnnnnwn','N':'nnnnwnnww','O':'wnnnwnnwn','P':'nnwnwnnwn','Q':'nnnnnnwww','R':'wnnnnnwwn','S':'nnwnnnwwn','T':'nnnnwnwwn','U':'wwnnnnnnw','V':'nwwnnnnnw','W':'wwwnnnnnn','X':'nwnnwnnnw','Y':'wwnnwnnnn','Z':'nwwnwnnnn','-':'nwnnnnwnw','.':'wwnnnnwnn',' ':'nwwnnnwnn','
    const qr = await QRCode.toDataURL(card.qrText, { margin: 1, width: 256 })
    const image = await loadImage(qr); const size = mmPx(15)
    ctx.drawImage(image, canvas.width - size - 20, canvas.height - size - 20, size, size)
  }
  return canvas
}

function cardPositions(paper: Paper, orientation: 'portrait' | 'landscape', count: number, mode: Mode, gap: number, margin: number, cardWidth: number, cardHeight: number) {
  const p = paperSize(paper)
  const sw = orientation === 'portrait' ? p.w : p.h
  const sh = orientation === 'portrait' ? p.h : p.w
  const cardW = mode === 'side' ? cardWidth * 2 + gap : cardWidth
  const cols = Math.max(0, Math.floor((sw - 2 * margin + gap) / (cardW + gap)))
  const rows = Math.max(0, Math.floor((sh - 2 * margin + gap) / (cardHeight + gap)))
  const capacity = cols * rows
  const pages = capacity ? Math.ceil(count / capacity) : 0
  return { sw, sh, cols, rows, capacity, pages, cardW, positions: Array.from({ length: capacity }, (_, i) => ({ x: margin + (i % cols) * (cardW + gap), y: margin + Math.floor(i / cols) * (cardHeight + gap) })) }
}

async function canvasBuffer(canvas: HTMLCanvasElement) { const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('Unable to encode page')), 'image/png')); return blob.arrayBuffer() }

export function IDCardStudio({ onClose }: { onClose: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const csvRef = useRef<HTMLInputElement>(null)
  const logoRef = useRef<HTMLInputElement>(null)
  const [cards, setCards] = useState<Card[]>([emptyCard()])
  const [selectedId, setSelectedId] = useState(cards[0].id)
  const [activeSide, setActiveSide] = useState<'front' | 'back'>('front')
  const [paper, setPaper] = useState<Paper>('a4')
  const [cardPreset, setCardPreset] = useState<'standard'|'cr80'|'custom'>('standard')
  const [cardWidth, setCardWidth] = useState(84)
  const [cardHeight, setCardHeight] = useState(56)
  const [orientation, setOrientation] = useState<'portrait' | 'landscape'>('portrait')
  const [mode, setMode] = useState<Mode>('front')
  const [gap, setGap] = useState(4)
  const [margin, setMargin] = useState(5)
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
  const [barcodeText, setBarcodeText] = useState('')
  const [showCalibration, setShowCalibration] = useState(false)
  const selected = cards.find(card => card.id === selectedId) ?? cards[0]
  const layout = useMemo(() => {
    const total = cards.reduce((sum, card) => sum + card.quantity, 0)
    return cardPositions(paper, orientation, total, mode, gap, margin, cardWidth, cardHeight)
  }, [cards, paper, orientation, mode, gap, margin, cardWidth, cardHeight])
  const updateCard = (id: string, patch: Partial<Card>) => setCards(current => current.map(card => card.id === id ? { ...card, ...patch } : card))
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
            card.front = { ...pages[i], zoom: 1, rotation: 0 }
            if (pages[i + 1]) card.back = { ...pages[i + 1], zoom: 1, rotation: 0 }
            additions.push(card)
          }
        } else if (file.type.startsWith('image/')) {
          const dataUrl = await fileDataUrl(file)
          const mapping = csvMap.find(row => row.filename.toLowerCase() === file.name.toLowerCase()); const card = emptyCard(); card.name = mapping?.name ?? file.name; card.quantity = mapping?.quantity ?? 1
          card[activeSide] = { dataUrl, name: file.name, zoom: 1, rotation: 0 }
          additions.push(card)
        }
      }
      if (!additions.length) throw new Error('Choose JPG, PNG, WebP or PDF files.')
      setCards(current => current.length === 1 && !current[0].front && !current[0].back ? additions : [...current, ...additions])
      setSelectedId(additions[0].id); setStatus('Imported ' + additions.length + ' card record(s). PDF pages are paired front then back.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Import failed.') }
    finally { setBusy(false) }
  }

  const onFiles = (event: ChangeEvent<HTMLInputElement>) => { void importFiles(Array.from(event.target.files ?? [])); event.target.value = '' }
  const updateQuantity = (value: number) => { if (selected) updateCard(selected.id, { quantity: clamp(Math.round(value || 1), 1, 500) }) }
  const addTextLayer = () => {
    if (!selected) return
    const layer: TextLayer = { id: makeId(), text: designerText, x: 5, y: 8 + selected.textLayers.length * 6, size: designerSize, color: designerColor, bold: false }
    updateCard(selected.id, { textLayers: [...selected.textLayers, layer] })
  }
  const importLogo = async (file?: File) => { if (file && selected) updateCard(selected.id, { logo: await fileDataUrl(file) }) }

  const generatePages = async (): Promise<{ pages: HTMLCanvasElement[]; width: number; height: number }> => {
    const incomplete = cards.filter(card => card.quantity > 0 && (mode === 'front' ? !card.front : mode === 'back' ? !card.back : !card.front || !card.back))
    if (incomplete.length) throw new Error('Missing required ' + (mode === 'front' ? 'front' : mode === 'back' ? 'back' : 'front or back') + ' side for: ' + incomplete.slice(0, 5).map(card => card.name).join(', '))
    if (!layout.capacity) throw new Error('The selected card size does not fit this paper with the selected margins and orientation.')
    if (layout.pages > 200) throw new Error('This job would create more than 200 sheets. Reduce quantities.')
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
        const x = mmPx(pos.x + profile.offsetX), y = mmPx(pos.y + profile.offsetY), w = mmPx(CARD_W), h = mmPx(CARD_H)
        if (mode === 'front' || mode === 'duplex' || mode === 'side') {
          const front = await makeCardCanvas(card, 'front', profile, cardWidth, cardHeight)
          ctx.drawImage(front, x, y, w, h); front.width = 0; front.height = 0
        }
        if (mode === 'back' || mode === 'side') {
          const back = await makeCardCanvas(card, 'back', profile, cardWidth, cardHeight)
          if (mode === 'side') ctx.drawImage(back, x + w + mmPx(gap), y, w, h)
          else ctx.drawImage(back, x, y, w, h)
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
      for (let pageIndex = 0; pageIndex < layout.pages; pageIndex++) {
        const backCanvas = document.createElement('canvas'); backCanvas.width = mmPx(widthMm); backCanvas.height = mmPx(heightMm)
        const ctx = backCanvas.getContext('2d'); if (!ctx) throw new Error('Unable to render duplex back page.')
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, backCanvas.width, backCanvas.height)
        const batch = expanded.slice(pageIndex * layout.capacity, (pageIndex + 1) * layout.capacity)
        for (let i = 0; i < batch.length; i++) {
          const card = batch[i], pos = layout.positions[i]
          const x = mmPx(pos.x + profile.offsetX), y = mmPx(pos.y + profile.offsetY)
          const back = await makeCardCanvas(card, 'back', profile, cardWidth, cardHeight)
          ctx.drawImage(back, x, y, mmPx(CARD_W), mmPx(CARD_H)); back.width = 0; back.height = 0
        }
        output.push(backCanvas)
      }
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
      const blob = new Blob([bytes], { type: 'application/pdf' })
      const url = URL.createObjectURL(blob); const anchor = document.createElement('a')
      anchor.href = url; anchor.download = 'id-card-sheets.pdf'; anchor.click(); URL.revokeObjectURL(url)
      setStatus('PDF exported at 300 DPI with exact sheet dimensions.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'PDF export failed.') }
    finally { setBusy(false) }
  }

  const savePng = async () => {
    setBusy(true)
    try {
      const result = await generatePages()
      result.pages.forEach((canvas, index) => { const anchor = document.createElement('a'); anchor.href = canvas.toDataURL('image/png'); anchor.download = 'id-card-sheet-' + (index + 1) + '.png'; anchor.click(); canvas.width = 0; canvas.height = 0 })
      setStatus('PNG sheet export complete.')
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
        pages.push({ width: result.width, height: result.height, images: [{ buffer, x: 0, y: 0, width: result.width, height: result.height }], lines: [] })
        canvas.width = 0; canvas.height = 0
      }
      const opened = await bridge.openPrintPreview({ pages, dpi: DPI })
      if (!opened.ok) throw new Error(opened.error || 'Unable to open print preview.')
      setStatus('Print preview opened. Select the printer and duplex option there.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Print preparation failed.') }
    finally { setBusy(false) }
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
      return { filename, name: name || filename, quantity: clamp(Number(quantity) || 1, 1, 500) }
    }).filter(row => row.filename)
    setCsvMap(rows); setCards(current => current.map(card => { const filename = card.front?.name ?? card.back?.name ?? ''; const match = rows.find(row => row.filename.toLowerCase() === filename.toLowerCase()); return match ? { ...card, name: match.name, quantity: match.quantity } : card })); setStatus('Loaded ' + rows.length + ' CSV row(s). Matching filenames will receive the CSV name and quantity.')
  }

  useEffect(() => {
    const total = cards.reduce((sum, card) => sum + card.quantity, 0)
    setPage(current => Math.min(current, Math.max(0, Math.ceil(total / Math.max(1, layout.capacity)) - 1)))
  }, [cards, layout.capacity])

  const preview = async () => {
    setBusy(true)
    try {
      const result = await generatePages()
      const canvas = result.pages[page]
      if (!canvas) throw new Error('No preview page available.')
      const url = canvas.toDataURL('image/png')
      const image = await loadImage(url)
      const popup = window.open('', '_blank', 'width=1000,height=800')
      if (!popup) throw new Error('Allow pop-ups to view the print sheet preview.')
      popup.document.write('<title>ID Card Sheet Preview</title><style>body{margin:0;background:#30343b;display:grid;place-items:center;min-height:100vh}img{max-width:95vw;max-height:95vh;object-fit:contain;background:white;box-shadow:0 4px 30px #0008}</style><img src="' + url + '"/>')
      image.src = url
      result.pages.forEach(item => { item.width = 0; item.height = 0 })
      setStatus('Preview opened in a separate window.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Preview failed.') }
    finally { setBusy(false) }
  }

  const totalCopies = cards.reduce((sum, card) => sum + card.quantity, 0)
  return <div className="idcard-studio">
    <header className="idcard-header"><div><strong>ID Card Studio</strong><small>84 × 56 mm · Local processing · Aadhaar / PAN / custom cards</small></div><div className="idcard-head-actions"><button onClick={() => inputRef.current?.click()}>＋ Import cards</button><button className="idcard-close" onClick={onClose}>Close workspace</button></div></header>
    <input ref={inputRef} hidden multiple type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.pdf" onChange={onFiles}/>
    <input ref={logoRef} hidden type="file" accept="image/*" onChange={event => { void importLogo(event.target.files?.[0]); event.target.value = '' }}/>
    <input ref={csvRef} hidden type="file" accept=".csv,text/csv" onChange={event => { void importCsv(event.target.files?.[0]); event.target.value = '' }}/><input ref={folderRef} hidden multiple type="file" onChange={onFiles}/>
    <div className="idcard-toolbar">
      <label>Card size<select value={cardPreset} onChange={event=>{const value=event.target.value as 'standard'|'cr80'|'custom';setCardPreset(value);if(value==='standard'){setCardWidth(84);setCardHeight(56)}else if(value==='cr80'){setCardWidth(85.6);setCardHeight(54)}}}><option value="standard">84 × 56 mm</option><option value="cr80">CR80 · 85.6 × 54 mm</option><option value="custom">Custom</option></select></label>{cardPreset==='custom'&&<><label>W mm<input type="number" min="20" max="200" step="0.1" value={cardWidth} onChange={event=>setCardWidth(clamp(Number(event.target.value),20,200))}/></label><label>H mm<input type="number" min="20" max="200" step="0.1" value={cardHeight} onChange={event=>setCardHeight(clamp(Number(event.target.value),20,200))}/></label></>}<label>Paper<select value={paper} onChange={event => { const next = event.target.value as Paper; setPaper(next); setProfile(current => ({ ...current, paper: next })) }}><option value="a4">A4</option><option value="4x6">4 × 6 inch</option></select></label>
      <label>Orientation<select value={orientation} onChange={event => setOrientation(event.target.value as 'portrait'|'landscape')}><option value="portrait">Portrait</option><option value="landscape">Landscape</option></select></label>
      <label>Output<select value={mode} onChange={event => { setMode(event.target.value as Mode); setPage(0) }}><option value="front">Front only</option><option value="back">Back only</option><option value="side">Front + back side-by-side</option><option value="duplex">Duplex · separate aligned pages</option></select></label>
      <label>Gap (mm)<input type="number" min="0" max="20" value={gap} onChange={event => setGap(clamp(Number(event.target.value),0,20))}/></label>
      <label>Margin (mm)<input type="number" min="0" max="30" value={margin} onChange={event => setMargin(clamp(Number(event.target.value),0,30))}/></label>
      <label className="idcard-check"><input type="checkbox" checked={cutMarks} onChange={event => setCutMarks(event.target.checked)}/> Cut marks</label>
    </div>
    <div className="idcard-workarea">
      <aside className="idcard-records"><div className="idcard-section-title">Cards <span>{cards.length}</span></div>{cards.map((card,index)=><button key={card.id} className={card.id===selectedId?'selected':''} onClick={()=>setSelectedId(card.id)}><span>{index+1}. {card.name}</span><small>{card.front?'Front ✓':'Front —'} · {card.back?'Back ✓':'Back —'} · Qty {card.quantity}</small></button>)}<button className="idcard-add" onClick={()=>{const card=emptyCard();setCards(current=>[...current,card]);setSelectedId(card.id)}}>＋ Add blank card</button><button onClick={()=>csvRef.current?.click()}>Import CSV list</button></aside>
      <main className="idcard-editor">
        <div className="idcard-side-tabs"><button className={activeSide==='front'?'active':''} onClick={()=>setActiveSide('front')}>Front</button><button className={activeSide==='back'?'active':''} onClick={()=>setActiveSide('back')}>Back</button></div>
        <div className="idcard-card-preview">{selected?.[activeSide] ? <img src={selected[activeSide]!.dataUrl} style={{transform:'rotate('+selected[activeSide]!.rotation+'deg) scale('+selected[activeSide]!.zoom+')'}}/> : <div><strong>{activeSide.toUpperCase()}</strong><span>Import an image or PDF page</span></div>}</div>
        <div className="idcard-side-controls"><button onClick={()=>inputRef.current?.click()}>Import {activeSide}</button><button disabled={!selected?.[activeSide]} onClick={()=>updateSide(activeSide,{rotation:((selected[activeSide]?.rotation??0)+90)%360})}>Rotate 90°</button><label>Zoom <input type="range" min="1" max="2.5" step="0.05" value={selected?.[activeSide]?.zoom??1} disabled={!selected?.[activeSide]} onChange={event=>updateSide(activeSide,{zoom:Number(event.target.value)})}/></label><button disabled={!selected?.[activeSide]} onClick={()=>updateCard(selected.id,{[activeSide]:null})}>Clear side</button></div>
        <div className="idcard-properties"><label>Card name<input value={selected?.name??''} onChange={event=>selected&&updateCard(selected.id,{name:event.target.value})}/></label><label>Copies<input type="number" min="1" max="500" value={selected?.quantity??1} onChange={event=>updateQuantity(Number(event.target.value))}/></label><label>Notes<input value={selected?.notes??''} onChange={event=>selected&&updateCard(selected.id,{notes:event.target.value})}/></label></div>
        <section className="idcard-designer"><h3>Card designer overlays</h3><div className="idcard-designer-row"><input value={designerText} onChange={event=>setDesignerText(event.target.value)} placeholder="Text / name"/><input type="number" min="2" max="15" value={designerSize} onChange={event=>setDesignerSize(Number(event.target.value))}/><input type="color" value={designerColor} onChange={event=>setDesignerColor(event.target.value)}/><button onClick={addTextLayer}>Add text</button><button onClick={()=>logoRef.current?.click()}>Add logo</button></div><div className="idcard-designer-row"><input value={selected?.qrText??''} onChange={event=>selected&&updateCard(selected.id,{qrText:event.target.value})} placeholder="QR code content"/><button onClick={()=>selected&&updateCard(selected.id,{qrText:selected.qrText.trim()})}>Apply QR</button></div><div className="idcard-designer-row"><input value={barcodeText} onChange={event=>setBarcodeText(event.target.value)} placeholder="Code 39 barcode text"/><button onClick={()=>selected&&updateCard(selected.id,{barcodeText:barcodeText.trim()})}>Apply barcode</button></div>{selected?.textLayers.map(layer=><div className="idcard-layer" key={layer.id}><span>{layer.text}</span><label>X <input type="number" value={layer.x} onChange={event=>updateCard(selected.id,{textLayers:selected.textLayers.map(item=>item.id===layer.id?{...item,x:Number(event.target.value)}:item)})}/></label><label>Y <input type="number" value={layer.y} onChange={event=>updateCard(selected.id,{textLayers:selected.textLayers.map(item=>item.id===layer.id?{...item,y:Number(event.target.value)}:item)})}/></label><button onClick={()=>updateCard(selected.id,{textLayers:selected.textLayers.filter(item=>item.id!==layer.id)})}>Remove</button></div>)}</section>
      </main>
      <aside className="idcard-settings"><h3>Printer & duplex calibration</h3><label>Profile name<input value={profile.name} onChange={event=>setProfile(current=>({...current,name:event.target.value}))}/></label><label>Saved profiles<select value="" onChange={event=>loadProfile(event.target.value)}><option value="">Load profile…</option>{profiles.map(item=><option key={item.name} value={item.name}>{item.name}</option>)}</select></label><label>Flip edge<select value={profile.flip} onChange={event=>setProfile(current=>({...current,flip:event.target.value as Profile['flip']}))}><option value="longEdge">Long edge</option><option value="shortEdge">Short edge</option></select></label><label>Back rotation<select value={profile.rotate} onChange={event=>setProfile(current=>({...current,rotate:Number(event.target.value)}))}><option value="0">0°</option><option value="90">90°</option><option value="180">180°</option><option value="270">270°</option></select></label><label>Back scale<input type="number" min="0.9" max="1.1" step="0.001" value={profile.scale} onChange={event=>setProfile(current=>({...current,scale:clamp(Number(event.target.value),0.9,1.1)}))}/></label><label>X offset (mm)<input type="number" min="-20" max="20" step="0.1" value={profile.offsetX} onChange={event=>setProfile(current=>({...current,offsetX:Number(event.target.value)}))}/></label><label>Y offset (mm)<input type="number" min="-20" max="20" step="0.1" value={profile.offsetY} onChange={event=>setProfile(current=>({...current,offsetY:Number(event.target.value)}))}/></label><label className="idcard-check"><input type="checkbox" checked={profile.mirrorX} onChange={event=>setProfile(current=>({...current,mirrorX:event.target.checked}))}/> Mirror back horizontally</label><label className="idcard-check"><input type="checkbox" checked={profile.mirrorY} onChange={event=>setProfile(current=>({...current,mirrorY:event.target.checked}))}/> Mirror back vertically</label><button onClick={saveProfile}>Save printer profile</button><button onClick={()=>setShowCalibration(!showCalibration)}>Calibration sheet</button>{showCalibration&&<button onClick={makeCalibration}>Export calibration PNG</button>}<p>Duplex page order: all fronts, followed by matching backs. Confirm the printer driver’s flip-edge setting before production.</p><h3>Bulk matching</h3><p>{csvMap.length?csvMap.length+' CSV records loaded':'CSV columns: filename,name,quantity'}</p><button onClick={()=>csvRef.current?.click()}>Load CSV</button></aside>
    </div>
    <footer className="idcard-footer"><span>{totalCopies} copies · {layout.pages} sheet(s) · {layout.capacity} cards per sheet</span><span role="status">{busy?'Working…':status}</span><div><button disabled={busy} onClick={()=>setPage(Math.max(0,page-1))}>Previous</button><span>Page {Math.min(page+1,Math.max(1,layout.pages))} / {Math.max(1,layout.pages)}</span><button disabled={busy||page>=layout.pages-1} onClick={()=>setPage(page+1)}>Next</button><button disabled={busy} onClick={()=>void preview()}>Preview</button><button disabled={busy} onClick={()=>void savePdf()}>Export PDF</button><button disabled={busy} onClick={()=>void savePng()}>Export PNG</button><button disabled={busy} onClick={()=>void printSheets()}>Print</button></div></footer>
  </div>
}
export default IDCardStudio
:'nwnwnwnnn','/':'nwnwnnnwn','+':'nwnnnwnwn','%':'nnnwnwnwn','*':'nwnnwnwnn' }
    const value = '*' + card.barcodeText.toUpperCase().replace(/[^0-9A-Z .\\-$/+%]/g, '') + '*'
    const units = value.split('').map(char => patterns[char]).filter(Boolean).join('n')
    const total = units.split('').reduce((sum, unit) => sum + (unit === 'w' ? 3 : 1), 0)
    const unitWidth = mmPx(24) / Math.max(1, total)
    let cursor = canvas.width * .48
    for (let i = 0; i < units.length; i++) {
      const width = (units[i] === 'w' ? 3 : 1) * unitWidth
      if (i % 2 === 0) { ctx.fillStyle = '#000'; ctx.fillRect(cursor, canvas.height * .72, width, canvas.height * .18) }
      cursor += width
    }
  }
  if (card.qrText.trim()) {
    const qr = await QRCode.toDataURL(card.qrText, { margin: 1, width: 256 })
    const image = await loadImage(qr); const size = mmPx(15)
    ctx.drawImage(image, canvas.width - size - 20, canvas.height - size - 20, size, size)
  }
  return canvas
}

function cardPositions(paper: Paper, orientation: 'portrait' | 'landscape', count: number, mode: Mode, gap: number, margin: number) {
  const p = paperSize(paper)
  const sw = orientation === 'portrait' ? p.w : p.h
  const sh = orientation === 'portrait' ? p.h : p.w
  const cardW = mode === 'side' ? CARD_W * 2 + gap : CARD_W
  const cols = Math.max(0, Math.floor((sw - 2 * margin + gap) / (cardW + gap)))
  const rows = Math.max(0, Math.floor((sh - 2 * margin + gap) / (CARD_H + gap)))
  const capacity = cols * rows
  const pages = capacity ? Math.ceil(count / capacity) : 0
  return { sw, sh, cols, rows, capacity, pages, cardW, positions: Array.from({ length: capacity }, (_, i) => ({ x: margin + (i % cols) * (cardW + gap), y: margin + Math.floor(i / cols) * (CARD_H + gap) })) }
}

async function canvasBuffer(canvas: HTMLCanvasElement) { const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('Unable to encode page')), 'image/png')); return blob.arrayBuffer() }

export function IDCardStudio({ onClose }: { onClose: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const csvRef = useRef<HTMLInputElement>(null)
  const logoRef = useRef<HTMLInputElement>(null)
  const [cards, setCards] = useState<Card[]>([emptyCard()])
  const [selectedId, setSelectedId] = useState(cards[0].id)
  const [activeSide, setActiveSide] = useState<'front' | 'back'>('front')
  const [paper, setPaper] = useState<Paper>('a4')
  const [orientation, setOrientation] = useState<'portrait' | 'landscape'>('portrait')
  const [mode, setMode] = useState<Mode>('front')
  const [gap, setGap] = useState(4)
  const [margin, setMargin] = useState(5)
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
  const [barcodeText, setBarcodeText] = useState('')
  const [showCalibration, setShowCalibration] = useState(false)
  const selected = cards.find(card => card.id === selectedId) ?? cards[0]
  const layout = useMemo(() => {
    const total = cards.reduce((sum, card) => sum + card.quantity, 0)
    return cardPositions(paper, orientation, total, mode, gap, margin)
  }, [cards, paper, orientation, mode, gap, margin])
  const updateCard = (id: string, patch: Partial<Card>) => setCards(current => current.map(card => card.id === id ? { ...card, ...patch } : card))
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
            card.front = { ...pages[i], zoom: 1, rotation: 0 }
            if (pages[i + 1]) card.back = { ...pages[i + 1], zoom: 1, rotation: 0 }
            additions.push(card)
          }
        } else if (file.type.startsWith('image/')) {
          const dataUrl = await fileDataUrl(file)
          const mapping = csvMap.find(row => row.filename.toLowerCase() === file.name.toLowerCase()); const card = emptyCard(); card.name = mapping?.name ?? file.name; card.quantity = mapping?.quantity ?? 1
          card[activeSide] = { dataUrl, name: file.name, zoom: 1, rotation: 0 }
          additions.push(card)
        }
      }
      if (!additions.length) throw new Error('Choose JPG, PNG, WebP or PDF files.')
      setCards(current => current.length === 1 && !current[0].front && !current[0].back ? additions : [...current, ...additions])
      setSelectedId(additions[0].id); setStatus('Imported ' + additions.length + ' card record(s). PDF pages are paired front then back.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Import failed.') }
    finally { setBusy(false) }
  }

  const onFiles = (event: ChangeEvent<HTMLInputElement>) => { void importFiles(Array.from(event.target.files ?? [])); event.target.value = '' }
  const updateQuantity = (value: number) => { if (selected) updateCard(selected.id, { quantity: clamp(Math.round(value || 1), 1, 500) }) }
  const addTextLayer = () => {
    if (!selected) return
    const layer: TextLayer = { id: makeId(), text: designerText, x: 5, y: 8 + selected.textLayers.length * 6, size: designerSize, color: designerColor, bold: false }
    updateCard(selected.id, { textLayers: [...selected.textLayers, layer] })
  }
  const importLogo = async (file?: File) => { if (file && selected) updateCard(selected.id, { logo: await fileDataUrl(file) }) }

  const generatePages = async (): Promise<{ pages: HTMLCanvasElement[]; width: number; height: number }> => {
    const incomplete = cards.filter(card => card.quantity > 0 && (mode === 'front' ? !card.front : mode === 'back' ? !card.back : !card.front || !card.back))\n    if (incomplete.length) throw new Error('Missing required ' + (mode === 'front' ? 'front' : mode === 'back' ? 'back' : 'front or back') + ' side for: ' + incomplete.slice(0, 5).map(card => card.name).join(', '))
    if (!layout.capacity) throw new Error('The 84 × 56 mm card does not fit this paper with the selected margins and orientation.')
    if (layout.pages > 200) throw new Error('This job would create more than 200 sheets. Reduce quantities.')
    const expanded = cards.flatMap(card => Array.from({ length: card.quantity }, () => card))
    const size = paperSize(paper)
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
        const x = mmPx(pos.x + profile.offsetX), y = mmPx(pos.y + profile.offsetY), w = mmPx(CARD_W), h = mmPx(CARD_H)
        if (mode === 'front' || mode === 'duplex' || mode === 'side') {
          const front = await makeCardCanvas(card, 'front', profile, cardWidth, cardHeight)
          ctx.drawImage(front, x, y, w, h); front.width = 0; front.height = 0
        }
        if (mode === 'back' || mode === 'side') {
          const back = await makeCardCanvas(card, 'back', profile)
          if (mode === 'side') ctx.drawImage(back, x + w + mmPx(gap), y, w, h)
          else ctx.drawImage(back, x, y, w, h)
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
      for (let pageIndex = 0; pageIndex < layout.pages; pageIndex++) {
        const backCanvas = document.createElement('canvas'); backCanvas.width = mmPx(widthMm); backCanvas.height = mmPx(heightMm)
        const ctx = backCanvas.getContext('2d'); if (!ctx) throw new Error('Unable to render duplex back page.')
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, backCanvas.width, backCanvas.height)
        const batch = expanded.slice(pageIndex * layout.capacity, (pageIndex + 1) * layout.capacity)
        for (let i = 0; i < batch.length; i++) {
          const card = batch[i], pos = layout.positions[i]
          const x = mmPx(pos.x + profile.offsetX), y = mmPx(pos.y + profile.offsetY)
          const back = await makeCardCanvas(card, 'back', profile)
          ctx.drawImage(back, x, y, mmPx(CARD_W), mmPx(CARD_H)); back.width = 0; back.height = 0
        }
        output.push(backCanvas)
      }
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
      const blob = new Blob([bytes], { type: 'application/pdf' })
      const url = URL.createObjectURL(blob); const anchor = document.createElement('a')
      anchor.href = url; anchor.download = 'id-card-sheets.pdf'; anchor.click(); URL.revokeObjectURL(url)
      setStatus('PDF exported at 300 DPI with exact sheet dimensions.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'PDF export failed.') }
    finally { setBusy(false) }
  }

  const savePng = async () => {
    setBusy(true)
    try {
      const result = await generatePages()
      result.pages.forEach((canvas, index) => { const anchor = document.createElement('a'); anchor.href = canvas.toDataURL('image/png'); anchor.download = 'id-card-sheet-' + (index + 1) + '.png'; anchor.click(); canvas.width = 0; canvas.height = 0 })
      setStatus('PNG sheet export complete.')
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
        pages.push({ width: result.width, height: result.height, images: [{ buffer, x: 0, y: 0, width: result.width, height: result.height }], lines: [] })
        canvas.width = 0; canvas.height = 0
      }
      const opened = await bridge.openPrintPreview({ pages, dpi: DPI })
      if (!opened.ok) throw new Error(opened.error || 'Unable to open print preview.')
      setStatus('Print preview opened. Select the printer and duplex option there.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Print preparation failed.') }
    finally { setBusy(false) }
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
      return { filename, name: name || filename, quantity: clamp(Number(quantity) || 1, 1, 500) }
    }).filter(row => row.filename)
    setCsvMap(rows); setCards(current => current.map(card => { const filename = card.front?.name ?? card.back?.name ?? ''; const match = rows.find(row => row.filename.toLowerCase() === filename.toLowerCase()); return match ? { ...card, name: match.name, quantity: match.quantity } : card })); setStatus('Loaded ' + rows.length + ' CSV row(s). Matching filenames will receive the CSV name and quantity.')
  }

  useEffect(() => {
    const total = cards.reduce((sum, card) => sum + card.quantity, 0)
    setPage(current => Math.min(current, Math.max(0, Math.ceil(total / Math.max(1, layout.capacity)) - 1)))
  }, [cards, layout.capacity])

  const preview = async () => {
    setBusy(true)
    try {
      const result = await generatePages()
      const canvas = result.pages[page]
      if (!canvas) throw new Error('No preview page available.')
      const url = canvas.toDataURL('image/png')
      const image = await loadImage(url)
      const popup = window.open('', '_blank', 'width=1000,height=800')
      if (!popup) throw new Error('Allow pop-ups to view the print sheet preview.')
      popup.document.write('<title>ID Card Sheet Preview</title><style>body{margin:0;background:#30343b;display:grid;place-items:center;min-height:100vh}img{max-width:95vw;max-height:95vh;object-fit:contain;background:white;box-shadow:0 4px 30px #0008}</style><img src="' + url + '"/>')
      image.src = url
      result.pages.forEach(item => { item.width = 0; item.height = 0 })
      setStatus('Preview opened in a separate window.')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Preview failed.') }
    finally { setBusy(false) }
  }

  const totalCopies = cards.reduce((sum, card) => sum + card.quantity, 0)
  return <div className="idcard-studio">
    <header className="idcard-header"><div><strong>ID Card Studio</strong><small>84 × 56 mm · Local processing · Aadhaar / PAN / custom cards</small></div><div className="idcard-head-actions"><button onClick={() => inputRef.current?.click()}>＋ Import cards</button><button className="idcard-close" onClick={onClose}>Close workspace</button></div></header>
    <input ref={inputRef} hidden multiple type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.pdf" onChange={onFiles}/>
    <input ref={logoRef} hidden type="file" accept="image/*" onChange={event => { void importLogo(event.target.files?.[0]); event.target.value = '' }}/>
    <input ref={csvRef} hidden type="file" accept=".csv,text/csv" onChange={event => { void importCsv(event.target.files?.[0]); event.target.value = '' }}/><input ref={folderRef} hidden multiple type="file" onChange={onFiles}/>
    <div className="idcard-toolbar">
      <label>Paper<select value={paper} onChange={event => setPaper(event.target.value as Paper)}><option value="a4">A4</option><option value="4x6">4 × 6 inch</option></select></label>
      <label>Orientation<select value={orientation} onChange={event => setOrientation(event.target.value as 'portrait'|'landscape')}><option value="portrait">Portrait</option><option value="landscape">Landscape</option></select></label>
      <label>Output<select value={mode} onChange={event => { setMode(event.target.value as Mode); setPage(0) }}><option value="front">Front only</option><option value="back">Back only</option><option value="side">Front + back side-by-side</option><option value="duplex">Duplex · separate aligned pages</option></select></label>
      <label>Gap (mm)<input type="number" min="0" max="20" value={gap} onChange={event => setGap(clamp(Number(event.target.value),0,20))}/></label>
      <label>Margin (mm)<input type="number" min="0" max="30" value={margin} onChange={event => setMargin(clamp(Number(event.target.value),0,30))}/></label>
      <label className="idcard-check"><input type="checkbox" checked={cutMarks} onChange={event => setCutMarks(event.target.checked)}/> Cut marks</label>
    </div>
    <div className="idcard-workarea">
      <aside className="idcard-records"><div className="idcard-section-title">Cards <span>{cards.length}</span></div>{cards.map((card,index)=><button key={card.id} className={card.id===selectedId?'selected':''} onClick={()=>setSelectedId(card.id)}><span>{index+1}. {card.name}</span><small>{card.front?'Front ✓':'Front —'} · {card.back?'Back ✓':'Back —'} · Qty {card.quantity}</small></button>)}<button className="idcard-add" onClick={()=>{const card=emptyCard();setCards(current=>[...current,card]);setSelectedId(card.id)}}>＋ Add blank card</button><button onClick={()=>csvRef.current?.click()}>Import CSV list</button></aside>
      <main className="idcard-editor">
        <div className="idcard-side-tabs"><button className={activeSide==='front'?'active':''} onClick={()=>setActiveSide('front')}>Front</button><button className={activeSide==='back'?'active':''} onClick={()=>setActiveSide('back')}>Back</button></div>
        <div className="idcard-card-preview">{selected?.[activeSide] ? <img src={selected[activeSide]!.dataUrl} style={{transform:'rotate('+selected[activeSide]!.rotation+'deg) scale('+selected[activeSide]!.zoom+')'}}/> : <div><strong>{activeSide.toUpperCase()}</strong><span>Import an image or PDF page</span></div>}</div>
        <div className="idcard-side-controls"><button onClick={()=>inputRef.current?.click()}>Import {activeSide}</button><button disabled={!selected?.[activeSide]} onClick={()=>updateSide(activeSide,{rotation:((selected[activeSide]?.rotation??0)+90)%360})}>Rotate 90°</button><label>Zoom <input type="range" min="1" max="2.5" step="0.05" value={selected?.[activeSide]?.zoom??1} disabled={!selected?.[activeSide]} onChange={event=>updateSide(activeSide,{zoom:Number(event.target.value)})}/></label><button disabled={!selected?.[activeSide]} onClick={()=>updateCard(selected.id,{[activeSide]:null})}>Clear side</button></div>
        <div className="idcard-properties"><label>Card name<input value={selected?.name??''} onChange={event=>selected&&updateCard(selected.id,{name:event.target.value})}/></label><label>Copies<input type="number" min="1" max="500" value={selected?.quantity??1} onChange={event=>updateQuantity(Number(event.target.value))}/></label><label>Notes<input value={selected?.notes??''} onChange={event=>selected&&updateCard(selected.id,{notes:event.target.value})}/></label></div>
        <section className="idcard-designer"><h3>Card designer overlays</h3><div className="idcard-designer-row"><input value={designerText} onChange={event=>setDesignerText(event.target.value)} placeholder="Text / name"/><input type="number" min="2" max="15" value={designerSize} onChange={event=>setDesignerSize(Number(event.target.value))}/><input type="color" value={designerColor} onChange={event=>setDesignerColor(event.target.value)}/><button onClick={addTextLayer}>Add text</button><button onClick={()=>logoRef.current?.click()}>Add logo</button></div><div className="idcard-designer-row"><input value={selected?.qrText??''} onChange={event=>selected&&updateCard(selected.id,{qrText:event.target.value})} placeholder="QR code content"/><button onClick={()=>selected&&updateCard(selected.id,{qrText:selected.qrText.trim()})}>Apply QR</button></div><div className="idcard-designer-row"><input value={barcodeText} onChange={event=>setBarcodeText(event.target.value)} placeholder="Code 39 barcode text"/><button onClick={()=>selected&&updateCard(selected.id,{barcodeText:barcodeText.trim()})}>Apply barcode</button></div>{selected?.textLayers.map(layer=><div className="idcard-layer" key={layer.id}><span>{layer.text}</span><label>X <input type="number" value={layer.x} onChange={event=>updateCard(selected.id,{textLayers:selected.textLayers.map(item=>item.id===layer.id?{...item,x:Number(event.target.value)}:item)})}/></label><label>Y <input type="number" value={layer.y} onChange={event=>updateCard(selected.id,{textLayers:selected.textLayers.map(item=>item.id===layer.id?{...item,y:Number(event.target.value)}:item)})}/></label><button onClick={()=>updateCard(selected.id,{textLayers:selected.textLayers.filter(item=>item.id!==layer.id)})}>Remove</button></div>)}</section>
      </main>
      <aside className="idcard-settings"><h3>Printer & duplex calibration</h3><label>Profile name<input value={profile.name} onChange={event=>setProfile(current=>({...current,name:event.target.value}))}/></label><label>Saved profiles<select value="" onChange={event=>loadProfile(event.target.value)}><option value="">Load profile…</option>{profiles.map(item=><option key={item.name} value={item.name}>{item.name}</option>)}</select></label><label>Flip edge<select value={profile.flip} onChange={event=>setProfile(current=>({...current,flip:event.target.value as Profile['flip']}))}><option value="longEdge">Long edge</option><option value="shortEdge">Short edge</option></select></label><label>Back rotation<select value={profile.rotate} onChange={event=>setProfile(current=>({...current,rotate:Number(event.target.value)}))}><option value="0">0°</option><option value="90">90°</option><option value="180">180°</option><option value="270">270°</option></select></label><label>Back scale<input type="number" min="0.9" max="1.1" step="0.001" value={profile.scale} onChange={event=>setProfile(current=>({...current,scale:clamp(Number(event.target.value),0.9,1.1)}))}/></label><label>X offset (mm)<input type="number" min="-20" max="20" step="0.1" value={profile.offsetX} onChange={event=>setProfile(current=>({...current,offsetX:Number(event.target.value)}))}/></label><label>Y offset (mm)<input type="number" min="-20" max="20" step="0.1" value={profile.offsetY} onChange={event=>setProfile(current=>({...current,offsetY:Number(event.target.value)}))}/></label><label className="idcard-check"><input type="checkbox" checked={profile.mirrorX} onChange={event=>setProfile(current=>({...current,mirrorX:event.target.checked}))}/> Mirror back horizontally</label><label className="idcard-check"><input type="checkbox" checked={profile.mirrorY} onChange={event=>setProfile(current=>({...current,mirrorY:event.target.checked}))}/> Mirror back vertically</label><button onClick={saveProfile}>Save printer profile</button><button onClick={()=>setShowCalibration(!showCalibration)}>Calibration sheet</button>{showCalibration&&<button onClick={makeCalibration}>Export calibration PNG</button>}<p>Duplex page order: all fronts, followed by matching backs. Confirm the printer driver’s flip-edge setting before production.</p><h3>Bulk matching</h3><p>{csvMap.length?csvMap.length+' CSV records loaded':'CSV columns: filename,name,quantity'}</p><button onClick={()=>csvRef.current?.click()}>Load CSV</button></aside>
    </div>
    <footer className="idcard-footer"><span>{totalCopies} copies · {layout.pages} sheet(s) · {layout.capacity} cards per sheet</span><span role="status">{busy?'Working…':status}</span><div><button disabled={busy} onClick={()=>setPage(Math.max(0,page-1))}>Previous</button><span>Page {Math.min(page+1,Math.max(1,layout.pages))} / {Math.max(1,layout.pages)}</span><button disabled={busy||page>=layout.pages-1} onClick={()=>setPage(page+1)}>Next</button><button disabled={busy} onClick={()=>void preview()}>Preview</button><button disabled={busy} onClick={()=>void savePdf()}>Export PDF</button><button disabled={busy} onClick={()=>void savePng()}>Export PNG</button><button disabled={busy} onClick={()=>void printSheets()}>Print</button></div></footer>
  </div>
}
export default IDCardStudio
