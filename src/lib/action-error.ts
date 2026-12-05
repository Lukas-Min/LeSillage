import { redirect, unstable_rethrow } from "next/navigation";
import { z } from "zod";

/** Production redacts a thrown Server Action error's message, so actions turn
 *  it into copy themselves. */
export function actionErrorMessage(error: unknown): string {
  if (error instanceof z.ZodError) return "Check the details and try again.";
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

/** Sends a failed form back to `path` with `?error=message&msg=…` (read with
 *  authErrorMessage) instead of the error page. Next's own redirect and
 *  notFound signals pass straight through. */
export function redirectWithMessage(path: string, error: unknown): never {
  unstable_rethrow(error);
  const join = path.includes("?") ? "&" : "?";
  redirect(`${path}${join}error=message&msg=${encodeURIComponent(actionErrorMessage(error))}`);
}
