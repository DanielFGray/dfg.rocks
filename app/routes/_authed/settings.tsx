import { createFileRoute } from "@tanstack/react-router";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { AdminSection } from "../../components/settings/AdminSection.js";
import { HomeAddressCard } from "../../components/students/HomeAddressCard.js";
import { useAuth } from "../../lib/hooks/useAuth.js";
import { settingsQuery } from "../../lib/queries.js";
import { EmailSection } from "../../components/settings/EmailSection.js";
import { NoticesSection } from "../../components/settings/NoticesSection.js";
import { ProfileSection } from "../../components/settings/ProfileSection.js";
import { DeleteAccountSection } from "../../components/settings/DeleteAccountSection.js";
import { SubscriptionSettings } from "../../components/subscriptions/SubscriptionSettings.js";
import { TestimonialEditor } from "../../components/testimonials/TestimonialEditor.js";

export const Route = createFileRoute("/_authed/settings")({
  loader: ({ context }) => context.queryClient.fetchQuery({ ...settingsQuery, staleTime: 0 }),
  head: () => ({ meta: [{ title: "Settings | DFG Portal" }] }),
  component: SettingsPage,
  pendingComponent: () => (
    <main className="mx-auto max-w-[1100px] px-5 pt-20 pb-16 text-muted md:px-8">Loading...</main>
  ),
});

function SettingsPage() {
  const queryClient = useQueryClient();
  const {
    data: {
      emails,
      profile,
      testimonial,
      gcalStatus,
      workingHours,
      testimonialReminderIntervalDays,
      adminTestimonials,
    },
  } = useSuspenseQuery(settingsQuery);
  const refreshSettings = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["settings"] }),
      queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
    ]);
  };
  const isAdmin = gcalStatus !== null && workingHours !== null;
  const { user, can } = useAuth();

  return (
    <main data-testid="settings" className="mx-auto max-w-[1100px] px-5 pt-20 pb-16 md:px-8">
      <h1 className="mb-8 text-3xl font-bold tracking-tight">Account Settings</h1>

      <SubscriptionSettings />

      {profile ? <ProfileSection profile={profile} onRefresh={refreshSettings} /> : null}

      {isAdmin ? (
        <AdminSection
          gcalStatus={gcalStatus}
          workingHoursData={workingHours}
          testimonialReminderIntervalDays={testimonialReminderIntervalDays ?? 30}
          testimonials={adminTestimonials ?? []}
          onRefresh={refreshSettings}
        />
      ) : can("writeTestimonial") ? (
        <div className="mb-8">
          <TestimonialEditor
            key={testimonial?.id ?? "new"}
            testimonial={testimonial}
            onRefresh={refreshSettings}
            mode="settings"
          />
        </div>
      ) : null}

      {user?.role === "student" ? <HomeAddressCard studentId={user.id} isStaff={false} /> : null}

      <NoticesSection />

      <EmailSection emails={emails} onRefresh={refreshSettings} />

      <DeleteAccountSection onRefresh={refreshSettings} />
    </main>
  );
}
