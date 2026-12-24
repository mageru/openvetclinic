import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ROLE_META } from '../shared/rbac.js';
import { canViewReport, reportKinds } from '../shared/reporting.js';
import { ApiError, ApiNetworkError, api, applyBranding, can, clinicSettingsApi, errorText, formatDay, setStaffLocale } from './api.js';
import type { Appointment, AuthUser, Clinic, ClinicBranding, ClinicSettingsResponse, Patient, Permission, ThemePreference } from './api.js';
import { BrandingScreen, PasswordDialog, SessionsDialog, TeamScreen } from './admin.js';
import { MfaDialog, MfaSettings } from './mfa.js';
import { AuditScreen } from './audit.js';
import { BackupsScreen } from './backups.js';
import { ComplianceScreen } from './compliance.js';
import { BoardingScreen } from './boarding.js';
import { CatalogScreen, EstimateScreen, ReconciliationScreen } from './billing.js';
import { ChartScreen } from './chart.js';
import { ClinicImportScreen } from './clinic-import.js';
import { ClinicSettingsScreen } from './clinic-settings.js';
import { GroomingScreen } from './grooming.js';
import { DocumentTemplatesScreen, TaskWorkspace } from './clinical-tools.js';
import { CommandPalette, type PaletteCommand } from './command-palette.js';
import { ScanLookup } from './scanner.js';
import { ControlledDrugsScreen } from './controlled-drugs.js';
import { canParkTask, clearUserDrafts, confirmNavigation, confirmSignOut, parkedTasksKey, readParkedTasks, saveParkedTasks, type ParkedTask } from './drafts.js';
import { InpatientScreen } from './inpatient.js';
import { LabQueueScreen } from './labs.js';
import { LoginScreen, TokenScreen } from './login.js';
import { Marketing } from './marketing.js';
import { canResumeOffline, clearOfflineReads, completePendingStaffLogout, displayedAppointment, hasQueuedCheckIns, markPendingStaffLogout, offlineAccountKey, offlineLogoutKey,
  offlineSession, OfflineWorkspace, pendingStaffLogout, pendingStaffLogoutKey, readOfflineSnapshot,
  registerServiceWorker, rememberStaffSession, resumeStaffSession, saveOfflineSnapshot, signedOutLocally, signOutOffline,
  staffScope, useOfflineWorkspace, type StaffSession } from './offline.js';
import { OpenCharts, PatientWorkspace } from './patient-context.js';
import { Registry } from './registry.js';
import { ReminderSettings } from './reminders.js';
import { DashboardMetrics, ReportsScreen } from './reports.js';
import { ReceivablesScreen } from './ar.js';
import { InventoryScreen, StockReportScreen } from './inventory.js';
import { RosterScreen } from './roster.js';
import { AppointmentTable, Board, Booking, Schedule } from './schedule.js';
import { appointmentQuery, type ScheduleView } from './schedule-calendar.js';
import { SmsInbox } from './sms-inbox.js';
import { isTypingTarget, matchesLetter, navigationShortcut, navigationShortcuts, workflowShortcuts } from './shortcuts.js';
import { Surveys } from './surveys.js';
import { ParkTaskDialog, ParkedTasksTray } from './task-tray.js';
import { Alert, Dialog, Icon, LoadingSkeleton, RoleBadge, SkipLink, initials } from './ui.js';
import { UndoWorkspace } from './undo.js';
import { VisitScreen } from './visit.js';
import { WallBoard } from './wall-board.js';
import { WellnessPlansScreen } from './wellness.js';
import { PortalScreen } from './portal.js';
import { TextToPayScreen } from './text-to-pay.js';
import { OnlineBooking } from './online-booking.js';
import { Onboarding } from './onboarding.js';
import { RefillQueueScreen } from './refills.js';
import { IntegrationsScreen } from './integrations.js';
import { GlobalDictationControl } from './dictation.js';
import './style.css';

function notifyStaffAccount(user: AuthUser) {
  try { localStorage.setItem(offlineAccountKey, staffScope(user)); } catch { /* Storage is optional. */ }
}

const nav: readonly [string, string, 'home' | 'calendar' | 'board' | 'clock' | 'kennel' | 'users' | 'shield' | 'palette' | 'receipt', Permission?][] = [
  ['overview', 'Overview', 'home'],
  ['schedule', 'Schedule', 'calendar', 'appointments.read'],
  ['board', 'Status board', 'board', 'appointments.read'],
  ['tasks', 'Staff tasks', 'clock', 'clinical.tasks'],
  ['labs', 'Lab results', 'board', 'clinical.read'],
  ['refills', 'Refill queue', 'receipt', 'clinical.read'],
  ['roster', 'Staff roster', 'clock'],
  ['boarding', 'Boarding', 'kennel', 'boarding.read'],
  ['grooming', 'Grooming', 'kennel', 'boarding.read'],
  ['inpatient', 'Inpatient', 'kennel', 'clinical.read'],
  ['clients', 'Clients & pets', 'users', 'clients.read'],
  ['sms-inbox', 'SMS Inbox', 'users', 'clients.write'],
  ['surveys', 'Surveys', 'board', 'appointments.book'],
  ['marketing', 'Marketing', 'users', 'reminders.manage'],
  ['catalog', 'Price catalog', 'receipt', 'catalog.read'],
  ['wellness-plans', 'Wellness plans', 'receipt'],
  ['inventory', 'Inventory', 'board', 'catalog.manage'],
  ['controlled-drugs', 'Controlled drug log', 'shield', 'controlled.read'],
  ['reports', 'Reports', 'receipt'],
  ['team', 'Team & roles', 'shield', 'staff.read'],
  ['clinic-import', 'CSV clinic import', 'users', 'staff.manage'],
  ['audit', 'Audit log', 'shield', 'audit.read'],
  ['compliance', 'Compliance & Privacy', 'shield', 'compliance.read'],
  ['backups', 'Backups & Recovery', 'shield', 'compliance.read'],
  ['branding', 'Branding', 'palette', 'branding.manage'],
  ['clinic-settings', 'Clinic settings', 'calendar'],
  ['clinical-templates', 'Clinical templates', 'receipt', 'clinical.templates.manage'],
  ['reminders', 'Reminders & Recalls', 'clock', 'reminders.manage'],
  ['integrations', 'Integrations', 'shield', 'integrations.manage'],
];
const route = () => (location.hash.slice(1) || 'overview').split('/', 3);

function App() {
  const [[page, id, detail], setRoute] = useState(route);
  const isPortal = page === 'portal';
  const publicPage = isPortal || page === 'book' || page === 'pay';
  const [branding, setBranding] = useState<ClinicBranding>();
  const [user, setUser] = useState<AuthUser | null>();
  const [clinic, updateClinic] = useState<Clinic>();
  const setClinic = (next?: Clinic) => { setStaffLocale(next); updateClinic(next); };
  const [day, setDay] = useState('');
  const [scheduleView, setScheduleView] = useState<ScheduleView>('list');
  const [clinicSettings, setClinicSettings] = useState<ClinicSettingsResponse>();
  const [settingsError, setSettingsError] = useState('');
  const [appointments, setAppointments] = useState<{ path: string; rows: Appointment[] }>();
  const [booking, setBooking] = useState<{ patient?: Patient }>();
  const [passwordModal, setPasswordModal] = useState(false);
  const [sessionsModal, setSessionsModal] = useState(false);
  const [mfaModal, setMfaModal] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [palettePatients, setPalettePatients] = useState(false);
  const [paletteInitialQuery, setPaletteInitialQuery] = useState('');
  const [workspaceDialog, setWorkspaceDialog] = useState<'park' | 'tray' | 'shortcuts'>();
  const [trayError, setTrayError] = useState('');
  const [parked, setParked] = useState<{ userId: string; tasks: ParkedTask[] }>();
  const workflowKey = useRef<(event: KeyboardEvent) => void>(() => {});
  const sequenceEnd = useRef(0);
  const [themeOverride, setThemeOverride] = useState<{ staffId: string; value: ThemePreference; saving: boolean }>();
  const [themeError, setThemeError] = useState('');
  const [signInMessage, setSignInMessage] = useState('');
  const [logoutPending, setLogoutPending] = useState(pendingStaffLogout);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [clinicError, setClinicError] = useState('');
  const [connection, setConnection] = useState<'connecting' | 'live' | 'degraded' | 'reconnecting'>('connecting');
  const [offline, setOffline] = useState(() => !navigator.onLine);
  const needsMfa = !!user?.mfa_required && !user.mfa_enabled;
  const refresh = () => setRevision(v => v + 1);
  const sync = useOfflineWorkspace(needsMfa ? null : user, offline || publicPage || page === 'token', refresh);
  const scope = user && staffScope(user);
  const localSignOut = useRef(signedOutLocally());
  const ssoMfa = useRef(new URLSearchParams(location.search).get('sso_mfa') === '1');
  const staffId = user?.id;
  const appointmentDetail = ['visit', 'checkout', 'estimate'].includes(page);
  const activePage = appointmentDetail ? 'board' : page === 'reconciliation' ? 'catalog' : page === 'chart' ? 'clients' : page;
  const scheduleDay = day || clinic?.today;
  const visibleDay = page === 'schedule' ? scheduleDay : clinic?.today;
  const appointmentPath = user && !needsMfa && can(user, 'appointments.read')
    ? (page === 'board' ? 'board' : visibleDay && ['overview', 'schedule'].includes(page)
      ? appointmentQuery(visibleDay, page === 'schedule' ? scheduleView : 'list') : undefined)
    : undefined;
  const needsClinicSettings = !!user && !needsMfa && (can(user, 'appointments.read') || can(user, 'schedules.read') || can(user, 'branding.manage')) &&
    (['schedule', 'overview'].includes(page) || Boolean(booking));
  const canReadBoard = user && can(user, 'appointments.read');
  const workspaceReady = !!user && !needsMfa && page !== 'token' && !publicPage;
  const ownTheme = user && themeOverride?.staffId === user.id ? themeOverride : undefined;
  const theme = workspaceReady ? ownTheme?.value ?? user?.themePreference ?? 'light' : 'light';

  useEffect(() => {
    setWorkspaceDialog(undefined);
    setTrayError('');
    if (!staffId) { setParked(undefined); return; }
    const reload = () => setParked({ userId: staffId, tasks: readParkedTasks(staffId) });
    const onStorage = (event: StorageEvent) => { if (event.key === parkedTasksKey(staffId) || event.key === null) reload(); };
    reload();
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [staffId, workspaceReady]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!workspaceReady || offline) {
      setPaletteOpen(false);
      setPaletteInitialQuery('');
      setThemeOverride(undefined);
      setThemeError('');
      return;
    }
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
      if (document.querySelector('dialog[open]:not(.command-palette)')) return;
      event.preventDefault();
      if (!event.repeat) { setPaletteInitialQuery(''); setPalettePatients(false); setPaletteOpen(open => !open); }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [workspaceReady, offline]);

  useEffect(() => {
    if (!workspaceReady) return;
    const shortcut = (event: KeyboardEvent) => workflowKey.current(event);
    window.addEventListener('keydown', shortcut);
    return () => { sequenceEnd.current = 0; window.removeEventListener('keydown', shortcut); };
  }, [workspaceReady, staffId, page]);

  async function toggleTheme() {
    if (!user || offline || ownTheme?.saving) return;
    const staffId = user.id;
    const value = theme === 'dark' ? 'light' : 'dark';
    const pending = { staffId, value, saving: true } as const;
    setThemeError('');
    setThemeOverride(pending);
    try {
      await api('auth/preferences', 'PATCH', { themePreference: value });
      setThemeOverride(current => current === pending ? { ...pending, saving: false } : current);
    } catch (e) {
      setThemeOverride(current => current === pending ? ownTheme : current);
      setThemeError('Could not save theme: ' + errorText(e));
    }
  }

  useEffect(() => {
    const expire = (event: Event) => {
      clearOfflineReads();
      setSignInMessage((event as CustomEvent<string>).detail || 'Your session ended. Sign in again.');
      setUser(null);
      setBooking(undefined);
      setPasswordModal(false);
      setSessionsModal(false);
      setMfaModal(false);
      setClinic(undefined);
      setAppointments(undefined);
    };
    window.addEventListener('ovc:session-expired', expire);
    return () => window.removeEventListener('ovc:session-expired', expire);
  }, []);

  useEffect(() => {
    const unavailable = () => setOffline(true);
    window.addEventListener('offline', unavailable);
    window.addEventListener('ovc:network-unavailable', unavailable);
    return () => {
      window.removeEventListener('offline', unavailable);
      window.removeEventListener('ovc:network-unavailable', unavailable);
    };
  }, []);

  useEffect(() => {
    const reconcile = () => {
      const pending = pendingStaffLogout();
      setLogoutPending(pending);
      if (!pending) return;
      localSignOut.current = true;
      signOutOffline();
      window.dispatchEvent(new Event('ovc:session-expired'));
      if (navigator.onLine) void completePendingStaffLogout().then(() => {
        setLogoutPending(pendingStaffLogout());
        setSignInMessage('');
      }).catch(() => {});
    };
    const changed = (event: StorageEvent) => { if (event.key === pendingStaffLogoutKey) reconcile(); };
    reconcile();
    window.addEventListener('storage', changed);
    window.addEventListener('online', reconcile);
    return () => {
      window.removeEventListener('storage', changed);
      window.removeEventListener('online', reconcile);
    };
  }, []);

  useEffect(() => {
    if (!scope) return;
    const signedOut = (event: StorageEvent) => {
      if (event.key === offlineLogoutKey(scope)) {
        localSignOut.current = true;
        signOutOffline();
        window.dispatchEvent(new Event('ovc:session-expired'));
      } else if (event.key === offlineAccountKey && event.newValue !== scope) {
        window.dispatchEvent(new Event('ovc:session-expired'));
      }
    };
    window.addEventListener('storage', signedOut);
    return () => window.removeEventListener('storage', signedOut);
  }, [scope]);

  useEffect(() => {
    if (!offline || !workspaceReady) return;
    const expire = () => window.dispatchEvent(new CustomEvent('ovc:session-expired', {
      detail: 'Offline access expired. Reconnect and sign in to continue.',
    }));
    const expires = offlineSession()?.validUntil;
    const timer = window.setTimeout(expire, Math.max(0, (expires ?? 0) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [offline, scope, workspaceReady]);

  useEffect(() => {
    const hashChange = (event: HashChangeEvent) => {
      if (!confirmNavigation()) { history.replaceState(history.state, '', event.oldURL); return; }
      setRoute(route()); window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', hashChange);
    return () => { window.removeEventListener('hashchange', hashChange); };
  }, []);

  useEffect(() => {
    let current = true;
    api<ClinicBranding>('branding').then(info => {
      if (current) { setBranding(info); applyBranding(info); }
    }).catch(() => {});
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if (publicPage) return;
    if (page === 'token') { clearOfflineReads(); setUser(null); return; }
    const url = new URL(location.href);
    const ssoLogin = url.searchParams.get('sso_login') === '1';
    if (ssoMfa.current || (localSignOut.current && !ssoLogin) || pendingStaffLogout()) { setUser(null); return; }
    let current = true;
    const restore = () => {
      const cached = offlineSession();
      if (!current || localSignOut.current || pendingStaffLogout()) return;
      setOffline(true);
      setUser(cached?.user ?? null);
      if (!cached) setSignInMessage('Reconnect to sign in. Offline reading needs an active staff session on this tab.');
    };
    const authenticate = () => {
      if (!navigator.onLine) { restore(); return; }
      api<StaffSession>('auth/me').then(session => {
        if (!current || (localSignOut.current && !ssoLogin) || pendingStaffLogout()) return;
        if (ssoLogin) {
          localSignOut.current = false;
          resumeStaffSession();
          notifyStaffAccount(session.user);
          const currentUrl = new URL(location.href);
          currentUrl.searchParams.delete('sso_login');
          history.replaceState(history.state, '', currentUrl);
        }
        rememberStaffSession(session); setUser(session.user); setOffline(false);
      }).catch(e => {
        if (!current) return;
        if (e instanceof ApiNetworkError) restore();
        else { clearOfflineReads(); setUser(null); }
      });
    };
    authenticate();
    return () => { current = false; };
  }, [publicPage, page === 'token']);

  useEffect(() => {
    if ((!workspaceReady && !needsMfa) || !user || publicPage || page === 'token') return;
    let current = true;
    const refreshAuth = (passive: boolean) => api<StaffSession>('auth/me', 'GET', undefined, { passive })
      .then(session => {
        if (!current || localSignOut.current || pendingStaffLogout()) return;
        const { user: me } = session;
        rememberStaffSession(session, passive);
        if (staffScope(me) !== scope) {
          setClinic(undefined); setAppointments(undefined); setClinicSettings(undefined);
          setBooking(undefined); setPasswordModal(false); setSessionsModal(false); setMfaModal(false);
        }
        setUser(previous => previous && JSON.stringify(previous) !== JSON.stringify(me) ? me : previous);
        if (offline) { setOffline(false); refresh(); }
      }).catch(e => {
        if (current && e instanceof ApiError && e.status === 401) {
          window.dispatchEvent(new CustomEvent('ovc:session-expired', { detail: e.message }));
        }
      });
    const reconnect = () => { void refreshAuth(false); };
    const interval = window.setInterval(() => { if (navigator.onLine && !needsMfa) void refreshAuth(!offline); }, 15000);
    let lastActivity = 0;
    const recordActivity = (event: Event) => {
      if (needsMfa || offline || !event.isTrusted || Date.now() - lastActivity < 1000) return;
      lastActivity = Date.now();
      void refreshAuth(false);
    };
    window.addEventListener('pointerdown', recordActivity);
    window.addEventListener('keydown', recordActivity);
    window.addEventListener('online', reconnect);
    return () => {
      current = false;
      window.clearInterval(interval);
      window.removeEventListener('pointerdown', recordActivity);
      window.removeEventListener('keydown', recordActivity);
      window.removeEventListener('online', reconnect);
    };
  }, [scope, workspaceReady, needsMfa, page, offline]);

  useEffect(() => {
    if (!canReadBoard || !workspaceReady || offline) return;
    let active = true;
    let checkingAuth = false;
    const events = new EventSource('/api/v1/board/events');
    events.addEventListener('board', event => {
      setConnection(event.data === 'degraded' ? 'degraded' : 'live');
      refresh();
    });
    events.onerror = () => {
      setConnection('reconnecting');
      if (checkingAuth) return;
      checkingAuth = true;
      api<StaffSession>('auth/me', 'GET', undefined, { passive: true }).catch(e => {
        if (active && e instanceof ApiError && e.status === 401) {
          events.close();
          window.dispatchEvent(new CustomEvent('ovc:session-expired', { detail: e.message }));
        }
      }).finally(() => { checkingAuth = false; });
    };
    return () => { active = false; events.close(); };
  }, [scope, canReadBoard, workspaceReady, offline]);

  useEffect(() => {
    if (page !== 'inpatient' || !user) return;
    const timer = window.setInterval(refresh, 30000);
    return () => window.clearInterval(timer);
  }, [page, user?.id]);

  useEffect(() => {
    if (!scope || publicPage || needsMfa) { setClinic(undefined); setAppointments(undefined); return; }
    if (offline) {
      const cached = readOfflineSnapshot<Clinic>(scope, 'clinic');
      setClinic(cached);
      setClinicError(cached ? '' : 'This workspace has no offline copy. Reconnect to load it.');
      return;
    }
    let current = true;
    api<Clinic>('clinic', 'GET', undefined, { passive: true, expectedStaff: staffId }).then(info => {
      if (current) { saveOfflineSnapshot(scope, 'clinic', info); setClinic(info); setClinicError(''); }
    }).catch(e => {
      if (!current) return;
      if (e instanceof ApiError && e.status === 401) {
        window.dispatchEvent(new CustomEvent('ovc:session-expired', { detail: e.message })); return;
      }
      setClinicError(errorText(e));
    });
    return () => { current = false; };
  }, [scope, staffId, publicPage, needsMfa, revision, offline]);

  useEffect(() => {
    if (!user) { setClinicSettings(undefined); setSettingsError(''); return; }
    if (!needsClinicSettings || publicPage || offline) return;
    let current = true;
    clinicSettingsApi.get(true).then(data => {
      if (current) { setClinicSettings(data); setSettingsError(''); }
    }).catch(e => { if (current) setSettingsError(errorText(e)); });
    return () => { current = false; };
  }, [scope, needsClinicSettings, page, publicPage, revision, offline]);

  useEffect(() => {
    if (!scope || !appointmentPath) { setError(''); return; }
    if (offline) {
      const rows = readOfflineSnapshot<Appointment[]>(scope, appointmentPath);
      setAppointments(rows && { path: appointmentPath, rows });
      setError(rows ? '' : 'No offline copy for this schedule or board view. Open a previously loaded date or view.');
      return;
    }
    let current = true;
    setError('');
    api<Appointment[]>(appointmentPath, 'GET', undefined, { passive: true, expectedStaff: staffId }).then(rows => {
      if (current) { saveOfflineSnapshot(scope, appointmentPath, rows); setAppointments({ path: appointmentPath, rows }); setError(''); }
    }).catch(e => {
      if (!current) return;
      if (e instanceof ApiError && e.status === 401) {
        window.dispatchEvent(new CustomEvent('ovc:session-expired', { detail: e.message })); return;
      }
      setError(errorText(e));
    });
    return () => { current = false; };
  }, [scope, staffId, appointmentPath, revision, offline]);

  async function signOut() {
    if (user && !confirmSignOut(user.id, hasQueuedCheckIns(scope || undefined))) return;
    setError('');
    localSignOut.current = true;
    markPendingStaffLogout();
    setLogoutPending(true);
    if (user) clearUserDrafts(user.id);
    signOutOffline(scope || undefined);
    setUser(null);
    setBooking(undefined);
    setPasswordModal(false);
    setSessionsModal(false);
    setMfaModal(false);
    setClinic(undefined);
    setAppointments(undefined);
    try {
      await completePendingStaffLogout();
      setLogoutPending(pendingStaffLogout());
    } catch { /* Retried when the browser reconnects. */ }
  }

  if (isPortal) return <PortalScreen key={id ? id + '/' + (detail ?? '') : 'portal'}
    token={id === 'verify' ? detail : undefined} branding={branding}
    checkoutState={id} mockId={id === 'mock' ? detail : undefined} />;
  if (page === 'pay') return <TextToPayScreen key={(id ?? '') + '/' + (detail ?? '')} token={id ?? ''} state={detail} />;
  if (page === 'book') return <OnlineBooking />;

  if (page === 'token') return <TokenScreen key={id} token={id ?? ''} branding={branding}
    onCompleted={() => { setUser(null); setSignInMessage('Password saved. Sign in with your new password.'); location.hash = 'overview'; }} />;

  if (user === undefined) {
    return <><SkipLink /><main id="main-content" tabIndex={-1} className="login-shell"><p role="status" className="muted">Loading workspace…</p></main></>;
  }

  if (user === null) {
    if (logoutPending) return <><SkipLink /><main id="main-content" tabIndex={-1} className="login-shell">
      <p role="status">Signed out on this device. Reconnect to finish signing out of the clinic server.</p>
      <button className="btn" type="button" onClick={() => {
        void completePendingStaffLogout().then(() => setLogoutPending(pendingStaffLogout())).catch(() => {});
      }}>Retry server sign-out</button>
    </main></>;
    return <LoginScreen branding={branding} notice={signInMessage} ssoMfa={ssoMfa.current} ssoError={new URLSearchParams(location.search).get('sso_error')}
      onLogin={session => {
        ssoMfa.current = false;
        localSignOut.current = false;
        resumeStaffSession();
        rememberStaffSession(session);
        notifyStaffAccount(session.user);
        setUser(session.user); setOffline(false); setSignInMessage(''); refresh();
      }} />;
  }

  const refreshSecurity = () => {
    setMfaModal(false);
    api<StaffSession>('auth/me').then(session => {
      if (!localSignOut.current) { rememberStaffSession(session); setUser(session.user); refresh(); }
    }).catch(e => setError(errorText(e)));
  };

  if (needsMfa) return <><SkipLink /><main id="main-content" tabIndex={-1} className="login-shell">
    <section className="panel login-card">
      <div className="eyebrow">ACCOUNT SECURITY</div>
      <h1>Two-factor authentication required</h1>
      <p role="status">Your clinic requires an authenticator. Set it up before entering the workspace.</p>
      <Alert error={error} />
      {offline ? <p>Reconnect to finish setting up two-factor authentication.</p> : <MfaSettings onChanged={refreshSecurity} />}
      <button type="button" className="btn" onClick={() => void signOut()}>Sign out</button>
    </section>
  </main></>;

  const allowedReports = reportKinds.filter(kind => canViewReport(user.permissions, kind));
  const reportKind = id === undefined ? allowedReports[0] : allowedReports.find(kind => kind === id);
  const canViewReceivables = can(user, 'billing.read') || can(user, 'reports.financial');
  const canManageClinic = can(user, 'branding.manage') || can(user, 'schedules.manage');
  const canImportClinic = can(user, 'staff.manage');
  const canViewWellness = can(user, 'billing.read') || can(user, 'billing.write') || can(user, 'catalog.manage');
  const visibleNav = nav.filter(([key, , , perm]) => key === 'reports' ? allowedReports.length > 0 || canViewReceivables
    : key === 'clinic-settings' ? canManageClinic : key === 'clinic-import' ? canImportClinic
      : key === 'refills' ? can(user, 'clinical.read') || can(user, 'appointments.read')
      : key === 'wellness-plans' ? canViewWellness : !perm || can(user, perm));
  const rows = appointments?.path === appointmentPath
    ? (appointments?.rows ?? []).map(row => displayedAppointment(row, sync.state(row))) : [];
  const clinicDisplayName = branding?.clinic_name ?? clinic?.name ?? 'OpenVetClinic';
  const clinicLocation = branding?.location_name ?? clinic?.location ?? 'Practice workspace';
  const closePalette = () => { setPaletteOpen(false); setPaletteInitialQuery(''); };
  const navigateWorkspace = (target: string) => {
    if (location.hash !== '#' + target) {
      if (!confirmNavigation()) return false;
      history.pushState(history.state, '', '#' + target);
      setRoute(route());
      window.scrollTo(0, 0);
    }
    return true;
  };
  const navigateFromPalette = (target: string) => {
    if (navigateWorkspace(target)) closePalette();
  };
  const pageTitle = ({ chart: 'Patient chart', visit: 'Visit notes', checkout: 'Checkout', estimate: 'Treatment estimate', reconciliation: 'Reconciliation' } as Record<string, string>)[page]
    ?? nav.find(([key]) => key === page)?.[1] ?? 'Page not found';
  const tasks = parked?.userId === user.id ? parked.tasks : [];
  const appointment = rows.find(row => row.id === id);
  const getTaskLabel = () => {
    const taskName = id && (['chart', 'visit', 'checkout', 'estimate'].includes(page)
    ? document.querySelector('.workspace main .identity[aria-label="Patient identity and safety"] .patient-identity-details > strong')?.textContent
      ?? appointment?.patient
    : page === 'clients' ? document.querySelector('.workspace main .client-card h2')?.textContent : undefined);
    return taskName ? pageTitle + ' · ' + taskName : pageTitle;
  };
  function updateParked(next: ParkedTask[]) {
    if (!saveParkedTasks(user!.id, next)) return false;
    setParked({ userId: user!.id, tasks: next });
    return true;
  }
  function parkTask(note: string) {
    if (!canParkTask()) return 'This task has unsaved changes that could not be kept. Save them before parking.';
    const section = document.querySelector<HTMLElement>('.workspace .chart-sections [aria-current="page"]')?.dataset.parkSection;
    const target = id && section ? [page, id, section].join('/') : location.hash.slice(1) || 'overview';
    const task: ParkedTask = {
      id: crypto.randomUUID(), route: target, label: getTaskLabel(), note: note || undefined, parkedAt: new Date().toISOString(),
      ...(page === 'schedule' && clinic ? { schedule: { day: day || clinic.today, view: scheduleView } } : {}),
    };
    if (!updateParked([task, ...readParkedTasks(user!.id)])) return 'This browser could not save the parked task.';
    setWorkspaceDialog(undefined);
    navigateWorkspace('overview');
    return '';
  }
  function removeParked(task: ParkedTask) {
    if (!updateParked(readParkedTasks(user!.id).filter(item => item.id !== task.id))) {
      setTrayError('This browser could not update the parked tasks.');
      return false;
    }
    setTrayError('');
    return true;
  }
  function resumeTask(task: ParkedTask) {
    if (offline && !canResumeOffline(user!, task, day, scheduleView)) {
      setTrayError('Reconnect to resume this task. It will stay parked.');
      return;
    }
    if (!navigateWorkspace(task.route)) return;
    if (task.schedule) { setDay(task.schedule.day); setScheduleView(task.schedule.view); }
    if (removeParked(task)) setWorkspaceDialog(undefined);
  }
  const canBookShortcut = !!clinic && !offline && page !== 'wall' && can(user, 'appointments.book');
  const canFindPatients = !offline && (can(user, 'clients.read') || can(user, 'clinical.read'));
  workflowKey.current = event => {
    if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (event.key === '?' && !event.altKey && !isTypingTarget(event.target) && workspaceDialog === 'shortcuts') {
      event.preventDefault(); setWorkspaceDialog(undefined); return;
    }
    if (document.querySelector('dialog[open]') || isTypingTarget(event.target) || page === 'wall') { sequenceEnd.current = 0; return; }
    if (event.altKey && !event.shiftKey) {
      sequenceEnd.current = 0;
      if (matchesLetter(event, 'p')) { event.preventDefault(); setWorkspaceDialog('park'); }
      if (key === 'b' && canBookShortcut) { event.preventDefault(); setBooking({}); }
      if (['t', 'w', 's'].includes(key)) {
        const button = document.querySelector<HTMLButtonElement>(`main button[data-workflow-key="${key}"]:not([disabled])`);
        if (button?.getClientRects().length) { event.preventDefault(); button.focus(); button.click(); }
      }
      return;
    }
    if (event.key === '?') {
      event.preventDefault(); sequenceEnd.current = 0; setWorkspaceDialog('shortcuts'); return;
    }
    if (event.shiftKey || event.altKey) { sequenceEnd.current = 0; return; }
    if (key === 'g') { sequenceEnd.current = Date.now() + 900; return; }
    const pending = sequenceEnd.current >= Date.now();
    sequenceEnd.current = 0;
    if (!pending) return;
    const shortcut = navigationShortcuts.find(entry => entry.key === key);
    if (shortcut && (!shortcut.permission || can(user, shortcut.permission))) {
      event.preventDefault(); navigateWorkspace(shortcut.target);
    } else if (key === 'p' && canFindPatients) {
      event.preventDefault(); setPaletteInitialQuery(''); setPalettePatients(true); setPaletteOpen(true);
    }
  };
  const themeCommand = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  const commands: PaletteCommand[] = visibleNav.map(([target, label]) =>
    ({ id: target, label, run: () => navigateFromPalette(target) }));
  for (const kind of allowedReports) commands.push({
    id: 'report-' + kind, label: `${kind[0].toUpperCase()}${kind.slice(1)} reports`, run: () => navigateFromPalette('reports/' + kind),
  });
  if (canViewReceivables) commands.push({
    id: 'accounts-receivable', label: 'Accounts Receivable', run: () => navigateFromPalette('reports/ar'),
  });
  if (can(user, 'reports.financial')) commands.push({
    id: 'stock-report', label: 'Stock report', run: () => navigateFromPalette('reports/inventory'),
  });
  if (can(user, 'billing.reconcile')) commands.push({
    id: 'reconciliation', label: 'Reconciliation', run: () => navigateFromPalette('reconciliation'),
  });
  if (can(user, 'appointments.read')) commands.push({
    id: 'wall', label: 'Open wall board', run: () => navigateFromPalette('wall'),
  });
  if (clinic && page !== 'wall' && can(user, 'appointments.book')) commands.push({
    id: 'book', label: 'Book appointment', run: () => { closePalette(); setBooking({}); },
  });
  if (!ownTheme?.saving) commands.push({
    id: 'toggle-theme', label: themeCommand, hint: 'Theme · Overnight dark mode', run: () => { closePalette(); void toggleTheme(); },
  });
  const palette = paletteOpen && <CommandPalette key={user.id + user.permissions.join(',')} commands={commands} patientsOnly={palettePatients}
    initialQuery={paletteInitialQuery} canOpenChart={can(user, 'clinical.read')} onNavigate={navigateFromPalette} onClose={closePalette} />;

  if (!offline && page === 'wall' && can(user, 'appointments.read')) {
    return <><SkipLink />{clinic ? <WallBoard name={clinicDisplayName} clinic={clinic} revision={revision} connection={connection} />
      : <main id="main-content" tabIndex={-1} className="login-shell">{clinicError ? <><Alert error={clinicError} /><a href="#board">Exit wall view</a></>
        : <p role="status">Loading wall board…</p>}</main>}
      {themeError && <Alert error={themeError} />}{palette}</>;
  }

  return <OfflineWorkspace.Provider value={sync}><PatientWorkspace key={scope || user.id}><UndoWorkspace><SkipLink /><div className="shell">
    <aside className="sidebar">
      <a className="brand" href="#overview">
        <img className="brand-logo" src={branding?.logo_data_url ?? '/clinic.svg'} alt="" />
        <div><strong>{clinicDisplayName}</strong><small>{branding?.tagline ?? 'PRACTICE WORKSPACE'}</small></div>
      </a>
      <div className="clinic-name">
        <span className="clinic-mark">{clinicDisplayName.slice(0, 1).toUpperCase()}</span>
        <div><strong>{clinicDisplayName}</strong><small>{clinicLocation}</small></div>
      </div>
      <nav aria-label="Main navigation">
        <div className="nav-caption">WORKSPACE</div>
        {visibleNav.filter(([target]) => target !== 'integrations').map(([target, label, icon]) => <a key={target} className={activePage === target ? 'selected' : ''}
          aria-current={activePage === target ? 'page' : undefined} href={'#' + target} {...navigationShortcut(target)}><Icon name={icon} /> {label}</a>)}
        {can(user, 'integrations.manage') && <>
          <div className="nav-caption">ADMINISTRATION</div>
          <a className={activePage === 'integrations' ? 'selected' : ''} aria-current={activePage === 'integrations' ? 'page' : undefined}
            href="#integrations"><Icon name="shield" /> Integrations</a>
        </>}
      </nav>
      <div className="staff">
        <span className="staff-avatar">{initials(user.name)}</span>
        <div className="staff-info">
          <strong>{user.name}</strong>
          <small>{ROLE_META[user.role].label}</small>
        </div>
      </div>
      <div className="sidebar-footer-actions">
        <button type="button" className="sidebar-btn" aria-pressed={theme === 'dark'} disabled={offline || ownTheme?.saving}
          onClick={() => void toggleTheme()}><Icon name="palette" size={15} /> Dark mode</button>
        <button type="button" className="sidebar-btn" disabled={offline} onClick={() => setPasswordModal(true)}>
          <Icon name="lock" size={15} /> Password
        </button>
        <button type="button" className="sidebar-btn" disabled={offline} onClick={() => setSessionsModal(true)}>
          <Icon name="clock" size={15} /> Sessions
        </button>
        <button type="button" className="sidebar-btn" disabled={offline} onClick={() => setMfaModal(true)}>
          <Icon name="shield" size={15} /> Two-factor authentication
        </button>
        <button type="button" className="sidebar-btn" onClick={() => void signOut()}>
          <Icon name="logout" size={15} /> Sign out
        </button>
      </div>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <span><strong>Workspace</strong><span className="slash">/</span>
          {pageTitle}</span>
        <div className="topbar-right">
          <button type="button" className="btn compact palette-trigger" disabled={offline} aria-keyshortcuts="Control+k Meta+k"
            title="Search workspace (Ctrl+K / Cmd+K); find patients (G then P)"
            aria-haspopup="dialog" onClick={() => { setPaletteInitialQuery(''); setPalettePatients(false); setPaletteOpen(true); }}>
            <Icon name="search" size={15} /> Search <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
          {(can(user, 'clients.read') || can(user, 'billing.read') || can(user, 'catalog.manage')) &&
            <ScanLookup key={[user.id, offline, ...user.permissions].join(':')} {...{ user, clinic, offline }}
              navigate={navigateWorkspace} onCheckIn={refresh}
              search={code => { setPaletteInitialQuery(code); setPalettePatients(false); setPaletteOpen(true); }} />}
          <GlobalDictationControl lang={clinic?.locale} />
          <button type="button" className="btn compact" title="Park task (Alt+P)" aria-keyshortcuts="Alt+P"
            aria-haspopup="dialog" onClick={() => setWorkspaceDialog('park')}>Park task</button>
          <button type="button" className="btn compact" aria-haspopup="dialog" onClick={() => { setTrayError(''); setWorkspaceDialog('tray'); }}>
            Parked tasks <span className="badge">{tasks.length}</span>
          </button>
          <button type="button" className="btn compact" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts"
            aria-keyshortcuts="Shift+/" aria-haspopup="dialog" onClick={() => setWorkspaceDialog('shortcuts')}>?</button>
          <Onboarding key={[user.id, user.role, ...user.permissions].join(':')} user={user}
            page={page} detailId={id} pageTitle={pageTitle} navigate={navigateWorkspace} />
          <RoleBadge role={user.role} />
          <button type="button" className="btn compact topbar-password" disabled={offline} onClick={() => setSessionsModal(true)}>Sessions</button>
          <button type="button" className="btn compact topbar-password" disabled={offline} onClick={() => setMfaModal(true)}>Two-factor authentication</button>
          <button type="button" className="btn compact topbar-password" disabled={offline} onClick={() => setPasswordModal(true)}>
            <Icon name="lock" size={15} /> Password
          </button>
          <button type="button" className="btn compact topbar-signout" onClick={() => void signOut()}>
            <Icon name="logout" size={15} /> Sign out
          </button>
        </div>
      </header>
      <main id="main-content" tabIndex={-1}>
        <OpenCharts active={page === 'chart' ? id : undefined} />
        {(offline || sync.queued.length > 0 || sync.syncing || sync.syncError) && <section className="offline-notice" aria-label="Offline check-in">
          <div role="status">{offline ? 'Offline — showing previously loaded data. Check-in is the only available change.' : 'Connected.'}
            {sync.queued.length > 0 && ' ' + sync.queued.length + ' unsynced check-in(s).'}
            {sync.syncing && ' Syncing check-ins…'}</div>
          {!offline && sync.queued.some(item => !item.error) && <button className="btn compact" disabled={sync.syncing}
            onClick={() => void sync.sync()}>Sync now</button>}
          <Alert error={sync.syncError} />
          {sync.queued.filter(item => item.error).map(item => <div className="offline-item" key={item.id}>
            <span role="alert">{rows.find(row => row.id === item.id)?.patient ?? 'Appointment ' + item.id}: {item.error}</span>
            <button className="btn compact" onClick={() => sync.discard(item.id)}>Dismiss failed check-in</button>
          </div>)}
        </section>}
        <Alert error={clinicError || error} />
        <Alert error={themeError} />
        {!offline && connection === 'reconnecting' && page === 'schedule' &&
          <p className="reconnecting" role="status">Live connection interrupted. Reconnecting…</p>}
        {!clinic && !clinicError && <LoadingSkeleton label="Loading workspace…" />}
        {clinic && (offline && !['overview', 'schedule', 'board', 'chart'].includes(page)
          ? <p>This page needs a connection. <a href="#schedule">Open the offline schedule</a>.</p>
          : <>
          {page === 'overview' && !offline && <Overview clinic={clinic} user={user} rows={rows} revision={revision} book={() => setBooking({})} onChange={refresh}
            settings={clinicSettings} settingsError={settingsError} />}
          {(page === 'schedule' || (page === 'overview' && offline)) && (can(user, 'appointments.read')
            ? <Schedule clinic={clinic} user={user} rows={rows} day={page === 'schedule' ? day || clinic.today : clinic.today}
                setDay={page === 'schedule' ? setDay : date => { setDay(date); location.hash = 'schedule'; }}
                book={() => setBooking({})} onChange={refresh} section={id} view={page === 'schedule' ? scheduleView : 'list'}
                setView={page === 'schedule' ? setScheduleView : view => { setScheduleView(view); location.hash = 'schedule'; }}
                settings={clinicSettings} settingsError={settingsError} pending={appointments?.path !== appointmentPath && !error}
                unavailable={offline && appointments?.path !== appointmentPath && !!error} />
            : <AccessDenied />)}
          {page === 'board' && (can(user, 'appointments.read')
            ? <Board clinic={clinic} user={user} rows={rows} onChange={refresh} connection={connection} revision={revision}
                pending={appointments?.path !== appointmentPath && !error} showSnapshot={appointments?.path === appointmentPath} />
            : <AccessDenied />)}
          {page === 'tasks' && (can(user, 'clinical.tasks')
            ? <TaskWorkspace key={id ?? 'queue'} appointmentId={id} standalone today={clinic.today} user={user} onChange={refresh} /> : <AccessDenied />)}
          {page === 'labs' && (can(user, 'clinical.read') ? <LabQueueScreen user={user} clinic={clinic} /> : <AccessDenied />)}
          {page === 'refills' && (can(user, 'clinical.read') || can(user, 'appointments.read')
            ? <RefillQueueScreen user={user} clinic={clinic} revision={revision} /> : <AccessDenied />)}
          {page === 'roster' && <RosterScreen clinic={clinic} user={user} />}
          {page === 'boarding' && (can(user, 'boarding.read')
            ? <BoardingScreen clinic={clinic} user={user} />
            : <AccessDenied />)}
          {page === 'grooming' && (can(user, 'boarding.read')
            ? <GroomingScreen clinic={clinic} user={user} /> : <AccessDenied />)}
          {page === 'wall' && <AccessDenied />}
          {page === 'inpatient' && (can(user, 'clinical.read')
            ? <InpatientScreen clinic={clinic} user={user} id={id} revision={revision} onChange={refresh} /> : <AccessDenied />)}
          {page === 'clients' && (can(user, 'clients.read')
            ? <Registry key={id ?? 'all'} clientId={id} clinic={clinic} user={user} book={patient => setBooking({ patient })} />
            : <AccessDenied />)}
          {page === 'chart' && id && (can(user, 'clinical.read')
            ? <ChartScreen key={id + (detail ?? '')} id={id} clinic={clinic} user={user} initialSection={detail} /> : <AccessDenied />)}
          {page === 'catalog' && (can(user, 'catalog.read') ? <CatalogScreen user={user} clinic={clinic} /> : <AccessDenied />)}
          {page === 'wellness-plans' && (canViewWellness ? <WellnessPlansScreen user={user} clinic={clinic} /> : <AccessDenied />)}
          {page === 'controlled-drugs' && (can(user, 'controlled.read') ? <ControlledDrugsScreen user={user} clinic={clinic} /> : <AccessDenied />)}
          {page === 'inventory' && (can(user, 'catalog.manage') ? <InventoryScreen showReport={can(user, 'reports.financial')} /> : <AccessDenied />)}
          {page === 'reports' && (id === 'inventory' && can(user, 'reports.financial')
            ? <StockReportScreen clinic={clinic} showStock={can(user, 'catalog.manage')} />
            : canViewReceivables && (id === 'ar' || (id === undefined && !reportKind))
              ? <ReceivablesScreen clinic={clinic} user={user} />
              : reportKind ? <ReportsScreen key={reportKind} kind={reportKind} clinic={clinic} user={user} /> : <AccessDenied />)}
          {page === 'reconciliation' && (can(user, 'billing.reconcile') ? <ReconciliationScreen clinic={clinic} /> : <AccessDenied />)}
          {page === 'estimate' && id && (can(user, 'estimate.read')
            ? <EstimateScreen key={id + (detail ?? '')} id={id} initialVersion={detail?.match(/^v\d+$/) ? Number(detail.slice(1)) : undefined}
                clinic={clinic} user={user} /> : <AccessDenied />)}
          {page === 'team' && (can(user, 'staff.read') ? <TeamScreen user={user} onSelfUpdated={() => {
            api<{ user: AuthUser }>('auth/me').then(({ user: me }) => setUser(me)).catch(() => {});
          }} /> : <AccessDenied />)}
          {page === 'clinic-import' && (canImportClinic ? <ClinicImportScreen /> : <AccessDenied />)}
          {page === 'audit' && (can(user, 'audit.read') ? <AuditScreen user={user} /> : <AccessDenied />)}
          {page === 'compliance' && (can(user, 'compliance.read') ? <ComplianceScreen user={user} /> : <AccessDenied />)}
          {page === 'backups' && (can(user, 'compliance.read') ? <BackupsScreen user={user} /> : <AccessDenied />)}
          {page === 'clinic-settings' && (canManageClinic ? <ClinicSettingsScreen manageSpecies={can(user, 'branding.manage')} /> : <AccessDenied />)}
          {page === 'integrations' && (can(user, 'integrations.manage') ? <IntegrationsScreen /> : <AccessDenied />)}
          {page === 'branding' && (can(user, 'branding.manage') && branding
            ? <BrandingScreen branding={branding} onUpdated={next => {
                setBranding(next);
                applyBranding(next);
                refresh();
              }} onLocalizationUpdated={() => refresh()} />
            : <AccessDenied />)}
          {page === 'reminders' && (can(user, 'reminders.manage') ? <ReminderSettings clinicName={clinicDisplayName} /> : <AccessDenied />)}
          {page === 'sms-inbox' && (can(user, 'clients.write') ? <SmsInbox /> : <AccessDenied />)}
          {page === 'surveys' && (can(user, 'appointments.book') ? <Surveys canManage={can(user, 'reminders.manage')} /> : <AccessDenied />)}
          {page === 'marketing' && (can(user, 'reminders.manage') ? <Marketing /> : <AccessDenied />)}
          {page === 'clinical-templates' && (can(user, 'clinical.templates.manage') ? <DocumentTemplatesScreen /> : <AccessDenied />)}
          {(page === 'visit' || page === 'checkout') && id && (
            (page === 'visit' ? can(user, 'clinical.read') : can(user, 'billing.read') || can(user, 'billing.write'))
              ? <VisitScreen key={page + id + (detail ?? '')} id={id} clinic={clinic} user={user} branding={branding} mode={page} initialSection={detail}
                  revision={revision} onChange={refresh} />
              : <AccessDenied />
          )}
          {!nav.some(([key]) => key === page) && !((appointmentDetail || page === 'chart') && id) && !['reconciliation', 'wall'].includes(page) &&
            <p>Page not found. <a href="#overview">Back to overview</a></p>}
        </>)}
        {clinic && booking && can(user, 'appointments.book') && <Booking clinic={clinic} day={page === 'schedule' ? day || clinic.today : clinic.today}
          user={user} settings={clinicSettings} settingsError={settingsError} patient={booking.patient} offline={offline} onClose={() => setBooking(undefined)}
          onSaved={date => { setBooking(undefined); setDay(date); refresh(); location.hash = 'schedule'; }} />}
        {passwordModal && <PasswordDialog offline={offline} onClose={() => setPasswordModal(false)} />}
        {mfaModal && !offline && <MfaDialog onClose={refreshSecurity} onChanged={refreshSecurity} />}
        {sessionsModal && <SessionsDialog offline={offline} onClose={() => setSessionsModal(false)} />}
        {!offline && palette}
        {workspaceDialog === 'park' && <ParkTaskDialog label={getTaskLabel()} onClose={() => setWorkspaceDialog(undefined)} onPark={parkTask} />}
        {workspaceDialog === 'tray' && <ParkedTasksTray tasks={tasks} error={trayError}
          onClose={() => setWorkspaceDialog(undefined)} onResume={resumeTask} onDismiss={removeParked} />}
        {workspaceDialog === 'shortcuts' && <Dialog title="Keyboard shortcuts" hint="Press keys in order for navigation."
          onClose={() => setWorkspaceDialog(undefined)}>
          <dl className="shortcut-list">
            {navigationShortcuts.filter(entry => !entry.permission || can(user, entry.permission)).map(entry =>
              <div key={entry.target}><dt>{entry.label}</dt><dd><kbd>G</kbd> then <kbd>{entry.key.toUpperCase()}</kbd></dd></div>)}
            {workflowShortcuts.map(entry => <div key={entry.label}><dt>{entry.label}</dt><dd><kbd>{entry.keys}</kbd></dd></div>)}
          </dl>
        </Dialog>}
      </main>
    </div>
  </div></UndoWorkspace></PatientWorkspace></OfflineWorkspace.Provider>;
}

function AccessDenied() {
  return <section className="panel" style={{ padding: 24 }}>
    <h2>Access restricted</h2>
    <p className="muted" style={{ marginTop: 8 }}>Your current role does not have permission to view this page.</p>
    <p style={{ marginTop: 14 }}><a className="btn" href="#overview">Back to overview</a></p>
  </section>;
}

function Overview({ clinic, user, rows, revision, book, onChange, settings, settingsError }: {
  clinic: Clinic; user: AuthUser; rows: Appointment[]; revision: number; book: () => void; onChange: () => void;
  settings?: ClinicSettingsResponse; settingsError: string;
}) {
  return <>
    <section className="welcome">
      <div className="welcome-content"><div className="eyebrow"><Icon name="calendar" size={16} /> {formatDay(clinic.today)}</div>
        <h1>Clinic overview</h1><p>Plan the day, track patients, and keep visits moving from arrival to checkout.</p>
        <div className="actions">
          {can(user, 'appointments.book') && <button className="btn hero-btn" title="Book appointment (Alt+B)"
            aria-keyshortcuts="Alt+B" onClick={book}><Icon name="plus" /> Book appointment</button>}
          {can(user, 'appointments.read') && <a href="#board" className="btn hero-link">Open status board <Icon name="arrow" /></a>}
        </div>
      </div>
      <img className="hero-art" src="/workspace.svg" alt="" />
    </section>
    <DashboardMetrics user={user} revision={revision} today={clinic.today} />
    {can(user, 'appointments.read') && <section className="panel"><div className="panel-head"><div><h2>Today’s appointments</h2>
      <p>Schedule and visit progress at a glance.</p></div><a className="btn" href="#schedule">View schedule <Icon name="arrow" size={16} /></a></div>
      <AppointmentTable clinic={clinic} user={user} rows={rows} onChange={onChange} settings={settings} settingsError={settingsError} /></section>}
  </>;
}

registerServiceWorker();
createRoot(document.getElementById('root')!).render(<App />);
