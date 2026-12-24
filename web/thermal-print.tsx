import { useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function ThermalPrint({ kind, label, children }: { kind: 'receipt' | 'rx-label'; label: string; children: ReactNode }) {
  const id = useId();

  function print() {
    const sheet = document.getElementById(id);
    if (!sheet) return;
    const cleanup = () => {
      delete sheet.dataset.printActive;
      document.body.classList.remove('printing-thermal');
    };
    sheet.dataset.printActive = 'true';
    document.body.classList.add('printing-thermal');
    try {
      window.print();
    } finally {
      cleanup();
    }
  }

  return <>
    <button className="btn compact" type="button" onClick={print}>{label}</button>
    {createPortal(<article id={id} className={'thermal-print-sheet thermal-' + kind}>{children}</article>, document.body)}
  </>;
}
