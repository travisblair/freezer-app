/**
 * @fileoverview Disallow the raw <dialog> element (and <Dialog> component).
 * BaseModal is the one modal primitive; this keeps that convention.
 */
export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow <dialog> JSX elements; use BaseModal instead",
    },
    schema: [],
    messages: {
      dialogElement:
        "Use BaseModal instead of <dialog>. BaseModal owns modal behavior and styling.",
    },
  },

  create(context) {
    return {
      JSXOpeningElement(node) {
        if (
          node.name.type === "JSXIdentifier" &&
          node.name.name.toLowerCase() === "dialog"
        ) {
          context.report({ node, messageId: "dialogElement" });
        }
      },
    };
  },
};
