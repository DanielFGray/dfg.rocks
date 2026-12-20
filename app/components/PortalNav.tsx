import { Effect } from "effect";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../lib/hooks/useAuth.js";
import type { Capability } from "../lib/capabilities.js";
import { messagesQuery, useSwitchActiveStudent } from "../lib/queries.js";
import { api } from "../lib/api.js";
import { resetAuthClientState } from "../lib/authClientState.js";
import { Button } from "./ui/Button.js";
import { unreadCount } from "./messages/helpers.js";
import { Select } from "./ui/Select.js";
import { Sidebar } from "./ui/Sidebar.js";

const navLinkClass = "text-muted no-underline text-sm transition-colors hover:text-primary";
const mobileLinkClass = "text-muted no-underline text-base transition-colors hover:text-primary";

const navItems: Array<{
  to: string;
  id: string;
  label: string;
  mobileLabel?: string;
  /** Shown only to holders of this capability. */
  needs?: Capability;
  /** Hidden from holders of this capability. */
  unless?: Capability;
  parentOnly?: boolean;
  payerOnly?: boolean;
}> = [
  { to: "/dashboard", id: "nav-dashboard", label: "Dashboard" },
  { to: "/lessons", id: "nav-lessons", label: "Lessons", needs: "administer" },
  { to: "/messages", id: "nav-messages", label: "Messages" },
  { to: "/courses", id: "nav-courses", label: "Courses" },
  { to: "/library", id: "nav-library", label: "Library", needs: "administer" },
  { to: "/assignments", id: "nav-assignments", label: "Assignments" },
  {
    to: "/my-lessons",
    id: "nav-my-lessons",
    label: "My Lessons",
    unless: "administer",
  },
  { to: "/people", id: "nav-people", label: "People", needs: "viewPeople" },
  { to: "/billing/monthly", id: "nav-payments", label: "Payments", needs: "administer" },
  { to: "/billing", id: "nav-billing", label: "Billing", needs: "administer" },
  {
    to: "/submissions",
    id: "nav-submissions",
    label: "Submissions",
    needs: "administer",
  },
  {
    to: "/beta-applications",
    id: "nav-beta-applications",
    label: "Beta",
    needs: "administer",
  },
  { to: "/bills", id: "nav-my-bills", label: "My bills", payerOnly: true },
  { to: "/family", id: "nav-family", label: "Family", parentOnly: true },
  { to: "/settings", id: "nav-settings", label: "Settings" },
];

// --- PortalNav ---

export function PortalNav() {
  const [menuOpen, setMenuOpen] = useState(false);
  // Scrolling down hides the nav; scrolling up or moving to another page shows it.
  const [scrolledAway, setScrolledAway] = useState(false);
  const { can, user, isParent, isPayer, familyStudents, activeStudentId, effectiveUserId } =
    useAuth();
  const switchStudent = useSwitchActiveStudent();
  const navigate = useNavigate();
  const router = useRouter();
  const navShown = menuOpen || !scrolledAway;
  const queryClient = useQueryClient();
  const navRef = useRef<HTMLElement | null>(null);

  const toggle = () => setMenuOpen((prev) => !prev);
  const close = () => setMenuOpen(false);

  const onLogout = async () => {
    await Effect.runPromise(api.auth.logout());
    await resetAuthClientState({ queryClient });
    await navigate({ to: "/login", search: { redirect: undefined } });
  };

  // The server lists the acting child's messages, so the query is keyed by that child: switching
  // student refreshes it. The count is of the messages to the effective reader, the ones opening
  // their thread marks read.
  const { data: messages } = useQuery({
    ...messagesQuery(activeStudentId ?? undefined),
    enabled: Boolean(user),
  });
  const unreadMessages = effectiveUserId ? unreadCount(messages ?? [], effectiveUserId) : 0;
  const label = (it: (typeof navItems)[number], text: string) =>
    it.id === "nav-messages" && unreadMessages > 0 ? (
      <>
        {text}
        <span
          data-testid="nav-messages-unread"
          aria-label={`${unreadMessages} unread`}
          className="ml-1.5 rounded-full bg-accent px-1.5 py-0.5 text-xs font-semibold text-white"
        >
          {unreadMessages}
        </span>
      </>
    ) : (
      text
    );

  const visibleItems = navItems.filter(
    (it) =>
      (it.needs ? can(it.needs) : true) &&
      (it.unless ? !can(it.unless) : true) &&
      (it.parentOnly ? isParent : true) &&
      (it.payerOnly ? isPayer && can("payBills") : true),
  );

  const studentOptions = familyStudents.map((s) => ({
    value: s.id,
    label: s.name || s.username,
  }));

  const handleSwitchStudent = (value: string) => {
    // Query-key invalidation runs in useSwitchActiveStudent via invalidateStudentQueries;
    // the router refresh re-runs the SSR loaders, which hold the page data.
    switchStudent.mutate(value, {
      onSuccess: () => router.invalidate(),
    });
  };

  useEffect(
    () =>
      router.subscribe("onResolved", (event) => {
        if (event.pathChanged) setScrolledAway(false);
      }),
    [router],
  );

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    let lastY = window.scrollY;
    let frameId: number | null = null;

    const updateVisibility = () => {
      frameId = null;

      if (menuOpen) {
        lastY = window.scrollY;
        return;
      }

      const currentY = window.scrollY;
      const delta = currentY - lastY;

      if (currentY <= 24 || delta < -6) {
        setScrolledAway(false);
      } else if (delta > 6) {
        setScrolledAway(true);
      }

      lastY = currentY;
    };

    const onScroll = () => {
      if (frameId !== null) {
        return;
      }

      frameId = window.requestAnimationFrame(updateVisibility);
    };

    window.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      window.removeEventListener("scroll", onScroll);
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [menuOpen]);

  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }

    const root = document.documentElement;
    const nav = navRef.current;
    if (!nav) {
      return;
    }

    const updateNavHeight = () => {
      const height = nav.offsetHeight;
      root.style.setProperty("--portal-nav-height", `${height}px`);
      root.style.setProperty("--portal-nav-visible-height", navShown ? `${height}px` : "0px");
    };

    updateNavHeight();

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            updateNavHeight();
          });

    resizeObserver?.observe(nav);
    window.addEventListener("resize", updateNavHeight);

    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", updateNavHeight);
    };
  }, [navShown]);

  if (!user) {
    return null;
  }

  return (
    <>
      <nav
        ref={navRef}
        data-testid="portal-nav"
        className={`fixed top-0 z-100 flex w-full items-center justify-between border-b border-overlay/5 bg-surface/90 px-6 py-3 backdrop-blur-md transition-transform duration-300 will-change-transform md:px-8 print:hidden ${navShown ? "translate-y-0" : "-translate-y-full"}`}
      >
        <div className="text-lg font-bold tracking-tight">
          dfg<span className="text-accent">.</span>rocks
          <span className="ml-2 text-sm font-normal text-muted">portal</span>
        </div>

        {/* Desktop nav */}
        <div className="hidden items-center gap-6 lg:flex">
          {visibleItems.map((it) => (
            <Link key={it.id} to={it.to} className={navLinkClass} data-testid={it.id}>
              {label(it, it.label)}
            </Link>
          ))}
          {isParent && familyStudents.length > 0 && (
            <Select
              id="student-switcher-desktop"
              name="student-switcher"
              label="Student"
              options={studentOptions}
              value={activeStudentId ?? ""}
              disabled={switchStudent.isPending}
              onChange={handleSwitchStudent}
              data-testid="student-switcher"
            />
          )}
          <Button variant="ghost" onClick={onLogout} data-testid="logout">
            Log Out
          </Button>
        </div>

        {/* Mobile hamburger */}
        <Button
          variant="ghost"
          onClick={toggle}
          size="icon"
          className="lg:hidden"
          data-testid="nav-menu-toggle"
          aria-label="Toggle menu"
        >
          <svg
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            <line x1="4" y1="7" x2="20" y2="7" />
            <line x1="4" y1="12" x2="20" y2="12" />
            <line x1="4" y1="17" x2="20" y2="17" />
          </svg>
        </Button>
      </nav>

      {/* Mobile slideout */}
      <Sidebar
        open={menuOpen}
        onClose={close}
        title="Menu"
        footer={
          <div className="px-6 py-4">
            <Button
              variant="ghost"
              onClick={onLogout}
              className="w-full justify-start"
              data-testid="logout"
            >
              Log Out
            </Button>
          </div>
        }
      >
        <div className="flex flex-col px-6 py-2">
          {visibleItems.map((it) => (
            <Link
              key={it.id}
              to={it.to}
              onClick={close}
              className={mobileLinkClass}
              data-testid={it.id}
            >
              <div className="border-b border-overlay/5 py-3">
                {label(it, it.mobileLabel ?? it.label)}
              </div>
            </Link>
          ))}
          {isParent && familyStudents.length > 0 && (
            <div className="border-b border-overlay/5 py-3">
              <Select
                id="student-switcher-mobile"
                name="student-switcher"
                label="Switch Student"
                options={studentOptions}
                value={activeStudentId ?? ""}
                disabled={switchStudent.isPending}
                onChange={handleSwitchStudent}
                data-testid="student-switcher-mobile"
              />
            </div>
          )}
        </div>
      </Sidebar>
    </>
  );
}
