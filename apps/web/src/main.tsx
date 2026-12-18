import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { storedEnrolment, takeEnrolmentFromUrl } from "./device.ts";
import "./styles.css";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;
const enrolment = takeEnrolmentFromUrl() ?? storedEnrolment();

function Message({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="message">
      <h1>{title}</h1>
      {children}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {!url || !publishableKey ? (
      <Message title="Not configured">
        <p>This build has no Supabase settings. Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY and build again.</p>
      </Message>
    ) : !enrolment ? (
      <Message title="This device isn't enrolled">
        <p>
          On the PC, run <code>pnpm agent enrol NAME</code>, open the page it creates, and scan its QR code with this device
          (or open its link in this browser).
        </p>
      </Message>
    ) : (
      <App url={url} publishableKey={publishableKey} enrolment={enrolment} />
    )}
  </StrictMode>,
);
