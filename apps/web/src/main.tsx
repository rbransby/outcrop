import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { fetchLocalEnrolment, onThisPc, storedEnrolment, takeEnrolmentFromUrl } from "./device.ts";
import { LocalTransport, SupabaseTransport, type Transport } from "./transport.ts";
import "./styles.css";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;
// On this PC, an unenrolled browser enrols itself from `pnpm agent local`; elsewhere it needs a link.
const enrolment = takeEnrolmentFromUrl() ?? storedEnrolment() ?? (await fetchLocalEnrolment());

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
    if (onThisPc()) {
      return (
        <Message title="Start the agent">
          <p>
            This browser enrols itself once the agent is running. Run <code>pnpm agent start</code> on this PC, then
            reload this page.
          </p>
        </Message>
      );
    }
    return (
      <Message title="Enrol this device">
        <ol>
          <li>On your PC, open outcrop at <code>http://127.0.0.1:8787</code> (with <code>pnpm agent start</code> running).</li>
          <li>Choose <b>Add a device</b> at the bottom of the page.</li>
          <li>Scan the code it shows with this device's camera, or open its link here.</li>
        </ol>
      </Message>
    );
  }
  if (enrolment.local) {
    const createTransport = (): Transport => new LocalTransport(enrolment.deviceId);
    return <App enrolment={enrolment} createTransport={createTransport} startHint="pnpm agent start" />;
  }
  if (!url || !publishableKey) {
    return (
      <Message title="Not configured">
        <p>This build has no Supabase settings. Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY and build again.</p>
      </Message>
    );
  }
  const createTransport = (): Transport => new SupabaseTransport(url, publishableKey, enrolment);
  return <App enrolment={enrolment} createTransport={createTransport} startHint="pnpm agent start" />;
}

createRoot(document.getElementById("root")!).render(<StrictMode>{root()}</StrictMode>);
