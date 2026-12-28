import { Node, mergeAttributes } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { AlphaTexView } from "./AlphaTexView.js";

/**
 * A score written inline as alphaTex source. gigbag.js draws and plays it, so the score needs no
 * file in object storage, unlike a materialEmbed.
 */
export const AlphaTexNode = Node.create({
  name: "alphaTex",
  group: "block",
  atom: true,

  addAttributes() {
    return {
      tex: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-tex") ?? "",
        renderHTML: (attrs) => ({ "data-tex": attrs.tex }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="alpha-tex"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes({ "data-type": "alpha-tex" }, HTMLAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(AlphaTexView, {
      // The tab editor works from the keyboard and takes clicks on the score, so the module editor must not
      // read those as moving its own selection or deleting the block. tiptap's own rule, which this replaces,
      // leaves only form fields and buttons alone.
      stopEvent: ({ event }) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return false;
        return (
          target.closest("[data-alpha-tex-editing]") !== null ||
          FORM_TAGS.has(target.tagName) ||
          target.isContentEditable
        );
      },
    });
  },
});

const FORM_TAGS = new Set(["INPUT", "BUTTON", "SELECT", "TEXTAREA"]);
