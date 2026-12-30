import type pino from "pino";

import { assertSherpaModelFileExists, joinSherpaModelPath } from "../worker-paths.js";
import { engineFiles, type SttEngine } from "./model-catalog.js";
import { loadSherpaOnnxNode } from "./sherpa-onnx-node-loader.js";

export type OnlineSttEngine = Extract<SttEngine, { family: "online_transducer" }>;

export interface SherpaOnlineRecognizerConfig {
  modelDir: string;
  engine: OnlineSttEngine;
  numThreads?: number;
  provider?: "cpu";
  debug?: 0 | 1;
  sampleRate?: number;
  decodingMethod?: "greedy_search";
  maxActivePaths?: number;
  loadNative?: () => Pick<ReturnType<typeof loadSherpaOnnxNode>, "OnlineRecognizer">;
  fileExists?: (filePath: string) => boolean;
}

interface SherpaOnlineRecognizerNative {
  config?: { featConfig?: { sampleRate?: number } };
  createStream: () => unknown;
  isReady: (stream: unknown) => boolean;
  decode: (stream: unknown) => void;
  getResult: (stream: unknown) => { text?: string } | string | undefined;
  free?: () => void;
}

interface SherpaOnlineStreamNative {
  acceptWaveform: ((arg: { samples: Float32Array; sampleRate: number }) => void) &
    ((sampleRate: number, samples: Float32Array) => void);
  setOption?: (key: string, value: string) => void;
  inputFinished?: () => void;
  free?: () => void;
}

const TAIL_PADDING_SECONDS = 0.4;

export class SherpaOnlineRecognizerEngine {
  public readonly recognizer: SherpaOnlineRecognizerNative;
  public readonly sampleRate: number;
  public readonly isOnline = true;
  private readonly logger: pino.Logger;

  constructor(config: SherpaOnlineRecognizerConfig, logger: pino.Logger) {
    this.logger = logger.child({
      module: "speech",
      provider: "local",
      component: "online-recognizer",
    });

    for (const name of engineFiles(config.engine)) {
      assertSherpaModelFileExists(
        joinSherpaModelPath(config.modelDir, name),
        `${config.engine.family} model file`,
        config.fileExists,
      );
    }

    const sherpa = (config.loadNative ?? loadSherpaOnnxNode)();
    if (!sherpa.OnlineRecognizer) {
      throw new Error("sherpa-onnx native module does not export OnlineRecognizer");
    }

    const file = (name: string) => joinSherpaModelPath(config.modelDir, name);
    const recognizerConfig = {
      featConfig: {
        sampleRate: config.sampleRate ?? 16000,
        featureDim: config.engine.featureDim ?? 128,
      },
      modelConfig: {
        transducer: {
          encoder: file(config.engine.encoder),
          decoder: file(config.engine.decoder),
          joiner: file(config.engine.joiner),
        },
        tokens: file(config.engine.tokens),
        numThreads: config.numThreads ?? 2,
        provider: config.provider ?? "cpu",
        debug: config.debug ?? 0,
      },
      decodingMethod: config.decodingMethod ?? "greedy_search",
      maxActivePaths: config.maxActivePaths ?? 4,
    };

    this.recognizer = new (sherpa.OnlineRecognizer as new (
      config: unknown,
    ) => SherpaOnlineRecognizerNative)(recognizerConfig);
    const sr = this.recognizer?.config?.featConfig?.sampleRate;
    this.sampleRate =
      typeof sr === "number" && Number.isFinite(sr) && sr > 0
        ? sr
        : recognizerConfig.featConfig.sampleRate;

    this.logger.info(
      { sampleRate: this.sampleRate, numThreads: recognizerConfig.modelConfig.numThreads },
      "Sherpa online recognizer initialized",
    );
  }

  createStream(): SherpaOnlineStreamNative {
    return this.recognizer.createStream() as SherpaOnlineStreamNative;
  }

  acceptWaveform(
    stream: SherpaOnlineStreamNative,
    sampleRate: number,
    samples: Float32Array,
  ): void {
    if (!stream || typeof stream.acceptWaveform !== "function") {
      throw new Error("Unexpected sherpa online stream: missing acceptWaveform()");
    }
    if (stream.acceptWaveform.length <= 1) {
      stream.acceptWaveform({ samples, sampleRate });
    } else {
      stream.acceptWaveform(sampleRate, samples);
    }
  }

  decodeFull(
    stream: SherpaOnlineStreamNative,
    sampleRate: number,
  ): { text?: string } | string | undefined {
    const tail = new Float32Array(Math.round(sampleRate * TAIL_PADDING_SECONDS));
    this.acceptWaveform(stream, sampleRate, tail);
    stream.inputFinished?.();
    while (this.recognizer.isReady(stream)) {
      this.recognizer.decode(stream);
    }
    return this.recognizer.getResult(stream);
  }

  free(): void {
    try {
      this.recognizer?.free?.();
    } catch (err) {
      this.logger.warn({ err }, "Failed to free sherpa online recognizer");
    }
  }
}
