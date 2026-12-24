import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { applyWindow, colorFrame, grayValues, jpegGrayValues, parseDicom, valueRange, type DicomFile } from '../shared/dicom.js';
import { errorText } from './api.js';
import { Alert } from './ui.js';

type Window = { center: number; width: number };
type Frame = { gray?: Float32Array; color?: ImageData; width: number; height: number; initial: Window };

async function loadFrame(file: DicomFile, index: number): Promise<Frame> {
  const image = file.image!;
  if (image.jpeg) {
    const bitmap = await createImageBitmap(new Blob([image.jpeg[index]!.slice()], { type: 'image/jpeg' }));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    const data = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const size = { width: bitmap.width, height: bitmap.height };
    if (image.samples === 3) return { ...size, color: data, initial: { center: 128, width: 256 } };
    const gray = jpegGrayValues(image, data.data);
    return { ...size, gray, initial: image.window ?? valueRange(gray) };
  }
  const size = { width: image.columns, height: image.rows };
  if (image.samples === 3) {
    const color = new ImageData(image.columns, image.rows);
    colorFrame(image, index, color.data);
    return { ...size, color, initial: { center: 128, width: 256 } };
  }
  const gray = grayValues(image, index);
  return { ...size, gray, initial: image.window ?? valueRange(gray) };
}

const initialView = { zoom: 1, x: 0, y: 0, invert: false };

export function DicomViewer({ url }: { url: string }) {
  const [file, setFile] = useState<DicomFile>();
  const [frame, setFrame] = useState<Frame>();
  const [index, setIndex] = useState(0);
  // Unset until the user adjusts it, so each frame gets its own automatic window.
  const [adjusted, setLevel] = useState<Window>();
  const [view, setView] = useState(initialView);
  const [tool, setTool] = useState<'level' | 'pan'>('level');
  const [error, setError] = useState('');
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number }>(null);
  const level = adjusted ?? frame?.initial;

  useEffect(() => {
    const controller = new AbortController();
    setFile(undefined); setFrame(undefined); setLevel(undefined); setIndex(0); setView(initialView); setError('');
    (async () => {
      const response = await fetch(url, { signal: controller.signal, credentials: 'same-origin' });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { message?: string } | null;
        throw new Error(body?.message ?? 'The image could not be loaded.');
      }
      const parsed = parseDicom(new Uint8Array(await response.arrayBuffer()));
      if (!controller.signal.aborted) setFile(parsed);
    })().catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [url]);

  useEffect(() => {
    if (!file?.image) return;
    let active = true;
    loadFrame(file, index).then(next => {
      if (active) setFrame(next);
    }).catch(() => { if (active) setError('The image data could not be decoded.'); });
    return () => { active = false; };
  }, [file, index]);

  useEffect(() => {
    const context = canvas.current?.getContext('2d');
    if (!context || !frame || !level) return;
    const output = new ImageData(frame.width, frame.height);
    const invert = view.invert !== (file?.image?.photometric === 'MONOCHROME1');
    if (frame.gray) applyWindow(frame.gray, level.center, level.width, invert, output.data);
    else {
      output.data.set(frame.color!.data);
      if (view.invert) for (let i = 0; i < output.data.length; i++) if (i % 4 !== 3) output.data[i] = 255 - output.data[i]!;
    }
    // Stretch the shorter pixel axis so anatomy keeps its physical proportions.
    const aspect = file!.image!.aspect;
    context.canvas.width = Math.round(frame.width * Math.max(1, 1 / aspect));
    context.canvas.height = Math.round(frame.height * Math.max(1, aspect));
    const source = new OffscreenCanvas(frame.width, frame.height);
    source.getContext('2d')!.putImageData(output, 0, 0);
    context.drawImage(source, 0, 0, context.canvas.width, context.canvas.height);
  }, [file, frame, level, view.invert]);

  const zoomBy = (factor: number) => setView(v => ({ ...v, zoom: Math.min(20, Math.max(0.2, v.zoom * factor)) }));

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => { event.preventDefault(); zoomBy(event.deltaY < 0 ? 1.15 : 1 / 1.15); };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [file]);

  function move(event: PointerEvent) {
    if (!drag.current) return;
    const dx = event.clientX - drag.current.x, dy = event.clientY - drag.current.y;
    drag.current = { x: event.clientX, y: event.clientY };
    if (tool === 'pan') setView(v => ({ ...v, x: v.x + dx, y: v.y + dy }));
    else if (frame?.gray) {
      const step = Math.max(1, frame.initial.width / 400);
      setLevel(current => {
        const { center, width } = current ?? frame.initial;
        return { center: center + dy * step, width: Math.max(1, width + dx * step) };
      });
    }
  }

  if (error) return <Alert error={error} />;
  if (!file) return <p role="status">Loading DICOM image…</p>;
  const image = file.image;
  const gray = !!frame?.gray;
  return <div className="dicom-viewer">
    <div className="dicom-main">
      {image ? <>
        <div className="dicom-toolbar" role="toolbar" aria-label="Image tools">
          <button type="button" className="btn compact" aria-pressed={tool === 'level'} disabled={!gray} onClick={() => setTool('level')}>Window/level</button>
          <button type="button" className="btn compact" aria-pressed={tool === 'pan'} onClick={() => setTool('pan')}>Pan</button>
          <button type="button" className="btn compact" aria-label="Zoom in" onClick={() => zoomBy(1.25)}>Zoom +</button>
          <button type="button" className="btn compact" aria-label="Zoom out" onClick={() => zoomBy(0.8)}>Zoom −</button>
          <button type="button" className="btn compact" aria-pressed={view.invert} onClick={() => setView(v => ({ ...v, invert: !v.invert }))}>Invert</button>
          <button type="button" className="btn compact" onClick={() => { setView(initialView); setLevel(undefined); }}>Reset</button>
        </div>
        <div ref={stage} className="dicom-stage" data-tool={tool}
          onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); drag.current = { x: event.clientX, y: event.clientY }; }}
          onPointerMove={move} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
          <canvas ref={canvas} role="img" aria-label="DICOM image"
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }} />
        </div>
        <p className="dicom-status" role="status">Zoom {Math.round(view.zoom * 100)}%
          {gray && level && ` · Window ${Math.round(level.width)} · Level ${Math.round(level.center)}`}</p>
        {gray && level && frame && <div className="dicom-sliders">
          <label>Window width<input type="range" min={1} max={Math.ceil(Math.max(frame.initial.width * 3, level.width))}
            value={level.width} onChange={e => setLevel({ ...level, width: Number(e.target.value) })} /></label>
          <label>Window level<input type="range" min={Math.floor(Math.min(frame.initial.center - frame.initial.width * 1.5, level.center))}
            max={Math.ceil(Math.max(frame.initial.center + frame.initial.width * 1.5, level.center))}
            value={level.center} onChange={e => setLevel({ ...level, center: Number(e.target.value) })} /></label>
        </div>}
        {image.frames > 1 && <label>Frame {index + 1} of {image.frames}<input type="range" min={0} max={image.frames - 1}
          value={index} onChange={e => setIndex(Number(e.target.value))} /></label>}
        <p className="muted">For reference viewing; not a calibrated diagnostic workstation.</p>
      </> : <Alert error={file.unsupported} />}
    </div>
    <dl className="dicom-metadata" aria-label="DICOM metadata">
      {file.metadata.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  </div>;
}
