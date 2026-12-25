import { Effect } from "effect";
import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { useAuth } from "../../lib/hooks/useAuth.js";
import { dashboardQuery, fetchAuthUser } from "../../lib/queries.js";
import { AdminDashboard } from "../../components/dashboard/AdminDashboard.js";
import { StudentDashboard } from "../../components/dashboard/StudentDashboard.js";
import { ParentOnboarding } from "../../components/dashboard/ParentOnboarding.js";
import { ParentDashboard } from "../../components/dashboard/ParentDashboard.js";

/* ---------------------------------------------------------------------------
 * Route
 * --------------------------------------------------------------------------- */

export const Route = createFileRoute("/_authed/dashboard")({
  head: () => ({ meta: [{ title: "Dashboard | DFG Portal" }] }),
  staleTime: 5_000,
  validateSearch: () => ({}),
  loader: async ({ context }) => {
    const auth = await fetchAuthUser(context.queryClient);
    await context.queryClient.ensureQueryData(dashboardQuery(auth.activeStudentId ?? undefined));
  },
  component: DashboardPage,
  pendingComponent: () => <div>Loading...</div>,
});

/* ---------------------------------------------------------------------------
 * DashboardPage — branches between admin and student views
 * --------------------------------------------------------------------------- */

function EmailVerificationBanner() {
  const [sent, setSent] = useState(false);
  const resend = useMutation({
    mutationFn: () => Effect.runPromise(api.auth.resendVerification()),
    onSuccess: () => setSent(true),
  });

  return (
    <div
      data-testid="verify-email-banner"
      className="mb-6 flex items-center justify-between gap-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3"
    >
      <p className="text-sm text-amber-200">
        Verify your email address to receive lesson reminders and updates.
      </p>
      {sent ? (
        <span className="shrink-0 text-sm text-amber-300">Verification email sent</span>
      ) : (
        <button
          type="button"
          onClick={() => resend.mutate()}
          disabled={resend.isPending}
          data-testid="resend-verification"
          className="shrink-0 rounded-md bg-amber-500/20 px-3 py-1.5 text-sm font-medium text-amber-200 transition-colors hover:bg-amber-500/30 disabled:opacity-50"
        >
          {resend.isPending ? "Sending..." : "Resend verification email"}
        </button>
      )}
    </div>
  );
}

function DashboardPage() {
  const queryClient = useQueryClient();
  const { user, can, isParent, familyStudents, activeStudentId } = useAuth();
  const { data } = useSuspenseQuery(dashboardQuery(activeStudentId ?? undefined));
  const refreshDashboard = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
      queryClient.invalidateQueries({ queryKey: ["auth", "user"] }),
    ]);
  };

  const showParentOnboarding = isParent && familyStudents.length === 0;

  return (
    <main data-testid="dashboard" className="mx-auto max-w-[1100px] px-5 pt-20 pb-16 md:px-8">
      {user && !user.is_verified ? <EmailVerificationBanner /> : null}
      {can("administer") && data.kind === "admin" ? (
        <AdminDashboard
          todayLessons={data.todayLessons}
          weekLessons={data.weekLessons}
          messages={data.messages}
          students={data.students}
          courses={data.courses}
          unreadSubmissions={data.unreadSubmissions}
          pendingTestimonials={data.pendingTestimonials}
        />
      ) : showParentOnboarding ? (
        <ParentOnboarding onSuccess={refreshDashboard} />
      ) : isParent && familyStudents.length > 0 && !activeStudentId ? (
        <ParentDashboard />
      ) : (
        <StudentDashboard
          messages={data.kind === "student" ? data.messages : []}
          lessons={data.kind === "student" ? data.scheduledLessons : []}
          assignments={data.kind === "student" ? data.assignments : []}
          courses={data.kind === "student" ? data.courses : []}
          testimonial={data.kind === "student" ? data.testimonial : null}
          canShowTestimonialPrompt={data.kind === "student" ? data.canShowTestimonialPrompt : false}
          onRefresh={refreshDashboard}
        />
      )}
    </main>
  );
}
