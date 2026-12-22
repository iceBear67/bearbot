import React from "react";
import ReactDOM from "react-dom/client";
import "material/styles/base";
import "./index.css";
import { App } from "./App";
import { registerServiceWorker } from "./pwa";
import { ThemeProvider } from "./theme/ThemeProvider";

registerServiceWorker();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </React.StrictMode>,
);
