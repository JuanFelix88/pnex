import type { AppConfig } from "./main";
import accessMarkup from "../web.html?raw";
import "./web.css";

import { accessPath } from "./web-transport";
export { WebTransport } from "./web-transport";
export { setupMobileKeys } from "./mobile-keys";
const themeKey = "pnex-web-theme";

export function saveTheme(name: string): void {
  try {
    localStorage.setItem(themeKey, name);
  } catch {
    // Keep the in-memory choice when browser storage is disabled.
  }
}

export function watchTheme(change: (name: string | null) => void): void {
  window.addEventListener("storage", (event) => {
    if (event.key === themeKey || event.key === null) change(event.newValue);
  });
}

export async function authenticate(): Promise<AppConfig> {
  document.body.insertAdjacentHTML("beforeend", accessMarkup);
  const access = document.querySelector<HTMLElement>("#web-access")!;
  const form = document.querySelector<HTMLFormElement>("#web-login")!;
  const field = document.querySelector<HTMLInputElement>("#web-token")!;
  const status = document.querySelector<HTMLElement>("#web-status")!;
  let response = await fetch(accessPath);
  if (response.status === 401) {
    form.hidden = false;
    status.textContent = "Use the token shown where PNEX is running.";
    response = await new Promise<Response>((resolve) => {
      form.onsubmit = async (event) => {
        event.preventDefault();
        const token = field.value.trim();
        if (!token || form.inert) return;
        field.value = "";
        form.inert = true;
        try {
          const login = await fetch(accessPath, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token }),
          });
          if (login.ok) {
            form.hidden = true;
            resolve(login);
            return;
          }
          status.textContent = login.status === 401 ? "Invalid access token." : "Could not verify access.";
        } catch {
          status.textContent = "Could not reach PNEX.";
        }
        form.inert = false;
        field.focus();
      };
      field.focus();
    });
  }
  if (!response.ok) throw new Error("Could not check access. Reload this tab to try again.");
  status.textContent = "Opening terminal…";
  const config: AppConfig = await response.json();
  try {
    const name = localStorage.getItem(themeKey);
    if (name) config.theme = { name };
  } catch {
    // Use the server's theme.
  }
  // xterm caches its cell metrics at open, so wait for the bundled WOFF2.
  const font = `${config.fontSize}px ${config.fontFamily}`;
  await Promise.all([
    document.fonts.load(`${config.fontWeight} ${font}`),
    document.fonts.load(`${config.fontWeightBold} ${font}`),
  ]);
  access.remove();
  return config;
}

