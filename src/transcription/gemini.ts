import { assertPaidAudioSignal } from "./audio-preflight";
import { promises as fs } from "node:fs";
import { JOB_VERSION, type Transcript, type TranscriptSegment } from "../jobs/types";
import { extractAudioMp3, probeMedia } from "../jobs/media";
import { readSecret } from "../config/secrets";

const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
type GeminiModelLimits = {
  /** Longest audio sent in one request, in seconds. */
  duration: number;
  /** Longest audio that can still carry speaker labels, in seconds. */
  diarization: number;
  /** Largest audio file sent inline, in bytes. */
  bytes: number;
};
const DEFAULT_LIMITS: GeminiModelLimits = { duration: 1_800, diarization: 1_800, bytes: 20 * 1024 * 1024 };
const MODEL_LIMITS = new Map<string, GeminiModelLimits>([
  // The model takes 8 hours, but only 15 minutes with speakers. The 10-second margin covers an MP3
  // slightly longer than its source. Inline requests stop at 100 MB: 74 MB of audio is 98.7 MB in
  // base64, and 2h30 of the 64 kbps MP3 is 72 MB. Longer audio needs the Files API, which keeps the
  // upload for 48 hours.
  ["gemini-transcribe-1", { duration: 9_000, diarization: 890, bytes: 74_000_000 }]
]);
/** Models without an entry keep the limits of gemini-3.5-transcribe. */
const limitsFor = (model: string): GeminiModelLimits => MODEL_LIMITS.get(model) ?? DEFAULT_LIMITS;
const durationLabel = (seconds: number): string => {
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.round((seconds % 3_600) / 60);
  return hours ? `${hours}h${minutes ? String(minutes).padStart(2, "0") : ""}` : `${minutes} minutos`;
};
const REQUEST_TIMEOUT_MS = 30 * 60 * 1_000;
const REPAIRED_WORD_SECONDS = 0.2;
const MAX_REVERSED_SHARE = 0.01;

type GeminiAudioOptions = {
  model: string;
  language: string;
  duration: number;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const spokenCharacters = (text: string): string =>
  text.normalize("NFC").replace(/[^\p{L}\p{N}]/gu, "");

const wordOffset = (value: unknown): number => {
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?s$/.test(value)) {
    throw new Error("Gemini retornou um tempo de palavra inválido");
  }
  const offset = Number(value.slice(0, -1));
  if (!Number.isFinite(offset)) throw new Error("Gemini retornou um tempo de palavra inválido");
  return offset;
};

/** Gives a word whose end came before its start a short interval at the offset that fits its neighbours. */
const repairReversedWords = (words: TranscriptSegment[], duration: number): void => {
  const reversed = new Set(words.filter((word) => word.end < word.start));
  if (!reversed.size) return;
  // Isolated slips only: with more of them, the other timings cannot be trusted either.
  if (reversed.size > Math.max(1, Math.floor(words.length * MAX_REVERSED_SHARE))) {
    throw new Error("Gemini retornou palavras demais com intervalo inválido");
  }
  for (const [index, word] of words.entries()) {
    if (!reversed.has(word)) continue;
    const next = words.slice(index + 1).find((candidate) => !reversed.has(candidate));
    const neighbours = [words[index - 1]?.end, next?.start].filter((offset) => offset !== undefined);
    if (!neighbours.length) throw new Error("Gemini retornou uma palavra, falante ou intervalo inválido");
    const distance = (offset: number): number =>
      neighbours.reduce((total, neighbour) => total + Math.abs(offset - neighbour), 0);
    const start = distance(word.start) <= distance(word.end) ? word.start : word.end - REPAIRED_WORD_SECONDS;
    word.start = Math.max(0, Math.min(start, duration));
    // Subtitles need end > start, so the word never becomes a single instant.
    word.end = word.start + REPAIRED_WORD_SECONDS;
  }
};

const readableSegments = (words: TranscriptSegment[]): TranscriptSegment[] => {
  const segments: TranscriptSegment[] = [];
  for (const word of words) {
    const previous = segments[segments.length - 1];
    if (
      previous && previous.speaker === word.speaker &&
      word.start - previous.end <= 0.8 &&
      word.end - previous.start <= 5 &&
      previous.text.length + word.text.length + 1 <= 84
    ) {
      previous.text += /^[,.;:!?]/.test(word.text) ? word.text : ` ${word.text}`;
      previous.end = Math.max(previous.end, word.end);
    } else {
      segments.push({ ...word });
    }
  }
  return segments;
};

const parseGeminiResponse = (value: unknown, options: GeminiAudioOptions, diarized: boolean): Transcript => {
  if (!isObject(value) || value.status !== "completed" || !Array.isArray(value.steps)) {
    throw new Error("Gemini não concluiu a transcrição");
  }
  const words: TranscriptSegment[] = [];
  for (const step of value.steps) {
    if (!isObject(step) || step.type !== "model_output" || !Array.isArray(step.content)) continue;
    for (const content of step.content) {
      if (!isObject(content) || content.type !== "text") continue;
      if (typeof content.text !== "string" || content.text.length > 1_000_000) {
        throw new Error("Gemini retornou texto inválido");
      }
      if (!content.text.trim()) continue;
      if (!Array.isArray(content.annotations)) {
        throw new Error("Gemini retornou texto sem tempos por palavra");
      }
      const countBefore = words.length;
      for (const annotation of content.annotations) {
        if (!isObject(annotation) || annotation.type !== "word_info") continue;
        const start = wordOffset(annotation.start_offset);
        const end = wordOffset(annotation.end_offset);
        const text = annotation.text;
        if (
          typeof text !== "string" || !text.trim() || text.length > 10_000 ||
          end > options.duration + 1 || words.length >= 100_000
        ) {
          throw new Error("Gemini retornou uma palavra, falante ou intervalo inválido");
        }
        if (!diarized) {
          words.push({ start, end, text: text.trim() });
          continue;
        }
        const speaker = annotation.speaker;
        if (
          typeof speaker !== "string" || !speaker || speaker.length > 200 ||
          /[\u0000-\u001f\u007f-\u009f]/.test(speaker)
        ) {
          throw new Error("Gemini retornou uma palavra, falante ou intervalo inválido");
        }
        words.push({ start, end, text: text.trim(), speaker });
      }
      if (words.length === countBefore) throw new Error("Gemini retornou texto sem tempos por palavra");
      const annotatedText = words.slice(countBefore).map((word) => word.text).join(" ");
      if (spokenCharacters(annotatedText) !== spokenCharacters(content.text)) {
        throw new Error("Os tempos por palavra do Gemini não cobrem todo o texto");
      }
    }
  }
  if (!words.length) throw new Error("Gemini retornou uma transcrição vazia ou sem palavras alinhadas");
  repairReversedWords(words, options.duration);
  // Overlapping replies can be listed after the speaker's complete turn.
  // Preserve reading order in text; group captions only after ordering word timings.
  const text = readableSegments(words).map((segment) => segment.text).join(" ");
  words.sort((left, right) => left.start - right.start || left.end - right.end);
  const segments = readableSegments(words);
  return {
    version: JOB_VERSION,
    provider: "gemini",
    model: options.model,
    language: options.language,
    text,
    segments,
    words
  };
};

export const transcribeGeminiAudio = async (
  audio: Uint8Array,
  options: GeminiAudioOptions,
  request: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<Transcript> => {
  signal?.throwIfAborted();
  const apiKey = await readSecret("GEMINI_API_KEY");
  if (!apiKey) throw new Error("GEMINI_API_KEY não está configurada");
  const limits = limitsFor(options.model);
  if (!Number.isFinite(options.duration) || options.duration <= 0 || options.duration > limits.duration) {
    throw new Error(`Cada trecho enviado ao Gemini deve ter no máximo ${durationLabel(limits.duration)}`);
  }
  if (!audio.byteLength || audio.byteLength > limits.bytes) {
    throw new Error(`O áudio enviado ao Gemini deve ter entre 1 byte e ${Math.floor(limits.bytes / 1024 / 1024)} MiB`);
  }
  const diarized = options.duration <= limits.diarization;
  const language = options.language === "pt" ? "pt-BR" : options.language;
  // Official REST contract: ai.google.dev/gemini-api/docs/transcribe and api/interactions-api.
  // Inline audio avoids a Files API upload; store:false disables Interaction storage.
  let response: Response;
  try {
    response = await request(GEMINI_ENDPOINT, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: JSON.stringify({
        model: options.model,
        store: false,
        input: [{ type: "audio", data: Buffer.from(audio).toString("base64"), mime_type: "audio/mp3" }],
        generation_config: {
          transcription_config: {
            language_codes: language === "auto" ? [] : [language],
            mode: {
              type: "verbatim",
              ...(diarized ? { diarization_mode: "speaker" } : {}),
              timestamp_granularities: ["word"]
            }
          }
        }
      })
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error("Não foi possível conectar ao Gemini; verifique a rede ou o tempo limite");
  }
  if (!response.ok) throw new Error(`Gemini recusou a transcrição (HTTP ${response.status})`);
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error("Gemini retornou uma resposta JSON inválida");
  }
  return parseGeminiResponse(value, options, diarized);
};

export const transcribeWithGemini = async (
  sourcePath: string,
  workDir: string,
  model: string,
  language: string,
  signal?: AbortSignal
): Promise<Transcript> => {
  signal?.throwIfAborted();
  if (!(await readSecret("GEMINI_API_KEY"))) throw new Error("GEMINI_API_KEY não está configurada");
  const duration = await probeMedia(sourcePath, signal);
  const limit = limitsFor(model).duration;
  if (duration > limit) {
    throw new Error(`Com o modelo ${model}, o Gemini aceita gravações de até ${durationLabel(limit)}`);
  }
  const audioPath = await extractAudioMp3(sourcePath, workDir, signal);
  await assertPaidAudioSignal(audioPath, signal);
  return transcribeGeminiAudio(await fs.readFile(audioPath), { model, language, duration }, fetch, signal);
};
