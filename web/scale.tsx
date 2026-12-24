import { useLayoutEffect, useRef, useState } from 'react';
import { parseScaleReading } from '../shared/hardware.js';
import { errorText } from './api.js';

type SerialPort = {
  readable: ReadableStream<Uint8Array> | null;
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
};
type ScaleConnection = { controller: AbortController; ready: boolean; timer?: number };

export function ScaleCapture({ locked, onWeight }: { locked: boolean; onWeight: (kg: number) => boolean }) {
  const [status, setStatus] = useState('');
  const [connected, setConnected] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const connection = useRef<ScaleConnection | null>(null);
  const latest = useRef({ locked, onWeight });

  useLayoutEffect(() => { latest.current = { locked, onWeight }; });
  useLayoutEffect(() => () => {
    const active = connection.current;
    if (!active) return;
    window.clearTimeout(active.timer);
    active.controller.abort();
    connection.current = null;
  }, []);

  function disconnect(message = 'Scale disconnected.') {
    const active = connection.current;
    if (active) {
      window.clearTimeout(active.timer);
      active.controller.abort();
      connection.current = null;
    }
    setConnected(false);
    setWaiting(false);
    setStatus(message);
  }

  function arm(active: ScaleConnection) {
    setWaiting(true);
    setStatus('Waiting for a stable weight…');
    active.timer = window.setTimeout(() => {
      active.timer = undefined;
      setWaiting(false);
      setStatus('No stable reading received. Try again or enter weight manually.');
    }, 8000);
  }

  async function capture() {
    if (locked || connection.current?.timer !== undefined) return;
    if (connection.current) {
      if (connection.current.ready) arm(connection.current);
      return;
    }
    const serial = (navigator as Navigator & { serial?: { requestPort(): Promise<SerialPort> } }).serial;
    if (!serial) { setStatus('Web Serial unavailable — enter weight manually.'); return; }
    const active: ScaleConnection = { controller: new AbortController(), ready: false };
    const { signal } = active.controller;
    connection.current = active;
    setWaiting(true);
    setStatus('Connecting to scale…');
    let port: SerialPort | undefined;
    let opened = false;
    try {
      port = await serial.requestPort();
      if (signal.aborted) return;
      await port.open({ baudRate: 9600 });
      opened = true;
      if (signal.aborted) return;
      if (!port.readable) throw new Error('The scale did not provide a readable stream.');
      const reader = port.readable.getReader();
      const cancel = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      active.ready = true;
      setConnected(true);
      arm(active);
      const decoder = new TextDecoder();
      let frame = '';
      let overflow = false;
      try {
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (signal.aborted || chunk.done) break;
          for (const character of decoder.decode(chunk.value, { stream: true })) {
            if (character === '\r' || character === '\n') {
              if (!overflow && frame && active.timer !== undefined) {
                const reading = parseScaleReading(frame);
                if (reading) {
                  window.clearTimeout(active.timer);
                  active.timer = undefined;
                  setWaiting(false);
                  setStatus(latest.current.locked ? 'Editing is paused. Capture again when editing resumes.'
                    : latest.current.onWeight(reading.weightKg) ? 'Weight captured from scale.'
                      : 'Scale weight is out of range — enter weight manually.');
                }
              }
              frame = '';
              overflow = false;
            } else if (frame.length < 128) frame += character;
            else overflow = true;
          }
        }
      } finally {
        signal.removeEventListener('abort', cancel);
        reader.releaseLock();
      }
      if (!signal.aborted) disconnect('Scale disconnected — enter weight manually.');
    } catch (e) {
      if (!signal.aborted) disconnect(errorText(e) + ' Enter weight manually.');
    } finally {
      if (opened) await port?.close().catch(() => {});
    }
  }

  return <>
    <div className="actions">
      <button type="button" className="btn compact" disabled={locked || waiting} onClick={() => void capture()}>Capture from scale</button>
      {connected && <button type="button" className="btn compact" onClick={() => disconnect()}>Disconnect scale</button>}
    </div>
    {status && <small role="status">{status}</small>}
  </>;
}
