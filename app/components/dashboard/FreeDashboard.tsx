import { createLink, Link } from "@tanstack/react-router";
import type { Course } from "../../../shared/schemas.js";
import { getDefaultBookingDate } from "../../routes/book-lesson.js";
import { LinkButton } from "../ui/Button.js";
import { Card } from "../ui/Card.js";

/** A LinkButton that moves between portal pages without a page load. */
const RouterLinkButton = createLink(LinkButton);

/** A free member's home: the courses they may read, and the ways to reach the teacher. */
export function FreeDashboard({ courses }: { courses: readonly Course[] }) {
  return (
    <div data-testid="free-dashboard" className="flex flex-col gap-8">
      <h1 className="text-3xl font-bold tracking-tight">Welcome</h1>

      <section>
        <h2 className="mb-4 text-lg font-semibold">Courses</h2>
        <div className="flex flex-col gap-2">
          {courses.map((course) => (
            <Link
              key={course.id}
              to="/courses/$id"
              params={{ id: course.id }}
              className="no-underline"
            >
              <Card>
                <p className="font-medium text-primary">{course.title}</p>
                <p className="mt-1 text-sm text-muted">{course.description}</p>
              </Card>
            </Link>
          ))}
        </div>
      </section>

      <section>
        <h2 className="mb-4 text-lg font-semibold">Lessons with me</h2>
        <Card>
          <p className="mb-4 text-sm text-muted">
            Ask a question, or book a private lesson when you are ready.
          </p>
          <div className="flex flex-wrap items-center gap-4">
            <RouterLinkButton to="/messages" variant="primary" className="no-underline">
              Message the teacher
            </RouterLinkButton>
            <Link
              to="/book-lesson"
              search={{ date: getDefaultBookingDate() }}
              className="text-sm text-accent hover:underline"
            >
              Book a lesson
            </Link>
            <a href="/#contact" className="text-sm text-accent hover:underline">
              Contact info
            </a>
          </div>
        </Card>
      </section>
    </div>
  );
}
