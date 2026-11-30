import { useEffect, useState } from "react";
import { api, type ModelOptions } from "./api.js";

export function useModelOptions(open: boolean, revision: number) {
  const [options, setOptions] = useState<ModelOptions>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setFailed(false);
    setOptions(undefined);
    void api<ModelOptions>(
      "/api/model-options",
      "GET",
      undefined,
      controller.signal,
    ).then(
      (result) => {
        if (!controller.signal.aborted) setOptions(result);
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [open, revision, attempt]);
  return { options, failed, retry: () => setAttempt((n) => n + 1) };
}
