/**
 * In-browser skin analysis using the trained EfficientNetV2-S model.
 * All inference runs on-device via TF.js WebGL — no image ever leaves the browser.
 *
 * Outputs the ScanSubmitRequest payload shape expected by POST /api/v1/scan/submit.
 */
"use client";

import * as tf from "@tensorflow/tfjs";
import "@tensorflow/tfjs-backend-webgl";

// ---------------------------------------------------------------------------
// Keras 3 layer compatibility shim
//
// The skin_type / tone / acne_severity models were exported from Keras 3,
// which serializes `keras.layers.Normalization` with baked-in mean/variance
// (from training-time `.adapt()`) but TF.js's layer registry has no such
// layer at all. Its behavior is a straightforward per-channel standardize,
// so it's reproduced here and registered under the same class name.
// ---------------------------------------------------------------------------

class KerasNormalization extends tf.layers.Layer {
  static className = "Normalization";
  private meanVal: number[];
  private varianceVal: number[];

  constructor(config: any) {
    super(config);
    this.meanVal = config.mean;
    this.varianceVal = config.variance;
  }

  override call(inputs: tf.Tensor | tf.Tensor[]): tf.Tensor {
    return tf.tidy(() => {
      const input = Array.isArray(inputs) ? inputs[0] : inputs;
      const mean = tf.tensor1d(this.meanVal);
      const std = tf.sqrt(tf.tensor1d(this.varianceVal).add(1e-7));
      return input.sub(mean).div(std);
    });
  }

  override computeOutputShape(inputShape: tf.Shape | tf.Shape[]): tf.Shape | tf.Shape[] {
    return inputShape;
  }

  override getConfig(): tf.serialization.ConfigDict {
    const config = { mean: this.meanVal, variance: this.varianceVal };
    return Object.assign({}, super.getConfig(), config);
  }
}
tf.serialization.registerClass(KerasNormalization);

// ---------------------------------------------------------------------------
// Types (mirrors the API ScanSubmitRequest schema)
// ---------------------------------------------------------------------------

export type SkinType = "oily" | "dry" | "combination" | "normal" | "sensitive";
export type FitzpatrickTone = "I" | "II" | "III" | "IV" | "V" | "VI";
export type ConditionSeverity = "none" | "mild" | "moderate" | "severe" | "ungraded";
export type AffectedZone =
  | "forehead" | "nose" | "cheeks" | "chin" | "under_eye" | "full_face";
export type ConditionName =
  | "acne" | "dark_spots" | "pigmentation" | "wrinkles"
  | "dryness" | "redness" | "pores" | "texture" | "uneven_tone";

export interface FaceBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DetectedCondition {
  name: ConditionName;
  severity: ConditionSeverity;
  zone: AffectedZone;
  confidence: number;
}

export interface SkinAnalysisResult {
  skin_type: SkinType;
  skin_type_confidence: number | null;
  tone_confidence: number | null;
  fitzpatrick_tone: FitzpatrickTone;
  conditions: DetectedCondition[];
  lighting_quality_score: number | null;
  model_version: string;
  processed_locally: true;
  analysis_timestamp: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MODEL_URL = "/models/skin_condition/model.json";
const MODEL_VERSION = "skin-multimodel-v2";
const SKIN_TYPE_MODEL_URL = "/models/skin_type/model.json";
const TONE_MODEL_URL = "/models/tone/model.json";
const ACNE_SEVERITY_MODEL_URL = "/models/acne_severity/model.json";
const INPUT_SIZE = 224;

const PRIMARY_THRESHOLD = 0.5;


const CLASS_NAMES = ["acne", "dark_spots", "oiliness", "wrinkles"] as const;


const SKIN_TYPE_CLASSES = ["dry", "normal", "oily"] as const;
const TONE_CLASSES = ["I", "II", "III", "IV", "V", "VI"] as const;
const ACNE_SEVERITY_CLASSES = ["none", "mild", "moderate", "severe"] as const;

// ---------------------------------------------------------------------------
// Module-level model singletons
// ---------------------------------------------------------------------------

let conditionModel: tf.GraphModel | null = null;
let skinTypeModel: tf.LayersModel | null = null;
let toneModel: tf.LayersModel | null = null;
let acneSeverityModel: tf.LayersModel | null = null;
let loadPromise: Promise<void> | null = null;

export async function loadModel(): Promise<void> {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      if (!(await tf.setBackend("webgl"))) await tf.setBackend("cpu");
    } catch {
      await tf.setBackend("cpu");
    }
    await tf.ready();
    const models = await Promise.allSettled([
      tf.loadGraphModel(MODEL_URL),
      tf.loadLayersModel(SKIN_TYPE_MODEL_URL),
      tf.loadLayersModel(TONE_MODEL_URL),
      tf.loadLayersModel(ACNE_SEVERITY_MODEL_URL),
    ] as const);
    const [condition, skin, tone, acne] = models;
    if (condition.status === "rejected" || skin.status === "rejected" ||
        tone.status === "rejected" || acne.status === "rejected") {
      for (const model of models) if (model.status === "fulfilled") model.value.dispose();
      throw new Error("Skin analysis models unavailable. Retry or select your skin details manually.");
    }
    conditionModel = condition.value;
    skinTypeModel = skin.value;
    toneModel = tone.value;
    acneSeverityModel = acne.value;
  })().catch((error) => {
    loadPromise = null;
    throw error;
  });
  return loadPromise;
}

export const loadSkinModel = loadModel;

export function getActiveBackend(): "webgl" | "cpu" | "unknown" {
  const backend = tf.getBackend();
  return backend === "webgl" || backend === "cpu" ? backend : "unknown";
}

export function prepareModelInput(pixels: tf.Tensor3D): tf.Tensor4D {
  return tf.tidy(() => tf.image.resizeBilinear(pixels, [INPUT_SIZE, INPUT_SIZE])
    .toFloat().expandDims(0) as tf.Tensor4D);
}

export function assessLighting(source: HTMLVideoElement | HTMLCanvasElement): number {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(source, 0, 0, 64, 64);
  const { data } = ctx.getImageData(0, 0, 64, 64);

  let sum = 0;
  let sumSq = 0;
  const n = data.length / 4;

  for (let i = 0; i < data.length; i += 4) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    sum += lum;
    sumSq += lum * lum;
  }

  const mean = sum / n;
  const std = Math.sqrt(sumSq / n - mean * mean);

  const meanScore = 1 - Math.abs(mean - 140) / 140;
  const stdScore = Math.min(std / 50, 1.0);
  return Math.max(0, Math.min(1, 0.6 * meanScore + 0.4 * stdScore));
}

async function runLayersModel(model: tf.LayersModel, input: tf.Tensor4D): Promise<Float32Array> {
  const output = model.predict(input) as tf.Tensor;
  try {
    return await output.data() as Float32Array;
  } finally {
    output.dispose();
  }
}

function argmax(data: Float32Array | Float64Array): { index: number; confidence: number } {
  let maxIdx = 0;
  for (let i = 1; i < data.length; i++) {
    if (data[i] > data[maxIdx]) maxIdx = i;
  }
  return { index: maxIdx, confidence: data[maxIdx] };
}

export async function analyzeFrame(
  source: HTMLCanvasElement, bounds: FaceBounds,
): Promise<SkinAnalysisResult> {
  await loadModel();
  const face = document.createElement("canvas");
  face.width = face.height = INPUT_SIZE;
  const x = Math.max(0, bounds.x), y = Math.max(0, bounds.y);
  const width = Math.min(source.width, bounds.x + bounds.width) - x;
  const height = Math.min(source.height, bounds.y + bounds.height) - y;
  if (!(width > 0 && height > 0)) throw new Error("Please center your face and retake the photo.");
  face.getContext("2d")!.drawImage(source, x, y, width, height, 0, 0, INPUT_SIZE, INPUT_SIZE);
  const input = tf.tidy(() => prepareModelInput(tf.browser.fromPixels(face)));
  try {
    const outputs = await conditionModel!.executeAsync(input);
    let scores: Float32Array;
    try {
      const tensor = Array.isArray(outputs) ? outputs[0] : outputs;
      scores = await tensor.data() as Float32Array;
    } finally {
      tf.dispose(outputs);
    }
    const top = argmax(scores);
    const skin = argmax(await runLayersModel(skinTypeModel!, input));
    const tone = argmax(await runLayersModel(toneModel!, input));
    const label = CLASS_NAMES[top.index];
    const conditions: DetectedCondition[] = [];
    if (top.confidence >= PRIMARY_THRESHOLD && label !== "oiliness") {
      const severity = label === "acne"
        ? ACNE_SEVERITY_CLASSES[argmax(await runLayersModel(acneSeverityModel!, input)).index]
        : "ungraded";
      if (severity !== "none") conditions.push({ name: label, zone: "full_face", severity, confidence: top.confidence });
    }
    return {
      skin_type: SKIN_TYPE_CLASSES[skin.index], skin_type_confidence: skin.confidence,
      fitzpatrick_tone: TONE_CLASSES[tone.index], tone_confidence: tone.confidence,
      lighting_quality_score: assessLighting(face), conditions,
      model_version: MODEL_VERSION, processed_locally: true, analysis_timestamp: new Date().toISOString(),
    };
  } finally {
    input.dispose();
  }
}

// ---------------------------------------------------------------------------
// Manual fallback helpers
// ---------------------------------------------------------------------------

export const MANUAL_SKIN_OPTIONS: ReadonlyArray<{
  type: SkinType;
  label: string;
  description: string;
  signs: string[];
  fitzpatrickNote: string;
}> = [
  {
    type: "oily",
    label: "Oily Skin",
    description: "Shiny, enlarged pores, prone to acne and blackheads",
    signs: ["Shiny T-zone", "Enlarged pores", "Frequent breakouts", "Makeup doesn't last"],
    fitzpatrickNote: "Common across all skin tone categories",
  },
  {
    type: "dry",
    label: "Dry Skin",
    description: "Tight, flaky, rough texture — often feels uncomfortable",
    signs: ["Tightness", "Flaking", "Rough patches", "Dull complexion"],
    fitzpatrickNote: "More visible on lighter skin tones (I–III)",
  },
  {
    type: "combination",
    label: "Combination Skin",
    description: "Oily T-zone (forehead, nose, chin) with dry or normal cheeks",
    signs: ["Shiny nose & forehead", "Dry cheeks", "Mixed texture"],
    fitzpatrickNote: "Very common across all skin tone categories",
  },
  {
    type: "normal",
    label: "Normal Skin",
    description: "Balanced, minimal issues — not too oily or too dry",
    signs: ["Few imperfections", "Small pores", "No severe sensitivity", "Radiant complexion"],
    fitzpatrickNote: "Appears across all skin tone categories",
  },
  {
    type: "sensitive",
    label: "Sensitive Skin",
    description: "Easily irritated — redness, itching, or burning reactions",
    signs: ["Redness", "Reactions to products", "Burning sensation", "Thin appearance"],
    fitzpatrickNote: "Most visible on lighter skin tones (I–II)",
  },
];

export function buildManualResult(skinType: SkinType, fitzpatrick: FitzpatrickTone): SkinAnalysisResult {
  return {
    skin_type: skinType,
    skin_type_confidence: null,
    tone_confidence: null,
    fitzpatrick_tone: fitzpatrick,
    conditions: [],
    lighting_quality_score: null,
    model_version: "manual-v2",
    processed_locally: true,
    analysis_timestamp: new Date().toISOString(),
  };
}
