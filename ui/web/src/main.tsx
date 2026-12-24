import React from "react";
import ReactDOM from "react-dom/client";
import "material/styles/base";
import "./index.css";
import { App } from "./App";
import { I18nProvider } from "./i18n";
import { registerServiceWorker } from "./pwa";
import { ThemeProvider } from "./theme/ThemeProvider";

registerServiceWorker();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <I18nProvider>
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </I18nProvider>
  </React.StrictMode>,
);
