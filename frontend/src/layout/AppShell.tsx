/**
 * Application shell (SRS §4, §15, §29; redesign spec §3.1–§3.2).
 *
 * Ink sidebar · glass top bar · content area. The top bar carries global
 * search, the data status badge, notifications and the user menu (profile,
 * password, theme, sign out).
 *
 * Product decisions (16 Oct 2026): every sidebar route and URL stays; the
 * sidebar may be relabelled and regrouped. The Live Sync on/off switch left
 * the top bar — a global switch one click from the theme toggle on every page
 * was too easy to hit — and lives behind a confirmation in Admin › Google
 * Sheets sync. The top bar only says, in plain words and to every signed-in
 * user, whether the data is up to date (components/health/DataStatusBadge);
 * the counts and the live-data check are on Admin › System Health.
 */
import { useState, useEffect, useLayoutEffect, useMemo, useRef, useId, type CSSProperties, type ReactNode } from 'react';
import { useNavigate, useLocation, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Search, Bell, ChevronDown, ChevronRight, LogOut, User as UserIcon, KeyRound,
  PanelLeftClose, PanelLeft, X, Sun, Moon, Monitor, CheckCheck,
} from 'lucide-react';
import { useAuth } from '../lib/auth';
import { useTheme, type ThemePreference } from '../lib/theme';
import { api, qs } from '../lib/api';
import { useSettings } from '../lib/masters';
import {
  IconButton, MenuList, Popover, Segmented, Tooltip, menuKeyNav, useMenuAutofocus,
  type MenuAction,
} from '../components/ui';
import { initials, relativeTime } from '../lib/format';
import { DataStatusBadge } from '../components/health/DataStatusBadge';
import { LiveSyncHeaderControl } from '../components/sync/LiveSyncHeaderControl';
import { PrefetchStatus } from '../components/PrefetchStatus'; // perf: login prefetch progress
import { FyBadge } from '../components/FyBadge'; // p8: FY badge on Indent / PO / GRN search results
import { NAV, findActive, isGroup, navAllowed, type NavGroup, type NavItem } from './navModel';
import { DrillProvider } from '../components/premium/DrillDialog'; // p9
import { ZolexMark } from '../components/premium/ZolexMark'; // p9
import { FollowUpAlertModal } from '../components/FollowUpAlertModal';

export { PageHeader } from './PageHeader';
export type { PageAction, Crumb } from './PageHeader';

/** Below this width the top bar folds search, the data status badge and the user name away. */
const COMPACT_TOPBAR = '(max-width: 640px)';

/** Subscribes to a CSS media query so layout can respond to the viewport. */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(query).matches,
  );
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    setMatches(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

const readPref = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const writePref = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* blocked storage */ } };

/* ── Shell ───────────────────────────────────────────────────────────────── */

export function AppShell({ children }: { children: ReactNode }) {
  const { can, signOut } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  const [userCollapsed, setCollapsed] = useState(() => readPref('zx.sidebar') === 'collapsed');
  // Below 1280 px the full sidebar squeezes tables into sideways scrolling,
  // so it becomes the icon rail (v2 waited until 1100 px). Each rail group
  // opens a flyout with all its entries (RailGroup), so the rail reaches every
  // screen the full sidebar does.
  const narrow = useMediaQuery('(max-width: 1279px)');
  const rail = userCollapsed || narrow;

  useEffect(() => { writePref('zx.sidebar', userCollapsed ? 'collapsed' : 'expanded'); }, [userCollapsed]);

  const visibleNav = useMemo(() => NAV
    .map((n) => (isGroup(n) ? { ...n, items: n.items.filter((i) => navAllowed(i, can)) } : n))
    .filter((n) => (isGroup(n) ? n.items.length > 0 : navAllowed(n, can))), [can]);

  const active = useMemo(
    () => findActive(visibleNav, location.pathname, location.search),
    [visibleNav, location.pathname, location.search],
  );

  // Accordion: one group open at a time; the current route's group opens on
  // navigation (v2 kept every group ever opened, pushing the active entry
  // below the fold).
  const [openGroup, setOpenGroup] = useState<string | null>(active.groupBase);
  useEffect(() => { if (active.groupBase) setOpenGroup(active.groupBase); }, [active.groupBase]);

  // Keep the active entry in view inside the sidebar's own scroll area.
  const navRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const nav = navRef.current;
    const el = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !el) return;
    const top = el.offsetTop - nav.offsetTop;
    if (top < nav.scrollTop + 8) nav.scrollTop = Math.max(0, top - 48);
    else if (top + el.offsetHeight > nav.scrollTop + nav.clientHeight - 8) nav.scrollTop = top + el.offsetHeight - nav.clientHeight + 48;
  }, [active.to, openGroup, rail]);

  return (
    <div className="app-shell" style={{ minHeight: '100vh', ['--shell-offset' as string]: rail ? 'var(--sidebar-w-rail)' : 'var(--sidebar-w)' } as CSSProperties}>
      <a href="#main-content" className="skip-link">Skip to content</a>

      {/* ── Sidebar ─────────────────────────────────────────────────────── */}
      <aside
        className={`sidebar no-print ${rail ? 'is-rail' : ''}`}
        aria-label="Main navigation"
        style={{
          position: 'fixed', top: 0, left: 0, bottom: 0,
          width: 'var(--shell-offset)',
          display: 'flex', flexDirection: 'column',
          zIndex: 'var(--z-sidebar)' as unknown as number,
          transition: 'width var(--dur-3) var(--ease-standard)',
        }}
      >
        <Link to="/home" className="sidebar-brand" aria-label="ZOLEX home" style={rail ? { justifyContent: 'center', padding: 0 } : undefined}>
          <span className="brand-mark" aria-hidden><ZolexMark size={20} /></span>
          {!rail && (
            <span style={{ minWidth: 0 }}>
              <span className="brand-word" style={{ display: 'block' }}>ZOLEX</span>
              <span className="brand-tag truncate" style={{ display: 'block' }}>Purchase-to-store ERP</span>
            </span>
          )}
        </Link>

        <nav ref={navRef} className="sidebar-nav">
          {visibleNav.map((n) => (isGroup(n) ? (
            rail ? (
              <RailGroup key={n.base} group={n} activeTo={active.to} current={active.groupBase === n.base} />
            ) : (
              <SidebarGroup
                key={n.base}
                group={n}
                open={openGroup === n.base}
                activeTo={active.to}
                current={active.groupBase === n.base}
                onToggle={() => setOpenGroup((g) => (g === n.base ? null : n.base))}
              />
            )
          ) : (
            <SidebarLink key={n.to} item={n} hue={n.hue} rail={rail} active={active.to === n.to} topLevel />
          )))}
        </nav>

        {!narrow && (
          <div className="sidebar-foot">
            <button
              type="button"
              className="nav-item"
              onClick={() => setCollapsed((v) => !v)}
              aria-label={rail ? 'Expand sidebar' : 'Collapse sidebar'}
              aria-expanded={!rail}
              style={rail ? { justifyContent: 'center', padding: 0 } : undefined}
            >
              <span className="nav-icon-sm" aria-hidden>{rail ? <PanelLeft size={16} /> : <PanelLeftClose size={16} />}</span>
              {!rail && <span className="nav-label">Collapse</span>}
            </button>
          </div>
        )}
      </aside>

      {/* ── Main ────────────────────────────────────────────────────────── */}
      <div
        className="app-main"
        style={{
          marginLeft: 'var(--shell-offset)',
          transition: 'margin-left var(--dur-3) var(--ease-standard)',
          minHeight: '100vh', display: 'flex', flexDirection: 'column',
        }}
      >
        <TopBar section={active.section} onSignOut={async () => { await signOut(); navigate('/login'); }} />
        <FollowUpAlertModal />
        <main id="main-content" className="app-content" tabIndex={-1}>
          {/* p9: one records popup for every premium card, chart and workflow step (useDrill). */}
          <DrillProvider>{children}</DrillProvider>
        </main>
      </div>
    </div>
  );
}

function SidebarLink({
  item, hue, rail, active, topLevel,
}: { item: NavItem; hue: string; rail: boolean; active: boolean; topLevel?: boolean }) {
  const link = (
    <Link
      to={item.to}
      className={`nav-item ${active ? 'is-active' : ''}`}
      aria-current={active ? 'page' : undefined}
      aria-label={rail ? item.label : undefined}
      style={{ ['--nav-hue' as string]: hue } as CSSProperties}
    >
      {topLevel
        ? <span className="nav-icon" aria-hidden>{item.icon}</span>
        : <span className="nav-icon-sm" aria-hidden>{item.icon}</span>}
      {!rail && <span className="nav-label">{item.label}</span>}
    </Link>
  );
  return rail ? <Tooltip content={item.label} block>{link}</Tooltip> : link;
}

/**
 * A group on the icon rail: its button opens a flyout listing every entry of
 * the group, the current one marked. The first rail button only opened the
 * group's current or first screen, so below 1280 px the sidebar lost Material
 * to receive, Open POs, the analysis pages, 11 of 12 inventory entries and 7
 * of 8 admin pages (review 2026-10-16, rail_1200_home.png).
 */
function RailGroup({ group, activeTo, current }: { group: NavGroup; activeTo: string | null; current: boolean }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const location = useLocation();

  // A choice navigates; close on any navigation, including Back.
  useEffect(() => { setOpen(false); }, [location.pathname, location.search]);

  // Focus the current entry, else the first, once the flyout is placed.
  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      const menu = document.getElementById(menuId);
      (menu?.querySelector<HTMLElement>('[aria-current="page"]') ?? menu?.querySelector<HTMLElement>('[role="menuitem"]'))?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open, menuId]);

  let lastSection: string | undefined;
  return (
    <>
      <Tooltip content={group.label} block disabled={open}>
        <button
          ref={buttonRef}
          type="button"
          className={`nav-group-btn ${current ? 'is-current is-collapsed' : ''}`}
          onClick={() => setOpen((v) => !v)}
          aria-label={group.label}
          aria-current={current ? 'true' : undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          style={{ ['--nav-hue' as string]: group.hue } as CSSProperties}
        >
          <span className="nav-icon" aria-hidden>{group.icon}</span>
        </button>
      </Tooltip>
      <Popover anchorRef={buttonRef} open={open} onClose={() => setOpen(false)} placement="right" offset={10} minWidth={232} className="nav-flyout">
        <div
          id={menuId}
          role="menu"
          aria-label={group.label}
          className="menu-list"
          onKeyDown={menuKeyNav}
        >
          <div className="menu-label">{group.label}</div>
          {group.items.map((i) => {
            const heading = i.section && i.section !== lastSection ? i.section : null;
            lastSection = i.section;
            const isActive = activeTo === i.to;
            return (
              <div key={i.to} role="none">
                {heading && <div className="nav-flyout-section" role="presentation">{heading}</div>}
                <Link
                  to={i.to}
                  role="menuitem"
                  className={`menu-item ${isActive ? 'is-current' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => setOpen(false)}
                >
                  {i.icon}
                  <span className="grow truncate">{i.label}</span>
                </Link>
              </div>
            );
          })}
        </div>
      </Popover>
    </>
  );
}

function SidebarGroup({
  group, open, activeTo, current, onToggle,
}: {
  group: NavGroup; open: boolean; activeTo: string | null; current: boolean; onToggle: () => void;
}) {
  const panelId = useId();
  const hueStyle = { ['--nav-hue' as string]: group.hue } as CSSProperties;

  let lastSection: string | undefined;
  return (
    <div style={{ marginBottom: 2 }}>
      <button
        type="button"
        className={`nav-group-btn ${current ? 'is-current' : ''} ${current && !open ? 'is-collapsed' : ''}`}
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={panelId}
        style={hueStyle}
      >
        <span className="nav-icon" aria-hidden>{group.icon}</span>
        <span className="nav-label">{group.label}</span>
        <ChevronRight size={14} className="nav-chevron" aria-hidden />
      </button>
      {open && (
        <div id={panelId} className="nav-children" role="group" aria-label={group.label}>
          {group.items.map((i) => {
            const heading = i.section && i.section !== lastSection ? i.section : null;
            lastSection = i.section;
            return (
              <div key={i.to}>
                {heading && <div className="nav-subhead">{heading}</div>}
                <SidebarLink item={i} hue={group.hue} rail={false} active={activeTo === i.to} />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ── Top bar ─────────────────────────────────────────────────────────────── */

/**
 * On a phone (≤ 640 px) the bar folds: search becomes an icon that opens the
 * field across the whole bar, the data status badge shows its dot, the account
 * trigger its avatar. Unfolded, the bar was 345 px wider than a 390 px screen
 * and body overflow-x: hidden left Sign out out of reach (review 2026-10-16).
 */
function TopBar({ section, onSignOut }: { section: string | null; onSignOut: () => void }) {
  const compact = useMediaQuery(COMPACT_TOPBAR);
  const [searching, setSearching] = useState(false);
  useEffect(() => { if (!compact) setSearching(false); }, [compact]);
  return (
    <header className={`topbar no-print ${compact ? 'is-compact' : ''} ${compact && searching ? 'is-searching' : ''}`}>
      {section && <span className="topbar-section">{section}</span>}
      <GlobalSearch compact={compact} expanded={searching} onExpandedChange={setSearching} />
      <div className="spacer" />
      <PrefetchStatus compact={compact} />
      <LiveSyncHeaderControl />
      <DataStatusBadge />
      <ThemeToggle />
      <NotificationBell />
      <div className="divider-v topbar-divider" style={{ height: 24, alignSelf: 'center' }} />
      <UserMenu onSignOut={onSignOut} />
    </header>
  );
}

/* ── Header Dark / Light toggle (owner, 2026-12-04) ─────────────────────────
 * One press flips the theme on screen (a 'system' choice is resolved first) and
 * the choice is kept in this browser (lib/theme.tsx, localStorage zolex.theme),
 * so it holds across screens and sign-ins. The account menu keeps the
 * Light / Dark / System choice. */
function ThemeToggle() {
  const { resolved, toggle } = useTheme();
  const toDark = resolved !== 'dark';
  const label = toDark ? 'Switch to dark mode' : 'Switch to light mode';
  return (
    <IconButton
      label={label}
      icon={toDark ? <Moon size={18} /> : <Sun size={18} />}
      size="md"
      onClick={toggle}
      tooltip={label}
      data-testid="theme-toggle"
      aria-pressed={!toDark}
    />
  );
}

/* ── User menu: profile, password, theme, sign out ───────────────────────── */

const THEME_OPTIONS: { value: ThemePreference; label: ReactNode }[] = [
  { value: 'light', label: <><Sun size={13} aria-hidden /> Light</> },
  { value: 'dark', label: <><Moon size={13} aria-hidden /> Dark</> },
  { value: 'system', label: <><Monitor size={13} aria-hidden /> System</> },
];

function UserMenu({ onSignOut }: { onSignOut: () => void }) {
  const { user } = useAuth();
  const { preference, setPreference } = useTheme();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();
  const menuId = useId();
  useMenuAutofocus(open, menuId);

  const items: MenuAction[] = [
    // Both open the tab their address names even when /profile is already on
    // screen: App.tsx remounts Profile on every navigation that is not its own
    // tab sync (ProfileRoute, audit UI-017).
    { key: 'profile', label: 'My profile', icon: <UserIcon size={16} />, onClick: () => navigate('/profile') },
    { key: 'password', label: 'Change password', icon: <KeyRound size={16} />, onClick: () => navigate('/profile?tab=password') },
    // p2-auth: the signed-in user's two-factor authentication and recovery codes.
    { key: 'security', label: 'Security & 2FA', icon: <KeyRound size={16} />, onClick: () => navigate('/security') },
    { key: 'signout', label: 'Sign out', icon: <LogOut size={16} />, onClick: onSignOut, separatorBefore: true },
  ];

  const role = user?.designation || user?.roles?.[0]?.replace(/_/g, ' ').toLowerCase();

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="user-trigger"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Account menu for ${user?.employeeName ?? 'user'}`}
      >
        <span className="avatar" aria-hidden>{initials(user?.employeeName ?? '?')}</span>
        <span className="user-trigger-text" style={{ textAlign: 'left', minWidth: 0 }}>
          <span className="user-name truncate" style={{ display: 'block' }}>{user?.employeeName}</span>
          <span className="user-role truncate" style={{ display: 'block' }}>{role}</span>
        </span>
        <ChevronDown size={14} className="user-trigger-caret" style={{ color: 'var(--text-3)' }} aria-hidden />
      </button>

      <Popover anchorRef={triggerRef} open={open} onClose={() => setOpen(false)} align="end" minWidth={268}>
        <div className="user-menu-head">
          <div style={{ fontSize: 'var(--fs-14)', fontWeight: 600, color: 'var(--text-1)' }}>{user?.employeeName}</div>
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', marginTop: 1 }}>Employee ID {user?.employeeId}</div>
          {(user?.roles?.length ?? 0) > 0 && (
            <div className="row" style={{ gap: 4, marginTop: 8, flexWrap: 'wrap' }}>
              {(Array.isArray(user?.roles) ? user.roles : []).map((r) => (
                <span key={r} className="chip chip-neutral" style={{ textTransform: 'capitalize' }}>{String(r).replace(/_/g, ' ').toLowerCase()}</span>
              ))}
            </div>
          )}
        </div>
        <div className="user-menu-theme">
          <span style={{ fontSize: 'var(--fs-12)', fontWeight: 500, color: 'var(--text-2)' }}>Theme</span>
          <Segmented size="sm" ariaLabel="Theme" options={THEME_OPTIONS} value={preference} onChange={(v) => setPreference(v as ThemePreference)} />
        </div>
        <div
          id={menuId}
          role="menu"
          aria-label="Account"
          className="menu-list"
          onKeyDown={menuKeyNav}
        >
          <MenuList items={items} onAction={(a) => { setOpen(false); a.onClick?.(); }} />
        </div>
      </Popover>
    </>
  );
}

/* ── Global search (SRS §30) ─────────────────────────────────────────────── */

interface SearchGroup {
  entity: string;
  label: string;
  /** p8: an Indent / PO / GRN result carries its financial year (two documents may share a number). */
  results: { id: string; title: string; subtitle: string; meta?: string; route: string; financialYear?: string }[];
}

/**
 * `compact` (a phone): folded to an icon until `expanded`, then the field
 * fills the bar with a close button; a chosen result, Escape or any
 * navigation folds it again.
 */
function GlobalSearch({
  compact, expanded, onExpandedChange,
}: { compact: boolean; expanded: boolean; onExpandedChange: (expanded: boolean) => void }) {
  const [term, setTerm] = useState('');
  const [debounced, setDebounced] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const navigate = useNavigate();
  const location = useLocation();
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const folded = compact && !expanded;

  // Read by the Ctrl+K listener, which is registered once.
  const unfoldRef = useRef(() => {});
  unfoldRef.current = () => { if (compact) onExpandedChange(true); };

  useEffect(() => { onExpandedChange(false); }, [location.pathname, location.search, onExpandedChange]);

  const fold = () => {
    setOpen(false);
    setTerm('');
    onExpandedChange(false);
    requestAnimationFrame(() => toggleRef.current?.focus());
  };

  useEffect(() => {
    // Debounce so typing does not fire a request per keystroke (SRS §30).
    const t = setTimeout(() => setDebounced(term.trim()), 280);
    return () => clearTimeout(t);
  }, [term]);

  const { data, isFetching } = useQuery({
    queryKey: ['search', debounced],
    queryFn: () => api.get<{ groups: SearchGroup[]; totalResults: number }>(`/search?q=${encodeURIComponent(debounced)}`),
    enabled: debounced.length >= 2,
    staleTime: 30_000,
  });

  // Ctrl/Cmd+K focuses search from anywhere (unfolding it first on a phone;
  // the field takes focus as it mounts).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        unfoldRef.current();
        inputRef.current?.focus();
        inputRef.current?.select();
        setOpen(true);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const groups = data?.groups ?? [];
  const flat = useMemo(() => groups.flatMap((g) => g.results), [groups]);
  useEffect(() => { setActiveIdx(0); }, [debounced]);

  const go = (route: string) => {
    navigate(route);
    setOpen(false);
    setTerm('');
    inputRef.current?.blur();
    if (compact) onExpandedChange(false);
  };

  const showPanel = open && debounced.length >= 2;
  let offset = 0;

  if (folded) {
    return (
      <IconButton
        ref={toggleRef}
        label="Search"
        icon={<Search size={18} />}
        size="md"
        tooltip={false}
        onClick={() => { onExpandedChange(true); setOpen(true); }}
      />
    );
  }

  return (
    <div ref={boxRef} className="search-box" role="search">
      <Search size={15} className="search-icon" aria-hidden />
      <input
        ref={inputRef}
        className="input"
        autoFocus={compact}
        placeholder="Search items, suppliers, indents, POs, GRNs…"
        value={term}
        onChange={(e) => { setTerm(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          // On a phone the first Escape closes the results (Popover), the next folds the field.
          if (e.key === 'Escape' && compact && !showPanel) { e.preventDefault(); fold(); return; }
          if (!showPanel || flat.length === 0) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIdx((i) => Math.min(i + 1, flat.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIdx((i) => Math.max(i - 1, 0)); }
          else if (e.key === 'Enter') { e.preventDefault(); const r = flat[activeIdx]; if (r) go(r.route); }
        }}
        role="combobox"
        aria-expanded={showPanel}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showPanel && flat[activeIdx] ? `${listId}-${activeIdx}` : undefined}
        aria-label="Global search"
      />
      {compact ? (
        <button
          type="button"
          onClick={fold}
          aria-label="Close search"
          style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-3)', display: 'grid', placeItems: 'center', width: 22, height: 22, borderRadius: 4 }}
        >
          <X size={14} />
        </button>
      ) : term ? (
        <button
          type="button"
          onClick={() => { setTerm(''); inputRef.current?.focus(); }}
          aria-label="Clear search"
          style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-3)', display: 'grid', placeItems: 'center', width: 22, height: 22, borderRadius: 4 }}
        >
          <X size={14} />
        </button>
      ) : (
        <span className="kbd" style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}>
          Ctrl K
        </span>
      )}

      <Popover anchorRef={boxRef} open={showPanel} onClose={() => setOpen(false)} matchAnchorWidth restoreFocus={false}>
        <div id={listId} role="listbox" aria-label="Search results">
          {isFetching && (
            <div style={{ padding: 'var(--space-4)', textAlign: 'center', fontSize: 'var(--fs-13)', color: 'var(--text-3)' }}>
              Searching…
            </div>
          )}
          {!isFetching && (data?.totalResults ?? 0) === 0 && (
            <div style={{ padding: 'var(--space-5)', textAlign: 'center' }}>
              <div style={{ fontSize: 'var(--fs-14)', color: 'var(--text-1)', fontWeight: 500 }}>No matches for “{debounced}”</div>
              <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', marginTop: 3 }}>
                Try an item code, supplier name or document number.
              </div>
            </div>
          )}
          {groups.map((g) => {
            const start = offset;
            offset += g.results.length;
            return (
              <div key={g.entity} role="group" aria-label={g.label}>
                <div className="search-group-label">{g.label}</div>
                {g.results.map((r, j) => {
                  const idx = start + j;
                  return (
                    <button
                      key={`${g.entity}-${r.id}`}
                      id={`${listId}-${idx}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={idx === activeIdx}
                      className={`search-result ${idx === activeIdx ? 'is-active' : ''}`}
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => go(r.route)}
                    >
                      <div className="row" style={{ gap: 8 }}>
                        <span className="search-result-title truncate grow">{r.title}</span>
                        <FyBadge fy={r.financialYear} />
                        {r.meta && <span className="search-result-meta">{r.meta}</span>}
                      </div>
                      <div className="search-result-sub truncate">{r.subtitle}</div>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </Popover>
    </div>
  );
}

/* ── Notifications: real operational signals, not decoration ─────────────── */

interface NotificationItem {
  id: number;
  user_id: number | null;
  title: string;
  message: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  category: 'PURCHASE' | 'STORE' | 'JOB_WORK' | 'SECURITY';
  link_url?: string;
  is_read: boolean;
  created_at: string;
}

const NOTIF_SEVERITY_DOT: Record<string, string> = {
  CRITICAL: 'var(--tone-danger-solid, #ef4444)',
  WARNING: 'var(--tone-attention-solid, #f59e0b)',
  INFO: 'var(--tone-info-solid, #3b82f6)',
};

function NotificationBell() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  // 1. Live unread count (polls every 30 seconds)
  const { data: countRes } = useQuery({
    queryKey: ['notifs-count'],
    queryFn: () => api.get<any>('/notifications/unread-count'),
    refetchInterval: 30_000,
  });
  const unreadCount: number = (countRes as any)?.data?.unreadCount ?? (countRes as any)?.unreadCount ?? 0;

  // 2. Notifications list (fetched when opened or category changed)
  const { data: notifsRes, isLoading } = useQuery({
    queryKey: ['notifs-list', categoryFilter],
    queryFn: () => api.get<any>(`/notifications${qs({ category: categoryFilter !== 'ALL' ? categoryFilter : undefined })}`),
    enabled: open,
    staleTime: 10_000,
  });

  const notifData = (notifsRes as any)?.data || notifsRes || {};
  const notifications: NotificationItem[] = notifData.notifications || [];

  // Focus management
  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      const panel = panelRef.current;
      (panel?.querySelector<HTMLElement>('.notif-item') ?? panel)?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  // Mark all as read mutation
  const markAllMutation = useMutation({
    mutationFn: () => api.post('/notifications/mark-all-read'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['notifs-count'] });
      void qc.invalidateQueries({ queryKey: ['notifs-list'] });
    },
  });

  const handleItemClick = async (n: NotificationItem) => {
    if (!n.is_read) {
      try {
        await api.post(`/notifications/${n.id}/read`);
        void qc.invalidateQueries({ queryKey: ['notifs-count'] });
        void qc.invalidateQueries({ queryKey: ['notifs-list'] });
      } catch (e) {
        // silently continue
      }
    }
    setOpen(false);
    if (n.link_url) {
      navigate(n.link_url);
    }
  };

  return (
    <span className="notif-anchor">
      <IconButton
        ref={triggerRef}
        label={unreadCount > 0 ? `Notifications: ${unreadCount} unread` : 'Notifications'}
        icon={<Bell size={18} />}
        size="md"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        tooltip={open ? false : 'Notifications'}
      />
      {unreadCount > 0 && <span className="count-badge" aria-hidden>{unreadCount}</span>}

      <Popover anchorRef={triggerRef} open={open} onClose={() => setOpen(false)} align="end" minWidth={380} role="dialog" label="Notifications">
        <div ref={panelRef} tabIndex={-1} style={{ width: 380, outline: 'none', maxHeight: 480, display: 'flex', flexDirection: 'column' }}>
          {/* Header */}
          <div style={{ padding: 'var(--space-3) var(--space-4)', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <div style={{ fontSize: 'var(--fs-14)', fontWeight: 600, color: 'var(--text-1)' }}>Notifications &amp; Alerts</div>
              <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>Real-time operations, inventory &amp; compliance signals</div>
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={() => markAllMutation.mutate()}
                style={{
                  background: 'transparent',
                  border: 'none',
                  fontSize: 'var(--fs-11)',
                  color: 'var(--primary-600)',
                  cursor: 'pointer',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                <CheckCheck size={13} /> Mark all read
              </button>
            )}
          </div>

          {/* Category Tabs */}
          <div style={{ display: 'flex', gap: 4, padding: '6px 10px', borderBottom: '1px solid var(--border-subtle)', background: 'var(--surface-sunken)', overflowX: 'auto' }}>
            {['ALL', 'PURCHASE', 'STORE', 'JOB_WORK', 'SECURITY'].map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategoryFilter(cat)}
                style={{
                  padding: '3px 8px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 'var(--fs-11)',
                  border: 'none',
                  background: categoryFilter === cat ? 'var(--surface-base)' : 'transparent',
                  fontWeight: categoryFilter === cat ? 700 : 400,
                  color: categoryFilter === cat ? 'var(--text-1)' : 'var(--text-3)',
                  cursor: 'pointer',
                  boxShadow: categoryFilter === cat ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
                }}
              >
                {cat === 'ALL' ? 'All' : cat === 'JOB_WORK' ? 'Job Work' : cat.charAt(0) + cat.slice(1).toLowerCase()}
              </button>
            ))}
          </div>

          {/* Notifications List */}
          <div style={{ overflowY: 'auto', flex: 1, maxHeight: 360 }}>
            {isLoading ? (
              <div style={{ padding: 'var(--space-6)', textAlign: 'center', fontSize: 'var(--fs-13)', color: 'var(--text-3)' }}>
                Loading notifications…
              </div>
            ) : notifications.length === 0 ? (
              <div style={{ padding: 'var(--space-6)', textAlign: 'center', fontSize: 'var(--fs-13)', color: 'var(--text-3)' }}>
                No notifications in this category.
              </div>
            ) : (
              notifications.map((n) => {
                const dotColor = NOTIF_SEVERITY_DOT[n.severity] || NOTIF_SEVERITY_DOT.INFO;

                return (
                  <button
                    key={n.id}
                    type="button"
                    className="notif-item"
                    onClick={() => handleItemClick(n)}
                    style={{
                      width: '100%',
                      textAlign: 'left',
                      background: n.is_read ? 'transparent' : 'var(--brand-50, rgba(59, 130, 246, 0.04))',
                      padding: '10px 14px',
                      borderBottom: '1px solid var(--border-subtle)',
                      display: 'block',
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          flexShrink: 0,
                          marginTop: 5,
                          background: dotColor,
                        }}
                        aria-hidden
                      />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: 'var(--fs-13)', fontWeight: n.is_read ? 500 : 700, color: 'var(--text-1)' }} className="truncate">
                            {n.title}
                          </span>
                          <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)', flexShrink: 0 }}>
                            {relativeTime(n.created_at)}
                          </span>
                        </div>
                        <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-2)', marginTop: 2, lineHeight: 1.4 }}>
                          {n.message}
                        </div>
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </Popover>
    </span>
  );
}

/** Branded header shown only when printing (SRS §35). */
export function PrintHeader({ title, filterContext }: { title: string; filterContext?: string }) {
  const { data: settings } = useSettings();
  return (
    <div className="print-only" style={{ marginBottom: 16, borderBottom: '2px solid #333', paddingBottom: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div>
          <div style={{ fontSize: 18, fontWeight: 700, letterSpacing: '0.08em' }}>
            {String(settings?.['company.brand'] ?? 'ZOLEX')}
          </div>
          <div style={{ fontSize: 11 }}>
            {String(settings?.['company.name'] ?? 'Zeeta Electrical Engineering Pvt. Ltd.')}
          </div>
        </div>
        <div style={{ textAlign: 'right', fontSize: 11 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{title}</div>
          <div>Generated: {new Date().toLocaleString('en-IN')}</div>
        </div>
      </div>
      {filterContext && (
        <div style={{ fontSize: 11, marginTop: 5, fontStyle: 'italic' }}>Filters — {filterContext}</div>
      )}
    </div>
  );
}
