import { useState } from "react";
import { Effect } from "effect";
import * as Result from "effect/Result";
import * as S from "effect/Schema";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { getErrorMessage } from "../../lib/errors.js";
import { courseDetailPageQuery, libraryQuery } from "../../lib/queries.js";
import type { Material, ModuleWithMaterials, RichTextDocument } from "../../../shared/schemas.js";
import { Input } from "../../components/ui/Input.js";
import { Button } from "../../components/ui/Button.js";
import { ModuleEditor } from "../../components/editor/ModuleEditor.js";

export const Route = createFileRoute("/_authed/courses/$courseId/modules/$moduleId/edit")({
  head: () => ({ meta: [{ title: "Edit Module | DFG Portal" }] }),
  loader: async ({ params, context }) => {
    await Promise.all([
      context.queryClient.fetchQuery({
        ...courseDetailPageQuery(params.courseId),
        staleTime: 0,
      }),
      context.queryClient.ensureQueryData(libraryQuery),
    ]);
  },
  component: ModuleEditPage,
  pendingComponent: () => <div className="pt-20 text-center text-muted">Loading...</div>,
});

function ModuleEditPage() {
  const { courseId, moduleId } = Route.useParams();
  const { data: courseData } = useSuspenseQuery(courseDetailPageQuery(courseId));
  const { data: libraryMaterials } = useSuspenseQuery(libraryQuery);
  const course = courseData.kind === "loaded" ? courseData.course : null;
  const allMaterials = libraryMaterials ?? [];

  const mod = course?.modules.find((m: ModuleWithMaterials) => m.id === moduleId);

  if (!mod) {
    return (
      <main className="mx-auto max-w-225 px-3 pt-20 pb-16 md:px-8">
        <div className="mb-6">
          <Link
            to="/courses/$id"
            params={{ id: courseId }}
            className="text-sm text-muted no-underline transition-colors hover:text-primary"
          >
            &larr; Back to Course
          </Link>
        </div>
        <p className="text-center text-muted">Module not found.</p>
      </main>
    );
  }

  return (
    <ModuleEditForm
      key={mod.id}
      courseId={courseId}
      moduleId={moduleId}
      mod={mod}
      allMaterials={allMaterials}
    />
  );
}

function ModuleEditForm({
  courseId,
  moduleId,
  mod,
  allMaterials,
}: {
  courseId: string;
  moduleId: string;
  mod: ModuleWithMaterials;
  allMaterials: readonly Material[];
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [title, setTitle] = useState(mod.title);
  const [content, setContent] = useState<Result.Result<RichTextDocument | null, S.SchemaError>>(
    Result.succeed(mod.content ?? null),
  );
  const [dirty, setDirty] = useState(false);

  const saveMutation = useMutation({
    mutationFn: (doc: RichTextDocument | null) =>
      Effect.runPromise(
        api.coursesAdmin.updateModule({
          params: { id: moduleId },
          payload: { title, content: doc },
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["courses", courseId] });
      void navigate({ to: "/courses/$id", params: { id: courseId } });
    },
  });

  const handleContentChange = (doc: Result.Result<RichTextDocument, S.SchemaError>) => {
    setContent(doc);
    setDirty(true);
  };

  return (
    <main className="mx-auto max-w-[900px] px-3 pt-20 pb-16 md:px-8">
      <div className="mb-6">
        <Link
          to="/courses/$id"
          params={{ id: courseId }}
          className="text-sm text-muted no-underline transition-colors hover:text-primary"
        >
          &larr; Back to Course
        </Link>
      </div>

      <div className="flex flex-col gap-6">
        <Input
          id="module-title"
          name="title"
          label="Module Title"
          value={title}
          onChange={(v) => {
            setTitle(v);
            setDirty(true);
          }}
        />

        <div>
          <label className="mb-2 block text-sm font-medium text-primary">Content</label>
          <ModuleEditor
            content={mod.content ?? null}
            onChange={handleContentChange}
            allMaterials={[...allMaterials]}
          />
        </div>

        <div className="flex items-center justify-end gap-3 pt-2">
          <Link to="/courses/$id" params={{ id: courseId }} className="no-underline">
            <Button variant="ghost">Cancel</Button>
          </Link>
          <Button
            variant="primary"
            disabled={!dirty || saveMutation.isPending || Result.isFailure(content)}
            onClick={() => {
              if (Result.isSuccess(content)) saveMutation.mutate(content.success);
            }}
          >
            {saveMutation.isPending ? "Saving..." : "Save"}
          </Button>
        </div>

        {Result.isFailure(content) ? (
          <div
            role="alert"
            className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400"
          >
            This content cannot be saved: {content.failure.message}
          </div>
        ) : null}

        {saveMutation.isError ? (
          <div
            role="alert"
            className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400"
          >
            {getErrorMessage(saveMutation.error, "Failed to save")}
          </div>
        ) : null}
      </div>
    </main>
  );
}
