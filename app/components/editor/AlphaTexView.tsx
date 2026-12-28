import { lazy, Suspense } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";

const AlphaTabPlayer = lazy(() =>
  import("../alphatab/AlphaTabPlayer.js").then((m) => ({ default: m.AlphaTabPlayer })),
);

// The editor carries alphaTab and the tab editor, so a reader's page loads only the player.
const AlphaTexEditor = lazy(() => import("./AlphaTexEditor.js"));

/** The score player; in an editable editor, the tab editor (or, for a part that is not tab, the alphaTex source). */
export function AlphaTexView({ node, editor, updateAttributes }: NodeViewProps) {
  const tex = String(node.attrs.tex ?? "");

  return (
    <NodeViewWrapper className="my-4" data-testid="alpha-tex-node">
      <Suspense fallback={<div className="p-6 text-center text-sm text-muted">Loading...</div>}>
        {editor.isEditable ? (
          <AlphaTexEditor tex={tex} onChange={(next) => updateAttributes({ tex: next })} />
        ) : tex.trim() ? (
          <AlphaTabPlayer source={{ tex }} />
        ) : (
          <p className="text-sm text-muted">Write the score below.</p>
        )}
      </Suspense>
    </NodeViewWrapper>
  );
}
