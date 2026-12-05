import { authErrorMessage } from "@/lib/auth-errors";

/** Shows the `?error=message&msg=…` a failed form action redirected back with (redirectWithMessage). */
export function ActionErrorBanner({ error, msg }: { error?: string; msg?: string }) {
  const message = authErrorMessage(error, msg);
  if (!message) return null;
  return (
    <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
      {message}
    </p>
  );
}
