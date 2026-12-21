import { closeMainWindow, showHUD, showToast, Toast } from "@raycast/api";
import { errorMessage, readRecording, startRecording, stopRecording } from "./lib/falatrace";

export default async function Command() {
  await closeMainWindow();
  try {
    const recording = await readRecording();
    if (recording.active) {
      await showHUD("Encerrando a gravação…");
      await stopRecording();
      await showHUD("Gravação encerrada e enviada para o processamento");
    } else {
      await startRecording();
      await showHUD("● Gravando a reunião");
    }
  } catch (error) {
    await showToast({ style: Toast.Style.Failure, title: "FalaTrace", message: errorMessage(error) });
  }
}
