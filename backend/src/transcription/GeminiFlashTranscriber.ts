import { GoogleGenAI } from '@google/genai';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';

export interface ITranscriber {
  transcribe(wavAudio: Buffer, signal?: AbortSignal): Promise<string>;
}

export interface GenAiModelsClient {
  models: {
    generateContent(params: {
      model: string;
      contents: Array<{
        role: string;
        parts: Array<
          | { inlineData: { mimeType: string; data: string } }
          | { text: string }
        >;
      }>;
      config?: { abortSignal?: AbortSignal };
    }): Promise<{ text?: string | undefined }>;
  };
}

export interface GeminiFlashTranscriberOptions {
  apiKey: string;
  model: string;
  languageCode?: string;
  timeoutMs?: number;
  logger?: AppLogger;
  client?: GenAiModelsClient;
}

/**
 * Encodes 16 kHz mono 16-bit signed PCM samples into a 44-byte RIFF/WAVE Buffer.
 */
export function encodePcm16kWav(pcm16k: Int16Array, sampleRate = 16000): Buffer {
  const dataBytes = pcm16k.length * 2;
  const buffer = Buffer.allocUnsafe(44 + dataBytes);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM fmt chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(1, 22); // Mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // Byte rate
  buffer.writeUInt16LE(2, 32); // Block align
  buffer.writeUInt16LE(16, 34); // Bits per sample
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < pcm16k.length; i++) {
    buffer.writeInt16LE(pcm16k[i], 44 + i * 2);
  }
  return buffer;
}

/**
 * Batch speech-to-text transcriber backed by Gemini Flash `models.generateContent`.
 */
export class GeminiFlashTranscriber implements ITranscriber {
  private readonly log: AppLogger;
  private readonly client: GenAiModelsClient;
  private readonly model: string;
  private readonly languageCode: string;
  private readonly timeoutMs: number;

  constructor(options: GeminiFlashTranscriberOptions) {
    this.log = createComponentLogger(options.logger ?? createSilentLogger(), 'ai.gemini-live');
    this.client = options.client ?? (new GoogleGenAI({ apiKey: options.apiKey }) as unknown as GenAiModelsClient);
    this.model = options.model;
    this.languageCode = options.languageCode ?? 'en-IN';
    this.timeoutMs = options.timeoutMs ?? 15000;
  }

  async transcribe(wavAudio: Buffer, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return '';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const prompt =
        `Transcribe the spoken ${this.languageCode} audio verbatim. ` +
        'Output ONLY the transcript text, nothing else. If there is no intelligible speech, output an empty string.';

      const response = await this.client.models.generateContent({
        model: this.model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/wav',
                  data: wavAudio.toString('base64'),
                },
              },
              { text: prompt },
            ],
          },
        ],
        config: { abortSignal: controller.signal },
      });

      return (response.text ?? '').trim();
    } catch (err) {
      if (controller.signal.aborted) {
        this.log.debug({ model: this.model }, 'Transcription request aborted or timed out');
        return '';
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
