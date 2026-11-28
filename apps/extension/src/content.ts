export {};
/**
 * EX1 isolated content-script wiring. Exposes no page-world bridge or secrets;
 * it advertises the inactive state only to the same extension. EX2 adds the
 * shared controller after storage and duplicate-writer fencing are qualified.
 */
declare const browser: {
  runtime: {
    id: string;
    onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: { id?: string },
        ) => Promise<{ stage: "EX1"; active: false }> | undefined,
      ): void;
    };
  };
};
const supportedEditorPage =
  window.top === window &&
  location.origin === "https://perchance.org" &&
  !/^\/(?:ai-agent|upload|login|signup)(?:\/|$)/.test(location.pathname);
if (supportedEditorPage) {
  browser.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== browser.runtime.id || !message ||
        typeof message !== "object" || Array.isArray(message) ||
        (message as { type?: unknown }).type !== "PERCH_EX1_STATUS_V1")
      return undefined;
    return Promise.resolve({ stage: "EX1", active: false });
  });
}
