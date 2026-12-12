"use client";

import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import Webcam from "react-webcam";
import { motion, AnimatePresence } from "framer-motion";
import { toast } from "sonner";
import { ShieldCheck, Camera, RefreshCw, AlertTriangle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  analyzeFrame,
  buildManualResult,
  getActiveBackend,
  loadSkinModel,
  MANUAL_SKIN_OPTIONS,
  type FaceBounds,
  type FitzpatrickTone,
  type SkinAnalysisResult,
  type SkinType,
} from "@/lib/ai/skinAnalysis";

// localStorage flag set after the analysis models load successfully once —
// used to show "first time takes longer" copy only on genuinely fresh visits.
const MODELS_CACHED_KEY = "skinest_models_cached_v1";

// Seconds for the auto-capture countdown that starts once a face is detected.
// The user can skip the wait by tapping the shutter.
const CAPTURE_SECONDS = 6;


// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LightingQuality = "good" | "acceptable" | "poor";

interface LightingData {
  quality: LightingQuality;
  mean: number;
  std: number;
  guidance: string;
}

interface FaceGuide {
  isCentered: boolean;
  sizeOk: boolean;
  instruction: string;
  bounds: FaceBounds | null;
}

type CaptureStatus =
  | "intro"
  | "idle"
  | "requesting"
  | "active"
  | "countdown"
  | "capturing"
  | "analyzing"
  | "preview"
  | "submitting"
  | "done"
  | "error"
  | "fallback";

interface State {
  status: CaptureStatus;
  countdown: number;
  analysisStep: string;
  analysisProgress: number;
  capturedDataUrl: string;
  result: SkinAnalysisResult | null;
  errorMessage: string;
  scanId: string;
  manualSkinType: SkinType | null;
  manualFitzpatrick: FitzpatrickTone | null;
}

type Action =
  | { type: "INTRO" }
  | { type: "REQUEST" }
  | { type: "CAMERA_READY" }
  | { type: "COUNTDOWN"; count: number }
  | { type: "CAPTURING" }
  | { type: "ANALYZING"; step: string; progress: number }
  | { type: "PREVIEW"; dataUrl: string; result: SkinAnalysisResult }
  | { type: "DONE"; scanId: string }
  | { type: "ERROR"; message: string }
  | { type: "RETAKE" }
  | { type: "FALLBACK"; capturedDataUrl?: string }
  | { type: "SET_MANUAL_SKIN"; value: SkinType }
  | { type: "SET_MANUAL_FITZPATRICK"; value: FitzpatrickTone };

const initialState: State = {
  status: "intro",
  countdown: 3,
  analysisStep: "",
  analysisProgress: 0,
  capturedDataUrl: "",
  result: null,
  errorMessage: "",
  scanId: "",
  manualSkinType: null,
  manualFitzpatrick: null,
};

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "INTRO": return { ...initialState };
    case "REQUEST": return { ...state, status: "requesting", errorMessage: "" };
    case "CAMERA_READY": return { ...state, status: "active" };
    case "COUNTDOWN": return { ...state, status: "countdown", countdown: action.count };
    case "CAPTURING": return { ...state, status: "capturing" };
    case "ANALYZING": return { ...state, status: "analyzing", analysisStep: action.step, analysisProgress: action.progress };
    case "PREVIEW": return { ...state, status: "preview", capturedDataUrl: action.dataUrl, result: action.result };
    case "DONE": return { ...state, status: "done", scanId: action.scanId, capturedDataUrl: "" };
    case "ERROR": return { ...state, status: "error", errorMessage: action.message };
    case "RETAKE": return { ...initialState, status: "active" };
    case "FALLBACK": return { ...state, status: "fallback", capturedDataUrl: action.capturedDataUrl ?? state.capturedDataUrl };
    case "SET_MANUAL_SKIN": return { ...state, manualSkinType: action.value };
    case "SET_MANUAL_FITZPATRICK": return { ...state, manualFitzpatrick: action.value };
    default: return state;
  }
}

// ---------------------------------------------------------------------------
// Lighting analysis (synchronous, runs every animation frame)
// ---------------------------------------------------------------------------

function analyzeLighting(video: HTMLVideoElement, canvas: HTMLCanvasElement): LightingData {
  const w = 320, h = 240;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(video, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  let sum = 0;
  const n = data.length / 4;
  const lums: number[] = [];

  for (let i = 0; i < data.length; i += 4) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    sum += lum;
    lums.push(lum);
  }

  const mean = sum / n;
  const variance = lums.reduce((acc, v) => acc + (v - mean) ** 2, 0) / n;
  const std = Math.sqrt(variance);

  // Check bottom-half darkness (shadow on chin/neck)
  let bottomSum = 0;
  let topSum = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      if (y < h / 2) topSum += lum; else bottomSum += lum;
    }
  }
  const shadowRatio = bottomSum / (topSum + 1);

  let quality: LightingQuality;
  let guidance: string;

  if (mean > 150 && std > 20 && shadowRatio > 0.6) {
    quality = "good";
    guidance = "Perfect lighting: hold still";
  } else if (mean >= 100) {
    quality = "acceptable";
    guidance = mean < 100 ? "Move to a brighter area" : "Remove shadows from your face";
  } else {
    quality = "poor";
    guidance = "Move to a brighter area";
  }

  if (shadowRatio < 0.5) guidance = "Remove shadows from face";

  return { quality, mean, std, guidance };
}

// ---------------------------------------------------------------------------
// Draw face oval guide on overlay canvas
// ---------------------------------------------------------------------------

function drawFaceGuide(
  canvas: HTMLCanvasElement,
  videoWidth: number,
  videoHeight: number,
  guide: FaceGuide,
  lighting: LightingData,
) {
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const scaleX = canvas.width / videoWidth;
  const scaleY = canvas.height / videoHeight;
  const cx = (canvas.width / 2);
  const cy = (canvas.height / 2) - 20;
  // Portrait (vertical) oval sized to a human face's ~3:4 width:height ratio so
  // it frames forehead-to-chin. Driven by the canvas HEIGHT so it stays taller
  // than wide regardless of the (landscape) camera frame's aspect ratio — the
  // previous width-based radii produced a horizontal oval on wide video. Width
  // is clamped so the oval can never spill past the frame edges on narrow views.
  const ry = canvas.height * 0.40;
  const rx = Math.min(ry * 0.72, canvas.width * 0.42);

  const canCapture =
    lighting.quality === "good" &&
    guide.isCentered &&
    guide.sizeOk;

  const color = canCapture
    ? "rgba(34, 197, 94, 0.9)"    // green
    : guide.isCentered && guide.sizeOk
    ? "rgba(234, 179, 8, 0.9)"    // yellow — lighting issue
    : "rgba(239, 68, 68, 0.7)";   // red — position issue

  // Outer dim overlay (darken everything outside oval) — aquaglass-navy tint,
  // kept light since the HTML frosted-glass layer beneath already dims/blurs
  // the same region.
  ctx.save();
  ctx.fillStyle = "rgba(31, 58, 71, 0.22)";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.globalCompositeOperation = "destination-out";
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Oval border
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  ctx.setLineDash(guide.isCentered ? [] : [12, 8]);
  ctx.stroke();
  ctx.setLineDash([]);

  // Corner tick marks
  const tickAngles = [Math.PI * 0.25, Math.PI * 0.75, Math.PI * 1.25, Math.PI * 1.75];
  tickAngles.forEach((angle) => {
    const tx = cx + Math.cos(angle) * rx;
    const ty = cy + Math.sin(angle) * ry;
    const nx = Math.cos(angle) * 12;
    const ny = Math.sin(angle) * 12;
    ctx.beginPath();
    ctx.moveTo(tx, ty);
    ctx.lineTo(tx + nx, ty + ny);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
  });

  // Face bbox if detected
  if (guide.bounds) {
    const { x, y, width, height } = guide.bounds;
    ctx.strokeStyle = "rgba(99, 102, 241, 0.6)";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(x * scaleX, y * scaleY, width * scaleX, height * scaleY);
    ctx.setLineDash([]);
  }
}

// ---------------------------------------------------------------------------
// Face detection (wraps @tensorflow-models/face-detection dynamically)
// ---------------------------------------------------------------------------

let faceDetector: { estimateFaces: (img: HTMLVideoElement) => Promise<any[]> } | null = null;
let detectorLoading = false;

async function getFaceDetector() {
  if (faceDetector) return faceDetector;
  if (detectorLoading) return null;
  detectorLoading = true;
  try {
    const faceDetection = await import("@tensorflow-models/face-detection");
    faceDetector = await faceDetection.createDetector(
      faceDetection.SupportedModels.MediaPipeFaceDetector,
      { runtime: "tfjs" as const },
    );
    return faceDetector;
  } catch {
    return null;
  } finally {
    detectorLoading = false;
  }
}

async function detectFaceGuide(
  video: HTMLVideoElement,
): Promise<FaceGuide> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;

  try {
    const detector = await getFaceDetector();
    // If TF model is unavailable, allow capture without face detection
    if (!detector) return { isCentered: true, sizeOk: true, instruction: "Position your face in the oval", bounds: null };

    const faces = await detector.estimateFaces(video);
    if (!faces.length) {
      return { isCentered: true, sizeOk: true, instruction: "Hold still and look at the camera", bounds: null };
    }

    const face = faces[0];
    const bb = face.box ?? face.boundingBox;
    const { xMin, yMin, width, height } = bb;

    const bounds: FaceBounds = { x: xMin, y: yMin, width, height };

    // Face center relative to frame
    const faceCx = (xMin + width / 2) / vw;
    const faceCy = (yMin + height / 2) / vh;
    const isCentered = Math.abs(faceCx - 0.5) < 0.20 && Math.abs(faceCy - 0.5) < 0.20;

    // Face size: height should occupy 40–70% of frame height
    const sizeRatio = height / vh;
    const tooSmall = sizeRatio < 0.40;
    const tooBig = sizeRatio > 0.70;
    const sizeOk = !tooSmall && !tooBig;

    let instruction: string;
    if (!isCentered) instruction = "Center your face in the oval";
    else if (tooSmall) instruction = "Move closer to the camera";
    else if (tooBig) instruction = "Move back a little";
    else instruction = "Perfect: hold still";

    return { isCentered, sizeOk, instruction, bounds };
  } catch {
    return { isCentered: true, sizeOk: true, instruction: "Hold still", bounds: null };
  }
}

// ---------------------------------------------------------------------------
// EXIF stripping — draw to canvas, re-export as blob (strips all EXIF)
// ---------------------------------------------------------------------------

function captureExifStrippedFrame(
  video: HTMLVideoElement,
  targetWidth = 1280,
  targetHeight = 960,
): { dataUrl: string; canvas: HTMLCanvasElement } {
  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext("2d")!;
  // Drawing the video frame to a new canvas and exporting as dataURL discards
  // any EXIF metadata that might have been embedded in the video stream.
  ctx.drawImage(video, 0, 0, targetWidth, targetHeight);
  // Return the canvas too: analysis must run against this frozen frame, not the
  // live <video>, which unmounts the instant status leaves "countdown" and would
  // then be a 0×0 element (→ "Requested texture size [0x0] is invalid").
  return { dataUrl: canvas.toDataURL("image/jpeg", 0.92), canvas };
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface CameraCaptureProps {
  onComplete: (result: SkinAnalysisResult, scanId: string) => void;
  onCancel: () => void;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function CameraCapture({ onComplete, onCancel }: CameraCaptureProps) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [lighting, setLighting] = useState<LightingData>({
    quality: "poor",
    mean: 0,
    std: 0,
    guidance: "Starting camera…",
  });
  const [faceGuide, setFaceGuide] = useState<FaceGuide>({
    isCentered: false,
    sizeOk: false,
    instruction: "Center your face in the oval",
    bounds: null,
  });

  const webcamRef = useRef<Webcam>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const lightingCanvasRef = useRef<HTMLCanvasElement>(null);
  const countdownRef = useRef<ReturnType<typeof setTimeout>>();

  // On-device model readiness. "idle" → loading is kicked off by the effect
  // below; firstTime differentiates the (slower) first visit copy from
  // subsequent cached loads.
  const [modelState, setModelState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [firstTime] = useState<boolean>(() => {
    try {
      return localStorage.getItem(MODELS_CACHED_KEY) !== "1";
    } catch {
      return true;
    }
  });

  // The camera is ready to shoot as soon as the video feed is active.
  const cameraReady = state.status === "active";

  // Auto-capture countdown (null = not counting). Started by the effect below
  // once the camera is ready; the shutter button skips it.
  const [autoCountdown, setAutoCountdown] = useState<number | null>(null);
  const autoStartedRef = useRef(false);   // ensures the timer starts once per live session
  const capturingRef = useRef(false);     // guards against double-capture (timer + tap)

  // ---------------------------------------------------------------------------
  // Real-time lighting analysis loop (every animation frame)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (state.status !== "active") return;
    let frameId = 0;

    const lightingLoop = () => {
      const video = webcamRef.current?.video;
      const canvas = lightingCanvasRef.current;
      if (video && canvas && video.readyState >= 2) {
        const result = analyzeLighting(video, canvas);
        setLighting(result);
      }
      frameId = requestAnimationFrame(lightingLoop);
    };

    frameId = requestAnimationFrame(lightingLoop);
    return () => cancelAnimationFrame(frameId);
  }, [state.status]);

  // ---------------------------------------------------------------------------
  // Face detection loop (every ~250ms)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (state.status !== "active") return;
    let active = true;

    const detectLoop = async () => {
      while (active) {
        const video = webcamRef.current?.video;
        if (video && video.readyState >= 2) {
          const guide = await detectFaceGuide(video);
          if (active) setFaceGuide(guide);
        }
        await new Promise<void>((r) => setTimeout(r, 250));
      }
    };

    detectLoop();
    return () => { active = false; };
  }, [state.status]);

  // ---------------------------------------------------------------------------
  // Overlay canvas drawing (every animation frame when active)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (state.status !== "active") return;
    let frameId = 0;

    const drawLoop = () => {
      const video = webcamRef.current?.video;
      const canvas = overlayRef.current;
      if (video && canvas && video.readyState >= 2) {
        canvas.width = canvas.offsetWidth;
        canvas.height = canvas.offsetHeight;
        drawFaceGuide(canvas, video.videoWidth, video.videoHeight, faceGuide, lighting);
      }
      frameId = requestAnimationFrame(drawLoop);
    };

    frameId = requestAnimationFrame(drawLoop);
    return () => cancelAnimationFrame(frameId);
  }, [state.status, faceGuide, lighting]);

  // ---------------------------------------------------------------------------
  // Pre-load the on-device analysis models immediately on mount.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (modelState !== "idle") return;
    setModelState("loading");

    loadSkinModel()
      .then(() => {
        setModelState("ready");
        try {
          localStorage.setItem(MODELS_CACHED_KEY, "1");
        } catch { /* private mode */ }
      })
      .catch(() => {
        setModelState("error");
      });


  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelState]);

  const retryModelLoad = useCallback(() => setModelState("idle"), []);

  // ---------------------------------------------------------------------------
  // Auto-capture countdown
  // ---------------------------------------------------------------------------
  // Start the timer once the camera is live, the model is ready, AND a face has
  // actually been detected in frame — not the moment the camera turns on.
  // `faceGuide.bounds` is non-null only when the detector has located a face.
  const faceDetected = faceGuide.bounds !== null;

  useEffect(() => {
    if (!cameraReady || !faceDetected || lighting.quality === "poor") {
      autoStartedRef.current = false;
      setAutoCountdown(null);
    } else if (!autoStartedRef.current && modelState === "ready") {
      autoStartedRef.current = true;
      setAutoCountdown(CAPTURE_SECONDS);
    }
  }, [cameraReady, faceDetected, lighting.quality, modelState]);

  // Tick down once per second and capture at zero. We stay in "active" status
  // the whole time, so the live oval and lighting guidance keep rendering.
  useEffect(() => {
    if (autoCountdown === null || state.status !== "active") return;
    if (autoCountdown <= 0) {
      setAutoCountdown(null);
      runCapture();
      return;
    }
    countdownRef.current = setTimeout(
      () => setAutoCountdown((n) => (n === null ? null : n - 1)),
      1000,
    );
    return () => clearTimeout(countdownRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoCountdown, state.status]);

  // Reset the timer whenever we leave the live view (capture / error / retake),
  // so re-entering "active" begins a fresh countdown.
  useEffect(() => {
    if (state.status !== "active") {
      autoStartedRef.current = false;
      capturingRef.current = false;
      setAutoCountdown(null);
    }
  }, [state.status]);

  // ---------------------------------------------------------------------------
  // Capture + analysis pipeline
  // ---------------------------------------------------------------------------
  const runCapture = useCallback(async () => {
    // Guard: the timer hitting zero and a shutter tap can race — only the first
    // one through proceeds.
    if (capturingRef.current || !faceGuide.bounds || lighting.quality === "poor") return;
    capturingRef.current = true;
    setAutoCountdown(null);

    const video = webcamRef.current?.video;
    if (!video) { dispatch({ type: "ERROR", message: "Camera feed lost" }); return; }
    // The video must still be a live frame here. If it reports 0×0 the stream
    // isn't ready — capturing now would produce a blank/invalid frame.
    if (!video.videoWidth || !video.videoHeight) {
      dispatch({ type: "ERROR", message: "Camera not ready yet: please wait a moment and try again." });
      return;
    }

    dispatch({ type: "CAPTURING" });
    // EXIF stripping happens here: drawing to a new canvas and re-exporting
    // as dataURL removes all metadata embedded in the original video frame.
    // Capture the frozen canvas now (video is still mounted) and analyze THAT —
    // the <video> unmounts as soon as we leave the countdown state.
    const { dataUrl, canvas: frameCanvas } = captureExifStrippedFrame(video, video.videoWidth, video.videoHeight);

    dispatch({ type: "ANALYZING", step: "Getting your photo ready…", progress: 15 });
    await tick();

    try {
      dispatch({ type: "ANALYZING", step: "This can take a moment: analysing your skin…", progress: 30 });
      await tick();

      dispatch({ type: "ANALYZING", step: "Looking closely at your skin…", progress: 55 });
      const result = await analyzeFrame(frameCanvas, faceGuide.bounds);

      dispatch({ type: "ANALYZING", step: "Working out your skin type…", progress: 75 });
      await tick();

      dispatch({ type: "ANALYZING", step: "Almost there: summarising what we found…", progress: 90 });
      await tick();

      dispatch({ type: "PREVIEW", dataUrl, result });
    } catch (err) {
      const msg = (err as Error).message ?? "Analysis failed";
      if (msg.includes("unavailable")) {
        // Model not available — go to manual mode and keep the captured photo for reference
        dispatch({ type: "FALLBACK", capturedDataUrl: dataUrl });
      } else {
        dispatch({ type: "ERROR", message: msg });
      }
    }
  }, [faceGuide, lighting]);

  // ---------------------------------------------------------------------------
  // Submit scan results to API
  // ---------------------------------------------------------------------------
  const handleConfirm = useCallback(async () => {
    if (!state.result) return;
    dispatch({ type: "ANALYZING", step: "Saving analysis…", progress: 95 });

    try {
      const { submitScan } = await import("@/lib/api/scan");
      const scanResponse = await submitScan(state.result);
      if (scanResponse.bias_message) toast.warning(scanResponse.bias_message, { duration: 12000 });
      dispatch({ type: "DONE", scanId: scanResponse.scan_id });
      onComplete(state.result, scanResponse.scan_id);
    } catch (err) {
      dispatch({ type: "ERROR", message: (err as Error).message ?? "Failed to save scan" });
    }
  }, [state.result, onComplete]);

  // ---------------------------------------------------------------------------
  // Manual fallback: submit user-selected skin type
  // ---------------------------------------------------------------------------
  const handleManualSubmit = useCallback(async () => {
    const { manualSkinType, manualFitzpatrick } = state;
    if (!manualSkinType || !manualFitzpatrick) return;

    dispatch({ type: "ANALYZING", step: "Saving your selection…", progress: 95 });
    const result = buildManualResult(manualSkinType, manualFitzpatrick);

    try {
      const { submitScan } = await import("@/lib/api/scan");
      const scanResponse = await submitScan(result);
      dispatch({ type: "DONE", scanId: scanResponse.scan_id });
      onComplete(result, scanResponse.scan_id);
    } catch (err) {
      dispatch({ type: "ERROR", message: (err as Error).message ?? "Failed to save selection" });
    }
  }, [state, onComplete]);

  // ---------------------------------------------------------------------------
  // Render helpers
  // ---------------------------------------------------------------------------

  const lightingColors: Record<LightingQuality, string> = {
    good: "text-olive",
    acceptable: "text-butter",
    poor: "text-deep-brown/60",
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <div className="relative w-full h-full bg-aquaglass-navy flex flex-col overflow-hidden">

      {/* ── Privacy banner ──────────────────────────────────────────────── */}
      <div className="relative z-20 flex items-center gap-2 px-4 py-3 bg-olive text-cream border-b border-cream/15 text-xs font-sans">
        <ShieldCheck className="w-4 h-4 text-butter shrink-0" />
        <span>
          Your photo never leaves your device. We analyse your skin locally and only
          send skin characteristics — not your image.{" "}
          <a href="/privacy" target="_blank" rel="noreferrer" className="underline text-butter font-semibold">
            Learn more
          </a>
        </span>
        <button onClick={onCancel} aria-label="Close scan and go back" className="ml-auto text-cream/70 hover:text-cream">
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* ── Hidden canvases for processing ──────────────────────────────── */}
      <canvas ref={lightingCanvasRef} className="hidden" />

      {/* ── Main camera area ────────────────────────────────────────────── */}
      <div className="relative flex-1 flex items-center justify-center bg-cream">

        {/* Camera feed — mounted only after the user opts in on the intro screen */}
        {(state.status === "requesting" || state.status === "active" || state.status === "countdown") && (
          <Webcam
            ref={webcamRef}
            audio={false}
            mirrored
            videoConstraints={{ width: 1280, height: 960, facingMode: "user" }}
            onUserMedia={() => dispatch({ type: "CAMERA_READY" })}
            onUserMediaError={(err) =>
              dispatch({ type: "ERROR", message: cameraErrorMessage(err) })
            }
            className="w-full h-full object-cover"
            style={{ maxHeight: "calc(100dvh - 120px)" }}
          />
        )}

        {/* Frosted glass screen */}
        {state.status === "active" && (
          <div
            className="absolute inset-0 backdrop-blur-sm bg-deep-brown/10 pointer-events-none"
            style={{
              WebkitMaskImage:
                "radial-gradient(ellipse 30% 40% at 50% 42%, transparent 60%, black 72%)",
              maskImage:
                "radial-gradient(ellipse 30% 40% at 50% 42%, transparent 60%, black 72%)",
            }}
          />
        )}

        {/* Pulsing guide ring */}
        {state.status === "active" && (
          <motion.div
            className="absolute rounded-[50%] border-2 border-olive/50 pointer-events-none"
            style={{ width: "30%", height: "40%", top: "22%", left: "35%" }}
            animate={{ scale: [1, 1.04, 1], opacity: [0.5, 0.9, 0.5] }}
            transition={{ duration: 2.4, repeat: Infinity, ease: "easeInOut" }}
          />
        )}

        {/* Face detection overlay canvas */}
        {state.status === "active" && (
          <canvas
            ref={overlayRef}
            className="absolute inset-0 w-full h-full pointer-events-none"
          />
        )}

        {/* ── Lighting indicator ──────────────────────────────────────── */}
        <AnimatePresence>
          {state.status === "active" && (
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              className="absolute top-4 left-4 flex items-center gap-2 bg-cream/90 text-deep-brown rounded-full px-3 py-1.5 backdrop-blur-md border border-deep-brown/15 shadow-sm"
            >
              <span className={`w-2 h-2 rounded-full ${lighting.quality === 'good' ? 'bg-olive' : lighting.quality === 'acceptable' ? 'bg-butter' : 'bg-deep-brown/40'}`} />
              <span className={`text-xs font-semibold ${lightingColors[lighting.quality]}`}>
                {lighting.guidance}
              </span>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── Face guide instruction ────────────────────────────────── */}
        <AnimatePresence>
          {state.status === "active" && (
            <motion.div
              key={faceGuide.instruction}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              className="absolute bottom-28 left-0 right-0 flex justify-center"
            >
              <div className="bg-cream/95 text-deep-brown rounded-full px-5 py-2 backdrop-blur-md border border-deep-brown/15 shadow-sm">
                <span className="text-sm font-semibold">{faceGuide.instruction}</span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── Model preparation status ───────────────────────────────── */}
        <AnimatePresence>
          {state.status === "active" && modelState !== "ready" && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className="absolute top-20 left-0 right-0 flex justify-center px-6"
            >
              <div className="flex items-center gap-2.5 bg-cream/90 rounded-full px-4 py-2 backdrop-blur-md border border-deep-brown/15 shadow-sm">
                <span className="w-3.5 h-3.5 rounded-full border-2 border-olive border-t-transparent animate-spin shrink-0" />
                <span className="text-xs text-deep-brown font-medium">
                  {modelState === "error" ? <button type="button" onClick={retryModelLoad}>Model download failed. Retry</button> : "Preparing on-device analysis..."}
                </span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── Auto-capture countdown ─────────────────────────────────── */}
        {state.status === "active" && autoCountdown !== null && autoCountdown > 0 && (
          <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
            <AnimatePresence mode="popLayout">
              <motion.span
                key={autoCountdown}
                initial={{ scale: 1.4, opacity: 0 }}
                animate={{ scale: 1, opacity: 0.9 }}
                exit={{ scale: 0.7, opacity: 0 }}
                transition={{ duration: 0.35 }}
                className="text-deep-brown font-bold text-9xl drop-shadow-md"
              >
                {autoCountdown}
              </motion.span>
            </AnimatePresence>
            <span className="mt-2 text-deep-brown font-medium text-xs bg-cream/90 rounded-full px-4 py-1.5 backdrop-blur-md border border-deep-brown/15 shadow-sm">
              Auto-capturing in {autoCountdown}s — hold still, or tap the shutter
            </span>
          </div>
        )}

        {/* ── Analyzing overlay ──────────────────────────────────────── */}
        <AnimatePresence>
          {(state.status === "capturing" || state.status === "analyzing" || state.status === "submitting") && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 flex flex-col items-center justify-center bg-cream/95 text-deep-brown gap-6"
            >
              <div className="w-16 h-16 rounded-full border-4 border-olive border-t-transparent animate-spin" />
              <div className="text-center space-y-2">
                <p className="text-deep-brown font-serif font-bold text-lg">{state.analysisStep || "Analysing skin…"}</p>
                <div className="w-64 h-2 bg-deep-brown/10 rounded-full overflow-hidden">
                  <motion.div
                    className="h-full bg-olive rounded-full"
                    style={{ width: `${state.analysisProgress}%` }}
                    transition={{ duration: 0.4 }}
                  />
                </div>
                <p className="font-mono text-xs text-deep-brown/70 font-semibold">{state.analysisProgress}%</p>
              </div>
              {/* Step indicators */}
              <div className="flex gap-3 text-xs text-deep-brown/60">
                {["Photo", "Analysis", "Skin check", "Saving"].map((s, i) => (
                  <span
                    key={s}
                    className={state.analysisProgress > i * 25 ? "text-olive font-bold" : ""}
                  >
                    {i > 0 && <span className="mr-3 opacity-30">›</span>}
                    {s}
                  </span>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── Preview overlay ────────────────────────────────────────── */}
        <AnimatePresence>
          {state.status === "preview" && state.result && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="absolute inset-0 flex flex-col items-center justify-center bg-cream text-deep-brown gap-6 p-6"
            >
              {/* Blurred preview */}
              <div className="relative w-48 h-48 rounded-2xl overflow-hidden shadow-md border border-deep-brown/15">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={state.capturedDataUrl}
                  alt="Captured frame (blurred for privacy)"
                  className="w-full h-full object-cover"
                  style={{ filter: "blur(20px)", transform: "scale(1.1)" }}
                />
                <div className="absolute inset-0 flex items-center justify-center">
                  <div className="bg-cream/90 rounded-xl px-3 py-1.5 text-xs text-deep-brown text-center font-medium border border-deep-brown/15 shadow-sm">
                    Photo blurred<br />for privacy
                  </div>
                </div>
              </div>

              {/* Analysis summary */}
              <div className="text-center space-y-1">
                <h3 className="text-deep-brown font-serif font-bold text-xl">Analysis complete</h3>
                <p className="text-deep-brown/80 text-sm">
                  Skin type:{" "}
                  <span className="text-olive font-bold capitalize">
                    {state.result.skin_type}
                  </span>{" "}
                  (<span className="font-mono">{Math.round((state.result.skin_type_confidence ?? 0) * 100)}%</span> model confidence). Tone and skin type are estimates from this photo.
                </p>
                <p className="text-deep-brown/80 text-sm">
                  Skin tone:{" "}
                  <span className="text-olive font-bold">
                    Type {state.result.fitzpatrick_tone}
                  </span>
                </p>
                {state.result.conditions.length > 0 && (
                  <p className="text-deep-brown/80 text-sm">
                    {state.result.conditions.length} condition(s) detected
                  </p>
                )}
              </div>

              <button type="button" className="text-sm underline" onClick={() => dispatch({ type: "FALLBACK" })}>
                Enter my skin details manually
              </button>

              {/* Privacy confirmation */}
              <p className="text-olive font-medium text-xs text-center max-w-xs">
                ✓ Your photo stays on this device and will be deleted once you confirm.
              </p>

              <div className="flex gap-3 w-full max-w-xs">
                <Button
                  className="flex-1 bg-cream text-deep-brown hover:bg-cream/90 border border-deep-brown/20 font-bold rounded-xl"
                  onClick={() => dispatch({ type: "RETAKE" })}
                >
                  <RefreshCw className="w-4 h-4 mr-2 text-olive" />
                  Retake
                </Button>
                <Button
                  className="flex-1 bg-butter hover:bg-butter/90 text-deep-brown font-sans font-bold border border-deep-brown/10 rounded-xl"
                  onClick={handleConfirm}
                >
                  Confirm
                </Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── Done overlay — auto-redirects to recommendations ──────── */}
        <AnimatePresence>
          {state.status === "done" && (
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="absolute inset-0 flex flex-col items-center justify-center bg-cream text-deep-brown gap-4"
            >
              <motion.div
                initial={{ scale: 0.5, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ type: "spring", stiffness: 260, damping: 20 }}
                className="w-16 h-16 rounded-full bg-olive/15 flex items-center justify-center text-olive border border-olive/30 shadow-sm"
              >
                <ShieldCheck className="w-10 h-10" />
              </motion.div>
              <h3 className="text-deep-brown font-serif font-bold text-2xl">Scan saved!</h3>
              <p className="text-olive font-medium text-sm text-center max-w-xs px-4">
                Your photo has been deleted. Taking you to your recommendations…
              </p>
              {/* Progress bar showing auto-redirect countdown */}
              <div className="w-48 h-1.5 bg-deep-brown/10 rounded-full overflow-hidden mt-2">
                <motion.div
                  className="h-full bg-olive rounded-full"
                  initial={{ width: "0%" }}
                  animate={{ width: "100%" }}
                  transition={{ duration: 1.2, ease: "easeInOut" }}
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── Error overlay ──────────────────────────────────────────── */}
        <AnimatePresence>
          {state.status === "error" && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="absolute inset-0 flex flex-col items-center justify-center bg-cream/95 text-deep-brown gap-4 p-6"
            >
              <AlertTriangle className="w-12 h-12 text-olive" />
              <p className="text-deep-brown font-medium text-center max-w-sm">{state.errorMessage}</p>
              <div className="flex gap-3">
                <Button variant="outline" className="border-deep-brown/20 text-deep-brown hover:bg-cream" onClick={() => dispatch({ type: "REQUEST" })}>
                  Try again
                </Button>
                <Button variant="ghost" className="text-deep-brown/70 hover:text-deep-brown" onClick={() => dispatch({ type: "FALLBACK" })}>
                  Use manual input
                </Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── Permission intro — deliberate opt-in before the browser prompt ── */}
        {state.status === "intro" && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="absolute inset-0 flex flex-col items-center justify-center bg-cream text-deep-brown px-6 text-center"
          >
            <div className="w-16 h-16 rounded-2xl bg-olive/15 flex items-center justify-center mb-5 border border-olive/20 shadow-sm">
              <Camera className="w-8 h-8 text-olive" />
            </div>
            <h2 className="text-deep-brown font-serif font-bold text-3xl mb-2">Enable your camera</h2>
            <p className="text-deep-brown/80 text-sm max-w-sm mb-2 font-sans">
              We&apos;ll ask your browser for camera access so you can take a quick face scan.
            </p>
            <p className="text-olive font-semibold text-xs max-w-sm mb-6 inline-flex items-center gap-1.5 justify-center">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              Your photo is analysed on your device and never uploaded.
            </p>

            {/* Model pre-loading status shown while waiting */}
            {modelState !== "ready" && (
              <div className="flex items-center gap-2 mb-6 bg-olive/10 rounded-full px-4 py-2 border border-olive/20">
                <span className="w-3.5 h-3.5 rounded-full border-2 border-olive border-t-transparent animate-spin shrink-0" />
                <span className="text-xs text-deep-brown font-semibold">
                  {firstTime ? "Preparing AI analysis for first use…" : "Loading AI models…"}
                </span>
              </div>
            )}
            {modelState === "ready" && (
              <div className="flex items-center gap-2 mb-6 bg-olive/15 rounded-full px-4 py-2 border border-olive/30">
                <ShieldCheck className="w-4 h-4 text-olive" />
                <span className="text-xs text-olive font-bold">AI ready — scan will be instant</span>
              </div>
            )}

            <Button
              onClick={() => dispatch({ type: "REQUEST" })}
              className="bg-butter hover:bg-butter/90 text-deep-brown font-sans font-bold px-8 h-12 text-base rounded-xl border border-deep-brown/10 shadow-sm"
            >
              <Camera className="w-4 h-4 mr-2 text-olive" />
              ENABLE CAMERA
            </Button>
            <button
              onClick={() => dispatch({ type: "FALLBACK" })}
              className="mt-5 text-deep-brown/70 hover:text-deep-brown font-medium text-xs underline transition-colors"
            >
              Skip and enter my skin details manually
            </button>
          </motion.div>
        )}

        {/* ── Requesting permission ────────────────────────────────── */}
        {state.status === "requesting" && (
          <div className="absolute inset-0 flex items-center justify-center bg-cream/95 text-deep-brown">
            <div className="text-center text-deep-brown space-y-3">
              <Camera className="w-12 h-12 mx-auto text-olive animate-pulse" />
              <p className="font-serif font-bold text-lg">Requesting camera access…</p>
              <p className="text-deep-brown/70 text-xs max-w-xs">
                Choose “Allow” in your browser’s prompt to start the scan.
              </p>
            </div>
          </div>
        )}
      </div>

      {/* ── Capture button ──────────────────────────────────────────────── */}
      <AnimatePresence>
        {state.status === "active" && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 20 }}
            className="relative z-20 flex items-center justify-center gap-6 py-6 bg-aquaglass-navy/70 backdrop-blur-md border-t border-white/10"
          >
            <div className="text-center text-xs text-white/50 w-24">
              {!cameraReady ? (
                <span>Preparing…</span>
              ) : lighting.quality === "poor" ? (
                <span className="text-red-400">Low light</span>
              ) : null}
            </div>

            <button
              onClick={runCapture}
              disabled={!cameraReady || !faceDetected || lighting.quality === "poor" || modelState !== "ready"}
              className={`w-20 h-20 rounded-full border-4 backdrop-blur-md transition-all duration-300 flex items-center justify-center
                ${cameraReady
                  ? "border-white/80 bg-white/10 hover:bg-white/20 active:scale-95 shadow-water"
                  : "border-white/20 bg-white/5 cursor-not-allowed opacity-50"
                }`}
              aria-label={autoCountdown !== null ? "Capture now" : "Capture"}
            >
              <div className={`w-14 h-14 rounded-full ${cameraReady ? "bg-white" : "bg-white/30"}`} />
            </button>

            <button type="button" className="w-24 text-xs underline text-white"
              onClick={() => dispatch({ type: "FALLBACK" })}>
              Enter manually
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Manual skin-type selection ── */}
      <AnimatePresence>
        {state.status === "fallback" && (
          <motion.div
            initial={{ opacity: 0, y: 30 }}
            animate={{ opacity: 1, y: 0 }}
            className="absolute inset-0 z-30 bg-cream text-deep-brown overflow-y-auto p-6"
          >
            <div className="max-w-lg mx-auto space-y-6">
              <div className="flex items-center justify-between">
                <h2 className="text-deep-brown font-serif font-bold text-2xl">Tell us about your skin</h2>
                <button onClick={onCancel} aria-label="Close scan and go back" className="text-deep-brown/60 hover:text-deep-brown">
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Show blurred captured photo as reference */}
              {state.capturedDataUrl && (
                <div className="flex items-center gap-4 bg-cream border border-deep-brown/15 rounded-2xl p-4 shadow-sm">
                  <div className="relative w-20 h-20 rounded-xl overflow-hidden shrink-0">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={state.capturedDataUrl}
                      alt="Your captured photo"
                      className="w-full h-full object-cover"
                      style={{ filter: "blur(12px)", transform: "scale(1.15)" }}
                    />
                    <div className="absolute inset-0 flex items-center justify-center">
                      <Camera className="w-6 h-6 text-deep-brown/80" />
                    </div>
                  </div>
                  <div>
                    <p className="text-deep-brown font-semibold text-sm">Photo captured!</p>
                    <p className="text-deep-brown/70 text-xs mt-0.5">
                      Use your photo as reference to select your skin type below.
                    </p>
                  </div>
                </div>
              )}

              <p className="text-deep-brown/80 text-sm">
                Choose the description that best matches your skin:
              </p>

              <div className="grid gap-3">
                {MANUAL_SKIN_OPTIONS.map((opt) => (
                  <button
                    key={opt.type}
                    onClick={() => dispatch({ type: "SET_MANUAL_SKIN", value: opt.type })}
                    className={`text-left p-4 rounded-xl border transition-all ${
                      state.manualSkinType === opt.type
                        ? "border-olive bg-olive/10 shadow-sm"
                        : "border-deep-brown/15 bg-cream hover:border-olive/40"
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-deep-brown font-serif font-bold text-base">{opt.label}</span>
                      {state.manualSkinType === opt.type && (
                        <span className="text-olive text-xs font-bold uppercase tracking-wider">Selected</span>
                      )}
                    </div>
                    <p className="text-deep-brown/80 text-xs leading-relaxed">{opt.description}</p>
                    <ul className="mt-2.5 flex flex-wrap gap-1.5">
                      {opt.signs.map((s) => (
                        <li key={s} className="text-xs bg-olive/10 rounded-full px-2.5 py-0.5 text-deep-brown font-medium">
                          {s}
                        </li>
                      ))}
                    </ul>
                    <p className="mt-2 text-xs text-olive font-medium">{opt.fitzpatrickNote}</p>
                  </button>
                ))}
              </div>

              {/* Skin tone selector */}
              <div>
                <p className="text-deep-brown font-semibold text-sm mb-3">Select your skin tone</p>
                <div className="flex gap-2">
                  {(["I", "II", "III", "IV", "V", "VI"] as FitzpatrickTone[]).map((tone, i) => {
                    const colors = ["#FDDBB4", "#F5C28A", "#E0A96D", "#C68642", "#8D5524", "#4A2912"];
                    return (
                      <button
                        key={tone}
                        onClick={() => dispatch({ type: "SET_MANUAL_FITZPATRICK", value: tone })}
                        className={`flex-1 aspect-square rounded-lg border-2 transition-all ${
                          state.manualFitzpatrick === tone ? "border-olive scale-110 shadow-sm" : "border-transparent"
                        }`}
                        style={{ backgroundColor: colors[i] }}
                        aria-label={`Skin Tone ${tone}`}
                        title={`Type ${tone}`}
                      />
                    );
                  })}
                </div>
                {state.manualFitzpatrick && (
                  <p className="text-deep-brown/70 text-xs mt-2 font-medium">
                    Selected: Type {state.manualFitzpatrick}
                  </p>
                )}
              </div>

              <Button
                onClick={handleManualSubmit}
                disabled={!state.manualSkinType || !state.manualFitzpatrick}
                className="w-full bg-butter hover:bg-butter/90 text-deep-brown font-sans font-bold rounded-xl py-3 border border-deep-brown/10 shadow-sm"
              >
                Continue
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tick(ms = 50): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Turn a getUserMedia failure into specific, actionable guidance. The browser
// only re-shows its permission prompt while the site is in the default state —
// once "Block" is chosen it must be reset from the address-bar camera icon, so
// that case needs different copy from "no camera found".
function cameraErrorMessage(err: unknown): string {
  const name =
    typeof err === "string" ? err : (err as DOMException | undefined)?.name;
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "Camera permission is blocked. Click the camera icon in your browser's address bar, choose “Allow”, then reload — or use manual input below.";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "No camera was found on this device. Connect a camera, or use manual input below.";
    case "NotReadableError":
    case "TrackStartError":
      return "Your camera is in use by another app. Close it and try again, or use manual input.";
    case "OverconstrainedError":
    case "ConstraintNotSatisfiedError":
      return "This camera doesn't support the required settings. Please use manual input.";
    default:
      return "Couldn't access the camera. Please allow camera permission and try again, or use manual input.";
  }
}
