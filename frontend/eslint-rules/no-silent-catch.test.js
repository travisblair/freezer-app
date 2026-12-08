import { RuleTester } from "eslint";
import rule from "./no-silent-catch.js";

const ruleTester = new RuleTester({
  languageOptions: { ecmaVersion: "latest", sourceType: "module" },
});

ruleTester.run("no-silent-catch", rule, {
  valid: [
    // The escape hatch: a comment inside the handler states the degradation plan.
    `promise.catch(() => { /* degradation: parsed body defaults to empty */ });`,
    `promise.catch(function () { /* best-effort cleanup on unmount */ });`,
    `promise.catch(() => ({ /* degradation: empty body */ }));`,
    // Handlers that actually handle the error.
    `promise.catch((err) => { console.error(err); });`,
    `promise.catch(handleError);`,
    // Empty object fallbacks with real content are deliberate values, not silence.
    `promise.catch(() => ({ status: 0 }));`,
    // try/catch is a different construct — out of scope.
    `try { work(); } catch { }`,
  ],
  invalid: [
    {
      code: `promise.catch(() => {});`,
      errors: [{ messageId: "silentCatch" }],
    },
    {
      code: `promise.catch(function () {});`,
      errors: [{ messageId: "silentCatch" }],
    },
    {
      // Scar repro: res.json().catch(() => ({})) — a no-op fallback with no trace.
      code: `promise.then((res) => res.json()).catch(() => ({}));`,
      errors: [{ messageId: "silentCatch" }],
    },
  ],
});
