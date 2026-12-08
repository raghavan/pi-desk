import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { connect } from "./net/connection.ts";
import { loadPrefs } from "./net/prefs.ts";
import { createStore } from "./state/store.ts";
import { initialUiState, uiReducer } from "./state/ui-reducer.ts";
import { App } from "./view/App.tsx";
import "./view/styles.css";

// Wiring: transport -> store (state) -> React (view). The view never touches
// the socket; it calls the small `Connection` interface.
const store = createStore(uiReducer, initialUiState);
const connection = connect(store);

// The view settings (sidebar width, …) come first, so the page is drawn once, the way you left it.
void loadPrefs().finally(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App store={store} connection={connection} />
    </StrictMode>,
  ),
);
