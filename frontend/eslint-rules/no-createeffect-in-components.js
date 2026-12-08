/**
 * @fileoverview Disallow calling solid-js's createEffect() inside components.
 * Config scopes this rule to src/components/**; the app shell (App.tsx),
 * store, and hooks are allowed to own effects.
 */
export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow solid-js createEffect() calls in component files (effects belong in the shell or hooks)",
    },
    schema: [],
    messages: {
      noCreateEffect:
        "Do not call createEffect() in a component. Effects belong in the app shell, store, or a hook — components render.",
    },
  },

  create(context) {
    const localNames = new Set();

    return {
      Program(node) {
        for (const statement of node.body) {
          if (
            statement.type !== "ImportDeclaration" ||
            statement.source.value !== "solid-js"
          ) {
            continue;
          }
          for (const specifier of statement.specifiers) {
            if (
              specifier.type === "ImportSpecifier" &&
              specifier.imported.type === "Identifier" &&
              specifier.imported.name === "createEffect"
            ) {
              localNames.add(specifier.local.name);
            }
          }
        }
      },

      CallExpression(node) {
        if (
          node.callee.type === "Identifier" &&
          localNames.has(node.callee.name)
        ) {
          context.report({ node, messageId: "noCreateEffect" });
        }
      },
    };
  },
};
