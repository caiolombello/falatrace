import { Color, Icon, launchCommand, LaunchType, MenuBarExtra, showHUD, showToast, Toast } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import {
  APP_LABELS, callMonitorRunning, clock, errorMessage, listMeetings, openInStudio, openStudio, readCalls, readRecording,
  setAutomaticPaused, shortDate, startRecording, stopRecording
} from "./lib/falatrace";

const load = async () => {
  const [recording, calls, meetings] = await Promise.all([
    readRecording(),
    readCalls().catch(() => null),
    listMeetings(5, false).catch(() => [])
  ]);
  return { recording, calls, meetings };
};

const act = async (work: () => Promise<unknown>, done: string, revalidate: () => void) => {
  try {
    await work();
    await showHUD(done);
  } catch (error) {
    await showToast({ style: Toast.Style.Failure, title: "FalaTrace", message: errorMessage(error) });
  }
  revalidate();
};

export default function Command() {
  const { data, isLoading, error, revalidate } = usePromise(load);
  const recording = data?.recording;
  const calls = data?.calls;
  const monitor = calls && callMonitorRunning(calls);
  const elapsed = recording?.active && recording.startedAt ? clock((Date.now() - Date.parse(recording.startedAt)) / 1000) : "";
  const inCall = monitor && (calls.state === "IN_CALL" || calls.state === "ENDING") ? APP_LABELS[calls.app || ""] || "chamada" : "";

  return (
    <MenuBarExtra
      isLoading={isLoading}
      icon={recording?.active ? { source: Icon.CircleFilled, tintColor: Color.Red } : { source: "extension-icon.png" }}
      title={recording?.active ? elapsed : undefined}
      tooltip={recording?.active ? "FalaTrace: gravando" : "FalaTrace"}
    >
      {error ? <MenuBarExtra.Item title={`Erro: ${errorMessage(error)}`} /> : null}
      <MenuBarExtra.Section>
        {recording?.active ? (
          <MenuBarExtra.Item
            icon={{ source: Icon.Stop, tintColor: Color.Red }}
            title={`Parar gravação${recording.automatic ? " automática" : ""}`}
            subtitle={elapsed}
            onAction={() => act(stopRecording, "Gravação encerrada e enviada para o processamento", revalidate)}
          />
        ) : (
          <MenuBarExtra.Item icon={Icon.Microphone} title="Gravar reunião" onAction={() => act(startRecording, "● Gravando a reunião", revalidate)} />
        )}
      </MenuBarExtra.Section>
      <MenuBarExtra.Section title="Gravação automática">
        {!calls || !monitor ? (
          <MenuBarExtra.Item icon={Icon.Warning} title="Monitor de chamadas parado" />
        ) : (
          <>
            <MenuBarExtra.Item
              icon={calls.automationPaused ? Icon.Pause : Icon.Video}
              title={calls.automationPaused ? "Pausada" : inCall ? `Em chamada: ${inCall}` : calls.mode === "notify-only" ? "Só avisa nas chamadas" : "Ligada, aguardando chamada"}
            />
            <MenuBarExtra.Item
              icon={calls.automationPaused ? Icon.Play : Icon.Pause}
              title={calls.automationPaused ? "Retomar gravação automática" : "Pausar gravação automática"}
              onAction={() => act(() => setAutomaticPaused(!calls.automationPaused), calls.automationPaused ? "Gravação automática retomada" : "Gravação automática pausada", revalidate)}
            />
          </>
        )}
      </MenuBarExtra.Section>
      {data?.meetings.length ? (
        <MenuBarExtra.Section title="Reuniões recentes">
          {data.meetings.map((meeting) => (
            <MenuBarExtra.Item
              key={meeting.jobId}
              icon={Icon.Document}
              title={meeting.title.length > 48 ? `${meeting.title.slice(0, 47)}…` : meeting.title}
              subtitle={shortDate(meeting.date)}
              onAction={() => act(() => openInStudio(meeting.jobId), "Abrindo no FalaTrace Studio", revalidate)}
            />
          ))}
        </MenuBarExtra.Section>
      ) : null}
      <MenuBarExtra.Section>
        <MenuBarExtra.Item icon={Icon.MagnifyingGlass} title="Buscar reuniões…" onAction={() => launchCommand({ name: "search-meetings", type: LaunchType.UserInitiated })} />
        <MenuBarExtra.Item icon={Icon.CheckList} title="Ações das reuniões…" onAction={() => launchCommand({ name: "actions", type: LaunchType.UserInitiated })} />
        <MenuBarExtra.Item icon={Icon.AppWindow} title="Abrir FalaTrace Studio" onAction={() => act(openStudio, "Abrindo o FalaTrace Studio", revalidate)} />
      </MenuBarExtra.Section>
    </MenuBarExtra>
  );
}
