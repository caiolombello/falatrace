import { showHUD, showToast, Toast } from "@raycast/api";
import { callMonitorRunning, errorMessage, readCalls, setAutomaticPaused } from "./lib/falatrace";

export default async function Command() {
  try {
    const status = await readCalls();
    if (!callMonitorRunning(status)) {
      await showToast({ style: Toast.Style.Failure, title: "Gravação automática desligada", message: "O monitor de chamadas não está rodando (falatrace calls install-service)." });
      return;
    }
    const pause = !status.automationPaused;
    await setAutomaticPaused(pause);
    await showHUD(pause ? "Gravação automática pausada" : "Gravação automática retomada");
  } catch (error) {
    await showToast({ style: Toast.Style.Failure, title: "FalaTrace", message: errorMessage(error) });
  }
}
