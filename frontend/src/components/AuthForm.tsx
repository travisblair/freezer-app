import { createSignal } from "solid-js";
import { api } from "../api";
import { setNeedsAuth } from "../store";
import type { ApiError } from "../types";

/** Map auth failures to status-specific copy: the backend answers 429 when
 *  its auth tarpit is saturated and 5xx on server errors — neither is a
 *  "Connection failed" (F23). */
function authErrorMessage(err: unknown): string {
  const status = (err as ApiError | undefined)?.status;
  if (status === 401) return "Invalid email or password";
  if (status === 429) return "Too many attempts. Try again later.";
  if (status !== undefined && status >= 500) return "Server error. Try again later.";
  if (status === undefined) return "Connection failed";
  return "Sign in failed";
}

export default function AuthForm() {
  const [email, setEmail] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [showPassword, setShowPassword] = createSignal(false);
  const [error, setError] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);

  async function handleSubmit(e: Event) {
    e.preventDefault();
    // Busy guard: a double-click on a slow DB used to send two POST /api/auth
    // requests and create two sessions (F23). Stay disabled until the
    // response settles; finally re-enables only after success/failure.
    if (submitting()) return;
    const eVal = email().trim();
    const pVal = password();
    if (!eVal || !pVal) return;

    setSubmitting(true);
    setError("");
    try {
      await api.authenticate(eVal, pVal);
      setNeedsAuth(false);
    } catch (err: unknown) {
      setError(authErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <article class="auth-container">
      <header>
        <h2>Freezer Inventory</h2>
        <p>Sign in to continue.</p>
      </header>
      <form onSubmit={handleSubmit}>
        {error() && <p class="auth-error">{error()}</p>}
        <label>
          Email
          <input
            type="email"
            value={email()}
            onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
            placeholder="you@example.com"
            autofocus
          />
        </label>
        <label>
          Password
          <div class="password-field">
            <input
              type={showPassword() ? "text" : "password"}
              value={password()}
              onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
              placeholder="Enter password..."
            />
            <button
              type="button"
              class="outline password-toggle"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword() ? "Hide password" : "Show password"}
            >
              {showPassword() ? "Hide" : "Show"}
            </button>
          </div>
        </label>
        <button type="submit" disabled={submitting()} aria-busy={submitting()}>Sign In</button>
      </form>
    </article>
  );
}
