import { useEffect, useId, useState } from 'react';
import { ROLE_META } from '../shared/rbac.js';
import { ROLE_TOURS, type RoleTour, type TeamOnboarding, type TourCatalog, type TourProgress, type TourUpdate } from '../shared/onboarding.js';
import { can, errorText, onboardingApi, type AuthUser } from './api.js';
import { Alert } from './ui.js';

const statuses = { completed: 'Completed', in_progress: 'In progress', dismissed: 'Dismissed', not_started: 'Not started' };

export function Onboarding({ user, page, detailId, pageTitle, navigate }: {
  user: AuthUser; page: string; detailId?: string; pageTitle: string; navigate: (target: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<TourCatalog>();
  const [activeId, setActiveId] = useState<string>();
  const [teamOpen, setTeamOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const panelId = useId();
  const activeTour = catalog?.tours.find(tour => tour.id === activeId);
  const activeProgress = catalog?.progress.find(progress => progress.tour_id === activeId);
  const step = activeTour && activeProgress && activeTour.steps[activeProgress.current_step_index];
  const help = catalog?.contextual_help[page];

  useEffect(() => {
    if (!open) return;
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && document.getElementById(panelId)?.contains(document.activeElement)) {
        setOpen(false);
        document.getElementById(panelId + '-trigger')?.focus();
      }
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [open, panelId]);

  function toggleHelp() {
    setOpen(!open);
    if (!open && !catalog && !busy) {
      setBusy(true);
      setError('');
      void onboardingApi.tours().then(setCatalog).catch(e => setError(errorText(e))).finally(() => setBusy(false));
    }
  }

  function navigateToStep(tour: RoleTour, index: number) {
    const target = tour.steps[index];
    if (target.fallbackPage) {
      if (page === target.page && detailId) return true;
      return navigate(target.fallbackPage);
    }
    return page === target.page ? true : navigate(target.page);
  }

  async function save(tour: RoleTour, progress: TourUpdate, start = false, reset = false) {
    if (busy || (progress.status === 'in_progress' && !navigateToStep(tour, progress.current_step_index))) return;
    setBusy(true);
    setError('');
    try {
      const saved = reset ? await onboardingApi.reset(tour.id) : await onboardingApi.save(tour.id, progress);
      setCatalog(current => current && { ...current, progress: [...current.progress.filter(p => p.tour_id !== tour.id), saved] });
      if (start) {
        setActiveId(tour.id);
        setTeamOpen(false);
        setOpen(false);
      } else if (saved.status !== 'in_progress') {
        setActiveId(undefined);
        if (saved.status === 'completed') setOpen(true);
      }
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  function begin(tour: RoleTour, progress?: TourProgress) {
    void save(tour, {
      status: 'in_progress',
      current_step_index: progress?.status === 'in_progress' ? progress.current_step_index : 0,
      completed_steps: progress?.status === 'in_progress' ? progress.completed_steps : [],
    }, true, !!progress && progress.status !== 'in_progress');
  }

  function advance(tour: RoleTour, progress: TourProgress) {
    const index = progress.current_step_index;
    const last = index === tour.steps.length - 1;
    const completed = Array.from({ length: Math.max(index + 1, progress.completed_steps.length) }, (_, i) => i);
    void save(tour, { status: last ? 'completed' : 'in_progress', current_step_index: last ? index : index + 1, completed_steps: completed });
  }

  return <>
    <button type="button" className="btn compact" id={panelId + '-trigger'} aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={toggleHelp}>Help &amp; Tour</button>
    {open && <section id={panelId} className="onboarding-panel" aria-label="Help & Tour">
      <div className="onboarding-heading"><h2>{help?.title ?? pageTitle}</h2>
        <button className="btn compact" type="button" onClick={() => {
          setOpen(false);
          document.getElementById(panelId + '-trigger')?.focus();
        }}>Close</button>
      </div>
      <Alert error={error} />
      {!catalog && busy && <p role="status">Loading help and tours…</p>}
      {catalog && <>
        <p>{help?.summary ?? 'Use the workspace navigation to find tasks, or open a guided tour.'}</p>
        {help && <ul>{help.actions.map(action => <li key={action}>{action}</li>)}</ul>}
        <h3>Role tours</h3>
        {!catalog.tours.length && <p className="muted">No tours are available with your current permissions.</p>}
        <ul className="onboarding-tours">{[...catalog.tours].sort((a, b) =>
          Number(b.role === user.role) - Number(a.role === user.role)).map(tour => {
          const progress = catalog.progress.find(p => p.tour_id === tour.id);
          const action = progress?.status === 'completed' ? 'Replay tour' : progress?.status === 'in_progress' ? 'Resume tour' :
            progress?.status === 'dismissed' ? 'Restart tour' : 'Start tour';
          return <li key={tour.id}>
            <div><strong>{tour.title}</strong> <span className="muted">· {tour.minutes} min</span>
              {help?.recommendedTour === tour.id && <span className="badge">Recommended here</span>}
              {progress && <span className="badge" role={progress.status === 'completed' ? 'status' : undefined}>{statuses[progress.status]}</span>}
            </div>
            <button className="btn compact" type="button" disabled={busy} aria-label={action + ': ' + tour.title}
              onClick={() => begin(tour, progress)}>{action}</button>
          </li>;
        })}</ul>
        {can(user, 'staff.read') && <section>
          <button type="button" className="btn compact" aria-expanded={teamOpen} onClick={() => setTeamOpen(!teamOpen)}>Team Onboarding Progress</button>
          {teamOpen && <TeamProgress />}
        </section>}
      </>}
    </section>}
    {activeTour && activeProgress && step && <aside className="onboarding-card" aria-label="Active guided tour">
      <div className="onboarding-heading"><h2>{step.title}</h2>
        <button type="button" className="btn compact" disabled={busy} onClick={() =>
          void save(activeTour, { status: 'dismissed', current_step_index: activeProgress.current_step_index,
            completed_steps: activeProgress.completed_steps })}>Dismiss</button>
      </div>
      <p className="muted" aria-live="polite">{activeTour.title} · Step {activeProgress.current_step_index + 1} of {activeTour.steps.length}</p>
      <progress aria-label="Tour progress" max={activeTour.steps.length} value={activeProgress.completed_steps.length} />
      <p>{step.instruction}</p>
      <p><strong>Tip:</strong> {step.tip}</p>
      <Alert error={error} />
      <div className="onboarding-heading">
        <button type="button" className="btn compact" disabled={busy || activeProgress.current_step_index === 0} onClick={() =>
          void save(activeTour, { status: 'in_progress', current_step_index: activeProgress.current_step_index - 1,
            completed_steps: activeProgress.completed_steps })}>Previous</button>
        <button type="button" className="btn primary compact" disabled={busy} onClick={() => advance(activeTour, activeProgress)}>
          {activeProgress.current_step_index + 1 === activeTour.steps.length ? 'Finish Tour' : 'Next'}
        </button>
      </div>
    </aside>}
  </>;
}

function TeamProgress() {
  const [data, setData] = useState<TeamOnboarding>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void onboardingApi.team(controller.signal).then(setData).catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, []);
  return <>
    <Alert error={error} />
    {!error && !data && <p role="status">Loading team progress…</p>}
    {data && <>
      <p>{data.summary.completed_count} of {data.summary.staff_count} active staff completed their role tour.</p>
      {!data.staff.length ? <p>No staff to display.</p> : <ul className="onboarding-tours">{data.staff.map(member => <li key={member.id}>
        <div><strong>{member.name}</strong> · {ROLE_META[member.role].label}{!member.active && ' · Inactive'}
          {!member.progress.length ? <p className="muted">Not started</p> : <ul>{member.progress.map(progress => <li key={progress.tour_id}>
            {ROLE_TOURS.find(tour => tour.id === progress.tour_id)?.title ?? progress.tour_id} · {statuses[progress.status]}
          </li>)}</ul>}
        </div>
      </li>)}</ul>}
    </>}
  </>;
}
