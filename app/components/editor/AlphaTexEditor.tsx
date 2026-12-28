import { useMemo, useState } from "react";
import { TabEditor, type TabEditorProps } from "gigbag.js/editor/tab-editor";
import { canEditAsTab } from "gigbag.js/editor/tab-edit";
import { AlphaTabPlayer } from "../alphatab/AlphaTabPlayer.js";

const buttonClass =
  "h-7 min-w-7 rounded-sm px-2 text-xs text-primary transition-colors hover:bg-overlay/10 data-[pressed=true]:bg-accent data-[pressed=true]:text-white";

const tabParts: TabEditorProps["parts"] = {
  root: { className: "flex flex-col gap-2" },
  toolbar: { className: "flex flex-wrap gap-2" },
  group: { className: "flex flex-wrap gap-0.5 rounded-md border border-overlay/10 bg-card p-0.5" },
  button: { className: buttonClass },
  frame: {
    className:
      "min-h-48 overflow-x-auto rounded-md border border-overlay/10 bg-card outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
    "data-testid": "tab-editor",
  },
  column: { className: "rounded-sm bg-accent/10" },
  cursor: { className: "box-border rounded-sm border-2 border-accent bg-accent/15" },
  status: { className: "text-xs tabular-nums text-muted", "data-testid": "tab-editor-status" },
  hint: { className: "text-xs text-accent-hover" },
  warnings: { className: "list-disc pl-5 text-xs text-accent-hover" },
  help: {
    className:
      "text-xs text-muted [&_dd]:m-0 [&_dl]:mt-2 [&_dl]:grid [&_dl]:grid-cols-[max-content_1fr] [&_dl]:gap-x-3 [&_dl]:gap-y-0.5 [&_dl_div]:contents [&_dt]:font-semibold [&_summary]:cursor-pointer",
  },
};

const summaryClass = "cursor-pointer text-xs text-muted";

/**
 * Editing a score block. A guitar or bass part, or a blank block, opens in the tab editor, with playback and the
 * alphaTex source a click away. Any other part (drums, piano) keeps the player and the source text, as before.
 * `data-alpha-tex-editing` marks the area whose keys and clicks the module editor leaves alone (AlphaTexNode).
 */
export default function AlphaTexEditor({
  tex,
  onChange,
}: {
  tex: string;
  onChange: (tex: string) => void;
}) {
  const tab = useMemo(() => canEditAsTab(tex), [tex]);
  const [playing, setPlaying] = useState(false);
  const source = (
    <textarea
      aria-label="alphaTex source"
      value={tex}
      onChange={(event) => onChange(event.target.value)}
      rows={8}
      spellCheck={false}
      className="mt-2 w-full rounded-sm border border-overlay/10 bg-card p-2 font-mono text-xs"
    />
  );

  if (!tab) {
    return (
      <div data-alpha-tex-editing>
        {tex.trim() ? (
          <AlphaTabPlayer source={{ tex }} />
        ) : (
          <p className="text-sm text-muted">Write the score below.</p>
        )}
        {source}
      </div>
    );
  }

  return (
    <div data-alpha-tex-editing className="flex flex-col gap-2">
      <TabEditor tex={tex} onChange={onChange} parts={tabParts} label="Score: tab editor" />
      <details onToggle={(event) => setPlaying(event.currentTarget.open)}>
        <summary className={summaryClass}>Play it</summary>
        {/* The player builds its own alphaTab, so it exists only while this is open. */}
        {playing ? <AlphaTabPlayer source={{ tex }} /> : null}
      </details>
      <details>
        <summary className={summaryClass}>alphaTex source</summary>
        {source}
      </details>
    </div>
  );
}
