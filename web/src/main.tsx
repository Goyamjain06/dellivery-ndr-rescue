import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { usePath } from "./lib/router";
import { ConsoleApp } from "./console/ConsoleApp";
import { CustomerChat } from "./chat/CustomerChat";

function Root() {
  const path = usePath();
  const chat = path.match(/^\/chat\/([\w-]+)/);
  if (chat) return <CustomerChat token={chat[1]!} />;
  return <ConsoleApp path={path} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
