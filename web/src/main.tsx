import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { publicRelay, relay, token } from "./bridge.ts";
import { SignIn } from "./SignIn.tsx";
import "@fontsource-variable/jetbrains-mono";
import "./style.css";

createRoot(document.getElementById("root")!).render(relay && !publicRelay && !token ? <SignIn /> : <App />);
