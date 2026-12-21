import { Action, ActionPanel, Color, Icon, List, showToast, Toast } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { useState } from "react";
import { errorMessage, listActions, openInStudio, shortDate, updateAction, type MeetingAction } from "./lib/falatrace";

export default function Command() {
  const [status, setStatus] = useState<"open" | "done" | "all">("open");
  const { data, isLoading, error, revalidate } = usePromise(listActions, [status]);

  const change = async (action: MeetingAction, verb: "done" | "reopen" | "dismiss", message: string) => {
    try {
      await updateAction(action, verb);
      await showToast({ style: Toast.Style.Success, title: message });
      revalidate();
    } catch (failure) {
      await showToast({ style: Toast.Style.Failure, title: "Não foi possível alterar", message: errorMessage(failure) });
    }
  };

  const byMeeting = new Map<string, MeetingAction[]>();
  for (const action of data || []) byMeeting.set(action.jobId, [...(byMeeting.get(action.jobId) || []), action]);

  return (
    <List
      isLoading={isLoading}
      searchBarPlaceholder="Buscar ações"
      searchBarAccessory={
        <List.Dropdown tooltip="Quais ações" value={status} onChange={(value) => setStatus(value as typeof status)}>
          <List.Dropdown.Item title="Abertas" value="open" />
          <List.Dropdown.Item title="Feitas" value="done" />
          <List.Dropdown.Item title="Todas" value="all" />
        </List.Dropdown>
      }
    >
      {error ? <List.EmptyView icon={Icon.Warning} title="Não foi possível ler as ações" description={errorMessage(error)} /> : null}
      {!error && !isLoading && !data?.length ? <List.EmptyView icon={Icon.CheckCircle} title="Nenhuma ação aqui" /> : null}
      {[...byMeeting.values()].map((actions) => (
        <List.Section key={actions[0].jobId} title={actions[0].title} subtitle={shortDate(actions[0].date)}>
          {actions.map((action) => (
            <List.Item
              key={`${action.mediaSha256}:${action.actionId}`}
              icon={action.status === "done" ? { source: Icon.CheckCircle, tintColor: Color.Green } : action.status === "dismissed" ? Icon.XMarkCircle : Icon.Circle}
              title={action.text}
              keywords={[action.owner, action.title]}
              accessories={[...(action.owner ? [{ tag: action.owner }] : []), ...(action.dueDate ? [{ text: action.dueDate }] : [])]}
              actions={
                <ActionPanel>
                  {action.status === "open" ? (
                    <Action title="Marcar como feita" icon={Icon.CheckCircle} onAction={() => change(action, "done", "Ação marcada como feita")} />
                  ) : (
                    <Action title="Reabrir" icon={Icon.ArrowCounterClockwise} onAction={() => change(action, "reopen", "Ação reaberta")} />
                  )}
                  {action.status === "open" ? (
                    <Action title="Descartar" icon={Icon.XMarkCircle} style={Action.Style.Destructive} shortcut={{ modifiers: ["ctrl"], key: "x" }} onAction={() => change(action, "dismiss", "Ação descartada")} />
                  ) : null}
                  <Action
                    title="Abrir reunião no Studio"
                    icon={Icon.AppWindow}
                    shortcut={{ modifiers: ["cmd"], key: "o" }}
                    onAction={async () => {
                      try { await openInStudio(action.jobId); } catch (failure) { await showToast({ style: Toast.Style.Failure, title: "FalaTrace Studio", message: errorMessage(failure) }); }
                    }}
                  />
                  <Action.CopyToClipboard title="Copiar ação" content={action.text} />
                </ActionPanel>
              }
            />
          ))}
        </List.Section>
      ))}
    </List>
  );
}
