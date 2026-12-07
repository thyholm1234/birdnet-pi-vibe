// "Install app" button: Web Install API when available, beforeinstallprompt otherwise.
// Hidden when neither exists – browsers keep their own install menu.
import { toast } from "./ui.js";

const supportsWebInstall = typeof Navigator !== "undefined" && typeof Navigator.prototype.install === "function";
let deferred;
const buttons = new Set();

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferred = e;
  buttons.forEach((b) => (b.hidden = false));
});
window.addEventListener("appinstalled", () => {
  deferred = undefined;
  buttons.forEach((b) => (b.hidden = true));
});

export function installButton() {
  if (matchMedia("(display-mode: standalone)").matches) return null;
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn primary";
  b.textContent = "Installer app";
  b.hidden = !(supportsWebInstall || deferred);
  buttons.add(b);
  b.addEventListener("click", async () => {
    if (b.getAttribute("aria-disabled") === "true") return;
    b.setAttribute("aria-disabled", "true");
    try {
      if (supportsWebInstall) {
        await navigator.install();
        b.hidden = true;
      } else if (deferred) {
        const prompt = deferred;
        deferred = undefined;
        await prompt.prompt();
        const { outcome } = await prompt.userChoice;
        toast(outcome === "accepted" ? "Appen er installeret" : "Installation annulleret");
        if (!deferred) b.hidden = true;
      }
    } catch (err) {
      toast(err.name === "AbortError" ? "Installation annulleret" : "Installationen kunne ikke starte");
    } finally {
      b.removeAttribute("aria-disabled");
    }
  });
  return b;
}
