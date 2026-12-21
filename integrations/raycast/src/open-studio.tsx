import { closeMainWindow, showToast, Toast } from "@raycast/api";
import { errorMessage, openStudio } from "./lib/falatrace";

export default async function Command() {
  await closeMainWindow();
  try {
    await openStudio();
  } catch (error) {
    await showToast({ style: Toast.Style.Failure, title: "FalaTrace Studio", message: errorMessage(error) });
  }
}
