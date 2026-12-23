/**
 * App shell: clean sidebar with embedded ⌘K search and minimal icons, calm top bar with page
 * title, Team/Mine switch, running-now pill, quick "+ New work item" CTA, and theme toggle.
 *
 * Phase 2, in team mode only: the Team and Nodes entries, who you are signed in as with your
 * roles, and on a read replica the banner saying how stale it is (ADR-0015, ADR-0013). Solo mode
 * shows none of them.
 */
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { AgentRailLogo } from "@/components/brand";
import { ReplicaBannerView } from "@/components/team/ReplicaBanner";
import { Badge } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/icon-button";
import { Kbd } from "@/components/ui/kbd";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Toaster } from "@/components/ui/toaster";
import { Tooltip } from "@/components/ui/tooltip";
import type { ConnectionState } from "@/data/client";
import {
  useConnection,
  useFactory,
  useInbox,
  useMe,
  useNode,
  useNow,
  usePeople,
  useRuns,
  useViewer,
} from "@/data/react";
import { canStartHostedWork } from "@/hosted/client";
import { useHosted } from "@/hosted/context";
import { OnboardingBanner } from "@/hosted/OnboardingBanner";
import { WorkspaceSwitcher } from "@/hosted/WorkspaceSwitcher";
import { mayCreateWork, replicaBanner, type Viewer } from "@/model/access";
import type { Scope } from "@/model/inbox";
import { filterScope } from "@/model/inbox";
import { isFinal } from "@/model/states";
import { usePrefs } from "@/theme/prefs";
import { CommandPalette } from "./CommandPalette";
import { DesktopAccount } from "./DesktopAccount";
import { type NavPath, navItems } from "./nav.ts";
import { RunningPill } from "./RunningPill";

export { type NavPath, navItems } from "./nav.ts";

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  live: "live",
  connecting: "connecting…",
  reconnecting: "reconnecting…",
  offline: "offline, retrying",
};

/** Where the data comes from: a "demo data" badge on fixtures, the server and stream state otherwise. */
function DataSourceBadge() {
  const { client, demoReason, serverVersion } = useFactory();
  const connection = useConnection();
  const node = useNode();
  const hosted = useHosted();
  if (client.source === "fixtures")
    return (
      <Tooltip content={demoReason ? `Demo data: ${demoReason}` : "Demo data"} side="right">
        <Badge tone="warning" className="sf-nav__env" tabIndex={0} data-source="fixtures">
          demo
        </Badge>
      </Tooltip>
    );
  const s = connection === "live" ? "pass" : connection === "offline" ? "fail" : "running";
  return (
    <Tooltip
      content={`${hosted ? "Hosted" : node && node.role !== "solo" ? node.role : "Local"}${serverVersion ? ` · v${serverVersion}` : ""}${client.capabilities.agents ? "" : " · verify-only"} · ${CONNECTION_LABEL[connection]}`}
      side="right"
    >
      <span className="sf-nav__env sf-muted" data-source="api">
        <span className="sf-nav__dot sf-s" data-s={s} aria-hidden="true" />
        <span className="sf-s" data-s={s}>
          {CONNECTION_LABEL[connection]}
        </span>
      </span>
    </Tooltip>
  );
}

function NavIcon({ to }: { to: NavPath }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="sf-nav__icon"
      aria-hidden="true"
    >
      {navIconPaths(to)}
    </svg>
  );
}

function navIconPaths(to: NavPath) {
  switch (to) {
    case "/":
      return (
        <>
          <path d="M2.5 8.5h3l1.3 2h2.4l1.3-2h3" />
          <rect x="2.5" y="3" width="11" height="10" rx="2" />
        </>
      );
    case "/runs":
      return (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M6.7 5.7L10.3 8l-3.6 2.3V5.7z" />
        </>
      );
    case "/workspace":
      return (
        <>
          <rect x="2.5" y="3" width="11" height="10" rx="2" />
          <path d="M8.8 3v10M4.8 6.3L6.5 8l-1.7 1.7" />
        </>
      );
    case "/work-items":
      return <path d="M4 4h8M4 8h8M4 12h5" />;
    case "/workflows":
      return (
        <>
          <circle cx="4" cy="4" r="1.5" />
          <circle cx="12" cy="4" r="1.5" />
          <circle cx="8" cy="12" r="1.5" />
          <path d="M5.5 4h5M4.8 5.3L7.2 10.7M11.2 5.3L8.8 10.7" />
        </>
      );
    case "/config":
      return (
        <>
          <path d="M5.5 4.5L2.5 8l3 3.5M10.5 4.5L13.5 8l-3 3.5M9 3.5L7 12.5" />
        </>
      );
    case "/benchmarks":
      return (
        <>
          <path d="M2.5 13h11M2.5 3v10" />
          <circle cx="5.5" cy="9.5" r="1.2" fill="currentColor" />
          <circle cx="8.5" cy="6.2" r="1.2" fill="currentColor" />
          <circle cx="12" cy="4.2" r="1.2" fill="currentColor" />
          <path d="M5.5 9.5L8.5 6.2L12 4.2" />
        </>
      );
    case "/review":
      return <path d="M3 8.2L6.2 11.4L13 4.6" />;
    case "/insights":
      return <path d="M3 12.5V8.5M8 12.5V4M13 12.5V6.5" />;
    case "/context":
      return <path d="M3.5 3.5h9v9h-9zM6 6.5h4M6 9.5h2.5" />;
    case "/setup":
      return (
        <>
          <path d="M3 4.5h10M3 8h10M3 11.5h10" />
          <circle cx="5.5" cy="4.5" r="1.2" fill="currentColor" />
          <circle cx="10.5" cy="8" r="1.2" fill="currentColor" />
          <circle cx="7" cy="11.5" r="1.2" fill="currentColor" />
        </>
      );
    case "/runners":
      return (
        <>
          <rect x="2.5" y="3" width="11" height="7.5" rx="1.5" />
          <path d="M5.5 13h5M8 10.5V13" />
        </>
      );
    case "/connections":
      return (
        <path d="M6.5 9.5l3-3M5 7L3.5 8.5a2.1 2.1 0 0 0 3 3L8 10M11 9l1.5-1.5a2.1 2.1 0 0 0-3-3L8 6" />
      );
    case "/notifications":
      return (
        <path d="M4.5 10.5h7l-.9-1.4V6.8a2.6 2.6 0 1 0-5.2 0v2.3l-.9 1.4zM6.8 12.5a1.3 1.3 0 0 0 2.4 0" />
      );
    case "/team":
      return (
        <>
          <circle cx="6" cy="5.5" r="2" />
          <path d="M2.5 12.5c0-2 1.5-3 3.5-3s3.5 1 3.5 3" />
          <circle cx="11" cy="6" r="1.5" />
          <path d="M10.5 9.5c1.5.2 2.8 1.1 2.8 3" />
        </>
      );
    case "/policy":
      return (
        <path d="M8 2.5l4.5 1.8v3.5c0 2.9-1.9 4.8-4.5 5.7-2.6-.9-4.5-2.8-4.5-5.7V4.3L8 2.5z" />
      );
    case "/budgets":
      return (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 4.8v6.4M9.6 6.2c-.3-.6-1-.9-1.7-.9-1 0-1.6.5-1.6 1.2s.7 1 1.7 1.3c1 .3 1.7.6 1.7 1.4 0 .8-.7 1.3-1.8 1.3-.8 0-1.4-.3-1.8-.9" />
        </>
      );
    case "/nodes":
      return (
        <>
          <rect x="2.5" y="3" width="11" height="4" rx="1" />
          <rect x="2.5" y="9" width="11" height="4" rx="1" />
        </>
      );
  }
}

const SearchIcon = () => (
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <circle cx="7" cy="7" r="4.5" />
    <path d="M10.5 10.5L13.5 13.5" />
  </svg>
);

const MenuIcon = () => (
  <svg
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
  </svg>
);

const Sun = () => (
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </svg>
);
const Moon = () => (
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" />
  </svg>
);

function pageTitleOf(path: string, nav: ReturnType<typeof navItems>): string {
  if (path === "/work-items/new") return "New work item";
  if (path.startsWith("/runs/") && path.endsWith("/plan")) return "Plan review";
  if (path.startsWith("/runs/")) return "Run";
  if (path.startsWith("/context/")) return "Context";
  if (path.startsWith("/findings/")) return "Findings";
  const match = nav.find((n) =>
    n.to === "/" ? path === "/" : path === n.to || path.startsWith(`${n.to}/`),
  );
  return match?.label ?? "Factory";
}

export function Shell() {
  const { theme, toggleTheme, scope, setScope } = usePrefs();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const me = useMe();
  const viewer = useViewer();
  const node = useNode();
  const { client } = useFactory();
  const hosted = useHosted();
  const nav = navItems(client.capabilities, viewer, hosted !== null);
  const inbox = useInbox();
  const runs = useRuns();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();

  // Close the mobile navigation drawer when navigating to another page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: close whenever the pathname changes
  useEffect(() => {
    setNavOpen(false);
  }, [path]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (e.key === "Escape" && navOpen) {
        setNavOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);

  const counts = useMemo(
    () => ({
      inbox: inbox.data ? filterScope(inbox.data, scope, me.id).length : undefined,
      runs: runs.data ? runs.data.filter((r) => !isFinal(r.state)).length : undefined,
      review: 4,
    }),
    [inbox.data, runs.data, scope, me.id],
  );

  const isActive = (to: string) =>
    to === "/" ? path === "/" : path === to || path.startsWith(`${to}/`);

  const canCreateWork =
    client.capabilities.workItems &&
    mayCreateWork(viewer, node) &&
    (!hosted || canStartHostedWork(hosted.workspace.role));

  const title = pageTitleOf(path, nav);

  return (
    <div className="sf-app">
      {hosted && <OnboardingBanner />}
      <div className="sf-shell">
        <a className="sf-skip" href="#main">
          Skip to content
        </a>
        {navOpen && (
          <button
            type="button"
            className="sf-nav-backdrop"
            aria-label="Close navigation"
            onClick={() => setNavOpen(false)}
          />
        )}
        <nav
          id="sf-sidebar"
          className="sf-nav"
          aria-label="Main"
          data-open={navOpen ? "true" : undefined}
        >
          <div className="sf-nav__team">
            <div className="sf-brand">
              <AgentRailLogo className="sf-brand__logo" height={22} />
              <div className="sf-brand__row">
                <span className="sf-sr">AgentRail </span>
                <span className="sf-brand__product">Factory</span>
                <DataSourceBadge />
              </div>
            </div>
            <button
              type="button"
              className="sf-nav__close"
              aria-label="Close navigation"
              onClick={() => setNavOpen(false)}
            >
              ×
            </button>
          </div>

          <button
            type="button"
            className="sf-nav__search"
            onClick={() => {
              setNavOpen(false);
              setPaletteOpen(true);
            }}
            aria-label="Search or run a command"
          >
            <SearchIcon />
            <span>Search</span>
            <Kbd keys={["mod", "K"]} />
          </button>

          <ul className="sf-nav__list">
            {nav.map((n, i) => {
              const count = n.count ? counts[n.count] : undefined;
              return (
                <li
                  key={n.to}
                  className={
                    n.section && nav[i - 1]?.section !== n.section ? "sf-nav__sep" : undefined
                  }
                >
                  <Link
                    to={n.to}
                    className="sf-nav__link"
                    aria-current={isActive(n.to) ? "page" : undefined}
                    onClick={() => setNavOpen(false)}
                  >
                    <span className="sf-nav__label">
                      <NavIcon to={n.to} />
                      <span>{n.label}</span>
                    </span>
                    {count !== undefined && count > 0 && (
                      <span className="sf-nav__count">{count}</span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>

          <div className="sf-nav__foot">
            {hosted ? <WorkspaceSwitcher /> : <SignedIn viewer={viewer} />}
            {!hosted && <DesktopAccount />}
            <ActingAs />
          </div>
        </nav>

        <div className="sf-main">
          <header className="sf-top">
            <div className="sf-top__left">
              <button
                type="button"
                className="sf-menu-btn"
                aria-label={navOpen ? "Close navigation" : "Open navigation"}
                aria-expanded={navOpen}
                aria-controls="sf-sidebar"
                onClick={() => setNavOpen((o) => !o)}
              >
                <MenuIcon />
              </button>
              <span className="sf-top__title">{title}</span>
              <SegmentedControl<Scope>
                aria-label="Whose items"
                size="sm"
                value={scope}
                onChange={setScope}
                options={[
                  { value: "team", label: "Team" },
                  { value: "mine", label: "Mine" },
                ]}
              />
            </div>
            <div className="sf-top__right">
              <button
                type="button"
                className="sf-top__search-btn"
                aria-label="Search or run a command"
                onClick={() => setPaletteOpen(true)}
              >
                <SearchIcon />
              </button>
              <RunningPill />
              {canCreateWork && path !== "/work-items/new" && (
                <Link to="/work-items/new" className="sf-top__new">
                  + New task
                </Link>
              )}
              <IconButton
                variant="ghost"
                size="sm"
                icon={theme === "dark" ? <Sun /> : <Moon />}
                label={theme === "dark" ? "Switch to light" : "Switch to dark"}
                onClick={toggleTheme}
              />
            </div>
          </header>
          <ReplicaBanner />
          <main id="main" className="sf-content" tabIndex={-1}>
            <Outlet />
          </main>
        </div>

        {paletteOpen && (
          <CommandPalette
            onClose={() => setPaletteOpen(false)}
            navigate={(to) => {
              setPaletteOpen(false);
              navigate({ to });
            }}
          />
        )}
        <Toaster position="bottom-right" />
      </div>
    </div>
  );
}

const VIA: Record<NonNullable<Viewer["via"]>, string> = {
  loopback: "this machine",
  owner_socket: "the owner's socket",
  owner_session: "factory login",
  tailnet: "the tailnet",
  github_session: "GitHub",
  oidc: "single sign-on",
};

/** Team mode: who you are signed in as, your roles and how the factory knows it was you. */
function SignedIn({ viewer }: { viewer: Viewer }) {
  const me = useMe();
  if (viewer.mode !== "team") return null;
  return (
    <p className="sf-signedin" data-signed-in={viewer.id}>
      <span>{me.name}</span>
      <span className="sf-muted">
        {viewer.roles.length > 0 ? viewer.roles.join(", ") : "no role"}
        {viewer.via ? ` · via ${VIA[viewer.via]}` : ""}
      </span>
    </p>
  );
}

/** The replica banner, from the node that answered; nothing on a coordinator or a solo factory. */
function ReplicaBanner() {
  const node = useNode();
  const now = useNow(5_000);
  const banner = replicaBanner(node, now);
  return banner ? <ReplicaBannerView banner={banner} /> : null;
}

/** Fixture-only: switch who you are, to try separation of duties and quorum. */
function ActingAs() {
  const { controls } = useFactory();
  const me = useMe();
  const people = usePeople();
  if (!controls) return null;
  return (
    <label className="sf-actas">
      <span className="sf-muted">Acting as (fixtures)</span>
      <select value={me.id} onChange={(e) => controls.setActingAs(e.target.value)}>
        {[...people.values()]
          .filter((p) => p.kind === "user")
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
      </select>
    </label>
  );
}
