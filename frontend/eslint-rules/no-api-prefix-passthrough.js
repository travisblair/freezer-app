/**
 * @fileoverview Disallow passing a path that already starts with "/api" into
 * the transport layer. src/api.ts prefixes BASE ("/api") itself, so an "/api"
 * path produces /api/api/... (the double-prefix 404 class).
 */

// Relative module specifiers that resolve to src/api.ts.
const TRANSPORT_MODULE = /(^|\/)api$/;

/**
 * Find a string or template literal containing "/api" anywhere inside an
 * argument expression.
 * @param {object} node AST node
 * @returns {object|null} the offending literal node, if any
 */
function findApiLiteral(node) {
  if (!node || typeof node.type !== "string") return null;

  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value.includes("/api") ? node : null;
  }
  if (node.type === "TemplateLiteral") {
    const hasPrefix = node.quasis.some((quasi) =>
      quasi.value.raw.includes("/api"),
    );
    if (hasPrefix) return node;
  }
  if (node.type === "JSXAttribute" || node.type === "ImportDeclaration") {
    return null;
  }

  for (const key of Object.keys(node)) {
    if (key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        const found = findApiLiteral(child);
        if (found) return found;
      }
    } else if (value && typeof value === "object" && typeof value.type === "string") {
      const found = findApiLiteral(value);
      if (found) return found;
    }
  }
  return null;
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow passing '/api'-prefixed paths to the transport layer (src/api.ts already applies the prefix)",
    },
    schema: [],
    messages: {
      apiPrefixPassthrough:
        "Do not pass a path starting with '/api' to the transport layer — src/api.ts already prefixes BASE ('/api'). Pass a path relative to the API root (e.g. 'newest?...').",
    },
  },

  create(context) {
    const transportBindings = new Set();

    return {
      Program(node) {
        for (const statement of node.body) {
          if (statement.type !== "ImportDeclaration") continue;
          const source = statement.source.value;
          if (
            typeof source !== "string" ||
            !source.startsWith(".") ||
            !TRANSPORT_MODULE.test(source)
          ) {
            continue;
          }
          for (const specifier of statement.specifiers) {
            if (
              specifier.type === "ImportSpecifier" ||
              specifier.type === "ImportDefaultSpecifier" ||
              specifier.type === "ImportNamespaceSpecifier"
            ) {
              transportBindings.add(specifier.local.name);
            }
          }
        }
      },

      CallExpression(node) {
        const callee = node.callee;
        let isTransportCall = false;

        if (callee.type === "Identifier") {
          isTransportCall = transportBindings.has(callee.name);
        } else if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.object.type === "Identifier"
        ) {
          // e.g. api.getItems(...) — the transport object is the imported binding.
          isTransportCall = transportBindings.has(callee.object.name);
        }
        if (!isTransportCall) return;

        for (const argument of node.arguments) {
          const literal = findApiLiteral(argument);
          if (literal) {
            context.report({ node: literal, messageId: "apiPrefixPassthrough" });
            return;
          }
        }
      },
    };
  },
};
