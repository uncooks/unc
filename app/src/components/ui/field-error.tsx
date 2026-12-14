/**
 * The error for one input, rendered directly under it. The input points at it
 * with `aria-describedby={id}` and sets `aria-invalid` while `message` is set.
 */
export function FieldError({ id, message }: { id: string; message: string | null | undefined }) {
  if (!message) return null;
  return (
    <p id={id} role="alert" className="mt-1 text-12 text-destructive wrap-anywhere">
      {message}
    </p>
  );
}
