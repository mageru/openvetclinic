import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './ui.js';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike | undefined;
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  }
}

export function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition ?? window.webkitSpeechRecognition ?? null;
}

export function appendDictatedText(existing: string, addition: string, maxLength?: number) {
  const clean = addition.trim();
  if (!clean) return existing;
  const separator = existing && !/[\s\n]$/.test(existing) ? ' ' : '';
  const combined = existing + separator + clean;
  return maxLength ? combined.slice(0, maxLength) : combined;
}

function dictationErrorMessage(code: string) {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone access was blocked. Allow microphone permission in your browser to dictate.';
    case 'audio-capture':
      return 'No microphone was detected. Check your audio input device and try again.';
    case 'no-speech':
      return 'No speech was detected. Try speaking closer to the microphone.';
    case 'network':
      return 'Browser speech recognition service is unreachable. Type or paste text instead.';
    case 'aborted':
      return '';
    default:
      return 'Browser dictation stopped unexpectedly. You can continue typing or try again.';
  }
}

export function useDictation(onFinalTranscript: (text: string) => void, lang?: string) {
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const callbackRef = useRef(onFinalTranscript);
  callbackRef.current = onFinalTranscript;

  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState('');
  const supported = Boolean(getSpeechRecognitionCtor());

  const stop = useCallback(() => {
    const active = recognitionRef.current;
    recognitionRef.current = null;
    if (active) {
      try { active.stop(); } catch { /* ignore stop race */ }
    }
    setListening(false);
    setInterim('');
  }, []);

  const start = useCallback(() => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setError('Browser speech dictation is not supported in this browser. Type or paste text instead.');
      return;
    }
    setError('');
    setInterim('');
    try {
      const recognition = new Ctor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = lang || (typeof navigator !== 'undefined' ? navigator.language : 'en-US') || 'en-US';
      recognition.onresult = event => {
        let finalChunk = '';
        let interimChunk = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const text = result?.[0]?.transcript ?? '';
          if (!text) continue;
          if (result?.isFinal) finalChunk += (finalChunk ? ' ' : '') + text.trim();
          else interimChunk += (interimChunk ? ' ' : '') + text.trim();
        }
        setInterim(interimChunk);
        if (finalChunk) callbackRef.current(finalChunk);
      };
      recognition.onerror = event => {
        const message = dictationErrorMessage(event.error);
        if (message) setError(message);
        if (event.error !== 'no-speech') {
          recognitionRef.current = null;
          setListening(false);
          setInterim('');
        }
      };
      recognition.onend = () => {
        if (recognitionRef.current === recognition) {
          recognitionRef.current = null;
          setListening(false);
          setInterim('');
        }
      };
      recognitionRef.current = recognition;
      setListening(true);
      recognition.start();
    } catch {
      recognitionRef.current = null;
      setListening(false);
      setError('Could not start browser dictation. Check microphone permissions or type manually.');
    }
  }, [lang]);

  useEffect(() => () => {
    const active = recognitionRef.current;
    recognitionRef.current = null;
    if (active) {
      try { active.abort(); } catch { /* ignore cleanup error */ }
    }
  }, []);

  const toggle = useCallback(() => {
    if (listening) stop();
    else start();
  }, [listening, start, stop]);

  return { supported, listening, interim, error, start, stop, toggle, clearError: () => setError('') };
}

export function DictateButton({
  onTranscript,
  disabled,
  label = 'Dictate',
  ariaLabel,
  lang,
}: {
  onTranscript: (text: string) => void;
  disabled?: boolean;
  label?: string;
  ariaLabel?: string;
  lang?: string;
}) {
  const dictation = useDictation(onTranscript, lang);
  useEffect(() => {
    if (disabled && dictation.listening) dictation.stop();
  }, [disabled, dictation]);

  return <span className="dictate-inline">
    <button
      type="button"
      className={'btn compact dictate-btn' + (dictation.listening ? ' dictating' : '')}
      disabled={disabled}
      aria-pressed={dictation.listening}
      aria-label={ariaLabel ?? (dictation.listening ? `Stop ${label.toLowerCase()}` : label)}
      title={dictation.supported
        ? (dictation.listening
          ? 'Stop browser dictation'
          : 'Dictate using browser speech recognition (may transmit audio to your browser vendor)')
        : 'Browser speech dictation is unavailable in this browser'}
      onClick={dictation.toggle}
    >
      <Icon name="mic" size={14} />
      {dictation.listening ? 'Stop' : label}
    </button>
    {dictation.listening && dictation.interim && (
      <span className="dictate-interim" role="status" aria-live="polite">{dictation.interim}</span>
    )}
    {dictation.error && (
      <span className="dictate-error" role="alert">{dictation.error}</span>
    )}
  </span>;
}

type EditableTextElement = HTMLInputElement | HTMLTextAreaElement;

function isDictatableField(node: EventTarget | null): node is EditableTextElement {
  if (node instanceof HTMLTextAreaElement) return !node.readOnly && !node.disabled;
  if (node instanceof HTMLInputElement) {
    const allowed = ['text', 'search', 'email', 'url', 'tel', ''];
    return allowed.includes(node.type) && !node.readOnly && !node.disabled;
  }
  return false;
}

function isVisibleDictatableField(node: EventTarget | null): node is EditableTextElement {
  if (!isDictatableField(node)) return false;
  if (!node.isConnected) return false;
  if (node.getClientRects().length === 0) return false;
  return window.getComputedStyle(node).visibility !== 'hidden';
}

function insertIntoField(field: EditableTextElement, transcript: string) {
  const clean = transcript.trim();
  if (!clean) return;
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? field.value.length;
  const before = field.value.slice(0, start);
  const after = field.value.slice(end);
  const leadingSpace = before && !/[\s\n]$/.test(before) ? ' ' : '';
  const trailingSpace = after && !/^[\s\n]/.test(after) ? ' ' : '';
  const inserted = leadingSpace + clean + trailingSpace;
  const maxLength = field.maxLength > 0 ? field.maxLength : undefined;
  const remaining = maxLength === undefined ? undefined : Math.max(0, maxLength - before.length - after.length);
  const clipped = remaining === undefined ? inserted : inserted.slice(0, remaining);
  if (!clipped) return;
  const nextValue = before + clipped + after;
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(field, nextValue);
  else field.value = nextValue;
  const cursor = Math.min(nextValue.length, before.length + clipped.length);
  try { field.setSelectionRange(cursor, cursor); } catch { /* input type may not support selection */ }
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

export function GlobalDictationControl({ lang }: { lang?: string }) {
  const targetRef = useRef<EditableTextElement | null>(null);
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (isDictatableField(event.target)) {
        targetRef.current = event.target;
        setStatusMessage('');
      }
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);

  const handleFinal = useCallback((text: string) => {
    const active = isVisibleDictatableField(document.activeElement)
      ? document.activeElement
      : (isVisibleDictatableField(targetRef.current) ? targetRef.current : null);
    if (!active) {
      setStatusMessage('Focus a visible editable text field to dictate into it.');
      return;
    }
    insertIntoField(active, text);
  }, []);

  const dictation = useDictation(handleFinal, lang);

  function toggleGlobal() {
    setStatusMessage('');
    if (dictation.listening) {
      dictation.stop();
      return;
    }
    const active = isVisibleDictatableField(document.activeElement)
      ? document.activeElement
      : (isVisibleDictatableField(targetRef.current) ? targetRef.current : null);
    if (!active) {
      setStatusMessage('Click a visible text field first, then press Dictate.');
      return;
    }
    dictation.start();
  }

  return <span className="dictate-inline">
    <button
      type="button"
      className={'btn compact dictate-btn' + (dictation.listening ? ' dictating' : '')}
      aria-pressed={dictation.listening}
      title={dictation.supported
        ? 'Dictate into the active text field (uses browser speech recognition, which may process audio remotely)'
        : 'Browser speech dictation is unavailable in this browser'}
      onMouseDown={e => e.preventDefault()}
      onClick={toggleGlobal}
    >
      <Icon name="mic" size={14} />
      {dictation.listening ? 'Listening…' : 'Dictate'}
    </button>
    {(statusMessage || dictation.error) && (
      <span className="dictate-error" role="status">{statusMessage || dictation.error}</span>
    )}
  </span>;
}
