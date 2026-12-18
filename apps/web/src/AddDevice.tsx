import { useState, type FormEvent } from "react";
import { DEVICE_NAME, type DeviceAdded } from "@outcrop/protocol";
import type { Link } from "./link.ts";

/**
 * "Add a device", shown only in this PC's own browser: asks the agent (over the encrypted local link) to create a
 * remote device, then shows its enrolment link as a QR code to scan with the phone.
 */
export function AddDevice({ link, onClose }: { link: Link; onClose: () => void }) {
  const [name, setName] = useState("phone");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [added, setAdded] = useState<DeviceAdded | null>(null);
  const [copied, setCopied] = useState(false);

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      setAdded((await link.request({ op: "devices.add", args: { name } }, 30_000)) as DeviceAdded);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!added) return;
    await navigator.clipboard.writeText(added.link);
    setCopied(true);
  }

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Add a device">
      <div className="panel">
        <h2>Add a device</h2>
        {!added ? (
          <form onSubmit={(e) => void add(e)}>
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value.trim())} autoFocus maxLength={32} />
            </label>
            {error && <p className="problem">{error}</p>}
            <div className="actions">
              <button type="button" className="secondary" onClick={onClose}>Cancel</button>
              <button type="submit" disabled={busy || !DEVICE_NAME.test(name)}>{busy ? "Adding…" : "Add"}</button>
            </div>
          </form>
        ) : (
          <>
            <p>Scan this with <b>{added.name}</b>'s camera and open the link. That device is then enrolled.</p>
            <img className="qr" alt="Enrolment QR code" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(added.qrSvg)}`} />
            {added.warning && <p className="problem">{added.warning}</p>}
            <p className="hint">
              No camera? <button type="button" className="link" onClick={() => void copy()}>{copied ? "Copied" : "Copy the link"}</button> and
              open it on that device. The code holds the device's sign-in and key, so keep it to yourself.
            </p>
            <div className="actions">
              <button type="button" onClick={onClose}>Done</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
