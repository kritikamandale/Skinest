// @vitest-environment node
import { describe, expect, it } from "vitest";
import * as tf from "@tensorflow/tfjs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildManualResult, loadModel, prepareModelInput } from "../lib/ai/skinAnalysis";

describe("shipped scan pipeline", () => {
  it("retains the pixel range expected by the models' embedded rescaling layers", async () => {
    await tf.setBackend("cpu");
    const pixels = tf.tensor3d([0, 128, 255], [1, 1, 3]);
    const input = prepareModelInput(pixels);
    try {
      expect(input.shape).toEqual([1, 224, 224, 3]);
      expect(Array.from((await input.data()).slice(0, 3))).toEqual([0, 128, 255]);
    } finally { tf.dispose([pixels, input]); }
  });

  it("records a manual selection without predictions or synthetic features", () => {
    const result = buildManualResult("sensitive", "V");
    expect(result).toMatchObject({ skin_type: "sensitive", fitzpatrick_tone: "V",
      conditions: [], skin_type_confidence: null, tone_confidence: null, lighting_quality_score: null });
    expect(result).not.toHaveProperty("feature_vector");
  });

  it("loads all four exported models through the application's loader", async () => {
    const loaded = new Set<string>();
    const fetchAsset = async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const file = path.join(process.cwd(), "public", new URL(url, "http://localhost").pathname);
      const bytes = await readFile(file);
      if (url.endsWith("model.json")) loaded.add(url);
      return new Response(Uint8Array.from(bytes), { status: 200 });
    };
    const original = tf.env().platform.fetch;
    tf.env().platform.fetch = fetchAsset;
    try { await Promise.all([loadModel(), loadModel()]); }
    finally { tf.env().platform.fetch = original; }
    expect(loaded.size).toBe(4);
  }, 60000);
});
