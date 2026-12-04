import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Camera, Circle, Hand, ImagePlus, Leaf, RotateCcw, ShieldCheck, Sun, Upload, X } from 'lucide-react'
import { api, ApiError, type Condition, type DoctorResult } from '../lib/api'
import { usePrefs } from '../lib/prefs'
import { Stepper } from '../components/charts'
import { Button, Card, Chip, CROPS, cropName, ErrorBox, HelplineButton, ListenButton, Note, PageTitle, SectionTitle, SourceChip, cx, inputCls } from '../components/ui'


/** Shrink in the browser: ≤1024 px JPEG keeps uploads small on 2G and far under the 4.5 MB limit. */
function shrink(file: Blob): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      const scale = Math.min(1, 1024 / Math.max(img.width, img.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(img.width * scale)
      canvas.height = Math.round(img.height * scale)
      canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
      URL.revokeObjectURL(img.src)
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not read that photo.'))), 'image/jpeg', 0.85)
    }
    img.onerror = () => reject(new Error('That file is not a photo this browser can open.'))
    img.src = URL.createObjectURL(file)
  })
}

/** The live camera needs a secure page (https or localhost) and a browser that has getUserMedia. */
const liveCameraAvailable = () => typeof window !== 'undefined' && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia

function cameraProblem(e: unknown): string {
  const name = (e as DOMException)?.name
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return 'The camera is blocked for this site. Allow it from the camera icon in the address bar (or System Settings → Privacy → Camera), then try again — or upload a photo instead.'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera was found on this device. Upload a photo instead.'
  if (name === 'NotReadableError' || name === 'AbortError') return 'The camera is busy in another app (a video call?). Close it and try again, or upload a photo.'
  return 'Could not start the camera. Upload a photo instead.'
}

/** One still from the live video, at most 1024 px on the long side, as JPEG. */
function grab(video: HTMLVideoElement): Promise<Blob> {
  const scale = Math.min(1, 1024 / Math.max(video.videoWidth, video.videoHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(video.videoWidth * scale)
  canvas.height = Math.round(video.videoHeight * scale)
  canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height)
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not take the photo. Try again.'))), 'image/jpeg', 0.85),
  )
}

const VERDICT: Record<DoctorResult['status'], { label: string; tone: 'good' | 'warn' | 'bad' }> = {
  answered: { label: 'Likely problem found', tone: 'good' },
  healthy: { label: 'Looks healthy', tone: 'good' },
  retake: { label: 'Please retake the photo', tone: 'warn' },
  not_a_plant: { label: 'Not a plant', tone: 'warn' },
  low_confidence: { label: 'Not sure — ask an expert', tone: 'warn' },
  escalate: { label: 'Ask an expert', tone: 'warn' },
  blocked: { label: 'Photo not used', tone: 'bad' },
  error: { label: 'Something went wrong', tone: 'bad' },
}

function steps(result: DoctorResult) {
  const find = (name: string) => result.trace.find((t) => t.step === name)
  const order: [string, string][] = [
    ['classify', 'Look at the photo'],
    ['guardrail', 'Safety check'],
    ['retrieve', 'Find a trusted source'],
    ['answer', 'Advice from the source'],
  ]
  let stopped = false
  return order.map(([name, label]) => {
    const t = find(name)
    if (stopped || !t) return { label, state: 'skip' as const, detail: stopped ? 'Not needed — stopped earlier' : undefined }
    const bad = ['stop', 'blocked', 'escalate', 'failed', 'skipped', 'rejected'].includes(t.decision)
    if (bad) stopped = true
    const plain: Record<string, string> = {
      'guardrail:pass': 'A clear plant photo, and sure enough to advise',
      'answer:model': 'Written by AI from the cited source only',
      'answer:extractive': 'Quoted from the cited source',
      'classify:demo': 'Demo — you chose the condition',
    }
    const detail =
      plain[`${name}:${t.decision}`] ??
      (name === 'classify' && t.condition
        ? `Looks like ${String(t.condition).replace(/_/g, ' ')}${typeof t.confidence === 'number' ? ` · ${Math.round(t.confidence * 100)}% sure` : ''}`
        : name === 'retrieve' && Array.isArray(t.documents)
          ? `Found: ${(t.documents as string[]).map((d) => d.replace(/^disease_|\.md$/g, '').replace(/_/g, ' ')).join(', ')}`
          : typeof t.reason === 'string'
            ? t.reason
            : t.decision)
    return { label, state: bad ? ('stop' as const) : ('done' as const), detail }
  })
}

export default function Doctor() {
  const { lang } = usePrefs()
  const [params] = useSearchParams()
  const [crop, setCrop] = useState(params.get('crop') ?? '')
  const [photo, setPhoto] = useState<Blob | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [result, setResult] = useState<DoctorResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conditions, setConditions] = useState<Condition[]>([])
  const [demo, setDemo] = useState('')
  const [stream, setStream] = useState<MediaStream | null>(null)
  const [starting, setStarting] = useState(false)
  const [ready, setReady] = useState(false)
  const upload = useRef<HTMLInputElement>(null)
  const snap = useRef<HTMLInputElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const resultRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    api.conditions().then(setConditions).catch(() => {})
  }, [])
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview])
  // Show the live feed once the <video> exists; turn the camera off when it closes or the page goes.
  useEffect(() => {
    const el = video.current
    if (!stream || !el) return
    el.srcObject = stream
    el.play().catch(() => {})
    return () => {
      stream.getTracks().forEach((t) => t.stop())
      el.srcObject = null
    }
  }, [stream])

  const show = (blob: Blob) => {
    setPhoto(blob)
    setPreview(URL.createObjectURL(blob))
  }

  const choose = async (file?: File) => {
    if (!file) return
    setError(null)
    setResult(null)
    try {
      show(await shrink(file))
    } catch (e) {
      setError((e as Error).message)
    }
  }

  // Clear the input after reading it, so choosing the same file again still fires.
  const pick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    choose(file)
  }

  const openCamera = async () => {
    setError(null)
    // Phones on a plain-http address cannot use the live camera; their own camera app can still take it.
    if (!liveCameraAvailable()) return snap.current?.click()
    setStarting(true)
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      })
      setReady(false)
      setStream(s)
    } catch (e) {
      setError(cameraProblem(e))
    } finally {
      setStarting(false)
    }
  }

  const closeCamera = () => setStream(null)

  const takePhoto = async () => {
    if (!video.current || !ready) return
    try {
      const blob = await grab(video.current)
      setResult(null)
      show(blob)
      closeCamera()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const check = async (demoCondition?: string) => {
    if (!photo) return
    setBusy(true)
    setError(null)
    try {
      const r = await api.doctor(photo, crop, lang, demoCondition)
      setResult(r)
      setTimeout(() => resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not reach the server. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const verdict = result ? VERDICT[result.status] : null
  const escalated = result && result.status !== 'answered' && result.status !== 'healthy'

  return (
    <div className="space-y-5">
      <PageTitle photo="doctor" title="Crop Doctor" subtitle="Photograph one sick leaf. You get the likely problem, how sure it is, and what to do — only from cited sources. When it is not sure, it says so." />

      <Card>
        <input ref={upload} type="file" accept="image/*" className="hidden" onChange={pick} />
        <input ref={snap} type="file" accept="image/*" capture="environment" className="hidden" onChange={pick} />
        <div
          className={cx(
            'flex w-full flex-col items-center justify-center gap-3 rounded-[1.4rem] border-2 border-dashed border-clay/40 bg-clay-soft/50 p-5 text-center',
            preview || stream ? 'min-h-0' : 'min-h-60',
          )}
        >
          {stream ? (
            <>
              <div className="relative w-full max-w-xl overflow-hidden rounded-xl bg-black">
                <video ref={video} playsInline muted onLoadedMetadata={() => setReady(true)} className="max-h-[60vh] w-full object-contain" aria-label="Live camera" />
                <span className="pointer-events-none absolute inset-[12%] rounded-2xl border-2 border-white/70" aria-hidden />
                {!ready && <span className="absolute inset-0 grid place-items-center text-sm text-white/80">Starting camera…</span>}
              </div>
              <p className="text-sm text-ink/75">Fit one leaf inside the frame, then take the photo.</p>
              <div className="flex flex-wrap justify-center gap-2">
                <Button onClick={takePhoto} disabled={!ready} className="h-12 px-6 text-lg">
                  <Circle className="size-5 fill-current" aria-hidden /> Take photo
                </Button>
                <Button variant="secondary" onClick={closeCamera} className="h-12">
                  <X className="size-4" aria-hidden /> Cancel
                </Button>
              </div>
            </>
          ) : preview ? (
            <>
              <img src={preview} alt="Your leaf photo" className="max-h-72 rounded-xl object-contain" />
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="secondary" onClick={openCamera} busy={starting}>
                  <RotateCcw className="size-4" aria-hidden /> Retake
                </Button>
                <Button variant="ghost" onClick={() => upload.current?.click()}>
                  <Upload className="size-4" aria-hidden /> Choose another photo
                </Button>
              </div>
            </>
          ) : (
            <>
              <button type="button" onClick={openCamera} className="group relative" aria-label="Open camera">
                <span className="absolute inset-0 animate-ping rounded-full bg-clay/20 [animation-duration:2.4s]" aria-hidden />
                <span className="relative grid size-16 place-items-center rounded-full bg-clay text-white shadow-card transition group-hover:scale-105">
                  <Camera className="size-8" aria-hidden />
                </span>
              </button>
              <span className="font-display text-[1.35rem] font-bold text-ink">Take or choose a photo</span>
              <div className="flex flex-wrap justify-center gap-2">
                <Button onClick={openCamera} busy={starting}>
                  <Camera className="size-4" aria-hidden /> Open camera
                </Button>
                <Button variant="secondary" onClick={() => upload.current?.click()}>
                  <Upload className="size-4" aria-hidden /> Upload a photo
                </Button>
              </div>
              <span className="grid w-full max-w-md grid-cols-3 gap-2 pt-1 text-xs text-ink/75">
                {[
                  { icon: Leaf, t: 'One leaf fills the frame' },
                  { icon: Sun, t: 'Daylight, no flash' },
                  { icon: Hand, t: 'Hold steady' },
                ].map(({ icon: Icon, t }) => (
                  <span key={t} className="flex flex-col items-center gap-1.5 rounded-xl bg-surface/70 px-2 py-2.5">
                    <Icon className="size-4 text-clay" aria-hidden />
                    {t}
                  </span>
                ))}
              </span>
            </>
          )}
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <label className="block" htmlFor="crop">
            <span className="mb-1 block text-sm font-semibold">Crop</span>
            <select id="crop" value={crop} onChange={(e) => setCrop(e.target.value)} className={inputCls}>
              <option value="">Not sure</option>
              {CROPS.map((c) => (
                <option key={c} value={c}>
                  {cropName(c)}
                </option>
              ))}
            </select>
          </label>
          <Button onClick={() => check()} busy={busy} disabled={!photo} className="h-12 text-lg">
            <ImagePlus className="size-5" aria-hidden /> Check this plant
          </Button>
        </div>
        <p className="mt-3 flex items-start gap-1.5 text-xs text-muted">
          <ShieldCheck className="mt-px size-3.5 shrink-0 text-leaf" aria-hidden /> Your photo is shrunk on your phone, checked once and discarded — never stored, never logged. No sign-up.
        </p>
      </Card>

      {error && <ErrorBox message={error} />}

      {result && verdict && (
        <div ref={resultRef} className="space-y-4" aria-live="polite">
          <Card className={verdict.tone === 'good' ? 'border-leaf/50' : undefined}>
            <div className="flex flex-wrap items-center gap-2">
              <Chip tone={verdict.tone}>
                {result.is_mock ? 'DEMO · ' : ''}
                {verdict.label}
              </Chip>
              {result.model && <Chip>{result.model}</Chip>}
              <Chip>{(result.latency_ms / 1000).toFixed(1)} s</Chip>
            </div>
            <p className="mt-3 text-lg font-semibold">{result.message}</p>
            {!!result.diagnosis?.visible_signs.length && <p className="mt-1 text-sm text-muted">Seen: {result.diagnosis.visible_signs.join(' · ')}</p>}
            <div className="mt-3">
              <ListenButton id="doctor" text={`${result.message}. ${result.treatment ?? ''}`} />
            </div>
          </Card>

          {result.treatment && (
            <Card>
              <SectionTitle>Advice from the cited source</SectionTitle>
              <div className="whitespace-pre-wrap rounded-2xl bg-surface-2 p-4 text-[15px] leading-relaxed">{result.treatment}</div>
              <div className="mt-3 flex flex-wrap gap-2">
                {result.citations.map((c) => {
                  const url = c.source.match(/https?:\/\/\S+/)?.[0]
                  return <SourceChip key={c.title} source={c.source} href={url} />
                })}
              </div>
              <p className="mt-3 text-sm font-semibold text-amber-ink">Confirm with your Krishi Vigyan Kendra before spraying anything.</p>
            </Card>
          )}

          <Card>
            <SectionTitle>How this answer was reached</SectionTitle>
            <Stepper steps={steps(result)} />
          </Card>

          {(escalated || result.treatment) && <HelplineButton />}

          {result.is_mock && (
            <Card className="border-amber/50 bg-amber-soft">
              <SectionTitle>Demo mode</SectionTitle>
              <p className="text-sm text-amber-ink">
                No vision model key is set on this server, so the photo was not analysed. To analyse real photos, put a free Google AI Studio key in the server's <code>.env</code> as <code>GEMINI_API_KEY=…</code> and restart it. Until then, choose a condition to play the classifier — every later step (safety check, source, advice) runs for real.
              </p>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <select value={demo} onChange={(e) => setDemo(e.target.value)} className={cx(inputCls, 'flex-1')} aria-label="Demo condition">
                  <option value="">Choose a condition…</option>
                  {conditions.map((c) => (
                    <option key={c.key} value={c.key}>
                      {c.title.split(' —')[0]}
                    </option>
                  ))}
                  <option value="healthy">Healthy leaf</option>
                  <option value="other">Something not in the list</option>
                </select>
                <Button variant="amber" onClick={() => check(demo)} disabled={!demo} busy={busy}>
                  Run the rest
                </Button>
              </div>
            </Card>
          )}
        </div>
      )}

      <Card>
        <SectionTitle>What it can and cannot do</SectionTitle>
        <p className="text-sm text-muted">
          It advises only on the {conditions.length || 10} diseases in its knowledge base, each written from a cited TNAU or Government of India page. A blurry photo, a non-plant or a guess under 60% confidence goes to a person instead; in testing it once mistook a disease it does not cover for one it does. It never invents a pesticide or a dose.
        </p>
        {conditions.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {conditions.map((c) => (
              <Chip key={c.key}>{c.title.split(' —')[0]}</Chip>
            ))}
          </div>
        )}
        <Note>
          <span>
            Accuracy and known failures are measured in public on <a href="/eval">How well it works</a>.
          </span>
        </Note>
      </Card>
    </div>
  )
}
