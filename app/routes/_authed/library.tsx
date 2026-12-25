import { Effect } from "effect";
import { useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { libraryQuery } from "../../lib/queries.js";
import type { ContentVisibility, Material } from "../../../shared/schemas.js";
import { Button } from "../../components/ui/Button.js";
import { Modal } from "../../components/ui/Modal.js";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog.js";
import { EmptyState } from "../../components/ui/EmptyState.js";
import { DisclosureGroup } from "../../components/ui/DisclosureGroup.js";
import { MaterialCard } from "../../components/library/MaterialCard.js";
import { UploadMaterialForm } from "../../components/library/UploadMaterialForm.js";
import { Main } from "../../components/ui/Container.js";
import { SearchField } from "../../components/ui/SearchField.js";

export const Route = createFileRoute("/_authed/library")({
  loader: async ({ context }) => {
    const materials = await context.queryClient.ensureQueryData(libraryQuery);
    if (!materials) throw redirect({ to: "/dashboard" });
  },
  head: () => ({ meta: [{ title: "Library | DFG Portal" }] }),
  component: LibraryPage,
  pendingComponent: () => <Main className="text-muted">Loading...</Main>,
});

function LibraryPage() {
  const queryClient = useQueryClient();
  const { data: loadedMaterials } = useSuspenseQuery(libraryQuery);
  const loaderMaterials = loadedMaterials ?? [];

  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Material | null>(null);
  // Uploads and deletes shown before the query refetches. The list below prefers the
  // cached rows, so an entry the cache has caught up with has no effect.
  const [pendingCreated, setPendingCreated] = useState<Material[]>([]);
  const [pendingDeletedIds, setPendingDeletedIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState("");

  const rawMaterials = [
    ...pendingCreated.filter(
      (item) =>
        !pendingDeletedIds.includes(item.id) &&
        !loaderMaterials.some((existing) => existing.id === item.id),
    ),
    ...loaderMaterials.filter((item) => !pendingDeletedIds.includes(item.id)),
  ];

  const materials = searchQuery
    ? rawMaterials.filter(
        (m) =>
          m.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
          m.original_filename.toLowerCase().includes(searchQuery.toLowerCase()),
      )
    : rawMaterials;

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      Effect.runPromise(api.materialsAdmin.deleteMaterial({ params: { id } })),
    onSuccess: (_, id) => {
      setDeleteTarget(null);
      setPendingCreated((current) => current.filter((item) => item.id !== id));
      setPendingDeletedIds((current) => [...current, id]);
      void queryClient.invalidateQueries({ queryKey: ["library"] });
    },
  });

  const handleUpload = (file: File, title: string, visibility: ContentVisibility) => {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("title", title);
    formData.append("visibility", visibility);
    return Effect.runPromise(api.materialsAdmin.uploadMaterial({ payload: formData }));
  };

  const handleUploadComplete = (uploadedMaterials: Material[], hadErrors: boolean) => {
    if (uploadedMaterials.length > 0) {
      const uploadedIds = new Set(uploadedMaterials.map((material) => material.id));
      setPendingCreated((current) => [
        ...uploadedMaterials,
        ...current.filter((item) => !uploadedIds.has(item.id)),
      ]);
      setPendingDeletedIds((current) => current.filter((id) => !uploadedIds.has(id)));
      void queryClient.invalidateQueries({ queryKey: ["library"] });
    }

    if (!hadErrors) {
      setUploadModalOpen(false);
    }
  };

  return (
    <Main data-testid="library">
      {/* ---- Header ---- */}
      <div className="mb-8 flex items-center justify-between">
        <h1 className="text-3xl font-bold tracking-tight">Library</h1>
        <Button onClick={() => setUploadModalOpen(true)} data-testid="upload-material">
          Upload Material
        </Button>
      </div>

      {/* ---- Search ---- */}
      <div className="mb-6">
        <SearchField
          value={searchQuery}
          onChange={setSearchQuery}
          placeholder="Search by title or filename..."
          data-testid="library-search"
        />
      </div>

      {/* ---- Materials ---- */}
      {materials.length === 0 ? (
        <EmptyState
          message={
            searchQuery
              ? "No materials match your search."
              : "No materials in the library yet. Upload your first file."
          }
          action={
            searchQuery
              ? undefined
              : {
                  label: "Upload Material",
                  onClick: () => setUploadModalOpen(true),
                }
          }
        />
      ) : (
        <DisclosureGroup className="flex flex-col gap-2">
          {materials.map((m) => (
            <MaterialCard
              key={m.id}
              material={m}
              admin={true}
              onDelete={() => setDeleteTarget(m)}
            />
          ))}
        </DisclosureGroup>
      )}

      {/* ---- Upload Modal ---- */}
      <Modal
        open={uploadModalOpen}
        onClose={() => setUploadModalOpen(false)}
        title="Upload Material"
        className="w-full max-w-3xl outline-hidden"
      >
        <UploadMaterialForm
          onUpload={handleUpload}
          onComplete={handleUploadComplete}
          onCancel={() => setUploadModalOpen(false)}
        />
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (deleteTarget) await deleteMutation.mutateAsync(deleteTarget.id);
        }}
        title="Delete Material"
        message={`Are you sure you want to delete "${deleteTarget?.title ?? ""}"? This cannot be undone.`}
        confirmLabel="Delete"
        variant="danger"
      />
    </Main>
  );
}
