import { Action, ActionPanel, Detail, Icon, type LaunchProps, showToast, Toast } from "@raycast/api";
import { useEffect, useState } from "react";
import { ask, clock, errorMessage, openInStudio, type Answer } from "./lib/falatrace";

type State =
  | { kind: "loading"; consent: boolean }
  | { kind: "consent"; destination: string }
  | { kind: "answer"; answer: Answer }
  | { kind: "error"; message: string };

/** The answer with its [[ref]] markers turned into [n], and the cited moments listed below it. */
const answerMarkdown = (question: string, answer: Answer): string => {
  const numbers = new Map(answer.citations.map((citation) => [citation.ref, citation.n]));
  const text = answer.text.replace(/\[\[([^\]]+)\]\]/g, (_match, ref: string) => numbers.has(ref) ? `[${numbers.get(ref)}]` : "");
  const sources = answer.citations.map((citation) =>
    `${citation.n}. **${citation.title}** · ${citation.date}${citation.start !== undefined ? ` · ${clock(citation.start)}` : ""}`);
  return `## ${question}\n\n${text}\n\n${sources.length ? `---\n**Fontes**\n\n${sources.join("\n")}\n\n` : ""}_${answer.destination.label}_`;
};

export function AskView({ question: initial, jobId, meetingTitle }: { question?: string; jobId?: string; meetingTitle?: string }) {
  const [question] = useState(initial || "");
  const [state, setState] = useState<State>({ kind: "loading", consent: false });

  const run = async (consent: boolean, text: string) => {
    setState({ kind: "loading", consent });
    try {
      const result = await ask(text, consent, jobId);
      setState("needsConsent" in result ? { kind: "consent", destination: result.needsConsent } : { kind: "answer", answer: result });
    } catch (error) {
      setState({ kind: "error", message: errorMessage(error) });
    }
  };

  useEffect(() => { if (question) void run(false, question); }, [question]);

  if (!question) {
    return <Detail markdown={`Use o comando **Perguntar às Reuniões** e escreva a pergunta${meetingTitle ? ` sobre _${meetingTitle}_` : ""}.`} />;
  }
  if (state.kind === "consent") {
    return (
      <Detail
        markdown={`## ${question}\n\nEsta pergunta envia trechos das reuniões para fora deste computador.\n\n> ${state.destination}\n\nConfirme para enviar.`}
        actions={
          <ActionPanel>
            <Action title="Enviar e perguntar" icon={Icon.Upload} onAction={() => run(true, question)} />
          </ActionPanel>
        }
      />
    );
  }
  if (state.kind === "error") return <Detail markdown={`## ${question}\n\nNão foi possível responder: ${state.message}`} />;
  if (state.kind === "loading") return <Detail isLoading markdown={`## ${question}\n\n${state.consent ? "Perguntando…" : "Conferindo o destino…"}`} />;
  const { answer } = state;
  return (
    <Detail
      markdown={answerMarkdown(question, answer)}
      actions={
        <ActionPanel>
          <Action.CopyToClipboard title="Copiar resposta" content={answerMarkdown(question, answer)} />
          {answer.citations.map((citation) => (
            <Action
              key={citation.ref}
              title={`Abrir fonte ${citation.n} no Studio`}
              icon={Icon.AppWindow}
              onAction={async () => {
                try { await openInStudio(citation.jobId); } catch (error) { await showToast({ style: Toast.Style.Failure, title: "FalaTrace Studio", message: errorMessage(error) }); }
              }}
            />
          ))}
        </ActionPanel>
      }
    />
  );
}

export default function Command(props: LaunchProps<{ arguments: { question: string } }>) {
  return <AskView question={props.arguments.question.trim()} />;
}
