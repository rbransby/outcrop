import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { storedEnrolment, takeEnrolmentFromUrl } from "./device.ts";
import { LocalTransport, SupabaseTransport, type Transport } from "./transport.ts";
import "./styles.css";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;
const enrolment = takeEnrolmentFromUrl() ?? storedEnrolment();

function Message({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="message">
      <h1>{title}</h1>
      {children}
    </div>
  );
}

function root(): ReactNode {
  if (!enrolment) {
    return (
      <Message title="This device isn't enrolled">
        <p>
          On the PC, run <code>pnpm agent enrol NAME</code> (or <code>pnpm agent local</code> for this PC's own browser),
          open the page it creates in <code>data/</code>, and use its link or QR code.
        </p>
      </Message>
    );
  }
  if (enrolment.local) {
    const createTransport = (): Transport => new LocalTransport(enrolment.deviceId);
    return <App enrolment={enrolment} createTransport={createTransport} startHint="pnpm agent local" />;
  }
  if (!url || !publishableKey) {
    return (
      <Message title="Not configured">
        <p>This build has no Supabase settings. Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY and build again.</p>
      </Message>
    );
  }
  const createTransport = (): Transport => new SupabaseTransport(url, publishableKey, enrolment);
  return <App enrolment={enrolment} createTransport={createTransport} startHint="pnpm agent spike" />;
}

createRoot(document.getElementById("root")!).render(<StrictMode>{root()}</StrictMode>);
