import { Action, ActionPanel, Clipboard, Form, Icon, List, showInFinder, showToast, Toast, useNavigation } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { useState } from "react";
import { AskView } from "./ask";
import { clock, errorMessage, listMeetings, openInStudio, readMeetingNotes, shortDate, type Meeting } from "./lib/falatrace";

const Notes = ({ meeting }: { meeting: Meeting }) => {
  const { data, isLoading, error } = usePromise(readMeetingNotes, [meeting.jobId]);
  const facts = [
    meeting.durationSeconds ? `Duração: ${clock(meeting.durationSeconds)}` : "",
    meeting.clients.length ? `Cliente: ${meeting.clients.join(", ")}` : "",
    meeting.people.length ? `Pessoas: ${meeting.people.join(", ")}` : ""
  ].filter(Boolean).join(" · ");
  const markdown = error ? `Não foi possível ler as notas: ${errorMessage(error)}`
    : data?.markdown || (isLoading ? "" : `# ${meeting.title}\n\n${meeting.overview || "Sem notas geradas para esta reunião."}`);
  return <List.Item.Detail isLoading={isLoading} markdown={facts ? `${markdown}\n\n---\n${facts}` : markdown} />;
};

const AskMeetingForm = ({ meeting }: { meeting: Meeting }) => {
  const { push } = useNavigation();
  return (
    <Form
      navigationTitle={meeting.title}
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title="Perguntar"
            icon={Icon.QuestionMark}
            onSubmit={(values: { question: string }) => { if (values.question.trim()) push(<AskView question={values.question.trim()} jobId={meeting.jobId} />); }}
          />
        </ActionPanel>
      }
    >
      <Form.TextArea id="question" title="Pergunta" placeholder={`Sobre: ${meeting.title}`} />
    </Form>
  );
};

const MeetingActions = ({ meeting }: { meeting: Meeting }) => (
  <ActionPanel>
    <Action
      title="Abrir no FalaTrace Studio"
      icon={Icon.AppWindow}
      onAction={async () => {
        try { await openInStudio(meeting.jobId); } catch (error) { await showToast({ style: Toast.Style.Failure, title: "FalaTrace Studio", message: errorMessage(error) }); }
      }}
    />
    <Action.Push title="Perguntar sobre esta reunião" icon={Icon.QuestionMark} target={<AskMeetingForm meeting={meeting} />} shortcut={{ modifiers: ["cmd"], key: "k" }} />
    <Action
      title="Copiar notas"
      icon={Icon.Clipboard}
      shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
      onAction={async () => {
        try {
          const { markdown } = await readMeetingNotes(meeting.jobId);
          await Clipboard.copy(markdown || meeting.overview);
          await showToast({ style: Toast.Style.Success, title: "Notas copiadas" });
        } catch (error) {
          await showToast({ style: Toast.Style.Failure, title: "Não foi possível copiar", message: errorMessage(error) });
        }
      }}
    />
    <Action
      title="Mostrar no Finder"
      icon={Icon.Finder}
      shortcut={{ modifiers: ["cmd", "shift"], key: "f" }}
      onAction={async () => {
        const { folder } = await readMeetingNotes(meeting.jobId).catch(() => ({ folder: undefined }));
        if (folder) await showInFinder(folder); else await showToast({ style: Toast.Style.Failure, title: "Pasta da reunião não encontrada" });
      }}
    />
    <Action.CopyToClipboard title="Copiar link do FalaTrace" content={`falatrace://recording/${meeting.jobId}`} />
  </ActionPanel>
);

export default function Command() {
  const { data, isLoading, error } = usePromise(() => listMeetings());
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <List isLoading={isLoading} isShowingDetail searchBarPlaceholder="Buscar por título, cliente, pessoa ou assunto" onSelectionChange={setSelected}>
      {error ? <List.EmptyView icon={Icon.Warning} title="Não foi possível ler as reuniões" description={errorMessage(error)} /> : null}
      {!error && !isLoading && !data?.length ? <List.EmptyView icon={Icon.Document} title="Nenhuma reunião processada ainda" /> : null}
      {data?.map((meeting) => (
        <List.Item
          key={meeting.jobId}
          id={meeting.jobId}
          icon={Icon.Document}
          title={meeting.title}
          accessories={[{ text: shortDate(meeting.date) }]}
          keywords={[...meeting.clients, ...meeting.people, ...meeting.topics]}
          detail={selected === meeting.jobId ? <Notes meeting={meeting} /> : <List.Item.Detail markdown={`# ${meeting.title}\n\n${meeting.overview}`} />}
          actions={<MeetingActions meeting={meeting} />}
        />
      ))}
    </List>
  );
}
