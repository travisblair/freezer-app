/**
 * @fileoverview Disallow .catch() handlers that swallow errors with an empty
 * body and no comment stating the intended degradation.
 *
 * Convention: no silent catch without a stated degradation plan. An empty
 * handler is only legal when a comment inside it explains what is being
 * degraded and why that is acceptable.
 */
export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow empty .catch() handlers that swallow errors without a stated degradation plan",
    },
    schema: [],
    messages: {
      silentCatch:
        "Empty .catch() handler swallows the error silently. State the degradation plan in a comment inside the handler, or handle/rethrow the error.",
    },
  },

  create(context) {
    const sourceCode = context.sourceCode;

    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.property.type !== "Identifier" ||
          callee.property.name !== "catch"
        ) {
          return;
        }
        if (node.arguments.length !== 1) return;

        const handler = node.arguments[0];
        if (
          handler.type !== "ArrowFunctionExpression" &&
          handler.type !== "FunctionExpression"
        ) {
          return;
        }

        const body = handler.body;
        const emptyBlock =
          body.type === "BlockStatement" && body.body.length === 0;
        // `catch(() => ({}))` is a no-op fallback in arrow-expression form:
        // it produces an empty object and keeps no trace of the failure.
        const emptyObject =
          body.type === "ObjectExpression" && body.properties.length === 0;
        if (!emptyBlock && !emptyObject) return;

        // A comment inside the handler is the escape hatch: it must state the
        // degradation plan.
        if (sourceCode.getCommentsInside(body).length > 0) return;

        context.report({ node: handler, messageId: "silentCatch" });
      },
    };
  },
};
