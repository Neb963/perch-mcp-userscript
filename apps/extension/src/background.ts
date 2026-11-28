export {};
/**
 * EX1 inert Firefox event page. No screenshot, credential access, provider
 * writes or generic message handling may be added without EX4 verification.
 */
declare const browser: {
  browserAction: {
    onClicked: { addListener(listener: () => void): void };
  };
  runtime: { openOptionsPage(): Promise<void> };
};
browser.browserAction.onClicked.addListener(() => {
  void browser.runtime.openOptionsPage().catch(() => {
    // Failure is not an authorization grant or a reason to modify page state.
  });
});
