import { expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../../config/defaults";
import { mergeConfig } from "../../config/load";
import { transcribeWithGemini } from "../../transcription/gemini";
import { JOB_VERSION, type JobManifest } from "../types";
import { hashFile } from "../store";
import { processJob } from "../pipeline";
import { fakeSummaryAnswer } from "../../summary/__tests__/v2-reply";

const originalPath = process.env.PATH;
const originalGeminiKey = process.env.GEMINI_API_KEY;

const writeExecutable = async (path: string, content: string): Promise<void> => {
  await fs.writeFile(path, content, { mode: 0o700 });
};

const geminiResponse = (label: string, speaker?: string, end = 0.8) => ({
  status: "completed",
  steps: [{
    type: "model_output",
    content: [{
      type: "text",
      text: label,
      annotations: [
        { type: "word_info", text: label, start_offset: "0s", end_offset: `${end}s`, speaker }
      ]
    }]
  }]
});

const manifest = (model = "gemini-3.5-transcribe"): JobManifest => ({
  version: JOB_VERSION,
  id: "123e4567-e89b-42d3-a456-426614174000",
  createdAt: "2026-09-08T12:00:00.000Z",
  source: {
    originalName: "meeting.mkv",
    mediaFile: "source.mkv",
    size: 12,
    sha256: "a".repeat(64)
  },
  transcription: { provider: "gemini", model, language: "pt" },
  summary: { provider: "ollama", model: "fake-summary" }
});

for (const [model, seconds, speaker] of [
  ["gemini-3.5-transcribe", 2.5, "spk_1"],
  ["gemini-transcribe-1", 2.5, "spk_1"],
  ["gemini-transcribe-1", 900, undefined]
] as const) test(`processes a ${seconds} s ${model} job ${speaker ? "with" : "without"} speakers, with Ollama summary, and removes temporary MP3`, async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "recording-gemini-pipeline-"));
  const binDir = join(root, "bin");
  const outputDir = join(root, "artifacts");
  const sourcePath = join(root, "meeting.mkv");
  const originalFetch = globalThis.fetch;
  await fs.mkdir(binDir);
  await fs.writeFile(sourcePath, "fake media");
  await writeExecutable(join(binDir, "ffprobe"), `#!/usr/bin/env bash\nprintf '${seconds}\\n'\n`);
  await writeExecutable(
    join(binDir, "ffmpeg"),
    `#!/usr/bin/python3
import re,sys
from pathlib import Path
args=sys.argv[1:]
output=args[-1]
if output == '-':
    # Emulate the observed native astats format for this fixture's full
    # length, 16 kHz decoded mono stream; never return container metadata.
    filter_arg=args[args.index('-af')+1]
    match=re.fullmatch(r'astats@(falatrace_paid_[a-f0-9]{24})=metadata=0:reset=0',filter_arg)
    if not match: sys.exit('unexpected synthetic measurement filter')
    prefix='[astats@'+match.group(1)+' @ 0x123] '
    for metric in ['Overall','Peak level dB: -6.0','Number of samples: ${seconds * 16_000}']:
        print(prefix+metric,file=sys.stderr)
else:
    Path(output).write_text('fake mp3')
`
  );

  let geminiRequests = 0;
  let summaryRequests = 0;
  process.env.PATH = `${binDir}:${originalPath}`;
  process.env.GEMINI_API_KEY = "test-only-key";
  globalThis.fetch = (async (input: RequestInfo, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("generativelanguage.googleapis.com")) {
      geminiRequests += 1;
      const body = JSON.parse(String(init?.body));
      expect(body.store).toBe(false);
      expect(body.input[0].mime_type).toBe("audio/mp3");
      expect(body.generation_config.transcription_config.mode.diarization_mode).toBe(speaker ? "speaker" : undefined);
      return Response.json(geminiResponse("Olá", speaker));
    }
    expect(url).toContain("/api/chat");
    summaryRequests += 1;
    return Response.json({
      message: {
        content: JSON.stringify(fakeSummaryAnswer(JSON.parse(String(init?.body)), {
          title: "Reunião Gemini",
          overview: "Resumo gerado localmente.",
          topics: ["Transcrição"],
          decisions: [],
          actionItems: []
        }))
      }
    });
  }) as unknown as typeof fetch;

  try {
    const config = mergeConfig(DEFAULT_CONFIG, {
      transcription: { provider: "gemini", geminiModel: model },
      summary: { provider: "ollama", ollamaUrl: "http://127.0.0.1:11434" }
    });
    const selected=manifest(model); selected.source.sha256=await hashFile(sourcePath);
    await processJob(config, selected, sourcePath, outputDir);

    const transcript = JSON.parse(await fs.readFile(join(outputDir, "transcript.json"), "utf-8"));
    const summary = JSON.parse(await fs.readFile(join(outputDir, "summary.json"), "utf-8"));
    expect(geminiRequests).toBe(1);
    expect(summaryRequests).toBe(1);
    expect(transcript.text).toBe("Olá");
    expect(transcript.segments).toEqual([{ start: 0, end: 0.8, text: "Olá", ...(speaker ? { speaker } : {}) }]);
    expect(transcript.words).toEqual([{ start: 0, end: 0.8, text: "Olá", ...(speaker ? { speaker } : {}) }]);
    expect(summary.title).toBe("Reunião Gemini");
    expect(summary.overview).toBe("Resumo gerado localmente.");
    expect(await fs.stat(join(outputDir, "transcript.md"))).toBeTruthy();
    expect(await fs.stat(join(outputDir, "summary.md"))).toBeTruthy();
    expect(await fs.stat(join(outputDir, "audio.mp3")).catch(() => null)).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalGeminiKey;
    await fs.rm(root, { recursive: true, force: true });
  }
});

for (const [model, seconds, limit] of [
  ["gemini-3.5-transcribe", 1_801, "30 minutos"],
  ["gemini-transcribe-1", 9_001, "2h30"]
] as const) test(`${model} rejects a recording longer than ${limit} before extracting or sending audio`, async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "recording-gemini-chunks-"));
  const binDir = join(root, "bin");
  const workDir = join(root, "work");
  const sourcePath = join(root, "meeting.mkv");
  const ffmpegLog = join(root, "ffmpeg.log");
  const originalFetch = globalThis.fetch;
  await fs.mkdir(binDir);
  await fs.mkdir(workDir);
  await fs.writeFile(sourcePath, "fake media");
  await writeExecutable(join(binDir, "ffprobe"), `#!/usr/bin/env bash\nprintf '${seconds}\\n'\n`);
  await writeExecutable(
    join(binDir, "ffmpeg"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${ffmpegLog}'
output="${"${!#}"}"
printf 'fake mp3' > "$output"
`
  );

  const requests: Array<{ duration: number; body: Record<string, unknown> }> = [];
  process.env.PATH = `${binDir}:${originalPath}`;
  process.env.GEMINI_API_KEY = "test-only-key";
  globalThis.fetch = (async () => {
    requests.push({ duration: seconds, body: {} });
    return Response.json(geminiResponse("não deve ser enviado", "spk_1"));
  }) as unknown as typeof fetch;

  try {
    await expect(
      transcribeWithGemini(sourcePath, workDir, model, "pt")
    ).rejects.toThrow(limit);
    expect(requests).toHaveLength(0);
    expect(await fs.stat(ffmpegLog).catch(() => null)).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalGeminiKey;
    await fs.rm(root, { recursive: true, force: true });
  }
});
