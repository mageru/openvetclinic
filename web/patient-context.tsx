import { createContext, useCallback, useContext, useRef, useState } from 'react';
import type { ReactNode } from 'react';

type OpenChart = { id: string; name: string; color: string };
const colors = ['#32688c', '#965335', '#72519a', '#42724b', '#9a396a', '#49717a'];
const windowMs = 60000;

const PatientContext = createContext({
  charts: [] as OpenChart[],
  select: (_id: string, _name: string, _openChart: boolean) => {},
  close: (_id: string) => {},
  recentlySwitched: (_id: string): boolean => false,
});

export function PatientWorkspace({ children }: { children: ReactNode }) {
  const [charts, setCharts] = useState<OpenChart[]>([]);
  const selection = useRef<{ id: string; since: number }>(undefined);
  const select = useCallback((id: string, name: string, openChart: boolean) => {
    if (selection.current?.id !== id) {
      selection.current = { id, since: selection.current ? Date.now() : -Infinity };
    }
    if (openChart) setCharts(previous => {
      const current = previous.find(chart => chart.id === id);
      if (current?.name === name) return previous;
      if (current) return previous.map(chart => chart.id === id ? { ...chart, name } : chart);
      const color = colors.find(candidate => !previous.some(chart => chart.color === candidate))
        ?? `hsl(${Math.round(previous.length * 137.5 % 360)} 48% 40%)`;
      return [...previous, { id, name, color }];
    });
  }, []);
  const close = (id: string) => setCharts(previous => previous.filter(chart => chart.id !== id));
  const recentlySwitched = (id: string) => selection.current?.id === id && Date.now() - selection.current.since < windowMs;
  return <PatientContext.Provider value={{ charts, select, close, recentlySwitched }}>{children}</PatientContext.Provider>;
}

export const usePatientWorkspace = () => useContext(PatientContext);

export function useConfirmPatient(id: string, name: string) {
  const { recentlySwitched } = usePatientWorkspace();
  return (action: string) => !recentlySwitched(id)
    || window.confirm(`You switched patients within the last 60 seconds. Confirm you want to ${action} for ${name}.`);
}

export function OpenCharts({ active }: { active?: string }) {
  const { charts, close } = usePatientWorkspace();
  if (!charts.length) return null;
  return <nav className="open-charts" aria-label="Open patient charts">
    {charts.map(chart => <div key={chart.id} className="open-chart" style={{ borderTopColor: chart.color }}>
      <a href={'#chart/' + chart.id} aria-current={active === chart.id ? 'page' : undefined}>{chart.name}</a>
      <button type="button" aria-label={'Close ' + chart.name + ' chart'} onClick={() => {
        if (active === chart.id) location.hash = 'clients';
        close(chart.id);
      }}>×</button>
    </div>)}
  </nav>;
}
