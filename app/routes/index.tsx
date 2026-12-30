import { useState } from "react";
import { Result, Schema as S } from "effect";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { site, nav, hero, about, lessons, gallery, contact } from "../config.js";
import { Sidebar } from "../components/ui/Sidebar.js";
import { Button } from "../components/ui/Button.js";
import { Input } from "../components/ui/Input.js";
import { Select } from "../components/ui/Select.js";
import { Textarea } from "../components/ui/Textarea.js";
import { CheckboxGroup } from "../components/ui/CheckboxGroup.js";
import { Section } from "../components/ui/Container.js";
import { Card } from "../components/ui/Card.js";

import { createServerFn } from "@tanstack/react-start";
import { runServerEffect } from "../lib/serverEffect.js";
import { getErrorMessage } from "../lib/errors.js";
import { Testimonials } from "../../server/services/testimonials.js";
import { callApi } from "../lib/inProcessCall.js";
import { ContactPayload } from "../../shared/api/public.js";
import type { ContactMethod } from "../../shared/contactOptions.js";

const [logoBefore, logoAfter] = site.logo.split(site.logoDot);

export const getHomePageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(Testimonials.use((testimonialService) => testimonialService.homePageData())),
);

// The form posts here so it works before the page hydrates. The submission goes through
// /api/contact in this process, which holds the honeypot, rate limit and location checks.
export const submitContact = createServerFn({ method: "POST" })
  .validator((data) => {
    if (!(data instanceof FormData)) throw new Error("FormData expected");
    // Each ticked method is its own entry under one name, so read them all.
    const decoded = S.decodeUnknownResult(ContactPayload)({
      ...Object.fromEntries(data.entries()),
      contact_methods: data.getAll("contact_methods"),
    });
    // A form the visitor can fix (no method, a call without a phone) goes back to it with the
    // reason, as a refusal from /api/contact does; a post before hydration lands there too.
    return Result.getOrThrowWith(decoded, (issue) =>
      redirect({ to: "/", hash: "contact", search: { error: issue.message } }),
    );
  })
  .handler(async ({ data }) => {
    // Both outcomes return to the form, so a post before hydration shows the result where it was sent.
    await callApi((api) => api.public.contact({ payload: data })).catch((error) => {
      throw redirect({
        to: "/",
        hash: "contact",
        search: { error: getErrorMessage(error, "Failed to send message") },
      });
    });
    throw redirect({ to: "/", hash: "contact", search: { sent: true as const } });
  });

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: `${site.business} | Drums, Guitar & More in ${site.city}` },
      {
        name: "description",
        content: `Private music lessons with ${site.name}. Drums, guitar, piano and more. In-person and online in ${site.city}.`,
      },
      {
        property: "og:title",
        content: `${site.business} | Music Lessons in ${site.city}, ${site.state}`,
      },
      {
        property: "og:description",
        content:
          "Private drum, guitar, piano & bass lessons for all ages. Free 20-minute intro, first lesson half off.",
      },
      { property: "og:url", content: "https://dfg.rocks/" },
      { property: "og:type", content: "website" },
    ],
    links: [{ rel: "canonical", href: "https://dfg.rocks/" }],
    scripts: [
      {
        type: "application/ld+json",
        children: JSON.stringify({
          "@context": "https://schema.org",
          "@type": "LocalBusiness",
          name: site.business,
          description: "Private music lessons — drums, guitar, piano and more.",
          url: "https://dfg.rocks",
          telephone: site.phone,
          address: {
            "@type": "PostalAddress",
            addressLocality: site.city,
            addressRegion: site.state,
          },
          priceRange: "$$",
          openingHours: "Mo-Sa 09:00-20:00",
        }),
      },
    ],
  }),
  loader: () => getHomePageData(),
  validateSearch: (search: Record<string, unknown>) => ({
    ...(search.sent === "true" ? { sent: true as const } : {}),
    ...(typeof search.error === "string" ? { error: search.error } : {}),
  }),
  component: HomePage,
});

function HomePage() {
  return (
    <>
      <SiteNav />
      <Hero />
      <About />
      <LessonsSection />
      <GallerySection />
      <TestimonialSection />
      <ContactSection />
      <Footer />
    </>
  );
}

function SiteNav() {
  const [open, setOpen] = useState(false);

  return (
    <>
      <nav className="fixed top-0 z-100 flex w-full items-center justify-between border-b border-overlay/5 bg-surface/90 px-6 py-3 backdrop-blur-md md:px-8 md:py-4">
        <div className="text-xl font-bold tracking-tight">
          {logoBefore}
          <span className="text-accent">{site.logoDot}</span>
          {logoAfter}
        </div>

        <ul className="hidden list-none items-center gap-8 md:flex">
          {nav.links.map((link) => (
            <li key={link.href}>
              <a
                className="text-[0.95rem] text-muted no-underline transition-colors hover:text-primary"
                href={link.href}
              >
                {link.label}
              </a>
            </li>
          ))}
          <li>
            <Link
              to="/login"
              search={{ redirect: undefined }}
              className="rounded-lg border border-overlay/10 bg-overlay/5 px-4 py-1.5 text-sm font-medium text-muted no-underline transition-all hover:border-accent/40 hover:text-accent"
            >
              Student Portal
            </Link>
          </li>
        </ul>

        <Button
          variant="ghost"
          size="icon"
          onClick={() => setOpen(!open)}
          className="md:hidden"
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

      <Sidebar open={open} onClose={() => setOpen(false)} title="Menu">
        <div className="flex flex-col px-6 py-2">
          {nav.links.map((link) => (
            <a
              key={link.href}
              href={link.href}
              onClick={() => setOpen(false)}
              className="text-base text-muted no-underline transition-colors hover:text-primary"
            >
              <div className="border-b border-overlay/5 py-3">{link.label}</div>
            </a>
          ))}
          <Link
            to="/login"
            search={{ redirect: undefined }}
            onClick={() => setOpen(false)}
            className="text-base font-medium text-accent no-underline transition-colors hover:text-accent-hover"
          >
            <div className="py-3">Student Portal</div>
          </Link>
        </div>
      </Sidebar>
    </>
  );
}

function Hero() {
  return (
    <section className="mx-auto flex min-h-[85vh] max-w-275 flex-col justify-center px-5 pt-20 pb-16 md:min-h-screen md:px-8 md:pb-24">
      <div className="mb-4 text-[0.85rem] font-semibold tracking-[0.15em] text-accent uppercase">
        {hero.eyebrow}
      </div>
      <h1 className="mb-6 text-[clamp(2.5rem,6vw,4.5rem)] leading-[1.1] font-bold tracking-tight">
        {hero.headline}
      </h1>
      <p className="mb-10 max-w-135 text-[1.2rem] text-muted">{hero.subtitle}</p>
      <div className="flex flex-col items-start gap-3 md:flex-row md:items-center md:gap-4">
        {hero.cta.map((c) => (
          <a
            key={c.label}
            href={c.href}
            className={[
              "inline-block rounded-xl no-underline font-semibold text-base transition-all cursor-pointer px-9 py-4 w-full text-center md:w-auto",
              c.outline
                ? "bg-transparent border-2 border-overlay/15 hover:border-overlay/40 hover:bg-overlay/5"
                : "bg-accent text-white hover:bg-accent-hover hover:-translate-y-px",
            ].join(" ")}
          >
            {c.label}
          </a>
        ))}
      </div>
      <p className="mt-6 text-muted">
        <Link to="/login" search={{ redirect: undefined }} className="font-semibold text-accent">
          {hero.signIn.label}
        </Link>
        . {hero.signIn.note}
      </p>
    </section>
  );
}

function About() {
  return (
    <Section id="about">
      <div className="grid grid-cols-1 items-center gap-10 md:grid-cols-2 md:gap-16">
        <div className="max-h-[50vh] w-full overflow-hidden rounded-xl">
          <img className="block h-full w-full object-cover" src="/portrait.webp" alt={site.name} />
        </div>
        <div>
          <SectionHeading label={about.sectionLabel} heading={about.heading} />
          {about.paragraphs.map((p, i) => (
            <p key={i} className="mb-4 text-muted">
              {p}
            </p>
          ))}
        </div>
      </div>
    </Section>
  );
}

function LessonsSection() {
  return (
    <CardSection
      id="lessons"
      label={lessons.sectionLabel}
      heading={lessons.heading}
      gridClass="grid-cols-[repeat(auto-fit,minmax(280px,1fr))]"
    >
      {lessons.items.map((lesson) => (
        <Card key={lesson.title} className="p-8 hover:-translate-y-0.5 hover:border-accent/30">
          <div className="mb-4 text-[2rem]">{lesson.icon}</div>
          <h3 className="mb-2 text-xl font-semibold">{lesson.title}</h3>
          <p className="text-[0.95rem] text-muted">{lesson.description}</p>
          <div className="mt-4 flex gap-2">
            {lesson.formats.map((f) => (
              <span
                key={f}
                className="rounded-full bg-accent/12 px-3 py-1 text-xs font-semibold text-accent"
              >
                {f}
              </span>
            ))}
          </div>
        </Card>
      ))}
    </CardSection>
  );
}

/** The label and heading that open every section on the home page. */
function SectionHeading({ label, heading }: { label: string; heading: string }) {
  return (
    <>
      <div className="mb-3 text-[0.8rem] font-semibold tracking-[0.15em] text-accent uppercase">
        {label}
      </div>
      <h2 className="mb-5 text-4xl leading-[1.15] font-bold tracking-tight">{heading}</h2>
    </>
  );
}

/**
 * A home page section of cards: the label, the heading, then the cards in a grid.
 *
 * The grid layout and the card body differ per section, so both are passed in.
 */
function CardSection({
  id,
  testId,
  label,
  heading,
  gridClass,
  children,
}: {
  id: string;
  testId?: string;
  label: string;
  heading: string;
  gridClass: string;
  children: React.ReactNode;
}) {
  return (
    <Section id={id} data-testid={testId}>
      <SectionHeading label={label} heading={heading} />
      <div className={`mt-10 grid gap-6 ${gridClass}`}>{children}</div>
    </Section>
  );
}

function GallerySection() {
  const [featured, ...rest] = gallery.photos;
  return (
    <Section id="gallery" data-testid="gallery-section">
      <GalleryPhoto photo={featured} className="mb-4" />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {rest.map((photo) => (
          <GalleryPhoto key={photo.src} photo={photo} />
        ))}
      </div>
    </Section>
  );
}

/** One photo in the gallery. It keeps its own shape, so no photo is cropped. */
function GalleryPhoto({
  photo,
  className = "",
}: {
  photo: (typeof gallery.photos)[number];
  className?: string;
}) {
  return (
    <img
      className={`block w-full rounded-xl border border-overlay/6 bg-card object-cover ${className}`}
      src={photo.src}
      alt=""
      width={photo.width}
      height={photo.height}
      loading="lazy"
      decoding="async"
      data-testid="gallery-item"
    />
  );
}

function TestimonialSection() {
  const { testimonials } = Route.useLoaderData();
  return testimonials.length > 0 ? (
    <CardSection
      id="testimonials"
      testId="testimonial-section"
      label="What People Say"
      heading="Don't take my word for it"
      gridClass="grid-cols-1 md:grid-cols-3"
    >
      {testimonials.map((t) => (
        <Card key={t.id} className="p-8" data-testid="testimonial-card">
          <p className="mb-6 text-muted italic">&ldquo;{t.body}&rdquo;</p>
          <div>
            <div className="font-semibold">{t.display_name}</div>
            <div className="text-sm text-muted">{t.role_label}</div>
          </div>
        </Card>
      ))}
    </CardSection>
  ) : null;
}
function ContactSection() {
  const { sent, error: refusal } = Route.useSearch();
  const contactFn = useServerFn(submitContact);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [methods, setMethods] = useState<ReadonlyArray<ContactMethod>>([]);
  const phoneNeeded = methods.includes("call") || methods.includes("text");
  const [instrument, setInstrument] = useState("");
  const [format, setFormat] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shownError = pending ? null : (error ?? refusal ?? null);

  if (sent) {
    return (
      <Section id="contact">
        <div className="mx-auto max-w-2xl text-center">
          <div className="mb-10 rounded-xl border border-green-500/30 bg-green-500/5 p-8 text-center dark:border-green-500/20 dark:bg-green-500/5">
            <div className="mb-3 text-3xl">&#x2714;</div>
            <h3 className="mb-2 text-xl font-semibold text-primary">Message Sent!</h3>
            <p className="text-sm text-muted">
              Thanks for reaching out. I'll get back to you within 24 hours.
            </p>
          </div>
          <div className="mb-10 flex flex-col justify-center gap-4 sm:flex-row">
            <a
              href={site.calendar}
              className="inline-flex items-center justify-center gap-3 rounded-xl bg-accent px-9 py-4 text-base font-semibold text-white no-underline transition-all hover:-translate-y-px hover:bg-accent-hover"
            >
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
                />
              </svg>
              Book Online
            </a>
            <a
              href={`tel:${site.phone}`}
              className="inline-flex items-center justify-center gap-3 rounded-xl border border-overlay/20 bg-transparent px-9 py-4 text-base font-semibold text-primary no-underline transition-all hover:-translate-y-px hover:border-accent hover:text-accent"
            >
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"
                />
              </svg>
              Call Me
            </a>
            <a
              href={`mailto:${site.email}`}
              className="inline-flex items-center justify-center gap-3 rounded-xl border border-overlay/20 bg-transparent px-9 py-4 text-base font-semibold text-primary no-underline transition-all hover:-translate-y-px hover:border-accent hover:text-accent"
            >
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                />
              </svg>
              Email Me
            </a>
          </div>
          <div className="flex flex-wrap justify-center gap-x-8 gap-y-3 text-sm text-muted">
            <span>
              <strong className="text-primary">Location:</strong> {site.city}, {site.state}
            </span>
            <span>
              <strong className="text-primary">Hours:</strong> {site.hours}
            </span>
          </div>
        </div>
      </Section>
    );
  }

  return (
    <Section id="contact">
      <div className="mx-auto max-w-2xl text-center">
        <SectionHeading label={contact.sectionLabel} heading={contact.heading} />
        <p className="mb-10 text-muted">{contact.description}</p>

        <form
          method="post"
          action={submitContact.url}
          onSubmit={(event) => {
            event.preventDefault();
            setPending(true);
            setError(null);
            const formData = new FormData(event.currentTarget);
            // A refusal comes back as a redirect to this page with `error` in the search, so the
            // call resolves; only a failed request rejects.
            contactFn({ data: formData })
              .catch((err) => {
                setError(getErrorMessage(err, "Failed to send message"));
              })
              .finally(() => setPending(false));
          }}
          className="mb-10"
          data-testid="contact-form"
        >
          <div className="flex flex-col gap-5 text-left">
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
              <Input
                id="contact-name"
                name="name"
                label="Name *"
                value={name}
                onChange={setName}
                placeholder="Your name"
                required
              />
              <Input
                id="contact-email"
                name="email"
                label="Email *"
                type="email"
                value={email}
                onChange={setEmail}
                placeholder="you@example.com"
                required
              />
            </div>

            <CheckboxGroup
              name="contact_methods"
              label="How should I contact you? *"
              options={contact.methods}
              value={methods}
              onChange={setMethods}
              data-testid="contact-methods"
            />

            <Input
              id="contact-phone"
              name="phone"
              label={phoneNeeded ? "Phone *" : "Phone"}
              type="tel"
              value={phone}
              onChange={setPhone}
              placeholder={phoneNeeded ? "So I can call or text you" : "(optional)"}
              required={phoneNeeded}
            />

            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
              <Select
                id="contact-instrument"
                name="instrument"
                label="Instrument *"
                options={[{ value: "", label: "Select an instrument..." }, ...contact.instruments]}
                value={instrument}
                onChange={setInstrument}
                required
              />
              <Select
                id="contact-format"
                name="format"
                label="Format *"
                options={[{ value: "", label: "Select format..." }, ...contact.formats]}
                value={format}
                onChange={setFormat}
                required
              />
            </div>

            <Textarea
              id="contact-message"
              name="message"
              label="Message"
              value={message}
              onChange={setMessage}
              placeholder="Tell me about yourself, your goals, or any questions you have..."
              rows={4}
            />

            <input
              type="text"
              name="website"
              style={{ display: "none" }}
              tabIndex={-1}
              autoComplete="off"
            />

            {shownError ? (
              <div
                data-testid="contact-error"
                role="alert"
                className="rounded-lg border border-red-500/30 bg-red-500/5 px-4 py-3 text-sm text-red-600 dark:text-red-400"
              >
                {shownError}
              </div>
            ) : null}

            <Button type="submit" disabled={pending} size="lg" className="w-full">
              {pending ? "Sending..." : "Send Message"}
            </Button>
          </div>
        </form>

        <div className="mb-10 flex flex-col justify-center gap-4 sm:flex-row">
          <a
            href={site.calendar}
            className="inline-flex items-center justify-center gap-3 rounded-xl bg-accent px-9 py-4 text-base font-semibold text-white no-underline transition-all hover:-translate-y-px hover:bg-accent-hover"
          >
            <svg
              className="h-5 w-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
              />
            </svg>
            Book Online
          </a>
          <a
            href={`tel:${site.phone}`}
            className="inline-flex items-center justify-center gap-3 rounded-xl border border-overlay/20 bg-transparent px-9 py-4 text-base font-semibold text-primary no-underline transition-all hover:-translate-y-px hover:border-accent hover:text-accent"
          >
            <svg
              className="h-5 w-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"
              />
            </svg>
            Call Me
          </a>
          <a
            href={`mailto:${site.email}`}
            className="inline-flex items-center justify-center gap-3 rounded-xl border border-overlay/20 bg-transparent px-9 py-4 text-base font-semibold text-primary no-underline transition-all hover:-translate-y-px hover:border-accent hover:text-accent"
          >
            <svg
              className="h-5 w-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
              />
            </svg>
            Email Me
          </a>
        </div>

        <div className="flex flex-wrap justify-center gap-x-8 gap-y-3 text-sm text-muted">
          <span>
            <strong className="text-primary">Location:</strong> {site.city}, {site.state}
          </span>
          <span>
            <strong className="text-primary">Hours:</strong> {site.hours}
          </span>
        </div>
      </div>
    </Section>
  );
}

function Footer() {
  return (
    <footer className="border-t border-overlay/5 px-8 py-12 text-center text-[0.85rem] text-muted">
      <p>
        &copy; {site.year} {site.business}. All rights reserved.
      </p>
      <p className="mt-3">
        <Link to="/for-teachers" className="text-muted">
          For teachers
        </Link>
      </p>
    </footer>
  );
}
