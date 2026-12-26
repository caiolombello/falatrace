import { afterEach, expect, test } from "bun:test";
import { transcribeGeminiAudio } from "../gemini";

const originalKey = process.env.GEMINI_API_KEY;
afterEach(() => {
  if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalKey;
});

test("does not expose request credentials when the network client throws", async () => {
  process.env.GEMINI_API_KEY = "test-only-secret";
  const request = (async () => {
    throw new Error("connection failed with test-only-secret");
  }) as unknown as typeof fetch;
  await expect(transcribeGeminiAudio(Buffer.from("audio"), {
    model: "gemini-3.5-transcribe", language: "auto", duration: 2
  }, request)).rejects.toThrow("Não foi possível conectar ao Gemini");
});

test("rejects a partial response instead of publishing an incomplete transcript", async () => {
  process.env.GEMINI_API_KEY = "test-only-key";
  const request = (async () => Response.json({ ...completedResponse(), status: "in_progress" })) as unknown as typeof fetch;
  await expect(transcribeGeminiAudio(Buffer.from("audio"), {
    model: "gemini-3.5-transcribe", language: "auto", duration: 2
  }, request)).rejects.toThrow("não concluiu");
});

test("rejects text whose word timings are missing or cover only part of it", async () => {
  process.env.GEMINI_API_KEY = "test-only-key";
  for (const annotations of [[], [{ type: "word_info", text: "Oi", speaker: "spk:0", start_offset: "1.5s", end_offset: "0.5s" }]]) {
    const response = completedResponse();
    response.steps[0].content[0].annotations = annotations;
    const request = (async () => Response.json(response)) as unknown as typeof fetch;
    await expect(transcribeGeminiAudio(Buffer.from("audio"), {
      model: "gemini-3.5-transcribe", language: "auto", duration: 2
    }, request)).rejects.toThrow();
  }
});

const word = (text: string, start: number, end: number, speaker = "spk:3") =>
  ({ type: "word_info", text, start_offset: `${start.toFixed(3)}s`, end_offset: `${end.toFixed(3)}s`, speaker });

const transcribeWords = async (annotations: Array<ReturnType<typeof word>>, model = "gemini-3.5-transcribe") => {
  process.env.GEMINI_API_KEY = "test-only-key";
  const text = annotations.map((annotation) => annotation.text).join(" ");
  const request = (async () => Response.json({
    status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text, annotations }] }]
  })) as unknown as typeof fetch;
  return transcribeGeminiAudio(Buffer.from("audio"), { model, language: "pt", duration: 885 }, request);
};

test("keeps the transcript when one word ends before it starts, and times that word from its neighbours", async () => {
  // The interval gemini-3.5-transcribe returned for one word in 2,067: only the end was wrong.
  for (const model of ["gemini-3.5-transcribe", "gemini-transcribe-1"]) {
    const wrongEnd = await transcribeWords([word("custo", 809.5, 809.9), word("de", 809.9, 800.1), word("máquina", 810.1, 810.6)], model);
    expect(wrongEnd.text).toBe("custo de máquina");
    expect(wrongEnd.words?.map((item) => item.text)).toEqual(["custo", "de", "máquina"]);
    expect(wrongEnd.words?.[1].start).toBeCloseTo(809.9);
    expect(wrongEnd.words?.[1].end).toBeCloseTo(810.1);
    expect(wrongEnd.segments).toEqual([{ start: 809.5, end: 810.6, text: "custo de máquina", speaker: "spk:3" }]);
  }
  const wrongStart = await transcribeWords([word("custo", 809.5, 809.9), word("de", 819.9, 810.1), word("máquina", 810.1, 810.6)]);
  expect(wrongStart.words?.map((item) => item.text)).toEqual(["custo", "de", "máquina"]);
  expect(wrongStart.words?.[1].start).toBeCloseTo(809.9);
  expect(wrongStart.words?.[1].end).toBeCloseTo(810.1);
});

test("a repaired word keeps a usable interval at the edges and between speakers", async () => {
  const first = await transcribeWords([word("Oi", 9, 0.1), word("gente", 0.3, 0.6)]);
  const last = await transcribeWords([word("até", 884.5, 885), word("logo", 885, 800)]);
  const alone = await transcribeWords([word("custo", 1, 1.5, "spk:1"), word("de", 1.6, 0.9, "spk:2"), word("máquina", 1.8, 2, "spk:1")]);
  expect(alone.segments).toHaveLength(3);
  for (const transcript of [first, last, alone]) {
    for (const item of [...transcript.segments, ...transcript.words!]) {
      expect(item.start).toBeGreaterThanOrEqual(0);
      expect(item.end).toBeGreaterThan(item.start);
      expect(item.end).toBeLessThanOrEqual(886);
    }
  }
});

test("rejects a transcript when reversed intervals are not isolated", async () => {
  const words = (reversed: number) => Array.from({ length: 300 }, (_, index) =>
    index % 50 === 1 && index < reversed * 50 ? word("fala", index + 0.5, index) : word("fala", index, index + 0.5));
  expect((await transcribeWords(words(3))).words).toHaveLength(300);
  await expect(transcribeWords(words(4))).rejects.toThrow("intervalo inválido");
  await expect(transcribeWords([word("fala", 2, 1)])).rejects.toThrow("intervalo inválido");
});

test("keeps HTTP errors free of provider response bodies and never retries billable requests", async () => {
  process.env.GEMINI_API_KEY = "test-only-key";
  let requests = 0;
  const request = (async () => {
    requests += 1;
    return Response.json({ error: { message: "test-only-key sensitive detail" } }, { status: 429 });
  }) as unknown as typeof fetch;
  await expect(transcribeGeminiAudio(Buffer.from("audio"), {
    model: "gemini-3.5-transcribe", language: "auto", duration: 2
  }, request)).rejects.toThrow("Gemini recusou a transcrição (HTTP 429)");
  expect(requests).toBe(1);
});

test("blocks missing credentials and oversized duration before sending audio", async () => {
  let requests = 0;
  const request = (async () => { requests += 1; return Response.json(completedResponse()); }) as unknown as typeof fetch;
  delete process.env.GEMINI_API_KEY;
  await expect(transcribeGeminiAudio(Buffer.from("audio"), {
    model: "gemini-3.5-transcribe", language: "auto", duration: 2
  }, request)).rejects.toThrow("GEMINI_API_KEY");
  process.env.GEMINI_API_KEY = "test-only-key";
  await expect(transcribeGeminiAudio(Buffer.from("audio"), {
    model: "gemini-3.5-transcribe", language: "auto", duration: 1_801
  }, request)).rejects.toThrow("30 minutos");
  expect(requests).toBe(0);
});

test("separates words across speaker turns even when the provider text joins them", async () => {
  process.env.GEMINI_API_KEY = "test-only-key";
  const response = completedResponse();
  response.steps[0].content[0].text = "Bom dia.Olá!";
  const request = (async () => Response.json(response)) as unknown as typeof fetch;
  const transcript = await transcribeGeminiAudio(Buffer.from("audio"), {
    model: "gemini-3.5-transcribe", language: "pt-BR", duration: 2
  }, request);
  expect(transcript.text).toBe("Bom dia. Olá!");
});

test("rejects missing annotated words instead of silently dropping spoken text", async () => {
  process.env.GEMINI_API_KEY = "test-only-key";
  const response = completedResponse();
  response.steps[0].content[0].annotations.pop();
  const request = (async () => Response.json(response)) as unknown as typeof fetch;
  await expect(transcribeGeminiAudio(Buffer.from("audio"), {
    model: "gemini-3.5-transcribe", language: "pt-BR", duration: 2
  }, request)).rejects.toThrow("não cobrem todo o texto");
});

test("preserves an overlapping speaker reply returned after the preceding turn", async () => {
  process.env.GEMINI_API_KEY = "test-only-key";
  const response = completedResponse();
  response.steps[0].content[0].annotations[1].start_offset = "1.100s";
  response.steps[0].content[0].annotations[1].end_offset = "1.400s";
  const request = (async () => Response.json(response)) as unknown as typeof fetch;
  const transcript = await transcribeGeminiAudio(Buffer.from("audio"), {
    model: "gemini-3.5-transcribe", language: "pt-BR", duration: 2
  }, request);
  expect(transcript.text).toBe("Bom dia. Olá!");
  expect(transcript.words?.map((word) => word.start)).toEqual([0.1, 1, 1.1]);
  expect(transcript.words?.map((word) => word.speaker)).toEqual(["spk_1", "spk_2", "spk_1"]);
  expect(transcript.segments.map((segment) => segment.text)).toEqual(["Bom", "Olá!", "dia."]);
  expect(transcript.segments.map((segment) => segment.start)).toEqual([0.1, 1, 1.1]);
});

const completedResponse = () => ({
  status: "completed",
  steps: [{
    type: "model_output",
    content: [{
      type: "text",
      text: "Bom dia. Olá!",
      annotations: [
        { type: "word_info", text: "Bom", start_offset: "0.100s", end_offset: "0.300s", speaker: "spk_1" },
        { type: "word_info", text: "dia.", start_offset: "0.350s", end_offset: "0.700s", speaker: "spk_1" },
        { type: "word_info", text: "Olá!", start_offset: "1.000s", end_offset: "1.500s", speaker: "spk_2" }
      ]
    }]
  }]
});

test("transcribes audio with speaker labels and readable captions while retaining word timings", async () => {
  process.env.GEMINI_API_KEY = "test-only-key";
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init: init! });
    return Response.json(completedResponse());
  }) as typeof fetch;

  const result = await transcribeGeminiAudio(Buffer.from("test audio"), {
    model: "gemini-3.5-transcribe", language: "pt", duration: 2
  }, request);

  expect(result.provider).toBe("gemini");
  expect(result.text).toBe("Bom dia. Olá!");
  expect(result.segments).toEqual([
    { start: 0.1, end: 0.7, text: "Bom dia.", speaker: "spk_1" },
    { start: 1, end: 1.5, text: "Olá!", speaker: "spk_2" }
  ]);
  expect(result.words).toHaveLength(3);
  expect(result.words?.[1]).toEqual({ start: 0.35, end: 0.7, text: "dia.", speaker: "spk_1" });
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
  const body = JSON.parse(String(requests[0].init.body));
  expect(body.store).toBe(false);
  expect(body.input).toEqual([{ type: "audio", data: Buffer.from("test audio").toString("base64"), mime_type: "audio/mp3" }]);
  expect(body.generation_config.transcription_config).toEqual({
    language_codes: ["pt-BR"],
    mode: { type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"] }
  });
  expect(body).not.toHaveProperty("prompt");
  expect(body.generation_config.transcription_config).not.toHaveProperty("custom_vocabulary");
});

const modeSentFor = async (model: string, duration: number, response: unknown = completedResponse()) => {
  process.env.GEMINI_API_KEY = "test-only-key";
  let mode: unknown;
  const request = (async (_input: unknown, init?: RequestInit) => {
    mode = JSON.parse(String(init?.body)).generation_config.transcription_config.mode;
    return Response.json(response);
  }) as unknown as typeof fetch;
  const transcript = await transcribeGeminiAudio(Buffer.from("audio"), { model, language: "pt", duration }, request);
  return { mode, transcript };
};

const withoutSpeakers = () => {
  const response = completedResponse();
  for (const annotation of response.steps[0].content[0].annotations) delete (annotation as { speaker?: string }).speaker;
  return response;
};

test("asks gemini-transcribe-1 for speakers only while the audio is short enough for them", async () => {
  const short = await modeSentFor("gemini-transcribe-1", 890);
  expect(short.mode).toEqual({ type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"] });
  expect(short.transcript.words?.map((word) => word.speaker)).toEqual(["spk_1", "spk_1", "spk_2"]);

  const long = await modeSentFor("gemini-transcribe-1", 891, withoutSpeakers());
  expect(long.mode).toEqual({ type: "verbatim", timestamp_granularities: ["word"] });
  expect(long.transcript.text).toBe("Bom dia. Olá!");
  expect(long.transcript.words).toHaveLength(3);
  for (const item of [...long.transcript.segments, ...long.transcript.words!]) expect(item).not.toHaveProperty("speaker");
});

test("ignores speaker labels that were not requested", async () => {
  const { transcript } = await modeSentFor("gemini-transcribe-1", 3_600);
  for (const item of [...transcript.segments, ...transcript.words!]) expect(item).not.toHaveProperty("speaker");
});

test("rejects words without a speaker when speakers were requested", async () => {
  await expect(modeSentFor("gemini-transcribe-1", 60, withoutSpeakers())).rejects.toThrow("falante");
  await expect(modeSentFor("gemini-3.5-transcribe", 1_800, withoutSpeakers())).rejects.toThrow("falante");
});

test("keeps the gemini-3.5-transcribe request and limit for it and for unknown models", async () => {
  for (const model of ["gemini-3.5-transcribe", "gemini-transcribe-unknown"]) {
    const { mode } = await modeSentFor(model, 1_800);
    expect(mode).toEqual({ type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"] });
    await expect(modeSentFor(model, 1_801)).rejects.toThrow("30 minutos");
  }
});

test("keeps the longest gemini-transcribe-1 request under the 100 MB inline limit", async () => {
  process.env.GEMINI_API_KEY = "test-only-key";
  let bodyBytes = 0;
  const request = (async (_input: unknown, init?: RequestInit) => {
    bodyBytes = Buffer.byteLength(String(init?.body));
    return Response.json(withoutSpeakers());
  }) as unknown as typeof fetch;
  const options = { model: "gemini-transcribe-1", language: "pt", duration: 9_000 };
  await transcribeGeminiAudio(new Uint8Array(74_000_000), options, request);
  expect(bodyBytes).toBeGreaterThan(98_000_000);
  expect(bodyBytes).toBeLessThan(100_000_000);
  bodyBytes = 0;
  await expect(transcribeGeminiAudio(new Uint8Array(74_000_001), options, request)).rejects.toThrow("MiB");
  await expect(transcribeGeminiAudio(new Uint8Array(1), { ...options, duration: 9_001 }, request)).rejects.toThrow("2h30");
  expect(bodyBytes).toBe(0);
});
